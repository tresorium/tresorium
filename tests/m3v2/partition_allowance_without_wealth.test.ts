import crypto from "node:crypto";
import {
  TextReader,
  TextWriter,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  grantAllowance,
  reconcileAllowance,
} from "../../apps/api/src/allowances.js";
import {
  EXPORT_EXCLUDED_TABLES,
  exportAll,
} from "../../apps/api/src/export.js";
import { blockers } from "../../apps/api/src/rollback.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { buildServer, createPgPool } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  type Jar,
  partitionAllowanceAmount,
  RELEASED_MODULES,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ORIGIN = "http://localhost:3493";
const RP_ID = "localhost";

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
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

interface SignedUpUser {
  readonly userId: string;
  readonly workspaceId: string;
  readonly email: string;
  readonly password: string;
  readonly jar: CookieJar;
  readonly csrfToken: string;
  readonly privateScope: {
    readonly workspace_id: string;
    readonly scope_id: string;
    readonly owner_user_id: string;
    readonly visibility: "private";
  };
  readonly sharedScope: {
    readonly workspace_id: string;
    readonly scope_id: string;
    readonly owner_user_id: string;
    readonly visibility: "shared";
  };
}

describe("M3v2-53 · Family allowances managed by assigned guardians without distorting household wealth", () => {
  let db: TestDatabase;
  let dbUrl: string;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    dbUrl = await db.createFreshDatabase();
    const { appliedVersions } = await migrate({ connectionString: dbUrl });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(57);

    adminPool = db.createPool(dbUrl);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );
    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  async function signUp(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
  ): Promise<SignedUpUser> {
    const email = `${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const password = `AllowancePass!${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    const signupRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      payload: { email, password, name: label },
    });
    expect(signupRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(signupRes.headers));
    const userId = (signupRes.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { origin: ORIGIN, cookie: jar.header() },
    });
    expect(csrfRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(csrfRes.headers));
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    const wsRes = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid`,
      [userId],
    );
    const workspaceId = wsRes.rows[0]!.id;

    const scopesRes = await adminPool.query<{
      id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid
         AND (visibility = 'shared' OR owner_user_id = $2::uuid)`,
      [workspaceId, userId],
    );
    const priv = scopesRes.rows.find(
      (r) => r.visibility === "private" && r.owner_user_id === userId,
    )!;
    const shared = scopesRes.rows.find((r) => r.visibility === "shared")!;

    return {
      userId,
      workspaceId,
      email,
      password,
      jar,
      csrfToken,
      privateScope: {
        workspace_id: workspaceId,
        scope_id: priv.id,
        owner_user_id: priv.owner_user_id,
        visibility: "private",
      },
      sharedScope: {
        workspace_id: workspaceId,
        scope_id: shared.id,
        owner_user_id: shared.owner_user_id,
        visibility: "shared",
      },
    };
  }

  it("partitions 10000n by 60/30/10 -> [6000n, 3000n, 1000n] with exact largest-remainder bigint math", () => {
    expect(RELEASED_MODULES.has("family_allowances")).toBe(true);
    expect(partitionAllowanceAmount(10000n, [6000n, 3000n, 1000n])).toEqual([
      6000n,
      3000n,
      1000n,
    ]);
    // Largest-remainder exact sum for non-divisible amounts
    expect(partitionAllowanceAmount(100n, [3334n, 3333n, 3333n])).toEqual([
      34n,
      33n,
      33n,
    ]);
    expect(() =>
      partitionAllowanceAmount(10000n, [6000n, 3000n]),
    ).toThrow();
    expect(() =>
      partitionAllowanceAmount(0n, [6000n, 3000n, 1000n]),
    ).toThrow();
  });

  it("partitions grants idempotently with 0n wealth delta, reconciles 1200n purchase once, enforces restrictive guardian RLS (even for unassigned owner/member & export), revokes schedules, and reassigns guardian on restore", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      verifyMigrations: false,
      scopePool: appPool,
      keyring,
      authOptions: {
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
        rpID: RP_ID,
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
      },
      rateLimit: false,
    });

    try {
      const ownerA = await signUp(app, "allow-owner-a");
      const memberB = await signUp(app, "allow-member-b");
      const memberC = await signUp(app, "allow-member-c");
      const ownerD = await signUp(app, "allow-unassigned-owner-d");
      const restoreOwnerE = await signUp(app, "allow-restore-owner-e");

      // Add Member B (will be assigned co-guardian), Member C (unassigned), Owner D (unassigned owner!) to Owner A's workspace
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES
           ($1::uuid, $2::uuid, 'member', 'active'),
           ($1::uuid, $3::uuid, 'member', 'active'),
           ($1::uuid, $4::uuid, 'owner', 'active')`,
        [ownerA.workspaceId, memberB.userId, memberC.userId, ownerD.userId],
      );
      for (const uid of [memberB.userId, memberC.userId, ownerD.userId]) {
        await adminPool.query(
          `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
           VALUES ($1::uuid, $2::uuid, 'private')`,
          [ownerA.workspaceId, uid],
        );
      }

      const memberBCookie = `${memberB.jar.header()}; tresorium.workspace_id=${ownerA.workspaceId}`;
      const memberCCookie = `${memberC.jar.header()}; tresorium.workspace_id=${ownerA.workspaceId}`;
      const ownerDCookie = `${ownerD.jar.header()}; tresorium.workspace_id=${ownerA.workspaceId}`;

      // 1. Opt-in gate: module disabled -> POST /allowances returns 403
      const disabledRes = await app.inject({
        method: "POST",
        url: "/api/v1/allowances",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "allow-disabled-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          alias: "Zosia",
          currency: "PLN",
          cadence: "monthly",
          defaultGrantMinor: "10000",
          nextOn: "2026-04-01",
          jars: [
            { name: "Spending", bps: 6000 },
            { name: "Bike", bps: 3000, goalMinor: "30000" },
            { name: "Savings", bps: 1000 },
          ],
        },
      });
      expect(disabledRes.statusCode).toBe(403);

      // Enable household + family_allowances
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "allow-enable-mods",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["household", "family_allowances"] },
      });
      expect(enableRes.statusCode).toBe(200);

      // Seed a shared household checking account (1000.00 PLN = 100000n) and a private Owner A account
      const { sharedAccountId, sharedPurchaseTxId, ownerAPrivateTxId } =
        await withScope(
          {
            workspace_id: ownerA.workspaceId,
            user_id: ownerA.userId,
            role: "owner",
          },
          async (tx) => {
            const sAcc = await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Household Checking', 'checking', 'PLN', 'known', 100000, '2026-01-01')
               RETURNING id`,
              [
                ownerA.sharedScope.workspace_id,
                ownerA.sharedScope.scope_id,
                ownerA.sharedScope.owner_user_id,
              ],
            );
            const pAcc = await tx.client.query<{ id: string }>(
              `INSERT INTO public.accounts (
                 workspace_id, scope_id, owner_user_id, visibility,
                 name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Owner A Private', 'checking', 'PLN', 'known', 50000, '2026-01-01')
               RETURNING id`,
              [
                ownerA.privateScope.workspace_id,
                ownerA.privateScope.scope_id,
                ownerA.privateScope.owner_user_id,
              ],
            );
            const sTx = await tx.client.query<{ id: string }>(
              `INSERT INTO public.transactions (
                 workspace_id, scope_id, owner_user_id, visibility,
                 account_id, booked_on, amount_minor, currency, payee, title, source, status
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-04-05', -1200, 'PLN', 'Bookstore', 'Comic book', 'manual', 'posted')
               RETURNING id`,
              [
                ownerA.sharedScope.workspace_id,
                ownerA.sharedScope.scope_id,
                ownerA.sharedScope.owner_user_id,
                sAcc.rows[0]!.id,
              ],
            );
            const pTx = await tx.client.query<{ id: string }>(
              `INSERT INTO public.transactions (
                 workspace_id, scope_id, owner_user_id, visibility,
                 account_id, booked_on, amount_minor, currency, payee, title, source, status
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-04-06', -1200, 'PLN', 'Private Shop', 'Secret item', 'manual', 'posted')
               RETURNING id`,
              [
                ownerA.privateScope.workspace_id,
                ownerA.privateScope.scope_id,
                ownerA.privateScope.owner_user_id,
                pAcc.rows[0]!.id,
              ],
            );
            return {
              sharedAccountId: sAcc.rows[0]!.id,
              sharedPurchaseTxId: sTx.rows[0]!.id,
              ownerAPrivateTxId: pTx.rows[0]!.id,
            };
          },
          { pool: appPool },
        );

      const readHouseholdWealthMinor = async (): Promise<bigint> => {
        const accRes = await adminPool.query<{ bal: string }>(
          `SELECT COALESCE(SUM(a.opening_balance_minor), 0)
                  + COALESCE((SELECT SUM(t.amount_minor) FROM public.transactions t WHERE t.workspace_id = $1::uuid AND t.status = 'posted'), 0) AS bal
           FROM public.accounts a
           WHERE a.workspace_id = $1::uuid`,
          [ownerA.workspaceId],
        );
        return BigInt(accRes.rows[0]!.bal);
      };
      const wealthBefore = await readHouseholdWealthMinor();
      const accountCountBefore = Number(
        (
          await adminPool.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.accounts WHERE workspace_id = $1::uuid`,
            [ownerA.workspaceId],
          )
        ).rows[0]!.cnt,
      );

      // 2. Owner A creates shared allowance program atomically with 60/30/10 jars
      const createRes = await app.inject({
        method: "POST",
        url: "/api/v1/allowances",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "allow-create-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          alias: "Zosia",
          currency: "PLN",
          cadence: "monthly",
          defaultGrantMinor: "10000",
          nextOn: "2026-04-01",
          jars: [
            { name: "Spending", bps: 6000 },
            { name: "Bike", bps: 3000, goalMinor: "30000" },
            { name: "Savings", bps: 1000 },
          ],
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json() as {
        program: { id: string; alias: string; currency: string };
        jars: Array<{ id: string; name: string; bps: number; balanceMinor: string }>;
      };
      expect(created.program.alias).toBe("Zosia");
      expect(created.jars).toHaveLength(3);
      const programId = created.program.id;
      const firstJarId = created.jars[0]!.id;

      // 3. Grant 10000n for occurrence "2026-04" -> [6000n, 3000n, 1000n]
      const jarsAfterGrant: Jar[] = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        (tx) =>
          grantAllowance(
            tx,
            programId,
            { minor: 10000n, currency: "PLN" },
            "2026-04",
          ),
        { pool: appPool },
      );
      expect(jarsAfterGrant.map((j) => j.balance)).toEqual([6000n, 3000n, 1000n]);

      // 4. Replay month "2026-04" (direct & via HTTP) -> ZERO second allocation!
      const jarsAfterReplay = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        (tx) =>
          grantAllowance(
            tx,
            programId,
            { minor: 10000n, currency: "PLN" },
            "2026-04",
          ),
        { pool: appPool },
      );
      expect(jarsAfterReplay.map((j) => j.balance)).toEqual([6000n, 3000n, 1000n]);

      const httpReplayRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${programId}/grants`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "allow-grant-replay-http",
          "content-type": "application/json",
        },
        payload: {
          amountMinor: "10000",
          currency: "PLN",
          occurrence: "2026-04",
        },
      });
      expect(httpReplayRes.statusCode).toBe(200);
      const httpReplayBody = httpReplayRes.json() as {
        replayed: boolean;
        jars: Array<{ balanceMinor: string }>;
      };
      expect(httpReplayBody.replayed).toBe(true);
      expect(httpReplayBody.jars.map((j) => BigInt(j.balanceMinor))).toEqual([
        6000n,
        3000n,
        1000n,
      ]);

      // 5. Wealth delta === 0n and accounts table untouched
      const wealthAfterGrant = await readHouseholdWealthMinor();
      expect(wealthAfterGrant - wealthBefore).toBe(0n);
      const accountCountAfter = Number(
        (
          await adminPool.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.accounts WHERE workspace_id = $1::uuid`,
            [ownerA.workspaceId],
          )
        ).rows[0]!.cnt,
      );
      expect(accountCountAfter).toBe(accountCountBefore);
      expect(sharedAccountId).toBeTruthy();

      // 6. Create draft expense 1200n on first jar -> jar stays 6000n while draft,
      // then reconcile with shared bank transaction (-1200n) -> jar drops ONCE to 4800n!
      const expenseRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${programId}/entries`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "allow-draft-exp-1",
          "content-type": "application/json",
        },
        payload: {
          jarId: firstJarId,
          entryKind: "expense",
          amountMinor: "1200",
          title: "Comic book",
          occurredOn: "2026-04-05",
          approveImmediately: false,
        },
      });
      expect(expenseRes.statusCode).toBe(201);
      const expenseEntryId = (expenseRes.json() as { entry: { id: string } }).entry
        .id;

      // Reconcile draft expense with shared bank transaction
      const reconcileRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${programId}/reconcile`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "allow-reconcile-1",
          "content-type": "application/json",
        },
        payload: {
          entryId: expenseEntryId,
          transactionId: sharedPurchaseTxId,
          splitId: null,
          minor: "1200",
        },
      });
      expect(reconcileRes.statusCode).toBe(200);
      const afterReconcileDetail = await app.inject({
        method: "GET",
        url: `/api/v1/allowances/${programId}`,
        headers: { cookie: ownerA.jar.header() },
      });
      expect(afterReconcileDetail.statusCode).toBe(200);
      const detailAfterReconcile = afterReconcileDetail.json() as {
        jars: Array<{ balanceMinor: string }>;
      };
      expect(
        detailAfterReconcile.jars.map((j) => BigInt(j.balanceMinor)),
      ).toEqual([4800n, 3000n, 1000n]);

      // Double-reconciliation of same entry OR same bank tx -> 409!
      await expect(
        withScope(
          {
            workspace_id: ownerA.workspaceId,
            user_id: ownerA.userId,
            role: "owner",
          },
          (tx) =>
            reconcileAllowance(tx, expenseEntryId, {
              transactionId: sharedPurchaseTxId,
              splitId: null,
              minor: 1200n,
            }),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ statusCode: 409 });

      const secondExpRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${programId}/entries`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "allow-draft-exp-2",
          "content-type": "application/json",
        },
        payload: {
          jarId: firstJarId,
          entryKind: "expense",
          amountMinor: "1200",
          title: "Duplicate link attempt",
          occurredOn: "2026-04-05",
          approveImmediately: false,
        },
      });
      expect(secondExpRes.statusCode).toBe(201);
      const secondExpId = (secondExpRes.json() as { entry: { id: string } }).entry
        .id;
      const doubleTxLinkRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${programId}/reconcile`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "allow-reconcile-dup-tx",
          "content-type": "application/json",
        },
        payload: {
          entryId: secondExpId,
          transactionId: sharedPurchaseTxId,
          splitId: null,
          minor: "1200",
        },
      });
      expect(doubleTxLinkRes.statusCode).toBe(409);

      // Rollback blocker detects reconciled allowance link
      const txBlockers = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        (tx) => blockers(tx, [sharedPurchaseTxId]),
        { pool: appPool },
      );
      expect(txBlockers.get(sharedPurchaseTxId)).toContain(
        "LINKED_ALLOWANCE_ENTRY",
      );

      // 7. Unassigned Member C AND unassigned Owner D -> 404 on direct access and ZERO aggregates on list/export!
      for (const [label, cookie, csrf] of [
        ["unassigned-member-C", memberCCookie, memberC.csrfToken],
        ["unassigned-owner-D", ownerDCookie, ownerD.csrfToken],
      ] as const) {
        const listRes = await app.inject({
          method: "GET",
          url: "/api/v1/allowances",
          headers: { cookie },
        });
        expect(listRes.statusCode, `${label} list`).toBe(200);
        const listBody = listRes.json() as {
          programs: unknown[];
          summary: {
            programCount: number;
            totalsByCurrency: Array<{ currency: string; totalMinor: string }>;
            activeScheduleCount: number;
          };
        };
        expect(listBody.programs, `${label} programs`).toEqual([]);
        expect(listBody.summary.programCount, `${label} count`).toBe(0);
        expect(listBody.summary.totalsByCurrency, `${label} totals`).toEqual([]);
        expect(listBody.summary.activeScheduleCount, `${label} schedules`).toBe(0);

        const getRes = await app.inject({
          method: "GET",
          url: `/api/v1/allowances/${programId}`,
          headers: { cookie },
        });
        expect(getRes.statusCode, `${label} detail`).toBe(404);

        const grantDenied = await app.inject({
          method: "POST",
          url: `/api/v1/allowances/${programId}/grants`,
          headers: {
            origin: ORIGIN,
            cookie,
            "x-csrf-token": csrf,
            "idempotency-key": `denied-grant-${label}`,
            "content-type": "application/json",
          },
          payload: {
            amountMinor: "5000",
            currency: "PLN",
            occurrence: "2026-05",
          },
        });
        expect(grantDenied.statusCode, `${label} grant`).toBe(404);
      }

      // Unassigned Owner D exporting workspace gets ZERO allowance rows (verified by full ZIP decompression!) (M2)
      const ownerDExportChunks: Uint8Array[] = [];
      for await (const chunk of exportAll(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerD.userId,
          role: "owner",
        },
        { view: "all", pool: appPool, bootstrapDb: bootstrapPool, keyring },
      )) {
        ownerDExportChunks.push(chunk);
      }
      const ownerDExportBytes = new Uint8Array(Buffer.concat(ownerDExportChunks));
      const zipReader = new ZipReader(new Uint8ArrayReader(ownerDExportBytes));
      try {
        const zipEntries = await zipReader.getEntries();
        const textByPath = new Map<string, string>();
        for (const entry of zipEntries) {
          if (entry.directory) continue;
          const text = await entry.getData!(new TextWriter());
          textByPath.set(entry.filename, text);
        }
        const manifest = JSON.parse(textByPath.get("manifest.json")!) as {
          files: Array<{ path: string; rows: number }>;
        };
        for (const tbl of [
          "allowance_programs",
          "allowance_jars",
          "allowance_entries",
        ]) {
          const jsonFile = manifest.files.find((f) => f.path === `${tbl}.json`);
          const csvFile = manifest.files.find((f) => f.path === `${tbl}.csv`);
          expect(jsonFile?.rows ?? 0, `unassigned export ${tbl}.json rows`).toBe(0);
          expect(csvFile?.rows ?? 0, `unassigned export ${tbl}.csv rows`).toBe(0);
          expect(JSON.parse(textByPath.get(`${tbl}.json`)!)).toEqual([]);
          const csvLines = (textByPath.get(`${tbl}.csv`) ?? "")
            .trim()
            .split("\n")
            .filter(Boolean);
          expect(csvLines.length, `${tbl}.csv header-only`).toBe(1);
        }
        expect(textByPath.get("allowance_programs.json")).not.toContain("Zosia");
      } finally {
        await zipReader.close();
      }

      // Seed positive controls for job_outbox (dead_letter) & job_effects on Owner A's program
      // so unassigned Owner D's 0-row & dead-letter assertions are strictly non-vacuous (I7)
      const seededJobId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO public.job_outbox (
           id, workspace_id, scope_id, owner_user_id, visibility,
           actor_user_id, actor_role, actor_epoch, kind, module_key,
           resource_id, effect_window, dedupe_key, status, dead_lettered_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
           $4::uuid, 'owner', 1, 'family_allowances.grant', 'family_allowances',
           $5::uuid, '2026-04-01', $6::text, 'dead_letter', now()
         )`,
        [
          seededJobId,
          ownerA.sharedScope.workspace_id,
          ownerA.sharedScope.scope_id,
          ownerA.sharedScope.owner_user_id,
          programId,
          `dlq-allow:${programId}:2026-04-01`,
        ],
      );
      await adminPool.query(
        `INSERT INTO public.job_effects (
           workspace_id, scope_id, owner_user_id, visibility,
           kind, resource_id, effect_window, job_id, actor_user_id
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'family_allowances.grant', $4::uuid, '2026-04-01', $5::uuid, $3::uuid
         )`,
        [
          ownerA.sharedScope.workspace_id,
          ownerA.sharedScope.scope_id,
          ownerA.sharedScope.owner_user_id,
          programId,
          seededJobId,
        ],
      );

      // Positive control: assigned guardian Owner A sees >= 1 row in job_schedules, job_outbox, job_effects & dead-letter
      await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        async (tx) => {
          const schedRes = await tx.client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.job_schedules WHERE kind = 'family_allowances.grant'`,
          );
          expect(Number(schedRes.rows[0]!.cnt)).toBeGreaterThanOrEqual(1);
          const outboxRes = await tx.client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.job_outbox WHERE kind = 'family_allowances.grant'`,
          );
          expect(Number(outboxRes.rows[0]!.cnt)).toBeGreaterThanOrEqual(1);
          const effectsRes = await tx.client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.job_effects WHERE kind = 'family_allowances.grant'`,
          );
          expect(Number(effectsRes.rows[0]!.cnt)).toBeGreaterThanOrEqual(1);
        },
        { pool: appPool },
      );

      const ownerADlqRes = await app.inject({
        method: "GET",
        url: "/api/v1/jobs/dead-letter",
        headers: { cookie: ownerA.jar.header() },
      });
      expect(ownerADlqRes.statusCode).toBe(200);
      expect(ownerADlqRes.body).toContain(seededJobId);

      // Negative check: unassigned Owner D sees 0 family_allowances.grant rows in job_schedules / job_outbox / job_effects / dead-letter (I7)
      await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerD.userId,
          role: "owner",
        },
        async (tx) => {
          const schedRes = await tx.client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.job_schedules WHERE kind = 'family_allowances.grant'`,
          );
          expect(Number(schedRes.rows[0]!.cnt)).toBe(0);
          const outboxRes = await tx.client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.job_outbox WHERE kind = 'family_allowances.grant'`,
          );
          expect(Number(outboxRes.rows[0]!.cnt)).toBe(0);
          const effectsRes = await tx.client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.job_effects WHERE kind = 'family_allowances.grant'`,
          );
          expect(Number(effectsRes.rows[0]!.cnt)).toBe(0);
        },
        { pool: appPool },
      );

      const ownerDDlqRes = await app.inject({
        method: "GET",
        url: "/api/v1/jobs/dead-letter",
        headers: { cookie: ownerDCookie },
      });
      expect(ownerDDlqRes.statusCode).toBe(200);
      expect(ownerDDlqRes.body).not.toContain(seededJobId);
      expect(ownerDDlqRes.body).not.toContain(programId);

      // C2: Unassigned Owner D sees sanitized LINKED_ALLOWANCE_ENTRY blocker AND cannot void or alter amount/splits!
      const ownerDBlockers = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerD.userId,
          role: "owner",
        },
        (tx) => blockers(tx, [sharedPurchaseTxId]),
        { pool: appPool },
      );
      expect(ownerDBlockers.get(sharedPurchaseTxId)).toContain(
        "LINKED_ALLOWANCE_ENTRY",
      );

      const txRevRes = await adminPool.query<{ revision: string }>(
        `SELECT revision::text AS revision FROM public.transactions WHERE id = $1::uuid`,
        [sharedPurchaseTxId],
      );
      const txRevision = txRevRes.rows[0]!.revision;

      const voidLinkedRes = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${sharedPurchaseTxId}/void`,
        headers: {
          origin: ORIGIN,
          cookie: ownerDCookie,
          "x-csrf-token": ownerD.csrfToken,
          "idempotency-key": "void-linked-tx-by-unassigned-owner",
          "content-type": "application/json",
        },
        payload: { revision: txRevision },
      });
      expect(voidLinkedRes.statusCode).toBe(409);
      expect(voidLinkedRes.body).toContain("LINKED_ALLOWANCE_ENTRY");
      expect(voidLinkedRes.body).not.toContain(programId);
      expect(voidLinkedRes.body).not.toContain("Zosia");

      const patchAmountRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/transactions/${sharedPurchaseTxId}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerDCookie,
          "x-csrf-token": ownerD.csrfToken,
          "idempotency-key": "patch-linked-tx-amount-unassigned",
          "content-type": "application/json",
        },
        payload: { revision: txRevision, amountMinor: "-9999" },
      });
      expect(patchAmountRes.statusCode).toBe(409);
      expect(patchAmountRes.body).toContain("LINKED_ALLOWANCE_ENTRY");
      expect(patchAmountRes.body).not.toContain(programId);

      // I11: Unassigned Owner D cannot restore over a workspace that contains Owner A's hidden shared allowance program!
      // (Verify helper returns true in Owner A's workspace for unassigned Owner D)
      const hiddenCheckRes = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerD.userId,
          role: "owner",
        },
        (tx) =>
          tx.client.query<{ has_data: boolean }>(
            `SELECT app_rls.workspace_has_hidden_allowance_data() AS has_data`,
          ),
        { pool: appPool },
      );
      expect(hiddenCheckRes.rows[0]?.has_data).toBe(true);

      // 8. Assign Member B as co-guardian -> Member B sees program, cannot reconcile Owner A's private tx (404),
      // and revoking Member B cancels Member B's scheduled jobs while preserving history!
      const assignRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${programId}/guardians`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "allow-assign-b",
          "content-type": "application/json",
        },
        payload: { guardianUserId: memberB.userId },
      });
      expect(assignRes.statusCode).toBe(201);

      // Member B can now view program
      const bDetailRes = await app.inject({
        method: "GET",
        url: `/api/v1/allowances/${programId}`,
        headers: { cookie: memberBCookie },
      });
      expect(bDetailRes.statusCode).toBe(200);

      // Member B CANNOT link Owner A's private transaction (visibility boundary unchanged!)
      const bPrivateTxAttempt = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${programId}/reconcile`,
        headers: {
          origin: ORIGIN,
          cookie: memberBCookie,
          "x-csrf-token": memberB.csrfToken,
          "idempotency-key": "allow-b-priv-tx-attempt",
          "content-type": "application/json",
        },
        payload: {
          entryId: secondExpId,
          transactionId: ownerAPrivateTxId,
          splitId: null,
          minor: "1200",
        },
      });
      expect(bPrivateTxAttempt.statusCode).toBe(404);

      // Member B records an entry with an Idempotency-Key BEFORE revocation so we can prove
      // replay is blocked after revocation (I3)!
      const memberBIdemKey = "allow-member-b-entry-idem-1";
      const memberBEntryBeforeRevoke = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${programId}/entries`,
        headers: {
          origin: ORIGIN,
          cookie: memberBCookie,
          "x-csrf-token": memberB.csrfToken,
          "idempotency-key": memberBIdemKey,
          "content-type": "application/json",
        },
        payload: {
          jarId: firstJarId,
          entryKind: "expense",
          amountMinor: "100",
          title: "Stickers draft",
          approveImmediately: false,
        },
      });
      expect(memberBEntryBeforeRevoke.statusCode).toBe(201);

      // I4: Mid-export guardian revocation immediately aborts Member B's in-progress export!
      await expect(
        (async () => {
          for await (const _chunk of exportAll(
            {
              workspace_id: ownerA.workspaceId,
              user_id: memberB.userId,
              role: "member",
            },
            {
              view: "all",
              pool: appPool,
              bootstrapDb: bootstrapPool,
              keyring,
              onBeforeTable: async (tbl) => {
                if (tbl === "allowance_programs") {
                  await adminPool.query(
                    `UPDATE public.allowance_guardians
                     SET status = 'revoked', revoked_at = now(), revision = revision + 1
                     WHERE workspace_id = $1::uuid AND program_id = $2::uuid AND guardian_user_id = $3::uuid`,
                    [ownerA.workspaceId, programId, memberB.userId],
                  );
                }
              },
            },
          )) {
            // consuming stream
          }
        })(),
      ).rejects.toThrow(/Guardian authorization changed/i);

      // Restore Member B active guardian so the normal API revocation flow below runs cleanly
      await adminPool.query(
        `UPDATE public.allowance_guardians
         SET status = 'active', revoked_at = NULL, revision = revision + 1
         WHERE workspace_id = $1::uuid AND program_id = $2::uuid AND guardian_user_id = $3::uuid`,
        [ownerA.workspaceId, programId, memberB.userId],
      );

      // Seed a scheduled grant job owned by Member B and verify revoking Member B cancels it!
      await adminPool.query(
        `INSERT INTO public.job_schedules (
           workspace_id, scope_id, owner_user_id, visibility,
           kind, resource_id, schedule_key, interval_seconds, module_key,
           actor_user_id, actor_role, actor_epoch, enabled, next_run_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'shared',
           'family_allowances.grant', $4::uuid, $5::text, 86400, 'family_allowances',
           $6::uuid, 'member', 1, true, now() + interval '1 day'
         )`,
        [
          ownerA.sharedScope.workspace_id,
          ownerA.sharedScope.scope_id,
          ownerA.sharedScope.owner_user_id,
          programId,
          `allow_grant:${programId.replace(/-/g, "")}:${memberB.userId.replace(/-/g, "")}`,
          memberB.userId,
        ],
      );

      const revokeBRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${programId}/guardians/${memberB.userId}/revoke`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "allow-revoke-b",
        },
      });
      expect(revokeBRes.statusCode).toBe(200);

      // Member B immediately loses access (404), idempotency replay is DENIED (404, zero cached balances!) (I3),
      // and scheduled job is disabled!
      const bAfterRevoke = await app.inject({
        method: "GET",
        url: `/api/v1/allowances/${programId}`,
        headers: { cookie: memberBCookie },
      });
      expect(bAfterRevoke.statusCode).toBe(404);

      const bIdemReplayAfterRevoke = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${programId}/entries`,
        headers: {
          origin: ORIGIN,
          cookie: memberBCookie,
          "x-csrf-token": memberB.csrfToken,
          "idempotency-key": memberBIdemKey,
          "content-type": "application/json",
        },
        payload: {
          jarId: firstJarId,
          entryKind: "expense",
          amountMinor: "100",
          title: "Stickers draft",
          approveImmediately: false,
        },
      });
      expect(bIdemReplayAfterRevoke.statusCode).toBe(404);
      expect(bIdemReplayAfterRevoke.body).not.toContain("Stickers draft");

      const bSchedCheck = await adminPool.query<{ enabled: boolean }>(
        `SELECT enabled FROM public.job_schedules
         WHERE workspace_id = $1::uuid
           AND kind = 'family_allowances.grant'
           AND resource_id = $2::uuid
           AND actor_user_id = $3::uuid`,
        [ownerA.workspaceId, programId, memberB.userId],
      );
      expect(bSchedCheck.rows[0]?.enabled).toBe(false);

      // History preserved for Owner A
      const ownerAfterRevoke = await app.inject({
        method: "GET",
        url: `/api/v1/allowances/${programId}`,
        headers: { cookie: ownerA.jar.header() },
      });
      expect(ownerAfterRevoke.statusCode).toBe(200);
      expect(
        (
          ownerAfterRevoke.json() as { jars: Array<{ balanceMinor: string }> }
        ).jars.map((j) => BigInt(j.balanceMinor)),
      ).toEqual([4800n, 3000n, 1000n]);

      // 9. Protected guardian export excludes allowance_guardians, includes program/jars/entries,
      // and restores into Owner E's fresh workspace with automatic new active guardian assignment!
      expect(EXPORT_EXCLUDED_TABLES["public.allowance_guardians"]).toBeTruthy();

      const ownerAExportChunks: Uint8Array[] = [];
      for await (const chunk of exportAll(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        { view: "all", pool: appPool, bootstrapDb: bootstrapPool, keyring },
      )) {
        ownerAExportChunks.push(chunk);
      }
      const ownerAExportZip = new Uint8Array(Buffer.concat(ownerAExportChunks));

      const plan = await planRestore(
        {
          workspace_id: restoreOwnerE.workspaceId,
          user_id: restoreOwnerE.userId,
          role: "owner",
        },
        ownerAExportZip,
        {
          includePrivate: true,
          includeShared: true,
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
        },
      );
      const restoreCtx = {
        workspace_id: restoreOwnerE.workspaceId,
        user_id: restoreOwnerE.userId,
        role: "owner" as const,
      };
      await withScope(
        restoreCtx,
        (tx) =>
          restoreArchive(tx, restoreCtx, ownerAExportZip, plan.digest, {
            includePrivate: true,
            includeShared: true,
            pool: appPool,
            bootstrapDb: bootstrapPool,
            keyring,
          }),
        { pool: appPool },
      );

      // Owner E is now active guardian of the restored program, sees exact balances [4800n, 3000n, 1000n],
      // AND restored recurring program has a runnable schedule rebuilt automatically (I6)!
      const restoredListRes = await app.inject({
        method: "GET",
        url: "/api/v1/allowances",
        headers: { cookie: restoreOwnerE.jar.header() },
      });
      expect(restoredListRes.statusCode).toBe(200);
      const restoredList = restoredListRes.json() as {
        programs: Array<{
          alias: string;
          jars: Array<{ balanceMinor: string }>;
        }>;
        summary: {
          programCount: number;
          totalsByCurrency: Array<{ currency: string; totalMinor: string }>;
          activeScheduleCount: number;
        };
      };
      expect(restoredList.programs).toHaveLength(1);
      expect(restoredList.programs[0]!.alias).toBe("Zosia");
      expect(
        restoredList.programs[0]!.jars.map((j) => BigInt(j.balanceMinor)),
      ).toEqual([4800n, 3000n, 1000n]);
      expect(restoredList.summary.totalsByCurrency).toEqual([
        { currency: "PLN", totalMinor: "8800" },
      ]);
      expect(restoredList.summary.activeScheduleCount).toBe(1);

      // I9: Archive with invalid jar bps sum (!= 10000) is rejected during planRestore!
      const badZipReader = new ZipReader(new Uint8ArrayReader(ownerAExportZip));
      const tamperedWriter = new Uint8ArrayWriter();
      const tamperedZipWriter = new ZipWriter(tamperedWriter);
      try {
        const entries = await badZipReader.getEntries();
        const fileTexts = new Map<string, string>();
        for (const e of entries) {
          if (e.directory) continue;
          fileTexts.set(e.filename, await e.getData!(new TextWriter()));
        }
        // Corrupt allowance_jars.json & .csv bps so active jars sum to 9000 != 10000, and update manifest sha256!
        const parsedJars = JSON.parse(fileTexts.get("allowance_jars.json")!) as Array<
          Record<string, unknown>
        >;
        parsedJars[0]!.bps = 5000;
        const badJarsJson = `${JSON.stringify(parsedJars, null, 2)}\n`;
        fileTexts.set("allowance_jars.json", badJarsJson);
        const origCsv = fileTexts.get("allowance_jars.csv")!;
        const badJarsCsv = origCsv.replace(",6000,", ",5000,");
        fileTexts.set("allowance_jars.csv", badJarsCsv);

        const manifestObj = JSON.parse(fileTexts.get("manifest.json")!) as {
          files: Array<{ path: string; sha256: string; bytes: number; rows: number }>;
        };
        for (const f of manifestObj.files) {
          if (f.path === "allowance_jars.json" || f.path === "allowance_jars.csv") {
            const buf = Buffer.from(fileTexts.get(f.path)!, "utf8");
            f.sha256 = crypto.createHash("sha256").update(buf).digest("hex");
            f.bytes = buf.byteLength;
          }
        }
        fileTexts.set("manifest.json", `${JSON.stringify(manifestObj, null, 2)}\n`);

        for (const [name, content] of fileTexts.entries()) {
          await tamperedZipWriter.add(name, new TextReader(content));
        }
      } finally {
        await badZipReader.close();
      }
      const tamperedZipBytes = await tamperedZipWriter.close();

      const freshRestoreUser = await signUp(app, "allow-tampered-restore");
      await expect(
        planRestore(
          {
            workspace_id: freshRestoreUser.workspaceId,
            user_id: freshRestoreUser.userId,
            role: "owner",
          },
          tamperedZipBytes,
          {
            includePrivate: true,
            includeShared: true,
            pool: appPool,
            bootstrapDb: bootstrapPool,
            keyring,
          },
        ),
      ).rejects.toMatchObject({ code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" });

      // I11: Unassigned Owner D CANNOT restore over a workspace that only contains another guardian's hidden shared allowance program!
      const hiddenWsOwner = await signUp(app, "allow-hidden-ws-owner");
      const hiddenWsCoOwner = await signUp(app, "allow-hidden-ws-coowner");
      const hiddenHhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: hiddenWsOwner.jar.header(),
          "x-csrf-token": hiddenWsOwner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Hidden Allowance Only HH", baseCurrency: "PLN" },
      });
      expect(hiddenHhRes.statusCode).toBe(201);
      const hiddenHhWsId = (hiddenHhRes.json() as { workspace: { id: string } })
        .workspace.id;
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, 'owner', 'active')`,
        [hiddenHhWsId, hiddenWsCoOwner.userId],
      );
      await adminPool.query(
        `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
         VALUES ($1::uuid, $2::uuid, 'private')`,
        [hiddenHhWsId, hiddenWsCoOwner.userId],
      );
      const hiddenOwnerCookie = `${hiddenWsOwner.jar.header()}; tresorium.workspace_id=${hiddenHhWsId}`;
      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: hiddenOwnerCookie,
          "x-csrf-token": hiddenWsOwner.csrfToken,
          "idempotency-key": "hidden-hh-enable",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["household", "family_allowances"] },
      });
      const hiddenProgRes = await app.inject({
        method: "POST",
        url: "/api/v1/allowances",
        headers: {
          origin: ORIGIN,
          cookie: hiddenOwnerCookie,
          "x-csrf-token": hiddenWsOwner.csrfToken,
          "idempotency-key": "hidden-hh-prog",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          alias: "Hidden Kid",
          currency: "PLN",
          cadence: "none",
          jars: [{ name: "Main", bps: 10000 }],
        },
      });
      expect(hiddenProgRes.statusCode).toBe(201);

      // Export a clean household ZIP so workspace kinds match ('household' -> 'household'),
      // then verify co-owner CANNOT restore over a workspace with Owner's hidden shared allowance program!
      const srcHhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: hiddenWsCoOwner.jar.header(),
          "x-csrf-token": hiddenWsCoOwner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Source Household ZIP", baseCurrency: "PLN" },
      });
      expect(srcHhRes.statusCode).toBe(201);
      const srcHhWsId = (srcHhRes.json() as { workspace: { id: string } })
        .workspace.id;
      const hhExportChunks: Uint8Array[] = [];
      for await (const chunk of exportAll(
        {
          workspace_id: srcHhWsId,
          user_id: hiddenWsCoOwner.userId,
          role: "owner",
        },
        { view: "all", pool: appPool, bootstrapDb: bootstrapPool, keyring },
      )) {
        hhExportChunks.push(chunk);
      }
      const householdExportZip = new Uint8Array(Buffer.concat(hhExportChunks));

      // Co-owner sees 0 rows in all visible tables, yet planRestore rejects with RESTORE_TARGET_NOT_EMPTY!
      await expect(
        planRestore(
          {
            workspace_id: hiddenHhWsId,
            user_id: hiddenWsCoOwner.userId,
            role: "owner",
          },
          householdExportZip,
          {
            includePrivate: true,
            includeShared: true,
            pool: appPool,
            bootstrapDb: bootstrapPool,
            keyring,
          },
        ),
      ).rejects.toMatchObject({ code: "RESTORE_TARGET_NOT_EMPTY" });
    } finally {
      await app.close();
    }
  }, 60_000);

  it("closes cross-program double-coverage (C1), sign mismatch & archive validation (I9), membership demotion sync (I5), module re-enable schedules (I6), and multi-currency summary grouping (I8)", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      verifyMigrations: false,
      scopePool: appPool,
      keyring,
      authOptions: {
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
        rpID: RP_ID,
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
      },
      rateLimit: false,
    });

    try {
      const guardianA = await signUp(app, "c1-guardian-a");
      const guardianB = await signUp(app, "c1-guardian-b");

      // Create shared household workspace with Guardian A (owner) & Guardian B (member)
      const hhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: guardianA.jar.header(),
          "x-csrf-token": guardianA.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Disjoint Guardian Household", baseCurrency: "PLN" },
      });
      expect(hhRes.statusCode).toBe(201);
      const wsId = (hhRes.json() as { workspace: { id: string } }).workspace.id;
      const cookieA = `${guardianA.jar.header()}; tresorium.workspace_id=${wsId}`;
      const cookieB = `${guardianB.jar.header()}; tresorium.workspace_id=${wsId}`;

      const sharedScopeRes = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared' LIMIT 1`,
        [wsId],
      );
      const sharedScopeId = sharedScopeRes.rows[0]!.id;

      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, 'member', 'active')`,
        [wsId, guardianB.userId],
      );
      await adminPool.query(
        `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
         VALUES ($1::uuid, $2::uuid, 'private')`,
        [wsId, guardianB.userId],
      );

      // Enable household + family_allowances
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-enable-mods",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["household", "family_allowances"] },
      });
      expect(enableRes.statusCode).toBe(200);

      // Missing nextOn on recurring program -> 422 (I6)
      const missingNextOnRes = await app.inject({
        method: "POST",
        url: "/api/v1/allowances",
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-missing-nexton",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          alias: "NoNextOn",
          currency: "PLN",
          cadence: "monthly",
          defaultGrantMinor: "5000",
          nextOn: null,
          jars: [{ name: "Main", bps: 10000 }],
        },
      });
      expect(missingNextOnRes.statusCode).toBe(422);

      // Program A (guarded ONLY by Guardian A) & Program B (guarded ONLY by Guardian B)
      const progARes = await app.inject({
        method: "POST",
        url: "/api/v1/allowances",
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-prog-a",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          alias: "Kid A",
          currency: "PLN",
          cadence: "monthly",
          defaultGrantMinor: "10000",
          nextOn: "2026-05-01",
          jars: [{ name: "Main", bps: 10000 }],
        },
      });
      expect(progARes.statusCode).toBe(201);
      const progAId = (progARes.json() as { program: { id: string } }).program.id;
      const jarAId = (progARes.json() as { jars: Array<{ id: string }> }).jars[0]!.id;

      const progBRes = await app.inject({
        method: "POST",
        url: "/api/v1/allowances",
        headers: {
          origin: ORIGIN,
          cookie: cookieB,
          "x-csrf-token": guardianB.csrfToken,
          "idempotency-key": "c1-prog-b",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          alias: "Kid B",
          currency: "PLN",
          cadence: "none",
          jars: [{ name: "Main", bps: 10000 }],
        },
      });
      expect(progBRes.statusCode).toBe(201);
      const progBId = (progBRes.json() as { program: { id: string } }).program.id;
      const jarBId = (progBRes.json() as { jars: Array<{ id: string }> }).jars[0]!.id;

      // Also create a JPY program for Guardian A to test multi-currency summary grouping (I8)
      const progJpyRes = await app.inject({
        method: "POST",
        url: "/api/v1/allowances",
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-prog-jpy",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          alias: "Kid JPY",
          currency: "JPY",
          cadence: "none",
          jars: [{ name: "Main", bps: 10000 }],
        },
      });
      expect(progJpyRes.statusCode).toBe(201);
      const progJpyId = (progJpyRes.json() as { program: { id: string } }).program.id;

      await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progAId}/grants`,
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-grant-a-pln",
          "content-type": "application/json",
        },
        payload: { amountMinor: "10000", currency: "PLN", occurrence: "2026-04" },
      });
      await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progJpyId}/grants`,
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-grant-a-jpy",
          "content-type": "application/json",
        },
        payload: { amountMinor: "1000", currency: "JPY", occurrence: "2026-04" },
      });

      const listMultiRes = await app.inject({
        method: "GET",
        url: "/api/v1/allowances",
        headers: { cookie: cookieA },
      });
      expect(listMultiRes.statusCode).toBe(200);
      expect(
        (
          listMultiRes.json() as {
            summary: {
              totalsByCurrency: Array<{ currency: string; totalMinor: string }>;
            };
          }
        ).summary.totalsByCurrency,
      ).toEqual([
        { currency: "JPY", totalMinor: "1000" },
        { currency: "PLN", totalMinor: "10000" },
      ]);

      // Seed shared bank account + 3 transactions (whole-then-split, split-then-whole, inflow sign-mismatch)
      let tx1Id!: string;
      let split1Id!: string;
      let tx2Id!: string;
      let split2Id!: string;
      let inflowTxId!: string;

      await withScope(
        { workspace_id: wsId, user_id: guardianA.userId, role: "owner" },
        async (tx) => {
          const acc = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared Bank', 'checking', 'PLN', 'known', 500000, '2026-01-01')
             RETURNING id`,
            [wsId, sharedScopeId, guardianA.userId],
          );
          const accId = acc.rows[0]!.id;

          const catRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (
               workspace_id, scope_id, owner_user_id, visibility, name, kind
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Kids Toys', 'expense')
             RETURNING id`,
            [wsId, sharedScopeId, guardianA.userId],
          );
          const catId = catRes.rows[0]!.id;

          const t1 = await tx.client.query<{ id: string }>(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, occurred_on, amount_minor, currency, title, status
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-04-02', '2026-04-02', -5000, 'PLN', 'Toy Store 1', 'posted')
             RETURNING id`,
            [wsId, sharedScopeId, guardianA.userId, accId],
          );
          tx1Id = t1.rows[0]!.id;

          const s1 = await tx.client.query<{ id: string }>(
            `INSERT INTO public.splits (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, position, category_id, amount_minor, base_amount_minor, note
             )
             VALUES
               ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 0, $5::uuid, -2500, -2500, 'Part 1'),
               ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 1, $5::uuid, -2500, -2500, 'Part 2')
             RETURNING id`,
            [wsId, sharedScopeId, guardianA.userId, tx1Id, catId],
          );
          split1Id = s1.rows[0]!.id;

          const t2 = await tx.client.query<{ id: string }>(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, occurred_on, amount_minor, currency, title, status
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-04-03', '2026-04-03', -4000, 'PLN', 'Toy Store 2', 'posted')
             RETURNING id`,
            [wsId, sharedScopeId, guardianA.userId, accId],
          );
          tx2Id = t2.rows[0]!.id;

          const s2 = await tx.client.query<{ id: string }>(
            `INSERT INTO public.splits (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, position, category_id, amount_minor, base_amount_minor, note
             )
             VALUES
               ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 0, $5::uuid, -2000, -2000, 'Part A'),
               ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 1, $5::uuid, -2000, -2000, 'Part B')
             RETURNING id`,
            [wsId, sharedScopeId, guardianA.userId, tx2Id, catId],
          );
          split2Id = s2.rows[0]!.id;

          const inflow = await tx.client.query<{ id: string }>(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, occurred_on, amount_minor, currency, title, status
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-04-04', '2026-04-04', 5000, 'PLN', 'Incoming Refund', 'posted')
             RETURNING id`,
            [wsId, sharedScopeId, guardianA.userId, accId],
          );
          inflowTxId = inflow.rows[0]!.id;
        },
        { pool: appPool },
      );

      const createEntry = async (
        cookie: string,
        csrf: string,
        progId: string,
        jarId: string,
        amount: string,
        key: string,
      ) => {
        const res = await app.inject({
          method: "POST",
          url: `/api/v1/allowances/${progId}/entries`,
          headers: {
            origin: ORIGIN,
            cookie,
            "x-csrf-token": csrf,
            "idempotency-key": key,
            "content-type": "application/json",
          },
          payload: {
            jarId,
            entryKind: "expense",
            amountMinor: amount,
            title: `Expense ${key}`,
            approveImmediately: true,
          },
        });
        expect(res.statusCode).toBe(201);
        return (res.json() as { entry: { id: string } }).entry.id;
      };

      const entryA1 = await createEntry(cookieA, guardianA.csrfToken, progAId, jarAId, "5000", "c1-e-a1");
      const entryB1 = await createEntry(cookieB, guardianB.csrfToken, progBId, jarBId, "2500", "c1-e-b1");
      const entryB2 = await createEntry(cookieB, guardianB.csrfToken, progBId, jarBId, "2000", "c1-e-b2");
      const entryA2 = await createEntry(cookieA, guardianA.csrfToken, progAId, jarAId, "4000", "c1-e-a2");

      // I9: Reconciling an expense against an INFLOW bank transaction -> 422 ALLOWANCE_SIGN_MISMATCH!
      const signMismatchRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progAId}/reconcile`,
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-sign-mismatch",
          "content-type": "application/json",
        },
        payload: {
          entryId: entryA1,
          transactionId: inflowTxId,
          splitId: null,
          minor: "5000",
        },
      });
      expect(signMismatchRes.statusCode).toBe(422);
      expect(signMismatchRes.body).toContain("ALLOWANCE_SIGN_MISMATCH");

      // C1 Order 1: Guardian A reconciles WHOLE tx1 -> disjoint Guardian B reconciling split1 -> 409 (zero Program A details!)
      const recA1 = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progAId}/reconcile`,
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-rec-a1",
          "content-type": "application/json",
        },
        payload: {
          entryId: entryA1,
          transactionId: tx1Id,
          splitId: null,
          minor: "5000",
        },
      });
      expect(recA1.statusCode).toBe(200);

      const recB1Conflict = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progBId}/reconcile`,
        headers: {
          origin: ORIGIN,
          cookie: cookieB,
          "x-csrf-token": guardianB.csrfToken,
          "idempotency-key": "c1-rec-b1",
          "content-type": "application/json",
        },
        payload: {
          entryId: entryB1,
          transactionId: tx1Id,
          splitId: split1Id,
          minor: "2500",
        },
      });
      expect(recB1Conflict.statusCode).toBe(409);
      expect(recB1Conflict.body).toContain("ALLOWANCE_SOURCE_ALREADY_RECONCILED");
      expect(recB1Conflict.body).not.toContain(progAId);
      expect(recB1Conflict.body).not.toContain("Kid A");

      // C1 Order 2 (concurrent!): Disjoint Guardian B reconciles split2 & Guardian A reconciles whole tx2 simultaneously ->
      // strictly ONE succeeds (200) and ONE conflicts (409)!
      const [concB2, concA2] = await Promise.all([
        app.inject({
          method: "POST",
          url: `/api/v1/allowances/${progBId}/reconcile`,
          headers: {
            origin: ORIGIN,
            cookie: cookieB,
            "x-csrf-token": guardianB.csrfToken,
            "idempotency-key": "c1-rec-b2-conc",
            "content-type": "application/json",
          },
          payload: {
            entryId: entryB2,
            transactionId: tx2Id,
            splitId: split2Id,
            minor: "2000",
          },
        }),
        app.inject({
          method: "POST",
          url: `/api/v1/allowances/${progAId}/reconcile`,
          headers: {
            origin: ORIGIN,
            cookie: cookieA,
            "x-csrf-token": guardianA.csrfToken,
            "idempotency-key": "c1-rec-a2-conc",
            "content-type": "application/json",
          },
          payload: {
            entryId: entryA2,
            transactionId: tx2Id,
            splitId: null,
            minor: "4000",
          },
        }),
      ]);
      expect([concB2.statusCode, concA2.statusCode].sort()).toEqual([200, 409]);

      // I6: Disable -> re-enable family_allowances module rebuilds active schedule cleanly!
      const disableModRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-disable-mod",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["household"] },
      });
      expect(disableModRes.statusCode).toBe(200);
      const afterDisableList = await app.inject({
        method: "GET",
        url: "/api/v1/allowances",
        headers: { cookie: cookieA },
      });
      expect(
        (afterDisableList.json() as { summary: { activeScheduleCount: number } })
          .summary.activeScheduleCount,
      ).toBe(0);

      const reenableModRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-reenable-mod",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["household", "family_allowances"] },
      });
      expect(reenableModRes.statusCode).toBe(200);
      const afterReenableList = await app.inject({
        method: "GET",
        url: "/api/v1/allowances",
        headers: { cookie: cookieA },
      });
      expect(
        (afterReenableList.json() as { summary: { activeScheduleCount: number } })
          .summary.activeScheduleCount,
      ).toBe(1);

      // I5: Assign Guardian B as co-guardian on Program A, then demote Guardian B to viewer ->
      // membership trigger auto-revokes Guardian B's guardian row, viewer sees 0 rows, Guardian A
      // CANNOT self-revoke as last remaining eligible guardian (422), and promoting B back to member
      // does NOT revive B's old guardian assignment!
      const assignBRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progAId}/guardians`,
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-assign-b",
          "content-type": "application/json",
        },
        payload: { guardianUserId: guardianB.userId },
      });
      expect(assignBRes.statusCode).toBe(201);

      const demoteRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/household/members/${guardianB.userId}`,
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-demote-b-viewer",
          "content-type": "application/json",
        },
        payload: { role: "viewer" },
      });
      expect(demoteRes.statusCode).toBe(200);

      // Demoted viewer B sees 0 allowance_guardians rows (self-read blocked too!)
      await withScope(
        { workspace_id: wsId, user_id: guardianB.userId, role: "viewer" },
        async (tx) => {
          const gCnt = await tx.client.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.allowance_guardians`,
          );
          expect(Number(gCnt.rows[0]!.cnt)).toBe(0);
        },
        { pool: appPool },
      );

      // Guardian A cannot self-revoke because B is no longer an eligible active guardian!
      const selfRevokeDenied = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progAId}/guardians/${guardianA.userId}/revoke`,
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-self-revoke-a-denied",
        },
      });
      expect(selfRevokeDenied.statusCode).toBe(422);
      expect(selfRevokeDenied.body).toContain("ALLOWANCE_LAST_GUARDIAN");

      // Promoting B back to member does NOT auto-revive B's old guardian assignment on Program A!
      const promoteRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/household/members/${guardianB.userId}`,
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c1-promote-b-member",
          "content-type": "application/json",
        },
        payload: { role: "member" },
      });
      expect(promoteRes.statusCode).toBe(200);

      const bAfterPromoteDetail = await app.inject({
        method: "GET",
        url: `/api/v1/allowances/${progAId}`,
        headers: { cookie: cookieB },
      });
      expect(bAfterPromoteDetail.statusCode).toBe(404);

      // C2: POST /transactions/:id/split AND PATCH categoryId: null on reconciled tx -> sanitized 409 LINKED_ALLOWANCE_ENTRY (never 500!)
      const catRowRes = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.categories WHERE workspace_id = $1::uuid LIMIT 1`,
        [wsId],
      );
      const sharedCatId = catRowRes.rows[0]!.id;

      const tx1RevRes = await adminPool.query<{ revision: string }>(
        `SELECT revision::text AS revision FROM public.transactions WHERE id = $1::uuid`,
        [tx1Id],
      );
      const splitEndpointRes = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${tx1Id}/split`,
        headers: {
          origin: ORIGIN,
          cookie: cookieB,
          "x-csrf-token": guardianB.csrfToken,
          "idempotency-key": "c2-split-replace-linked-tx",
          "content-type": "application/json",
        },
        payload: {
          revision: tx1RevRes.rows[0]!.revision,
          parts: [
            { categoryId: sharedCatId, amountMinor: "-3000", note: "New A" },
            { categoryId: sharedCatId, amountMinor: "-2000", note: "New B" },
          ],
        },
      });
      expect(splitEndpointRes.statusCode).toBe(409);
      expect(splitEndpointRes.body).toContain("LINKED_ALLOWANCE_ENTRY");
      expect(splitEndpointRes.body).not.toContain(progAId);

      // Single-split reconciled transaction + PATCH { categoryId: null } -> sanitized 409 LINKED_ALLOWANCE_ENTRY!
      let singleSplitTxId!: string;
      let singleSplitTxRev!: string;
      let singleSplitId!: string;
      await withScope(
        { workspace_id: wsId, user_id: guardianA.userId, role: "owner" },
        async (tx) => {
          const accRow = await tx.client.query<{ id: string }>(
            `SELECT id FROM public.accounts WHERE workspace_id = $1::uuid LIMIT 1`,
            [wsId],
          );
          const t3 = await tx.client.query<{ id: string; revision: string }>(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, occurred_on, amount_minor, currency, title, status, category_id
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-04-05', '2026-04-05', -1500, 'PLN', 'Single Split Store', 'posted', $5::uuid)
             RETURNING id, revision::text AS revision`,
            [wsId, sharedScopeId, guardianA.userId, accRow.rows[0]!.id, sharedCatId],
          );
          singleSplitTxId = t3.rows[0]!.id;
          singleSplitTxRev = t3.rows[0]!.revision;
          const s3 = await tx.client.query<{ id: string }>(
            `INSERT INTO public.splits (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, position, category_id, amount_minor, base_amount_minor, note
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 0, $5::uuid, -1500, -1500, 'Sole Split')
             RETURNING id`,
            [wsId, sharedScopeId, guardianA.userId, singleSplitTxId, sharedCatId],
          );
          singleSplitId = s3.rows[0]!.id;
        },
        { pool: appPool },
      );
      const entrySingleSplit = await createEntry(
        cookieA,
        guardianA.csrfToken,
        progAId,
        jarAId,
        "1500",
        "c2-e-single-split",
      );
      const recSingleSplit = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progAId}/reconcile`,
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "c2-rec-single-split",
          "content-type": "application/json",
        },
        payload: {
          entryId: entrySingleSplit,
          transactionId: singleSplitTxId,
          splitId: singleSplitId,
          minor: "1500",
        },
      });
      expect(recSingleSplit.statusCode).toBe(200);

      const clearCategoryRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/transactions/${singleSplitTxId}`,
        headers: {
          origin: ORIGIN,
          cookie: cookieB,
          "x-csrf-token": guardianB.csrfToken,
          "idempotency-key": "c2-clear-cat-null",
          "content-type": "application/json",
        },
        payload: { revision: singleSplitTxRev, categoryId: null },
      });
      expect(clearCategoryRes.statusCode).toBe(409);
      expect(clearCategoryRes.body).toContain("LINKED_ALLOWANCE_ENTRY");
      expect(clearCategoryRes.body).not.toContain(progAId);

      // I6: Unassigned owner (Guardian A) disabling & re-enabling family_allowances rebuilds
      // Guardian B's recurring program schedule AND eligible role change (member -> owner) refreshes actor_role/actor_epoch!
      const progBRecurRes = await app.inject({
        method: "POST",
        url: "/api/v1/allowances",
        headers: {
          origin: ORIGIN,
          cookie: cookieB,
          "x-csrf-token": guardianB.csrfToken,
          "idempotency-key": "i6-prog-b-recurring",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          alias: "Kid B Recurring",
          currency: "PLN",
          cadence: "monthly",
          defaultGrantMinor: "6000",
          nextOn: "2026-06-01",
          jars: [{ name: "Main", bps: 10000 }],
        },
      });
      expect(progBRecurRes.statusCode).toBe(201);
      const progBRecurId = (progBRecurRes.json() as { program: { id: string } })
        .program.id;

      // Owner A (NOT assigned to Kid B Recurring!) toggles module OFF then ON
      const toggleOffRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "i6-unassigned-toggle-off",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["household"] },
      });
      expect(toggleOffRes.statusCode).toBe(200);

      // While module is OFF, Guardian B's recurring schedule is paused (activeScheduleCount === 0)
      const bListWhileOff = await app.inject({
        method: "GET",
        url: "/api/v1/allowances",
        headers: { cookie: cookieB },
      });
      expect(bListWhileOff.statusCode).toBe(200);
      expect(
        (bListWhileOff.json() as { summary: { activeScheduleCount: number } })
          .summary.activeScheduleCount,
      ).toBe(0);

      const toggleOnRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "i6-unassigned-toggle-on",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["household", "family_allowances"] },
      });
      expect(toggleOnRes.statusCode).toBe(200);

      // Guardian B's recurring program schedule is rebuilt and runnable!
      const bListAfterToggle = await app.inject({
        method: "GET",
        url: "/api/v1/allowances",
        headers: { cookie: cookieB },
      });
      expect(bListAfterToggle.statusCode).toBe(200);
      expect(
        (bListAfterToggle.json() as { summary: { activeScheduleCount: number } })
          .summary.activeScheduleCount,
      ).toBe(1);

      // I5: Member guardian B (BEFORE promotion to owner!) can assign co-guardian A
      // via SECURITY DEFINER FOR SHARE membership locking helper (not blocked by owner-only memberships UPDATE policy)!
      const assignAOntoBAsMemberRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progBRecurId}/guardians`,
        headers: {
          origin: ORIGIN,
          cookie: cookieB,
          "x-csrf-token": guardianB.csrfToken,
          "idempotency-key": "i5-member-assign-a-onto-b",
          "content-type": "application/json",
        },
        payload: { guardianUserId: guardianA.userId },
      });
      expect(assignAOntoBAsMemberRes.statusCode).toBe(201);

      // Promote Guardian B from member -> owner (bumps role + epoch): schedule refreshes live (actor_role, actor_epoch)!
      const bPromoteOwnerRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/household/members/${guardianB.userId}`,
        headers: {
          origin: ORIGIN,
          cookie: cookieA,
          "x-csrf-token": guardianA.csrfToken,
          "idempotency-key": "i6-promote-b-owner",
          "content-type": "application/json",
        },
        payload: { role: "owner" },
      });
      expect(bPromoteOwnerRes.statusCode).toBe(200);

      const bListAfterPromoteOwner = await app.inject({
        method: "GET",
        url: "/api/v1/allowances",
        headers: { cookie: cookieB },
      });
      expect(
        (
          bListAfterPromoteOwner.json() as {
            summary: { activeScheduleCount: number };
          }
        ).summary.activeScheduleCount,
      ).toBe(1);

      // Guardian B SELF-REVOKES from Kid B Recurring -> schedule automatically re-homes to Guardian A (I6)!
      const bSelfRevokeRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progBRecurId}/guardians/${guardianB.userId}/revoke`,
        headers: {
          origin: ORIGIN,
          cookie: cookieB,
          "x-csrf-token": guardianB.csrfToken,
          "idempotency-key": "i6-b-self-revoke",
        },
      });
      expect(bSelfRevokeRes.statusCode).toBe(200);

      const aListAfterSelfRevoke = await app.inject({
        method: "GET",
        url: "/api/v1/allowances",
        headers: { cookie: cookieA },
      });
      // Guardian A now has BOTH Program A AND re-homed Kid B Recurring runnable schedules (= 2)!
      expect(
        (
          aListAfterSelfRevoke.json() as {
            summary: { activeScheduleCount: number };
          }
        ).summary.activeScheduleCount,
      ).toBe(2);

      // I4: Direct exportAll(ctx, { pool: discreteSingleConnPool }) WITHOUT bootstrapDb on a max:1 pool
      // configured via discrete `{ host, port, user, password, database }` (where pg-pool marks `password`
      // non-enumerable!) does NOT drop password, does NOT deadlock, and aborts cleanly on mid-stream revocation!
      const singleConnAppUrl = await db.createRestrictedLoginUrl(
        ["tresorium_app"],
        dbUrl,
      );
      const parsedUrl = new URL(singleConnAppUrl);
      const discreteSingleConnPool = createPgPool({
        host: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : 5432,
        database: parsedUrl.pathname.replace(/^\//, ""),
        user: decodeURIComponent(parsedUrl.username),
        password: decodeURIComponent(parsedUrl.password),
        max: 1,
      });
      // Prove the regression actually exercises pg-pool's non-enumerable `password` property
      expect(
        Object.prototype.propertyIsEnumerable.call(
          discreteSingleConnPool.options,
          "password",
        ),
      ).toBe(false);
      expect(discreteSingleConnPool.options.password).toBe(
        decodeURIComponent(parsedUrl.password),
      );
      try {
        const directChunks: Uint8Array[] = [];
        for await (const chunk of exportAll(
          { workspace_id: wsId, user_id: guardianA.userId, role: "owner" },
          { view: "all", pool: discreteSingleConnPool, keyring },
        )) {
          directChunks.push(chunk);
        }
        expect(Buffer.concat(directChunks).byteLength).toBeGreaterThan(0);

        await expect(
          (async () => {
            for await (const _chunk of exportAll(
              { workspace_id: wsId, user_id: guardianA.userId, role: "owner" },
              {
                view: "all",
                pool: discreteSingleConnPool,
                keyring,
                onBeforeTable: async (tbl) => {
                  if (tbl === "allowance_programs") {
                    await adminPool.query(
                      `UPDATE public.allowance_guardians
                       SET status = 'revoked', revoked_at = now(), revision = revision + 1
                       WHERE workspace_id = $1::uuid AND program_id = $2::uuid AND guardian_user_id = $3::uuid`,
                      [wsId, progBRecurId, guardianA.userId],
                    );
                  }
                },
              },
            )) {
              // consuming stream
            }
          })(),
        ).rejects.toMatchObject({ code: "GUARDIAN_ACCESS_CHANGED" });
      } finally {
        await discreteSingleConnPool.end();
      }
    } finally {
      await app.close();
    }
  }, 60_000);
});
