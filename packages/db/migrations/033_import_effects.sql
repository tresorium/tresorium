-- 033_import_effects.sql: Append-only import commit effects ledger and booking confirmations (M3v2-07).

-- =============================================================================
-- 1. public.import_effects (append-only record of actual mutations per import batch)
-- =============================================================================

CREATE TABLE public.import_effects (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT import_effects_visibility_check CHECK (visibility IN ('private', 'shared')),
  batch_id uuid NOT NULL,
  row_id uuid NULL,
  kind text NOT NULL
    CONSTRAINT import_effects_kind_check CHECK (
      kind IN ('created', 'source_backfill', 'proposal', 'opening', 'restored', 'bank_match')
    ),
  transaction_id uuid NULL,
  pair_id uuid NULL,
  account_id uuid NULL,
  before_source_id text NULL
    CONSTRAINT import_effects_before_source_id_check CHECK (
      before_source_id IS NULL OR length(btrim(before_source_id)) BETWEEN 1 AND 256
    ),
  before_fingerprint text NULL
    CONSTRAINT import_effects_before_fingerprint_check CHECK (
      before_fingerprint IS NULL OR length(btrim(before_fingerprint)) BETWEEN 1 AND 128
    ),
  before_opening_minor bigint NULL,
  before_opening_on date NULL,
  before_opening_state text NULL
    CONSTRAINT import_effects_before_opening_state_check CHECK (
      before_opening_state IS NULL OR before_opening_state IN ('known', 'unknown')
    ),
  after_revision bigint NOT NULL
    CONSTRAINT import_effects_after_revision_check CHECK (after_revision >= 1),
  after_digest text NOT NULL
    CONSTRAINT import_effects_after_digest_check CHECK (after_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT import_effects_revision_check CHECK (revision >= 1),
  CONSTRAINT import_effects_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT import_effects_kind_target_check CHECK (
    (
      kind = 'created'
      AND transaction_id IS NOT NULL
      AND pair_id IS NULL
      AND account_id IS NULL
      AND before_source_id IS NULL
      AND before_fingerprint IS NULL
      AND before_opening_minor IS NULL
      AND before_opening_on IS NULL
      AND before_opening_state IS NULL
    )
    OR (
      kind = 'source_backfill'
      AND transaction_id IS NOT NULL
      AND pair_id IS NULL
      AND account_id IS NULL
      AND before_opening_minor IS NULL
      AND before_opening_on IS NULL
      AND before_opening_state IS NULL
    )
    OR (
      kind = 'proposal'
      AND pair_id IS NOT NULL
      AND transaction_id IS NULL
      AND account_id IS NULL
      AND before_source_id IS NULL
      AND before_fingerprint IS NULL
      AND before_opening_minor IS NULL
      AND before_opening_on IS NULL
      AND before_opening_state IS NULL
    )
    OR (
      kind = 'opening'
      AND account_id IS NOT NULL
      AND row_id IS NULL
      AND transaction_id IS NULL
      AND pair_id IS NULL
      AND before_source_id IS NULL
      AND before_fingerprint IS NULL
      AND before_opening_on IS NOT NULL
      AND before_opening_state IS NOT NULL
      AND (
        (before_opening_state = 'known' AND before_opening_minor IS NOT NULL)
        OR (
          before_opening_state = 'unknown'
          AND (before_opening_minor IS NULL OR before_opening_minor = 0)
        )
      )
    )
    OR (
      kind = 'restored'
      AND transaction_id IS NOT NULL
      AND pair_id IS NULL
      AND account_id IS NULL
      AND before_opening_minor IS NULL
      AND before_opening_on IS NULL
      AND before_opening_state IS NULL
    )
    OR (
      kind = 'bank_match'
      AND transaction_id IS NOT NULL
      AND pair_id IS NULL
      AND account_id IS NULL
      AND before_opening_minor IS NULL
      AND before_opening_on IS NULL
      AND before_opening_state IS NULL
    )
  ),
  CONSTRAINT import_effects_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT import_effects_batch_fk
    FOREIGN KEY (workspace_id, scope_id, batch_id)
    REFERENCES public.import_batches(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT import_effects_row_fk
    FOREIGN KEY (workspace_id, scope_id, row_id)
    REFERENCES public.import_rows(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT import_effects_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT import_effects_pair_fk
    FOREIGN KEY (workspace_id, scope_id, pair_id)
    REFERENCES public.transfer_pairs(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT import_effects_account_fk
    FOREIGN KEY (workspace_id, scope_id, account_id)
    REFERENCES public.accounts(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX import_effects_scope_fk_idx
  ON public.import_effects (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX import_effects_ws_scope_batch_kind_idx
  ON public.import_effects (workspace_id, scope_id, batch_id, kind, id);

CREATE INDEX import_effects_ws_scope_tx_idx
  ON public.import_effects (workspace_id, scope_id, transaction_id)
  WHERE transaction_id IS NOT NULL;

CREATE INDEX import_effects_ws_scope_pair_idx
  ON public.import_effects (workspace_id, scope_id, pair_id)
  WHERE pair_id IS NOT NULL;

CREATE INDEX import_effects_ws_scope_account_idx
  ON public.import_effects (workspace_id, scope_id, account_id)
  WHERE account_id IS NOT NULL;

CREATE INDEX import_effects_ws_scope_row_idx
  ON public.import_effects (workspace_id, scope_id, row_id)
  WHERE row_id IS NOT NULL;

-- Partial unique indexes per batch + target (at most one effect per target in a batch)
CREATE UNIQUE INDEX import_effects_ws_scope_batch_tx_uidx
  ON public.import_effects (workspace_id, scope_id, batch_id, transaction_id)
  WHERE transaction_id IS NOT NULL;

CREATE UNIQUE INDEX import_effects_ws_scope_batch_pair_uidx
  ON public.import_effects (workspace_id, scope_id, batch_id, pair_id)
  WHERE pair_id IS NOT NULL;

CREATE UNIQUE INDEX import_effects_ws_scope_batch_account_uidx
  ON public.import_effects (workspace_id, scope_id, batch_id, account_id)
  WHERE account_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_import_effects_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'import_effects rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_import_effects_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER import_effects_append_only_trg
  BEFORE UPDATE OR DELETE ON public.import_effects
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_import_effects_append_only();

CREATE FUNCTION app_rls.enforce_import_effect_row_batch_match()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.row_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.import_rows AS ir
    WHERE ir.workspace_id = NEW.workspace_id
      AND ir.scope_id = NEW.scope_id
      AND ir.batch_id = NEW.batch_id
      AND ir.id = NEW.row_id
  ) THEN
    RAISE EXCEPTION 'import_effects.row_id must belong to the same import batch'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_import_effect_row_batch_match()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER import_effects_row_batch_match_trg
  BEFORE INSERT ON public.import_effects
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_import_effect_row_batch_match();

CREATE TRIGGER forbid_balance_adjustment_import_effects_trg
  BEFORE INSERT ON public.import_effects
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

SELECT app_rls.apply_domain_table_policies('public.import_effects'::regclass);
REVOKE ALL ON TABLE public.import_effects
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE UPDATE, DELETE ON TABLE public.import_effects
  FROM tresorium_app, tresorium_worker;
DROP POLICY rls_update ON public.import_effects;
DROP POLICY rls_delete ON public.import_effects;

-- =============================================================================
-- 2. public.booking_confirmations (append-only booking confirmations across imports, PSD2, and reconcile)
-- =============================================================================

CREATE TABLE public.booking_confirmations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT booking_confirmations_visibility_check CHECK (visibility IN ('private', 'shared')),
  transaction_id uuid NOT NULL,
  batch_id uuid NULL,
  source text NOT NULL
    CONSTRAINT booking_confirmations_source_check CHECK (length(btrim(source)) BETWEEN 1 AND 64),
  source_ref text NOT NULL
    CONSTRAINT booking_confirmations_source_ref_check CHECK (length(btrim(source_ref)) BETWEEN 1 AND 256),
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT booking_confirmations_revision_check CHECK (revision >= 1),
  CONSTRAINT booking_confirmations_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT booking_confirmations_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT booking_confirmations_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT booking_confirmations_batch_fk
    FOREIGN KEY (workspace_id, scope_id, batch_id)
    REFERENCES public.import_batches(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX booking_confirmations_scope_fk_idx
  ON public.booking_confirmations (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX booking_confirmations_ws_scope_tx_confirmed_idx
  ON public.booking_confirmations (workspace_id, scope_id, transaction_id, confirmed_at DESC, id);

CREATE INDEX booking_confirmations_ws_scope_batch_idx
  ON public.booking_confirmations (workspace_id, scope_id, batch_id)
  WHERE batch_id IS NOT NULL;

-- Unique confirmation source per transaction (for both batch-scoped and NULL-batch PSD2/standalone confirmations)
CREATE UNIQUE INDEX booking_confirmations_ws_scope_tx_batch_source_ref_uidx
  ON public.booking_confirmations (workspace_id, scope_id, transaction_id, batch_id, source, source_ref)
  WHERE batch_id IS NOT NULL;

CREATE UNIQUE INDEX booking_confirmations_ws_scope_tx_source_ref_no_batch_uidx
  ON public.booking_confirmations (workspace_id, scope_id, transaction_id, source, source_ref)
  WHERE batch_id IS NULL;

CREATE FUNCTION app_rls.enforce_booking_confirmations_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'booking_confirmations rows are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_booking_confirmations_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER booking_confirmations_append_only_trg
  BEFORE UPDATE OR DELETE ON public.booking_confirmations
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_booking_confirmations_append_only();

CREATE TRIGGER forbid_balance_adjustment_booking_confirmations_trg
  BEFORE INSERT ON public.booking_confirmations
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.forbid_balance_adjustment_tx_link();

SELECT app_rls.apply_domain_table_policies('public.booking_confirmations'::regclass);
REVOKE ALL ON TABLE public.booking_confirmations
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE UPDATE, DELETE ON TABLE public.booking_confirmations
  FROM tresorium_app, tresorium_worker;
DROP POLICY rls_update ON public.booking_confirmations;
DROP POLICY rls_delete ON public.booking_confirmations;
