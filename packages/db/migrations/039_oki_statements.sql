-- 039_oki_statements.sql: M3v2-16 strictly private versioned OKI-IN & external
-- OKI statements, account reconciliation chain invariants (no cross-scope FKs),
-- and May 31 OKI tax payment source extension on public.flow_occurrences.

-- =============================================================================
-- 1. public.oki_statements (strictly private per-user OKI-IN / reconciliation / external manual)
-- =============================================================================

CREATE TABLE public.oki_statements (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT oki_statements_visibility_check CHECK (visibility = 'private'),
  institution_ref text NOT NULL
    CONSTRAINT oki_statements_institution_ref_check CHECK (
      length(btrim(institution_ref)) BETWEEN 1 AND 160
      AND institution_ref = btrim(institution_ref)
    ),
  account_ref text NOT NULL
    CONSTRAINT oki_statements_account_ref_check CHECK (
      length(btrim(account_ref)) BETWEEN 1 AND 160
      AND account_ref = btrim(account_ref)
    ),
  year integer NOT NULL
    CONSTRAINT oki_statements_year_check CHECK (year BETWEEN 2000 AND 2100),
  version integer NOT NULL
    CONSTRAINT oki_statements_version_check CHECK (version >= 1),
  supersedes_id uuid NULL,
  statement_kind text NOT NULL DEFAULT 'oki_in'
    CONSTRAINT oki_statements_kind_check CHECK (
      statement_kind IN ('oki_in', 'account_reconciliation', 'external_manual')
    ),
  mean_s bigint NOT NULL
    CONSTRAINT oki_statements_mean_s_check CHECK (mean_s >= 0),
  mean_i bigint NOT NULL
    CONSTRAINT oki_statements_mean_i_check CHECK (mean_i >= 0),
  mean_n bigint NOT NULL
    CONSTRAINT oki_statements_mean_n_check CHECK (mean_n >= 0),
  source text NOT NULL
    CONSTRAINT oki_statements_source_check CHECK (
      length(btrim(source)) BETWEEN 1 AND 200
      AND source = btrim(source)
    ),
  confirmed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT oki_statements_revision_check CHECK (revision >= 1),

  CONSTRAINT oki_statements_supersedes_not_self_check CHECK (
    supersedes_id IS NULL OR supersedes_id <> id
  ),
  CONSTRAINT oki_statements_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT oki_statements_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT oki_statements_supersedes_fk
    FOREIGN KEY (workspace_id, scope_id, supersedes_id)
    REFERENCES public.oki_statements(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX oki_statements_scope_fk_idx
  ON public.oki_statements (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX oki_statements_ws_scope_year_idx
  ON public.oki_statements (workspace_id, scope_id, year, institution_ref, account_ref, version DESC);

-- Enforce case-insensitive uniqueness per (workspace, private scope, institution, account, year, version)
CREATE UNIQUE INDEX oki_statements_ws_scope_inst_acc_year_ver_uidx
  ON public.oki_statements (
    workspace_id,
    scope_id,
    lower(btrim(institution_ref)),
    lower(btrim(account_ref)),
    year,
    version
  );

-- Prevent version chain forking and provide leading-column FK index for supersedes_id
CREATE UNIQUE INDEX oki_statements_supersedes_uidx
  ON public.oki_statements (workspace_id, scope_id, supersedes_id)
  WHERE supersedes_id IS NOT NULL;

-- Ensure supersedes_id always references the exact same (institution_ref, account_ref, year)
-- with a strictly lower version, preventing cross-account/cross-year superseding and cycles.
CREATE FUNCTION app_rls.enforce_oki_statement_supersedes()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_parent_inst text;
  v_parent_acc text;
  v_parent_year integer;
  v_parent_version integer;
BEGIN
  IF NEW.supersedes_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT s.institution_ref, s.account_ref, s.year, s.version
    INTO v_parent_inst, v_parent_acc, v_parent_year, v_parent_version
  FROM public.oki_statements AS s
  WHERE s.workspace_id = NEW.workspace_id
    AND s.scope_id = NEW.scope_id
    AND s.id = NEW.supersedes_id;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF lower(btrim(v_parent_inst)) IS DISTINCT FROM lower(btrim(NEW.institution_ref))
     OR lower(btrim(v_parent_acc)) IS DISTINCT FROM lower(btrim(NEW.account_ref))
     OR v_parent_year IS DISTINCT FROM NEW.year THEN
    RAISE EXCEPTION 'OKI statement supersedes_id % must match the same institution_ref, account_ref, and year',
      NEW.supersedes_id
      USING ERRCODE = '23514';
  END IF;

  IF v_parent_version >= NEW.version THEN
    RAISE EXCEPTION 'OKI statement version (%) must be strictly greater than superseded version (%)',
      NEW.version, v_parent_version
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_statement_supersedes()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER oki_statements_supersedes_trg
  BEFORE INSERT OR UPDATE ON public.oki_statements
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_statement_supersedes();

-- Preserve auditable statement history: statement version figures and identity are immutable once recorded
CREATE FUNCTION app_rls.enforce_oki_statement_immutability()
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
     OR NEW.institution_ref IS DISTINCT FROM OLD.institution_ref
     OR NEW.account_ref IS DISTINCT FROM OLD.account_ref
     OR NEW.year IS DISTINCT FROM OLD.year
     OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.supersedes_id IS DISTINCT FROM OLD.supersedes_id
     OR NEW.statement_kind IS DISTINCT FROM OLD.statement_kind
     OR NEW.mean_s IS DISTINCT FROM OLD.mean_s
     OR NEW.mean_i IS DISTINCT FROM OLD.mean_i
     OR NEW.mean_n IS DISTINCT FROM OLD.mean_n
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'OKI statement financial figures, version chain, and identity are immutable; record a new superseding version instead'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_oki_statement_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER oki_statements_immutable_trg
  BEFORE UPDATE ON public.oki_statements
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_oki_statement_immutability();

SELECT app_rls.apply_domain_table_policies('public.oki_statements'::regclass);
REVOKE ALL ON TABLE public.oki_statements
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE ON TABLE public.oki_statements
  FROM tresorium_app, tresorium_worker;

-- Narrow policies strictly to private caller ownership (no shared access, no DELETE)
DROP POLICY rls_select ON public.oki_statements;
DROP POLICY rls_insert ON public.oki_statements;
DROP POLICY rls_update ON public.oki_statements;
DROP POLICY rls_delete ON public.oki_statements;

CREATE POLICY rls_select ON public.oki_statements
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_insert ON public.oki_statements
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

CREATE POLICY rls_update ON public.oki_statements
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND visibility = 'private'
    AND owner_user_id = (SELECT app_rls.ctx_user_id())
  );

-- =============================================================================
-- 2. Extend public.flow_occurrences for private May 31 OKI asset-value tax payments
-- =============================================================================

ALTER TABLE public.flow_occurrences
  ADD COLUMN oki_statement_id uuid NULL,
  ADD COLUMN oki_tax_year integer NULL,
  ADD CONSTRAINT flow_occurrences_oki_tax_year_check CHECK (
    oki_tax_year IS NULL OR oki_tax_year BETWEEN 2027 AND 2100
  ),
  ADD CONSTRAINT flow_occurrences_oki_statement_requires_year_check CHECK (
    oki_statement_id IS NULL OR oki_tax_year IS NOT NULL
  ),
  ADD CONSTRAINT flow_occurrences_oki_private_check CHECK (
    oki_tax_year IS NULL
    OR (
      visibility = 'private'
      AND currency = 'PLN'
      AND amount_minor < 0
      AND due_on = pg_catalog.make_date(oki_tax_year + 1, 5, 31)
    )
  ),
  ADD CONSTRAINT flow_occurrences_oki_statement_fk
    FOREIGN KEY (workspace_id, scope_id, oki_statement_id)
    REFERENCES public.oki_statements(workspace_id, scope_id, id)
    ON DELETE RESTRICT,
  DROP CONSTRAINT flow_occurrences_source_check,
  ADD CONSTRAINT flow_occurrences_source_check CHECK (
    scheduled_flow_id IS NOT NULL
    OR subscription_id IS NOT NULL
    OR loan_id IS NOT NULL
    OR oki_statement_id IS NOT NULL
    OR oki_tax_year IS NOT NULL
  );

CREATE INDEX flow_occurrences_ws_scope_oki_statement_idx
  ON public.flow_occurrences (workspace_id, scope_id, oki_statement_id)
  WHERE oki_statement_id IS NOT NULL;

CREATE UNIQUE INDEX flow_occurrences_ws_scope_oki_year_uidx
  ON public.flow_occurrences (workspace_id, scope_id, oki_tax_year)
  WHERE oki_tax_year IS NOT NULL;

-- Verify oki_statement_id references a statement for the exact same oki_tax_year
CREATE FUNCTION app_rls.enforce_flow_occurrence_oki_statement_year()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_stmt_year integer;
BEGIN
  IF NEW.oki_statement_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT s.year
    INTO v_stmt_year
  FROM public.oki_statements AS s
  WHERE s.workspace_id = NEW.workspace_id
    AND s.scope_id = NEW.scope_id
    AND s.id = NEW.oki_statement_id;

  IF FOUND AND v_stmt_year IS DISTINCT FROM NEW.oki_tax_year THEN
    RAISE EXCEPTION 'Flow occurrence oki_tax_year (%) must match referenced oki_statements.year (%)',
      NEW.oki_tax_year, v_stmt_year
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_flow_occurrence_oki_statement_year()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER flow_occurrences_oki_statement_year_trg
  BEFORE INSERT OR UPDATE ON public.flow_occurrences
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_flow_occurrence_oki_statement_year();
