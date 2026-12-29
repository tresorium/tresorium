import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provision, resolveContext } from "../../apps/api/src/bootstrap.js";
import { ForbiddenError, type Scope } from "../../packages/core/src/types.js";
import {
  assertScope,
  closeScopePool,
  type ScopeClient,
  type ScopePoolLike,
  withScope,
} from "../../packages/db/src/context.js";
import { migrate, workspaces } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

describe("M1-03 · RLS i kontrakt transakcyjny (reject_stale_context)", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  it("isolates pool(max=1) across owner A, rollback exception, viewer B, and unscoped query, and denies forged role, scope mutation, and foreign FK", async () => {
    await migrate({ connectionString: db.connectionString });

    const adminPool = db.createPool();
    const bootstrapLoginUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const bootstrapPool = db.createPool(bootstrapLoginUrl);

    // Production-modeled domain test table following Master Plan conventions
    await adminPool.query(`
      CREATE TABLE public.rls_probe_entries (
        id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
        scope_id uuid NOT NULL,
        owner_user_id uuid NOT NULL,
        visibility text NOT NULL
          CONSTRAINT rls_probe_entries_visibility_check CHECK (visibility IN ('private', 'shared')),
        label text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        revision bigint NOT NULL DEFAULT 1
          CONSTRAINT rls_probe_entries_revision_check CHECK (revision >= 1),
        CONSTRAINT rls_probe_entries_ws_scope_id_unique
          UNIQUE (workspace_id, scope_id, id),
        CONSTRAINT rls_probe_entries_scope_fk
          FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
          REFERENCES public.scopes(workspace_id, id, owner_user_id, visibility)
          ON DELETE RESTRICT
      );

      CREATE INDEX rls_probe_entries_ws_scope_idx
        ON public.rls_probe_entries (workspace_id, scope_id, id);

      SELECT app_rls.apply_domain_table_policies('public.rls_probe_entries'::regclass);
    `);

    const userA = crypto.randomUUID();
    const userC = crypto.randomUUID();
    const userBOwner = crypto.randomUUID();
    const userBViewer = crypto.randomUUID();

    // Provision Workspace A (owner: userA) and Workspace B (owner: userBOwner)
    const ownerAProvision = await provision(userA, { db: bootstrapPool });
    const ownerBProvision = await provision(userBOwner, { db: bootstrapPool });

    // Add userC as member in Workspace A with a private scope, and userBViewer as viewer in Workspace B
    await adminPool.query(
      "INSERT INTO public.memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')",
      [ownerAProvision.workspace_id, userC],
    );
    await adminPool.query(
      "INSERT INTO public.scopes (workspace_id, owner_user_id, visibility) VALUES ($1, $2, 'private')",
      [ownerAProvision.workspace_id, userC],
    );
    await adminPool.query(
      "INSERT INTO public.memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'viewer', 'active')",
      [ownerBProvision.workspace_id, userBViewer],
    );

    const ownerACtx = await resolveContext(
      userA,
      ownerAProvision.workspace_id,
      bootstrapPool,
    );
    const viewerBCtx = await resolveContext(
      userBViewer,
      ownerBProvision.workspace_id,
      bootstrapPool,
    );
    expect(ownerACtx.role).toBe("owner");
    expect(viewerBCtx.role).toBe("viewer");

    const loadScope = async (
      workspaceId: string,
      visibility: "shared" | "private",
      ownerUserId?: string,
    ): Promise<Scope> => {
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
        throw new Error(`Scope not found (${workspaceId}, ${visibility})`);
      }
      return {
        workspace_id: row.workspace_id,
        scope_id: row.id,
        owner_user_id: row.owner_user_id,
        visibility: row.visibility,
      };
    };

    const aSharedScope = await loadScope(ownerACtx.workspace_id, "shared");
    const aOwnScope = await loadScope(
      ownerACtx.workspace_id,
      "private",
      userA,
    );
    const cPrivateScope = await loadScope(
      ownerACtx.workspace_id,
      "private",
      userC,
    );
    const bSharedScope = await loadScope(viewerBCtx.workspace_id, "shared");
    const bOwnerPrivateScope = await loadScope(
      viewerBCtx.workspace_id,
      "private",
      userBOwner,
    );

    // Seed production-modeled rows across both workspaces & private/shared scopes
    const seedRow = async (scope: Scope, label: string) => {
      await adminPool.query(
        `INSERT INTO public.rls_probe_entries (workspace_id, scope_id, owner_user_id, visibility, label)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          label,
        ],
      );
    };

    await seedRow(aSharedScope, "a-shared");
    await seedRow(aOwnScope, "a-own");
    await seedRow(cPrivateScope, "c-private");
    await seedRow(bSharedScope, "b-shared");
    await seedRow(bOwnerPrivateScope, "b-owner-private");

    // Unprivileged runtime login inheriting tresorium_app, single-connection pool (max: 1)
    const appLoginUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const appPool = db.createPool(appLoginUrl, { max: 1 });

    const visible: string[][] = [];
    const backendPids: number[] = [];

    // 1. Owner A sees ["a-shared", "a-own"] (never c-private or Workspace B)
    const ownerAVisible = await withScope(
      ownerACtx,
      async (tx) => {
        await assertScope(tx, aSharedScope);
        await assertScope(tx, aOwnScope);
        await expect(assertScope(tx, cPrivateScope)).rejects.toBeInstanceOf(
          ForbiddenError,
        );
        await expect(assertScope(tx, bSharedScope)).rejects.toBeInstanceOf(
          ForbiddenError,
        );

        const pidRes = await tx.client.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid",
        );
        backendPids.push(Number(pidRes.rows[0]?.pid));

        const rowsRes = await tx.client.query<{ label: string }>(`
          SELECT label
          FROM public.rls_probe_entries
          ORDER BY CASE WHEN visibility = 'shared' THEN 0 ELSE 1 END, label ASC
        `);
        return rowsRes.rows.map((r) => r.label);
      },
      { pool: appPool },
    );
    visible.push(ownerAVisible);

    // 2. Exception inside Owner A transaction rolls back writes & clears local GUCs
    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          const pidRes = await tx.client.query<{ pid: number }>(
            "SELECT pg_backend_pid() AS pid",
          );
          backendPids.push(Number(pidRes.rows[0]?.pid));

          await tx.client.query(
            `INSERT INTO public.rls_probe_entries (workspace_id, scope_id, owner_user_id, visibility, label)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'a-rolled-back')`,
            [
              aSharedScope.workspace_id,
              aSharedScope.scope_id,
              aSharedScope.owner_user_id,
              aSharedScope.visibility,
            ],
          );
          throw new Error("boom: trigger rollback on pool(max=1)");
        },
        { pool: appPool },
      ),
    ).rejects.toThrow(/trigger rollback/);

    const rolledBackCheck = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.rls_probe_entries WHERE label = 'a-rolled-back'",
    );
    expect(Number(rolledBackCheck.rows[0]?.cnt)).toBe(0);

    // 3. Viewer B on the exact same pool (max: 1) sees ["b-shared"] (never b-owner-private or Workspace A)
    const viewerBVisible = await withScope(
      viewerBCtx,
      async (tx) => {
        await assertScope(tx, bSharedScope);
        await expect(
          assertScope(tx, bOwnerPrivateScope),
        ).rejects.toBeInstanceOf(ForbiddenError);

        const pidRes = await tx.client.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid",
        );
        backendPids.push(Number(pidRes.rows[0]?.pid));

        const rowsRes = await tx.client.query<{ label: string }>(`
          SELECT label
          FROM public.rls_probe_entries
          ORDER BY CASE WHEN visibility = 'shared' THEN 0 ELSE 1 END, label ASC
        `);
        return rowsRes.rows.map((r) => r.label);
      },
      { pool: appPool },
    );
    visible.push(viewerBVisible);

    // 4. Unscoped query (no withScope, empty GUCs) on the exact same pool (max: 1) sees []
    const unscopedPidRes = await appPool.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );
    backendPids.push(Number(unscopedPidRes.rows[0]?.pid));

    const unscopedRes = await appPool.query<{ label: string }>(
      "SELECT label FROM public.rls_probe_entries ORDER BY label ASC",
    );
    visible.push(unscopedRes.rows.map((r) => r.label));

    // Prove all 4 stages reused the exact same physical backend on pool(max=1)
    expect(new Set(backendPids).size).toBe(1);
    expect(visible).toEqual([["a-shared", "a-own"], ["b-shared"], []]);

    // 5. Forged role via withScope -> rejected with ForbiddenError (403) before fn executes
    let forgedCallbackRan = false;
    await expect(
      withScope(
        { ...viewerBCtx, role: "owner" },
        async () => {
          forgedCallbackRan = true;
          return "should-not-run";
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ statusCode: 403, status: 403 });
    expect(forgedCallbackRan).toBe(false);

    // 6. Forged role via raw SQL set_config('app.role', 'owner', true) as viewer B -> DENIED by Postgres RLS
    const rawClient = await appPool.connect();
    try {
      await rawClient.query("BEGIN");
      await rawClient.query(
        "SELECT pg_catalog.set_config('app.workspace_id', $1, true), pg_catalog.set_config('app.user_id', $2, true), pg_catalog.set_config('app.role', 'owner', true)",
        [viewerBCtx.workspace_id, viewerBCtx.user_id],
      );

      const forgedSelect = await rawClient.query(
        "SELECT label FROM public.rls_probe_entries",
      );
      expect(forgedSelect.rows).toEqual([]);

      await expect(
        rawClient.query(
          `INSERT INTO public.rls_probe_entries (workspace_id, scope_id, owner_user_id, visibility, label)
           VALUES ($1, $2, $3, $4, 'forged-write')`,
          [
            bSharedScope.workspace_id,
            bSharedScope.scope_id,
            bSharedScope.owner_user_id,
            bSharedScope.visibility,
          ],
        ),
      ).rejects.toMatchObject({ code: "42501" });

      await rawClient.query("ROLLBACK");

      // Empty-string GUCs (after RESET / reset_all) and malformed UUID GUCs must fail closed as NULL without crashing
      await rawClient.query("BEGIN");
      await rawClient.query(
        "SELECT pg_catalog.set_config('app.workspace_id', '', true), pg_catalog.set_config('app.user_id', '', true), pg_catalog.set_config('app.role', '', true)",
      );
      const emptyGucSelect = await rawClient.query(
        "SELECT label FROM public.rls_probe_entries",
      );
      expect(emptyGucSelect.rows).toEqual([]);
      const emptyVerify = await rawClient.query<{ ok: boolean }>(
        "SELECT app_rls.verify_context() AS ok",
      );
      expect(emptyVerify.rows[0]?.ok).toBe(false);
      await rawClient.query("ROLLBACK");

      await rawClient.query("BEGIN");
      await rawClient.query(
        "SELECT pg_catalog.set_config('app.workspace_id', 'not-a-uuid', true), pg_catalog.set_config('app.user_id', 'also-invalid', true), pg_catalog.set_config('app.role', 'superadmin', true)",
      );
      const malformedSelect = await rawClient.query(
        "SELECT label FROM public.rls_probe_entries",
      );
      expect(malformedSelect.rows).toEqual([]);
      await rawClient.query("ROLLBACK");
    } finally {
      rawClient.release();
    }

    // 6b. Server-side resolveContext option mismatch rejects before touching DB, and Drizzle ORM + env DATABASE_URL work seamlessly
    await expect(
      withScope(
        { ...viewerBCtx, role: "owner" },
        async () => "should-not-run",
        {
          pool: appPool,
          resolveContext: (uid, wid) =>
            resolveContext(uid, wid, bootstrapPool),
        },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const prevDatabaseUrl = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = appLoginUrl;
      const drizzleWorkspaceIds = await withScope(ownerACtx, async (tx) => {
        const wsRows = await tx
          .select({ id: workspaces.id })
          .from(workspaces);
        return wsRows.map((w) => w.id);
      });
      expect(drizzleWorkspaceIds).toEqual([ownerACtx.workspace_id]);
    } finally {
      await closeScopePool();
      if (prevDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDatabaseUrl;
    }

    // 7. UPDATE attempting to mutate scope_id, owner_user_id, visibility, or workspace_id -> DENIED
    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.rls_probe_entries SET scope_id = $1::uuid WHERE label = 'a-shared'",
            [aOwnScope.scope_id],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.rls_probe_entries SET visibility = 'private' WHERE label = 'a-shared'",
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.rls_probe_entries SET owner_user_id = $1::uuid WHERE label = 'a-own'",
            [userC],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.rls_probe_entries SET workspace_id = $1::uuid WHERE label = 'a-shared'",
            [viewerBCtx.workspace_id],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.scopes SET visibility = 'shared' WHERE id = $1::uuid",
            [aOwnScope.scope_id],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // 8. Foreign / cross-scope FK INSERT -> DENIED
    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rls_probe_entries (workspace_id, scope_id, owner_user_id, visibility, label)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'foreign-fk-attempt')`,
            [
              ownerACtx.workspace_id,
              bSharedScope.scope_id,
              bSharedScope.owner_user_id,
            ],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rls_probe_entries (workspace_id, scope_id, owner_user_id, visibility, label)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'spoofed-private-as-shared')`,
            [ownerACtx.workspace_id, cPrivateScope.scope_id, userA],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rls_probe_entries (workspace_id, scope_id, owner_user_id, visibility, label)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'other-member-private-write')`,
            [
              cPrivateScope.workspace_id,
              cPrivateScope.scope_id,
              cPrivateScope.owner_user_id,
              cPrivateScope.visibility,
            ],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 9. Superuser pool passed directly to withScope() MUST drop to tresorium_app and enforce FORCE RLS
    const superuserOwnerA = await withScope(
      ownerACtx,
      async (tx) => {
        const who = await tx.client.query<{
          current_user: string;
          privileged: boolean;
        }>(
          `SELECT current_user,
                  (rolsuper OR rolbypassrls) AS privileged
           FROM pg_catalog.pg_roles
           WHERE rolname = current_user`,
        );
        expect(who.rows[0]?.current_user).toBe("tresorium_app");
        expect(who.rows[0]?.privileged).toBe(false);

        await assertScope(tx, aSharedScope);
        await assertScope(tx, aOwnScope);
        await expect(assertScope(tx, cPrivateScope)).rejects.toBeInstanceOf(
          ForbiddenError,
        );
        await expect(assertScope(tx, bSharedScope)).rejects.toBeInstanceOf(
          ForbiddenError,
        );

        const rowsRes = await tx.client.query<{ label: string }>(`
          SELECT label
          FROM public.rls_probe_entries
          ORDER BY CASE WHEN visibility = 'shared' THEN 0 ELSE 1 END, label ASC
        `);
        return rowsRes.rows.map((r) => r.label);
      },
      { pool: adminPool },
    );
    expect(superuserOwnerA).toEqual(["a-shared", "a-own"]);

    const superuserViewerB = await withScope(
      viewerBCtx,
      async (tx) => {
        const who = await tx.client.query<{ current_user: string }>(
          "SELECT current_user",
        );
        expect(who.rows[0]?.current_user).toBe("tresorium_app");

        const rowsRes = await tx.client.query<{ label: string }>(`
          SELECT label
          FROM public.rls_probe_entries
          ORDER BY label ASC
        `);
        return rowsRes.rows.map((r) => r.label);
      },
      { pool: adminPool },
    );
    expect(superuserViewerB).toEqual(["b-shared"]);

    // Explicit role option ("tresorium_worker") drops cleanly to tresorium_worker
    const workerRoleName = await withScope(
      ownerACtx,
      async (tx) => {
        const who = await tx.client.query<{ current_user: string }>(
          "SELECT current_user",
        );
        return who.rows[0]?.current_user;
      },
      { pool: adminPool, role: "tresorium_worker" },
    );
    expect(workerRoleName).toBe("tresorium_worker");

    // Non-allowlisted role option is rejected immediately with ForbiddenError
    await expect(
      withScope(
        ownerACtx,
        async () => "never",
        { pool: adminPool, role: "postgres" as unknown as "tresorium_app" },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "INVALID_SCOPE_ROLE" });

    // UUID comparison against resolveContext normalizes case cleanly
    const normalizedUuidRes = await withScope(
      ownerACtx,
      async () => "ok",
      {
        pool: appPool,
        resolveContext: async () => ({
          workspace_id: ownerACtx.workspace_id.toUpperCase(),
          user_id: ownerACtx.user_id.toUpperCase(),
          role: ownerACtx.role,
        }),
      },
    );
    expect(normalizedUuidRes).toBe("ok");

    // 10. Catalog verification: every non-technical public table has ENABLE + FORCE RLS and policies
    const catalogRes = await adminPool.query<{
      tablename: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      policy_count: string;
    }>(`
      SELECT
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
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
        AND c.relname <> 'schema_migrations'
      ORDER BY c.relname ASC
    `);

    const unprotectedTables = catalogRes.rows
      .filter(
        (row) =>
          !row.relrowsecurity ||
          !row.relforcerowsecurity ||
          Number(row.policy_count) === 0,
      )
      .map((row) => row.tablename);

    expect(catalogRes.rows.length).toBeGreaterThanOrEqual(4);
    expect(unprotectedTables).toEqual([]);
  });

  it("evicts poisoned clients from the pool (release(true)) when ROLLBACK fails and preserves healthy clients (release(false)) when ROLLBACK succeeds", async () => {
    const createMockPool = (failRollback: boolean) => {
      const releaseArgs: Array<Error | boolean | undefined> = [];
      const mockPool: ScopePoolLike = {
        async connect(): Promise<ScopeClient> {
          return {
            query: (async (queryText: string | { text?: string }) => {
              const sqlText =
                typeof queryText === "string"
                  ? queryText
                  : (queryText.text ?? "");
              if (sqlText === "ROLLBACK" && failRollback) {
                throw new Error("socket closed during ROLLBACK");
              }
              if (sqlText.includes("pg_catalog.pg_roles")) {
                return { rows: [{ privileged: false, can_app: false }] };
              }
              if (sqlText.includes("app_rls.verify_context")) {
                return { rows: [{ ok: true }] };
              }
              return { rows: [], command: "OK" };
            }) as ScopeClient["query"],
            release(err?: Error | boolean) {
              releaseArgs.push(err);
            },
          };
        },
      };
      return { mockPool, releaseArgs };
    };

    const validCtx = {
      workspace_id: crypto.randomUUID(),
      user_id: crypto.randomUUID(),
      role: "owner" as const,
    };

    const brokenRollback = createMockPool(true);
    await expect(
      withScope(
        validCtx,
        async () => {
          throw new Error("business failure before rollback");
        },
        { pool: brokenRollback.mockPool },
      ),
    ).rejects.toThrow(/business failure before rollback/);
    expect(brokenRollback.releaseArgs).toEqual([true]);

    const cleanRollback = createMockPool(false);
    await expect(
      withScope(
        validCtx,
        async () => {
          throw new Error("business failure with clean rollback");
        },
        { pool: cleanRollback.mockPool },
      ),
    ).rejects.toThrow(/business failure with clean rollback/);
    expect(cleanRollback.releaseArgs).toEqual([false]);

    // Fail closed if post-role-drop check still reports a privileged / BYPASSRLS role
    const privilegedMockPool: ScopePoolLike = {
      async connect(): Promise<ScopeClient> {
        return {
          query: (async (queryText: string | { text?: string }) => {
            const sqlText =
              typeof queryText === "string"
                ? queryText
                : (queryText.text ?? "");
            if (sqlText.includes("pg_catalog.pg_roles")) {
              return { rows: [{ privileged: true, can_app: true }] };
            }
            return { rows: [], command: "OK" };
          }) as ScopeClient["query"],
          release() {},
        };
      },
    };
    await expect(
      withScope(validCtx, async () => "must-not-execute", {
        pool: privilegedMockPool,
      }),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "PRIVILEGED_SCOPE_ROLE_FORBIDDEN",
    });
  });
});
