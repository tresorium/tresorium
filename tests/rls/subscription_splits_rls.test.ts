import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveTargetScope } from "../../apps/api/src/accounts.js";
import {
  EXPORT_EXCLUDED_TABLES,
  EXPORTABLE_TABLES,
} from "../../apps/api/src/export.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { getRestoreSections } from "../../apps/api/src/restore.js";
import type { Ctx, Id, Scope } from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  createTestDatabase,
  type TestDatabase,
  type TestPgPool,
} from "../pg.js";

const NEW_TABLES = [
  "subscription_splits",
  "subscription_split_participants",
  "subscription_split_accruals",
  "subscription_split_accrual_items",
] as const;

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

describe("066_subscription_splits_and_reminders · FORCE RLS, composite FKs, worker helper & BLIK phone", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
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

  let scopeAPriv: Scope;
  let scopeShared: Scope;
  let scopeDPriv: Scope;

  // Seeded parent records
  let privAccId: Id;
  let sharedAccId: Id;
  let dAccId: Id;

  let privMethodId: Id;
  let sharedMethodId: Id;
  let dMethodId: Id;

  let privSubDueId: Id;
  let privSubFutureId: Id;
  let sharedSubDueId: Id;
  let sharedSubPausedId: Id;
  let dSubDueId: Id;

  let privPartyId: Id;
  let sharedPartyId: Id;
  let sharedParty2Id: Id;
  let dPartyId: Id;

  let privLoanId: Id;
  let sharedLoanId: Id;

  // Seeded 066 records
  let privSplitId: Id;
  let privParticipantId: Id;
  let privAccrualId: Id;
  let privAccrualItemId: Id;

  let sharedSplitId: Id;
  let sharedParticipantId: Id;
  let sharedAccrualId: Id;
  let sharedAccrualItemId: Id;

  const dueDate = "2020-01-15";
  const futureDate = "2099-12-15";

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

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
      `subsplit-a-${suffix}@tresorium.test`,
    );
    memberBId = await insertAuthUser(
      authPool,
      "Member B",
      `subsplit-b-${suffix}@tresorium.test`,
    );
    viewerCId = await insertAuthUser(
      authPool,
      "Viewer C",
      `subsplit-c-${suffix}@tresorium.test`,
    );
    ownerDId = await insertAuthUser(
      authPool,
      "Owner D",
      `subsplit-d-${suffix}@tresorium.test`,
    );

    const hh1 = await createHouseholdWorkspace(
      ownerAId,
      {
        name: "Sub Splits Household 1",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    ws1Id = hh1.workspace.id;
    ctxA = hh1.ctx;

    const invB = await invite(
      ctxA,
      `subsplit-b-${suffix}@tresorium.test`,
      "member",
      { pool: appPool, auditDb: auditPool },
    );
    const accB = await acceptInvite(memberBId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxB = {
      workspace_id: accB.workspaceId,
      user_id: memberBId,
      role: accB.role,
    };

    const invC = await invite(
      ctxA,
      `subsplit-c-${suffix}@tresorium.test`,
      "viewer",
      { pool: appPool, auditDb: auditPool },
    );
    const accC = await acceptInvite(viewerCId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxC = {
      workspace_id: accC.workspaceId,
      user_id: viewerCId,
      role: accC.role,
    };

    const hh2 = await createHouseholdWorkspace(
      ownerDId,
      {
        name: "Sub Splits Household 2",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    ws2Id = hh2.workspace.id;
    ctxD = hh2.ctx;

    await withScope(
      ctxA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.workspaces
           SET enabled_modules = '["household", "subscriptions_cards", "personal_loans"]'::jsonb
           WHERE id = $1::uuid`,
          [ws1Id],
        );
        scopeAPriv = await resolveTargetScope(tx, ctxA, "private");
        scopeShared = await resolveTargetScope(tx, ctxA, "shared");

        privAccId = crypto.randomUUID();
        sharedAccId = crypto.randomUUID();
        await tx.client.query(
          `INSERT INTO public.accounts (
             id, workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'Priv Checking', 'checking', 'PLN', 0, '2020-01-01'),
             ($5::uuid, $2::uuid, $6::uuid, $7::uuid, 'shared', 'Shared Checking', 'checking', 'PLN', 0, '2020-01-01')`,
          [
            privAccId,
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            sharedAccId,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
          ],
        );

        privMethodId = crypto.randomUUID();
        sharedMethodId = crypto.randomUUID();
        await tx.client.query(
          `INSERT INTO public.payment_methods (
             id, workspace_id, scope_id, owner_user_id, visibility,
             account_id, holder_user_id, label, kind, last4
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, $4::uuid, 'Priv Card', 'virtual', '1111'),
             ($6::uuid, $2::uuid, $7::uuid, $8::uuid, 'shared', $9::uuid, $4::uuid, 'Shared Card', 'virtual', '2222')`,
          [
            privMethodId,
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            privAccId,
            sharedMethodId,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            sharedAccId,
          ],
        );

        privSubDueId = crypto.randomUUID();
        privSubFutureId = crypto.randomUUID();
        sharedSubDueId = crypto.randomUUID();
        sharedSubPausedId = crypto.randomUUID();
        await tx.client.query(
          `INSERT INTO public.subscriptions (
             id, workspace_id, scope_id, owner_user_id, visibility,
             payment_method_id, payee, label, amount_minor, currency,
             cadence, anchor_day, next_due_on, status
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'Netflix Secret Payee', 'Netflix Family', 6000, 'PLN', 'monthly', 15, $6::date, 'active'),
             ($7::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'Future Payee', 'Future Sub', 4000, 'PLN', 'monthly', 15, $8::date, 'active'),
             ($9::uuid, $2::uuid, $10::uuid, $11::uuid, 'shared', $12::uuid, 'Spotify Shared Payee', 'Spotify Family', 3799, 'PLN', 'monthly', 15, $6::date, 'active'),
             ($13::uuid, $2::uuid, $10::uuid, $11::uuid, 'shared', $12::uuid, 'Paused Payee', 'Paused Sub', 5000, 'PLN', 'monthly', 15, $6::date, 'paused')`,
          [
            privSubDueId,
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            privMethodId,
            dueDate,
            privSubFutureId,
            futureDate,
            sharedSubDueId,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            sharedMethodId,
            sharedSubPausedId,
          ],
        );

        privPartyId = crypto.randomUUID();
        sharedPartyId = crypto.randomUUID();
        sharedParty2Id = crypto.randomUUID();
        await tx.client.query(
          `INSERT INTO public.local_parties (
             id, workspace_id, scope_id, owner_user_id, visibility, alias
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'Priv Friend Alias'),
             ($5::uuid, $2::uuid, $6::uuid, $7::uuid, 'shared', 'Shared Friend 1'),
             ($8::uuid, $2::uuid, $6::uuid, $7::uuid, 'shared', 'Shared Friend 2')`,
          [
            privPartyId,
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            sharedPartyId,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            sharedParty2Id,
          ],
        );

        privLoanId = crypto.randomUUID();
        sharedLoanId = crypto.randomUUID();
        await tx.client.query(
          `INSERT INTO public.personal_loans (
             id, workspace_id, scope_id, owner_user_id, visibility,
             party_id, kind, principal_minor, currency, due_on, own_minor, occurred_on, note
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'expense', 3000, 'PLN', '2020-01-22', 0, '2020-01-15', 'Netflix split'),
             ($6::uuid, $2::uuid, $7::uuid, $8::uuid, 'shared', $9::uuid, 'expense', 1900, 'PLN', '2020-01-22', 0, '2020-01-15', 'Spotify split')`,
          [
            privLoanId,
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            privPartyId,
            sharedLoanId,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            sharedPartyId,
          ],
        );

        privSplitId = crypto.randomUUID();
        privParticipantId = crypto.randomUUID();
        privAccrualId = crypto.randomUUID();
        privAccrualItemId = crypto.randomUUID();

        sharedSplitId = crypto.randomUUID();
        sharedParticipantId = crypto.randomUUID();
        sharedAccrualId = crypto.randomUUID();
        sharedAccrualItemId = crypto.randomUUID();

        await tx.client.query(
          `INSERT INTO public.subscription_splits (
             id, workspace_id, scope_id, owner_user_id, visibility,
             subscription_id, split_mode, owner_included, due_offset_days, auto_accrue, enabled
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'equal', true, 7, true, true),
             ($6::uuid, $2::uuid, $7::uuid, $8::uuid, 'shared', $9::uuid, 'equal', true, 5, true, true)`,
          [
            privSplitId,
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            privSubDueId,
            sharedSplitId,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            sharedSubDueId,
          ],
        );

        await tx.client.query(
          `INSERT INTO public.subscription_split_participants (
             id, workspace_id, scope_id, owner_user_id, visibility,
             split_id, party_id, sort_order
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, $6::uuid, 0),
             ($7::uuid, $2::uuid, $8::uuid, $9::uuid, 'shared', $10::uuid, $11::uuid, 0)`,
          [
            privParticipantId,
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            privSplitId,
            privPartyId,
            sharedParticipantId,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            sharedSplitId,
            sharedPartyId,
          ],
        );

        await tx.client.query(
          `INSERT INTO public.subscription_split_accruals (
             id, workspace_id, scope_id, owner_user_id, visibility,
             subscription_id, split_id, period_key, occurred_on, due_on,
             total_minor, own_minor, currency, trigger_source
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, $6::uuid, '2020-01-15', '2020-01-15', '2020-01-22', 6000, 3000, 'PLN', 'manual'),
             ($7::uuid, $2::uuid, $8::uuid, $9::uuid, 'shared', $10::uuid, $11::uuid, '2020-01-15', '2020-01-15', '2020-01-20', 3799, 1899, 'PLN', 'scheduled')`,
          [
            privAccrualId,
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            privSubDueId,
            privSplitId,
            sharedAccrualId,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            sharedSubDueId,
            sharedSplitId,
          ],
        );

        await tx.client.query(
          `INSERT INTO public.subscription_split_accrual_items (
             id, workspace_id, scope_id, owner_user_id, visibility,
             accrual_id, personal_loan_id
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, $6::uuid),
             ($7::uuid, $2::uuid, $8::uuid, $9::uuid, 'shared', $10::uuid, $11::uuid)`,
          [
            privAccrualItemId,
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            privAccrualId,
            privLoanId,
            sharedAccrualItemId,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            sharedAccrualId,
            sharedLoanId,
          ],
        );
      },
      { pool: appPool },
    );

    await withScope(
      ctxD,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.workspaces
           SET enabled_modules = '["household", "subscriptions_cards", "personal_loans"]'::jsonb
           WHERE id = $1::uuid`,
          [ws2Id],
        );
        scopeDPriv = await resolveTargetScope(tx, ctxD, "private");
        dAccId = crypto.randomUUID();
        dMethodId = crypto.randomUUID();
        dSubDueId = crypto.randomUUID();
        dPartyId = crypto.randomUUID();

        await tx.client.query(
          `INSERT INTO public.accounts (
             id, workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'D Checking', 'checking', 'PLN', 0, '2020-01-01')`,
          [dAccId, ws2Id, scopeDPriv.scope_id, scopeDPriv.owner_user_id],
        );
        await tx.client.query(
          `INSERT INTO public.payment_methods (
             id, workspace_id, scope_id, owner_user_id, visibility,
             account_id, holder_user_id, label, kind, last4
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, $4::uuid, 'D Card', 'virtual', '9999')`,
          [
            dMethodId,
            ws2Id,
            scopeDPriv.scope_id,
            scopeDPriv.owner_user_id,
            dAccId,
          ],
        );
        await tx.client.query(
          `INSERT INTO public.subscriptions (
             id, workspace_id, scope_id, owner_user_id, visibility,
             payment_method_id, payee, label, amount_minor, currency,
             cadence, anchor_day, next_due_on, status
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'D Payee', 'D Sub', 2500, 'PLN', 'monthly', 15, $6::date, 'active')`,
          [
            dSubDueId,
            ws2Id,
            scopeDPriv.scope_id,
            scopeDPriv.owner_user_id,
            dMethodId,
            dueDate,
          ],
        );
        await tx.client.query(
          `INSERT INTO public.local_parties (
             id, workspace_id, scope_id, owner_user_id, visibility, alias
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'D Friend')`,
          [dPartyId, ws2Id, scopeDPriv.scope_id, scopeDPriv.owner_user_id],
        );
      },
      { pool: appPool },
    );
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  });

  it("applies migration 066 cleanly with ENABLE + FORCE RLS on all 4 tables and export/restore parity", async () => {
    const mig = await adminPool.query<{ version: number; name: string }>(
      `SELECT version, name FROM public.schema_migrations WHERE version = 66`,
    );
    expect(mig.rows).toEqual([
      { version: 66, name: "066_subscription_splits_and_reminders.sql" },
    ]);

    const rlsRes = await adminPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_catalog.pg_class AS c
       JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname = ANY($1::text[])
       ORDER BY c.relname ASC`,
      [[...NEW_TABLES]],
    );
    expect(rlsRes.rows).toEqual(
      [...NEW_TABLES].sort().map((relname) => ({
        relname,
        relrowsecurity: true,
        relforcerowsecurity: true,
      })),
    );

    const exportableNames = new Set(EXPORTABLE_TABLES.map((t) => t.tableName));
    for (const table of NEW_TABLES) {
      expect(exportableNames.has(table)).toBe(true);
    }
    const restoreSections = getRestoreSections();
    const restoreNames = new Set(restoreSections.map((s) => s.tableName));
    for (const table of NEW_TABLES) {
      expect(restoreNames.has(table)).toBe(true);
    }
    // user_ui_preferences (hosting blik_phone) MUST remain excluded from portable export
    expect(EXPORT_EXCLUDED_TABLES["public.user_ui_preferences"]).toBeTruthy();
  });

  it("enforces cross-tenant and cross-scope (private vs shared) FORCE RLS isolation on all 4 tables", async () => {
    const expectedByActor: ReadonlyArray<{
      label: string;
      ctx: Ctx;
      expected: Record<(typeof NEW_TABLES)[number], string[]>;
    }> = [
      {
        label: "Owner A sees own private + shared",
        ctx: ctxA,
        expected: {
          subscription_splits: [privSplitId, sharedSplitId].sort(),
          subscription_split_participants: [
            privParticipantId,
            sharedParticipantId,
          ].sort(),
          subscription_split_accruals: [privAccrualId, sharedAccrualId].sort(),
          subscription_split_accrual_items: [
            privAccrualItemId,
            sharedAccrualItemId,
          ].sort(),
        },
      },
      {
        label: "Member B sees shared only (zero Owner A private)",
        ctx: ctxB,
        expected: {
          subscription_splits: [sharedSplitId],
          subscription_split_participants: [sharedParticipantId],
          subscription_split_accruals: [sharedAccrualId],
          subscription_split_accrual_items: [sharedAccrualItemId],
        },
      },
      {
        label: "Viewer C sees shared only (zero Owner A private)",
        ctx: ctxC,
        expected: {
          subscription_splits: [sharedSplitId],
          subscription_split_participants: [sharedParticipantId],
          subscription_split_accruals: [sharedAccrualId],
          subscription_split_accrual_items: [sharedAccrualItemId],
        },
      },
      {
        label: "Owner D (other workspace) sees zero Household 1 rows",
        ctx: ctxD,
        expected: {
          subscription_splits: [],
          subscription_split_participants: [],
          subscription_split_accruals: [],
          subscription_split_accrual_items: [],
        },
      },
    ];

    for (const actor of expectedByActor) {
      await withScope(
        actor.ctx,
        async (tx) => {
          for (const table of NEW_TABLES) {
            const res = await tx.client.query<{ id: string }>(
              `SELECT id FROM public.${table} ORDER BY id ASC`,
            );
            expect(
              res.rows.map((r) => r.id).sort(),
              `${actor.label} on ${table}`,
            ).toEqual(actor.expected[table]);
          }
        },
        { pool: appPool },
      );
    }

    // Viewer C cannot write to shared scope (RLS WITH CHECK 42501)
    await expect(
      withScope(
        ctxC,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.subscription_split_participants (
               workspace_id, scope_id, owner_user_id, visibility,
               split_id, party_id, sort_order
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 1)`,
            [
              ws1Id,
              scopeShared.scope_id,
              scopeShared.owner_user_id,
              sharedSplitId,
              sharedParty2Id,
            ],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Without GUC context, tresorium_app sees 0 rows across all 4 tables
    for (const table of NEW_TABLES) {
      const noCtx = await appPool.query(`SELECT id FROM public.${table}`);
      expect(noCtx.rows).toEqual([]);
    }
  });

  it("rejects cross-scope composite FKs (23503), duplicate accruals (23505), and immutable updates (22023)", async () => {
    await withScope(
      ctxA,
      async (tx) => {
        // 1. Composite FK rejects binding a private local_parties row to a shared subscription_splits row (23503)
        await tx.client.query("SAVEPOINT sp_cross_scope_party");
        await expect(
          tx.client.query(
            `INSERT INTO public.subscription_split_participants (
               workspace_id, scope_id, owner_user_id, visibility,
               split_id, party_id, sort_order
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 1)`,
            [
              ws1Id,
              scopeShared.scope_id,
              scopeShared.owner_user_id,
              sharedSplitId,
              privPartyId,
            ],
          ),
        ).rejects.toMatchObject({ code: "23503" });
        await tx.client.query("ROLLBACK TO SAVEPOINT sp_cross_scope_party");

        // 2. Composite FK rejects binding a private personal_loans row to a shared accrual (23503)
        await tx.client.query("SAVEPOINT sp_cross_scope_loan");
        await expect(
          tx.client.query(
            `INSERT INTO public.subscription_split_accrual_items (
               workspace_id, scope_id, owner_user_id, visibility,
               accrual_id, personal_loan_id
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid)`,
            [
              ws1Id,
              scopeShared.scope_id,
              scopeShared.owner_user_id,
              sharedAccrualId,
              privLoanId,
            ],
          ),
        ).rejects.toMatchObject({ code: "23503" });
        await tx.client.query("ROLLBACK TO SAVEPOINT sp_cross_scope_loan");

        // 3. Composite FK rejects binding a private subscription to a shared subscription_splits row (23503)
        await tx.client.query("SAVEPOINT sp_cross_scope_sub");
        await expect(
          tx.client.query(
            `INSERT INTO public.subscription_splits (
               workspace_id, scope_id, owner_user_id, visibility,
               subscription_id, split_mode
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'equal')`,
            [
              ws1Id,
              scopeShared.scope_id,
              scopeShared.owner_user_id,
              privSubFutureId,
            ],
          ),
        ).rejects.toMatchObject({ code: "23503" });
        await tx.client.query("ROLLBACK TO SAVEPOINT sp_cross_scope_sub");

        // 4. Unique index on (workspace_id, scope_id, subscription_id, period_key) rejects duplicate accruals (23505)
        await tx.client.query("SAVEPOINT sp_dup_accrual");
        await expect(
          tx.client.query(
            `INSERT INTO public.subscription_split_accruals (
               workspace_id, scope_id, owner_user_id, visibility,
               subscription_id, split_id, period_key, occurred_on, due_on,
               total_minor, own_minor, currency, trigger_source
             ) VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               $4::uuid, $5::uuid, '2020-01-15', '2020-01-15', '2020-01-20',
               3799, 1899, 'PLN', 'manual'
             )`,
            [
              ws1Id,
              scopeShared.scope_id,
              scopeShared.owner_user_id,
              sharedSubDueId,
              sharedSplitId,
            ],
          ),
        ).rejects.toMatchObject({ code: "23505" });
        await tx.client.query("ROLLBACK TO SAVEPOINT sp_dup_accrual");

        // 5. Composite FK rejects cross-subscription split_id/subscription_id mismatch within the same scope (23503)
        await tx.client.query("SAVEPOINT sp_cross_sub_accrual");
        await expect(
          tx.client.query(
            `INSERT INTO public.subscription_split_accruals (
               workspace_id, scope_id, owner_user_id, visibility,
               subscription_id, split_id, period_key, occurred_on, due_on,
               total_minor, own_minor, currency, trigger_source
             ) VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, $5::uuid, '2020-02-15', '2020-02-15', '2020-02-22',
               4000, 2000, 'PLN', 'manual'
             )`,
            [
              ws1Id,
              scopeAPriv.scope_id,
              scopeAPriv.owner_user_id,
              privSubFutureId,
              privSplitId, // belongs to privSubDueId, NOT privSubFutureId
            ],
          ),
        ).rejects.toMatchObject({ code: "23503" });
        await tx.client.query("ROLLBACK TO SAVEPOINT sp_cross_sub_accrual");

        // 6. CHECK constraint rejects due_on < occurred_on on subscription_split_accruals (23514)
        await tx.client.query("SAVEPOINT sp_due_before_occurred");
        await expect(
          tx.client.query(
            `INSERT INTO public.subscription_split_accruals (
               workspace_id, scope_id, owner_user_id, visibility,
               subscription_id, split_id, period_key, occurred_on, due_on,
               total_minor, own_minor, currency, trigger_source
             ) VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, $5::uuid, '2020-02-15', '2020-02-15', '2020-02-14',
               6000, 3000, 'PLN', 'manual'
             )`,
            [
              ws1Id,
              scopeAPriv.scope_id,
              scopeAPriv.owner_user_id,
              privSubDueId,
              privSplitId,
            ],
          ),
        ).rejects.toMatchObject({ code: "23514" });
        await tx.client.query("ROLLBACK TO SAVEPOINT sp_due_before_occurred");

        // 7. Immutability trigger blocks changing subscription_id on subscription_splits (22023)
        await tx.client.query("SAVEPOINT sp_immutable_split");
        await expect(
          tx.client.query(
            `UPDATE public.subscription_splits
             SET subscription_id = $1::uuid
             WHERE id = $2::uuid`,
            [privSubFutureId, privSplitId],
          ),
        ).rejects.toMatchObject({ code: "22023" });
        await tx.client.query("ROLLBACK TO SAVEPOINT sp_immutable_split");
      },
      { pool: appPool },
    );
  });

  it("enforces least-privilege table grants and restricts app_worker.list_due_subscription_splits strictly to tresorium_worker", async () => {
    // 1. tresorium_bootstrap, tresorium_auth, tresorium_audit have ZERO privileges on all 4 tables
    const restrictedRoles = [
      "tresorium_bootstrap",
      "tresorium_auth",
      "tresorium_audit",
    ];
    for (const role of restrictedRoles) {
      for (const table of NEW_TABLES) {
        const res = await adminPool.query<{
          sel: boolean;
          ins: boolean;
          upd: boolean;
          del: boolean;
        }>(
          `SELECT
             has_table_privilege($1::text, $2::text, 'SELECT') AS sel,
             has_table_privilege($1::text, $2::text, 'INSERT') AS ins,
             has_table_privilege($1::text, $2::text, 'UPDATE') AS upd,
             has_table_privilege($1::text, $2::text, 'DELETE') AS del`,
          [role, `public.${table}`],
        );
        expect(res.rows[0], `${role} on public.${table}`).toEqual({
          sel: false,
          ins: false,
          upd: false,
          del: false,
        });
      }
    }

    // Live check: tresorium_bootstrap cannot SELECT from any of the 4 tables
    for (const table of NEW_TABLES) {
      await expect(
        bootstrapPool.query(`SELECT 1 FROM public.${table} LIMIT 1`),
      ).rejects.toMatchObject({ code: "42501" });
    }

    // 2. tresorium_app, bootstrap, auth, audit CANNOT execute app_worker.list_due_subscription_splits
    for (const [label, pool] of [
      ["tresorium_app", appPool],
      ["tresorium_bootstrap", bootstrapPool],
      ["tresorium_auth", authPool],
      ["tresorium_audit", auditPool],
    ] as const) {
      await expect(
        pool.query("SELECT * FROM app_worker.list_due_subscription_splits(10)"),
        `${label} must not execute app_worker.list_due_subscription_splits`,
      ).rejects.toMatchObject({ code: "42501" });
    }

    // 3. Seed due unaccrued private & shared splits plus every excluded branch
    //    (future next_due_on, paused status, enabled=false, auto_accrue=false)
    const dSplitDueId = crypto.randomUUID();
    const privSubDisabledId = crypto.randomUUID();
    const privSubNoAutoId = crypto.randomUUID();
    const sharedSubDueUnaccruedId = crypto.randomUUID();
    const sharedSplitDueUnaccruedId = crypto.randomUUID();

    await withScope(
      ctxD,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.subscription_splits (
             id, workspace_id, scope_id, owner_user_id, visibility,
             subscription_id, split_mode, owner_included, due_offset_days, auto_accrue, enabled
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'equal', true, 7, true, true)`,
          [
            dSplitDueId,
            ws2Id,
            scopeDPriv.scope_id,
            scopeDPriv.owner_user_id,
            dSubDueId,
          ],
        );
      },
      { pool: appPool },
    );

    await withScope(
      ctxA,
      async (tx) => {
        // Seed extra due active subscriptions to test enabled=false, auto_accrue=false, and due shared scope
        await tx.client.query(
          `INSERT INTO public.subscriptions (
             id, workspace_id, scope_id, owner_user_id, visibility,
             payment_method_id, payee, label, amount_minor, currency,
             cadence, anchor_day, next_due_on, status
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'Disabled Payee', 'Disabled Split Sub', 2000, 'PLN', 'monthly', 15, $6::date, 'active'),
             ($7::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'ManualOnly Payee', 'Manual Split Sub', 2200, 'PLN', 'monthly', 15, $6::date, 'active'),
             ($8::uuid, $2::uuid, $9::uuid, $10::uuid, 'shared', $11::uuid, 'Shared Due Payee', 'Shared Due Sub', 4500, 'PLN', 'monthly', 16, '2020-01-16', 'active')`,
          [
            privSubDisabledId,
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            privMethodId,
            dueDate,
            privSubNoAutoId,
            sharedSubDueUnaccruedId,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            sharedMethodId,
          ],
        );

        // Future due date (should NOT be returned)
        await tx.client.query(
          `INSERT INTO public.subscription_splits (
             workspace_id, scope_id, owner_user_id, visibility,
             subscription_id, split_mode, owner_included, due_offset_days, auto_accrue, enabled
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'equal', true, 7, true, true)`,
          [
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            privSubFutureId,
          ],
        );
        // Paused subscription (should NOT be returned)
        await tx.client.query(
          `INSERT INTO public.subscription_splits (
             workspace_id, scope_id, owner_user_id, visibility,
             subscription_id, split_mode, owner_included, due_offset_days, auto_accrue, enabled
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'equal', true, 7, true, true)`,
          [
            ws1Id,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            sharedSubPausedId,
          ],
        );
        // Due active subscription with enabled = false (should NOT be returned)
        await tx.client.query(
          `INSERT INTO public.subscription_splits (
             workspace_id, scope_id, owner_user_id, visibility,
             subscription_id, split_mode, owner_included, due_offset_days, auto_accrue, enabled
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'equal', true, 7, true, false)`,
          [
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            privSubDisabledId,
          ],
        );
        // Due active subscription with auto_accrue = false (should NOT be returned)
        await tx.client.query(
          `INSERT INTO public.subscription_splits (
             workspace_id, scope_id, owner_user_id, visibility,
             subscription_id, split_mode, owner_included, due_offset_days, auto_accrue, enabled
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'equal', true, 7, false, true)`,
          [
            ws1Id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            privSubNoAutoId,
          ],
        );
        // Due active shared subscription without an accrual (SHOULD be returned)
        await tx.client.query(
          `INSERT INTO public.subscription_splits (
             id, workspace_id, scope_id, owner_user_id, visibility,
             subscription_id, split_mode, owner_included, due_offset_days, auto_accrue, enabled
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::uuid, 'equal', true, 7, true, true)`,
          [
            sharedSplitDueUnaccruedId,
            ws1Id,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            sharedSubDueUnaccruedId,
          ],
        );
      },
      { pool: appPool },
    );

    // 4. tresorium_worker CAN execute app_worker.list_due_subscription_splits
    // privSubDueId & sharedSubDueId already have accruals for '2020-01-15';
    // future, paused, enabled=false, and auto_accrue=false splits are filtered out.
    // Expected: dSubDueId (private, 2020-01-15) then sharedSubDueUnaccruedId (shared, 2020-01-16).
    const dueRes = await workerPool.query<Record<string, unknown>>(
      "SELECT * FROM app_worker.list_due_subscription_splits(100)",
    );
    expect(dueRes.rows.length).toBe(2);

    const [privRow, sharedRow] = dueRes.rows as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    for (const row of [privRow, sharedRow]) {
      expect(Object.keys(row).sort()).toEqual([
        "actor_epoch",
        "actor_role",
        "actor_user_id",
        "due_on",
        "owner_user_id",
        "scope_id",
        "split_id",
        "subscription_id",
        "visibility",
        "workspace_id",
      ]);
    }

    expect(privRow.subscription_id).toBe(dSubDueId);
    expect(privRow.split_id).toBe(dSplitDueId);
    expect(privRow.workspace_id).toBe(ws2Id);
    expect(privRow.scope_id).toBe(scopeDPriv.scope_id);
    expect(privRow.owner_user_id).toBe(ownerDId);
    expect(privRow.visibility).toBe("private");
    expect(privRow.actor_user_id).toBe(ownerDId);
    expect(privRow.actor_role).toBe("owner");
    expect(Number(privRow.actor_epoch)).toBeGreaterThanOrEqual(1);

    expect(sharedRow.subscription_id).toBe(sharedSubDueUnaccruedId);
    expect(sharedRow.split_id).toBe(sharedSplitDueUnaccruedId);
    expect(sharedRow.workspace_id).toBe(ws1Id);
    expect(sharedRow.scope_id).toBe(scopeShared.scope_id);
    expect(sharedRow.owner_user_id).toBe(scopeShared.owner_user_id);
    expect(sharedRow.visibility).toBe("shared");
    expect([ownerAId, memberBId]).toContain(sharedRow.actor_user_id);
    expect(["owner", "member"]).toContain(sharedRow.actor_role);
    expect(Number(sharedRow.actor_epoch)).toBeGreaterThanOrEqual(1);

    // Clamping checks: p_limit <= 0 clamps to 1; NULL defaults to 100; > 500 clamps to 500
    const clampedZero = await workerPool.query(
      "SELECT * FROM app_worker.list_due_subscription_splits(0)",
    );
    expect(clampedZero.rows.length).toBe(1);
    const clampedNull = await workerPool.query(
      "SELECT * FROM app_worker.list_due_subscription_splits(NULL)",
    );
    expect(clampedNull.rows.length).toBe(2);
    const clampedHigh = await workerPool.query(
      "SELECT * FROM app_worker.list_due_subscription_splits(10000)",
    );
    expect(clampedHigh.rows.length).toBe(2);

    // Keyset pagination: starting strictly after privRow returns ONLY sharedRow
    const page2 = await workerPool.query<{ split_id: string }>(
      "SELECT * FROM app_worker.list_due_subscription_splits(10, $1::date, $2::uuid)",
      [privRow.due_on, privRow.split_id],
    );
    expect(page2.rows.map((r) => r.split_id)).toEqual([
      sharedSplitDueUnaccruedId,
    ]);
  });

  it("enforces user_ui_preferences.blik_phone CHECK constraint", async () => {
    await withScope(
      ctxA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.user_ui_preferences (workspace_id, user_id, blik_phone)
           VALUES ($1::uuid, $2::uuid, NULL)
           ON CONFLICT (workspace_id, user_id) DO NOTHING`,
          [ws1Id, ownerAId],
        );

        for (const invalidPhone of [
          "abc",
          "123",
          "12345678901234567890",
          "+48 500 123 456",
          "++48500123456",
        ]) {
          await tx.client.query("SAVEPOINT sp_bad_blik");
          await expect(
            tx.client.query(
              `UPDATE public.user_ui_preferences
               SET blik_phone = $1::text
               WHERE workspace_id = $2::uuid AND user_id = $3::uuid`,
              [invalidPhone, ws1Id, ownerAId],
            ),
            `Invalid blik_phone "${invalidPhone}" must be rejected`,
          ).rejects.toMatchObject({ code: "23514" });
          await tx.client.query("ROLLBACK TO SAVEPOINT sp_bad_blik");
        }

        for (const validPhone of ["+48500123456", "500123456", null]) {
          const upd = await tx.client.query<{ blik_phone: string | null }>(
            `UPDATE public.user_ui_preferences
             SET blik_phone = $1::text
             WHERE workspace_id = $2::uuid AND user_id = $3::uuid
             RETURNING blik_phone`,
            [validPhone, ws1Id, ownerAId],
          );
          expect(upd.rows).toEqual([{ blik_phone: validPhone }]);
        }
      },
      { pool: appPool },
    );
  });
});
