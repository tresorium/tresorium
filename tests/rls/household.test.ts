import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { share, unshare } from "../../apps/api/src/settlements.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  assertAllowedScopeSelection,
  visibleScopes,
} from "../../apps/api/src/visibility.js";
import {
  type Ctx,
  ForbiddenError,
  type Id,
  type Scope,
} from "../../packages/core/src/types.js";
import {
  migrate,
  type ScopeDbRole,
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

describe("M2-02 · PostgreSQL FORCE RLS multi-member household isolation (tresorium_app & tresorium_worker)", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;

  let workspaceId: Id;
  let ownerAId: Id;
  let memberBId: Id;
  let viewerCId: Id;

  let ctxA: Ctx;
  let ctxB: Ctx;
  let ctxC: Ctx;

  let scopeShared: Scope;
  let scopeAPriv: Scope;
  let scopeBPriv: Scope;
  let scopeCPriv: Scope;

  let sharedAccId: Id;
  let ownerPrivAccId: Id;
  let memberPrivAccId: Id;

  let sharedCatId: Id;
  let ownerPrivCatId: Id;
  let memberPrivCatId: Id;

  let sharedTxId: Id;
  let ownerPrivTxId: Id;
  let memberPrivTxId: Id;

  let sharedBudgetId: Id;
  let ownerPrivBudgetId: Id;
  let memberPrivBudgetId: Id;

  let sharedRuleId: Id;
  let ownerPrivRuleId: Id;
  let memberPrivRuleId: Id;
  const rlsKeyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
  });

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

    const emailA = `rls-hh-a-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const emailB = `rls-hh-b-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const emailC = `rls-hh-c-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;

    ownerAId = await insertAuthUser(authPool, "Owner A", emailA);
    memberBId = await insertAuthUser(authPool, "Member B", emailB);
    viewerCId = await insertAuthUser(authPool, "Viewer C", emailC);

    const created = await createHouseholdWorkspace(
      ownerAId,
      {
        name: "RLS Household Vault",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = created.workspace.id;
    ctxA = created.ctx;

    const inviteB = await invite(ctxA, emailB, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const acceptedB = await acceptInvite(memberBId, inviteB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxB = {
      workspace_id: acceptedB.workspaceId,
      user_id: memberBId,
      role: acceptedB.role,
    };

    const inviteC = await invite(ctxA, emailC, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    const acceptedC = await acceptInvite(viewerCId, inviteC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxC = {
      workspace_id: acceptedC.workspaceId,
      user_id: viewerCId,
      role: acceptedC.role,
    };

    // Fetch exact scopes via admin setup
    const scopesRes = await adminPool.query<{
      id: string;
      workspace_id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, workspace_id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    const toScope = (row: {
      id: string;
      workspace_id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }): Scope => ({
      workspace_id: row.workspace_id,
      scope_id: row.id,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
    });

    scopeShared = toScope(
      scopesRes.rows.find((r) => r.visibility === "shared")!,
    );
    scopeAPriv = toScope(
      scopesRes.rows.find(
        (r) => r.visibility === "private" && r.owner_user_id === ownerAId,
      )!,
    );
    scopeBPriv = toScope(
      scopesRes.rows.find(
        (r) => r.visibility === "private" && r.owner_user_id === memberBId,
      )!,
    );
    scopeCPriv = toScope(
      scopesRes.rows.find(
        (r) => r.visibility === "private" && r.owner_user_id === viewerCId,
      )!,
    );

    // Seed Shared (50), Owner A private (100), Member B private (900) under real RLS contexts
    await withScope(
      ctxA,
      async (tx) => {
        const sAcc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
           VALUES ($1, $2, $3, $4, 'Shared Checking', 'checking', 'PLN', 0, '2026-01-01')
           RETURNING id`,
          [
            scopeShared.workspace_id,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            scopeShared.visibility,
          ],
        );
        sharedAccId = sAcc.rows[0]!.id;

        const aAcc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
           VALUES ($1, $2, $3, $4, 'Owner A Private', 'checking', 'PLN', 0, '2026-01-01')
           RETURNING id`,
          [
            scopeAPriv.workspace_id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            scopeAPriv.visibility,
          ],
        );
        ownerPrivAccId = aAcc.rows[0]!.id;

        const sCat = await tx.client.query<{ id: string }>(
          `INSERT INTO public.categories (workspace_id, scope_id, owner_user_id, visibility, name, kind)
           VALUES ($1, $2, $3, $4, 'Shared Bills', 'expense')
           RETURNING id`,
          [
            scopeShared.workspace_id,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            scopeShared.visibility,
          ],
        );
        sharedCatId = sCat.rows[0]!.id;

        const aCat = await tx.client.query<{ id: string }>(
          `INSERT INTO public.categories (workspace_id, scope_id, owner_user_id, visibility, name, kind)
           VALUES ($1, $2, $3, $4, 'Owner Private Hobbies', 'expense')
           RETURNING id`,
          [
            scopeAPriv.workspace_id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            scopeAPriv.visibility,
          ],
        );
        ownerPrivCatId = aCat.rows[0]!.id;

        const sTx = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title, category_id, source)
           VALUES ($1, $2, $3, $4, $5, '2026-03-10', 50, 'PLN', 50, 'PLN', 'Shared Payee', 'Shared Entry', $6, 'manual')
           RETURNING id`,
          [
            scopeShared.workspace_id,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            scopeShared.visibility,
            sharedAccId,
            sharedCatId,
          ],
        );
        sharedTxId = sTx.rows[0]!.id;

        const aTx = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title, category_id, source)
           VALUES ($1, $2, $3, $4, $5, '2026-03-11', 100, 'PLN', 100, 'PLN', 'Owner Private Payee', 'Owner Secret', $6, 'manual')
           RETURNING id`,
          [
            scopeAPriv.workspace_id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            scopeAPriv.visibility,
            ownerPrivAccId,
            ownerPrivCatId,
          ],
        );
        ownerPrivTxId = aTx.rows[0]!.id;

        const sBud = await tx.client.query<{ id: string }>(
          `INSERT INTO public.budgets (workspace_id, scope_id, owner_user_id, visibility, name, period_kind, limit_minor, rollover, starts_on, thresholds)
           VALUES ($1, $2, $3, $4, 'Shared Budget', 'monthly', 500, false, '2026-03-01', ARRAY[80, 100]::smallint[])
           RETURNING id`,
          [
            scopeShared.workspace_id,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            scopeShared.visibility,
          ],
        );
        sharedBudgetId = sBud.rows[0]!.id;

        const aBud = await tx.client.query<{ id: string }>(
          `INSERT INTO public.budgets (workspace_id, scope_id, owner_user_id, visibility, name, period_kind, limit_minor, rollover, starts_on, thresholds)
           VALUES ($1, $2, $3, $4, 'Owner Private Budget', 'monthly', 500, false, '2026-03-01', ARRAY[80, 100]::smallint[])
           RETURNING id`,
          [
            scopeAPriv.workspace_id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            scopeAPriv.visibility,
          ],
        );
        ownerPrivBudgetId = aBud.rows[0]!.id;

        const sRule = await tx.client.query<{ id: string }>(
          `INSERT INTO public.rules (workspace_id, scope_id, owner_user_id, visibility, priority, name, filters, category_id, enabled)
           VALUES ($1, $2, $3, $4, 10, 'Shared Rule', '{"payee":"Shared"}'::jsonb, $5, true)
           RETURNING id`,
          [
            scopeShared.workspace_id,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            scopeShared.visibility,
            sharedCatId,
          ],
        );
        sharedRuleId = sRule.rows[0]!.id;

        const aRule = await tx.client.query<{ id: string }>(
          `INSERT INTO public.rules (workspace_id, scope_id, owner_user_id, visibility, priority, name, filters, category_id, enabled)
           VALUES ($1, $2, $3, $4, 10, 'Owner Private Rule', '{"payee":"Owner"}'::jsonb, $5, true)
           RETURNING id`,
          [
            scopeAPriv.workspace_id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            scopeAPriv.visibility,
            ownerPrivCatId,
          ],
        );
        ownerPrivRuleId = aRule.rows[0]!.id;
      },
      { pool: appPool },
    );

    await withScope(
      ctxB,
      async (tx) => {
        const bAcc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
           VALUES ($1, $2, $3, $4, 'Member B Private', 'checking', 'PLN', 0, '2026-01-01')
           RETURNING id`,
          [
            scopeBPriv.workspace_id,
            scopeBPriv.scope_id,
            scopeBPriv.owner_user_id,
            scopeBPriv.visibility,
          ],
        );
        memberPrivAccId = bAcc.rows[0]!.id;

        const bCat = await tx.client.query<{ id: string }>(
          `INSERT INTO public.categories (workspace_id, scope_id, owner_user_id, visibility, name, kind)
           VALUES ($1, $2, $3, $4, 'Member B Secret Category', 'expense')
           RETURNING id`,
          [
            scopeBPriv.workspace_id,
            scopeBPriv.scope_id,
            scopeBPriv.owner_user_id,
            scopeBPriv.visibility,
          ],
        );
        memberPrivCatId = bCat.rows[0]!.id;

        const bTx = await tx.client.query<{ id: string }>(
          `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title, category_id, source)
           VALUES ($1, $2, $3, $4, $5, '2026-03-12', 900, 'PLN', 900, 'PLN', 'Member B Private Payee', 'Member B Secret', $6, 'manual')
           RETURNING id`,
          [
            scopeBPriv.workspace_id,
            scopeBPriv.scope_id,
            scopeBPriv.owner_user_id,
            scopeBPriv.visibility,
            memberPrivAccId,
            memberPrivCatId,
          ],
        );
        memberPrivTxId = bTx.rows[0]!.id;

        const bBud = await tx.client.query<{ id: string }>(
          `INSERT INTO public.budgets (workspace_id, scope_id, owner_user_id, visibility, name, period_kind, limit_minor, rollover, starts_on, thresholds)
           VALUES ($1, $2, $3, $4, 'Member B Private Budget', 'monthly', 9000, false, '2026-03-01', ARRAY[80, 100]::smallint[])
           RETURNING id`,
          [
            scopeBPriv.workspace_id,
            scopeBPriv.scope_id,
            scopeBPriv.owner_user_id,
            scopeBPriv.visibility,
          ],
        );
        memberPrivBudgetId = bBud.rows[0]!.id;

        const bRule = await tx.client.query<{ id: string }>(
          `INSERT INTO public.rules (workspace_id, scope_id, owner_user_id, visibility, priority, name, filters, category_id, enabled)
           VALUES ($1, $2, $3, $4, 10, 'Member B Private Rule', '{"payee":"Member B"}'::jsonb, $5, true)
           RETURNING id`,
          [
            scopeBPriv.workspace_id,
            scopeBPriv.scope_id,
            scopeBPriv.owner_user_id,
            scopeBPriv.visibility,
            memberPrivCatId,
          ],
        );
        memberPrivRuleId = bRule.rows[0]!.id;
      },
      { pool: appPool },
    );
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  const roleConfigs: ReadonlyArray<{
    readonly dbRole: ScopeDbRole;
    readonly getPool: () => TestPgPool;
  }> = [
    { dbRole: "tresorium_app", getPool: () => appPool },
    { dbRole: "tresorium_worker", getPool: () => workerPool },
  ];

  for (const { dbRole, getPool } of roleConfigs) {
    describe(`Under DB role ${dbRole}`, () => {
      it("isolates Owner A private (100), Member B private (900), and Shared (50) rows strictly via FORCE RLS and visibleScopes()", async () => {
        const pool = getPool();

        // Owner A sees ONLY A private + shared (never B private)
        await withScope(
          ctxA,
          async (tx) => {
            const scopesMine = await visibleScopes(tx, "mine");
            const scopesOurs = await visibleScopes(tx, "ours");
            const scopesAll = await visibleScopes(tx, "all");

            expect(scopesMine).toEqual([scopeAPriv.scope_id]);
            expect(scopesOurs).toEqual([scopeShared.scope_id]);
            expect(new Set(scopesAll)).toEqual(
              new Set([scopeAPriv.scope_id, scopeShared.scope_id]),
            );
            expect(scopesAll).not.toContain(scopeBPriv.scope_id);
            expect(scopesAll).not.toContain(scopeCPriv.scope_id);

            const sumByScopes = async (scopeIds: readonly Id[]) => {
              const r = await tx.client.query<{ total: string }>(
                `SELECT COALESCE(SUM(amount_minor), 0)::text AS total
                 FROM public.transactions
                 WHERE scope_id = ANY($1::uuid[])`,
                [scopeIds],
              );
              return BigInt(r.rows[0]!.total);
            };

            const totalsA = [
              await sumByScopes(scopesMine),
              await sumByScopes(scopesOurs),
              await sumByScopes(scopesAll),
            ];
            expect(totalsA).toEqual([100n, 50n, 150n]);

            // Direct SQL probing B's private scope returns 0 rows across all domain tables
            for (const table of [
              "accounts",
              "categories",
              "transactions",
              "budgets",
              "rules",
              "scopes",
            ]) {
              const col = table === "scopes" ? "id" : "scope_id";
              const res = await tx.client.query(
                `SELECT id FROM public.${table} WHERE ${col} = $1::uuid`,
                [scopeBPriv.scope_id],
              );
              expect(res.rows).toHaveLength(0);
            }

            // Explicit foreign scope selection helper fails closed with 403
            await expect(
              assertAllowedScopeSelection(tx, scopeBPriv.scope_id, "all"),
            ).rejects.toBeInstanceOf(ForbiddenError);

            // Narrowing check: private scope is rejected when view = "ours"
            await expect(
              assertAllowedScopeSelection(tx, scopeAPriv.scope_id, "ours"),
            ).rejects.toBeInstanceOf(ForbiddenError);

            // Direct UPDATE / DELETE targeting B's private rows affect 0 rows
            const updTx = await tx.client.query(
              `UPDATE public.transactions SET title = 'Hijacked' WHERE id = $1::uuid`,
              [memberPrivTxId],
            );
            expect(updTx.rowCount).toBe(0);

            const delBud = await tx.client.query(
              `DELETE FROM public.budgets WHERE id = $1::uuid`,
              [memberPrivBudgetId],
            );
            expect(delBud.rowCount).toBe(0);
          },
          { pool, role: dbRole },
        );

        // Owner A cannot INSERT into Member B's private scope (42501 RLS violation)
        await expect(
          withScope(
            ctxA,
            async (tx) => {
              await tx.client.query(
                `INSERT INTO public.categories (workspace_id, scope_id, owner_user_id, visibility, name, kind)
                 VALUES ($1, $2, $3, 'private', 'Injected into B', 'expense')`,
                [workspaceId, scopeBPriv.scope_id, memberBId],
              );
            },
            { pool, role: dbRole },
          ),
        ).rejects.toMatchObject({ code: "42501" });

        // Member B sees ONLY B private (900) + shared (50) = 950, NEVER A private (100)
        await withScope(
          ctxB,
          async (tx) => {
            const scopesMine = await visibleScopes(tx, "mine");
            const scopesOurs = await visibleScopes(tx, "ours");
            const scopesAll = await visibleScopes(tx, "all");

            expect(scopesMine).toEqual([scopeBPriv.scope_id]);
            expect(scopesOurs).toEqual([scopeShared.scope_id]);
            expect(new Set(scopesAll)).toEqual(
              new Set([scopeBPriv.scope_id, scopeShared.scope_id]),
            );
            expect(scopesAll).not.toContain(scopeAPriv.scope_id);

            const sumByScopes = async (scopeIds: readonly Id[]) => {
              const r = await tx.client.query<{ total: string }>(
                `SELECT COALESCE(SUM(amount_minor), 0)::text AS total
                 FROM public.transactions
                 WHERE scope_id = ANY($1::uuid[])`,
                [scopeIds],
              );
              return BigInt(r.rows[0]!.total);
            };

            expect(await sumByScopes(scopesMine)).toBe(900n);
            expect(await sumByScopes(scopesOurs)).toBe(50n);
            expect(await sumByScopes(scopesAll)).toBe(950n);

            const probeA = await tx.client.query(
              `SELECT id FROM public.transactions WHERE id = $1::uuid`,
              [ownerPrivTxId],
            );
            expect(probeA.rows).toHaveLength(0);

            const probeABudget = await tx.client.query(
              `SELECT id FROM public.budgets WHERE id = $1::uuid`,
              [ownerPrivBudgetId],
            );
            expect(probeABudget.rows).toHaveLength(0);

            const probeARule = await tx.client.query(
              `SELECT id FROM public.rules WHERE id = $1::uuid`,
              [ownerPrivRuleId],
            );
            expect(probeARule.rows).toHaveLength(0);
          },
          { pool, role: dbRole },
        );
      });

      it("strictly blocks Viewer C from reading A/B private rows and rejects EVERY INSERT/UPDATE/DELETE at RLS level (42501)", async () => {
        const pool = getPool();

        // Viewer C reads shared (50) and own empty private (0), NEVER A (100) or B (900)
        await withScope(
          ctxC,
          async (tx) => {
            const scopesMine = await visibleScopes(tx, "mine");
            const scopesOurs = await visibleScopes(tx, "ours");
            const scopesAll = await visibleScopes(tx, "all");

            expect(scopesMine).toEqual([scopeCPriv.scope_id]);
            expect(scopesOurs).toEqual([scopeShared.scope_id]);
            expect(scopesAll).not.toContain(scopeAPriv.scope_id);
            expect(scopesAll).not.toContain(scopeBPriv.scope_id);

            const visibleTx = await tx.client.query<{
              id: string;
              amount_minor: string;
            }>(
              `SELECT id, amount_minor::text AS amount_minor
               FROM public.transactions
               WHERE scope_id = ANY($1::uuid[])`,
              [scopesAll],
            );
            expect(visibleTx.rows.map((r) => r.id)).toEqual([sharedTxId]);
            expect(visibleTx.rows[0]!.amount_minor).toBe("50");

            // Viewer UPDATE / DELETE on shared rows silently affect 0 rows (rls_update / rls_delete require owner|member)
            const updAcc = await tx.client.query(
              `UPDATE public.accounts SET name = 'Tampered' WHERE id = $1::uuid`,
              [sharedAccId],
            );
            expect(updAcc.rowCount).toBe(0);

            const updTx = await tx.client.query(
              `UPDATE public.transactions SET title = 'Tampered' WHERE id = $1::uuid`,
              [sharedTxId],
            );
            expect(updTx.rowCount).toBe(0);

            const delBud = await tx.client.query(
              `DELETE FROM public.budgets WHERE id = $1::uuid`,
              [sharedBudgetId],
            );
            expect(delBud.rowCount).toBe(0);

            const delRule = await tx.client.query(
              `DELETE FROM public.rules WHERE id = $1::uuid`,
              [sharedRuleId],
            );
            expect(delRule.rowCount).toBe(0);
          },
          { pool, role: dbRole },
        );

        // Viewer C INSERT into shared scope -> 42501 RLS violation
        await expect(
          withScope(
            ctxC,
            async (tx) => {
              await tx.client.query(
                `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
                 VALUES ($1, $2, $3, 'shared', 'Viewer Rogue Shared', 'checking', 'PLN', 0, '2026-01-01')`,
                [workspaceId, scopeShared.scope_id, scopeShared.owner_user_id],
              );
            },
            { pool, role: dbRole },
          ),
        ).rejects.toMatchObject({ code: "42501" });

        // Viewer C INSERT even into C's own private scope -> 42501 RLS violation
        await expect(
          withScope(
            ctxC,
            async (tx) => {
              await tx.client.query(
                `INSERT INTO public.categories (workspace_id, scope_id, owner_user_id, visibility, name, kind)
                 VALUES ($1, $2, $3, 'private', 'Viewer Rogue Private', 'expense')`,
                [workspaceId, scopeCPriv.scope_id, viewerCId],
              );
            },
            { pool, role: dbRole },
          ),
        ).rejects.toMatchObject({ code: "42501" });

        // Viewer C INSERT transaction / budget / rule -> 42501 RLS violation
        await expect(
          withScope(
            ctxC,
            async (tx) => {
              await tx.client.query(
                `INSERT INTO public.transactions (workspace_id, scope_id, owner_user_id, visibility, account_id, booked_on, amount_minor, currency, base_amount_minor, base_currency, payee, title, source)
                 VALUES ($1, $2, $3, 'shared', $4, '2026-03-15', 999, 'PLN', 999, 'PLN', 'Rogue', 'Rogue', 'manual')`,
                [
                  workspaceId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                  sharedAccId,
                ],
              );
            },
            { pool, role: dbRole },
          ),
        ).rejects.toMatchObject({ code: "42501" });

        await expect(
          withScope(
            ctxC,
            async (tx) => {
              await tx.client.query(
                `INSERT INTO public.budgets (workspace_id, scope_id, owner_user_id, visibility, name, period_kind, limit_minor, rollover, starts_on, thresholds)
                 VALUES ($1, $2, $3, 'shared', 'Viewer Rogue Budget', 'monthly', 100, false, '2026-03-01', ARRAY[80]::smallint[])`,
                [workspaceId, scopeShared.scope_id, scopeShared.owner_user_id],
              );
            },
            { pool, role: dbRole },
          ),
        ).rejects.toMatchObject({ code: "42501" });

        // Forging app.role = 'owner' for Viewer C fails app_rls.verify_context!
        await expect(
          withScope(
            { workspace_id: workspaceId, user_id: viewerCId, role: "owner" },
            async () => "should-not-run",
            { pool, role: dbRole },
          ),
        ).rejects.toBeInstanceOf(ForbiddenError);
      });

      it("preserves identical RLS isolation and viewer read-only restrictions when household module is disabled", async () => {
        const pool = getPool();

        // Owner disables 'household' module on public.workspaces
        await withScope(
          ctxA,
          async (tx) => {
            await tx.client.query(
              `UPDATE public.workspaces
               SET enabled_modules = '[]'::jsonb,
                   revision = revision + 1
               WHERE id = $1::uuid`,
              [workspaceId],
            );
          },
          { pool: appPool },
        );

        try {
          // Owner A STILL sees only [100n, 50n, 150n] and 0 rows of B's private scope
          await withScope(
            ctxA,
            async (tx) => {
              const allScopes = await visibleScopes(tx, "all");
              expect(allScopes).not.toContain(scopeBPriv.scope_id);

              const r = await tx.client.query<{ total: string }>(
                `SELECT COALESCE(SUM(amount_minor), 0)::text AS total
                 FROM public.transactions
                 WHERE scope_id = ANY($1::uuid[])`,
                [allScopes],
              );
              expect(BigInt(r.rows[0]!.total)).toBe(150n);

              const probeB = await tx.client.query(
                `SELECT id FROM public.accounts WHERE id = $1::uuid`,
                [memberPrivAccId],
              );
              expect(probeB.rows).toHaveLength(0);
            },
            { pool, role: dbRole },
          );

          // Viewer C STILL cannot write when household module is disabled (42501)
          await expect(
            withScope(
              ctxC,
              async (tx) => {
                await tx.client.query(
                  `INSERT INTO public.tags (workspace_id, scope_id, owner_user_id, visibility, name)
                   VALUES ($1, $2, $3, 'shared', 'Rogue Tag After Disable')`,
                  [workspaceId, scopeShared.scope_id, scopeShared.owner_user_id],
                );
              },
              { pool, role: dbRole },
            ),
          ).rejects.toMatchObject({ code: "42501" });
        } finally {
          // Re-enable household module cleanly for subsequent tests
          await withScope(
            ctxA,
            async (tx) => {
              await tx.client.query(
                `UPDATE public.workspaces
                 SET enabled_modules = '["household"]'::jsonb,
                     revision = revision + 1
                 WHERE id = $1::uuid`,
                [workspaceId],
              );
            },
            { pool: appPool },
          );
        }
      });

      it("enforces FORCE RLS isolation on M2-03 shared_settlements, private settlement_source_links, and settlement_cleanup_queue", async () => {
        const pool = getPool();

        // Member B creates a shared settlement snapshot from B's private transaction
        const shareId = await withScope(
          ctxB,
          async (tx) =>
            share(tx, memberPrivTxId, false, { keyring: rlsKeyring }),
          { pool, role: dbRole },
        );
        expect(shareId).not.toBe(memberPrivTxId);

        try {
          // Owner A can SELECT the shared snapshot, CANNOT UPDATE/DELETE B's share, and sees 0 private source links
          await withScope(
            ctxA,
            async (tx) => {
              const selShared = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.shared_settlements WHERE id = $1::uuid",
                [shareId],
              );
              expect(selShared.rows.map((r) => r.id)).toEqual([shareId]);

              const updShared = await tx.client.query(
                "UPDATE public.shared_settlements SET revision = revision + 1 WHERE id = $1::uuid",
                [shareId],
              );
              expect(updShared.rowCount).toBe(0);

              const delShared = await tx.client.query(
                "DELETE FROM public.shared_settlements WHERE id = $1::uuid",
                [shareId],
              );
              expect(delShared.rowCount).toBe(0);

              const selLinks = await tx.client.query(
                "SELECT id FROM public.settlement_source_links",
              );
              expect(selLinks.rows).toHaveLength(0);

              const delLinks = await tx.client.query(
                "DELETE FROM public.settlement_source_links WHERE shared_settlement_id = $1::uuid",
                [shareId],
              );
              expect(delLinks.rowCount).toBe(0);
            },
            { pool, role: dbRole },
          );

          // Owner A cannot spoof shared_by_user_id = memberBId on INSERT (42501 RLS violation)
          const keyRes = await adminPool.query<{ id: string }>(
            `SELECT id FROM public.key_versions
             WHERE workspace_id = $1::uuid AND scope_id = $2::uuid
             LIMIT 1`,
            [workspaceId, scopeShared.scope_id],
          );
          const sharedKeyId = keyRes.rows[0]!.id;

          await expect(
            withScope(
              ctxA,
              async (tx) => {
                await tx.client.query(
                  `INSERT INTO public.shared_settlements (
                     workspace_id, scope_id, owner_user_id, visibility,
                     shared_by_user_id, day, payload_key_id, payload_key_version,
                     payload_nonce, payload_tag, payload_ciphertext, share_link_token_hash
                   )
                   VALUES ($1, $2, $3, 'shared', $4, '2026-03-15', $5, 1, $6, $7, $8, $9)`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    memberBId,
                    sharedKeyId,
                    crypto.randomBytes(12),
                    crypto.randomBytes(16),
                    Buffer.from("spoofed"),
                    crypto.randomBytes(32).toString("hex"),
                  ],
                );
              },
              { pool, role: dbRole },
            ),
          ).rejects.toMatchObject({ code: "42501" });

          // Viewer C can SELECT shared_settlements, sees 0 settlement_source_links & 0 cleanup_queue rows, cannot mutate
          await withScope(
            ctxC,
            async (tx) => {
              const selShared = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.shared_settlements WHERE id = $1::uuid",
                [shareId],
              );
              expect(selShared.rows.map((r) => r.id)).toEqual([shareId]);

              const selLinks = await tx.client.query(
                "SELECT id FROM public.settlement_source_links",
              );
              expect(selLinks.rows).toHaveLength(0);

              const selQueue = await tx.client.query(
                "SELECT id FROM public.settlement_cleanup_queue",
              );
              expect(selQueue.rows).toHaveLength(0);

              const delShared = await tx.client.query(
                "DELETE FROM public.shared_settlements WHERE id = $1::uuid",
                [shareId],
              );
              expect(delShared.rowCount).toBe(0);
            },
            { pool, role: dbRole },
          );

          // Immutability trigger blocks modifying shared_by_user_id even for the sharer (22023)
          await expect(
            withScope(
              ctxB,
              async (tx) => {
                await tx.client.query(
                  "UPDATE public.shared_settlements SET shared_by_user_id = $1::uuid WHERE id = $2::uuid",
                  [ownerAId, shareId],
                );
              },
              { pool, role: dbRole },
            ),
          ).rejects.toMatchObject({ code: "22023" });

          // Member B revokes cleanly -> shared_settlements & source_links deleted, cleanup queue populated
          await withScope(
            ctxB,
            async (tx) => unshare(tx, shareId),
            { pool, role: dbRole },
          );

          await withScope(
            ctxB,
            async (tx) => {
              const afterShared = await tx.client.query(
                "SELECT id FROM public.shared_settlements WHERE id = $1::uuid",
                [shareId],
              );
              expect(afterShared.rows).toHaveLength(0);

              const afterLinks = await tx.client.query(
                "SELECT id FROM public.settlement_source_links WHERE shared_settlement_id = $1::uuid",
                [shareId],
              );
              expect(afterLinks.rows).toHaveLength(0);

              const afterQueue = await tx.client.query<{ status: string }>(
                "SELECT status FROM public.settlement_cleanup_queue WHERE shared_settlement_id = $1::uuid",
                [shareId],
              );
              expect(afterQueue.rows).toEqual([{ status: "pending" }]);
            },
            { pool, role: dbRole },
          );

          // tresorium_app cannot UPDATE or DELETE rows in settlement_cleanup_queue (42501 for both sharer & owner);
          // tresorium_worker CAN update processing state under scoped RLS.
          if (dbRole === "tresorium_app") {
            for (const actorCtx of [ctxB, ctxA]) {
              await expect(
                withScope(
                  actorCtx,
                  async (tx) => {
                    await tx.client.query(
                      `UPDATE public.settlement_cleanup_queue
                       SET status = 'completed', attempts = attempts + 1, processed_at = now()
                       WHERE shared_settlement_id = $1::uuid`,
                      [shareId],
                    );
                  },
                  { pool, role: dbRole },
                ),
              ).rejects.toMatchObject({ code: "42501" });

              await expect(
                withScope(
                  actorCtx,
                  async (tx) => {
                    await tx.client.query(
                      "DELETE FROM public.settlement_cleanup_queue WHERE shared_settlement_id = $1::uuid",
                      [shareId],
                    );
                  },
                  { pool, role: dbRole },
                ),
              ).rejects.toMatchObject({ code: "42501" });
            }
          } else {
            await withScope(
              ctxB,
              async (tx) => {
                const workerUpd = await tx.client.query(
                  `UPDATE public.settlement_cleanup_queue
                   SET status = 'completed', attempts = attempts + 1, processed_at = now()
                   WHERE shared_settlement_id = $1::uuid`,
                  [shareId],
                );
                expect(workerUpd.rowCount).toBe(1);
              },
              { pool, role: dbRole },
            );
          }
        } finally {
          await adminPool.query(
            "DELETE FROM public.settlement_source_links WHERE shared_settlement_id = $1::uuid",
            [shareId],
          );
          await adminPool.query(
            "DELETE FROM public.shared_settlements WHERE id = $1::uuid",
            [shareId],
          );
          await adminPool.query(
            "DELETE FROM public.settlement_cleanup_queue WHERE shared_settlement_id = $1::uuid",
            [shareId],
          );
        }
      });

      it("enforces FORCE RLS isolation, immutability, and same-scope FKs on M2-05 bank tables", async () => {
        const pool = getPool();
        const stateId = crypto.randomUUID();
        const stateHash = crypto.randomBytes(32).toString("hex");
        const privConnId = crypto.randomUUID();
        const linkId = crypto.randomUUID();
        const credId = crypto.randomUUID();

        // Ensure an active DEK exists in Owner A's private scope and workspace shared scope
        const privKeyRes = await adminPool.query<{ id: string }>(
          `INSERT INTO public.key_versions (
             workspace_id, scope_id, owner_user_id, visibility,
             dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, status
           )
           SELECT $1::uuid, $2::uuid, $3::uuid, 'private', 1, 1, $4::bytea, $5::bytea, $6::bytea, 'active'
           WHERE NOT EXISTS (
             SELECT 1 FROM public.key_versions WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND status = 'active'
           )
           RETURNING id`,
          [
            workspaceId,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            crypto.randomBytes(32),
            crypto.randomBytes(12),
            crypto.randomBytes(16),
          ],
        );
        const ownerPrivKeyId =
          privKeyRes.rows[0]?.id ??
          (
            await adminPool.query<{ id: string }>(
              "SELECT id FROM public.key_versions WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND status = 'active' LIMIT 1",
              [workspaceId, scopeAPriv.scope_id],
            )
          ).rows[0]!.id;

        const sharedKeyRes = await adminPool.query<{ id: string }>(
          `INSERT INTO public.key_versions (
             workspace_id, scope_id, owner_user_id, visibility,
             dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, status
           )
           SELECT $1::uuid, $2::uuid, $3::uuid, 'shared', 1, 1, $4::bytea, $5::bytea, $6::bytea, 'active'
           WHERE NOT EXISTS (
             SELECT 1 FROM public.key_versions WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND status = 'active'
           )
           RETURNING id`,
          [
            workspaceId,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            crypto.randomBytes(32),
            crypto.randomBytes(12),
            crypto.randomBytes(16),
          ],
        );
        const sharedKeyId =
          sharedKeyRes.rows[0]?.id ??
          (
            await adminPool.query<{ id: string }>(
              "SELECT id FROM public.key_versions WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND status = 'active' LIMIT 1",
              [workspaceId, scopeShared.scope_id],
            )
          ).rows[0]!.id;

        try {
          // 1. Owner A inserts a shared-scope bank_auth_state, private bank_connection + link, and shared provider credential
          await withScope(
            ctxA,
            async (tx) => {
              await tx.client.query(
                `INSERT INTO public.bank_auth_states (
                   id, workspace_id, scope_id, owner_user_id, visibility, user_id,
                   provider, state_hash, aspsp_name, aspsp_country, psu_type,
                   redirect_url, valid_until, created_at, expires_at
                 )
                 VALUES (
                   $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::uuid,
                   'enable_banking', $6::text, 'mBank', 'PL', 'personal',
                   'https://app.example.test/api/v1/banks/callback',
                   now() + interval '90 days', now(), now() + interval '10 minutes'
                 )`,
                [
                  stateId,
                  workspaceId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                  ownerAId,
                  stateHash,
                ],
              );

              await tx.client.query(
                `INSERT INTO public.bank_connections (
                   id, workspace_id, scope_id, owner_user_id, visibility, connected_by_user_id,
                   provider, aspsp_name, aspsp_country, psu_type, status, valid_until,
                   session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext
                 )
                 VALUES (
                   $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $4::uuid,
                   'enable_banking', 'mBank', 'PL', 'personal', 'active', now() + interval '90 days',
                   $5::uuid, 1, $6::bytea, $7::bytea, $8::bytea
                 )`,
                [
                  privConnId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  ownerPrivKeyId,
                  crypto.randomBytes(12),
                  crypto.randomBytes(16),
                  Buffer.from("sealed-session-bytes"),
                ],
              );

              await tx.client.query(
                `INSERT INTO public.bank_account_links (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   bank_connection_id, remote_account_uid, account_id,
                   iban_masked, account_name, currency
                 )
                 VALUES (
                   $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
                   $5::uuid, 'remote-uid-rls-1', NULL, 'PL61 **** 1234', 'eKonto', 'PLN'
                 )`,
                [
                  linkId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  privConnId,
                ],
              );

              await tx.client.query(
                `INSERT INTO public.bank_provider_credentials (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   provider, app_id, secret_key_id, secret_dek_version,
                   secret_nonce, secret_tag, secret_ciphertext, configured_by_user_id
                 )
                 VALUES (
                   $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
                   'enable_banking', 'app-rls-test', $5::uuid, 1,
                   $6::bytea, $7::bytea, $8::bytea, $9::uuid
                 )`,
                [
                  credId,
                  workspaceId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                  sharedKeyId,
                  crypto.randomBytes(12),
                  crypto.randomBytes(16),
                  Buffer.from("sealed-rsa-key-bytes"),
                  ownerAId,
                ],
              );

              // Same-scope FK blocks mapping Owner A's private bank link to a shared account (23503)
              await tx.client.query("SAVEPOINT sp_cross_scope_acc");
              await expect(
                tx.client.query(
                  "UPDATE public.bank_account_links SET account_id = $1::uuid WHERE id = $2::uuid",
                  [sharedAccId, linkId],
                ),
              ).rejects.toMatchObject({ code: "23503" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_cross_scope_acc");
            },
            { pool, role: dbRole },
          );

          // 2. Member B sees 0 of Owner A's auth_states (even in shared scope!) and 0 private connections/links;
          //    Member B CAN read shared provider credentials (for signing) but CANNOT update/delete them!
          await withScope(
            ctxB,
            async (tx) => {
              const selState = await tx.client.query(
                "SELECT id FROM public.bank_auth_states WHERE id = $1::uuid",
                [stateId],
              );
              expect(selState.rows).toHaveLength(0);

              const updState = await tx.client.query(
                "UPDATE public.bank_auth_states SET consumed_at = now() WHERE id = $1::uuid",
                [stateId],
              );
              expect(updState.rowCount).toBe(0);

              const selPrivConn = await tx.client.query(
                "SELECT id FROM public.bank_connections WHERE id = $1::uuid",
                [privConnId],
              );
              expect(selPrivConn.rows).toHaveLength(0);

              const selPrivLink = await tx.client.query(
                "SELECT id FROM public.bank_account_links WHERE id = $1::uuid",
                [linkId],
              );
              expect(selPrivLink.rows).toHaveLength(0);

              const selCred = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.bank_provider_credentials WHERE id = $1::uuid",
                [credId],
              );
              expect(selCred.rows.map((r) => r.id)).toEqual([credId]);

              const updCred = await tx.client.query(
                "UPDATE public.bank_provider_credentials SET app_id = 'hijacked' WHERE id = $1::uuid",
                [credId],
              );
              expect(updCred.rowCount).toBe(0);

              const delCred = await tx.client.query(
                "DELETE FROM public.bank_provider_credentials WHERE id = $1::uuid",
                [credId],
              );
              expect(delCred.rowCount).toBe(0);
            },
            { pool, role: dbRole },
          );

          // 3. Viewer C sees 0 bank_auth_states, 0 private bank_connections, AND 0 bank_provider_credentials!
          await withScope(
            ctxC,
            async (tx) => {
              const selState = await tx.client.query(
                "SELECT id FROM public.bank_auth_states",
              );
              expect(selState.rows).toHaveLength(0);

              const selPrivConn = await tx.client.query(
                "SELECT id FROM public.bank_connections WHERE id = $1::uuid",
                [privConnId],
              );
              expect(selPrivConn.rows).toHaveLength(0);

              const selCred = await tx.client.query(
                "SELECT id FROM public.bank_provider_credentials",
              );
              expect(selCred.rows).toHaveLength(0);
            },
            { pool, role: dbRole },
          );

          // 4. DB invariants on Owner A's rows:
          //    - Cannot mark revoked without erasing sealed session columns (23514)
          //    - Once revoked with erased session, cannot transition back to active (22023)
          await withScope(
            ctxA,
            async (tx) => {
              await tx.client.query("SAVEPOINT sp_revoke_keep_secret");
              await expect(
                tx.client.query(
                  "UPDATE public.bank_connections SET status = 'revoked', revoked_at = now() WHERE id = $1::uuid",
                  [privConnId],
                ),
              ).rejects.toMatchObject({ code: "23514" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_revoke_keep_secret");

              await tx.client.query(
                `UPDATE public.bank_connections
                 SET status = 'revoked',
                     revoked_at = now(),
                     session_key_id = NULL,
                     session_dek_version = NULL,
                     session_nonce = NULL,
                     session_tag = NULL,
                     session_ciphertext = NULL
                 WHERE id = $1::uuid`,
                [privConnId],
              );

              await tx.client.query("SAVEPOINT sp_resurrect_revoked");
              await expect(
                tx.client.query(
                  `UPDATE public.bank_connections
                   SET status = 'active',
                       revoked_at = NULL,
                       session_key_id = $2::uuid,
                       session_dek_version = 1,
                       session_nonce = $3::bytea,
                       session_tag = $4::bytea,
                       session_ciphertext = $5::bytea
                   WHERE id = $1::uuid`,
                  [
                    privConnId,
                    ownerPrivKeyId,
                    crypto.randomBytes(12),
                    crypto.randomBytes(16),
                    Buffer.from("resurrected"),
                  ],
                ),
              ).rejects.toMatchObject({ code: "22023" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_resurrect_revoked");
            },
            { pool, role: dbRole },
          );
        } finally {
          await adminPool.query(
            "DELETE FROM public.bank_account_links WHERE id = $1::uuid",
            [linkId],
          );
          await adminPool.query(
            "DELETE FROM public.bank_connections WHERE id = $1::uuid",
            [privConnId],
          );
          await adminPool.query(
            "DELETE FROM public.bank_auth_states WHERE id = $1::uuid",
            [stateId],
          );
          await adminPool.query(
            "DELETE FROM public.bank_provider_credentials WHERE id = $1::uuid",
            [credId],
          );
        }
      });

      it("enforces FORCE RLS isolation, ASCII last4/private-holder checks, and same-scope composite FKs on payment_methods, subscriptions, and subscription_alerts", async () => {
        const pool = getPool();
        const privMethodId = crypto.randomUUID();
        const sharedMethodId = crypto.randomUUID();
        const privSubId = crypto.randomUUID();
        const privAlertId = crypto.randomUUID();

        try {
          // 1. Owner A inserts private & shared payment methods, private subscription, and private renewal alert
          await withScope(
            ctxA,
            async (tx) => {
              // Private method with wrong holder_user_id violates CHECK (23514)
              await tx.client.query("SAVEPOINT sp_pm_bad_holder");
              await expect(
                tx.client.query(
                  `INSERT INTO public.payment_methods (
                     workspace_id, scope_id, owner_user_id, visibility,
                     account_id, holder_user_id, label, kind, last4
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 'Bad Holder', 'physical', '0042')`,
                  [
                    workspaceId,
                    scopeAPriv.scope_id,
                    scopeAPriv.owner_user_id,
                    ownerPrivAccId,
                    memberBId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23514" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_pm_bad_holder");

              // Cross-scope account FK violates 23503 (private method pointing at sharedAccId)
              await tx.client.query("SAVEPOINT sp_pm_cross_scope");
              await expect(
                tx.client.query(
                  `INSERT INTO public.payment_methods (
                     workspace_id, scope_id, owner_user_id, visibility,
                     account_id, holder_user_id, label, kind, last4
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $3::uuid, 'Cross Scope', 'virtual', '0042')`,
                  [
                    workspaceId,
                    scopeAPriv.scope_id,
                    scopeAPriv.owner_user_id,
                    sharedAccId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23503" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_pm_cross_scope");

              // Oversized last4 violates ASCII 4-digit CHECK (23514)
              await tx.client.query("SAVEPOINT sp_pm_long_last4");
              await expect(
                tx.client.query(
                  `INSERT INTO public.payment_methods (
                     workspace_id, scope_id, owner_user_id, visibility,
                     account_id, holder_user_id, label, kind, last4
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $3::uuid, 'Long Last4', 'virtual', '12345')`,
                  [
                    workspaceId,
                    scopeAPriv.scope_id,
                    scopeAPriv.owner_user_id,
                    ownerPrivAccId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23514" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_pm_long_last4");

              // Non-member holder_user_id on shared scope MUST be rejected at DB level (payment_methods_holder_fk -> 23503)
              await tx.client.query("SAVEPOINT sp_pm_nonmember_holder");
              await expect(
                tx.client.query(
                  `INSERT INTO public.payment_methods (
                     workspace_id, scope_id, owner_user_id, visibility,
                     account_id, holder_user_id, label, kind, last4
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'Non-member Holder', 'virtual', '0042')`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    sharedAccId,
                    crypto.randomUUID(),
                  ],
                ),
              ).rejects.toMatchObject({ code: "23503" });
              await tx.client.query(
                "ROLLBACK TO SAVEPOINT sp_pm_nonmember_holder",
              );

              // Valid inserts
              await tx.client.query(
                `INSERT INTO public.payment_methods (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   account_id, holder_user_id, label, kind, last4, expiry_month
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, $4::uuid, 'Owner Private Card', 'physical', '0042', '2027-06')`,
                [
                  privMethodId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  ownerPrivAccId,
                ],
              );

              await tx.client.query(
                `INSERT INTO public.payment_methods (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   account_id, holder_user_id, label, kind, last4
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::uuid, $6::uuid, 'Household Shared Card', 'virtual', '0099')`,
                [
                  sharedMethodId,
                  workspaceId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                  sharedAccId,
                  memberBId,
                ],
              );

              // Cross-scope subscription FK (shared subscription referencing private payment method) -> 23503
              await tx.client.query("SAVEPOINT sp_sub_cross_scope");
              await expect(
                tx.client.query(
                  `INSERT INTO public.subscriptions (
                     workspace_id, scope_id, owner_user_id, visibility,
                     payment_method_id, payee, label, amount_minor, currency,
                     cadence, anchor_day, next_due_on
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'Netflix', 'Netflix', 4900, 'PLN', 'monthly', 15, '2026-04-15')`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    privMethodId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23503" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_sub_cross_scope");

              await tx.client.query(
                `INSERT INTO public.subscriptions (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   payment_method_id, payee, label, amount_minor, currency,
                   cadence, anchor_day, next_due_on
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'Spotify', 'Spotify Duo', 3500, 'PLN', 'monthly', 10, '2026-04-10')`,
                [
                  privSubId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  privMethodId,
                ],
              );

              await tx.client.query(
                `INSERT INTO public.subscription_alerts (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   subscription_id, payment_method_id, alert_kind, target_date, window_days
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, $6::uuid, 'subscription_renewal', '2026-04-10', 7)`,
                [
                  privAlertId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  privSubId,
                  privMethodId,
                ],
              );
            },
            { pool, role: dbRole },
          );

          // 2. Member B sees sharedMethodId but NEVER Owner A's private method/subscription/alert
          await withScope(
            ctxB,
            async (tx) => {
              const pmRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.payment_methods WHERE id = ANY($1::uuid[])",
                [[privMethodId, sharedMethodId]],
              );
              expect(pmRes.rows.map((r) => r.id)).toEqual([sharedMethodId]);

              const subRes = await tx.client.query(
                "SELECT id FROM public.subscriptions WHERE id = $1::uuid",
                [privSubId],
              );
              expect(subRes.rows).toHaveLength(0);

              const alertRes = await tx.client.query(
                "SELECT id FROM public.subscription_alerts WHERE id = $1::uuid",
                [privAlertId],
              );
              expect(alertRes.rows).toHaveLength(0);
            },
            { pool, role: dbRole },
          );

          // 3. Viewer C sees sharedMethodId (read-only), NEVER private rows, and CANNOT mutate shared method
          await withScope(
            ctxC,
            async (tx) => {
              const pmRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.payment_methods WHERE id = ANY($1::uuid[])",
                [[privMethodId, sharedMethodId]],
              );
              expect(pmRes.rows.map((r) => r.id)).toEqual([sharedMethodId]);

              const upd = await tx.client.query(
                "UPDATE public.payment_methods SET label = 'Tampered' WHERE id = $1::uuid",
                [sharedMethodId],
              );
              expect(upd.rowCount).toBe(0);

              await tx.client.query("SAVEPOINT sp_viewer_ins_pm");
              await expect(
                tx.client.query(
                  `INSERT INTO public.payment_methods (
                     workspace_id, scope_id, owner_user_id, visibility,
                     account_id, holder_user_id, label, kind, last4
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'Viewer Card', 'virtual', '1234')`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    sharedAccId,
                    viewerCId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "42501" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_viewer_ins_pm");
            },
            { pool, role: dbRole },
          );
        } finally {
          await adminPool.query(
            "DELETE FROM public.subscription_alerts WHERE id = $1::uuid",
            [privAlertId],
          );
          await adminPool.query(
            "DELETE FROM public.subscriptions WHERE id = $1::uuid",
            [privSubId],
          );
          await adminPool.query(
            "DELETE FROM public.payment_methods WHERE id = ANY($1::uuid[])",
            [[privMethodId, sharedMethodId]],
          );
        }
      });

      it("enforces FORCE RLS isolation, funding/date CHECKs, dedicated-account uniqueness, and same-scope composite FKs on scheduled_flows, goals, and allocations", async () => {
        const pool = getPool();
        const privFlowId = crypto.randomUUID();
        const sharedFlowId = crypto.randomUUID();
        const privGoalId = crypto.randomUUID();
        const sharedGoalId = crypto.randomUUID();
        const privAllocId = crypto.randomUUID();
        const sharedAllocId = crypto.randomUUID();

        try {
          // 1. Owner A verifies DB constraints and inserts private + shared rows
          await withScope(
            ctxA,
            async (tx) => {
              // Cross-scope account_id on scheduled_flows -> 23503
              await tx.client.query("SAVEPOINT sp_sf_cross_scope");
              await expect(
                tx.client.query(
                  `INSERT INTO public.scheduled_flows (
                     workspace_id, scope_id, owner_user_id, visibility,
                     account_id, label, kind, amount_minor, currency, cadence, start_on
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'Cross Scope Flow', 'income', 1000, 'PLN', 'monthly', '2026-04-01')`,
                  [
                    workspaceId,
                    scopeAPriv.scope_id,
                    scopeAPriv.owner_user_id,
                    sharedAccId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23503" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_sf_cross_scope");

              // Invalid date range end_on < start_on -> 23514
              await tx.client.query("SAVEPOINT sp_sf_bad_dates");
              await expect(
                tx.client.query(
                  `INSERT INTO public.scheduled_flows (
                     workspace_id, scope_id, owner_user_id, visibility,
                     label, kind, amount_minor, currency, cadence, start_on, end_on
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Bad Dates', 'expense', 1000, 'PLN', 'monthly', '2026-05-01', '2026-04-01')`,
                  [
                    workspaceId,
                    scopeAPriv.scope_id,
                    scopeAPriv.owner_user_id,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23514" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_sf_bad_dates");

              // Valid scheduled flows (private + shared)
              await tx.client.query(
                `INSERT INTO public.scheduled_flows (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   account_id, label, kind, amount_minor, currency, cadence, anchor_day, start_on
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'Owner Private Salary', 'income', 50000, 'PLN', 'monthly', 10, '2026-04-10')`,
                [
                  privFlowId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  ownerPrivAccId,
                ],
              );

              await tx.client.query(
                `INSERT INTO public.scheduled_flows (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   account_id, label, kind, amount_minor, currency, cadence, start_on
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::uuid, 'Household Rent', 'expense', 30000, 'PLN', 'monthly', '2026-04-05')`,
                [
                  sharedFlowId,
                  workspaceId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                  sharedAccId,
                ],
              );

              // Invalid goal funding_mode/account mismatch -> 23514
              await tx.client.query("SAVEPOINT sp_goal_bad_funding");
              await expect(
                tx.client.query(
                  `INSERT INTO public.goals (
                     workspace_id, scope_id, owner_user_id, visibility,
                     name, target_minor, currency, funding_mode, dedicated_account_id
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Broken Goal', 100000, 'PLN', 'dedicated_account', NULL)`,
                  [
                    workspaceId,
                    scopeAPriv.scope_id,
                    scopeAPriv.owner_user_id,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23514" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_goal_bad_funding");

              // Cross-scope dedicated_account_id on goals -> 23503
              await tx.client.query("SAVEPOINT sp_goal_cross_scope");
              await expect(
                tx.client.query(
                  `INSERT INTO public.goals (
                     workspace_id, scope_id, owner_user_id, visibility,
                     name, target_minor, currency, funding_mode, dedicated_account_id
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Cross Goal', 100000, 'PLN', 'dedicated_account', $4::uuid)`,
                  [
                    workspaceId,
                    scopeAPriv.scope_id,
                    scopeAPriv.owner_user_id,
                    sharedAccId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23503" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_goal_cross_scope");

              // Valid goals: private dedicated_account + shared envelope
              await tx.client.query(
                `INSERT INTO public.goals (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   name, target_minor, currency, funding_mode, dedicated_account_id
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'Owner Emergency Fund', 100000, 'PLN', 'dedicated_account', $5::uuid)`,
                [
                  privGoalId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  ownerPrivAccId,
                ],
              );

              // Duplicate active dedicated_account_id violates partial unique index -> 23505
              await tx.client.query("SAVEPOINT sp_goal_dup_dedicated");
              await expect(
                tx.client.query(
                  `INSERT INTO public.goals (
                     workspace_id, scope_id, owner_user_id, visibility,
                     name, target_minor, currency, funding_mode, dedicated_account_id
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Duplicate Dedicated', 50000, 'PLN', 'dedicated_account', $4::uuid)`,
                  [
                    workspaceId,
                    scopeAPriv.scope_id,
                    scopeAPriv.owner_user_id,
                    ownerPrivAccId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23505" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_goal_dup_dedicated");

              await tx.client.query(
                `INSERT INTO public.goals (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   name, target_minor, currency, funding_mode
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', 'Family Vacation', 250000, 'PLN', 'envelope')`,
                [
                  sharedGoalId,
                  workspaceId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                ],
              );

              // Zero allocation amount_minor violates CHECK (amount_minor <> 0) -> 23514
              await tx.client.query("SAVEPOINT sp_alloc_zero");
              await expect(
                tx.client.query(
                  `INSERT INTO public.allocations (
                     workspace_id, scope_id, owner_user_id, visibility,
                     goal_id, account_id, amount_minor
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 0)`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    sharedGoalId,
                    sharedAccId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23514" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_alloc_zero");

              // Cross-scope allocation (shared allocation pointing at private goal) -> 23503
              await tx.client.query("SAVEPOINT sp_alloc_cross_scope");
              await expect(
                tx.client.query(
                  `INSERT INTO public.allocations (
                     workspace_id, scope_id, owner_user_id, visibility,
                     goal_id, account_id, amount_minor
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 5000)`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    privGoalId,
                    sharedAccId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23503" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_alloc_cross_scope");

              // Valid allocations (private + shared)
              await tx.client.query(
                `INSERT INTO public.allocations (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   goal_id, account_id, amount_minor, allocated_on
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, $6::uuid, 10000, '2026-04-01')`,
                [
                  privAllocId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  privGoalId,
                  ownerPrivAccId,
                ],
              );

              await tx.client.query(
                `INSERT INTO public.allocations (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   goal_id, account_id, amount_minor, allocated_on
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::uuid, $6::uuid, 20000, '2026-04-01')`,
                [
                  sharedAllocId,
                  workspaceId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                  sharedGoalId,
                  sharedAccId,
                ],
              );
            },
            { pool, role: dbRole },
          );

          // 2. Member B sees shared rows ONLY, never Owner A's private scheduled_flows/goals/allocations
          await withScope(
            ctxB,
            async (tx) => {
              const sfRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.scheduled_flows WHERE id = ANY($1::uuid[])",
                [[privFlowId, sharedFlowId]],
              );
              expect(sfRes.rows.map((r) => r.id)).toEqual([sharedFlowId]);

              const gRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.goals WHERE id = ANY($1::uuid[])",
                [[privGoalId, sharedGoalId]],
              );
              expect(gRes.rows.map((r) => r.id)).toEqual([sharedGoalId]);

              const aRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.allocations WHERE id = ANY($1::uuid[])",
                [[privAllocId, sharedAllocId]],
              );
              expect(aRes.rows.map((r) => r.id)).toEqual([sharedAllocId]);
            },
            { pool, role: dbRole },
          );

          // 3. Viewer C sees shared rows read-only, NEVER private rows, and CANNOT mutate any of the 3 tables
          await withScope(
            ctxC,
            async (tx) => {
              const sfRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.scheduled_flows WHERE id = ANY($1::uuid[])",
                [[privFlowId, sharedFlowId]],
              );
              expect(sfRes.rows.map((r) => r.id)).toEqual([sharedFlowId]);

              const updSf = await tx.client.query(
                "UPDATE public.scheduled_flows SET label = 'Tampered' WHERE id = $1::uuid",
                [sharedFlowId],
              );
              expect(updSf.rowCount).toBe(0);

              await tx.client.query("SAVEPOINT sp_viewer_ins_sf");
              await expect(
                tx.client.query(
                  `INSERT INTO public.scheduled_flows (
                     workspace_id, scope_id, owner_user_id, visibility,
                     label, kind, amount_minor, currency, cadence, start_on
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Viewer Flow', 'expense', 500, 'PLN', 'once', '2026-04-01')`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                  ],
                ),
              ).rejects.toMatchObject({ code: "42501" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_viewer_ins_sf");

              await tx.client.query("SAVEPOINT sp_viewer_ins_goal");
              await expect(
                tx.client.query(
                  `INSERT INTO public.goals (
                     workspace_id, scope_id, owner_user_id, visibility,
                     name, target_minor, currency
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Viewer Goal', 1000, 'PLN')`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                  ],
                ),
              ).rejects.toMatchObject({ code: "42501" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_viewer_ins_goal");

              await tx.client.query("SAVEPOINT sp_viewer_ins_alloc");
              await expect(
                tx.client.query(
                  `INSERT INTO public.allocations (
                     workspace_id, scope_id, owner_user_id, visibility,
                     goal_id, account_id, amount_minor
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 500)`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    sharedGoalId,
                    sharedAccId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "42501" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_viewer_ins_alloc");
            },
            { pool, role: dbRole },
          );
        } finally {
          await adminPool.query(
            "DELETE FROM public.allocations WHERE id = ANY($1::uuid[])",
            [[privAllocId, sharedAllocId]],
          );
          await adminPool.query(
            "DELETE FROM public.goals WHERE id = ANY($1::uuid[])",
            [[privGoalId, sharedGoalId]],
          );
          await adminPool.query(
            "DELETE FROM public.scheduled_flows WHERE id = ANY($1::uuid[])",
            [[privFlowId, sharedFlowId]],
          );
        }
      });

      it("enforces FORCE RLS isolation, doc_type/B2B/ready-crypto CHECKs, and storage_key uniqueness on documents", async () => {
        const pool = getPool();
        const privDocId = crypto.randomUUID();
        const sharedDocId = crypto.randomUUID();
        const privStorageKey = `docs/priv-${crypto.randomBytes(12).toString("hex")}.enc`;
        const sharedStorageKey = `docs/shared-${crypto.randomBytes(12).toString("hex")}.bin`;

        try {
          // 1. Owner A verifies DB constraints and inserts private + shared documents
          await withScope(
            ctxA,
            async (tx) => {
              // Invalid doc_type -> 23514
              await tx.client.query("SAVEPOINT sp_doc_bad_type");
              await expect(
                tx.client.query(
                  `INSERT INTO public.documents (
                     workspace_id, scope_id, owner_user_id, visibility,
                     doc_type, mime_type, plain_size_bytes, uploaded_by_user_id,
                     storage_backend, storage_key
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'letter', 'image/webp', 1000, $4::uuid, 'disk', $5::text)`,
                  [
                    workspaceId,
                    scopeAPriv.scope_id,
                    scopeAPriv.owner_user_id,
                    ownerAId,
                    `docs/badtype-${crypto.randomBytes(8).toString("hex")}`,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23514" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_doc_bad_type");

              // Path traversal, absolute path, empty segments, trailing slash, and dot-segment storage keys -> 23514
              const invalidStorageKeys = [
                "/etc/passwd_01234567",
                "docs//foo//bar_12345",
                "docs/ws123/ab12cd34/",
                "docs/a/../b/12345678",
                "docs/.hidden_1234567",
                "docs/a/./b_123456789",
                "docs/ws123/ab12cd34.",
              ];
              for (let idx = 0; idx < invalidStorageKeys.length; idx += 1) {
                const badKey = invalidStorageKeys[idx]!;
                await tx.client.query(`SAVEPOINT sp_doc_bad_key_${idx}`);
                await expect(
                  tx.client.query(
                    `INSERT INTO public.documents (
                       workspace_id, scope_id, owner_user_id, visibility,
                       mime_type, plain_size_bytes, uploaded_by_user_id,
                       storage_backend, storage_key
                     )
                     VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'image/webp', 1000, $4::uuid, 'disk', $5::text)`,
                    [
                      workspaceId,
                      scopeAPriv.scope_id,
                      scopeAPriv.owner_user_id,
                      ownerAId,
                      badKey,
                    ],
                  ),
                  `storage_key rejected: ${badKey}`,
                ).rejects.toMatchObject({ code: "23514" });
                await tx.client.query(
                  `ROLLBACK TO SAVEPOINT sp_doc_bad_key_${idx}`,
                );
              }

              // status='ready' missing crypto columns -> 23514
              await tx.client.query("SAVEPOINT sp_doc_ready_nocrypto");
              await expect(
                tx.client.query(
                  `INSERT INTO public.documents (
                     workspace_id, scope_id, owner_user_id, visibility,
                     status, mime_type, plain_size_bytes, uploaded_by_user_id,
                     storage_backend, storage_key
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'ready', 'image/webp', 1000, $4::uuid, 'disk', $5::text)`,
                  [
                    workspaceId,
                    scopeAPriv.scope_id,
                    scopeAPriv.owner_user_id,
                    ownerAId,
                    `docs/nocrypto-${crypto.randomBytes(8).toString("hex")}`,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23514" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_doc_ready_nocrypto");

              // Valid private receipt (pending, B2B columns NULL)
              await tx.client.query(
                `INSERT INTO public.documents (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   doc_type, mime_type, plain_size_bytes, width, height,
                   uploaded_by_user_id, storage_backend, storage_key
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'receipt', 'image/webp', 2048, 800, 600, $5::uuid, 'disk', $6::text)`,
                [
                  privDocId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  ownerAId,
                  privStorageKey,
                ],
              );

              // Valid shared invoice (ready, full crypto envelope + B2B columns)
              await tx.client.query(
                `INSERT INTO public.documents (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   doc_type, counterparty_tax_id, net_minor, vat_minor, vat_rate_bps,
                   mime_type, plain_size_bytes, uploaded_by_user_id,
                   status, storage_backend, storage_key,
                   cipher_size_bytes, plain_sha256, wrapped_file_key,
                   wrap_nonce, wrap_tag, content_nonce, content_tag
                 )
                 VALUES (
                   $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
                   'invoice', 'PL5261040828', 10000, 2300, 2300,
                   'application/pdf', 4096, $5::uuid,
                   'ready', 'disk', $6::text,
                   4096, $7::bytea, $8::bytea,
                   $9::bytea, $10::bytea, $11::bytea, $12::bytea
                 )`,
                [
                  sharedDocId,
                  workspaceId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                  ownerAId,
                  sharedStorageKey,
                  crypto.randomBytes(32),
                  crypto.randomBytes(32),
                  crypto.randomBytes(12),
                  crypto.randomBytes(16),
                  crypto.randomBytes(12),
                  crypto.randomBytes(16),
                ],
              );

              // Duplicate (storage_backend, storage_key) -> 23505
              await tx.client.query("SAVEPOINT sp_doc_dup_key");
              await expect(
                tx.client.query(
                  `INSERT INTO public.documents (
                     workspace_id, scope_id, owner_user_id, visibility,
                     mime_type, plain_size_bytes, uploaded_by_user_id,
                     storage_backend, storage_key
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'image/webp', 500, $4::uuid, 'disk', $5::text)`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    ownerAId,
                    sharedStorageKey,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23505" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_doc_dup_key");
            },
            { pool, role: dbRole },
          );

          // 2. Member B sees sharedDocId ONLY, NEVER Owner A's private document
          await withScope(
            ctxB,
            async (tx) => {
              const res = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.documents WHERE id = ANY($1::uuid[])",
                [[privDocId, sharedDocId]],
              );
              expect(res.rows.map((r) => r.id)).toEqual([sharedDocId]);
            },
            { pool, role: dbRole },
          );

          // 3. Viewer C sees sharedDocId read-only, NEVER private doc, and CANNOT mutate/insert
          await withScope(
            ctxC,
            async (tx) => {
              const res = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.documents WHERE id = ANY($1::uuid[])",
                [[privDocId, sharedDocId]],
              );
              expect(res.rows.map((r) => r.id)).toEqual([sharedDocId]);

              const upd = await tx.client.query(
                "UPDATE public.documents SET status = 'deleted' WHERE id = $1::uuid",
                [sharedDocId],
              );
              expect(upd.rowCount).toBe(0);

              await tx.client.query("SAVEPOINT sp_viewer_ins_doc");
              await expect(
                tx.client.query(
                  `INSERT INTO public.documents (
                     workspace_id, scope_id, owner_user_id, visibility,
                     mime_type, plain_size_bytes, uploaded_by_user_id,
                     storage_backend, storage_key
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'image/webp', 500, $4::uuid, 'disk', $5::text)`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    viewerCId,
                    `docs/viewer-${crypto.randomBytes(8).toString("hex")}`,
                  ],
                ),
              ).rejects.toMatchObject({ code: "42501" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_viewer_ins_doc");
            },
            { pool, role: dbRole },
          );
        } finally {
          await adminPool.query(
            "DELETE FROM public.documents WHERE id = ANY($1::uuid[])",
            [[privDocId, sharedDocId]],
          );
        }
      });

      it("enforces FORCE RLS isolation, same-scope FKs, and viewer read-only on M2-13/M2-14 document_transaction_links, receipt_items, and document_warranty_alerts", async () => {
        const pool = getPool();
        const privDocId = crypto.randomUUID();
        const sharedDocId = crypto.randomUUID();
        const privLinkId = crypto.randomUUID();
        const sharedLinkId = crypto.randomUUID();
        const privItemId = crypto.randomUUID();
        const sharedItemId = crypto.randomUUID();
        const privAlertId = crypto.randomUUID();
        const sharedAlertId = crypto.randomUUID();

        try {
          // 1. Owner A creates private + shared docs, links, items, and warranty alerts
          await withScope(
            ctxA,
            async (tx) => {
              for (const [docId, scope] of [
                [privDocId, scopeAPriv],
                [sharedDocId, scopeShared],
              ] as const) {
                await tx.client.query(
                  `INSERT INTO public.documents (
                     id, workspace_id, scope_id, owner_user_id, visibility,
                     doc_type, mime_type, plain_size_bytes, uploaded_by_user_id,
                     status, storage_backend, storage_key,
                     cipher_size_bytes, plain_sha256, wrapped_file_key,
                     wrap_nonce, wrap_tag, content_nonce, content_tag
                   )
                   VALUES (
                     $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
                     'receipt', 'application/pdf', 1024, $6::uuid,
                     'ready', 'disk', $7::text,
                     1024, $8::bytea, $9::bytea,
                     $10::bytea, $11::bytea, $12::bytea, $13::bytea
                   )`,
                  [
                    docId,
                    scope.workspace_id,
                    scope.scope_id,
                    scope.owner_user_id,
                    scope.visibility,
                    ownerAId,
                    `docs/m213-${crypto.randomBytes(12).toString("hex")}.enc`,
                    crypto.randomBytes(32),
                    crypto.randomBytes(32),
                    crypto.randomBytes(12),
                    crypto.randomBytes(16),
                    crypto.randomBytes(12),
                    crypto.randomBytes(16),
                  ],
                );
              }

              await tx.client.query(
                `INSERT INTO public.document_transaction_links (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   document_id, transaction_id, allocated_minor
                 )
                 VALUES
                   ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, $6::uuid, 100),
                   ($7::uuid, $2::uuid, $8::uuid, $9::uuid, 'shared', $10::uuid, $11::uuid, 50)`,
                [
                  privLinkId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  privDocId,
                  ownerPrivTxId,
                  sharedLinkId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                  sharedDocId,
                  sharedTxId,
                ],
              );

              await tx.client.query(
                `INSERT INTO public.receipt_items (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   document_id, line_no, label, quantity_milli,
                   gross_minor, discount_minor, amount_minor, category_id
                 )
                 VALUES
                   ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 1, 'Private Item', 1000, 100, 0, 100, $6::uuid),
                   ($7::uuid, $2::uuid, $8::uuid, $9::uuid, 'shared', $10::uuid, 1, 'Shared Item', 1000, 50, 0, 50, $11::uuid)`,
                [
                  privItemId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  privDocId,
                  ownerPrivCatId,
                  sharedItemId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                  sharedDocId,
                  sharedCatId,
                ],
              );

              await tx.client.query(
                `INSERT INTO public.document_warranty_alerts (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   document_id, warranty_kind, due_on, window_days, status
                 )
                 VALUES
                   ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $5::uuid, 'warranty', '2027-06-01', 30, 'active'),
                   ($6::uuid, $2::uuid, $7::uuid, $8::uuid, 'shared', $9::uuid, 'statutory', '2027-06-01', 7, 'active')`,
                [
                  privAlertId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  privDocId,
                  sharedAlertId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                  sharedDocId,
                ],
              );

              // Cross-scope FK check: shared link pointing to private tx -> 23503 FK violation
              await tx.client.query("SAVEPOINT sp_cross_scope_link_fk");
              await expect(
                tx.client.query(
                  `INSERT INTO public.document_transaction_links (
                     workspace_id, scope_id, owner_user_id, visibility,
                     document_id, transaction_id, allocated_minor
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 10)`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    sharedDocId,
                    ownerPrivTxId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23503" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_cross_scope_link_fk");
            },
            { pool, role: dbRole },
          );

          // 2. Member B sees ONLY shared rows across all 3 tables, NEVER Owner A private rows
          await withScope(
            ctxB,
            async (tx) => {
              const linksRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.document_transaction_links WHERE id = ANY($1::uuid[])",
                [[privLinkId, sharedLinkId]],
              );
              expect(linksRes.rows.map((r) => r.id)).toEqual([sharedLinkId]);

              const itemsRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.receipt_items WHERE id = ANY($1::uuid[])",
                [[privItemId, sharedItemId]],
              );
              expect(itemsRes.rows.map((r) => r.id)).toEqual([sharedItemId]);

              const alertsRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.document_warranty_alerts WHERE id = ANY($1::uuid[])",
                [[privAlertId, sharedAlertId]],
              );
              expect(alertsRes.rows.map((r) => r.id)).toEqual([sharedAlertId]);
            },
            { pool, role: dbRole },
          );

          // 3. Viewer C sees ONLY shared rows read-only and gets 42501 on INSERT across all 3 tables
          await withScope(
            ctxC,
            async (tx) => {
              const itemsRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.receipt_items WHERE id = ANY($1::uuid[])",
                [[privItemId, sharedItemId]],
              );
              expect(itemsRes.rows.map((r) => r.id)).toEqual([sharedItemId]);

              const upd = await tx.client.query(
                "UPDATE public.receipt_items SET label = 'Tampered' WHERE id = $1::uuid",
                [sharedItemId],
              );
              expect(upd.rowCount).toBe(0);

              await tx.client.query("SAVEPOINT sp_viewer_ins_link");
              await expect(
                tx.client.query(
                  `INSERT INTO public.document_transaction_links (
                     workspace_id, scope_id, owner_user_id, visibility,
                     document_id, transaction_id, allocated_minor
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 10)`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    sharedDocId,
                    sharedTxId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "42501" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_viewer_ins_link");

              await tx.client.query("SAVEPOINT sp_viewer_ins_item");
              await expect(
                tx.client.query(
                  `INSERT INTO public.receipt_items (
                     workspace_id, scope_id, owner_user_id, visibility,
                     document_id, line_no, label, quantity_milli,
                     gross_minor, discount_minor, amount_minor
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 2, 'Rogue', 1000, 10, 0, 10)`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    sharedDocId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "42501" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_viewer_ins_item");

              await tx.client.query("SAVEPOINT sp_viewer_ins_alert");
              await expect(
                tx.client.query(
                  `INSERT INTO public.document_warranty_alerts (
                     workspace_id, scope_id, owner_user_id, visibility,
                     document_id, warranty_kind, due_on, window_days, status
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'warranty', '2028-01-01', 30, 'active')`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    sharedDocId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "42501" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_viewer_ins_alert");
            },
            { pool, role: dbRole },
          );
        } finally {
          await adminPool.query(
            "DELETE FROM public.document_warranty_alerts WHERE id = ANY($1::uuid[])",
            [[privAlertId, sharedAlertId]],
          );
          await adminPool.query(
            "DELETE FROM public.receipt_items WHERE id = ANY($1::uuid[])",
            [[privItemId, sharedItemId]],
          );
          await adminPool.query(
            "DELETE FROM public.document_transaction_links WHERE id = ANY($1::uuid[])",
            [[privLinkId, sharedLinkId]],
          );
          await adminPool.query(
            "DELETE FROM public.documents WHERE id = ANY($1::uuid[])",
            [[privDocId, sharedDocId]],
          );
        }
      });

      it("enforces FORCE RLS isolation, private-only settings, DB TTL checks, and viewer read-only on M2-15/M2-16/M2-17 ai_settings, ai_drafts, and ai_proposals", async () => {
        const pool = getPool();
        const ownerAiSettingsId = crypto.randomUUID();
        const privDraftId = crypto.randomUUID();
        const sharedDraftId = crypto.randomUUID();
        const privProposalId = crypto.randomUUID();
        const sharedProposalId = crypto.randomUUID();

        try {
          // 1. Owner A creates private ai_settings, private+shared ai_drafts, and private+shared ai_proposals
          await withScope(
            ctxA,
            async (tx) => {
              // ai_settings MUST reject visibility = 'shared' (23514 CHECK violation)
              await tx.client.query("SAVEPOINT sp_ai_settings_shared_check");
              await expect(
                tx.client.query(
                  `INSERT INTO public.ai_settings (
                     workspace_id, scope_id, owner_user_id, visibility
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared')`,
                  [workspaceId, scopeShared.scope_id, scopeShared.owner_user_id],
                ),
              ).rejects.toMatchObject({ code: "23514" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_ai_settings_shared_check");

              // ai_settings MUST reject incomplete crypto envelope (23514 CHECK violation)
              await tx.client.query("SAVEPOINT sp_ai_settings_partial_key");
              await expect(
                tx.client.query(
                  `INSERT INTO public.ai_settings (
                     workspace_id, scope_id, owner_user_id, visibility, api_key_hint
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'sk-…1234')`,
                  [workspaceId, scopeAPriv.scope_id, scopeAPriv.owner_user_id],
                ),
              ).rejects.toMatchObject({ code: "23514" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_ai_settings_partial_key");

              // Valid private ai_settings for Owner A
              await tx.client.query(
                `INSERT INTO public.ai_settings (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   consent_receipt_ocr, provider_mode, cloud_provider, cloud_base_url, model_name
                 )
                 VALUES (
                   $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
                   true, 'cloud_byok', 'openai', 'https://api.openai.com/v1', 'gpt-4.1-mini'
                 )`,
                [
                  ownerAiSettingsId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                ],
              );

              // ai_drafts: valid private + shared rows
              await tx.client.query(
                `INSERT INTO public.ai_drafts (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   draft_kind, transaction_id, status, provider_mode, model_name,
                   payload_json, created_by_user_id, expires_at
                 )
                 VALUES
                   ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'category_suggestion', $5::uuid, 'pending', 'cloud_byok', 'gpt-4.1-mini', '{"category":"Hobbies"}'::jsonb, $6::uuid, now() + interval '1 day'),
                   ($7::uuid, $2::uuid, $8::uuid, $9::uuid, 'shared', 'category_suggestion', $10::uuid, 'pending', 'local_operator', 'llama3.2', '{"category":"Bills"}'::jsonb, $6::uuid, now() + interval '1 day')`,
                [
                  privDraftId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  ownerPrivTxId,
                  ownerAId,
                  sharedDraftId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                  sharedTxId,
                ],
              );

              // ai_drafts cross-scope transaction FK violation -> 23503
              await tx.client.query("SAVEPOINT sp_ai_draft_cross_scope");
              await expect(
                tx.client.query(
                  `INSERT INTO public.ai_drafts (
                     workspace_id, scope_id, owner_user_id, visibility,
                     draft_kind, transaction_id, provider_mode, model_name,
                     payload_json, created_by_user_id, expires_at
                   )
                   VALUES (
                     $1::uuid, $2::uuid, $3::uuid, 'shared',
                     'category_suggestion', $4::uuid, 'cloud_byok', 'gpt-4.1-mini',
                     '{}'::jsonb, $5::uuid, now() + interval '1 day'
                   )`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    ownerPrivTxId,
                    ownerAId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23503" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_ai_draft_cross_scope");

              // ai_proposals DB-enforced TTL CHECK: > 7 days rejected (23514)
              await tx.client.query("SAVEPOINT sp_ai_proposal_ttl_too_long");
              await expect(
                tx.client.query(
                  `INSERT INTO public.ai_proposals (
                     workspace_id, scope_id, owner_user_id, visibility,
                     proposal_kind, title, rationale, payload_json,
                     created_by_user_id, expires_at
                   )
                   VALUES (
                     $1::uuid, $2::uuid, $3::uuid, 'shared',
                     'propose_rule', 'Too long TTL', 'Rationale', '{}'::jsonb,
                     $4::uuid, now() + interval '8 days'
                   )`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    ownerAId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "23514" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_ai_proposal_ttl_too_long");

              // ai_proposals: valid private + shared rows
              await tx.client.query(
                `INSERT INTO public.ai_proposals (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   proposal_kind, status, title, rationale, payload_json,
                   created_by_user_id, expires_at
                 )
                 VALUES
                   ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'propose_budget', 'pending', 'Private Budget', 'Keep hobby spend bounded', '{"limitMinor":"50000"}'::jsonb, $5::uuid, now() + interval '3 days'),
                   ($6::uuid, $2::uuid, $7::uuid, $8::uuid, 'shared', 'propose_goal', 'pending', 'Shared Goal', 'Build emergency buffer', '{"targetMinor":"1000000"}'::jsonb, $5::uuid, now() + interval '3 days')`,
                [
                  privProposalId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  scopeAPriv.owner_user_id,
                  ownerAId,
                  sharedProposalId,
                  scopeShared.scope_id,
                  scopeShared.owner_user_id,
                ],
              );
            },
            { pool, role: dbRole },
          );

          // 2. Member B sees 0 of Owner A's private ai_settings/ai_drafts/ai_proposals, and ONLY shared drafts/proposals
          await withScope(
            ctxB,
            async (tx) => {
              const settingsRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.ai_settings WHERE id = $1::uuid",
                [ownerAiSettingsId],
              );
              expect(settingsRes.rows).toHaveLength(0);

              const draftsRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.ai_drafts WHERE id = ANY($1::uuid[])",
                [[privDraftId, sharedDraftId]],
              );
              expect(draftsRes.rows.map((r) => r.id)).toEqual([sharedDraftId]);

              const proposalsRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.ai_proposals WHERE id = ANY($1::uuid[])",
                [[privProposalId, sharedProposalId]],
              );
              expect(proposalsRes.rows.map((r) => r.id)).toEqual([
                sharedProposalId,
              ]);
            },
            { pool, role: dbRole },
          );

          // 3. Viewer C sees ONLY shared drafts/proposals read-only, 0 ai_settings, and gets 42501 on INSERT
          await withScope(
            ctxC,
            async (tx) => {
              const settingsRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.ai_settings WHERE id = $1::uuid",
                [ownerAiSettingsId],
              );
              expect(settingsRes.rows).toHaveLength(0);

              const proposalsRes = await tx.client.query<{ id: string }>(
                "SELECT id FROM public.ai_proposals WHERE id = ANY($1::uuid[])",
                [[privProposalId, sharedProposalId]],
              );
              expect(proposalsRes.rows.map((r) => r.id)).toEqual([
                sharedProposalId,
              ]);

              const upd = await tx.client.query(
                "UPDATE public.ai_proposals SET status = 'approved' WHERE id = $1::uuid",
                [sharedProposalId],
              );
              expect(upd.rowCount).toBe(0);

              await tx.client.query("SAVEPOINT sp_viewer_ins_ai_settings");
              await expect(
                tx.client.query(
                  `INSERT INTO public.ai_settings (
                     workspace_id, scope_id, owner_user_id, visibility
                   )
                   VALUES ($1::uuid, $2::uuid, $3::uuid, 'private')`,
                  [workspaceId, scopeCPriv.scope_id, viewerCId],
                ),
              ).rejects.toMatchObject({ code: "42501" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_viewer_ins_ai_settings");

              await tx.client.query("SAVEPOINT sp_viewer_ins_ai_draft");
              await expect(
                tx.client.query(
                  `INSERT INTO public.ai_drafts (
                     workspace_id, scope_id, owner_user_id, visibility,
                     draft_kind, provider_mode, model_name, payload_json,
                     created_by_user_id, expires_at
                   )
                   VALUES (
                     $1::uuid, $2::uuid, $3::uuid, 'shared',
                     'receipt_ocr', 'cloud_byok', 'gpt-4.1-mini', '{}'::jsonb,
                     $4::uuid, now() + interval '1 day'
                   )`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    viewerCId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "42501" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_viewer_ins_ai_draft");

              await tx.client.query("SAVEPOINT sp_viewer_ins_ai_proposal");
              await expect(
                tx.client.query(
                  `INSERT INTO public.ai_proposals (
                     workspace_id, scope_id, owner_user_id, visibility,
                     proposal_kind, title, rationale, payload_json,
                     created_by_user_id, expires_at
                   )
                   VALUES (
                     $1::uuid, $2::uuid, $3::uuid, 'shared',
                     'propose_rule', 'Rogue', 'Viewer probe', '{}'::jsonb,
                     $4::uuid, now() + interval '1 day'
                   )`,
                  [
                    workspaceId,
                    scopeShared.scope_id,
                    scopeShared.owner_user_id,
                    viewerCId,
                  ],
                ),
              ).rejects.toMatchObject({ code: "42501" });
              await tx.client.query("ROLLBACK TO SAVEPOINT sp_viewer_ins_ai_proposal");
            },
            { pool, role: dbRole },
          );
        } finally {
          await adminPool.query(
            "DELETE FROM public.ai_proposals WHERE id = ANY($1::uuid[])",
            [[privProposalId, sharedProposalId]],
          );
          await adminPool.query(
            "DELETE FROM public.ai_drafts WHERE id = ANY($1::uuid[])",
            [[privDraftId, sharedDraftId]],
          );
          await adminPool.query(
            "DELETE FROM public.ai_settings WHERE id = $1::uuid",
            [ownerAiSettingsId],
          );
        }
      });
    });
  }
});
