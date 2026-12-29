import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptInvite,
  changeRole,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import type { Ctx, Id } from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

async function insertAuthUser(
  authPool: TestPgPool,
  name: string,
  email: string,
): Promise<Id> {
  const id = crypto.randomUUID();
  await authPool.query(
    `INSERT INTO auth."user" (id, name, email, "emailVerified")
     VALUES ($1::uuid, $2::text, $3::text, true)`,
    [id, name, email.toLowerCase()],
  );
  return id;
}

describe("Task 11 · PostgreSQL FORCE RLS isolation for public.user_ui_preferences", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;

  let ws1Id: Id;
  let ws2Id: Id;
  let ownerAId: Id;
  let memberBId: Id;
  let viewerCId: Id;
  let ownerDId: Id;

  let ctxA: Ctx;
  let ctxB: Ctx;
  let ctxC: Ctx;
  let ctxD: Ctx;

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    const suffix = crypto.randomBytes(4).toString("hex");
    ownerAId = await insertAuthUser(
      authPool,
      "Owner A",
      `uipref-a-${suffix}@tresorium.test`,
    );
    memberBId = await insertAuthUser(
      authPool,
      "Member B",
      `uipref-b-${suffix}@tresorium.test`,
    );
    viewerCId = await insertAuthUser(
      authPool,
      "Viewer C",
      `uipref-c-${suffix}@tresorium.test`,
    );
    ownerDId = await insertAuthUser(
      authPool,
      "Owner D",
      `uipref-d-${suffix}@tresorium.test`,
    );

    const hh1 = await createHouseholdWorkspace(
      ownerAId,
      {
        name: "UI Prefs Household 1",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    ws1Id = hh1.workspace.id;
    ctxA = hh1.ctx;

    const invB = await invite(ctxA, `uipref-b-${suffix}@tresorium.test`, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accB = await acceptInvite(memberBId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxB = { workspace_id: accB.workspaceId, user_id: memberBId, role: accB.role };

    const invC = await invite(ctxA, `uipref-c-${suffix}@tresorium.test`, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accC = await acceptInvite(viewerCId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxC = { workspace_id: accC.workspaceId, user_id: viewerCId, role: accC.role };

    const hh2 = await createHouseholdWorkspace(
      ownerDId,
      {
        name: "UI Prefs Household 2",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    ws2Id = hh2.workspace.id;
    ctxD = hh2.ctx;
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  });

  it("enables ENABLE + FORCE ROW LEVEL SECURITY on public.user_ui_preferences", async () => {
    const res = await adminPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_catalog.pg_class AS c
       JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = 'user_ui_preferences'`,
    );
    expect(res.rows).toEqual([
      {
        relname: "user_ui_preferences",
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ]);
  });

  it("allows owner, member, and viewer to write and read strictly their own row", async () => {
    for (const [ctx, navMode, motionMode] of [
      [ctxA, "full", "full"],
      [ctxB, "simple", "reduced"],
      [ctxC, "simple", "off"],
      [ctxD, "full", "reduced"],
    ] as const) {
      await withScope(
        ctx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.user_ui_preferences (
               workspace_id, user_id, nav_mode, motion_mode, treso_muted
             ) VALUES ($1::uuid, $2::uuid, $3::text, $4::text, false)`,
            [ctx.workspace_id, ctx.user_id, navMode, motionMode],
          );
        },
        { pool: appPool },
      );
    }

    // Each actor sees ONLY their own single row (even owner cannot see member/viewer rows)
    for (const ctx of [ctxA, ctxB, ctxC, ctxD]) {
      const rows = await withScope(
        ctx,
        async (tx) => {
          const r = await tx.client.query<{
            workspace_id: string;
            user_id: string;
          }>("SELECT workspace_id, user_id FROM public.user_ui_preferences");
          return r.rows;
        },
        { pool: appPool },
      );
      expect(rows).toEqual([
        { workspace_id: ctx.workspace_id, user_id: ctx.user_id },
      ]);
    }

    // Viewer can update own row
    const viewerUpdated = await withScope(
      ctxC,
      async (tx) => {
        const r = await tx.client.query<{ treso_muted: boolean }>(
          `UPDATE public.user_ui_preferences
           SET treso_muted = true, revision = revision + 1
           WHERE workspace_id = $1::uuid AND user_id = $2::uuid
           RETURNING treso_muted`,
          [ws1Id, viewerCId],
        );
        return r.rows;
      },
      { pool: appPool },
    );
    expect(viewerUpdated).toEqual([{ treso_muted: true }]);
  });

  it("blocks cross-user and cross-workspace INSERT, UPDATE, and DELETE", async () => {
    // Owner A cannot update Member B's row (0 rows affected)
    const ownerUpdateOther = await withScope(
      ctxA,
      async (tx) => {
        const r = await tx.client.query(
          `UPDATE public.user_ui_preferences
           SET treso_muted = true
           WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
          [ws1Id, memberBId],
        );
        return r.rowCount;
      },
      { pool: appPool },
    );
    expect(ownerUpdateOther).toBe(0);

    // Owner A cannot delete Viewer C's row
    const ownerDeleteOther = await withScope(
      ctxA,
      async (tx) => {
        const r = await tx.client.query(
          `DELETE FROM public.user_ui_preferences
           WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
          [ws1Id, viewerCId],
        );
        return r.rowCount;
      },
      { pool: appPool },
    );
    expect(ownerDeleteOther).toBe(0);

    // Member B cannot insert a row impersonating Owner A (RLS WITH CHECK failure 42501)
    await expect(
      withScope(
        ctxB,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.user_ui_preferences (workspace_id, user_id, nav_mode)
             VALUES ($1::uuid, $2::uuid, 'simple')`,
            [ws1Id, ownerAId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toThrow();

    // Owner D in Workspace 2 cannot see or update Workspace 1 rows
    const crossWsRead = await withScope(
      ctxD,
      async (tx) => {
        const r = await tx.client.query(
          `SELECT user_id FROM public.user_ui_preferences WHERE workspace_id = $1::uuid`,
          [ws1Id],
        );
        return r.rows;
      },
      { pool: appPool },
    );
    expect(crossWsRead).toEqual([]);

    // Immutability trigger blocks changing user_id / workspace_id
    await expect(
      withScope(
        ctxA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.user_ui_preferences
             SET user_id = $1::uuid
             WHERE workspace_id = $2::uuid AND user_id = $3::uuid`,
            [memberBId, ws1Id, ownerAId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toThrow();
  });

  it("denies access without valid GUC context and after membership revocation", async () => {
    const noCtxRes = await appPool.query(
      "SELECT workspace_id FROM public.user_ui_preferences",
    );
    expect(noCtxRes.rows).toEqual([]);

    // Revoke viewer C and verify their row becomes inaccessible immediately
    await changeRole(ctxA, viewerCId, null, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    await expect(
      withScope(
        ctxC,
        async (tx) => {
          await tx.client.query(
            "SELECT workspace_id FROM public.user_ui_preferences",
          );
        },
        { pool: appPool },
      ),
    ).rejects.toThrow(/Active workspace membership/i);

    // Even bypassing withScope via raw set_config GUCs, PostgreSQL RLS returns 0 rows
    const rawClient = await appPool.connect();
    try {
      await rawClient.query("BEGIN");
      await rawClient.query("SELECT set_config('app.workspace_id', $1, true)", [ws1Id]);
      await rawClient.query("SELECT set_config('app.user_id', $1, true)", [viewerCId]);
      await rawClient.query("SELECT set_config('app.role', 'viewer', true)");
      const afterRevokeRaw = await rawClient.query(
        "SELECT workspace_id FROM public.user_ui_preferences",
      );
      expect(afterRevokeRaw.rows).toEqual([]);
      await rawClient.query("ROLLBACK");
    } finally {
      rawClient.release();
    }

    // Unprivileged auth/bootstrap/audit roles have zero privileges on user_ui_preferences
    await expect(
      authPool.query("SELECT 1 FROM public.user_ui_preferences LIMIT 1"),
    ).rejects.toThrow();
    await expect(
      bootstrapPool.query("SELECT 1 FROM public.user_ui_preferences LIMIT 1"),
    ).rejects.toThrow();
    await expect(
      auditPool.query("SELECT 1 FROM public.user_ui_preferences LIMIT 1"),
    ).rejects.toThrow();
  });
});
