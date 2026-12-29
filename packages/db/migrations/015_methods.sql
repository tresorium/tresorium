-- 015_methods.sql: RLS-protected M2-07 payment methods (cards, wallets, PayPal, standing orders)
-- and M2-08-ready subscriptions & renewal/card-expiry alert tables, plus optional same-scope
-- payment_method_id linkage on public.transactions so account re-linking preserves history.

-- =============================================================================
-- 0. Strengthen public.accounts unique key for 5-column same-scope composite FKs
-- =============================================================================

ALTER TABLE public.accounts
  ADD CONSTRAINT accounts_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id);

-- =============================================================================
-- 1. public.payment_methods (NEVER stores PAN, CVV/CVC, or PIN — at most ASCII last4 & YYYY-MM)
-- =============================================================================

CREATE TABLE public.payment_methods (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT payment_methods_visibility_check CHECK (visibility IN ('private', 'shared')),
  account_id uuid NOT NULL,
  holder_user_id uuid NOT NULL,
  label text NOT NULL
    CONSTRAINT payment_methods_label_check CHECK (length(btrim(label)) BETWEEN 1 AND 120),
  kind text NOT NULL
    CONSTRAINT payment_methods_kind_check CHECK (
      kind IN ('physical', 'virtual', 'apple_pay', 'google_pay', 'paypal', 'standing_order')
    ),
  last4 text NULL
    CONSTRAINT payment_methods_last4_ascii_check CHECK (
      last4 IS NULL OR last4 ~ '^[0-9]{4}$'
    ),
  expiry_month text NULL
    CONSTRAINT payment_methods_expiry_month_check CHECK (
      expiry_month IS NULL OR expiry_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
    ),
  archived_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT payment_methods_revision_check CHECK (revision >= 1),
  CONSTRAINT payment_methods_private_holder_check CHECK (
    visibility <> 'private' OR holder_user_id = owner_user_id
  ),
  CONSTRAINT payment_methods_card_last4_required_check CHECK (
    kind NOT IN ('physical', 'virtual') OR last4 IS NOT NULL
  ),
  CONSTRAINT payment_methods_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT payment_methods_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT payment_methods_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT payment_methods_account_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, account_id)
    REFERENCES public.accounts(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT payment_methods_holder_fk
    FOREIGN KEY (workspace_id, holder_user_id)
    REFERENCES public.memberships(workspace_id, user_id)
    ON DELETE RESTRICT
);

CREATE INDEX payment_methods_scope_fk_idx
  ON public.payment_methods (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX payment_methods_ws_scope_account_idx
  ON public.payment_methods (workspace_id, scope_id, account_id);

CREATE INDEX payment_methods_ws_holder_idx
  ON public.payment_methods (workspace_id, holder_user_id);

CREATE INDEX payment_methods_ws_scope_active_idx
  ON public.payment_methods (workspace_id, scope_id, created_at ASC, id ASC)
  WHERE archived_at IS NULL;

CREATE INDEX payment_methods_expiry_idx
  ON public.payment_methods (workspace_id, scope_id, expiry_month)
  WHERE archived_at IS NULL AND expiry_month IS NOT NULL;

CREATE FUNCTION app_rls.enforce_payment_method_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Payment method id and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_payment_method_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER payment_methods_immutable_trg
  BEFORE UPDATE ON public.payment_methods
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_payment_method_immutability();

SELECT app_rls.apply_domain_table_policies('public.payment_methods'::regclass);
REVOKE ALL ON TABLE public.payment_methods
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 2. public.subscriptions (M2-08 ready, strictly bound to same-scope payment_method_id)
-- =============================================================================

CREATE TABLE public.subscriptions (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT subscriptions_visibility_check CHECK (visibility IN ('private', 'shared')),
  payment_method_id uuid NOT NULL,
  payee text NOT NULL
    CONSTRAINT subscriptions_payee_check CHECK (length(btrim(payee)) BETWEEN 1 AND 240),
  label text NOT NULL
    CONSTRAINT subscriptions_label_check CHECK (length(btrim(label)) BETWEEN 1 AND 120),
  amount_minor bigint NOT NULL
    CONSTRAINT subscriptions_amount_minor_check CHECK (amount_minor > 0),
  currency text NOT NULL
    CONSTRAINT subscriptions_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  cadence text NOT NULL
    CONSTRAINT subscriptions_cadence_check CHECK (
      cadence IN ('weekly', 'monthly', 'quarterly', 'yearly')
    ),
  anchor_day smallint NOT NULL
    CONSTRAINT subscriptions_anchor_day_check CHECK (anchor_day BETWEEN 1 AND 31),
  anchor_month smallint NULL
    CONSTRAINT subscriptions_anchor_month_check CHECK (
      anchor_month IS NULL OR anchor_month BETWEEN 1 AND 12
    ),
  next_due_on date NOT NULL,
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT subscriptions_status_check CHECK (status IN ('active', 'paused', 'cancelled')),
  source text NOT NULL DEFAULT 'manual'
    CONSTRAINT subscriptions_source_check CHECK (source IN ('manual', 'detected')),
  notes text NULL
    CONSTRAINT subscriptions_notes_check CHECK (notes IS NULL OR length(notes) <= 500),
  cancelled_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT subscriptions_revision_check CHECK (revision >= 1),
  CONSTRAINT subscriptions_cancelled_at_check CHECK (
    (status = 'cancelled') = (cancelled_at IS NOT NULL)
  ),
  CONSTRAINT subscriptions_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT subscriptions_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT subscriptions_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT subscriptions_payment_method_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, payment_method_id)
    REFERENCES public.payment_methods(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX subscriptions_scope_fk_idx
  ON public.subscriptions (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX subscriptions_ws_scope_method_idx
  ON public.subscriptions (workspace_id, scope_id, payment_method_id);

CREATE INDEX subscriptions_ws_scope_due_idx
  ON public.subscriptions (workspace_id, scope_id, next_due_on ASC, id ASC)
  WHERE status = 'active';

CREATE FUNCTION app_rls.enforce_subscription_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Subscription id and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_subscription_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER subscriptions_immutable_trg
  BEFORE UPDATE ON public.subscriptions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_subscription_immutability();

SELECT app_rls.apply_domain_table_policies('public.subscriptions'::regclass);
REVOKE ALL ON TABLE public.subscriptions
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. public.subscription_alerts (M2-08 ready renewal & card expiry alert deduplication)
-- =============================================================================

CREATE TABLE public.subscription_alerts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT subscription_alerts_visibility_check CHECK (visibility IN ('private', 'shared')),
  subscription_id uuid NULL,
  payment_method_id uuid NULL,
  alert_kind text NOT NULL
    CONSTRAINT subscription_alerts_kind_check CHECK (
      alert_kind IN ('subscription_renewal', 'card_expiry')
    ),
  target_date date NOT NULL,
  window_days smallint NOT NULL
    CONSTRAINT subscription_alerts_window_days_check CHECK (window_days IN (30, 7, 1)),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT subscription_alerts_status_check CHECK (status IN ('pending', 'sent', 'cancelled')),
  triggered_at timestamptz NULL,
  cancelled_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT subscription_alerts_revision_check CHECK (revision >= 1),
  CONSTRAINT subscription_alerts_target_binding_check CHECK (
    (alert_kind = 'subscription_renewal' AND subscription_id IS NOT NULL)
    OR (alert_kind = 'card_expiry' AND payment_method_id IS NOT NULL AND subscription_id IS NULL)
  ),
  CONSTRAINT subscription_alerts_status_timestamps_check CHECK (
    (status <> 'cancelled' OR cancelled_at IS NOT NULL)
    AND (status <> 'sent' OR triggered_at IS NOT NULL)
  ),
  CONSTRAINT subscription_alerts_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT subscription_alerts_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT subscription_alerts_subscription_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, subscription_id)
    REFERENCES public.subscriptions(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT subscription_alerts_payment_method_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, payment_method_id)
    REFERENCES public.payment_methods(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT
);

CREATE INDEX subscription_alerts_scope_fk_idx
  ON public.subscription_alerts (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX subscription_alerts_subscription_idx
  ON public.subscription_alerts (workspace_id, scope_id, subscription_id)
  WHERE subscription_id IS NOT NULL;

CREATE INDEX subscription_alerts_payment_method_idx
  ON public.subscription_alerts (workspace_id, scope_id, payment_method_id)
  WHERE payment_method_id IS NOT NULL;

CREATE UNIQUE INDEX subscription_alerts_renewal_active_uidx
  ON public.subscription_alerts (workspace_id, scope_id, subscription_id, target_date, window_days)
  WHERE alert_kind = 'subscription_renewal'
    AND subscription_id IS NOT NULL
    AND status <> 'cancelled';

CREATE UNIQUE INDEX subscription_alerts_card_expiry_active_uidx
  ON public.subscription_alerts (workspace_id, scope_id, payment_method_id, target_date, window_days)
  WHERE alert_kind = 'card_expiry'
    AND payment_method_id IS NOT NULL
    AND status <> 'cancelled';

CREATE FUNCTION app_rls.enforce_subscription_alert_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.alert_kind IS DISTINCT FROM OLD.alert_kind
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Subscription alert id, alert_kind, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_subscription_alert_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER subscription_alerts_immutable_trg
  BEFORE UPDATE ON public.subscription_alerts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_subscription_alert_immutability();

SELECT app_rls.apply_domain_table_policies('public.subscription_alerts'::regclass);
REVOKE ALL ON TABLE public.subscription_alerts
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 4. Optional same-scope payment_method_id on public.transactions
-- =============================================================================

ALTER TABLE public.transactions
  ADD COLUMN payment_method_id uuid NULL,
  ADD CONSTRAINT transactions_payment_method_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, payment_method_id)
    REFERENCES public.payment_methods(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT;

CREATE INDEX transactions_ws_scope_payment_method_idx
  ON public.transactions (workspace_id, scope_id, payment_method_id)
  WHERE payment_method_id IS NOT NULL;
