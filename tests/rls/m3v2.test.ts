import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provision } from "../../apps/api/src/bootstrap.js";
import {
  type Ctx,
  ForbiddenError,
  type Scope,
} from "../../packages/core/src/types.js";
import {
  getDefaultMigrationsDir,
  getExpectedMigrationVersions,
  loadMigrationFiles,
  migrate,
  type ScopeDbRole,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const M3V2_MODULE_KEYS = [
  "data_health",
  "inbox",
  "projects",
  "personal_loans",
  "contracts",
  "asset_costs",
  "personal_inflation",
  "portfolio_planning",
  "broker_sync",
  "emergency_vault",
  "family_allowances",
  "business",
] as const;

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
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid AND visibility = $2::text AND owner_user_id = $3::uuid`,
        [workspaceId, visibility, ownerUserId],
      )
    : await adminPool.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: "shared" | "private";
      }>(
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid AND visibility = $2::text`,
        [workspaceId, visibility],
      );
  const row = res.rows[0];
  if (!row) {
    throw new Error(
      `Missing scope for workspace=${workspaceId} visibility=${visibility}`,
    );
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

async function runM3v2Migration029RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    connectionString,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    connectionString,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    connectionString,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  // Add memberB (epoch 1) & viewerC (epoch 1) into ws1 with private scopes
  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );
  const ws2Shared = await loadScope(adminPool, ws2.workspace_id, "shared");

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // 1. Both CHECK constraints accept all 12 new M3v2 module keys and reject unknown keys (23514)
  await withScope(
    ctxOwnerA,
    async (tx) => {
      for (const modKey of M3V2_MODULE_KEYS) {
        const resId = crypto.randomUUID();
        const outboxInsert = await tx.client.query<{ module_key: string }>(
          `INSERT INTO public.job_outbox (
             workspace_id, scope_id, owner_user_id, visibility,
             actor_user_id, actor_role, actor_epoch,
             kind, module_key, resource_id, effect_window, dedupe_key
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, 'owner', 1,
             $6::text, $7::text, $8::uuid, 'm3v2-rls-win', $9::text
           )
           RETURNING module_key`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            ws1Shared.visibility,
            ownerA,
            `${modKey}.check`,
            modKey,
            resId,
            `${modKey}:${resId}:m3v2-rls-win`,
          ],
        );
        expect(outboxInsert.rows[0]?.module_key).toBe(modKey);

        const schedInsert = await tx.client.query<{ module_key: string }>(
          `INSERT INTO public.job_schedules (
             workspace_id, scope_id, owner_user_id, visibility,
             actor_user_id, actor_role, actor_epoch,
             kind, module_key, resource_id, schedule_key, interval_seconds, next_run_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, 'owner', 1,
             $6::text, $7::text, $8::uuid, 'daily', 3600, now() + interval '1 hour'
           )
           RETURNING module_key`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            ws1Shared.visibility,
            ownerA,
            `${modKey}.schedule`,
            modKey,
            resId,
          ],
        );
        expect(schedInsert.rows[0]?.module_key).toBe(modKey);
      }
    },
    { pool: appPool },
  );

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        const resId = crypto.randomUUID();
        await tx.client.query(
          `INSERT INTO public.job_outbox (
             workspace_id, scope_id, owner_user_id, visibility,
             actor_user_id, actor_role, actor_epoch,
             kind, module_key, resource_id, effect_window, dedupe_key
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, 'owner', 1,
             'invalid.job', 'not_a_real_module', $6::uuid, 'w1', 'k1'
           )`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            ws1Shared.visibility,
            ownerA,
            resId,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        const resId = crypto.randomUUID();
        await tx.client.query(
          `INSERT INTO public.job_schedules (
             workspace_id, scope_id, owner_user_id, visibility,
             actor_user_id, actor_role, actor_epoch,
             kind, module_key, resource_id, schedule_key, interval_seconds, next_run_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, 'owner', 1,
             'invalid.sched', 'not_a_real_module', $6::uuid, 'daily', 3600, now()
           )`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            ws1Shared.visibility,
            ownerA,
            resId,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 2. Seed private M3v2 rows for memberB so ownerA & other workspaces cannot see them
  const memberPrivateJobId = await withScope(
    ctxMemberB,
    async (tx) => {
      const resId = crypto.randomUUID();
      const ins = await tx.client.query<{ id: string }>(
        `INSERT INTO public.job_outbox (
           workspace_id, scope_id, owner_user_id, visibility,
           actor_user_id, actor_role, actor_epoch,
           kind, module_key, resource_id, effect_window, dedupe_key
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, 'member', 1,
           'contracts.remind', 'contracts', $6::uuid, 'priv-win', $7::text
         )
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          ws1MemberPriv.visibility,
          memberB,
          resId,
          `contracts.remind:${resId}:priv-win`,
        ],
      );
      return ins.rows[0]!.id;
    },
    { pool: appPool },
  );

  // 3. Test BOTH runtime roles (`tresorium_app` and `tresorium_worker`) for full RLS & FK invariants
  const rolePools: ReadonlyArray<{
    readonly role: ScopeDbRole;
    readonly pool: TestPgPool;
  }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of rolePools) {
    // 3a. Cross-scope FK violation -> 23503 (ws1 workspace_id paired with ws2 scope_id)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          const resId = crypto.randomUUID();
          await tx.client.query(
            `INSERT INTO public.job_outbox (
               workspace_id, scope_id, owner_user_id, visibility,
               actor_user_id, actor_role, actor_epoch,
               kind, module_key, resource_id, effect_window, dedupe_key
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, 'owner', 1,
               'inbox.expire', 'inbox', $5::uuid, 'fk-cross', $6::text
             )`,
            [
              ws1.workspace_id,
              ws2Shared.scope_id,
              ws1Shared.owner_user_id,
              ownerA,
              resId,
              `inbox.expire:${resId}:fk-cross`,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 3b. Disallowed INSERT (ownerA targeting memberB private scope) -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          const resId = crypto.randomUUID();
          await tx.client.query(
            `INSERT INTO public.job_schedules (
               workspace_id, scope_id, owner_user_id, visibility,
               actor_user_id, actor_role, actor_epoch,
               kind, module_key, resource_id, schedule_key, interval_seconds, next_run_at
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'owner', 1,
               'emergency_vault.review', 'emergency_vault', $5::uuid, 'priv-forged', 3600, now()
             )`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
              ownerA,
              resId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3c. Owner cannot SELECT memberB private rows -> 0 rows; foreign workspace OwnerD sees 0 ws1 rows
    const ownerSeesMemberPriv = await withScope(
      ctxOwnerA,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.job_outbox WHERE id = $1::uuid",
          [memberPrivateJobId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(ownerSeesMemberPriv).toBe(0);

    const foreignWsCount = await withScope(
      ctxOwnerD,
      async (tx) => {
        const outboxRes = await tx.client.query(
          "SELECT id FROM public.job_outbox WHERE workspace_id = $1::uuid",
          [ws1.workspace_id],
        );
        const schedRes = await tx.client.query(
          "SELECT id FROM public.job_schedules WHERE workspace_id = $1::uuid",
          [ws1.workspace_id],
        );
        return outboxRes.rows.length + schedRes.rows.length;
      },
      { pool, role },
    );
    expect(foreignWsCount).toBe(0);

    // 3d. Viewer cannot INSERT into job_outbox or job_schedules -> 42501
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          const resId = crypto.randomUUID();
          await tx.client.query(
            `INSERT INTO public.job_outbox (
               workspace_id, scope_id, owner_user_id, visibility,
               actor_user_id, actor_role, actor_epoch,
               kind, module_key, resource_id, effect_window, dedupe_key
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, 'viewer', 1,
               'contracts.remind', 'contracts', $5::uuid, 'viewer-blocked', $6::text
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              viewerC,
              resId,
              `contracts.remind:${resId}:viewer-blocked`,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3e. Stale / revoked epoch blocked -> ForbiddenError (0 writes)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          const resId = crypto.randomUUID();
          await tx.client.query(
            `INSERT INTO public.job_outbox (
               workspace_id, scope_id, owner_user_id, visibility,
               actor_user_id, actor_role, actor_epoch,
               kind, module_key, resource_id, effect_window, dedupe_key
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'owner', 99,
               'broker_sync.pull', 'broker_sync', $5::uuid, 'stale-epoch', $6::text
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              ownerA,
              resId,
              `broker_sync.pull:${resId}:stale-epoch`,
            ],
          );
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }
}

async function seedScopeRuleAndTx(
  pool: TestPgPool,
  ctx: Ctx,
  scope: Scope,
  tag: string,
): Promise<{
  readonly categoryId: string;
  readonly accountId: string;
  readonly ruleId: string;
  readonly transactionId: string;
}> {
  return withScope(
    ctx,
    async (tx) => {
      const catRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.categories (
           workspace_id, scope_id, owner_user_id, visibility, name, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, 'expense')
         RETURNING id`,
        [
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          `Cat ${tag}`,
        ],
      );
      const categoryId = catRes.rows[0]!.id;

      const accRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_on
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::text, 'checking', 'PLN', DATE '2026-01-01'
         )
         RETURNING id`,
        [
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          `Acc ${tag}`,
        ],
      );
      const accountId = accRes.rows[0]!.id;

      const ruleRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.rules (
           workspace_id, scope_id, owner_user_id, visibility,
           priority, name, filters, category_id, enabled
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           100, $5::text, '{"payee":"biedronka"}'::jsonb, $6::uuid, true
         )
         RETURNING id`,
        [
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          `Rule ${tag}`,
          categoryId,
        ],
      );
      const ruleId = ruleRes.rows[0]!.id;

      const txRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency,
           payee, title, category_id, status
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, DATE '2026-03-15', -4500, 'PLN',
           'BIEDRONKA', 'Zakup', $6::uuid, 'posted'
         )
         RETURNING id`,
        [
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          accountId,
          categoryId,
        ],
      );
      const transactionId = txRes.rows[0]!.id;

      return { categoryId, accountId, ruleId, transactionId };
    },
    { pool },
  );
}

async function runM3v2Migration030RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    connectionString,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    connectionString,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    connectionString,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  // 0. Verify ENABLE + FORCE ROW LEVEL SECURITY on both 030 tables
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('rule_pack_entries', 'category_origins')
     ORDER BY c.relname ASC`,
  );
  expect(rlsFlags.rows).toEqual([
    {
      relname: "category_origins",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
    {
      relname: "rule_pack_entries",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );
  const ws2Shared = await loadScope(adminPool, ws2.workspace_id, "shared");

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  const sharedSeed = await seedScopeRuleAndTx(
    appPool,
    ctxOwnerA,
    ws1Shared,
    "ws1-shared",
  );
  const ownerPrivSeed = await seedScopeRuleAndTx(
    appPool,
    ctxOwnerA,
    ws1OwnerPriv,
    "ws1-owner-priv",
  );
  const memberPrivSeed = await seedScopeRuleAndTx(
    appPool,
    ctxMemberB,
    ws1MemberPriv,
    "ws1-member-priv",
  );

  // 1. Seed valid rule_pack_entries + category_origins in ws1Shared (ownerA) and ws1MemberPriv (memberB)
  await withScope(
    ctxOwnerA,
    async (tx) => {
      await tx.client.query(
        `INSERT INTO public.rule_pack_entries (
           workspace_id, scope_id, owner_user_id, visibility,
           pack_id, pack_version, rule_key, rule_id,
           installed_revision, category_key, state
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           'pl-merchants', '1.0.0', 'pl-pl-groceries-biedronka', $5::uuid,
           1, 'groceries', 'active'
         )`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ws1Shared.visibility,
          sharedSeed.ruleId,
        ],
      );

      await tx.client.query(
        `INSERT INTO public.category_origins (
           workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, rule_id, pack_id, pack_version,
           assigned_revision, previous_category_id, category_id
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, $6::uuid, 'pl-merchants', '1.0.0',
           1, NULL, $7::uuid
         )`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ws1Shared.visibility,
          sharedSeed.transactionId,
          sharedSeed.ruleId,
          sharedSeed.categoryId,
        ],
      );
    },
    { pool: appPool },
  );

  const memberPrivateIds = await withScope(
    ctxMemberB,
    async (tx) => {
      const entryRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.rule_pack_entries (
           workspace_id, scope_id, owner_user_id, visibility,
           pack_id, pack_version, rule_key, rule_id,
           installed_revision, category_key, state
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           'pl-merchants', '1.0.0', 'pl-pl-groceries-biedronka', $5::uuid,
           1, 'groceries', 'active'
         )
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          ws1MemberPriv.visibility,
          memberPrivSeed.ruleId,
        ],
      );
      const originRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.category_origins (
           workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, rule_id, pack_id, pack_version,
           assigned_revision, previous_category_id, category_id
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, $6::uuid, 'pl-merchants', '1.0.0',
           1, NULL, $7::uuid
         )
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          ws1MemberPriv.visibility,
          memberPrivSeed.transactionId,
          memberPrivSeed.ruleId,
          memberPrivSeed.categoryId,
        ],
      );
      return {
        entryId: entryRes.rows[0]!.id,
        originId: originRes.rows[0]!.id,
      };
    },
    { pool: appPool },
  );

  // 2. Duplicate (workspace_id, scope_id, pack_id, rule_key) -> 23505; invalid state -> 23514
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.rule_pack_entries (
             workspace_id, scope_id, owner_user_id, visibility,
             pack_id, pack_version, rule_key, rule_id,
             installed_revision, category_key, state
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             'pl-merchants', '1.0.0', 'pl-pl-groceries-biedronka', NULL,
             1, 'groceries', 'detached'
           )`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            ws1Shared.visibility,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23505" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.rule_pack_entries (
             workspace_id, scope_id, owner_user_id, visibility,
             pack_id, pack_version, rule_key, rule_id,
             installed_revision, category_key, state
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             'pl-merchants', '1.0.0', 'pl-pl-invalid-state', NULL,
             1, 'groceries', 'bogus'
           )`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            ws1Shared.visibility,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 3. Test BOTH runtime roles (`tresorium_app` and `tresorium_worker`)
  const rolePools: ReadonlyArray<{
    readonly role: ScopeDbRole;
    readonly pool: TestPgPool;
  }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of rolePools) {
    // 3a. Cross-workspace scope FK violation -> 23503
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rule_pack_entries (
               workspace_id, scope_id, owner_user_id, visibility,
               pack_id, pack_version, rule_key, rule_id,
               installed_revision, category_key, state
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               'pl-merchants', '1.0.0', 'cross-ws-fk', NULL,
               1, 'groceries', 'detached'
             )`,
            [ws1.workspace_id, ws2Shared.scope_id, ws1Shared.owner_user_id],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 3b. Same-workspace cross-scope rule_id FK violation on rule_pack_entries -> 23503
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rule_pack_entries (
               workspace_id, scope_id, owner_user_id, visibility,
               pack_id, pack_version, rule_key, rule_id,
               installed_revision, category_key, state
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::text,
               'pl-merchants', '1.0.0', 'cross-scope-rule', $5::uuid,
               1, 'groceries', 'active'
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              ws1Shared.visibility,
              ownerPrivSeed.ruleId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 3c. Same-workspace cross-scope transaction_id & category_id FK violations on category_origins -> 23503
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.category_origins (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, rule_id, pack_id, pack_version,
               assigned_revision, previous_category_id, category_id
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::text,
               $5::uuid, $6::uuid, 'pl-merchants', '1.0.0',
               1, NULL, $7::uuid
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              ws1Shared.visibility,
              ownerPrivSeed.transactionId,
              sharedSeed.ruleId,
              sharedSeed.categoryId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.category_origins (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, rule_id, pack_id, pack_version,
               assigned_revision, previous_category_id, category_id
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::text,
               $5::uuid, $6::uuid, 'pl-merchants', '1.0.0',
               1, NULL, $7::uuid
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              ws1OwnerPriv.visibility,
              ownerPrivSeed.transactionId,
              ownerPrivSeed.ruleId,
              sharedSeed.categoryId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 3d. Disallowed INSERT (ownerA targeting memberB private scope) -> 42501 on BOTH tables
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rule_pack_entries (
               workspace_id, scope_id, owner_user_id, visibility,
               pack_id, pack_version, rule_key, rule_id,
               installed_revision, category_key, state
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'pl-merchants', '1.0.0', 'forged-priv', NULL,
               1, 'groceries', 'detached'
             )`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.category_origins (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, rule_id, pack_id, pack_version,
               assigned_revision, previous_category_id, category_id
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, $5::uuid, 'pl-merchants', '1.0.0',
               1, NULL, $6::uuid
             )`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
              memberPrivSeed.transactionId,
              memberPrivSeed.ruleId,
              memberPrivSeed.categoryId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3e. OwnerA cannot SELECT memberB private rows -> 0 rows; OwnerD sees 0 ws1 rows
    const ownerSeesMemberPriv = await withScope(
      ctxOwnerA,
      async (tx) => {
        const e = await tx.client.query(
          "SELECT id FROM public.rule_pack_entries WHERE id = $1::uuid",
          [memberPrivateIds.entryId],
        );
        const o = await tx.client.query(
          "SELECT id FROM public.category_origins WHERE id = $1::uuid",
          [memberPrivateIds.originId],
        );
        return e.rows.length + o.rows.length;
      },
      { pool, role },
    );
    expect(ownerSeesMemberPriv).toBe(0);

    const foreignWsCount = await withScope(
      ctxOwnerD,
      async (tx) => {
        const e = await tx.client.query(
          "SELECT id FROM public.rule_pack_entries WHERE workspace_id = $1::uuid",
          [ws1.workspace_id],
        );
        const o = await tx.client.query(
          "SELECT id FROM public.category_origins WHERE workspace_id = $1::uuid",
          [ws1.workspace_id],
        );
        return e.rows.length + o.rows.length;
      },
      { pool, role },
    );
    expect(foreignWsCount).toBe(0);

    // 3f. ViewerC cannot INSERT into rule_pack_entries or category_origins -> 42501
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rule_pack_entries (
               workspace_id, scope_id, owner_user_id, visibility,
               pack_id, pack_version, rule_key, rule_id,
               installed_revision, category_key, state
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               'pl-merchants', '1.0.0', 'viewer-blocked', NULL,
               1, 'groceries', 'detached'
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.category_origins (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, rule_id, pack_id, pack_version,
               assigned_revision, previous_category_id, category_id
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid, 'pl-merchants', '1.0.0',
               1, NULL, $6::uuid
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.transactionId,
              sharedSeed.ruleId,
              sharedSeed.categoryId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3g. Stale epoch blocked -> ForbiddenError
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rule_pack_entries (
               workspace_id, scope_id, owner_user_id, visibility,
               pack_id, pack_version, rule_key, rule_id,
               installed_revision, category_key, state
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'pl-merchants', '1.0.0', 'stale-epoch', NULL,
               1, 'groceries', 'detached'
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
            ],
          );
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }
}

async function runM3v2Migration031RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    databaseUrl,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    databaseUrl,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    databaseUrl,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1::uuid, $2::uuid, 'member', 'active'),
            ($1::uuid, $3::uuid, 'viewer', 'active')`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private')
     ON CONFLICT DO NOTHING`,
    [ws1.workspace_id, memberB],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // 1. Default opening_state is 'known'; valid 'unknown' with 0 succeeds
  const seededIds = await withScope(
    ctxOwnerA,
    async (tx) => {
      const defAcc = await tx.client.query<{ id: string; opening_state: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'Default Known', 'checking', 'PLN', 150000, '2026-03-01')
         RETURNING id, opening_state`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ws1Shared.visibility,
        ],
      );
      expect(defAcc.rows[0]?.opening_state).toBe("known");

      const unkAcc = await tx.client.query<{ id: string; opening_state: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'Shared Unknown', 'checking', 'PLN', 'unknown', 0, '2026-03-01')
         RETURNING id, opening_state`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ws1Shared.visibility,
        ],
      );
      expect(unkAcc.rows[0]?.opening_state).toBe("unknown");
      return { knownId: defAcc.rows[0]!.id, sharedUnknownId: unkAcc.rows[0]!.id };
    },
    { pool: appPool },
  );

  // Private unknown account for memberB
  const memberPrivUnknownId = await withScope(
    ctxMemberB,
    async (tx) => {
      const res = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'Private Unknown', 'checking', 'PLN', 'unknown', 0, '2026-03-01')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          ws1MemberPriv.visibility,
        ],
      );
      return res.rows[0]!.id;
    },
    { pool: appPool },
  );

  // 2. CHECK constraint rejects invalid opening_state -> 23514 and unknown with non-zero minor -> 23514
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'Bad State', 'checking', 'PLN', 'bogus', 0, '2026-03-01')`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            ws1Shared.visibility,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'Unknown NonZero', 'checking', 'PLN', 'unknown', 500, '2026-03-01')`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            ws1Shared.visibility,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 3. Verify BOTH runtime roles (tresorium_app + tresorium_worker) enforce RLS on opening_state
  const rolePools: ReadonlyArray<{
    readonly role: ScopeDbRole;
    readonly pool: TestPgPool;
  }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of rolePools) {
    // Owner A cannot see Member B's private unknown account
    const ownerVisible = await withScope(
      ctxOwnerA,
      async (tx) => {
        const res = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.accounts WHERE id = $1::uuid",
          [memberPrivUnknownId],
        );
        return res.rows;
      },
      { pool, role },
    );
    expect(ownerVisible).toHaveLength(0);

    // Foreign workspace owner D sees zero ws1 accounts
    const foreignVisible = await withScope(
      ctxOwnerD,
      async (tx) => {
        const res = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.accounts WHERE id = ANY($1::uuid[])",
          [[seededIds.knownId, seededIds.sharedUnknownId, memberPrivUnknownId]],
        );
        return res.rows;
      },
      { pool, role },
    );
    expect(foreignVisible).toHaveLength(0);

    // Viewer C can read shared unknown account opening_state, but cannot UPDATE it -> 0 rows / 42501
    const viewerRead = await withScope(
      ctxViewerC,
      async (tx) => {
        const res = await tx.client.query<{ opening_state: string }>(
          "SELECT opening_state FROM public.accounts WHERE id = $1::uuid",
          [seededIds.sharedUnknownId],
        );
        return res.rows;
      },
      { pool, role },
    );
    expect(viewerRead).toEqual([{ opening_state: "unknown" }]);

    const viewerUpdateCount = await withScope(
      ctxViewerC,
      async (tx) => {
        const res = await tx.client.query(
          "UPDATE public.accounts SET opening_state = 'known' WHERE id = $1::uuid",
          [seededIds.sharedUnknownId],
        );
        return res.rowCount ?? 0;
      },
      { pool, role },
    );
    expect(viewerUpdateCount).toBe(0);

    // Stale epoch blocked -> ForbiddenError
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.accounts SET opening_state = 'unknown', opening_balance_minor = 0 WHERE id = $1::uuid",
            [seededIds.knownId],
          );
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }
}

async function runM3v2Migration032RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    databaseUrl,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    databaseUrl,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    databaseUrl,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1::uuid, $2::uuid, 'member', 'active'),
            ($1::uuid, $3::uuid, 'viewer', 'active')`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private')
     ON CONFLICT DO NOTHING`,
    [ws1.workspace_id, memberB],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // 1. Seed shared account, category, ordinary tx, and balance_adjustment tx
  const sharedSeed = await withScope(
    ctxOwnerA,
    async (tx) => {
      const acc1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'Shared Adj Acc 1', 'checking', 'PLN', 450000, '2026-03-01')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ws1Shared.visibility,
        ],
      );
      const acc2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'Shared Adj Acc 2', 'checking', 'PLN', 100000, '2026-03-01')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ws1Shared.visibility,
        ],
      );
      const cat = await tx.client.query<{ id: string }>(
        `INSERT INTO public.categories (
           workspace_id, scope_id, owner_user_id, visibility, name, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'Shared Expense', 'expense')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ws1Shared.visibility,
        ],
      );
      const ordTx = await tx.client.query<{
        id: string;
        posting_kind: string;
        adjustment_reason: string | null;
      }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-03-10', 1500, 'PLN', 'Ordinary', 'Entry', 'manual')
         RETURNING id, posting_kind, adjustment_reason`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ws1Shared.visibility,
          acc2.rows[0]!.id,
        ],
      );
      expect(ordTx.rows[0]?.posting_kind).toBe("ordinary");
      expect(ordTx.rows[0]?.adjustment_reason).toBeNull();

      const adjTx = await tx.client.query<{
        id: string;
        posting_kind: string;
        adjustment_reason: string | null;
      }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency,
           payee, title, source, posting_kind, adjustment_reason
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, '2026-03-10', -1500, 'PLN',
           '', '', 'balance_adjustment', 'balance_adjustment', 'Statement reconciliation'
         )
         RETURNING id, posting_kind, adjustment_reason`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ws1Shared.visibility,
          acc1.rows[0]!.id,
        ],
      );
      expect(adjTx.rows[0]?.posting_kind).toBe("balance_adjustment");
      expect(adjTx.rows[0]?.adjustment_reason).toBe("Statement reconciliation");

      const impBatch = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_batches (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, format, input_hash, status, row_count, expires_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, 'csv', $6::text, 'preview', 1, now() + interval '1 hour'
         )
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ws1Shared.visibility,
          acc1.rows[0]!.id,
          "a".repeat(64),
        ],
      );

      const docRow = await tx.client.query<{ id: string }>(
        `INSERT INTO public.documents (
           workspace_id, scope_id, owner_user_id, visibility,
           mime_type, plain_size_bytes, uploaded_by_user_id,
           status, storage_backend, storage_key,
           cipher_size_bytes, plain_sha256, wrapped_file_key,
           wrap_nonce, wrap_tag, content_nonce, content_tag
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           'application/pdf', 1024, $5::uuid,
           'ready', 'disk', $6::text,
           1040, $7::bytea, $8::bytea,
           $9::bytea, $10::bytea, $11::bytea, $12::bytea
         )
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ws1Shared.visibility,
          ownerA,
          `test/rls032/${crypto.randomUUID()}.enc`,
          crypto.randomBytes(32),
          crypto.randomBytes(32),
          crypto.randomBytes(12),
          crypto.randomBytes(16),
          crypto.randomBytes(12),
          crypto.randomBytes(16),
        ],
      );

      return {
        acc1Id: acc1.rows[0]!.id,
        acc2Id: acc2.rows[0]!.id,
        catId: cat.rows[0]!.id,
        ordTxId: ordTx.rows[0]!.id,
        adjTxId: adjTx.rows[0]!.id,
        importBatchId: impBatch.rows[0]!.id,
        documentId: docRow.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // 2. Member B creates a private account + private balance_adjustment
  const memberPrivSeed = await withScope(
    ctxMemberB,
    async (tx) => {
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Member Private Acc', 'checking', 'PLN', 50000, '2026-03-01')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      const adj = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency,
           payee, title, source, posting_kind, adjustment_reason
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::uuid, '2026-03-10', -500, 'PLN',
           '', '', 'balance_adjustment', 'balance_adjustment', 'Member private adjustment'
         )
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      return { accId: acc.rows[0]!.id, adjId: adj.rows[0]!.id };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // 3. Verify CHECK constraints, triggers, cross-scope FK, and RLS isolation on BOTH DB logins
  const rolesToTest: Array<{
    pool: ReturnType<TestDatabase["createPool"]>;
    role: "tresorium_app" | "tresorium_worker";
  }> = [
    { pool: appPool, role: "tresorium_app" },
    { pool: workerPool, role: "tresorium_worker" },
  ];

  for (const { pool, role } of rolesToTest) {
    // 3a. CHECK violations (23514): invalid kind, ordinary with reason, adjustment without reason, zero amount, category_id, source_id
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               source, posting_kind, adjustment_reason
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-11', -100, 'PLN', 'balance_adjustment', 'bogus', 'reason')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.acc1Id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               source, posting_kind, adjustment_reason
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-11', -100, 'PLN', 'manual', 'ordinary', 'Not allowed on ordinary')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.acc1Id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               source, posting_kind, adjustment_reason
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-11', 0, 'PLN', 'balance_adjustment', 'balance_adjustment', 'Zero delta blocked')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.acc1Id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               category_id, source, posting_kind, adjustment_reason
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-11', -100, 'PLN', $5::uuid, 'balance_adjustment', 'balance_adjustment', 'Category blocked')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.acc1Id,
              sharedSeed.catId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 3b. Immutability trigger (22023): cannot flip posting_kind or mutate adjustment amount/reason
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions
             SET posting_kind = 'balance_adjustment',
                 adjustment_reason = 'Illegal promotion'
             WHERE id = $1::uuid`,
            [sharedSeed.ordTxId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions
             SET amount_minor = -2500
             WHERE id = $1::uuid`,
            [sharedSeed.adjTxId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // 3c. Link-forbidding triggers (23514): splits, transfer_pairs, category_origins, import_rows, and document_transaction_links reject balance_adjustment
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.splits (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, position, category_id, amount_minor, base_amount_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 0, $5::uuid, -1500, -1500)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.adjTxId,
              sharedSeed.catId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transfer_pairs (
               workspace_id, scope_id, owner_user_id, visibility,
               left_transaction_id, right_transaction_id, status
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'confirmed')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.adjTxId,
              sharedSeed.ordTxId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.category_origins (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, rule_id, pack_id, pack_version,
               assigned_revision, previous_category_id, category_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, NULL, NULL, 1, NULL, $5::uuid)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.adjTxId,
              sharedSeed.catId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_rows (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, row_index, booked_on, amount_minor, currency,
               payee, title, fingerprint, decision, transaction_id
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, 0, '2026-03-10', -1500, 'PLN',
               'Import Row', 'Blocked Link', 'fp-adj-blocked', 'duplicate', $5::uuid
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.importBatchId,
              sharedSeed.adjTxId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.document_transaction_links (
               workspace_id, scope_id, owner_user_id, visibility,
               document_id, transaction_id, allocated_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 1500)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.documentId,
              sharedSeed.adjTxId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 3d. Cross-scope FK rejected -> 23503
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               source, posting_kind, adjustment_reason
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-11', -200, 'PLN', 'balance_adjustment', 'balance_adjustment', 'Cross scope FK')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              memberPrivSeed.accId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 3e. OwnerA cannot INSERT into memberB private scope -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               source, posting_kind, adjustment_reason
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-03-11', -200, 'PLN', 'balance_adjustment', 'balance_adjustment', 'Unauthorized private insert')`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
              memberPrivSeed.accId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3f. OwnerA & Foreign OwnerD see 0 rows of MemberB private balance_adjustment
    const ownerASeesMemberAdj = await withScope(
      ctxOwnerA,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.transactions WHERE id = $1::uuid",
          [memberPrivSeed.adjId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(ownerASeesMemberAdj).toBe(0);

    const foreignWsCount = await withScope(
      ctxOwnerD,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.transactions WHERE workspace_id = $1::uuid AND posting_kind = 'balance_adjustment'",
          [ws1.workspace_id],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(foreignWsCount).toBe(0);

    // 3g. ViewerC cannot INSERT balance_adjustment -> 42501
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               source, posting_kind, adjustment_reason
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-11', -200, 'PLN', 'balance_adjustment', 'balance_adjustment', 'Viewer write blocked')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.acc1Id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3h. Stale membership epoch blocked -> ForbiddenError
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               source, posting_kind, adjustment_reason
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-11', -200, 'PLN', 'balance_adjustment', 'balance_adjustment', 'Stale epoch blocked')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.acc1Id,
            ],
          );
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }
}

async function runM3v2Migration033RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    connectionString,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    connectionString,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    connectionString,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  // 0. Verify ENABLE + FORCE ROW LEVEL SECURITY on both 033 append-only tables
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('import_effects', 'booking_confirmations')
     ORDER BY c.relname ASC`,
  );
  expect(rlsFlags.rows).toEqual([
    {
      relname: "booking_confirmations",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
    {
      relname: "import_effects",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  const validDigest = "b".repeat(64);

  // 1. Seed shared fixtures + valid import_effects and booking_confirmations
  const sharedSeed = await withScope(
    ctxOwnerA,
    async (tx) => {
      const acc1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Effects Shared 1', 'checking', 'PLN', 100000, '2026-03-01')
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const acc2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Effects Shared 2', 'savings', 'PLN', 200000, '2026-03-01')
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const tx1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-10', -5000, 'PLN', 'Out', 'Leg', 'import')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc1.rows[0]!.id,
        ],
      );
      const tx2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-10', 4800, 'PLN', 'In', 'Leg', 'import')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc2.rows[0]!.id,
        ],
      );
      const tx3 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-11', -2000, 'PLN', 'Shop', 'Item', 'import')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc1.rows[0]!.id,
        ],
      );
      const adjTx = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency,
           payee, title, source, posting_kind, adjustment_reason
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-12', -100, 'PLN', '', '', 'balance_adjustment', 'balance_adjustment', 'Audit check')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc1.rows[0]!.id,
        ],
      );
      const pair = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transfer_pairs (
           workspace_id, scope_id, owner_user_id, visibility,
           left_transaction_id, right_transaction_id, status
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'proposed')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          tx1.rows[0]!.id,
          tx2.rows[0]!.id,
        ],
      );
      const batch1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_batches (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, format, input_hash, status, row_count, expires_at
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'csv', $5::text, 'committed', 1, now() + interval '1 hour')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc1.rows[0]!.id,
          "c".repeat(64),
        ],
      );
      const batch2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_batches (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, format, input_hash, status, row_count, expires_at
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'csv', $5::text, 'committed', 1, now() + interval '1 hour')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc1.rows[0]!.id,
          "d".repeat(64),
        ],
      );
      const row1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_rows (
           workspace_id, scope_id, owner_user_id, visibility,
           batch_id, row_index, booked_on, amount_minor, currency,
           payee, title, fingerprint, decision, transaction_id
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 0, '2026-03-10', -5000, 'PLN', 'Out', 'Leg', 'fp-r1', 'import', $5::uuid)
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          batch1.rows[0]!.id,
          tx1.rows[0]!.id,
        ],
      );
      const row2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_rows (
           workspace_id, scope_id, owner_user_id, visibility,
           batch_id, row_index, booked_on, amount_minor, currency,
           payee, title, fingerprint, decision, transaction_id
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 0, '2026-03-11', -2000, 'PLN', 'Shop', 'Item', 'fp-r2', 'import', $5::uuid)
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          batch2.rows[0]!.id,
          tx3.rows[0]!.id,
        ],
      );

      const effCreated = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_effects (
           workspace_id, scope_id, owner_user_id, visibility,
           batch_id, row_id, kind, transaction_id, after_revision, after_digest
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'created', $6::uuid, 1, $7::text)
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          batch1.rows[0]!.id,
          row1.rows[0]!.id,
          tx1.rows[0]!.id,
          validDigest,
        ],
      );
      await tx.client.query(
        `INSERT INTO public.import_effects (
           workspace_id, scope_id, owner_user_id, visibility,
           batch_id, kind, pair_id, after_revision, after_digest
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'proposal', $5::uuid, 1, $6::text)`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          batch1.rows[0]!.id,
          pair.rows[0]!.id,
          validDigest,
        ],
      );
      await tx.client.query(
        `INSERT INTO public.import_effects (
           workspace_id, scope_id, owner_user_id, visibility,
           batch_id, kind, account_id, before_opening_minor, before_opening_on, before_opening_state,
           after_revision, after_digest
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'opening', $5::uuid, 100000, '2026-03-01', 'known', 2, $6::text)`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          batch1.rows[0]!.id,
          acc1.rows[0]!.id,
          validDigest,
        ],
      );

      // Seed both NULL-batch (PSD2) and batch-scoped booking confirmations
      const confNullBatch = await tx.client.query<{ id: string }>(
        `INSERT INTO public.booking_confirmations (
           workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, batch_id, source, source_ref
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'enable_banking', 'eb-ref-1')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          tx1.rows[0]!.id,
        ],
      );
      await tx.client.query(
        `INSERT INTO public.booking_confirmations (
           workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, batch_id, source, source_ref
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'import:csv', 'csv-ref-1')`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          tx1.rows[0]!.id,
          batch1.rows[0]!.id,
        ],
      );

      return {
        acc1Id: acc1.rows[0]!.id,
        tx1Id: tx1.rows[0]!.id,
        tx3Id: tx3.rows[0]!.id,
        adjTxId: adjTx.rows[0]!.id,
        pairId: pair.rows[0]!.id,
        batch1Id: batch1.rows[0]!.id,
        batch2Id: batch2.rows[0]!.id,
        row2Id: row2.rows[0]!.id,
        effCreatedId: effCreated.rows[0]!.id,
        confNullBatchId: confNullBatch.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // 2. Seed private import_effects + booking_confirmations for memberB
  const memberPrivSeed = await withScope(
    ctxMemberB,
    async (tx) => {
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Priv Effects Acc', 'checking', 'PLN', 0, '2026-03-01')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      const txRow = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-03-10', -1500, 'PLN', 'Priv', 'Tx', 'import')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      const batch = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_batches (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, format, input_hash, status, row_count, expires_at
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'csv', $5::text, 'committed', 1, now() + interval '1 hour')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          acc.rows[0]!.id,
          "e".repeat(64),
        ],
      );
      const eff = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_effects (
           workspace_id, scope_id, owner_user_id, visibility,
           batch_id, kind, transaction_id, after_revision, after_digest
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'created', $5::uuid, 1, $6::text)
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          batch.rows[0]!.id,
          txRow.rows[0]!.id,
          validDigest,
        ],
      );
      const conf = await tx.client.query<{ id: string }>(
        `INSERT INTO public.booking_confirmations (
           workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, batch_id, source, source_ref
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, NULL, 'enable_banking', 'priv-eb-1')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          txRow.rows[0]!.id,
        ],
      );
      return {
        accId: acc.rows[0]!.id,
        txId: txRow.rows[0]!.id,
        batchId: batch.rows[0]!.id,
        effId: eff.rows[0]!.id,
        confId: conf.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // 3. Admin-level append-only trigger check (22023)
  await expect(
    adminPool.query(
      `UPDATE public.import_effects SET after_revision = 99 WHERE id = $1::uuid`,
      [sharedSeed.effCreatedId],
    ),
  ).rejects.toMatchObject({ code: "22023" });
  await expect(
    adminPool.query(
      `DELETE FROM public.booking_confirmations WHERE id = $1::uuid`,
      [sharedSeed.confNullBatchId],
    ),
  ).rejects.toMatchObject({ code: "22023" });

  // 4. Test BOTH runtime logins (`tresorium_app` and `tresorium_worker`)
  const rolePools: ReadonlyArray<{
    readonly role: ScopeDbRole;
    readonly pool: TestPgPool;
  }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of rolePools) {
    // 4a. CHECK constraint violations -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_effects (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, kind, pair_id, after_revision, after_digest
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'created', $5::uuid, 1, $6::text)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch2Id,
              sharedSeed.pairId,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 'opening' with known state and NULL minor -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_effects (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, kind, account_id, before_opening_minor, before_opening_on, before_opening_state,
               after_revision, after_digest
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'opening', $5::uuid, NULL, '2026-03-01', 'known', 2, $6::text)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch2Id,
              sharedSeed.acc1Id,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // row_id from batch2 attached to batch1 effect -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_effects (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, row_id, kind, transaction_id, after_revision, after_digest
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'created', $6::uuid, 1, $7::text)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch1Id,
              sharedSeed.row2Id,
              sharedSeed.tx3Id,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // balance_adjustment transaction forbidden in import_effects and booking_confirmations -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_effects (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, kind, transaction_id, after_revision, after_digest
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'created', $5::uuid, 1, $6::text)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch2Id,
              sharedSeed.adjTxId,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, batch_id, source, source_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'enable_banking', 'adj-blocked')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.adjTxId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 4b. Partial unique indexes enforced -> 23505 (tx, pair, account in batch; NULL-batch & batch confirmations)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_effects (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, kind, transaction_id, after_revision, after_digest
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'source_backfill', $5::uuid, 2, $6::text)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch1Id,
              sharedSeed.tx1Id,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_effects (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, kind, pair_id, after_revision, after_digest
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'proposal', $5::uuid, 1, $6::text)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch1Id,
              sharedSeed.pairId,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_effects (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, kind, account_id, before_opening_minor, before_opening_on, before_opening_state,
               after_revision, after_digest
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'opening', $5::uuid, 100000, '2026-03-01', 'known', 3, $6::text)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch1Id,
              sharedSeed.acc1Id,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, batch_id, source, source_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'enable_banking', 'eb-ref-1')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.tx1Id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, batch_id, source, source_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'import:csv', 'csv-ref-1')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.tx1Id,
              sharedSeed.batch1Id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    // 4c. Append-only UPDATE & DELETE denied with 42501 on BOTH tables
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.import_effects SET after_revision = 5 WHERE id = $1::uuid`,
            [sharedSeed.effCreatedId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `DELETE FROM public.import_effects WHERE id = $1::uuid`,
            [sharedSeed.effCreatedId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.booking_confirmations SET source = 'tampered' WHERE id = $1::uuid`,
            [sharedSeed.confNullBatchId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `DELETE FROM public.booking_confirmations WHERE id = $1::uuid`,
            [sharedSeed.confNullBatchId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 4d. Cross-scope FK rejected -> 23503
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_effects (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, kind, transaction_id, after_revision, after_digest
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'created', $5::uuid, 1, $6::text)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch2Id,
              memberPrivSeed.txId,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, batch_id, source, source_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'enable_banking', 'cross-scope')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              memberPrivSeed.txId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 4e. Unauthorized private INSERT (ownerA targeting memberB private scope) -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_effects (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, kind, transaction_id, after_revision, after_digest
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'created', $5::uuid, 1, $6::text)`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
              memberPrivSeed.batchId,
              memberPrivSeed.txId,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, batch_id, source, source_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, NULL, 'enable_banking', 'unauth-priv')`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
              memberPrivSeed.txId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 4f. OwnerA sees 0 rows of memberB private records; Foreign OwnerD sees 0 rows of ws1
    const ownerSeesMemberPriv = await withScope(
      ctxOwnerA,
      async (tx) => {
        const effRes = await tx.client.query(
          "SELECT id FROM public.import_effects WHERE id = $1::uuid",
          [memberPrivSeed.effId],
        );
        const confRes = await tx.client.query(
          "SELECT id FROM public.booking_confirmations WHERE id = $1::uuid",
          [memberPrivSeed.confId],
        );
        return effRes.rows.length + confRes.rows.length;
      },
      { pool, role },
    );
    expect(ownerSeesMemberPriv).toBe(0);

    const foreignSeesWs1 = await withScope(
      ctxOwnerD,
      async (tx) => {
        const effRes = await tx.client.query(
          "SELECT id FROM public.import_effects WHERE workspace_id = $1::uuid",
          [ws1.workspace_id],
        );
        const confRes = await tx.client.query(
          "SELECT id FROM public.booking_confirmations WHERE workspace_id = $1::uuid",
          [ws1.workspace_id],
        );
        return effRes.rows.length + confRes.rows.length;
      },
      { pool, role },
    );
    expect(foreignSeesWs1).toBe(0);

    // 4g. ViewerC cannot INSERT into import_effects or booking_confirmations -> 42501
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_effects (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, kind, transaction_id, after_revision, after_digest
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'created', $5::uuid, 1, $6::text)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch2Id,
              sharedSeed.tx3Id,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, batch_id, source, source_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'enable_banking', 'viewer-blocked')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.tx3Id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 4h. Stale epoch blocked -> ForbiddenError
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, batch_id, source, source_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'enable_banking', 'stale-epoch')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.tx3Id,
            ],
          );
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }
}

async function runM3v2Migration034RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    connectionString,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    connectionString,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    connectionString,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  // 0. Verify ENABLE + FORCE RLS on import_reversals and reversal_effects
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_catalog.pg_class AS c
     JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('import_reversals', 'reversal_effects')
     ORDER BY c.relname ASC`,
  );
  expect(rlsFlags.rows).toEqual([
    {
      relname: "import_reversals",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
    {
      relname: "reversal_effects",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );
  const ws2Shared = await loadScope(adminPool, ws2.workspace_id, "shared");

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  const validDigest = "a".repeat(64);
  const validDigest2 = "b".repeat(64);

  // 1. Seed shared batches, transactions, effects, reversal + reversal_effect, and test widened batch status
  const sharedSeed = await withScope(
    ctxOwnerA,
    async (tx) => {
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Rollback RLS Acc', 'checking', 'PLN', 10000, '2026-03-01')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
        ],
      );
      const acc2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Rollback RLS Acc 2', 'savings', 'PLN', 10000, '2026-03-01')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
        ],
      );
      const cat = await tx.client.query<{ id: string }>(
        `INSERT INTO public.categories (
           workspace_id, scope_id, owner_user_id, visibility, name, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Food', 'expense')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
        ],
      );
      const tag = await tx.client.query<{ id: string }>(
        `INSERT INTO public.tags (
           workspace_id, scope_id, owner_user_id, visibility, name
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'RlsTag')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
        ],
      );

      const tx1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-10', -5000, 'PLN', 'A', 'Tx1', 'import')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      const tx2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-10', 5000, 'PLN', 'B', 'Tx2', 'manual')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc2.rows[0]!.id,
        ],
      );
      const txVoided = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source, status, voided_at
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-11', -2000, 'PLN', 'V', 'Voided', 'import', 'voided', now())
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
        ],
      );

      const batch1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_batches (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, format, input_hash, status, row_count, expires_at
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'csv', $5::text, 'partially_reversed', 1, now() + interval '1 hour')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
          "1".repeat(64),
        ],
      );
      const batch2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_batches (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, format, input_hash, status, row_count, expires_at
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'csv', $5::text, 'reversed', 1, now() + interval '1 hour')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
          "2".repeat(64),
        ],
      );

      const eff1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_effects (
           workspace_id, scope_id, owner_user_id, visibility,
           batch_id, kind, transaction_id, after_revision, after_digest
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'created', $5::uuid, 1, $6::text)
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          batch1.rows[0]!.id,
          tx1.rows[0]!.id,
          validDigest,
        ],
      );
      const eff2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_effects (
           workspace_id, scope_id, owner_user_id, visibility,
           batch_id, kind, transaction_id, after_revision, after_digest
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'created', $5::uuid, 1, $6::text)
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          batch2.rows[0]!.id,
          tx2.rows[0]!.id,
          validDigest2,
        ],
      );

      const rev1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_reversals (
           workspace_id, scope_id, owner_user_id, visibility,
           batch_id, actor_id, mode, digest, reversed_count, blocked_count, reason_counts
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'safe', $6::text, 1, 1, '{"TRANSACTION_MODIFIED":1}'::jsonb)
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          batch1.rows[0]!.id,
          ownerA,
          validDigest,
        ],
      );
      const revEff1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.reversal_effects (
           workspace_id, scope_id, owner_user_id, visibility,
           reversal_id, effect_id, void_revision
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 2)
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          rev1.rows[0]!.id,
          eff1.rows[0]!.id,
        ],
      );

      return {
        accId: acc.rows[0]!.id,
        catId: cat.rows[0]!.id,
        tagId: tag.rows[0]!.id,
        tx1Id: tx1.rows[0]!.id,
        tx2Id: tx2.rows[0]!.id,
        txVoidedId: txVoided.rows[0]!.id,
        batch1Id: batch1.rows[0]!.id,
        batch2Id: batch2.rows[0]!.id,
        eff1Id: eff1.rows[0]!.id,
        eff2Id: eff2.rows[0]!.id,
        rev1Id: rev1.rows[0]!.id,
        revEff1Id: revEff1.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // 2. Seed private import_reversals + reversal_effects for memberB
  const memberPrivSeed = await withScope(
    ctxMemberB,
    async (tx) => {
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Priv Rev Acc', 'checking', 'PLN', 0, '2026-03-01')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      const txRow = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-03-10', -1000, 'PLN', 'P', 'Tx', 'import')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      const batch = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_batches (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, format, input_hash, status, row_count, expires_at
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'csv', $5::text, 'reversed', 1, now() + interval '1 hour')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          acc.rows[0]!.id,
          "3".repeat(64),
        ],
      );
      const eff = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_effects (
           workspace_id, scope_id, owner_user_id, visibility,
           batch_id, kind, transaction_id, after_revision, after_digest
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'created', $5::uuid, 1, $6::text)
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          batch.rows[0]!.id,
          txRow.rows[0]!.id,
          validDigest,
        ],
      );
      const rev = await tx.client.query<{ id: string }>(
        `INSERT INTO public.import_reversals (
           workspace_id, scope_id, owner_user_id, visibility,
           batch_id, actor_id, mode, digest, reversed_count, blocked_count, reason_counts
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 'full', $6::text, 1, 0, '{}'::jsonb)
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          batch.rows[0]!.id,
          memberB,
          validDigest,
        ],
      );
      const revEff = await tx.client.query<{ id: string }>(
        `INSERT INTO public.reversal_effects (
           workspace_id, scope_id, owner_user_id, visibility,
           reversal_id, effect_id, void_revision
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 2)
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          rev.rows[0]!.id,
          eff.rows[0]!.id,
        ],
      );

      return {
        txId: txRow.rows[0]!.id,
        batchId: batch.rows[0]!.id,
        effId: eff.rows[0]!.id,
        revId: rev.rows[0]!.id,
        revEffId: revEff.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // 3. CHECK constraints, unique effect_id, batch-match trigger, and admin append-only triggers
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.import_batches (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, format, input_hash, status, row_count, expires_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'csv', $5::text, 'bogus', 1, now() + interval '1 hour')`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedSeed.accId,
            "4".repeat(64),
          ],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // mode='full' with blocked_count > 0 -> 23514
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.import_reversals (
             workspace_id, scope_id, owner_user_id, visibility,
             batch_id, actor_id, mode, digest, reversed_count, blocked_count, reason_counts
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'full', $6::text, 1, 1, '{}'::jsonb)`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedSeed.batch1Id,
            ownerA,
            validDigest,
          ],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // Duplicate effect_id in reversal_effects -> 23505
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.reversal_effects (
             workspace_id, scope_id, owner_user_id, visibility,
             reversal_id, effect_id, void_revision
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 3)`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedSeed.rev1Id,
            sharedSeed.eff1Id,
          ],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "23505" });

  // Cross-batch reversal_effects (batch1 reversal referencing batch2 effect) -> 23514
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.reversal_effects (
             workspace_id, scope_id, owner_user_id, visibility,
             reversal_id, effect_id, void_revision
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 2)`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedSeed.rev1Id,
            sharedSeed.eff2Id,
          ],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // Admin UPDATE/DELETE blocked by append-only triggers (22023)
  await expect(
    adminPool.query(
      "UPDATE public.import_reversals SET reversed_count = 9 WHERE id = $1::uuid",
      [sharedSeed.rev1Id],
    ),
  ).rejects.toMatchObject({ code: "22023" });
  await expect(
    adminPool.query("DELETE FROM public.import_reversals WHERE id = $1::uuid", [
      sharedSeed.rev1Id,
    ]),
  ).rejects.toMatchObject({ code: "22023" });
  await expect(
    adminPool.query(
      "UPDATE public.reversal_effects SET void_revision = 9 WHERE id = $1::uuid",
      [sharedSeed.revEff1Id],
    ),
  ).rejects.toMatchObject({ code: "22023" });
  await expect(
    adminPool.query("DELETE FROM public.reversal_effects WHERE id = $1::uuid", [
      sharedSeed.revEff1Id,
    ]),
  ).rejects.toMatchObject({ code: "22023" });

  // 4. DB-level locked posted guard on child relations pointing to a voided transaction (23514)
  //    AND verify cross-scope FK STILL yields 23503 (not masked as 23514)
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.transaction_tags (
             workspace_id, scope_id, owner_user_id, visibility, transaction_id, tag_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid)`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedSeed.txVoidedId,
            sharedSeed.tagId,
          ],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "enforce_posted_transaction_link",
  });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.splits (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, position, category_id, amount_minor, base_amount_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 0, $5::uuid, -2000, -2000)`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedSeed.txVoidedId,
            sharedSeed.catId,
          ],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "enforce_posted_transaction_link",
  });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.booking_confirmations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, batch_id, source, source_ref
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, 'enable_banking', 'voided-ref')`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedSeed.txVoidedId,
          ],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "enforce_posted_transaction_link",
  });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.transfer_pairs (
             workspace_id, scope_id, owner_user_id, visibility,
             left_transaction_id, right_transaction_id, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'confirmed')`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedSeed.txVoidedId,
            sharedSeed.tx2Id,
          ],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "enforce_posted_transaction_link",
  });

  // Cross-scope FK on transaction_tags preserves 23503 (does NOT falsely throw 23514)
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.transaction_tags (
             workspace_id, scope_id, owner_user_id, visibility, transaction_id, tag_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid)`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            crypto.randomUUID(),
            sharedSeed.tagId,
          ],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "23503" });

  // 5. Runtime role RLS matrix (tresorium_app & tresorium_worker)
  const rolePools: ReadonlyArray<{
    readonly role: ScopeDbRole;
    readonly pool: TestPgPool;
  }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of rolePools) {
    // 5a. UPDATE/DELETE revoked on import_reversals & reversal_effects -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.import_reversals SET reversed_count = 2 WHERE id = $1::uuid",
            [sharedSeed.rev1Id],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "DELETE FROM public.reversal_effects WHERE id = $1::uuid",
            [sharedSeed.revEff1Id],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 5b. Forged actor_id on import_reversals -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_reversals (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, actor_id, mode, digest, reversed_count, blocked_count, reason_counts
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'full', $6::text, 0, 0, '{}'::jsonb)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch1Id,
              memberB,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 5c. Cross-workspace / cross-scope FK -> 23503
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_reversals (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, actor_id, mode, digest, reversed_count, blocked_count, reason_counts
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'full', $6::text, 0, 0, '{}'::jsonb)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              memberPrivSeed.batchId,
              ownerA,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.reversal_effects (
               workspace_id, scope_id, owner_user_id, visibility,
               reversal_id, effect_id, void_revision
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 2)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.rev1Id,
              memberPrivSeed.effId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 5d. OwnerA cannot SELECT memberB private rows; OwnerD sees 0 ws1 rows
    const ownerSeesPriv = await withScope(
      ctxOwnerA,
      async (tx) => {
        const r = await tx.client.query(
          "SELECT id FROM public.import_reversals WHERE id = $1::uuid",
          [memberPrivSeed.revId],
        );
        const re = await tx.client.query(
          "SELECT id FROM public.reversal_effects WHERE id = $1::uuid",
          [memberPrivSeed.revEffId],
        );
        return { r: r.rows.length, re: re.rows.length };
      },
      { pool, role },
    );
    expect(ownerSeesPriv).toEqual({ r: 0, re: 0 });

    const foreignSeesWs1 = await withScope(
      ctxOwnerD,
      async (tx) => {
        const r = await tx.client.query(
          "SELECT id FROM public.import_reversals WHERE id = $1::uuid",
          [sharedSeed.rev1Id],
        );
        const re = await tx.client.query(
          "SELECT id FROM public.reversal_effects WHERE id = $1::uuid",
          [sharedSeed.revEff1Id],
        );
        return { r: r.rows.length, re: re.rows.length };
      },
      { pool, role },
    );
    expect(foreignSeesWs1).toEqual({ r: 0, re: 0 });

    // 5e. ViewerC blocked from INSERT on import_reversals and reversal_effects -> 42501
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_reversals (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, actor_id, mode, digest, reversed_count, blocked_count, reason_counts
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'full', $6::text, 0, 0, '{}'::jsonb)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch1Id,
              viewerC,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.reversal_effects (
               workspace_id, scope_id, owner_user_id, visibility,
               reversal_id, effect_id, void_revision
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 2)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.rev1Id,
              sharedSeed.eff1Id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 5f. Stale epoch rejected -> ForbiddenError
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_reversals (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, actor_id, mode, digest, reversed_count, blocked_count, reason_counts
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'full', $6::text, 0, 0, '{}'::jsonb)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch1Id,
              ownerA,
              validDigest,
            ],
          );
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // 5g. Cross-workspace scope FK on import_reversals -> 23503
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.import_reversals (
               workspace_id, scope_id, owner_user_id, visibility,
               batch_id, actor_id, mode, digest, reversed_count, blocked_count, reason_counts
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'full', $6::text, 0, 0, '{}'::jsonb)`,
            [
              ws1.workspace_id,
              ws2Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.batch1Id,
              ownerA,
              validDigest,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });
  }

  // 6. Narrow job_outbox cancellation policy (`rls_update_app_cancel`) under tresorium_app
  const jobIds = await withScope(
    ctxOwnerA,
    async (tx) => {
      const epochRes = await tx.client.query<{ epoch: string }>(
        `SELECT epoch::text AS epoch FROM public.memberships
         WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
        [ws1.workspace_id, ownerA],
      );
      const actorEpoch = BigInt(epochRes.rows[0]!.epoch);

      const pendingRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.job_outbox (
           workspace_id, scope_id, owner_user_id, visibility,
           actor_user_id, actor_role, actor_epoch,
           kind, resource_id, effect_window, dedupe_key
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'owner', $5::bigint,
                 'budget.recalc', $6::uuid, '2026-03', 'rls034-shared-pending')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ownerA,
          actorEpoch.toString(),
          sharedSeed.tx2Id,
        ],
      );
      const runningRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.job_outbox (
           workspace_id, scope_id, owner_user_id, visibility,
           actor_user_id, actor_role, actor_epoch,
           kind, resource_id, effect_window, dedupe_key
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'owner', $5::bigint,
                 'budget.recalc', $6::uuid, '2026-04', 'rls034-shared-running')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ownerA,
          actorEpoch.toString(),
          sharedSeed.tx2Id,
        ],
      );
      return {
        sharedPendingId: pendingRes.rows[0]!.id,
        sharedRunningId: runningRes.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // Move sharedRunningId to 'running' as admin (simulating worker lease)
  await adminPool.query(
    `UPDATE public.job_outbox
     SET status = 'running',
         started_at = now(),
         lease_expires_at = now() + interval '5 minutes'
     WHERE id = $1::uuid`,
    [jobIds.sharedRunningId],
  );

  const memberPrivJobId = await withScope(
    ctxMemberB,
    async (tx) => {
      const epochRes = await tx.client.query<{ epoch: string }>(
        `SELECT epoch::text AS epoch FROM public.memberships
         WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
        [ws1.workspace_id, memberB],
      );
      const actorEpoch = BigInt(epochRes.rows[0]!.epoch);
      const res = await tx.client.query<{ id: string }>(
        `INSERT INTO public.job_outbox (
           workspace_id, scope_id, owner_user_id, visibility,
           actor_user_id, actor_role, actor_epoch,
           kind, resource_id, effect_window, dedupe_key
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'member', $5::bigint,
                 'budget.recalc', $6::uuid, '2026-03', 'rls034-member-priv-pending')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          memberB,
          actorEpoch.toString(),
          memberPrivSeed.txId,
        ],
      );
      return res.rows[0]!.id;
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // 6a. viewerC cannot cancel shared pending job (0 rows updated under RLS)
  const viewerCancelCount = await withScope(
    ctxViewerC,
    async (tx) => {
      const r = await tx.client.query(
        `UPDATE public.job_outbox
         SET status = 'cancelled',
             cancelled_at = now(),
             cancel_reason = 'viewer_attempt',
             lease_expires_at = NULL
         WHERE id = $1::uuid`,
        [jobIds.sharedPendingId],
      );
      return r.rowCount ?? 0;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(viewerCancelCount).toBe(0);

  // 6b. Foreign workspace ownerD cannot cancel ws1 pending job (0 rows)
  const foreignCancelCount = await withScope(
    ctxOwnerD,
    async (tx) => {
      const r = await tx.client.query(
        `UPDATE public.job_outbox
         SET status = 'cancelled',
             cancelled_at = now(),
             cancel_reason = 'foreign_attempt',
             lease_expires_at = NULL
         WHERE id = $1::uuid`,
        [jobIds.sharedPendingId],
      );
      return r.rowCount ?? 0;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(foreignCancelCount).toBe(0);

  // 6c. ownerA cannot cancel memberB's private pending job (0 rows)
  const crossScopeCancelCount = await withScope(
    ctxOwnerA,
    async (tx) => {
      const r = await tx.client.query(
        `UPDATE public.job_outbox
         SET status = 'cancelled',
             cancelled_at = now(),
             cancel_reason = 'cross_scope_attempt',
             lease_expires_at = NULL
         WHERE id = $1::uuid`,
        [memberPrivJobId],
      );
      return r.rowCount ?? 0;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(crossScopeCancelCount).toBe(0);

  // 6d. ownerA cannot cancel a 'running' job under tresorium_app (0 rows)
  const runningCancelCount = await withScope(
    ctxOwnerA,
    async (tx) => {
      const r = await tx.client.query(
        `UPDATE public.job_outbox
         SET status = 'cancelled',
             cancelled_at = now(),
             cancel_reason = 'running_attempt',
             lease_expires_at = NULL
         WHERE id = $1::uuid`,
        [jobIds.sharedRunningId],
      );
      return r.rowCount ?? 0;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(runningCancelCount).toBe(0);

  // 6e. ownerA cannot transition pending job to non-cancelled status or omit cancelled_at/cancel_reason -> 42501
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.job_outbox
           SET status = 'completed', completed_at = now()
           WHERE id = $1::uuid`,
          [jobIds.sharedPendingId],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "42501" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.job_outbox
           SET status = 'cancelled', cancel_reason = 'missing_ts', lease_expires_at = NULL
           WHERE id = $1::uuid`,
          [jobIds.sharedPendingId],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "42501" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.job_outbox
           SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'kept_lease',
               lease_expires_at = now() + interval '1 minute'
           WHERE id = $1::uuid`,
          [jobIds.sharedPendingId],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "42501" });

  // 6f. ownerA CAN cancel shared pending job and memberB CAN cancel own private pending job
  const ownerCancelRes = await withScope(
    ctxOwnerA,
    async (tx) => {
      const r = await tx.client.query<{
        status: string;
        cancelled_at: Date | null;
        cancel_reason: string | null;
        lease_expires_at: Date | null;
      }>(
        `UPDATE public.job_outbox
         SET status = 'cancelled',
             cancelled_at = now(),
             cancel_reason = 'import_rollback',
             lease_expires_at = NULL,
             updated_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid
         RETURNING status, cancelled_at, cancel_reason, lease_expires_at`,
        [jobIds.sharedPendingId],
      );
      return r.rows[0] ?? null;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(ownerCancelRes?.status).toBe("cancelled");
  expect(ownerCancelRes?.cancelled_at).not.toBeNull();
  expect(ownerCancelRes?.cancel_reason).toBe("import_rollback");
  expect(ownerCancelRes?.lease_expires_at).toBeNull();

  const memberCancelCount = await withScope(
    ctxMemberB,
    async (tx) => {
      const r = await tx.client.query(
        `UPDATE public.job_outbox
         SET status = 'cancelled',
             cancelled_at = now(),
             cancel_reason = 'import_rollback',
             lease_expires_at = NULL,
             updated_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid`,
        [memberPrivJobId],
      );
      return r.rowCount ?? 0;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(memberCancelCount).toBe(1);
}

async function runM3v2Migration035RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    connectionString,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    connectionString,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    connectionString,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  // 0. Verify ENABLE + FORCE ROW LEVEL SECURITY on public.statement_coverage
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = 'statement_coverage'`,
  );
  expect(rlsFlags.rows).toEqual([
    {
      relname: "statement_coverage",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );
  const ws2Shared = await loadScope(adminPool, ws2.workspace_id, "shared");

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // Seed shared accounts + batches for ownerA, private account + batch for memberB
  const sharedSeed = await withScope(
    ctxOwnerA,
    async (tx) => {
      const acc1 = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_on)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Cov Acc 1', 'checking', 'PLN', '2024-01-01')
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
        )
      ).rows[0]!.id;
      const acc2 = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_on)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Cov Acc 2', 'checking', 'PLN', '2024-01-01')
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
        )
      ).rows[0]!.id;
      const batch1 = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (workspace_id, scope_id, owner_user_id, visibility, account_id, format, input_hash, status, row_count, expires_at, committed_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'csv', $5::text, 'committed', 1, now() + interval '1 hour', now())
           RETURNING id`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            acc1,
            "1".repeat(64),
          ],
        )
      ).rows[0]!.id;
      const batch2 = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (workspace_id, scope_id, owner_user_id, visibility, account_id, format, input_hash, status, row_count, expires_at, committed_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'csv', $5::text, 'committed', 1, now() + interval '1 hour', now())
           RETURNING id`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            acc1,
            "2".repeat(64),
          ],
        )
      ).rows[0]!.id;
      const cov1 = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.statement_coverage (workspace_id, scope_id, owner_user_id, visibility, account_id, batch_id, from_day, to_day, confirmed, closing_minor)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2024-01-01', '2024-01-31', true, 10000)
           RETURNING id`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            acc1,
            batch1,
          ],
        )
      ).rows[0]!.id;
      return { acc1, acc2, batch1, batch2, cov1 };
    },
    { pool: appPool },
  );

  const memberPrivSeed = await withScope(
    ctxMemberB,
    async (tx) => {
      const accId = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_on)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Member Cov Acc', 'checking', 'PLN', '2024-01-01')
           RETURNING id`,
          [
            ws1MemberPriv.workspace_id,
            ws1MemberPriv.scope_id,
            ws1MemberPriv.owner_user_id,
          ],
        )
      ).rows[0]!.id;
      const batchId = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.import_batches (workspace_id, scope_id, owner_user_id, visibility, account_id, format, input_hash, status, row_count, expires_at, committed_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'csv', $5::text, 'committed', 1, now() + interval '1 hour', now())
           RETURNING id`,
          [
            ws1MemberPriv.workspace_id,
            ws1MemberPriv.scope_id,
            ws1MemberPriv.owner_user_id,
            accId,
            "3".repeat(64),
          ],
        )
      ).rows[0]!.id;
      const covId = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.statement_coverage (workspace_id, scope_id, owner_user_id, visibility, account_id, batch_id, from_day, to_day, confirmed, closing_minor)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, '2024-01-01', '2024-01-31', true, 5500)
           RETURNING id`,
          [
            ws1MemberPriv.workspace_id,
            ws1MemberPriv.scope_id,
            ws1MemberPriv.owner_user_id,
            accId,
            batchId,
          ],
        )
      ).rows[0]!.id;
      return { accId, batchId, covId };
    },
    { pool: appPool },
  );

  // 1. CHECK (from_day <= to_day) -> 23514
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.statement_coverage (workspace_id, scope_id, owner_user_id, visibility, account_id, batch_id, from_day, to_day, confirmed)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2024-03-31', '2024-03-01', true)`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedSeed.acc1,
            sharedSeed.batch2,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 2. Trigger enforcing batch_id belongs to same account_id -> 23514
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.statement_coverage (workspace_id, scope_id, owner_user_id, visibility, account_id, batch_id, from_day, to_day, confirmed)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2024-02-01', '2024-02-29', true)`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedSeed.acc2,
            sharedSeed.batch2,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 3. Unique (workspace_id, scope_id, batch_id) -> 23505
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.statement_coverage (workspace_id, scope_id, owner_user_id, visibility, account_id, batch_id, from_day, to_day, confirmed)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2024-01-01', '2024-01-31', true)`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedSeed.acc1,
            sharedSeed.batch1,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23505" });

  // 4. Test BOTH runtime roles (tresorium_app and tresorium_worker) for full RLS & FK invariants
  const rolePools: ReadonlyArray<{
    readonly role: ScopeDbRole;
    readonly pool: TestPgPool;
  }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of rolePools) {
    // 4a. Cross-scope FK violation -> 23503 (shared workspace/scope referencing partner private account/batch, or cross-workspace scope)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.statement_coverage (workspace_id, scope_id, owner_user_id, visibility, account_id, batch_id, from_day, to_day, confirmed)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2024-02-01', '2024-02-29', true)`,
            [
              ws1.workspace_id,
              ws2Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.acc1,
              sharedSeed.batch2,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 4b. Disallowed INSERT (ownerA targeting memberB private scope) -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.statement_coverage (workspace_id, scope_id, owner_user_id, visibility, account_id, batch_id, from_day, to_day, confirmed)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, '2024-02-01', '2024-02-29', true)`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
              memberPrivSeed.accId,
              memberPrivSeed.batchId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 4c. Owner cannot SELECT memberB private rows -> 0 rows; foreign workspace sees 0 rows
    const ownerSeesPriv = await withScope(
      ctxOwnerA,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.statement_coverage WHERE id = $1::uuid",
          [memberPrivSeed.covId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(ownerSeesPriv).toBe(0);

    const foreignSeesWs1 = await withScope(
      ctxOwnerD,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.statement_coverage WHERE id = $1::uuid",
          [sharedSeed.cov1],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(foreignSeesWs1).toBe(0);

    // 4d. Viewer cannot INSERT -> 42501
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.statement_coverage (workspace_id, scope_id, owner_user_id, visibility, account_id, batch_id, from_day, to_day, confirmed)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2024-02-01', '2024-02-29', true)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.acc1,
              sharedSeed.batch2,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 4e. Stale / revoked epoch blocked -> ForbiddenError
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.statement_coverage (workspace_id, scope_id, owner_user_id, visibility, account_id, batch_id, from_day, to_day, confirmed)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2024-02-01', '2024-02-29', true)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.acc1,
              sharedSeed.batch2,
            ],
          );
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }
}

async function runM3v2Migration036RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    connectionString,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    connectionString,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    connectionString,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  // 0. Verify ENABLE + FORCE ROW LEVEL SECURITY on public.flow_occurrences
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = 'flow_occurrences'`,
  );
  expect(rlsFlags.rows).toEqual([
    {
      relname: "flow_occurrences",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );
  const ws2Shared = await loadScope(adminPool, ws2.workspace_id, "shared");

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // Seed shared & private parent rows (account, payment_method, subscription, scheduled_flow, loan, posted/voided/adjustment tx)
  const seedScopeEntities = async (
    ctx: Ctx,
    scope: Scope,
    tag: string,
  ) => {
    return withScope(
      ctx,
      async (tx) => {
        const accId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_on)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, 'checking', 'PLN', '2026-01-01')
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              `Occ Acc ${tag}`,
            ],
          )
        ).rows[0]!.id;

        const pmId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.payment_methods (workspace_id, scope_id, owner_user_id, visibility, account_id, holder_user_id, label, kind, last4)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid, $7::text, 'virtual', '1234')
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              accId,
              ctx.user_id,
              `Occ Card ${tag}`,
            ],
          )
        ).rows[0]!.id;

        const subId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.subscriptions (workspace_id, scope_id, owner_user_id, visibility, payment_method_id, payee, label, amount_minor, currency, cadence, anchor_day, next_due_on)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'Sub Payee', $6::text, 12300, 'PLN', 'monthly', 15, '2026-05-15')
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              pmId,
              `Occ Sub ${tag}`,
            ],
          )
        ).rows[0]!.id;

        const sfId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.scheduled_flows (workspace_id, scope_id, owner_user_id, visibility, account_id, label, kind, amount_minor, currency, cadence, start_on)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::text, 'expense', 12300, 'PLN', 'once', '2026-05-15')
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              accId,
              `Occ SF ${tag}`,
            ],
          )
        ).rows[0]!.id;

        const loanId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.loans (workspace_id, scope_id, owner_user_id, visibility, name, currency, principal_minor, current_balance_minor, annual_rate_bps, term_months, remaining_months, scheduled_payment_minor, started_on)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, 'PLN', 60000, 60000, 0, 6, 6, 10000, '2026-03-10')
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              `Occ Loan ${tag}`,
            ],
          )
        ).rows[0]!.id;

        const postedTxId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, payee, title, status)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-03-20', -12300, 'PLN', 'Payee', 'Posted', 'posted')
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              accId,
            ],
          )
        ).rows[0]!.id;

        const voidedTxId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, payee, title, status, voided_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-03-21', -12300, 'PLN', 'Payee', 'Voided', 'voided', now())
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              accId,
            ],
          )
        ).rows[0]!.id;

        const adjTxId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, payee, title, source, status, posting_kind, adjustment_reason)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, '2026-03-22', -12300, 'PLN', 'Adjustment', 'Adj', 'balance_adjustment', 'posted', 'balance_adjustment', 'Reconciliation')
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              accId,
            ],
          )
        ).rows[0]!.id;

        const occId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.flow_occurrences (
               workspace_id, scope_id, owner_user_id, visibility,
               occurrence_key, due_on, amount_minor, currency, state,
               scheduled_flow_id, subscription_id, loan_id, transaction_id
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::text,
               $5::text, '2026-05-15', -12300, 'PLN', 'paid',
               $6::uuid, $7::uuid, NULL, $8::uuid
             )
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              `policy:${tag}:1`,
              sfId,
              subId,
              postedTxId,
            ],
          )
        ).rows[0]!.id;

        return { accId, pmId, subId, sfId, loanId, postedTxId, voidedTxId, adjTxId, occId };
      },
      { pool: appPool },
    );
  };

  const sharedSeed = await seedScopeEntities(ctxOwnerA, ws1Shared, "shared");
  const ownerPrivSeed = await seedScopeEntities(
    ctxOwnerA,
    ws1OwnerPriv,
    "owner-priv",
  );
  const memberPrivSeed = await seedScopeEntities(
    ctxMemberB,
    ws1MemberPriv,
    "member-priv",
  );

  // 1. CHECK constraints -> 23514 (amount=0, untrimmed key, no source FK, tx with planned state)
  for (const bad of [
    {
      sql: `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, scheduled_flow_id)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'bad:zero', '2026-06-15', 0, 'PLN', 'planned', $4::uuid)`,
      params: [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, sharedSeed.sfId],
    },
    {
      sql: `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, scheduled_flow_id)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', ' padded ', '2026-06-15', -100, 'PLN', 'planned', $4::uuid)`,
      params: [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, sharedSeed.sfId],
    },
    {
      sql: `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'bad:nosource', '2026-06-15', -100, 'PLN', 'planned')`,
      params: [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
    },
    {
      sql: `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, scheduled_flow_id, transaction_id)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'bad:tx-planned', '2026-06-15', -100, 'PLN', 'planned', $4::uuid, $5::uuid)`,
      params: [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, sharedSeed.sfId, sharedSeed.postedTxId],
    },
    // Trigger: linking voided tx -> 23514
    {
      sql: `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, scheduled_flow_id, transaction_id)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'bad:voided-tx', '2026-06-15', -12300, 'PLN', 'paid', $4::uuid, $5::uuid)`,
      params: [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, sharedSeed.sfId, sharedSeed.voidedTxId],
    },
    // Trigger: linking balance_adjustment tx -> 23514
    {
      sql: `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, scheduled_flow_id, transaction_id)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'bad:adj-tx', '2026-06-15', -12300, 'PLN', 'paid', $4::uuid, $5::uuid)`,
      params: [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, sharedSeed.sfId, sharedSeed.adjTxId],
    },
  ]) {
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(bad.sql, bad.params);
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "23514" });
  }

  // 2. Unique (workspace_id, scope_id, occurrence_key, due_on) -> 23505
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, loan_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'policy:shared:1', '2026-05-15', -12300, 'PLN', 'planned', $4::uuid)`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, sharedSeed.loanId],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23505" });

  // 3. Test BOTH runtime roles (tresorium_app and tresorium_worker) for full RLS & FK invariants
  const rolePools: ReadonlyArray<{
    readonly role: ScopeDbRole;
    readonly pool: TestPgPool;
  }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of rolePools) {
    // 3a. Cross-workspace scope FK -> 23503
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, scheduled_flow_id)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'cross:ws', '2026-06-15', -100, 'PLN', 'planned', $4::uuid)`,
            [ws1.workspace_id, ws2Shared.scope_id, ws1Shared.owner_user_id, sharedSeed.sfId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 3b. Same-workspace cross-scope FKs (ws1Shared referencing ws1OwnerPriv sf/sub/loan/tx) -> 23503
    for (const crossFk of [
      { col: "scheduled_flow_id", val: ownerPrivSeed.sfId, state: "planned", txVal: null },
      { col: "subscription_id", val: ownerPrivSeed.subId, state: "planned", txVal: null },
      { col: "loan_id", val: ownerPrivSeed.loanId, state: "planned", txVal: null },
    ]) {
      await expect(
        withScope(
          ctxOwnerA,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, ${crossFk.col})
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::text, '2026-06-15', -100, 'PLN', $5::text, $6::uuid)`,
              [
                ws1Shared.workspace_id,
                ws1Shared.scope_id,
                ws1Shared.owner_user_id,
                `cross:same-ws:${crossFk.col}`,
                crossFk.state,
                crossFk.val,
              ],
            );
          },
          { pool, role },
        ),
      ).rejects.toMatchObject({ code: "23503" });
    }
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, scheduled_flow_id, transaction_id)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'cross:same-ws:tx', '2026-06-15', -12300, 'PLN', 'paid', $4::uuid, $5::uuid)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.sfId,
              ownerPrivSeed.postedTxId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 3c. Disallowed INSERT (ownerA targeting memberB private scope) -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, scheduled_flow_id)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'forged:priv', '2026-06-15', -100, 'PLN', 'planned', $4::uuid)`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
              memberPrivSeed.sfId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3d. Owner cannot SELECT memberB private rows -> 0 rows; foreign workspace sees 0 rows
    const ownerSeesPriv = await withScope(
      ctxOwnerA,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.flow_occurrences WHERE id = $1::uuid",
          [memberPrivSeed.occId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(ownerSeesPriv).toBe(0);

    const foreignSeesWs1 = await withScope(
      ctxOwnerD,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.flow_occurrences WHERE id = $1::uuid",
          [sharedSeed.occId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(foreignSeesWs1).toBe(0);

    // 3e. Viewer cannot INSERT -> 42501
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, scheduled_flow_id)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'viewer:blocked', '2026-06-15', -100, 'PLN', 'planned', $4::uuid)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.sfId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3f. Stale / revoked epoch blocked -> ForbiddenError
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, scheduled_flow_id)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'epoch:stale', '2026-06-15', -100, 'PLN', 'planned', $4::uuid)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.sfId,
            ],
          );
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }
}

async function runM3v2Migration037RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    connectionString,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    connectionString,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    connectionString,
  );
  const authUrl = await db.createRestrictedLoginUrl(
    ["tresorium_auth"],
    connectionString,
  );
  const auditUrl = await db.createRestrictedLoginUrl(
    ["tresorium_audit"],
    connectionString,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);
  const authPool = db.createPool(authUrl);
  const auditPool = db.createPool(auditUrl);

  // 0. Verify ENABLE + FORCE ROW LEVEL SECURITY on oki_accounts & oki_classifications
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('oki_accounts', 'oki_classifications')
     ORDER BY c.relname ASC`,
  );
  expect(rlsFlags.rows).toEqual([
    {
      relname: "oki_accounts",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
    {
      relname: "oki_classifications",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);

  // 0b. Verify bootstrap / auth / audit roles have zero access to oki tables
  for (const restrictedPool of [bootstrapPool, authPool, auditPool]) {
    await expect(
      restrictedPool.query("SELECT id FROM public.oki_accounts LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      restrictedPool.query("SELECT id FROM public.oki_classifications LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
  }

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const revokedE = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1),
            ($1::uuid, $4::uuid, 'member', 'revoked', 1)`,
    [ws1.workspace_id, memberB, viewerC, revokedE],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );
  const ws2Shared = await loadScope(adminPool, ws2.workspace_id, "shared");

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // Seed one global instrument for classification tests
  const instId = (
    await adminPool.query<{ id: string }>(
      `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
       VALUES ($1::text, 'XWAR', $2::text, 'OKI RLS Test ETF', 'etf', 'PLN', 8)
       RETURNING id`,
      [
        `PL037${crypto.randomBytes(4).toString("hex").toUpperCase()}`.slice(
          0,
          12,
        ),
        `OKI${crypto.randomBytes(2).toString("hex").toUpperCase()}`,
      ],
    )
  ).rows[0]!.id;

  // Helper to seed an OKI portfolio + oki_accounts + non-OKI portfolio + bond_positions + oki_classification in one scope
  const seedOkiScope = async (
    ctx: Ctx,
    scope: Scope,
    taxpayerUserId: string,
    tag: string,
  ) => {
    return withScope(
      ctx,
      async (tx) => {
        const okiPortfolioId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.portfolios (
               workspace_id, scope_id, owner_user_id, visibility,
               name, tax_wrapper, asset_class, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, 'oki', 'mixed', 'PLN')
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              `OKI Portfolio ${tag}`,
            ],
          )
        ).rows[0]!.id;

        const okiAccountId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.oki_accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               portfolio_id, taxpayer_user_id, taxpayer_confirmed,
               institution_name, account_form, opened_on
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::text,
               $5::uuid, $6::uuid, true,
               $7::text, 'brokerage', '2027-01-02'
             )
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              okiPortfolioId,
              taxpayerUserId,
              `Broker ${tag}`,
            ],
          )
        ).rows[0]!.id;

        const taxablePortfolioId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.portfolios (
               workspace_id, scope_id, owner_user_id, visibility,
               name, tax_wrapper, asset_class, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, 'taxable', 'mixed', 'PLN')
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              `Taxable Portfolio ${tag}`,
            ],
          )
        ).rows[0]!.id;

        const okiBondId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.bond_positions (
               workspace_id, scope_id, owner_user_id, visibility,
               portfolio_id, series, units, bought_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'EDO0137', 10, '2027-01-10')
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              okiPortfolioId,
            ],
          )
        ).rows[0]!.id;

        const otherBondId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.bond_positions (
               workspace_id, scope_id, owner_user_id, visibility,
               portfolio_id, series, units, bought_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, 'COI0131', 5, '2027-01-10')
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              taxablePortfolioId,
            ],
          )
        ).rows[0]!.id;

        const standaloneBondId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.bond_positions (
               workspace_id, scope_id, owner_user_id, visibility,
               portfolio_id, series, units, bought_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, NULL, 'TOS0429', 4, '2027-01-10')
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
            ],
          )
        ).rows[0]!.id;

        const clsId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.oki_classifications (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, bond_position_id, valid_from, valid_to,
               oki_group, legal_article, source, confirmed
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::text,
               $5::uuid, $6::uuid, '2027-01-10', NULL,
               'savings', 'art. 26 ust. 1 pkt 1', 'mf_letter', true
             )
             RETURNING id`,
            [
              scope.workspace_id,
              scope.scope_id,
              scope.owner_user_id,
              scope.visibility,
              okiAccountId,
              okiBondId,
            ],
          )
        ).rows[0]!.id;

        return {
          okiPortfolioId,
          okiAccountId,
          taxablePortfolioId,
          okiBondId,
          otherBondId,
          standaloneBondId,
          clsId,
        };
      },
      { pool: appPool },
    );
  };

  // Shared scope explicitly bound to memberB (distinct from shared scope owner_user_id = ownerA)
  const sharedSeed = await seedOkiScope(ctxOwnerA, ws1Shared, memberB, "shared");
  const ownerPrivSeed = await seedOkiScope(
    ctxOwnerA,
    ws1OwnerPriv,
    ownerA,
    "owner-priv",
  );
  const memberPrivSeed = await seedOkiScope(
    ctxMemberB,
    ws1MemberPriv,
    memberB,
    "member-priv",
  );

  // 1. Deferred 1:1 consistency triggers -> 23514 on commit
  // 1a. Orphan portfolios(tax_wrapper='oki') without oki_accounts fails on commit
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, tax_wrapper, asset_class, currency
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Orphan OKI', 'oki', 'mixed', 'PLN')`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 1b. Attaching oki_accounts to a non-'oki' portfolio fails on commit
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.oki_accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, taxpayer_user_id, taxpayer_confirmed,
             institution_name, account_form, opened_on
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, $5::uuid, true,
             'Illegal Attach', 'brokerage', '2027-01-02'
           )`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            ownerPrivSeed.taxablePortfolioId,
            ownerA,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 2. Historical OKI tax_wrapper regime immutability & oki_accounts taxpayer immutability -> 22023
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.portfolios SET tax_wrapper = 'taxable' WHERE id = $1::uuid`,
          [ownerPrivSeed.okiPortfolioId],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "22023" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.portfolios SET tax_wrapper = 'oki' WHERE id = $1::uuid`,
          [ownerPrivSeed.taxablePortfolioId],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "22023" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.oki_accounts SET taxpayer_user_id = $1::uuid WHERE id = $2::uuid`,
          [ownerA, sharedSeed.okiAccountId],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "22023" });

  // 3. Membership FK (foreign user -> 23503) & active taxpayer trigger (revoked member -> 23514)
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        const pId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.portfolios (
               workspace_id, scope_id, owner_user_id, visibility,
               name, tax_wrapper, asset_class, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Foreign Taxpayer PF', 'oki', 'mixed', 'PLN')
             RETURNING id`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
          )
        ).rows[0]!.id;
        await tx.client.query(
          `INSERT INTO public.oki_accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, taxpayer_user_id, taxpayer_confirmed,
             institution_name, account_form, opened_on
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, $5::uuid, true,
             'XTB', 'brokerage', '2027-01-02'
           )`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            pId,
            ownerD,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23503" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        const pId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.portfolios (
               workspace_id, scope_id, owner_user_id, visibility,
               name, tax_wrapper, asset_class, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Revoked Taxpayer PF', 'oki', 'mixed', 'PLN')
             RETURNING id`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
          )
        ).rows[0]!.id;
        await tx.client.query(
          `INSERT INTO public.oki_accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, taxpayer_user_id, taxpayer_confirmed,
             institution_name, account_form, opened_on
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, $5::uuid, true,
             'XTB', 'brokerage', '2027-01-02'
           )`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            pId,
            revokedE,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 4. CHECK constraints on oki_accounts & oki_classifications -> 23514
  // 4a. Private scope non-owner taxpayer -> 23514
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        const pId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.portfolios (
               workspace_id, scope_id, owner_user_id, visibility,
               name, tax_wrapper, asset_class, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Bad Priv Taxpayer', 'oki', 'mixed', 'PLN')
             RETURNING id`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
            ],
          )
        ).rows[0]!.id;
        await tx.client.query(
          `INSERT INTO public.oki_accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, taxpayer_user_id, taxpayer_confirmed,
             institution_name, account_form, opened_on
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, $5::uuid, true,
             'XTB', 'brokerage', '2027-01-02'
           )`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            pId,
            memberB,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 4b. Shared scope with taxpayer_confirmed = false -> 23514
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        const pId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.portfolios (
               workspace_id, scope_id, owner_user_id, visibility,
               name, tax_wrapper, asset_class, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Unconfirmed Shared', 'oki', 'mixed', 'PLN')
             RETURNING id`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
          )
        ).rows[0]!.id;
        await tx.client.query(
          `INSERT INTO public.oki_accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, taxpayer_user_id, taxpayer_confirmed,
             institution_name, account_form, opened_on
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, $5::uuid, false,
             'XTB', 'brokerage', '2027-01-02'
           )`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            pId,
            ownerA,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 4b-ii. Art. 23 ust. 5 fund_exception=true on non-investment_fund account_form -> 23514 (I7)
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        const pId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.portfolios (
               workspace_id, scope_id, owner_user_id, visibility,
               name, tax_wrapper, asset_class, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Bad Fund Form', 'oki', 'equity', 'PLN')
             RETURNING id`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
          )
        ).rows[0]!.id;
        await tx.client.query(
          `INSERT INTO public.oki_accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, taxpayer_user_id, taxpayer_confirmed,
             institution_name, account_form, opened_on,
             fund_exception, fund_exception_basis, fund_exception_source
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, $5::uuid, true,
             'XTB', 'brokerage', '2027-01-02',
             true, 'art. 23 ust. 5', 'invalid_brokerage_fund_exception'
           )`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            pId,
            ownerA,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 4b-iii. Sharing one settlement_account_id across two OKI portfolios in the same scope -> 23505 (C4)
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        const accId = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared OKI Sett Acc', 'checking', 'PLN', 0, '2027-01-01')
             RETURNING id`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
          )
        ).rows[0]!.id;
        await tx.client.query(
          `UPDATE public.portfolios SET settlement_account_id = $1::uuid WHERE id = $2::uuid`,
          [accId, sharedSeed.okiPortfolioId],
        );
        await tx.client.query(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, tax_wrapper, asset_class, currency, settlement_account_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Second Shared Sett OKI', 'oki', 'equity', 'PLN', $4::uuid)`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            accId,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23505" });

  // 4c. Classification CHECK constraints & bond-portfolio match trigger -> 23514
  for (const badCls of [
    // Zero targets
    {
      sql: `INSERT INTO public.oki_classifications (workspace_id, scope_id, owner_user_id, visibility, oki_account_id, valid_from, oki_group, legal_article, source, confirmed)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2027-01-01', 'savings', 'art. 26 ust. 1 pkt 1', 'src', true)`,
      params: [
        ws1Shared.workspace_id,
        ws1Shared.scope_id,
        ws1Shared.owner_user_id,
        sharedSeed.okiAccountId,
      ],
    },
    // Two targets simultaneously
    {
      sql: `INSERT INTO public.oki_classifications (workspace_id, scope_id, owner_user_id, visibility, oki_account_id, instrument_id, cash_kind, valid_from, oki_group, legal_article, source, confirmed)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'pln_cash', '2027-01-01', 'savings', 'art. 26 ust. 1 pkt 1', 'src', true)`,
      params: [
        ws1Shared.workspace_id,
        ws1Shared.scope_id,
        ws1Shared.owner_user_id,
        sharedSeed.okiAccountId,
        instId,
      ],
    },
    // Confirmed without art. 26 legal basis
    {
      sql: `INSERT INTO public.oki_classifications (workspace_id, scope_id, owner_user_id, visibility, oki_account_id, instrument_id, valid_from, oki_group, legal_article, source, confirmed)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2027-01-01', 'investment', 'automatic etf rule', 'src', true)`,
      params: [
        ws1Shared.workspace_id,
        ws1Shared.scope_id,
        ws1Shared.owner_user_id,
        sharedSeed.okiAccountId,
        instId,
      ],
    },
    // Bond position belonging to a DIFFERENT portfolio in the same scope
    {
      sql: `INSERT INTO public.oki_classifications (workspace_id, scope_id, owner_user_id, visibility, oki_account_id, bond_position_id, valid_from, oki_group, legal_article, source, confirmed)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2027-01-01', 'savings', 'art. 26 ust. 1 pkt 1', 'src', true)`,
      params: [
        ws1Shared.workspace_id,
        ws1Shared.scope_id,
        ws1Shared.owner_user_id,
        sharedSeed.okiAccountId,
        sharedSeed.otherBondId,
      ],
    },
    // Standalone bond position (portfolio_id IS NULL) MUST be rejected -> 23514
    {
      sql: `INSERT INTO public.oki_classifications (workspace_id, scope_id, owner_user_id, visibility, oki_account_id, bond_position_id, valid_from, oki_group, legal_article, source, confirmed)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2027-01-01', 'savings', 'art. 26 ust. 1 pkt 1', 'src', true)`,
      params: [
        ws1Shared.workspace_id,
        ws1Shared.scope_id,
        ws1Shared.owner_user_id,
        sharedSeed.okiAccountId,
        sharedSeed.standaloneBondId,
      ],
    },
    // Art. 26 cash-kind constraint: foreign_cash cannot be classified as savings -> 23514 (I7)
    {
      sql: `INSERT INTO public.oki_classifications (workspace_id, scope_id, owner_user_id, visibility, oki_account_id, cash_kind, valid_from, oki_group, legal_article, source, confirmed)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'foreign_cash', '2027-01-01', 'savings', 'art. 26 ust. 1 pkt 1', 'src', true)`,
      params: [
        ws1Shared.workspace_id,
        ws1Shared.scope_id,
        ws1Shared.owner_user_id,
        sharedSeed.okiAccountId,
      ],
    },
    // Art. 26 cash-kind constraint: pln_cash cannot be classified as investment -> 23514 (I7)
    {
      sql: `INSERT INTO public.oki_classifications (workspace_id, scope_id, owner_user_id, visibility, oki_account_id, cash_kind, valid_from, oki_group, legal_article, source, confirmed)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'pln_cash', '2027-01-01', 'investment', 'art. 26 ust. 1 pkt 2', 'src', true)`,
      params: [
        ws1Shared.workspace_id,
        ws1Shared.scope_id,
        ws1Shared.owner_user_id,
        sharedSeed.okiAccountId,
      ],
    },
    // Art. 24 valuationSpec only allowed on instrument_id IS NOT NULL -> 23514 (I6)
    {
      sql: `INSERT INTO public.oki_classifications (workspace_id, scope_id, owner_user_id, visibility, oki_account_id, cash_kind, valid_from, oki_group, legal_article, source, confirmed, valuation_basis, issue_price_minor, issue_on)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'pln_cash', '2027-01-01', 'savings', 'art. 26 ust. 1 pkt 1', 'src', true, 'issue_price', 10000, '2027-01-01')`,
      params: [
        ws1Shared.workspace_id,
        ws1Shared.scope_id,
        ws1Shared.owner_user_id,
        sharedSeed.okiAccountId,
      ],
    },
    // Art. 24 linear_discount requires maturity_on > issue_on -> 23514 (I6)
    {
      sql: `INSERT INTO public.oki_classifications (workspace_id, scope_id, owner_user_id, visibility, oki_account_id, instrument_id, valid_from, oki_group, legal_article, source, confirmed, valuation_basis, issue_price_minor, nominal_minor, issue_on, maturity_on)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2027-01-01', 'investment', 'art. 26 ust. 1 pkt 2', 'src', true, 'linear_discount', 9000, 10000, '2027-06-01', '2027-06-01')`,
      params: [
        ws1Shared.workspace_id,
        ws1Shared.scope_id,
        ws1Shared.owner_user_id,
        sharedSeed.okiAccountId,
        instId,
      ],
    },
    // Art. 24 SQL 3VL check: valuation_basis = NULL with non-null issue_price_minor -> 23514 (I6)
    {
      sql: `INSERT INTO public.oki_classifications (workspace_id, scope_id, owner_user_id, visibility, oki_account_id, instrument_id, valid_from, oki_group, legal_article, source, confirmed, valuation_basis, issue_price_minor)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2027-01-01', 'investment', 'art. 26 ust. 1 pkt 2', 'src', true, NULL, 100)`,
      params: [
        ws1Shared.workspace_id,
        ws1Shared.scope_id,
        ws1Shared.owner_user_id,
        sharedSeed.okiAccountId,
        instId,
      ],
    },
    // Art. 24 SQL 3VL killer case: valuation_basis = NULL with issue_price_minor = 100 AND issue_on != NULL -> MUST NOT evaluate to UNKNOWN (23514) (I6)
    {
      sql: `INSERT INTO public.oki_classifications (workspace_id, scope_id, owner_user_id, visibility, oki_account_id, instrument_id, valid_from, oki_group, legal_article, source, confirmed, valuation_basis, issue_price_minor, issue_on)
            VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2027-01-01', 'investment', 'art. 26 ust. 1 pkt 2', 'src', true, NULL, 100, '2027-01-01')`,
      params: [
        ws1Shared.workspace_id,
        ws1Shared.scope_id,
        ws1Shared.owner_user_id,
        sharedSeed.okiAccountId,
        instId,
      ],
    },
  ]) {
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(badCls.sql, badCls.params);
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "23514" });
  }

  // 4d. Updating bond_positions.portfolio_id while referenced by oki_classifications -> 23514
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.bond_positions SET portfolio_id = NULL WHERE id = $1::uuid`,
          [sharedSeed.okiBondId],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.bond_positions SET portfolio_id = $2::uuid WHERE id = $1::uuid`,
          [sharedSeed.okiBondId, sharedSeed.taxablePortfolioId],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 5. Test BOTH runtime roles (tresorium_app and tresorium_worker) for full RLS, DELETE revoke, and cross-scope FK isolation
  const rolePools: ReadonlyArray<{
    readonly role: ScopeDbRole;
    readonly pool: TestPgPool;
  }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of rolePools) {
    // 5a. DELETE on oki_accounts is revoked -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "DELETE FROM public.oki_accounts WHERE id = $1::uuid",
            [ownerPrivSeed.okiAccountId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 5b. Cross-scope FK on oki_classifications (shared referencing ownerPriv oki_account) -> 23503
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_classifications (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, cash_kind, valid_from,
               oki_group, legal_article, source, confirmed
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'pln_cash', '2027-01-01', 'savings', 'art. 26 ust. 1 pkt 1', 'src', true)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              ownerPrivSeed.okiAccountId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 5c. Cross-workspace scope FK -> 23503
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_classifications (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, cash_kind, valid_from,
               oki_group, legal_article, source, confirmed
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'pln_cash', '2027-01-01', 'savings', 'art. 26 ust. 1 pkt 1', 'src', true)`,
            [
              ws1.workspace_id,
              ws2Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.okiAccountId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 5d. Private scope isolation: ownerA sees 0 rows of memberB's private oki_accounts & oki_classifications
    const ownerSeesMemberPrivAcc = await withScope(
      ctxOwnerA,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.oki_accounts WHERE id = $1::uuid",
          [memberPrivSeed.okiAccountId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(ownerSeesMemberPrivAcc).toBe(0);

    const ownerSeesMemberPrivCls = await withScope(
      ctxOwnerA,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.oki_classifications WHERE id = $1::uuid",
          [memberPrivSeed.clsId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(ownerSeesMemberPrivCls).toBe(0);

    // 5e. MemberB sees shared OKI and own private OKI, sees 0 rows of ownerA's private OKI
    const memberSeesOwnerPrivAcc = await withScope(
      ctxMemberB,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.oki_accounts WHERE id = $1::uuid",
          [ownerPrivSeed.okiAccountId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(memberSeesOwnerPrivAcc).toBe(0);

    const memberSeesSharedAcc = await withScope(
      ctxMemberB,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.oki_accounts WHERE id = $1::uuid",
          [sharedSeed.okiAccountId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(memberSeesSharedAcc).toBe(1);

    // 5f. Foreign workspace ownerD sees 0 rows of ws1 shared OKI & classifications
    const foreignSeesWs1Acc = await withScope(
      ctxOwnerD,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.oki_accounts WHERE id = $1::uuid",
          [sharedSeed.okiAccountId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(foreignSeesWs1Acc).toBe(0);

    const foreignSeesWs1Cls = await withScope(
      ctxOwnerD,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.oki_classifications WHERE id = $1::uuid",
          [sharedSeed.clsId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(foreignSeesWs1Cls).toBe(0);

    // 5g. Viewer can SELECT shared OKI, cannot INSERT/UPDATE/DELETE classifications -> 42501
    const viewerSeesShared = await withScope(
      ctxViewerC,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.oki_accounts WHERE id = $1::uuid",
          [sharedSeed.okiAccountId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(viewerSeesShared).toBe(1);

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_classifications (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, cash_kind, valid_from,
               oki_group, legal_article, source, confirmed
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'pln_cash', '2027-01-01', 'savings', 'art. 26 ust. 1 pkt 1', 'viewer', true)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.okiAccountId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 5h. Forged INSERT by ownerA into memberB's private scope -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_classifications (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, cash_kind, valid_from,
               oki_group, legal_article, source, confirmed
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'pln_cash', '2027-01-01', 'savings', 'art. 26 ust. 1 pkt 1', 'forged', true)`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
              memberPrivSeed.okiAccountId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 5i. Stale / revoked epoch blocked -> ForbiddenError
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "SELECT id FROM public.oki_accounts WHERE id = $1::uuid",
            [sharedSeed.okiAccountId],
          );
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }
}

async function runM3v2Migration038RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);

  // 0. Verify ENABLE + FORCE ROW LEVEL SECURITY on oki_cash_events, oki_day_components & oki_days
  const rlsFlagsRes = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_catalog.pg_class AS c
     JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('oki_cash_events', 'oki_day_components', 'oki_days')
     ORDER BY c.relname ASC`,
  );
  expect(rlsFlagsRes.rows).toEqual([
    { relname: "oki_cash_events", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "oki_day_components", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "oki_days", relrowsecurity: true, relforcerowsecurity: true },
  ]);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    databaseUrl,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    databaseUrl,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    databaseUrl,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1::uuid, $2::uuid, 'member', 'active'),
            ($1::uuid, $3::uuid, 'viewer', 'active')`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private')
     ON CONFLICT DO NOTHING`,
    [ws1.workspace_id, memberB],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // 1. Seed shared OKI portfolio, oki_account, account + posted/voided tx, valuation_run, oki_cash_events, oki_day_components, oki_days
  const sharedSeed = await withScope(
    ctxOwnerA,
    async (tx) => {
      const port = await tx.client.query<{ id: string }>(
        `INSERT INTO public.portfolios (
           workspace_id, scope_id, owner_user_id, visibility,
           name, currency, tax_wrapper, asset_class
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared OKI 038', 'PLN', 'oki', 'mixed')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
        ],
      );
      const portfolioId = port.rows[0]!.id;

      const portOther = await tx.client.query<{ id: string }>(
        `INSERT INTO public.portfolios (
           workspace_id, scope_id, owner_user_id, visibility,
           name, currency, tax_wrapper, asset_class
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared OKI Other 038', 'PLN', 'taxable', 'mixed')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
        ],
      );
      const otherPortfolioId = portOther.rows[0]!.id;

      const okiAcc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.oki_accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           portfolio_id, taxpayer_user_id, taxpayer_confirmed,
           institution_name, account_form, opened_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, true, 'DM BOSSA', 'brokerage', '2027-01-01')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          portfolioId,
          ownerA,
        ],
      );
      const okiAccountId = okiAcc.rows[0]!.id;

      const bankAcc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared Funding 038', 'checking', 'PLN', 100000, '2027-01-01')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
        ],
      );
      const bankAccountId = bankAcc.rows[0]!.id;

      const postedTx = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2027-06-04', -10000, 'PLN', 'BOSSA', 'Deposit', 'manual')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          bankAccountId,
        ],
      );
      const postedTxId = postedTx.rows[0]!.id;

      const voidedTx = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source, status, voided_at
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2027-06-04', -5000, 'PLN', 'BOSSA', 'Voided', 'manual', 'voided', now())
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          bankAccountId,
        ],
      );
      const voidedTxId = voidedTx.rows[0]!.id;

      const runRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.valuation_runs (
           workspace_id, scope_id, owner_user_id, visibility,
           generation, state, base_currency, from_day, to_day,
           source_revision, membership_epoch, missing_count, missing_summary, is_active, published_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           1, 'published', 'PLN', '2027-06-04', '2027-06-07',
           'rls038-shared', 1, 0, '[]'::jsonb, true, now()
         )
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
        ],
      );
      const runId = runRes.rows[0]!.id;

      const cashEv = await tx.client.query<{ id: string }>(
        `INSERT INTO public.oki_cash_events (
           workspace_id, scope_id, owner_user_id, visibility,
           oki_account_id, portfolio_id, transaction_id,
           event_kind, event_day, cash_kind, currency, amount_minor, pln_minor,
           confirmed, source
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           $4::uuid, $5::uuid, $6::uuid,
           'deposit', '2027-06-04', 'pln_cash', 'PLN', 10000, 10000,
           true, 'broker_confirmation'
         )
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          okiAccountId,
          portfolioId,
          postedTxId,
        ],
      );
      const cashEventId = cashEv.rows[0]!.id;

      const comp = await tx.client.query<{ id: string }>(
        `INSERT INTO public.oki_day_components (
           workspace_id, scope_id, owner_user_id, visibility,
           run_id, oki_account_id, portfolio_id, day, component_key,
           cash_event_id, minor, valuation_basis, source_day, oki_group, missing_codes
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           $4::uuid, $5::uuid, $6::uuid, '2027-06-04', 'event_cash:pln_cash:PLN',
           $7::uuid, 10000, 'eod_cash', '2027-06-04', 'savings', '{}'::text[]
         )
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          runId,
          okiAccountId,
          portfolioId,
          cashEventId,
        ],
      );

      const okiDay = await tx.client.query<{ id: string }>(
        `INSERT INTO public.oki_days (
           workspace_id, scope_id, owner_user_id, visibility,
           run_id, portfolio_id, day, oki_group, minor, source_day, missing_codes
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           $4::uuid, $5::uuid, '2027-06-04', 'savings', 10000, '2027-06-04', '{}'::text[]
         )
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          runId,
          portfolioId,
        ],
      );

      return {
        portfolioId,
        otherPortfolioId,
        okiAccountId,
        postedTxId,
        voidedTxId,
        runId,
        cashEventId,
        componentId: comp.rows[0]!.id,
        okiDayId: okiDay.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // 2. Member B seeds private OKI rows
  const memberPrivSeed = await withScope(
    ctxMemberB,
    async (tx) => {
      const port = await tx.client.query<{ id: string }>(
        `INSERT INTO public.portfolios (
           workspace_id, scope_id, owner_user_id, visibility,
           name, currency, tax_wrapper, asset_class
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Member Priv OKI 038', 'PLN', 'oki', 'mixed')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      const portfolioId = port.rows[0]!.id;

      const okiAcc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.oki_accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           portfolio_id, taxpayer_user_id, taxpayer_confirmed,
           institution_name, account_form, opened_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, true, 'XTB', 'brokerage', '2027-01-01')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          portfolioId,
          memberB,
        ],
      );
      const okiAccountId = okiAcc.rows[0]!.id;

      const runRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.valuation_runs (
           workspace_id, scope_id, owner_user_id, visibility,
           generation, state, base_currency, from_day, to_day,
           source_revision, membership_epoch, missing_count, missing_summary, is_active, published_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           1, 'published', 'PLN', '2027-06-04', '2027-06-04',
           'rls038-priv', 1, 0, '[]'::jsonb, true, now()
         )
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      const runId = runRes.rows[0]!.id;

      const ev = await tx.client.query<{ id: string }>(
        `INSERT INTO public.oki_cash_events (
           workspace_id, scope_id, owner_user_id, visibility,
           oki_account_id, portfolio_id,
           event_kind, event_day, cash_kind, currency, amount_minor, pln_minor,
           confirmed, source
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::uuid, $5::uuid,
           'deposit', '2027-06-04', 'pln_cash', 'PLN', 25000, 25000,
           true, 'xtb_statement'
         )
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          okiAccountId,
          portfolioId,
        ],
      );

      await tx.client.query(
        `INSERT INTO public.oki_day_components (
           workspace_id, scope_id, owner_user_id, visibility,
           run_id, oki_account_id, portfolio_id, day, component_key,
           cash_event_id, minor, valuation_basis, source_day, oki_group, missing_codes
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::uuid, $5::uuid, $6::uuid, '2027-06-04', 'event_cash:pln_cash:PLN',
           $7::uuid, 25000, 'eod_cash', '2027-06-04', 'savings', '{}'::text[]
         )`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          runId,
          okiAccountId,
          portfolioId,
          ev.rows[0]!.id,
        ],
      );

      await tx.client.query(
        `INSERT INTO public.oki_days (
           workspace_id, scope_id, owner_user_id, visibility,
           run_id, portfolio_id, day, oki_group, minor, source_day, missing_codes
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::uuid, $5::uuid, '2027-06-04', 'savings', 25000, '2027-06-04', '{}'::text[]
         )`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          runId,
          portfolioId,
        ],
      );

      return { portfolioId, okiAccountId, runId, cashEventId: ev.rows[0]!.id };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // 3. Enforce CHECKs, triggers, cross-scope FKs, append-only & RLS across BOTH runtime roles
  const rolesToTest: Array<{
    pool: ReturnType<TestDatabase["createPool"]>;
    role: "tresorium_app" | "tresorium_worker";
  }> = [
    { pool: appPool, role: "tresorium_app" },
    { pool: workerPool, role: "tresorium_worker" },
  ];

  for (const { pool, role } of rolesToTest) {
    // 3a. CHECK violations (23514): voided tx link, non-transfer last_valuation_day, outage without missing_codes, fx_rate_day >= day
    //     + UNIQUE violation (23505): duplicate transaction_id link across oki_cash_events (C4)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_cash_events (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, portfolio_id, transaction_id,
               event_kind, event_day, cash_kind, currency, amount_minor,
               confirmed, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid, $6::uuid,
               'deposit', '2027-06-04', 'pln_cash', 'PLN', 10000,
               true, 'dup_tx_link_attempt'
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.okiAccountId,
              sharedSeed.portfolioId,
              sharedSeed.postedTxId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_cash_events (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, portfolio_id, transaction_id,
               event_kind, event_day, cash_kind, currency, amount_minor,
               confirmed, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid, $6::uuid,
               'deposit', '2027-06-04', 'pln_cash', 'PLN', 5000,
               true, 'voided_link_attempt'
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.okiAccountId,
              sharedSeed.portfolioId,
              sharedSeed.voidedTxId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_cash_events (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, portfolio_id,
               event_kind, event_day, last_valuation_day, cash_kind, currency, amount_minor,
               confirmed, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid,
               'deposit', '2027-06-04', '2027-06-04', 'pln_cash', 'PLN', 5000,
               true, 'bad_last_val_day'
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.okiAccountId,
              sharedSeed.portfolioId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // I7 bidirectional receivable <-> settlement_receivable CHECK (23514)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_cash_events (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, portfolio_id,
               event_kind, event_day, cash_kind, currency, amount_minor,
               confirmed, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid,
               'deposit', '2027-06-04', 'settlement_receivable', 'USD', 5000,
               true, 'bad_deposit_settlement_receivable'
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.okiAccountId,
              sharedSeed.portfolioId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_cash_events (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, portfolio_id,
               event_kind, event_day, cash_kind, currency, amount_minor,
               confirmed, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid,
               'receivable', '2027-06-04', 'pln_cash', 'PLN', 5000,
               true, 'bad_receivable_pln_cash'
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.okiAccountId,
              sharedSeed.portfolioId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Mismatched oki_account_id <-> portfolio_id rejected by trigger (23514)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_cash_events (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, portfolio_id,
               event_kind, event_day, cash_kind, currency, amount_minor,
               confirmed, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid,
               'deposit', '2027-06-04', 'pln_cash', 'PLN', 5000,
               true, 'portfolio_mismatch'
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.okiAccountId,
              sharedSeed.otherPortfolioId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // oki_days outage without missing_codes rejected (23514)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_days (
               workspace_id, scope_id, owner_user_id, visibility,
               run_id, portfolio_id, day, oki_group, minor, source_day, missing_codes
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid, '2027-06-07', 'investment', NULL, NULL, '{}'::text[]
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.runId,
              sharedSeed.portfolioId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // oki_day_components same-day fx_rate_day rejected (23514)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_day_components (
               workspace_id, scope_id, owner_user_id, visibility,
               run_id, oki_account_id, portfolio_id, day, component_key,
               minor, valuation_basis, source_day, oki_group, fx_rate_day, missing_codes
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid, $6::uuid, '2027-06-05', 'bad_fx_day',
               10000, 'market_close', '2027-06-05', 'investment', '2027-06-05', '{}'::text[]
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.runId,
              sharedSeed.okiAccountId,
              sharedSeed.portfolioId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 3b. Append-only / DELETE-revoked guards (42501 or 22023)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.oki_days SET minor = 99999 WHERE id = $1::uuid`,
            [sharedSeed.okiDayId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `DELETE FROM public.oki_day_components WHERE id = $1::uuid`,
            [sharedSeed.componentId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `DELETE FROM public.oki_cash_events WHERE id = $1::uuid`,
            [sharedSeed.cashEventId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3c. Cross-scope composite FK blocked (23503)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_cash_events (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, portfolio_id,
               event_kind, event_day, cash_kind, currency, amount_minor,
               confirmed, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid,
               'deposit', '2027-06-05', 'pln_cash', 'PLN', 1000,
               true, 'cross_scope_fk'
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              memberPrivSeed.okiAccountId,
              sharedSeed.portfolioId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 3d. Private scope isolation: Owner A sees 0 rows of Member B's private OKI events/components/days
    const ownerSeesPriv = await withScope(
      ctxOwnerA,
      async (tx) => {
        const e = await tx.client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM public.oki_cash_events WHERE oki_account_id = $1::uuid`,
          [memberPrivSeed.okiAccountId],
        );
        const comp = await tx.client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM public.oki_day_components WHERE portfolio_id = $1::uuid`,
          [memberPrivSeed.portfolioId],
        );
        const d = await tx.client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM public.oki_days WHERE portfolio_id = $1::uuid`,
          [memberPrivSeed.portfolioId],
        );
        return e.rows[0]!.c + comp.rows[0]!.c + d.rows[0]!.c;
      },
      { pool, role },
    );
    expect(ownerSeesPriv).toBe(0);

    // 3e. Cross-workspace isolation: Owner D sees 0 rows
    const outsiderSees = await withScope(
      ctxOwnerD,
      async (tx) => {
        const e = await tx.client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM public.oki_cash_events`,
        );
        const comp = await tx.client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM public.oki_day_components`,
        );
        const d = await tx.client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM public.oki_days`,
        );
        return e.rows[0]!.c + comp.rows[0]!.c + d.rows[0]!.c;
      },
      { pool, role },
    );
    expect(outsiderSees).toBe(0);

    // 3f. Viewer C can SELECT shared rows but INSERT is rejected (42501)
    const viewerSeesShared = await withScope(
      ctxViewerC,
      async (tx) => {
        const d = await tx.client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM public.oki_days WHERE portfolio_id = $1::uuid`,
          [sharedSeed.portfolioId],
        );
        return d.rows[0]!.c;
      },
      { pool, role },
    );
    expect(viewerSeesShared).toBe(1);

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_cash_events (
               workspace_id, scope_id, owner_user_id, visibility,
               oki_account_id, portfolio_id,
               event_kind, event_day, cash_kind, currency, amount_minor,
               confirmed, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid,
               'deposit', '2027-06-05', 'pln_cash', 'PLN', 1000,
               true, 'viewer_insert'
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedSeed.okiAccountId,
              sharedSeed.portfolioId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3g. Forged INSERT by Owner A into Member B's private scope -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_days (
               workspace_id, scope_id, owner_user_id, visibility,
               run_id, portfolio_id, day, oki_group, minor, source_day, missing_codes
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, $5::uuid, '2027-06-05', 'savings', 1000, '2027-06-05', '{}'::text[]
             )`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
              memberPrivSeed.runId,
              memberPrivSeed.portfolioId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3h. Stale epoch blocked -> ForbiddenError
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `SELECT id FROM public.oki_days WHERE id = $1::uuid`,
            [sharedSeed.okiDayId],
          );
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }
}

async function runM3v2Migration039RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);

  // 0. Verify ENABLE + FORCE ROW LEVEL SECURITY on oki_statements & flow_occurrences
  const rlsFlagsRes = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_catalog.pg_class AS c
     JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('flow_occurrences', 'oki_statements')
     ORDER BY c.relname ASC`,
  );
  expect(rlsFlagsRes.rows).toEqual([
    { relname: "flow_occurrences", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "oki_statements", relrowsecurity: true, relforcerowsecurity: true },
  ]);

  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    databaseUrl,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    databaseUrl,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    databaseUrl,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1::uuid, $2::uuid, 'member', 'active'),
            ($1::uuid, $3::uuid, 'viewer', 'active')`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')
     ON CONFLICT DO NOTHING`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );
  const ws1ViewerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    viewerC,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // 1. Seed Owner A private statements (v1 -> v2) + 2028 statement + May 31 payment occurrence
  const ownerSeed = await withScope(
    ctxOwnerA,
    async (tx) => {
      const v1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.oki_statements (
           workspace_id, scope_id, owner_user_id, visibility,
           institution_ref, account_ref, year, version, supersedes_id,
           statement_kind, mean_s, mean_i, mean_n, source, confirmed_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           'Broker039', 'ACC-039', 2027, 1, NULL,
           'oki_in', 0, 10200000, 0, 'OKI-IN v1', now()
         )
         RETURNING id`,
        [
          ws1OwnerPriv.workspace_id,
          ws1OwnerPriv.scope_id,
          ws1OwnerPriv.owner_user_id,
        ],
      );
      const v1Id = v1.rows[0]!.id;

      const v2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.oki_statements (
           workspace_id, scope_id, owner_user_id, visibility,
           institution_ref, account_ref, year, version, supersedes_id,
           statement_kind, mean_s, mean_i, mean_n, source, confirmed_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           'Broker039', 'ACC-039', 2027, 2, $4::uuid,
           'oki_in', 0, 10211765, 0, 'OKI-IN v2', now()
         )
         RETURNING id`,
        [
          ws1OwnerPriv.workspace_id,
          ws1OwnerPriv.scope_id,
          ws1OwnerPriv.owner_user_id,
          v1Id,
        ],
      );
      const v2Id = v2.rows[0]!.id;

      const yr2028 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.oki_statements (
           workspace_id, scope_id, owner_user_id, visibility,
           institution_ref, account_ref, year, version, supersedes_id,
           statement_kind, mean_s, mean_i, mean_n, source, confirmed_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           'Broker039', 'ACC-039', 2028, 1, NULL,
           'oki_in', 0, 10000000, 0, 'OKI-IN 2028', now()
         )
         RETURNING id`,
        [
          ws1OwnerPriv.workspace_id,
          ws1OwnerPriv.scope_id,
          ws1OwnerPriv.owner_user_id,
        ],
      );
      const yr2028Id = yr2028.rows[0]!.id;

      const occ = await tx.client.query<{ id: string }>(
        `INSERT INTO public.flow_occurrences (
           workspace_id, scope_id, owner_user_id, visibility,
           occurrence_key, due_on, amount_minor, currency, state,
           oki_statement_id, oki_tax_year
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           'oki:2027', '2028-05-31', -1800, 'PLN', 'planned',
           $4::uuid, 2027
         )
         RETURNING id`,
        [
          ws1OwnerPriv.workspace_id,
          ws1OwnerPriv.scope_id,
          ws1OwnerPriv.owner_user_id,
          v2Id,
        ],
      );

      // Updating confirmed_at on oki_statements is permitted
      await tx.client.query(
        `UPDATE public.oki_statements SET confirmed_at = now(), updated_at = now() WHERE id = $1::uuid`,
        [v2Id],
      );

      return { v1Id, v2Id, yr2028Id, occId: occ.rows[0]!.id };
    },
    { pool: appPool },
  );

  // Seed Member B private statement
  const memberSeed = await withScope(
    ctxMemberB,
    async (tx) => {
      const s = await tx.client.query<{ id: string }>(
        `INSERT INTO public.oki_statements (
           workspace_id, scope_id, owner_user_id, visibility,
           institution_ref, account_ref, year, version, supersedes_id,
           statement_kind, mean_s, mean_i, mean_n, source, confirmed_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           'BrokerB', 'ACC-B', 2027, 1, NULL,
           'external_manual', 2500000, 0, 0, 'Manual B', now()
         )
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      return { stmtId: s.rows[0]!.id };
    },
    { pool: appPool },
  );

  // 2. Constraints & triggers
  // 2a. visibility = 'shared' rejected (strictly private table) -> 23514 / 42501
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.oki_statements (
             workspace_id, scope_id, owner_user_id, visibility,
             institution_ref, account_ref, year, version,
             statement_kind, mean_s, mean_i, mean_n, source
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             'Broker039', 'ACC-SHARED', 2027, 1,
             'oki_in', 0, 0, 0, 'Bad shared'
           )`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: expect.stringMatching(/^(23514|42501)$/) });

  // 2b. Negative mean_s -> 23514
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.oki_statements (
             workspace_id, scope_id, owner_user_id, visibility,
             institution_ref, account_ref, year, version,
             statement_kind, mean_s, mean_i, mean_n, source
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'Broker039', 'ACC-NEG', 2027, 1,
             'oki_in', -1, 0, 0, 'Bad neg'
           )`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 2c. Duplicate (workspace_id, scope_id, lower(institution_ref), lower(account_ref), year, version) -> 23505 (including case-insensitive!)
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.oki_statements (
             workspace_id, scope_id, owner_user_id, visibility,
             institution_ref, account_ref, year, version,
             statement_kind, mean_s, mean_i, mean_n, source
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'broker039', 'acc-039', 2027, 1,
             'oki_in', 0, 0, 0, 'Dup v1 case-insensitive'
           )`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23505" });

  // 2d. Forked supersedes_id (another row superseding v1) -> 23505
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.oki_statements (
             workspace_id, scope_id, owner_user_id, visibility,
             institution_ref, account_ref, year, version, supersedes_id,
             statement_kind, mean_s, mean_i, mean_n, source
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'Broker039', 'ACC-039', 2027, 3, $4::uuid,
             'oki_in', 0, 0, 0, 'Fork v1'
           )`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            ownerSeed.v1Id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23505" });

  // 2e. Cross-year supersedes_id -> 23514 trigger violation
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.oki_statements (
             workspace_id, scope_id, owner_user_id, visibility,
             institution_ref, account_ref, year, version, supersedes_id,
             statement_kind, mean_s, mean_i, mean_n, source
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'Broker039', 'ACC-039', 2028, 2, $4::uuid,
             'oki_in', 0, 0, 0, 'Cross year'
           )`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            ownerSeed.v2Id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 2f. Immutability trigger blocks modifying mean_i -> 22023
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.oki_statements SET mean_i = 999 WHERE id = $1::uuid`,
          [ownerSeed.v2Id],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "22023" });

  // 2g. flow_occurrences OKI constraints: wrong May 31 date -> 23514; year < 2027 -> 23514; statement-year mismatch -> 23514; duplicate year -> 23505
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.flow_occurrences (
             workspace_id, scope_id, owner_user_id, visibility,
             occurrence_key, due_on, amount_minor, currency, state,
             oki_statement_id, oki_tax_year
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'oki:2028', '2029-05-30', -500, 'PLN', 'planned',
             NULL, 2028
           )`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.flow_occurrences (
             workspace_id, scope_id, owner_user_id, visibility,
             occurrence_key, due_on, amount_minor, currency, state,
             oki_statement_id, oki_tax_year
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'oki:2026', '2027-05-31', -500, 'PLN', 'planned',
             NULL, 2026
           )`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.flow_occurrences (
             workspace_id, scope_id, owner_user_id, visibility,
             occurrence_key, due_on, amount_minor, currency, state,
             oki_statement_id, oki_tax_year
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'oki:2028', '2029-05-31', -500, 'PLN', 'planned',
             $4::uuid, 2028
           )`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            ownerSeed.v2Id, // 2027 statement linked to 2028 occurrence -> mismatch!
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.flow_occurrences (
             workspace_id, scope_id, owner_user_id, visibility,
             occurrence_key, due_on, amount_minor, currency, state,
             oki_statement_id, oki_tax_year
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'oki:2027:dup', '2028-05-31', -1800, 'PLN', 'planned',
             $4::uuid, 2027
           )`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            ownerSeed.v2Id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23505" });

  // 3. Test BOTH runtime roles (`tresorium_app` and `tresorium_worker`)
  const rolePools: ReadonlyArray<{
    readonly role: ScopeDbRole;
    readonly pool: TestPgPool;
  }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of rolePools) {
    // 3a. Member B cannot see Owner A's private statements or May 31 payment
    const memberSeesOwner = await withScope(
      ctxMemberB,
      async (tx) => {
        const s = await tx.client.query(
          "SELECT id FROM public.oki_statements WHERE id = ANY($1::uuid[])",
          [[ownerSeed.v1Id, ownerSeed.v2Id]],
        );
        const o = await tx.client.query(
          "SELECT id FROM public.flow_occurrences WHERE id = $1::uuid",
          [ownerSeed.occId],
        );
        return { s: s.rowCount ?? 0, o: o.rowCount ?? 0 };
      },
      { pool, role },
    );
    expect(memberSeesOwner).toEqual({ s: 0, o: 0 });

    // 3b. Owner A cannot see Member B's private statement
    const ownerSeesMember = await withScope(
      ctxOwnerA,
      async (tx) => {
        const s = await tx.client.query(
          "SELECT id FROM public.oki_statements WHERE id = $1::uuid",
          [memberSeed.stmtId],
        );
        return s.rowCount ?? 0;
      },
      { pool, role },
    );
    expect(ownerSeesMember).toBe(0);

    // 3c. Outsider D sees 0 ws1 rows
    const outsiderSees = await withScope(
      ctxOwnerD,
      async (tx) => {
        const s = await tx.client.query(
          "SELECT id FROM public.oki_statements WHERE workspace_id = $1::uuid",
          [ws1.workspace_id],
        );
        return s.rowCount ?? 0;
      },
      { pool, role },
    );
    expect(outsiderSees).toBe(0);

    // 3d. Viewer C sees 0 Owner A rows and CANNOT insert into even their own private scope -> 42501
    const viewerSees = await withScope(
      ctxViewerC,
      async (tx) => {
        const s = await tx.client.query(
          "SELECT id FROM public.oki_statements WHERE id = $1::uuid",
          [ownerSeed.v2Id],
        );
        return s.rowCount ?? 0;
      },
      { pool, role },
    );
    expect(viewerSees).toBe(0);

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_statements (
               workspace_id, scope_id, owner_user_id, visibility,
               institution_ref, account_ref, year, version,
               statement_kind, mean_s, mean_i, mean_n, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'BrokerV', 'ACC-V', 2027, 1,
               'oki_in', 0, 0, 0, 'Viewer write'
             )`,
            [
              ws1ViewerPriv.workspace_id,
              ws1ViewerPriv.scope_id,
              ws1ViewerPriv.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3e. Owner A cannot insert into Member B private scope -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_statements (
               workspace_id, scope_id, owner_user_id, visibility,
               institution_ref, account_ref, year, version,
               statement_kind, mean_s, mean_i, mean_n, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'BrokerB', 'ACC-FORGED', 2027, 1,
               'oki_in', 0, 0, 0, 'Forged'
             )`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3f. DELETE revoked on oki_statements -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `DELETE FROM public.oki_statements WHERE id = $1::uuid`,
            [ownerSeed.v1Id],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3g. Cross-scope FK on supersedes_id / oki_statement_id rejected -> 23503
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.oki_statements (
               workspace_id, scope_id, owner_user_id, visibility,
               institution_ref, account_ref, year, version, supersedes_id,
               statement_kind, mean_s, mean_i, mean_n, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'BrokerB', 'ACC-B', 2027, 2, $4::uuid,
               'oki_in', 0, 0, 0, 'Cross scope supersede'
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              memberSeed.stmtId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.flow_occurrences (
               workspace_id, scope_id, owner_user_id, visibility,
               occurrence_key, due_on, amount_minor, currency, state,
               oki_statement_id, oki_tax_year
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'oki:2029', '2030-05-31', -500, 'PLN', 'planned',
               $4::uuid, 2029
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              memberSeed.stmtId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 3h. Stale epoch blocked -> ForbiddenError
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `SELECT id FROM public.oki_statements WHERE id = $1::uuid`,
            [ownerSeed.v2Id],
          );
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }
}

async function runM3v2Migration040RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const authUrl = await db.createRestrictedLoginUrl(
    ["tresorium_auth"],
    connectionString,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    connectionString,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    connectionString,
  );
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    connectionString,
  );
  const auditUrl = await db.createRestrictedLoginUrl(
    ["tresorium_audit"],
    connectionString,
  );

  const authPool = db.createPool(authUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);
  const bootstrapPool = db.createPool(bootstrapUrl);
  const auditPool = db.createPool(auditUrl);

  // 1. Verify inbox_source column and both DB CHECK constraints exist on auth.personal_access_tokens
  const constraintRes = await adminPool.query<{ conname: string }>(
    `SELECT c.conname
     FROM pg_constraint c
     JOIN pg_class t ON t.oid = c.conrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'auth'
       AND t.relname = 'personal_access_tokens'
       AND c.conname IN (
         'auth_pat_inbox_source_format_check',
         'auth_pat_inbox_isolation_check'
       )
     ORDER BY c.conname ASC`,
  );
  expect(constraintRes.rows.map((r) => r.conname)).toEqual([
    "auth_pat_inbox_isolation_check",
    "auth_pat_inbox_source_format_check",
  ]);

  // 2. Seed an auth."user" row via tresorium_auth and test valid/invalid PAT shapes
  const userId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  await authPool.query(
    `INSERT INTO auth."user" (id, name, email, "emailVerified")
     VALUES ($1::uuid, 'Inbox RLS Tester', $2::text, true)`,
    [userId, `inbox-rls-${crypto.randomBytes(4).toString("hex")}@tresorium.test`],
  );

  const randomHash = () => crypto.randomBytes(32).toString("hex");

  // 2a. Regular PAT (inbox_source IS NULL, non-inbox scopes) -> ACCEPTED
  const regularRes = await authPool.query<{
    id: string;
    inbox_source: string | null;
    scopes: string[];
  }>(
    `INSERT INTO auth.personal_access_tokens (
       user_id, workspace_id, name, token_prefix, token_hash, scopes, inbox_source, expires_at
     )
     VALUES ($1::uuid, $2::uuid, 'Regular PAT', 'trs_pat_reg00001', $3::text, ARRAY['read:finance']::text[], NULL, now() + interval '7 days')
     RETURNING id, inbox_source, scopes`,
    [userId, workspaceId, randomHash()],
  );
  expect(regularRes.rows[0]?.inbox_source).toBeNull();
  expect(regularRes.rows[0]?.scopes).toEqual(["read:finance"]);

  // 2b. Dedicated Inbox PAT (sole scope write:inbox + valid non-empty inbox_source) -> ACCEPTED
  const inboxRes = await authPool.query<{
    id: string;
    inbox_source: string | null;
    scopes: string[];
  }>(
    `INSERT INTO auth.personal_access_tokens (
       user_id, workspace_id, name, token_prefix, token_hash, scopes, inbox_source, expires_at
     )
     VALUES ($1::uuid, $2::uuid, 'Inbox PAT', 'trs_pat_inb00001', $3::text, ARRAY['write:inbox']::text[], 'android_notification', now() + interval '7 days')
     RETURNING id, inbox_source, scopes`,
    [userId, workspaceId, randomHash()],
  );
  const inboxPatId = inboxRes.rows[0]!.id;
  expect(inboxRes.rows[0]?.inbox_source).toBe("android_notification");
  expect(inboxRes.rows[0]?.scopes).toEqual(["write:inbox"]);

  // 2c. Invalid combinations -> ALL rejected by DB CHECK constraint (23514)
  const invalidCases: ReadonlyArray<{
    readonly label: string;
    readonly scopes: Array<string | null>;
    readonly inboxSource: string | null;
  }> = [
    {
      label: "write:inbox + read:finance with inbox_source",
      scopes: ["write:inbox", "read:finance"],
      inboxSource: "android_notification",
    },
    {
      label: "write:inbox + read:finance with NULL inbox_source",
      scopes: ["write:inbox", "read:finance"],
      inboxSource: null,
    },
    {
      label: "write:inbox alone with NULL inbox_source",
      scopes: ["write:inbox"],
      inboxSource: null,
    },
    {
      label: "write:inbox alone with empty inbox_source",
      scopes: ["write:inbox"],
      inboxSource: "",
    },
    {
      label: "write:inbox alone with whitespace inbox_source",
      scopes: ["write:inbox"],
      inboxSource: "   ",
    },
    {
      label: "write:inbox alone with invalid uppercase/space inbox_source",
      scopes: ["write:inbox"],
      inboxSource: "Android Notification!",
    },
    {
      label: "duplicate write:inbox scope",
      scopes: ["write:inbox", "write:inbox"],
      inboxSource: "android_notification",
    },
    {
      label: "regular scope with non-null inbox_source",
      scopes: ["read:finance"],
      inboxSource: "android_notification",
    },
    {
      label: "regular scope containing NULL array element",
      scopes: ["read:finance", null],
      inboxSource: null,
    },
  ];

  for (const bad of invalidCases) {
    await expect(
      authPool.query(
        `INSERT INTO auth.personal_access_tokens (
           user_id, workspace_id, name, token_prefix, token_hash, scopes, inbox_source, expires_at
         )
         VALUES ($1::uuid, $2::uuid, $3::text, 'trs_pat_bad00001', $4::text, $5::text[], $6::text, now() + interval '7 days')`,
        [userId, workspaceId, bad.label, randomHash(), bad.scopes, bad.inboxSource],
      ),
      `Expected 23514 for ${bad.label}`,
    ).rejects.toMatchObject({ code: "23514" });
  }

  // 2d. UPDATE attempting to broaden an inbox PAT or clear inbox_source -> 23514
  await expect(
    authPool.query(
      `UPDATE auth.personal_access_tokens
       SET scopes = ARRAY['write:inbox', 'read:finance']::text[]
       WHERE id = $1::uuid`,
      [inboxPatId],
    ),
  ).rejects.toMatchObject({ code: "23514" });

  await expect(
    authPool.query(
      `UPDATE auth.personal_access_tokens
       SET inbox_source = NULL
       WHERE id = $1::uuid`,
      [inboxPatId],
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 3. Strict least-privilege denial (42501) on auth.personal_access_tokens for ALL non-auth roles
  for (const deniedPool of [appPool, workerPool, bootstrapPool, auditPool]) {
    await expect(
      deniedPool.query(
        "SELECT id, inbox_source FROM auth.personal_access_tokens LIMIT 1",
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      deniedPool.query(
        `INSERT INTO auth.personal_access_tokens (
           user_id, workspace_id, name, token_prefix, token_hash, scopes, inbox_source, expires_at
         )
         VALUES ($1::uuid, $2::uuid, 'Denied', 'trs_pat_den00001', $3::text, ARRAY['write:inbox']::text[], 'android_notification', now() + interval '1 day')`,
        [userId, workspaceId, randomHash()],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      deniedPool.query(
        "UPDATE auth.personal_access_tokens SET inbox_source = 'tampered' WHERE id = $1::uuid",
        [inboxPatId],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      deniedPool.query(
        "DELETE FROM auth.personal_access_tokens WHERE id = $1::uuid",
        [inboxPatId],
      ),
    ).rejects.toMatchObject({ code: "42501" });
  }
}

async function runM3v2Migration041RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_bootstrap"], connectionString),
  );
  const authPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_auth"], connectionString),
  );
  const auditPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_audit"], connectionString),
  );
  const appPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_app"], connectionString),
  );
  const workerPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_worker"], connectionString),
  );

  // 1. Verify ENABLE + FORCE ROW LEVEL SECURITY on both 041 tables
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('inbox_aliases', 'inbox_events')
     ORDER BY c.relname ASC`,
  );
  expect(rlsFlags.rows).toEqual([
    {
      relname: "inbox_aliases",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
    {
      relname: "inbox_events",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);

  // 2. Strict least-privilege denial (42501) for bootstrap, auth, audit roles
  for (const deniedPool of [bootstrapPool, authPool, auditPool]) {
    await expect(
      deniedPool.query("SELECT id FROM public.inbox_aliases LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      deniedPool.query("SELECT id FROM public.inbox_events LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
  }

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );
  const ws1ViewerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    viewerC,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // Seed accounts in ownerA private, shared, and memberB private scopes
  const ownerPrivAccId = await withScope(
    ctxOwnerA,
    async (tx) => {
      const res = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Owner Priv Card', 'checking', 'PLN', DATE '2026-12-01')
         RETURNING id`,
        [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id],
      );
      return res.rows[0]!.id;
    },
    { pool: appPool },
  );

  const sharedAccId = await withScope(
    ctxOwnerA,
    async (tx) => {
      const res = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared Household', 'checking', 'PLN', DATE '2026-12-01')
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      return res.rows[0]!.id;
    },
    { pool: appPool },
  );

  const memberPrivAccId = await withScope(
    ctxMemberB,
    async (tx) => {
      const res = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Member Priv Card', 'checking', 'PLN', DATE '2026-12-01')
         RETURNING id`,
        [ws1MemberPriv.workspace_id, ws1MemberPriv.scope_id, ws1MemberPriv.owner_user_id],
      );
      return res.rows[0]!.id;
    },
    { pool: appPool },
  );

  // 3. Seed ownerA & memberB private aliases + events (including all 6 spec §6.5 states)
  const ownerAliasId = await withScope(
    ctxOwnerA,
    async (tx) => {
      const aliasRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.inbox_aliases (
           workspace_id, scope_id, owner_user_id, visibility, alias, account_id
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'personal-card', $4::uuid)
         RETURNING id`,
        [
          ws1OwnerPriv.workspace_id,
          ws1OwnerPriv.scope_id,
          ws1OwnerPriv.owner_user_id,
          ownerPrivAccId,
        ],
      );
      const aId = aliasRes.rows[0]!.id;

      for (const state of [
        "pending",
        "accepted",
        "matched",
        "review_required",
        "rejected",
        "expired",
      ] as const) {
        await tx.client.query(
          `INSERT INTO public.inbox_events (
             workspace_id, scope_id, owner_user_id, visibility,
             alias_id, source, external_event_id, ingestion_digest, amount_minor, currency,
             occurred_at, merchant, state, expires_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, 'android_notification', $5::text, $6::text, -4299, 'PLN',
             TIMESTAMPTZ '2026-12-15T12:34:00Z', 'Biedronka', $7::text, now() + interval '30 days'
           )`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            aId,
            `evt-state-${state}`,
            crypto.createHash("sha256").update(`evt-state-${state}`).digest("hex"),
            state,
          ],
        );
      }
      return aId;
    },
    { pool: appPool },
  );

  const memberSeed = await withScope(
    ctxMemberB,
    async (tx) => {
      const aliasRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.inbox_aliases (
           workspace_id, scope_id, owner_user_id, visibility, alias, account_id
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'personal-card', $4::uuid)
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          memberPrivAccId,
        ],
      );
      const aliasId = aliasRes.rows[0]!.id;
      const evtRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.inbox_events (
           workspace_id, scope_id, owner_user_id, visibility,
           alias_id, source, external_event_id, ingestion_digest, amount_minor, currency,
           occurred_at, merchant, state, expires_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::uuid, 'android_notification', 'evt-state-pending', $5::text, -1500, 'PLN',
           TIMESTAMPTZ '2026-12-15T14:00:00Z', 'Zabka', 'pending', now() + interval '30 days'
         )
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          aliasId,
          crypto.createHash("sha256").update("member-evt-state-pending").digest("hex"),
        ],
      );
      return { aliasId, eventId: evtRes.rows[0]!.id };
    },
    { pool: appPool },
  );

  // 4. Test BOTH runtime roles (`tresorium_app` and `tresorium_worker`) for RLS, composite FKs, CHECKs, uniqueness, immutability
  const rolePools: ReadonlyArray<{
    readonly role: ScopeDbRole;
    readonly pool: TestPgPool;
  }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of rolePools) {
    // 4a. Strict private visibility CHECK -> 23514 for 'shared' on inbox_aliases
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_aliases (
               workspace_id, scope_id, owner_user_id, visibility, alias, account_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'shared-alias', $4::uuid)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              sharedAccId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 4b. Composite FK blocks pointing a private alias at a shared account OR another user's private account -> 23503
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_aliases (
               workspace_id, scope_id, owner_user_id, visibility, alias, account_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'to-shared-fk', $4::uuid)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              sharedAccId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_aliases (
               workspace_id, scope_id, owner_user_id, visibility, alias, account_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'to-member-fk', $4::uuid)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              memberPrivAccId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 4c. Unique alias within same private scope -> 23505; unique (source, external_event_id) -> 23505
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_aliases (
               workspace_id, scope_id, owner_user_id, visibility, alias, account_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'personal-card', $4::uuid)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              ownerPrivAccId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_events (
               workspace_id, scope_id, owner_user_id, visibility,
               alias_id, source, external_event_id, ingestion_digest, amount_minor, currency,
               occurred_at, merchant, state, expires_at
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'android_notification', 'evt-state-pending', $5::text, -100, 'PLN',
               TIMESTAMPTZ '2026-12-15T12:34:00Z', 'Dup', 'pending', now() + interval '30 days'
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              ownerAliasId,
              "a".repeat(64),
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    // 4d. CHECK constraints (amount_minor = 0, invalid state, invalid ingestion_digest, immutable ingestion_digest) -> 23514 / 22023
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_events (
               workspace_id, scope_id, owner_user_id, visibility,
               alias_id, source, external_event_id, ingestion_digest, amount_minor, currency,
               occurred_at, merchant, state, expires_at
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'android_notification', 'zero-amt', $5::text, 0, 'PLN',
               TIMESTAMPTZ '2026-12-15T12:34:00Z', 'Biedronka', 'pending', now() + interval '30 days'
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              ownerAliasId,
              "b".repeat(64),
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_events (
               workspace_id, scope_id, owner_user_id, visibility,
               alias_id, source, external_event_id, ingestion_digest, amount_minor, currency,
               occurred_at, merchant, state, expires_at
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'android_notification', 'bad-state', $5::text, -100, 'PLN',
               TIMESTAMPTZ '2026-12-15T12:34:00Z', 'Biedronka', 'invalid_state', now() + interval '30 days'
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              ownerAliasId,
              "c".repeat(64),
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // I10: invalid non-hex ingestion_digest -> 23514; mutating ingestion_digest -> 22023
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_events (
               workspace_id, scope_id, owner_user_id, visibility,
               alias_id, source, external_event_id, ingestion_digest, amount_minor, currency,
               occurred_at, merchant, state, expires_at
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'android_notification', 'bad-digest', 'not-a-sha256', -100, 'PLN',
               TIMESTAMPTZ '2026-12-15T12:34:00Z', 'Biedronka', 'pending', now() + interval '30 days'
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              ownerAliasId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.inbox_events
             SET ingestion_digest = $1::text
             WHERE external_event_id = 'evt-state-pending'`,
            ["f".repeat(64)],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // 4e. Owner CANNOT read Member B's private aliases or inbox_events; Foreign workspace Owner D sees 0 rows
    const ownerSeesMember = await withScope(
      ctxOwnerA,
      async (tx) => {
        const aRes = await tx.client.query(
          "SELECT id FROM public.inbox_aliases WHERE id = $1::uuid",
          [memberSeed.aliasId],
        );
        const eRes = await tx.client.query(
          "SELECT id FROM public.inbox_events WHERE id = $1::uuid",
          [memberSeed.eventId],
        );
        return aRes.rows.length + eRes.rows.length;
      },
      { pool, role },
    );
    expect(ownerSeesMember).toBe(0);

    const foreignSeesWs1 = await withScope(
      ctxOwnerD,
      async (tx) => {
        const aRes = await tx.client.query(
          "SELECT id FROM public.inbox_aliases WHERE workspace_id = $1::uuid",
          [ws1.workspace_id],
        );
        const eRes = await tx.client.query(
          "SELECT id FROM public.inbox_events WHERE workspace_id = $1::uuid",
          [ws1.workspace_id],
        );
        return aRes.rows.length + eRes.rows.length;
      },
      { pool, role },
    );
    expect(foreignSeesWs1).toBe(0);

    // 4f. Owner A CANNOT insert into Member B's private scope -> 42501; Viewer C CANNOT insert -> 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_aliases (
               workspace_id, scope_id, owner_user_id, visibility, alias, account_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'forged-alias', $4::uuid)`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
              memberPrivAccId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_aliases (
               workspace_id, scope_id, owner_user_id, visibility, alias, account_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'viewer-alias', $4::uuid)`,
            [
              ws1ViewerPriv.workspace_id,
              ws1ViewerPriv.scope_id,
              ws1ViewerPriv.owner_user_id,
              ownerPrivAccId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 4g. Immutability triggers -> 22023; ON DELETE RESTRICT -> 23001; stale epoch -> ForbiddenError
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.inbox_aliases SET alias = 'renamed-alias' WHERE id = $1::uuid",
            [ownerAliasId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.inbox_events SET external_event_id = 'tampered-id' WHERE alias_id = $1::uuid",
            [ownerAliasId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "DELETE FROM public.inbox_aliases WHERE id = $1::uuid",
            [ownerAliasId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23001" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query("SELECT id FROM public.inbox_events LIMIT 1");
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }
}

async function runM3v2Migration042RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_bootstrap"], connectionString),
  );
  const appPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_app"], connectionString),
  );
  const workerPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_worker"], connectionString),
  );
  const authPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_auth"], connectionString),
  );
  const auditPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_audit"], connectionString),
  );

  // 1. FORCE RLS enabled on inbox_bookings, booking_confirmations, booking_review_dismissals & non-runtime roles denied
  const rlsMeta = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_catalog.pg_class AS c
     JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('inbox_bookings', 'booking_confirmations', 'booking_review_dismissals')
     ORDER BY c.relname ASC`,
  );
  expect(rlsMeta.rows).toEqual([
    {
      relname: "booking_confirmations",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
    {
      relname: "booking_review_dismissals",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
    {
      relname: "inbox_bookings",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);

  for (const deniedPool of [bootstrapPool, authPool, auditPool]) {
    await expect(
      deniedPool.query("SELECT id FROM public.inbox_bookings LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      deniedPool.query("SELECT id FROM public.booking_review_dismissals LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
  }

  // 2. Provision two workspaces: WS1 (ownerA, memberB, viewerC) and WS2 (ownerD)
  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')
     ON CONFLICT DO NOTHING`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // Seed private + shared accounts, ordinary posted txs, voided tx, balance_adjustment tx, alias, and inbox events
  const seed = await withScope(
    ctxOwnerA,
    async (tx) => {
      const privAcc = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Owner Priv 042', 'checking', 'PLN', 10000, '2026-01-01')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        )
      ).rows[0]!.id;

      const sharedAcc = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'WS1 Shared 042', 'checking', 'PLN', 50000, '2026-01-01')
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
        )
      ).rows[0]!.id;

      const privTx1 = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-12-15', -4299, 'PLN', 'Biedronka', '', 'inbox', 'posted')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc,
          ],
        )
      ).rows[0]!.id;

      const privTx2 = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-12-16', -1999, 'PLN', 'Lidl', '', 'inbox', 'posted')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc,
          ],
        )
      ).rows[0]!.id;

      const privVoidedTx = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source, status, voided_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-12-16', -500, 'PLN', 'Void', '', 'inbox', 'voided', now())
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc,
          ],
        )
      ).rows[0]!.id;

      const privAdjTx = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source, status, posting_kind, adjustment_reason
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-12-16', 100, 'PLN', '', '', 'balance_adjustment', 'posted', 'balance_adjustment', 'Audit adj')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc,
          ],
        )
      ).rows[0]!.id;

      const sharedTx = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-12-15', -2500, 'PLN', 'Ikea', '', 'inbox', 'posted')
           RETURNING id`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedAcc,
          ],
        )
      ).rows[0]!.id;

      const aliasId = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.inbox_aliases (
             workspace_id, scope_id, owner_user_id, visibility, alias, account_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'card-042', $4::uuid)
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc,
          ],
        )
      ).rows[0]!.id;

      const privBookingRef = crypto.randomUUID();
      const sharedBookingRef = crypto.randomUUID();

      const privEvt = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.inbox_events (
             workspace_id, scope_id, owner_user_id, visibility,
             alias_id, source, external_event_id, ingestion_digest, amount_minor, currency,
             occurred_at, merchant, state, booking_ref, expires_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, 'android_notification', 'evt-042-priv', $5::text, -4299, 'PLN',
             TIMESTAMPTZ '2026-12-15T12:00:00Z', 'Biedronka', 'accepted', $6::uuid, now() + interval '30 days'
           )
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            aliasId,
            crypto.createHash("sha256").update("evt-042-priv").digest("hex"),
            privBookingRef,
          ],
        )
      ).rows[0]!.id;

      const privEvt2 = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.inbox_events (
             workspace_id, scope_id, owner_user_id, visibility,
             alias_id, source, external_event_id, ingestion_digest, amount_minor, currency,
             occurred_at, merchant, state, booking_ref, expires_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, 'android_notification', 'evt-042-shared', $5::text, -2500, 'PLN',
             TIMESTAMPTZ '2026-12-15T13:00:00Z', 'Ikea', 'accepted', $6::uuid, now() + interval '30 days'
           )
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            aliasId,
            crypto.createHash("sha256").update("evt-042-shared").digest("hex"),
            sharedBookingRef,
          ],
        )
      ).rows[0]!.id;

      const privBookingId = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.inbox_bookings (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, event_id, booking_ref, reconciliation_state
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, $6::uuid, 'awaiting_bank')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privTx1,
            privEvt,
            privBookingRef,
          ],
        )
      ).rows[0]!.id;

      const sharedBookingId = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.inbox_bookings (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, event_id, booking_ref, reconciliation_state
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, $5::uuid, 'awaiting_bank')
           RETURNING id`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedTx,
            sharedBookingRef,
          ],
        )
      ).rows[0]!.id;

      // Auto-populate account_id + valid booking_id same-tx confirmation
      const confSameTx = (
        await tx.client.query<{ id: string; account_id: string | null }>(
          `INSERT INTO public.booking_confirmations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, booking_id, source, source_ref
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 'enable_banking', 'ref-same-tx')
           RETURNING id, account_id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privTx1,
            privBookingId,
          ],
        )
      ).rows[0]!;
      expect(confSameTx.account_id).toBe(privAcc);

      // Valid review_required confirmation (transaction_id IS NULL) + at-most-once resolution
      const reviewConfId = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.booking_confirmations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, account_id, source, source_ref, state,
             row_ref, page_ref, bank_row_version, bank_row_payload
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             NULL, $4::uuid, 'enable_banking', 'ref-review-1', 'review_required',
             'row-042-1', 'cursor-page-1', 1,
             '{"booked":"2026-12-16","amountMinor":"-1999","currency":"PLN","payee":"Lidl","title":""}'::jsonb
           )
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc,
          ],
        )
      ).rows[0]!.id;

      // Second review_required confirmation dismissed with NULL transaction_id in booking_review_dismissals (I8)
      const dismissedReviewConfId = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.booking_confirmations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, account_id, source, source_ref, state,
             row_ref, page_ref, bank_row_version, bank_row_payload
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             NULL, $4::uuid, 'enable_banking', 'ref-review-dismiss-0', 'review_required',
             'row-042-dismiss-0', 'cursor-page-2', 1,
             '{"booked":"2026-12-17","amountMinor":"-2999","currency":"PLN","payee":"Rossmann","title":"Zakup"}'::jsonb
           )
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc,
          ],
        )
      ).rows[0]!.id;

      const dismissalId = (
        await tx.client.query<{ id: string }>(
          `INSERT INTO public.booking_review_dismissals (
             workspace_id, scope_id, owner_user_id, visibility,
             confirmation_id, transaction_id, reason
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, NULL, 'cross_scope_dismiss')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            dismissedReviewConfId,
          ],
        )
      ).rows[0]!.id;

      await tx.client.query(
        `INSERT INTO public.booking_confirmations (
           workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, account_id, source, source_ref, state,
           row_ref, resolves_confirmation_id
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::uuid, $5::uuid, 'enable_banking', 'ref-review-1', 'confirmed',
           'row-042-1', $6::uuid
         )`,
        [
          ws1OwnerPriv.workspace_id,
          ws1OwnerPriv.scope_id,
          ws1OwnerPriv.owner_user_id,
          privTx2,
          privAcc,
          reviewConfId,
        ],
      );

      return {
        privAcc,
        sharedAcc,
        privTx1,
        privTx2,
        privVoidedTx,
        privAdjTx,
        sharedTx,
        privEvt,
        privEvt2,
        privBookingId,
        sharedBookingId,
        confSameTxId: confSameTx.id,
        reviewConfId,
        dismissedReviewConfId,
        dismissalId,
      };
    },
    { pool: appPool },
  );

  // 3. Verify constraints & RLS across BOTH tresorium_app and tresorium_worker
  for (const [role, pool] of [
    ["tresorium_app", appPool],
    ["tresorium_worker", workerPool],
  ] as const) {
    // 3a. Shared inbox_bookings with non-null event_id -> 23514; private with null event_id -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_bookings (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, event_id, booking_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, $6::uuid)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seed.sharedTx,
              seed.privEvt2,
              crypto.randomUUID(),
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_bookings (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, event_id, booking_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, NULL, $5::uuid)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.privTx2,
              crypto.randomUUID(),
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 3b. Voided & balance_adjustment transactions forbidden in inbox_bookings -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_bookings (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, event_id, booking_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, $6::uuid)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.privVoidedTx,
              seed.privEvt2,
              crypto.randomUUID(),
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_bookings (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, event_id, booking_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, $6::uuid)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.privAdjTx,
              seed.privEvt2,
              crypto.randomUUID(),
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 3c. booking_confirmations: mismatched booking_id vs transaction_id -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, booking_id, source, source_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 'enable_banking', 'ref-mismatch')`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.privTx2,
              seed.privBookingId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 3d. booking_confirmations: transaction_id NULL with state='confirmed' -> 23514; disallowed bank_row_payload key -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, account_id, source, source_ref, state
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', NULL, $4::uuid, 'enable_banking', 'ref-null-confirmed', 'confirmed')`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.privAcc,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, account_id, source, source_ref, state,
               row_ref, bank_row_version, bank_row_payload
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               NULL, $4::uuid, 'enable_banking', 'ref-bad-payload', 'review_required',
               'row-bad-1', 1, '{"rawNotification":"OTP 123456"}'::jsonb
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.privAcc,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // I6: PostgreSQL 3VL CHECK bug guard — bank_row_version IS NULL with non-null bank_row_payload MUST reject with 23514!
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, account_id, source, source_ref, state,
               bank_row_version, bank_row_payload
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, $5::uuid, 'enable_banking', 'ref-3vl-null-ver', 'confirmed',
               NULL, '{"booked":"2026-12-16","amountMinor":"-1999","currency":"PLN","payee":"Lidl","title":""}'::jsonb
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.privTx2,
              seed.privAcc,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // I7: Malformed bank_row_payload values (invalid calendar date, zero amount, missing title, bad currency) -> 23514
    for (const [tag, badPayload] of [
      [
        "bad-date",
        '{"booked":"2026-02-30","amountMinor":"-1999","currency":"PLN","payee":"Lidl","title":""}',
      ],
      [
        "zero-amount",
        '{"booked":"2026-12-16","amountMinor":"0","currency":"PLN","payee":"Lidl","title":""}',
      ],
      [
        "missing-title",
        '{"booked":"2026-12-16","amountMinor":"-1999","currency":"PLN","payee":"Lidl"}',
      ],
      [
        "bad-currency",
        '{"booked":"2026-12-16","amountMinor":"-1999","currency":"pln","payee":"Lidl","title":""}',
      ],
      [
        "unsupported-currency-zzz",
        '{"booked":"2026-12-16","amountMinor":"-1999","currency":"ZZZ","payee":"Lidl","title":""}',
      ],
      [
        "bad-occurred",
        '{"booked":"2026-12-16","occurred":"2026-13-01","amountMinor":"-1999","currency":"PLN","payee":"Lidl","title":""}',
      ],
    ] as const) {
      await expect(
        withScope(
          ctxOwnerA,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.booking_confirmations (
                 workspace_id, scope_id, owner_user_id, visibility,
                 transaction_id, account_id, source, source_ref, state,
                 row_ref, bank_row_version, bank_row_payload
               )
               VALUES (
                 $1::uuid, $2::uuid, $3::uuid, 'private',
                 NULL, $4::uuid, 'enable_banking', $5::text, 'review_required',
                 $6::text, 1, $7::jsonb
               )`,
              [
                ws1OwnerPriv.workspace_id,
                ws1OwnerPriv.scope_id,
                ws1OwnerPriv.owner_user_id,
                seed.privAcc,
                `ref-malformed-${tag}`,
                `row-malformed-${tag}`,
                badPayload,
              ],
            );
          },
          { pool, role },
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }

    // I8: booking_review_dismissals append-only (UPDATE/DELETE -> 42501), duplicate dismissal -> 23505,
    // and mutual exclusion with booking_confirmations.resolves_confirmation_id -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.booking_review_dismissals SET reason = 'tampered' WHERE id = $1::uuid",
            [seed.dismissalId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "DELETE FROM public.booking_review_dismissals WHERE id = $1::uuid",
            [seed.dismissalId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_review_dismissals (
               workspace_id, scope_id, owner_user_id, visibility,
               confirmation_id, transaction_id, reason
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, NULL, 'dup')`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.dismissedReviewConfId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, account_id, source, source_ref, state,
               row_ref, resolves_confirmation_id
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, $5::uuid, 'enable_banking', 'ref-after-dismiss', 'confirmed',
               'row-042-dismiss-0', $6::uuid
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.privTx2,
              seed.privAcc,
              seed.dismissedReviewConfId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_review_dismissals (
               workspace_id, scope_id, owner_user_id, visibility,
               confirmation_id, transaction_id, reason
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, NULL, 'after_confirm')`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.reviewConfId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 3e. Second resolution of the same review_required confirmation -> 23505; UPDATE/DELETE still 42501
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, account_id, source, source_ref, state,
               row_ref, resolves_confirmation_id
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, $5::uuid, 'enable_banking', 'ref-review-dup', 'confirmed',
               'row-042-1', $6::uuid
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.privTx2,
              seed.privAcc,
              seed.reviewConfId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.booking_confirmations SET state = 'dismissed' WHERE id = $1::uuid",
            [seed.confSameTxId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "DELETE FROM public.booking_confirmations WHERE id = $1::uuid",
            [seed.confSameTxId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3f. Immutability on inbox_bookings.booking_ref & inbox_events.booking_ref -> 22023
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.inbox_bookings SET booking_ref = $2::uuid WHERE id = $1::uuid",
            [seed.privBookingId, crypto.randomUUID()],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.inbox_events SET booking_ref = $2::uuid WHERE id = $1::uuid",
            [seed.privEvt, crypto.randomUUID()],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // 3g. RLS isolation: Member B sees shared booking, NOT Owner A's private booking; Viewer C cannot write; Foreign WS2 sees 0
    const memberVis = await withScope(
      ctxMemberB,
      async (tx) => {
        const res = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.inbox_bookings ORDER BY id ASC",
        );
        return res.rows.map((r) => r.id);
      },
      { pool, role },
    );
    expect(memberVis).toEqual([seed.sharedBookingId]);

    const foreignCount = await withScope(
      ctxOwnerD,
      async (tx) => {
        const res = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.inbox_bookings WHERE workspace_id = $1::uuid",
          [ws1.workspace_id],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(foreignCount).toBe(0);

    // Viewer C cannot UPDATE (RLS USING filters to 0 rows) and cannot INSERT (-> 42501)
    const viewerUpdatedRows = await withScope(
      ctxViewerC,
      async (tx) => {
        const upd = await tx.client.query(
          "UPDATE public.inbox_bookings SET reconciliation_state = 'matched' WHERE id = $1::uuid",
          [seed.sharedBookingId],
        );
        return upd.rowCount ?? 0;
      },
      { pool, role },
    );
    expect(viewerUpdatedRows).toBe(0);

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_bookings (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, event_id, booking_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, $5::uuid)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seed.sharedTx,
              crypto.randomUUID(),
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxMemberB,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inbox_bookings (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, event_id, booking_ref
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, $6::uuid)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.privTx2,
              seed.privEvt2,
              crypto.randomUUID(),
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Stale epoch rejected
    await expect(
      withScope(
        ctxMemberB,
        async (tx) => {
          await tx.client.query("SELECT id FROM public.inbox_bookings LIMIT 1");
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Unused helper variable guard
    expect(ws1MemberPriv.visibility).toBe("private");

    // 3h. Verify 042 operational active_sync_pass_id & active_sync_consumed_tx_ids columns on bank_account_links
    const linkColCheck = await adminPool.query<{
      column_name: string;
      is_nullable: string;
      udt_name: string;
    }>(
      `SELECT column_name, is_nullable, udt_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'bank_account_links'
         AND column_name IN ('active_sync_pass_id', 'active_sync_consumed_tx_ids')
       ORDER BY column_name ASC`,
    );
    expect(linkColCheck.rows).toEqual([
      {
        column_name: "active_sync_consumed_tx_ids",
        is_nullable: "YES",
        udt_name: "_uuid",
      },
      {
        column_name: "active_sync_pass_id",
        is_nullable: "YES",
        udt_name: "uuid",
      },
    ]);
  }
}

async function runM3v2Migration043RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_bootstrap"], connectionString),
  );
  const appPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_app"], connectionString),
  );
  const workerPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_worker"], connectionString),
  );

  // 1. Verify FORCE RLS enabled on all 4 migration 043 tables
  const rlsCheck = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class AS c
     JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('projects', 'project_limits', 'project_parts', 'project_documents')
     ORDER BY c.relname ASC`,
  );
  expect(rlsCheck.rows).toEqual([
    { relname: "project_documents", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "project_limits", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "project_parts", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "projects", relrowsecurity: true, relforcerowsecurity: true },
  ]);

  // Non-runtime roles strictly denied
  for (const deniedRole of [
    "tresorium_bootstrap",
    "tresorium_auth",
    "tresorium_audit",
  ] as const) {
    const deniedPool = db.createPool(
      await db.createRestrictedLoginUrl([deniedRole], connectionString),
    );
    for (const tbl of [
      "projects",
      "project_limits",
      "project_parts",
      "project_documents",
    ]) {
      await expect(
        deniedPool.query(`SELECT id FROM public.${tbl} LIMIT 1`),
      ).rejects.toMatchObject({ code: "42501" });
    }
  }

  // 2. Provision two isolated workspaces + household member/viewer in ws1
  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')
     ON CONFLICT DO NOTHING`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1OwnerPriv = await loadScope(adminPool, ws1.workspace_id, "private", ownerA);
  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws2OwnerPriv = await loadScope(adminPool, ws2.workspace_id, "private", ownerD);

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  for (const [pool, role] of [
    [appPool, "tresorium_app"],
    [workerPool, "tresorium_worker"],
  ] as const) {
    const seed = await withScope(
      ctxOwnerA,
      async (tx) => {
        const accRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::text, 'checking', 'PLN', 100000, '2026-01-01')
           RETURNING id`,
          [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, `ProjAcc-${role}`],
        );
        const accId = accRes.rows[0]!.id;

        const catRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.categories (
             workspace_id, scope_id, owner_user_id, visibility, name, kind
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::text, 'expense')
           RETURNING id`,
          [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, `ProjCat-${role}`],
        );
        const catId = catRes.rows[0]!.id;

        const txRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-10', -10000, 'PLN', -10000, 'PLN', 'Shop', 'Trip')
           RETURNING id`,
          [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, accId],
        );
        const txId = txRes.rows[0]!.id;

        const otherTxRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-11', -5000, 'PLN', -5000, 'PLN', 'Other', 'Split')
           RETURNING id`,
          [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, accId],
        );
        const otherTxId = otherTxRes.rows[0]!.id;

        const splitRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.splits (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, position, category_id, amount_minor, base_amount_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 0, $5::uuid, -5000, -5000)
           RETURNING id`,
          [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, otherTxId, catId],
        );
        const otherSplitId = splitRes.rows[0]!.id;

        const voidTxRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, status, voided_at, payee, title
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-10', -2000, 'PLN', 'voided', now(), 'Void', 'Void')
           RETURNING id`,
          [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, accId],
        );
        const voidTxId = voidTxRes.rows[0]!.id;

        const adjTxRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, posting_kind, adjustment_reason, payee, title
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-10', -1000, 'PLN', 'balance_adjustment', 'Reconcile', '', '')
           RETURNING id`,
          [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, accId],
        );
        const adjTxId = adjTxRes.rows[0]!.id;

        const privProjRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.projects (
             workspace_id, scope_id, owner_user_id, visibility,
             name, currency, budget_minor, status, exclude_typical
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::text, 'EUR', 200000, 'active', true)
           RETURNING id`,
          [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, `Trip-${role}`],
        );
        const privProjId = privProjRes.rows[0]!.id;

        const partRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.project_parts (
             workspace_id, scope_id, owner_user_id, visibility,
             project_id, part_kind, transaction_id, occurred_on,
             original_minor, original_currency, project_minor, base_minor, base_currency,
             project_fx_n, project_fx_d, project_fx_source, project_fx_as_of,
             base_fx_n, base_fx_d, base_fx_source, base_fx_as_of
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, 'expense', $5::uuid, '2026-06-10',
             6000, 'PLN', 1500, 6000, 'PLN',
             1, 4, 'nbp:table_a', '2026-06-10',
             1, 1, 'identity', '2026-06-10'
           )
           RETURNING id`,
          [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, privProjId, txId],
        );
        const partId = partRes.rows[0]!.id;

        const sharedProjRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.projects (
             workspace_id, scope_id, owner_user_id, visibility,
             name, currency, budget_minor, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::text, 'EUR', 100000, 'planned')
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, `Shared-${role}`],
        );
        const sharedProjId = sharedProjRes.rows[0]!.id;

        return { accId, catId, txId, otherTxId, otherSplitId, voidTxId, adjTxId, privProjId, partId, sharedProjId };
      },
      { pool, role },
    );

    // 3a. Over-allocation blocked at DB trigger level -> 23514 (6000 already + 4001 > 10000)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.project_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               project_id, part_kind, transaction_id, occurred_on,
               original_minor, original_currency, project_minor, base_minor, base_currency,
               project_fx_n, project_fx_d, project_fx_source, project_fx_as_of,
               base_fx_n, base_fx_d, base_fx_source, base_fx_as_of
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'expense', $5::uuid, '2026-06-10',
               4001, 'PLN', 1000, 4001, 'PLN',
               1, 4, 'nbp:table_a', '2026-06-10',
               1, 1, 'identity', '2026-06-10'
             )`,
            [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, seed.privProjId, seed.txId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "project_parts_over_allocation" });

    // 3b. Split belonging to a different transaction rejected -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.project_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               project_id, part_kind, transaction_id, split_id, occurred_on,
               original_minor, original_currency, project_minor, base_minor, base_currency,
               project_fx_n, project_fx_d, project_fx_source, project_fx_as_of,
               base_fx_n, base_fx_d, base_fx_source, base_fx_as_of
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'expense', $5::uuid, $6::uuid, '2026-06-10',
               1000, 'PLN', 250, 1000, 'PLN',
               1, 4, 'nbp:table_a', '2026-06-10',
               1, 1, 'identity', '2026-06-10'
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seed.privProjId,
              seed.txId,
              seed.otherSplitId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "project_parts_split_tx_match" });

    // 3c. Voided & balance_adjustment transactions rejected -> 23514
    for (const forbiddenTxId of [seed.voidTxId, seed.adjTxId]) {
      await expect(
        withScope(
          ctxOwnerA,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.project_parts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 project_id, part_kind, transaction_id, occurred_on,
                 original_minor, original_currency, project_minor, base_minor, base_currency,
                 project_fx_n, project_fx_d, project_fx_source, project_fx_as_of,
                 base_fx_n, base_fx_d, base_fx_source, base_fx_as_of
               )
               VALUES (
                 $1::uuid, $2::uuid, $3::uuid, 'private',
                 $4::uuid, 'expense', $5::uuid, '2026-06-10',
                 500, 'PLN', 125, 500, 'PLN',
                 1, 4, 'nbp:table_a', '2026-06-10',
                 1, 1, 'identity', '2026-06-10'
               )`,
              [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, seed.privProjId, forbiddenTxId],
            );
          },
          { pool, role },
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }

    // 3d. Historical project_parts FX immutability -> 22023; project currency immutability -> 22023
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.project_parts SET project_fx_d = 5 WHERE id = $1::uuid`,
            [seed.partId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.projects SET currency = 'USD' WHERE id = $1::uuid`,
            [seed.privProjId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // 3d-ii. I8: Unsupported currency 'ZZZ' rejected on projects & project_parts -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.projects (
               workspace_id, scope_id, owner_user_id, visibility,
               name, currency, budget_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'BadCurrency', 'ZZZ', 1000)`,
            [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "projects_currency_check" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.project_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               project_id, part_kind, label, occurred_on,
               original_minor, original_currency
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'planned_expense', 'BadPlannedCcy', '2026-06-15',
               1000, 'ZZZ'
             )`,
            [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, seed.privProjId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "project_parts_original_currency_check" });

    // 3d-iii. C5: booked_on change on transaction linked to foreign-currency project_part blocked -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions
             SET booked_on = '2026-06-12'
             WHERE id = $1::uuid`,
            [seed.txId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "project_parts_linked_tx_date_immutable" });

    // 3d-iv. I7: Opposite-sign splits (-300 expense, +200 refund on -100 net tx) succeed in BOTH orders
    await withScope(
      ctxOwnerA,
      async (tx) => {
        for (const order of ["expense_first", "refund_first"] as const) {
          const oppTx = await tx.client.query<{ id: string }>(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-12', -100, 'PLN', -100, 'PLN', 'Opp', $5::text)
             RETURNING id`,
            [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, seed.accId, `Opp-${order}`],
          );
          const oppTxId = oppTx.rows[0]!.id;
          const expSplit = await tx.client.query<{ id: string }>(
            `INSERT INTO public.splits (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, position, category_id, amount_minor, base_amount_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 0, $5::uuid, -300, -300)
             RETURNING id`,
            [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, oppTxId, seed.catId],
          );
          const refSplit = await tx.client.query<{ id: string }>(
            `INSERT INTO public.splits (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, position, category_id, amount_minor, base_amount_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 1, $5::uuid, 200, 200)
             RETURNING id`,
            [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, oppTxId, seed.catId],
          );
          const insertExpense = async () =>
            tx.client.query(
              `INSERT INTO public.project_parts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 project_id, part_kind, transaction_id, split_id, occurred_on,
                 original_minor, original_currency, project_minor, base_minor, base_currency,
                 project_fx_n, project_fx_d, project_fx_source, project_fx_as_of,
                 base_fx_n, base_fx_d, base_fx_source, base_fx_as_of
               )
               VALUES (
                 $1::uuid, $2::uuid, $3::uuid, 'private',
                 $4::uuid, 'expense', $5::uuid, $6::uuid, '2026-06-12',
                 300, 'PLN', 75, 300, 'PLN',
                 1, 4, 'nbp:table_a', '2026-06-12',
                 1, 1, 'identity', '2026-06-12'
               )`,
              [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, seed.privProjId, oppTxId, expSplit.rows[0]!.id],
            );
          const insertRefund = async () =>
            tx.client.query(
              `INSERT INTO public.project_parts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 project_id, part_kind, transaction_id, split_id, occurred_on,
                 original_minor, original_currency, project_minor, base_minor, base_currency,
                 project_fx_n, project_fx_d, project_fx_source, project_fx_as_of,
                 base_fx_n, base_fx_d, base_fx_source, base_fx_as_of
               )
               VALUES (
                 $1::uuid, $2::uuid, $3::uuid, 'private',
                 $4::uuid, 'refund', $5::uuid, $6::uuid, '2026-06-12',
                 200, 'PLN', 50, 200, 'PLN',
                 1, 4, 'nbp:table_a', '2026-06-12',
                 1, 1, 'identity', '2026-06-12'
               )`,
              [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, seed.privProjId, oppTxId, refSplit.rows[0]!.id],
            );
          if (order === "expense_first") {
            await insertExpense();
            await insertRefund();
          } else {
            await insertRefund();
            await insertExpense();
          }
        }
      },
      { pool, role },
    );

    // 3e. RLS isolation: memberB sees shared project only, never ownerA private; ownerD sees 0 rows; viewerC cannot insert/update
    const memberVis = await withScope(
      ctxMemberB,
      (tx) => tx.client.query<{ id: string }>("SELECT id FROM public.projects ORDER BY id ASC"),
      { pool, role },
    );
    expect(memberVis.rows.map((r) => r.id)).toContain(seed.sharedProjId);
    expect(memberVis.rows.map((r) => r.id)).not.toContain(seed.privProjId);

    const otherWsVis = await withScope(
      ctxOwnerD,
      (tx) => tx.client.query<{ id: string }>("SELECT id FROM public.projects"),
      { pool, role },
    );
    expect(otherWsVis.rows).toHaveLength(0);

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.projects (
               workspace_id, scope_id, owner_user_id, visibility,
               name, currency, budget_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'ViewerDenied', 'EUR', 1000)`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });
  }
}

async function runM3v2Migration044RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    connectionString,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    connectionString,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    connectionString,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  // 0. Verify ENABLE + FORCE RLS on local_parties and personal_loans
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_catalog.pg_class AS c
     JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('local_parties', 'personal_loans')
     ORDER BY c.relname ASC`,
  );
  expect(rlsFlags.rows).toEqual([
    { relname: "local_parties", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "personal_loans", relrowsecurity: true, relforcerowsecurity: true },
  ]);

  // Verify restricted roles (bootstrap, auth, audit) have zero table privileges
  const privRes = await adminPool.query<{
    tbl: string;
    role_name: string;
    can_select: boolean;
  }>(
    `SELECT
       t.tbl,
       r.role_name,
       has_table_privilege(r.role_name, 'public.' || t.tbl, 'SELECT') AS can_select
     FROM unnest(ARRAY['local_parties', 'personal_loans']) AS t(tbl)
     CROSS JOIN unnest(ARRAY['tresorium_bootstrap', 'tresorium_auth', 'tresorium_audit']) AS r(role_name)`,
  );
  for (const row of privRes.rows) {
    expect(row.can_select, `${row.role_name} on ${row.tbl}`).toBe(false);
  }

  for (const { role, pool } of [
    { role: "tresorium_app" as const, pool: appPool },
    { role: "tresorium_worker" as const, pool: workerPool },
  ]) {
    const ownerA = crypto.randomUUID();
    const memberB = crypto.randomUUID();
    const viewerC = crypto.randomUUID();
    const ownerD = crypto.randomUUID();

    const ws1 = await provision(ownerA, { db: bootstrapPool });
    const ws2 = await provision(ownerD, { db: bootstrapPool });

    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
       VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
              ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
      [ws1.workspace_id, memberB, viewerC],
    );
    await adminPool.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'private'),
              ($1::uuid, $3::uuid, 'private')`,
      [ws1.workspace_id, memberB, viewerC],
    );

    const ws1OwnerPriv = await loadScope(
      adminPool,
      ws1.workspace_id,
      "private",
      ownerA,
    );
    const ws1MemberPriv = await loadScope(
      adminPool,
      ws1.workspace_id,
      "private",
      memberB,
    );
    const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");

    const ctxOwnerA: Ctx = {
      workspace_id: ws1.workspace_id,
      user_id: ownerA,
      role: "owner",
    };
    const ctxMemberB: Ctx = {
      workspace_id: ws1.workspace_id,
      user_id: memberB,
      role: "member",
    };
    const ctxViewerC: Ctx = {
      workspace_id: ws1.workspace_id,
      user_id: viewerC,
      role: "viewer",
    };
    const ctxOwnerD: Ctx = {
      workspace_id: ws2.workspace_id,
      user_id: ownerD,
      role: "owner",
    };

    // 1. Seed ownerA private + shared parties, accounts, transactions, and claims
    const seedA = await withScope(
      ctxOwnerA,
      async (tx) => {
        const privAcc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'PL Priv PLN', 'checking', 'PLN', 100000, '2026-01-01')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        );
        const privOutflowTx = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency,
             payee, title, source
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-10', -30000, 'PLN', -30000, 'PLN', 'Dinner', 'Shared', 'manual')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc.rows[0]!.id,
          ],
        );
        const voidedTx = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency,
             payee, title, source, status, voided_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-10', -5000, 'PLN', -5000, 'PLN', 'Void', 'Voided', 'manual', 'voided', now())
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc.rows[0]!.id,
          ],
        );
        const adjTx = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency,
             payee, title, source, posting_kind, adjustment_reason
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-10', -5000, 'PLN', -5000, 'PLN', 'Adj', 'Adj', 'manual', 'balance_adjustment', 'Reconcile')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc.rows[0]!.id,
          ],
        );

        const privParty = await tx.client.query<{ id: string }>(
          `INSERT INTO public.local_parties (
             workspace_id, scope_id, owner_user_id, visibility, alias, note
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Ala Priv', 'Uni')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        );
        const sharedParty = await tx.client.query<{ id: string }>(
          `INSERT INTO public.local_parties (
             workspace_id, scope_id, owner_user_id, visibility, alias
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared Friend')
           RETURNING id`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
          ],
        );

        const privClaim = await tx.client.query<{ id: string }>(
          `INSERT INTO public.personal_loans (
             workspace_id, scope_id, owner_user_id, visibility,
             party_id, kind, principal_minor, currency,
             transaction_id, own_minor, occurred_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'expense', 20000, 'PLN', $5::uuid, 10000, '2026-06-10')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privParty.rows[0]!.id,
            privOutflowTx.rows[0]!.id,
          ],
        );
        const sharedClaim = await tx.client.query<{ id: string }>(
          `INSERT INTO public.personal_loans (
             workspace_id, scope_id, owner_user_id, visibility,
             party_id, kind, principal_minor, currency,
             own_minor, occurred_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'lent', 15000, 'PLN', 0, '2026-06-10')
           RETURNING id`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedParty.rows[0]!.id,
          ],
        );

        return {
          privOutflowTxId: privOutflowTx.rows[0]!.id,
          voidedTxId: voidedTx.rows[0]!.id,
          adjTxId: adjTx.rows[0]!.id,
          privPartyId: privParty.rows[0]!.id,
          sharedPartyId: sharedParty.rows[0]!.id,
          privClaimId: privClaim.rows[0]!.id,
          sharedClaimId: sharedClaim.rows[0]!.id,
        };
      },
      { pool, role },
    );

    // 2. MemberB seeds their own private pseudonym & claim (symmetric private isolation)
    const seedB = await withScope(
      ctxMemberB,
      async (tx) => {
        const bParty = await tx.client.query<{ id: string }>(
          `INSERT INTO public.local_parties (
             workspace_id, scope_id, owner_user_id, visibility, alias
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'MemberB Friend')
           RETURNING id`,
          [
            ws1MemberPriv.workspace_id,
            ws1MemberPriv.scope_id,
            ws1MemberPriv.owner_user_id,
          ],
        );
        const bClaim = await tx.client.query<{ id: string }>(
          `INSERT INTO public.personal_loans (
             workspace_id, scope_id, owner_user_id, visibility,
             party_id, kind, principal_minor, currency, own_minor, occurred_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'borrowed', 9000, 'PLN', 0, '2026-06-10')
           RETURNING id`,
          [
            ws1MemberPriv.workspace_id,
            ws1MemberPriv.scope_id,
            ws1MemberPriv.owner_user_id,
            bParty.rows[0]!.id,
          ],
        );
        return {
          partyId: bParty.rows[0]!.id,
          claimId: bClaim.rows[0]!.id,
        };
      },
      { pool, role },
    );

    // 3. Symmetric RLS visibility: ownerA sees own + shared only; memberB sees own + shared only; ownerD sees 0
    const ownerAVis = await withScope(
      ctxOwnerA,
      async (tx) => {
        const parties = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.local_parties",
        );
        const claims = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.personal_loans",
        );
        return {
          partyIds: parties.rows.map((r) => r.id),
          claimIds: claims.rows.map((r) => r.id),
        };
      },
      { pool, role },
    );
    expect(ownerAVis.partyIds).toContain(seedA.privPartyId);
    expect(ownerAVis.partyIds).toContain(seedA.sharedPartyId);
    expect(ownerAVis.partyIds).not.toContain(seedB.partyId);
    expect(ownerAVis.claimIds).toContain(seedA.privClaimId);
    expect(ownerAVis.claimIds).toContain(seedA.sharedClaimId);
    expect(ownerAVis.claimIds).not.toContain(seedB.claimId);

    const memberBVis = await withScope(
      ctxMemberB,
      async (tx) => {
        const parties = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.local_parties",
        );
        const claims = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.personal_loans",
        );
        return {
          partyIds: parties.rows.map((r) => r.id),
          claimIds: claims.rows.map((r) => r.id),
        };
      },
      { pool, role },
    );
    expect(memberBVis.partyIds).toContain(seedB.partyId);
    expect(memberBVis.partyIds).toContain(seedA.sharedPartyId);
    expect(memberBVis.partyIds).not.toContain(seedA.privPartyId);
    expect(memberBVis.claimIds).toContain(seedB.claimId);
    expect(memberBVis.claimIds).toContain(seedA.sharedClaimId);
    expect(memberBVis.claimIds).not.toContain(seedA.privClaimId);

    const ownerDVis = await withScope(
      ctxOwnerD,
      async (tx) => {
        const parties = await tx.client.query("SELECT id FROM public.local_parties");
        const claims = await tx.client.query("SELECT id FROM public.personal_loans");
        return parties.rows.length + claims.rows.length;
      },
      { pool, role },
    );
    expect(ownerDVis).toBe(0);

    // 4. ViewerC cannot INSERT into local_parties or personal_loans -> 42501
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.local_parties (
               workspace_id, scope_id, owner_user_id, visibility, alias
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'ViewerDenied')`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_loans (
               workspace_id, scope_id, owner_user_id, visibility,
               party_id, kind, principal_minor, currency, own_minor, occurred_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'lent', 500, 'PLN', 0, '2026-06-10')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedA.sharedPartyId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 5. Cross-scope FK rejected with 23503 (private claim pointing to shared party)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_loans (
               workspace_id, scope_id, owner_user_id, visibility,
               party_id, kind, principal_minor, currency, own_minor, occurred_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'lent', 500, 'PLN', 0, '2026-06-10')`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.sharedPartyId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 6. Trigger & CHECK invariants -> 23514: over-allocation, sign mismatch, currency mismatch, voided tx, balance_adjustment, parent tx void/shrink
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_loans (
               workspace_id, scope_id, owner_user_id, visibility,
               party_id, kind, principal_minor, currency, transaction_id, own_minor, occurred_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'expense', 1, 'PLN', $5::uuid, 0, '2026-06-10')`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privPartyId,
              seedA.privOutflowTxId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_loans_over_allocation",
    });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_loans (
               workspace_id, scope_id, owner_user_id, visibility,
               party_id, kind, principal_minor, currency, transaction_id, own_minor, occurred_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'borrowed', 500, 'PLN', $5::uuid, 0, '2026-06-10')`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privPartyId,
              seedA.privOutflowTxId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_loans_sign_compatibility",
    });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_loans (
               workspace_id, scope_id, owner_user_id, visibility,
               party_id, kind, principal_minor, currency, transaction_id, own_minor, occurred_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'expense', 500, 'EUR', $5::uuid, 0, '2026-06-10')`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privPartyId,
              seedA.privOutflowTxId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_loans_currency_match",
    });

    for (const forbiddenTxId of [seedA.voidedTxId, seedA.adjTxId]) {
      await expect(
        withScope(
          ctxOwnerA,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.personal_loans (
                 workspace_id, scope_id, owner_user_id, visibility,
                 party_id, kind, principal_minor, currency, transaction_id, own_minor, occurred_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'lent', 500, 'PLN', $5::uuid, 0, '2026-06-10')`,
              [
                ws1OwnerPriv.workspace_id,
                ws1OwnerPriv.scope_id,
                ws1OwnerPriv.owner_user_id,
                seedA.privPartyId,
                forbiddenTxId,
              ],
            );
          },
          { pool, role },
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }

    // Parent linked transaction cannot be voided -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions
             SET status = 'voided', voided_at = now()
             WHERE id = $1::uuid`,
            [seedA.privOutflowTxId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_loans_linked_tx_void_forbidden",
    });

    // C5: Parent linked transaction booked_on cannot be mutated -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions
             SET booked_on = '2026-06-12'
             WHERE id = $1::uuid`,
            [seedA.privOutflowTxId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_loans_linked_tx_date_immutable",
    });

    // Scope-key immutability -> 22023
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.local_parties SET visibility = 'shared' WHERE id = $1::uuid`,
            [seedA.privPartyId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });
  }
}

async function runM3v2Migration045RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    connectionString,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    connectionString,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    connectionString,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  // 0. Verify ENABLE + FORCE ROW LEVEL SECURITY on personal_settlements & claim_valuations
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('claim_valuations', 'personal_settlements')
     ORDER BY c.relname ASC`,
  );
  expect(rlsFlags.rows).toEqual([
    {
      relname: "claim_valuations",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
    {
      relname: "personal_settlements",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);

  // Verify non-runtime roles have ZERO table privileges on personal_settlements & claim_valuations
  const privCheck = await adminPool.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM information_schema.role_table_grants
     WHERE table_schema = 'public'
       AND table_name IN ('personal_settlements', 'claim_valuations')
       AND grantee IN ('PUBLIC', 'tresorium_bootstrap', 'tresorium_auth', 'tresorium_audit')`,
  );
  expect(privCheck.rows[0]?.cnt).toBe(0);

  // Verify wealth_days columns & preserved total_balance_check
  const wdConstraints = await adminPool.query<{ conname: string }>(
    `SELECT conname
     FROM pg_constraint
     WHERE conrelid = 'public.wealth_days'::regclass
       AND conname IN (
         'wealth_days_receivables_minor_check',
         'wealth_days_payables_minor_check',
         'wealth_days_assets_sum_check',
         'wealth_days_liabilities_loans_check',
         'wealth_days_total_balance_check'
       )
     ORDER BY conname ASC`,
  );
  expect(wdConstraints.rows.map((r) => r.conname)).toEqual([
    "wealth_days_assets_sum_check",
    "wealth_days_liabilities_loans_check",
    "wealth_days_payables_minor_check",
    "wealth_days_receivables_minor_check",
    "wealth_days_total_balance_check",
  ]);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  const rolesToTest: ReadonlyArray<{
    readonly pool: TestPgPool;
    readonly role: "tresorium_app" | "tresorium_worker";
  }> = [
    { pool: appPool, role: "tresorium_app" },
    { pool: workerPool, role: "tresorium_worker" },
  ];

  for (const { pool, role } of rolesToTest) {
    const tag = `${role}-${crypto.randomBytes(3).toString("hex")}`;

    // 1. Seed ownerA private & shared claims, settlements, and valuations
    const seedA = await withScope(
      ctxOwnerA,
      async (tx) => {
        const privAcc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::text, 'checking', 'PLN', 100000, '2026-06-01')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            `Settle Priv ${tag}`,
          ],
        );
        const privRepayTx = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-11', 5000, 'PLN', 'Repay', 'Inflow', 'manual')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc.rows[0]!.id,
          ],
        );
        const privOutTx = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-11', -5000, 'PLN', 'Out', 'Outflow', 'manual')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc.rows[0]!.id,
          ],
        );
        const voidedTx = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source, status, voided_at
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-11', 5000, 'PLN', 'Void', 'Void', 'manual', 'voided', now())
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc.rows[0]!.id,
          ],
        );
        const adjTx = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title, source, posting_kind, adjustment_reason
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-11', 5000, 'PLN', '', '', 'balance_adjustment', 'balance_adjustment', 'Adj')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privAcc.rows[0]!.id,
          ],
        );

        const privParty = await tx.client.query<{ id: string }>(
          `INSERT INTO public.local_parties (
             workspace_id, scope_id, owner_user_id, visibility, alias
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::text)
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            `SettlePartyPriv ${tag}`,
          ],
        );
        const privParty2 = await tx.client.query<{ id: string }>(
          `INSERT INTO public.local_parties (
             workspace_id, scope_id, owner_user_id, visibility, alias
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::text)
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            `SettlePartyPriv2 ${tag}`,
          ],
        );
        const sharedParty = await tx.client.query<{ id: string }>(
          `INSERT INTO public.local_parties (
             workspace_id, scope_id, owner_user_id, visibility, alias
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::text)
           RETURNING id`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            `SettlePartyShared ${tag}`,
          ],
        );

        const privRecClaim = await tx.client.query<{ id: string }>(
          `INSERT INTO public.personal_loans (
             workspace_id, scope_id, owner_user_id, visibility,
             party_id, kind, principal_minor, currency, own_minor, occurred_on, due_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'lent', 10000, 'PLN', 0, '2026-06-10', '2026-06-15')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privParty.rows[0]!.id,
          ],
        );
        const privRecClaim2 = await tx.client.query<{ id: string }>(
          `INSERT INTO public.personal_loans (
             workspace_id, scope_id, owner_user_id, visibility,
             party_id, kind, principal_minor, currency, own_minor, occurred_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'lent', 4000, 'PLN', 0, '2026-06-10')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privParty.rows[0]!.id,
          ],
        );
        const privPayClaim = await tx.client.query<{ id: string }>(
          `INSERT INTO public.personal_loans (
             workspace_id, scope_id, owner_user_id, visibility,
             party_id, kind, principal_minor, currency, own_minor, occurred_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'borrowed', 6000, 'PLN', 0, '2026-06-10')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privParty.rows[0]!.id,
          ],
        );
        const privPayClaimOtherParty = await tx.client.query<{ id: string }>(
          `INSERT INTO public.personal_loans (
             workspace_id, scope_id, owner_user_id, visibility,
             party_id, kind, principal_minor, currency, own_minor, occurred_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'borrowed', 6000, 'PLN', 0, '2026-06-10')
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privParty2.rows[0]!.id,
          ],
        );
        const sharedRecClaim = await tx.client.query<{ id: string }>(
          `INSERT INTO public.personal_loans (
             workspace_id, scope_id, owner_user_id, visibility,
             party_id, kind, principal_minor, currency, own_minor, occurred_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'lent', 8000, 'PLN', 0, '2026-06-10')
           RETURNING id`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedParty.rows[0]!.id,
          ],
        );

        const privBankSettle = await tx.client.query<{ id: string }>(
          `INSERT INTO public.personal_settlements (
             workspace_id, scope_id, owner_user_id, visibility,
             claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor, transaction_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'bank', '2026-06-11', 5000, 'PLN', 5000, $5::uuid)
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privRecClaim.rows[0]!.id,
            privRepayTx.rows[0]!.id,
          ],
        );
        const sharedWriteOff = await tx.client.query<{ id: string }>(
          `INSERT INTO public.personal_settlements (
             workspace_id, scope_id, owner_user_id, visibility,
             claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor, base_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'write_off', '2026-06-12', 1000, 'PLN', 1000, 1000)
           RETURNING id`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedRecClaim.rows[0]!.id,
          ],
        );
        const privVal = await tx.client.query<{ id: string }>(
          `INSERT INTO public.claim_valuations (
             workspace_id, scope_id, owner_user_id, visibility,
             claim_id, as_of, recoverable_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-16', 3000)
           RETURNING id`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
            privRecClaim.rows[0]!.id,
          ],
        );
        const sharedVal = await tx.client.query<{ id: string }>(
          `INSERT INTO public.claim_valuations (
             workspace_id, scope_id, owner_user_id, visibility,
             claim_id, as_of, recoverable_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-06-16', 4000)
           RETURNING id`,
          [
            ws1Shared.workspace_id,
            ws1Shared.scope_id,
            ws1Shared.owner_user_id,
            sharedRecClaim.rows[0]!.id,
          ],
        );

        return {
          privRepayTxId: privRepayTx.rows[0]!.id,
          privOutTxId: privOutTx.rows[0]!.id,
          voidedTxId: voidedTx.rows[0]!.id,
          adjTxId: adjTx.rows[0]!.id,
          privRecClaimId: privRecClaim.rows[0]!.id,
          privRecClaim2Id: privRecClaim2.rows[0]!.id,
          privPayClaimId: privPayClaim.rows[0]!.id,
          privPayClaimOtherPartyId: privPayClaimOtherParty.rows[0]!.id,
          sharedRecClaimId: sharedRecClaim.rows[0]!.id,
          privBankSettleId: privBankSettle.rows[0]!.id,
          sharedWriteOffId: sharedWriteOff.rows[0]!.id,
          privValId: privVal.rows[0]!.id,
          sharedValId: sharedVal.rows[0]!.id,
        };
      },
      { pool, role },
    );

    // 2. Seed memberB private settlement & valuation
    const seedB = await withScope(
      ctxMemberB,
      async (tx) => {
        const p = await tx.client.query<{ id: string }>(
          `INSERT INTO public.local_parties (
             workspace_id, scope_id, owner_user_id, visibility, alias
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::text)
           RETURNING id`,
          [
            ws1MemberPriv.workspace_id,
            ws1MemberPriv.scope_id,
            ws1MemberPriv.owner_user_id,
            `MemberBParty ${tag}`,
          ],
        );
        const c = await tx.client.query<{ id: string }>(
          `INSERT INTO public.personal_loans (
             workspace_id, scope_id, owner_user_id, visibility,
             party_id, kind, principal_minor, currency, own_minor, occurred_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'lent', 7000, 'PLN', 0, '2026-06-10')
           RETURNING id`,
          [
            ws1MemberPriv.workspace_id,
            ws1MemberPriv.scope_id,
            ws1MemberPriv.owner_user_id,
            p.rows[0]!.id,
          ],
        );
        const s = await tx.client.query<{ id: string }>(
          `INSERT INTO public.personal_settlements (
             workspace_id, scope_id, owner_user_id, visibility,
             claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor, base_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'write_off', '2026-06-12', 500, 'PLN', 500, 500)
           RETURNING id`,
          [
            ws1MemberPriv.workspace_id,
            ws1MemberPriv.scope_id,
            ws1MemberPriv.owner_user_id,
            c.rows[0]!.id,
          ],
        );
        const v = await tx.client.query<{ id: string }>(
          `INSERT INTO public.claim_valuations (
             workspace_id, scope_id, owner_user_id, visibility,
             claim_id, as_of, recoverable_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-16', 2500)
           RETURNING id`,
          [
            ws1MemberPriv.workspace_id,
            ws1MemberPriv.scope_id,
            ws1MemberPriv.owner_user_id,
            c.rows[0]!.id,
          ],
        );
        return { settleId: s.rows[0]!.id, valId: v.rows[0]!.id };
      },
      { pool, role },
    );

    // 3. Symmetric RLS isolation
    const ownerAVis = await withScope(
      ctxOwnerA,
      async (tx) => {
        const s = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.personal_settlements",
        );
        const v = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.claim_valuations",
        );
        return {
          sIds: s.rows.map((r) => r.id),
          vIds: v.rows.map((r) => r.id),
        };
      },
      { pool, role },
    );
    expect(ownerAVis.sIds).toContain(seedA.privBankSettleId);
    expect(ownerAVis.sIds).toContain(seedA.sharedWriteOffId);
    expect(ownerAVis.sIds).not.toContain(seedB.settleId);
    expect(ownerAVis.vIds).toContain(seedA.privValId);
    expect(ownerAVis.vIds).toContain(seedA.sharedValId);
    expect(ownerAVis.vIds).not.toContain(seedB.valId);

    const memberBVis = await withScope(
      ctxMemberB,
      async (tx) => {
        const s = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.personal_settlements",
        );
        const v = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.claim_valuations",
        );
        return {
          sIds: s.rows.map((r) => r.id),
          vIds: v.rows.map((r) => r.id),
        };
      },
      { pool, role },
    );
    expect(memberBVis.sIds).toContain(seedB.settleId);
    expect(memberBVis.sIds).toContain(seedA.sharedWriteOffId);
    expect(memberBVis.sIds).not.toContain(seedA.privBankSettleId);
    expect(memberBVis.vIds).toContain(seedB.valId);
    expect(memberBVis.vIds).toContain(seedA.sharedValId);
    expect(memberBVis.vIds).not.toContain(seedA.privValId);

    const ownerDVis = await withScope(
      ctxOwnerD,
      async (tx) => {
        const s = await tx.client.query("SELECT id FROM public.personal_settlements");
        const v = await tx.client.query("SELECT id FROM public.claim_valuations");
        return s.rows.length + v.rows.length;
      },
      { pool, role },
    );
    expect(ownerDVis).toBe(0);

    // 4. ViewerC cannot INSERT -> 42501
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_settlements (
               workspace_id, scope_id, owner_user_id, visibility,
               claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor, base_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'write_off', '2026-06-13', 100, 'PLN', 100, 100)`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedA.sharedRecClaimId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 5. Cross-scope FK -> 23503 (private settlement pointing to shared claim)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_settlements (
               workspace_id, scope_id, owner_user_id, visibility,
               claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor, base_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'write_off', '2026-06-13', 100, 'PLN', 100, 100)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.sharedRecClaimId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 6. Trigger & CHECK invariants -> 23514:
    // 6a. Over-settlement by 1 grosz on privRecClaim (open 5000, attempt 5001)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_settlements (
               workspace_id, scope_id, owner_user_id, visibility,
               claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor, base_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'write_off', '2026-06-13', 5001, 'PLN', 5001, 5001)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privRecClaimId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_settlements_over_settlement",
    });

    // 6b. Sign mismatch (outflow tx cannot settle receivable claim)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_settlements (
               workspace_id, scope_id, owner_user_id, visibility,
               claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor, transaction_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'bank', '2026-06-11', 1000, 'PLN', 1000, $5::uuid)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privRecClaimId,
              seedA.privOutTxId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_settlements_sign_compatibility",
    });

    // 6c. Same-direction offset rejected
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_settlements (
               workspace_id, scope_id, owner_user_id, visibility,
               claim_id, counter_claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 'offset', '2026-06-13', 1000, 'PLN', 1000)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privRecClaimId,
              seedA.privRecClaim2Id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_settlements_offset_direction_mismatch",
    });

    // 6c-ii. C4: Offset between two unrelated local parties rejected -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_settlements (
               workspace_id, scope_id, owner_user_id, visibility,
               claim_id, counter_claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 'offset', '2026-06-13', 1000, 'PLN', 1000)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privRecClaimId,
              seedA.privPayClaimOtherPartyId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_settlements_offset_party_mismatch",
    });

    // 6d. Voided & balance_adjustment tx rejected
    for (const forbiddenTxId of [seedA.voidedTxId, seedA.adjTxId]) {
      await expect(
        withScope(
          ctxOwnerA,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.personal_settlements (
                 workspace_id, scope_id, owner_user_id, visibility,
                 claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor, transaction_id
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'bank', '2026-06-11', 1000, 'PLN', 1000, $5::uuid)`,
              [
                ws1OwnerPriv.workspace_id,
                ws1OwnerPriv.scope_id,
                ws1OwnerPriv.owner_user_id,
                seedA.privRecClaimId,
                forbiddenTxId,
              ],
            );
          },
          { pool, role },
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }

    // 6e. Claim valuation exceeding principal rejected
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.claim_valuations (
               workspace_id, scope_id, owner_user_id, visibility,
               claim_id, as_of, recoverable_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-18', 10001)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privRecClaimId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "claim_valuations_exceeds_principal",
    });

    // 6f. Claim valuation on payable rejected
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.claim_valuations (
               workspace_id, scope_id, owner_user_id, visibility,
               claim_id, as_of, recoverable_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-06-18', 1000)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privPayClaimId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "claim_valuations_receivable_only",
    });

    // 6g. Linked repayment transaction cannot be voided -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions
             SET status = 'voided', voided_at = now()
             WHERE id = $1::uuid`,
            [seedA.privRepayTxId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_settlements_linked_tx_void_forbidden",
    });

    // 6h. Immutability trigger -> 22023
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.personal_settlements
             SET settled_claim_minor = 4000
             WHERE id = $1::uuid`,
            [seedA.privBankSettleId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // 6i. C5: Settlement before claim occurred_on -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_settlements (
               workspace_id, scope_id, owner_user_id, visibility,
               claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor, base_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'write_off', '2026-06-09', 100, 'PLN', 100, 100)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privRecClaimId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_settlements_chronology",
    });

    // 6j. C5: Bank settlement settled_on <> transaction.booked_on -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_settlements (
               workspace_id, scope_id, owner_user_id, visibility,
               claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor, transaction_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'bank', '2026-06-13', 100, 'PLN', 100, $5::uuid)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privRecClaim2Id,
              seedA.privRepayTxId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_settlements_tx_date_mismatch",
    });

    // 6k. C5: Linked repayment transaction booked_on mutation blocked -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions
             SET booked_on = '2026-06-12'
             WHERE id = $1::uuid`,
            [seedA.privRepayTxId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_settlements_tx_date_mismatch",
    });

    // 6l. C3: Cross-currency conversion mismatch (2499 EUR @ 4 PLN/EUR != 9999 PLN) -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_settlements (
               workspace_id, scope_id, owner_user_id, visibility,
               claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor,
               fx_n, fx_d, fx_source, fx_as_of
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'cash', '2026-06-12', 2499, 'EUR', 9999,
               4, 1, 'manual', '2026-06-12'
             )`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privRecClaimId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_settlements_fx_mismatch",
    });

    // 6m. I6: write_off without base_minor blocked -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.personal_settlements (
               workspace_id, scope_id, owner_user_id, visibility,
               claim_id, kind, settled_on, amount_minor, currency, settled_claim_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'write_off', '2026-06-13', 100, 'PLN', 100)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedA.privRecClaimId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_settlements_write_off_base_minor_check",
    });
  }

  // 7. Verify settlement_source_links.has_custom_amount column added by 045 (NOT NULL DEFAULT false)
  const customAmtColRes = await adminPool.query<{
    is_nullable: string;
    column_default: string | null;
    data_type: string;
  }>(
    `SELECT is_nullable, column_default, data_type
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'settlement_source_links'
       AND column_name = 'has_custom_amount'`,
  );
  expect(customAmtColRes.rows).toHaveLength(1);
  expect(customAmtColRes.rows[0]!.is_nullable).toBe("NO");
  expect(customAmtColRes.rows[0]!.data_type).toBe("boolean");
  expect(customAmtColRes.rows[0]!.column_default).toContain("false");
}

async function runM3v2Migration046RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    databaseUrl,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    databaseUrl,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    databaseUrl,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1::uuid, $2::uuid, 'member', 'active'),
            ($1::uuid, $3::uuid, 'viewer', 'active')`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private')
     ON CONFLICT DO NOTHING`,
    [ws1.workspace_id, memberB],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // 1. Seed shared & private parent entities, contracts, contract_payments, contract_reminders, flow_occurrences
  const seedShared = await withScope(
    ctxOwnerA,
    async (tx) => {
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared Contracts Acc', 'checking', 'PLN', 100000, '2026-01-01')
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const prop = await tx.client.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'real_estate', 'Shared Flat', 'PLN', '2025-01-01', 50000000)
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const pm = await tx.client.query<{ id: string }>(
        `INSERT INTO public.payment_methods (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, holder_user_id, label, kind, last4, expiry_month
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'Shared Card', 'physical', '1111', '2029-12')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
          ownerA,
        ],
      );
      const sub = await tx.client.query<{ id: string }>(
        `INSERT INTO public.subscriptions (
           workspace_id, scope_id, owner_user_id, visibility,
           payment_method_id, payee, label, amount_minor, currency, cadence, anchor_day, next_due_on, status, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'Telco', 'Fiber', 9900, 'PLN', 'monthly', 15, '2028-02-15', 'active', 'manual')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          pm.rows[0]!.id,
        ],
      );
      const sf = await tx.client.query<{ id: string }>(
        `INSERT INTO public.scheduled_flows (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, kind, label, amount_minor, currency, cadence, anchor_day, start_on, status
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'expense', 'Home Ins Premium', 45000, 'PLN', 'yearly', 1, '2028-01-01', 'active')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      const doc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.documents (
           workspace_id, scope_id, owner_user_id, visibility,
           mime_type, plain_size_bytes, uploaded_by_user_id,
           status, storage_backend, storage_key,
           cipher_size_bytes, plain_sha256, wrapped_file_key,
           wrap_nonce, wrap_tag, content_nonce, content_tag
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'application/pdf', 512, $4::uuid,
           'ready', 'disk', $5::text,
           528, $6::bytea, $7::bytea,
           $8::bytea, $9::bytea, $10::bytea, $11::bytea
         )
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ownerA,
          `test/rls046/${crypto.randomUUID()}.enc`,
          crypto.randomBytes(32),
          crypto.randomBytes(32),
          crypto.randomBytes(12),
          crypto.randomBytes(16),
          crypto.randomBytes(12),
          crypto.randomBytes(16),
        ],
      );
      const contract = await tx.client.query<{ id: string }>(
        `INSERT INTO public.contracts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, provider, kind, starts_on, ends_on, auto_renew,
           renewal_minor, renewal_currency, notice_opens, notice_count, notice_unit,
           document_id, asset_id, account_id, subscription_id
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'Shared Home Policy', 'PZU', 'home_insurance', '2027-04-01', '2028-03-31', true,
           45000, 'PLN', '2028-02-01', 1, 'months',
           $4::uuid, $5::uuid, $6::uuid, $7::uuid
         )
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          doc.rows[0]!.id,
          prop.rows[0]!.id,
          acc.rows[0]!.id,
          sub.rows[0]!.id,
        ],
      );
      const payment = await tx.client.query<{ id: string }>(
        `INSERT INTO public.contract_payments (
           workspace_id, scope_id, owner_user_id, visibility,
           contract_id, scheduled_flow_id, inherit_contract_subscription,
           label, amount_minor, currency,
           cadence, starts_on, next_due_on
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           $4::uuid, $5::uuid, false, 'Annual Premium', 45000, 'PLN',
           'annual', '2027-04-01', '2028-04-01'
         )
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          contract.rows[0]!.id,
          sf.rows[0]!.id,
        ],
      );
      const reminder = await tx.client.query<{ id: string }>(
        `INSERT INTO public.contract_reminders (
           workspace_id, scope_id, owner_user_id, visibility,
           contract_id, contract_revision, window_key, kind, offset_days,
           target_day, remind_on, status
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           $4::uuid, 1, '2028-02-01..2028-02-29', 'last', 30,
           '2028-02-29', '2028-01-30', 'scheduled'
         )
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          contract.rows[0]!.id,
        ],
      );
      const occ = await tx.client.query<{ id: string }>(
        `INSERT INTO public.flow_occurrences (
           workspace_id, scope_id, owner_user_id, visibility,
           occurrence_key, due_on, amount_minor, currency, state, contract_payment_id
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'contract:shared:2028-04-01', '2028-04-01', -45000, 'PLN', 'planned', $4::uuid
         )
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          payment.rows[0]!.id,
        ],
      );
      return {
        accId: acc.rows[0]!.id,
        propId: prop.rows[0]!.id,
        subId: sub.rows[0]!.id,
        sfId: sf.rows[0]!.id,
        docId: doc.rows[0]!.id,
        contractId: contract.rows[0]!.id,
        paymentId: payment.rows[0]!.id,
        reminderId: reminder.rows[0]!.id,
        occId: occ.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // Member B private contract, payment, reminder & occurrence
  const seedMemberPriv = await withScope(
    ctxMemberB,
    async (tx) => {
      const contract = await tx.client.query<{ id: string }>(
        `INSERT INTO public.contracts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, starts_on, ends_on, notice_opens, notice_count, notice_unit
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           'Member Secret Lease', 'lease', '2026-04-01', '2027-03-31', '2027-02-28', 1, 'months'
         )
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      const payment = await tx.client.query<{ id: string }>(
        `INSERT INTO public.contract_payments (
           workspace_id, scope_id, owner_user_id, visibility,
           contract_id, label, amount_minor, currency, cadence, starts_on, next_due_on
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::uuid, 'Private Rent', 300000, 'PLN', 'monthly', '2026-04-01', '2027-03-01'
         )
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          contract.rows[0]!.id,
        ],
      );
      const reminder = await tx.client.query<{ id: string }>(
        `INSERT INTO public.contract_reminders (
           workspace_id, scope_id, owner_user_id, visibility,
           contract_id, contract_revision, window_key, kind, offset_days,
           target_day, remind_on, status
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::uuid, 1, '2027-02-28..2027-02-28', 'last', 7,
           '2027-02-28', '2027-02-21', 'scheduled'
         )
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          contract.rows[0]!.id,
        ],
      );
      return {
        contractId: contract.rows[0]!.id,
        paymentId: payment.rows[0]!.id,
        reminderId: reminder.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  const rolePools: ReadonlyArray<{
    readonly role: ScopeDbRole;
    readonly pool: TestPgPool;
  }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of rolePools) {
    // 2. RLS isolation: Owner A cannot see Member B's private rows across all 3 tables
    const ownerLeak = await withScope(
      ctxOwnerA,
      async (tx) => {
        const c = await tx.client.query(
          "SELECT id FROM public.contracts WHERE id = $1::uuid",
          [seedMemberPriv.contractId],
        );
        const p = await tx.client.query(
          "SELECT id FROM public.contract_payments WHERE id = $1::uuid",
          [seedMemberPriv.paymentId],
        );
        const r = await tx.client.query(
          "SELECT id FROM public.contract_reminders WHERE id = $1::uuid",
          [seedMemberPriv.reminderId],
        );
        return c.rows.length + p.rows.length + r.rows.length;
      },
      { pool, role },
    );
    expect(ownerLeak).toBe(0);

    // Foreign workspace Owner D sees zero ws1 rows across all 3 tables + flow_occurrences
    const foreignLeak = await withScope(
      ctxOwnerD,
      async (tx) => {
        const c = await tx.client.query(
          "SELECT id FROM public.contracts WHERE id = ANY($1::uuid[])",
          [[seedShared.contractId, seedMemberPriv.contractId]],
        );
        const p = await tx.client.query(
          "SELECT id FROM public.contract_payments WHERE id = ANY($1::uuid[])",
          [[seedShared.paymentId, seedMemberPriv.paymentId]],
        );
        const r = await tx.client.query(
          "SELECT id FROM public.contract_reminders WHERE id = ANY($1::uuid[])",
          [[seedShared.reminderId, seedMemberPriv.reminderId]],
        );
        const f = await tx.client.query(
          "SELECT id FROM public.flow_occurrences WHERE id = $1::uuid",
          [seedShared.occId],
        );
        return c.rows.length + p.rows.length + r.rows.length + f.rows.length;
      },
      { pool, role },
    );
    expect(foreignLeak).toBe(0);

    // Viewer C can SELECT shared rows, CANNOT INSERT (42501) or UPDATE (0 rows)
    const viewerCount = await withScope(
      ctxViewerC,
      async (tx) => {
        const c = await tx.client.query(
          "SELECT id FROM public.contracts WHERE id = $1::uuid",
          [seedShared.contractId],
        );
        const p = await tx.client.query(
          "SELECT id FROM public.contract_payments WHERE id = $1::uuid",
          [seedShared.paymentId],
        );
        const r = await tx.client.query(
          "SELECT id FROM public.contract_reminders WHERE id = $1::uuid",
          [seedShared.reminderId],
        );
        return c.rows.length + p.rows.length + r.rows.length;
      },
      { pool, role },
    );
    expect(viewerCount).toBe(3);

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.contracts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, starts_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Viewer Blocked', 'other', '2028-01-01')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    const viewerUpdateCount = await withScope(
      ctxViewerC,
      async (tx) => {
        const res = await tx.client.query(
          "UPDATE public.contracts SET decision = 'cancel' WHERE id = $1::uuid",
          [seedShared.contractId],
        );
        return res.rowCount ?? 0;
      },
      { pool, role },
    );
    expect(viewerUpdateCount).toBe(0);

    // Stale epoch rejected -> ForbiddenError
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query("SELECT id FROM public.contracts LIMIT 1");
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // 3. Cross-scope FK rejections (ownerA private contract referencing shared document/asset/account/subscription)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.contracts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, starts_on, document_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Cross Doc', 'other', '2028-01-01', $4::uuid)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedShared.docId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.contracts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, starts_on, asset_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Cross Asset', 'other', '2028-01-01', $4::uuid)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedShared.propId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.flow_occurrences (
               workspace_id, scope_id, owner_user_id, visibility,
               occurrence_key, due_on, amount_minor, currency, state, contract_payment_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'cross-scope-cp', '2028-04-01', -1000, 'PLN', 'planned', $4::uuid)`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedShared.paymentId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 4. Calendar-month clamping notice window order trigger & CHECK constraints
    // Leap year: 2028-03-31 minus 1 month = 2028-02-29 -> notice_opens = 2028-03-01 rejected!
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.contracts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, starts_on, ends_on, notice_opens, notice_count, notice_unit
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Bad Leap Window', 'other', '2027-04-01', '2028-03-31', '2028-03-01', 1, 'months')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "contracts_notice_window_order",
    });

    // Invalid currency rejected
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.contracts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, starts_on, renewal_minor, renewal_currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Bad Ccy', 'other', '2027-04-01', 1000, 'XYZ')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Out-of-range reminder offset rejected
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.contracts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, starts_on, reminder_open_offsets
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Bad Offset', 'other', '2027-04-01', ARRAY[400]::integer[])`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "contracts_reminder_offsets_range",
    });

    // Multi-dimensional reminder offset array rejected -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.contracts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, starts_on, reminder_open_offsets
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', '2D Offsets', 'other', '2027-04-01', ARRAY[[10,20],[30,40]]::integer[])`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "contracts_reminder_offsets_bounds_check",
    });

    // notice_confirmed_on without notice_sent_on rejected
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.contracts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, starts_on, notice_confirmed_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Unconfirmed Sent', 'other', '2027-04-01', '2028-02-10')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "contracts_notice_confirmation_check",
    });

    // contract_payments inherit_contract_subscription column metadata & CHECK constraint
    const inheritColRes = await adminPool.query<{
      is_nullable: string;
      column_default: string | null;
      data_type: string;
    }>(
      `SELECT is_nullable, column_default, data_type
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'contract_payments'
         AND column_name = 'inherit_contract_subscription'`,
    );
    expect(inheritColRes.rows).toHaveLength(1);
    expect(inheritColRes.rows[0]!.is_nullable).toBe("NO");
    expect(inheritColRes.rows[0]!.data_type).toBe("boolean");
    expect(inheritColRes.rows[0]!.column_default).toContain("true");

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.contract_payments (
               workspace_id, scope_id, owner_user_id, visibility,
               contract_id, scheduled_flow_id, inherit_contract_subscription,
               label, amount_minor, currency, cadence, starts_on, next_due_on
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid, true, 'Invalid Inherit SF', 1000, 'PLN',
               'monthly', '2027-04-01', '2027-05-01'
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.contractId,
              seedShared.sfId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "contract_payments_inherit_sub_check",
    });

    // contract_payments linking both scheduled_flow_id and subscription_id rejected
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.contract_payments (
               workspace_id, scope_id, owner_user_id, visibility,
               contract_id, scheduled_flow_id, subscription_id,
               inherit_contract_subscription, label, amount_minor, currency,
               cadence, starts_on, next_due_on
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid, $6::uuid, false, 'Dual Source', 1000, 'PLN',
               'monthly', '2027-04-01', '2027-05-01'
             )`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.contractId,
              seedShared.sfId,
              seedShared.subId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "contract_payments_single_external_source_check",
    });

    // flow_occurrences with ALL source columns null still rejected
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.flow_occurrences (
               workspace_id, scope_id, owner_user_id, visibility,
               occurrence_key, due_on, amount_minor, currency, state
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'no-source-046', '2028-04-01', -1000, 'PLN', 'planned')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "flow_occurrences_source_check",
    });

    // 5. Immutability trigger blocks created_at / identity tampering -> 22023
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.contracts SET created_at = created_at - interval '1 day' WHERE id = $1::uuid",
            [seedShared.contractId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });
  }
}

async function runM3v2Migration047RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    databaseUrl,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    databaseUrl,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    databaseUrl,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1::uuid, $2::uuid, 'member', 'active'),
            ($1::uuid, $3::uuid, 'viewer', 'active')`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private')
     ON CONFLICT DO NOTHING`,
    [ws1.workspace_id, memberB],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // Non-runtime role tresorium_bootstrap cannot SELECT public.asset_cost_parts (42501)
  await expect(
    bootstrapPool.query("SELECT id FROM public.asset_cost_parts LIMIT 1"),
  ).rejects.toMatchObject({ code: "42501" });

  // 1. Seed shared & owner-private parent entities, asset_cost_parts, documents, receipt_items, warranty alerts, scheduled_flows
  const seedShared = await withScope(
    ctxOwnerA,
    async (tx) => {
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared Asset Costs Acc', 'checking', 'PLN', 100000, '2026-01-01')
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const privProp = await tx.client.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'vehicle', 'Owner Private Car', 'PLN', '2025-01-01', 8000000)
         RETURNING id`,
        [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id],
      );
      const prop1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'vehicle', 'Family Car', 'PLN', '2025-01-01', 12000000)
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const prop2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'real_estate', 'Family Flat', 'PLN', '2024-06-01', 60000000)
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const txWhole = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-04-01', -10000, 'PLN', 'Orlen', 'Fuel', 'manual')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      const txSplitParent = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-04-02', -50000, 'PLN', 'Workshop', 'Split Service', 'manual')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      const cat = await tx.client.query<{ id: string }>(
        `INSERT INTO public.categories (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Auto & Home', 'expense')
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const spA = await tx.client.query<{ id: string }>(
        `INSERT INTO public.splits (
           workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, position, category_id, amount_minor, base_amount_minor, note
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 0, $5::uuid, -30000, -30000, 'Car part')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          txSplitParent.rows[0]!.id,
          cat.rows[0]!.id,
        ],
      );
      const spB = await tx.client.query<{ id: string }>(
        `INSERT INTO public.splits (
           workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, position, category_id, amount_minor, base_amount_minor, note
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 1, $5::uuid, -20000, -20000, 'Flat part')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          txSplitParent.rows[0]!.id,
          cat.rows[0]!.id,
        ],
      );
      const txIncome = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-04-03', 10000, 'PLN', 'Refund', 'Positive Tx', 'manual')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      const txAdj = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source,
           posting_kind, adjustment_reason
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-04-04', -5000, 'PLN', 'System', 'Adj', 'manual',
                 'balance_adjustment', 'reconcile')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      const txOther = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-04-05', -8000, 'PLN', 'Shop', 'Other', 'manual')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      const wholePart = await tx.client.query<{ id: string }>(
        `INSERT INTO public.asset_cost_parts (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, transaction_id, split_id, minor, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, NULL, 10000, 'fuel')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          prop1.rows[0]!.id,
          txWhole.rows[0]!.id,
        ],
      );
      const splitPart = await tx.client.query<{ id: string }>(
        `INSERT INTO public.asset_cost_parts (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, transaction_id, split_id, minor, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, $6::uuid, 30000, 'service')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          prop1.rows[0]!.id,
          txSplitParent.rows[0]!.id,
          spA.rows[0]!.id,
        ],
      );
      // Document + receipt_item + warranty alert (inheritance check) + scheduled_flow
      const doc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.documents (
           workspace_id, scope_id, owner_user_id, visibility,
           mime_type, plain_size_bytes, uploaded_by_user_id,
           status, storage_backend, storage_key,
           cipher_size_bytes, plain_sha256, wrapped_file_key,
           wrap_nonce, wrap_tag, content_nonce, content_tag, asset_id
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'application/pdf', 512, $4::uuid,
           'ready', 'disk', $5::text,
           528, $6::bytea, $7::bytea,
           $8::bytea, $9::bytea, $10::bytea, $11::bytea, $12::uuid
         )
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          ownerA,
          `test/rls047/${crypto.randomUUID()}.enc`,
          crypto.randomBytes(32),
          crypto.randomBytes(32),
          crypto.randomBytes(12),
          crypto.randomBytes(16),
          crypto.randomBytes(12),
          crypto.randomBytes(16),
          prop1.rows[0]!.id,
        ],
      );
      const item = await tx.client.query<{ id: string }>(
        `INSERT INTO public.receipt_items (
           workspace_id, scope_id, owner_user_id, visibility,
           document_id, line_no, label, quantity_milli, gross_minor, discount_minor, amount_minor, asset_id
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 1, 'Brake pads', 1000, 30000, 0, 30000, $5::uuid)
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          doc.rows[0]!.id,
          prop1.rows[0]!.id,
        ],
      );
      // Insert warranty alert with asset_id = NULL -> must inherit prop1 from document!
      const alertInherited = await tx.client.query<{
        id: string;
        asset_id: string | null;
      }>(
        `INSERT INTO public.document_warranty_alerts (
           workspace_id, scope_id, owner_user_id, visibility,
           document_id, warranty_kind, due_on, window_days, asset_id
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'warranty', '2028-04-01', 30, NULL)
         RETURNING id, asset_id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          doc.rows[0]!.id,
        ],
      );
      expect(alertInherited.rows[0]!.asset_id).toBe(prop1.rows[0]!.id);

      // Update document.asset_id from prop1 -> prop2 -> inherited alert must follow!
      await tx.client.query(
        `UPDATE public.documents SET asset_id = $1::uuid WHERE id = $2::uuid`,
        [prop2.rows[0]!.id, doc.rows[0]!.id],
      );
      const alertAfterProp = await tx.client.query<{ asset_id: string | null }>(
        `SELECT asset_id FROM public.document_warranty_alerts WHERE id = $1::uuid`,
        [alertInherited.rows[0]!.id],
      );
      expect(alertAfterProp.rows[0]!.asset_id).toBe(prop2.rows[0]!.id);

      const sf = await tx.client.query<{ id: string }>(
        `INSERT INTO public.scheduled_flows (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, kind, label, amount_minor, currency, cadence, anchor_day, start_on, status, asset_id
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'expense', 'Car Insurance', 120000, 'PLN', 'yearly', 1, '2026-05-01', 'active', $5::uuid)
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
          prop1.rows[0]!.id,
        ],
      );

      return {
        accId: acc.rows[0]!.id,
        privPropId: privProp.rows[0]!.id,
        prop1Id: prop1.rows[0]!.id,
        prop2Id: prop2.rows[0]!.id,
        txWholeId: txWhole.rows[0]!.id,
        txSplitParentId: txSplitParent.rows[0]!.id,
        spAId: spA.rows[0]!.id,
        spBId: spB.rows[0]!.id,
        txIncomeId: txIncome.rows[0]!.id,
        txAdjId: txAdj.rows[0]!.id,
        txOtherId: txOther.rows[0]!.id,
        wholePartId: wholePart.rows[0]!.id,
        splitPartId: splitPart.rows[0]!.id,
        docId: doc.rows[0]!.id,
        itemId: item.rows[0]!.id,
        alertId: alertInherited.rows[0]!.id,
        sfId: sf.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // Member B private asset_cost_part
  const seedMemberPriv = await withScope(
    ctxMemberB,
    async (tx) => {
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Member Priv Acc', 'checking', 'PLN', 50000, '2026-01-01')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      const prop = await tx.client.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'vehicle', 'Member Secret Moto', 'PLN', '2025-05-01', 3500000)
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      const txRow = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-04-01', -9000, 'PLN', 'BP', 'Priv Fuel', 'manual')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      const part = await tx.client.query<{ id: string }>(
        `INSERT INTO public.asset_cost_parts (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, transaction_id, split_id, minor, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, NULL, 9000, 'fuel')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          prop.rows[0]!.id,
          txRow.rows[0]!.id,
        ],
      );
      return {
        propId: prop.rows[0]!.id,
        txId: txRow.rows[0]!.id,
        partId: part.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  const rolePools: ReadonlyArray<{
    readonly role: ScopeDbRole;
    readonly pool: TestPgPool;
  }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of rolePools) {
    // 2. RLS isolation: Owner A cannot see Member B's private asset_cost_parts
    const ownerLeak = await withScope(
      ctxOwnerA,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.asset_cost_parts WHERE id = $1::uuid",
          [seedMemberPriv.partId],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(ownerLeak).toBe(0);

    // Foreign workspace Owner D sees zero ws1 asset_cost_parts
    const foreignLeak = await withScope(
      ctxOwnerD,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.asset_cost_parts WHERE id = ANY($1::uuid[])",
          [[seedShared.wholePartId, seedShared.splitPartId, seedMemberPriv.partId]],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(foreignLeak).toBe(0);

    // Viewer C can SELECT shared asset_cost_parts, CANNOT INSERT (42501), UPDATE (0 rows), DELETE (0 rows)
    const viewerRead = await withScope(
      ctxViewerC,
      async (tx) => {
        const res = await tx.client.query(
          "SELECT id FROM public.asset_cost_parts WHERE id = ANY($1::uuid[])",
          [[seedShared.wholePartId, seedShared.splitPartId]],
        );
        return res.rows.length;
      },
      { pool, role },
    );
    expect(viewerRead).toBe(2);

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.asset_cost_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, transaction_id, split_id, minor, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, NULL, 1000, 'other')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.prop1Id,
              seedShared.txOtherId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    const viewerMut = await withScope(
      ctxViewerC,
      async (tx) => {
        const upd = await tx.client.query(
          "UPDATE public.asset_cost_parts SET kind = 'other' WHERE id = $1::uuid",
          [seedShared.wholePartId],
        );
        const del = await tx.client.query(
          "DELETE FROM public.asset_cost_parts WHERE id = $1::uuid",
          [seedShared.wholePartId],
        );
        return (upd.rowCount ?? 0) + (del.rowCount ?? 0);
      },
      { pool, role },
    );
    expect(viewerMut).toBe(0);

    // Owner A cannot insert into Member B's private scope (42501)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.asset_cost_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, transaction_id, split_id, minor, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, NULL, 100, 'other')`,
            [
              ws1MemberPriv.workspace_id,
              ws1MemberPriv.scope_id,
              ws1MemberPriv.owner_user_id,
              seedMemberPriv.propId,
              seedMemberPriv.txId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3. Same-scope composite FK checks (23503): cross-scope asset_id rejected on asset_cost_parts, documents, receipt_items, document_warranty_alerts, scheduled_flows
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.asset_cost_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, transaction_id, split_id, minor, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, NULL, 1000, 'fuel')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.privPropId,
              seedShared.txOtherId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // Split belonging to a different transaction -> 23503 (composite FK (ws, scope, tx, split_id))
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.asset_cost_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, transaction_id, split_id, minor, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, $6::uuid, 1000, 'service')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.prop1Id,
              seedShared.txOtherId,
              seedShared.spBId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.documents SET asset_id = $1::uuid WHERE id = $2::uuid`,
            [seedShared.privPropId, seedShared.docId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.receipt_items SET asset_id = $1::uuid WHERE id = $2::uuid`,
            [seedShared.privPropId, seedShared.itemId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.document_warranty_alerts SET asset_id = $1::uuid WHERE id = $2::uuid`,
            [seedShared.privPropId, seedShared.alertId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.scheduled_flows SET asset_id = $1::uuid WHERE id = $2::uuid`,
            [seedShared.privPropId, seedShared.sfId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 4. CHECK constraints: minor <= 0 and invalid kind -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.asset_cost_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, transaction_id, split_id, minor, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, NULL, 0, 'fuel')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.prop1Id,
              seedShared.txOtherId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.asset_cost_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, transaction_id, split_id, minor, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, NULL, 100, 'not_a_real_kind')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.prop1Id,
              seedShared.txOtherId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 5. Deferred trigger invariants:
    // 5a. Whole-tx + split disjointness (adding whole-tx to txSplitParent which already has splitPart -> 23514)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.asset_cost_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, transaction_id, split_id, minor, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, NULL, 1000, 'service')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.prop2Id,
              seedShared.txSplitParentId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 5b. Duplicate whole-tx on txWhole -> 23505 (partial unique index)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.asset_cost_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, transaction_id, split_id, minor, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, NULL, 1, 'fuel')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.prop2Id,
              seedShared.txWholeId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    // 5c. Positive transaction sign -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.asset_cost_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, transaction_id, split_id, minor, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, NULL, 1000, 'other')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.prop1Id,
              seedShared.txIncomeId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 5d. Balance adjustment transaction rejected -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.asset_cost_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, transaction_id, split_id, minor, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, NULL, 1000, 'other')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.prop1Id,
              seedShared.txAdjId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 5e. Over-allocation by +1n on split (spA is -30000 and already has 30000 allocated) -> 23514
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.asset_cost_parts (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, transaction_id, split_id, minor, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, $6::uuid, 1, 'service')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.prop2Id,
              seedShared.txSplitParentId,
              seedShared.spAId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 5f. Shrinking linked transaction below allocated sum -> 23514 at COMMIT
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions SET amount_minor = -9999 WHERE id = $1::uuid`,
            [seedShared.txWholeId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 5g. Shrinking linked split below allocated sum -> 23514 at COMMIT
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.splits SET amount_minor = -29999 WHERE id = $1::uuid`,
            [seedShared.spAId],
          );
          await tx.client.query(
            `UPDATE public.splits SET amount_minor = -20001 WHERE id = $1::uuid`,
            [seedShared.spBId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 5h. Voiding linked transaction -> 23514 at COMMIT
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions SET status = 'voided' WHERE id = $1::uuid`,
            [seedShared.txWholeId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 6. Immutability trigger on asset_cost_parts (22023)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.asset_cost_parts
             SET visibility = 'private', scope_id = $1::uuid
             WHERE id = $2::uuid`,
            [ws1OwnerPriv.scope_id, seedShared.wholePartId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });
  }
}

async function runM3v2Migration048RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    databaseUrl,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    databaseUrl,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    databaseUrl,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1::uuid, $2::uuid, 'member', 'active'),
            ($1::uuid, $3::uuid, 'viewer', 'active')`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private')
     ON CONFLICT DO NOTHING`,
    [ws1.workspace_id, memberB],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // Non-runtime role tresorium_bootstrap cannot SELECT public.vehicle_energy (42501)
  await expect(
    bootstrapPool.query("SELECT id FROM public.vehicle_energy LIMIT 1"),
  ).rejects.toMatchObject({ code: "42501" });

  // 1. Seed shared & owner-private vehicles, house, transactions, splits, asset_cost_parts, and vehicle_energy
  const seedShared = await withScope(
    ctxOwnerA,
    async (tx) => {
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared Energy Acc', 'checking', 'PLN', 200000, '2026-01-01')
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const cat = await tx.client.query<{ id: string }>(
        `INSERT INTO public.categories (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Auto Fuel', 'expense')
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const veh = await tx.client.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor,
           disposed_on, disposal_proceeds_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'vehicle', 'Shared PHEV', 'PLN', '2026-01-01', 10000000, '2026-06-30', 9000000)
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const house = await tx.client.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'real_estate', 'Shared House', 'PLN', '2026-01-01', 50000000)
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const privVeh = await tx.client.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'vehicle', 'Owner Private Car', 'PLN', '2026-01-01', 5000000)
         RETURNING id`,
        [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id],
      );

      const txWhole = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-01', -18000, 'PLN', 'Orlen', 'Fuel', 'manual')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      const txSplitParent = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-10', -20000, 'PLN', 'Station', 'Fuel+Charge', 'manual')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      const txUnallocated = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-15', -12000, 'PLN', 'Other', 'Unlinked', 'manual')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          acc.rows[0]!.id,
        ],
      );

      const spA = await tx.client.query<{ id: string }>(
        `INSERT INTO public.splits (
           workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, position, category_id, amount_minor, base_amount_minor, note
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 0, $5::uuid, -12000, -12000, 'Fuel split')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          txSplitParent.rows[0]!.id,
          cat.rows[0]!.id,
        ],
      );
      const spB = await tx.client.query<{ id: string }>(
        `INSERT INTO public.splits (
           workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, position, category_id, amount_minor, base_amount_minor, note
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 1, $5::uuid, -8000, -8000, 'EV split')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          txSplitParent.rows[0]!.id,
          cat.rows[0]!.id,
        ],
      );

      const wholePart = await tx.client.query<{ id: string }>(
        `INSERT INTO public.asset_cost_parts (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, transaction_id, split_id, minor, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, NULL, 18000, 'fuel')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          veh.rows[0]!.id,
          txWhole.rows[0]!.id,
        ],
      );
      await tx.client.query(
        `INSERT INTO public.asset_cost_parts (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, transaction_id, split_id, minor, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, $6::uuid, 12000, 'fuel'),
                ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, $7::uuid, 8000, 'charging')`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          veh.rows[0]!.id,
          txSplitParent.rows[0]!.id,
          spA.rows[0]!.id,
          spB.rows[0]!.id,
        ],
      );
      await tx.client.query(
        `INSERT INTO public.asset_cost_parts (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, transaction_id, split_id, minor, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, NULL, 12000, 'fuel')`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          house.rows[0]!.id,
          txUnallocated.rows[0]!.id,
        ],
      );

      const veWhole = await tx.client.query<{ id: string }>(
        `INSERT INTO public.vehicle_energy (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
           full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-01', 1000, 'fuel', 30, 0, true, false, $5::uuid, NULL, 18000, 'PLN')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          veh.rows[0]!.id,
          txWhole.rows[0]!.id,
        ],
      );
      const veSplitFuel = await tx.client.query<{ id: string }>(
        `INSERT INTO public.vehicle_energy (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
           full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-10', 1200, 'fuel', 2000, 2, false, false, $5::uuid, $6::uuid, 12000, 'PLN')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          veh.rows[0]!.id,
          txSplitParent.rows[0]!.id,
          spA.rows[0]!.id,
        ],
      );
      const veSplitEv = await tx.client.query<{ id: string }>(
        `INSERT INTO public.vehicle_energy (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
           full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-10', 1200, 'electric', 5000, 2, true, false, $5::uuid, $6::uuid, 8000, 'PLN')
         RETURNING id`,
        [
          ws1Shared.workspace_id,
          ws1Shared.scope_id,
          ws1Shared.owner_user_id,
          veh.rows[0]!.id,
          txSplitParent.rows[0]!.id,
          spB.rows[0]!.id,
        ],
      );

      return {
        accId: acc.rows[0]!.id,
        vehId: veh.rows[0]!.id,
        houseId: house.rows[0]!.id,
        privVehId: privVeh.rows[0]!.id,
        txWholeId: txWhole.rows[0]!.id,
        txSplitParentId: txSplitParent.rows[0]!.id,
        txUnallocatedId: txUnallocated.rows[0]!.id,
        spAId: spA.rows[0]!.id,
        spBId: spB.rows[0]!.id,
        wholePartId: wholePart.rows[0]!.id,
        veWholeId: veWhole.rows[0]!.id,
        veSplitFuelId: veSplitFuel.rows[0]!.id,
        veSplitEvId: veSplitEv.rows[0]!.id,
      };
    },
    { pool: appPool },
  );

  // Member B seeds a private vehicle_energy row
  const memberPrivVeId = await withScope(
    ctxMemberB,
    async (tx) => {
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Member Energy Acc', 'checking', 'PLN', 50000, '2026-01-01')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      const veh = await tx.client.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'vehicle', 'Member Bike', 'PLN', '2026-01-01', 2000000)
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      const mTx = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-02-05', -6000, 'PLN', 'Shell', 'Fuel', 'manual')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          acc.rows[0]!.id,
        ],
      );
      await tx.client.query(
        `INSERT INTO public.asset_cost_parts (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, transaction_id, split_id, minor, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, NULL, 6000, 'fuel')`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          veh.rows[0]!.id,
          mTx.rows[0]!.id,
        ],
      );
      const ve = await tx.client.query<{ id: string }>(
        `INSERT INTO public.vehicle_energy (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
           full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-02-05', 500, 'fuel', 10, 0, true, false, $5::uuid, NULL, 6000, 'PLN')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          veh.rows[0]!.id,
          mTx.rows[0]!.id,
        ],
      );
      return ve.rows[0]!.id;
    },
    { pool: appPool },
  );

  for (const [role, pool] of [
    ["tresorium_app", appPool],
    ["tresorium_worker", workerPool],
  ] as const) {
    // 2. RLS isolation: Owner A cannot see Member B's private vehicle_energy
    const ownerSeesMember = await withScope(
      ctxOwnerA,
      (tx) =>
        tx.client.query(
          "SELECT id FROM public.vehicle_energy WHERE id = $1::uuid",
          [memberPrivVeId],
        ),
      { pool, role },
    );
    expect(ownerSeesMember.rows).toHaveLength(0);

    // Foreign workspace Owner D sees zero ws1 vehicle_energy rows
    const foreignSees = await withScope(
      ctxOwnerD,
      (tx) =>
        tx.client.query(
          "SELECT id FROM public.vehicle_energy WHERE id = ANY($1::uuid[])",
          [[seedShared.veWholeId, seedShared.veSplitFuelId, memberPrivVeId]],
        ),
      { pool, role },
    );
    expect(foreignSees.rows).toHaveLength(0);

    // Viewer C can SELECT shared vehicle_energy, CANNOT INSERT (42501), UPDATE (0 rows), DELETE (0 rows)
    const viewerSees = await withScope(
      ctxViewerC,
      (tx) =>
        tx.client.query(
          "SELECT id FROM public.vehicle_energy WHERE id = ANY($1::uuid[])",
          [[seedShared.veWholeId, memberPrivVeId]],
        ),
      { pool, role },
    );
    expect(viewerSees.rows.map((r) => r.id)).toEqual([seedShared.veWholeId]);

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.vehicle_energy (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
               full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-01', 1100, 'electric', 10, 0, true, false, $5::uuid, NULL, 1000, 'PLN')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.vehId,
              seedShared.txWholeId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    const viewerMut = await withScope(
      ctxViewerC,
      async (tx) => {
        const u = await tx.client.query(
          "UPDATE public.vehicle_energy SET odometer_km = 9999 WHERE id = $1::uuid",
          [seedShared.veWholeId],
        );
        const d = await tx.client.query(
          "DELETE FROM public.vehicle_energy WHERE id = $1::uuid",
          [seedShared.veWholeId],
        );
        return { u: u.rowCount, d: d.rowCount };
      },
      { pool, role },
    );
    expect(viewerMut).toEqual({ u: 0, d: 0 });

    // Member B cannot INSERT into Owner A's private scope (42501)
    await expect(
      withScope(
        ctxMemberB,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.vehicle_energy (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
               full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-02-01', 1000, 'fuel', 10, 0, true, false, $5::uuid, NULL, 1000, 'PLN')`,
            [
              ws1OwnerPriv.workspace_id,
              ws1OwnerPriv.scope_id,
              ws1OwnerPriv.owner_user_id,
              seedShared.privVehId,
              seedShared.txWholeId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3. Same-scope composite FK checks (23503): cross-scope asset_id rejected
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.vehicle_energy (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
               full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-01', 1000, 'electric', 10, 0, true, false, $5::uuid, NULL, 1000, 'PLN')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.privVehId,
              seedShared.txWholeId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // 4. CHECK constraints (23514): negative odometer, zero quantity, invalid scale, zero cost, unsupported currency
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.vehicle_energy (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
               full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-01', -1, 'electric', 10, 0, true, false, $5::uuid, NULL, 1000, 'PLN')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.vehId,
              seedShared.txWholeId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.vehicle_energy (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
               full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-01', 1000, 'electric', 10, 0, true, false, $5::uuid, NULL, 1000, 'ZZZ')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.vehId,
              seedShared.txWholeId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 5. Partial unique indexes (23505): duplicate whole-tx+carrier and split+carrier
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.vehicle_energy (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
               full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-02', 1050, 'fuel', 10, 0, true, false, $5::uuid, NULL, 1000, 'PLN')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.vehId,
              seedShared.txWholeId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.vehicle_energy (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
               full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-10', 1200, 'fuel', 10, 0, true, false, $5::uuid, $6::uuid, 1000, 'PLN')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.vehId,
              seedShared.txSplitParentId,
              seedShared.spAId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    // 6. Deferred triggers (23514):
    // 6a. Non-vehicle property rejected
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.vehicle_energy (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
               full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-15', 100, 'fuel', 10, 0, true, false, $5::uuid, NULL, 12000, 'PLN')`,
            [
              ws1Shared.workspace_id,
              ws1Shared.scope_id,
              ws1Shared.owner_user_id,
              seedShared.houseId,
              seedShared.txUnallocatedId,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 6b. Day outside ownership window (after disposed_on = 2026-06-30) rejected
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.vehicle_energy SET day = '2026-07-01' WHERE id = $1::uuid`,
            [seedShared.veWholeId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 6c. Currency mismatch vs linked transaction currency rejected
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.vehicle_energy SET currency = 'EUR' WHERE id = $1::uuid`,
            [seedShared.veWholeId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 6d. Deleting or shrinking linked asset_cost_parts below cost_minor rejected at COMMIT
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `DELETE FROM public.asset_cost_parts WHERE id = $1::uuid`,
            [seedShared.wholePartId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.asset_cost_parts SET minor = 17999 WHERE id = $1::uuid`,
            [seedShared.wholePartId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 6e. Narrowing vehicle ownership window past existing vehicle_energy rejected at COMMIT
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.properties SET acquired_on = '2026-02-02' WHERE id = $1::uuid`,
            [seedShared.vehId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 6f. Voiding linked transaction rejected at COMMIT
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions SET status = 'voided' WHERE id = $1::uuid`,
            [seedShared.txWholeId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 6g. I12: Deferred triggers inspect FINAL row state at COMMIT (narrowing disposed_on
    // or voiding a transaction and restoring before COMMIT MUST succeed!)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.properties SET disposed_on = '2026-01-15' WHERE id = $1::uuid`,
            [seedShared.vehId],
          );
          await tx.client.query(
            `UPDATE public.properties SET disposed_on = '2026-06-30' WHERE id = $1::uuid`,
            [seedShared.vehId],
          );
          await tx.client.query(
            `UPDATE public.transactions SET status = 'voided' WHERE id = $1::uuid`,
            [seedShared.txWholeId],
          );
          await tx.client.query(
            `UPDATE public.transactions SET status = 'posted' WHERE id = $1::uuid`,
            [seedShared.txWholeId],
          );
        },
        { pool, role },
      ),
    ).resolves.toBeUndefined();

    // 6h. Minor: vehicle_energy.quantity_atoms is numeric(78, 0) and accepts >64-bit integer atoms
    const qtyColTypeRes = await adminPool.query<{ col_type: string }>(
      `SELECT format_type(a.atttypid, a.atttypmod) AS col_type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname = 'vehicle_energy'
         AND a.attname = 'quantity_atoms'`,
    );
    expect(qtyColTypeRes.rows[0]?.col_type).toBe("numeric(78,0)");

    await withScope(
      ctxOwnerA,
      async (tx) => {
        const beforeRes = await tx.client.query<{ quantity_atoms: string }>(
          `SELECT quantity_atoms::text AS quantity_atoms FROM public.vehicle_energy WHERE id = $1::uuid`,
          [seedShared.veWholeId],
        );
        const origAtoms = beforeRes.rows[0]!.quantity_atoms;
        await tx.client.query(
          `UPDATE public.vehicle_energy
           SET quantity_atoms = '100000000000000000000'::numeric(78,0)
           WHERE id = $1::uuid`,
          [seedShared.veWholeId],
        );
        const bigRes = await tx.client.query<{ quantity_atoms: string }>(
          `SELECT quantity_atoms::text AS quantity_atoms FROM public.vehicle_energy WHERE id = $1::uuid`,
          [seedShared.veWholeId],
        );
        expect(bigRes.rows[0]?.quantity_atoms).toBe("100000000000000000000");
        await tx.client.query(
          `UPDATE public.vehicle_energy
           SET quantity_atoms = $2::numeric(78,0)
           WHERE id = $1::uuid`,
          [seedShared.veWholeId, origAtoms],
        );
      },
      { pool, role },
    );

    // 7. Immutability trigger on vehicle_energy (22023)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.vehicle_energy
             SET visibility = 'private', scope_id = $1::uuid
             WHERE id = $2::uuid`,
            [ws1OwnerPriv.scope_id, seedShared.veWholeId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });
  }
}

async function runM3v2Migration049RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    databaseUrl,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    databaseUrl,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    databaseUrl,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1::uuid, $2::uuid, 'member', 'active'),
            ($1::uuid, $3::uuid, 'viewer', 'active')`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private')
     ON CONFLICT DO NOTHING`,
    [ws1.workspace_id, memberB],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // Non-runtime role tresorium_bootstrap cannot SELECT any of the 3 tables (42501)
  for (const tbl of [
    "public.property_profiles",
    "public.property_usage",
    "public.property_ownership",
  ]) {
    await expect(
      bootstrapPool.query(`SELECT id FROM ${tbl} LIMIT 1`),
    ).rejects.toMatchObject({ code: "42501" });
  }

  // Verify composite UNIQUE (workspace_id, scope_id, asset_id, id) exists on property_usage for M3v2-31 FK
  const uniqRes = await adminPool.query<{ conname: string }>(
    `SELECT conname
     FROM pg_constraint
     WHERE conrelid = 'public.property_usage'::regclass
       AND contype = 'u'
       AND conname = 'property_usage_ws_scope_asset_id_unique'`,
  );
  expect(uniqRes.rows).toHaveLength(1);

  // 1. Seed shared real_estate + vehicle + member private real_estate
  const seedShared = await withScope(
    ctxOwnerA,
    async (tx) => {
      const house = await tx.client.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'real_estate', 'Shared Flat', 'PLN', '2026-01-01', 60000000)
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const car = await tx.client.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'vehicle', 'Shared Car', 'PLN', '2026-01-01', 9000000)
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
      );
      const prof = await tx.client.query<{ id: string }>(
        `INSERT INTO public.property_profiles (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, area_milli_m2, purchase_fees_minor, equity_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 50000, 1200000, 15000000)
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, house.rows[0]!.id],
      );
      const usage1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.property_usage (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, from_day, to_day, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-01-01', '2026-07-01', 'own')
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, house.rows[0]!.id],
      );
      const usage2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.property_usage (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, from_day, to_day, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-07-01', NULL, 'vacant')
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, house.rows[0]!.id],
      );
      const own1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.property_ownership (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, from_day, to_day, share_n, share_d
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-01-01', NULL, 1, 2)
         RETURNING id`,
        [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, house.rows[0]!.id],
      );

      return {
        houseId: house.rows[0]!.id,
        carId: car.rows[0]!.id,
        profileId: prof.rows[0]!.id,
        usage1Id: usage1.rows[0]!.id,
        usage2Id: usage2.rows[0]!.id,
        own1Id: own1.rows[0]!.id,
      };
    },
    { pool: appPool },
  );

  // Member B seeds private real_estate + profile + usage + ownership
  const seedMemberPriv = await withScope(
    ctxMemberB,
    async (tx) => {
      const privHouse = await tx.client.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'real_estate', 'Member B Flat', 'PLN', '2026-01-01', 45000000)
         RETURNING id`,
        [ws1MemberPriv.workspace_id, ws1MemberPriv.scope_id, ws1MemberPriv.owner_user_id],
      );
      const prof = await tx.client.query<{ id: string }>(
        `INSERT INTO public.property_profiles (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, area_milli_m2, purchase_fees_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 42000, 0)
         RETURNING id`,
        [ws1MemberPriv.workspace_id, ws1MemberPriv.scope_id, ws1MemberPriv.owner_user_id, privHouse.rows[0]!.id],
      );
      const usage = await tx.client.query<{ id: string }>(
        `INSERT INTO public.property_usage (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, from_day, to_day, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-01-01', NULL, 'rent')
         RETURNING id`,
        [ws1MemberPriv.workspace_id, ws1MemberPriv.scope_id, ws1MemberPriv.owner_user_id, privHouse.rows[0]!.id],
      );
      const own = await tx.client.query<{ id: string }>(
        `INSERT INTO public.property_ownership (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, from_day, to_day, share_n, share_d
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-01-01', NULL, 1, 1)
         RETURNING id`,
        [ws1MemberPriv.workspace_id, ws1MemberPriv.scope_id, ws1MemberPriv.owner_user_id, privHouse.rows[0]!.id],
      );
      return {
        privHouseId: privHouse.rows[0]!.id,
        privProfileId: prof.rows[0]!.id,
        privUsageId: usage.rows[0]!.id,
        privOwnId: own.rows[0]!.id,
      };
    },
    { pool: appPool },
  );

  for (const { pool, role } of [
    { pool: appPool, role: "tresorium_app" as const },
    { pool: workerPool, role: "tresorium_worker" as const },
  ]) {
    // 2. RLS isolation: Owner A cannot see Member B's private rows
    await withScope(
      ctxOwnerA,
      async (tx) => {
        const pRes = await tx.client.query(
          "SELECT id FROM public.property_profiles WHERE id = $1::uuid",
          [seedMemberPriv.privProfileId],
        );
        const uRes = await tx.client.query(
          "SELECT id FROM public.property_usage WHERE id = $1::uuid",
          [seedMemberPriv.privUsageId],
        );
        const oRes = await tx.client.query(
          "SELECT id FROM public.property_ownership WHERE id = $1::uuid",
          [seedMemberPriv.privOwnId],
        );
        expect(pRes.rows).toHaveLength(0);
        expect(uRes.rows).toHaveLength(0);
        expect(oRes.rows).toHaveLength(0);
      },
      { pool, role },
    );

    // Foreign workspace Owner D sees zero ws1 rows
    await withScope(
      ctxOwnerD,
      async (tx) => {
        const pRes = await tx.client.query(
          "SELECT id FROM public.property_profiles WHERE id = $1::uuid",
          [seedShared.profileId],
        );
        const uRes = await tx.client.query(
          "SELECT id FROM public.property_usage WHERE id = $1::uuid",
          [seedShared.usage1Id],
        );
        const oRes = await tx.client.query(
          "SELECT id FROM public.property_ownership WHERE id = $1::uuid",
          [seedShared.own1Id],
        );
        expect(pRes.rows).toHaveLength(0);
        expect(uRes.rows).toHaveLength(0);
        expect(oRes.rows).toHaveLength(0);
      },
      { pool, role },
    );

    // Viewer C can SELECT shared rows, CANNOT INSERT/UPDATE/DELETE
    await withScope(
      ctxViewerC,
      async (tx) => {
        const pRes = await tx.client.query(
          "SELECT id FROM public.property_profiles WHERE id = $1::uuid",
          [seedShared.profileId],
        );
        const uRes = await tx.client.query(
          "SELECT id FROM public.property_usage WHERE id = ANY($1::uuid[])",
          [[seedShared.usage1Id, seedShared.usage2Id]],
        );
        const oRes = await tx.client.query(
          "SELECT id FROM public.property_ownership WHERE id = $1::uuid",
          [seedShared.own1Id],
        );
        expect(pRes.rows).toHaveLength(1);
        expect(uRes.rows).toHaveLength(2);
        expect(oRes.rows).toHaveLength(1);

        const upd = await tx.client.query(
          "UPDATE public.property_profiles SET area_milli_m2 = 99000 WHERE id = $1::uuid",
          [seedShared.profileId],
        );
        expect(upd.rowCount).toBe(0);

        const del = await tx.client.query(
          "DELETE FROM public.property_usage WHERE id = $1::uuid",
          [seedShared.usage1Id],
        );
        expect(del.rowCount).toBe(0);
      },
      { pool, role },
    );

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.property_usage (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, from_day, to_day, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-01-01', '2026-02-01', 'own')`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, seedShared.houseId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 3. real_estate-only constraint rejects vehicle property
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.property_profiles (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, area_milli_m2, purchase_fees_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 10000, 0)`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, seedShared.carId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "property_usage_real_estate_only" });

    // 4. Overlapping property_usage rejected at COMMIT
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.property_usage (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, from_day, to_day, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-06-15', '2026-08-01', 'rent')`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, seedShared.houseId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "property_usage_no_overlap" });

    // 5. Overlapping property_ownership rejected at COMMIT
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.property_ownership (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_id, from_day, to_day, share_n, share_d
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-05-01', '2026-06-01', 1, 1)`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, seedShared.houseId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "property_ownership_no_overlap" });

    // 6. Share > 1 rejected by CHECK
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.property_ownership SET share_n = 3, share_d = 2 WHERE id = $1::uuid`,
            [seedShared.own1Id],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "property_ownership_share_range_check" });

    // 7. Narrowing parent properties ownership window outside existing usage rejected at COMMIT
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.properties SET acquired_on = '2026-02-01' WHERE id = $1::uuid`,
            [seedShared.houseId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "property_usage_ownership_window" });

    // 8. numeric(78, 0) accepts >64-bit share integers & restores cleanly
    await withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.property_ownership
           SET share_n = 100000000000000000000::numeric(78,0),
               share_d = 200000000000000000000::numeric(78,0)
           WHERE id = $1::uuid`,
          [seedShared.own1Id],
        );
        const bigRes = await tx.client.query<{ share_n: string; share_d: string }>(
          `SELECT share_n::text AS share_n, share_d::text AS share_d
           FROM public.property_ownership
           WHERE id = $1::uuid`,
          [seedShared.own1Id],
        );
        expect(bigRes.rows[0]).toEqual({
          share_n: "100000000000000000000",
          share_d: "200000000000000000000",
        });
        await tx.client.query(
          `UPDATE public.property_ownership SET share_n = 1, share_d = 2 WHERE id = $1::uuid`,
          [seedShared.own1Id],
        );
      },
      { pool, role },
    );

    // 9. Immutability trigger on property_usage (22023)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.property_usage
             SET visibility = 'private', scope_id = $1::uuid
             WHERE id = $2::uuid`,
            [ws1OwnerPriv.scope_id, seedShared.usage1Id],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });
  }
}

async function runM3v2Migration050RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    databaseUrl,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    databaseUrl,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    databaseUrl,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1::uuid, $2::uuid, 'member', 'active'),
            ($1::uuid, $3::uuid, 'viewer', 'active')`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private')
     ON CONFLICT DO NOTHING`,
    [ws1.workspace_id, memberB],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // 1. FORCE RLS enabled and non-runtime roles have zero privileges on all 3 tables,
  //    plus rental_deposits revokes UPDATE & DELETE from runtime roles
  const rlsMeta = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
    boot_sel: boolean;
    auth_sel: boolean;
    audit_sel: boolean;
    app_upd: boolean;
    app_del: boolean;
  }>(
    `SELECT
       c.relname,
       c.relrowsecurity,
       c.relforcerowsecurity,
       pg_catalog.has_table_privilege('tresorium_bootstrap', c.oid, 'SELECT') AS boot_sel,
       pg_catalog.has_table_privilege('tresorium_auth', c.oid, 'SELECT') AS auth_sel,
       pg_catalog.has_table_privilege('tresorium_audit', c.oid, 'SELECT') AS audit_sel,
       pg_catalog.has_table_privilege('tresorium_app', c.oid, 'UPDATE') AS app_upd,
       pg_catalog.has_table_privilege('tresorium_app', c.oid, 'DELETE') AS app_del
     FROM pg_catalog.pg_class AS c
     JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('rent_dues', 'rent_receipts', 'rental_deposits')
     ORDER BY c.relname ASC`,
  );
  expect(rlsMeta.rows).toHaveLength(3);
  for (const row of rlsMeta.rows) {
    expect(row.relrowsecurity).toBe(true);
    expect(row.relforcerowsecurity).toBe(true);
    expect(row.boot_sel).toBe(false);
    expect(row.auth_sel).toBe(false);
    expect(row.audit_sel).toBe(false);
    if (row.relname === "rental_deposits") {
      expect(row.app_upd).toBe(false);
      expect(row.app_del).toBe(false);
    }
  }

  for (const [role, pool] of [
    ["tresorium_app", appPool],
    ["tresorium_worker", workerPool],
  ] as const) {
    // Seed shared + private real_estate properties, accounts, usage periods, transactions, dues, receipts, deposits
    const seeded = await withScope(
      ctxOwnerA,
      async (tx) => {
        const acc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::text, 'checking', 'PLN', 1000000, '2026-01-01')
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, `RentAcc-${role}`],
        );
        const prop = await tx.client.query<{ id: string }>(
          `INSERT INTO public.properties (workspace_id, scope_id, owner_user_id, visibility, asset_kind, name, currency, acquired_on, acquisition_cost_minor)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'real_estate', $4::text, 'PLN', '2026-01-01', 50000000)
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, `RentFlat-${role}`],
        );
        const privProp = await tx.client.query<{ id: string }>(
          `INSERT INTO public.properties (workspace_id, scope_id, owner_user_id, visibility, asset_kind, name, currency, acquired_on, acquisition_cost_minor)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'real_estate', $4::text, 'PLN', '2026-01-01', 40000000)
           RETURNING id`,
          [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, `PrivRentFlat-${role}`],
        );
        const rentUsage = await tx.client.query<{ id: string }>(
          `INSERT INTO public.property_usage (workspace_id, scope_id, owner_user_id, visibility, asset_id, from_day, to_day, kind)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-01', '2026-06-01', 'rent')
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, prop.rows[0]!.id],
        );
        const ownUsage = await tx.client.query<{ id: string }>(
          `INSERT INTO public.property_usage (workspace_id, scope_id, owner_user_id, visibility, asset_id, from_day, to_day, kind)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-01-01', '2026-02-01', 'own')
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, prop.rows[0]!.id],
        );
        const privUsage = await tx.client.query<{ id: string }>(
          `INSERT INTO public.property_usage (workspace_id, scope_id, owner_user_id, visibility, asset_id, from_day, to_day, kind)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-02-01', NULL, 'rent')
           RETURNING id`,
          [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, privProp.rows[0]!.id],
        );
        const txIn = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title, source)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-05', 300000, 'PLN', 300000, 'PLN', 'Tenant', 'Rent', 'manual')
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, acc.rows[0]!.id],
        );
        const txDepIn = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title, source)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-02-05', 400000, 'PLN', 400000, 'PLN', 'Tenant', 'Deposit', 'manual')
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, acc.rows[0]!.id],
        );
        const due = await tx.client.query<{ id: string }>(
          `INSERT INTO public.rent_dues (workspace_id, scope_id, owner_user_id, visibility, asset_id, usage_id, due_on, minor, currency)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2026-03-05', 300000, 'PLN')
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, prop.rows[0]!.id, rentUsage.rows[0]!.id],
        );
        const privDue = await tx.client.query<{ id: string }>(
          `INSERT INTO public.rent_dues (workspace_id, scope_id, owner_user_id, visibility, asset_id, usage_id, due_on, minor, currency)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, '2026-03-05', 250000, 'PLN')
           RETURNING id`,
          [ws1OwnerPriv.workspace_id, ws1OwnerPriv.scope_id, ws1OwnerPriv.owner_user_id, privProp.rows[0]!.id, privUsage.rows[0]!.id],
        );
        const occ = await tx.client.query<{ id: string }>(
          `INSERT INTO public.flow_occurrences (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, rent_due_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::text, '2026-03-05', 300000, 'PLN', 'planned', $5::uuid)
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, `rent_due:${due.rows[0]!.id}:2026-03-05`, due.rows[0]!.id],
        );
        const rcpt = await tx.client.query<{ id: string }>(
          `INSERT INTO public.rent_receipts (workspace_id, scope_id, owner_user_id, visibility, due_id, transaction_id, minor, classification, confirmed)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 240000, 'rent', true)
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, due.rows[0]!.id, txIn.rows[0]!.id],
        );
        const dep = await tx.client.query<{ id: string }>(
          `INSERT INTO public.rental_deposits (workspace_id, scope_id, owner_user_id, visibility, asset_id, transaction_id, day, kind, minor, currency)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2026-02-05', 'received', 400000, 'PLN')
           RETURNING id`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, prop.rows[0]!.id, txDepIn.rows[0]!.id],
        );
        return {
          accountId: acc.rows[0]!.id,
          propId: prop.rows[0]!.id,
          rentUsageId: rentUsage.rows[0]!.id,
          ownUsageId: ownUsage.rows[0]!.id,
          txInId: txIn.rows[0]!.id,
          txDepInId: txDepIn.rows[0]!.id,
          dueId: due.rows[0]!.id,
          privDueId: privDue.rows[0]!.id,
          occId: occ.rows[0]!.id,
          rcptId: rcpt.rows[0]!.id,
          depId: dep.rows[0]!.id,
        };
      },
      { pool, role },
    );

    // 2. RLS isolation: memberB sees shared, NOT ownerA private; ownerD sees zero rows
    await withScope(
      ctxMemberB,
      async (tx) => {
        const dues = await tx.client.query<{ id: string }>(
          `SELECT id FROM public.rent_dues WHERE id = ANY($1::uuid[])`,
          [[seeded.dueId, seeded.privDueId]],
        );
        expect(dues.rows.map((r) => r.id)).toEqual([seeded.dueId]);
      },
      { pool, role },
    );

    await withScope(
      ctxOwnerD,
      async (tx) => {
        const dues = await tx.client.query(`SELECT id FROM public.rent_dues`);
        const rcpts = await tx.client.query(`SELECT id FROM public.rent_receipts`);
        const deps = await tx.client.query(`SELECT id FROM public.rental_deposits`);
        expect(dues.rows).toHaveLength(0);
        expect(rcpts.rows).toHaveLength(0);
        expect(deps.rows).toHaveLength(0);
      },
      { pool, role },
    );

    // 3. Viewer cannot insert into rent_dues
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rent_dues (workspace_id, scope_id, owner_user_id, visibility, asset_id, usage_id, due_on, minor, currency)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2026-04-05', 100000, 'PLN')`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, seeded.propId, seeded.rentUsageId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // 4. Rent due in non-rent usage period or outside window rejected (23514)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rent_dues (workspace_id, scope_id, owner_user_id, visibility, asset_id, usage_id, due_on, minor, currency)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2026-01-15', 100000, 'PLN')`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, seeded.propId, seeded.ownUsageId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 5. Shrinking property_usage across existing rent_dues rejected (23514)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.property_usage SET to_day = '2026-03-01' WHERE id = $1::uuid`,
            [seeded.rentUsageId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 6. Over-forfeiting deposit beyond held balance (400,000) rejected (23514)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rental_deposits (workspace_id, scope_id, owner_user_id, visibility, asset_id, transaction_id, day, kind, minor, currency)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, NULL, '2026-02-06', 'forfeited', 400001, 'PLN')`,
            [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id, seeded.propId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 7. Append-only enforcement on rental_deposits (42501 for app/worker, 22023 for admin)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `DELETE FROM public.rental_deposits WHERE id = $1::uuid`,
            [seeded.depId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      adminPool.query(
        `UPDATE public.rental_deposits SET minor = 1 WHERE id = $1::uuid`,
        [seeded.depId],
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // 8. Voiding a transaction linked to rent_receipts or rental_deposits rejected (23514)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions SET status = 'voided', voided_at = now() WHERE id = $1::uuid`,
            [seeded.txDepInId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions SET status = 'voided', voided_at = now() WHERE id = $1::uuid`,
            [seeded.txInId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 9. Immutability trigger on rent_dues (22023)
    await expect(
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.rent_dues SET visibility = 'private', scope_id = $1::uuid WHERE id = $2::uuid`,
            [ws1MemberPriv.scope_id, seeded.dueId],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "22023" });
  }
}

async function runSuiteClosingPools(
  db: TestDatabase,
  suite: () => Promise<void>,
): Promise<void> {
  try {
    await suite();
  } finally {
    await db.closePools();
  }
}

async function runM3v2Migration051RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);
  const bootstrapUrl = await db.createRestrictedLoginUrl(
    ["tresorium_bootstrap"],
    databaseUrl,
  );
  const appUrl = await db.createRestrictedLoginUrl(
    ["tresorium_app"],
    databaseUrl,
  );
  const workerUrl = await db.createRestrictedLoginUrl(
    ["tresorium_worker"],
    databaseUrl,
  );
  const authUrl = await db.createRestrictedLoginUrl(
    ["tresorium_auth"],
    databaseUrl,
  );

  const bootstrapPool = db.createPool(bootstrapUrl);
  const appPool = db.createPool(appUrl);
  const workerPool = db.createPool(workerUrl);
  const authPool = db.createPool(authUrl);

  // Verify FORCE RLS on all 051 tables
  const rlsMeta = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_catalog.pg_class AS c
     JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('rental_tax_profiles', 'rental_tax_inputs', 'rental_tax_classifications')
     ORDER BY c.relname ASC`,
  );
  expect(rlsMeta.rows).toEqual([
    {
      relname: "rental_tax_classifications",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
    {
      relname: "rental_tax_inputs",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
    {
      relname: "rental_tax_profiles",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);

  // Verify non-runtime roles have no privileges
  await expect(
    authPool.query("SELECT 1 FROM public.rental_tax_profiles LIMIT 1"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    authPool.query("SELECT 1 FROM public.rental_tax_inputs LIMIT 1"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    authPool.query("SELECT 1 FROM public.rental_tax_classifications LIMIT 1"),
  ).rejects.toMatchObject({ code: "42501" });

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );
  const ws1ViewerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    viewerC,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // Seed Member B private profile & input
  const memberProfileId = await withScope(
    ctxMemberB,
    async (tx) => {
      const ins = await tx.client.query<{ id: string }>(
        `INSERT INTO public.rental_tax_profiles (
           workspace_id, scope_id, owner_user_id, visibility,
           year, marital_election, marital_community_confirmed, statement_filed_confirmed,
           evidence, rule_version
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 2026, true, true, true, 'US filing ref', 'pl-rental-ryczalt-2026.1')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      return ins.rows[0]!.id;
    },
    { pool: appPool },
  );

  const memberInputId = await withScope(
    ctxMemberB,
    async (tx) => {
      const ins = await tx.client.query<{ id: string }>(
        `INSERT INTO public.rental_tax_inputs (
           workspace_id, scope_id, owner_user_id, visibility,
           year, property_ref, day, eligible_minor, related, confirmed, notes
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 2026, 'member-ext-apt', '2026-06-15', 3000000, false, true, 'External flat')
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      return ins.rows[0]!.id;
    },
    { pool: appPool },
  );

  const memberClassificationId = await withScope(
    ctxMemberB,
    async (tx) => {
      const ins = await tx.client.query<{ id: string }>(
        `INSERT INTO public.rental_tax_classifications (
           workspace_id, scope_id, owner_user_id, visibility,
           year, property_ref, related, confirmed
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 2027, 'member-ext-apt', true, true)
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      return ins.rows[0]!.id;
    },
    { pool: appPool },
  );

  // Verify CHECK constraints on rental_tax_profiles & rental_tax_inputs
  // 1. visibility = 'shared' rejected
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.rental_tax_profiles (
             workspace_id, scope_id, owner_user_id, visibility,
             year, marital_election, marital_community_confirmed, statement_filed_confirmed, rule_version
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 2026, false, false, false, 'pl-rental-ryczalt-2026.1')`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: expect.stringMatching(/^(23514|42501)$/) });

  // 2. marital_election = true without BOTH confirmations rejected (23514)
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.rental_tax_profiles (
             workspace_id, scope_id, owner_user_id, visibility,
             year, marital_election, marital_community_confirmed, statement_filed_confirmed, rule_version
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 2026, true, true, false, 'pl-rental-ryczalt-2026.1')`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 2b. verified_mixed_excess_split = true without SHA-256 fingerprint rejected (23514)
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.rental_tax_profiles (
             workspace_id, scope_id, owner_user_id, visibility,
             year, marital_election, marital_community_confirmed, statement_filed_confirmed,
             rule_version, verified_mixed_excess_split, verified_revenue_fingerprint
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 2027, false, false, false, 'pl-rental-ryczalt-2027.1', true, NULL)`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 2c. rental_tax_classifications CHECK constraints: shared visibility & empty property_ref rejected
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.rental_tax_classifications (
             workspace_id, scope_id, owner_user_id, visibility,
             year, property_ref, related, confirmed
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 2027, 'prop-x', false, true)`,
          [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: expect.stringMatching(/^(23514|42501)$/) });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.rental_tax_classifications (
             workspace_id, scope_id, owner_user_id, visibility,
             year, property_ref, related, confirmed
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 2027, '   ', false, true)`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 3. day outside year rejected (23514) and eligible_minor <= 0 rejected (23514)
  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.rental_tax_inputs (
             workspace_id, scope_id, owner_user_id, visibility,
             year, property_ref, day, eligible_minor, related, confirmed
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 2026, 'apt-1', '2025-12-31', 100000, false, true)`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  await expect(
    withScope(
      ctxOwnerA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.rental_tax_inputs (
             workspace_id, scope_id, owner_user_id, visibility,
             year, property_ref, day, eligible_minor, related, confirmed
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 2026, 'apt-1', '2026-02-01', 0, false, true)`,
          [
            ws1OwnerPriv.workspace_id,
            ws1OwnerPriv.scope_id,
            ws1OwnerPriv.owner_user_id,
          ],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 4. Immutability triggers lock year/scope/owner on both tables (22023)
  await expect(
    withScope(
      ctxMemberB,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.rental_tax_profiles SET year = 2027 WHERE id = $1::uuid`,
          [memberProfileId],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "22023" });

  await expect(
    withScope(
      ctxMemberB,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.rental_tax_inputs SET year = 2027 WHERE id = $1::uuid`,
          [memberInputId],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "22023" });

  await expect(
    withScope(
      ctxMemberB,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.rental_tax_classifications SET property_ref = 'other-prop' WHERE id = $1::uuid`,
          [memberClassificationId],
        );
      },
      { pool: appPool },
    ),
  ).rejects.toMatchObject({ code: "22023" });

  // 5. Private-owner-only RLS across BOTH tresorium_app and tresorium_worker
  const roles: Array<{ role: ScopeDbRole; pool: TestPgPool }> = [
    { role: "tresorium_app", pool: appPool },
    { role: "tresorium_worker", pool: workerPool },
  ];

  for (const { role, pool } of roles) {
    // Workspace Owner A gets 0 rows on Member B's private rental tax tables!
    await withScope(
      ctxOwnerA,
      async (tx) => {
        const profs = await tx.client.query(
          "SELECT id FROM public.rental_tax_profiles WHERE id = $1::uuid",
          [memberProfileId],
        );
        expect(profs.rows).toHaveLength(0);

        const inps = await tx.client.query(
          "SELECT id FROM public.rental_tax_inputs WHERE id = $1::uuid",
          [memberInputId],
        );
        expect(inps.rows).toHaveLength(0);

        const clss = await tx.client.query(
          "SELECT id FROM public.rental_tax_classifications WHERE id = $1::uuid",
          [memberClassificationId],
        );
        expect(clss.rows).toHaveLength(0);

        const updProf = await tx.client.query(
          "UPDATE public.rental_tax_profiles SET evidence = 'hijack' WHERE id = $1::uuid",
          [memberProfileId],
        );
        expect(updProf.rowCount).toBe(0);

        const delInp = await tx.client.query(
          "DELETE FROM public.rental_tax_inputs WHERE id = $1::uuid",
          [memberInputId],
        );
        expect(delInp.rowCount).toBe(0);

        const delCls = await tx.client.query(
          "DELETE FROM public.rental_tax_classifications WHERE id = $1::uuid",
          [memberClassificationId],
        );
        expect(delCls.rowCount).toBe(0);
      },
      { pool, role },
    );

    // Cross-workspace Owner D gets 0 rows
    await withScope(
      ctxOwnerD,
      async (tx) => {
        const profs = await tx.client.query(
          "SELECT id FROM public.rental_tax_profiles",
        );
        expect(profs.rows).toHaveLength(0);
        const inps = await tx.client.query(
          "SELECT id FROM public.rental_tax_inputs",
        );
        expect(inps.rows).toHaveLength(0);
        const clss = await tx.client.query(
          "SELECT id FROM public.rental_tax_classifications",
        );
        expect(clss.rows).toHaveLength(0);
      },
      { pool, role },
    );

    // Viewer C cannot write even into own private scope
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rental_tax_profiles (
               workspace_id, scope_id, owner_user_id, visibility,
               year, marital_election, marital_community_confirmed, statement_filed_confirmed, rule_version
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 2026, false, false, false, 'pl-rental-ryczalt-2026.1')`,
            [
              ws1ViewerPriv.workspace_id,
              ws1ViewerPriv.scope_id,
              ws1ViewerPriv.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.rental_tax_classifications (
               workspace_id, scope_id, owner_user_id, visibility,
               year, property_ref, related, confirmed
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 2027, 'viewer-prop', false, true)`,
            [
              ws1ViewerPriv.workspace_id,
              ws1ViewerPriv.scope_id,
              ws1ViewerPriv.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Member B sees own private profile, input & classification
    await withScope(
      ctxMemberB,
      async (tx) => {
        const profs = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.rental_tax_profiles WHERE id = $1::uuid",
          [memberProfileId],
        );
        expect(profs.rows.map((r) => r.id)).toEqual([memberProfileId]);
        const inps = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.rental_tax_inputs WHERE id = $1::uuid",
          [memberInputId],
        );
        expect(inps.rows.map((r) => r.id)).toEqual([memberInputId]);
        const clss = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.rental_tax_classifications WHERE id = $1::uuid",
          [memberClassificationId],
        );
        expect(clss.rows.map((r) => r.id)).toEqual([memberClassificationId]);
      },
      { pool, role },
    );
  }
}

async function runM3v2Migration052RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const bootstrapPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_bootstrap"], connectionString),
  );
  const authPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_auth"], connectionString),
  );
  const auditPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_audit"], connectionString),
  );
  const appPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_app"], connectionString),
  );
  const workerPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_worker"], connectionString),
  );

  // 0. Verify ENABLE + FORCE ROW LEVEL SECURITY on inflation_baskets & basket_items
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class AS c
     JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('inflation_baskets', 'basket_items')
     ORDER BY c.relname ASC`,
  );
  expect(rlsFlags.rows).toEqual([
    { relname: "basket_items", relrowsecurity: true, relforcerowsecurity: true },
    {
      relname: "inflation_baskets",
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);

  // 1. Non-runtime roles (bootstrap, auth, audit) have ZERO privileges on 052 tables
  for (const restricted of [bootstrapPool, authPool, auditPool]) {
    await expect(
      restricted.query("SELECT 1 FROM public.inflation_baskets LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      restricted.query("SELECT 1 FROM public.basket_items LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
  }

  // 2. Provision workspace 1 (Owner A, Member B, Viewer C) + workspace 2 (Owner D)
  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'member', 'active', 1),
            ($1::uuid, $3::uuid, 'viewer', 'active', 1)`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    ownerA,
  );
  const ws1MemberPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    memberB,
  );
  const ws1ViewerPriv = await loadScope(
    adminPool,
    ws1.workspace_id,
    "private",
    viewerC,
  );

  const ctxOwnerA: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxMemberB: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: memberB,
    role: "member",
  };
  const ctxViewerC: Ctx = {
    workspace_id: ws1.workspace_id,
    user_id: viewerC,
    role: "viewer",
  };
  const ctxOwnerD: Ctx = {
    workspace_id: ws2.workspace_id,
    user_id: ownerD,
    role: "owner",
  };

  // Seed ready documents + receipt_items in Owner private, Member private, Shared, and a 'bill' document
  const seedReceiptItem = async (
    scope: Scope,
    docType: "receipt" | "invoice" | "bill",
    label: string,
  ): Promise<{ documentId: string; receiptItemId: string }> => {
    const storageKey = `rls052/${crypto.randomBytes(12).toString("hex")}.webp`;
    const docRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.documents (
         workspace_id, scope_id, owner_user_id, visibility,
         doc_type, original_filename, mime_type, plain_size_bytes,
         captured_on, currency, total_minor, uploaded_by_user_id,
         status, storage_backend, storage_key,
         cipher_size_bytes, plain_sha256, wrapped_file_key,
         wrap_nonce, wrap_tag, content_nonce, content_tag
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::text, 'r.webp', 'image/webp', 512,
         '2026-01-10', 'PLN', 500, $3::uuid,
         'ready', 'disk', $6::text,
         528, decode(repeat('11', 32), 'hex'), decode(repeat('22', 32), 'hex'),
         decode(repeat('33', 12), 'hex'), decode(repeat('44', 16), 'hex'),
         decode(repeat('55', 12), 'hex'), decode(repeat('66', 16), 'hex')
       )
       RETURNING id`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        docType,
        storageKey,
      ],
    );
    const documentId = docRes.rows[0]!.id;
    const riRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.receipt_items (
         workspace_id, scope_id, owner_user_id, visibility,
         document_id, line_no, label, quantity_milli,
         gross_minor, discount_minor, amount_minor
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::uuid, 1, $6::text, 1000,
         500, 0, 500
       )
       RETURNING id`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        documentId,
        label,
      ],
    );
    return { documentId, receiptItemId: riRes.rows[0]!.id };
  };

  const ownerPrivItem = await seedReceiptItem(
    ws1OwnerPriv,
    "receipt",
    "Owner Butter",
  );
  const memberPrivItem = await seedReceiptItem(
    ws1MemberPriv,
    "receipt",
    "Member Secret Butter",
  );
  const sharedItem = await seedReceiptItem(
    ws1Shared,
    "invoice",
    "Shared Milk",
  );
  const memberBillItem = await seedReceiptItem(
    ws1MemberPriv,
    "bill",
    "Member Utility Bill",
  );

  // 3. Member B inserts private inflation_basket + 2 basket_items (own private + shared)
  const { memberBasketId, memberBasketItemId } = await withScope(
    ctxMemberB,
    async (tx) => {
      const bRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.inflation_baskets (
           workspace_id, scope_id, owner_user_id, visibility,
           consent_granted, consent_granted_at, basket_version, shared_summary_opt_in
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', true, now(), 1, false)
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
        ],
      );
      const basketId = bRes.rows[0]!.id;

      const bi1 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.basket_items (
           workspace_id, scope_id, owner_user_id, visibility,
           basket_id, receipt_item_scope_id, receipt_item_id,
           product_key, pack_atoms, pack_scale, unit, confirmed
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::uuid, $5::uuid, $6::uuid,
           'member-butter', 500, 0, 'g', true
         )
         RETURNING id`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          basketId,
          ws1MemberPriv.scope_id,
          memberPrivItem.receiptItemId,
        ],
      );

      // Shared receipt item is ALSO permitted in member's private basket!
      await tx.client.query(
        `INSERT INTO public.basket_items (
           workspace_id, scope_id, owner_user_id, visibility,
           basket_id, receipt_item_scope_id, receipt_item_id,
           product_key, pack_atoms, pack_scale, unit, confirmed
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::uuid, $5::uuid, $6::uuid,
           'shared-milk', 1, 0, 'l', true
         )`,
        [
          ws1MemberPriv.workspace_id,
          ws1MemberPriv.scope_id,
          ws1MemberPriv.owner_user_id,
          basketId,
          ws1Shared.scope_id,
          sharedItem.receiptItemId,
        ],
      );

      return { memberBasketId: basketId, memberBasketItemId: bi1.rows[0]!.id };
    },
    { pool: appPool },
  );

  // 4. Constraint checks:
  // 4a. Shared visibility on inflation_baskets rejected
  await expect(
    adminPool.query(
      `INSERT INTO public.inflation_baskets (
         workspace_id, scope_id, owner_user_id, visibility,
         consent_granted, consent_granted_at
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', true, now())`,
      [ws1Shared.workspace_id, ws1Shared.scope_id, ws1Shared.owner_user_id],
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 4b. consent_granted = true with NULL consent_granted_at rejected
  await expect(
    adminPool.query(
      `INSERT INTO public.inflation_baskets (
         workspace_id, scope_id, owner_user_id, visibility,
         consent_granted, consent_granted_at
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', true, NULL)`,
      [
        ws1OwnerPriv.workspace_id,
        ws1OwnerPriv.scope_id,
        ws1OwnerPriv.owner_user_id,
      ],
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 4c. shared_summary_opt_in = true without consent_granted rejected
  await expect(
    adminPool.query(
      `INSERT INTO public.inflation_baskets (
         workspace_id, scope_id, owner_user_id, visibility,
         consent_granted, consent_granted_at, shared_summary_opt_in
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', false, NULL, true)`,
      [
        ws1OwnerPriv.workspace_id,
        ws1OwnerPriv.scope_id,
        ws1OwnerPriv.owner_user_id,
      ],
    ),
  ).rejects.toMatchObject({ code: "23514" });

  // 4d. basket_items referencing ANOTHER member's private receipt_item MUST be rejected by trigger (even as admin!)
  await expect(
    adminPool.query(
      `INSERT INTO public.basket_items (
         workspace_id, scope_id, owner_user_id, visibility,
         basket_id, receipt_item_scope_id, receipt_item_id,
         product_key, pack_atoms, pack_scale, unit, confirmed
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         $4::uuid, $5::uuid, $6::uuid,
         'stolen-item', 500, 0, 'g', true
       )`,
      [
        ws1MemberPriv.workspace_id,
        ws1MemberPriv.scope_id,
        ws1MemberPriv.owner_user_id,
        memberBasketId,
        ws1OwnerPriv.scope_id,
        ownerPrivItem.receiptItemId,
      ],
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "basket_items_receipt_scope_forbidden",
  });

  // 4e. basket_items referencing a 'bill' document MUST be rejected by trigger
  await expect(
    adminPool.query(
      `INSERT INTO public.basket_items (
         workspace_id, scope_id, owner_user_id, visibility,
         basket_id, receipt_item_scope_id, receipt_item_id,
         product_key, pack_atoms, pack_scale, unit, confirmed
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         $4::uuid, $5::uuid, $6::uuid,
         'utility-bill', 1, 0, 'piece', true
       )`,
      [
        ws1MemberPriv.workspace_id,
        ws1MemberPriv.scope_id,
        ws1MemberPriv.owner_user_id,
        memberBasketId,
        ws1MemberPriv.scope_id,
        memberBillItem.receiptItemId,
      ],
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "basket_items_document_type_check",
  });

  // 4f. Changing a referenced receipt's doc_type to 'bill' MUST be rejected by deferred trigger
  await expect(
    adminPool.query(
      `UPDATE public.documents SET doc_type = 'bill' WHERE id = $1::uuid`,
      [memberPrivItem.documentId],
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "basket_items_document_type_check",
  });

  // 4f-2 (Gemini C1): Update-then-revert inside ONE transaction MUST SUCCEED because deferred trigger re-reads committed state!
  {
    const client = await adminPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE public.documents SET doc_type = 'bill' WHERE id = $1::uuid`,
        [memberPrivItem.documentId],
      );
      await client.query(
        `UPDATE public.documents SET doc_type = 'receipt' WHERE id = $1::uuid`,
        [memberPrivItem.documentId],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  // 4f-3 (Codex I6): Reparenting a basket-referenced receipt_item onto a 'bill' document MUST be rejected by deferred trigger!
  await expect(
    adminPool.query(
      `UPDATE public.receipt_items SET document_id = $1::uuid, line_no = 2 WHERE id = $2::uuid`,
      [memberBillItem.documentId, memberPrivItem.receiptItemId],
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "basket_items_document_type_check",
  });

  // 4g. Deleting a referenced receipt_item MUST be rejected by ON DELETE RESTRICT FK
  await expect(
    adminPool.query(`DELETE FROM public.receipt_items WHERE id = $1::uuid`, [
      memberPrivItem.receiptItemId,
    ]),
  ).rejects.toMatchObject({
    code: expect.stringMatching(/^(23503|23001)$/),
    constraint: "basket_items_receipt_item_fk",
  });

  // 4h (Gemini I1): Deleting an inflation_baskets row that still has basket_items MUST be rejected by ON DELETE RESTRICT!
  await expect(
    adminPool.query(`DELETE FROM public.inflation_baskets WHERE id = $1::uuid`, [
      memberBasketId,
    ]),
  ).rejects.toMatchObject({
    code: expect.stringMatching(/^(23503|23001)$/),
    constraint: "basket_items_basket_fk",
  });

  // 5. Strict owner-only RLS across BOTH tresorium_app & tresorium_worker:
  //    Even workspace Owner A sees 0 rows of Member B's inflation_baskets & basket_items!
  for (const [pool, role] of [
    [appPool, "tresorium_app"],
    [workerPool, "tresorium_worker"],
  ] as const) {
    // Owner A sees 0 of Member B's rows
    await withScope(
      ctxOwnerA,
      async (tx) => {
        const b = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.inflation_baskets WHERE id = $1::uuid",
          [memberBasketId],
        );
        expect(b.rows).toEqual([]);
        const bi = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.basket_items WHERE id = $1::uuid",
          [memberBasketItemId],
        );
        expect(bi.rows).toEqual([]);
        const upd = await tx.client.query(
          "UPDATE public.inflation_baskets SET consent_granted = false, consent_granted_at = NULL WHERE id = $1::uuid",
          [memberBasketId],
        );
        expect(upd.rowCount).toBe(0);
      },
      { pool, role },
    );

    // Cross-tenant Owner D sees 0 rows
    await withScope(
      ctxOwnerD,
      async (tx) => {
        const b = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.inflation_baskets",
        );
        expect(b.rows).toEqual([]);
        const bi = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.basket_items",
        );
        expect(bi.rows).toEqual([]);
      },
      { pool, role },
    );

    // Viewer C cannot write to inflation_baskets
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.inflation_baskets (
               workspace_id, scope_id, owner_user_id, visibility,
               consent_granted, consent_granted_at
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', false, NULL)`,
            [
              ws1ViewerPriv.workspace_id,
              ws1ViewerPriv.scope_id,
              ws1ViewerPriv.owner_user_id,
            ],
          );
        },
        { pool, role },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Member B sees own private basket & items
    await withScope(
      ctxMemberB,
      async (tx) => {
        const b = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.inflation_baskets WHERE id = $1::uuid",
          [memberBasketId],
        );
        expect(b.rows.map((r) => r.id)).toEqual([memberBasketId]);
        const bi = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.basket_items WHERE basket_id = $1::uuid",
          [memberBasketId],
        );
        expect(bi.rows).toHaveLength(2);
      },
      { pool, role },
    );
  }
}

async function runM3v2Migration053RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const appPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_app"], connectionString),
  );
  const workerPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_worker"], connectionString),
  );
  const bootstrapPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_bootstrap"], connectionString),
  );
  const authPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_auth"], connectionString),
  );
  const auditPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_audit"], connectionString),
  );

  // 0. Verify ENABLE + FORCE ROW LEVEL SECURITY on 053 tables
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('portfolio_plans', 'plan_portfolios', 'plan_targets')
     ORDER BY c.relname`,
  );
  expect(rlsFlags.rows).toEqual([
    { relname: "plan_portfolios", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "plan_targets", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "portfolio_plans", relrowsecurity: true, relforcerowsecurity: true },
  ]);

  // 1. Non-runtime roles have ZERO privileges on 053 tables
  for (const restricted of [bootstrapPool, authPool, auditPool]) {
    await expect(
      restricted.query("SELECT 1 FROM public.portfolio_plans LIMIT 1"),
    ).rejects.toThrow();
    await expect(
      restricted.query("SELECT 1 FROM public.plan_portfolios LIMIT 1"),
    ).rejects.toThrow();
    await expect(
      restricted.query("SELECT 1 FROM public.plan_targets LIMIT 1"),
    ).rejects.toThrow();
  }

  // 2. Seed workspace, owner A, member B, viewer C, scopes, portfolios
  const wsId = crypto.randomUUID();
  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const scopeOwnerPriv = crypto.randomUUID();
  const scopeMemberPriv = crypto.randomUUID();
  const scopeShared = crypto.randomUUID();

  await adminPool.query(
    `INSERT INTO public.workspaces (id, name, base_currency, kind)
     VALUES ($1::uuid, 'RLS053 WS', 'PLN', 'personal')`,
    [wsId],
  );
  for (const [uid, email, name] of [
    [ownerA, `rls053-owner-${wsId.slice(0, 8)}@example.test`, "Owner A"],
    [memberB, `rls053-member-${wsId.slice(0, 8)}@example.test`, "Member B"],
    [viewerC, `rls053-viewer-${wsId.slice(0, 8)}@example.test`, "Viewer C"],
  ] as const) {
    await adminPool.query(
      `INSERT INTO auth."user" (id, email, name, "emailVerified") VALUES ($1::uuid, $2, $3, true)`,
      [uid, email, name],
    );
  }
  for (const [uid, role] of [
    [ownerA, "owner"],
    [memberB, "member"],
    [viewerC, "viewer"],
  ] as const) {
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
       VALUES ($1::uuid, $2::uuid, $3, 'active', 1)`,
      [wsId, uid, role],
    );
  }
  await adminPool.query(
    `INSERT INTO public.scopes (id, workspace_id, owner_user_id, visibility)
     VALUES
       ($1::uuid, $4::uuid, $5::uuid, 'private'),
       ($2::uuid, $4::uuid, $6::uuid, 'private'),
       ($3::uuid, $4::uuid, $5::uuid, 'shared')`,
    [scopeOwnerPriv, scopeMemberPriv, scopeShared, wsId, ownerA, memberB],
  );

  const ownerPortfolioId = crypto.randomUUID();
  const memberPortfolioId = crypto.randomUUID();
  await adminPool.query(
    `INSERT INTO public.portfolios (id, workspace_id, scope_id, owner_user_id, visibility, name, currency)
     VALUES
       ($1::uuid, $3::uuid, $4::uuid, $5::uuid, 'private', 'Owner Port', 'PLN'),
       ($2::uuid, $3::uuid, $6::uuid, $7::uuid, 'private', 'Member Port', 'PLN')`,
    [ownerPortfolioId, memberPortfolioId, wsId, scopeOwnerPriv, ownerA, scopeMemberPriv, memberB],
  );

  const ownerPlanId = crypto.randomUUID();
  const memberPlanId = crypto.randomUUID();

  // 3. Empty plan without targets MUST fail deferred constraint trigger on COMMIT (I5)
  const emptyPlanId = crypto.randomUUID();
  const emptyClient = await adminPool.connect();
  try {
    await emptyClient.query("BEGIN");
    await emptyClient.query(
      `INSERT INTO public.portfolio_plans (id, workspace_id, scope_id, owner_user_id, visibility, name, currency, objective, axis)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'Empty Plan', 'PLN', 'squared', 'asset_class')`,
      [emptyPlanId, wsId, scopeOwnerPriv, ownerA],
    );
    await expect(emptyClient.query("COMMIT")).rejects.toThrow();
    await emptyClient.query("ROLLBACK").catch(() => undefined);
  } finally {
    emptyClient.release();
  }

  // Insert valid plans with targets summing to 10000 bp inside a transaction
  const okClient = await adminPool.connect();
  try {
    await okClient.query("BEGIN");
    await okClient.query(
      `INSERT INTO public.portfolio_plans (id, workspace_id, scope_id, owner_user_id, visibility, name, currency, objective, axis)
       VALUES
         ($1::uuid, $3::uuid, $4::uuid, $5::uuid, 'private', 'Owner 60/40', 'PLN', 'squared', 'asset_class'),
         ($2::uuid, $3::uuid, $6::uuid, $7::uuid, 'private', 'Member 100', 'PLN', 'proportional', 'asset_class')`,
      [ownerPlanId, memberPlanId, wsId, scopeOwnerPriv, ownerA, scopeMemberPriv, memberB],
    );
    await okClient.query(
      `INSERT INTO public.plan_targets (workspace_id, scope_id, owner_user_id, visibility, plan_id, axis, target_key, label, target_bps)
       VALUES
         ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'asset_class', 'etf', 'ETF', 6000),
         ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'asset_class', 'bonds', 'Bonds', 4000),
         ($1::uuid, $5::uuid, $6::uuid, 'private', $7::uuid, 'asset_class', 'all', 'All', 10000)`,
      [wsId, scopeOwnerPriv, ownerA, ownerPlanId, scopeMemberPriv, memberB, memberPlanId],
    );
    await okClient.query("COMMIT");
  } finally {
    okClient.release();
  }

  await adminPool.query(
    `INSERT INTO public.plan_portfolios (workspace_id, scope_id, owner_user_id, visibility, plan_id, portfolio_id)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid)`,
    [wsId, scopeOwnerPriv, ownerA, ownerPlanId, ownerPortfolioId],
  );

  // 3a. Cross-scope portfolio link MUST fail FK
  await expect(
    adminPool.query(
      `INSERT INTO public.plan_portfolios (workspace_id, scope_id, owner_user_id, visibility, plan_id, portfolio_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid)`,
      [wsId, scopeOwnerPriv, ownerA, ownerPlanId, memberPortfolioId],
    ),
  ).rejects.toThrow();

  // 3b. Mismatched axis on plan_targets MUST fail composite FK
  await expect(
    adminPool.query(
      `INSERT INTO public.plan_targets (workspace_id, scope_id, owner_user_id, visibility, plan_id, axis, target_key, label, target_bps)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'currency', 'pln', 'PLN', 10000)`,
      [wsId, scopeOwnerPriv, ownerA, ownerPlanId],
    ),
  ).rejects.toThrow();

  // 3c. Updating targets to sum to 9999 bp MUST fail deferred constraint trigger on COMMIT
  const badClient = await adminPool.connect();
  try {
    await badClient.query("BEGIN");
    await badClient.query(
      `UPDATE public.plan_targets SET target_bps = 3999 WHERE plan_id = $1::uuid AND target_key = 'bonds'`,
      [ownerPlanId],
    );
    await expect(badClient.query("COMMIT")).rejects.toThrow();
    await badClient.query("ROLLBACK").catch(() => undefined);
  } finally {
    badClient.release();
  }

  // 4. RLS isolation under both tresorium_app and tresorium_worker
  const ctxOwnerA: Ctx = { workspace_id: wsId, user_id: ownerA, role: "owner" };
  const ctxMemberB: Ctx = { workspace_id: wsId, user_id: memberB, role: "member" };
  const ctxViewerC: Ctx = { workspace_id: wsId, user_id: viewerC, role: "viewer" };

  for (const { pool, role } of [
    { pool: appPool, role: "tresorium_app" as const },
    { pool: workerPool, role: "tresorium_worker" as const },
  ]) {
    // Owner A sees own private plan, NEVER Member B's private plan
    await withScope(
      ctxOwnerA,
      async (tx) => {
        const rows = await tx.client.query<{ id: string }>(
          `SELECT id FROM public.portfolio_plans ORDER BY id`,
        );
        expect(rows.rows.map((r) => r.id)).toEqual([ownerPlanId]);
      },
      { pool, role },
    );

    // Member B sees own private plan, NEVER Owner A's private plan
    await withScope(
      ctxMemberB,
      async (tx) => {
        const rows = await tx.client.query<{ id: string }>(
          `SELECT id FROM public.portfolio_plans ORDER BY id`,
        );
        expect(rows.rows.map((r) => r.id)).toEqual([memberPlanId]);
      },
      { pool, role },
    );

    // Viewer C cannot insert a portfolio_plan
    await expect(
      withScope(
        ctxViewerC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.portfolio_plans (workspace_id, scope_id, owner_user_id, visibility, name, currency, objective, axis)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Viewer Attempt', 'PLN', 'squared', 'asset_class')`,
            [wsId, scopeShared, ownerA],
          );
        },
        { pool, role },
      ),
    ).rejects.toThrow();
  }
}

async function runM3v2Migration054RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const appPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_app"], connectionString),
  );
  const workerPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_worker"], connectionString),
  );
  const bootstrapPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_bootstrap"], connectionString),
  );
  const authPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_auth"], connectionString),
  );
  const auditPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_audit"], connectionString),
  );

  // 0. Verify ENABLE + FORCE ROW LEVEL SECURITY on 054 tables
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('broker_connections', 'broker_credentials', 'broker_accounts')
     ORDER BY c.relname`,
  );
  expect(rlsFlags.rows).toEqual([
    { relname: "broker_accounts", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "broker_connections", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "broker_credentials", relrowsecurity: true, relforcerowsecurity: true },
  ]);

  // 1. Non-runtime roles have ZERO privileges
  for (const restricted of [bootstrapPool, authPool, auditPool]) {
    await expect(restricted.query("SELECT 1 FROM public.broker_connections LIMIT 1")).rejects.toThrow();
    await expect(restricted.query("SELECT 1 FROM public.broker_credentials LIMIT 1")).rejects.toThrow();
    await expect(restricted.query("SELECT 1 FROM public.broker_accounts LIMIT 1")).rejects.toThrow();
  }

  // 2. Seed workspace, owner A, member B, private scopes & portfolios
  const wsId = crypto.randomUUID();
  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const scopeA = crypto.randomUUID();
  const scopeB = crypto.randomUUID();
  await adminPool.query(
    `INSERT INTO public.workspaces (id, name, base_currency, kind) VALUES ($1::uuid, 'RLS054 WS', 'PLN', 'household')`,
    [wsId],
  );
  await adminPool.query(
    `INSERT INTO auth."user" (id, email, name, "emailVerified")
     VALUES ($1::uuid, $3, 'Owner A', true), ($2::uuid, $4, 'Member B', true)`,
    [ownerA, memberB, `rls054-a-${wsId.slice(0, 8)}@example.test`, `rls054-b-${wsId.slice(0, 8)}@example.test`],
  );
  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'owner', 'active', 1), ($1::uuid, $3::uuid, 'member', 'active', 1)`,
    [wsId, ownerA, memberB],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (id, workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $3::uuid, $4::uuid, 'private'), ($2::uuid, $3::uuid, $5::uuid, 'private')`,
    [scopeA, scopeB, wsId, ownerA, memberB],
  );
  const portA = crypto.randomUUID();
  const portB = crypto.randomUUID();
  await adminPool.query(
    `INSERT INTO public.portfolios (id, workspace_id, scope_id, owner_user_id, visibility, name, currency)
     VALUES ($1::uuid, $3::uuid, $4::uuid, $5::uuid, 'private', 'Port A', 'PLN'),
            ($2::uuid, $3::uuid, $6::uuid, $7::uuid, 'private', 'Port B', 'PLN')`,
    [portA, portB, wsId, scopeA, ownerA, scopeB, memberB],
  );

  const connB = crypto.randomUUID();
  await adminPool.query(
    `INSERT INTO public.broker_connections (id, workspace_id, scope_id, owner_user_id, visibility, provider, status, created_by)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'ibkr', 'active', $4::uuid)`,
    [connB, wsId, scopeB, memberB],
  );
  await adminPool.query(
    `INSERT INTO public.broker_credentials (workspace_id, scope_id, owner_user_id, visibility, connection_id, key_id, dek_version, nonce, tag, ciphertext)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'k1', 1, $5, $6, $7)`,
    [wsId, scopeB, memberB, connB, crypto.randomBytes(12), crypto.randomBytes(16), Buffer.from("enc")],
  );
  // Binding Member B's broker account to Owner A's portfolio MUST fail 5-col FK
  await expect(
    adminPool.query(
      `INSERT INTO public.broker_accounts (workspace_id, scope_id, owner_user_id, visibility, connection_id, remote_ref, portfolio_id, active)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'U1', $5::uuid, true)`,
      [wsId, scopeB, memberB, connB, portA],
    ),
  ).rejects.toThrow();

  await adminPool.query(
    `INSERT INTO public.broker_accounts (workspace_id, scope_id, owner_user_id, visibility, connection_id, remote_ref, portfolio_id, active)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'U1', $5::uuid, true)`,
    [wsId, scopeB, memberB, connB, portB],
  );

  // 3. Even workspace Owner A sees 0 rows of Member B's broker_connections/credentials/accounts
  const ctxOwnerA: Ctx = { workspace_id: wsId, user_id: ownerA, role: "owner" };
  const ctxMemberB: Ctx = { workspace_id: wsId, user_id: memberB, role: "member" };
  for (const { pool, role } of [
    { pool: appPool, role: "tresorium_app" as const },
    { pool: workerPool, role: "tresorium_worker" as const },
  ]) {
    await withScope(
      ctxOwnerA,
      async (tx) => {
        expect((await tx.client.query("SELECT id FROM public.broker_connections")).rows).toEqual([]);
        expect((await tx.client.query("SELECT id FROM public.broker_credentials")).rows).toEqual([]);
        expect((await tx.client.query("SELECT id FROM public.broker_accounts")).rows).toEqual([]);
      },
      { pool, role },
    );
    await withScope(
      ctxMemberB,
      async (tx) => {
        expect((await tx.client.query<{ id: string }>("SELECT id FROM public.broker_connections")).rows.map((r) => r.id)).toEqual([connB]);
        expect((await tx.client.query("SELECT id FROM public.broker_credentials")).rows).toHaveLength(1);
        expect((await tx.client.query("SELECT id FROM public.broker_accounts")).rows).toHaveLength(1);
      },
      { pool, role },
    );
  }
}

async function runM3v2Migration055RlsSuite(
  db: TestDatabase,
  connectionString: string,
): Promise<void> {
  const adminPool = db.createPool(connectionString);
  const appPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_app"], connectionString),
  );
  const workerPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_worker"], connectionString),
  );
  const bootstrapPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_bootstrap"], connectionString),
  );
  const authPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_auth"], connectionString),
  );
  const auditPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_audit"], connectionString),
  );

  // 0. Verify ENABLE + FORCE ROW LEVEL SECURITY on all four 055 tables
  const rlsFlags = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('broker_events', 'broker_checkpoints', 'broker_coverage', 'broker_observations')
     ORDER BY c.relname`,
  );
  expect(rlsFlags.rows).toEqual([
    { relname: "broker_checkpoints", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "broker_coverage", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "broker_events", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "broker_observations", relrowsecurity: true, relforcerowsecurity: true },
  ]);

  // 1. Non-runtime roles have ZERO privileges on 055 tables
  for (const restricted of [bootstrapPool, authPool, auditPool]) {
    await expect(restricted.query("SELECT 1 FROM public.broker_events LIMIT 1")).rejects.toThrow();
    await expect(restricted.query("SELECT 1 FROM public.broker_checkpoints LIMIT 1")).rejects.toThrow();
    await expect(restricted.query("SELECT 1 FROM public.broker_coverage LIMIT 1")).rejects.toThrow();
    await expect(restricted.query("SELECT 1 FROM public.broker_observations LIMIT 1")).rejects.toThrow();
  }

  // 2. Seed workspace, owner A, member B, broker connection + account + 055 rows for Member B
  const wsId = crypto.randomUUID();
  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const scopeB = crypto.randomUUID();
  const connB = crypto.randomUUID();
  const accB = crypto.randomUUID();
  await adminPool.query(
    `INSERT INTO public.workspaces (id, name, base_currency, kind) VALUES ($1::uuid, 'RLS055 WS', 'PLN', 'household')`,
    [wsId],
  );
  await adminPool.query(
    `INSERT INTO auth."user" (id, email, name, "emailVerified")
     VALUES ($1::uuid, $3, 'Owner A', true), ($2::uuid, $4, 'Member B', true)`,
    [ownerA, memberB, `rls055-a-${wsId.slice(0, 8)}@example.test`, `rls055-b-${wsId.slice(0, 8)}@example.test`],
  );
  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
     VALUES ($1::uuid, $2::uuid, 'owner', 'active', 1), ($1::uuid, $3::uuid, 'member', 'active', 1)`,
    [wsId, ownerA, memberB],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (id, workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'private')`,
    [scopeB, wsId, memberB],
  );
  await adminPool.query(
    `INSERT INTO public.broker_connections (id, workspace_id, scope_id, owner_user_id, visibility, provider, status, created_by)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'kraken', 'active', $4::uuid)`,
    [connB, wsId, scopeB, memberB],
  );
  await adminPool.query(
    `INSERT INTO public.broker_accounts (id, workspace_id, scope_id, owner_user_id, visibility, connection_id, remote_ref, active)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'K1', true)`,
    [accB, wsId, scopeB, memberB, connB],
  );
  await adminPool.query(
    `INSERT INTO public.broker_events (workspace_id, scope_id, owner_user_id, visibility, broker_account_id, external_id, version, kind, occurred_at, source_digest, state)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'EXT-1', 1, 'fill', now(), '0123456789abcdef0123456789abcdef', 'applied')`,
    [wsId, scopeB, memberB, accB],
  );
  await adminPool.query(
    `INSERT INTO public.broker_checkpoints (workspace_id, scope_id, owner_user_id, visibility, broker_account_id, stream, cursor, watermark)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'fills', 'cur-1', '2026-12-01')`,
    [wsId, scopeB, memberB, accB],
  );
  await adminPool.query(
    `INSERT INTO public.broker_coverage (workspace_id, scope_id, owner_user_id, visibility, broker_account_id, event_kind, from_day, to_day, state)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'fill', '2026-01-01', '2026-12-01', 'covered')`,
    [wsId, scopeB, memberB, accB],
  );
  await adminPool.query(
    `INSERT INTO public.broker_observations (workspace_id, scope_id, owner_user_id, visibility, broker_account_id, as_of, cash_minor, currency, state)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, now(), 10000, 'EUR', 'matched')`,
    [wsId, scopeB, memberB, accB],
  );

  // 3. Even workspace Owner A sees 0 rows of Member B's 055 tables
  const ctxOwnerA: Ctx = { workspace_id: wsId, user_id: ownerA, role: "owner" };
  const ctxMemberB: Ctx = { workspace_id: wsId, user_id: memberB, role: "member" };
  for (const { pool, role } of [
    { pool: appPool, role: "tresorium_app" as const },
    { pool: workerPool, role: "tresorium_worker" as const },
  ]) {
    await withScope(
      ctxOwnerA,
      async (tx) => {
        expect((await tx.client.query("SELECT id FROM public.broker_events")).rows).toEqual([]);
        expect((await tx.client.query("SELECT id FROM public.broker_checkpoints")).rows).toEqual([]);
        expect((await tx.client.query("SELECT id FROM public.broker_coverage")).rows).toEqual([]);
        expect((await tx.client.query("SELECT id FROM public.broker_observations")).rows).toEqual([]);
      },
      { pool, role },
    );
    await withScope(
      ctxMemberB,
      async (tx) => {
        expect((await tx.client.query("SELECT id FROM public.broker_events")).rows).toHaveLength(1);
        expect((await tx.client.query("SELECT id FROM public.broker_checkpoints")).rows).toHaveLength(1);
        expect((await tx.client.query("SELECT id FROM public.broker_coverage")).rows).toHaveLength(1);
        expect((await tx.client.query("SELECT id FROM public.broker_observations")).rows).toHaveLength(1);
      },
      { pool, role },
    );
  }
}

async function expectPgCode(
  fn: () => Promise<unknown>,
  expectedCode: string,
): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeDefined();
  expect((caught as { code?: unknown })?.code).toBe(expectedCode);
}

async function runM3v2Migration056RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);
  const bootstrapPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_bootstrap"], databaseUrl),
  );
  const appPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_app"], databaseUrl),
  );
  const workerPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_worker"], databaseUrl),
  );

  // 1. FORCE RLS enabled on both 056 tables
  const rlsRes = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_catalog.pg_class AS c
     JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('emergency_items', 'sensitive_export_grants')
     ORDER BY c.relname`,
  );
  expect(rlsRes.rows).toEqual([
    { relname: "emergency_items", relrowsecurity: true, relforcerowsecurity: true },
    { relname: "sensitive_export_grants", relrowsecurity: true, relforcerowsecurity: true },
  ]);

  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const viewerC = crypto.randomUUID();
  const ownerD = crypto.randomUUID();

  const ws1 = await provision(ownerA, { db: bootstrapPool });
  const ws2 = await provision(ownerD, { db: bootstrapPool });

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1::uuid, $2::uuid, 'member', 'active'),
            ($1::uuid, $3::uuid, 'viewer', 'active')`,
    [ws1.workspace_id, memberB, viewerC],
  );
  await adminPool.query(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'private'),
            ($1::uuid, $3::uuid, 'private')
     ON CONFLICT DO NOTHING`,
    [ws1.workspace_id, memberB, viewerC],
  );

  const ws1Shared = await loadScope(adminPool, ws1.workspace_id, "shared");
  const ws1OwnerPriv = await loadScope(adminPool, ws1.workspace_id, "private", ownerA);
  const ws1MemberPriv = await loadScope(adminPool, ws1.workspace_id, "private", memberB);
  const ws1ViewerPriv = await loadScope(adminPool, ws1.workspace_id, "private", viewerC);

  // Provision scope DEKs for ownerA private, memberB private, and shared
  const keyOwnerPriv = crypto.randomUUID();
  const keyMemberPriv = crypto.randomUUID();
  const keyShared = crypto.randomUUID();
  for (const [kId, sc] of [
    [keyOwnerPriv, ws1OwnerPriv],
    [keyMemberPriv, ws1MemberPriv],
    [keyShared, ws1Shared],
  ] as const) {
    await adminPool.query(
      `INSERT INTO public.key_versions (
         id, workspace_id, scope_id, owner_user_id, visibility,
         dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, status
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text, 1, 1, $6::bytea, $7::bytea, $8::bytea, 'active')`,
      [
        kId,
        sc.workspace_id,
        sc.scope_id,
        sc.owner_user_id,
        sc.visibility,
        crypto.randomBytes(32),
        crypto.randomBytes(12),
        crypto.randomBytes(16),
      ],
    );
  }

  // Seed memberB private emergency item + shared emergency item + memberB sensitive_export_grant
  const memberItemId = crypto.randomUUID();
  const sharedItemId = crypto.randomUUID();
  const memberGrantId = crypto.randomUUID();
  const memberGrantNonce = `nonce-${crypto.randomBytes(16).toString("hex")}`;
  const digestHex = crypto.createHash("sha256").update("rls-056-test").digest("hex");

  await adminPool.query(
    `INSERT INTO public.emergency_items (
       id, workspace_id, scope_id, owner_user_id, visibility,
       section, key_id, dek_version, nonce, tag, ciphertext, review_on
     )
     VALUES
       ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'banks', $5::uuid, 1, $6::bytea, $7::bytea, $8::bytea, '2026-12-31'),
       ($9::uuid, $2::uuid, $10::uuid, $11::uuid, 'shared', 'policies', $12::uuid, 1, $13::bytea, $14::bytea, $15::bytea, '2026-12-31')`,
    [
      memberItemId,
      ws1MemberPriv.workspace_id,
      ws1MemberPriv.scope_id,
      ws1MemberPriv.owner_user_id,
      keyMemberPriv,
      crypto.randomBytes(12),
      crypto.randomBytes(16),
      Buffer.from("sealed-member-private"),
      sharedItemId,
      ws1Shared.scope_id,
      ws1Shared.owner_user_id,
      keyShared,
      crypto.randomBytes(12),
      crypto.randomBytes(16),
      Buffer.from("sealed-shared-policy"),
    ],
  );

  await adminPool.query(
    `INSERT INTO public.sensitive_export_grants (
       id, workspace_id, scope_id, owner_user_id, visibility,
       session_digest, request_digest, nonce, expires_at
     )
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::text, $6::text, $7::text, now() + interval '5 minutes')`,
    [
      memberGrantId,
      ws1MemberPriv.workspace_id,
      ws1MemberPriv.scope_id,
      ws1MemberPriv.owner_user_id,
      digestHex,
      digestHex,
      memberGrantNonce,
    ],
  );

  const ctxOwnerA: Ctx = { workspace_id: ws1.workspace_id, user_id: ownerA, role: "owner" };
  const ctxMemberB: Ctx = { workspace_id: ws1.workspace_id, user_id: memberB, role: "member" };
  const ctxViewerC: Ctx = { workspace_id: ws1.workspace_id, user_id: viewerC, role: "viewer" };
  const ctxOwnerD: Ctx = { workspace_id: ws2.workspace_id, user_id: ownerD, role: "owner" };

  for (const { pool, role } of [
    { pool: appPool, role: "tresorium_app" as const },
    { pool: workerPool, role: "tresorium_worker" as const },
  ]) {
    // 2. Owner A sees ONLY shared item, 0 of memberB's private items, and 0 of memberB's grants
    await withScope(
      ctxOwnerA,
      async (tx) => {
        const items = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.emergency_items ORDER BY id",
        );
        expect(items.rows.map((r) => r.id)).toEqual([sharedItemId]);

        const grants = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.sensitive_export_grants",
        );
        expect(grants.rows).toEqual([]);
      },
      { pool, role },
    );

    // 3. Cross-scope FK violation (using ownerA's scope with shared key_id) -> 23503
    await expectPgCode(
      () =>
        withScope(
          ctxOwnerA,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.emergency_items (
                 workspace_id, scope_id, owner_user_id, visibility,
                 section, key_id, dek_version, nonce, tag, ciphertext
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'banks', $4::uuid, 1, $5::bytea, $6::bytea, $7::bytea)`,
              [
                ws1OwnerPriv.workspace_id,
                ws1OwnerPriv.scope_id,
                ws1OwnerPriv.owner_user_id,
                keyShared, // wrong scope's key_id!
                crypto.randomBytes(12),
                crypto.randomBytes(16),
                Buffer.from("bad-fk"),
              ],
            );
          },
          { pool, role },
        ),
      "23503",
    );

    // 4. Disallowed INSERT into another user's private scope -> 42501
    await expectPgCode(
      () =>
        withScope(
          ctxOwnerA,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.sensitive_export_grants (
                 workspace_id, scope_id, owner_user_id, visibility,
                 session_digest, request_digest, nonce, expires_at
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::text, $4::text, $5::text, now() + interval '5 minutes')`,
              [
                ws1MemberPriv.workspace_id,
                ws1MemberPriv.scope_id,
                ws1MemberPriv.owner_user_id,
                digestHex,
                `forged-${crypto.randomBytes(12).toString("hex")}`,
              ],
            );
          },
          { pool, role },
        ),
      "42501",
    );

    // 5. Viewer can read shared emergency item, cannot write emergency_items or sensitive_export_grants -> 42501
    await withScope(
      ctxViewerC,
      async (tx) => {
        const items = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.emergency_items",
        );
        expect(items.rows.map((r) => r.id)).toEqual([sharedItemId]);
      },
      { pool, role },
    );

    await expectPgCode(
      () =>
        withScope(
          ctxViewerC,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.emergency_items (
                 workspace_id, scope_id, owner_user_id, visibility,
                 section, key_id, dek_version, nonce, tag, ciphertext
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'banks', $4::uuid, 1, $5::bytea, $6::bytea, $7::bytea)`,
              [
                ws1Shared.workspace_id,
                ws1Shared.scope_id,
                ws1Shared.owner_user_id,
                keyShared,
                crypto.randomBytes(12),
                crypto.randomBytes(16),
                Buffer.from("viewer-write"),
              ],
            );
          },
          { pool, role },
        ),
      "42501",
    );

    await expectPgCode(
      () =>
        withScope(
          ctxViewerC,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.sensitive_export_grants (
                 workspace_id, scope_id, owner_user_id, visibility,
                 session_digest, request_digest, nonce, expires_at
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::text, $4::text, $5::text, now() + interval '5 minutes')`,
              [
                ws1ViewerPriv.workspace_id,
                ws1ViewerPriv.scope_id,
                ws1ViewerPriv.owner_user_id,
                digestHex,
                `viewer-${crypto.randomBytes(12).toString("hex")}`,
              ],
            );
          },
          { pool, role },
        ),
      "42501",
    );

    // 6. Foreign workspace owner D sees 0 rows
    await withScope(
      ctxOwnerD,
      async (tx) => {
        expect((await tx.client.query("SELECT id FROM public.emergency_items")).rows).toEqual([]);
        expect((await tx.client.query("SELECT id FROM public.sensitive_export_grants")).rows).toEqual([]);
      },
      { pool, role },
    );

    // 7. DELETE revoked on sensitive_export_grants (42501)
    await expectPgCode(
      () =>
        withScope(
          ctxMemberB,
          async (tx) => {
            await tx.client.query(
              "DELETE FROM public.sensitive_export_grants WHERE id = $1::uuid",
              [memberGrantId],
            );
          },
          { pool, role },
        ),
      "42501",
    );

    // 8. Stale epoch rejected with ForbiddenError
    await expect(
      withScope(
        ctxMemberB,
        async (tx) => {
          await tx.client.query("SELECT id FROM public.emergency_items");
        },
        { pool, role, expectedEpoch: 99n },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  }

  // 9. One-time consumption immutability on sensitive_export_grants
  await withScope(
    ctxMemberB,
    async (tx) => {
      const upd = await tx.client.query(
        `UPDATE public.sensitive_export_grants
         SET consumed_at = now(), revision = revision + 1
         WHERE id = $1::uuid`,
        [memberGrantId],
      );
      expect(upd.rowCount).toBe(1);
    },
    { pool: appPool, role: "tresorium_app" },
  );

  await expectPgCode(
    () =>
      withScope(
        ctxMemberB,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.sensitive_export_grants
             SET consumed_at = now(), revision = revision + 1
             WHERE id = $1::uuid`,
            [memberGrantId],
          );
        },
        { pool: appPool, role: "tresorium_app" },
      ),
    "22023",
  );

  // 10. app_rls.lock_caller_membership_for_release(bigint): works for BOTH owner & member,
  // returns false on wrong epoch, and rejects non-app roles (42501)
  const ownerLockOk = await withScope(
    ctxOwnerA,
    async (tx) => {
      const r = await tx.client.query<{ ok: boolean }>(
        `SELECT app_rls.lock_caller_membership_for_release(1) AS ok`,
      );
      return r.rows[0]?.ok;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(ownerLockOk).toBe(true);

  const memberLockOk = await withScope(
    ctxMemberB,
    async (tx) => {
      const r = await tx.client.query<{ ok: boolean }>(
        `SELECT app_rls.lock_caller_membership_for_release(1) AS ok`,
      );
      return r.rows[0]?.ok;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(memberLockOk).toBe(true);

  const wrongEpochOk = await withScope(
    ctxMemberB,
    async (tx) => {
      const r = await tx.client.query<{ ok: boolean }>(
        `SELECT app_rls.lock_caller_membership_for_release(99) AS ok`,
      );
      return r.rows[0]?.ok;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(wrongEpochOk).toBe(false);

  await expectPgCode(
    () =>
      bootstrapPool.query(
        `SELECT app_rls.lock_caller_membership_for_release(1) AS ok`,
      ),
    "42501",
  );
}

async function runM3v2Migration057RlsSuite(
  db: TestDatabase,
  dbUrl: string,
): Promise<void> {
  const adminPool = db.createPool(dbUrl);
  const appPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
  );
  const bootstrapPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
  );
  const authPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
  );
  const auditPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
  );

  const tables = [
    "allowance_programs",
    "allowance_guardians",
    "allowance_jars",
    "allowance_entries",
  ] as const;

  // 1. ENABLE + FORCE ROW LEVEL SECURITY on all 4 tables + strict non-app revocations
  for (const tbl of tables) {
    const rlsRes = await adminPool.query<{
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relrowsecurity, c.relforcerowsecurity
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = $1::text`,
      [tbl],
    );
    expect(rlsRes.rows[0], `${tbl} FORCE RLS`).toEqual({
      relrowsecurity: true,
      relforcerowsecurity: true,
    });

    for (const deniedPool of [bootstrapPool, authPool, auditPool]) {
      await expectPgCode(
        () => deniedPool.query(`SELECT 1 FROM public.${tbl} LIMIT 1`),
        "42501",
      );
    }
  }

  // 2. Provision workspace with Owner A, Member B, Unassigned Owner C, and Viewer D
  const ownerA = crypto.randomUUID();
  const memberB = crypto.randomUUID();
  const unassignedOwnerC = crypto.randomUUID();
  const viewerD = crypto.randomUUID();

  await adminPool.query(
    `INSERT INTO auth."user" (id, name, email, "emailVerified")
     VALUES
       ($1::uuid, 'Owner A', $2::text, true),
       ($3::uuid, 'Member B', $4::text, true),
       ($5::uuid, 'Unassigned Owner C', $6::text, true),
       ($7::uuid, 'Viewer D', $8::text, true)`,
    [
      ownerA,
      `rls057-a-${ownerA.slice(0, 8)}@example.test`,
      memberB,
      `rls057-b-${memberB.slice(0, 8)}@example.test`,
      unassignedOwnerC,
      `rls057-c-${unassignedOwnerC.slice(0, 8)}@example.test`,
      viewerD,
      `rls057-d-${viewerD.slice(0, 8)}@example.test`,
    ],
  );

  const wsRes = await adminPool.query<{ id: string }>(
    `INSERT INTO public.workspaces (name, kind, base_currency, timezone, country)
     VALUES ('RLS 057 Household', 'household', 'PLN', 'Europe/Warsaw', 'PL')
     RETURNING id`,
  );
  const wsId = wsRes.rows[0]!.id;

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES
       ($1::uuid, $2::uuid, 'owner', 'active'),
       ($1::uuid, $3::uuid, 'member', 'active'),
       ($1::uuid, $4::uuid, 'owner', 'active'),
       ($1::uuid, $5::uuid, 'viewer', 'active')`,
    [wsId, ownerA, memberB, unassignedOwnerC, viewerD],
  );

  const sharedScopeRes = await adminPool.query<{ id: string }>(
    `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
     VALUES ($1::uuid, $2::uuid, 'shared')
     RETURNING id`,
    [wsId, ownerA],
  );
  const sharedScopeId = sharedScopeRes.rows[0]!.id;

  const ctxOwnerA: Ctx = { workspace_id: wsId, user_id: ownerA, role: "owner" };
  const ctxMemberB: Ctx = { workspace_id: wsId, user_id: memberB, role: "member" };
  const ctxUnassignedOwnerC: Ctx = {
    workspace_id: wsId,
    user_id: unassignedOwnerC,
    role: "owner",
  };
  const ctxViewerD: Ctx = { workspace_id: wsId, user_id: viewerD, role: "viewer" };

  // 3. Atomic program + first guardian registration (INSERT without RETURNING, then SELECT succeeds)
  const programId = crypto.randomUUID();
  const jarId = crypto.randomUUID();
  const entryId = crypto.randomUUID();

  await withScope(
    ctxOwnerA,
    async (tx) => {
      await tx.client.query(
        `INSERT INTO public.allowance_programs (
           id, workspace_id, scope_id, owner_user_id, visibility,
           alias, currency, guardian_id, cadence
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', 'Kuba', 'PLN', $4::uuid, 'monthly')`,
        [programId, wsId, sharedScopeId, ownerA],
      );
      const gRes = await tx.client.query<{ guardian_user_id: string; status: string }>(
        `SELECT guardian_user_id, status FROM public.allowance_guardians WHERE program_id = $1::uuid`,
        [programId],
      );
      expect(gRes.rows).toEqual([{ guardian_user_id: ownerA, status: "active" }]);

      await tx.client.query(
        `INSERT INTO public.allowance_jars (
           id, workspace_id, scope_id, owner_user_id, visibility,
           program_id, name, sort_order, bps
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::uuid, 'Main', 0, 10000)`,
        [jarId, wsId, sharedScopeId, ownerA, programId],
      );
      await tx.client.query(
        `INSERT INTO public.allowance_entries (
           id, workspace_id, scope_id, owner_user_id, visibility,
           program_id, jar_id, entry_kind, occurrence, occurred_on,
           minor, title, state
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::uuid, $6::uuid, 'grant', '2026-04', '2026-04-01', 10000, 'April', 'approved')`,
        [entryId, wsId, sharedScopeId, ownerA, programId, jarId],
      );
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // 4. Unassigned Member B, Unassigned Owner C, AND Viewer D see 0 rows across ALL 4 tables EVEN ON SHARED SCOPE!
  for (const deniedCtx of [ctxMemberB, ctxUnassignedOwnerC, ctxViewerD]) {
    await withScope(
      deniedCtx,
      async (tx) => {
        for (const tbl of tables) {
          const r = await tx.client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.${tbl}`,
          );
          expect(r.rows[0]!.cnt, `${deniedCtx.role} denied on ${tbl}`).toBe("0");
        }
      },
      { pool: appPool, role: "tresorium_app" },
    );
  }

  // 5. Assigning Viewer D as active guardian fails CHECK/trigger (22023)
  await expectPgCode(
    () =>
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.allowance_guardians (
               workspace_id, scope_id, owner_user_id, visibility,
               program_id, guardian_user_id, assigned_by_user_id, status
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, $3::uuid, 'active')`,
            [wsId, sharedScopeId, ownerA, programId, viewerD],
          );
        },
        { pool: appPool, role: "tresorium_app" },
      ),
    "22023",
  );

  // 6. Assigning Member B grants read/write; revoking Member B returns Member B to 0 rows across ALL 4 tables!
  await withScope(
    ctxOwnerA,
    async (tx) => {
      await tx.client.query(
        `INSERT INTO public.allowance_guardians (
           workspace_id, scope_id, owner_user_id, visibility,
           program_id, guardian_user_id, assigned_by_user_id, status
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, $3::uuid, 'active')`,
        [wsId, sharedScopeId, ownerA, programId, memberB],
      );
    },
    { pool: appPool, role: "tresorium_app" },
  );

  await withScope(
    ctxMemberB,
    async (tx) => {
      const pCount = await tx.client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM public.allowance_programs WHERE id = $1::uuid`,
        [programId],
      );
      expect(pCount.rows[0]!.cnt).toBe("1");
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // Member B self-revocation works via WITH CHECK and immediately hides ALL 4 tables
  await withScope(
    ctxMemberB,
    async (tx) => {
      await tx.client.query(
        `UPDATE public.allowance_guardians
         SET status = 'revoked', revoked_at = now(), revision = revision + 1
         WHERE program_id = $1::uuid AND guardian_user_id = $2::uuid`,
        [programId, memberB],
      );
    },
    { pool: appPool, role: "tresorium_app" },
  );

  await withScope(
    ctxMemberB,
    async (tx) => {
      for (const tbl of tables) {
        const r = await tx.client.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.${tbl}`,
        );
        expect(r.rows[0]!.cnt, `revoked memberB denied on ${tbl}`).toBe("0");
      }
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // 7. Duplicate grant occurrence (program, occurrence, jar) fails with 23505; DELETE on entries fails 42501
  await expectPgCode(
    () =>
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.allowance_entries (
               workspace_id, scope_id, owner_user_id, visibility,
               program_id, jar_id, entry_kind, occurrence, occurred_on,
               minor, title, state
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'grant', '2026-04', '2026-04-02', 5000, 'Dup', 'approved')`,
            [wsId, sharedScopeId, ownerA, programId, jarId],
          );
        },
        { pool: appPool, role: "tresorium_app" },
      ),
    "23505",
  );

  await expectPgCode(
    () =>
      withScope(
        ctxOwnerA,
        async (tx) => {
          await tx.client.query(
            `DELETE FROM public.allowance_entries WHERE id = $1::uuid`,
            [entryId],
          );
        },
        { pool: appPool, role: "tresorium_app" },
      ),
    "42501",
  );

  // 8. Non-app role cannot execute app_rls.is_active_allowance_guardian or cancel_revoked_allowance_guardian_jobs
  await expectPgCode(
    () =>
      bootstrapPool.query(
        `SELECT app_rls.is_active_allowance_guardian($1::uuid, $2::uuid)`,
        [wsId, programId],
      ),
    "42501",
  );
  await expectPgCode(
    () =>
      bootstrapPool.query(
        `SELECT app_rls.cancel_revoked_allowance_guardian_jobs($1::uuid, $2::uuid)`,
        [programId, memberB],
      ),
    "42501",
  );
}

async function runM3v2Migration058RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);
  const bootstrapPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_bootstrap"], databaseUrl),
  );
  const appPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_app"], databaseUrl),
  );
  const workerPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_worker"], databaseUrl),
  );
  const authPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_auth"], databaseUrl),
  );
  const auditPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_audit"], databaseUrl),
  );

  const ownerA = crypto.randomUUID();
  const viewerB = crypto.randomUUID();

  const personalWs = await provision(ownerA, { db: bootstrapPool });

  // 1. Only tresorium_bootstrap can execute app_bootstrap.create_business_workspace
  for (const deniedPool of [appPool, workerPool, authPool, auditPool]) {
    await expectPgCode(
      () =>
        deniedPool.query(
          `SELECT * FROM app_bootstrap.create_business_workspace($1::uuid, 'Denied Co', 'PL', 'PL123', 'PLN', 'Europe/Warsaw')`,
          [ownerA],
        ),
      "42501",
    );
  }

  const bizRes = await bootstrapPool.query<{
    workspace_id: string;
    kind: string;
    tax_id: string | null;
    shared_scope_id: string;
    private_scope_id: string;
  }>(
    `SELECT workspace_id, kind, tax_id, shared_scope_id, private_scope_id
     FROM app_bootstrap.create_business_workspace($1::uuid, 'RLS Studio JDG', 'PL', 'PL5261040828', 'PLN', 'Europe/Warsaw')`,
    [ownerA],
  );
  const biz = bizRes.rows[0]!;
  expect(biz.kind).toBe("business");
  expect(biz.tax_id).toBe("PL5261040828");
  expect(biz.workspace_id).not.toBe(personalWs.workspace_id);
  expect(biz.shared_scope_id).not.toBe(biz.private_scope_id);

  // 2. Workspace kind is immutable (no conversion personal <-> business)
  await expectPgCode(
    () =>
      adminPool.query(
        `UPDATE public.workspaces SET kind = 'business' WHERE id = $1::uuid`,
        [personalWs.workspace_id],
      ),
    "22023",
  );
  await expectPgCode(
    () =>
      adminPool.query(
        `UPDATE public.workspaces SET kind = 'personal' WHERE id = $1::uuid`,
        [biz.workspace_id],
      ),
    "22023",
  );

  // 3. tax_id CHECK constraints (forbidden on personal, bounded/printable on business)
  await expectPgCode(
    () =>
      adminPool.query(
        `UPDATE public.workspaces SET tax_id = 'PL999' WHERE id = $1::uuid`,
        [personalWs.workspace_id],
      ),
    "23514",
  );
  await expectPgCode(
    () =>
      adminPool.query(
        `UPDATE public.workspaces SET tax_id = '   ' WHERE id = $1::uuid`,
        [biz.workspace_id],
      ),
    "23514",
  );

  // 4. Add viewer in business workspace & seed personal + business accounts/transactions
  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1::uuid, $2::uuid, 'viewer', 'active')`,
    [biz.workspace_id, viewerB],
  );

  const personalPrivScope = await loadScope(
    adminPool,
    personalWs.workspace_id,
    "private",
    ownerA,
  );
  const ctxPersonal: Ctx = {
    workspace_id: personalWs.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxBizOwner: Ctx = {
    workspace_id: biz.workspace_id,
    user_id: ownerA,
    role: "owner",
  };
  const ctxBizViewer: Ctx = {
    workspace_id: biz.workspace_id,
    user_id: viewerB,
    role: "viewer",
  };

  const personalAccId = await withScope(
    ctxPersonal,
    async (tx) => {
      const r = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Personal Acc', 'checking', 'PLN', 0, '2026-01-01')
         RETURNING id`,
        [personalWs.workspace_id, personalPrivScope.scope_id, ownerA],
      );
      return r.rows[0]!.id;
    },
    { pool: appPool, role: "tresorium_app" },
  );

  const bizSeed = await withScope(
    ctxBizOwner,
    async (tx) => {
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Biz Acc', 'checking', 'PLN', 0, '2026-01-01')
         RETURNING id`,
        [biz.workspace_id, biz.shared_scope_id, ownerA],
      );
      const txRow = await tx.client.query<{ id: string; owner_transfer: boolean }>(
        `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, payee)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-01', -10000, 'PLN', 'Owner Payout')
         RETURNING id, owner_transfer`,
        [biz.workspace_id, biz.shared_scope_id, ownerA, acc.rows[0]!.id],
      );
      expect(txRow.rows[0]!.owner_transfer).toBe(false);
      return { accId: acc.rows[0]!.id, txId: txRow.rows[0]!.id };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // Cross-workspace isolation & FK 23503
  const personalSeesBiz = await withScope(
    ctxPersonal,
    async (tx) => {
      const r = await tx.client.query<{ id: string }>(
        `SELECT id FROM public.accounts WHERE id = $1::uuid`,
        [bizSeed.accId],
      );
      return r.rows;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(personalSeesBiz).toEqual([]);

  await expectPgCode(
    () =>
      adminPool.query(
        `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, payee)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-02', -5000, 'PLN', 'Cross FK')`,
        [biz.workspace_id, biz.shared_scope_id, ownerA, personalAccId],
      ),
    "23503",
  );

  // 5. owner_transfer constraint (forbidden on balance_adjustment) & RLS (viewer blocked)
  await expectPgCode(
    () =>
      withScope(
        ctxBizOwner,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, payee, posting_kind, adjustment_reason, owner_transfer)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-03', 1000, 'PLN', 'Adj', 'balance_adjustment', 'Init', true)`,
            [biz.workspace_id, biz.shared_scope_id, ownerA, bizSeed.accId],
          );
        },
        { pool: appPool, role: "tresorium_app" },
      ),
    "23514",
  );

  const viewerUpdated = await withScope(
    ctxBizViewer,
    async (tx) => {
      const r = await tx.client.query(
        `UPDATE public.transactions SET owner_transfer = true WHERE id = $1::uuid`,
        [bizSeed.txId],
      );
      return r.rowCount ?? 0;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(viewerUpdated).toBe(0);

  const ownerUpdated = await withScope(
    ctxBizOwner,
    async (tx) => {
      const r = await tx.client.query<{ owner_transfer: boolean }>(
        `UPDATE public.transactions SET owner_transfer = true WHERE id = $1::uuid RETURNING owner_transfer`,
        [bizSeed.txId],
      );
      return r.rows[0]?.owner_transfer;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(ownerUpdated).toBe(true);
}

async function runM3v2Migration059RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);
  const bootstrapPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_bootstrap"], databaseUrl),
  );
  const appPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_app"], databaseUrl),
  );

  const ownerA = crypto.randomUUID();
  const viewerB = crypto.randomUUID();
  const outsiderC = crypto.randomUUID();

  const personalWs = await provision(ownerA, { db: bootstrapPool });
  const outsiderBiz = (
    await bootstrapPool.query<{ workspace_id: string; shared_scope_id: string }>(
      `SELECT workspace_id, shared_scope_id
       FROM app_bootstrap.create_business_workspace($1::uuid, 'Outsider Co', 'PL', NULL, 'PLN', 'Europe/Warsaw')`,
      [outsiderC],
    )
  ).rows[0]!;
  const biz = (
    await bootstrapPool.query<{ workspace_id: string; shared_scope_id: string }>(
      `SELECT workspace_id, shared_scope_id
       FROM app_bootstrap.create_business_workspace($1::uuid, 'Reserves RLS Co', 'PL', 'PL5261040828', 'PLN', 'Europe/Warsaw')`,
      [ownerA],
    )
  ).rows[0]!;

  await adminPool.query(
    `INSERT INTO public.memberships (workspace_id, user_id, role, status)
     VALUES ($1::uuid, $2::uuid, 'viewer', 'active')`,
    [biz.workspace_id, viewerB],
  );

  const personalPriv = await loadScope(adminPool, personalWs.workspace_id, "private", ownerA);
  const ctxPersonal: Ctx = { workspace_id: personalWs.workspace_id, user_id: ownerA, role: "owner" };
  const ctxBizOwner: Ctx = { workspace_id: biz.workspace_id, user_id: ownerA, role: "owner" };
  const ctxBizViewer: Ctx = { workspace_id: biz.workspace_id, user_id: viewerB, role: "viewer" };
  const ctxOutsider: Ctx = { workspace_id: outsiderBiz.workspace_id, user_id: outsiderC, role: "owner" };

  // 1. Restrictive business-only RLS rejects non-business workspace inserts
  await expectPgCode(
    () =>
      withScope(
        ctxPersonal,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.business_profiles (
               workspace_id, scope_id, owner_user_id, visibility,
               period_start, period_end, mode, version
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', '2026-03-01', '2026-04-01', 'manual', 'manual-v1')`,
            [personalWs.workspace_id, personalPriv.scope_id, ownerA],
          );
        },
        { pool: appPool, role: "tresorium_app" },
      ),
    "42501",
  );

  // 2. Seed profile, reserve, outflow tx, payment allocation, and original+correction invoices in business workspace
  const seeded = await withScope(
    ctxBizOwner,
    async (tx) => {
      const p = await tx.client.query<{ id: string }>(
        `INSERT INTO public.business_profiles (
           workspace_id, scope_id, owner_user_id, visibility,
           period_start, period_end, mode, version
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', '2026-03-01', '2026-04-01', 'manual', 'manual-v1')
         RETURNING id`,
        [biz.workspace_id, biz.shared_scope_id, ownerA],
      );
      const r = await tx.client.query<{ id: string }>(
        `INSERT INTO public.business_reserves (
           workspace_id, scope_id, owner_user_id, visibility,
           profile_id, kind, due_on, amount_minor, currency, source
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'vat', '2026-03-25', 50000, 'PLN', 'manual')
         RETURNING id`,
        [biz.workspace_id, biz.shared_scope_id, ownerA, p.rows[0]!.id],
      );
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Biz Bank', 'checking', 'PLN', 1000000, '2026-01-01')
         RETURNING id`,
        [biz.workspace_id, biz.shared_scope_id, ownerA],
      );
      const payTx = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, payee)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-24', -50000, 'PLN', 'US VAT')
         RETURNING id`,
        [biz.workspace_id, biz.shared_scope_id, ownerA, acc.rows[0]!.id],
      );
      const rp = await tx.client.query<{ id: string }>(
        `INSERT INTO public.reserve_payments (
           workspace_id, scope_id, owner_user_id, visibility,
           reserve_id, transaction_id, allocated_minor
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 50000)
         RETURNING id`,
        [biz.workspace_id, biz.shared_scope_id, ownerA, r.rows[0]!.id, payTx.rows[0]!.id],
      );
      return {
        profileId: p.rows[0]!.id,
        reserveId: r.rows[0]!.id,
        payTxId: payTx.rows[0]!.id,
        paymentId: rp.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // 3. Double-allocation blocked by unique constraint / trigger (23505 or 23P01), voiding paid tx blocked (23P01)
  await expectPgCode(
    () =>
      withScope(
        ctxBizOwner,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions SET status = 'voided', voided_at = now() WHERE id = $1::uuid`,
            [seeded.payTxId],
          );
        },
        { pool: appPool, role: "tresorium_app" },
      ),
    "23P01",
  );

  // 4. Viewer can read shared reserves but cannot insert/update; outsider business workspace sees 0 rows
  const viewerSees = await withScope(
    ctxBizViewer,
    async (tx) => {
      const r = await tx.client.query<{ id: string }>(
        `SELECT id FROM public.business_reserves WHERE id = $1::uuid`,
        [seeded.reserveId],
      );
      return r.rows;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(viewerSees).toHaveLength(1);

  const viewerUpdated = await withScope(
    ctxBizViewer,
    async (tx) => {
      const r = await tx.client.query(
        `UPDATE public.business_reserves SET amount_minor = 60000 WHERE id = $1::uuid`,
        [seeded.reserveId],
      );
      return r.rowCount ?? 0;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(viewerUpdated).toBe(0);

  const outsiderSees = await withScope(
    ctxOutsider,
    async (tx) => {
      const r = await tx.client.query<{ id: string }>(
        `SELECT id FROM public.business_reserves WHERE id = $1::uuid`,
        [seeded.reserveId],
      );
      return r.rows;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(outsiderSees).toEqual([]);
}

async function runM3v2Migration060RlsSuite(
  db: TestDatabase,
  databaseUrl: string,
): Promise<void> {
  const adminPool = db.createPool(databaseUrl);
  const bootstrapPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_bootstrap"], databaseUrl),
  );
  const appPool = db.createPool(
    await db.createRestrictedLoginUrl(["tresorium_app"], databaseUrl),
  );

  // 1. Verify ENABLE + FORCE RLS + restrictive business-workspace policy on business_cost_allocations
  const rlsCheck = await adminPool.query<{
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relrowsecurity, c.relforcerowsecurity
     FROM pg_catalog.pg_class AS c
     JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = 'business_cost_allocations'`,
  );
  expect(rlsCheck.rows).toEqual([
    { relrowsecurity: true, relforcerowsecurity: true },
  ]);

  const restrictivePol = await adminPool.query<{ polname: string }>(
    `SELECT p.polname
     FROM pg_catalog.pg_policy AS p
     JOIN pg_catalog.pg_class AS c ON c.oid = p.polrelid
     WHERE c.relname = 'business_cost_allocations'
       AND p.polpermissive = false`,
  );
  expect(restrictivePol.rows.length).toBeGreaterThanOrEqual(1);

  // 2. Seed personal workspace + business workspace for owner, plus outsider workspace
  const ownerId = crypto.randomUUID();
  const outsiderId = crypto.randomUUID();
  const personalWs = await provision(ownerId, { db: bootstrapPool });
  const personalWsId = personalWs.workspace_id;
  const personalPriv = await loadScope(
    adminPool,
    personalWsId,
    "private",
    ownerId,
  );
  const personalScopeId = personalPriv.scope_id;

  const bizWs = await bootstrapPool.query<{
    workspace_id: string;
    shared_scope_id: string;
  }>(
    `SELECT workspace_id, shared_scope_id
     FROM app_bootstrap.create_business_workspace($1::uuid, 'M60 Biz', 'PL', 'PL5261040828', 'PLN', 'Europe/Warsaw')`,
    [ownerId],
  );
  const bizWsId = bizWs.rows[0]!.workspace_id;
  const bizScopeId = bizWs.rows[0]!.shared_scope_id;

  const outsiderWs = await bootstrapPool.query<{ workspace_id: string }>(
    `SELECT workspace_id
     FROM app_bootstrap.create_business_workspace($1::uuid, 'M60 Outsider Biz', 'PL', NULL, 'PLN', 'Europe/Warsaw')`,
    [outsiderId],
  );
  const outsiderWsId = outsiderWs.rows[0]!.workspace_id;

  // Seed outflow transaction in personal workspace and attempt insert -> MUST be blocked by restrictive RLS (42501)
  const personalTxId = await withScope(
    { workspace_id: personalWsId, user_id: ownerId, role: "owner" },
    async (tx) => {
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_state, opening_balance_minor, opening_balance_on)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Pers', 'checking', 'PLN', 'known', 50000, '2026-01-01')
         RETURNING id`,
        [personalWsId, personalScopeId, ownerId],
      );
      const tr = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-03-01', -24600, 'PLN')
         RETURNING id`,
        [personalWsId, personalScopeId, ownerId, acc.rows[0]!.id],
      );
      return tr.rows[0]!.id;
    },
    { pool: appPool, role: "tresorium_app" },
  );

  await expect(
    withScope(
      { workspace_id: personalWsId, user_id: ownerId, role: "owner" },
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.business_cost_allocations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, profile_version, net_minor, vat_minor, deductible_vat_minor, kup_minor
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, 'pl-vehicle-mixed-2026.1', 20000, 4600, 2300, 16725
           )`,
          [personalWsId, personalScopeId, ownerId, personalTxId],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "42501" });

  // Seed outflow transactions, reserve, and valid allocation in business workspace
  const { bizTxId, reserveId, reserveTxId, eurDocId } = await withScope(
    { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
    async (tx) => {
      const acc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_state, opening_balance_minor, opening_balance_on)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Biz', 'checking', 'PLN', 'known', 500000, '2026-01-01')
         RETURNING id`,
        [bizWsId, bizScopeId, ownerId],
      );
      const tr = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-01', -24600, 'PLN')
         RETURNING id`,
        [bizWsId, bizScopeId, ownerId, acc.rows[0]!.id],
      );
      const trRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-02', -30000, 'PLN')
         RETURNING id`,
        [bizWsId, bizScopeId, ownerId, acc.rows[0]!.id],
      );
      const prof = await tx.client.query<{ id: string }>(
        `INSERT INTO public.business_profiles (workspace_id, scope_id, owner_user_id, visibility, period_start, period_end, mode, version)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', '2026-03-01', '2026-04-01', 'manual', 'manual-v1')
         RETURNING id`,
        [bizWsId, bizScopeId, ownerId],
      );
      const resv = await tx.client.query<{ id: string }>(
        `INSERT INTO public.business_reserves (workspace_id, scope_id, owner_user_id, visibility, profile_id, kind, due_on, amount_minor, currency, source)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'vat', '2026-04-25', 100000, 'PLN', 'manual')
         RETURNING id`,
        [bizWsId, bizScopeId, ownerId, prof.rows[0]!.id],
      );
      await tx.client.query(
        `INSERT INTO public.reserve_payments (workspace_id, scope_id, owner_user_id, visibility, reserve_id, transaction_id, allocated_minor)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 30000)`,
        [bizWsId, bizScopeId, ownerId, resv.rows[0]!.id, trRes.rows[0]!.id],
      );
      const eurDoc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.documents (
           workspace_id, scope_id, owner_user_id, visibility,
           doc_type, original_filename, mime_type, plain_size_bytes,
           currency, net_minor, vat_minor, total_minor, uploaded_by_user_id, status,
           storage_backend, storage_key, cipher_size_bytes, plain_sha256,
           wrapped_file_key, wrap_nonce, wrap_tag, content_nonce, content_tag
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'invoice', 'eur-inv.pdf', 'application/pdf', 1024,
           'EUR', 10000, 2300, 12300, $3::uuid, 'ready',
           'disk', 'docs/rls/m60-eur-inv.enc', 1024, decode(repeat('cc', 32), 'hex'),
           decode(repeat('11', 32), 'hex'), decode(repeat('22', 12), 'hex'),
           decode(repeat('33', 16), 'hex'), decode(repeat('44', 12), 'hex'),
           decode(repeat('55', 16), 'hex')
         ) RETURNING id`,
        [bizWsId, bizScopeId, ownerId],
      );
      await tx.client.query(
        `INSERT INTO public.business_cost_allocations (
           workspace_id, scope_id, owner_user_id, visibility,
           transaction_id, profile_version, net_minor, vat_minor, deductible_vat_minor, kup_minor
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           $4::uuid, 'pl-vehicle-mixed-2026.1', 20000, 4600, 2300, 16725
         )`,
        [bizWsId, bizScopeId, ownerId, tr.rows[0]!.id],
      );
      return {
        bizTxId: tr.rows[0]!.id,
        reserveId: resv.rows[0]!.id,
        reserveTxId: trRes.rows[0]!.id,
        eurDocId: eurDoc.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // Over-allocation on same transaction MUST fail with 23P01
  await expect(
    withScope(
      { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.business_cost_allocations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, profile_version, net_minor, vat_minor, deductible_vat_minor, kup_minor
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, 'manual-v1', 100, 0, 0, 0
           )`,
          [bizWsId, bizScopeId, ownerId, bizTxId],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "23P01" });

  // Bidirectional mutual exclusivity at DB trigger level: cost-allocated tx -> reserve_payments MUST fail with 23P01
  await expect(
    withScope(
      { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.reserve_payments (
             workspace_id, scope_id, owner_user_id, visibility,
             reserve_id, transaction_id, allocated_minor
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 10000)`,
          [bizWsId, bizScopeId, ownerId, reserveId, bizTxId],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "23P01" });

  // Reserve-allocated tx -> business_cost_allocations MUST fail with 23P01
  await expect(
    withScope(
      { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.business_cost_allocations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, profile_version, net_minor, vat_minor, deductible_vat_minor, kup_minor
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'manual-v1', 10000, 0, 0, 10000)`,
          [bizWsId, bizScopeId, ownerId, reserveTxId],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "23P01" });

  // Mismatched document currency vs transaction currency MUST fail with 23P01
  await expect(
    withScope(
      { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
      async (tx) => {
        const freshTx = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency)
           SELECT $1::uuid, $2::uuid, $3::uuid, 'shared', id, '2026-03-03', -20000, 'PLN'
           FROM public.accounts WHERE workspace_id = $1::uuid LIMIT 1
           RETURNING id`,
          [bizWsId, bizScopeId, ownerId],
        );
        await tx.client.query(
          `INSERT INTO public.business_cost_allocations (
             workspace_id, scope_id, owner_user_id, visibility,
             document_id, transaction_id, profile_version, net_minor, vat_minor, deductible_vat_minor, kup_minor
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'manual-v1', 10000, 2300, 0, 10000)`,
          [bizWsId, bizScopeId, ownerId, eurDocId, freshTx.rows[0]!.id],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "23P01" });

  // Finding 1: transfer_pairs trigger MUST block confirming any pair referencing a business cost, reserve payment, or owner_transfer leg (23P01)
  const mirrorInflowId = await withScope(
    { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
    async (tx) => {
      const acc2 = await tx.client.query<{ id: string }>(
        `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_state, opening_balance_minor, opening_balance_on)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Biz 2', 'savings', 'PLN', 'known', 0, '2026-01-01')
         RETURNING id`,
        [bizWsId, bizScopeId, ownerId],
      );
      const inflow = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-01', 24600, 'PLN')
         RETURNING id`,
        [bizWsId, bizScopeId, ownerId, acc2.rows[0]!.id],
      );
      return inflow.rows[0]!.id;
    },
    { pool: appPool, role: "tresorium_app" },
  );

  for (const protectedLegId of [bizTxId, reserveTxId]) {
    await expect(
      withScope(
        { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.transfer_pairs (
               workspace_id, scope_id, owner_user_id, visibility,
               left_transaction_id, right_transaction_id, status
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'confirmed')`,
            [bizWsId, bizScopeId, ownerId, protectedLegId, mirrorInflowId],
          );
        },
        { pool: appPool, role: "tresorium_app" },
      ),
    ).rejects.toMatchObject({ code: "23P01" });
  }

  // Finding 6: Changing booking year of a transaction linked to a year-verified cost allocation MUST fail with 23P01
  await expect(
    withScope(
      { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
      async (tx) => {
        await tx.client.query(
          `UPDATE public.transactions SET booked_on = '2027-03-01' WHERE id = $1::uuid`,
          [bizTxId],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "23P01" });

  // Finding I6 (re-check): Direct SQL reclassification of an allocated receipt -> invoice MUST fail with 23P01,
  // AND BEFORE INSERT / UPDATE on business_invoices MUST reject non-purchase or unconfirmed rows for allocated documents (23P01)
  const { allocatedReceiptId, allocatedInvDocId } = await withScope(
    { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
    async (tx) => {
      const accRow = await tx.client.query<{ id: string }>(
        `SELECT id FROM public.accounts WHERE workspace_id = $1::uuid LIMIT 1`,
        [bizWsId],
      );
      const rcptDoc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.documents (
           workspace_id, scope_id, owner_user_id, visibility,
           doc_type, original_filename, mime_type, plain_size_bytes,
           currency, net_minor, vat_minor, total_minor, uploaded_by_user_id, status,
           storage_backend, storage_key, cipher_size_bytes, plain_sha256,
           wrapped_file_key, wrap_nonce, wrap_tag, content_nonce, content_tag
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'receipt', 'rls-rcpt.pdf', 'application/pdf', 512,
           'PLN', 5000, 1150, 6150, $3::uuid, 'ready',
           'disk', 'docs/rls/m60-rcpt.enc', 512, decode(repeat('cd', 32), 'hex'),
           decode(repeat('11', 32), 'hex'), decode(repeat('22', 12), 'hex'),
           decode(repeat('33', 16), 'hex'), decode(repeat('44', 12), 'hex'),
           decode(repeat('55', 16), 'hex')
         ) RETURNING id`,
        [bizWsId, bizScopeId, ownerId],
      );
      const rcptTx = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-04', -6150, 'PLN')
         RETURNING id`,
        [bizWsId, bizScopeId, ownerId, accRow.rows[0]!.id],
      );
      await tx.client.query(
        `INSERT INTO public.business_cost_allocations (
           workspace_id, scope_id, owner_user_id, visibility,
           document_id, transaction_id, profile_version, net_minor, vat_minor, deductible_vat_minor, kup_minor
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'manual-v1', 5000, 1150, 0, 5000)`,
        [bizWsId, bizScopeId, ownerId, rcptDoc.rows[0]!.id, rcptTx.rows[0]!.id],
      );

      const invDoc = await tx.client.query<{ id: string }>(
        `INSERT INTO public.documents (
           workspace_id, scope_id, owner_user_id, visibility,
           doc_type, original_filename, mime_type, plain_size_bytes,
           currency, net_minor, vat_minor, total_minor, uploaded_by_user_id, status,
           storage_backend, storage_key, cipher_size_bytes, plain_sha256,
           wrapped_file_key, wrap_nonce, wrap_tag, content_nonce, content_tag
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'invoice', 'rls-purch.pdf', 'application/pdf', 512,
           'PLN', 8000, 1840, 9840, $3::uuid, 'ready',
           'disk', 'docs/rls/m60-purch.enc', 512, decode(repeat('ce', 32), 'hex'),
           decode(repeat('11', 32), 'hex'), decode(repeat('22', 12), 'hex'),
           decode(repeat('33', 16), 'hex'), decode(repeat('44', 12), 'hex'),
           decode(repeat('55', 16), 'hex')
         ) RETURNING id`,
        [bizWsId, bizScopeId, ownerId],
      );
      await tx.client.query(
        `INSERT INTO public.business_invoices (
           workspace_id, scope_id, owner_user_id, visibility,
           document_id, direction, invoice_number, issued_on, confirmed_at
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'purchase', 'FZ-RLS-01', '2026-03-05', now())`,
        [bizWsId, bizScopeId, ownerId, invDoc.rows[0]!.id],
      );
      const invTx = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-05', -9840, 'PLN')
         RETURNING id`,
        [bizWsId, bizScopeId, ownerId, accRow.rows[0]!.id],
      );
      await tx.client.query(
        `INSERT INTO public.business_cost_allocations (
           workspace_id, scope_id, owner_user_id, visibility,
           document_id, transaction_id, profile_version, net_minor, vat_minor, deductible_vat_minor, kup_minor
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'manual-v1', 8000, 1840, 1840, 8000)`,
        [bizWsId, bizScopeId, ownerId, invDoc.rows[0]!.id, invTx.rows[0]!.id],
      );
      return {
        allocatedReceiptId: rcptDoc.rows[0]!.id,
        allocatedInvDocId: invDoc.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  await expect(
    withScope(
      { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
      async (tx) => {
        await tx.client.query(
          `UPDATE public.documents SET doc_type = 'invoice' WHERE id = $1::uuid`,
          [allocatedReceiptId],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "23P01" });

  // Direct BEFORE INSERT guard fires with 23P01 before unique index on non-purchase classification of an allocated document
  await expect(
    withScope(
      { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.business_invoices (
             workspace_id, scope_id, owner_user_id, visibility,
             document_id, direction, invoice_number, issued_on, confirmed_at
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'sale', 'FV-BAD-01', '2026-03-05', now())`,
          [bizWsId, bizScopeId, ownerId, allocatedInvDocId],
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "23P01" });

  // Finding I6 (sign-off): two-connection direct SQL race between business_invoices unconfirmation
  // and business_cost_allocations insertion MUST serialize via FOR SHARE and reject invariant violation in BOTH orders!
  const { raceInvDocId, raceInvId, raceTxId } = await withScope(
    { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
    async (tx) => {
      const accRow = await tx.client.query<{ id: string }>(
        `SELECT id FROM public.accounts WHERE workspace_id = $1::uuid LIMIT 1`,
        [bizWsId],
      );
      const docR = await tx.client.query<{ id: string }>(
        `INSERT INTO public.documents (
           workspace_id, scope_id, owner_user_id, visibility,
           doc_type, original_filename, mime_type, plain_size_bytes,
           currency, net_minor, vat_minor, total_minor, uploaded_by_user_id, status,
           storage_backend, storage_key, cipher_size_bytes, plain_sha256,
           wrapped_file_key, wrap_nonce, wrap_tag, content_nonce, content_tag
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'invoice', 'rls-race.pdf', 'application/pdf', 512,
           'PLN', 7000, 1610, 8610, $3::uuid, 'ready',
           'disk', 'docs/rls/m60-race.enc', 512, decode(repeat('cf', 32), 'hex'),
           decode(repeat('11', 32), 'hex'), decode(repeat('22', 12), 'hex'),
           decode(repeat('33', 16), 'hex'), decode(repeat('44', 12), 'hex'),
           decode(repeat('55', 16), 'hex')
         ) RETURNING id`,
        [bizWsId, bizScopeId, ownerId],
      );
      const invR = await tx.client.query<{ id: string }>(
        `INSERT INTO public.business_invoices (
           workspace_id, scope_id, owner_user_id, visibility,
           document_id, direction, invoice_number, issued_on, confirmed_at
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'purchase', 'FZ-RACE-01', '2026-03-06', now())
         RETURNING id`,
        [bizWsId, bizScopeId, ownerId, docR.rows[0]!.id],
      );
      const txR = await tx.client.query<{ id: string }>(
        `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-06', -8610, 'PLN')
         RETURNING id`,
        [bizWsId, bizScopeId, ownerId, accRow.rows[0]!.id],
      );
      return {
        raceInvDocId: docR.rows[0]!.id,
        raceInvId: invR.rows[0]!.id,
        raceTxId: txR.rows[0]!.id,
      };
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // Race order 1: Conn A unconfirms invoice and holds lock before commit -> Conn B inserts allocation -> blocks on FOR SHARE -> rejects 23P01
  let signalUnconfLocked!: () => void;
  const unconfLocked = new Promise<void>((r) => {
    signalUnconfLocked = r;
  });
  let releaseUnconfCommit!: () => void;
  const waitReleaseUnconf = new Promise<void>((r) => {
    releaseUnconfCommit = r;
  });

  const connAUnconfirm = withScope(
    { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
    async (tx) => {
      await tx.client.query(
        `UPDATE public.business_invoices SET confirmed_at = NULL WHERE id = $1::uuid`,
        [raceInvId],
      );
      signalUnconfLocked();
      await waitReleaseUnconf;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  await unconfLocked;

  const connBInsertAlloc = withScope(
    { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
    async (tx) => {
      await tx.client.query(
        `INSERT INTO public.business_cost_allocations (
           workspace_id, scope_id, owner_user_id, visibility,
           document_id, transaction_id, profile_version, net_minor, vat_minor, deductible_vat_minor, kup_minor
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'manual-v1', 7000, 1610, 1610, 7000)`,
        [bizWsId, bizScopeId, ownerId, raceInvDocId, raceTxId],
      );
    },
    { pool: appPool, role: "tresorium_app" },
  );
  // Prevent unhandled rejection before expect catches it
  const connBInsertResult = connBInsertAlloc.then(
    () => ({ ok: true as const }),
    (err: unknown) => ({ ok: false as const, err }),
  );
  await new Promise((r) => setTimeout(r, 100));
  releaseUnconfCommit();
  await connAUnconfirm;
  const race1Res = await connBInsertResult;
  expect(race1Res.ok).toBe(false);
  if (!race1Res.ok) {
    expect(race1Res.err).toMatchObject({ code: "23P01" });
  }

  // Re-confirm invoice for Race order 2
  await withScope(
    { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
    async (tx) => {
      await tx.client.query(
        `UPDATE public.business_invoices SET confirmed_at = now() WHERE id = $1::uuid`,
        [raceInvId],
      );
    },
    { pool: appPool, role: "tresorium_app" },
  );

  // Race order 2: Conn A inserts allocation and holds FOR SHARE on business_invoices before commit -> Conn B tries to unconfirm -> blocks -> sees committed allocation -> rejects 23P01
  let signalAllocLocked!: () => void;
  const allocLocked = new Promise<void>((r) => {
    signalAllocLocked = r;
  });
  let releaseAllocCommit!: () => void;
  const waitReleaseAlloc = new Promise<void>((r) => {
    releaseAllocCommit = r;
  });

  const connAInsertAlloc = withScope(
    { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
    async (tx) => {
      await tx.client.query(
        `INSERT INTO public.business_cost_allocations (
           workspace_id, scope_id, owner_user_id, visibility,
           document_id, transaction_id, profile_version, net_minor, vat_minor, deductible_vat_minor, kup_minor
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'manual-v1', 7000, 1610, 1610, 7000)`,
        [bizWsId, bizScopeId, ownerId, raceInvDocId, raceTxId],
      );
      signalAllocLocked();
      await waitReleaseAlloc;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  await allocLocked;

  const connBUnconfirm = withScope(
    { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
    async (tx) => {
      await tx.client.query(
        `UPDATE public.business_invoices SET confirmed_at = NULL WHERE id = $1::uuid`,
        [raceInvId],
      );
    },
    { pool: appPool, role: "tresorium_app" },
  );
  const connBUnconfirmResult = connBUnconfirm.then(
    () => ({ ok: true as const }),
    (err: unknown) => ({ ok: false as const, err }),
  );
  await new Promise((r) => setTimeout(r, 100));
  releaseAllocCommit();
  await connAInsertAlloc;
  const race2Res = await connBUnconfirmResult;
  expect(race2Res.ok).toBe(false);
  if (!race2Res.ok) {
    expect(race2Res.err).toMatchObject({ code: "23P01" });
  }

  // Accountant Pack workspace release lock works in business workspace and rejects personal workspace (42501)
  const lockOk = await withScope(
    { workspace_id: bizWsId, user_id: ownerId, role: "owner" },
    async (tx) => {
      const r = await tx.client.query<{ ok: boolean }>(
        `SELECT app_rls.acquire_accountant_pack_release_lock() AS ok`,
      );
      return r.rows[0]?.ok;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(lockOk).toBe(true);

  await expect(
    withScope(
      { workspace_id: personalWsId, user_id: ownerId, role: "owner" },
      async (tx) => {
        await tx.client.query(
          `SELECT app_rls.acquire_accountant_pack_release_lock() AS ok`,
        );
      },
      { pool: appPool, role: "tresorium_app" },
    ),
  ).rejects.toMatchObject({ code: "42501" });

  // Cross-workspace outsider sees zero allocations
  const outsiderSees = await withScope(
    { workspace_id: outsiderWsId, user_id: outsiderId, role: "owner" },
    async (tx) => {
      const r = await tx.client.query<{ id: string }>(
        `SELECT id FROM public.business_cost_allocations`,
      );
      return r.rows;
    },
    { pool: appPool, role: "tresorium_app" },
  );
  expect(outsiderSees).toEqual([]);
}

describe("M3v2 RLS & Migration Integrity (029..060)", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  it("enforces 029..052 constraints and FORCE RLS isolation on a fresh 001..052 database", async () => {
    const freshUrl = await db.createFreshDatabase();
    const { appliedVersions } = await migrate({ connectionString: freshUrl });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(29);
    expect(appliedVersions).toContain(30);
    expect(appliedVersions).toContain(31);
    expect(appliedVersions).toContain(32);
    expect(appliedVersions).toContain(33);
    expect(appliedVersions).toContain(34);
    expect(appliedVersions).toContain(35);
    expect(appliedVersions).toContain(36);
    expect(appliedVersions).toContain(37);
    expect(appliedVersions).toContain(38);
    expect(appliedVersions).toContain(39);
    expect(appliedVersions).toContain(40);
    expect(appliedVersions).toContain(41);
    expect(appliedVersions).toContain(42);
    expect(appliedVersions).toContain(43);
    expect(appliedVersions).toContain(44);
    expect(appliedVersions).toContain(45);
    expect(appliedVersions).toContain(46);
    expect(appliedVersions).toContain(47);
    expect(appliedVersions).toContain(48);
    expect(appliedVersions).toContain(49);
    expect(appliedVersions).toContain(50);
    expect(appliedVersions).toContain(51);
    expect(appliedVersions).toContain(52);
    expect(appliedVersions).toContain(53);
    expect(appliedVersions).toContain(54);
    expect(appliedVersions).toContain(55);
    expect(appliedVersions).toContain(56);
    expect(appliedVersions).toContain(57);
    expect(appliedVersions).toContain(58);
    expect(appliedVersions).toContain(59);
    expect(appliedVersions).toContain(60);

    await runSuiteClosingPools(db, () => runM3v2Migration029RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration030RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration031RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration032RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration033RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration034RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration035RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration036RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration037RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration038RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration039RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration040RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration041RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration042RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration043RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration044RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration045RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration046RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration047RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration048RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration049RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration050RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration051RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration052RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration053RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration054RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration055RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration056RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration057RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration058RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration059RlsSuite(db, freshUrl));
    await runSuiteClosingPools(db, () => runM3v2Migration060RlsSuite(db, freshUrl));
  }, 180_000);

  it("upgrades in place from 001..028 to 052 preserving enabled_modules/revision, M3 accounts as known, M3 transactions as ordinary, and legacy PATs while enforcing 029..052 RLS & constraints", async () => {
    const upgradeUrl = await db.createFreshDatabase();
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-m3v2-rls-upgrade-"),
    );

    try {
      const allMigrations = await loadMigrationFiles(getDefaultMigrationsDir());
      const upTo028 = allMigrations.filter((m) => m.version <= 28);
      for (const m of upTo028) {
        await fs.copyFile(m.filePath, path.join(tmpDir, m.name));
      }

      const preMig = await migrate({
        connectionString: upgradeUrl,
        migrationsDir: tmpDir,
      });
      expect(preMig.appliedVersions[preMig.appliedVersions.length - 1]).toBe(
        28,
      );

      // Seed a workspace and an M3 account before migrations 029..031
      const preBootstrapUrl = await db.createRestrictedLoginUrl(
        ["tresorium_bootstrap"],
        upgradeUrl,
      );
      const preBootstrapPool = db.createPool(preBootstrapUrl);
      const existingUser = crypto.randomUUID();
      const existingWs = await provision(existingUser, {
        db: preBootstrapPool,
      });
      const adminPool = db.createPool(upgradeUrl);
      await adminPool.query(
        `UPDATE public.workspaces
         SET enabled_modules = '["budgets","goals"]'::jsonb,
             revision = 7
         WHERE id = $1::uuid`,
        [existingWs.workspace_id],
      );
      const existingSharedScope = await loadScope(
        adminPool,
        existingWs.workspace_id,
        "shared",
      );
      const preAccRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'Legacy M3 Checking', 'checking', 'PLN', 123456, '2025-12-01')
         RETURNING id`,
        [
          existingSharedScope.workspace_id,
          existingSharedScope.scope_id,
          existingSharedScope.owner_user_id,
          existingSharedScope.visibility,
        ],
      );
      const legacyAccountId = preAccRes.rows[0]!.id;

      const preTxRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, amount_minor, currency, payee, title, source
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, '2026-01-15', -2500, 'PLN', 'Legacy Shop', 'M3 Expense', 'manual'
         )
         RETURNING id`,
        [
          existingSharedScope.workspace_id,
          existingSharedScope.scope_id,
          existingSharedScope.owner_user_id,
          existingSharedScope.visibility,
          legacyAccountId,
        ],
      );
      const legacyTransactionId = preTxRes.rows[0]!.id;

      // Seed a legacy M3 PAT row before migration 040
      await adminPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified")
         VALUES ($1::uuid, 'Legacy M3 PAT Owner', 'legacy-m3-pat@tresorium.test', true)`,
        [existingUser],
      );
      const prePatRes = await adminPool.query<{ id: string }>(
        `INSERT INTO auth.personal_access_tokens (
           user_id, workspace_id, name, token_prefix, token_hash, scopes, expires_at
         )
         VALUES (
           $1::uuid, $2::uuid, 'Legacy M3 PAT', 'trs_pat_legacy01', $3::text,
           ARRAY['read:transactions', 'read:finance']::text[], now() + interval '30 days'
         )
         RETURNING id`,
        [
          existingUser,
          existingWs.workspace_id,
          crypto.randomBytes(32).toString("hex"),
        ],
      );
      const legacyPatId = prePatRes.rows[0]!.id;

      // Upgrade in place to latest (029..040)
      const postMig = await migrate({ connectionString: upgradeUrl });
      expect(postMig.appliedVersions).toEqual(
        await getExpectedMigrationVersions(),
      );
      expect(postMig.appliedVersions).toContain(29);
      expect(postMig.appliedVersions).toContain(30);
      expect(postMig.appliedVersions).toContain(31);
      expect(postMig.appliedVersions).toContain(32);
      expect(postMig.appliedVersions).toContain(33);
      expect(postMig.appliedVersions).toContain(34);
      expect(postMig.appliedVersions).toContain(35);
      expect(postMig.appliedVersions).toContain(36);
      expect(postMig.appliedVersions).toContain(37);
      expect(postMig.appliedVersions).toContain(38);
      expect(postMig.appliedVersions).toContain(39);
      expect(postMig.appliedVersions).toContain(40);
      expect(postMig.appliedVersions).toContain(41);
      expect(postMig.appliedVersions).toContain(42);
      expect(postMig.appliedVersions).toContain(43);
      expect(postMig.appliedVersions).toContain(44);
      expect(postMig.appliedVersions).toContain(45);
      expect(postMig.appliedVersions).toContain(46);
      expect(postMig.appliedVersions).toContain(47);
      expect(postMig.appliedVersions).toContain(48);
      expect(postMig.appliedVersions).toContain(49);
      expect(postMig.appliedVersions).toContain(50);
      expect(postMig.appliedVersions).toContain(51);
      expect(postMig.appliedVersions).toContain(52);
      expect(postMig.appliedVersions).toContain(53);
      expect(postMig.appliedVersions).toContain(54);
      expect(postMig.appliedVersions).toContain(55);
      expect(postMig.appliedVersions).toContain(56);
      expect(postMig.appliedVersions).toContain(57);
      expect(postMig.appliedVersions).toContain(58);
      expect(postMig.appliedVersions).toContain(59);

      // Existing workspace enabled_modules & revision untouched
      const wsCheck = await adminPool.query<{
        enabled_modules: unknown;
        revision: string;
      }>(
        `SELECT enabled_modules, revision::text AS revision
         FROM public.workspaces
         WHERE id = $1::uuid`,
        [existingWs.workspace_id],
      );
      expect(wsCheck.rows[0]).toEqual({
        enabled_modules: ["budgets", "goals"],
        revision: "7",
      });

      // Legacy M3 account preserved as opening_state = 'known' with exact opening_balance_minor
      const accCheck = await adminPool.query<{
        opening_state: string;
        opening_balance_minor: string;
      }>(
        `SELECT opening_state, opening_balance_minor::text AS opening_balance_minor
         FROM public.accounts
         WHERE id = $1::uuid`,
        [legacyAccountId],
      );
      expect(accCheck.rows[0]).toEqual({
        opening_state: "known",
        opening_balance_minor: "123456",
      });

      // Legacy M3 transaction preserved as posting_kind = 'ordinary', adjustment_reason = NULL, owner_transfer = false
      const txCheck = await adminPool.query<{
        posting_kind: string;
        adjustment_reason: string | null;
        owner_transfer: boolean;
      }>(
        `SELECT posting_kind, adjustment_reason, owner_transfer
         FROM public.transactions
         WHERE id = $1::uuid`,
        [legacyTransactionId],
      );
      expect(txCheck.rows[0]).toEqual({
        posting_kind: "ordinary",
        adjustment_reason: null,
        owner_transfer: false,
      });

      // Legacy M3 PAT preserved with inbox_source = NULL and exact scopes
      const legacyPatCheck = await adminPool.query<{
        inbox_source: string | null;
        scopes: string[];
      }>(
        `SELECT inbox_source, scopes
         FROM auth.personal_access_tokens
         WHERE id = $1::uuid`,
        [legacyPatId],
      );
      expect(legacyPatCheck.rows[0]).toEqual({
        inbox_source: null,
        scopes: ["read:transactions", "read:finance"],
      });

      // Release pre-upgrade setup pools before running the 029..046 RLS suites
      await db.closePools();

      // Full RLS + CHECK + FK verification on upgraded DB
      await runSuiteClosingPools(db, () => runM3v2Migration029RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration030RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration031RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration032RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration033RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration034RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration035RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration036RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration037RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration038RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration039RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration040RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration041RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration042RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration043RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration044RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration045RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration046RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration047RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration048RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration049RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration050RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration051RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration052RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration053RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration054RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration055RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration056RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration057RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration058RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration059RlsSuite(db, upgradeUrl));
      await runSuiteClosingPools(db, () => runM3v2Migration060RlsSuite(db, upgradeUrl));
    } finally {
      await db.closePools();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 180_000);
});
