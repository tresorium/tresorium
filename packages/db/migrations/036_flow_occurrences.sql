-- 036_flow_occurrences.sql: Unified deduplicated forecast flow occurrences (M3v2-11)
-- with strict same-scope composite FKs to current sources (scheduled_flows, subscriptions,
-- loans, transactions) and extensible source CHECK for future Wave A/B modules (OKI, contracts).

CREATE TABLE public.flow_occurrences (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT flow_occurrences_visibility_check CHECK (visibility IN ('private', 'shared')),
  occurrence_key text NOT NULL
    CONSTRAINT flow_occurrences_key_check CHECK (
      length(btrim(occurrence_key)) BETWEEN 1 AND 240
      AND occurrence_key = btrim(occurrence_key)
    ),
  due_on date NOT NULL,
  amount_minor bigint NOT NULL
    CONSTRAINT flow_occurrences_amount_minor_check CHECK (amount_minor <> 0),
  currency text NOT NULL
    CONSTRAINT flow_occurrences_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  state text NOT NULL DEFAULT 'planned'
    CONSTRAINT flow_occurrences_state_check CHECK (state IN ('planned', 'paid', 'cancelled')),
  scheduled_flow_id uuid NULL,
  subscription_id uuid NULL,
  loan_id uuid NULL,
  transaction_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT flow_occurrences_revision_check CHECK (revision >= 1),
  CONSTRAINT flow_occurrences_source_check CHECK (
    scheduled_flow_id IS NOT NULL
    OR subscription_id IS NOT NULL
    OR loan_id IS NOT NULL
  ),
  CONSTRAINT flow_occurrences_tx_state_check CHECK (
    transaction_id IS NULL OR state = 'paid'
  ),
  CONSTRAINT flow_occurrences_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT flow_occurrences_ws_scope_key_due_unique
    UNIQUE (workspace_id, scope_id, occurrence_key, due_on),
  CONSTRAINT flow_occurrences_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT flow_occurrences_scheduled_flow_fk
    FOREIGN KEY (workspace_id, scope_id, scheduled_flow_id)
    REFERENCES public.scheduled_flows(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT flow_occurrences_subscription_fk
    FOREIGN KEY (workspace_id, scope_id, subscription_id)
    REFERENCES public.subscriptions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT flow_occurrences_loan_fk
    FOREIGN KEY (workspace_id, scope_id, loan_id)
    REFERENCES public.loans(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT flow_occurrences_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX flow_occurrences_scope_fk_idx
  ON public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX flow_occurrences_ws_scope_due_idx
  ON public.flow_occurrences (workspace_id, scope_id, due_on ASC, occurrence_key ASC, id ASC);

CREATE INDEX flow_occurrences_ws_scope_scheduled_flow_idx
  ON public.flow_occurrences (workspace_id, scope_id, scheduled_flow_id)
  WHERE scheduled_flow_id IS NOT NULL;

CREATE INDEX flow_occurrences_ws_scope_subscription_idx
  ON public.flow_occurrences (workspace_id, scope_id, subscription_id)
  WHERE subscription_id IS NOT NULL;

CREATE INDEX flow_occurrences_ws_scope_loan_idx
  ON public.flow_occurrences (workspace_id, scope_id, loan_id)
  WHERE loan_id IS NOT NULL;

CREATE INDEX flow_occurrences_ws_scope_tx_idx
  ON public.flow_occurrences (workspace_id, scope_id, transaction_id)
  WHERE transaction_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_flow_occurrence_immutability()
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
    RAISE EXCEPTION 'Flow occurrence identity, scope, and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_flow_occurrence_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER flow_occurrences_immutable_trg
  BEFORE UPDATE ON public.flow_occurrences
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_flow_occurrence_immutability();

-- Enforce that matched transaction_id is strictly posted (not voided) and ordinary (not balance_adjustment)
CREATE TRIGGER enforce_posted_tx_flow_occurrences_trg
  BEFORE INSERT OR UPDATE ON public.flow_occurrences
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_posted_tx_id_link('always');

CREATE TRIGGER forbid_balance_adjustment_flow_occurrences_trg
  BEFORE INSERT OR UPDATE ON public.flow_occurrences
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

SELECT app_rls.apply_domain_table_policies('public.flow_occurrences'::regclass);
REVOKE ALL ON TABLE public.flow_occurrences
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
