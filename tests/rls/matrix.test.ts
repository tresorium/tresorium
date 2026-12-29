import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provision, resolveContext } from "../../apps/api/src/bootstrap.js";
import { type Ctx, ForbiddenError, type Scope } from "../../packages/core/src/types.js";
import {
  assertScope,
  loadMigrationFiles,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

/**
 * Explicit allowlist of schema-qualified technical (non-tenant) tables that do not use RLS.
 * Every table listed here MUST have an explicit negative access test verifying
 * `tresorium_app` and `tresorium_worker` get `42501` (insufficient_privilege) on all DML.
 */
const TECHNICAL_TABLE_EXCEPTIONS: readonly string[] = [
  "public.schema_migrations",
  "auth.user",
  "auth.session",
  "auth.account",
  "auth.verification",
  "auth.passkey",
  "auth.twoFactor",
  "auth.refresh_families",
  "auth.refresh_tokens",
  "auth.personal_access_tokens",
  "auth.rate_limits",
];
/**
 * Explicit allowlist of worker-only technical queue tables in `pgboss` (M2-04).
 * Every table listed here MUST exist, deny ALL DML (`42501`) to `tresorium_app`,
 * `tresorium_bootstrap`, `tresorium_auth`, and `tresorium_audit`, and deny
 * `TRUNCATE` to `tresorium_worker`.
 */
const WORKER_ONLY_TECHNICAL_TABLES: readonly string[] = [
  "pgboss.bam",
  "pgboss.instance",
  "pgboss.job",
  "pgboss.job_common",
  "pgboss.job_dependency",
  "pgboss.queue",
  "pgboss.queue_stats",
  "pgboss.schedule",
  "pgboss.subscription",
  "pgboss.version",
  "pgboss.warning",
];
const TECHNICAL_EXCEPTION_SET = new Set<string>([
  ...TECHNICAL_TABLE_EXCEPTIONS,
  ...WORKER_ONLY_TECHNICAL_TABLES,
]);

const NON_SYSTEM_SCHEMA_PREDICATE = `
  n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg_toast%'
  AND n.nspname NOT LIKE 'pg_temp%'
`;

const NON_PRIVILEGED_ROLES = [
  "tresorium_app",
  "tresorium_audit",
  "tresorium_auth",
  "tresorium_bootstrap",
  "tresorium_worker",
] as const;

const STANDARD_DOMAIN_COLUMNS = [
  "id",
  "workspace_id",
  "scope_id",
  "owner_user_id",
  "visibility",
  "created_at",
  "revision",
] as const;

const EXPECTED_SCOPE_FK_PAIRS: ReadonlyMap<string, string> = new Map([
  ["workspace_id", "workspace_id"],
  ["scope_id", "id"],
  ["owner_user_id", "owner_user_id"],
  ["visibility", "visibility"],
]);

interface QualifiedRelation {
  readonly schemaname: string;
  readonly tablename: string;
}

async function findUnprotectedTables(
  adminPool: TestPgPool,
): Promise<string[]> {
  const res = await adminPool.query<{
    schemaname: string;
    tablename: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
    policy_count: string;
  }>(`
    SELECT
      n.nspname AS schemaname,
      c.relname AS tablename,
      c.relrowsecurity,
      c.relforcerowsecurity,
      (
        SELECT COUNT(*)::text
        FROM pg_catalog.pg_policies p
        WHERE p.schemaname = n.nspname
          AND p.tablename = c.relname
      ) AS policy_count
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${NON_SYSTEM_SCHEMA_PREDICATE}
      AND c.relkind IN ('r', 'p')
    ORDER BY n.nspname ASC, c.relname ASC
  `);

  return res.rows
    .map((row) => ({
      ...row,
      qualifiedName: `${row.schemaname}.${row.tablename}`,
    }))
    .filter((row) => !TECHNICAL_EXCEPTION_SET.has(row.qualifiedName))
    .filter(
      (row) =>
        !row.relrowsecurity ||
        !row.relforcerowsecurity ||
        Number(row.policy_count) === 0,
    )
    .map((row) => row.qualifiedName);
}

async function findElevatedViews(adminPool: TestPgPool): Promise<string[]> {
  const res = await adminPool.query<{
    schemaname: string;
    viewname: string;
    relkind: string;
    reloptions: string[] | null;
  }>(`
    SELECT
      n.nspname AS schemaname,
      c.relname AS viewname,
      c.relkind::text AS relkind,
      c.reloptions
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${NON_SYSTEM_SCHEMA_PREDICATE}
      AND c.relkind IN ('v', 'm')
    ORDER BY n.nspname ASC, c.relname ASC
  `);

  return res.rows
    .filter((row) => {
      // Materialized views cannot enforce security_invoker RLS at query time
      if (row.relkind === "m") return true;
      const options = row.reloptions ?? [];
      const hasSecurityInvoker = options.some(
        (opt) =>
          opt === "security_invoker=true" ||
          opt === "security_invoker=on" ||
          opt === "security_invoker=1",
      );
      return !hasSecurityInvoker;
    })
    .map((row) => `${row.schemaname}.${row.viewname}`);
}

async function discoverDomainTables(
  adminPool: TestPgPool,
): Promise<QualifiedRelation[]> {
  const res = await adminPool.query<{
    schemaname: string;
    tablename: string;
  }>(
    `
    SELECT
      n.nspname AS schemaname,
      c.relname AS tablename
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    WHERE ${NON_SYSTEM_SCHEMA_PREDICATE}
      AND c.relkind IN ('r', 'p')
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND a.attname = ANY($1::text[])
    GROUP BY n.nspname, c.relname
    HAVING COUNT(DISTINCT a.attname) = $2
    ORDER BY n.nspname ASC, c.relname ASC
    `,
    [STANDARD_DOMAIN_COLUMNS, STANDARD_DOMAIN_COLUMNS.length],
  );
  return res.rows;
}

function matchesCompositeScopesFk(
  localCols: readonly string[],
  refCols: readonly string[],
): boolean {
  if (localCols.length !== 4 || refCols.length !== 4) return false;
  const seen = new Set<string>();
  for (let i = 0; i < 4; i++) {
    const local = localCols[i]!;
    const ref = refCols[i]!;
    if (EXPECTED_SCOPE_FK_PAIRS.get(local) !== ref) return false;
    seen.add(local);
  }
  return seen.size === 4;
}

async function hasValidCompositeScopesFk(
  adminPool: TestPgPool,
  schemaname: string,
  tablename: string,
): Promise<boolean> {
  const res = await adminPool.query<{
    conname: string;
    local_cols: string[];
    ref_cols: string[];
  }>(
    `
    SELECT
      con.conname,
      array_agg(la.attname::text ORDER BY u.ord) AS local_cols,
      array_agg(ra.attname::text ORDER BY u.ord) AS ref_cols
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_class ref ON ref.oid = con.confrelid
    JOIN pg_catalog.pg_namespace ref_n ON ref_n.oid = ref.relnamespace
    CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS u(local_attnum, ref_attnum, ord)
    JOIN pg_catalog.pg_attribute la
      ON la.attrelid = con.conrelid AND la.attnum = u.local_attnum
    JOIN pg_catalog.pg_attribute ra
      ON ra.attrelid = con.confrelid AND ra.attnum = u.ref_attnum
    WHERE n.nspname = $1
      AND c.relname = $2
      AND con.contype = 'f'
      AND ref_n.nspname = 'public'
      AND ref.relname = 'scopes'
    GROUP BY con.oid, con.conname
    `,
    [schemaname, tablename],
  );
  return res.rows.some((row) =>
    matchesCompositeScopesFk(row.local_cols, row.ref_cols),
  );
}

function quoteQualifiedTable(qualifiedTableName: string): string {
  const parts = qualifiedTableName.split(".");
  if (parts.length !== 2) {
    throw new Error(`Invalid qualified table name: ${qualifiedTableName}`);
  }
  return `"${parts[0]!}"."${parts[1]!}"`;
}

async function assertTechnicalExceptionDenied(
  pool: TestPgPool,
  qualifiedTableName: string,
): Promise<void> {
  const quoted = quoteQualifiedTable(qualifiedTableName);

  switch (qualifiedTableName) {
    case "public.schema_migrations":
      await expect(
        pool.query("SELECT version FROM public.schema_migrations LIMIT 1"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        pool.query(
          "INSERT INTO public.schema_migrations (version, name, checksum) VALUES (999999, 'tamper.sql', 'deadbeef')",
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        pool.query(
          "UPDATE public.schema_migrations SET checksum = 'tamper' WHERE version = 1",
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        pool.query("DELETE FROM public.schema_migrations WHERE version = 1"),
      ).rejects.toMatchObject({ code: "42501" });
      return;

    case "auth.user":
    case "auth.session":
    case "auth.account":
    case "auth.verification":
    case "auth.passkey":
    case "auth.twoFactor":
    case "auth.refresh_families":
    case "auth.refresh_tokens":
    case "auth.personal_access_tokens":
    case "public.audit_events":
    case "public.audit_checkpoints":
      await expect(
        pool.query(`SELECT 1 FROM ${quoted} LIMIT 1`),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        pool.query(`INSERT INTO ${quoted} DEFAULT VALUES`),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        pool.query(`UPDATE ${quoted} SET id = id`),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        pool.query(`DELETE FROM ${quoted}`),
      ).rejects.toMatchObject({ code: "42501" });
      return;

    case "auth.rate_limits":
      await expect(
        pool.query(`SELECT 1 FROM ${quoted} LIMIT 1`),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        pool.query(
          `INSERT INTO ${quoted} (bucket_key, hit_count, window_reset_at) VALUES ('probe', 1, now())`,
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        pool.query(`UPDATE ${quoted} SET hit_count = hit_count`),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        pool.query(`DELETE FROM ${quoted}`),
      ).rejects.toMatchObject({ code: "42501" });
      return;

    case "pgboss.bam":
    case "pgboss.instance":
    case "pgboss.job":
    case "pgboss.job_common":
    case "pgboss.job_dependency":
    case "pgboss.queue":
    case "pgboss.queue_stats":
    case "pgboss.schedule":
    case "pgboss.subscription":
    case "pgboss.version":
    case "pgboss.warning":
      await expect(
        pool.query(`SELECT 1 FROM ${quoted} LIMIT 1`),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        pool.query(`INSERT INTO ${quoted} DEFAULT VALUES`),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        pool.query(`DELETE FROM ${quoted}`),
      ).rejects.toMatchObject({ code: "42501" });
      return;

    default:
      throw new Error(
        `Missing explicit negative access test for technical table exception: ${qualifiedTableName}`,
      );
  }
}

async function loadScope(
  adminPool: TestPgPool,
  workspaceId: string,
  visibility: "shared" | "private",
  ownerUserId?: string,
): Promise<Scope> {
  const res = ownerUserId
    ? await adminPool.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: "shared" | "private";
      }>(
        "SELECT workspace_id, id, owner_user_id, visibility FROM public.scopes WHERE workspace_id = $1 AND visibility = $2 AND owner_user_id = $3",
        [workspaceId, visibility, ownerUserId],
      )
    : await adminPool.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: "shared" | "private";
      }>(
        "SELECT workspace_id, id, owner_user_id, visibility FROM public.scopes WHERE workspace_id = $1 AND visibility = $2",
        [workspaceId, visibility],
      );
  const row = res.rows[0];
  if (!row) {
    throw new Error(
      `Expected scope missing (workspace=${workspaceId}, visibility=${visibility})`,
    );
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

async function runCatalogAndPrivilegeAudit(
  adminPool: TestPgPool,
  appPool: TestPgPool,
  workerPool: TestPgPool,
): Promise<void> {
  // 1. Every non-technical table across ALL non-system schemas has ENABLE + FORCE RLS and >= 1 policy
  const unprotectedTables = await findUnprotectedTables(adminPool);
  expect(unprotectedTables).toEqual([]);

  // Negative proof: verify unprotected tables in non-public schemas are also caught
  await adminPool.query(
    "CREATE TABLE app_rls._rls_audit_unprotected_probe (id integer PRIMARY KEY)",
  );
  try {
    const detectedTables = await findUnprotectedTables(adminPool);
    expect(detectedTables).toContain("app_rls._rls_audit_unprotected_probe");
  } finally {
    await adminPool.query(
      "DROP TABLE IF EXISTS app_rls._rls_audit_unprotected_probe",
    );
  }

  // 2. Every technical table exception actually exists and denies app & worker on SELECT/INSERT/UPDATE/DELETE
  for (const exceptionTable of TECHNICAL_TABLE_EXCEPTIONS) {
    const existsRes = await adminPool.query<{ reg: string | null }>(
      "SELECT to_regclass($1) AS reg",
      [quoteQualifiedTable(exceptionTable)],
    );
    expect(existsRes.rows[0]?.reg, `technical table exists: ${exceptionTable}`).not.toBeNull();
    await assertTechnicalExceptionDenied(appPool, exceptionTable);
    await assertTechnicalExceptionDenied(workerPool, exceptionTable);
  }

  // 2b. Every worker-only technical table (pgboss.*) exists, denies tresorium_app (42501),
  //     and grants tresorium_worker SELECT/INSERT/UPDATE/DELETE without TRUNCATE
  for (const workerTable of WORKER_ONLY_TECHNICAL_TABLES) {
    const existsRes = await adminPool.query<{ reg: string | null }>(
      "SELECT to_regclass($1) AS reg",
      [quoteQualifiedTable(workerTable)],
    );
    expect(existsRes.rows[0]?.reg, `worker technical table exists: ${workerTable}`).not.toBeNull();
    await assertTechnicalExceptionDenied(appPool, workerTable);
  }
  const workerBossVersion = await workerPool.query<{ version: number }>(
    "SELECT version FROM pgboss.version",
  );
  expect(workerBossVersion.rows.length).toBeGreaterThanOrEqual(1);
  await expect(
    appPool.query("SELECT * FROM app_worker.get_job_routing($1::uuid)", [
      crypto.randomUUID(),
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    appPool.query(
      "SELECT * FROM app_worker.claim_job_for_execution($1::uuid, NULL, NULL)",
      [crypto.randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    appPool.query(
      "SELECT * FROM app_worker.claim_pending_outbox(10, 'tresorium_jobs')",
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    appPool.query(
      "SELECT * FROM app_worker.claim_pending_outbox_by_id($1::uuid, 'tresorium_jobs')",
      [crypto.randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    appPool.query(
      "SELECT app_worker.mark_outbox_dispatched($1::uuid, $2::uuid, 'tresorium_jobs')",
      [crypto.randomUUID(), crypto.randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    appPool.query(
      "SELECT app_worker.transition_job_state($1::uuid, 1::bigint, 'cancelled', NULL, NULL, 'probe', NULL, NULL)",
      [crypto.randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    appPool.query("SELECT * FROM app_worker.claim_due_schedules(10)"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    appPool.query(
      "SELECT app_worker.record_schedule_dispatch($1::uuid, NULL, false)",
      [crypto.randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "42501" });

  // 3. Zero elevated (non-security_invoker) views or materialized views across ALL non-system schemas
  const elevatedViews = await findElevatedViews(adminPool);
  expect(elevatedViews).toEqual([]);

  // Negative proof: verify the view audit actively catches definer views in both public and non-public schemas
  await adminPool.query(
    "CREATE VIEW public._rls_audit_definer_probe AS SELECT id FROM public.scopes",
  );
  await adminPool.query(
    "CREATE VIEW app_rls._rls_audit_definer_probe AS SELECT id FROM public.scopes",
  );
  try {
    const detected = await findElevatedViews(adminPool);
    expect(detected).toContain("public._rls_audit_definer_probe");
    expect(detected).toContain("app_rls._rls_audit_definer_probe");
  } finally {
    await adminPool.query("DROP VIEW IF EXISTS public._rls_audit_definer_probe");
    await adminPool.query(
      "DROP VIEW IF EXISTS app_rls._rls_audit_definer_probe",
    );
  }

  // 4. Role attributes: non-superuser, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOLOGIN
  const roleRes = await adminPool.query<{
    rolname: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    rolreplication: boolean;
    rolcanlogin: boolean;
  }>(
    `
    SELECT
      rolname,
      rolsuper,
      rolbypassrls,
      rolcreatedb,
      rolcreaterole,
      rolreplication,
      rolcanlogin
    FROM pg_catalog.pg_roles
    WHERE rolname = ANY($1::text[])
    ORDER BY rolname ASC
    `,
    [NON_PRIVILEGED_ROLES],
  );
  expect(roleRes.rows).toEqual([
    {
      rolname: "tresorium_app",
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolcanlogin: false,
    },
    {
      rolname: "tresorium_audit",
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolcanlogin: false,
    },
    {
      rolname: "tresorium_auth",
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolcanlogin: false,
    },
    {
      rolname: "tresorium_bootstrap",
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolcanlogin: false,
    },
    {
      rolname: "tresorium_worker",
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolcanlogin: false,
    },
  ]);

  // 5. Runtime, worker, and bootstrap roles own ZERO relations or functions across all non-system schemas
  const ownedRelations = await adminPool.query<{
    nspname: string;
    relname: string;
    owner: string;
  }>(
    `
    SELECT n.nspname, c.relname, pg_catalog.pg_get_userbyid(c.relowner) AS owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${NON_SYSTEM_SCHEMA_PREDICATE}
      AND pg_catalog.pg_get_userbyid(c.relowner) = ANY($1::text[])
    `,
    [NON_PRIVILEGED_ROLES],
  );
  expect(ownedRelations.rows).toEqual([]);

  const ownedFunctions = await adminPool.query<{
    nspname: string;
    proname: string;
    owner: string;
  }>(
    `
    SELECT n.nspname, p.proname, pg_catalog.pg_get_userbyid(p.proowner) AS owner
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE ${NON_SYSTEM_SCHEMA_PREDICATE}
      AND pg_catalog.pg_get_userbyid(p.proowner) = ANY($1::text[])
    `,
    [NON_PRIVILEGED_ROLES],
  );
  expect(ownedFunctions.rows).toEqual([]);

  // 6. Least-privilege grants across ALL non-system schemas:
  //    - tresorium_app & tresorium_worker hold zero TRUNCATE on any table/view
  //    - tresorium_bootstrap holds zero SELECT/INSERT/UPDATE/DELETE/TRUNCATE on any table/view
  //    - PUBLIC holds zero DML privileges on tables/views and zero EXECUTE on any function (including public.*)
  //    - Every SECURITY DEFINER function pins search_path in proconfig
  const unsafeGrants = await adminPool.query<{
    nspname: string;
    relname: string;
    role: string;
    priv: string;
  }>(`
    SELECT n.nspname, c.relname, rp.role, rp.priv
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN (
      VALUES
        ('tresorium_app', 'TRUNCATE'),
        ('tresorium_worker', 'TRUNCATE'),
        ('tresorium_auth', 'TRUNCATE'),
        ('tresorium_audit', 'UPDATE'),
        ('tresorium_audit', 'DELETE'),
        ('tresorium_audit', 'TRUNCATE'),
        ('tresorium_bootstrap', 'SELECT'),
        ('tresorium_bootstrap', 'INSERT'),
        ('tresorium_bootstrap', 'UPDATE'),
        ('tresorium_bootstrap', 'DELETE'),
        ('tresorium_bootstrap', 'TRUNCATE')
    ) AS rp(role, priv)
    WHERE ${NON_SYSTEM_SCHEMA_PREDICATE}
      AND c.relkind IN ('r', 'p', 'v', 'm')
      AND pg_catalog.has_table_privilege(rp.role, c.oid, rp.priv)
  `);
  expect(unsafeGrants.rows).toEqual([]);

  // tresorium_auth holds ZERO DML privileges on any relation outside schema 'auth'
  const authOutsideSchemaGrants = await adminPool.query<{
    nspname: string;
    relname: string;
    priv: string;
  }>(`
    SELECT n.nspname, c.relname, p.priv
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) AS p(priv)
    WHERE ${NON_SYSTEM_SCHEMA_PREDICATE}
      AND n.nspname <> 'auth'
      AND c.relkind IN ('r', 'p', 'v', 'm')
      AND pg_catalog.has_table_privilege('tresorium_auth', c.oid, p.priv)
  `);
  expect(authOutsideSchemaGrants.rows).toEqual([]);

  // tresorium_audit holds SELECT/INSERT ONLY on public.audit_events and public.audit_checkpoints
  const auditUnexpectedGrants = await adminPool.query<{
    nspname: string;
    relname: string;
    priv: string;
  }>(`
    SELECT n.nspname, c.relname, p.priv
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) AS p(priv)
    WHERE ${NON_SYSTEM_SCHEMA_PREDICATE}
      AND NOT (n.nspname = 'public' AND c.relname IN ('audit_events', 'audit_checkpoints'))
      AND c.relkind IN ('r', 'p', 'v', 'm')
      AND pg_catalog.has_table_privilege('tresorium_audit', c.oid, p.priv)
  `);
  expect(auditUnexpectedGrants.rows).toEqual([]);

  const publicTableGrants = await adminPool.query<{
    nspname: string;
    relname: string;
    priv: string;
  }>(`
    SELECT n.nspname, c.relname, p.priv
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) AS p(priv)
    WHERE ${NON_SYSTEM_SCHEMA_PREDICATE}
      AND c.relkind IN ('r', 'p', 'v', 'm')
      AND pg_catalog.has_table_privilege('public', c.oid, p.priv)
  `);
  expect(publicTableGrants.rows).toEqual([]);

  const publicFuncGrants = await adminPool.query<{
    nspname: string;
    proname: string;
  }>(`
    SELECT n.nspname, p.proname
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE ${NON_SYSTEM_SCHEMA_PREDICATE}
      AND pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')
  `);
  expect(publicFuncGrants.rows).toEqual([]);

  const secDefFunctions = await adminPool.query<{
    schemaname: string;
    proname: string;
    proconfig: string[] | null;
  }>(`
    SELECT
      n.nspname AS schemaname,
      p.proname,
      p.proconfig
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE ${NON_SYSTEM_SCHEMA_PREDICATE}
      AND p.prosecdef = true
    ORDER BY n.nspname ASC, p.proname ASC
  `);
  expect(secDefFunctions.rows.length).toBeGreaterThanOrEqual(4);
  const unpinnedSecDef = secDefFunctions.rows
    .filter((row) => {
      const cfg = row.proconfig ?? [];
      return !cfg.some((entry) => /^search_path=/.test(entry));
    })
    .map((row) => `${row.schemaname}.${row.proname}`);
  expect(unpinnedSecDef).toEqual([]);

  // 7. Bootstrap and DDL installer functions are blocked for app & worker logins
  for (const loginPool of [appPool, workerPool]) {
    await expect(
      loginPool.query(
        "SELECT * FROM app_bootstrap.resolve_membership($1::uuid, $2::uuid)",
        [crypto.randomUUID(), crypto.randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      loginPool.query(
        "SELECT * FROM app_bootstrap.provision_personal_workspace($1::uuid)",
        [crypto.randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      loginPool.query(
        "SELECT * FROM app_bootstrap.resolve_default_workspace($1::uuid)",
        [crypto.randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      loginPool.query(
        "SELECT * FROM app_bootstrap.list_user_workspaces($1::uuid)",
        [crypto.randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      loginPool.query(
        "SELECT * FROM app_bootstrap.create_household_workspace($1::uuid, 'Probe')",
        [crypto.randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      loginPool.query(
        "SELECT * FROM app_bootstrap.accept_workspace_invite($1::text, $2::uuid, 'a@b.test', true)",
        ["0".repeat(64), crypto.randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      loginPool.query(
        "SELECT * FROM app_bootstrap.change_member_role($1::uuid, 'owner', $2::uuid, $3::uuid, 'viewer', NULL)",
        [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      loginPool.query(
        "SELECT app_rls.apply_domain_table_policies('public.scopes'::regclass)",
      ),
    ).rejects.toMatchObject({ code: "42501" });
  }
}

async function runIsolationMatrix(
  db: TestDatabase,
  targetUrl: string,
): Promise<void> {
  const adminPool = db.createPool(targetUrl);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    targetUrl,
  );
  const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"], targetUrl);
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    targetUrl,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  // Install a production-template domain table + security_invoker view to validate
  // the full domain table contract until 006_ledger.sql adds production ledger tables.
  await adminPool.query(`
    CREATE TABLE public.rls_matrix_entries (
      id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
      workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
      scope_id uuid NOT NULL,
      owner_user_id uuid NOT NULL,
      visibility text NOT NULL
        CONSTRAINT rls_matrix_entries_visibility_check CHECK (visibility IN ('private', 'shared')),
      label text NOT NULL,
      amount_minor bigint NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      revision bigint NOT NULL DEFAULT 1
        CONSTRAINT rls_matrix_entries_revision_check CHECK (revision >= 1),
      CONSTRAINT rls_matrix_entries_ws_scope_id_unique
        UNIQUE (workspace_id, scope_id, id),
      CONSTRAINT rls_matrix_entries_scope_fk
        FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
        REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
        ON DELETE RESTRICT
    );

    CREATE INDEX rls_matrix_entries_ws_scope_idx
      ON public.rls_matrix_entries (workspace_id, scope_id, id);

    SELECT app_rls.apply_domain_table_policies('public.rls_matrix_entries'::regclass);

    CREATE VIEW public.rls_matrix_entries_v
      WITH (security_invoker = true) AS
      SELECT id, workspace_id, scope_id, owner_user_id, visibility, label, amount_minor, created_at, revision
      FROM public.rls_matrix_entries;

    REVOKE ALL ON TABLE public.rls_matrix_entries_v FROM PUBLIC, tresorium_bootstrap;
    GRANT SELECT ON TABLE public.rls_matrix_entries_v TO tresorium_app, tresorium_worker;
  `);

  // Run full catalog & privilege audit (includes the new domain table and security_invoker view)
  await runCatalogAndPrivilegeAudit(adminPool, appPool, workerPool);

  // Verify tresorium_auth & tresorium_audit runtime boundary isolation and append-only audit immutability
  const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"], targetUrl);
  const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"], targetUrl);
  const authPool = db.createPool(authUrl);
  const auditPool = db.createPool(auditUrl);

  for (const domainTable of [
    "public.workspaces",
    "public.memberships",
    "public.workspace_invites",
    "public.scopes",
    "public.key_versions",
    "public.idempotency_keys",
    "public.shared_settlements",
    "public.settlement_source_links",
    "public.settlement_cleanup_queue",
    "public.job_outbox",
    "public.job_effects",
    "public.job_schedules",
    "pgboss.version",
    "pgboss.job",
    "pgboss.queue",
    "public.rls_matrix_entries",
    "public.schema_migrations",
    "public.audit_events",
    "public.audit_checkpoints",
  ]) {
    await expect(
      authPool.query(`SELECT 1 FROM ${quoteQualifiedTable(domainTable)} LIMIT 1`),
    ).rejects.toMatchObject({ code: "42501" });
  }

  for (const forbiddenForAudit of [
    "auth.user",
    "auth.session",
    "auth.refresh_families",
    "auth.refresh_tokens",
    "auth.personal_access_tokens",
    "auth.rate_limits",
    "public.workspaces",
    "public.memberships",
    "public.workspace_invites",
    "public.scopes",
    "public.key_versions",
    "public.idempotency_keys",
    "public.shared_settlements",
    "public.settlement_source_links",
    "public.settlement_cleanup_queue",
    "public.job_outbox",
    "public.job_effects",
    "public.job_schedules",
    "pgboss.version",
    "pgboss.job",
    "pgboss.queue",
    "public.schema_migrations",
  ]) {
    await expect(
      auditPool.query(
        `SELECT 1 FROM ${quoteQualifiedTable(forbiddenForAudit)} LIMIT 1`,
      ),
    ).rejects.toMatchObject({ code: "42501" });
  }

  for (const nonWorkerPool of [bootstrapPool, authPool, auditPool]) {
    for (const pgbossTable of WORKER_ONLY_TECHNICAL_TABLES) {
      await assertTechnicalExceptionDenied(nonWorkerPool, pgbossTable);
    }
    await expect(
      nonWorkerPool.query("SELECT * FROM app_worker.get_job_routing($1::uuid)", [
        crypto.randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      nonWorkerPool.query(
        "SELECT * FROM app_worker.claim_job_for_execution($1::uuid, NULL, NULL)",
        [crypto.randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });
  }

  for (const auditTable of ["public.audit_events", "public.audit_checkpoints"]) {
    // app & worker must also be denied all DML on audit tables (42501) in addition to FORCE RLS
    await assertTechnicalExceptionDenied(appPool, auditTable);
    await assertTechnicalExceptionDenied(workerPool, auditTable);
    const quoted = quoteQualifiedTable(auditTable);
    for (const pool of [adminPool, auditPool]) {
      await expect(
        pool.query(`UPDATE ${quoted} SET id = id`),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(pool.query(`DELETE FROM ${quoted}`)).rejects.toMatchObject({
        code: "42501",
      });
      await expect(pool.query(`TRUNCATE ${quoted} CASCADE`)).rejects.toMatchObject({
        code: "42501",
      });
    }
  }

  // Verify shared market tables (public.market_quotes & public.market_gaps) role privilege matrix:
  // - tresorium_worker: SELECT, INSERT, UPDATE on market_quotes & market_gaps; DELETE denied (42501)
  // - tresorium_app: SELECT-only on market_quotes (INSERT/UPDATE/DELETE -> 42501); SELECT/INSERT/UPDATE on market_gaps (DELETE -> 42501)
  // - tresorium_auth, tresorium_audit, tresorium_bootstrap: ALL DML denied (42501) on both tables
  const marketTag = crypto.randomBytes(4).toString("hex");
  const quoteSource = `rls_matrix_${marketTag}`;
  const quoteInsertSql = `INSERT INTO public.market_quotes
    (source, table_number, instrument, currency, effective_day, quoted_at, basis, value_n, value_d)
    VALUES ($1, '001/A/TEST', 'EUR/PLN', 'PLN', '2026-01-15', '2026-01-15T12:00:00Z', 'fixing', 42500, 10000)
    RETURNING id`;
  const gapInsertSql = `INSERT INTO public.market_gaps
    (source, from_currency, to_currency, requested_day, mode)
    VALUES ($1, 'EUR', 'PLN', '2026-01-15', 'ledger')
    RETURNING id`;

  try {
    // 1. tresorium_worker can INSERT, SELECT, UPDATE on public.market_quotes, cannot DELETE
    const workerQuoteIns = await workerPool.query<{ id: string }>(quoteInsertSql, [
      quoteSource,
    ]);
    const insertedQuoteId = workerQuoteIns.rows[0]!.id;
    const workerQuoteSel = await workerPool.query<{ id: string }>(
      "SELECT id FROM public.market_quotes WHERE id = $1::uuid",
      [insertedQuoteId],
    );
    expect(workerQuoteSel.rows).toHaveLength(1);
    const workerQuoteUpd = await workerPool.query(
      "UPDATE public.market_quotes SET value_n = 42600 WHERE id = $1::uuid",
      [insertedQuoteId],
    );
    expect(workerQuoteUpd.rowCount).toBe(1);
    await expect(
      workerPool.query("DELETE FROM public.market_quotes WHERE id = $1::uuid", [
        insertedQuoteId,
      ]),
    ).rejects.toMatchObject({ code: "42501" });

    // 2. tresorium_app is SELECT-only on public.market_quotes
    const appQuoteSel = await appPool.query<{ id: string }>(
      "SELECT id FROM public.market_quotes WHERE id = $1::uuid",
      [insertedQuoteId],
    );
    expect(appQuoteSel.rows).toHaveLength(1);
    await expect(
      appPool.query(quoteInsertSql, [`${quoteSource}_app`]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      appPool.query(
        "UPDATE public.market_quotes SET value_n = 42700 WHERE id = $1::uuid",
        [insertedQuoteId],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      appPool.query("DELETE FROM public.market_quotes WHERE id = $1::uuid", [
        insertedQuoteId,
      ]),
    ).rejects.toMatchObject({ code: "42501" });

    // 3. tresorium_app and tresorium_worker can INSERT, SELECT, UPDATE on public.market_gaps, cannot DELETE
    for (const [label, rolePool] of [
      ["app", appPool],
      ["worker", workerPool],
    ] as const) {
      const gapIns = await rolePool.query<{ id: string }>(gapInsertSql, [
        `${quoteSource}_${label}`,
      ]);
      const gapId = gapIns.rows[0]!.id;
      const gapSel = await rolePool.query<{ id: string }>(
        "SELECT id FROM public.market_gaps WHERE id = $1::uuid",
        [gapId],
      );
      expect(gapSel.rows).toHaveLength(1);
      const gapUpd = await rolePool.query(
        "UPDATE public.market_gaps SET attempts = attempts + 1 WHERE id = $1::uuid",
        [gapId],
      );
      expect(gapUpd.rowCount).toBe(1);
      await expect(
        rolePool.query("DELETE FROM public.market_gaps WHERE id = $1::uuid", [
          gapId,
        ]),
      ).rejects.toMatchObject({ code: "42501" });
    }

    // 4. tresorium_auth, tresorium_audit, and tresorium_bootstrap are denied all DML on both tables (42501)
    for (const deniedPool of [authPool, auditPool, bootstrapPool]) {
      await expect(
        deniedPool.query("SELECT 1 FROM public.market_quotes LIMIT 1"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        deniedPool.query(quoteInsertSql, [`${quoteSource}_denied`]),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        deniedPool.query(
          "UPDATE public.market_quotes SET value_n = value_n WHERE id = $1::uuid",
          [insertedQuoteId],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        deniedPool.query("DELETE FROM public.market_quotes"),
      ).rejects.toMatchObject({ code: "42501" });

      await expect(
        deniedPool.query("SELECT 1 FROM public.market_gaps LIMIT 1"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        deniedPool.query(gapInsertSql, [`${quoteSource}_denied`]),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        deniedPool.query("UPDATE public.market_gaps SET attempts = attempts"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        deniedPool.query("DELETE FROM public.market_gaps"),
      ).rejects.toMatchObject({ code: "42501" });
    }
  } finally {
    await adminPool.query(
      "DELETE FROM public.market_quotes WHERE source LIKE $1",
      [`${quoteSource}%`],
    );
    await adminPool.query(
      "DELETE FROM public.market_gaps WHERE source LIKE $1",
      [`${quoteSource}%`],
    );
  }

  // Provision Workspace A (ownerA, memberA, viewerA) and Workspace B (ownerB)
  const ownerAId = crypto.randomUUID();
  const memberAId = crypto.randomUUID();
  const memberA2Id = crypto.randomUUID();
  const viewerAId = crypto.randomUUID();
  const ownerBId = crypto.randomUUID();

  const ownerAProv = await provision(ownerAId, { db: bootstrapPool });
  const ownerBProv = await provision(ownerBId, { db: bootstrapPool });

  const wsA = ownerAProv.workspace_id;
  const wsB = ownerBProv.workspace_id;

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1, $2, 'member', 'active'),
            ($1, $3, 'member', 'active'),
            ($1, $4, 'viewer', 'active')`,
    [wsA, memberAId, memberA2Id, viewerAId],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1, $2, 'private'),
            ($1, $3, 'private')`,
    [wsA, memberAId, viewerAId],
  );

  const ownerACtx = await resolveContext(ownerAId, wsA, bootstrapPool);
  const memberACtx = await resolveContext(memberAId, wsA, bootstrapPool);
  const memberA2Ctx = await resolveContext(memberA2Id, wsA, bootstrapPool);
  const viewerACtx = await resolveContext(viewerAId, wsA, bootstrapPool);
  const ownerBCtx = await resolveContext(ownerBId, wsB, bootstrapPool);

  const aShared = await loadScope(adminPool, wsA, "shared");
  const ownerAPrivate = await loadScope(adminPool, wsA, "private", ownerAId);
  const memberAPrivate = await loadScope(adminPool, wsA, "private", memberAId);
  const viewerAPrivate = await loadScope(adminPool, wsA, "private", viewerAId);
  const bShared = await loadScope(adminPool, wsB, "shared");
  const ownerBPrivate = await loadScope(adminPool, wsB, "private", ownerBId);

  const seedEntry = async (
    scope: Scope,
    label: string,
    amountMinor: number,
  ): Promise<string> => {
    const res = await adminPool.query<{ id: string }>(
      `INSERT INTO public.rls_matrix_entries (workspace_id, scope_id, owner_user_id, visibility, label, amount_minor)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        label,
        amountMinor,
      ],
    );
    return res.rows[0]!.id;
  };

  const aSharedRowId = await seedEntry(aShared, "a-shared", 1000);
  const ownerAPrivRowId = await seedEntry(ownerAPrivate, "a-owner-private", 2500);
  const memberAPrivRowId = await seedEntry(memberAPrivate, "a-member-private", 4000);
  const viewerAPrivRowId = await seedEntry(viewerAPrivate, "a-viewer-private", 500);
  await seedEntry(bShared, "b-shared", 9000);
  await seedEntry(ownerBPrivate, "b-owner-private", 16000);

  // =========================================================================
  // MATRIX A: public.workspaces (SELECT, COUNT, UPDATE, immutability, INSERT/DELETE deny)
  // =========================================================================
  for (const [poolLabel, loginPool] of [
    ["tresorium_app", appPool],
    ["tresorium_worker", workerPool],
  ] as const) {
    // Unscoped sees 0 rows
    const unscopedWs = await loginPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.workspaces",
    );
    expect(Number(unscopedWs.rows[0]?.cnt), `${poolLabel} unscoped workspaces`).toBe(0);

    // owner, member, viewer see only their own workspace (COUNT = 1)
    for (const ctx of [ownerACtx, memberACtx, viewerACtx]) {
      const ids = await withScope(
        ctx,
        async (tx) => {
          const r = await tx.client.query<{ id: string }>(
            "SELECT id FROM public.workspaces",
          );
          return r.rows.map((x) => x.id);
        },
        { pool: loginPool },
      );
      expect(ids, `${poolLabel} ${ctx.role} workspaces`).toEqual([wsA]);
    }

    // Owner can update mutable fields, cannot mutate id or personal_owner_user_id
    await withScope(
      ownerACtx,
      async (tx) => {
        const upd = await tx.client.query(
          "UPDATE public.workspaces SET timezone = 'UTC' WHERE id = $1::uuid",
          [wsA],
        );
        expect(upd.rowCount).toBe(1);
      },
      { pool: loginPool },
    );

    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.workspaces SET personal_owner_user_id = $1::uuid WHERE id = $2::uuid",
            [memberAId, wsA],
          );
        },
        { pool: loginPool },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // Member & viewer cannot update workspaces (0 rows affected)
    for (const ctx of [memberACtx, viewerACtx]) {
      const updatedCount = await withScope(
        ctx,
        async (tx) => {
          const r = await tx.client.query(
            "UPDATE public.workspaces SET timezone = 'America/New_York' WHERE id = $1::uuid",
            [wsA],
          );
          return r.rowCount ?? 0;
        },
        { pool: loginPool },
      );
      expect(updatedCount).toBe(0);
    }

    // Cross-workspace owner cannot update wsA
    const crossWsUpdate = await withScope(
      ownerBCtx,
      async (tx) => {
        const r = await tx.client.query(
          "UPDATE public.workspaces SET timezone = 'America/New_York' WHERE id = $1::uuid",
          [wsA],
        );
        return r.rowCount ?? 0;
      },
      { pool: loginPool },
    );
    expect(crossWsUpdate).toBe(0);

    // INSERT and DELETE on workspaces are denied (42501) even for owner
    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "INSERT INTO public.workspaces (kind) VALUES ('household')",
          );
        },
        { pool: loginPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "DELETE FROM public.workspaces WHERE id = $1::uuid",
            [wsA],
          );
        },
        { pool: loginPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });
  }

  // =========================================================================
  // MATRIX B: public.memberships (owner admin, member/viewer read-only, live role change/revocation)
  // =========================================================================
  for (const loginPool of [appPool, workerPool]) {
    const unscopedMem = await loginPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.memberships",
    );
    expect(Number(unscopedMem.rows[0]?.cnt)).toBe(0);

    for (const ctx of [ownerACtx, memberACtx, viewerACtx]) {
      const visibleWs = await withScope(
        ctx,
        async (tx) => {
          const r = await tx.client.query<{ workspace_id: string }>(
            "SELECT DISTINCT workspace_id FROM public.memberships",
          );
          return r.rows.map((x) => x.workspace_id);
        },
        { pool: loginPool },
      );
      expect(visibleWs).toEqual([wsA]);
    }

    // member and viewer cannot INSERT, UPDATE, or DELETE memberships
    for (const ctx of [memberACtx, viewerACtx]) {
      await expect(
        withScope(
          ctx,
          async (tx) => {
            await tx.client.query(
              "INSERT INTO public.memberships (workspace_id, user_id, role, status) VALUES ($1::uuid, $2::uuid, 'viewer', 'active')",
              [wsA, crypto.randomUUID()],
            );
          },
          { pool: loginPool },
        ),
      ).rejects.toMatchObject({ code: "42501" });

      const upd = await withScope(
        ctx,
        async (tx) => {
          const r = await tx.client.query(
            "UPDATE public.memberships SET role = 'owner' WHERE workspace_id = $1::uuid AND user_id = $2::uuid",
            [wsA, ctx.user_id],
          );
          return r.rowCount ?? 0;
        },
        { pool: loginPool },
      );
      expect(upd).toBe(0);

      const del = await withScope(
        ctx,
        async (tx) => {
          const r = await tx.client.query(
            "DELETE FROM public.memberships WHERE workspace_id = $1::uuid AND user_id = $2::uuid",
            [wsA, viewerAId],
          );
          return r.rowCount ?? 0;
        },
        { pool: loginPool },
      );
      expect(del).toBe(0);
    }

    // Owner cannot insert membership into foreign workspace B
    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "INSERT INTO public.memberships (workspace_id, user_id, role, status) VALUES ($1::uuid, $2::uuid, 'viewer', 'active')",
            [wsB, crypto.randomUUID()],
          );
        },
        { pool: loginPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });
  }

  // Owner lifecycle test: INSERT member -> demote to viewer -> revoke -> DELETE
  const tempUserId = crypto.randomUUID();
  await withScope(
    ownerACtx,
    async (tx) => {
      await tx.client.query(
        "INSERT INTO public.memberships (workspace_id, user_id, role, status) VALUES ($1::uuid, $2::uuid, 'member', 'active')",
        [wsA, tempUserId],
      );
    },
    { pool: appPool },
  );

  const tempMemberCtx: Ctx = {
    workspace_id: wsA,
    user_id: tempUserId,
    role: "member",
  };
  const tempInitialCount = await withScope(
    tempMemberCtx,
    async (tx) => {
      const r = await tx.client.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM public.rls_matrix_entries",
      );
      return Number(r.rows[0]?.cnt);
    },
    { pool: appPool },
  );
  expect(tempInitialCount).toBe(1); // sees a-shared

  // Owner demotes tempUser from member -> viewer (incrementing epoch)
  await withScope(
    ownerACtx,
    async (tx) => {
      const r = await tx.client.query(
        "UPDATE public.memberships SET role = 'viewer', epoch = epoch + 1 WHERE workspace_id = $1::uuid AND user_id = $2::uuid",
        [wsA, tempUserId],
      );
      expect(r.rowCount).toBe(1);
    },
    { pool: appPool },
  );

  // Stale 'member' Ctx is immediately rejected with 403 ForbiddenError
  await expect(
    withScope(
      tempMemberCtx,
      async () => "should-not-run",
      { pool: appPool },
    ),
  ).rejects.toBeInstanceOf(ForbiddenError);

  // Updated 'viewer' Ctx can read shared rows but cannot write
  const tempViewerCtx: Ctx = {
    workspace_id: wsA,
    user_id: tempUserId,
    role: "viewer",
  };
  await expect(
    withScope(
      tempViewerCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.rls_matrix_entries (workspace_id, scope_id, owner_user_id, visibility, label, amount_minor)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'demoted-write', 1)`,
          [aShared.workspace_id, aShared.scope_id, aShared.owner_user_id],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "42501" });

  // Owner revokes tempUser -> immediately blocked even with viewer Ctx & raw SQL
  await withScope(
    ownerACtx,
    async (tx) => {
      await tx.client.query(
        "UPDATE public.memberships SET status = 'revoked', epoch = epoch + 1 WHERE workspace_id = $1::uuid AND user_id = $2::uuid",
        [wsA, tempUserId],
      );
    },
    { pool: appPool },
  );

  await expect(
    withScope(tempViewerCtx, async () => "should-not-run", { pool: appPool }),
  ).rejects.toBeInstanceOf(ForbiddenError);

  // Owner deletes temporary membership cleanly
  await withScope(
    ownerACtx,
    async (tx) => {
      const r = await tx.client.query(
        "DELETE FROM public.memberships WHERE workspace_id = $1::uuid AND user_id = $2::uuid",
        [wsA, tempUserId],
      );
      expect(r.rowCount).toBe(1);
    },
    { pool: appPool },
  );

  // =========================================================================
  // MATRIX B2: public.workspace_invites (owner-only RLS, no DELETE, immutability, app.epoch GUC)
  // =========================================================================
  const inviteTokenHash = crypto.createHash("sha256").update(`rls-inv-${crypto.randomUUID()}`).digest("hex");
  const insertedInviteId = await withScope(
    ownerACtx,
    async (tx) => {
      const r = await tx.client.query<{ id: string }>(
        `INSERT INTO public.workspace_invites (
           workspace_id, invited_by_user_id, email, role, token_hash, expires_at
         )
         VALUES ($1::uuid, $2::uuid, 'invitee-rls@tresorium.test', 'member', $3::text, now() + interval '48 hours')
         RETURNING id`,
        [wsA, ownerAId, inviteTokenHash],
      );
      return r.rows[0]!.id;
    },
    { pool: appPool },
  );

  for (const loginPool of [appPool, workerPool]) {
    // Unscoped sees 0 invites
    const unscopedInv = await loginPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.workspace_invites",
    );
    expect(Number(unscopedInv.rows[0]?.cnt)).toBe(0);

    // Owner A sees 1 invite; member A, viewer A, and foreign owner B see 0 invites
    const ownerInvCount = await withScope(
      ownerACtx,
      async (tx) => {
        const r = await tx.client.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM public.workspace_invites",
        );
        return Number(r.rows[0]?.cnt);
      },
      { pool: loginPool },
    );
    expect(ownerInvCount).toBe(1);

    for (const nonOwnerCtx of [memberACtx, viewerACtx, ownerBCtx]) {
      const visibleInv = await withScope(
        nonOwnerCtx,
        async (tx) => {
          const r = await tx.client.query<{ cnt: string }>(
            "SELECT COUNT(*)::text AS cnt FROM public.workspace_invites",
          );
          return Number(r.rows[0]?.cnt);
        },
        { pool: loginPool },
      );
      expect(visibleInv).toBe(0);
    }

    // Member & viewer cannot INSERT invites (42501); DELETE is denied even for owner (42501)
    await expect(
      withScope(
        memberACtx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.workspace_invites (
               workspace_id, invited_by_user_id, email, role, token_hash, expires_at
             )
             VALUES ($1::uuid, $2::uuid, 'denied@tresorium.test', 'viewer', $3::text, now() + interval '48 hours')`,
            [wsA, memberAId, "a".repeat(64)],
          );
        },
        { pool: loginPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "DELETE FROM public.workspace_invites WHERE id = $1::uuid",
            [insertedInviteId],
          );
        },
        { pool: loginPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Stale expectedEpoch is rejected fail-closed by withScope & app_rls.verify_context / lock_and_verify_context
    const unscopedLockVerify = await loginPool.query<{ ok: boolean }>(
      "SELECT app_rls.lock_and_verify_context(ARRAY['owner', 'member', 'viewer']) AS ok",
    );
    expect(unscopedLockVerify.rows[0]?.ok).toBe(false);

    const matchedLockVerify = await withScope(
      ownerACtx,
      async (tx) => {
        const res = await tx.client.query<{ ok: boolean }>(
          "SELECT app_rls.lock_and_verify_context(ARRAY['owner']) AS ok",
        );
        return res.rows[0]?.ok === true;
      },
      { pool: loginPool, expectedEpoch: 1n },
    );
    expect(matchedLockVerify).toBe(true);

    await expect(
      withScope(
        ownerACtx,
        async () => "should-not-run",
        { pool: loginPool, expectedEpoch: 999n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }

  // Owner can revoke pending invite; immutability trigger blocks tampering token_hash
  await expect(
    withScope(
      ownerACtx,
      async (tx) => {
        await tx.client.query(
          "UPDATE public.workspace_invites SET token_hash = $1::text WHERE id = $2::uuid",
          ["b".repeat(64), insertedInviteId],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "22023" });

  await withScope(
    ownerACtx,
    async (tx) => {
      const r = await tx.client.query(
        `UPDATE public.workspace_invites
         SET revoked_at = now(), revoked_by_user_id = $1::uuid, revoke_reason = 'rls_matrix_cleanup'
         WHERE id = $2::uuid`,
        [ownerAId, insertedInviteId],
      );
      expect(r.rowCount).toBe(1);
    },
    { pool: appPool },
  );

  // =========================================================================
  // MATRIX C: public.scopes (private isolation even from owner, INSERT rules, immutability, DELETE deny)
  // =========================================================================
  const scopeExpectations: Array<{
    name: string;
    ctx: Ctx;
    expectedScopeIds: string[];
  }> = [
    {
      name: "ownerA",
      ctx: ownerACtx,
      expectedScopeIds: [aShared.scope_id, ownerAPrivate.scope_id].sort(),
    },
    {
      name: "memberA",
      ctx: memberACtx,
      expectedScopeIds: [aShared.scope_id, memberAPrivate.scope_id].sort(),
    },
    {
      name: "viewerA",
      ctx: viewerACtx,
      expectedScopeIds: [aShared.scope_id, viewerAPrivate.scope_id].sort(),
    },
    {
      name: "ownerB",
      ctx: ownerBCtx,
      expectedScopeIds: [bShared.scope_id, ownerBPrivate.scope_id].sort(),
    },
  ];

  for (const loginPool of [appPool, workerPool]) {
    const unscopedScopes = await loginPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.scopes",
    );
    expect(Number(unscopedScopes.rows[0]?.cnt)).toBe(0);

    for (const item of scopeExpectations) {
      const found = await withScope(
        item.ctx,
        async (tx) => {
          const r = await tx.client.query<{ id: string }>(
            "SELECT id FROM public.scopes ORDER BY id ASC",
          );
          return r.rows.map((x) => x.id);
        },
        { pool: loginPool },
      );
      expect(found, `scopes visible to ${item.name}`).toEqual(
        item.expectedScopeIds,
      );
    }

    // Even ownerA cannot assertScope on memberA's or viewerA's private scope
    await withScope(
      ownerACtx,
      async (tx) => {
        await assertScope(tx, aShared);
        await assertScope(tx, ownerAPrivate);
        await expect(assertScope(tx, memberAPrivate)).rejects.toBeInstanceOf(
          ForbiddenError,
        );
        await expect(assertScope(tx, viewerAPrivate)).rejects.toBeInstanceOf(
          ForbiddenError,
        );
        await expect(assertScope(tx, bShared)).rejects.toBeInstanceOf(
          ForbiddenError,
        );
      },
      { pool: loginPool },
    );

    // viewer cannot insert a scope; owner/member cannot forge another owner_user_id on scope insert
    await expect(
      withScope(
        viewerACtx,
        async (tx) => {
          await tx.client.query(
            "INSERT INTO public.scopes (workspace_id, owner_user_id, visibility) VALUES ($1::uuid, $2::uuid, 'private')",
            [wsA, viewerAId],
          );
        },
        { pool: loginPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "INSERT INTO public.scopes (workspace_id, owner_user_id, visibility) VALUES ($1::uuid, $2::uuid, 'private')",
            [wsA, memberA2Id],
          );
        },
        { pool: loginPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // DELETE on scopes is denied (42501)
    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "DELETE FROM public.scopes WHERE id = $1::uuid",
            [ownerAPrivate.scope_id],
          );
        },
        { pool: loginPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // UPDATE immutable scope columns is denied (22023)
    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.scopes SET id = $1::uuid WHERE id = $2::uuid",
            [crypto.randomUUID(), ownerAPrivate.scope_id],
          );
        },
        { pool: loginPool },
      ),
    ).rejects.toMatchObject({ code: "22023" });
  }

  // Active member2 CAN create their own private scope
  const createdScopeId = await withScope(
    memberA2Ctx,
    async (tx) => {
      const r = await tx.client.query<{ id: string }>(
        "INSERT INTO public.scopes (workspace_id, owner_user_id, visibility) VALUES ($1::uuid, $2::uuid, 'private') RETURNING id",
        [wsA, memberA2Id],
      );
      return r.rows[0]?.id;
    },
    { pool: appPool },
  );
  expect(createdScopeId).toBeTruthy();

  // =========================================================================
  // MATRIX D: Domain tables (SELECT, COUNT/SUM aggregates, security_invoker view, INSERT/UPDATE/DELETE)
  // =========================================================================
  const domainReadCases: Array<{
    name: string;
    ctx: Ctx;
    expectedLabels: string[];
    expectedCount: number;
    expectedSum: number;
  }> = [
    {
      name: "ownerA",
      ctx: ownerACtx,
      expectedLabels: ["a-owner-private", "a-shared"],
      expectedCount: 2,
      expectedSum: 3500,
    },
    {
      name: "memberA",
      ctx: memberACtx,
      expectedLabels: ["a-member-private", "a-shared"],
      expectedCount: 2,
      expectedSum: 5000,
    },
    {
      name: "viewerA",
      ctx: viewerACtx,
      expectedLabels: ["a-shared", "a-viewer-private"],
      expectedCount: 2,
      expectedSum: 1500,
    },
    {
      name: "ownerB",
      ctx: ownerBCtx,
      expectedLabels: ["b-owner-private", "b-shared"],
      expectedCount: 2,
      expectedSum: 25000,
    },
  ];

  for (const [poolLabel, loginPool] of [
    ["tresorium_app", appPool],
    ["tresorium_worker", workerPool],
  ] as const) {
    // 1. Unscoped SELECT + COUNT + SUM on table and security_invoker view -> 0
    for (const target of [
      "public.rls_matrix_entries",
      "public.rls_matrix_entries_v",
    ]) {
      const agg = await loginPool.query<{ cnt: string; total: string }>(
        `SELECT COUNT(*)::text AS cnt, COALESCE(SUM(amount_minor), 0)::text AS total FROM ${target}`,
      );
      expect(
        {
          cnt: Number(agg.rows[0]?.cnt),
          total: Number(agg.rows[0]?.total),
        },
        `${poolLabel} unscoped ${target}`,
      ).toEqual({ cnt: 0, total: 0 });
    }

    // 2. Role-scoped SELECT + COUNT + SUM on BOTH base table and security_invoker view
    for (const c of domainReadCases) {
      await withScope(
        c.ctx,
        async (tx) => {
          for (const target of [
            "public.rls_matrix_entries",
            "public.rls_matrix_entries_v",
          ]) {
            const rowsRes = await tx.client.query<{ label: string }>(
              `SELECT label FROM ${target} ORDER BY label ASC`,
            );
            expect(
              rowsRes.rows.map((r) => r.label),
              `${poolLabel} ${c.name} ${target} labels`,
            ).toEqual(c.expectedLabels);

            const aggRes = await tx.client.query<{
              cnt: string;
              total: string;
            }>(
              `SELECT COUNT(*)::text AS cnt, COALESCE(SUM(amount_minor), 0)::text AS total FROM ${target}`,
            );
            expect(
              {
                cnt: Number(aggRes.rows[0]?.cnt),
                total: Number(aggRes.rows[0]?.total),
              },
              `${poolLabel} ${c.name} ${target} aggregates`,
            ).toEqual({ cnt: c.expectedCount, total: c.expectedSum });
          }
        },
        { pool: loginPool },
      );
    }

    // 3. Forged role (viewerA claiming 'owner') rejected by withScope AND by raw SQL RLS
    await expect(
      withScope(
        { ...viewerACtx, role: "owner" },
        async () => "denied",
        { pool: loginPool },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const rawClient = await loginPool.connect();
    try {
      await rawClient.query("BEGIN");
      await rawClient.query(
        "SELECT pg_catalog.set_config('app.workspace_id', $1, true), pg_catalog.set_config('app.user_id', $2, true), pg_catalog.set_config('app.role', 'owner', true)",
        [viewerACtx.workspace_id, viewerACtx.user_id],
      );
      const forgedAgg = await rawClient.query<{ cnt: string; total: string }>(
        "SELECT COUNT(*)::text AS cnt, COALESCE(SUM(amount_minor), 0)::text AS total FROM public.rls_matrix_entries",
      );
      expect(Number(forgedAgg.rows[0]?.cnt)).toBe(0);
      expect(Number(forgedAgg.rows[0]?.total)).toBe(0);
      await rawClient.query("ROLLBACK");
    } finally {
      rawClient.release();
    }

    // 4. Viewer cannot INSERT, UPDATE, or DELETE even in shared or own private scope
    await expect(
      withScope(
        viewerACtx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rls_matrix_entries (workspace_id, scope_id, owner_user_id, visibility, label, amount_minor)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'viewer-insert-shared', 10)`,
            [
              aShared.workspace_id,
              aShared.scope_id,
              aShared.owner_user_id,
              aShared.visibility,
            ],
          );
        },
        { pool: loginPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        viewerACtx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rls_matrix_entries (workspace_id, scope_id, owner_user_id, visibility, label, amount_minor)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'viewer-insert-own-private', 10)`,
            [
              viewerAPrivate.workspace_id,
              viewerAPrivate.scope_id,
              viewerAPrivate.owner_user_id,
              viewerAPrivate.visibility,
            ],
          );
        },
        { pool: loginPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    const viewerMutationCounts = await withScope(
      viewerACtx,
      async (tx) => {
        const u1 = await tx.client.query(
          "UPDATE public.rls_matrix_entries SET amount_minor = 9999 WHERE id = $1::uuid",
          [aSharedRowId],
        );
        const u2 = await tx.client.query(
          "UPDATE public.rls_matrix_entries SET amount_minor = 9999 WHERE id = $1::uuid",
          [viewerAPrivRowId],
        );
        const d1 = await tx.client.query(
          "DELETE FROM public.rls_matrix_entries WHERE id = $1::uuid",
          [aSharedRowId],
        );
        const d2 = await tx.client.query(
          "DELETE FROM public.rls_matrix_entries WHERE id = $1::uuid",
          [viewerAPrivRowId],
        );
        return [
          u1.rowCount ?? 0,
          u2.rowCount ?? 0,
          d1.rowCount ?? 0,
          d2.rowCount ?? 0,
        ];
      },
      { pool: loginPool },
    );
    expect(viewerMutationCounts).toEqual([0, 0, 0, 0]);

    // 5. Owner cannot mutate or delete memberA's private row; memberA cannot mutate or delete ownerA's private row
    const ownerTouchMemberPrivate = await withScope(
      ownerACtx,
      async (tx) => {
        const u = await tx.client.query(
          "UPDATE public.rls_matrix_entries SET amount_minor = 1 WHERE id = $1::uuid",
          [memberAPrivRowId],
        );
        const d = await tx.client.query(
          "DELETE FROM public.rls_matrix_entries WHERE id = $1::uuid",
          [memberAPrivRowId],
        );
        return [u.rowCount ?? 0, d.rowCount ?? 0];
      },
      { pool: loginPool },
    );
    expect(ownerTouchMemberPrivate).toEqual([0, 0]);

    const memberTouchOwnerPrivate = await withScope(
      memberACtx,
      async (tx) => {
        const u = await tx.client.query(
          "UPDATE public.rls_matrix_entries SET amount_minor = 1 WHERE id = $1::uuid",
          [ownerAPrivRowId],
        );
        const d = await tx.client.query(
          "DELETE FROM public.rls_matrix_entries WHERE id = $1::uuid",
          [ownerAPrivRowId],
        );
        return [u.rowCount ?? 0, d.rowCount ?? 0];
      },
      { pool: loginPool },
    );
    expect(memberTouchOwnerPrivate).toEqual([0, 0]);

    // 6. Member CAN insert, update, and delete in shared scope (using shared scope's creator owner_user_id) and own private scope
    await withScope(
      memberACtx,
      async (tx) => {
        const insShared = await tx.client.query<{ id: string }>(
          `INSERT INTO public.rls_matrix_entries (workspace_id, scope_id, owner_user_id, visibility, label, amount_minor)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4, 333)
           RETURNING id`,
          [
            aShared.workspace_id,
            aShared.scope_id,
            aShared.owner_user_id,
            `member-shared-${poolLabel}`,
          ],
        );
        const sharedInsertedId = insShared.rows[0]!.id;

        const updShared = await tx.client.query(
          "UPDATE public.rls_matrix_entries SET amount_minor = 444 WHERE id = $1::uuid",
          [sharedInsertedId],
        );
        expect(updShared.rowCount).toBe(1);

        const delShared = await tx.client.query(
          "DELETE FROM public.rls_matrix_entries WHERE id = $1::uuid",
          [sharedInsertedId],
        );
        expect(delShared.rowCount).toBe(1);

        const insPriv = await tx.client.query<{ id: string }>(
          `INSERT INTO public.rls_matrix_entries (workspace_id, scope_id, owner_user_id, visibility, label, amount_minor)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4, 777)
           RETURNING id`,
          [
            memberAPrivate.workspace_id,
            memberAPrivate.scope_id,
            memberAPrivate.owner_user_id,
            `member-priv-${poolLabel}`,
          ],
        );
        const privInsertedId = insPriv.rows[0]!.id;

        const delPriv = await tx.client.query(
          "DELETE FROM public.rls_matrix_entries WHERE id = $1::uuid",
          [privInsertedId],
        );
        expect(delPriv.rowCount).toBe(1);
      },
      { pool: loginPool },
    );

    // 7. Nested Drizzle SAVEPOINT transaction inside withScope works cleanly
    await withScope(
      ownerACtx,
      async (tx) => {
        await expect(
          tx.transaction(async (nested) => {
            await tx.client.query(
              `INSERT INTO public.rls_matrix_entries (workspace_id, scope_id, owner_user_id, visibility, label, amount_minor)
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'savepoint-rolled-back', 123)`,
              [aShared.workspace_id, aShared.scope_id, aShared.owner_user_id],
            );
            nested.rollback();
          }),
        ).rejects.toThrow();

        const check = await tx.client.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM public.rls_matrix_entries WHERE label = 'savepoint-rolled-back'",
        );
        expect(Number(check.rows[0]?.cnt)).toBe(0);
      },
      { pool: loginPool },
    );
  }

  // =========================================================================
  // MATRIX F: public.job_schedules & public.job_outbox anti-forgery RLS guards
  // =========================================================================
  const ownerAEpochRes = await adminPool.query<{ epoch: string }>(
    `SELECT epoch::text AS epoch
     FROM public.memberships
     WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
    [wsA, ownerAId],
  );
  const ownerAEpoch = ownerAEpochRes.rows[0]!.epoch;

  const memberAEpochRes = await adminPool.query<{ epoch: string }>(
    `SELECT epoch::text AS epoch
     FROM public.memberships
     WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
    [wsA, memberAId],
  );
  const memberAEpoch = memberAEpochRes.rows[0]!.epoch;

  // 1. job_schedules: member CANNOT escalate privileges by forging owner's actor_* on UPDATE
  //    or modifying/deleting an owner's shared schedule.
  const ownerSharedScheduleId = await withScope(
    ownerACtx,
    async (tx) => {
      const res = await tx.client.query<{ id: string }>(
        `INSERT INTO public.job_schedules (
           workspace_id, scope_id, owner_user_id, visibility,
           actor_user_id, actor_role, actor_epoch,
           kind, resource_id, schedule_key, interval_seconds, next_run_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           $4::uuid, 'owner', $5::bigint,
           'rls.sched_probe', $6::uuid, 'owner-shared', 3600, now() + interval '1 hour'
         )
         RETURNING id`,
        [
          aShared.workspace_id,
          aShared.scope_id,
          aShared.owner_user_id,
          ownerAId,
          ownerAEpoch,
          crypto.randomUUID(),
        ],
      );
      return res.rows[0]!.id;
    },
    { pool: appPool },
  );

  const memberSharedScheduleId = await withScope(
    memberACtx,
    async (tx) => {
      const res = await tx.client.query<{ id: string }>(
        `INSERT INTO public.job_schedules (
           workspace_id, scope_id, owner_user_id, visibility,
           actor_user_id, actor_role, actor_epoch,
           kind, resource_id, schedule_key, interval_seconds, next_run_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           $4::uuid, 'member', $5::bigint,
           'rls.sched_probe', $6::uuid, 'member-shared', 3600, now() + interval '1 hour'
         )
         RETURNING id`,
        [
          aShared.workspace_id,
          aShared.scope_id,
          aShared.owner_user_id,
          memberAId,
          memberAEpoch,
          crypto.randomUUID(),
        ],
      );
      return res.rows[0]!.id;
    },
    { pool: appPool },
  );

  await withScope(
    memberACtx,
    async (tx) => {
      // Member cannot update or delete owner's shared schedule (USING blocks row -> 0 rows)
      const updOwner = await tx.client.query(
        `UPDATE public.job_schedules
         SET interval_seconds = 60, next_run_at = now()
         WHERE id = $1::uuid`,
        [ownerSharedScheduleId],
      );
      expect(updOwner.rowCount).toBe(0);

      const delOwner = await tx.client.query(
        "DELETE FROM public.job_schedules WHERE id = $1::uuid",
        [ownerSharedScheduleId],
      );
      expect(delOwner.rowCount).toBe(0);

      // Member CANNOT forge actor_user_id/actor_role/actor_epoch to owner on their own shared schedule!
      await tx.client.query("SAVEPOINT sp_sched_forge");
      await expect(
        tx.client.query(
          `UPDATE public.job_schedules
           SET actor_user_id = $2::uuid,
               actor_role = 'owner',
               actor_epoch = $3::bigint
           WHERE id = $1::uuid`,
          [memberSharedScheduleId, ownerAId, ownerAEpoch],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await tx.client.query("ROLLBACK TO SAVEPOINT sp_sched_forge");
    },
    { pool: appPool },
  );

  // Verify owner's schedule remained untouched
  const ownerSchedVerify = await adminPool.query<{
    actor_user_id: string;
    actor_role: string;
    interval_seconds: number;
  }>(
    "SELECT actor_user_id, actor_role, interval_seconds FROM public.job_schedules WHERE id = $1::uuid",
    [ownerSharedScheduleId],
  );
  expect(ownerSchedVerify.rows[0]).toEqual({
    actor_user_id: ownerAId,
    actor_role: "owner",
    interval_seconds: 3600,
  });

  // 2. job_outbox: tresorium_app CANNOT forge operational status/attempt/timestamp fields on INSERT
  //    or on dead-letter manual retry UPDATE.
  await withScope(
    ownerACtx,
    async (tx) => {
      const forgedInserts: Array<[string, string, unknown[]]> = [
        [
          "forged completed status",
          `INSERT INTO public.job_outbox (
             workspace_id, scope_id, owner_user_id, visibility,
             actor_user_id, actor_role, actor_epoch,
             kind, resource_id, effect_window, dedupe_key, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'owner', $5::bigint, 'rls.outbox_probe', $6::uuid, 'w1', 'k1', 'completed')`,
          [aShared.workspace_id, aShared.scope_id, aShared.owner_user_id, ownerAId, ownerAEpoch, crypto.randomUUID()],
        ],
        [
          "forged non-zero attempts",
          `INSERT INTO public.job_outbox (
             workspace_id, scope_id, owner_user_id, visibility,
             actor_user_id, actor_role, actor_epoch,
             kind, resource_id, effect_window, dedupe_key, status, attempts
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'owner', $5::bigint, 'rls.outbox_probe', $6::uuid, 'w2', 'k2', 'pending', 3)`,
          [aShared.workspace_id, aShared.scope_id, aShared.owner_user_id, ownerAId, ownerAEpoch, crypto.randomUUID()],
        ],
        [
          "forged pgboss_job_id",
          `INSERT INTO public.job_outbox (
             workspace_id, scope_id, owner_user_id, visibility,
             actor_user_id, actor_role, actor_epoch,
             kind, resource_id, effect_window, dedupe_key, status, pgboss_job_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'owner', $5::bigint, 'rls.outbox_probe', $6::uuid, 'w3', 'k3', 'pending', $7::uuid)`,
          [aShared.workspace_id, aShared.scope_id, aShared.owner_user_id, ownerAId, ownerAEpoch, crypto.randomUUID(), crypto.randomUUID()],
        ],
        [
          "forged dead_lettered_at",
          `INSERT INTO public.job_outbox (
             workspace_id, scope_id, owner_user_id, visibility,
             actor_user_id, actor_role, actor_epoch,
             kind, resource_id, effect_window, dedupe_key, status, dead_lettered_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'owner', $5::bigint, 'rls.outbox_probe', $6::uuid, 'w4', 'k4', 'pending', now())`,
          [aShared.workspace_id, aShared.scope_id, aShared.owner_user_id, ownerAId, ownerAEpoch, crypto.randomUUID()],
        ],
      ];

      for (const [label, sql, params] of forgedInserts) {
        await tx.client.query("SAVEPOINT sp_forged_ins");
        await expect(tx.client.query(sql, params), label).rejects.toMatchObject({
          code: "42501",
        });
        await tx.client.query("ROLLBACK TO SAVEPOINT sp_forged_ins");
      }
    },
    { pool: appPool },
  );

  // Seed a dead_letter job_outbox row via adminPool and verify tresorium_app cannot forge
  // operational fields on dead_letter -> pending UPDATE, while a clean reset succeeds.
  const dlqProbeJobId = crypto.randomUUID();
  await adminPool.query(
    `INSERT INTO public.job_outbox (
       id, workspace_id, scope_id, owner_user_id, visibility,
       actor_user_id, actor_role, actor_epoch,
       kind, resource_id, effect_window, dedupe_key,
       status, attempts, pgboss_job_id, dead_lettered_at, last_error_code, last_error
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
       $5::uuid, 'owner', $6::bigint,
       'rls.outbox_dlq_probe', $7::uuid, 'dlq-w1', 'dlq-k1',
       'dead_letter', 5, $8::uuid, now(), 'ERR', 'failed'
     )`,
    [
      dlqProbeJobId,
      aShared.workspace_id,
      aShared.scope_id,
      aShared.owner_user_id,
      ownerAId,
      ownerAEpoch,
      crypto.randomUUID(),
      crypto.randomUUID(),
    ],
  );

  await withScope(
    ownerACtx,
    async (tx) => {
      // Leaving attempts=5 or pgboss_job_id or dead_lettered_at non-null on retry MUST fail with 42501
      await tx.client.query("SAVEPOINT sp_forged_upd_1");
      await expect(
        tx.client.query(
          `UPDATE public.job_outbox
           SET status = 'pending', pgboss_job_id = NULL, dead_lettered_at = NULL,
               last_error_code = NULL, last_error = NULL
           WHERE id = $1::uuid`,
          [dlqProbeJobId],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await tx.client.query("ROLLBACK TO SAVEPOINT sp_forged_upd_1");

      await tx.client.query("SAVEPOINT sp_forged_upd_2");
      await expect(
        tx.client.query(
          `UPDATE public.job_outbox
           SET status = 'pending', attempts = 0, completed_at = now(),
               pgboss_job_id = NULL, dead_lettered_at = NULL,
               last_error_code = NULL, last_error = NULL
           WHERE id = $1::uuid`,
          [dlqProbeJobId],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await tx.client.query("ROLLBACK TO SAVEPOINT sp_forged_upd_2");

      // Clean reset of all operational fields succeeds
      const cleanReset = await tx.client.query(
        `UPDATE public.job_outbox
         SET status = 'pending',
             attempts = 0,
             pgboss_job_id = NULL,
             dispatched_at = NULL,
             started_at = NULL,
             completed_at = NULL,
             cancelled_at = NULL,
             dead_lettered_at = NULL,
             lease_expires_at = NULL,
             cancel_reason = NULL,
             last_error_code = NULL,
             last_error = NULL
         WHERE id = $1::uuid`,
        [dlqProbeJobId],
      );
      expect(cleanReset.rowCount).toBe(1);
    },
    { pool: appPool },
  );

  // Clean up probe rows so any downstream assertions stay pristine
  await adminPool.query("DELETE FROM public.job_outbox WHERE id = $1::uuid", [
    dlqProbeJobId,
  ]);
  await adminPool.query(
    "DELETE FROM public.job_schedules WHERE id = ANY($1::uuid[])",
    [[ownerSharedScheduleId, memberSharedScheduleId]],
  );

  // 8. Dynamic discovery loop over every standard domain base/partitioned table across non-system schemas
  const discoveredDomainTables = await discoverDomainTables(adminPool);
  const discoveredQualifiedNames = discoveredDomainTables.map(
    (t) => `${t.schemaname}.${t.tablename}`,
  );
  expect(discoveredQualifiedNames).toContain("public.rls_matrix_entries");
  expect(discoveredQualifiedNames).toContain("public.shared_settlements");
  expect(discoveredQualifiedNames).toContain("public.settlement_source_links");
  expect(discoveredQualifiedNames).toContain("public.settlement_cleanup_queue");
  expect(discoveredQualifiedNames).toContain("public.job_outbox");
  expect(discoveredQualifiedNames).toContain("public.job_effects");
  expect(discoveredQualifiedNames).toContain("public.job_schedules");
  expect(discoveredQualifiedNames).toContain("public.bank_auth_states");
  expect(discoveredQualifiedNames).toContain("public.bank_connections");
  expect(discoveredQualifiedNames).toContain("public.bank_account_links");
  expect(discoveredQualifiedNames).toContain("public.bank_provider_credentials");
  expect(discoveredQualifiedNames).toContain("public.payment_methods");
  expect(discoveredQualifiedNames).toContain("public.subscriptions");
  expect(discoveredQualifiedNames).toContain("public.subscription_alerts");
  expect(discoveredQualifiedNames).toContain("public.scheduled_flows");
  expect(discoveredQualifiedNames).toContain("public.goals");
  expect(discoveredQualifiedNames).toContain("public.allocations");
  expect(discoveredQualifiedNames).toContain("public.documents");
  expect(discoveredQualifiedNames).toContain("public.document_transaction_links");
  expect(discoveredQualifiedNames).toContain("public.receipt_items");
  expect(discoveredQualifiedNames).toContain("public.document_warranty_alerts");
  expect(discoveredQualifiedNames).toContain("public.ai_settings");
  expect(discoveredQualifiedNames).toContain("public.ai_drafts");
  expect(discoveredQualifiedNames).toContain("public.ai_proposals");
  // security_invoker view exposing all 7 STANDARD_DOMAIN_COLUMNS must NOT be misclassified as a domain table
  expect(discoveredQualifiedNames).not.toContain("public.rls_matrix_entries_v");

  for (const { schemaname, tablename } of discoveredDomainTables) {
    const qualified = `${schemaname}.${tablename}`;
    // Verify scope immutability trigger and exact 4-column composite FK to public.scopes
    const trgRes = await adminPool.query<{ cnt: string }>(
      `
      SELECT COUNT(*)::text AS cnt
      FROM pg_catalog.pg_trigger t
      JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1
        AND c.relname = $2
        AND NOT t.tgisinternal
        AND t.tgname = 'enforce_domain_scope_immutability_trg'
      `,
      [schemaname, tablename],
    );
    expect(
      Number(trgRes.rows[0]?.cnt),
      `immutability trigger on domain table ${qualified}`,
    ).toBe(1);

    const hasCompositeFk = await hasValidCompositeScopesFk(
      adminPool,
      schemaname,
      tablename,
    );
    expect(
      hasCompositeFk,
      `4-column composite FK (workspace_id, scope_id, owner_user_id, visibility) -> public.scopes(workspace_id, id, owner_user_id, visibility) on ${qualified}`,
    ).toBe(true);

    for (const loginPool of [appPool, workerPool]) {
      const unscoped = await loginPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM "${schemaname}"."${tablename}"`,
      );
      expect(
        Number(unscoped.rows[0]?.cnt),
        `unscoped count on domain table ${qualified}`,
      ).toBe(0);
    }
  }

  // Negative proof: verify hasValidCompositeScopesFk rejects a broken 1-column FK to public.scopes(id)
  await adminPool.query(`
    CREATE TABLE public._rls_broken_fk_probe (
      id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
      workspace_id uuid NOT NULL,
      scope_id uuid NOT NULL REFERENCES public.scopes(id) ON DELETE RESTRICT,
      owner_user_id uuid NOT NULL,
      visibility text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      revision bigint NOT NULL DEFAULT 1
    )
  `);
  try {
    expect(
      await hasValidCompositeScopesFk(
        adminPool,
        "public",
        "_rls_broken_fk_probe",
      ),
    ).toBe(false);
  } finally {
    await adminPool.query("DROP TABLE IF EXISTS public._rls_broken_fk_probe");
  }
}

describe("M1-03 · RLS CI Gate Matrix (clean DB + upgrade path)", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  it("enforces full catalog audit, negative technical-table checks, and SELECT/INSERT/UPDATE/DELETE + aggregate matrix on a clean PostgreSQL 18.7 database", async () => {
    const cleanDbUrl = await db.createFreshDatabase();
    const { appliedVersions } = await migrate({ connectionString: cleanDbUrl });
    expect(appliedVersions).toContain(1);
    expect(appliedVersions).toContain(2);
    expect(appliedVersions).toContain(3);
    expect(appliedVersions).toContain(4);
    expect(appliedVersions).toContain(5);

    try {
      await runIsolationMatrix(db, cleanDbUrl);
    } finally {
      await db.closePools();
    }
  }, 60_000);

  it("preserves pre-upgrade data and enforces full RLS matrix after upgrading from 001_base.sql to latest migrations", async () => {
    const upgradeDbUrl = await db.createFreshDatabase();
    const allMigrations = await loadMigrationFiles();
    expect(allMigrations.length).toBeGreaterThanOrEqual(2);

    const latestVersion = allMigrations[allMigrations.length - 1]!.version;
    const preUpgradeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-rls-upgrade-"),
    );

    try {
      for (const m of allMigrations) {
        if (m.version < latestVersion) {
          await fs.writeFile(path.join(preUpgradeDir, m.name), m.sql, "utf8");
        }
      }

      // Step 1: Apply pre-upgrade migrations (001_base.sql)
      const preResult = await migrate({
        connectionString: upgradeDbUrl,
        migrationsDir: preUpgradeDir,
      });
      expect(preResult.appliedVersions).toEqual(
        allMigrations
          .filter((m) => m.version < latestVersion)
          .map((m) => m.version),
      );

      // Step 2: Seed real tenant records before upgrading to 002_policies.sql
      const adminPool = db.createPool(upgradeDbUrl);
      const bootstrapUrl = await db.createRestrictedLoginUrl(
        ["tresorium_bootstrap"],
        upgradeDbUrl,
      );
      const bootstrapPool = db.createPool(bootstrapUrl);

      const preOwnerId = crypto.randomUUID();
      const preMemberId = crypto.randomUUID();
      const preOwnerCtx = await provision(preOwnerId, { db: bootstrapPool });

      await adminPool.query(
        "INSERT INTO public.memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')",
        [preOwnerCtx.workspace_id, preMemberId],
      );
      await adminPool.query(
        "INSERT INTO public.scopes (workspace_id, owner_user_id, visibility) VALUES ($1, $2, 'private')",
        [preOwnerCtx.workspace_id, preMemberId],
      );

      // Step 3: Upgrade in place to all migrations (including 002_policies.sql)
      const upgraded = await migrate({ connectionString: upgradeDbUrl });
      expect(upgraded.appliedVersions).toEqual(
        allMigrations.map((m) => m.version),
      );

      // Step 4: Verify pre-upgrade rows survived intact and are immediately isolated by RLS
      const appUrl = await db.createRestrictedLoginUrl(
        ["tresorium_app"],
        upgradeDbUrl,
      );
      const appPool = db.createPool(appUrl);

      const unscopedCount = await appPool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM public.workspaces",
      );
      expect(Number(unscopedCount.rows[0]?.cnt)).toBe(0);

      const ownerScopeCount = await withScope(
        preOwnerCtx,
        async (tx) => {
          const r = await tx.client.query<{ cnt: string }>(
            "SELECT COUNT(*)::text AS cnt FROM public.scopes",
          );
          return Number(r.rows[0]?.cnt);
        },
        { pool: appPool },
      );
      // Owner sees shared + own private scope (2), NOT preMemberId's private scope!
      expect(ownerScopeCount).toBe(2);

      // Step 5: Run full catalog audit and isolation matrix on the upgraded DB
      await db.closePools();
      await runIsolationMatrix(db, upgradeDbUrl);
    } finally {
      await db.closePools();
      await fs.rm(preUpgradeDir, { recursive: true, force: true });
    }
  }, 60_000);
});
