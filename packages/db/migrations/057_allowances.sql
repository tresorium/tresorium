-- 057_allowances.sql: M3v2-53 Guardian-managed virtual family allowances & jars.
-- - Virtual pocket-money ledger completely separate from public.accounts and public.wealth_days
-- - Zero child login/email/password columns (short alias only)
-- - Restrictive, non-recursive RLS requiring EXPLICIT active guardian assignment in
--   public.allowance_guardians even for shared scopes and portable export (unassigned
--   owners and non-assigned members see 0 rows)
-- - Atomic registration of first active guardian on program insert (also restores cleanly)

-- =============================================================================
-- 1. public.allowance_programs
-- =============================================================================

CREATE TABLE public.allowance_programs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT allowance_programs_visibility_check CHECK (visibility IN ('private', 'shared')),
  alias text NOT NULL
    CONSTRAINT allowance_programs_alias_check CHECK (length(btrim(alias)) BETWEEN 1 AND 80),
  currency text NOT NULL
    CONSTRAINT allowance_programs_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  guardian_id uuid NOT NULL,
  cadence text NOT NULL DEFAULT 'monthly'
    CONSTRAINT allowance_programs_cadence_check CHECK (
      cadence IN ('none', 'weekly', 'biweekly', 'monthly')
    ),
  default_grant_minor bigint NULL
    CONSTRAINT allowance_programs_default_grant_check CHECK (
      default_grant_minor IS NULL OR default_grant_minor > 0
    ),
  next_on date NULL,
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT allowance_programs_revision_check CHECK (revision >= 1),

  CONSTRAINT allowance_programs_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT allowance_programs_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT allowance_programs_guardian_member_fk
    FOREIGN KEY (workspace_id, guardian_id)
    REFERENCES public.memberships(workspace_id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT allowance_programs_private_guardian_check CHECK (
    visibility <> 'private' OR guardian_id = owner_user_id
  )
);

CREATE INDEX allowance_programs_scope_fk_idx
  ON public.allowance_programs (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX allowance_programs_ws_scope_active_idx
  ON public.allowance_programs (workspace_id, scope_id, created_at ASC, id ASC)
  WHERE archived_at IS NULL;

CREATE INDEX allowance_programs_ws_next_on_idx
  ON public.allowance_programs (workspace_id, next_on)
  WHERE archived_at IS NULL AND cadence <> 'none' AND next_on IS NOT NULL;

-- =============================================================================
-- 2. public.allowance_guardians
-- =============================================================================

CREATE TABLE public.allowance_guardians (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT allowance_guardians_visibility_check CHECK (visibility IN ('private', 'shared')),
  program_id uuid NOT NULL,
  guardian_user_id uuid NOT NULL,
  assigned_by_user_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT allowance_guardians_status_check CHECK (status IN ('active', 'revoked')),
  revoked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT allowance_guardians_revision_check CHECK (revision >= 1),

  CONSTRAINT allowance_guardians_status_revoked_check CHECK (
    (status = 'active' AND revoked_at IS NULL)
    OR (status = 'revoked' AND revoked_at IS NOT NULL)
  ),
  CONSTRAINT allowance_guardians_private_guardian_check CHECK (
    visibility <> 'private' OR guardian_user_id = owner_user_id
  ),
  CONSTRAINT allowance_guardians_ws_program_user_unique
    UNIQUE (workspace_id, program_id, guardian_user_id),
  CONSTRAINT allowance_guardians_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT allowance_guardians_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT allowance_guardians_program_fk
    FOREIGN KEY (workspace_id, scope_id, program_id)
    REFERENCES public.allowance_programs(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT allowance_guardians_user_member_fk
    FOREIGN KEY (workspace_id, guardian_user_id)
    REFERENCES public.memberships(workspace_id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT allowance_guardians_assigned_by_member_fk
    FOREIGN KEY (workspace_id, assigned_by_user_id)
    REFERENCES public.memberships(workspace_id, user_id)
    ON DELETE RESTRICT
);

CREATE INDEX allowance_guardians_scope_fk_idx
  ON public.allowance_guardians (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX allowance_guardians_active_lookup_idx
  ON public.allowance_guardians (workspace_id, program_id, guardian_user_id)
  WHERE status = 'active' AND revoked_at IS NULL;

CREATE INDEX allowance_guardians_user_status_idx
  ON public.allowance_guardians (workspace_id, guardian_user_id, status);

-- =============================================================================
-- 3. public.allowance_jars
-- =============================================================================

CREATE TABLE public.allowance_jars (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT allowance_jars_visibility_check CHECK (visibility IN ('private', 'shared')),
  program_id uuid NOT NULL,
  name text NOT NULL
    CONSTRAINT allowance_jars_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  sort_order integer NOT NULL DEFAULT 0
    CONSTRAINT allowance_jars_sort_order_check CHECK (sort_order >= 0),
  goal_minor bigint NULL
    CONSTRAINT allowance_jars_goal_minor_check CHECK (goal_minor IS NULL OR goal_minor > 0),
  bps bigint NOT NULL
    CONSTRAINT allowance_jars_bps_check CHECK (bps BETWEEN 1 AND 10000),
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT allowance_jars_revision_check CHECK (revision >= 1),

  CONSTRAINT allowance_jars_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT allowance_jars_ws_scope_program_id_unique
    UNIQUE (workspace_id, scope_id, program_id, id),
  CONSTRAINT allowance_jars_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT allowance_jars_program_fk
    FOREIGN KEY (workspace_id, scope_id, program_id)
    REFERENCES public.allowance_programs(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX allowance_jars_scope_fk_idx
  ON public.allowance_jars (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX allowance_jars_ws_scope_program_idx
  ON public.allowance_jars (workspace_id, scope_id, program_id, sort_order ASC, id ASC);

-- =============================================================================
-- 4. public.allowance_entries
-- =============================================================================

CREATE TABLE public.allowance_entries (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT allowance_entries_visibility_check CHECK (visibility IN ('private', 'shared')),
  program_id uuid NOT NULL,
  jar_id uuid NOT NULL,
  entry_kind text NOT NULL
    CONSTRAINT allowance_entries_kind_check CHECK (
      entry_kind IN ('grant', 'expense', 'cash_payout', 'adjustment')
    ),
  occurrence text NULL
    CONSTRAINT allowance_entries_occurrence_check CHECK (
      occurrence IS NULL OR (length(btrim(occurrence)) BETWEEN 1 AND 64 AND occurrence = btrim(occurrence))
    ),
  occurred_on date NOT NULL DEFAULT CURRENT_DATE,
  minor bigint NOT NULL
    CONSTRAINT allowance_entries_minor_nonzero_check CHECK (minor <> 0),
  title text NOT NULL
    CONSTRAINT allowance_entries_title_check CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  state text NOT NULL DEFAULT 'approved'
    CONSTRAINT allowance_entries_state_check CHECK (
      state IN ('draft', 'approved', 'reconciled', 'rejected', 'voided')
    ),
  transaction_id uuid NULL,
  split_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT allowance_entries_revision_check CHECK (revision >= 1),

  CONSTRAINT allowance_entries_kind_sign_check CHECK (
    (entry_kind = 'grant' AND minor > 0 AND occurrence IS NOT NULL)
    OR (entry_kind IN ('expense', 'cash_payout') AND minor < 0)
    OR (entry_kind = 'adjustment' AND minor <> 0)
  ),
  CONSTRAINT allowance_entries_split_requires_tx_check CHECK (
    split_id IS NULL OR transaction_id IS NOT NULL
  ),
  CONSTRAINT allowance_entries_reconciled_link_check CHECK (
    (state = 'reconciled' AND transaction_id IS NOT NULL)
    OR (state <> 'reconciled' AND transaction_id IS NULL AND split_id IS NULL)
  ),
  CONSTRAINT allowance_entries_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT allowance_entries_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT allowance_entries_program_fk
    FOREIGN KEY (workspace_id, scope_id, program_id)
    REFERENCES public.allowance_programs(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT allowance_entries_jar_fk
    FOREIGN KEY (workspace_id, scope_id, program_id, jar_id)
    REFERENCES public.allowance_jars(workspace_id, scope_id, program_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT allowance_entries_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT allowance_entries_split_fk
    FOREIGN KEY (workspace_id, scope_id, split_id)
    REFERENCES public.splits(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX allowance_entries_scope_fk_idx
  ON public.allowance_entries (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX allowance_entries_ws_scope_program_idx
  ON public.allowance_entries (workspace_id, scope_id, program_id, occurred_on DESC, created_at DESC, id DESC);

CREATE INDEX allowance_entries_ws_scope_jar_state_idx
  ON public.allowance_entries (workspace_id, scope_id, jar_id, state);

CREATE INDEX allowance_entries_ws_scope_tx_idx
  ON public.allowance_entries (workspace_id, scope_id, transaction_id)
  WHERE transaction_id IS NOT NULL;

CREATE INDEX allowance_entries_ws_scope_split_idx
  ON public.allowance_entries (workspace_id, scope_id, split_id)
  WHERE split_id IS NOT NULL;

-- Strict idempotency for grants: unique (program, occurrence, jar) for non-voided grants
CREATE UNIQUE INDEX allowance_entries_grant_occurrence_uidx
  ON public.allowance_entries (workspace_id, scope_id, program_id, occurrence, jar_id)
  WHERE entry_kind = 'grant' AND occurrence IS NOT NULL AND state <> 'voided';

-- Anti-double-coverage unique link indexes for reconciled entries
CREATE UNIQUE INDEX allowance_entries_reconciled_tx_whole_uidx
  ON public.allowance_entries (workspace_id, scope_id, transaction_id)
  WHERE transaction_id IS NOT NULL AND split_id IS NULL AND state = 'reconciled';

CREATE UNIQUE INDEX allowance_entries_reconciled_split_uidx
  ON public.allowance_entries (workspace_id, scope_id, split_id)
  WHERE split_id IS NOT NULL AND state = 'reconciled';

-- =============================================================================
-- 5. Non-recursive SECURITY DEFINER helper & atomic first-guardian trigger
-- =============================================================================

-- Reads ONLY caller transaction GUCs (zero user_id argument) and checks active
-- guardian assignment in public.allowance_guardians without triggering RLS recursion.
CREATE FUNCTION app_rls.is_active_allowance_guardian(
  p_workspace_id uuid,
  p_program_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    p_workspace_id IS NOT NULL
    AND p_program_id IS NOT NULL
    AND p_workspace_id = app_rls.ctx_workspace_id()
    AND app_rls.verify_context(ARRAY['owner', 'member'])
    AND EXISTS (
      SELECT 1
      FROM public.allowance_guardians AS ag
      WHERE ag.workspace_id = p_workspace_id
        AND ag.program_id = p_program_id
        AND ag.guardian_user_id = app_rls.ctx_user_id()
        AND ag.status = 'active'
        AND ag.revoked_at IS NULL
    );
$$;

REVOKE ALL ON FUNCTION app_rls.is_active_allowance_guardian(uuid, uuid)
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.is_active_allowance_guardian(uuid, uuid)
  TO tresorium_app, tresorium_worker;

-- Ensures every active guardian row belongs to an active owner/member membership
-- and locks the target membership row FOR SHARE to prevent concurrent demotion/revocation races (I5)
CREATE FUNCTION app_rls.verify_allowance_guardian_membership()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status = 'active' THEN
    PERFORM 1
    FROM public.memberships AS m
    WHERE m.workspace_id = NEW.workspace_id
      AND m.user_id = NEW.guardian_user_id
      AND m.status = 'active'
      AND m.role IN ('owner', 'member')
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Allowance guardian must be an active owner or member of the workspace'
        USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.verify_allowance_guardian_membership()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER allowance_guardians_membership_check_trg
  BEFORE INSERT OR UPDATE ON public.allowance_guardians
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.verify_allowance_guardian_membership();

-- Atomic registration of program + first active guardian in the same statement
-- (used on normal program creation AND automatically re-assigns the restoring
-- guardian on restore).
CREATE FUNCTION app_rls.auto_register_first_allowance_guardian()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public.allowance_guardians (
    workspace_id,
    scope_id,
    owner_user_id,
    visibility,
    program_id,
    guardian_user_id,
    assigned_by_user_id,
    status,
    revoked_at
  )
  VALUES (
    NEW.workspace_id,
    NEW.scope_id,
    NEW.owner_user_id,
    NEW.visibility,
    NEW.id,
    NEW.guardian_id,
    NEW.guardian_id,
    'active',
    NULL
  )
  ON CONFLICT (workspace_id, program_id, guardian_user_id) DO NOTHING;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.auto_register_first_allowance_guardian()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER allowance_programs_register_guardian_trg
  AFTER INSERT ON public.allowance_programs
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.auto_register_first_allowance_guardian();

-- =============================================================================
-- 6. Immutability triggers
-- =============================================================================

CREATE FUNCTION app_rls.enforce_allowance_program_immutability()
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
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Allowance program identity, scope, currency, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_allowance_program_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER allowance_programs_immutable_trg
  BEFORE UPDATE ON public.allowance_programs
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_allowance_program_immutability();

CREATE FUNCTION app_rls.enforce_allowance_guardian_immutability()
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
     OR NEW.program_id IS DISTINCT FROM OLD.program_id
     OR NEW.guardian_user_id IS DISTINCT FROM OLD.guardian_user_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Allowance guardian identity, scope, program_id, guardian_user_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_allowance_guardian_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER allowance_guardians_immutable_trg
  BEFORE UPDATE ON public.allowance_guardians
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_allowance_guardian_immutability();

CREATE FUNCTION app_rls.enforce_allowance_jar_immutability()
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
     OR NEW.program_id IS DISTINCT FROM OLD.program_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Allowance jar identity, scope, program_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_allowance_jar_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER allowance_jars_immutable_trg
  BEFORE UPDATE ON public.allowance_jars
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_allowance_jar_immutability();

CREATE FUNCTION app_rls.enforce_allowance_entry_immutability()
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
     OR NEW.program_id IS DISTINCT FROM OLD.program_id
     OR NEW.jar_id IS DISTINCT FROM OLD.jar_id
     OR NEW.entry_kind IS DISTINCT FROM OLD.entry_kind
     OR NEW.occurrence IS DISTINCT FROM OLD.occurrence
     OR NEW.minor IS DISTINCT FROM OLD.minor
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Allowance entry identity, scope, program/jar, kind, occurrence, minor, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  IF OLD.state = 'reconciled' AND (
    NEW.transaction_id IS DISTINCT FROM OLD.transaction_id
    OR NEW.split_id IS DISTINCT FROM OLD.split_id
  ) THEN
    RAISE EXCEPTION 'Reconciled allowance entry transaction/split link cannot be reassigned'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_allowance_entry_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER allowance_entries_immutable_trg
  BEFORE UPDATE ON public.allowance_entries
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_allowance_entry_immutability();

-- =============================================================================
-- 6b. Cross-program source exclusivity, source sign/currency/status validation,
--     and linked transaction/split protection triggers (C1, C2, I9)
-- =============================================================================

CREATE FUNCTION app_rls.enforce_allowance_source_exclusivity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prog_currency text;
  v_tx_status text;
  v_tx_currency text;
  v_tx_amount bigint;
  v_split_tx_id uuid;
  v_split_amount bigint;
  v_source_amount bigint;
BEGIN
  IF NEW.state <> 'reconciled' THEN
    RETURN NEW;
  END IF;

  IF NEW.transaction_id IS NULL THEN
    RAISE EXCEPTION 'Reconciled allowance entry requires a transaction_id'
      USING ERRCODE = '23514';
  END IF;

  -- Serialize concurrent reconciliations targeting the same bank transaction across disjoint guardians
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'allowance_tx_reconcile:' || NEW.workspace_id::text || ':' || NEW.scope_id::text || ':' || NEW.transaction_id::text,
      0
    )
  );

  SELECT ap.currency
    INTO v_prog_currency
  FROM public.allowance_programs AS ap
  WHERE ap.workspace_id = NEW.workspace_id
    AND ap.scope_id = NEW.scope_id
    AND ap.id = NEW.program_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Allowance program not found for reconciliation'
      USING ERRCODE = '23503';
  END IF;

  SELECT t.status, t.currency, t.amount_minor
    INTO v_tx_status, v_tx_currency, v_tx_amount
  FROM public.transactions AS t
  WHERE t.workspace_id = NEW.workspace_id
    AND t.scope_id = NEW.scope_id
    AND t.id = NEW.transaction_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Referenced transaction not found in allowance scope'
      USING ERRCODE = '23503';
  END IF;

  IF v_tx_status <> 'posted' THEN
    RAISE EXCEPTION 'Only posted transactions can be reconciled with allowance entries'
      USING ERRCODE = '23514';
  END IF;

  IF v_tx_currency <> v_prog_currency THEN
    RAISE EXCEPTION 'Transaction currency must match allowance program currency'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.split_id IS NOT NULL THEN
    SELECT s.transaction_id, s.amount_minor
      INTO v_split_tx_id, v_split_amount
    FROM public.splits AS s
    WHERE s.workspace_id = NEW.workspace_id
      AND s.scope_id = NEW.scope_id
      AND s.id = NEW.split_id
    FOR SHARE;

    IF NOT FOUND OR v_split_tx_id <> NEW.transaction_id THEN
      RAISE EXCEPTION 'Referenced split does not belong to the referenced transaction'
        USING ERRCODE = '23503';
    END IF;

    v_source_amount := v_split_amount;

    -- Cross-program exclusivity (bypassing guardian RLS without revealing other programs):
    -- neither the whole transaction nor this split may already be reconciled in ANY program.
    IF EXISTS (
      SELECT 1
      FROM public.allowance_entries AS ae
      WHERE ae.workspace_id = NEW.workspace_id
        AND ae.scope_id = NEW.scope_id
        AND ae.id <> NEW.id
        AND ae.state = 'reconciled'
        AND (
          (ae.transaction_id = NEW.transaction_id AND ae.split_id IS NULL)
          OR ae.split_id = NEW.split_id
        )
    ) THEN
      RAISE EXCEPTION 'Referenced transaction or split is already reconciled'
        USING ERRCODE = '23505';
    END IF;
  ELSE
    v_source_amount := v_tx_amount;

    -- Cross-program exclusivity: neither the whole tx nor any of its splits may already be reconciled.
    IF EXISTS (
      SELECT 1
      FROM public.allowance_entries AS ae
      WHERE ae.workspace_id = NEW.workspace_id
        AND ae.scope_id = NEW.scope_id
        AND ae.id <> NEW.id
        AND ae.state = 'reconciled'
        AND ae.transaction_id = NEW.transaction_id
    ) THEN
      RAISE EXCEPTION 'Referenced transaction or one of its splits is already reconciled'
        USING ERRCODE = '23505';
    END IF;
  END IF;

  -- Enforce matching cashflow direction (outflow vs inflow) and source coverage ceiling
  IF NOT (
    (NEW.minor < 0 AND v_source_amount < 0)
    OR (NEW.minor > 0 AND v_source_amount > 0)
  ) THEN
    RAISE EXCEPTION 'Allowance entry direction must match reconciled source direction'
      USING ERRCODE = '23514';
  END IF;

  IF abs(NEW.minor::numeric) > abs(v_source_amount::numeric) THEN
    RAISE EXCEPTION 'Allowance entry amount exceeds reconciled source amount'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_allowance_source_exclusivity()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER allowance_entries_source_exclusivity_trg
  BEFORE INSERT OR UPDATE ON public.allowance_entries
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_allowance_source_exclusivity();

-- Protect reconciled bank transactions from voiding, currency changes, or amount mutations
-- regardless of whether the modifying user is an assigned guardian (sanitized error, zero program leak)
CREATE FUNCTION app_rls.protect_allowance_reconciled_transaction()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
     OR NEW.currency IS DISTINCT FROM OLD.currency THEN
    IF EXISTS (
      SELECT 1
      FROM public.allowance_entries AS ae
      WHERE ae.workspace_id = OLD.workspace_id
        AND ae.scope_id = OLD.scope_id
        AND ae.transaction_id = OLD.id
        AND ae.state = 'reconciled'
    ) THEN
      RAISE EXCEPTION 'Cannot void or alter amount/currency of a transaction linked to a family allowance entry'
        USING ERRCODE = '23P01';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.protect_allowance_reconciled_transaction()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER transactions_protect_allowance_reconciled_trg
  BEFORE UPDATE ON public.transactions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.protect_allowance_reconciled_transaction();

-- Protect reconciled transaction splits from deletion or amount/parent mutations
CREATE FUNCTION app_rls.protect_allowance_reconciled_split()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
     OR NEW.transaction_id IS DISTINCT FROM OLD.transaction_id THEN
    IF EXISTS (
      SELECT 1
      FROM public.allowance_entries AS ae
      WHERE ae.workspace_id = OLD.workspace_id
        AND ae.scope_id = OLD.scope_id
        AND ae.split_id = OLD.id
        AND ae.state = 'reconciled'
    ) THEN
      RAISE EXCEPTION 'Cannot delete or alter a split linked to a family allowance entry'
        USING ERRCODE = '23P01';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.protect_allowance_reconciled_split()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER splits_protect_allowance_reconciled_trg
  BEFORE UPDATE OR DELETE ON public.splits
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.protect_allowance_reconciled_split();

-- Internal helper (no external grants): ensures a recurring non-archived allowance program
-- has a live runnable job_schedules row bound to an eligible active guardian's live (role, epoch)
-- whenever the family_allowances module is enabled. Returns ONLY a boolean (zero metadata leak) (I6).
CREATE FUNCTION app_rls.reconcile_allowance_program_schedule(
  p_workspace_id uuid,
  p_program_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prog record;
  v_ws record;
  v_guard record;
  v_sched_key text;
BEGIN
  IF p_workspace_id IS NULL OR p_program_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT ap.id, ap.workspace_id, ap.scope_id, ap.owner_user_id, ap.visibility,
         ap.cadence, ap.default_grant_minor, ap.next_on, ap.archived_at
    INTO v_prog
  FROM public.allowance_programs AS ap
  WHERE ap.workspace_id = p_workspace_id
    AND ap.id = p_program_id;

  IF NOT FOUND
     OR v_prog.archived_at IS NOT NULL
     OR v_prog.cadence = 'none'
     OR v_prog.default_grant_minor IS NULL
     OR v_prog.next_on IS NULL THEN
    RETURN false;
  END IF;

  SELECT w.timezone, w.enabled_modules
    INTO v_ws
  FROM public.workspaces AS w
  WHERE w.id = p_workspace_id;

  IF NOT FOUND OR NOT (v_ws.enabled_modules ? 'family_allowances') THEN
    RETURN false;
  END IF;

  -- Check whether an enabled runnable schedule with matching live (status, role, epoch) already exists
  IF EXISTS (
    SELECT 1
    FROM public.job_schedules AS js
    JOIN public.allowance_guardians AS ag
      ON ag.workspace_id = js.workspace_id
     AND ag.program_id = js.resource_id
     AND ag.guardian_user_id = js.actor_user_id
     AND ag.status = 'active'
     AND ag.revoked_at IS NULL
    JOIN public.memberships AS m
      ON m.workspace_id = js.workspace_id
     AND m.user_id = js.actor_user_id
     AND m.status = 'active'
     AND m.role IN ('owner', 'member')
     AND m.role = js.actor_role
     AND m.epoch = js.actor_epoch
    WHERE js.workspace_id = p_workspace_id
      AND js.kind = 'family_allowances.grant'
      AND js.resource_id = p_program_id
      AND js.enabled = true
  ) THEN
    RETURN true;
  END IF;

  -- Disable any stale/mismatched schedules for this program before attaching a fresh eligible guardian
  UPDATE public.job_schedules
  SET enabled = false,
      updated_at = now(),
      revision = revision + 1
  WHERE workspace_id = p_workspace_id
    AND kind = 'family_allowances.grant'
    AND resource_id = p_program_id
    AND enabled = true;

  -- Pick deterministic earliest eligible active guardian
  SELECT ag.guardian_user_id AS user_id, m.role, m.epoch
    INTO v_guard
  FROM public.allowance_guardians AS ag
  JOIN public.memberships AS m
    ON m.workspace_id = ag.workspace_id
   AND m.user_id = ag.guardian_user_id
  WHERE ag.workspace_id = p_workspace_id
    AND ag.program_id = p_program_id
    AND ag.status = 'active'
    AND ag.revoked_at IS NULL
    AND m.status = 'active'
    AND m.role IN ('owner', 'member')
  ORDER BY ag.created_at ASC, ag.id ASC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  v_sched_key := 'allow_grant:' || replace(p_program_id::text, '-', '') || ':' || replace(v_guard.user_id::text, '-', '');

  INSERT INTO public.job_schedules (
    workspace_id,
    scope_id,
    owner_user_id,
    visibility,
    actor_user_id,
    actor_role,
    actor_epoch,
    kind,
    module_key,
    resource_id,
    schedule_key,
    interval_seconds,
    timezone,
    enabled,
    next_run_at
  )
  VALUES (
    v_prog.workspace_id,
    v_prog.scope_id,
    v_prog.owner_user_id,
    v_prog.visibility,
    v_guard.user_id,
    v_guard.role,
    v_guard.epoch,
    'family_allowances.grant',
    'family_allowances',
    v_prog.id,
    v_sched_key,
    86400,
    COALESCE(NULLIF(btrim(v_ws.timezone), ''), 'UTC'),
    true,
    now()
  )
  ON CONFLICT (workspace_id, scope_id, kind, resource_id, schedule_key) DO UPDATE
    SET actor_user_id = EXCLUDED.actor_user_id,
        actor_role = EXCLUDED.actor_role,
        actor_epoch = EXCLUDED.actor_epoch,
        timezone = EXCLUDED.timezone,
        enabled = true,
        next_run_at = LEAST(public.job_schedules.next_run_at, now()),
        updated_at = now(),
        revision = public.job_schedules.revision + 1;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.reconcile_allowance_program_schedule(uuid, uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- Coordinate workspace membership revocation, demotion-to-viewer, AND eligible role/epoch updates
-- with active guardian rows & recurring grant schedules (I5, I6)
CREATE FUNCTION app_rls.sync_allowance_guardians_on_membership_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prog_id uuid;
  v_affected_programs uuid[];
BEGIN
  IF NEW.status <> 'active' OR NEW.role NOT IN ('owner', 'member') THEN
    SELECT COALESCE(array_agg(DISTINCT program_id), ARRAY[]::uuid[])
      INTO v_affected_programs
    FROM public.allowance_guardians
    WHERE workspace_id = NEW.workspace_id
      AND guardian_user_id = NEW.user_id
      AND status = 'active';

    UPDATE public.allowance_guardians
    SET status = 'revoked',
        revoked_at = COALESCE(revoked_at, now()),
        updated_at = now(),
        revision = revision + 1
    WHERE workspace_id = NEW.workspace_id
      AND guardian_user_id = NEW.user_id
      AND status = 'active';

    UPDATE public.job_schedules
    SET enabled = false,
        updated_at = now(),
        revision = revision + 1
    WHERE workspace_id = NEW.workspace_id
      AND kind = 'family_allowances.grant'
      AND actor_user_id = NEW.user_id
      AND enabled = true;

    UPDATE public.job_outbox
    SET status = 'cancelled',
        cancelled_at = now(),
        cancel_reason = 'allowance_guardian_revoked',
        updated_at = now(),
        revision = revision + 1
    WHERE workspace_id = NEW.workspace_id
      AND kind = 'family_allowances.grant'
      AND actor_user_id = NEW.user_id
      AND status IN ('pending', 'dispatched', 'retry');

    -- Re-home affected recurring programs onto a remaining eligible active guardian (I6)
    FOREACH v_prog_id IN ARRAY v_affected_programs LOOP
      PERFORM app_rls.reconcile_allowance_program_schedule(NEW.workspace_id, v_prog_id);
    END LOOP;
  ELSIF NEW.role IS DISTINCT FROM OLD.role OR NEW.epoch IS DISTINCT FROM OLD.epoch THEN
    -- Eligible owner <-> member role/epoch transition: refresh enabled allowance schedules
    -- to live (role, epoch) so dispatch continues seamlessly without going stale (I6)
    UPDATE public.job_schedules
    SET actor_role = NEW.role,
        actor_epoch = NEW.epoch,
        updated_at = now(),
        revision = revision + 1
    WHERE workspace_id = NEW.workspace_id
      AND kind = 'family_allowances.grant'
      AND actor_user_id = NEW.user_id
      AND enabled = true;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.sync_allowance_guardians_on_membership_change()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER memberships_sync_allowance_guardians_trg
  AFTER UPDATE ON public.memberships
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.sync_allowance_guardians_on_membership_change();

-- =============================================================================
-- 7. Explicit AS RESTRICTIVE + ENABLE + FORCE ROW LEVEL SECURITY across all 4 tables
--    and allowance job metadata confidentiality on job_schedules/job_outbox/job_effects
-- =============================================================================

-- 7a. public.allowance_programs
SELECT app_rls.apply_domain_table_policies('public.allowance_programs'::regclass);
REVOKE ALL ON TABLE public.allowance_programs
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_delete ON public.allowance_programs;
REVOKE DELETE ON TABLE public.allowance_programs
  FROM tresorium_app, tresorium_worker;

CREATE POLICY rls_restrict_guardian_select ON public.allowance_programs
  AS RESTRICTIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (app_rls.is_active_allowance_guardian(workspace_id, id));

CREATE POLICY rls_restrict_guardian_insert ON public.allowance_programs
  AS RESTRICTIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (
    app_rls.verify_context(ARRAY['owner', 'member'])
    AND guardian_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_restrict_guardian_update ON public.allowance_programs
  AS RESTRICTIVE FOR UPDATE TO tresorium_app, tresorium_worker
  USING (app_rls.is_active_allowance_guardian(workspace_id, id))
  WITH CHECK (app_rls.is_active_allowance_guardian(workspace_id, id));

-- 7b. public.allowance_guardians
SELECT app_rls.apply_domain_table_policies('public.allowance_guardians'::regclass);
REVOKE ALL ON TABLE public.allowance_guardians
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_delete ON public.allowance_guardians;
REVOKE DELETE ON TABLE public.allowance_guardians
  FROM tresorium_app, tresorium_worker;

CREATE POLICY rls_restrict_guardian_select ON public.allowance_guardians
  AS RESTRICTIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (
    app_rls.verify_context(ARRAY['owner', 'member'])
    AND (
      (guardian_user_id = (SELECT app_rls.ctx_user_id()) AND status = 'active' AND revoked_at IS NULL)
      OR app_rls.is_active_allowance_guardian(workspace_id, program_id)
    )
  );

CREATE POLICY rls_restrict_guardian_insert ON public.allowance_guardians
  AS RESTRICTIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (
    app_rls.verify_context(ARRAY['owner', 'member'])
    AND assigned_by_user_id = (SELECT app_rls.ctx_user_id())
    AND app_rls.is_active_allowance_guardian(workspace_id, program_id)
  );

CREATE POLICY rls_restrict_guardian_update ON public.allowance_guardians
  AS RESTRICTIVE FOR UPDATE TO tresorium_app, tresorium_worker
  USING (
    app_rls.verify_context(ARRAY['owner', 'member'])
    AND app_rls.is_active_allowance_guardian(workspace_id, program_id)
  )
  WITH CHECK (
    app_rls.verify_context(ARRAY['owner', 'member'])
    AND (
      app_rls.is_active_allowance_guardian(workspace_id, program_id)
      OR (guardian_user_id = (SELECT app_rls.ctx_user_id()) AND status = 'revoked' AND revoked_at IS NOT NULL)
    )
  );

-- 7c. public.allowance_jars
SELECT app_rls.apply_domain_table_policies('public.allowance_jars'::regclass);
REVOKE ALL ON TABLE public.allowance_jars
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE POLICY rls_restrict_guardian_select ON public.allowance_jars
  AS RESTRICTIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (app_rls.is_active_allowance_guardian(workspace_id, program_id));

CREATE POLICY rls_restrict_guardian_insert ON public.allowance_jars
  AS RESTRICTIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (app_rls.is_active_allowance_guardian(workspace_id, program_id));

CREATE POLICY rls_restrict_guardian_update ON public.allowance_jars
  AS RESTRICTIVE FOR UPDATE TO tresorium_app, tresorium_worker
  USING (app_rls.is_active_allowance_guardian(workspace_id, program_id))
  WITH CHECK (app_rls.is_active_allowance_guardian(workspace_id, program_id));

CREATE POLICY rls_restrict_guardian_delete ON public.allowance_jars
  AS RESTRICTIVE FOR DELETE TO tresorium_app, tresorium_worker
  USING (app_rls.is_active_allowance_guardian(workspace_id, program_id));

-- 7d. public.allowance_entries
SELECT app_rls.apply_domain_table_policies('public.allowance_entries'::regclass);
REVOKE ALL ON TABLE public.allowance_entries
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_delete ON public.allowance_entries;
REVOKE DELETE ON TABLE public.allowance_entries
  FROM tresorium_app, tresorium_worker;

CREATE POLICY rls_restrict_guardian_select ON public.allowance_entries
  AS RESTRICTIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (app_rls.is_active_allowance_guardian(workspace_id, program_id));

CREATE POLICY rls_restrict_guardian_insert ON public.allowance_entries
  AS RESTRICTIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (app_rls.is_active_allowance_guardian(workspace_id, program_id));

CREATE POLICY rls_restrict_guardian_update ON public.allowance_entries
  AS RESTRICTIVE FOR UPDATE TO tresorium_app, tresorium_worker
  USING (app_rls.is_active_allowance_guardian(workspace_id, program_id))
  WITH CHECK (app_rls.is_active_allowance_guardian(workspace_id, program_id));

-- 7e. Protect shared allowance job metadata on job_schedules, job_outbox, and job_effects (I7)
CREATE POLICY rls_restrict_allowance_job_select ON public.job_schedules
  AS RESTRICTIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (
    kind <> 'family_allowances.grant'
    OR app_rls.is_active_allowance_guardian(workspace_id, resource_id)
  );

CREATE POLICY rls_restrict_allowance_job_insert ON public.job_schedules
  AS RESTRICTIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (
    kind <> 'family_allowances.grant'
    OR app_rls.is_active_allowance_guardian(workspace_id, resource_id)
  );

CREATE POLICY rls_restrict_allowance_job_update ON public.job_schedules
  AS RESTRICTIVE FOR UPDATE TO tresorium_app, tresorium_worker
  USING (
    kind <> 'family_allowances.grant'
    OR app_rls.is_active_allowance_guardian(workspace_id, resource_id)
  )
  WITH CHECK (
    kind <> 'family_allowances.grant'
    OR app_rls.is_active_allowance_guardian(workspace_id, resource_id)
  );

CREATE POLICY rls_restrict_allowance_job_select ON public.job_outbox
  AS RESTRICTIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (
    kind <> 'family_allowances.grant'
    OR app_rls.is_active_allowance_guardian(workspace_id, resource_id)
  );

CREATE POLICY rls_restrict_allowance_job_insert ON public.job_outbox
  AS RESTRICTIVE FOR INSERT TO tresorium_app, tresorium_worker
  WITH CHECK (
    kind <> 'family_allowances.grant'
    OR app_rls.is_active_allowance_guardian(workspace_id, resource_id)
  );

CREATE POLICY rls_restrict_allowance_job_update ON public.job_outbox
  AS RESTRICTIVE FOR UPDATE TO tresorium_app, tresorium_worker
  USING (
    kind <> 'family_allowances.grant'
    OR app_rls.is_active_allowance_guardian(workspace_id, resource_id)
  )
  WITH CHECK (
    kind <> 'family_allowances.grant'
    OR app_rls.is_active_allowance_guardian(workspace_id, resource_id)
  );

CREATE POLICY rls_restrict_allowance_job_select ON public.job_effects
  AS RESTRICTIVE FOR SELECT TO tresorium_app, tresorium_worker
  USING (
    kind <> 'family_allowances.grant'
    OR app_rls.is_active_allowance_guardian(workspace_id, resource_id)
  );

-- =============================================================================
-- 8. Narrow SECURITY DEFINER helpers for sanitized cross-guardian checks,
--    live export authorization tracking, restore emptiness gate, & job control
-- =============================================================================

-- Sanitized linked-transaction check for rollback/void/mutation guards (C2):
-- returns ONLY matching transaction IDs in a caller-readable scope (ZERO program/entry details).
CREATE FUNCTION app_rls.has_reconciled_allowance_links(
  p_scope_id uuid,
  p_tx_ids uuid[]
)
RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(
    (
      SELECT array_agg(DISTINCT ae.transaction_id ORDER BY ae.transaction_id ASC)
      FROM public.allowance_entries AS ae
      JOIN public.scopes AS s
        ON s.workspace_id = ae.workspace_id
       AND s.id = ae.scope_id
      WHERE ae.workspace_id = app_rls.ctx_workspace_id()
        AND app_rls.verify_context(ARRAY['owner', 'member', 'viewer'])
        AND (
          s.visibility = 'shared'
          OR (s.visibility = 'private' AND s.owner_user_id = app_rls.ctx_user_id())
        )
        AND (p_scope_id IS NULL OR ae.scope_id = p_scope_id)
        AND ae.state = 'reconciled'
        AND ae.transaction_id = ANY(p_tx_ids)
    ),
    ARRAY[]::uuid[]
  );
$$;

REVOKE ALL ON FUNCTION app_rls.has_reconciled_allowance_links(uuid, uuid[])
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.has_reconciled_allowance_links(uuid, uuid[])
  TO tresorium_app, tresorium_worker;

-- Counts eligible active guardians (joined with active owner/member membership) for last-guardian check (I5)
CREATE FUNCTION app_rls.count_eligible_active_guardians(
  p_program_id uuid
)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN p_program_id IS NULL
      OR NOT app_rls.is_active_allowance_guardian(app_rls.ctx_workspace_id(), p_program_id)
    THEN 0
    ELSE (
      SELECT count(*)::integer
      FROM public.allowance_guardians AS ag
      JOIN public.memberships AS m
        ON m.workspace_id = ag.workspace_id
       AND m.user_id = ag.guardian_user_id
      WHERE ag.workspace_id = app_rls.ctx_workspace_id()
        AND ag.program_id = p_program_id
        AND ag.status = 'active'
        AND ag.revoked_at IS NULL
        AND m.status = 'active'
        AND m.role IN ('owner', 'member')
    )
  END;
$$;

REVOKE ALL ON FUNCTION app_rls.count_eligible_active_guardians(uuid)
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.count_eligible_active_guardians(uuid)
  TO tresorium_app, tresorium_worker;

-- Live guardian authorization fingerprint for portable export revocation checks (I4)
CREATE FUNCTION app_rls.live_allowance_guardian_fingerprint()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN NOT app_rls.verify_context(ARRAY['owner', 'member', 'viewer'])
    THEN NULL::text
    ELSE COALESCE(
      (
        SELECT string_agg(
          ag.program_id::text || ':' || ag.revision::text,
          ',' ORDER BY ag.program_id ASC
        )
        FROM public.allowance_guardians AS ag
        JOIN public.memberships AS m
          ON m.workspace_id = ag.workspace_id
         AND m.user_id = ag.guardian_user_id
        WHERE ag.workspace_id = app_rls.ctx_workspace_id()
          AND ag.guardian_user_id = app_rls.ctx_user_id()
          AND ag.status = 'active'
          AND ag.revoked_at IS NULL
          AND m.status = 'active'
          AND m.role IN ('owner', 'member')
      ),
      ''
    )
  END;
$$;

REVOKE ALL ON FUNCTION app_rls.live_allowance_guardian_fingerprint()
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.live_allowance_guardian_fingerprint()
  TO tresorium_app, tresorium_worker;

-- Dedicated bootstrap-pool counterpart for exportAll live guardian revocation checks
-- so live checks NEVER acquire a second connection from scopePool (prevents max:1 self-deadlock).
CREATE FUNCTION app_bootstrap.live_allowance_guardian_fingerprint(
  p_workspace_id uuid,
  p_user_id uuid
)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN p_workspace_id IS NULL OR p_user_id IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM public.memberships AS m
        WHERE m.workspace_id = p_workspace_id
          AND m.user_id = p_user_id
          AND m.status = 'active'
          AND m.role IN ('owner', 'member', 'viewer')
      )
    THEN NULL::text
    ELSE COALESCE(
      (
        SELECT string_agg(
          ag.program_id::text || ':' || ag.revision::text,
          ',' ORDER BY ag.program_id ASC
        )
        FROM public.allowance_guardians AS ag
        JOIN public.memberships AS m
          ON m.workspace_id = ag.workspace_id
         AND m.user_id = ag.guardian_user_id
        WHERE ag.workspace_id = p_workspace_id
          AND ag.guardian_user_id = p_user_id
          AND ag.status = 'active'
          AND ag.revoked_at IS NULL
          AND m.status = 'active'
          AND m.role IN ('owner', 'member')
      ),
      ''
    )
  END;
$$;

REVOKE ALL ON FUNCTION app_bootstrap.live_allowance_guardian_fingerprint(uuid, uuid)
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_bootstrap.live_allowance_guardian_fingerprint(uuid, uuid)
  TO tresorium_bootstrap;

-- Narrow boolean-only emptiness check for restore (prevents unassigned owners from overwriting workspaces with hidden shared allowance programs) (I11)
CREATE FUNCTION app_rls.workspace_has_hidden_allowance_data()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    app_rls.verify_context(ARRAY['owner', 'member'])
    AND EXISTS (
      SELECT 1
      FROM public.allowance_programs AS ap
      WHERE ap.workspace_id = app_rls.ctx_workspace_id()
      LIMIT 1
    );
$$;

REVOKE ALL ON FUNCTION app_rls.workspace_has_hidden_allowance_data()
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.workspace_has_hidden_allowance_data()
  TO tresorium_app, tresorium_worker;

-- Narrow SECURITY DEFINER locking check for guardian assignment (I5):
-- Allows BOTH owner and member guardians to take FOR SHARE on the target membership row
-- without being blocked by the owner-only UPDATE RLS policy on public.memberships.
CREATE FUNCTION app_rls.lock_eligible_allowance_guardian_membership(
  p_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_user_id IS NULL OR NOT app_rls.verify_context(ARRAY['owner', 'member']) THEN
    RETURN false;
  END IF;

  PERFORM 1
  FROM public.memberships AS m
  WHERE m.workspace_id = app_rls.ctx_workspace_id()
    AND m.user_id = p_user_id
    AND m.status = 'active'
    AND m.role IN ('owner', 'member')
  FOR SHARE;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.lock_eligible_allowance_guardian_membership(uuid)
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.lock_eligible_allowance_guardian_membership(uuid)
  TO tresorium_app, tresorium_worker;

-- Narrow helper for toggling workspace allowance schedules when family_allowances module
-- is disabled or re-enabled (even by an unassigned owner, without leaking any program IDs OR counts!) (I6/I7)
CREATE FUNCTION app_rls.sync_workspace_allowance_schedules(
  p_enabled boolean
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_caller uuid;
  v_role text;
  v_prog_id uuid;
BEGIN
  v_ws := app_rls.ctx_workspace_id();
  v_caller := app_rls.ctx_user_id();
  v_role := app_rls.ctx_role();

  IF v_ws IS NULL OR v_caller IS NULL OR NOT app_rls.verify_context(ARRAY['owner', 'member']) THEN
    RETURN;
  END IF;

  IF NOT p_enabled THEN
    UPDATE public.job_schedules
    SET enabled = false,
        updated_at = now(),
        revision = revision + 1
    WHERE workspace_id = v_ws
      AND kind = 'family_allowances.grant'
      AND enabled = true
      AND (actor_user_id = v_caller OR v_role = 'owner');
    RETURN;
  END IF;

  -- Re-enable/reconcile schedules: owners reconcile ALL recurring workspace programs
  -- without inspecting hidden program details or returning hidden counts;
  -- members reconcile only their guarded programs.
  FOR v_prog_id IN
    SELECT ap.id
    FROM public.allowance_programs AS ap
    WHERE ap.workspace_id = v_ws
      AND ap.archived_at IS NULL
      AND ap.cadence <> 'none'
      AND ap.default_grant_minor IS NOT NULL
      AND ap.next_on IS NOT NULL
      AND (
        v_role = 'owner'
        OR EXISTS (
          SELECT 1
          FROM public.allowance_guardians AS ag
          WHERE ag.workspace_id = ap.workspace_id
            AND ag.program_id = ap.id
            AND ag.guardian_user_id = v_caller
            AND ag.status = 'active'
            AND ag.revoked_at IS NULL
        )
      )
  LOOP
    PERFORM app_rls.reconcile_allowance_program_schedule(v_ws, v_prog_id);
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.sync_workspace_allowance_schedules(boolean)
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.sync_workspace_allowance_schedules(boolean)
  TO tresorium_app, tresorium_worker;

CREATE FUNCTION app_rls.cancel_revoked_allowance_guardian_jobs(
  p_program_id uuid,
  p_revoked_user_id uuid
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ws uuid;
  v_caller uuid;
  v_sched_count integer := 0;
  v_outbox_count integer := 0;
BEGIN
  v_ws := app_rls.ctx_workspace_id();
  v_caller := app_rls.ctx_user_id();

  IF v_ws IS NULL OR v_caller IS NULL OR p_program_id IS NULL OR p_revoked_user_id IS NULL THEN
    RETURN 0;
  END IF;

  IF NOT app_rls.verify_context(ARRAY['owner', 'member']) THEN
    RETURN 0;
  END IF;

  -- Target user must actually be revoked on this program in the caller's workspace
  IF NOT EXISTS (
    SELECT 1
    FROM public.allowance_guardians AS ag
    WHERE ag.workspace_id = v_ws
      AND ag.program_id = p_program_id
      AND ag.guardian_user_id = p_revoked_user_id
      AND ag.status = 'revoked'
      AND ag.revoked_at IS NOT NULL
  ) THEN
    RETURN 0;
  END IF;

  -- Caller must be an active guardian of the program OR the self-revoking user
  IF NOT (
    app_rls.is_active_allowance_guardian(v_ws, p_program_id)
    OR v_caller = p_revoked_user_id
  ) THEN
    RETURN 0;
  END IF;

  UPDATE public.job_schedules
  SET enabled = false,
      updated_at = now(),
      revision = revision + 1
  WHERE workspace_id = v_ws
    AND kind = 'family_allowances.grant'
    AND resource_id = p_program_id
    AND actor_user_id = p_revoked_user_id
    AND enabled = true;
  GET DIAGNOSTICS v_sched_count = ROW_COUNT;

  UPDATE public.job_outbox
  SET status = 'cancelled',
      cancelled_at = now(),
      cancel_reason = 'allowance_guardian_revoked',
      updated_at = now(),
      revision = revision + 1
  WHERE workspace_id = v_ws
    AND kind = 'family_allowances.grant'
    AND resource_id = p_program_id
    AND actor_user_id = p_revoked_user_id
    AND status IN ('pending', 'dispatched', 'retry');
  GET DIAGNOSTICS v_outbox_count = ROW_COUNT;

  -- Re-home recurring grant schedule onto a remaining eligible active guardian
  -- (works for BOTH revocation by another guardian AND self-revocation!) (I6)
  PERFORM app_rls.reconcile_allowance_program_schedule(v_ws, p_program_id);

  RETURN v_sched_count + v_outbox_count;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.cancel_revoked_allowance_guardian_jobs(uuid, uuid)
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_rls.cancel_revoked_allowance_guardian_jobs(uuid, uuid)
  TO tresorium_app, tresorium_worker;
