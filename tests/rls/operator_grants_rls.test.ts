import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  type Grant,
  SelfHostEntitlementProvider,
} from "../../packages/core/src/ports.js";
import type { Ctx, Id } from "../../packages/core/src/types.js";
import {
  getDefaultMigrationsDir,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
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

describe("065_operator_grants_and_settings migration, RLS, billing_owner_user_id, and storage sum", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;

  let ownerAId: Id;
  let memberAId: Id;
  let viewerAId: Id;
  let ownerBId: Id;

  let personalWsAId: Id;
  let householdWsAId: Id;
  let businessWsAId: Id;
  let personalWsBId: Id;

  let ctxOwnerAPersonal: Ctx;
  let ctxOwnerAHousehold: Ctx;
  let ctxMemberAHousehold: Ctx;
  let ctxViewerAHousehold: Ctx;
  let ctxOwnerBPersonal: Ctx;

  beforeAll(async () => {
    db = await createTestDatabase();
    const res = await migrate({ connectionString: db.connectionString });
    expect(res.appliedVersions).toContain(65);

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const workerUrl = await db.createRestrictedLoginUrl(["tresorium_worker"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    workerPool = db.createPool(workerUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    const suffix = crypto.randomBytes(4).toString("hex");
    ownerAId = await insertAuthUser(
      authPool,
      "Owner A",
      `grants-a-${suffix}@tresorium.test`,
    );
    memberAId = await insertAuthUser(
      authPool,
      "Member A",
      `grants-member-a-${suffix}@tresorium.test`,
    );
    viewerAId = await insertAuthUser(
      authPool,
      "Viewer A",
      `grants-viewer-a-${suffix}@tresorium.test`,
    );
    ownerBId = await insertAuthUser(
      authPool,
      "Owner B",
      `grants-b-${suffix}@tresorium.test`,
    );

    // Provision personal workspace for Owner A
    const provA = await bootstrapPool.query<{ workspace_id: string }>(
      "SELECT workspace_id FROM app_bootstrap.provision_personal_workspace($1::uuid, 'PLN', 'Europe/Warsaw', 'PL')",
      [ownerAId],
    );
    personalWsAId = provA.rows[0]!.workspace_id;
    ctxOwnerAPersonal = {
      workspace_id: personalWsAId,
      user_id: ownerAId,
      role: "owner",
    };

    // Provision household workspace for Owner A and invite Member A
    const hhA = await createHouseholdWorkspace(
      ownerAId,
      {
        name: "Tenant A Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    householdWsAId = hhA.workspace.id;
    ctxOwnerAHousehold = hhA.ctx;

    const invToken = await invite(
      ctxOwnerAHousehold,
      `grants-member-a-${suffix}@tresorium.test`,
      "member",
      { pool: appPool, auditDb: auditPool },
    );
    const accepted = await acceptInvite(memberAId, invToken, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxMemberAHousehold = {
      workspace_id: accepted.workspaceId,
      user_id: memberAId,
      role: accepted.role,
    };

    const viewerInvToken = await invite(
      ctxOwnerAHousehold,
      `grants-viewer-a-${suffix}@tresorium.test`,
      "viewer",
      { pool: appPool, auditDb: auditPool },
    );
    const viewerAccepted = await acceptInvite(viewerAId, viewerInvToken, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxViewerAHousehold = {
      workspace_id: viewerAccepted.workspaceId,
      user_id: viewerAId,
      role: viewerAccepted.role,
    };

    // Provision business workspace for Owner A
    const bizA = await bootstrapPool.query<{ workspace_id: string }>(
      "SELECT workspace_id FROM app_bootstrap.create_business_workspace($1::uuid, 'Tenant A JDG', 'PL', 'PL1234567890', 'PLN', 'Europe/Warsaw')",
      [ownerAId],
    );
    businessWsAId = bizA.rows[0]!.workspace_id;

    // Provision personal workspace for Owner B
    const provB = await bootstrapPool.query<{ workspace_id: string }>(
      "SELECT workspace_id FROM app_bootstrap.provision_personal_workspace($1::uuid, 'PLN', 'Europe/Warsaw', 'PL')",
      [ownerBId],
    );
    personalWsBId = provB.rows[0]!.workspace_id;
    ctxOwnerBPersonal = {
      workspace_id: personalWsBId,
      user_id: ownerBId,
      role: "owner",
    };

    // Seed account_entitlements for Owner A and Owner B via adminPool
    await adminPool.query(
      `INSERT INTO public.account_entitlements (
         owner_user_id, plan_code, status, revision,
         expires_at, grace_until,
         max_owned_workspaces, max_members_per_workspace, max_connections, max_storage_bytes,
         signup_locale, terms_version, terms_accepted_at, updates_opt_in
       ) VALUES
       (
         $1::uuid, 'trial', 'active', 1,
         now() + interval '90 days', now() + interval '150 days',
         3, 5, NULL, 524288000,
         'pl', '2026-12-28', now(), true
       ),
       (
         $2::uuid, 'annual', 'active', 2,
         now() + interval '365 days', now() + interval '425 days',
         3, 5, NULL, 1073741824,
         'en', '2026-12-28', now(), false
       )`,
      [ownerAId, ownerBId],
    );
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  });

  it("seeds singleton operator_runtime_settings with open registration and unlimited NULL caps, and enforces ENABLE+FORCE RLS on all 4 tables", async () => {
    const settingsRes = await adminPool.query<{
      id: number;
      registration_mode: string;
      max_accounts: number | null;
      default_trial_days: number | null;
      default_grace_days: number | null;
      default_max_owned_workspaces: number | null;
      default_max_members: string | null;
      default_max_storage_bytes: string | null;
    }>(
      `SELECT id, registration_mode, max_accounts, default_trial_days, default_grace_days,
              default_max_owned_workspaces, default_max_members, default_max_storage_bytes
       FROM public.operator_runtime_settings`,
    );
    expect(settingsRes.rows).toEqual([
      {
        id: 1,
        registration_mode: "open",
        max_accounts: null,
        default_trial_days: null,
        default_grace_days: null,
        default_max_owned_workspaces: null,
        default_max_members: null,
        default_max_storage_bytes: null,
      },
    ]);

    // Singleton constraint rejects id = 2
    await expect(
      adminPool.query(
        "INSERT INTO public.operator_runtime_settings (id, registration_mode) VALUES (2, 'closed')",
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // ENABLE + FORCE RLS and >= 1 policy on all 6 new tables (including account_consents & pending_storage_deletes)
    const rlsRes = await adminPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      policy_count: string;
    }>(
      `SELECT
         c.relname,
         c.relrowsecurity,
         c.relforcerowsecurity,
         (
           SELECT COUNT(*)::text
           FROM pg_catalog.pg_policies p
           WHERE p.schemaname = 'public' AND p.tablename = c.relname
         ) AS policy_count
       FROM pg_catalog.pg_class AS c
       JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname IN (
           'account_consents',
           'account_entitlements',
           'entitlement_hook_events',
           'operator_runtime_settings',
           'pending_signup_metadata',
           'pending_storage_deletes'
         )
       ORDER BY c.relname ASC`,
    );
    expect(rlsRes.rows).toEqual([
      {
        relname: "account_consents",
        relrowsecurity: true,
        relforcerowsecurity: true,
        policy_count: "1",
      },
      {
        relname: "account_entitlements",
        relrowsecurity: true,
        relforcerowsecurity: true,
        policy_count: "1",
      },
      {
        relname: "entitlement_hook_events",
        relrowsecurity: true,
        relforcerowsecurity: true,
        policy_count: "1",
      },
      {
        relname: "operator_runtime_settings",
        relrowsecurity: true,
        relforcerowsecurity: true,
        policy_count: "1",
      },
      {
        relname: "pending_signup_metadata",
        relrowsecurity: true,
        relforcerowsecurity: true,
        policy_count: "1",
      },
      {
        relname: "pending_storage_deletes",
        relrowsecurity: true,
        relforcerowsecurity: true,
        policy_count: "1",
      },
    ]);

    // Partial index idx_workspaces_billing_owner exists
    const idxRes = await adminPool.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_catalog.pg_indexes
       WHERE schemaname = 'public'
         AND tablename = 'workspaces'
         AND indexname = 'idx_workspaces_billing_owner'`,
    );
    expect(idxRes.rows).toEqual([{ indexname: "idx_workspaces_billing_owner" }]);
  });

  it("populates non-null billing_owner_user_id on newly provisioned personal, household, and business workspaces and prevents app tampering", async () => {
    const wsRes = await adminPool.query<{
      id: string;
      kind: string;
      billing_owner_user_id: string | null;
    }>(
      `SELECT id, kind, billing_owner_user_id
       FROM public.workspaces
       WHERE id = ANY($1::uuid[])
       ORDER BY kind ASC`,
      [[personalWsAId, householdWsAId, businessWsAId]],
    );
    expect(wsRes.rows).toEqual([
      {
        id: businessWsAId,
        kind: "business",
        billing_owner_user_id: ownerAId,
      },
      {
        id: householdWsAId,
        kind: "household",
        billing_owner_user_id: ownerAId,
      },
      {
        id: personalWsAId,
        kind: "personal",
        billing_owner_user_id: ownerAId,
      },
    ]);

    // Owner A cannot hijack Tenant B's entitlements by mutating billing_owner_user_id
    await expect(
      withScope(
        ctxOwnerAPersonal,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.workspaces
             SET billing_owner_user_id = $1::uuid
             WHERE id = $2::uuid`,
            [ownerBId, personalWsAId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "22023" });
  });

  it("backfills billing_owner_user_id on pre-existing personal, household, and business workspaces during upgrade from 064 to 065", async () => {
    const upgradeDb = await createTestDatabase();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m065-"));
    try {
      const migrationsDir = getDefaultMigrationsDir();
      const entries = await fs.readdir(migrationsDir);
      for (const file of entries) {
        const match = /^(\d+)_/.exec(file);
        if (!match) continue;
        const ver = Number.parseInt(match[1]!, 10);
        if (ver <= 64) {
          await fs.copyFile(
            path.join(migrationsDir, file),
            path.join(tmpDir, file),
          );
        }
      }

      // Migrate up to 064 only
      const preRes = await migrate({
        connectionString: upgradeDb.connectionString,
        migrationsDir: tmpDir,
      });
      expect(preRes.appliedVersions).toContain(64);
      expect(preRes.appliedVersions).not.toContain(65);

      const uAdmin = upgradeDb.createPool(upgradeDb.connectionString);
      const uBootstrapUrl = await upgradeDb.createRestrictedLoginUrl([
        "tresorium_bootstrap",
      ]);
      const uBootstrap = upgradeDb.createPool(uBootstrapUrl);

      const userId = crypto.randomUUID();
      const personal = await uBootstrap.query<{ workspace_id: string }>(
        "SELECT workspace_id FROM app_bootstrap.provision_personal_workspace($1::uuid)",
        [userId],
      );
      const household = await uBootstrap.query<{ workspace_id: string }>(
        "SELECT workspace_id FROM app_bootstrap.create_household_workspace($1::uuid, 'Pre065 HH')",
        [userId],
      );
      const business = await uBootstrap.query<{ workspace_id: string }>(
        "SELECT workspace_id FROM app_bootstrap.create_business_workspace($1::uuid, 'Pre065 Biz')",
        [userId],
      );

      // Apply 065 on top
      const postRes = await migrate({
        connectionString: upgradeDb.connectionString,
      });
      expect(postRes.appliedVersions).toContain(65);

      const check = await uAdmin.query<{
        id: string;
        kind: string;
        billing_owner_user_id: string | null;
      }>(
        `SELECT id, kind, billing_owner_user_id
         FROM public.workspaces
         WHERE id = ANY($1::uuid[])
         ORDER BY kind ASC`,
        [
          [
            personal.rows[0]!.workspace_id,
            household.rows[0]!.workspace_id,
            business.rows[0]!.workspace_id,
          ],
        ],
      );
      expect(check.rows).toEqual([
        {
          id: business.rows[0]!.workspace_id,
          kind: "business",
          billing_owner_user_id: userId,
        },
        {
          id: household.rows[0]!.workspace_id,
          kind: "household",
          billing_owner_user_id: userId,
        },
        {
          id: personal.rows[0]!.workspace_id,
          kind: "personal",
          billing_owner_user_id: userId,
        },
      ]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
      await upgradeDb.cleanup();
    }
  }, 60_000);

  it("isolates SELECT on public.account_entitlements by session workspace billing_owner_user_id and blocks all app DML", async () => {
    // Tenant A owner sees ONLY Owner A's row (never Owner B's)
    const rowsA = await withScope(
      ctxOwnerAPersonal,
      async (tx) => {
        const r = await tx.client.query<{
          owner_user_id: string;
          plan_code: string;
          max_storage_bytes: string;
        }>(
          "SELECT owner_user_id, plan_code, max_storage_bytes FROM public.account_entitlements",
        );
        return r.rows;
      },
      { pool: appPool },
    );
    expect(rowsA).toEqual([
      {
        owner_user_id: ownerAId,
        plan_code: "trial",
        max_storage_bytes: "524288000",
      },
    ]);

    // Invited household member in Tenant A's household also resolves Tenant A's billing owner row (never Owner B's)
    const rowsMemberA = await withScope(
      ctxMemberAHousehold,
      async (tx) => {
        const r = await tx.client.query<{
          owner_user_id: string;
          plan_code: string;
        }>("SELECT owner_user_id, plan_code FROM public.account_entitlements");
        return r.rows;
      },
      { pool: appPool },
    );
    expect(rowsMemberA).toEqual([
      {
        owner_user_id: ownerAId,
        plan_code: "trial",
      },
    ]);

    // Viewer in Tenant A's household can select all 11 permitted grant columns,
    // and workerPool can also select all 11 permitted grant columns in Tenant A context.
    const permittedCols =
      "owner_user_id, plan_code, status, revision, expires_at, grace_until, max_owned_workspaces, max_members_per_workspace, max_connections, max_storage_bytes, updated_at";
    for (const [label, pool, ctx] of [
      ["appPool owner", appPool, ctxOwnerAPersonal],
      ["appPool member", appPool, ctxMemberAHousehold],
      ["appPool viewer", appPool, ctxViewerAHousehold],
      ["workerPool owner", workerPool, ctxOwnerAPersonal],
    ] as const) {
      const allowedRows = await withScope(
        ctx,
        async (tx) => {
          const r = await tx.client.query<{ owner_user_id: string; plan_code: string }>(
            `SELECT ${permittedCols} FROM public.account_entitlements`,
          );
          return r.rows;
        },
        { pool },
      );
      expect(allowedRows, label).toHaveLength(1);
      expect(allowedRows[0]?.owner_user_id).toBe(ownerAId);

      // Private consent columns on account_entitlements MUST fail with 42501 (C2)
      for (const forbiddenCol of [
        "terms_version",
        "updates_opt_in",
        "signup_locale",
        "terms_accepted_at",
        "updates_opt_in_at",
        "*",
      ]) {
        await expect(
          withScope(
            ctx,
            async (tx) => {
              await tx.client.query(
                `SELECT ${forbiddenCol} FROM public.account_entitlements`,
              );
            },
            { pool },
          ),
          `${label} SELECT ${forbiddenCol} from account_entitlements must fail with 42501`,
        ).rejects.toMatchObject({ code: "42501" });
      }

      // public.account_consents MUST fail with 42501 for all tenant/worker roles
      await expect(
        withScope(
          ctx,
          async (tx) => {
            await tx.client.query("SELECT * FROM public.account_consents");
          },
          { pool },
        ),
        `${label} SELECT * from account_consents must fail with 42501`,
      ).rejects.toMatchObject({ code: "42501" });
    }

    // Tenant B owner sees ONLY Owner B's row
    const rowsB = await withScope(
      ctxOwnerBPersonal,
      async (tx) => {
        const r = await tx.client.query<{
          owner_user_id: string;
          plan_code: string;
        }>("SELECT owner_user_id, plan_code FROM public.account_entitlements");
        return r.rows;
      },
      { pool: appPool },
    );
    expect(rowsB).toEqual([
      {
        owner_user_id: ownerBId,
        plan_code: "annual",
      },
    ]);

    // Without GUC context, SELECT returns 0 rows (fail-closed)
    const noCtx = await appPool.query(
      "SELECT owner_user_id FROM public.account_entitlements",
    );
    expect(noCtx.rows).toEqual([]);

    // INSERT / UPDATE / DELETE on account_entitlements fail with 42501 under tresorium_app
    await expect(
      withScope(
        ctxOwnerAPersonal,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.account_entitlements (owner_user_id, plan_code)
             VALUES ($1::uuid, 'annual')`,
            [crypto.randomUUID()],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerAPersonal,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.account_entitlements
             SET plan_code = 'annual', max_storage_bytes = NULL
             WHERE owner_user_id = $1::uuid`,
            [ownerAId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerAPersonal,
        async (tx) => {
          await tx.client.query(
            `DELETE FROM public.account_entitlements
             WHERE owner_user_id = $1::uuid`,
            [ownerAId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("blocks all direct SELECT/INSERT/UPDATE/DELETE on account_consents, operator_runtime_settings, entitlement_hook_events, pending_signup_metadata, and pending_storage_deletes for app/worker/auth/audit/bootstrap", async () => {
    const internalTables = [
      "public.account_consents",
      "public.operator_runtime_settings",
      "public.entitlement_hook_events",
      "public.pending_signup_metadata",
      "public.pending_storage_deletes",
    ] as const;

    for (const table of internalTables) {
      // Under tresorium_app with active tenant GUC context
      await expect(
        withScope(
          ctxOwnerAPersonal,
          async (tx) => {
            await tx.client.query(`SELECT 1 FROM ${table} LIMIT 1`);
          },
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ code: "42501" });

      await expect(
        withScope(
          ctxOwnerAPersonal,
          async (tx) => {
            await tx.client.query(`DELETE FROM ${table}`);
          },
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ code: "42501" });

      // Under worker, auth, audit, and direct bootstrap table access
      for (const pool of [workerPool, authPool, auditPool, bootstrapPool]) {
        await expect(
          pool.query(`SELECT 1 FROM ${table} LIMIT 1`),
        ).rejects.toMatchObject({ code: "42501" });
      }
    }

    // Specific INSERT & UPDATE checks under tresorium_app
    await expect(
      withScope(
        ctxOwnerAPersonal,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.operator_runtime_settings SET registration_mode = 'closed' WHERE id = 1",
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerAPersonal,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.entitlement_hook_events (event_id, payload_sha256)
             VALUES ('evt-1', repeat('a', 64))`,
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerAPersonal,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.pending_signup_metadata (user_id, signup_locale)
             VALUES ($1::uuid, 'pl')`,
            [crypto.randomUUID()],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("computes combined non-deleted storage bytes across all workspaces of an owner via app_bootstrap.get_account_storage_bytes", async () => {
    // Load shared scopes for Owner A's personal, household, business workspaces and Owner B's personal workspace
    const scopeIdFor = async (wsId: Id): Promise<Id> => {
      const r = await adminPool.query<{ id: string }>(
        "SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared'",
        [wsId],
      );
      return r.rows[0]!.id;
    };

    const scopePersonalA = await scopeIdFor(personalWsAId);
    const scopeHouseholdA = await scopeIdFor(householdWsAId);
    const scopeBusinessA = await scopeIdFor(businessWsAId);
    const scopePersonalB = await scopeIdFor(personalWsBId);

    const zeroRes = await bootstrapPool.query<{ bytes: string }>(
      "SELECT app_bootstrap.get_account_storage_bytes($1::uuid)::text AS bytes",
      [ownerAId],
    );
    expect(zeroRes.rows[0]?.bytes).toBe("0");

    // Insert ready (cipher_size_bytes used), pending (fallback plain_size_bytes), deleted (excluded), and Owner B's doc (excluded)
    const zero32 = Buffer.alloc(32, 1);
    const zero16 = Buffer.alloc(16, 2);
    const zero12 = Buffer.alloc(12, 3);

    await adminPool.query(
      `INSERT INTO public.documents (
         workspace_id, scope_id, owner_user_id, visibility,
         mime_type, plain_size_bytes, uploaded_by_user_id,
         status, storage_backend, storage_key,
         cipher_size_bytes, plain_sha256, wrapped_file_key, wrap_nonce, wrap_tag, content_nonce, content_tag
       ) VALUES
       ($1::uuid, $2::uuid, $5::uuid, 'shared', 'application/pdf', 1000, $5::uuid, 'ready', 'disk', 'docs/m065-a-personal-ready.bin', 1200, $9, $10, $11, $12, $11, $12),
       ($3::uuid, $4::uuid, $5::uuid, 'shared', 'image/webp', 2500, $5::uuid, 'pending', 'disk', 'docs/m065-a-household-pending.bin', NULL, NULL, NULL, NULL, NULL, NULL, NULL),
       ($6::uuid, $7::uuid, $5::uuid, 'shared', 'application/pdf', 3000, $5::uuid, 'ready', 'disk', 'docs/m065-a-business-ready.bin', 3300, $9, $10, $11, $12, $11, $12),
       ($6::uuid, $7::uuid, $5::uuid, 'shared', 'application/pdf', 9000, $5::uuid, 'deleted', 'disk', 'docs/m065-a-business-deleted.bin', 9500, $9, $10, $11, $12, $11, $12),
       ($8::uuid, $13::uuid, $14::uuid, 'shared', 'application/pdf', 50000, $14::uuid, 'ready', 'disk', 'docs/m065-b-personal-ready.bin', 55000, $9, $10, $11, $12, $11, $12)`,
      [
        personalWsAId,
        scopePersonalA,
        householdWsAId,
        scopeHouseholdA,
        ownerAId,
        businessWsAId,
        scopeBusinessA,
        personalWsBId,
        zero32,
        zero32,
        zero12,
        zero16,
        scopePersonalB,
        ownerBId,
      ],
    );

    // Owner A total = 1200 (cipher) + 2500 (plain fallback) + 3300 (cipher) = 7000 (deleted 9500 & Owner B 55000 excluded)
    const sumA = await bootstrapPool.query<{ bytes: string }>(
      "SELECT app_bootstrap.get_account_storage_bytes($1::uuid)::text AS bytes",
      [ownerAId],
    );
    expect(sumA.rows[0]?.bytes).toBe("7000");

    // Owner B total = 55000
    const sumB = await bootstrapPool.query<{ bytes: string }>(
      "SELECT app_bootstrap.get_account_storage_bytes($1::uuid)::text AS bytes",
      [ownerBId],
    );
    expect(sumB.rows[0]?.bytes).toBe("55000");

    // Only tresorium_bootstrap may execute get_account_storage_bytes
    for (const pool of [appPool, workerPool, authPool, auditPool]) {
      await expect(
        pool.query("SELECT app_bootstrap.get_account_storage_bytes($1::uuid)", [
          ownerAId,
        ]),
      ).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("preserves SelfHostEntitlementProvider compatibility while supporting extended optional Grant fields", async () => {
    const provider = new SelfHostEntitlementProvider();
    const selfHostGrant: Grant = await provider.get(personalWsAId);
    expect(selfHostGrant).toEqual({
      revision: 0n,
      expiresAt: null,
      limits: {
        members: null,
        connections: null,
        storageBytes: null,
      },
    });

    const extendedGrant: Grant = {
      revision: 1n,
      expiresAt: "2027-03-28T00:00:00.000Z",
      limits: {
        members: 5n,
        connections: null,
        storageBytes: 524_288_000n,
      },
      ownerUserId: ownerAId,
      planCode: "trial",
      status: "active",
      graceUntil: "2027-05-27T00:00:00.000Z",
      maxOwnedWorkspaces: 3,
      storageUsedBytes: 7000n,
    };
    expect(extendedGrant.ownerUserId).toBe(ownerAId);
    expect(extendedGrant.status).toBe("active");
    expect(extendedGrant.maxOwnedWorkspaces).toBe(3);
  });
});
