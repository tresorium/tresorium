-- 004_auth.sql: Dedicated auth schema & non-privileged tresorium_auth role for Better Auth (passkey + TOTP 2FA),
-- plus append-only hash-chained public.audit_events, signed public.audit_checkpoints, and dedicated tresorium_audit role.

-- 1. Cluster-wide non-privileged identity and audit roles (idempotent for shared PG clusters and parallel test DBs)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'tresorium_auth') THEN
    BEGIN
      CREATE ROLE tresorium_auth
        NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    EXCEPTION
      WHEN duplicate_object THEN NULL;
    END;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'tresorium_audit') THEN
    BEGIN
      CREATE ROLE tresorium_audit
        NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    EXCEPTION
      WHEN duplicate_object THEN NULL;
    END;
  END IF;
END
$$;

-- 2. Strict baseline revocations so tresorium_auth and tresorium_audit have zero access to domain/bootstrap/RLS schemas
REVOKE ALL ON SCHEMA public FROM tresorium_auth, tresorium_audit;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM tresorium_auth, tresorium_audit;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM tresorium_auth, tresorium_audit;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM tresorium_auth, tresorium_audit;

REVOKE ALL ON SCHEMA app_bootstrap FROM tresorium_auth, tresorium_audit;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app_bootstrap FROM tresorium_auth, tresorium_audit;

REVOKE ALL ON SCHEMA app_rls FROM tresorium_auth, tresorium_audit;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app_rls FROM tresorium_auth, tresorium_audit;

-- 3. Dedicated auth schema for Better Auth 1.7.30 + @better-auth/passkey + twoFactor (UUID primary/foreign keys)
CREATE SCHEMA IF NOT EXISTS auth;
REVOKE ALL ON SCHEMA auth FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_audit;

ALTER DEFAULT PRIVILEGES IN SCHEMA auth REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA auth REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA auth REVOKE ALL ON FUNCTIONS FROM PUBLIC;

CREATE TABLE auth."user" (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  name text NOT NULL,
  email text NOT NULL
    CONSTRAINT auth_user_email_unique UNIQUE,
  "emailVerified" boolean NOT NULL DEFAULT false,
  image text NULL,
  "twoFactorEnabled" boolean NOT NULL DEFAULT false,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth."session" (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  "expiresAt" timestamptz NOT NULL,
  token text NOT NULL
    CONSTRAINT auth_session_token_unique UNIQUE,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "ipAddress" text NULL,
  "userAgent" text NULL,
  "userId" uuid NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE
);

CREATE INDEX auth_session_user_id_idx
  ON auth."session" ("userId");

CREATE INDEX auth_session_expires_at_idx
  ON auth."session" ("expiresAt");

CREATE TABLE auth."account" (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  "accountId" text NOT NULL,
  "providerId" text NOT NULL,
  "userId" uuid NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
  "accessToken" text NULL,
  "refreshToken" text NULL,
  "idToken" text NULL,
  "accessTokenExpiresAt" timestamptz NULL,
  "refreshTokenExpiresAt" timestamptz NULL,
  scope text NULL,
  password text NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX auth_account_user_id_idx
  ON auth."account" ("userId");

CREATE UNIQUE INDEX auth_account_provider_account_uidx
  ON auth."account" ("providerId", "accountId");

CREATE TABLE auth."verification" (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  identifier text NOT NULL,
  value text NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX auth_verification_identifier_idx
  ON auth."verification" (identifier);

CREATE INDEX auth_verification_expires_at_idx
  ON auth."verification" ("expiresAt");

CREATE TABLE auth."passkey" (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  name text NULL,
  "publicKey" text NOT NULL,
  "userId" uuid NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
  "credentialID" text NOT NULL
    CONSTRAINT auth_passkey_credential_id_unique UNIQUE,
  counter integer NOT NULL
    CONSTRAINT auth_passkey_counter_check CHECK (counter >= 0),
  "deviceType" text NOT NULL,
  "backedUp" boolean NOT NULL,
  transports text NULL,
  "createdAt" timestamptz NULL DEFAULT now(),
  aaguid text NULL
);

CREATE INDEX auth_passkey_user_id_idx
  ON auth."passkey" ("userId");

CREATE TABLE auth."twoFactor" (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  secret text NOT NULL,
  "backupCodes" text NOT NULL,
  "userId" uuid NOT NULL
    CONSTRAINT auth_two_factor_user_id_unique UNIQUE
    REFERENCES auth."user"(id) ON DELETE CASCADE,
  verified boolean NOT NULL DEFAULT false,
  "failedVerificationCount" integer NOT NULL DEFAULT 0
    CONSTRAINT auth_two_factor_failed_count_check CHECK ("failedVerificationCount" >= 0),
  "lockedUntil" timestamptz NULL
);

CREATE INDEX auth_two_factor_secret_idx
  ON auth."twoFactor" (secret);

-- Least-privilege grants on auth schema: ONLY tresorium_auth can access auth.* (zero TRUNCATE, zero domain SELECT)
REVOKE ALL ON ALL TABLES IN SCHEMA auth
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_audit;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA auth
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_audit;

GRANT USAGE ON SCHEMA auth TO tresorium_auth;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  auth."user",
  auth."session",
  auth."account",
  auth."verification",
  auth."passkey",
  auth."twoFactor"
  TO tresorium_auth;

-- 4. Append-only hash-chained audit log and separately signed audit checkpoints
CREATE TABLE public.audit_events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id uuid NOT NULL
    CONSTRAINT audit_events_id_unique UNIQUE
    DEFAULT pg_catalog.gen_random_uuid(),
  actor_user_id uuid NULL,
  action text NOT NULL
    CONSTRAINT audit_events_action_check CHECK (
      length(btrim(action)) > 0
      AND length(action) <= 128
      AND action ~ '^[a-z0-9][a-z0-9._:-]*$'
    ),
  result text NOT NULL
    CONSTRAINT audit_events_result_check CHECK (result IN ('success', 'denied', 'error')),
  ip text NULL
    CONSTRAINT audit_events_ip_length_check CHECK (ip IS NULL OR length(ip) <= 64),
  user_agent text NULL
    CONSTRAINT audit_events_user_agent_length_check CHECK (user_agent IS NULL OR length(user_agent) <= 256),
  occurred_at timestamptz NOT NULL,
  workspace_id uuid NULL,
  scope_id uuid NULL,
  scope_owner_user_id uuid NULL,
  scope_visibility text NULL
    CONSTRAINT audit_events_scope_visibility_check CHECK (
      scope_visibility IS NULL OR scope_visibility IN ('private', 'shared')
    ),
  prev_hash bytea NOT NULL
    CONSTRAINT audit_events_prev_hash_length_check CHECK (octet_length(prev_hash) = 32),
  row_hash bytea NOT NULL
    CONSTRAINT audit_events_row_hash_length_check CHECK (octet_length(row_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_events_scope_consistency_check CHECK (
    (workspace_id IS NULL AND scope_id IS NULL AND scope_owner_user_id IS NULL AND scope_visibility IS NULL)
    OR (workspace_id IS NOT NULL AND scope_id IS NOT NULL AND scope_owner_user_id IS NOT NULL AND scope_visibility IS NOT NULL)
  )
);

CREATE INDEX audit_events_actor_occurred_idx
  ON public.audit_events (actor_user_id, occurred_at DESC)
  WHERE actor_user_id IS NOT NULL;

CREATE INDEX audit_events_workspace_occurred_idx
  ON public.audit_events (workspace_id, occurred_at DESC)
  WHERE workspace_id IS NOT NULL;

CREATE INDEX audit_events_action_occurred_idx
  ON public.audit_events (action, occurred_at DESC);

CREATE TABLE public.audit_checkpoints (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  last_seq bigint NOT NULL
    CONSTRAINT audit_checkpoints_last_seq_unique UNIQUE
    REFERENCES public.audit_events(seq) ON DELETE RESTRICT,
  head_hash bytea NOT NULL
    CONSTRAINT audit_checkpoints_head_hash_length_check CHECK (octet_length(head_hash) = 32),
  event_count bigint NOT NULL
    CONSTRAINT audit_checkpoints_event_count_check CHECK (event_count >= 1),
  key_version integer NOT NULL
    CONSTRAINT audit_checkpoints_key_version_check CHECK (key_version >= 1),
  signature bytea NOT NULL
    CONSTRAINT audit_checkpoints_signature_length_check CHECK (octet_length(signature) = 32),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Enforce strict append-only immutability on audit_events and audit_checkpoints (blocks UPDATE/DELETE/TRUNCATE even by owner)
CREATE FUNCTION public.forbid_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Audit log table %.% is strictly append-only (% forbidden)',
    TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION public.forbid_audit_mutation()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER audit_events_forbid_mutation_trg
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.audit_events
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.forbid_audit_mutation();

CREATE TRIGGER audit_checkpoints_forbid_mutation_trg
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.audit_checkpoints
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.forbid_audit_mutation();

-- Least-privilege grants & ENABLE+FORCE RLS on audit tables:
-- ONLY tresorium_audit can SELECT/INSERT; zero UPDATE/DELETE/TRUNCATE for anyone
ALTER TABLE public.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_events FORCE ROW LEVEL SECURITY;

CREATE POLICY audit_events_audit_select_policy ON public.audit_events
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_audit
  USING (true);

CREATE POLICY audit_events_audit_insert_policy ON public.audit_events
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_audit
  WITH CHECK (true);

ALTER TABLE public.audit_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_checkpoints FORCE ROW LEVEL SECURITY;

CREATE POLICY audit_checkpoints_audit_select_policy ON public.audit_checkpoints
  AS PERMISSIVE
  FOR SELECT
  TO tresorium_audit
  USING (true);

CREATE POLICY audit_checkpoints_audit_insert_policy ON public.audit_checkpoints
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_audit
  WITH CHECK (true);

REVOKE ALL ON TABLE public.audit_events
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON TABLE public.audit_checkpoints
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON SEQUENCE public.audit_events_seq_seq
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

GRANT USAGE ON SCHEMA public TO tresorium_audit;
GRANT SELECT, INSERT ON TABLE public.audit_events TO tresorium_audit;
GRANT SELECT, INSERT ON TABLE public.audit_checkpoints TO tresorium_audit;
GRANT USAGE, SELECT ON SEQUENCE public.audit_events_seq_seq TO tresorium_audit;
