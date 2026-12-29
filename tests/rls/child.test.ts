import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ForbiddenError, isRole, ROLES } from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

/**
 * Future child-surface contract (TEST-ONLY in M3v2 — NOT activated in production).
 *
 * The `child` role gate is CLOSED in Tresorium M3v2 (see docs/child-access-gate.md).
 * These exports define the minimum allowlisted fields a future child-access proposal
 * must restrict itself to once a dedicated design/RLS/privacy gate is approved.
 */
export const CHILD_SURFACES = [
  "balance",
  "jars",
  "goals",
  "history",
  "propose",
] as const;

export type ChildSurface = (typeof CHILD_SURFACES)[number];

const ALLOWED_CHILD_FIELDS: Readonly<Record<ChildSurface, readonly string[]>> =
  Object.freeze({
    balance: Object.freeze(["programId", "alias", "currency", "balanceMinor"]),
    jars: Object.freeze(["jarId", "name", "bps", "balanceMinor", "sortOrder"]),
    goals: Object.freeze(["jarId", "name", "goalMinor", "balanceMinor", "currency"]),
    history: Object.freeze([
      "entryId",
      "jarId",
      "entryKind",
      "occurredOn",
      "minor",
      "title",
      "state",
    ]),
    propose: Object.freeze(["jarId", "amountMinor", "title", "occurredOn"]),
  });

export function allowedChildFields(surface: ChildSurface): readonly string[] {
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_CHILD_FIELDS, surface)) {
    throw new RangeError(`Unknown child surface: ${String(surface)}`);
  }
  return ALLOWED_CHILD_FIELDS[surface];
}

async function insertAuthUser(
  authPool: TestPgPool,
  name: string,
  email: string,
): Promise<string> {
  const id = crypto.randomUUID();
  await authPool.query(
    `INSERT INTO auth."user" (id, name, email, "emailVerified")
     VALUES ($1::uuid, $2::text, $3::text, true)`,
    [id, name, email.toLowerCase()],
  );
  return id;
}

describe("M3v2-54 · Child role gate & negative RLS isolation matrix (002/011/057)", () => {
  let db: TestDatabase;
  let dbUrl: string;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;

  let hhWsId: string;
  let hhSharedScopeId: string;
  let ownerAId: string;
  let ownerAPrivScopeId: string;
  let unassignedOwnerBId: string;
  let unassignedMemberCId: string;
  let revokedGuardianDId: string;
  let revokedMemberEId: string;

  let independentWsId: string;
  let independentOwnerId: string;
  let independentPrivScopeId: string;

  let programAId: string;
  let jarAId: string;
  let siblingProgramBId: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    dbUrl = await db.createFreshDatabase();
    const { appliedVersions } = await migrate({ connectionString: dbUrl });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());

    adminPool = db.createPool(dbUrl);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"], dbUrl),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );

    ownerAId = await insertAuthUser(authPool, "Owner A", "child-rls-ownera@test.local");
    unassignedOwnerBId = await insertAuthUser(
      authPool,
      "Unassigned Owner B",
      "child-rls-ownerb@test.local",
    );
    unassignedMemberCId = await insertAuthUser(
      authPool,
      "Unassigned Member C",
      "child-rls-memberc@test.local",
    );
    revokedGuardianDId = await insertAuthUser(
      authPool,
      "Revoked Guardian D",
      "child-rls-guardiand@test.local",
    );
    revokedMemberEId = await insertAuthUser(
      authPool,
      "Revoked Member E",
      "child-rls-revokede@test.local",
    );
    independentOwnerId = await insertAuthUser(
      authPool,
      "Independent Child Adult",
      "child-rls-independent@test.local",
    );

    // Provision Owner A's personal workspace and household workspace via bootstrap
    await bootstrapPool.query(
      `SELECT workspace_id FROM app_bootstrap.provision_personal_workspace($1::uuid, 'PLN', 'Europe/Warsaw', 'PL')`,
      [ownerAId],
    );
    const hhRes = await bootstrapPool.query<{ workspace_id: string }>(
      `SELECT workspace_id FROM app_bootstrap.create_household_workspace($1::uuid, 'Child Gate RLS HH', 'PLN', 'Europe/Warsaw', 'PL')`,
      [ownerAId],
    );
    hhWsId = hhRes.rows[0]!.workspace_id;

    // Provision independent personal workspace for another user (§14.3: guardian has 0 access)
    const indRes = await bootstrapPool.query<{ workspace_id: string }>(
      `SELECT workspace_id FROM app_bootstrap.provision_personal_workspace($1::uuid, 'PLN', 'Europe/Warsaw', 'PL')`,
      [independentOwnerId],
    );
    independentWsId = indRes.rows[0]!.workspace_id;

    const indScopeRes = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.scopes
       WHERE workspace_id = $1::uuid AND owner_user_id = $2::uuid AND visibility = 'private'`,
      [independentWsId, independentOwnerId],
    );
    independentPrivScopeId = indScopeRes.rows[0]!.id;

    const hhScopesRes = await adminPool.query<{
      id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, owner_user_id, visibility FROM public.scopes WHERE workspace_id = $1::uuid`,
      [hhWsId],
    );
    hhSharedScopeId = hhScopesRes.rows.find((r) => r.visibility === "shared")!.id;
    ownerAPrivScopeId = hhScopesRes.rows.find(
      (r) => r.visibility === "private" && r.owner_user_id === ownerAId,
    )!.id;

    // Add household memberships
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES
         ($1::uuid, $2::uuid, 'owner', 'active'),
         ($1::uuid, $3::uuid, 'member', 'active'),
         ($1::uuid, $4::uuid, 'member', 'active'),
         ($1::uuid, $5::uuid, 'member', 'revoked')`,
      [
        hhWsId,
        unassignedOwnerBId,
        unassignedMemberCId,
        revokedGuardianDId,
        revokedMemberEId,
      ],
    );
    await adminPool.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES
         ($1::uuid, $2::uuid, 'private'),
         ($1::uuid, $3::uuid, 'private'),
         ($1::uuid, $4::uuid, 'private')`,
      [hhWsId, unassignedOwnerBId, unassignedMemberCId, revokedGuardianDId],
    );

    // Seed sensitive domain rows in Household workspace + Independent personal workspace
    await withScope(
      { workspace_id: hhWsId, user_id: ownerAId, role: "owner" },
      async (tx) => {
        const acc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Household Shared Checking', 'checking', 'PLN', 'known', 2500000, '2026-01-01')
           RETURNING id`,
          [hhWsId, hhSharedScopeId, ownerAId],
        );
        const sharedAccId = acc.rows[0]!.id;

        await tx.client.query(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Parent Private Account', 'savings', 'PLN', 'known', 9000000, '2026-01-01')`,
          [hhWsId, ownerAPrivScopeId, ownerAId],
        );

        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, occurred_on, amount_minor, currency, title, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-03-01', '2026-03-01', -15000, 'PLN', 'Shared Grocery', 'posted')`,
          [hhWsId, hhSharedScopeId, ownerAId, sharedAccId],
        );

        await tx.client.query(
          `INSERT INTO public.documents (
             workspace_id, scope_id, owner_user_id, visibility,
             doc_type, original_filename, mime_type, plain_size_bytes,
             uploaded_by_user_id, status, storage_backend, storage_key
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             'invoice', 'tax-return-2026.pdf', 'application/pdf', 2048,
             $3::uuid, 'pending', 'disk', 'docs/child-gate-parent-tax-001.pdf'
           )`,
          [hhWsId, hhSharedScopeId, ownerAId],
        );

        await tx.client.query(
          `INSERT INTO public.contracts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, starts_on, policy_number
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Household Life Policy', 'life_insurance', '2026-01-01', 'POL-12345')`,
          [hhWsId, hhSharedScopeId, ownerAId],
        );

        await tx.client.query(
          `INSERT INTO public.loans (
             workspace_id, scope_id, owner_user_id, visibility,
             name, loan_kind, currency, principal_minor, current_balance_minor,
             annual_rate_bps, term_months, remaining_months, scheduled_payment_minor, started_on
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             'Family Mortgage', 'mortgage', 'PLN', 40000000, 35000000,
             750, 300, 240, 280000, '2021-01-01'
           )`,
          [hhWsId, hhSharedScopeId, ownerAId],
        );

        await tx.client.query(
          `INSERT INTO public.properties (
             workspace_id, scope_id, owner_user_id, visibility,
             asset_kind, name, currency, acquired_on, acquisition_cost_minor
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             'real_estate', 'Family Apartment', 'PLN', '2021-01-01', 65000000
           )`,
          [hhWsId, hhSharedScopeId, ownerAId],
        );

        await tx.client.query(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, currency, tax_wrapper, asset_class
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             'Parents ETF Portfolio', 'PLN', 'taxable', 'etf'
           )`,
          [hhWsId, hhSharedScopeId, ownerAId],
        );

        const dekRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.key_versions (
             workspace_id, scope_id, owner_user_id, visibility,
             dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             1, 1, $4::bytea, $5::bytea, $6::bytea
           )
           RETURNING id`,
          [
            hhWsId,
            hhSharedScopeId,
            ownerAId,
            crypto.randomBytes(32),
            crypto.randomBytes(12),
            crypto.randomBytes(16),
          ],
        );
        const sharedKeyId = dekRes.rows[0]!.id;
        await tx.client.query(
          `INSERT INTO public.emergency_items (
             workspace_id, scope_id, owner_user_id, visibility,
             section, key_id, dek_version, nonce, tag, ciphertext
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             'banks', $4::uuid, 1, $5::bytea, $6::bytea, $7::bytea
           )`,
          [
            hhWsId,
            hhSharedScopeId,
            ownerAId,
            sharedKeyId,
            crypto.randomBytes(12),
            crypto.randomBytes(16),
            Buffer.from("sealed-emergency-placeholder"),
          ],
        );

        // Allowance Program A (Ala) + Guardian D assigned then revoked
        // Pre-generate UUID and INSERT without RETURNING so AFTER INSERT trigger
        // atomically registers first guardian before SELECT RLS evaluates.
        programAId = crypto.randomUUID();
        await tx.client.query(
          `INSERT INTO public.allowance_programs (
             id, workspace_id, scope_id, owner_user_id, visibility,
             alias, currency, guardian_id, cadence, default_grant_minor, next_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', 'Ala', 'PLN', $4::uuid, 'monthly', 10000, '2026-05-01')`,
          [programAId, hhWsId, hhSharedScopeId, ownerAId],
        );

        // Seed job_schedules & job_outbox positive controls
        await tx.client.query(
          `INSERT INTO public.job_schedules (
             workspace_id, scope_id, owner_user_id, visibility,
             kind, resource_id, schedule_key, interval_seconds, module_key,
             actor_user_id, actor_role, actor_epoch, enabled, next_run_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             'family_allowances.grant', $4::uuid, $5::text, 86400, 'family_allowances',
             $3::uuid, 'owner', 1, true, now() + interval '1 day'
           )`,
          [
            hhWsId,
            hhSharedScopeId,
            ownerAId,
            programAId,
            `allow_grant:${programAId.replace(/-/g, "")}:${ownerAId.replace(/-/g, "")}`,
          ],
        );

        await tx.client.query(
          `INSERT INTO public.job_outbox (
             workspace_id, scope_id, owner_user_id, visibility,
             actor_user_id, actor_role, actor_epoch, kind, module_key,
             resource_id, effect_window, dedupe_key, status
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $3::uuid, 'owner', 1, 'family_allowances.grant', 'family_allowances',
             $4::uuid, '2026-04-01', $5::text, 'pending'
           )`,
          [
            hhWsId,
            hhSharedScopeId,
            ownerAId,
            programAId,
            `dedupe:${programAId}:2026-04-01`,
          ],
        );

        const jarA = await tx.client.query<{ id: string }>(
          `INSERT INTO public.allowance_jars (
             workspace_id, scope_id, owner_user_id, visibility,
             program_id, name, sort_order, bps, goal_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'Spending', 0, 10000, 50000)
           RETURNING id`,
          [hhWsId, hhSharedScopeId, ownerAId, programAId],
        );
        jarAId = jarA.rows[0]!.id;

        await tx.client.query(
          `INSERT INTO public.allowance_entries (
             workspace_id, scope_id, owner_user_id, visibility,
             program_id, jar_id, entry_kind, occurrence, occurred_on, minor, title, state
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'grant', '2026-04', '2026-04-01', 10000, 'April Allowance', 'approved')`,
          [hhWsId, hhSharedScopeId, ownerAId, programAId, jarAId],
        );

        // Assign Guardian D to Program A, then revoke Guardian D
        await tx.client.query(
          `INSERT INTO public.allowance_guardians (
             workspace_id, scope_id, owner_user_id, visibility,
             program_id, guardian_user_id, assigned_by_user_id, status
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, $3::uuid, 'active')`,
          [hhWsId, hhSharedScopeId, ownerAId, programAId, revokedGuardianDId],
        );
        await tx.client.query(
          `UPDATE public.allowance_guardians
           SET status = 'revoked', revoked_at = now(), revision = revision + 1
           WHERE workspace_id = $1::uuid AND program_id = $2::uuid AND guardian_user_id = $3::uuid`,
          [hhWsId, programAId, revokedGuardianDId],
        );

        // Sibling Program B (Staś) — only Owner A is guardian
        siblingProgramBId = crypto.randomUUID();
        await tx.client.query(
          `INSERT INTO public.allowance_programs (
             id, workspace_id, scope_id, owner_user_id, visibility,
             alias, currency, guardian_id, cadence, default_grant_minor, next_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', 'Staś', 'PLN', $4::uuid, 'monthly', 8000, '2026-05-01')`,
          [siblingProgramBId, hhWsId, hhSharedScopeId, ownerAId],
        );
      },
      { pool: appPool },
    );

    // Seed independent private workspace data (owned by independentOwnerId)
    await withScope(
      { workspace_id: independentWsId, user_id: independentOwnerId, role: "owner" },
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Independent Personal Account', 'checking', 'PLN', 'known', 420000, '2026-01-01')`,
          [independentWsId, independentPrivScopeId, independentOwnerId],
        );
      },
      { pool: appPool },
    );
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  it("enforces RBAC & DB CHECK constraints rejecting role='child' in M3v2 (001/002/011)", async () => {
    expect(ROLES).toEqual(["owner", "member", "viewer"]);
    expect(isRole("child")).toBe(false);

    const bogusUserId = await insertAuthUser(
      authPool,
      "Blocked Child Role",
      "blocked-child-role@test.local",
    );

    // memberships.role CHECK rejects 'child' with 23514
    await expect(
      adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, 'child', 'active')`,
        [hhWsId, bogusUserId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // workspace_invites.role CHECK rejects 'child' with 23514
    await expect(
      adminPool.query(
        `INSERT INTO public.workspace_invites (
           workspace_id, invited_by_user_id, email,
           role, token_hash, expires_at
         )
         VALUES (
           $1::uuid, $2::uuid, 'child-check@test.local',
           'child', repeat('a', 64), now() + interval '1 hour'
         )`,
        [hhWsId, ownerAId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("fails closed with 0 rows and 0 aggregates when app.role='child' is forged on tresorium_app or tresorium_worker", async () => {
    const tablesToCheck = [
      "accounts",
      "transactions",
      "documents",
      "contracts",
      "loans",
      "properties",
      "portfolios",
      "allowance_programs",
      "allowance_guardians",
      "allowance_jars",
      "allowance_entries",
      "emergency_items",
      "job_outbox",
      "job_schedules",
    ] as const;

    // Positive control: authorized Owner A sees >= 1 row in EVERY single table under test
    // so the subsequent forged-'child' zero-row assertions are strictly non-vacuous (I12).
    await withScope(
      { workspace_id: hhWsId, user_id: ownerAId, role: "owner" },
      async (tx) => {
        for (const table of tablesToCheck) {
          const countRes = await tx.client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.${table}`,
          );
          expect(
            Number(countRes.rows[0]!.cnt),
            `positive control: Owner A must see >= 1 row in public.${table}`,
          ).toBeGreaterThanOrEqual(1);
        }
      },
      { pool: appPool },
    );

    for (const [label, pool] of [
      ["tresorium_app", appPool],
      ["tresorium_worker", workerPool],
    ] as const) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.workspace_id', $1, true)", [
          hhWsId,
        ]);
        await client.query("SELECT set_config('app.user_id', $1, true)", [
          ownerAId,
        ]);
        await client.query("SELECT set_config('app.role', 'child', true)");

        const helperRes = await client.query<{
          ctx_role: string | null;
          verified: boolean;
          locked: boolean;
        }>(
          `SELECT
             app_rls.ctx_role() AS ctx_role,
             app_rls.verify_context() AS verified,
             app_rls.lock_and_verify_context() AS locked`,
        );
        expect(helperRes.rows[0]).toEqual({
          ctx_role: null,
          verified: false,
          locked: false,
        });

        for (const table of tablesToCheck) {
          const countRes = await client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.${table}`,
          );
          expect(
            Number(countRes.rows[0]!.cnt),
            `${label} with forged app.role='child' must see 0 rows in public.${table}`,
          ).toBe(0);
        }

        // PAT table in auth schema has zero grants for app/worker roles
        await client.query("SAVEPOINT sp_pat");
        await expect(
          client.query(`SELECT count(*) FROM auth.personal_access_tokens`),
        ).rejects.toMatchObject({ code: "42501" });
        await client.query("ROLLBACK TO SAVEPOINT sp_pat");

        const aggRes = await client.query<{
          acc_sum: string;
          entry_sum: string;
        }>(
          `SELECT
             COALESCE((SELECT SUM(opening_balance_minor) FROM public.accounts), 0)::text AS acc_sum,
             COALESCE((SELECT SUM(minor) FROM public.allowance_entries), 0)::text AS entry_sum`,
        );
        expect(aggRes.rows[0]).toEqual({ acc_sum: "0", entry_sum: "0" });
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    }
  });

  it("denies unassigned owner, unassigned member, and revoked guardian all rows and aggregates across 057 allowance tables", async () => {
    const actors = [
      { label: "unassigned owner B", userId: unassignedOwnerBId, role: "owner" as const },
      { label: "unassigned member C", userId: unassignedMemberCId, role: "member" as const },
      { label: "revoked guardian D", userId: revokedGuardianDId, role: "member" as const },
    ];

    for (const actor of actors) {
      await withScope(
        { workspace_id: hhWsId, user_id: actor.userId, role: actor.role },
        async (tx) => {
          for (const table of [
            "allowance_programs",
            "allowance_guardians",
            "allowance_jars",
            "allowance_entries",
          ] as const) {
            const res = await tx.client.query<{ cnt: string }>(
              `SELECT count(*)::text AS cnt FROM public.${table}`,
            );
            expect(
              Number(res.rows[0]!.cnt),
              `${actor.label} must see 0 rows in public.${table}`,
            ).toBe(0);
          }

          const agg = await tx.client.query<{ total: string }>(
            `SELECT COALESCE(SUM(minor), 0)::text AS total FROM public.allowance_entries`,
          );
          expect(agg.rows[0]!.total).toBe("0");

          // Cannot insert unauthorized allowance entry into Program A or Sibling Program B
          await tx.client.query("SAVEPOINT sp_ins");
          await expect(
            tx.client.query(
              `INSERT INTO public.allowance_entries (
                 workspace_id, scope_id, owner_user_id, visibility,
                 program_id, jar_id, entry_kind, occurred_on, minor, title, state
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'expense', '2026-04-02', -500, 'Unauthorized spend', 'draft')`,
              [hhWsId, hhSharedScopeId, ownerAId, programAId, jarAId],
            ),
          ).rejects.toMatchObject({ code: "42501" });
          await tx.client.query("ROLLBACK TO SAVEPOINT sp_ins");
        },
        { pool: appPool },
      );
    }

    // Sanity check: assigned guardian Owner A still sees both programs and preserved history
    await withScope(
      { workspace_id: hhWsId, user_id: ownerAId, role: "owner" },
      async (tx) => {
        const progs = await tx.client.query<{ id: string }>(
          `SELECT id FROM public.allowance_programs ORDER BY alias ASC`,
        );
        expect(progs.rows.map((r) => r.id).sort()).toEqual(
          [programAId, siblingProgramBId].sort(),
        );
        const entries = await tx.client.query<{ total: string }>(
          `SELECT COALESCE(SUM(minor), 0)::text AS total FROM public.allowance_entries`,
        );
        expect(entries.rows[0]!.total).toBe("10000");
        const docs = await tx.client.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.documents`,
        );
        expect(Number(docs.rows[0]!.cnt)).toBe(1);
      },
      { pool: appPool },
    );
  });

  it("denies revoked workspace sessions & stale epochs all domain rows, and isolates independent personal workspaces from guardians", async () => {
    const allTables = [
      "accounts",
      "transactions",
      "documents",
      "contracts",
      "allowance_programs",
      "allowance_guardians",
      "allowance_jars",
      "allowance_entries",
      "emergency_items",
    ] as const;

    // 1. Revoked workspace member E fails BOTH withScope verification (ForbiddenError)
    // AND raw PostgreSQL FORCE RLS (0 rows across all domain tables)
    await expect(
      withScope(
        { workspace_id: hhWsId, user_id: revokedMemberEId, role: "member" },
        async () => "should-not-run",
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const revokedClient = await appPool.connect();
    try {
      await revokedClient.query("BEGIN");
      await revokedClient.query("SELECT set_config('app.workspace_id', $1, true)", [
        hhWsId,
      ]);
      await revokedClient.query("SELECT set_config('app.user_id', $1, true)", [
        revokedMemberEId,
      ]);
      await revokedClient.query("SELECT set_config('app.role', 'member', true)");

      for (const table of allTables) {
        const res = await revokedClient.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.${table}`,
        );
        expect(
          Number(res.rows[0]!.cnt),
          `revoked member E raw RLS must see 0 rows in public.${table}`,
        ).toBe(0);
      }
    } finally {
      await revokedClient.query("ROLLBACK").catch(() => undefined);
      revokedClient.release();
    }

    // 2. Stale app.epoch for Owner A fails closed with 0 rows across all domain tables
    const staleClient = await appPool.connect();
    try {
      await staleClient.query("BEGIN");
      await staleClient.query("SELECT set_config('app.workspace_id', $1, true)", [
        hhWsId,
      ]);
      await staleClient.query("SELECT set_config('app.user_id', $1, true)", [
        ownerAId,
      ]);
      await staleClient.query("SELECT set_config('app.role', 'owner', true)");
      await staleClient.query("SELECT set_config('app.epoch', '999999', true)");

      for (const table of allTables) {
        const res = await staleClient.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.${table}`,
        );
        expect(
          Number(res.rows[0]!.cnt),
          `stale epoch session must see 0 rows in public.${table}`,
        ).toBe(0);
      }
    } finally {
      await staleClient.query("ROLLBACK").catch(() => undefined);
      staleClient.release();
    }

    // 3. Guardian Owner A has 0 access to an independent private workspace (§14.3)
    // verified at BOTH withScope (ForbiddenError) AND raw PostgreSQL FORCE RLS (0 rows)
    await expect(
      withScope(
        { workspace_id: independentWsId, user_id: ownerAId, role: "owner" },
        async () => "should-not-run",
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const crossWsClient = await appPool.connect();
    try {
      await crossWsClient.query("BEGIN");
      await crossWsClient.query("SELECT set_config('app.workspace_id', $1, true)", [
        independentWsId,
      ]);
      await crossWsClient.query("SELECT set_config('app.user_id', $1, true)", [
        ownerAId,
      ]);
      await crossWsClient.query("SELECT set_config('app.role', 'owner', true)");
      const res = await crossWsClient.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM public.accounts`,
      );
      expect(Number(res.rows[0]!.cnt)).toBe(0);
    } finally {
      await crossWsClient.query("ROLLBACK").catch(() => undefined);
      crossWsClient.release();
    }
  });
});
