import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  changeRole,
  createHouseholdWorkspace,
  invite,
  acceptInvite,
} from "../../apps/api/src/household.js";
import {
  computeRetryDelayMs,
  createJobRuntime,
  enqueue,
  enqueueJob,
  type JobExecutionContext,
  type JobHandler,
  listDeadLetterJobs,
  registerJobHandler,
  retryDeadLetterJob,
  runJob,
  runJobWithResult,
  tickSchedules,
  upsertJobSchedule,
} from "../../apps/api/src/jobs.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { setEnabledModules } from "../../packages/core/src/modules.js";
import { type Ctx, type Scope } from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

function extractSetCookies(
  raw: string | string[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
    const first = entry.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    map.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return map;
}

function toCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("M2-04 · Trwałe zadania PostgreSQL (commit_job_once)", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let workerPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  const origin = "http://localhost:3204";

  interface TestUser {
    readonly userId: string;
    readonly email: string;
    readonly personalWorkspaceId: string;
    readonly cookieJar: Map<string, string>;
    readonly csrfToken: string;
  }

  async function signUpUser(name: string): Promise<TestUser> {
    const email = `jobs-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `JobsPass!-${crypto.randomBytes(6).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin,
        "content-type": "application/json",
      },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const cookieJar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [userId],
    );

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(cookieJar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      cookieJar.set(k, v);
    }
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: toCookieHeader(cookieJar) },
    });
    expect(prefsRes.statusCode).toBe(200);
    const personalWorkspaceId = prefsRes.json().workspaceId as string;

    return {
      userId,
      email,
      personalWorkspaceId,
      cookieJar,
      csrfToken,
    };
  }

  async function loadSharedScope(workspaceId: string): Promise<Scope> {
    const res = await adminPool.query<{
      id: string;
      workspace_id: string;
      owner_user_id: string;
      visibility: "shared" | "private";
    }>(
      `SELECT id, workspace_id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid AND visibility = 'shared'
       LIMIT 1`,
      [workspaceId],
    );
    const row = res.rows[0]!;
    return {
      workspace_id: row.workspace_id,
      scope_id: row.id,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
    };
  }

  async function createSharedAccount(
    ctx: Ctx,
    scope: Scope,
    name: string,
  ): Promise<string> {
    return await withScope(
      ctx,
      async (tx) => {
        const res = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::text, 'checking', 'PLN', 0, '2026-01-01'
           )
           RETURNING id`,
          [
            scope.workspace_id,
            scope.scope_id,
            scope.owner_user_id,
            scope.visibility,
            name,
          ],
        );
        return res.rows[0]!.id;
      },
      { pool: appPool },
    );
  }

  async function listEffectTransactions(
    workspaceId: string,
    marker: string,
  ): Promise<Array<{ id: string; payee: string; title: string }>> {
    const res = await adminPool.query<{
      id: string;
      payee: string;
      title: string;
    }>(
      `SELECT id, payee, title
       FROM public.transactions
       WHERE workspace_id = $1::uuid AND title = $2::text
       ORDER BY created_at ASC, id ASC`,
      [workspaceId, marker],
    );
    return res.rows;
  }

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

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("commit_job_once: guarantees expect(effects).toHaveLength(1) after crash between DB commit and job ack, and prevents duplicate concurrent commits", async () => {
    const owner = await signUpUser("Owner CrashOnce");
    const ownerCtx: Ctx = {
      workspace_id: owner.personalWorkspaceId,
      user_id: owner.userId,
      role: "owner",
    };
    const sharedScope = await loadSharedScope(owner.personalWorkspaceId);
    const accountId = await createSharedAccount(
      ownerCtx,
      sharedScope,
      "Job Once Checking",
    );

    const effectMarker = `effect-${crypto.randomUUID()}`;
    let externalCalls = 0;

    const handler: JobHandler<{ externalToken: string }> = {
      async prepare() {
        externalCalls += 1;
        return { externalToken: `ext-${externalCalls}` };
      },
      async commit(tx, exec, prepared) {
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             base_amount_minor, base_currency, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, '2026-04-10', -1500, 'PLN',
             -1500, 'PLN', $6::text, $7::text
           )`,
          [
            exec.scope.workspace_id,
            exec.scope.scope_id,
            exec.scope.owner_user_id,
            exec.scope.visibility,
            exec.resourceId,
            prepared.externalToken,
            effectMarker,
          ],
        );
      },
    };

    const unregister = registerJobHandler("test.commit_once", handler);
    try {
      // Write outbox atomically inside a business transaction
      const jobRecord = await withScope(
        ownerCtx,
        async (tx) => {
          return await enqueueJob("test.commit_once", accountId, "2026-04-10", {
            tx,
            scope: sharedScope,
          });
        },
        { pool: appPool },
      );

      // Simulate crash strictly AFTER DB commit (business effect + job_effects committed) and BEFORE job ack
      await expect(
        runJob(jobRecord.id, {
          pool: workerPool,
          bootstrapDb: bootstrapPool,
          leaseMs: 80,
          onBeforeAck: async () => {
            throw new Error("SIMULATED_CRASH_BETWEEN_COMMIT_AND_ACK");
          },
        }),
      ).rejects.toThrow("SIMULATED_CRASH_BETWEEN_COMMIT_AND_ACK");

      // DB business effect and job_effects marker were committed, while job_outbox is NOT yet marked completed
      const effectsAfterCrash = await listEffectTransactions(
        owner.personalWorkspaceId,
        effectMarker,
      );
      expect(effectsAfterCrash).toHaveLength(1);
      expect(externalCalls).toBe(1);

      const outboxAfterCrash = await adminPool.query<{ status: string }>(
        "SELECT status FROM public.job_outbox WHERE id = $1::uuid",
        [jobRecord.id],
      );
      expect(outboxAfterCrash.rows[0]?.status).not.toBe("completed");

      // Wait for crashed worker's lease to expire before redelivery recovery
      await new Promise((resolve) => setTimeout(resolve, 110));

      // Replay / redelivery of the exact same job ID after crash recovery
      await runJob(jobRecord.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });

      const effects = await listEffectTransactions(
        owner.personalWorkspaceId,
        effectMarker,
      );
      expect(effects).toHaveLength(1);
      expect(externalCalls).toBe(1);

      const outboxAfterReplay = await adminPool.query<{ status: string }>(
        "SELECT status FROM public.job_outbox WHERE id = $1::uuid",
        [jobRecord.id],
      );
      expect(outboxAfterReplay.rows[0]?.status).toBe("completed");

      // Even if a brand-new job is enqueued for the exact same (kind, resourceId, effectWindow),
      // the UNIQUE(workspace_id, kind, resource_id, effect_window) guard in job_effects ensures 1 effect total
      const secondRecord = await withScope(
        ownerCtx,
        async (tx) => {
          return await enqueueJob("test.commit_once", accountId, "2026-04-10", {
            tx,
            scope: sharedScope,
          });
        },
        { pool: appPool },
      );
      await runJob(secondRecord.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });

      const effectsAfterSecond = await listEffectTransactions(
        owner.personalWorkspaceId,
        effectMarker,
      );
      expect(effectsAfterSecond).toHaveLength(1);
      expect(externalCalls).toBe(1);
    } finally {
      unregister();
    }
  }, 30_000);

  it("aborts with 0 external calls and 0 effects when module is disabled or member role/epoch changes before resume, and rolls back on pre-commit epoch race", async () => {
    const owner = await signUpUser("Owner Guard");
    const member = await signUpUser("Member Guard");

    const household = await createHouseholdWorkspace(
      owner.userId,
      { name: "Dom Jobs Guard" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const householdId = household.workspace.id;
    const ownerCtx = household.ctx;

    const inviteToken = await invite(ownerCtx, member.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accepted = await acceptInvite(member.userId, inviteToken, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const memberCtx: Ctx = {
      workspace_id: householdId,
      user_id: member.userId,
      role: accepted.role,
    };

    const sharedScope = await loadSharedScope(householdId);
    const accountId = await createSharedAccount(
      ownerCtx,
      sharedScope,
      "Household Guard Account",
    );

    // Enable budgets module so owner & member can enqueue a budgets worker job
    await withScope(
      ownerCtx,
      async (tx) => {
        await setEnabledModules(tx, ["budgets", "household"]);
      },
      { pool: appPool },
    );

    const disabledMarker = `disabled-${crypto.randomUUID()}`;
    let disabledExternalCalls = 0;
    const unregBudgets = registerJobHandler("budgets.evaluate_alerts", {
      moduleKey: "budgets",
      async prepare() {
        disabledExternalCalls += 1;
        return { ok: true };
      },
      async commit(tx, exec) {
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             base_amount_minor, base_currency, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, '2026-04-11', -100, 'PLN',
             -100, 'PLN', 'Budget Job', $6::text
           )`,
          [
            exec.scope.workspace_id,
            exec.scope.scope_id,
            exec.scope.owner_user_id,
            exec.scope.visibility,
            exec.resourceId,
            disabledMarker,
          ],
        );
      },
    });

    const roleMarker = `role-${crypto.randomUUID()}`;
    let roleExternalCalls = 0;
    const unregRole = registerJobHandler("test.role_guard", {
      async prepare() {
        roleExternalCalls += 1;
        return { ok: true };
      },
      async commit(tx, exec) {
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             base_amount_minor, base_currency, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, '2026-04-12', -200, 'PLN',
             -200, 'PLN', 'Role Guard Job', $6::text
           )`,
          [
            exec.scope.workspace_id,
            exec.scope.scope_id,
            exec.scope.owner_user_id,
            exec.scope.visibility,
            exec.resourceId,
            roleMarker,
          ],
        );
      },
    });

    try {
      // 1. Module disabled BEFORE resume -> 0 external calls, 0 effects
      const budgetJob = await withScope(
        ownerCtx,
        async (tx) => {
          return await enqueueJob(
            "budgets.evaluate_alerts",
            accountId,
            "2026-04",
            { tx, scope: sharedScope },
          );
        },
        { pool: appPool },
      );

      await withScope(
        ownerCtx,
        async (tx) => {
          await setEnabledModules(tx, ["household"]);
        },
        { pool: appPool },
      );

      const disabledResult = await runJobWithResult(budgetJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(disabledResult.outcome).toBe("cancelled");
      expect(disabledResult.cancelReason).toBe("module_disabled");
      expect(disabledExternalCalls).toBe(0);
      expect(await listEffectTransactions(householdId, disabledMarker)).toHaveLength(0);

      // 2. Member demoted to viewer BEFORE resume -> 0 external calls, 0 effects
      const demoteJob = await withScope(
        memberCtx,
        async (tx) => {
          return await enqueueJob("test.role_guard", accountId, "demote-w1", {
            tx,
            scope: sharedScope,
          });
        },
        { pool: appPool },
      );

      await changeRole(ownerCtx, member.userId, "viewer", {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });

      const demoteResult = await runJobWithResult(demoteJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(demoteResult.outcome).toBe("cancelled");
      expect(roleExternalCalls).toBe(0);
      expect(await listEffectTransactions(householdId, roleMarker)).toHaveLength(0);

      // 3. Re-promote member, enqueue job, then remove member BEFORE resume -> 0 external calls, 0 effects
      await changeRole(ownerCtx, member.userId, "member", {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });

      const removeJob = await withScope(
        memberCtx,
        async (tx) => {
          return await enqueueJob("test.role_guard", accountId, "remove-w2", {
            tx,
            scope: sharedScope,
          });
        },
        { pool: appPool },
      );

      // 4. Pre-commit epoch race: member is active during prepare() AND during handler.commit()
      //    (writes transaction + job_effects inside tx), then owner removes member right before COMMIT ->
      //    withScope's pre-commit FOR SHARE lock_and_verify_context aborts and rolls back BOTH writes (0 effects)!
      let revokeDuringCommit = false;
      const unregPreCommitRace = registerJobHandler("test.precommit_race", {
        async prepare() {
          roleExternalCalls += 1;
          return { ok: true };
        },
        async commit(tx, exec) {
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency,
               base_amount_minor, base_currency, payee, title
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::text,
               $5::uuid, '2026-04-12', -250, 'PLN',
               -250, 'PLN', 'PreCommit Race Job', $6::text
             )`,
            [
              exec.scope.workspace_id,
              exec.scope.scope_id,
              exec.scope.owner_user_id,
              exec.scope.visibility,
              exec.resourceId,
              roleMarker,
            ],
          );
          if (revokeDuringCommit) {
            // Concurrent revocation on a separate connection AFTER domain + job_effects writes,
            // strictly BEFORE COMMIT -> lock_and_verify_context MUST roll everything back!
            await changeRole(ownerCtx, member.userId, null, {
              bootstrapDb: bootstrapPool,
              authPool,
              auditDb: auditPool,
            });
          }
        },
      });
      try {
        const inTxRaceJob = await withScope(
          memberCtx,
          async (tx) => {
            return await enqueueJob("test.precommit_race", accountId, "race-w3", {
              tx,
              scope: sharedScope,
            });
          },
          { pool: appPool },
        );
        revokeDuringCommit = true;
        const raceResult = await runJobWithResult(inTxRaceJob.id, {
          pool: workerPool,
          bootstrapDb: bootstrapPool,
        });
        expect(raceResult.outcome).toBe("cancelled");
        expect(raceResult.cancelReason).toBe("membership_epoch_changed");
        expect(raceResult.effectApplied).toBe(false);
        expect(roleExternalCalls).toBe(1); // prepare ran while member was still active
        expect(await listEffectTransactions(householdId, roleMarker)).toHaveLength(0);

        const raceEffects = await adminPool.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM public.job_effects WHERE job_id = $1::uuid",
          [inTxRaceJob.id],
        );
        expect(Number(raceEffects.rows[0]?.cnt)).toBe(0);
      } finally {
        unregPreCommitRace();
      }

      // Now member is ALREADY removed -> removeJob MUST make 0 external calls!
      const removeResult = await runJobWithResult(removeJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(removeResult.outcome).toBe("cancelled");
      expect(roleExternalCalls).toBe(1); // unchanged -> 0 new external calls!
      expect(await listEffectTransactions(householdId, roleMarker)).toHaveLength(0);
    } finally {
      unregBudgets();
      unregRole();
    }
  }, 30_000);

  it("enforces transactional outbox atomicity, transmits ONLY random job UUID to pg-boss, passes pg-boss schema drift check, and separates schedules from execution", async () => {
    const owner = await signUpUser("Owner Outbox");
    const ownerCtx: Ctx = {
      workspace_id: owner.personalWorkspaceId,
      user_id: owner.userId,
      role: "owner",
    };
    const sharedScope = await loadSharedScope(owner.personalWorkspaceId);
    const accountId = await createSharedAccount(
      ownerCtx,
      sharedScope,
      "Outbox Checking",
    );

    // 1. Rolled-back business transaction leaves 0 outbox rows and 0 pg-boss jobs
    const rolledBackKey = `rb-${crypto.randomUUID()}`;
    await expect(
      withScope(
        ownerCtx,
        async (tx) => {
          await enqueue("test.outbox_only", accountId, rolledBackKey, {
            tx,
            scope: sharedScope,
          });
          throw new Error("ROLLBACK_BUSINESS_TX");
        },
        { pool: appPool },
      ),
    ).rejects.toThrow("ROLLBACK_BUSINESS_TX");

    const rbOutbox = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.job_outbox WHERE effect_window = $1::text",
      [rolledBackKey],
    );
    expect(Number(rbOutbox.rows[0]?.cnt)).toBe(0);

    // 2. Committed outbox row -> relay to pg-boss -> verify pgboss.job.data contains ONLY { jobId }
    const runtime = createJobRuntime({
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      pollingIntervalSeconds: 0.5,
      outboxPollIntervalMs: 60_000,
      schedulePollIntervalMs: 60_000,
      supervise: false,
    });

    const schedMarker = `sched-${crypto.randomUUID()}`;
    let schedExecutions = 0;
    const unregSched = registerJobHandler("test.scheduled_kind", {
      async commit(tx, exec) {
        schedExecutions += 1;
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             base_amount_minor, base_currency, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, '2026-04-13', -300, 'PLN',
             -300, 'PLN', 'Scheduled Effect', $6::text
           )`,
          [
            exec.scope.workspace_id,
            exec.scope.scope_id,
            exec.scope.owner_user_id,
            exec.scope.visibility,
            exec.resourceId,
            schedMarker,
          ],
        );
      },
    });

    try {
      await runtime.start({ startWorker: false });

      // Verify zero pg-boss schema drift on our migrated pgboss schema
      const drift = await runtime.detectSchemaDrift();
      expect(drift.ok).toBe(true);

      // 2a. Immediate post-commit dispatch via registerAfterCommit:
      //     dispatches ONLY { jobId } to pg-boss immediately after business tx commits
      const immediateJob = await withScope(
        ownerCtx,
        async (tx) => {
          return await enqueueJob(
            "test.outbox_only",
            accountId,
            "opaque-window-immediate",
            { tx, scope: sharedScope },
          );
        },
        { pool: appPool },
      );

      const immediateBossRows = await adminPool.query<{
        id: string;
        data: Record<string, unknown>;
      }>(
        `SELECT id, data
         FROM pgboss.job
         WHERE data->>'jobId' = $1::text`,
        [immediateJob.id],
      );
      expect(immediateBossRows.rows).toHaveLength(1);
      expect(Object.keys(immediateBossRows.rows[0]!.data)).toEqual(["jobId"]);
      expect(immediateBossRows.rows[0]!.data.jobId).toBe(immediateJob.id);

      // 2b. Simulated crash right after business COMMIT and before afterCommit dispatch:
      //     outbox row stays `pending`, and flushOutbox() relays ONLY { jobId } to pg-boss!
      const committedJob = await withScope(
        ownerCtx,
        async (tx) => {
          return await enqueueJob(
            "test.outbox_only",
            accountId,
            "opaque-window-1",
            { tx, scope: sharedScope, runtime: null },
          );
        },
        { pool: appPool },
      );

      const flushed = await runtime.flushOutbox();
      expect(flushed).toBeGreaterThanOrEqual(1);

      const bossRows = await adminPool.query<{
        id: string;
        data: Record<string, unknown>;
      }>(
        `SELECT id, data
         FROM pgboss.job
         WHERE data->>'jobId' = $1::text`,
        [committedJob.id],
      );
      expect(bossRows.rows).toHaveLength(1);
      const bossData = bossRows.rows[0]!.data;
      expect(Object.keys(bossData)).toEqual(["jobId"]);
      expect(bossData.jobId).toBe(committedJob.id);
      const serialized = JSON.stringify(bossData);
      expect(serialized).not.toContain(owner.email);
      expect(serialized).not.toContain(accountId);
      expect(serialized).not.toContain(owner.personalWorkspaceId);

      // 3. Separation of schedule definition vs execution:
      //    tickSchedules() enqueues outbox row WITHOUT executing handler inline!
      await withScope(
        ownerCtx,
        async (tx) => {
          await upsertJobSchedule(
            {
              kind: "test.scheduled_kind",
              resourceId: accountId,
              scheduleKey: "hourly-check",
              intervalSeconds: 3600,
              nextRunAt: new Date(Date.now() - 1000),
            },
            { tx, scope: sharedScope },
          );
        },
        { pool: appPool },
      );

      const scheduledIds = await tickSchedules({
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(scheduledIds).toHaveLength(1);
      // Schedule tick did NOT execute the job handler inline!
      expect(schedExecutions).toBe(0);
      expect(
        await listEffectTransactions(owner.personalWorkspaceId, schedMarker),
      ).toHaveLength(0);

      // Second tick right away does not re-trigger (next_run_at advanced!)
      const secondTick = await tickSchedules({
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(secondTick).toHaveLength(0);

      // Executing the enqueued job commits the effect exactly once
      await runJob(scheduledIds[0]!, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(schedExecutions).toBe(1);
      expect(
        await listEffectTransactions(owner.personalWorkspaceId, schedMarker),
      ).toHaveLength(1);
    } finally {
      unregSched();
      await runtime.stop({ graceful: true, timeoutMs: 2_000 });
    }
  }, 30_000);

  it("enforces timeout AbortSignal, exponential backoff + jitter, 5 attempts -> dead_letter, and owner-only HTTP dead-letter listing & manual retry recovery", async () => {
    // 1. Verify exponential backoff + jitter math
    const d1Min = computeRetryDelayMs(1, { baseDelayMs: 2000, random: () => 0 });
    const d1Max = computeRetryDelayMs(1, { baseDelayMs: 2000, random: () => 1 });
    const d2Min = computeRetryDelayMs(2, { baseDelayMs: 2000, random: () => 0 });
    const d2Max = computeRetryDelayMs(2, { baseDelayMs: 2000, random: () => 1 });
    const d3Min = computeRetryDelayMs(3, { baseDelayMs: 2000, random: () => 0 });
    const d4Max = computeRetryDelayMs(4, { baseDelayMs: 2000, random: () => 1 });
    expect(d1Min).toBe(1000);
    expect(d1Max).toBe(2000);
    expect(d2Min).toBe(2000);
    expect(d2Max).toBe(4000);
    expect(d3Min).toBe(4000);
    expect(d4Max).toBe(16000);
    // Jitter varies within [cap/2, cap]
    const d3Mid = computeRetryDelayMs(3, { baseDelayMs: 2000, random: () => 0.5 });
    expect(d3Mid).toBeGreaterThan(d3Min);
    expect(d3Mid).toBeLessThan(8000);

    const owner = await signUpUser("Owner DLQ");
    const member = await signUpUser("Member DLQ");
    const household = await createHouseholdWorkspace(
      owner.userId,
      { name: "Dom DLQ" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const householdId = household.workspace.id;
    const ownerCtx = household.ctx;

    const invToken = await invite(ownerCtx, member.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(member.userId, invToken, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const sharedScope = await loadSharedScope(householdId);
    const accountId = await createSharedAccount(
      ownerCtx,
      sharedScope,
      "DLQ Checking",
    );

    const dlqMarker = `dlq-${crypto.randomUUID()}`;
    let mode: "timeout" | "fail" | "succeed" = "timeout";
    let handlerCalls = 0;
    let sawAbortSignal = false;

    const unregDlq = registerJobHandler("test.flaky_dlq", {
      async prepare(exec: JobExecutionContext) {
        handlerCalls += 1;
        if (mode === "timeout") {
          await new Promise<void>((_resolve, reject) => {
            exec.signal.addEventListener(
              "abort",
              () => {
                sawAbortSignal = true;
                reject(exec.signal.reason ?? new Error("aborted"));
              },
              { once: true },
            );
          });
        }
        if (mode === "fail") {
          throw new Error(`TRANSIENT_FAILURE_${handlerCalls}`);
        }
        return { recovered: true };
      },
      async commit(tx, exec) {
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             base_amount_minor, base_currency, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, '2026-04-14', -999, 'PLN',
             -999, 'PLN', 'Recovered Job', $6::text
           )`,
          [
            exec.scope.workspace_id,
            exec.scope.scope_id,
            exec.scope.owner_user_id,
            exec.scope.visibility,
            exec.resourceId,
            dlqMarker,
          ],
        );
      },
    });

    try {
      const flakyJob = await withScope(
        ownerCtx,
        async (tx) => {
          return await enqueueJob("test.flaky_dlq", accountId, "dlq-window-1", {
            tx,
            scope: sharedScope,
            maxAttempts: 5,
            timeoutMs: 80,
          });
        },
        { pool: appPool },
      );

      // Attempt 1: hits timeout -> AbortSignal fired, status='retry', attempts=1
      const attempt1 = await runJobWithResult(flakyJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        retryBaseDelayMs: 500,
      });
      expect(sawAbortSignal).toBe(true);
      expect(attempt1.outcome).toBe("retry_scheduled");
      expect(attempt1.attempts).toBe(1);
      expect(attempt1.errorCode).toBe("JOB_TIMEOUT");
      expect(attempt1.retryDelayMs).toBeGreaterThanOrEqual(250);

      // Attempts 2, 3, 4: transient failures with increasing retry delays
      mode = "fail";
      const delays: number[] = [];
      for (const expectedAttempt of [2, 3, 4]) {
        const res = await runJobWithResult(flakyJob.id, {
          pool: workerPool,
          bootstrapDb: bootstrapPool,
          retryBaseDelayMs: 500,
          random: () => 0.5,
        });
        expect(res.outcome).toBe("retry_scheduled");
        expect(res.attempts).toBe(expectedAttempt);
        delays.push(res.retryDelayMs!);
      }
      expect(delays[1]!).toBeGreaterThan(delays[0]!);
      expect(delays[2]!).toBeGreaterThan(delays[1]!);

      // Attempt 5: exhausts maxAttempts=5 -> dead_letter!
      const attempt5 = await runJobWithResult(flakyJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(attempt5.outcome).toBe("dead_letter");
      expect(attempt5.attempts).toBe(5);

      // Dead-letter job will NOT run again automatically (0 handler calls)
      const callsBeforeSkip = handlerCalls;
      const skipped = await runJobWithResult(flakyJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(skipped.outcome).toBe("dead_letter");
      expect(handlerCalls).toBe(callsBeforeSkip);

      // Member CANNOT list or retry dead-letter jobs via HTTP (owner-only admin:workspace -> 403)
      const memberListRes = await app.inject({
        method: "GET",
        url: "/api/v1/jobs/dead-letter",
        headers: {
          cookie: toCookieHeader(member.cookieJar),
          "x-workspace-id": householdId,
        },
      });
      expect(memberListRes.statusCode).toBe(403);

      const memberRetryRes = await app.inject({
        method: "POST",
        url: `/api/v1/jobs/${flakyJob.id}/retry`,
        headers: {
          origin,
          cookie: toCookieHeader(member.cookieJar),
          "x-csrf-token": member.csrfToken,
          "x-workspace-id": householdId,
          "idempotency-key": "member-retry-forbidden",
        },
      });
      expect(memberRetryRes.statusCode).toBe(403);

      // Owner lists dead-letter jobs via HTTP -> sees the dead-lettered job
      const ownerListRes = await app.inject({
        method: "GET",
        url: "/api/v1/jobs/dead-letter",
        headers: {
          cookie: toCookieHeader(owner.cookieJar),
          "x-workspace-id": householdId,
        },
      });
      expect(ownerListRes.statusCode).toBe(200);
      const dlqJobs = ownerListRes.json().jobs as Array<{
        id: string;
        status: string;
        attempts: number;
      }>;
      expect(dlqJobs.some((j) => j.id === flakyJob.id && j.status === "dead_letter" && j.attempts === 5)).toBe(true);

      // Direct library helper also lists it
      const directList = await listDeadLetterJobs(ownerCtx, { pool: appPool });
      expect(directList.some((j) => j.id === flakyJob.id)).toBe(true);

      // Fix handler and manually retry via HTTP POST /api/v1/jobs/:id/retry (idempotent!)
      mode = "succeed";
      const retryHeaders = {
        origin,
        cookie: toCookieHeader(owner.cookieJar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdId,
        "idempotency-key": `retry-${flakyJob.id}`,
      };
      const ownerRetryRes = await app.inject({
        method: "POST",
        url: `/api/v1/jobs/${flakyJob.id}/retry`,
        headers: retryHeaders,
      });
      expect(ownerRetryRes.statusCode).toBe(200);
      expect(ownerRetryRes.json().job.status).toBe("pending");
      expect(ownerRetryRes.json().job.attempts).toBe(0);

      // Idempotent replay of the exact same retry request returns 200 without conflict
      const replayRetryRes = await app.inject({
        method: "POST",
        url: `/api/v1/jobs/${flakyJob.id}/retry`,
        headers: retryHeaders,
      });
      expect(replayRetryRes.statusCode).toBe(200);

      // Retried job now succeeds cleanly and commits exactly 1 effect
      await runJob(flakyJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(await listEffectTransactions(householdId, dlqMarker)).toHaveLength(1);

      // Direct retry helper rejects retrying a non-dead-letter job with 409/404
      await expect(
        retryDeadLetterJob(ownerCtx, flakyJob.id, { pool: appPool }),
      ).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      unregDlq();
    }
  }, 30_000);

  it("runs pg-boss worker end-to-end (including superuser fallback dropping to tresorium_worker) and stops fetching / releases locks cleanly on graceful shutdown", async () => {
    const owner = await signUpUser("Owner Shutdown");
    const ownerCtx: Ctx = {
      workspace_id: owner.personalWorkspaceId,
      user_id: owner.userId,
      role: "owner",
    };
    const sharedScope = await loadSharedScope(owner.personalWorkspaceId);
    const accountId = await createSharedAccount(
      ownerCtx,
      sharedScope,
      "Shutdown Checking",
    );

    const e2eMarker = `e2e-${crypto.randomUUID()}`;
    let jobAStartedResolve!: () => void;
    const jobAStarted = new Promise<void>((resolve) => {
      jobAStartedResolve = resolve;
    });
    let jobASawAbort = false;
    let jobBStartedCount = 0;

    const unregE2e = registerJobHandler("test.pgboss_e2e", {
      async commit(tx, exec) {
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             base_amount_minor, base_currency, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, '2026-04-15', -700, 'PLN',
             -700, 'PLN', 'PgBoss E2E', $6::text
           )`,
          [
            exec.scope.workspace_id,
            exec.scope.scope_id,
            exec.scope.owner_user_id,
            exec.scope.visibility,
            exec.resourceId,
            e2eMarker,
          ],
        );
      },
    });

    const unregShutdownA = registerJobHandler("test.shutdown_slow", {
      async prepare(exec) {
        jobAStartedResolve();
        await new Promise<void>((_resolve, reject) => {
          exec.signal.addEventListener(
            "abort",
            () => {
              jobASawAbort = true;
              reject(exec.signal.reason ?? new Error("shutdown_abort"));
            },
            { once: true },
          );
        });
      },
      async commit() {
        // should not commit when aborted on shutdown
      },
    });

    const unregShutdownB = registerJobHandler("test.shutdown_queued", {
      async commit() {
        jobBStartedCount += 1;
      },
    });

    // 1. Test 2-container Docker Compose fallback mode: pass adminPool (superuser connection),
    //    runtime MUST drop to tresorium_worker via SET ROLE and execute end-to-end via pg-boss!
    const fallbackRuntime = createJobRuntime({
      pool: adminPool,
      bootstrapDb: bootstrapPool,
      pollingIntervalSeconds: 0.5,
      outboxPollIntervalMs: 250,
      schedulePollIntervalMs: 60_000,
      localConcurrency: 1,
      supervise: false,
    });

    try {
      await fallbackRuntime.start();
      expect(await fallbackRuntime.verifyWorkerRole()).toBe("tresorium_worker");

      await withScope(
        ownerCtx,
        async (tx) => {
          await enqueue("test.pgboss_e2e", accountId, "e2e-w1", {
            tx,
            scope: sharedScope,
          });
        },
        { pool: appPool },
      );

      await waitForCondition(async () => {
        const rows = await listEffectTransactions(
          owner.personalWorkspaceId,
          e2eMarker,
        );
        return rows.length === 1;
      }, 15_000);
    } finally {
      await fallbackRuntime.stop({ graceful: true, timeoutMs: 2_000 });
    }

    // 2. Test graceful shutdown (SIGTERM / app.close()): stops fetching new jobs & releases locks cleanly!
    const shutdownServer = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      authOptions: false,
      jobs: {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        pollingIntervalSeconds: 0.5,
        outboxPollIntervalMs: 250,
        schedulePollIntervalMs: 60_000,
        localConcurrency: 1,
        shutdownGraceTimeoutMs: 250,
        supervise: false,
      },
    });

    try {
      // Enqueue slow Job A -> wait until worker claims & starts it
      const jobA = await withScope(
        ownerCtx,
        async (tx) => {
          return await enqueueJob("test.shutdown_slow", accountId, "shut-a", {
            tx,
            scope: sharedScope,
          });
        },
        { pool: appPool },
      );

      await jobAStarted;

      // Enqueue Job B while Job A is occupying the single worker slot
      const jobB = await withScope(
        ownerCtx,
        async (tx) => {
          return await enqueueJob("test.shutdown_queued", accountId, "shut-b", {
            tx,
            scope: sharedScope,
          });
        },
        { pool: appPool },
      );

      // Closing Fastify server triggers graceful jobRuntime.stop() (identical to SIGTERM shutdown)
      await shutdownServer.close();
      expect(jobASawAbort).toBe(true);
      expect(jobBStartedCount).toBe(0);

      // Verify Job B was NOT dropped or stuck: a fresh worker starting afterwards completes Job B!
      const recoveryRuntime = createJobRuntime({
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        pollingIntervalSeconds: 0.5,
        outboxPollIntervalMs: 250,
        schedulePollIntervalMs: 60_000,
        localConcurrency: 1,
        supervise: false,
      });
      try {
        await recoveryRuntime.start();
        await waitForCondition(async () => {
          const res = await adminPool.query<{ status: string }>(
            "SELECT status FROM public.job_outbox WHERE id = $1::uuid",
            [jobB.id],
          );
          return res.rows[0]?.status === "completed";
        }, 15_000);
        expect(jobBStartedCount).toBe(1);

        // And Job A is not lost/corrupted (still recoverable, not marked completed)
        const jobAState = await adminPool.query<{ status: string }>(
          "SELECT status FROM public.job_outbox WHERE id = $1::uuid",
          [jobA.id],
        );
        expect(jobAState.rows[0]?.status).not.toBe("completed");
      } finally {
        await recoveryRuntime.stop({ graceful: true, timeoutMs: 2_000 });
      }
    } finally {
      unregE2e();
      unregShutdownA();
      unregShutdownB();
      await shutdownServer.close().catch(() => undefined);
    }
  }, 45_000);

  it("supports pg-boss supervise: true maintenance batches under tresorium_worker without multi-statement row loss", async () => {
    const bossErrors: unknown[] = [];
    const runtime = createJobRuntime({
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      supervise: true,
      outboxPollIntervalMs: 60_000,
      schedulePollIntervalMs: 60_000,
      logger: {
        error: (meta, msg) => {
          bossErrors.push({ meta, msg });
        },
      },
    });

    try {
      await runtime.start({ startWorker: false });
      await runtime.supervise();
      expect(bossErrors).toEqual([]);
    } finally {
      await runtime.stop({ graceful: true, timeoutMs: 2_000 });
    }
  }, 30_000);

  it("isolates job_outbox, job_effects, and job_schedules by scope_id so private and shared scopes never collide or suppress commits", async () => {
    const owner = await signUpUser("Owner ScopeIso");
    const member = await signUpUser("Member ScopeIso");
    const household = await createHouseholdWorkspace(
      owner.userId,
      { name: "Dom ScopeIso" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const householdId = household.workspace.id;
    const ownerCtx = household.ctx;

    const invToken = await invite(ownerCtx, member.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accepted = await acceptInvite(member.userId, invToken, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const memberCtx: Ctx = {
      workspace_id: householdId,
      user_id: member.userId,
      role: accepted.role,
    };

    const loadPrivateScope = async (userId: string): Promise<Scope> => {
      const res = await adminPool.query<{
        id: string;
        workspace_id: string;
        owner_user_id: string;
        visibility: "private";
      }>(
        `SELECT id, workspace_id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid
           AND visibility = 'private'
           AND owner_user_id = $2::uuid
         LIMIT 1`,
        [householdId, userId],
      );
      const row = res.rows[0]!;
      return {
        workspace_id: row.workspace_id,
        scope_id: row.id,
        owner_user_id: row.owner_user_id,
        visibility: row.visibility,
      };
    };

    const sharedScope = await loadSharedScope(householdId);
    const ownerPrivateScope = await loadPrivateScope(owner.userId);
    const memberPrivateScope = await loadPrivateScope(member.userId);

    const sharedAccountId = await createSharedAccount(
      ownerCtx,
      sharedScope,
      "ScopeIso Shared Acc",
    );
    const ownerPrivAccountId = await createSharedAccount(
      ownerCtx,
      ownerPrivateScope,
      "ScopeIso Owner Priv Acc",
    );
    const memberPrivAccountId = await createSharedAccount(
      memberCtx,
      memberPrivateScope,
      "ScopeIso Member Priv Acc",
    );

    const accountByScopeId = new Map<string, string>([
      [sharedScope.scope_id, sharedAccountId],
      [ownerPrivateScope.scope_id, ownerPrivAccountId],
      [memberPrivateScope.scope_id, memberPrivAccountId],
    ]);

    const sharedResourceId = crypto.randomUUID();
    const sharedWindow = "2026-04-20";
    const marker = `scope-iso-${crypto.randomUUID()}`;

    const unregIso = registerJobHandler("test.scope_isolated", {
      async commit(tx, exec) {
        const accountId = accountByScopeId.get(exec.scope.scope_id)!;
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             base_amount_minor, base_currency, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, '2026-04-20', -420, 'PLN',
             -420, 'PLN', $6::text, $7::text
           )`,
          [
            exec.scope.workspace_id,
            exec.scope.scope_id,
            exec.scope.owner_user_id,
            exec.scope.visibility,
            accountId,
            exec.scope.scope_id,
            marker,
          ],
        );
      },
    });

    try {
      // Member enqueues a private job on the EXACT same (kind, resourceId, window) FIRST
      const memberPrivJob = await withScope(
        memberCtx,
        async (tx) =>
          enqueueJob("test.scope_isolated", sharedResourceId, sharedWindow, {
            tx,
            scope: memberPrivateScope,
          }),
        { pool: appPool },
      );

      // Owner enqueues a shared job AND an owner-private job on the EXACT same (kind, resourceId, window)
      const sharedJob = await withScope(
        ownerCtx,
        async (tx) =>
          enqueueJob("test.scope_isolated", sharedResourceId, sharedWindow, {
            tx,
            scope: sharedScope,
          }),
        { pool: appPool },
      );
      const ownerPrivJob = await withScope(
        ownerCtx,
        async (tx) =>
          enqueueJob("test.scope_isolated", sharedResourceId, sharedWindow, {
            tx,
            scope: ownerPrivateScope,
          }),
        { pool: appPool },
      );

      // All three scopes got independent outbox rows (zero cross-scope collision/DoS!)
      expect(new Set([memberPrivJob.id, sharedJob.id, ownerPrivJob.id]).size).toBe(3);

      // Run member's private job FIRST, then owner's shared & private jobs:
      // member's committed effect MUST NOT suppress owner's shared or private commits!
      const resMember = await runJobWithResult(memberPrivJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      const resShared = await runJobWithResult(sharedJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      const resOwnerPriv = await runJobWithResult(ownerPrivJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });

      expect(resMember.outcome).toBe("completed");
      expect(resMember.effectApplied).toBe(true);
      expect(resShared.outcome).toBe("completed");
      expect(resShared.effectApplied).toBe(true);
      expect(resOwnerPriv.outcome).toBe("completed");
      expect(resOwnerPriv.effectApplied).toBe(true);

      const effects = await listEffectTransactions(householdId, marker);
      expect(effects).toHaveLength(3);
      expect(new Set(effects.map((e) => e.payee))).toEqual(
        new Set([
          sharedScope.scope_id,
          ownerPrivateScope.scope_id,
          memberPrivateScope.scope_id,
        ]),
      );

      // Schedules on identical (kind, resourceId, scheduleKey) are also isolated by scope_id
      const schedMember = await withScope(
        memberCtx,
        async (tx) =>
          upsertJobSchedule(
            {
              kind: "test.scope_isolated",
              resourceId: sharedResourceId,
              scheduleKey: "daily-sync",
              intervalSeconds: 3600,
            },
            { tx, scope: memberPrivateScope },
          ),
        { pool: appPool },
      );
      const schedShared = await withScope(
        ownerCtx,
        async (tx) =>
          upsertJobSchedule(
            {
              kind: "test.scope_isolated",
              resourceId: sharedResourceId,
              scheduleKey: "daily-sync",
              intervalSeconds: 3600,
            },
            { tx, scope: sharedScope },
          ),
        { pool: appPool },
      );
      const schedOwnerPriv = await withScope(
        ownerCtx,
        async (tx) =>
          upsertJobSchedule(
            {
              kind: "test.scope_isolated",
              resourceId: sharedResourceId,
              scheduleKey: "daily-sync",
              intervalSeconds: 3600,
            },
            { tx, scope: ownerPrivateScope },
          ),
        { pool: appPool },
      );
      expect(
        new Set([schedMember.id, schedShared.id, schedOwnerPriv.id]).size,
      ).toBe(3);
    } finally {
      unregIso();
    }
  }, 30_000);

  it("never burns retries or strands jobs in retry across SIGTERM, and recovers stale running leases after hard crash", async () => {
    const owner = await signUpUser("Owner UnifiedRetry");
    const ownerCtx: Ctx = {
      workspace_id: owner.personalWorkspaceId,
      user_id: owner.userId,
      role: "owner",
    };
    const sharedScope = await loadSharedScope(owner.personalWorkspaceId);
    const accountId = await createSharedAccount(
      ownerCtx,
      sharedScope,
      "Unified Retry Acc",
    );

    let firstRunStartedResolve!: () => void;
    const firstRunStarted = new Promise<void>((resolve) => {
      firstRunStartedResolve = resolve;
    });
    let phase: "block_for_sigterm" | "fail_real" = "block_for_sigterm";
    let realFailureCalls = 0;

    const unregUnified = registerJobHandler("test.sigterm_then_5_fails", {
      async prepare(exec) {
        if (phase === "block_for_sigterm") {
          firstRunStartedResolve();
          await new Promise<void>((_resolve, reject) => {
            exec.signal.addEventListener(
              "abort",
              () => reject(exec.signal.reason ?? new Error("aborted")),
              { once: true },
            );
          });
        }
        realFailureCalls += 1;
        throw new Error(`REAL_FAILURE_${realFailureCalls}`);
      },
      async commit() {
        // intentionally never succeeds
      },
    });

    const staleMarker = `stale-lease-${crypto.randomUUID()}`;
    const unregStale = registerJobHandler("test.stale_lease_recover", {
      async commit(tx, exec) {
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             base_amount_minor, base_currency, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, '2026-04-21', -555, 'PLN',
             -555, 'PLN', 'Stale Recovery', $6::text
           )`,
          [
            exec.scope.workspace_id,
            exec.scope.scope_id,
            exec.scope.owner_user_id,
            exec.scope.visibility,
            exec.resourceId,
            staleMarker,
          ],
        );
      },
    });

    const runtime1 = createJobRuntime({
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      pollingIntervalSeconds: 0.5,
      outboxPollIntervalMs: 100,
      schedulePollIntervalMs: 60_000,
      retryBaseDelayMs: 100,
      retryMaxDelayMs: 120,
      shutdownGraceTimeoutMs: 100,
      shutdownRequeueDelayMs: 50,
      localConcurrency: 1,
      supervise: false,
    });

    const runtime2 = createJobRuntime({
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      pollingIntervalSeconds: 0.5,
      outboxPollIntervalMs: 100,
      schedulePollIntervalMs: 60_000,
      retryBaseDelayMs: 100,
      retryMaxDelayMs: 120,
      localConcurrency: 1,
      supervise: false,
    });

    try {
      await runtime1.start();

      const job = await withScope(
        ownerCtx,
        async (tx) =>
          enqueueJob("test.sigterm_then_5_fails", accountId, "sigterm-5", {
            tx,
            scope: sharedScope,
            maxAttempts: 5,
          }),
        { pool: appPool },
      );

      // Wait until active worker starts processing, then trigger graceful SIGTERM stop
      await firstRunStarted;
      await runtime1.stop({ graceful: true, timeoutMs: 100 });

      // SIGTERM MUST NOT burn any of the 5 attempts
      const afterSigterm = await adminPool.query<{
        status: string;
        attempts: number;
      }>("SELECT status, attempts FROM public.job_outbox WHERE id = $1::uuid", [
        job.id,
      ]);
      expect(afterSigterm.rows[0]?.status).toBe("retry");
      expect(afterSigterm.rows[0]?.attempts).toBe(0);

      // Switch handler to real failures and start fresh runtime -> must deliver ALL 5 real attempts
      // and transition cleanly to dead_letter (NEVER stranded in 'retry')!
      phase = "fail_real";
      await runtime2.start();

      await waitForCondition(async () => {
        const res = await adminPool.query<{ status: string }>(
          "SELECT status FROM public.job_outbox WHERE id = $1::uuid",
          [job.id],
        );
        return res.rows[0]?.status === "dead_letter";
      }, 20_000);

      const finalState = await adminPool.query<{
        status: string;
        attempts: number;
      }>("SELECT status, attempts FROM public.job_outbox WHERE id = $1::uuid", [
        job.id,
      ]);
      expect(finalState.rows[0]?.status).toBe("dead_letter");
      expect(finalState.rows[0]?.attempts).toBe(5);
      expect(realFailureCalls).toBe(5);

      // Simulate hard process crash mid-execution (status='running' with expired lease_expires_at) ->
      // runtime2 outbox relay MUST automatically reclaim & complete it!
      const staleJob = await withScope(
        ownerCtx,
        async (tx) =>
          enqueueJob("test.stale_lease_recover", accountId, "stale-w1", {
            tx,
            scope: sharedScope,
            runtime: null,
          }),
        { pool: appPool },
      );
      await adminPool.query(
        `UPDATE public.job_outbox
         SET status = 'running',
             started_at = now() - interval '2 minutes',
             lease_expires_at = now() - interval '1 second'
         WHERE id = $1::uuid`,
        [staleJob.id],
      );

      await waitForCondition(async () => {
        const res = await adminPool.query<{ status: string }>(
          "SELECT status FROM public.job_outbox WHERE id = $1::uuid",
          [staleJob.id],
        );
        return res.rows[0]?.status === "completed";
      }, 15_000);
      expect(
        await listEffectTransactions(owner.personalWorkspaceId, staleMarker),
      ).toHaveLength(1);
    } finally {
      unregUnified();
      unregStale();
      await runtime1.stop({ graceful: true, timeoutMs: 2_000 });
      await runtime2.stop({ graceful: true, timeoutMs: 2_000 });
    }
  }, 45_000);

  it("fences concurrent runJob executions via atomic claim & revision guard so stale workers cannot duplicate prepare() or clobber completed state", async () => {
    const owner = await signUpUser("Owner Fence");
    const ownerCtx: Ctx = {
      workspace_id: owner.personalWorkspaceId,
      user_id: owner.userId,
      role: "owner",
    };
    const sharedScope = await loadSharedScope(owner.personalWorkspaceId);
    const accountId = await createSharedAccount(
      ownerCtx,
      sharedScope,
      "Fence Acc",
    );

    // 1. True concurrent Promise.all: only ONE worker executes prepare()+commit(), other gets already_running
    const concurrentMarker = `conc-${crypto.randomUUID()}`;
    let concurrentPrepareCalls = 0;
    const unregConc = registerJobHandler("test.concurrent_fence", {
      async prepare() {
        concurrentPrepareCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 120));
        return { ok: true };
      },
      async commit(tx, exec) {
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             base_amount_minor, base_currency, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, '2026-04-22', -333, 'PLN',
             -333, 'PLN', 'Concurrent Fence', $6::text
           )`,
          [
            exec.scope.workspace_id,
            exec.scope.scope_id,
            exec.scope.owner_user_id,
            exec.scope.visibility,
            exec.resourceId,
            concurrentMarker,
          ],
        );
      },
    });

    // 2. Stale-worker clobber guard: Worker 1 lease expires while stalled -> Worker 2 completes ->
    //    Worker 1 wakes up and fails -> revision fence MUST preserve terminal 'completed'!
    const clobberMarker = `clobber-${crypto.randomUUID()}`;
    let worker1EnteredResolve!: () => void;
    const worker1Entered = new Promise<void>((resolve) => {
      worker1EnteredResolve = resolve;
    });
    let releaseWorker1!: () => void;
    const worker1Gate = new Promise<void>((resolve) => {
      releaseWorker1 = resolve;
    });
    let clobberRunCount = 0;

    const unregClobber = registerJobHandler("test.stale_clobber_guard", {
      async prepare() {
        clobberRunCount += 1;
        if (clobberRunCount === 1) {
          worker1EnteredResolve();
          await worker1Gate;
          throw new Error("STALE_WORKER_1_LATE_FAILURE");
        }
        return { winner: "worker2" };
      },
      async commit(tx, exec) {
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             base_amount_minor, base_currency, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, '2026-04-22', -444, 'PLN',
             -444, 'PLN', 'Worker 2 Winner', $6::text
           )`,
          [
            exec.scope.workspace_id,
            exec.scope.scope_id,
            exec.scope.owner_user_id,
            exec.scope.visibility,
            exec.resourceId,
            clobberMarker,
          ],
        );
      },
    });

    try {
      const concJob = await withScope(
        ownerCtx,
        async (tx) =>
          enqueueJob("test.concurrent_fence", accountId, "conc-w1", {
            tx,
            scope: sharedScope,
          }),
        { pool: appPool },
      );

      const [r1, r2] = await Promise.all([
        runJobWithResult(concJob.id, {
          pool: workerPool,
          bootstrapDb: bootstrapPool,
        }),
        runJobWithResult(concJob.id, {
          pool: workerPool,
          bootstrapDb: bootstrapPool,
        }),
      ]);

      const outcomes = [r1.outcome, r2.outcome].sort();
      expect(outcomes).toEqual(["already_running", "completed"]);
      expect(concurrentPrepareCalls).toBe(1);
      expect(
        await listEffectTransactions(owner.personalWorkspaceId, concurrentMarker),
      ).toHaveLength(1);

      // Now test stale-worker clobber protection
      const clobberJob = await withScope(
        ownerCtx,
        async (tx) =>
          enqueueJob("test.stale_clobber_guard", accountId, "clobber-w1", {
            tx,
            scope: sharedScope,
          }),
        { pool: appPool },
      );

      const worker1Promise = runJobWithResult(clobberJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        leaseMs: 60,
      });

      await worker1Entered;
      // Wait for Worker 1's lease to expire
      await new Promise((resolve) => setTimeout(resolve, 110));

      // Worker 2 reclaims and completes cleanly
      const worker2Res = await runJobWithResult(clobberJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(worker2Res.outcome).toBe("completed");
      expect(worker2Res.effectApplied).toBe(true);

      // Now release stalled Worker 1 so it fails and attempts transition_job_state
      releaseWorker1();
      await worker1Promise;

      const finalRow = await adminPool.query<{
        status: string;
        last_error: string | null;
      }>(
        "SELECT status, last_error FROM public.job_outbox WHERE id = $1::uuid",
        [clobberJob.id],
      );
      expect(finalRow.rows[0]?.status).toBe("completed");
      expect(finalRow.rows[0]?.last_error).toBeNull();
      expect(
        await listEffectTransactions(owner.personalWorkspaceId, clobberMarker),
      ).toHaveLength(1);
    } finally {
      unregConc();
      unregClobber();
    }
  }, 30_000);

  it("never leaks raw secrets, auth headers, cookies, tokens, emails, or stack traces into pgboss.job.output or job_outbox.last_error", async () => {
    const owner = await signUpUser("Owner Sanitize");
    const ownerCtx: Ctx = {
      workspace_id: owner.personalWorkspaceId,
      user_id: owner.userId,
      role: "owner",
    };
    const sharedScope = await loadSharedScope(owner.personalWorkspaceId);
    const accountId = await createSharedAccount(
      ownerCtx,
      sharedScope,
      "Sanitize Acc",
    );

    const secretBearer = "super-secret-jwt-token-98765";
    const secretCookie = "ultra-secret-cookie-54321";
    const secretApiKey = "secret-api-key-99999";
    const secretPat = "trs_pat_secretpersonalaccesstoken12345";
    const secretEmail = "sensitive.user@private-bank.test";
    const secretCause = "RAW_CAUSE_HEADER_DUMP_SECRET_42";

    const unregLeaky = registerJobHandler("test.leaky_error", {
      async prepare() {
        const rawErr = new Error(
          `Upstream 502 Authorization: Bearer ${secretBearer} Cookie: sid=${secretCookie} X-Api-Key: ${secretApiKey} token=${secretPat} user=${secretEmail}`,
          { cause: new Error(secretCause) },
        );
        throw rawErr;
      },
      async commit() {
        // never reached
      },
    });

    const runtime = createJobRuntime({
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      pollingIntervalSeconds: 0.5,
      outboxPollIntervalMs: 100,
      schedulePollIntervalMs: 60_000,
      localConcurrency: 1,
      supervise: false,
    });

    try {
      await runtime.start();

      const leakyJob = await withScope(
        ownerCtx,
        async (tx) =>
          enqueueJob("test.leaky_error", accountId, "leaky-w1", {
            tx,
            scope: sharedScope,
            maxAttempts: 1,
          }),
        { pool: appPool },
      );

      await waitForCondition(async () => {
        const outboxRes = await adminPool.query<{ status: string }>(
          "SELECT status FROM public.job_outbox WHERE id = $1::uuid",
          [leakyJob.id],
        );
        if (outboxRes.rows[0]?.status !== "dead_letter") {
          return false;
        }
        const bossRes = await adminPool.query<{ state: string }>(
          `SELECT state
           FROM pgboss.job
           WHERE name = $1::text
             AND data->>'jobId' = $2::text`,
          [runtime.queueName, leakyJob.id],
        );
        return bossRes.rows.some((r) => r.state === "failed");
      }, 15_000);

      const outboxRow = await adminPool.query<{ last_error: string | null }>(
        "SELECT last_error FROM public.job_outbox WHERE id = $1::uuid",
        [leakyJob.id],
      );
      const bossRows = await adminPool.query<{ output: unknown }>(
        `SELECT output
         FROM pgboss.job
         WHERE name = $1::text
           AND data->>'jobId' = $2::text`,
        [runtime.queueName, leakyJob.id],
      );
      expect(bossRows.rows.length).toBeGreaterThanOrEqual(1);

      const serializedOutbox = outboxRow.rows[0]?.last_error ?? "";
      const serializedBoss = JSON.stringify(bossRows.rows.map((r) => r.output));

      for (const secret of [
        secretBearer,
        secretCookie,
        secretApiKey,
        secretPat,
        secretEmail,
        secretCause,
        "commit_job_once.test.ts",
      ]) {
        expect(serializedOutbox).not.toContain(secret);
        expect(serializedBoss).not.toContain(secret);
      }
      expect(serializedOutbox).toContain("[redacted]");
      expect(serializedBoss).toContain("[redacted]");
    } finally {
      unregLeaky();
      await runtime.stop({ graceful: true, timeoutMs: 2_000 });
    }
  }, 30_000);

  it("does not duplicate live queued pgboss.job entries under backlog/downtime and fences stale deliveries so retry backoff is preserved", async () => {
    const owner = await signUpUser("Owner BacklogBackoff");
    const ownerCtx: Ctx = {
      workspace_id: owner.personalWorkspaceId,
      user_id: owner.userId,
      role: "owner",
    };
    const sharedScope = await loadSharedScope(owner.personalWorkspaceId);
    const accountId = await createSharedAccount(
      ownerCtx,
      sharedScope,
      "Backlog Backoff Acc",
    );

    let handlerCalls = 0;
    const unregBacklog = registerJobHandler("test.backlog_backoff", {
      async prepare() {
        handlerCalls += 1;
        throw new Error(`TRANSIENT_BACKOFF_${handlerCalls}`);
      },
      async commit() {
        // intentionally fails on attempt 1 to enter exponential backoff
      },
    });

    const relayOnlyRuntime = createJobRuntime({
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      pollingIntervalSeconds: 0.5,
      outboxPollIntervalMs: 60_000,
      schedulePollIntervalMs: 60_000,
      retryBaseDelayMs: 60_000,
      retryMaxDelayMs: 60_000,
      supervise: false,
    });

    const workerRuntime = createJobRuntime({
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      pollingIntervalSeconds: 0.5,
      outboxPollIntervalMs: 60_000,
      schedulePollIntervalMs: 60_000,
      retryBaseDelayMs: 60_000,
      retryMaxDelayMs: 60_000,
      localConcurrency: 1,
      supervise: false,
    });

    try {
      await relayOnlyRuntime.start({ startWorker: false });

      // 1. Enqueue and dispatch job to pg-boss (without worker polling -> stays queued 'created')
      const job = await withScope(
        ownerCtx,
        async (tx) =>
          enqueueJob("test.backlog_backoff", accountId, "backlog-w1", {
            tx,
            scope: sharedScope,
            maxAttempts: 5,
            timeoutMs: 1_000,
            runtime: null,
          }),
        { pool: appPool },
      );

      expect(await relayOnlyRuntime.flushOutbox()).toBeGreaterThanOrEqual(1);

      const initialBoss = await adminPool.query<{ id: string; state: string }>(
        `SELECT id, state
         FROM pgboss.job
         WHERE name = $1::text
           AND data->>'jobId' = $2::text`,
        [relayOnlyRuntime.queueName, job.id],
      );
      expect(initialBoss.rows).toHaveLength(1);
      expect(initialBoss.rows[0]?.state).toBe("created");
      const firstBossId = initialBoss.rows[0]!.id;

      // Simulate heavy queue backlog or worker outage far exceeding leaseMs (10+ minutes old)
      await adminPool.query(
        `UPDATE public.job_outbox
         SET dispatched_at = now() - interval '10 minutes',
             lease_expires_at = now() - interval '5 minutes'
         WHERE id = $1::uuid`,
        [job.id],
      );

      // Re-flushing outbox & direct dispatch MUST NOT duplicate the live queued pgboss.job!
      expect(await relayOnlyRuntime.flushOutbox()).toBe(0);
      expect(await relayOnlyRuntime.dispatchJobId(job.id)).toBe(false);

      const bossAfterBacklogFlush = await adminPool.query<{ id: string }>(
        `SELECT id
         FROM pgboss.job
         WHERE name = $1::text
           AND data->>'jobId' = $2::text`,
        [relayOnlyRuntime.queueName, job.id],
      );
      expect(bossAfterBacklogFlush.rows).toHaveLength(1);

      // 2. If the dispatched pgboss.job actually died/failed while outbox stayed 'dispatched',
      //    flushOutbox() DOES cleanly recover and dispatch a replacement delivery!
      await adminPool.query(
        `UPDATE pgboss.job
         SET state = 'failed'
         WHERE name = $1::text
           AND id = $2::uuid`,
        [relayOnlyRuntime.queueName, firstBossId],
      );
      expect(await relayOnlyRuntime.flushOutbox()).toBe(1);

      const bossAfterOrphanRecovery = await adminPool.query<{
        id: string;
        state: string;
      }>(
        `SELECT id, state
         FROM pgboss.job
         WHERE name = $1::text
           AND data->>'jobId' = $2::text
         ORDER BY created_on ASC`,
        [relayOnlyRuntime.queueName, job.id],
      );
      expect(bossAfterOrphanRecovery.rows).toHaveLength(2);
      const secondBossId = bossAfterOrphanRecovery.rows[1]!.id;
      expect(secondBossId).not.toBe(firstBossId);
      expect(bossAfterOrphanRecovery.rows[1]?.state).toBe("created");

      // 3. Stale delivery fencing & backoff preservation:
      //    Run delivery #2 -> fails once -> enters status='retry' with ~30-60s future available_at.
      //    Then inject & process a stale duplicate pgboss.job delivery immediately ->
      //    MUST be rejected as stale_delivery with ZERO extra handler calls and ZERO burned attempts!
      const attempt1 = await runJobWithResult(job.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        pgbossJobId: secondBossId,
        retryBaseDelayMs: 60_000,
        retryMaxDelayMs: 60_000,
      });
      expect(attempt1.outcome).toBe("retry_scheduled");
      expect(attempt1.attempts).toBe(1);
      expect(handlerCalls).toBe(1);

      // Direct stale delivery with old pgboss_job_id or random UUID is rejected with 0 calls
      const staleOld = await runJobWithResult(job.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        pgbossJobId: firstBossId,
      });
      expect(staleOld.outcome).toBe("stale_delivery");
      expect(handlerCalls).toBe(1);

      // Even if a stale delivery somehow matched pgboss_job_id while available_at is still in future,
      // claim_job_for_execution STILL refuses to bypass backoff!
      const fakeMatchingBossId = crypto.randomUUID();
      await adminPool.query(
        `UPDATE public.job_outbox
         SET pgboss_job_id = $2::uuid
         WHERE id = $1::uuid`,
        [job.id, fakeMatchingBossId],
      );
      const earlyRetryBlocked = await runJobWithResult(job.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        pgbossJobId: fakeMatchingBossId,
      });
      expect(earlyRetryBlocked.outcome).toBe("stale_delivery");
      expect(handlerCalls).toBe(1);

      // Restore pgboss_job_id = NULL (normal retry state) and inject a queued duplicate in pgboss.job
      // consumed by a live workerRuntime -> worker discards it cleanly without burning attempts!
      await adminPool.query(
        `UPDATE public.job_outbox
         SET pgboss_job_id = NULL
         WHERE id = $1::uuid`,
        [job.id],
      );
      const staleQueuedBossId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO pgboss.job (id, name, data, state, retry_limit, retry_delay, retry_backoff, expire_seconds)
         VALUES ($1::uuid, $2::text, jsonb_build_object('jobId', $3::text), 'created', 0, 0, false, 60)`,
        [staleQueuedBossId, workerRuntime.queueName, job.id],
      );

      await relayOnlyRuntime.stop({ graceful: true, timeoutMs: 2_000 });
      await workerRuntime.start();

      // Wait until the live worker consumes both leftover created rows (secondBossId + staleQueuedBossId)
      await waitForCondition(async () => {
        const res = await adminPool.query<{ state: string }>(
          `SELECT state
           FROM pgboss.job
           WHERE name = $1::text
             AND id = $2::uuid`,
          [workerRuntime.queueName, staleQueuedBossId],
        );
        return res.rows[0]?.state === "completed";
      }, 15_000);

      // Handler MUST NOT have run again; outbox MUST still be in 'retry' at attempts=1!
      expect(handlerCalls).toBe(1);
      const outboxAfterStaleConsume = await adminPool.query<{
        status: string;
        attempts: number;
      }>("SELECT status, attempts FROM public.job_outbox WHERE id = $1::uuid", [
        job.id,
      ]);
      expect(outboxAfterStaleConsume.rows[0]?.status).toBe("retry");
      expect(outboxAfterStaleConsume.rows[0]?.attempts).toBe(1);
    } finally {
      unregBacklog();
      await relayOnlyRuntime.stop({ graceful: true, timeoutMs: 2_000 });
      await workerRuntime.stop({ graceful: true, timeoutMs: 2_000 });
    }
  }, 30_000);
});
