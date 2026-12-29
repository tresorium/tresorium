-- 003_keys.sql: RLS-protected scope DEK versions table for envelope encryption and zero-downtime KEK rotation.

CREATE TABLE public.key_versions (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT key_versions_visibility_check CHECK (visibility IN ('private', 'shared')),
  dek_version integer NOT NULL
    CONSTRAINT key_versions_dek_version_check CHECK (dek_version >= 1),
  kek_version integer NOT NULL
    CONSTRAINT key_versions_kek_version_check CHECK (kek_version >= 1),
  wrapped_dek bytea NOT NULL
    CONSTRAINT key_versions_wrapped_dek_length_check CHECK (octet_length(wrapped_dek) = 32),
  wrap_nonce bytea NOT NULL
    CONSTRAINT key_versions_wrap_nonce_length_check CHECK (octet_length(wrap_nonce) = 12),
  wrap_tag bytea NOT NULL
    CONSTRAINT key_versions_wrap_tag_length_check CHECK (octet_length(wrap_tag) = 16),
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT key_versions_status_check CHECK (status IN ('active', 'retired')),
  rotated_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT key_versions_revision_check CHECK (revision >= 1),
  CONSTRAINT key_versions_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT key_versions_ws_scope_dek_version_unique
    UNIQUE (workspace_id, scope_id, dek_version),
  CONSTRAINT key_versions_kek_version_wrap_nonce_unique
    UNIQUE (kek_version, wrap_nonce),
  CONSTRAINT key_versions_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

-- At most one active DEK per (workspace_id, scope_id)
CREATE UNIQUE INDEX key_versions_one_active_per_scope_uidx
  ON public.key_versions (workspace_id, scope_id)
  WHERE status = 'active';

-- Composite FK covering index for scope lookups and parent checks
CREATE INDEX key_versions_scope_fk_idx
  ON public.key_versions (workspace_id, scope_id, owner_user_id, visibility);

-- Resumable keyset-paginated KEK rotation index
CREATE INDEX key_versions_kek_version_id_idx
  ON public.key_versions (kek_version, id);

-- Enforce immutability of key identity columns bound into AAD and forbid un-retiring DEKs
CREATE FUNCTION app_rls.enforce_key_version_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.dek_version IS DISTINCT FROM OLD.dek_version THEN
    RAISE EXCEPTION 'Key version id and dek_version are immutable'
      USING ERRCODE = '22023';
  END IF;
  IF OLD.status = 'retired' AND NEW.status IS DISTINCT FROM 'retired' THEN
    RAISE EXCEPTION 'Retired key version cannot transition back to active'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_key_version_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap;

CREATE TRIGGER key_versions_immutable_identity_trg
  BEFORE UPDATE ON public.key_versions
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_key_version_immutability();

-- Apply standard ENABLE + FORCE RLS policies, scope immutability trigger, and least-privilege grants
SELECT app_rls.apply_domain_table_policies('public.key_versions'::regclass);

-- Preserve historical DEKs and restrict runtime UPDATE strictly to DEK retirement metadata columns
REVOKE DELETE, UPDATE ON TABLE public.key_versions FROM tresorium_app, tresorium_worker;
GRANT UPDATE (status, rotated_at, revision) ON TABLE public.key_versions TO tresorium_app, tresorium_worker;
