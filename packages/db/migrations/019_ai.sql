-- 019_ai.sql: Unified RLS-protected AI schema for M2-15 (per-user opt-in consent & private-DEK sealed BYOK),
-- M2-16 (human-reviewed OCR, category suggestion & bank PDF preview drafts), and
-- M2-17 (TTL-bounded AI assistant proposals).

-- =============================================================================
-- 1. public.ai_settings (strictly private per-user scope; BYOK key sealed under caller's private DEK)
-- =============================================================================

CREATE TABLE public.ai_settings (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT ai_settings_visibility_check CHECK (visibility = 'private'),

  -- Explicit per-purpose opt-in consents (ALL default false)
  consent_receipt_ocr boolean NOT NULL DEFAULT false,
  consent_category_suggestions boolean NOT NULL DEFAULT false,
  consent_bank_pdf_preview boolean NOT NULL DEFAULT false,
  consent_assistant boolean NOT NULL DEFAULT false,
  consent_updated_at timestamptz NULL,

  -- Provider mode & endpoint configuration (local engine origin is operator-only, never stored per user)
  provider_mode text NOT NULL DEFAULT 'disabled'
    CONSTRAINT ai_settings_provider_mode_check CHECK (
      provider_mode IN ('disabled', 'cloud_byok', 'local_operator')
    ),
  cloud_provider text NULL
    CONSTRAINT ai_settings_cloud_provider_check CHECK (
      cloud_provider IS NULL OR cloud_provider IN ('openai', 'openai_compatible')
    ),
  cloud_base_url text NULL
    CONSTRAINT ai_settings_cloud_base_url_check CHECK (
      cloud_base_url IS NULL
      OR (char_length(cloud_base_url) <= 255 AND cloud_base_url ~ '^https://')
    ),
  model_name text NULL
    CONSTRAINT ai_settings_model_name_check CHECK (
      model_name IS NULL OR char_length(btrim(model_name)) BETWEEN 1 AND 128
    ),
  local_model_name text NULL
    CONSTRAINT ai_settings_local_model_name_check CHECK (
      local_model_name IS NULL OR char_length(btrim(local_model_name)) BETWEEN 1 AND 128
    ),

  -- BYOK API key envelope sealed via M1-04 seal() under caller's PRIVATE scope DEK
  api_key_version_id uuid NULL,
  api_key_version integer NULL
    CONSTRAINT ai_settings_api_key_version_check CHECK (
      api_key_version IS NULL OR api_key_version >= 1
    ),
  api_key_nonce bytea NULL
    CONSTRAINT ai_settings_api_key_nonce_check CHECK (
      api_key_nonce IS NULL OR octet_length(api_key_nonce) = 12
    ),
  api_key_tag bytea NULL
    CONSTRAINT ai_settings_api_key_tag_check CHECK (
      api_key_tag IS NULL OR octet_length(api_key_tag) = 16
    ),
  api_key_ciphertext bytea NULL
    CONSTRAINT ai_settings_api_key_ciphertext_check CHECK (
      api_key_ciphertext IS NULL OR octet_length(api_key_ciphertext) > 0
    ),
  api_key_hint text NULL
    CONSTRAINT ai_settings_api_key_hint_check CHECK (
      api_key_hint IS NULL OR char_length(api_key_hint) <= 16
    ),

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT ai_settings_revision_check CHECK (revision >= 1),

  CONSTRAINT ai_settings_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT ai_settings_ws_scope_owner_unique
    UNIQUE (workspace_id, scope_id, owner_user_id),
  CONSTRAINT ai_settings_api_key_envelope_completeness_check CHECK (
    (
      api_key_version_id IS NULL
      AND api_key_version IS NULL
      AND api_key_nonce IS NULL
      AND api_key_tag IS NULL
      AND api_key_ciphertext IS NULL
      AND api_key_hint IS NULL
    ) OR (
      api_key_version_id IS NOT NULL
      AND api_key_version IS NOT NULL
      AND api_key_nonce IS NOT NULL
      AND api_key_tag IS NOT NULL
      AND api_key_ciphertext IS NOT NULL
    )
  ),
  CONSTRAINT ai_settings_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT ai_settings_api_key_version_fk
    FOREIGN KEY (workspace_id, scope_id, api_key_version_id)
    REFERENCES public.key_versions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX ai_settings_scope_fk_idx
  ON public.ai_settings (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX ai_settings_api_key_version_idx
  ON public.ai_settings (workspace_id, scope_id, api_key_version_id)
  WHERE api_key_version_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_ai_settings_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'AI settings id and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_ai_settings_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER ai_settings_immutable_trg
  BEFORE UPDATE ON public.ai_settings
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_ai_settings_immutability();

SELECT app_rls.apply_domain_table_policies('public.ai_settings'::regclass);
REVOKE ALL ON TABLE public.ai_settings
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 2. public.ai_drafts (M2-16 OCR, category suggestion & bank PDF preview drafts)
-- =============================================================================

CREATE TABLE public.ai_drafts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT ai_drafts_visibility_check CHECK (visibility IN ('private', 'shared')),

  draft_kind text NOT NULL
    CONSTRAINT ai_drafts_draft_kind_check CHECK (
      draft_kind IN ('receipt_ocr', 'category_suggestion', 'bank_pdf_preview')
    ),
  document_id uuid NULL,
  transaction_id uuid NULL,
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT ai_drafts_status_check CHECK (
      status IN ('pending', 'approved', 'rejected', 'expired')
    ),
  provider_mode text NOT NULL
    CONSTRAINT ai_drafts_provider_mode_check CHECK (
      provider_mode IN ('cloud_byok', 'local_operator')
    ),
  model_name text NOT NULL
    CONSTRAINT ai_drafts_model_name_check CHECK (
      char_length(btrim(model_name)) BETWEEN 1 AND 128
    ),
  payload_json jsonb NOT NULL,
  created_by_user_id uuid NOT NULL,
  decided_by_user_id uuid NULL,
  decided_at timestamptz NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT ai_drafts_revision_check CHECK (revision >= 1),

  CONSTRAINT ai_drafts_expires_at_check CHECK (expires_at > created_at),
  CONSTRAINT ai_drafts_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT ai_drafts_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT ai_drafts_document_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, document_id)
    REFERENCES public.documents(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE RESTRICT,
  CONSTRAINT ai_drafts_transaction_fk
    FOREIGN KEY (workspace_id, scope_id, transaction_id)
    REFERENCES public.transactions(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX ai_drafts_scope_fk_idx
  ON public.ai_drafts (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX ai_drafts_ws_scope_status_expires_idx
  ON public.ai_drafts (workspace_id, scope_id, status, expires_at);

CREATE INDEX ai_drafts_ws_scope_doc_idx
  ON public.ai_drafts (workspace_id, scope_id, document_id)
  WHERE document_id IS NOT NULL;

CREATE INDEX ai_drafts_ws_scope_tx_idx
  ON public.ai_drafts (workspace_id, scope_id, transaction_id)
  WHERE transaction_id IS NOT NULL;

CREATE FUNCTION app_rls.enforce_ai_draft_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id THEN
    RAISE EXCEPTION 'AI draft id, created_at, and created_by_user_id are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_ai_draft_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER ai_drafts_immutable_trg
  BEFORE UPDATE ON public.ai_drafts
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_ai_draft_immutability();

SELECT app_rls.apply_domain_table_policies('public.ai_drafts'::regclass);
REVOKE ALL ON TABLE public.ai_drafts
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 3. public.ai_proposals (M2-17 AI Assistant proposals — RLS, status & DB-enforced TTL)
-- =============================================================================

CREATE TABLE public.ai_proposals (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT ai_proposals_visibility_check CHECK (visibility IN ('private', 'shared')),

  proposal_kind text NOT NULL
    CONSTRAINT ai_proposals_proposal_kind_check CHECK (
      proposal_kind IN ('propose_rule', 'propose_budget', 'propose_goal')
    ),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT ai_proposals_status_check CHECK (
      status IN ('pending', 'approved', 'rejected')
    ),
  title text NOT NULL
    CONSTRAINT ai_proposals_title_check CHECK (
      char_length(btrim(title)) BETWEEN 1 AND 200
    ),
  rationale text NOT NULL
    CONSTRAINT ai_proposals_rationale_check CHECK (
      char_length(btrim(rationale)) BETWEEN 1 AND 1000
    ),
  payload_json jsonb NOT NULL,
  created_by_user_id uuid NOT NULL,
  decided_by_user_id uuid NULL,
  decided_at timestamptz NULL,
  expires_at timestamptz NOT NULL,
  applied_resource_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT ai_proposals_revision_check CHECK (revision >= 1),

  CONSTRAINT ai_proposals_expires_at_check CHECK (
    expires_at > created_at AND expires_at <= created_at + interval '7 days'
  ),
  CONSTRAINT ai_proposals_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT ai_proposals_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX ai_proposals_scope_fk_idx
  ON public.ai_proposals (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX ai_proposals_ws_scope_status_expires_idx
  ON public.ai_proposals (workspace_id, scope_id, status, expires_at);

CREATE FUNCTION app_rls.enforce_ai_proposal_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
     OR NEW.proposal_kind IS DISTINCT FROM OLD.proposal_kind THEN
    RAISE EXCEPTION 'AI proposal id, created_at, created_by_user_id, and proposal_kind are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_ai_proposal_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER ai_proposals_immutable_trg
  BEFORE UPDATE ON public.ai_proposals
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_ai_proposal_immutability();

SELECT app_rls.apply_domain_table_policies('public.ai_proposals'::regclass);
REVOKE ALL ON TABLE public.ai_proposals
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
