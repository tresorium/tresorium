import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import {
  CONTRACT_REMIND_JOB_KIND,
  contractDue,
  enqueueContractReminderJob,
  reminderDays,
} from "../../apps/api/src/contractJobs.js";
import {
  createContract,
  createContractPayment,
  updateContract,
  updateContractReminders,
} from "../../apps/api/src/contracts.js";
import { computeForecast, deleteScheduledFlow } from "../../apps/api/src/forecast.js";
import {
  acceptInvite,
  changeRole,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  CONTRACT_REMIND_SCHEDULE_KEY,
  createJobRuntime,
  runJobWithResult,
  syncContractRemindSchedule,
} from "../../apps/api/src/jobs.js";
import {
  createFlowOccurrence,
  loadDueWithMeta,
  matchFlowOccurrence,
} from "../../apps/api/src/occurrences.js";
import { buildServer } from "../../apps/api/src/server.js";
import { loadSubscriptionDue } from "../../apps/api/src/subscriptions.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  buildOpenApiDocument,
  serializeOpenApiDocument,
} from "../../packages/contracts/src/index.js";
import {
  CONTRACT_PAYMENT_CADENCES,
  type Ctx,
  type Day,
  type Deadline,
  DEFAULT_CONTRACT_REMINDER_LAST_OFFSETS,
  DEFAULT_CONTRACT_REMINDER_OPEN_OFFSETS,
  filterPlannedDue,
  ForbiddenError,
  mergeDue,
  post,
  type Scope,
  setEnabledModules,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { assertM3v2Namespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";
import { checkWave } from "./wave.js";

function extractSetCookies(
  headers: Record<string, string | string[] | number | undefined>,
): string[] {
  const raw = headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(setCookies: readonly string[]): void {
    for (const raw of setCookies) {
      const firstPart = raw.split(";")[0]?.trim();
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      const lower = raw.toLowerCase();
      if (
        value === "" ||
        lower.includes("max-age=0") ||
        lower.includes("expires=thu, 01 jan 1970")
      ) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

describe("M3v2-26 · Pure reminderDays calendar math", () => {
  it("computes default 45d before open and 30/7/0d before last sorted ascending", () => {
    const d: Deadline = {
      id: "11111111-1111-4111-8111-111111111111",
      opens: "2027-03-01",
      last: "2027-03-31",
      renewal: { minor: 120_000n, currency: "PLN" },
    };

    expect(
      reminderDays(d, {
        open: [...DEFAULT_CONTRACT_REMINDER_OPEN_OFFSETS],
        last: [...DEFAULT_CONTRACT_REMINDER_LAST_OFFSETS],
      }),
    ).toEqual(["2027-01-15", "2027-03-01", "2027-03-24", "2027-03-31"]);
  });

  it("deduplicates when an open offset and last offset land on the exact same calendar day", () => {
    const d: Deadline = {
      id: "22222222-2222-4222-8222-222222222222",
      opens: "2027-03-01",
      last: "2027-03-31",
      renewal: null,
    };

    expect(reminderDays(d, { open: [0], last: [30] })).toEqual(["2027-03-01"]);
  });

  it("generates only open reminder days when d.last is null (manual without override)", () => {
    const d: Deadline = {
      id: "33333333-3333-4333-8333-333333333333",
      opens: "2027-03-01",
      last: null,
      renewal: null,
    };

    expect(reminderDays(d, { open: [45, 7], last: [30, 7, 0] })).toEqual([
      "2027-01-15",
      "2027-02-22",
    ]);
  });
});

describe("M3v2-26 · Contract reminders worker (pg-boss), shared flow_occurrences & obligation end", () => {
  const ORIGIN = "http://localhost:3526";
  const RP_ID = "localhost";

  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(46);

    adminPool = db.createPool(db.connectionString);
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
    );

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  function buildAuthOptions(): AuthOptions {
    return {
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
      rpID: RP_ID,
      rpName: "Tresorium",
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      keyring,
      freshAgeSeconds: 300,
      rateLimitEnabled: false,
    };
  }

  async function createApp() {
    return buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      workerPool,
      verifyMigrations: false,
      rateLimit: false,
      authOptions: buildAuthOptions(),
      keyring,
    });
  }

  async function signUpOwner(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
  ) {
    const email = `${label}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Tr3s0rium!M3v226-${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
      },
      payload: { name: `Owner ${label}`, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(signUpRes.headers));
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { origin: ORIGIN, cookie: jar.header() },
    });
    expect(csrfRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(csrfRes.headers));
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    const wsRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
      [userId],
    );
    const workspaceId = wsRes.rows[0]!.id;

    const scopesRes = await adminPool.query<{
      id: string;
      visibility: "private" | "shared";
      owner_user_id: string;
    }>(
      "SELECT id, visibility, owner_user_id FROM public.scopes WHERE workspace_id = $1::uuid",
      [workspaceId],
    );
    const privateScope = scopesRes.rows.find((s) => s.visibility === "private")!;
    const sharedScope = scopesRes.rows.find((s) => s.visibility === "shared")!;

    return {
      userId,
      email,
      password,
      workspaceId,
      privateScopeId: privateScope.id,
      sharedScopeId: sharedScope.id,
      privateScope: {
        workspace_id: workspaceId,
        scope_id: privateScope.id,
        owner_user_id: privateScope.owner_user_id,
        visibility: "private" as const,
      } satisfies Scope,
      sharedScope: {
        workspace_id: workspaceId,
        scope_id: sharedScope.id,
        owner_user_id: sharedScope.owner_user_id,
        visibility: "shared" as const,
      } satisfies Scope,
      jar,
      csrfToken,
      ctx: {
        workspace_id: workspaceId,
        user_id: userId,
        role: "owner" as const,
      } satisfies Ctx,
    };
  }

  it("publishes exactly 1 alert on duplicate contracts.remind job runs, updates offsets via PUT /contracts/:id/reminders, cancels stale revisions, and blocks disabled module & role revocation", async () => {
    const app = await createApp();
    try {
      const owner = await signUpOwner(app, "remind-idem");

      // Enable contracts + household
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "enable-contracts-26-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["contracts", "household"] },
      });
      expect(enableRes.statusCode).toBe(200);

      // Create verified policy with opens 2027-03-01 and last 2027-03-31 (endsOn 2027-04-30, 1 month)
      const createRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "create-policy-26-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "Home Policy 2027",
          provider: "PZU",
          kind: "home_insurance",
          startsOn: "2026-05-01",
          endsOn: "2027-04-30",
          autoRenew: true,
          renewalMinor: "120000",
          renewalCurrency: "PLN",
          noticeOpens: "2027-03-01",
          noticeUnit: "months",
          noticeCount: 1,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = (
        createRes.json() as {
          contract: {
            id: string;
            revision: string;
            noticeDeadline: string | null;
            reminderOpenOffsets: number[];
            reminderLastOffsets: number[];
          };
        }
      ).contract;
      expect(created.noticeDeadline).toBe("2027-03-30");

      // Override deadline explicitly to 2027-03-31 so default reminderDays = ['2027-01-15','2027-03-01','2027-03-24','2027-03-31']
      const patchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/contracts/${created.id}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "patch-policy-26-1",
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: created.revision,
          noticeOverride: "2027-03-31",
        },
      });
      expect(patchRes.statusCode).toBe(200);
      const rev2Contract = (
        patchRes.json() as { contract: { id: string; revision: string; noticeDeadline: string | null } }
      ).contract;
      expect(rev2Contract.noticeDeadline).toBe("2027-03-31");

      // Enqueue TWO separate contracts.remind jobs for the exact same contract/window/day (2027-01-15)
      const job1 = await withScope(
        owner.ctx,
        (tx) =>
          enqueueContractReminderJob(tx, owner.privateScope, {
            contractId: created.id,
            expectedRevision: BigInt(rev2Contract.revision),
            asOfDay: "2027-01-15",
            dedupeSuffix: "run1",
          }),
        { pool: appPool },
      );
      const job2 = await withScope(
        owner.ctx,
        (tx) =>
          enqueueContractReminderJob(tx, owner.privateScope, {
            contractId: created.id,
            expectedRevision: BigInt(rev2Contract.revision),
            asOfDay: "2027-01-15",
            dedupeSuffix: "run2",
          }),
        { pool: appPool },
      );
      expect(job1.kind).toBe(CONTRACT_REMIND_JOB_KIND);
      expect(job2.id).not.toBe(job1.id);

      // Run BOTH jobs via pg-boss / worker executor -> must produce EXACTLY 1 sent alert for 2027-01-15!
      const res1 = await runJobWithResult(job1.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(res1.outcome).toBe("completed");
      const res2 = await runJobWithResult(job2.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(res2.outcome).toBe("completed");

      const sentAlertsRes = await adminPool.query<{
        id: string;
        remind_on: string;
        status: string;
        contract_revision: string;
      }>(
        `SELECT id, remind_on::text AS remind_on, status, contract_revision::text AS contract_revision
         FROM public.contract_reminders
         WHERE contract_id = $1::uuid
           AND status = 'sent'
         ORDER BY remind_on ASC`,
        [created.id],
      );
      expect(sentAlertsRes.rows).toHaveLength(1);
      expect(sentAlertsRes.rows[0]!.remind_on).toBe("2027-01-15");

      // Scheduled future reminders (2027-03-01, 2027-03-24, 2027-03-31) exist at rev2
      const scheduledBeforePut = await adminPool.query<{
        remind_on: string;
        status: string;
      }>(
        `SELECT remind_on::text AS remind_on, status
         FROM public.contract_reminders
         WHERE contract_id = $1::uuid
           AND status = 'scheduled'
         ORDER BY remind_on ASC`,
        [created.id],
      );
      expect(scheduledBeforePut.rows.map((r) => r.remind_on)).toEqual([
        "2027-03-01",
        "2027-03-24",
        "2027-03-31",
      ]);

      // Enqueue a stale-revision job (rev2) for 2027-03-24 BEFORE updating offsets
      const staleJob = await withScope(
        owner.ctx,
        (tx) =>
          enqueueContractReminderJob(tx, owner.privateScope, {
            contractId: created.id,
            expectedRevision: BigInt(rev2Contract.revision),
            asOfDay: "2027-03-24",
            dedupeSuffix: "stale-rev",
          }),
        { pool: appPool },
      );

      // Update custom offsets via PUT /api/v1/contracts/:id/reminders -> bumps revision & cancels old scheduled reminders!
      const putRemRes = await app.inject({
        method: "PUT",
        url: `/api/v1/contracts/${created.id}/reminders`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "put-reminders-26-1",
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: rev2Contract.revision,
          openOffsets: [10],
          lastOffsets: [14, 3],
        },
      });
      expect(putRemRes.statusCode).toBe(200);
      const rev3Contract = (
        putRemRes.json() as {
          contract: {
            revision: string;
            reminderOpenOffsets: number[];
            reminderLastOffsets: number[];
            reminders: Array<{ remindOn: string; status: string; contractRevision: string }>;
          };
        }
      ).contract;
      expect(rev3Contract.reminderOpenOffsets).toEqual([10]);
      expect(rev3Contract.reminderLastOffsets).toEqual([14, 3]);
      expect(BigInt(rev3Contract.revision)).toBeGreaterThan(
        BigInt(rev2Contract.revision),
      );

      // All rev2 'scheduled' reminders MUST be cancelled!
      const cancelledOldRes = await adminPool.query<{ remind_on: string }>(
        `SELECT remind_on::text AS remind_on
         FROM public.contract_reminders
         WHERE contract_id = $1::uuid
           AND contract_revision = $2::bigint
           AND status = 'cancelled'
         ORDER BY remind_on ASC`,
        [created.id, rev2Contract.revision],
      );
      expect(cancelledOldRes.rows.map((r) => r.remind_on)).toEqual([
        "2027-03-01",
        "2027-03-24",
        "2027-03-31",
      ]);

      // Executing the stale rev2 job MUST NOT publish the old 2027-03-24 alert!
      await runJobWithResult(staleJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      // Even a fresh outbox job carrying stale expectedRevision=rev2 is fenced inside evaluateContractReminders!
      const staleDirectJob = await withScope(
        owner.ctx,
        (tx) =>
          enqueueContractReminderJob(tx, owner.privateScope, {
            contractId: created.id,
            expectedRevision: BigInt(rev2Contract.revision),
            asOfDay: "2027-03-17",
            dedupeSuffix: "stale-rev2-direct",
          }),
        { pool: appPool },
      );
      await runJobWithResult(staleDirectJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      const checkStaleSent = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.contract_reminders
         WHERE contract_id = $1::uuid
           AND remind_on IN ('2027-03-24'::date, '2027-03-17'::date)
           AND status = 'sent'`,
        [created.id],
      );
      expect(checkStaleSent.rows).toHaveLength(0);

      // Dismissing an active 'sent' reminder via HTTP transitions it to 'dismissed'
      const sentAlertId = sentAlertsRes.rows[0]!.id;
      const dismissRes = await app.inject({
        method: "POST",
        url: `/api/v1/contracts/${created.id}/reminders/${sentAlertId}/dismiss`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "dismiss-reminder-26-1",
        },
      });
      expect(dismissRes.statusCode).toBe(200);
      const dismissedContract = (
        dismissRes.json() as {
          contract: { reminders: Array<{ id: string; status: string }> };
        }
      ).contract;
      expect(
        dismissedContract.reminders.find((r) => r.id === sentAlertId)?.status,
      ).toBe("dismissed");

      // New rev3 scheduled days should reflect custom offsets:
      // opens 2027-03-01 - 10 = 2027-02-19, last 2027-03-31 - 14 = 2027-03-17, - 3 = 2027-03-28
      const newScheduledRes = await adminPool.query<{ remind_on: string }>(
        `SELECT remind_on::text AS remind_on
         FROM public.contract_reminders
         WHERE contract_id = $1::uuid
           AND contract_revision = $2::bigint
           AND status = 'scheduled'
         ORDER BY remind_on ASC`,
        [created.id, rev3Contract.revision],
      );
      expect(newScheduledRes.rows.map((r) => r.remind_on)).toEqual([
        "2027-02-19",
        "2027-03-17",
        "2027-03-28",
      ]);

      // Unverified OCR suggestion MUST NOT fire automated alerts until verified
      const ocrContractRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "create-ocr-unverified-26",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "OCR Suggested Policy",
          kind: "auto_insurance",
          startsOn: "2026-05-01",
          endsOn: "2027-04-30",
          noticeOpens: "2027-03-01",
          noticeUnit: "days",
          noticeCount: 30,
          suggestionSource: "ocr",
        },
      });
      expect(ocrContractRes.statusCode).toBe(201);
      const ocrContract = (
        ocrContractRes.json() as { contract: { id: string; revision: string; verified: boolean } }
      ).contract;
      expect(ocrContract.verified).toBe(false);

      const ocrJob = await withScope(
        owner.ctx,
        (tx) =>
          enqueueContractReminderJob(tx, owner.privateScope, {
            contractId: ocrContract.id,
            expectedRevision: BigInt(ocrContract.revision),
            asOfDay: "2027-03-31",
            dedupeSuffix: "ocr-check",
          }),
        { pool: appPool },
      );
      await runJobWithResult(ocrJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      const ocrSent = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.contract_reminders WHERE contract_id = $1::uuid AND status = 'sent'`,
        [ocrContract.id],
      );
      expect(ocrSent.rows).toHaveLength(0);

      // Disabling contracts module blocks BOTH HTTP PUT /reminders (403) AND contracts.remind worker publishing!
      const jobBeforeDisable = await withScope(
        owner.ctx,
        (tx) =>
          enqueueContractReminderJob(tx, owner.privateScope, {
            contractId: created.id,
            expectedRevision: BigInt(rev3Contract.revision),
            asOfDay: "2027-03-28",
            dedupeSuffix: "before-disable",
          }),
        { pool: appPool },
      );

      const disableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "disable-contracts-26-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["household"] },
      });
      expect(disableRes.statusCode).toBe(200);

      const putBlockedRes = await app.inject({
        method: "PUT",
        url: `/api/v1/contracts/${created.id}/reminders`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "put-reminders-blocked-26",
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: rev3Contract.revision,
          openOffsets: [20],
          lastOffsets: [7],
        },
      });
      expect(putBlockedRes.statusCode).toBe(403);
      expect(putBlockedRes.json()).toMatchObject({ code: "MODULE_DISABLED" });

      const disabledRun = await runJobWithResult(jobBeforeDisable.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(disabledRun.outcome).toBe("cancelled");
      expect(disabledRun.cancelReason).toBe("module_disabled");

      const sentAfterDisable = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.contract_reminders
         WHERE contract_id = $1::uuid
           AND remind_on = '2027-03-28'::date
           AND status = 'sent'`,
        [created.id],
      );
      expect(sentAfterDisable.rows).toHaveLength(0);

      // Re-enable contracts and verify role demotion to viewer blocks publishing!
      const hhOwnerId = crypto.randomUUID();
      const hhMemberId = crypto.randomUUID();
      await authPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified")
         VALUES ($1::uuid, 'HH Owner', $2::text, true),
                ($3::uuid, 'HH Member', $4::text, true)`,
        [
          hhOwnerId,
          `hh-owner-26-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
          hhMemberId,
          `hh-member-26-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
        ],
      );
      const hh = await createHouseholdWorkspace(
        hhOwnerId,
        {
          name: "Contracts Role Gate HH",
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const hhOwnerCtx: Ctx = {
        workspace_id: hh.workspace.id,
        user_id: hhOwnerId,
        role: "owner",
      };
      await withScope(
        hhOwnerCtx,
        (tx) => setEnabledModules(tx, ["household", "contracts"]),
        { pool: appPool },
      );
      const memberEmailRes = await authPool.query<{ email: string }>(
        `SELECT email FROM auth."user" WHERE id = $1::uuid`,
        [hhMemberId],
      );
      const invTok = await invite(
        hhOwnerCtx,
        memberEmailRes.rows[0]!.email,
        "member",
        { pool: appPool, auditDb: auditPool },
      );
      await acceptInvite(hhMemberId, invTok, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });

      const hhMemberCtx: Ctx = {
        workspace_id: hh.workspace.id,
        user_id: hhMemberId,
        role: "member",
      };
      const sharedScope: Scope = {
        workspace_id: hh.workspace.id,
        scope_id: hh.sharedScopeId,
        owner_user_id: hhOwnerId,
        visibility: "shared",
      };

      const memberContract = await withScope(
        hhMemberCtx,
        (tx) =>
          createContract(tx, hhMemberCtx, {
            visibility: "shared",
            name: "Shared Fiber Contract",
            kind: "telecom",
            startsOn: "2026-05-01",
            endsOn: "2027-04-30",
            noticeOpens: "2027-03-01",
            noticeUnit: "days",
            noticeCount: 30,
          }),
        { pool: appPool },
      );

      const memberJob = await withScope(
        hhMemberCtx,
        (tx) =>
          enqueueContractReminderJob(tx, sharedScope, {
            contractId: memberContract.id,
            expectedRevision: BigInt(memberContract.revision),
            asOfDay: "2027-03-31",
            dedupeSuffix: "before-demote",
          }),
        { pool: appPool },
      );

      // Demote member to viewer (bumps membership epoch + changes role to viewer)
      await changeRole(hhOwnerCtx, hhMemberId, "viewer", {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });

      const demotedRun = await runJobWithResult(memberJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(demotedRun.outcome).toBe("cancelled");
      expect(["role_changed", "role_not_allowed", "membership_epoch_changed"]).toContain(
        demotedRun.cancelReason,
      );

      const memberSent = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.contract_reminders WHERE contract_id = $1::uuid AND status = 'sent'`,
        [memberContract.id],
      );
      expect(memberSent.rows).toHaveLength(0);

      // Verify real pg-boss JobRuntime executes contracts.remind end-to-end
      const runtime = createJobRuntime({
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        pollingIntervalSeconds: 0.5,
        outboxPollIntervalMs: 150,
        supervise: false,
      });
      await runtime.start();
      try {
        const ownerJob = await withScope(
          hhOwnerCtx,
          (tx) =>
            enqueueContractReminderJob(
              tx,
              sharedScope,
              {
                contractId: memberContract.id,
                expectedRevision: BigInt(memberContract.revision),
                asOfDay: "2027-01-15",
                dedupeSuffix: "pgboss-live",
              },
              { runtime },
            ),
          { pool: appPool },
        );
        expect(ownerJob.kind).toBe("contracts.remind");

        // Wait up to 8s for pg-boss worker to deliver & commit
        let delivered = false;
        const deadlineTs = Date.now() + 8_000;
        while (Date.now() < deadlineTs) {
          const check = await adminPool.query<{ status: string }>(
            `SELECT status FROM public.contract_reminders
             WHERE contract_id = $1::uuid
               AND remind_on = '2027-01-15'::date
               AND status = 'sent'`,
            [memberContract.id],
          );
          if (check.rows.length === 1) {
            delivered = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        expect(delivered).toBe(true);
      } finally {
        await runtime.stop({ graceful: true });
      }
    } finally {
      await app.close();
    }
  }, 60_000);

  it("shares one flow_occurrence between subscription and contract policy (-9900n -> 1 expense, 0 after match) without creating a second scheduled_flow, and respects obligation end after notice sent", async () => {
    const app = await createApp();
    try {
      const owner = await signUpOwner(app, "shared-occ");

      // Enable contracts + subscriptions_cards
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "enable-occ-26",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["contracts", "subscriptions_cards"] },
      });
      expect(enableRes.statusCode).toBe(200);

      // Create private checking account + payment method + monthly subscription (-9900n)
      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "acc-occ-26",
          "content-type": "application/json",
        },
        payload: {
          name: "Private Checking",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "100000",
          openingBalanceOn: "2027-01-01",
        },
      });
      expect(accRes.statusCode).toBe(201);
      const accountId = (accRes.json() as { account: { id: string } }).account.id;

      const pmRes = await app.inject({
        method: "POST",
        url: "/api/v1/payment-methods",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "pm-occ-26",
          "content-type": "application/json",
        },
        payload: {
          accountId,
          label: "Personal Debit",
          kind: "physical",
          last4: "9900",
          expiryMonth: "2029-12",
        },
      });
      expect(pmRes.statusCode).toBe(201);
      const pmId = (pmRes.json() as { paymentMethod: { id: string } })
        .paymentMethod.id;

      const subRes = await app.inject({
        method: "POST",
        url: "/api/v1/subscriptions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "sub-occ-26",
          "content-type": "application/json",
        },
        payload: {
          paymentMethodId: pmId,
          payee: "SafeLife Policy",
          label: "Life Policy Monthly",
          amountMinor: "9900",
          currency: "PLN",
          cadence: "monthly",
          anchorDay: 15,
          nextDueOn: "2027-03-15",
        },
      });
      expect(subRes.statusCode).toBe(201);
      const subscriptionId = (subRes.json() as { subscription: { id: string } })
        .subscription.id;

      // Create policy linked to that subscription + contract_payment for -9900n linked to that subscription
      const policyRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "policy-occ-26",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "SafeLife Policy",
          kind: "life_insurance",
          startsOn: "2026-04-01",
          endsOn: "2027-03-31",
          autoRenew: true,
          noticeOpens: "2027-01-15",
          noticeUnit: "months",
          noticeCount: 1,
          subscriptionId,
          payments: [
            {
              label: "Life Policy Monthly Premium",
              amountMinor: "9900",
              currency: "PLN",
              cadence: "monthly",
              startsOn: "2026-04-01",
              nextDueOn: "2027-03-15",
              subscriptionId,
            },
          ],
        },
      });
      expect(policyRes.statusCode).toBe(201);
      const policy = (
        policyRes.json() as {
          contract: {
            id: string;
            revision: string;
            payments: Array<{ id: string }>;
          };
        }
      ).contract;
      const paymentId = policy.payments[0]!.id;

      // Verify ZERO scheduled_flows were created!
      const sfCountRes = await adminPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.scheduled_flows WHERE workspace_id = $1::uuid`,
        [owner.workspaceId],
      );
      expect(Number(sfCountRes.rows[0]!.cnt)).toBe(0);

      // Period covering March 2027: contractDue + subscriptionDue + loadDueWithMeta + forecast -> ONE -9900n expense!
      const marchPeriod = { from: "2027-03-01" as Day, to: "2027-04-01" as Day };
      await withScope(
        owner.ctx,
        async (tx) => {
          const cDue = await contractDue(tx, owner.privateScope, marchPeriod);
          expect(cDue).toHaveLength(1);
          expect(cDue[0]!.amount).toEqual({ minor: -9900n, currency: "PLN" });

          const sDue = await loadSubscriptionDue(
            tx,
            owner.privateScope,
            marchPeriod,
          );
          expect(sDue).toHaveLength(1);

          // Merging contractDue + subscriptionDue produces EXACTLY ONE -9900n item!
          const merged = mergeDue([...sDue, ...cDue]);
          expect(merged).toHaveLength(1);
          expect(merged[0]!.amount).toEqual({ minor: -9900n, currency: "PLN" });

          const loaded = await loadDueWithMeta(
            tx,
            owner.privateScope,
            marchPeriod,
          );
          expect(loaded).toHaveLength(1);
          expect(loaded[0]!.amount).toEqual({ minor: -9900n, currency: "PLN" });
          expect(loaded[0]!.state).toBe("planned");

          // Forecast 1-month from 2027-03-01 sees opening 100000 - 9900 = 90100 (NOT 80200!)
          const fc = await computeForecast(tx, {
            months: 1,
            view: "mine",
            asOf: "2027-03-01",
          });
          expect(fc.base).toEqual(["90100"]);
        },
        { pool: appPool },
      );

      // Post the actual -9900n transaction & match to the shared flow_occurrence -> remaining planned due is ZERO!
      const identityQuote = {
        instrument: "PLN/PLN",
        currency: "PLN" as const,
        value: { n: 1n, d: 1n },
        at: "2027-03-15T00:00:00.000Z",
        source: "identity",
        basis: "fixing" as const,
      };
      await withScope(
        owner.ctx,
        async (tx) => {
          const loadedBefore = await loadDueWithMeta(
            tx,
            owner.privateScope,
            marchPeriod,
          );
          const sharedKey = loadedBefore[0]!.key;

          const postedTxId = await post(
            tx,
            accountId,
            {
              sourceId: "policy-march-payment-9900",
              booked: "2027-03-01",
              occurred: "2027-03-01",
              amount: { minor: -9900n, currency: "PLN" },
              payee: "SafeLife Policy",
              title: "March premium",
            },
            identityQuote,
          );

          const occ = await createFlowOccurrence(tx, owner.ctx, {
            occurrenceKey: sharedKey,
            dueOn: "2027-03-15",
            amountMinor: "-9900",
            currency: "PLN",
            subscriptionId,
            contractPaymentId: paymentId,
          });
          await matchFlowOccurrence(tx, occ.id, {
            transactionId: postedTxId,
            revision: occ.revision,
          });

          const loadedAfter = await loadDueWithMeta(
            tx,
            owner.privateScope,
            marchPeriod,
          );
          expect(filterPlannedDue(loadedAfter)).toHaveLength(0);
          expect(loadedAfter).toHaveLength(1);
          expect(loadedAfter[0]!.state).toBe("paid");

          const cDueAfter = await contractDue(
            tx,
            owner.privateScope,
            marchPeriod,
          );
          expect(filterPlannedDue(cDueAfter)).toHaveLength(0);

          // Forecast for March [2027-03-01, 2027-04-01): opening balance is 90100 (after -9900 tx),
          // remaining planned due in March = 0 -> base stays 90100 (zero double-counting)!
          const fcAfter = await computeForecast(tx, {
            months: 1,
            view: "mine",
            asOf: "2027-03-01",
          });
          expect(fcAfter.openingBalanceMinor).toBe("90100");
          expect(fcAfter.points[0]!.subscriptionsMinor).toBe("0");
          expect(fcAfter.points[0]!.scheduledExpenseMinor).toBe("0");
          expect(fcAfter.base).toEqual(["90100"]);

          // And a 1-month rolling window [2027-03-16, 2027-04-16) sees ONLY April's single -9900 (not March's)!
          const fcRolling = await computeForecast(tx, {
            months: 1,
            view: "mine",
            asOf: "2027-03-16",
          });
          expect(fcRolling.openingBalanceMinor).toBe("90100");
          expect(fcRolling.points[0]!.subscriptionsMinor).toBe("-9900");
          expect(fcRolling.points[0]!.scheduledExpenseMinor).toBe("0");
        },
        { pool: appPool },
      );

      // Notice sent (noticeSentOn = 2027-02-10) with future obligation end (endsOn = 2027-03-31):
      // Standalone AND subscription-linked contract payments stay due through 2027-03-31 and STOP in April 2027!
      await withScope(
        owner.ctx,
        async (tx) => {
          // Send notice on linked policy (endsOn 2027-03-31)
          await updateContract(tx, policy.id, {
            expectedRevision: policy.revision,
            decision: "cancel",
            noticeSentOn: "2027-02-10",
          });

          // Create a standalone contract (no subscription) with notice sent 2027-02-05 and obligationEndsOn 2027-04-30
          const standalone = await createContract(tx, owner.ctx, {
            visibility: "private",
            name: "Gym Membership Notice",
            kind: "loyalty",
            startsOn: "2026-05-01",
            endsOn: "2027-04-30",
            autoRenew: true,
            noticeOpens: "2027-02-01",
            noticeUnit: "months",
            noticeCount: 1,
            noticeSentOn: "2027-02-05",
            decision: "cancel",
          });
          await createContractPayment(tx, standalone.id, {
            label: "Gym Monthly",
            amountMinor: "15000",
            currency: "PLN",
            cadence: "monthly",
            startsOn: "2026-05-01",
            nextDueOn: "2027-03-10",
            obligationEndsOn: "2027-04-30",
          });

          // Check March..June 2027:
          // - Gym Membership stays due on 2027-03-10 and 2027-04-10 (<= 2027-04-30), and STOPS in May 2027!
          // - SafeLife Policy (endsOn 2027-03-31, noticeSentOn 2027-02-10) has NO planned due in April/May 2027!
          const springPeriod = {
            from: "2027-03-01" as Day,
            to: "2027-06-01" as Day,
          };
          const loadedSpring = await loadDueWithMeta(
            tx,
            owner.privateScope,
            springPeriod,
          );
          const plannedSpring = loadedSpring.filter(
            (d) => d.state === "planned",
          );
          expect(filterPlannedDue(loadedSpring)).toHaveLength(
            plannedSpring.length,
          );
          const gymDates = plannedSpring
            .filter((d) => d.label === "Gym Monthly")
            .map((d) => d.due);
          expect(gymDates).toEqual(["2027-03-10", "2027-04-10"]);

          const lifePlannedAfterMarch = plannedSpring.filter(
            (d) =>
              d.due >= "2027-04-01" &&
              (d.subscriptionId === subscriptionId ||
                d.contractPaymentId === paymentId),
          );
          expect(lifePlannedAfterMarch).toHaveLength(0);
        },
        { pool: appPool },
      );

      // Verify OpenAPI contains PUT /api/v1/contracts/{id}/reminders and locales are balanced
      const doc = buildOpenApiDocument();
      const serialized = serializeOpenApiDocument(doc);
      expect(serialized).toContain("/api/v1/contracts/{id}/reminders");
      assertM3v2Namespaces();
    } finally {
      await app.close();
    }
  }, 60_000);

  it("enforces review regressions I1-I5 & M1-M3: all 5 cadence locales, manual no-window 0 alerts, scheduled_flow obligation cutoff without sub leakage, disabled-contracts occurrence guards, Member B schedule recovery, M1 re-materialization & M2 STATE_RANK", async () => {
    // I1 & M3: Every CONTRACT_PAYMENT_CADENCES entry & reminderNotSent error exist in both EN & PL contracts.json
    const enContracts = JSON.parse(
      fs.readFileSync(
        path.resolve(process.cwd(), "apps/web/src/locales/en/contracts.json"),
        "utf8",
      ),
    ) as {
      contracts: {
        payments: { cadences: Record<string, string> };
        errors: Record<string, string>;
      };
    };
    const plContracts = JSON.parse(
      fs.readFileSync(
        path.resolve(process.cwd(), "apps/web/src/locales/pl/contracts.json"),
        "utf8",
      ),
    ) as {
      contracts: {
        payments: { cadences: Record<string, string> };
        errors: Record<string, string>;
      };
    };
    for (const cadence of CONTRACT_PAYMENT_CADENCES) {
      expect(enContracts.contracts.payments.cadences[cadence]).toBeTruthy();
      expect(plContracts.contracts.payments.cadences[cadence]).toBeTruthy();
    }
    expect(enContracts.contracts.errors.reminderNotSent).toBeTruthy();
    expect(plContracts.contracts.errors.reminderNotSent).toBeTruthy();
    assertM3v2Namespaces();

    const app = await createApp();
    try {
      const owner = await signUpOwner(app, "review-fixes-26");
      await withScope(
        owner.ctx,
        (tx) => setEnabledModules(tx, ["subscriptions_cards", "contracts"]),
        { pool: appPool },
      );

      // I2: Manual contract with endsOn but noticeOpens=null & noticeOverride=null -> 0 reminders scheduled or sent
      const manualNoWindow = await withScope(
        owner.ctx,
        async (tx) => {
          const c = await createContract(tx, owner.ctx, {
            visibility: "private",
            name: "Manual No Notice Window",
            kind: "other",
            startsOn: "2027-01-01",
            endsOn: "2027-12-31",
            noticeUnit: "manual",
            noticeOpens: null,
            noticeOverride: null,
            verified: true,
          });
          const updated = await updateContractReminders(tx, c.id, {
            expectedRevision: c.revision,
            openOffsets: [45, 7],
            lastOffsets: [30, 0],
          });
          expect(updated.reminders).toHaveLength(0);
          const job = await enqueueContractReminderJob(tx, owner.privateScope, {
            contractId: c.id,
            expectedRevision: BigInt(updated.revision),
            asOfDay: "2027-06-01",
            dedupeSuffix: "i2-manual",
          });
          return { contractId: c.id, jobId: job.id };
        },
        { pool: appPool },
      );
      await runJobWithResult(manualNoWindow.jobId, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      const manualRemRows = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.contract_reminders WHERE contract_id = $1::uuid`,
        [manualNoWindow.contractId],
      );
      expect(manualRemRows.rows).toHaveLength(0);

      // M1: Confirming an unverified OCR contract & shifting notice dates via updateContract
      // immediately re-materializes scheduled reminders on the new revision!
      await withScope(
        owner.ctx,
        async (tx) => {
          const unverified = await createContract(tx, owner.ctx, {
            visibility: "private",
            name: "OCR Re-Materialize Policy",
            kind: "home_insurance",
            startsOn: "2026-04-01",
            endsOn: "2027-03-31",
            noticeOpens: "2027-03-01",
            noticeUnit: "days",
            noticeCount: 1,
            noticeOverride: "2027-03-31",
            suggestionSource: "ocr",
          });
          expect(unverified.verified).toBe(false);
          expect(unverified.reminders).toHaveLength(0);

          const confirmed = await updateContract(tx, unverified.id, {
            expectedRevision: unverified.revision,
            verified: true,
          });
          expect(confirmed.verified).toBe(true);
          expect(
            confirmed.reminders
              .filter((r) => r.status === "scheduled")
              .map((r) => r.remindOn),
          ).toEqual(["2027-01-15", "2027-03-01", "2027-03-24", "2027-03-31"]);

          // Shift noticeOverride to 2027-03-20 -> cancels rev2 scheduled rows & materializes rev3 rows immediately!
          const shifted = await updateContract(tx, confirmed.id, {
            expectedRevision: confirmed.revision,
            noticeOverride: "2027-03-20",
          });
          expect(
            shifted.reminders
              .filter(
                (r) =>
                  r.status === "scheduled" &&
                  r.contractRevision === shifted.revision,
              )
              .map((r) => r.remindOn),
          ).toEqual(["2027-01-15", "2027-02-18", "2027-03-13", "2027-03-20"]);
          expect(
            shifted.reminders.filter(
              (r) =>
                r.status === "cancelled" &&
                r.contractRevision === confirmed.revision,
            ),
          ).toHaveLength(4);
        },
        { pool: appPool },
      );

      // I3 + I4 + M2: Seed checking account, payment method, subscription, scheduled_flow, contracts & payments
      const identityQuote = {
        instrument: "PLN/PLN",
        currency: "PLN" as const,
        value: { n: 1n, d: 1n },
        at: "2027-03-01T00:00:00.000Z",
        source: "identity",
        basis: "fixing" as const,
      };
      const fixtures = await withScope(
        owner.ctx,
        async (tx) => {
          const accRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on, opening_state
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'I3 Checking', 'checking', 'PLN', 500000, '2027-01-01', 'known')
             RETURNING id`,
            [owner.workspaceId, owner.privateScopeId, owner.userId],
          );
          const accountId = accRes.rows[0]!.id;

          const pmRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.payment_methods (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, holder_user_id, label, kind, last4
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $3::uuid, 'I3 Card', 'physical', '4242')
             RETURNING id`,
            [owner.workspaceId, owner.privateScopeId, owner.userId, accountId],
          );
          const pmId = pmRes.rows[0]!.id;

          const subRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.subscriptions (
               workspace_id, scope_id, owner_user_id, visibility,
               payment_method_id, payee, label, amount_minor, currency,
               cadence, anchor_day, next_due_on, status, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'Cloud ISP', 'Unrelated Cloud Sub', 5000, 'PLN',
               'monthly', 10, '2027-03-10'::date, 'active', 'manual'
             )
             RETURNING id`,
            [owner.workspaceId, owner.privateScopeId, owner.userId, pmId],
          );
          const subUnrelatedId = subRes.rows[0]!.id;

          const sfRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.scheduled_flows (
               workspace_id, scope_id, owner_user_id, visibility,
               label, kind, amount_minor, currency, cadence, anchor_day, start_on, status
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'Office Rent SF', 'expense', 20000, 'PLN', 'monthly', 5, '2027-03-05'::date, 'active'
             )
             RETURNING id`,
            [owner.workspaceId, owner.privateScopeId, owner.userId],
          );
          const sfRentId = sfRes.rows[0]!.id;

          // Contract linked to subUnrelatedId (NOT cancelled!) with a SEPARATE scheduled_flow payment
          // whose obligationEndsOn = 2027-03-31!
          const cMixed = await createContract(tx, owner.ctx, {
            visibility: "private",
            name: "Mixed SF & Sub Contract",
            kind: "lease",
            startsOn: "2027-01-01",
            endsOn: "2027-12-31",
            autoRenew: true,
            subscriptionId: subUnrelatedId,
            verified: true,
          });
          const cpSf = await createContractPayment(tx, cMixed.id, {
            label: "Office Rent Payment",
            amountMinor: "20000",
            currency: "PLN",
            cadence: "monthly",
            startsOn: "2027-03-01",
            nextDueOn: "2027-03-05",
            obligationEndsOn: "2027-03-31",
            scheduledFlowId: sfRentId,
          });

          // I3 verification: over Mar..May 2027, sfRent stops after 2027-03-31 (only 2027-03-05!),
          // while subUnrelatedId STILL projects Mar 10, Apr 10, May 10 (no obligationEndsOn leakage)!
          const springDue = await loadDueWithMeta(tx, owner.privateScope, {
            from: "2027-03-01",
            to: "2027-06-01",
          });
          const sfRentDates = springDue
            .filter(
              (d) =>
                d.scheduledFlowId === sfRentId ||
                d.contractPaymentId === cpSf.id,
            )
            .map((d) => d.due);
          expect(sfRentDates).toEqual(["2027-03-05"]);

          const subUnrelatedDates = springDue
            .filter((d) => d.subscriptionId === subUnrelatedId)
            .map((d) => d.due);
          expect(subUnrelatedDates).toEqual([
            "2027-03-10",
            "2027-04-10",
            "2027-05-10",
          ]);

          // Forecast for 3 months from 2027-03-01:
          // Month 1 (Mar): -20000 (sfRent) - 5000 (sub) = -25000 -> 475000
          // Month 2 (Apr): 0 (sfRent stopped!) - 5000 (sub) = -5000 -> 470000
          // Month 3 (May): 0 - 5000 (sub) = -5000 -> 465000
          const fc3 = await computeForecast(tx, {
            months: 3,
            view: "mine",
            asOf: "2027-03-01",
          });
          expect(fc3.base).toEqual(["475000", "470000", "465000"]);

          // M2 verification: standalone contractDue() picks highest STATE_RANK ('paid' > 'planned')
          // when one persisted row is 'planned' via contract_payment_id and a sibling row on same due_on
          // is 'paid' via subscription_id!
          const subM2Res = await tx.client.query<{ id: string }>(
            `INSERT INTO public.subscriptions (
               workspace_id, scope_id, owner_user_id, visibility,
               payment_method_id, payee, label, amount_minor, currency,
               cadence, anchor_day, next_due_on, status, source
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'M2 Insurer', 'M2 Shared Sub', 8000, 'PLN',
               'monthly', 15, '2027-06-15'::date, 'active', 'manual'
             )
             RETURNING id`,
            [owner.workspaceId, owner.privateScopeId, owner.userId, pmId],
          );
          const subM2Id = subM2Res.rows[0]!.id;
          const cM2 = await createContract(tx, owner.ctx, {
            visibility: "private",
            name: "M2 State Rank Policy",
            kind: "auto_insurance",
            startsOn: "2027-06-01",
            endsOn: "2027-12-31",
            subscriptionId: subM2Id,
            verified: true,
          });
          const cpM2 = await createContractPayment(tx, cM2.id, {
            label: "M2 Premium",
            amountMinor: "8000",
            currency: "PLN",
            cadence: "monthly",
            startsOn: "2027-06-01",
            nextDueOn: "2027-06-15",
            subscriptionId: subM2Id,
          });
          const m2TxId = await post(
            tx,
            accountId,
            {
              sourceId: "m2-paid-tx-8000",
              booked: "2027-06-15",
              occurred: "2027-06-15",
              amount: { minor: -8000n, currency: "PLN" },
              payee: "M2 Insurer",
              title: "M2 June premium",
            },
            identityQuote,
          );
          await createFlowOccurrence(tx, owner.ctx, {
            occurrenceKey: `contract:${cpM2.id}:2027-06-15`,
            dueOn: "2027-06-15",
            amountMinor: "-8000",
            currency: "PLN",
            contractPaymentId: cpM2.id,
          });
          const subPaidOcc = await createFlowOccurrence(tx, owner.ctx, {
            occurrenceKey: `subscription:${subM2Id}:2027-06-15`,
            dueOn: "2027-06-15",
            amountMinor: "-8000",
            currency: "PLN",
            subscriptionId: subM2Id,
          });
          await matchFlowOccurrence(tx, subPaidOcc.id, {
            transactionId: m2TxId,
            revision: subPaidOcc.revision,
          });
          const m2ContractDue = await contractDue(tx, owner.privateScope, {
            from: "2027-06-01",
            to: "2027-07-01",
          });
          const m2Item = m2ContractDue.find(
            (d) => d.sourceId === cpM2.id && d.due === "2027-06-15",
          );
          expect(m2Item).toBeDefined();
          expect(m2Item!.state).toBe("paid");

          // I4 setup: create standalone contract + payment with 1 'planned' and 1 'paid' occurrence,
          // plus 1 shared (subscription + contractPayment) 'planned' occurrence!
          const cStandalone = await createContract(tx, owner.ctx, {
            visibility: "private",
            name: "I4 Standalone Policy",
            kind: "life_insurance",
            startsOn: "2027-01-01",
            endsOn: "2027-12-31",
            verified: true,
          });
          const cpStandalone = await createContractPayment(tx, cStandalone.id, {
            label: "I4 Standalone Premium",
            amountMinor: "12000",
            currency: "PLN",
            cadence: "monthly",
            startsOn: "2027-07-01",
            nextDueOn: "2027-07-05",
          });
          const paidTxId = await post(
            tx,
            accountId,
            {
              sourceId: "i4-paid-12000",
              booked: "2027-07-05",
              occurred: "2027-07-05",
              amount: { minor: -12000n, currency: "PLN" },
              payee: "I4 Insurer",
              title: "I4 July premium",
            },
            identityQuote,
          );
          const standalonePaidOcc = await createFlowOccurrence(tx, owner.ctx, {
            occurrenceKey: `contract:${cpStandalone.id}:2027-07-05`,
            dueOn: "2027-07-05",
            amountMinor: "-12000",
            currency: "PLN",
            contractPaymentId: cpStandalone.id,
          });
          await matchFlowOccurrence(tx, standalonePaidOcc.id, {
            transactionId: paidTxId,
            revision: standalonePaidOcc.revision,
          });
          const standalonePlannedOcc = await createFlowOccurrence(tx, owner.ctx, {
            occurrenceKey: `contract:${cpStandalone.id}:2027-08-05`,
            dueOn: "2027-08-05",
            amountMinor: "-12000",
            currency: "PLN",
            contractPaymentId: cpStandalone.id,
          });
          const sharedPlannedOcc = await createFlowOccurrence(tx, owner.ctx, {
            occurrenceKey: `subscription:${subM2Id}:2027-08-15`,
            dueOn: "2027-08-15",
            amountMinor: "-8000",
            currency: "PLN",
            subscriptionId: subM2Id,
            contractPaymentId: cpM2.id,
          });
          const matchableTxId = await post(
            tx,
            accountId,
            {
              sourceId: "i4-shared-8000",
              booked: "2027-08-15",
              occurred: "2027-08-15",
              amount: { minor: -8000n, currency: "PLN" },
              payee: "M2 Insurer",
              title: "M2 Aug premium",
            },
            identityQuote,
          );
          const standaloneMatchTxId = await post(
            tx,
            accountId,
            {
              sourceId: "i4-standalone-aug-12000",
              booked: "2027-08-05",
              occurred: "2027-08-05",
              amount: { minor: -12000n, currency: "PLN" },
              payee: "I4 Insurer",
              title: "I4 Aug premium",
            },
            identityQuote,
          );

          return {
            subM2Id,
            cpM2Id: cpM2.id,
            cpStandaloneId: cpStandalone.id,
            standalonePaidOccId: standalonePaidOcc.id,
            standalonePlannedOccId: standalonePlannedOcc.id,
            standalonePlannedRev: standalonePlannedOcc.revision,
            sharedPlannedOccId: sharedPlannedOcc.id,
            sharedPlannedRev: sharedPlannedOcc.revision,
            matchableTxId,
            standaloneMatchTxId,
          };
        },
        { pool: appPool },
      );

      // I4 verification: disable contracts while keeping subscriptions_cards ENABLED!
      await withScope(
        owner.ctx,
        async (tx) => {
          await setEnabledModules(tx, ["subscriptions_cards"]);

          const loadedDisabled = await loadDueWithMeta(tx, owner.privateScope, {
            from: "2027-07-01",
            to: "2027-09-01",
          });
          // Materialized 'planned' contract-only occurrence (2027-08-05) MUST be suppressed!
          expect(
            loadedDisabled.some(
              (d) => d.occurrenceId === fixtures.standalonePlannedOccId,
            ),
          ).toBe(false);
          // Historical 'paid' contract-only occurrence (2027-07-05) MUST remain preserved!
          expect(
            loadedDisabled.some(
              (d) =>
                d.occurrenceId === fixtures.standalonePaidOccId &&
                d.state === "paid",
            ),
          ).toBe(true);
          // Shared subscription+contract 'planned' occurrence (2027-08-15) MUST remain preserved as 'subscription'!
          const sharedItem = loadedDisabled.find(
            (d) => d.occurrenceId === fixtures.sharedPlannedOccId,
          );
          expect(sharedItem).toBeDefined();
          expect(sharedItem!.source).toBe("subscription");

          // createFlowOccurrence with contractPaymentId MUST fail with 403 MODULE_DISABLED
          await expect(
            createFlowOccurrence(tx, owner.ctx, {
              occurrenceKey: `contract:${fixtures.cpStandaloneId}:2027-09-05`,
              dueOn: "2027-09-05",
              amountMinor: "-12000",
              currency: "PLN",
              contractPaymentId: fixtures.cpStandaloneId,
            }),
          ).rejects.toSatisfy(
            (err: unknown) =>
              err instanceof ForbiddenError && err.code === "MODULE_DISABLED",
          );
          await expect(
            createFlowOccurrence(tx, owner.ctx, {
              occurrenceKey: `subscription:${fixtures.subM2Id}:2027-09-15`,
              dueOn: "2027-09-15",
              amountMinor: "-8000",
              currency: "PLN",
              subscriptionId: fixtures.subM2Id,
              contractPaymentId: fixtures.cpM2Id,
            }),
          ).rejects.toSatisfy(
            (err: unknown) =>
              err instanceof ForbiddenError && err.code === "MODULE_DISABLED",
          );

          // matchFlowOccurrence on contract-only occurrence MUST fail with 403 MODULE_DISABLED
          await expect(
            matchFlowOccurrence(tx, fixtures.standalonePlannedOccId, {
              transactionId: fixtures.standaloneMatchTxId,
              revision: fixtures.standalonePlannedRev,
            }),
          ).rejects.toSatisfy(
            (err: unknown) =>
              err instanceof ForbiddenError && err.code === "MODULE_DISABLED",
          );

          // matchFlowOccurrence on shared subscription+contract occurrence STILL succeeds via subscriptions_cards!
          const matchedShared = await matchFlowOccurrence(
            tx,
            fixtures.sharedPlannedOccId,
            {
              transactionId: fixtures.matchableTxId,
              revision: fixtures.sharedPlannedRev,
            },
          );
          expect(matchedShared.state).toBe("paid");
        },
        { pool: appPool },
      );

      // I5: Member B recovers an active shared contracts.remind schedule after Member A's shared schedule is disabled!
      const hhOwnerId = crypto.randomUUID();
      const memberAId = crypto.randomUUID();
      const memberBId = crypto.randomUUID();
      const memberAEmail = `i5-member-a-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const memberBEmail = `i5-member-b-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      await authPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified")
         VALUES ($1::uuid, 'I5 Owner', $2::text, true),
                ($3::uuid, 'I5 Member A', $4::text, true),
                ($5::uuid, 'I5 Member B', $6::text, true)`,
        [
          hhOwnerId,
          `i5-owner-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
          memberAId,
          memberAEmail,
          memberBId,
          memberBEmail,
        ],
      );
      const hhI5 = await createHouseholdWorkspace(
        hhOwnerId,
        {
          name: "I5 Schedule Recovery HH",
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const hhOwnerCtx: Ctx = {
        workspace_id: hhI5.workspace.id,
        user_id: hhOwnerId,
        role: "owner",
      };
      await withScope(
        hhOwnerCtx,
        (tx) => setEnabledModules(tx, ["household", "contracts"]),
        { pool: appPool },
      );

      const tokA = await invite(hhOwnerCtx, memberAEmail, "member", {
        pool: appPool,
        auditDb: auditPool,
      });
      await acceptInvite(memberAId, tokA, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });
      const tokB = await invite(hhOwnerCtx, memberBEmail, "member", {
        pool: appPool,
        auditDb: auditPool,
      });
      await acceptInvite(memberBId, tokB, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });
      const memberACtx: Ctx = {
        workspace_id: hhI5.workspace.id,
        user_id: memberAId,
        role: "member",
      };
      const memberBCtx: Ctx = {
        workspace_id: hhI5.workspace.id,
        user_id: memberBId,
        role: "member",
      };

      // Member A creates a shared contract -> owns primary `contracts_remind_1h` on shared scope
      await withScope(
        memberACtx,
        (tx) =>
          createContract(tx, memberACtx, {
            visibility: "shared",
            name: "Member A Shared Fiber",
            kind: "telecom",
            startsOn: "2027-01-01",
            endsOn: "2027-12-31",
            noticeOpens: "2027-11-01",
            noticeUnit: "months",
            noticeCount: 1,
            verified: true,
          }),
        { pool: appPool },
      );
      const schedAfterA = await adminPool.query<{
        schedule_key: string;
        actor_user_id: string;
        enabled: boolean;
      }>(
        `SELECT schedule_key, actor_user_id, enabled
         FROM public.job_schedules
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND kind = $3::text
         ORDER BY schedule_key ASC`,
        [hhI5.workspace.id, hhI5.sharedScopeId, CONTRACT_REMIND_JOB_KIND],
      );
      expect(schedAfterA.rows).toEqual([
        {
          schedule_key: CONTRACT_REMIND_SCHEDULE_KEY,
          actor_user_id: memberAId,
          enabled: true,
        },
      ]);

      // Member A is revoked/demoted and their shared schedule becomes disabled
      await changeRole(hhOwnerCtx, memberAId, "viewer", {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });
      await adminPool.query(
        `UPDATE public.job_schedules
         SET enabled = false
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND kind = $3::text
           AND actor_user_id = $4::uuid`,
        [
          hhI5.workspace.id,
          hhI5.sharedScopeId,
          CONTRACT_REMIND_JOB_KIND,
          memberAId,
        ],
      );

      // Member B creates a shared contract -> MUST recover an active shared schedule under member-keyed schedule_key!
      await withScope(
        memberBCtx,
        (tx) =>
          createContract(tx, memberBCtx, {
            visibility: "shared",
            name: "Member B Shared Energy",
            kind: "utilities",
            startsOn: "2027-01-01",
            endsOn: "2027-12-31",
            noticeOpens: "2027-11-01",
            noticeUnit: "months",
            noticeCount: 1,
            verified: true,
          }),
        { pool: appPool },
      );
      const schedAfterB = await adminPool.query<{
        schedule_key: string;
        actor_user_id: string;
        enabled: boolean;
      }>(
        `SELECT schedule_key, actor_user_id, enabled
         FROM public.job_schedules
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND kind = $3::text
           AND enabled = true
         ORDER BY schedule_key ASC`,
        [hhI5.workspace.id, hhI5.sharedScopeId, CONTRACT_REMIND_JOB_KIND],
      );
      expect(schedAfterB.rows).toEqual([
        {
          schedule_key: `${CONTRACT_REMIND_SCHEDULE_KEY}:${memberBId}`,
          actor_user_id: memberBId,
          enabled: true,
        },
      ]);

      // Owner runs syncContractRemindSchedule -> restores primary key & removes redundant non-primary key!
      await withScope(
        hhOwnerCtx,
        (tx) => syncContractRemindSchedule(tx, { enabled: true }),
        { pool: appPool },
      );
      const schedAfterOwner = await adminPool.query<{
        schedule_key: string;
        actor_user_id: string;
        enabled: boolean;
      }>(
        `SELECT schedule_key, actor_user_id, enabled
         FROM public.job_schedules
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND kind = $3::text
         ORDER BY schedule_key ASC`,
        [hhI5.workspace.id, hhI5.sharedScopeId, CONTRACT_REMIND_JOB_KIND],
      );
      expect(schedAfterOwner.rows).toEqual([
        {
          schedule_key: CONTRACT_REMIND_SCHEDULE_KEY,
          actor_user_id: hhOwnerId,
          enabled: true,
        },
      ]);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("enforces Wave B audit hardening: persisted planned cutoffs (I1), finite/concurrent cutoffs (I2), detached SF non-inheritance (I3), live revoked-actor schedule recovery (I5), and unverified draft exclusion (I8)", async () => {
    const app = await createApp();
    try {
      const owner = await signUpOwner(app, "audit-i1-i2-i3-i8");
      await withScope(
        owner.ctx,
        (tx) => setEnabledModules(tx, ["contracts", "subscriptions_cards"]),
        { pool: appPool },
      );

      const identityQuote = {
        instrument: "PLN/PLN",
        currency: "PLN" as const,
        value: { n: 1n, d: 1n },
        at: "2027-01-01T00:00:00.000Z",
        source: "identity",
        basis: "fixing" as const,
      };

      await withScope(
        owner.ctx,
        async (tx) => {
          const accId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_balance_minor, opening_balance_on, opening_state
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Audit Checking', 'checking', 'PLN', 1000000, '2027-01-01', 'known')
               RETURNING id`,
              [owner.workspaceId, owner.privateScopeId, owner.userId],
            )
          ).rows[0]!.id;

          const pmId = (
            await tx.client.query<{ id: string }>(
              `INSERT INTO public.payment_methods (
                 workspace_id, scope_id, owner_user_id, visibility,
                 account_id, holder_user_id, label, kind, last4
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $3::uuid, 'Audit Card', 'physical', '1111')
               RETURNING id`,
              [owner.workspaceId, owner.privateScopeId, owner.userId, accId],
            )
          ).rows[0]!.id;

          const mkSub = async (label: string, anchorDay: number, amount: number) =>
            (
              await tx.client.query<{ id: string }>(
                `INSERT INTO public.subscriptions (
                   workspace_id, scope_id, owner_user_id, visibility,
                   payment_method_id, payee, label, amount_minor, currency,
                   cadence, anchor_day, next_due_on, status, source
                 )
                 VALUES (
                   $1::uuid, $2::uuid, $3::uuid, 'private',
                   $4::uuid, $5::text, $5::text, $6::bigint, 'PLN',
                   'monthly', $7::smallint, $8::date, 'active', 'manual'
                 )
                 RETURNING id`,
                [
                  owner.workspaceId,
                  owner.privateScopeId,
                  owner.userId,
                  pmId,
                  label,
                  amount,
                  anchorDay,
                  `2027-03-${String(anchorDay).padStart(2, "0")}`,
                ],
              )
            ).rows[0]!.id;

          const mkSf = async (label: string, anchorDay: number, amount: number) =>
            (
              await tx.client.query<{ id: string }>(
                `INSERT INTO public.scheduled_flows (
                   workspace_id, scope_id, owner_user_id, visibility,
                   label, kind, amount_minor, currency, cadence, anchor_day, start_on, status
                 )
                 VALUES (
                   $1::uuid, $2::uuid, $3::uuid, 'private',
                   $4::text, 'expense', $5::bigint, 'PLN', 'monthly', $6::smallint, $7::date, 'active'
                 )
                 RETURNING id`,
                [
                  owner.workspaceId,
                  owner.privateScopeId,
                  owner.userId,
                  label,
                  amount,
                  anchorDay,
                  `2027-03-${String(anchorDay).padStart(2, "0")}`,
                ],
              )
            ).rows[0]!.id;

          // ---- I2a + I1: Non-auto-renewing contract (autoRenew: false, endsOn: 2027-03-31, noticeSentOn: null)
          //                cuts off BOTH projected AND persisted 'planned' occurrences after 2027-03-31,
          //                while preserving persisted 'paid' and 'cancelled' occurrences! ----
          const subFixed = await mkSub("I2 Fixed Sub", 10, 4000);
          const sfFixed = await mkSf("I2 Fixed SF", 12, 6000);
          const cFixed = await createContract(tx, owner.ctx, {
            visibility: "private",
            name: "I2 Fixed Non-AutoRenew",
            kind: "lease",
            startsOn: "2027-01-01",
            endsOn: "2027-03-31",
            autoRenew: false,
            subscriptionId: subFixed,
            verified: true,
          });
          const cpFixedSf = await createContractPayment(tx, cFixed.id, {
            label: "I2 Fixed SF Pay",
            amountMinor: "6000",
            currency: "PLN",
            cadence: "monthly",
            startsOn: "2027-03-01",
            nextDueOn: "2027-03-12",
            scheduledFlowId: sfFixed,
          });

          // Persisted 'planned' occurrences AFTER 2027-03-31 MUST be suppressed by I1
          const subPlannedAfter = await createFlowOccurrence(tx, owner.ctx, {
            occurrenceKey: `subscription:${subFixed}:2027-04-10`,
            dueOn: "2027-04-10",
            amountMinor: "-4000",
            currency: "PLN",
            subscriptionId: subFixed,
          });
          const sfPlannedAfter = await createFlowOccurrence(tx, owner.ctx, {
            occurrenceKey: `scheduled_flow:${sfFixed}:2027-04-12`,
            dueOn: "2027-04-12",
            amountMinor: "-6000",
            currency: "PLN",
            scheduledFlowId: sfFixed,
            contractPaymentId: cpFixedSf.id,
          });
          // Persisted 'paid' occurrence after 2027-03-31 MUST be preserved!
          const subPaidAfter = await createFlowOccurrence(tx, owner.ctx, {
            occurrenceKey: `subscription:${subFixed}:2027-05-10`,
            dueOn: "2027-05-10",
            amountMinor: "-4000",
            currency: "PLN",
            subscriptionId: subFixed,
          });
          const paidTx = await post(
            tx,
            accId,
            {
              sourceId: "i1-paid-after-4000",
              booked: "2027-05-10",
              occurred: "2027-05-10",
              amount: { minor: -4000n, currency: "PLN" },
              payee: "I2 Fixed Sub",
              title: "May paid",
            },
            identityQuote,
          );
          await matchFlowOccurrence(tx, subPaidAfter.id, {
            transactionId: paidTx,
            revision: subPaidAfter.revision,
          });

          // Persisted 'cancelled' occurrence after 2027-03-31 MUST be preserved!
          const sfCancelledAfter = await createFlowOccurrence(tx, owner.ctx, {
            occurrenceKey: `scheduled_flow:${sfFixed}:2027-05-12`,
            dueOn: "2027-05-12",
            amountMinor: "-6000",
            currency: "PLN",
            state: "cancelled",
            scheduledFlowId: sfFixed,
            contractPaymentId: cpFixedSf.id,
          });

          // ---- I2b: Concurrent ongoing + finite obligations on the SAME subscription -> NOT cut off! ----
          const subConcurrent = await mkSub("I2 Concurrent Sub", 15, 7000);
          await createContract(tx, owner.ctx, {
            visibility: "private",
            name: "I2 Cancelled Contract",
            kind: "telecom",
            startsOn: "2027-01-01",
            endsOn: "2027-03-31",
            autoRenew: false,
            subscriptionId: subConcurrent,
            verified: true,
          });
          await createContract(tx, owner.ctx, {
            visibility: "private",
            name: "I2 Ongoing AutoRenew Contract",
            kind: "telecom",
            startsOn: "2027-01-01",
            endsOn: "2027-12-31",
            autoRenew: true,
            subscriptionId: subConcurrent,
            verified: true,
          });

          // ---- I3: Deleting a scheduled_flow detaches contract_payment with inherit_contract_subscription=false
          //          so it NEVER inherits c.subscription_id or leaks obligation_ends_on onto it! ----
          const subI3 = await mkSub("I3 Unrelated Sub", 18, 3000);
          const sfI3 = await mkSf("I3 Detachable SF", 20, 9000);
          const cI3 = await createContract(tx, owner.ctx, {
            visibility: "private",
            name: "I3 Mixed Sub + Detached SF",
            kind: "home_insurance",
            startsOn: "2027-01-01",
            endsOn: "2027-12-31",
            autoRenew: true,
            subscriptionId: subI3,
            verified: true,
          });
          const cpI3 = await createContractPayment(tx, cI3.id, {
            label: "I3 Detached Payment",
            amountMinor: "9000",
            currency: "PLN",
            cadence: "monthly",
            startsOn: "2027-03-01",
            nextDueOn: "2027-03-20",
            obligationEndsOn: "2027-03-31",
            scheduledFlowId: sfI3,
          });
          await deleteScheduledFlow(tx, sfI3);
          const cpI3Row = await tx.client.query<{
            scheduled_flow_id: string | null;
            inherit_contract_subscription: boolean;
          }>(
            `SELECT scheduled_flow_id, inherit_contract_subscription
             FROM public.contract_payments
             WHERE id = $1::uuid`,
            [cpI3.id],
          );
          expect(cpI3Row.rows[0]).toEqual({
            scheduled_flow_id: null,
            inherit_contract_subscription: false,
          });

          // ---- I8: Unverified OCR/AI draft contract (verified: false) MUST NOT project payment
          //          occurrences AND MUST NOT cut off a linked subscription! ----
          const subUnverified = await mkSub("I8 Unverified Sub", 22, 2500);
          const cUnverified = await createContract(tx, owner.ctx, {
            visibility: "private",
            name: "I8 OCR Draft Policy",
            kind: "auto_insurance",
            startsOn: "2027-01-01",
            endsOn: "2027-03-31",
            autoRenew: false,
            subscriptionId: subUnverified,
            suggestionSource: "ocr",
            verified: false,
          });
          expect(cUnverified.verified).toBe(false);
          const cpUnverified = await createContractPayment(tx, cUnverified.id, {
            label: "I8 Draft Premium",
            amountMinor: "15000",
            currency: "PLN",
            cadence: "monthly",
            startsOn: "2027-03-01",
            nextDueOn: "2027-03-25",
          });
          const unverifiedPlannedOcc = await createFlowOccurrence(tx, owner.ctx, {
            occurrenceKey: `contract:${cpUnverified.id}:2027-03-25`,
            dueOn: "2027-03-25",
            amountMinor: "-15000",
            currency: "PLN",
            contractPaymentId: cpUnverified.id,
          });

          const dueAll = await loadDueWithMeta(tx, owner.privateScope, {
            from: "2027-03-01",
            to: "2027-06-01",
          });

          // I1 + I2a assertions
          expect(dueAll.some((d) => d.occurrenceId === subPlannedAfter.id)).toBe(false);
          expect(dueAll.some((d) => d.occurrenceId === sfPlannedAfter.id)).toBe(false);
          expect(
            dueAll.some(
              (d) => d.occurrenceId === subPaidAfter.id && d.state === "paid",
            ),
          ).toBe(true);
          expect(
            dueAll.some(
              (d) =>
                d.occurrenceId === sfCancelledAfter.id &&
                d.state === "cancelled",
            ),
          ).toBe(true);
          expect(
            dueAll
              .filter(
                (d) => d.subscriptionId === subFixed && d.state === "planned",
              )
              .map((d) => d.due),
          ).toEqual(["2027-03-10"]);
          expect(
            dueAll
              .filter(
                (d) =>
                  (d.scheduledFlowId === sfFixed ||
                    d.contractPaymentId === cpFixedSf.id) &&
                  d.state === "planned",
              )
              .map((d) => d.due),
          ).toEqual(["2027-03-12"]);

          // I2b assertion: concurrent ongoing obligation keeps subConcurrent active across all 3 months!
          expect(
            dueAll
              .filter((d) => d.subscriptionId === subConcurrent)
              .map((d) => d.due),
          ).toEqual(["2027-03-15", "2027-04-15", "2027-05-15"]);

          // I3 assertion: subI3 is NOT cut off and detached cpI3 emits standalone on 2027-03-20!
          expect(
            dueAll
              .filter((d) => d.subscriptionId === subI3)
              .map((d) => d.due),
          ).toEqual(["2027-03-18", "2027-04-18", "2027-05-18"]);
          const detachedItems = dueAll.filter(
            (d) => d.contractPaymentId === cpI3.id,
          );
          expect(detachedItems.map((d) => d.due)).toEqual(["2027-03-20"]);
          expect(detachedItems[0]!.subscriptionId).toBeNull();
          expect(detachedItems[0]!.source).toBe("contract");

          // I8 assertion: unverified OCR draft contract projects ZERO items, suppresses its planned occ,
          // AND does NOT cut off subUnverified!
          expect(
            dueAll.some(
              (d) =>
                d.contractPaymentId === cpUnverified.id ||
                d.occurrenceId === unverifiedPlannedOcc.id,
            ),
          ).toBe(false);
          expect(
            dueAll
              .filter((d) => d.subscriptionId === subUnverified)
              .map((d) => d.due),
          ).toEqual(["2027-03-22", "2027-04-22", "2027-05-22"]);
        },
        { pool: appPool },
      );

      // ---- I5: Foreign actor STILL owns enabled=true schedule, then is revoked/demoted
      //          WITHOUT manually disabling the schedule -> Member B recovers immediately! ----
      const hhOwnerId = crypto.randomUUID();
      const memberAId = crypto.randomUUID();
      const memberBId = crypto.randomUUID();
      const memberAEmail = `i5-live-a-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const memberBEmail = `i5-live-b-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      await authPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified")
         VALUES ($1::uuid, 'I5 Live Owner', $2::text, true),
                ($3::uuid, 'I5 Live Member A', $4::text, true),
                ($5::uuid, 'I5 Live Member B', $6::text, true)`,
        [
          hhOwnerId,
          `i5-live-o-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
          memberAId,
          memberAEmail,
          memberBId,
          memberBEmail,
        ],
      );
      const hhLive = await createHouseholdWorkspace(
        hhOwnerId,
        {
          name: "I5 Live Revoked Actor HH",
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const hhOwnerCtx: Ctx = {
        workspace_id: hhLive.workspace.id,
        user_id: hhOwnerId,
        role: "owner",
      };
      await withScope(
        hhOwnerCtx,
        (tx) => setEnabledModules(tx, ["household", "contracts"]),
        { pool: appPool },
      );
      const tokA = await invite(hhOwnerCtx, memberAEmail, "member", {
        pool: appPool,
        auditDb: auditPool,
      });
      await acceptInvite(memberAId, tokA, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });
      const tokB = await invite(hhOwnerCtx, memberBEmail, "member", {
        pool: appPool,
        auditDb: auditPool,
      });
      await acceptInvite(memberBId, tokB, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });
      const memberACtx: Ctx = {
        workspace_id: hhLive.workspace.id,
        user_id: memberAId,
        role: "member",
      };
      const memberBCtx: Ctx = {
        workspace_id: hhLive.workspace.id,
        user_id: memberBId,
        role: "member",
      };

      // Member A creates shared contract -> owns enabled=true primary schedule
      await withScope(
        memberACtx,
        (tx) =>
          createContract(tx, memberACtx, {
            visibility: "shared",
            name: "Member A Live Shared Policy",
            kind: "telecom",
            startsOn: "2027-01-01",
            endsOn: "2027-12-31",
            noticeOpens: "2027-11-01",
            noticeUnit: "months",
            noticeCount: 1,
            verified: true,
          }),
        { pool: appPool },
      );

      // Revoke Member A WITHOUT touching public.job_schedules (Member A's row stays enabled=true!)
      await changeRole(hhOwnerCtx, memberAId, null, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });

      // Member B creates a shared contract -> MUST ignore revoked Member A's enabled=true schedule
      // and immediately create an active fallback schedule!
      await withScope(
        memberBCtx,
        (tx) =>
          createContract(tx, memberBCtx, {
            visibility: "shared",
            name: "Member B Recovery Policy",
            kind: "utilities",
            startsOn: "2027-01-01",
            endsOn: "2027-12-31",
            noticeOpens: "2027-11-01",
            noticeUnit: "months",
            noticeCount: 1,
            verified: true,
          }),
        { pool: appPool },
      );

      const schedLiveRes = await adminPool.query<{
        schedule_key: string;
        actor_user_id: string;
        enabled: boolean;
      }>(
        `SELECT schedule_key, actor_user_id, enabled
         FROM public.job_schedules
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND kind = $3::text
           AND enabled = true
         ORDER BY schedule_key ASC`,
        [hhLive.workspace.id, hhLive.sharedScopeId, CONTRACT_REMIND_JOB_KIND],
      );
      expect(
        schedLiveRes.rows.some(
          (r) =>
            r.schedule_key === `${CONTRACT_REMIND_SCHEDULE_KEY}:${memberBId}` &&
            r.actor_user_id === memberBId &&
            r.enabled === true,
        ),
      ).toBe(true);
    } finally {
      await app.close();
    }
  }, 60_000);
});

describe("M3v2-26 · Wave B Acceptance Harness (checkWave('B'))", () => {
  it("passes checkWave('B'): 001..028 -> 046 upgrade, epoch revocation, view isolation, double round-trip with Inbox/Project/IOU/Policy & zero PAT in ZIP", async () => {
    await checkWave("B");
  }, 120_000);
});
