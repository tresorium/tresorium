-- 040_inbox_tokens.sql: Dedicated write:inbox Personal Access Token isolation (M3v2-18).
-- Adds nullable inbox_source on auth.personal_access_tokens and enforces at the DB layer that:
--   1. Every inbox PAT has a valid non-empty lowercase inbox_source AND sole scope ARRAY['write:inbox'].
--   2. Regular PATs have inbox_source IS NULL and NEVER contain 'write:inbox' (or NULL scope elements).
-- Preserves least-privilege isolation of schema auth (tresorium_auth only; zero grants to app/worker/bootstrap/audit/PUBLIC).

ALTER TABLE auth.personal_access_tokens
  ADD COLUMN inbox_source text NULL;

ALTER TABLE auth.personal_access_tokens
  ADD CONSTRAINT auth_pat_inbox_source_format_check CHECK (
    inbox_source IS NULL
    OR (
      length(btrim(inbox_source)) > 0
      AND length(inbox_source) <= 64
      AND inbox_source ~ '^[a-z0-9][a-z0-9._-]{0,63}$'
    )
  );

ALTER TABLE auth.personal_access_tokens
  ADD CONSTRAINT auth_pat_inbox_isolation_check CHECK (
    (
      inbox_source IS NOT NULL
      AND scopes = ARRAY['write:inbox']::text[]
    )
    OR (
      inbox_source IS NULL
      AND NOT ('write:inbox' = ANY(scopes))
      AND array_position(scopes, NULL) IS NULL
    )
  );

CREATE INDEX auth_pat_inbox_user_workspace_idx
  ON auth.personal_access_tokens (user_id, workspace_id, created_at DESC)
  WHERE inbox_source IS NOT NULL;

REVOKE ALL ON TABLE auth.personal_access_tokens
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_audit;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE auth.personal_access_tokens
  TO tresorium_auth;
