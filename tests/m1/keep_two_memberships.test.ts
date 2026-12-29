import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BootstrapClient,
  type BootstrapPoolLike,
  closeBootstrapPool,
  provision,
  resolveContext,
} from "../../apps/api/src/bootstrap.js";
import { buildServer } from "../../apps/api/src/server.js";
import { ForbiddenError } from "../../packages/core/src/types.js";
import {
  createDrizzleDb,
  getExpectedMigrationVersions,
  migrate,
} from "../../packages/db/src/index.js";
import {
  memberships,
  schemaMigrations,
  scopes,
  workspaces,
} from "../../packages/db/src/schema.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

describe("M1-02 · Migracje i członkostwo N:M (keep_two_memberships)", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  it("serializes two concurrent migrate() starts, allows re-run, reports appliedVersions, and rejects checksum tamper", async () => {
    const expectedVersions = await getExpectedMigrationVersions();
    expect(expectedVersions[0]).toBe(1);

    const [firstRun, secondRun] = await Promise.all([
      migrate({ connectionString: db.connectionString }),
      migrate({ connectionString: db.connectionString }),
    ]);

    const thirdRun = await migrate({ connectionString: db.connectionString });

    expect(firstRun.appliedVersions).toEqual(expectedVersions);
    expect(secondRun.appliedVersions).toEqual(expectedVersions);
    expect(thirdRun.appliedVersions).toEqual(expectedVersions);

    const pool = db.createPool();
    const recorded = await pool.query<{ version: number }>(
      "SELECT version FROM public.schema_migrations ORDER BY version ASC",
    );
    const appliedVersions = recorded.rows.map((row) => Number(row.version));
    expect(appliedVersions).toEqual(expectedVersions);

    // Tampered migration checksum must be rejected
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-tamper-"),
    );
    try {
      const originalSql = await fs.readFile(
        path.resolve("packages/db/migrations/001_base.sql"),
        "utf8",
      );
      await fs.writeFile(
        path.join(tmpDir, "001_base.sql"),
        `${originalSql}\n-- checksum tamper probe\n`,
        "utf8",
      );

      await expect(
        migrate({
          connectionString: db.connectionString,
          migrationsDir: tmpDir,
        }),
      ).rejects.toThrow(/checksum/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }

    // Per-version transaction rollback & missing historical migration detection
    const rollbackDbUrl = await db.createFreshDatabase();
    const rollbackDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-rollback-"),
    );
    try {
      const baseSql = await fs.readFile(
        path.resolve("packages/db/migrations/001_base.sql"),
        "utf8",
      );
      await fs.writeFile(
        path.join(rollbackDir, "001_base.sql"),
        baseSql,
        "utf8",
      );
      await fs.writeFile(
        path.join(rollbackDir, "002_broken_probe.sql"),
        [
          "CREATE TABLE public._rollback_probe (id integer PRIMARY KEY);",
          "INSERT INTO public._rollback_probe (id) VALUES (1);",
          "SELECT 1 / 0;",
        ].join("\n"),
        "utf8",
      );

      await expect(
        migrate({
          connectionString: rollbackDbUrl,
          migrationsDir: rollbackDir,
        }),
      ).rejects.toThrow(/division by zero/i);

      const rollbackPool = db.createPool(rollbackDbUrl);
      const versionsAfterFailure = await rollbackPool.query<{ version: number }>(
        "SELECT version FROM public.schema_migrations ORDER BY version ASC",
      );
      expect(versionsAfterFailure.rows.map((r) => Number(r.version))).toEqual([
        1,
      ]);

      const probeTable = await rollbackPool.query<{ reg: string | null }>(
        "SELECT to_regclass('public._rollback_probe') AS reg",
      );
      expect(probeTable.rows[0]?.reg).toBeNull();

      // Replace 002 with a valid migration, apply [1, 2], then delete historical 001 -> must fail
      await fs.writeFile(
        path.join(rollbackDir, "002_valid_probe.sql"),
        "CREATE TABLE public._valid_probe (id integer PRIMARY KEY);\n",
        "utf8",
      );
      await fs.rm(path.join(rollbackDir, "002_broken_probe.sql"));

      const appliedTwo = await migrate({
        connectionString: rollbackDbUrl,
        migrationsDir: rollbackDir,
      });
      expect(appliedTwo.appliedVersions).toEqual([1, 2]);

      // Rolling-upgrade tolerance: only [1] on disk when DB has [1, 2] (version 2 > maxDiskVersion 1)
      const rollingDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "tresorium-rolling-"),
      );
      try {
        await fs.writeFile(
          path.join(rollingDir, "001_base.sql"),
          baseSql,
          "utf8",
        );
        const rollingRes = await migrate({
          connectionString: rollbackDbUrl,
          migrationsDir: rollingDir,
        });
        expect(rollingRes.appliedVersions).toEqual([1, 2]);
      } finally {
        await fs.rm(rollingDir, { recursive: true, force: true });
      }

      // Deleted historical migration (version 1 <= maxDiskVersion 2) must fail loudly
      await fs.rm(path.join(rollbackDir, "001_base.sql"));
      await expect(
        migrate({
          connectionString: rollbackDbUrl,
          migrationsDir: rollbackDir,
        }),
      ).rejects.toThrow(/missing historical migration/i);
    } finally {
      await fs.rm(rollbackDir, { recursive: true, force: true });
    }
  });

  it("provisions a unique personal workspace idempotently, keeps two memberships ['owner','viewer'], and returns 403 for foreign or revoked workspaces", async () => {
    await migrate({ connectionString: db.connectionString });

    const bootstrapPool = db.createPool();
    const adminPool = db.createPool();

    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();

    // Concurrent + repeated provisioning creates the personal workspace exactly once
    const [prov1, prov2] = await Promise.all([
      provision(userA, { db: bootstrapPool }),
      provision(userA, { db: bootstrapPool }),
    ]);
    const prov3 = await provision(userA, { db: bootstrapPool });

    expect(prov1.user_id).toBe(userA);
    expect(prov1.role).toBe("owner");
    expect(prov2.workspace_id).toBe(prov1.workspace_id);
    expect(prov3.workspace_id).toBe(prov1.workspace_id);

    // Verify personal workspace defaults (B2B gate: kind='personal', tax_id=null) and scopes
    const wsRows = await adminPool.query<{
      id: string;
      kind: string;
      tax_id: string | null;
      base_currency: string;
    }>(
      "SELECT id, kind, tax_id, base_currency FROM public.workspaces WHERE personal_owner_user_id = $1",
      [userA],
    );
    expect(wsRows.rows).toHaveLength(1);
    expect(wsRows.rows[0]?.kind).toBe("personal");
    expect(wsRows.rows[0]?.tax_id).toBeNull();

    const scopeRows = await adminPool.query<{
      visibility: string;
      owner_user_id: string;
    }>(
      "SELECT visibility, owner_user_id FROM public.scopes WHERE workspace_id = $1 ORDER BY visibility ASC",
      [prov1.workspace_id],
    );
    expect(scopeRows.rows).toEqual([
      { visibility: "private", owner_user_id: userA },
      { visibility: "shared", owner_user_id: userA },
    ]);

    // Grant userA a viewer membership in a second (business) workspace with tax_id
    const businessWsId = crypto.randomUUID();
    await adminPool.query(
      "INSERT INTO public.workspaces (id, kind, tax_id) VALUES ($1, 'business', 'PL1234567890')",
      [businessWsId],
    );
    await adminPool.query(
      "INSERT INTO public.memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'viewer', 'active')",
      [businessWsId, userA],
    );

    const ownerCtx = await resolveContext(
      userA,
      prov1.workspace_id,
      bootstrapPool,
    );
    const viewerCtx = await resolveContext(userA, businessWsId, bootstrapPool);
    const roles = [ownerCtx.role, viewerCtx.role];
    expect(roles).toEqual(["owner", "viewer"]);
    expect(ownerCtx).toEqual({
      workspace_id: prov1.workspace_id,
      user_id: userA,
      role: "owner",
    });
    expect(viewerCtx).toEqual({
      workspace_id: businessWsId,
      user_id: userA,
      role: "viewer",
    });

    // Foreign workspace -> 403 Forbidden
    const foreignCtx = await provision(userB, { db: bootstrapPool });
    let foreignError: unknown;
    try {
      await resolveContext(userA, foreignCtx.workspace_id, bootstrapPool);
    } catch (err) {
      foreignError = err;
    }
    expect(foreignError).toBeInstanceOf(ForbiddenError);
    expect((foreignError as ForbiddenError).statusCode).toBe(403);
    expect((foreignError as ForbiddenError).status).toBe(403);

    // Revoked membership -> 403 Forbidden
    const revokedWsId = crypto.randomUUID();
    await adminPool.query(
      "INSERT INTO public.workspaces (id, kind) VALUES ($1, 'household')",
      [revokedWsId],
    );
    await adminPool.query(
      "INSERT INTO public.memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'member', 'revoked')",
      [revokedWsId, userA],
    );

    await expect(
      resolveContext(userA, revokedWsId, bootstrapPool),
    ).rejects.toMatchObject({ statusCode: 403, status: 403 });

    // Scope uniqueness invariants: at most one shared per workspace, one private per (workspace, owner)
    await expect(
      adminPool.query(
        "INSERT INTO public.scopes (workspace_id, owner_user_id, visibility) VALUES ($1, $2, 'shared')",
        [prov1.workspace_id, userB],
      ),
    ).rejects.toThrow(/duplicate key/i);

    await expect(
      adminPool.query(
        "INSERT INTO public.scopes (workspace_id, owner_user_id, visibility) VALUES ($1, $2, 'private')",
        [prov1.workspace_id, userA],
      ),
    ).rejects.toThrow(/duplicate key/i);

    // Scope immutability: cannot mutate visibility or owner_user_id after creation
    await expect(
      adminPool.query(
        "UPDATE public.scopes SET owner_user_id = $1 WHERE workspace_id = $2 AND visibility = 'private'",
        [userB, prov1.workspace_id],
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // No ON DELETE CASCADE: deleting a workspace with memberships/scopes is rejected (23001 restrict_violation)
    await expect(
      adminPool.query("DELETE FROM public.workspaces WHERE id = $1", [
        prov1.workspace_id,
      ]),
    ).rejects.toMatchObject({ code: "23001" });

    // Drizzle schema aligns 1:1 with 001_base.sql on live PostgreSQL 18.7
    const drizzleDb = createDrizzleDb(adminPool);
    const [dMigrations, dWorkspaces, dMemberships, dScopes] = await Promise.all(
      [
        drizzleDb.select().from(schemaMigrations),
        drizzleDb.select().from(workspaces),
        drizzleDb.select().from(memberships),
        drizzleDb.select().from(scopes),
      ],
    );
    const expectedVersions = await getExpectedMigrationVersions();
    expect(dMigrations.map((m) => m.version)).toEqual(expectedVersions);
    expect(dWorkspaces.some((w) => w.id === businessWsId && w.taxId === "PL1234567890")).toBe(true);
    expect(dMemberships.some((m) => m.workspaceId === businessWsId && m.userId === userA && m.role === "viewer")).toBe(true);
    expect(dScopes.filter((s) => s.workspaceId === prov1.workspace_id)).toHaveLength(2);
  });

  it("enforces default-deny and non-superuser NOBYPASSRLS boundaries for tresorium_app and isolates bootstrap", async () => {
    await migrate({ connectionString: db.connectionString });

    const adminPool = db.createPool();

    const roleRows = await adminPool.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
    }>(
      "SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_catalog.pg_roles WHERE rolname IN ('tresorium_app', 'tresorium_bootstrap') ORDER BY rolname ASC",
    );

    expect(roleRows.rows).toEqual([
      {
        rolname: "tresorium_app",
        rolsuper: false,
        rolbypassrls: false,
        rolcreatedb: false,
        rolcreaterole: false,
      },
      {
        rolname: "tresorium_bootstrap",
        rolsuper: false,
        rolbypassrls: false,
        rolcreatedb: false,
        rolcreaterole: false,
      },
    ]);

    const ownerRows = await adminPool.query<{
      tablename: string;
      tableowner: string;
    }>(
      "SELECT tablename, tableowner FROM pg_catalog.pg_tables WHERE schemaname = 'public' AND tablename IN ('workspaces', 'memberships', 'scopes', 'schema_migrations')",
    );
    expect(ownerRows.rows).toHaveLength(4);
    for (const row of ownerRows.rows) {
      expect(row.tableowner).not.toBe("tresorium_app");
      expect(row.tableowner).not.toBe("tresorium_bootstrap");
    }

    // Regular app login inheriting tresorium_app gets 42501 on technical schema_migrations
    // and fail-closed 0 rows (RLS default-deny) on tenant tables when no scope context is set
    const appLoginUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const appPool = db.createPool(appLoginUrl);

    await expect(
      appPool.query("SELECT * FROM public.schema_migrations LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });

    for (const table of [
      "public.workspaces",
      "public.memberships",
      "public.scopes",
    ]) {
      const unscoped = await appPool.query(`SELECT * FROM ${table} LIMIT 1`);
      expect(unscoped.rows).toEqual([]);
    }

    // tresorium_app cannot call bootstrap functions directly either
    await expect(
      appPool.query(
        "SELECT * FROM app_bootstrap.resolve_membership($1::uuid, $2::uuid)",
        [crypto.randomUUID(), crypto.randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Dedicated bootstrap login inheriting tresorium_bootstrap also cannot read tables directly,
    // yet can run provision() and resolveContext() through the narrow SECURITY DEFINER boundary
    const bootstrapLoginUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const restrictedBootstrapPool = db.createPool(bootstrapLoginUrl);

    await expect(
      restrictedBootstrapPool.query("SELECT * FROM public.memberships LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });

    const userC = crypto.randomUUID();
    const ctxC = await provision(userC, { db: restrictedBootstrapPool });
    const resolvedC = await resolveContext(
      userC,
      ctxC.workspace_id,
      restrictedBootstrapPool,
    );
    expect(resolvedC).toEqual({
      workspace_id: ctxC.workspace_id,
      user_id: userC,
      role: "owner",
    });

    // Zero-arg migrate() + default env BOOTSTRAP_DATABASE_URL isolation
    const prevMigrationUrl = process.env.MIGRATION_DATABASE_URL;
    const prevBootstrapUrl = process.env.BOOTSTRAP_DATABASE_URL;
    const prevDatabaseUrl = process.env.DATABASE_URL;
    try {
      process.env.MIGRATION_DATABASE_URL = db.connectionString;
      process.env.BOOTSTRAP_DATABASE_URL = bootstrapLoginUrl;
      process.env.DATABASE_URL = appLoginUrl;

      const expectedVersions = await getExpectedMigrationVersions();
      const envMigrate = await migrate();
      expect(envMigrate.appliedVersions).toEqual(expectedVersions);

      const userD = crypto.randomUUID();
      const ctxD = await provision(userD);
      const resolvedD = await resolveContext(userD, ctxD.workspace_id);
      expect(resolvedD).toEqual({
        workspace_id: ctxD.workspace_id,
        user_id: userD,
        role: "owner",
      });
    } finally {
      await closeBootstrapPool();
      if (prevMigrationUrl === undefined) delete process.env.MIGRATION_DATABASE_URL;
      else process.env.MIGRATION_DATABASE_URL = prevMigrationUrl;
      if (prevBootstrapUrl === undefined) delete process.env.BOOTSTRAP_DATABASE_URL;
      else process.env.BOOTSTRAP_DATABASE_URL = prevBootstrapUrl;
      if (prevDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDatabaseUrl;
    }

    // Pool poisoning prevention: failed ROLLBACK must destroy the client (release(true)),
    // while successful ROLLBACK returns the healthy client to the pool (release(false))
    const createMockBootstrapPool = (failRollback: boolean) => {
      const releaseArgs: Array<Error | boolean | undefined> = [];
      const mockPool: BootstrapPoolLike = {
        async connect(): Promise<BootstrapClient> {
          return {
            query: (async (sql: string) => {
              if (sql === "ROLLBACK" && failRollback) {
                throw new Error("connection reset during rollback");
              }
              if (sql.includes("app_bootstrap.resolve_membership")) {
                throw new Error("simulated statement timeout");
              }
              return { rows: [] };
            }) as BootstrapClient["query"],
            release(err?: Error | boolean) {
              releaseArgs.push(err);
            },
          };
        },
      };
      return { mockPool, releaseArgs };
    };

    const brokenRollback = createMockBootstrapPool(true);
    await expect(
      resolveContext(
        crypto.randomUUID(),
        crypto.randomUUID(),
        brokenRollback.mockPool,
      ),
    ).rejects.toThrow(/simulated statement timeout/i);
    expect(brokenRollback.releaseArgs).toEqual([true]);

    const cleanRollback = createMockBootstrapPool(false);
    await expect(
      resolveContext(
        crypto.randomUUID(),
        crypto.randomUUID(),
        cleanRollback.mockPool,
      ),
    ).rejects.toThrow(/simulated statement timeout/i);
    expect(cleanRollback.releaseArgs).toEqual([false]);
  });

  it("returns 503 on GET /health/ready before migrate() completes and 200 after using restricted tresorium_app login", async () => {
    const freshDbUrl = await db.createFreshDatabase();
    // Create an unprivileged runtime login on the unmigrated fresh database
    const runtimeLoginUrl = await db.createRestrictedLoginUrl([], freshDbUrl);
    const runtimeRoleName = new URL(runtimeLoginUrl).username;

    let startupMigrated = false;
    const app = await buildServer({
      logger: false,
      staticDir: false,
      databaseUrl: runtimeLoginUrl,
      isMigrated: () => startupMigrated,
    });

    try {
      // While startup migration flag is false -> 503 migrating
      const migratingRes = await app.inject({
        method: "GET",
        url: "/health/ready",
      });
      expect(migratingRes.statusCode).toBe(503);
      expect(migratingRes.json()).toEqual({
        status: "not_ready",
        database: "migrating",
      });

      // Even if flag flips before SQL migrations actually exist -> 503 migrations_pending
      startupMigrated = true;
      const beforeRes = await app.inject({
        method: "GET",
        url: "/health/ready",
      });
      expect(beforeRes.statusCode).toBe(503);
      expect(beforeRes.json()).toEqual({
        status: "not_ready",
        database: "migrations_pending",
      });

      // Run migrations as migrator/owner and bind the runtime login to tresorium_app
      await migrate({ connectionString: freshDbUrl });
      const freshAdminPool = db.createPool(freshDbUrl);
      await freshAdminPool.query(
        `GRANT tresorium_app TO ${runtimeRoleName}`,
      );

      // Runtime tresorium_app login succeeds on /health/ready via applied_migration_versions()
      const afterRes = await app.inject({
        method: "GET",
        url: "/health/ready",
      });
      expect(afterRes.statusCode).toBe(200);
      expect(afterRes.json()).toEqual({
        status: "ready",
        database: "ok",
      });

      // Verify a fresh tresorium_app connection directly still gets default-deny on tables
      const freshAppLoginUrl = await db.createRestrictedLoginUrl(
        ["tresorium_app"],
        freshDbUrl,
      );
      const freshAppPool = db.createPool(freshAppLoginUrl);
      await expect(
        freshAppPool.query("SELECT * FROM public.schema_migrations LIMIT 1"),
      ).rejects.toMatchObject({ code: "42501" });
      const unscopedWs = await freshAppPool.query(
        "SELECT * FROM public.workspaces LIMIT 1",
      );
      expect(unscopedWs.rows).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
