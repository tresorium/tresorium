-- 064_treso_action_proposals.sql: Additive schema evolution for the Treso Hybrid
-- Action Agent & Receipt-in-Chat (Wave 1-3 action proposals, column-targeted
-- staged document composite FK, immutable source/payload/staged_document_id
-- enforcement, staging isolation on public.documents, and least-privilege
-- expired staged document discovery for tresorium_worker).

-- =============================================================================
-- 1. Extend public.ai_proposals (additive, backwards-compatible with M2-17)
-- =============================================================================

ALTER TABLE public.ai_proposals
  ADD COLUMN source_mode text NOT NULL DEFAULT 'assistant_llm'
    CONSTRAINT ai_proposals_source_mode_check CHECK (
      source_mode IN (
        'assistant_llm',
        'local_command',
        'local_quick_action',
        'chat_receipt',
        'mcp_external'
      )
    ),
  ADD COLUMN approved_overrides_json jsonb NULL,
  ADD COLUMN applied_resource_kind text NULL,
  ADD COLUMN applied_scope_id uuid NULL,
  ADD COLUMN applied_summary_json jsonb NULL,
  ADD COLUMN staged_document_id uuid NULL,
  ADD COLUMN applying_started_at timestamptz NULL;

ALTER TABLE public.ai_proposals
  DROP CONSTRAINT ai_proposals_status_check,
  ADD CONSTRAINT ai_proposals_status_check CHECK (
    status IN ('pending', 'applying', 'approved', 'rejected')
  ),
  ADD CONSTRAINT ai_proposals_applying_started_check CHECK (
    (status = 'applying') = (applying_started_at IS NOT NULL)
  );

ALTER TABLE public.ai_proposals
  DROP CONSTRAINT ai_proposals_proposal_kind_check,
  ADD CONSTRAINT ai_proposals_proposal_kind_check CHECK (
    proposal_kind IN (
      -- Wave 1 (7)
      'propose_rule',
      'propose_budget',
      'propose_goal',
      'propose_transaction',
      'propose_transaction_update',
      'propose_receipt_commit',
      'propose_refresh_free_quotes',
      -- Wave 2 (12)
      'propose_account',
      'propose_account_archive',
      'propose_category',
      'propose_tag',
      'propose_subscription',
      'propose_subscription_update',
      'propose_contract',
      'propose_contract_update',
      'propose_project',
      'propose_personal_loan',
      'propose_household_settlement',
      'propose_inbox_book',
      -- Wave 3 (12)
      'propose_manual_valuation',
      'propose_crypto_holding',
      'propose_metal_holding',
      'propose_bond_lot',
      'propose_portfolio_trade',
      'propose_property_asset',
      'propose_asset_cost',
      'propose_business_cost',
      'propose_budget_update',
      'propose_goal_update',
      'propose_rule_update',
      'propose_workspace_modules'
    )
  );

-- Column-targeted ON DELETE SET NULL (staged_document_id) (PostgreSQL 15+) so
-- deleting a staged document row never attempts to NULL NOT NULL scope columns.
ALTER TABLE public.ai_proposals
  ADD CONSTRAINT ai_proposals_staged_document_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility, staged_document_id)
    REFERENCES public.documents(workspace_id, scope_id, owner_user_id, visibility, id)
    ON DELETE SET NULL (staged_document_id);

CREATE INDEX ai_proposals_staged_doc_idx
  ON public.ai_proposals (workspace_id, scope_id, staged_document_id)
  WHERE staged_document_id IS NOT NULL;

CREATE INDEX ai_proposals_pending_scope_idx
  ON public.ai_proposals (workspace_id, scope_id, expires_at)
  WHERE status IN ('pending', 'applying');

CREATE OR REPLACE FUNCTION app_rls.enforce_ai_proposal_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
     OR NEW.proposal_kind IS DISTINCT FROM OLD.proposal_kind
     OR NEW.source_mode IS DISTINCT FROM OLD.source_mode
     OR NEW.payload_json IS DISTINCT FROM OLD.payload_json THEN
    RAISE EXCEPTION 'AI proposal id, created_at, created_by_user_id, proposal_kind, source_mode, and payload_json are immutable'
      USING ERRCODE = '22023';
  END IF;

  -- Permit clearing staged_document_id strictly inside the internal RI FK cascade
  -- triggered by deleting the referenced public.documents row (pg_trigger_depth() > 1).
  IF NEW.staged_document_id IS DISTINCT FROM OLD.staged_document_id
     AND NOT (
       OLD.staged_document_id IS NOT NULL
       AND NEW.staged_document_id IS NULL
       AND pg_catalog.pg_trigger_depth() > 1
     ) THEN
    RAISE EXCEPTION 'AI proposal staged_document_id is immutable'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_ai_proposal_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

-- =============================================================================
-- 2. Staging isolation column on public.documents
-- =============================================================================

ALTER TABLE public.documents
  ADD COLUMN staging_state text NOT NULL DEFAULT 'committed'
    CONSTRAINT documents_staging_state_check CHECK (
      staging_state IN ('staged', 'committed')
    );

CREATE INDEX documents_ws_scope_staged_idx
  ON public.documents (workspace_id, scope_id, created_at)
  WHERE staging_state = 'staged';

-- =============================================================================
-- 3. Narrow app_worker helper for expired staged document discovery (tresorium_worker ONLY)
--    Returns ONLY opaque routing UUIDs and an active writer actor for FORCE RLS
--    re-verification and cleanup; exposes zero filenames, vendor names, or keys.
-- =============================================================================

CREATE FUNCTION app_worker.list_expired_staged_documents(
  p_now timestamptz DEFAULT now(),
  p_limit integer DEFAULT 100,
  p_after_created_at timestamptz DEFAULT NULL,
  p_after_id uuid DEFAULT NULL
)
RETURNS TABLE (
  document_id uuid,
  workspace_id uuid,
  scope_id uuid,
  owner_user_id uuid,
  visibility text,
  actor_user_id uuid,
  actor_role text,
  actor_epoch bigint,
  created_at_text text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    d.id AS document_id,
    d.workspace_id,
    d.scope_id,
    d.owner_user_id,
    d.visibility,
    m.user_id AS actor_user_id,
    m.role AS actor_role,
    m.epoch AS actor_epoch,
    to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_text
  FROM public.documents AS d
  JOIN LATERAL (
    SELECT mem.user_id, mem.role, mem.epoch
    FROM public.memberships AS mem
    WHERE mem.workspace_id = d.workspace_id
      AND mem.status = 'active'
      AND mem.role IN ('owner', 'member')
      AND (
        (d.visibility = 'private' AND mem.user_id = d.owner_user_id)
        OR d.visibility = 'shared'
      )
    ORDER BY
      CASE
        WHEN mem.user_id = d.owner_user_id THEN 0
        WHEN mem.role = 'owner' THEN 1
        ELSE 2
      END,
      mem.user_id ASC
    LIMIT 1
  ) AS m ON true
  WHERE d.staging_state = 'staged'
    AND d.status IN ('pending', 'ready')
    AND d.deleted_at IS NULL
    AND (
      p_after_created_at IS NULL
      OR (d.created_at, d.id) > (p_after_created_at, p_after_id)
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.document_transaction_links AS dtl
      WHERE dtl.workspace_id = d.workspace_id
        AND dtl.scope_id = d.scope_id
        AND dtl.document_id = d.id
    )
    AND (
      (
        EXISTS (
          SELECT 1
          FROM public.ai_proposals AS p
          WHERE p.workspace_id = d.workspace_id
            AND p.scope_id = d.scope_id
            AND p.owner_user_id = d.owner_user_id
            AND p.visibility = d.visibility
            AND p.staged_document_id = d.id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.ai_proposals AS p
          WHERE p.workspace_id = d.workspace_id
            AND p.scope_id = d.scope_id
            AND p.owner_user_id = d.owner_user_id
            AND p.visibility = d.visibility
            AND p.staged_document_id = d.id
            AND (
              p.status = 'approved'
              OR (p.status IN ('pending', 'applying') AND p.expires_at > COALESCE(p_now, now()))
            )
        )
      )
      OR (
        NOT EXISTS (
          SELECT 1
          FROM public.ai_proposals AS p
          WHERE p.workspace_id = d.workspace_id
            AND p.scope_id = d.scope_id
            AND p.owner_user_id = d.owner_user_id
            AND p.visibility = d.visibility
            AND p.staged_document_id = d.id
        )
        AND d.created_at < COALESCE(p_now, now()) - interval '24 hours'
      )
    )
  ORDER BY d.created_at ASC, d.id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
$$;

REVOKE ALL ON FUNCTION app_worker.list_expired_staged_documents(timestamptz, integer, timestamptz, uuid)
  FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
GRANT EXECUTE ON FUNCTION app_worker.list_expired_staged_documents(timestamptz, integer, timestamptz, uuid)
  TO tresorium_worker;
