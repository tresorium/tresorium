-- 066_subscription_splits_and_reminders.sql: Recurring subscription cost splits,
-- participant shares, idempotent period accrual ledger, per-user BLIK phone on
-- public.user_ui_preferences, and least-privilege worker discovery helper.
--
-- Security & Integrity invariants:
-- - Strict same-scope composite FKs to public.scopes, public.subscriptions,
--   public.local_parties, and public.personal_loans (ON DELETE RESTRICT).
-- - ENABLE + FORCE RLS via app_rls.apply_domain_table_policies on all 4 new tables,
--   plus explicit REVOKE ALL from PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit.
-- - Immutability triggers on identity, scope, FK linkage, and append-only accrual rows.
-- - Per-user blik_phone lives ONLY on public.user_ui_preferences (excluded from portable export).
-- - app_worker.list_due_subscription_splits returns ONLY opaque routing columns
--   (zero payee/alias/PII leakage) and is executable ONLY by tresorium_worker.

-- =============================================================================
-- 1. public.subscription_splits
-- =============================================================================

CREATE TABLE public.subscription_splits (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT subscription_splits_visibility_check CHECK (visibility IN ('private', 'shared')),
  subscription_id uuid NOT NULL,
  split_mode text NOT NULL
    CONSTRAINT subscription_splits_split_mode_check CHECK (
      split_mode IN ('equal', 'exact', 'shares')
    ),
  owner_included boolean NOT NULL DEFAULT true,
  owner_share_weight integer NULL
    CONSTRAINT subscription_splits_owner_share_weight_check CHECK (
      owner_share_weight IS NULL OR owner_share_weight BETWEEN 1 AND 10000
    ),
  due_offset_days smallint NOT NULL DEFAULT 7
    CONSTRAINT subscription_splits_due_offset_days_check CHECK (
      due_offset_days BETWEEN 0 AND 60
    ),
  auto_accrue boolean NOT NULL DEFAULT true,
  enabled boolean NOT NULL DEFAULT true,
  next_accrual_on date NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT subscription_splits_revision_check CHECK (revision >= 1),

  CONSTRAINT subscription_splits_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT subscription_splits_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT subscription_splits_ws_scope_owner_vis_sub_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, subscription_id, id),
  CONSTRAINT subscription_splits_ws_scope_subscription_unique
    UNIQUE (workspace_id, scope_id, subscription_id),
  CONSTRAINT subscription_splits_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT subscription_splits_subscription_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, subscription_id)
    REFERENCES public.subscriptions(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX subscription_splits_scope_fk_idx
  ON public.subscription_splits (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX subscription_splits_subscription_fk_idx
  ON public.subscription_splits (workspace_id, scope_id, owner_user_id, visibility, subscription_id);

CREATE INDEX subscription_splits_auto_accrue_idx
  ON public.subscription_splits (workspace_id, scope_id, subscription_id)
  WHERE enabled = true AND auto_accrue = true;

CREATE INDEX subscription_splits_due_cursor_idx
  ON public.subscription_splits (next_accrual_on ASC, id ASC)
  WHERE enabled = true AND auto_accrue = true;

CREATE FUNCTION app_rls.enforce_subscription_split_immutability()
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
     OR NEW.subscription_id IS DISTINCT FROM OLD.subscription_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Subscription split identity, scope, subscription_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_subscription_split_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER subscription_splits_immutable_trg
  BEFORE UPDATE ON public.subscription_splits
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_subscription_split_immutability();

SELECT app_rls.apply_domain_table_policies('public.subscription_splits'::regclass);
REVOKE ALL ON TABLE public.subscription_splits
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 2. public.subscription_split_participants
-- =============================================================================

CREATE TABLE public.subscription_split_participants (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT subscription_split_participants_visibility_check CHECK (visibility IN ('private', 'shared')),
  split_id uuid NOT NULL,
  party_id uuid NOT NULL,
  exact_minor bigint NULL
    CONSTRAINT subscription_split_participants_exact_minor_check CHECK (
      exact_minor IS NULL OR exact_minor > 0
    ),
  share_weight integer NULL
    CONSTRAINT subscription_split_participants_share_weight_check CHECK (
      share_weight IS NULL OR share_weight BETWEEN 1 AND 10000
    ),
  sort_order smallint NOT NULL DEFAULT 0
    CONSTRAINT subscription_split_participants_sort_order_check CHECK (sort_order >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT subscription_split_participants_revision_check CHECK (revision >= 1),

  CONSTRAINT subscription_split_participants_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT subscription_split_participants_ws_scope_split_party_unique
    UNIQUE (workspace_id, scope_id, split_id, party_id),
  CONSTRAINT subscription_split_participants_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT subscription_split_participants_split_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, split_id)
    REFERENCES public.subscription_splits(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT subscription_split_participants_party_fk
    FOREIGN KEY (workspace_id, scope_id, party_id)
    REFERENCES public.local_parties(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX subscription_split_participants_scope_fk_idx
  ON public.subscription_split_participants (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX subscription_split_participants_split_fk_idx
  ON public.subscription_split_participants (
    workspace_id, scope_id, owner_user_id, visibility, split_id, sort_order ASC, id ASC
  );

CREATE INDEX subscription_split_participants_party_fk_idx
  ON public.subscription_split_participants (workspace_id, scope_id, party_id);

CREATE FUNCTION app_rls.enforce_subscription_split_participant_immutability()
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
     OR NEW.split_id IS DISTINCT FROM OLD.split_id
     OR NEW.party_id IS DISTINCT FROM OLD.party_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Subscription split participant identity, scope, split_id, party_id, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_subscription_split_participant_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER subscription_split_participants_immutable_trg
  BEFORE UPDATE ON public.subscription_split_participants
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_subscription_split_participant_immutability();

SELECT app_rls.apply_domain_table_policies('public.subscription_split_participants'::regclass);
REVOKE ALL ON TABLE public.subscription_split_participants
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. public.subscription_split_accruals
-- =============================================================================

CREATE TABLE public.subscription_split_accruals (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT subscription_split_accruals_visibility_check CHECK (visibility IN ('private', 'shared')),
  subscription_id uuid NOT NULL,
  split_id uuid NOT NULL,
  period_key text NOT NULL
    CONSTRAINT subscription_split_accruals_period_key_check CHECK (
      period_key ~ '^\d{4}-\d{2}-\d{2}$'
    ),
  occurred_on date NOT NULL,
  due_on date NOT NULL,
  total_minor bigint NOT NULL
    CONSTRAINT subscription_split_accruals_total_minor_check CHECK (total_minor > 0),
  own_minor bigint NOT NULL
    CONSTRAINT subscription_split_accruals_own_minor_check CHECK (own_minor >= 0),
  currency text NOT NULL
    CONSTRAINT subscription_split_accruals_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  trigger_source text NOT NULL
    CONSTRAINT subscription_split_accruals_trigger_source_check CHECK (
      trigger_source IN ('scheduled', 'manual')
    ),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT subscription_split_accruals_own_le_total_check CHECK (
    own_minor <= total_minor
  ),
  CONSTRAINT subscription_split_accruals_due_on_check CHECK (
    due_on >= occurred_on
  ),
  CONSTRAINT subscription_split_accruals_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT subscription_split_accruals_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT subscription_split_accruals_ws_scope_sub_period_unique
    UNIQUE (workspace_id, scope_id, subscription_id, period_key),
  CONSTRAINT subscription_split_accruals_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT subscription_split_accruals_subscription_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, subscription_id)
    REFERENCES public.subscriptions(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT subscription_split_accruals_split_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, subscription_id, split_id)
    REFERENCES public.subscription_splits(workspace_id, scope_id, owner_user_id, visibility, subscription_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX subscription_split_accruals_scope_fk_idx
  ON public.subscription_split_accruals (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX subscription_split_accruals_subscription_fk_idx
  ON public.subscription_split_accruals (
    workspace_id, scope_id, owner_user_id, visibility, subscription_id, occurred_on DESC, id DESC
  );

CREATE INDEX subscription_split_accruals_split_fk_idx
  ON public.subscription_split_accruals (
    workspace_id, scope_id, owner_user_id, visibility, subscription_id, split_id
  );

CREATE FUNCTION app_rls.enforce_subscription_split_accrual_immutability()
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
     OR NEW.subscription_id IS DISTINCT FROM OLD.subscription_id
     OR NEW.split_id IS DISTINCT FROM OLD.split_id
     OR NEW.period_key IS DISTINCT FROM OLD.period_key
     OR NEW.occurred_on IS DISTINCT FROM OLD.occurred_on
     OR NEW.due_on IS DISTINCT FROM OLD.due_on
     OR NEW.total_minor IS DISTINCT FROM OLD.total_minor
     OR NEW.own_minor IS DISTINCT FROM OLD.own_minor
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.trigger_source IS DISTINCT FROM OLD.trigger_source
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Subscription split accrual rows are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_subscription_split_accrual_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER subscription_split_accruals_immutable_trg
  BEFORE UPDATE ON public.subscription_split_accruals
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_subscription_split_accrual_immutability();

SELECT app_rls.apply_domain_table_policies('public.subscription_split_accruals'::regclass);
REVOKE ALL ON TABLE public.subscription_split_accruals
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 4. public.subscription_split_accrual_items
-- =============================================================================

CREATE TABLE public.subscription_split_accrual_items (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT subscription_split_accrual_items_visibility_check CHECK (visibility IN ('private', 'shared')),
  accrual_id uuid NOT NULL,
  personal_loan_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT subscription_split_accrual_items_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT subscription_split_accrual_items_ws_scope_accrual_loan_unique
    UNIQUE (workspace_id, scope_id, accrual_id, personal_loan_id),
  CONSTRAINT subscription_split_accrual_items_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT subscription_split_accrual_items_accrual_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, accrual_id)
    REFERENCES public.subscription_split_accruals(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT subscription_split_accrual_items_personal_loan_fk
    FOREIGN KEY (workspace_id, scope_id, personal_loan_id)
    REFERENCES public.personal_loans(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX subscription_split_accrual_items_scope_fk_idx
  ON public.subscription_split_accrual_items (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX subscription_split_accrual_items_accrual_fk_idx
  ON public.subscription_split_accrual_items (workspace_id, scope_id, owner_user_id, visibility, accrual_id);

CREATE INDEX subscription_split_accrual_items_personal_loan_fk_idx
  ON public.subscription_split_accrual_items (workspace_id, scope_id, personal_loan_id);

CREATE FUNCTION app_rls.enforce_subscription_split_accrual_item_immutability()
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
     OR NEW.accrual_id IS DISTINCT FROM OLD.accrual_id
     OR NEW.personal_loan_id IS DISTINCT FROM OLD.personal_loan_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Subscription split accrual item rows are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_subscription_split_accrual_item_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER subscription_split_accrual_items_immutable_trg
  BEFORE UPDATE ON public.subscription_split_accrual_items
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_subscription_split_accrual_item_immutability();

SELECT app_rls.apply_domain_table_policies('public.subscription_split_accrual_items'::regclass);
REVOKE ALL ON TABLE public.subscription_split_accrual_items
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 5. Per-user BLIK phone on public.user_ui_preferences (excluded from export)
-- =============================================================================

ALTER TABLE public.user_ui_preferences
  ADD COLUMN blik_phone text NULL
    CONSTRAINT user_ui_preferences_blik_phone_check CHECK (
      blik_phone IS NULL OR blik_phone ~ '^\+?[0-9]{9,15}$'
    );

-- =============================================================================
-- 6. Narrow app_worker helper for due subscription split discovery
--    (tresorium_worker ONLY; returns ONLY opaque routing UUIDs & actor context)
-- =============================================================================

CREATE FUNCTION app_worker.list_due_subscription_splits(
  p_limit integer DEFAULT 100,
  p_after_due_on date DEFAULT NULL,
  p_after_id uuid DEFAULT NULL,
  p_now timestamptz DEFAULT now()
)
RETURNS TABLE (
  subscription_id uuid,
  split_id uuid,
  workspace_id uuid,
  scope_id uuid,
  owner_user_id uuid,
  visibility text,
  due_on date,
  actor_user_id uuid,
  actor_role text,
  actor_epoch bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    sp.subscription_id,
    sp.id AS split_id,
    sp.workspace_id,
    sp.scope_id,
    sp.owner_user_id,
    sp.visibility,
    COALESCE(sp.next_accrual_on, s.next_due_on) AS due_on,
    m.user_id AS actor_user_id,
    m.role AS actor_role,
    m.epoch AS actor_epoch
  FROM public.subscription_splits AS sp
  JOIN public.subscriptions AS s
    ON s.workspace_id = sp.workspace_id
   AND s.scope_id = sp.scope_id
   AND s.owner_user_id = sp.owner_user_id
   AND s.visibility = sp.visibility
   AND s.id = sp.subscription_id
  JOIN public.workspaces AS w
    ON w.id = sp.workspace_id
  JOIN LATERAL (
    SELECT mem.user_id, mem.role, mem.epoch
    FROM public.memberships AS mem
    WHERE mem.workspace_id = sp.workspace_id
      AND mem.status = 'active'
      AND mem.role IN ('owner', 'member')
      AND (
        (sp.visibility = 'private' AND mem.user_id = sp.owner_user_id)
        OR sp.visibility = 'shared'
      )
    ORDER BY
      CASE
        WHEN mem.user_id = sp.owner_user_id THEN 0
        WHEN mem.role = 'owner' THEN 1
        ELSE 2
      END,
      mem.user_id ASC
    LIMIT 1
  ) AS m ON true
  WHERE sp.enabled = true
    AND sp.auto_accrue = true
    AND s.status = 'active'
    AND w.enabled_modules ? 'subscriptions_cards'
    AND w.enabled_modules ? 'personal_loans'
    AND COALESCE(sp.next_accrual_on, s.next_due_on) <= (COALESCE(p_now, now()) AT TIME ZONE w.timezone)::date
    AND NOT EXISTS (
      SELECT 1
      FROM public.account_entitlements AS ae
      WHERE ae.owner_user_id = w.billing_owner_user_id
        AND (
          ae.status IN ('suspended', 'expired')
          OR (
            ae.expires_at IS NOT NULL
            AND ae.expires_at <= COALESCE(p_now, now())
          )
        )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.subscription_split_accruals AS a
      WHERE a.workspace_id = sp.workspace_id
        AND a.scope_id = sp.scope_id
        AND a.subscription_id = sp.subscription_id
        AND a.period_key = to_char(COALESCE(sp.next_accrual_on, s.next_due_on), 'YYYY-MM-DD')
    )
    AND (
      p_after_due_on IS NULL
      OR COALESCE(sp.next_accrual_on, s.next_due_on) > p_after_due_on
      OR (
        COALESCE(sp.next_accrual_on, s.next_due_on) = p_after_due_on
        AND (p_after_id IS NULL OR sp.id > p_after_id)
      )
    )
  ORDER BY COALESCE(sp.next_accrual_on, s.next_due_on) ASC, sp.id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
$$;

REVOKE ALL ON FUNCTION app_worker.list_due_subscription_splits(integer, date, uuid, timestamptz)
  FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_worker.list_due_subscription_splits(integer, date, uuid, timestamptz)
  TO tresorium_worker;
