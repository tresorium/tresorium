-- 035_statement_coverage.sql: Confirmed statement coverage periods and closing EOD balances per import batch (M3v2-10).

-- =============================================================================
-- 1. public.statement_coverage (declared/confirmed statement period per batch)
-- =============================================================================

CREATE TABLE public.statement_coverage (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT statement_coverage_visibility_check CHECK (visibility IN ('private', 'shared')),
  account_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  from_day date NOT NULL,
  to_day date NOT NULL,
  confirmed boolean NOT NULL DEFAULT false,
  closing_minor bigint NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT statement_coverage_revision_check CHECK (revision >= 1),
  CONSTRAINT statement_coverage_day_order_check
    CHECK (from_day <= to_day),
  CONSTRAINT statement_coverage_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT statement_coverage_ws_scope_batch_unique
    UNIQUE (workspace_id, scope_id, batch_id),
  CONSTRAINT statement_coverage_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT statement_coverage_account_fk
    FOREIGN KEY (workspace_id, scope_id, account_id)
    REFERENCES public.accounts(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT statement_coverage_batch_fk
    FOREIGN KEY (workspace_id, scope_id, batch_id)
    REFERENCES public.import_batches(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX statement_coverage_scope_fk_idx
  ON public.statement_coverage (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX statement_coverage_ws_scope_account_days_idx
  ON public.statement_coverage (workspace_id, scope_id, account_id, from_day ASC, to_day ASC, id);

CREATE FUNCTION app_rls.enforce_statement_coverage_batch_account_match()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_batch_account_id uuid;
BEGIN
  SELECT ib.account_id
    INTO v_batch_account_id
  FROM public.import_batches AS ib
  WHERE ib.workspace_id = NEW.workspace_id
    AND ib.scope_id = NEW.scope_id
    AND ib.id = NEW.batch_id;

  IF v_batch_account_id IS NOT NULL AND v_batch_account_id <> NEW.account_id THEN
    RAISE EXCEPTION 'statement_coverage.batch_id must belong to the same account as statement_coverage.account_id'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_statement_coverage_batch_account_match()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER statement_coverage_batch_account_match_trg
  BEFORE INSERT OR UPDATE ON public.statement_coverage
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_statement_coverage_batch_account_match();

SELECT app_rls.apply_domain_table_policies('public.statement_coverage'::regclass);
REVOKE ALL ON TABLE public.statement_coverage
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
