-- 017_documents.sql: RLS-protected M2-11 / M2-12 documents table with doc_type,
-- nullable B2B invoice/VAT gate columns, M2-12 streaming AES-256-GCM envelope
-- metadata, 4-column composite FK to public.scopes, and 5-column unique key
-- for downstream M2-13 same-scope document links and receipt items.

CREATE TABLE public.documents (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT documents_visibility_check CHECK (visibility IN ('private', 'shared')),

  -- Document classification and nullable B2B gate columns (NULL for household receipts)
  doc_type text NOT NULL DEFAULT 'receipt'
    CONSTRAINT documents_doc_type_check CHECK (doc_type IN ('receipt', 'invoice', 'bill')),
  counterparty_tax_id text NULL
    CONSTRAINT documents_counterparty_tax_id_check CHECK (
      counterparty_tax_id IS NULL OR char_length(counterparty_tax_id) <= 64
    ),
  net_minor bigint NULL,
  vat_minor bigint NULL,
  vat_rate_bps integer NULL
    CONSTRAINT documents_vat_rate_bps_check CHECK (
      vat_rate_bps IS NULL OR (vat_rate_bps >= 0 AND vat_rate_bps <= 10000)
    ),

  -- Core sanitized document metadata
  original_filename text NULL
    CONSTRAINT documents_original_filename_check CHECK (
      original_filename IS NULL OR char_length(original_filename) <= 255
    ),
  mime_type text NOT NULL
    CONSTRAINT documents_mime_type_check CHECK (mime_type IN ('image/webp', 'application/pdf')),
  plain_size_bytes bigint NOT NULL
    CONSTRAINT documents_plain_size_bytes_check CHECK (
      plain_size_bytes > 0 AND plain_size_bytes <= 20971520
    ),
  width integer NULL
    CONSTRAINT documents_width_check CHECK (width IS NULL OR width > 0),
  height integer NULL
    CONSTRAINT documents_height_check CHECK (height IS NULL OR height > 0),
  captured_on date NULL,
  currency char(3) NULL
    CONSTRAINT documents_currency_check CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  total_minor bigint NULL,
  uploaded_by_user_id uuid NOT NULL,
  source_document_id uuid NULL,
  source_settlement_id uuid NULL,

  -- M2-12 storage & streaming AES-256-GCM envelope metadata
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT documents_status_check CHECK (status IN ('pending', 'ready', 'revoked', 'deleted')),
  storage_backend text NOT NULL
    CONSTRAINT documents_storage_backend_check CHECK (storage_backend IN ('disk', 's3')),
  storage_key text NOT NULL
    CONSTRAINT documents_storage_key_check CHECK (
      char_length(storage_key) BETWEEN 16 AND 255
      AND storage_key ~ '^[a-zA-Z0-9][a-zA-Z0-9/._-]*[a-zA-Z0-9]$'
      AND storage_key NOT LIKE '%..%'
      AND storage_key NOT LIKE '%//%'
      AND storage_key NOT LIKE '%/.%'
      AND storage_key NOT LIKE '%./%'
    ),
  cipher_size_bytes bigint NULL
    CONSTRAINT documents_cipher_size_bytes_check CHECK (
      cipher_size_bytes IS NULL OR cipher_size_bytes >= 0
    ),
  plain_sha256 bytea NULL
    CONSTRAINT documents_plain_sha256_check CHECK (
      plain_sha256 IS NULL OR octet_length(plain_sha256) = 32
    ),
  wrapped_file_key bytea NULL
    CONSTRAINT documents_wrapped_file_key_check CHECK (
      wrapped_file_key IS NULL OR octet_length(wrapped_file_key) BETWEEN 16 AND 128
    ),
  wrap_nonce bytea NULL
    CONSTRAINT documents_wrap_nonce_check CHECK (
      wrap_nonce IS NULL OR octet_length(wrap_nonce) = 12
    ),
  wrap_tag bytea NULL
    CONSTRAINT documents_wrap_tag_check CHECK (
      wrap_tag IS NULL OR octet_length(wrap_tag) = 16
    ),
  content_nonce bytea NULL
    CONSTRAINT documents_content_nonce_check CHECK (
      content_nonce IS NULL OR octet_length(content_nonce) = 12
    ),
  content_tag bytea NULL
    CONSTRAINT documents_content_tag_check CHECK (
      content_tag IS NULL OR octet_length(content_tag) = 16
    ),
  key_version integer NOT NULL DEFAULT 1
    CONSTRAINT documents_key_version_check CHECK (key_version >= 1),
  version integer NOT NULL DEFAULT 1
    CONSTRAINT documents_version_check CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz NULL,
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT documents_revision_check CHECK (revision >= 1),

  CONSTRAINT documents_ready_crypto_check CHECK (
    status <> 'ready'
    OR (
      cipher_size_bytes IS NOT NULL
      AND plain_sha256 IS NOT NULL
      AND wrapped_file_key IS NOT NULL
      AND wrap_nonce IS NOT NULL
      AND wrap_tag IS NOT NULL
      AND content_nonce IS NOT NULL
      AND content_tag IS NOT NULL
    )
  ),
  CONSTRAINT documents_storage_key_unique
    UNIQUE (storage_backend, storage_key),
  CONSTRAINT documents_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT documents_ws_scope_owner_vis_id_unique
    UNIQUE (workspace_id, scope_id, owner_user_id, visibility, id),
  CONSTRAINT documents_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX documents_scope_fk_idx
  ON public.documents (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX documents_ws_scope_status_created_idx
  ON public.documents (workspace_id, scope_id, status, created_at DESC, id DESC);

CREATE INDEX documents_ws_scope_doc_type_ready_idx
  ON public.documents (workspace_id, scope_id, doc_type)
  WHERE status = 'ready';

CREATE INDEX documents_orphan_cleanup_idx
  ON public.documents (status, created_at)
  WHERE status IN ('pending', 'deleted');

CREATE FUNCTION app_rls.enforce_document_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Document id and created_at are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_document_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER documents_immutable_trg
  BEFORE UPDATE ON public.documents
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_document_immutability();

SELECT app_rls.apply_domain_table_policies('public.documents'::regclass);
REVOKE ALL ON TABLE public.documents
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
