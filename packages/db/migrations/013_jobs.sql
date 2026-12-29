-- 013_jobs.sql: Durable PostgreSQL job runtime (pg-boss v48 schema in isolated `pgboss` schema,
-- zero runtime DDL), RLS-protected transactional outbox (`public.job_outbox`),
-- exactly-once effect ledger (`public.job_effects`), separated schedule definitions
-- (`public.job_schedules`), and narrow `app_worker` SECURITY DEFINER routing helpers.

-- =============================================================================
-- 1. Isolated `pgboss` technical schema (pg-boss 12.41.0 / schema version 48)
--    Created exclusively by the migrator so runtime runs with `migrate: false`
--    and zero DDL privileges on `tresorium_worker`.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS pgboss;

REVOKE ALL ON SCHEMA pgboss FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;

ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss REVOKE ALL ON FUNCTIONS FROM PUBLIC;

CREATE TYPE pgboss.job_state AS ENUM (
  'created',
  'retry',
  'active',
  'completed',
  'cancelled',
  'failed'
);

CREATE FUNCTION pgboss.job_now()
RETURNS timestamp with time zone AS
$$
  SELECT pg_catalog.now();
$$
LANGUAGE sql STABLE;

CREATE TABLE pgboss.version (
  version int primary key,
  cron_on timestamp with time zone,
  bam_on timestamp with time zone,
  flow_on timestamp with time zone,
  reindex_on timestamp with time zone,
  monitor_backoff_on timestamp with time zone
);

CREATE TABLE pgboss.queue (
  name text NOT NULL,
  policy text NOT NULL,
  retry_limit int NOT NULL,
  retry_delay int NOT NULL,
  retry_backoff bool NOT NULL,
  retry_delay_max int,
  expire_seconds int NOT NULL,
  retention_seconds int NOT NULL,
  deletion_seconds int NOT NULL,
  dead_letter text REFERENCES pgboss.queue (name) CHECK (dead_letter IS DISTINCT FROM name),
  partition bool NOT NULL,
  table_name text NOT NULL,
  deferred_count int NOT NULL default 0,
  blocked_count int NOT NULL default 0,
  queued_count int NOT NULL default 0,
  ready_count int NOT NULL default 0,
  warning_queued int NOT NULL default 0,
  active_count int NOT NULL default 0,
  failed_count int NOT NULL default 0,
  total_count int NOT NULL default 0,
  retained_count int,
  retained_on timestamp with time zone,
  created_delta int NOT NULL default 0,
  completed_delta int NOT NULL default 0,
  failed_delta int NOT NULL default 0,
  delta_on timestamp with time zone,
  delta_seconds int,
  wait_bins int[],
  run_bins int[],
  ready_oldest_seconds int,
  ready_history int[] NOT NULL default '{}',
  heartbeat_seconds int,
  notify bool NOT NULL DEFAULT false,
  paused_on timestamp with time zone,
  singletons_active text[],
  monitor_claim_on timestamp with time zone,
  monitor_on timestamp with time zone,
  maintain_on timestamp with time zone,
  created_on timestamp with time zone not null default now(),
  updated_on timestamp with time zone not null default now(),
  PRIMARY KEY (name)
);

CREATE TABLE pgboss.schedule (
  name text REFERENCES pgboss.queue ON DELETE CASCADE,
  key text not null DEFAULT '',
  kind text not null DEFAULT 'cron' CHECK (kind IN ('cron', 'rrule')),
  cron text not null,
  timezone text DEFAULT 'UTC',
  data jsonb,
  options jsonb,
  created_on timestamp with time zone not null default now(),
  updated_on timestamp with time zone not null default now(),
  last_job_id uuid,
  sent_on timestamp with time zone,
  PRIMARY KEY (name, key)
);

CREATE TABLE pgboss.subscription (
  event text not null,
  name text not null REFERENCES pgboss.queue ON DELETE CASCADE,
  created_on timestamp with time zone not null default now(),
  updated_on timestamp with time zone not null default now(),
  PRIMARY KEY (event, name)
);

CREATE TABLE pgboss.bam (
  id uuid PRIMARY KEY default gen_random_uuid(),
  name text NOT NULL,
  version int NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  queue text,
  table_name text NOT NULL,
  command text NOT NULL,
  error text,
  created_on timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
  started_on timestamp with time zone,
  completed_on timestamp with time zone
);

CREATE FUNCTION pgboss.job_table_format(command text, table_name text)
RETURNS text AS
$$
  SELECT format(
    regexp_replace(
      regexp_replace(command, '\.job\y', '.%1$I', 'g'),
      '\yjob_i(\d+)', '%1$s_i\1', 'g'
    ),
    table_name
  );
$$
LANGUAGE sql IMMUTABLE;

CREATE FUNCTION pgboss.job_table_run(command text, tbl_name text DEFAULT NULL, queue_name text DEFAULT NULL)
RETURNS VOID AS
$$
DECLARE
  tbl RECORD;
BEGIN
  IF queue_name IS NOT NULL THEN
    SELECT table_name INTO tbl_name FROM pgboss.queue WHERE name = queue_name;
  END IF;

  IF tbl_name IS NOT NULL THEN
    EXECUTE pgboss.job_table_format(command, tbl_name);
    RETURN;
  END IF;

  EXECUTE pgboss.job_table_format(command, 'job_common');

  FOR tbl IN SELECT table_name FROM pgboss.queue WHERE partition = true
  LOOP
    EXECUTE pgboss.job_table_format(command, tbl.table_name);
  END LOOP;
END;
$$
LANGUAGE plpgsql;

CREATE FUNCTION pgboss.job_table_run_async(command_name text, version int, command text, tbl_name text DEFAULT NULL, queue_name text DEFAULT NULL)
RETURNS VOID AS
$$
BEGIN
  IF queue_name IS NOT NULL THEN
    SELECT table_name INTO tbl_name FROM pgboss.queue WHERE name = queue_name;
  END IF;

  IF tbl_name IS NOT NULL THEN
    INSERT INTO pgboss.bam (name, version, status, queue, table_name, command)
    VALUES (
      command_name,
      version,
      'pending',
      queue_name,
      tbl_name,
      pgboss.job_table_format(command, tbl_name)
    );
    RETURN;
  END IF;

  INSERT INTO pgboss.bam (name, version, status, queue, table_name, command)
  SELECT
    command_name,
    version,
    'pending',
    NULL,
    'job_common',
    pgboss.job_table_format(command, 'job_common')
  UNION ALL
  SELECT
    command_name,
    version,
    'pending',
    queue.name,
    queue.table_name,
    pgboss.job_table_format(command, queue.table_name)
  FROM pgboss.queue
  WHERE partition = true;
END;
$$
LANGUAGE plpgsql;

CREATE TABLE pgboss.job (
  id uuid not null default gen_random_uuid(),
  name text not null,
  priority integer not null default(0),
  data jsonb,
  state pgboss.job_state not null default 'created',
  retry_limit integer not null default 2,
  retry_count integer not null default 0,
  retry_delay integer not null default 0,
  retry_backoff boolean not null default false,
  retry_delay_max integer,
  expire_seconds int not null default 900,
  deletion_seconds int not null default 604800,
  singleton_key text,
  singleton_on timestamp without time zone,
  group_id text,
  group_tier text,
  start_after timestamp with time zone not null default now(),
  created_on timestamp with time zone not null default now(),
  started_on timestamp with time zone,
  completed_on timestamp with time zone,
  keep_until timestamp with time zone NOT NULL default now() + interval '1209600',
  output jsonb,
  dead_letter text,
  policy text,
  heartbeat_on timestamp with time zone,
  heartbeat_seconds int,
  blocked boolean not null default false,
  blocking boolean not null default false,
  pending_dependencies int not null default 0,
  source_name text,
  source_id uuid,
  source_created_on timestamp with time zone,
  source_retry_count int,
  source_output jsonb,
  source_root_id uuid,
  trace_context jsonb,
  upsert_by_key bool
) PARTITION BY LIST (name);

ALTER TABLE pgboss.job ADD PRIMARY KEY (name, id);

CREATE TABLE pgboss.job_common (LIKE pgboss.job INCLUDING GENERATED INCLUDING DEFAULTS);

SELECT pgboss.job_table_run($cmd$ALTER TABLE pgboss.job ADD PRIMARY KEY (name, id)$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$ALTER TABLE pgboss.job ADD CONSTRAINT q_fkey FOREIGN KEY (name) REFERENCES pgboss.queue (name) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$ALTER TABLE pgboss.job ADD CONSTRAINT dlq_fkey FOREIGN KEY (dead_letter) REFERENCES pgboss.queue (name) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE UNIQUE INDEX job_i1 ON pgboss.job (name, COALESCE(singleton_key, '')) WHERE state = 'created' AND policy = 'short'$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE UNIQUE INDEX job_i2 ON pgboss.job (name, COALESCE(singleton_key, '')) WHERE state = 'active' AND policy = 'singleton'$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE UNIQUE INDEX job_i3 ON pgboss.job (name, state, COALESCE(singleton_key, '')) WHERE state <= 'active' AND policy = 'stately'$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE UNIQUE INDEX job_i6 ON pgboss.job (name, COALESCE(singleton_key, '')) WHERE state <= 'active' AND policy = 'exclusive'$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE UNIQUE INDEX job_i8 ON pgboss.job (name, singleton_key) WHERE state IN ('active', 'retry', 'failed') AND policy = 'key_strict_fifo'$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE INDEX job_i10 ON pgboss.job (name, singleton_key, state DESC, created_on, id) INCLUDE (start_after) WHERE state < 'active' AND NOT blocked AND policy = 'key_strict_fifo'$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$ALTER TABLE pgboss.job ADD CONSTRAINT job_key_strict_fifo_singleton_key_check CHECK (NOT (policy = 'key_strict_fifo' AND singleton_key IS NULL))$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE UNIQUE INDEX job_i4 ON pgboss.job (name, singleton_on, COALESCE(singleton_key, '')) WHERE state <> 'cancelled' AND singleton_on IS NOT NULL$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE INDEX job_i11 ON pgboss.job (name, priority DESC, created_on, start_after) WHERE state < 'active' AND NOT blocked$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE INDEX job_i7 ON pgboss.job (name, group_id) WHERE state = 'active' AND group_id IS NOT NULL$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE INDEX job_i9 ON pgboss.job (name, id) WHERE blocking AND state = 'completed'$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE INDEX job_i12 ON pgboss.job (source_root_id) WHERE source_root_id IS NOT NULL$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE UNIQUE INDEX job_i13 ON pgboss.job (name, singleton_key) WHERE state = 'created' AND upsert_by_key$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE INDEX job_i14 ON pgboss.job (name, state, blocked, start_after) WHERE state IN ('created', 'retry', 'active', 'failed')$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE INDEX job_i15 ON pgboss.job (name, created_on)$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE INDEX job_i16 ON pgboss.job (name, completed_on) WHERE completed_on IS NOT NULL$cmd$, 'job_common');
SELECT pgboss.job_table_run($cmd$CREATE INDEX job_i17 ON pgboss.job (name, singleton_key, created_on) WHERE state < 'active' AND singleton_key IS NOT NULL$cmd$, 'job_common');

ALTER TABLE pgboss.job ATTACH PARTITION pgboss.job_common DEFAULT;

CREATE TABLE pgboss.warning (
  id uuid PRIMARY KEY default gen_random_uuid(),
  type text NOT NULL,
  message text NOT NULL,
  data jsonb,
  created_on timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX warning_i1 ON pgboss.warning (created_on DESC);

CREATE TABLE pgboss.queue_stats (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  deferred_count int NOT NULL DEFAULT 0,
  queued_count   int NOT NULL DEFAULT 0,
  ready_count    int NOT NULL DEFAULT 0,
  active_count   int NOT NULL DEFAULT 0,
  failed_count   int NOT NULL DEFAULT 0,
  total_count    int NOT NULL DEFAULT 0,
  created_delta   int,
  completed_delta int,
  failed_delta    int,
  delta_seconds   int,
  delta_on        timestamptz,
  wait_bins       int[],
  run_bins        int[],
  ready_oldest_seconds int,
  captured_on timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, captured_on)
) PARTITION BY RANGE (captured_on);

CREATE INDEX queue_stats_i1 ON pgboss.queue_stats (name, captured_on DESC)
  INCLUDE (deferred_count, queued_count, ready_count, active_count, failed_count, total_count);

CREATE TABLE pgboss.job_dependency (
  child_name text NOT NULL,
  child_id uuid NOT NULL,
  parent_name text NOT NULL,
  parent_id uuid NOT NULL,
  PRIMARY KEY (child_name, child_id, parent_name, parent_id)
);

CREATE INDEX IF NOT EXISTS job_dep_parent_idx ON pgboss.job_dependency (parent_name, parent_id);

CREATE TABLE pgboss.instance (
  id uuid PRIMARY KEY,
  name text,
  host text NOT NULL,
  pid int NOT NULL,
  version text NOT NULL,
  node_version text NOT NULL,
  application_name text,
  heartbeat_seconds int NOT NULL,
  supervise bool NOT NULL,
  schedule bool NOT NULL,
  migrate bool NOT NULL,
  persist_queue_stats bool NOT NULL,
  persist_warnings bool NOT NULL,
  pool_max int,
  pool_total int,
  pool_idle int,
  pool_waiting int,
  workers jsonb NOT NULL DEFAULT '[]'::jsonb,
  metrics jsonb,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  crash_restarts int NOT NULL DEFAULT 0,
  crash_restarts_since timestamptz,
  started_on timestamptz NOT NULL DEFAULT now(),
  heartbeat_on timestamptz NOT NULL DEFAULT now(),
  stopped_on timestamptz
);

CREATE FUNCTION pgboss.create_queue(queue_name text, options jsonb)
RETURNS VOID AS
$$
DECLARE
  tablename varchar := CASE WHEN options->>'partition' = 'true'
                        THEN 'j' || encode(sha224(queue_name::bytea), 'hex')
                        ELSE 'job_common'
                        END;
  queue_created_on timestamptz;
BEGIN
  WITH q as (
    INSERT INTO pgboss.queue (
      name,
      policy,
      retry_limit,
      retry_delay,
      retry_backoff,
      retry_delay_max,
      expire_seconds,
      retention_seconds,
      deletion_seconds,
      warning_queued,
      dead_letter,
      partition,
      table_name,
      heartbeat_seconds,
      notify,
      created_on,
      updated_on
    )
    VALUES (
      queue_name,
      options->>'policy',
      COALESCE((options->>'retryLimit')::int, 2),
      COALESCE((options->>'retryDelay')::int, 0),
      COALESCE((options->>'retryBackoff')::bool, false),
      (options->>'retryDelayMax')::int,
      COALESCE((options->>'expireInSeconds')::int, 900),
      COALESCE((options->>'retentionSeconds')::int, 1209600),
      COALESCE((options->>'deleteAfterSeconds')::int, 604800),
      COALESCE((options->>'warningQueueSize')::int, 0),
      options->>'deadLetter',
      COALESCE((options->>'partition')::bool, false),
      tablename,
      (options->>'heartbeatSeconds')::int,
      COALESCE((options->>'notify')::bool, false),
      pgboss.job_now(),
      pgboss.job_now()
    )
    ON CONFLICT DO NOTHING
    RETURNING created_on
  )
  SELECT created_on into queue_created_on from q;

  IF queue_created_on IS NULL OR options->>'partition' IS DISTINCT FROM 'true' THEN
    RETURN;
  END IF;

  EXECUTE format('CREATE TABLE pgboss.%I (LIKE pgboss.job INCLUDING DEFAULTS)', tablename);

  EXECUTE pgboss.job_table_format($cmd$ALTER TABLE pgboss.job ADD PRIMARY KEY (name, id)$cmd$, tablename);
  EXECUTE pgboss.job_table_format($cmd$ALTER TABLE pgboss.job ADD CONSTRAINT q_fkey FOREIGN KEY (name) REFERENCES pgboss.queue (name) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED$cmd$, tablename);
  EXECUTE pgboss.job_table_format($cmd$ALTER TABLE pgboss.job ADD CONSTRAINT dlq_fkey FOREIGN KEY (dead_letter) REFERENCES pgboss.queue (name) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED$cmd$, tablename);

  EXECUTE pgboss.job_table_format($cmd$CREATE INDEX job_i11 ON pgboss.job (name, priority DESC, created_on, start_after) WHERE state < 'active' AND NOT blocked$cmd$, tablename);
  EXECUTE pgboss.job_table_format($cmd$CREATE UNIQUE INDEX job_i4 ON pgboss.job (name, singleton_on, COALESCE(singleton_key, '')) WHERE state <> 'cancelled' AND singleton_on IS NOT NULL$cmd$, tablename);
  EXECUTE pgboss.job_table_format($cmd$CREATE INDEX job_i7 ON pgboss.job (name, group_id) WHERE state = 'active' AND group_id IS NOT NULL$cmd$, tablename);
  EXECUTE pgboss.job_table_format($cmd$CREATE INDEX job_i9 ON pgboss.job (name, id) WHERE blocking AND state = 'completed'$cmd$, tablename);
  EXECUTE pgboss.job_table_format($cmd$CREATE INDEX job_i12 ON pgboss.job (source_root_id) WHERE source_root_id IS NOT NULL$cmd$, tablename);
  EXECUTE pgboss.job_table_format($cmd$CREATE UNIQUE INDEX job_i13 ON pgboss.job (name, singleton_key) WHERE state = 'created' AND upsert_by_key$cmd$, tablename);
  EXECUTE pgboss.job_table_format($cmd$CREATE INDEX job_i14 ON pgboss.job (name, state, blocked, start_after) WHERE state IN ('created', 'retry', 'active', 'failed')$cmd$, tablename);
  EXECUTE pgboss.job_table_format($cmd$CREATE INDEX job_i15 ON pgboss.job (name, created_on)$cmd$, tablename);
  EXECUTE pgboss.job_table_format($cmd$CREATE INDEX job_i16 ON pgboss.job (name, completed_on) WHERE completed_on IS NOT NULL$cmd$, tablename);
  EXECUTE pgboss.job_table_format($cmd$CREATE INDEX job_i17 ON pgboss.job (name, singleton_key, created_on) WHERE state < 'active' AND singleton_key IS NOT NULL$cmd$, tablename);

  IF options->>'policy' = 'short' THEN
    EXECUTE pgboss.job_table_format($cmd$CREATE UNIQUE INDEX job_i1 ON pgboss.job (name, COALESCE(singleton_key, '')) WHERE state = 'created' AND policy = 'short'$cmd$, tablename);
  ELSIF options->>'policy' = 'singleton' THEN
    EXECUTE pgboss.job_table_format($cmd$CREATE UNIQUE INDEX job_i2 ON pgboss.job (name, COALESCE(singleton_key, '')) WHERE state = 'active' AND policy = 'singleton'$cmd$, tablename);
  ELSIF options->>'policy' = 'stately' THEN
    EXECUTE pgboss.job_table_format($cmd$CREATE UNIQUE INDEX job_i3 ON pgboss.job (name, state, COALESCE(singleton_key, '')) WHERE state <= 'active' AND policy = 'stately'$cmd$, tablename);
  ELSIF options->>'policy' = 'exclusive' THEN
    EXECUTE pgboss.job_table_format($cmd$CREATE UNIQUE INDEX job_i6 ON pgboss.job (name, COALESCE(singleton_key, '')) WHERE state <= 'active' AND policy = 'exclusive'$cmd$, tablename);
  ELSIF options->>'policy' = 'key_strict_fifo' THEN
    EXECUTE pgboss.job_table_format($cmd$CREATE UNIQUE INDEX job_i8 ON pgboss.job (name, singleton_key) WHERE state IN ('active', 'retry', 'failed') AND policy = 'key_strict_fifo'$cmd$, tablename);
    EXECUTE pgboss.job_table_format($cmd$CREATE INDEX job_i10 ON pgboss.job (name, singleton_key, state DESC, created_on, id) INCLUDE (start_after) WHERE state < 'active' AND NOT blocked AND policy = 'key_strict_fifo'$cmd$, tablename);
    EXECUTE pgboss.job_table_format($cmd$ALTER TABLE pgboss.job ADD CONSTRAINT job_key_strict_fifo_singleton_key_check CHECK (NOT (policy = 'key_strict_fifo' AND singleton_key IS NULL))$cmd$, tablename);
  END IF;

  EXECUTE format('ALTER TABLE pgboss.%I ADD CONSTRAINT cjc CHECK (name=%L)', tablename, queue_name);
  EXECUTE format('ALTER TABLE pgboss.job ATTACH PARTITION pgboss.%I FOR VALUES IN (%L)', tablename, queue_name);
END;
$$
LANGUAGE plpgsql;

CREATE FUNCTION pgboss.delete_queue(queue_name text)
RETURNS VOID AS
$$
DECLARE
  v_table varchar;
  v_partition bool;
BEGIN
  SELECT table_name, partition
  FROM pgboss.queue
  WHERE name = queue_name
  INTO v_table, v_partition;

  IF v_partition THEN
    EXECUTE format('DROP TABLE IF EXISTS pgboss.%I', v_table);
  ELSE
    EXECUTE format('DELETE FROM pgboss.%I WHERE name = %L', v_table, queue_name);
  END IF;

  DELETE FROM pgboss.queue WHERE name = queue_name;
END;
$$
LANGUAGE plpgsql;

INSERT INTO pgboss.version(version) VALUES (48);

-- Pre-create Tresorium default queues with partition=false (no runtime DDL ever needed)
SELECT pgboss.create_queue(
  'tresorium_jobs_dlq',
  '{"policy":"standard","partition":false,"retryLimit":0,"retryDelay":0,"retryBackoff":false,"expireInSeconds":900,"retentionSeconds":2592000,"deleteAfterSeconds":2592000}'::jsonb
);
SELECT pgboss.create_queue(
  'tresorium_jobs',
  '{"policy":"standard","partition":false,"retryLimit":0,"retryDelay":0,"retryBackoff":false,"expireInSeconds":300,"retentionSeconds":1209600,"deleteAfterSeconds":604800}'::jsonb
);

-- Strict least-privilege isolation for `pgboss` schema: tresorium_worker ONLY (ZERO TRUNCATE!)
REVOKE ALL ON SCHEMA pgboss FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON ALL TABLES IN SCHEMA pgboss FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA pgboss FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pgboss FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON TYPE pgboss.job_state FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;

GRANT USAGE ON SCHEMA pgboss TO tresorium_worker;
GRANT USAGE ON TYPE pgboss.job_state TO tresorium_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO tresorium_worker;
GRANT EXECUTE ON FUNCTION pgboss.job_now() TO tresorium_worker;
GRANT EXECUTE ON FUNCTION pgboss.create_queue(text, jsonb) TO tresorium_worker;

-- =============================================================================
-- 2. public.job_outbox (transactional outbox written atomically with business changes)
-- =============================================================================

CREATE TABLE public.job_outbox (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT job_outbox_visibility_check CHECK (visibility IN ('private', 'shared')),
  actor_user_id uuid NOT NULL,
  actor_role text NOT NULL
    CONSTRAINT job_outbox_actor_role_check CHECK (actor_role IN ('owner', 'member', 'viewer')),
  actor_epoch bigint NOT NULL
    CONSTRAINT job_outbox_actor_epoch_check CHECK (actor_epoch >= 1),
  kind text NOT NULL
    CONSTRAINT job_outbox_kind_check CHECK (
      length(btrim(kind)) BETWEEN 1 AND 128
      AND kind ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
    ),
  module_key text NULL
    CONSTRAINT job_outbox_module_key_check CHECK (
      module_key IS NULL OR module_key IN (
        'budgets',
        'goals',
        'subscriptions_cards',
        'receipts_invoices',
        'investments_net_worth',
        'household',
        'country_packs',
        'ai_assistant'
      )
    ),
  resource_id uuid NOT NULL,
  effect_window text NOT NULL
    CONSTRAINT job_outbox_effect_window_check CHECK (
      length(btrim(effect_window)) BETWEEN 1 AND 128
    ),
  dedupe_key text NOT NULL
    CONSTRAINT job_outbox_dedupe_key_check CHECK (
      length(btrim(dedupe_key)) BETWEEN 1 AND 256
    ),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT job_outbox_status_check CHECK (
      status IN ('pending', 'dispatched', 'running', 'retry', 'completed', 'cancelled', 'dead_letter')
    ),
  attempts integer NOT NULL DEFAULT 0
    CONSTRAINT job_outbox_attempts_check CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5
    CONSTRAINT job_outbox_max_attempts_check CHECK (max_attempts BETWEEN 1 AND 20),
  timeout_ms integer NOT NULL DEFAULT 30000
    CONSTRAINT job_outbox_timeout_ms_check CHECK (timeout_ms BETWEEN 50 AND 3600000),
  pgboss_job_id uuid NULL,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz NULL,
  dispatched_at timestamptz NULL,
  started_at timestamptz NULL,
  completed_at timestamptz NULL,
  cancelled_at timestamptz NULL,
  dead_lettered_at timestamptz NULL,
  cancel_reason text NULL
    CONSTRAINT job_outbox_cancel_reason_check CHECK (
      cancel_reason IS NULL OR length(btrim(cancel_reason)) BETWEEN 1 AND 256
    ),
  last_error_code text NULL
    CONSTRAINT job_outbox_last_error_code_check CHECK (
      last_error_code IS NULL OR length(btrim(last_error_code)) BETWEEN 1 AND 128
    ),
  last_error text NULL
    CONSTRAINT job_outbox_last_error_check CHECK (
      last_error IS NULL OR length(btrim(last_error)) <= 500
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT job_outbox_revision_check CHECK (revision >= 1),
  CONSTRAINT job_outbox_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT job_outbox_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX job_outbox_scope_fk_idx
  ON public.job_outbox (workspace_id, scope_id, owner_user_id, visibility);

CREATE UNIQUE INDEX job_outbox_ws_scope_active_dedupe_uidx
  ON public.job_outbox (workspace_id, scope_id, kind, resource_id, effect_window)
  WHERE status IN ('pending', 'dispatched', 'running', 'retry');

CREATE INDEX job_outbox_ready_relay_idx
  ON public.job_outbox (available_at ASC, created_at ASC, id ASC)
  WHERE status IN ('pending', 'retry');

CREATE INDEX job_outbox_stale_lease_idx
  ON public.job_outbox (lease_expires_at ASC, id ASC)
  WHERE status = 'running' AND lease_expires_at IS NOT NULL;

CREATE INDEX job_outbox_dispatched_idx
  ON public.job_outbox (dispatched_at ASC, id ASC)
  WHERE status = 'dispatched';

CREATE INDEX job_outbox_ws_dead_letter_idx
  ON public.job_outbox (workspace_id, dead_lettered_at DESC, id DESC)
  WHERE status = 'dead_letter';

CREATE INDEX job_outbox_ws_scope_kind_resource_idx
  ON public.job_outbox (workspace_id, scope_id, kind, resource_id, effect_window);

CREATE FUNCTION app_rls.enforce_job_outbox_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.module_key IS DISTINCT FROM OLD.module_key
     OR NEW.resource_id IS DISTINCT FROM OLD.resource_id
     OR NEW.effect_window IS DISTINCT FROM OLD.effect_window
     OR NEW.dedupe_key IS DISTINCT FROM OLD.dedupe_key
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Job outbox identity and target coordinates are immutable'
      USING ERRCODE = '22023';
  END IF;

  -- Actor snapshot is immutable except during an explicit dead_letter -> pending manual retry
  IF NOT (OLD.status = 'dead_letter' AND NEW.status = 'pending') THEN
    IF NEW.actor_user_id IS DISTINCT FROM OLD.actor_user_id
       OR NEW.actor_role IS DISTINCT FROM OLD.actor_role
       OR NEW.actor_epoch IS DISTINCT FROM OLD.actor_epoch THEN
      RAISE EXCEPTION 'Job outbox actor snapshot is immutable outside dead-letter retry'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_job_outbox_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER job_outbox_immutable_identity_trg
  BEFORE UPDATE ON public.job_outbox
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_job_outbox_immutability();

SELECT app_rls.apply_domain_table_policies('public.job_outbox'::regclass);
REVOKE ALL ON TABLE public.job_outbox
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE DELETE ON TABLE public.job_outbox FROM tresorium_app;

DROP POLICY rls_insert ON public.job_outbox;
DROP POLICY rls_update ON public.job_outbox;
DROP POLICY rls_delete ON public.job_outbox;

CREATE POLICY rls_insert ON public.job_outbox
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND actor_user_id = (SELECT app_rls.ctx_user_id())
    AND actor_role = (SELECT app_rls.ctx_role())
    AND status = 'pending'
    AND attempts = 0
    AND pgboss_job_id IS NULL
    AND dispatched_at IS NULL
    AND started_at IS NULL
    AND completed_at IS NULL
    AND cancelled_at IS NULL
    AND dead_lettered_at IS NULL
    AND lease_expires_at IS NULL
    AND cancel_reason IS NULL
    AND last_error_code IS NULL
    AND last_error IS NULL
    AND EXISTS (
      SELECT 1
      FROM public.memberships AS m
      WHERE m.workspace_id = (SELECT app_rls.ctx_workspace_id())
        AND m.user_id = (SELECT app_rls.ctx_user_id())
        AND m.status = 'active'
        AND m.role = (SELECT app_rls.ctx_role())
        AND m.epoch = job_outbox.actor_epoch
    )
  );

-- Application role may ONLY manually redrive a dead_letter row back to pending under its own live identity
-- with all operational execution/terminal fields cleanly reset.
CREATE POLICY rls_update_app ON public.job_outbox
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND status = 'dead_letter'
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND status = 'pending'
    AND attempts = 0
    AND pgboss_job_id IS NULL
    AND dispatched_at IS NULL
    AND started_at IS NULL
    AND completed_at IS NULL
    AND cancelled_at IS NULL
    AND dead_lettered_at IS NULL
    AND lease_expires_at IS NULL
    AND cancel_reason IS NULL
    AND last_error_code IS NULL
    AND last_error IS NULL
    AND actor_user_id = (SELECT app_rls.ctx_user_id())
    AND actor_role = (SELECT app_rls.ctx_role())
    AND EXISTS (
      SELECT 1
      FROM public.memberships AS m
      WHERE m.workspace_id = (SELECT app_rls.ctx_workspace_id())
        AND m.user_id = (SELECT app_rls.ctx_user_id())
        AND m.status = 'active'
        AND m.role = (SELECT app_rls.ctx_role())
        AND m.epoch = job_outbox.actor_epoch
    )
  );

CREATE POLICY rls_update_worker ON public.job_outbox
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
  );

CREATE POLICY rls_delete ON public.job_outbox
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
  );

-- =============================================================================
-- 3. public.job_effects (append-only exactly-once effect deduplication ledger)
-- =============================================================================

CREATE TABLE public.job_effects (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT job_effects_visibility_check CHECK (visibility IN ('private', 'shared')),
  kind text NOT NULL
    CONSTRAINT job_effects_kind_check CHECK (
      length(btrim(kind)) BETWEEN 1 AND 128
      AND kind ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
    ),
  resource_id uuid NOT NULL,
  effect_window text NOT NULL
    CONSTRAINT job_effects_effect_window_check CHECK (
      length(btrim(effect_window)) BETWEEN 1 AND 128
    ),
  job_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT job_effects_revision_check CHECK (revision >= 1),
  CONSTRAINT job_effects_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT job_effects_ws_scope_kind_resource_window_unique
    UNIQUE (workspace_id, scope_id, kind, resource_id, effect_window),
  CONSTRAINT job_effects_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT,
  CONSTRAINT job_effects_job_fk
    FOREIGN KEY (workspace_id, scope_id, job_id)
    REFERENCES public.job_outbox(workspace_id, scope_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX job_effects_scope_fk_idx
  ON public.job_effects (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX job_effects_ws_scope_job_idx
  ON public.job_effects (workspace_id, scope_id, job_id);

CREATE FUNCTION app_rls.enforce_job_effects_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Committed job effects are append-only and immutable'
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_job_effects_append_only()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER job_effects_append_only_trg
  BEFORE UPDATE OR DELETE ON public.job_effects
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_job_effects_append_only();

SELECT app_rls.apply_domain_table_policies('public.job_effects'::regclass);
REVOKE ALL ON TABLE public.job_effects
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.job_effects FROM tresorium_app;
REVOKE UPDATE, DELETE ON TABLE public.job_effects FROM tresorium_worker;

DROP POLICY rls_insert ON public.job_effects;
DROP POLICY rls_update ON public.job_effects;
DROP POLICY rls_delete ON public.job_effects;

CREATE POLICY rls_insert ON public.job_effects
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND actor_user_id = (SELECT app_rls.ctx_user_id())
  );

-- =============================================================================
-- 4. public.job_schedules (durable recurring schedule definitions separated from execution)
-- =============================================================================

CREATE TABLE public.job_schedules (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
  scope_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  visibility text NOT NULL
    CONSTRAINT job_schedules_visibility_check CHECK (visibility IN ('private', 'shared')),
  actor_user_id uuid NOT NULL,
  actor_role text NOT NULL
    CONSTRAINT job_schedules_actor_role_check CHECK (actor_role IN ('owner', 'member')),
  actor_epoch bigint NOT NULL
    CONSTRAINT job_schedules_actor_epoch_check CHECK (actor_epoch >= 1),
  kind text NOT NULL
    CONSTRAINT job_schedules_kind_check CHECK (
      length(btrim(kind)) BETWEEN 1 AND 128
      AND kind ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
    ),
  module_key text NULL
    CONSTRAINT job_schedules_module_key_check CHECK (
      module_key IS NULL OR module_key IN (
        'budgets',
        'goals',
        'subscriptions_cards',
        'receipts_invoices',
        'investments_net_worth',
        'household',
        'country_packs',
        'ai_assistant'
      )
    ),
  resource_id uuid NOT NULL,
  schedule_key text NOT NULL
    CONSTRAINT job_schedules_schedule_key_check CHECK (
      length(btrim(schedule_key)) BETWEEN 1 AND 96
    ),
  interval_seconds integer NOT NULL
    CONSTRAINT job_schedules_interval_seconds_check CHECK (interval_seconds BETWEEN 1 AND 2592000),
  cron_expr text NULL
    CONSTRAINT job_schedules_cron_expr_check CHECK (
      cron_expr IS NULL OR length(btrim(cron_expr)) BETWEEN 5 AND 128
    ),
  timezone text NOT NULL DEFAULT 'UTC'
    CONSTRAINT job_schedules_timezone_check CHECK (
      length(btrim(timezone)) BETWEEN 1 AND 128
    ),
  enabled boolean NOT NULL DEFAULT true,
  next_run_at timestamptz NOT NULL,
  last_run_at timestamptz NULL,
  last_job_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1
    CONSTRAINT job_schedules_revision_check CHECK (revision >= 1),
  CONSTRAINT job_schedules_ws_scope_id_unique
    UNIQUE (workspace_id, scope_id, id),
  CONSTRAINT job_schedules_ws_scope_kind_resource_key_unique
    UNIQUE (workspace_id, scope_id, kind, resource_id, schedule_key),
  CONSTRAINT job_schedules_scope_fk
    FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
    REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
    ON DELETE RESTRICT
);

CREATE INDEX job_schedules_scope_fk_idx
  ON public.job_schedules (workspace_id, scope_id, owner_user_id, visibility);

CREATE INDEX job_schedules_due_idx
  ON public.job_schedules (next_run_at ASC, id ASC)
  WHERE enabled = true;

CREATE FUNCTION app_rls.enforce_job_schedule_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.module_key IS DISTINCT FROM OLD.module_key
     OR NEW.resource_id IS DISTINCT FROM OLD.resource_id
     OR NEW.schedule_key IS DISTINCT FROM OLD.schedule_key
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Job schedule identity and target coordinates are immutable'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_job_schedule_immutability()
  FROM PUBLIC, tresorium_app, tresorium_worker, tresorium_bootstrap, tresorium_auth, tresorium_audit;

CREATE TRIGGER job_schedules_immutable_identity_trg
  BEFORE UPDATE ON public.job_schedules
  FOR EACH ROW
  EXECUTE FUNCTION app_rls.enforce_job_schedule_immutability();

SELECT app_rls.apply_domain_table_policies('public.job_schedules'::regclass);
REVOKE ALL ON TABLE public.job_schedules
  FROM PUBLIC, tresorium_bootstrap, tresorium_auth, tresorium_audit;

DROP POLICY rls_insert ON public.job_schedules;
DROP POLICY rls_update ON public.job_schedules;
DROP POLICY rls_delete ON public.job_schedules;

CREATE POLICY rls_insert ON public.job_schedules
  AS PERMISSIVE
  FOR INSERT
  TO tresorium_app, tresorium_worker
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND actor_user_id = (SELECT app_rls.ctx_user_id())
    AND actor_role = (SELECT app_rls.ctx_role())
    AND EXISTS (
      SELECT 1
      FROM public.memberships AS m
      WHERE m.workspace_id = (SELECT app_rls.ctx_workspace_id())
        AND m.user_id = (SELECT app_rls.ctx_user_id())
        AND m.status = 'active'
        AND m.role = (SELECT app_rls.ctx_role())
        AND m.epoch = job_schedules.actor_epoch
    )
  );

-- Prevent member -> owner privilege escalation via actor_* forgery on schedule UPDATE:
-- members may only update their own schedules (owners may update any shared schedule),
-- and every updated row MUST bind actor_user_id/actor_role/actor_epoch to the caller's live membership.
CREATE POLICY rls_update_app ON public.job_schedules
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_app
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND (
      actor_user_id = (SELECT app_rls.ctx_user_id())
      OR (SELECT app_rls.ctx_role()) = 'owner'
    )
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND actor_user_id = (SELECT app_rls.ctx_user_id())
    AND actor_role = (SELECT app_rls.ctx_role())
    AND EXISTS (
      SELECT 1
      FROM public.memberships AS m
      WHERE m.workspace_id = (SELECT app_rls.ctx_workspace_id())
        AND m.user_id = (SELECT app_rls.ctx_user_id())
        AND m.status = 'active'
        AND m.role = (SELECT app_rls.ctx_role())
        AND m.epoch = job_schedules.actor_epoch
    )
  );

CREATE POLICY rls_update_worker ON public.job_schedules
  AS PERMISSIVE
  FOR UPDATE
  TO tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
  )
  WITH CHECK (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND actor_user_id = (SELECT app_rls.ctx_user_id())
    AND actor_role = (SELECT app_rls.ctx_role())
    AND EXISTS (
      SELECT 1
      FROM public.memberships AS m
      WHERE m.workspace_id = (SELECT app_rls.ctx_workspace_id())
        AND m.user_id = (SELECT app_rls.ctx_user_id())
        AND m.status = 'active'
        AND m.role = (SELECT app_rls.ctx_role())
        AND m.epoch = job_schedules.actor_epoch
    )
  );

CREATE POLICY rls_delete ON public.job_schedules
  AS PERMISSIVE
  FOR DELETE
  TO tresorium_app, tresorium_worker
  USING (
    workspace_id = (SELECT app_rls.ctx_workspace_id())
    AND (SELECT app_rls.verify_context(ARRAY['owner', 'member']))
    AND (
      visibility = 'shared'
      OR (visibility = 'private' AND owner_user_id = (SELECT app_rls.ctx_user_id()))
    )
    AND (
      actor_user_id = (SELECT app_rls.ctx_user_id())
      OR (SELECT app_rls.ctx_role()) = 'owner'
    )
  );

-- =============================================================================
-- 5. Narrow `app_worker` SECURITY DEFINER routing/state helpers (tresorium_worker ONLY)
--    Resolves ONLY opaque job routing coordinates and manages operational state
--    transitions without ever bypassing domain-table FORCE RLS.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS app_worker;

REVOKE ALL ON SCHEMA app_worker FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;

ALTER DEFAULT PRIVILEGES IN SCHEMA app_worker REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_worker REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_worker REVOKE ALL ON FUNCTIONS FROM PUBLIC;

GRANT USAGE ON SCHEMA app_worker TO tresorium_worker;

CREATE FUNCTION app_worker.get_job_routing(p_job_id uuid)
RETURNS TABLE (
  id uuid,
  workspace_id uuid,
  scope_id uuid,
  owner_user_id uuid,
  visibility text,
  actor_user_id uuid,
  actor_role text,
  actor_epoch bigint,
  kind text,
  module_key text,
  resource_id uuid,
  effect_window text,
  dedupe_key text,
  status text,
  attempts integer,
  max_attempts integer,
  timeout_ms integer,
  available_at timestamptz,
  cancel_reason text,
  last_error_code text,
  last_error text,
  live_membership_status text,
  live_membership_role text,
  live_membership_epoch bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    j.id,
    j.workspace_id,
    j.scope_id,
    j.owner_user_id,
    j.visibility,
    j.actor_user_id,
    j.actor_role,
    j.actor_epoch,
    j.kind,
    j.module_key,
    j.resource_id,
    j.effect_window,
    j.dedupe_key,
    j.status,
    j.attempts,
    j.max_attempts,
    j.timeout_ms,
    j.available_at,
    j.cancel_reason,
    j.last_error_code,
    j.last_error,
    m.status AS live_membership_status,
    m.role AS live_membership_role,
    m.epoch AS live_membership_epoch
  FROM public.job_outbox AS j
  LEFT JOIN public.memberships AS m
    ON m.workspace_id = j.workspace_id
   AND m.user_id = j.actor_user_id
  WHERE j.id = p_job_id
  LIMIT 1;
$$;

CREATE FUNCTION app_worker.claim_job_for_execution(
  p_job_id uuid,
  p_lease_ms integer DEFAULT NULL,
  p_pgboss_job_id uuid DEFAULT NULL
)
RETURNS TABLE (
  claimed boolean,
  already_running boolean,
  stale_delivery boolean,
  id uuid,
  workspace_id uuid,
  scope_id uuid,
  owner_user_id uuid,
  visibility text,
  actor_user_id uuid,
  actor_role text,
  actor_epoch bigint,
  kind text,
  module_key text,
  resource_id uuid,
  effect_window text,
  dedupe_key text,
  status text,
  attempts integer,
  max_attempts integer,
  timeout_ms integer,
  available_at timestamptz,
  cancel_reason text,
  last_error_code text,
  last_error text,
  revision bigint,
  live_membership_status text,
  live_membership_role text,
  live_membership_epoch bigint
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_row public.job_outbox%ROWTYPE;
  v_live_status text;
  v_live_role text;
  v_live_epoch bigint;
  v_lease_ms integer;
BEGIN
  SELECT j.*
    INTO v_row
  FROM public.job_outbox AS j
  WHERE j.id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT m.status, m.role, m.epoch
    INTO v_live_status, v_live_role, v_live_epoch
  FROM public.memberships AS m
  WHERE m.workspace_id = v_row.workspace_id
    AND m.user_id = v_row.actor_user_id
  LIMIT 1;

  -- Terminal states cannot be reclaimed or overwritten
  IF v_row.status IN ('completed', 'cancelled', 'dead_letter') THEN
    RETURN QUERY SELECT
      false, false, false,
      v_row.id, v_row.workspace_id, v_row.scope_id, v_row.owner_user_id, v_row.visibility,
      v_row.actor_user_id, v_row.actor_role, v_row.actor_epoch,
      v_row.kind, v_row.module_key, v_row.resource_id, v_row.effect_window, v_row.dedupe_key,
      v_row.status, v_row.attempts, v_row.max_attempts, v_row.timeout_ms,
      v_row.available_at, v_row.cancel_reason, v_row.last_error_code, v_row.last_error,
      v_row.revision, v_live_status, v_live_role, v_live_epoch;
    RETURN;
  END IF;

  -- Active unexpired execution lease fences out concurrent workers
  IF v_row.status = 'running'
     AND v_row.lease_expires_at IS NOT NULL
     AND v_row.lease_expires_at > now() THEN
    RETURN QUERY SELECT
      false, true, false,
      v_row.id, v_row.workspace_id, v_row.scope_id, v_row.owner_user_id, v_row.visibility,
      v_row.actor_user_id, v_row.actor_role, v_row.actor_epoch,
      v_row.kind, v_row.module_key, v_row.resource_id, v_row.effect_window, v_row.dedupe_key,
      v_row.status, v_row.attempts, v_row.max_attempts, v_row.timeout_ms,
      v_row.available_at, v_row.cancel_reason, v_row.last_error_code, v_row.last_error,
      v_row.revision, v_live_status, v_live_role, v_live_epoch;
    RETURN;
  END IF;

  -- Queue-delivered executions MUST match the active pgboss_job_id and respect retry backoff
  IF p_pgboss_job_id IS NOT NULL THEN
    IF v_row.pgboss_job_id IS DISTINCT FROM p_pgboss_job_id
       OR (v_row.status = 'retry' AND v_row.available_at > now()) THEN
      RETURN QUERY SELECT
        false, false, true,
        v_row.id, v_row.workspace_id, v_row.scope_id, v_row.owner_user_id, v_row.visibility,
        v_row.actor_user_id, v_row.actor_role, v_row.actor_epoch,
        v_row.kind, v_row.module_key, v_row.resource_id, v_row.effect_window, v_row.dedupe_key,
        v_row.status, v_row.attempts, v_row.max_attempts, v_row.timeout_ms,
        v_row.available_at, v_row.cancel_reason, v_row.last_error_code, v_row.last_error,
        v_row.revision, v_live_status, v_live_role, v_live_epoch;
      RETURN;
    END IF;
  END IF;

  v_lease_ms := GREATEST(50, COALESCE(p_lease_ms, v_row.timeout_ms + 30000));

  UPDATE public.job_outbox
  SET status = 'running',
      started_at = now(),
      lease_expires_at = now() + (v_lease_ms * interval '1 millisecond'),
      updated_at = now(),
      revision = public.job_outbox.revision + 1
  WHERE public.job_outbox.id = p_job_id
  RETURNING public.job_outbox.* INTO v_row;

  RETURN QUERY SELECT
    true, false, false,
    v_row.id, v_row.workspace_id, v_row.scope_id, v_row.owner_user_id, v_row.visibility,
    v_row.actor_user_id, v_row.actor_role, v_row.actor_epoch,
    v_row.kind, v_row.module_key, v_row.resource_id, v_row.effect_window, v_row.dedupe_key,
    v_row.status, v_row.attempts, v_row.max_attempts, v_row.timeout_ms,
    v_row.available_at, v_row.cancel_reason, v_row.last_error_code, v_row.last_error,
    v_row.revision, v_live_status, v_live_role, v_live_epoch;
END;
$$;

-- Claims newly pending rows, due retry rows, expired running leases (crashed workers),
-- and orphaned dispatched rows whose pgboss.job is no longer live ('created'/'active').
-- Never duplicates a legitimately queued pgboss.job during backlog or worker downtime.
CREATE FUNCTION app_worker.claim_pending_outbox(
  p_limit integer DEFAULT 50,
  p_queue_name text DEFAULT 'tresorium_jobs'
)
RETURNS TABLE (
  id uuid,
  kind text,
  available_at timestamptz,
  max_attempts integer,
  timeout_ms integer
)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    j.id,
    j.kind,
    j.available_at,
    j.max_attempts,
    j.timeout_ms
  FROM public.job_outbox AS j
  WHERE (
    j.status IN ('pending', 'retry')
    AND j.available_at <= now()
  )
  OR (
    j.status = 'running'
    AND j.lease_expires_at IS NOT NULL
    AND j.lease_expires_at <= now()
  )
  OR (
    j.status = 'dispatched'
    AND (
      j.pgboss_job_id IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM pgboss.job AS b
        WHERE b.name = COALESCE(p_queue_name, 'tresorium_jobs')
          AND b.id = j.pgboss_job_id
          AND b.state IN ('created', 'active')
      )
    )
  )
  ORDER BY COALESCE(j.lease_expires_at, j.dispatched_at, j.available_at) ASC, j.created_at ASC, j.id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
  FOR UPDATE SKIP LOCKED;
$$;

CREATE FUNCTION app_worker.claim_pending_outbox_by_id(
  p_job_id uuid,
  p_queue_name text DEFAULT 'tresorium_jobs'
)
RETURNS TABLE (
  id uuid,
  kind text,
  available_at timestamptz,
  max_attempts integer,
  timeout_ms integer
)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    j.id,
    j.kind,
    j.available_at,
    j.max_attempts,
    j.timeout_ms
  FROM public.job_outbox AS j
  WHERE j.id = p_job_id
    AND (
      (j.status IN ('pending', 'retry') AND j.available_at <= now())
      OR (j.status = 'running' AND j.lease_expires_at IS NOT NULL AND j.lease_expires_at <= now())
      OR (
        j.status = 'dispatched'
        AND (
          j.pgboss_job_id IS NULL
          OR NOT EXISTS (
            SELECT 1
            FROM pgboss.job AS b
            WHERE b.name = COALESCE(p_queue_name, 'tresorium_jobs')
              AND b.id = j.pgboss_job_id
              AND b.state IN ('created', 'active')
          )
        )
      )
    )
  LIMIT 1
  FOR UPDATE SKIP LOCKED;
$$;

CREATE FUNCTION app_worker.mark_outbox_dispatched(
  p_job_id uuid,
  p_pgboss_job_id uuid,
  p_queue_name text DEFAULT 'tresorium_jobs'
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_updated integer;
BEGIN
  UPDATE public.job_outbox AS j
  SET status = 'dispatched',
      pgboss_job_id = COALESCE(p_pgboss_job_id, j.pgboss_job_id),
      dispatched_at = now(),
      lease_expires_at = NULL,
      updated_at = now(),
      revision = j.revision + 1
  WHERE j.id = p_job_id
    AND j.status NOT IN ('completed', 'cancelled', 'dead_letter')
    AND (
      (j.status IN ('pending', 'retry') AND j.available_at <= now())
      OR (j.status = 'running' AND j.lease_expires_at IS NOT NULL AND j.lease_expires_at <= now())
      OR (
        j.status = 'dispatched'
        AND (
          j.pgboss_job_id IS NULL
          OR NOT EXISTS (
            SELECT 1
            FROM pgboss.job AS b
            WHERE b.name = COALESCE(p_queue_name, 'tresorium_jobs')
              AND b.id = j.pgboss_job_id
              AND b.state IN ('created', 'active')
          )
        )
      )
    );

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$$;

-- Fenced state transition: requires exact claimed `revision` AND refuses to overwrite
-- terminal `completed` or `cancelled` states so stale workers can never clobber results.
CREATE FUNCTION app_worker.transition_job_state(
  p_job_id uuid,
  p_expected_revision bigint,
  p_status text,
  p_attempts integer DEFAULT NULL,
  p_available_at timestamptz DEFAULT NULL,
  p_cancel_reason text DEFAULT NULL,
  p_error_code text DEFAULT NULL,
  p_error_message text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_updated integer;
BEGIN
  IF p_status NOT IN ('pending', 'dispatched', 'running', 'retry', 'completed', 'cancelled', 'dead_letter') THEN
    RAISE EXCEPTION 'Invalid job_outbox target status: %', p_status
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.job_outbox
  SET status = p_status,
      attempts = COALESCE(p_attempts, attempts),
      available_at = COALESCE(p_available_at, available_at),
      pgboss_job_id = CASE WHEN p_status IN ('pending', 'retry') THEN NULL ELSE pgboss_job_id END,
      lease_expires_at = CASE WHEN p_status = 'running' THEN lease_expires_at ELSE NULL END,
      started_at = CASE WHEN p_status = 'running' THEN now() ELSE started_at END,
      completed_at = CASE WHEN p_status = 'completed' THEN now() ELSE completed_at END,
      cancelled_at = CASE WHEN p_status = 'cancelled' THEN now() ELSE cancelled_at END,
      dead_lettered_at = CASE WHEN p_status = 'dead_letter' THEN now() ELSE dead_lettered_at END,
      cancel_reason = CASE
        WHEN p_status = 'cancelled' THEN p_cancel_reason
        ELSE cancel_reason
      END,
      last_error_code = CASE
        WHEN p_status = 'completed' THEN NULL
        WHEN p_error_code IS NOT NULL THEN p_error_code
        ELSE last_error_code
      END,
      last_error = CASE
        WHEN p_status = 'completed' THEN NULL
        WHEN p_error_message IS NOT NULL THEN left(p_error_message, 500)
        ELSE last_error
      END,
      updated_at = now(),
      revision = revision + 1
  WHERE id = p_job_id
    AND revision = p_expected_revision
    AND status NOT IN ('completed', 'cancelled');

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$$;

CREATE FUNCTION app_worker.claim_due_schedules(p_limit integer DEFAULT 50)
RETURNS TABLE (
  id uuid,
  workspace_id uuid,
  scope_id uuid,
  owner_user_id uuid,
  visibility text,
  actor_user_id uuid,
  actor_role text,
  actor_epoch bigint,
  kind text,
  module_key text,
  resource_id uuid,
  schedule_key text,
  bucket_window text,
  live_membership_status text,
  live_membership_role text,
  live_membership_epoch bigint
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT s.id, s.next_run_at AS slot_at, s.interval_seconds
    FROM public.job_schedules AS s
    WHERE s.enabled = true
      AND s.next_run_at <= now()
    ORDER BY s.next_run_at ASC, s.id ASC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
    FOR UPDATE SKIP LOCKED
  ),
  advanced AS (
    UPDATE public.job_schedules AS s
    SET last_run_at = now(),
        next_run_at = GREATEST(
          due.slot_at + (due.interval_seconds * interval '1 second'),
          now() + (due.interval_seconds * interval '1 second')
        ),
        updated_at = now(),
        revision = s.revision + 1
    FROM due
    WHERE s.id = due.id
    RETURNING
      s.id,
      s.workspace_id,
      s.scope_id,
      s.owner_user_id,
      s.visibility,
      s.actor_user_id,
      s.actor_role,
      s.actor_epoch,
      s.kind,
      s.module_key,
      s.resource_id,
      s.schedule_key,
      due.slot_at
  )
  SELECT
    a.id,
    a.workspace_id,
    a.scope_id,
    a.owner_user_id,
    a.visibility,
    a.actor_user_id,
    a.actor_role,
    a.actor_epoch,
    a.kind,
    a.module_key,
    a.resource_id,
    a.schedule_key,
    'sched:' || a.schedule_key || ':' || to_char(date_trunc('second', a.slot_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS bucket_window,
    m.status AS live_membership_status,
    m.role AS live_membership_role,
    m.epoch AS live_membership_epoch
  FROM advanced AS a
  LEFT JOIN public.memberships AS m
    ON m.workspace_id = a.workspace_id
   AND m.user_id = a.actor_user_id;
END;
$$;

CREATE FUNCTION app_worker.record_schedule_dispatch(
  p_schedule_id uuid,
  p_job_id uuid DEFAULT NULL,
  p_disable boolean DEFAULT false
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_updated integer;
BEGIN
  UPDATE public.job_schedules
  SET last_job_id = COALESCE(p_job_id, last_job_id),
      enabled = CASE WHEN p_disable THEN false ELSE enabled END,
      updated_at = now(),
      revision = revision + 1
  WHERE id = p_schedule_id;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$$;

REVOKE ALL ON FUNCTION app_worker.get_job_routing(uuid)
  FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON FUNCTION app_worker.claim_job_for_execution(uuid, integer, uuid)
  FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON FUNCTION app_worker.claim_pending_outbox(integer, text)
  FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON FUNCTION app_worker.claim_pending_outbox_by_id(uuid, text)
  FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON FUNCTION app_worker.mark_outbox_dispatched(uuid, uuid, text)
  FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON FUNCTION app_worker.transition_job_state(uuid, bigint, text, integer, timestamptz, text, text, text)
  FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON FUNCTION app_worker.claim_due_schedules(integer)
  FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;
REVOKE ALL ON FUNCTION app_worker.record_schedule_dispatch(uuid, uuid, boolean)
  FROM PUBLIC, tresorium_app, tresorium_bootstrap, tresorium_auth, tresorium_audit;

GRANT EXECUTE ON FUNCTION app_worker.get_job_routing(uuid) TO tresorium_worker;
GRANT EXECUTE ON FUNCTION app_worker.claim_job_for_execution(uuid, integer, uuid) TO tresorium_worker;
GRANT EXECUTE ON FUNCTION app_worker.claim_pending_outbox(integer, text) TO tresorium_worker;
GRANT EXECUTE ON FUNCTION app_worker.claim_pending_outbox_by_id(uuid, text) TO tresorium_worker;
GRANT EXECUTE ON FUNCTION app_worker.mark_outbox_dispatched(uuid, uuid, text) TO tresorium_worker;
GRANT EXECUTE ON FUNCTION app_worker.transition_job_state(uuid, bigint, text, integer, timestamptz, text, text, text) TO tresorium_worker;
GRANT EXECUTE ON FUNCTION app_worker.claim_due_schedules(integer) TO tresorium_worker;
GRANT EXECUTE ON FUNCTION app_worker.record_schedule_dispatch(uuid, uuid, boolean) TO tresorium_worker;
