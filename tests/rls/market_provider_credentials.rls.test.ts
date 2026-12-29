import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EXPORT_EXCLUDED_TABLES,
  isRedistributableMarketSource,
} from "../../apps/api/src/export.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { NON_EXPORTED_SCOPED_EMPTY_CHECK_TABLES } from "../../apps/api/src/restore.js";
import type { Ctx, Id } from "../../packages/core/src/types.js";
import {
  compareSameDayMarketQuotes,
  reconstructDailyNetWorth,
} from "../../packages/core/src/wealth/netWorth.js";
import { reconstructOkiDays } from "../../packages/core/src/wealth/okiDays.js";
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

interface ScopeMeta {
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: "private" | "shared";
}

async function ensureActiveScopeKey(
  adminPool: TestPgPool,
  workspaceId: Id,
  scope: ScopeMeta,
): Promise<Id> {
  const inserted = await adminPool.query<{ id: Id }>(
    `INSERT INTO public.key_versions (
       workspace_id, scope_id, owner_user_id, visibility,
       dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, status
     )
     SELECT $1::uuid, $2::uuid, $3::uuid, $4::text, 1, 1, $5::bytea, $6::bytea, $7::bytea, 'active'
     WHERE NOT EXISTS (
       SELECT 1 FROM public.key_versions
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND status = 'active'
     )
     RETURNING id`,
    [
      workspaceId,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      crypto.randomBytes(32),
      crypto.randomBytes(12),
      crypto.randomBytes(16),
    ],
  );
  if (inserted.rows[0]) {
    return inserted.rows[0].id;
  }
  const existing = await adminPool.query<{ id: Id }>(
    `SELECT id FROM public.key_versions
     WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND status = 'active'
     LIMIT 1`,
    [workspaceId, scope.scope_id],
  );
  return existing.rows[0]!.id;
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

describe("Wave 5 Task 1 · FORCE RLS for public.market_provider_credentials, SECURITY DEFINER helpers, export/restore guards & same-day quote precedence", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;

  let wsAId: Id;
  let wsBId: Id;
  let ownerAId: Id;
  let memberBId: Id;
  let viewerCId: Id;
  let ownerDId: Id;

  let ctxOwnerA: Ctx;
  let ctxMemberB: Ctx;
  let ctxViewerC: Ctx;
  let ctxOwnerD: Ctx;

  let wsASharedScope: ScopeMeta;
  let wsAMemberBPrivScope: ScopeMeta;

  let wsASharedKeyId: Id;
  let wsAMemberBPrivKeyId: Id;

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
      `mktcred-a-${suffix}@tresorium.test`,
    );
    memberBId = await insertAuthUser(
      authPool,
      "Member B",
      `mktcred-b-${suffix}@tresorium.test`,
    );
    viewerCId = await insertAuthUser(
      authPool,
      "Viewer C",
      `mktcred-c-${suffix}@tresorium.test`,
    );
    ownerDId = await insertAuthUser(
      authPool,
      "Owner D",
      `mktcred-d-${suffix}@tresorium.test`,
    );

    const hhA = await createHouseholdWorkspace(
      ownerAId,
      {
        name: "Market Creds Workspace A",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsAId = hhA.workspace.id;
    ctxOwnerA = hhA.ctx;

    const invB = await invite(
      ctxOwnerA,
      `mktcred-b-${suffix}@tresorium.test`,
      "member",
      { pool: appPool, auditDb: auditPool },
    );
    const accB = await acceptInvite(memberBId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxMemberB = {
      workspace_id: accB.workspaceId,
      user_id: memberBId,
      role: accB.role,
    };

    const invC = await invite(
      ctxOwnerA,
      `mktcred-c-${suffix}@tresorium.test`,
      "viewer",
      { pool: appPool, auditDb: auditPool },
    );
    const accC = await acceptInvite(viewerCId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxViewerC = {
      workspace_id: accC.workspaceId,
      user_id: viewerCId,
      role: accC.role,
    };

    const hhB = await createHouseholdWorkspace(
      ownerDId,
      {
        name: "Market Creds Workspace B",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsBId = hhB.workspace.id;
    ctxOwnerD = hhB.ctx;

    const scopesARes = await adminPool.query<ScopeMeta>(
      `SELECT id AS scope_id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid`,
      [wsAId],
    );
    wsASharedScope = scopesARes.rows.find((s) => s.visibility === "shared")!;
    wsAMemberBPrivScope = scopesARes.rows.find(
      (s) => s.visibility === "private" && s.owner_user_id === memberBId,
    )!;

    wsASharedKeyId = await ensureActiveScopeKey(
      adminPool,
      wsAId,
      wsASharedScope,
    );
    wsAMemberBPrivKeyId = await ensureActiveScopeKey(
      adminPool,
      wsAId,
      wsAMemberBPrivScope,
    );
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  });

  it("enables ENABLE + FORCE ROW LEVEL SECURITY on public.market_provider_credentials", async () => {
    const res = await adminPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_catalog.pg_class AS c
       JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = 'market_provider_credentials'`,
    );
    expect(res.rows).toEqual([
      {
        relname: "market_provider_credentials",
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ]);
  });

  for (const dbRole of ["tresorium_app", "tresorium_worker"] as const satisfies readonly ScopeDbRole[]) {
    it(`enforces owner-only CRUD, immutability, forged configured_by_user_id rejection, member read-only, viewer isolation, status summary, and cross-workspace isolation under ${dbRole}`, async () => {
      const pool = dbRole === "tresorium_app" ? appPool : workerPool;
      const credId = crypto.randomUUID();
      const fingerprint1 = sha256Hex(`td-secret-1-${dbRole}`);
      const fingerprint2 = sha256Hex(`td-secret-2-${dbRole}`);
      const ciphertext1 = Buffer.from(`sealed-td-secret-1-${dbRole}`);
      const ciphertext2 = Buffer.from(`sealed-td-secret-2-${dbRole}`);
      const testedAt = new Date("2026-12-24T12:00:00.000Z");

      try {
        // 1. Owner A can INSERT, SELECT, UPDATE a twelvedata row;
        //    provider-tier mismatch fails (23514); immutability trigger rejects provider change (22023);
        //    forged configured_by_user_id is rejected on INSERT and UPDATE (42501).
        await withScope(
          ctxOwnerA,
          async (tx) => {
            // Provider-tier compatibility CHECK: coingecko rejects 'free', twelvedata rejects 'demo'
            await tx.client.query("SAVEPOINT sp_bad_tier_cg");
            await expect(
              tx.client.query(
                `INSERT INTO public.market_provider_credentials (
                   workspace_id, scope_id, owner_user_id, visibility,
                   provider, provider_tier, key_hint, key_fingerprint,
                   secret_key_id, secret_dek_version, secret_nonce, secret_tag, secret_ciphertext,
                   configured_by_user_id
                 ) VALUES (
                   $1::uuid, $2::uuid, $3::uuid, 'shared',
                   'coingecko', 'free', 'cg…1234', $4::text,
                   $5::uuid, 1, $6::bytea, $7::bytea, $8::bytea,
                   $9::uuid
                 )`,
                [
                  wsAId,
                  wsASharedScope.scope_id,
                  wsASharedScope.owner_user_id,
                  sha256Hex("cg-bad-tier"),
                  wsASharedKeyId,
                  crypto.randomBytes(12),
                  crypto.randomBytes(16),
                  Buffer.from("sealed-bad"),
                  ownerAId,
                ],
              ),
            ).rejects.toMatchObject({ code: "23514" });
            await tx.client.query("ROLLBACK TO SAVEPOINT sp_bad_tier_cg");

            await tx.client.query("SAVEPOINT sp_bad_tier_td");
            await expect(
              tx.client.query(
                `INSERT INTO public.market_provider_credentials (
                   workspace_id, scope_id, owner_user_id, visibility,
                   provider, provider_tier, key_hint, key_fingerprint,
                   secret_key_id, secret_dek_version, secret_nonce, secret_tag, secret_ciphertext,
                   configured_by_user_id
                 ) VALUES (
                   $1::uuid, $2::uuid, $3::uuid, 'shared',
                   'twelvedata', 'demo', 'td…1234', $4::text,
                   $5::uuid, 1, $6::bytea, $7::bytea, $8::bytea,
                   $9::uuid
                 )`,
                [
                  wsAId,
                  wsASharedScope.scope_id,
                  wsASharedScope.owner_user_id,
                  sha256Hex("td-bad-tier"),
                  wsASharedKeyId,
                  crypto.randomBytes(12),
                  crypto.randomBytes(16),
                  Buffer.from("sealed-bad"),
                  ownerAId,
                ],
              ),
            ).rejects.toMatchObject({ code: "23514" });
            await tx.client.query("ROLLBACK TO SAVEPOINT sp_bad_tier_td");

            // Forged configured_by_user_id != ctx_user_id rejected on INSERT WITH CHECK (42501)
            await tx.client.query("SAVEPOINT sp_forged_insert");
            await expect(
              tx.client.query(
                `INSERT INTO public.market_provider_credentials (
                   workspace_id, scope_id, owner_user_id, visibility,
                   provider, provider_tier, key_hint, key_fingerprint,
                   secret_key_id, secret_dek_version, secret_nonce, secret_tag, secret_ciphertext,
                   configured_by_user_id
                 ) VALUES (
                   $1::uuid, $2::uuid, $3::uuid, 'shared',
                   'twelvedata', 'free', 'td…9999', $4::text,
                   $5::uuid, 1, $6::bytea, $7::bytea, $8::bytea,
                   $9::uuid
                 )`,
                [
                  wsAId,
                  wsASharedScope.scope_id,
                  wsASharedScope.owner_user_id,
                  fingerprint1,
                  wsASharedKeyId,
                  crypto.randomBytes(12),
                  crypto.randomBytes(16),
                  ciphertext1,
                  memberBId,
                ],
              ),
            ).rejects.toMatchObject({ code: "42501" });
            await tx.client.query("ROLLBACK TO SAVEPOINT sp_forged_insert");

            // Valid owner INSERT succeeds
            await tx.client.query(
              `INSERT INTO public.market_provider_credentials (
                 id, workspace_id, scope_id, owner_user_id, visibility,
                 provider, provider_tier, key_hint, key_fingerprint,
                 secret_key_id, secret_dek_version, secret_nonce, secret_tag, secret_ciphertext,
                 configured_by_user_id, last_tested_at, last_test_ok
               ) VALUES (
                 $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
                 'twelvedata', 'free', 'td…1111', $5::text,
                 $6::uuid, 1, $7::bytea, $8::bytea, $9::bytea,
                 $10::uuid, $11::timestamptz, true
               )`,
              [
                credId,
                wsAId,
                wsASharedScope.scope_id,
                wsASharedScope.owner_user_id,
                fingerprint1,
                wsASharedKeyId,
                crypto.randomBytes(12),
                crypto.randomBytes(16),
                ciphertext1,
                ownerAId,
                testedAt,
              ],
            );

            // Owner SELECT sees the row
            const selOwner = await tx.client.query<{
              id: string;
              provider: string;
              provider_tier: string;
              key_hint: string;
            }>(
              `SELECT id, provider, provider_tier, key_hint
               FROM public.market_provider_credentials
               WHERE id = $1::uuid`,
              [credId],
            );
            expect(selOwner.rows).toEqual([
              {
                id: credId,
                provider: "twelvedata",
                provider_tier: "free",
                key_hint: "td…1111",
              },
            ]);

            // Immutability trigger rejects UPDATE SET provider = 'coingecko' (22023)
            await tx.client.query("SAVEPOINT sp_immutable_provider");
            await expect(
              tx.client.query(
                `UPDATE public.market_provider_credentials
                 SET provider = 'coingecko', provider_tier = 'pro'
                 WHERE id = $1::uuid`,
                [credId],
              ),
            ).rejects.toMatchObject({ code: "22023" });
            await tx.client.query("ROLLBACK TO SAVEPOINT sp_immutable_provider");

            // Forged configured_by_user_id != ctx_user_id rejected on UPDATE WITH CHECK (42501)
            await tx.client.query("SAVEPOINT sp_forged_update");
            await expect(
              tx.client.query(
                `UPDATE public.market_provider_credentials
                 SET configured_by_user_id = $1::uuid
                 WHERE id = $2::uuid`,
                [memberBId, credId],
              ),
            ).rejects.toMatchObject({ code: "42501" });
            await tx.client.query("ROLLBACK TO SAVEPOINT sp_forged_update");

            // Valid owner UPDATE succeeds
            const updOwner = await tx.client.query<{
              provider_tier: string;
              key_hint: string;
            }>(
              `UPDATE public.market_provider_credentials
               SET provider_tier = 'paid',
                   key_hint = 'td…2222',
                   key_fingerprint = $1::text,
                   secret_ciphertext = $2::bytea,
                   updated_at = now(),
                   revision = revision + 1
               WHERE id = $3::uuid
               RETURNING provider_tier, key_hint`,
              [fingerprint2, ciphertext2, credId],
            );
            expect(updOwner.rows).toEqual([
              { provider_tier: "paid", key_hint: "td…2222" },
            ]);
          },
          { pool, role: dbRole },
        );

        // 2. Member B can SELECT the shared row, fails with 42501 on INSERT,
        //    and gets rowCount === 0 (row completely unchanged) on UPDATE and DELETE.
        await withScope(
          ctxMemberB,
          async (tx) => {
            const selMember = await tx.client.query<{ id: string; key_hint: string }>(
              `SELECT id, key_hint
               FROM public.market_provider_credentials
               WHERE id = $1::uuid`,
              [credId],
            );
            expect(selMember.rows).toEqual([{ id: credId, key_hint: "td…2222" }]);

            await tx.client.query("SAVEPOINT sp_member_insert");
            await expect(
              tx.client.query(
                `INSERT INTO public.market_provider_credentials (
                   workspace_id, scope_id, owner_user_id, visibility,
                   provider, provider_tier, key_hint, key_fingerprint,
                   secret_key_id, secret_dek_version, secret_nonce, secret_tag, secret_ciphertext,
                   configured_by_user_id
                 ) VALUES (
                   $1::uuid, $2::uuid, $3::uuid, 'shared',
                   'coingecko', 'demo', 'cg…1234', $4::text,
                   $5::uuid, 1, $6::bytea, $7::bytea, $8::bytea,
                   $9::uuid
                 )`,
                [
                  wsAId,
                  wsASharedScope.scope_id,
                  wsASharedScope.owner_user_id,
                  sha256Hex("cg-member-attempt"),
                  wsASharedKeyId,
                  crypto.randomBytes(12),
                  crypto.randomBytes(16),
                  Buffer.from("sealed-member-attempt"),
                  memberBId,
                ],
              ),
            ).rejects.toMatchObject({ code: "42501" });
            await tx.client.query("ROLLBACK TO SAVEPOINT sp_member_insert");

            const updMember = await tx.client.query(
              `UPDATE public.market_provider_credentials
               SET key_hint = 'hijacked', provider_tier = 'pro'
               WHERE id = $1::uuid`,
              [credId],
            );
            expect(updMember.rowCount).toBe(0);

            const delMember = await tx.client.query(
              `DELETE FROM public.market_provider_credentials WHERE id = $1::uuid`,
              [credId],
            );
            expect(delMember.rowCount).toBe(0);
          },
          { pool, role: dbRole },
        );

        // 3. Viewer C sees 0 rows on direct SQL SELECT, fails 42501 on INSERT,
        //    gets rowCount === 0 on UPDATE/DELETE, while get_market_provider_status_summary()
        //    returns non-secret metadata with ZERO secret columns.
        await withScope(
          ctxViewerC,
          async (tx) => {
            const selViewer = await tx.client.query(
              `SELECT id FROM public.market_provider_credentials`,
            );
            expect(selViewer.rows).toHaveLength(0);

            await tx.client.query("SAVEPOINT sp_viewer_insert");
            await expect(
              tx.client.query(
                `INSERT INTO public.market_provider_credentials (
                   workspace_id, scope_id, owner_user_id, visibility,
                   provider, provider_tier, key_hint, key_fingerprint,
                   secret_key_id, secret_dek_version, secret_nonce, secret_tag, secret_ciphertext,
                   configured_by_user_id
                 ) VALUES (
                   $1::uuid, $2::uuid, $3::uuid, 'shared',
                   'metalpriceapi', 'free', 'mp…1234', $4::text,
                   $5::uuid, 1, $6::bytea, $7::bytea, $8::bytea,
                   $9::uuid
                 )`,
                [
                  wsAId,
                  wsASharedScope.scope_id,
                  wsASharedScope.owner_user_id,
                  sha256Hex("mp-viewer-attempt"),
                  wsASharedKeyId,
                  crypto.randomBytes(12),
                  crypto.randomBytes(16),
                  Buffer.from("sealed-viewer-attempt"),
                  viewerCId,
                ],
              ),
            ).rejects.toMatchObject({ code: "42501" });
            await tx.client.query("ROLLBACK TO SAVEPOINT sp_viewer_insert");

            const updViewer = await tx.client.query(
              `UPDATE public.market_provider_credentials
               SET key_hint = 'viewer-hijack'
               WHERE id = $1::uuid`,
              [credId],
            );
            expect(updViewer.rowCount).toBe(0);

            const delViewer = await tx.client.query(
              `DELETE FROM public.market_provider_credentials WHERE id = $1::uuid`,
              [credId],
            );
            expect(delViewer.rowCount).toBe(0);

            const summary = await tx.client.query<Record<string, unknown>>(
              `SELECT * FROM app_rls.get_market_provider_status_summary()`,
            );
            expect(summary.rows).toHaveLength(1);
            const row = summary.rows[0]!;
            expect(Object.keys(row).sort()).toEqual([
              "key_hint",
              "last_test_ok",
              "last_tested_at",
              "provider",
              "provider_tier",
            ]);
            expect(row).toEqual({
              provider: "twelvedata",
              provider_tier: "paid",
              key_hint: "td…2222",
              last_tested_at: testedAt,
              last_test_ok: true,
            });
          },
          { pool, role: dbRole },
        );

        // Verify credential row is completely unchanged after member + viewer attempts
        const intactCheck = await adminPool.query<{
          provider: string;
          provider_tier: string;
          key_hint: string;
          key_fingerprint: string;
          secret_ciphertext: Buffer;
        }>(
          `SELECT provider, provider_tier, key_hint, key_fingerprint, secret_ciphertext
           FROM public.market_provider_credentials
           WHERE id = $1::uuid`,
          [credId],
        );
        expect(intactCheck.rows).toEqual([
          {
            provider: "twelvedata",
            provider_tier: "paid",
            key_hint: "td…2222",
            key_fingerprint: fingerprint2,
            secret_ciphertext: ciphertext2,
          },
        ]);

        // 4. Workspace B owner sees 0 rows from Workspace A both directly and via status summary
        await withScope(
          ctxOwnerD,
          async (tx) => {
            const crossSel = await tx.client.query(
              `SELECT id FROM public.market_provider_credentials WHERE workspace_id = $1::uuid`,
              [wsAId],
            );
            expect(crossSel.rows).toHaveLength(0);

            const crossSummary = await tx.client.query(
              `SELECT * FROM app_rls.get_market_provider_status_summary()`,
            );
            expect(crossSummary.rows).toHaveLength(0);
          },
          { pool, role: dbRole },
        );

        // Unscoped call to get_market_provider_status_summary() fails with 42501
        await expect(
          pool.query(`SELECT * FROM app_rls.get_market_provider_status_summary()`),
        ).rejects.toMatchObject({ code: "42501" });

        // 5. Owner A can DELETE their workspace's credential row
        await withScope(
          ctxOwnerA,
          async (tx) => {
            const delOwner = await tx.client.query(
              `DELETE FROM public.market_provider_credentials WHERE id = $1::uuid`,
              [credId],
            );
            expect(delOwner.rowCount).toBe(1);
          },
          { pool, role: dbRole },
        );
      } finally {
        await adminPool.query(
          `DELETE FROM public.market_provider_credentials WHERE id = $1::uuid`,
          [credId],
        );
      }
    });
  }

  it("enforces app_rls.count_active_bank_config_dependencies() across private member connections, in-flight auth states, and running revoke_session outbox jobs (owner-only, cross-workspace isolated)", async () => {
    const activeConnId = crypto.randomUUID();
    const revokedConnId = crypto.randomUUID();
    const inFlightConsumedStateId = crypto.randomUUID();
    const activeUnconsumedStateId = crypto.randomUUID();
    const oldConsumedStateId = crypto.randomUUID();
    const expiredUnconsumedStateId = crypto.randomUUID();
    const runningRevokeJobId = crypto.randomUUID();
    const completedRevokeJobId = crypto.randomUUID();
    const unrelatedRunningJobId = crypto.randomUUID();

    try {
      // Seed Member B's private non-revoked connection + a revoked connection (must not count)
      await adminPool.query(
        `INSERT INTO public.bank_connections (
           id, workspace_id, scope_id, owner_user_id, visibility, connected_by_user_id,
           provider, aspsp_name, aspsp_country, psu_type, status, valid_until,
           session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $4::uuid,
           'enable_banking', 'mBank', 'PL', 'personal', 'active', now() + interval '90 days',
           $5::uuid, 1, $6::bytea, $7::bytea, $8::bytea
         )`,
        [
          activeConnId,
          wsAId,
          wsAMemberBPrivScope.scope_id,
          wsAMemberBPrivScope.owner_user_id,
          wsAMemberBPrivKeyId,
          crypto.randomBytes(12),
          crypto.randomBytes(16),
          Buffer.from("member-b-private-session"),
        ],
      );

      await adminPool.query(
        `INSERT INTO public.bank_connections (
           id, workspace_id, scope_id, owner_user_id, visibility, connected_by_user_id,
           provider, aspsp_name, aspsp_country, psu_type, status, valid_until,
           revoked_at
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', $4::uuid,
           'enable_banking', 'mBank', 'PL', 'personal', 'revoked', now() + interval '90 days',
           now() - interval '1 hour'
         )`,
        [
          revokedConnId,
          wsAId,
          wsAMemberBPrivScope.scope_id,
          wsAMemberBPrivScope.owner_user_id,
        ],
      );

      // Seed Member B's bank_auth_states:
      // 1) Recently consumed (in-flight within 5 min) -> COUNTS
      // 2) Unconsumed and unexpired -> COUNTS
      // 3) Consumed >5 min ago -> DOES NOT COUNT
      // 4) Unconsumed and expired -> DOES NOT COUNT
      await adminPool.query(
        `INSERT INTO public.bank_auth_states (
           id, workspace_id, scope_id, owner_user_id, visibility, user_id,
           provider, state_hash, aspsp_name, aspsp_country, psu_type,
           redirect_url, valid_until, created_at, expires_at, consumed_at
         ) VALUES
         (
           $1::uuid, $5::uuid, $6::uuid, $7::uuid, 'private', $7::uuid,
           'enable_banking', $8::text, 'mBank', 'PL', 'personal',
           'https://app.example.test/api/v1/banks/callback',
           now() + interval '90 days', now() - interval '2 minutes', now() + interval '5 minutes', now() - interval '1 minute'
         ),
         (
           $2::uuid, $5::uuid, $6::uuid, $7::uuid, 'private', $7::uuid,
           'enable_banking', $9::text, 'ING', 'PL', 'personal',
           'https://app.example.test/api/v1/banks/callback',
           now() + interval '90 days', now() - interval '1 minute', now() + interval '8 minutes', NULL
         ),
         (
           $3::uuid, $5::uuid, $6::uuid, $7::uuid, 'private', $7::uuid,
           'enable_banking', $10::text, 'PKO', 'PL', 'personal',
           'https://app.example.test/api/v1/banks/callback',
           now() + interval '90 days', now() - interval '12 minutes', now() - interval '3 minutes', now() - interval '6 minutes'
         ),
         (
           $4::uuid, $5::uuid, $6::uuid, $7::uuid, 'private', $7::uuid,
           'enable_banking', $11::text, 'Santander', 'PL', 'personal',
           'https://app.example.test/api/v1/banks/callback',
           now() + interval '90 days', now() - interval '12 minutes', now() - interval '2 minutes', NULL
         )`,
        [
          inFlightConsumedStateId,
          activeUnconsumedStateId,
          oldConsumedStateId,
          expiredUnconsumedStateId,
          wsAId,
          wsAMemberBPrivScope.scope_id,
          wsAMemberBPrivScope.owner_user_id,
          sha256Hex("state-inflight-consumed"),
          sha256Hex("state-active-unconsumed"),
          sha256Hex("state-old-consumed"),
          sha256Hex("state-expired-unconsumed"),
        ],
      );

      // Seed Member B's private job_outbox rows:
      // 1) kind = 'banks.revoke_session', status = 'running' -> COUNTS
      // 2) kind = 'banks.revoke_session', status = 'completed' -> DOES NOT COUNT
      // 3) kind = 'banks.sync_connection', status = 'running' -> DOES NOT COUNT
      await adminPool.query(
        `INSERT INTO public.job_outbox (
           id, workspace_id, scope_id, owner_user_id, visibility,
           actor_user_id, actor_role, actor_epoch,
           kind, module_key, resource_id, effect_window, dedupe_key, status
         ) VALUES
         (
           $1::uuid, $4::uuid, $5::uuid, $6::uuid, 'private',
           $6::uuid, 'member', 1,
           'banks.revoke_session', NULL, $7::uuid, 'revoke:1', 'banks.revoke_session:1', 'running'
         ),
         (
           $2::uuid, $4::uuid, $5::uuid, $6::uuid, 'private',
           $6::uuid, 'member', 1,
           'banks.revoke_session', NULL, $7::uuid, 'revoke:2', 'banks.revoke_session:2', 'completed'
         ),
         (
           $3::uuid, $4::uuid, $5::uuid, $6::uuid, 'private',
           $6::uuid, 'member', 1,
           'banks.sync_connection', NULL, $7::uuid, 'sync:1', 'banks.sync_connection:1', 'running'
         )`,
        [
          runningRevokeJobId,
          completedRevokeJobId,
          unrelatedRunningJobId,
          wsAId,
          wsAMemberBPrivScope.scope_id,
          wsAMemberBPrivScope.owner_user_id,
          activeConnId,
        ],
      );

      // Expected count for Workspace A owner:
      // 1 active connection + 2 active/in-flight auth states + 1 running revoke_session job = 4
      for (const dbRole of ["tresorium_app", "tresorium_worker"] as const satisfies readonly ScopeDbRole[]) {
        const pool = dbRole === "tresorium_app" ? appPool : workerPool;

        // Owner A cannot see Member B's private bank_connections directly via RLS,
        // yet count_active_bank_config_dependencies() accurately counts all 4 workspace dependencies!
        await withScope(
          ctxOwnerA,
          async (tx) => {
            const directConns = await tx.client.query(
              `SELECT id FROM public.bank_connections`,
            );
            expect(directConns.rows).toHaveLength(0);

            const countRes = await tx.client.query<{ cnt: number }>(
              `SELECT app_rls.count_active_bank_config_dependencies() AS cnt`,
            );
            expect(countRes.rows[0]?.cnt).toBe(4);
          },
          { pool, role: dbRole },
        );

        // Member B is rejected with 42501
        await expect(
          withScope(
            ctxMemberB,
            async (tx) => {
              await tx.client.query(
                `SELECT app_rls.count_active_bank_config_dependencies()`,
              );
            },
            { pool, role: dbRole },
          ),
        ).rejects.toMatchObject({ code: "42501" });

        // Viewer C is rejected with 42501
        await expect(
          withScope(
            ctxViewerC,
            async (tx) => {
              await tx.client.query(
                `SELECT app_rls.count_active_bank_config_dependencies()`,
              );
            },
            { pool, role: dbRole },
          ),
        ).rejects.toMatchObject({ code: "42501" });

        // Unscoped call is rejected with 42501
        await expect(
          pool.query(`SELECT app_rls.count_active_bank_config_dependencies()`),
        ).rejects.toMatchObject({ code: "42501" });

        // Workspace B owner sees 0 dependencies
        await withScope(
          ctxOwnerD,
          async (tx) => {
            const countRes = await tx.client.query<{ cnt: number }>(
              `SELECT app_rls.count_active_bank_config_dependencies() AS cnt`,
            );
            expect(countRes.rows[0]?.cnt).toBe(0);
          },
          { pool, role: dbRole },
        );
      }
    } finally {
      await adminPool.query(
        `DELETE FROM public.job_outbox WHERE id = ANY($1::uuid[])`,
        [[runningRevokeJobId, completedRevokeJobId, unrelatedRunningJobId]],
      );
      await adminPool.query(
        `DELETE FROM public.bank_auth_states WHERE id = ANY($1::uuid[])`,
        [
          [
            inFlightConsumedStateId,
            activeUnconsumedStateId,
            oldConsumedStateId,
            expiredUnconsumedStateId,
          ],
        ],
      );
      await adminPool.query(
        `DELETE FROM public.bank_connections WHERE id = ANY($1::uuid[])`,
        [[activeConnId, revokedConnId]],
      );
    }
  });

  it("revokes all privileges on public.market_provider_credentials and SECURITY DEFINER helpers from tresorium_bootstrap, tresorium_auth, and tresorium_audit", async () => {
    for (const [roleName, pool] of [
      ["tresorium_bootstrap", bootstrapPool],
      ["tresorium_auth", authPool],
      ["tresorium_audit", auditPool],
    ] as const) {
      const tablePrivs = await adminPool.query<{ priv: string }>(
        `SELECT p.priv
         FROM (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) AS p(priv)
         WHERE pg_catalog.has_table_privilege($1::text, 'public.market_provider_credentials', p.priv)`,
        [roleName],
      );
      expect(tablePrivs.rows, `${roleName} table privileges`).toEqual([]);

      const fnPrivs = await adminPool.query<{ fn: string }>(
        `SELECT f.fn
         FROM (VALUES
           ('app_rls.get_market_provider_status_summary()'),
           ('app_rls.count_active_bank_config_dependencies()')
         ) AS f(fn)
         WHERE pg_catalog.has_function_privilege($1::text, f.fn, 'EXECUTE')`,
        [roleName],
      );
      expect(fnPrivs.rows, `${roleName} function EXECUTE privileges`).toEqual([]);

      await expect(
        pool.query(`SELECT 1 FROM public.market_provider_credentials LIMIT 1`),
      ).rejects.toMatchObject({ code: "42501" });

      await expect(
        pool.query(`SELECT * FROM app_rls.get_market_provider_status_summary()`),
      ).rejects.toMatchObject({ code: "42501" });

      await expect(
        pool.query(`SELECT app_rls.count_active_bank_config_dependencies()`),
      ).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("registers market_provider_credentials in EXPORT_EXCLUDED_TABLES & NON_EXPORTED_SCOPED_EMPTY_CHECK_TABLES and marks manual:entry as redistributable", () => {
    expect(EXPORT_EXCLUDED_TABLES["public.market_provider_credentials"]).toBeTruthy();
    expect(NON_EXPORTED_SCOPED_EMPTY_CHECK_TABLES).toContain(
      "market_provider_credentials",
    );
    expect(isRedistributableMarketSource("manual:entry")).toBe(true);
  });

  it("enforces deterministic same-day quote precedence in compareSameDayMarketQuotes, netWorth, and okiDays", () => {
    // 1. manual:entry (revision = 1) beats twelvedata (revision = 3) on the same effectiveDay
    const manualRev1 = {
      source: "manual:entry",
      revision: 1,
      quotedAt: "2026-03-10T10:00:00.000Z",
    };
    const twelvedataRev3 = {
      source: "twelvedata",
      revision: 3,
      quotedAt: "2026-03-10T22:00:00.000Z",
    };
    expect(compareSameDayMarketQuotes(manualRev1, twelvedataRev3)).toBeGreaterThan(0);
    expect(compareSameDayMarketQuotes(twelvedataRev3, manualRev1)).toBeLessThan(0);

    // 2. Same source: manual:entry (revision = 2) beats manual:entry (revision = 1)
    const manualRev2 = {
      source: "manual:entry",
      revision: 2,
      quotedAt: "2026-03-10T09:00:00.000Z",
    };
    expect(compareSameDayMarketQuotes(manualRev2, manualRev1)).toBeGreaterThan(0);
    expect(compareSameDayMarketQuotes(manualRev1, manualRev2)).toBeLessThan(0);

    // 3. Same source & same revision: newer quotedAt wins
    const manualRev2Later = {
      source: "manual:entry",
      revision: 2,
      quotedAt: "2026-03-10T18:00:00.000Z",
    };
    expect(
      compareSameDayMarketQuotes(manualRev2Later, manualRev2),
    ).toBeGreaterThan(0);

    // 4. manual:entry beats manual_csv on the same effectiveDay
    const manualCsvRev5 = {
      source: "manual_csv",
      revision: 5,
      quotedAt: "2026-03-10T23:00:00.000Z",
    };
    expect(compareSameDayMarketQuotes(manualRev1, manualCsvRev5)).toBeGreaterThan(0);
    expect(compareSameDayMarketQuotes(manualCsvRev5, manualRev1)).toBeLessThan(0);

    // 5. manual_csv beats automated providers on the same effectiveDay
    expect(
      compareSameDayMarketQuotes(manualCsvRev5, twelvedataRev3),
    ).toBeGreaterThan(0);

    // 6. Automated vs automated: newer quotedAt wins, then higher revision
    const coingeckoLater = {
      source: "coingecko",
      revision: 1,
      quotedAt: "2026-03-10T23:00:00.000Z",
    };
    expect(
      compareSameDayMarketQuotes(coingeckoLater, twelvedataRev3),
    ).toBeGreaterThan(0);
    const coingeckoSameTimeHigherRev = {
      source: "coingecko",
      revision: 4,
      quotedAt: "2026-03-10T22:00:00.000Z",
    };
    expect(
      compareSameDayMarketQuotes(coingeckoSameTimeHigherRev, twelvedataRev3),
    ).toBeGreaterThan(0);

    // 7. End-to-end verification in reconstructDailyNetWorth & reconstructOkiDays:
    //    manual:entry (revision = 1, price = 150 PLN) beats twelvedata (revision = 3, price = 100 PLN)
    //    regardless of input order!
    const instId = crypto.randomUUID();
    const portfolioId = crypto.randomUUID();
    const okiAccountId = crypto.randomUUID();
    const taxpayerId = crypto.randomUUID();
    const quotesAutoThenManual = [
      {
        instrument: "equity:XWAR:PKO",
        currency: "PLN" as const,
        effectiveDay: "2026-03-10",
        value: { n: 100n, d: 1n },
        basis: "raw" as const,
        mic: "XWAR",
        quotedAt: "2026-03-10T22:00:00.000Z",
        revision: 3,
        source: "twelvedata",
      },
      {
        instrument: "equity:XWAR:PKO",
        currency: "PLN" as const,
        effectiveDay: "2026-03-10",
        value: { n: 150n, d: 1n },
        basis: "raw" as const,
        mic: "XWAR",
        quotedAt: "2026-03-10T10:00:00.000Z",
        revision: 1,
        source: "manual:entry",
      },
    ];
    const quotesManualThenAuto = [...quotesAutoThenManual].reverse();

    for (const quotes of [quotesAutoThenManual, quotesManualThenAuto]) {
      const wealthDays = reconstructDailyNetWorth({
        baseCurrency: "PLN",
        from: "2026-03-10",
        to: "2026-03-10",
        instruments: [
          {
            id: instId,
            kind: "equity",
            symbol: "PKO",
            currency: "PLN",
            mic: "XWAR",
            scale: 0,
          },
        ],
        brokerTrades: [
          {
            id: crypto.randomUUID(),
            portfolioId,
            instrumentId: instId,
            kind: "buy",
            occurredAt: "2026-03-10T09:00:00.000Z",
            quantity: { atoms: 2n, scale: 0 },
          },
        ],
        quotes,
        fxQuotes: [],
      });
      // 2 shares * 150 PLN = 300.00 PLN = 30_000 grosze
      expect(wealthDays[0]?.broker).toBe(30_000n);

      const oki = reconstructOkiDays({
        from: "2026-03-10",
        to: "2026-03-10",
        accounts: [
          {
            okiAccountId,
            portfolioId,
            taxpayerId,
            opened: "2026-01-01",
            closed: null,
            fundException: false,
            settlementAccountId: null,
          },
        ],
        classifications: [
          {
            okiAccountId,
            instrumentId: instId,
            bondPositionId: null,
            cashKind: null,
            evidence: [
              {
                article: "art. 26 ust. 1",
                valid: { from: "2026-01-01", to: "2027-01-01" },
                source: "manual",
                confirmed: true,
                group: "investment",
              },
            ],
          },
        ],
        instruments: [
          {
            id: instId,
            kind: "equity",
            symbol: "PKO",
            currency: "PLN",
            mic: "XWAR",
            scale: 0,
          },
        ],
        brokerTrades: [
          {
            id: crypto.randomUUID(),
            portfolioId,
            instrumentId: instId,
            kind: "buy",
            occurredAt: "2026-03-10T09:00:00.000Z",
            quantity: { atoms: 2n, scale: 0 },
          },
        ],
        quotes,
        taxFxQuotes: [],
      });
      const investmentDay = oki.days.find((d) => d.group === "investment");
      expect(investmentDay?.minor).toBe(30_000n);
    }
  });
});
