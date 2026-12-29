import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createBusinessWorkspace,
  markOwnerTransfer,
} from "../../apps/api/src/business.js";
import { computeForecast } from "../../apps/api/src/forecast.js";
import { listUserWorkspaces } from "../../apps/api/src/household.js";
import { blockers } from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  createBudgetCore,
  evaluateBudgets,
  RELEASED_MODULES,
  report,
  validateModules,
  ValidationError,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import {
  createTestDatabase,
  type TestDatabase,
  type TestPgPool,
} from "../pg.js";

const ORIGIN = "http://localhost:3495";

class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(rawHeaders: string | string[] | number | undefined): void {
    if (!rawHeaders) return;
    const list = Array.isArray(rawHeaders) ? rawHeaders : [String(rawHeaders)];
    for (const raw of list) {
      const first = raw.split(";")[0]?.trim();
      if (!first) continue;
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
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

async function signUpUser(
  app: Awaited<ReturnType<typeof buildServer>>,
  adminPool: TestPgPool,
  email: string,
  name: string,
): Promise<{
  userId: string;
  workspaceId: string;
  jar: CookieJar;
  csrfToken: string;
}> {
  const jar = new CookieJar();
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    payload: {
      email,
      password: "Business-Password-1234!",
      name,
    },
  });
  expect(res.statusCode).toBe(200);
  jar.absorb(res.headers["set-cookie"]);
  const userId = (res.json() as { user: { id: string } }).user.id;

  const csrfRes = await app.inject({
    method: "GET",
    url: "/api/security/csrf",
    headers: { origin: ORIGIN, cookie: jar.header() },
  });
  expect(csrfRes.statusCode).toBe(200);
  jar.absorb(csrfRes.headers["set-cookie"]);
  const { csrfToken } = csrfRes.json() as { csrfToken: string };

  const wsRes = await adminPool.query<{ id: string }>(
    `SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid`,
    [userId],
  );
  const workspaceId = wsRes.rows[0]!.id;

  return {
    userId,
    workspaceId,
    jar,
    csrfToken,
  };
}

describe("M3v2-55 · Separate business workspace & owner transfers (058)", () => {
  let db: TestDatabase;
  let dbUrl: string;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    dbUrl = await db.createFreshDatabase();
    const migrated = await migrate({ connectionString: dbUrl });
    expect(migrated.appliedVersions).toEqual(
      await getExpectedMigrationVersions(),
    );
    expect(migrated.appliedVersions).toContain(58);

    adminPool = db.createPool(dbUrl);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );
    keyring = createKeyring({
      activeVersion: 1,
      keys: {
        1: crypto.randomBytes(32),
      },
    });
  }, 120_000);

  afterAll(async () => {
    await db.cleanup();
  }, 60_000);

  it("releases business module strictly for business workspaces and enforces opt-in separation", () => {
    expect(RELEASED_MODULES.has("business")).toBe(true);
    expect(validateModules(["business"], "business")).toEqual(["business"]);
    expect(() => validateModules(["business"], "personal")).toThrow(
      ValidationError,
    );
    expect(() => validateModules(["business"], "household")).toThrow(
      ValidationError,
    );
  });

  it("creates an isolated business workspace with distinct ID/scopes/keys, enforces cross-workspace 404 & FK 23503, preserves export when disabled, and excludes owner transfers from income/consumption/budgets/forecast", async () => {
    const app = await buildServer({
      databaseUrl: dbUrl,
      scopePool: appPool,
      keyring,
      staticDir: false,
      verifyMigrations: false,
      authOptions: {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        trustedOrigins: [ORIGIN],
        baseURL: ORIGIN,
      },
    });
    await app.ready();

    try {
      const owner = await signUpUser(
        app,
        adminPool,
        "founder@example.test",
        "Founder One",
      );

      // Seed a personal account + personal invoice document in the personal workspace
      const personalAccRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-personal-acc",
          "content-type": "application/json",
        },
        payload: {
          name: "Personal Checking",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "0",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(personalAccRes.statusCode).toBe(201);
      const personalAccountId = (
        personalAccRes.json() as { account: { id: string } }
      ).account.id;

      // Seed a personal invoice row directly in personal private scope
      const personalScopeRes = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.scopes
         WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid`,
        [owner.workspaceId, owner.userId],
      );
      const personalPrivateScopeId = personalScopeRes.rows[0]!.id;
      const personalInvoiceId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO public.documents (
           id, workspace_id, scope_id, owner_user_id, visibility,
           doc_type, status, mime_type, original_filename,
           plain_size_bytes, cipher_size_bytes, plain_sha256,
           uploaded_by_user_id, storage_backend, storage_key,
           wrapped_file_key, wrap_nonce, wrap_tag,
           key_version, content_nonce, content_tag
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
           'invoice', 'ready', 'application/pdf', 'personal-invoice.pdf',
           128, 128, $5::bytea,
           $4::uuid, 'disk', 'personal/invoice-00001.enc',
           $6::bytea, $7::bytea, $8::bytea,
           1, $9::bytea, $10::bytea
         )`,
        [
          personalInvoiceId,
          owner.workspaceId,
          personalPrivateScopeId,
          owner.userId,
          Buffer.alloc(32, 0xaa),
          Buffer.alloc(32, 1),
          Buffer.alloc(12, 2),
          Buffer.alloc(16, 3),
          Buffer.alloc(12, 4),
          Buffer.alloc(16, 5),
        ],
      );

      // 1. Direct helper createBusinessWorkspace returns distinct ID
      const helperBizId = await createBusinessWorkspace(
        owner.userId,
        "Helper Studio Sp. z o.o.",
        "PL",
        "PL5250001090",
        {
          bootstrapDb: bootstrapPool,
          scopePool: appPool,
          keyring,
        },
      );
      expect(helperBizId).not.toBe(owner.workspaceId);

      // 2. HTTP POST /api/v1/workspaces/business requires session (PAT blocked) and creates isolated business workspace without auto-switching
      const patRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          name: "read-pat",
          scopes: ["read:workspace"],
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      });
      expect(patRes.statusCode).toBe(201);
      const patToken = (patRes.json() as { token: string }).token;

      const patBizAttempt = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/business",
        headers: {
          authorization: `Bearer ${patToken}`,
          "content-type": "application/json",
        },
        payload: {
          name: "PAT Blocked JDG",
          country: "PL",
          taxId: "PL1234567890",
        },
      });
      expect(patBizAttempt.statusCode).toBe(403);

      const createBizRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/business",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          name: "Acme JDG",
          country: "PL",
          taxId: "PL5261040828",
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
        },
      });
      expect(createBizRes.statusCode).toBe(201);
      const bizCreated = createBizRes.json() as {
        workspace: {
          id: string;
          kind: string;
          name: string;
          country: string;
          enabledModules: string[];
        };
        taxId: string | null;
      };
      const kind = bizCreated.workspace.kind;
      expect(kind).toBe("business");
      expect(bizCreated.workspace.id).not.toBe(owner.workspaceId);
      expect(bizCreated.workspace.enabledModules).toEqual(["business"]);
      expect(bizCreated.taxId).toBe("PL5261040828");

      const businessWorkspaceId = bizCreated.workspace.id;

      // Active session workspace is STILL personal until explicit switch
      const beforeSwitchList = await app.inject({
        method: "GET",
        url: "/api/v1/workspaces",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(beforeSwitchList.statusCode).toBe(200);
      const beforeSwitchBody = beforeSwitchList.json() as {
        activeWorkspaceId: string;
        workspaces: Array<Record<string, unknown>>;
      };
      expect(beforeSwitchBody.activeWorkspaceId).toBe(owner.workspaceId);
      // Private business configuration (taxId) MUST NEVER appear in /workspaces list
      for (const ws of beforeSwitchBody.workspaces) {
        expect("taxId" in ws).toBe(false);
        expect(JSON.stringify(ws)).not.toContain("PL5261040828");
      }

      // Personal workspace CANNOT read /business/workspace (403/404)
      const bizEndpointFromPersonal = await app.inject({
        method: "GET",
        url: "/api/v1/business/workspace",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(bizEndpointFromPersonal.statusCode).toBe(403);

      // Verify distinct scopes and distinct key_versions DEKs between personal & business
      const bizScopesRes = await adminPool.query<{ id: string; visibility: string }>(
        `SELECT id, visibility FROM public.scopes WHERE workspace_id = $1::uuid`,
        [businessWorkspaceId],
      );
      const personalScopesRes = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid`,
        [owner.workspaceId],
      );
      expect(bizScopesRes.rows).toHaveLength(2);
      const personalScopeSet = new Set(personalScopesRes.rows.map((r) => r.id));
      for (const s of bizScopesRes.rows) {
        expect(personalScopeSet.has(s.id)).toBe(false);
      }

      const bizKeysRes = await adminPool.query<{ id: string; scope_id: string }>(
        `SELECT id, scope_id FROM public.key_versions WHERE workspace_id = $1::uuid AND status = 'active'`,
        [businessWorkspaceId],
      );
      expect(bizKeysRes.rows).toHaveLength(2);

      // Verify NO workspace conversion allowed (personal -> business fails with 22023)
      await expect(
        adminPool.query(
          `UPDATE public.workspaces SET kind = 'business' WHERE id = $1::uuid`,
          [owner.workspaceId],
        ),
      ).rejects.toMatchObject({ code: "22023" });

      // Verify personal/household workspace cannot store tax_id (CHECK 23514)
      await expect(
        adminPool.query(
          `UPDATE public.workspaces SET tax_id = 'PL1111111111' WHERE id = $1::uuid`,
          [owner.workspaceId],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // Verify create_business_workspace is revoked from tresorium_app
      await expect(
        appPool.query(
          `SELECT * FROM app_bootstrap.create_business_workspace($1::uuid, 'Sneaky', 'PL', NULL, 'PLN', 'Europe/Warsaw')`,
          [owner.userId],
        ),
      ).rejects.toMatchObject({ code: "42501" });

      // 3. Explicit switch to business workspace
      const switchToBiz = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/switch",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { workspaceId: businessWorkspaceId },
      });
      expect(switchToBiz.statusCode).toBe(200);
      owner.jar.absorb(switchToBiz.headers["set-cookie"]);

      const bizInfoRes = await app.inject({
        method: "GET",
        url: "/api/v1/business/workspace",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(bizInfoRes.statusCode).toBe(200);
      expect(bizInfoRes.json()).toMatchObject({
        workspace: {
          id: businessWorkspaceId,
          kind: "business",
          name: "Acme JDG",
          taxId: "PL5261040828",
        },
      });

      // 4. Attempting to pass personal account or personal invoice in business workspace -> 404
      const crossAccountTx = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-cross-acc",
          "content-type": "application/json",
        },
        payload: {
          accountId: personalAccountId,
          bookedOn: "2026-03-10",
          amountMinor: "-10000",
          payee: "Cross Account Probe",
        },
      });
      expect(crossAccountTx.statusCode).toBe(404);

      // Enable receipts_invoices in business workspace so cross-workspace invoice probe exercises real RLS 404 (not 403 MODULE_DISABLED)
      const enableDocsInBiz = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-enable-docs",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["business", "receipts_invoices"] },
      });
      expect(enableDocsInBiz.statusCode).toBe(200);

      const crossInvoiceGet = await app.inject({
        method: "GET",
        url: `/api/v1/documents/${personalInvoiceId}`,
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(crossInvoiceGet.statusCode).toBe(404);

      // Direct cross-workspace FK violation -> PostgreSQL 23503
      const bizSharedScopeId = bizScopesRes.rows.find(
        (r) => r.visibility === "shared",
      )!.id;
      await expect(
        adminPool.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, '2026-03-10', -5000, 'PLN', 'FK Probe'
           )`,
          [businessWorkspaceId, bizSharedScopeId, owner.userId, personalAccountId],
        ),
      ).rejects.toMatchObject({ code: "23503" });

      // 5. Create business account, revenue (+100000), and owner payout (-40000)
      const bizAccRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-acc",
          "content-type": "application/json",
        },
        payload: {
          name: "Business Checking",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "0",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(bizAccRes.statusCode).toBe(201);
      const bizAccountId = (bizAccRes.json() as { account: { id: string } })
        .account.id;

      const bizRevRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-rev",
          "content-type": "application/json",
        },
        payload: {
          accountId: bizAccountId,
          bookedOn: "2026-03-05",
          amountMinor: "100000",
          payee: "Client Invoice #1",
        },
      });
      expect(bizRevRes.statusCode).toBe(201);

      const bizPayoutRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-payout",
          "content-type": "application/json",
        },
        payload: {
          accountId: bizAccountId,
          bookedOn: "2026-03-10",
          amountMinor: "-40000",
          payee: "Owner Transfer Out",
        },
      });
      expect(bizPayoutRes.statusCode).toBe(201);
      const bizPayoutTx = (
        bizPayoutRes.json() as {
          transaction: { id: string; revision: string; ownerTransfer: boolean };
        }
      ).transaction;
      expect(bizPayoutTx.ownerTransfer).toBe(false);

      // Confirmation is required
      const unconfirmedAttempt = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${bizPayoutTx.id}/owner-transfer`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-unconfirmed",
          "content-type": "application/json",
        },
        payload: {
          confirmed: false,
          revision: bizPayoutTx.revision,
        },
      });
      expect(unconfirmedAttempt.statusCode).toBe(422);

      // Explicitly mark business payout as owner_transfer
      const markBizRes = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${bizPayoutTx.id}/owner-transfer`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-mark-biz",
          "content-type": "application/json",
        },
        payload: {
          confirmed: true,
          revision: bizPayoutTx.revision,
        },
      });
      expect(markBizRes.statusCode).toBe(200);
      expect(
        (markBizRes.json() as { transaction: { ownerTransfer: boolean } })
          .transaction.ownerTransfer,
      ).toBe(true);

      // Verify rollback protects owner_transfer transaction
      const bizCtx = {
        workspace_id: businessWorkspaceId,
        user_id: owner.userId,
        role: "owner" as const,
      };
      const bizBlockers = await withScope(
        bizCtx,
        (tx) => blockers(tx, [bizPayoutTx.id]),
        { pool: appPool },
      );
      expect(bizBlockers.get(bizPayoutTx.id)).toContain("OWNER_TRANSFER_MARKED");

      // Verify business analytics: income=100000n, expense=0n (payout excluded), balance=60000n
      const bizReport = await withScope(
        bizCtx,
        (tx) =>
          report(tx, "all", "2026-03-01", "2026-04-01", {
            balanceAsOf: "2026-03-31",
          }),
        { pool: appPool },
      );
      expect(bizReport.income).toBe(100000n);
      expect(bizReport.expense).toBe(0n);
      expect(bizReport.accountBalances[0]?.balanceMinor).toBe(60000n);

      // 6. Disabling business module leaves export intact and blocks business-only endpoint
      const disableBizRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-disable-biz",
          "content-type": "application/json",
        },
        payload: { enabledModules: [] },
      });
      expect(disableBizRes.statusCode).toBe(200);

      const disabledBizInfo = await app.inject({
        method: "GET",
        url: "/api/v1/business/workspace",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(disabledBizInfo.statusCode).toBe(403);

      const exportWhileDisabled = await app.inject({
        method: "GET",
        url: "/api/v1/export?view=all",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(exportWhileDisabled.statusCode).toBe(200);
      expect(exportWhileDisabled.headers["content-type"]).toContain(
        "application/zip",
      );

      // Re-enable business module cleanly
      const reenableBizRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-reenable-biz",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["business"] },
      });
      expect(reenableBizRes.statusCode).toBe(200);

      // 7. Switch back to personal workspace and mark personal inflow independently
      const switchBackRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/switch",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { workspaceId: owner.workspaceId },
      });
      expect(switchBackRes.statusCode).toBe(200);
      owner.jar.absorb(switchBackRes.headers["set-cookie"]);

      // Create an expense category + budget in personal workspace
      const personalCtx = {
        workspace_id: owner.workspaceId,
        user_id: owner.userId,
        role: "owner" as const,
      };
      const expenseCatId = await withScope(
        personalCtx,
        async (tx) => {
          const r = await tx.client.query<{ id: string }>(
            `INSERT INTO public.categories (workspace_id, scope_id, owner_user_id, visibility, name, kind)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Living', 'expense')
             RETURNING id`,
            [owner.workspaceId, personalPrivateScopeId, owner.userId],
          );
          return r.rows[0]!.id;
        },
        { pool: appPool },
      );

      const personalInflowRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-personal-inflow",
          "content-type": "application/json",
        },
        payload: {
          accountId: personalAccountId,
          bookedOn: "2026-03-10",
          amountMinor: "40000",
          payee: "Transfer From Acme JDG",
        },
      });
      expect(personalInflowRes.statusCode).toBe(201);
      const personalInflowTx = (
        personalInflowRes.json() as {
          transaction: { id: string; revision: string };
        }
      ).transaction;

      // Also post an ordinary personal expense (-15000) and a personal capital contribution (-5000) marked as owner_transfer
      const personalExpenseRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-personal-expense",
          "content-type": "application/json",
        },
        payload: {
          accountId: personalAccountId,
          bookedOn: "2026-03-12",
          amountMinor: "-15000",
          payee: "Grocery Store",
          categoryId: expenseCatId,
        },
      });
      expect(personalExpenseRes.statusCode).toBe(201);

      const personalContribRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-personal-contrib",
          "content-type": "application/json",
        },
        payload: {
          accountId: personalAccountId,
          bookedOn: "2026-03-15",
          amountMinor: "-5000",
          payee: "Capital Top-up to Acme JDG",
          categoryId: expenseCatId,
        },
      });
      expect(personalContribRes.statusCode).toBe(201);
      const personalContribTx = (
        personalContribRes.json() as {
          transaction: { id: string; revision: string };
        }
      ).transaction;

      // Mark personal inflow via markOwnerTransfer helper directly, and personal capital contribution via HTTP
      await withScope(
        personalCtx,
        (tx) =>
          markOwnerTransfer(
            tx,
            personalInflowTx.id,
            BigInt(personalInflowTx.revision),
          ),
        { pool: appPool },
      );

      const markContribRes = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${personalContribTx.id}/owner-transfer`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-mark-contrib",
          "content-type": "application/json",
        },
        payload: {
          confirmed: true,
          revision: personalContribTx.revision,
        },
      });
      expect(markContribRes.statusCode).toBe(200);

      // Personal analytics: income = 0n (no second income!), expense = 15000n (capital top-up excluded), balance = 40000 - 15000 - 5000 = 20000n!
      const personalReport = await withScope(
        personalCtx,
        (tx) =>
          report(tx, "all", "2026-03-01", "2026-04-01", {
            balanceAsOf: "2026-03-31",
          }),
        { pool: appPool },
      );
      expect(personalReport.income).toBe(0n);
      expect(personalReport.expense).toBe(15000n);
      expect(personalReport.accountBalances[0]?.balanceMinor).toBe(20000n);

      // Budget evaluation excludes owner_transfer (-5000) so spent = 15000n only
      const budgetResult = await withScope(
        personalCtx,
        async (tx) => {
          await createBudgetCore(
            tx,
            {
              workspace_id: owner.workspaceId,
              scope_id: personalPrivateScopeId,
              owner_user_id: owner.userId,
              visibility: "private",
            },
            {
              name: "Living March",
              periodKind: "monthly",
              limitMinor: 20000n,
              startsOn: "2026-03-01",
              categoryIds: [expenseCatId],
            },
          );
          return evaluateBudgets(tx, "all", "2026-03-20");
        },
        { pool: appPool },
      );
      expect(budgetResult.budgets[0]?.spentMinor).toBe(15000n);

      // Enable subscriptions_cards (forecasting) in personal workspace before computing forecast
      const enableForecastRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-enable-forecast",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["budgets", "subscriptions_cards"] },
      });
      expect(enableForecastRes.statusCode).toBe(200);

      // Forecast variable baseline excludes owner_transfer outflows (-5000), keeping only -15000 ordinary spend
      const forecastResult = await withScope(
        personalCtx,
        (tx) =>
          computeForecast(tx, {
            months: 3,
            view: "all",
            asOf: "2026-04-01",
          }),
        { pool: appPool },
      );
      expect(forecastResult.points[0]?.variableExpenseMinor).toBe("-15000");

      // listUserWorkspaces returns personal + both business workspaces
      const listed = await listUserWorkspaces(owner.userId, {
        bootstrapDb: bootstrapPool,
      });
      expect(listed.some((w) => w.id === businessWorkspaceId && w.kind === "business")).toBe(
        true,
      );
      expect(listed.some((w) => w.id === helperBizId && w.kind === "business")).toBe(
        true,
      );

      // Finding 8: Verify idempotent DEK recovery on GET /business/workspace after deleting a DEK row,
      // AND verify Minor 2 mixed-currency ownerTransferSummary never adds raw EUR + PLN!
      const switchBackBiz = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/switch",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { workspaceId: businessWorkspaceId },
      });
      expect(switchBackBiz.statusCode).toBe(200);
      owner.jar.absorb(switchBackBiz.headers["set-cookie"]);

      // Delete active DEK for shared scope to simulate post-bootstrap crash, then GET /business/workspace heals it idempotently
      await adminPool.query(
        `DELETE FROM public.key_versions WHERE workspace_id = $1::uuid AND scope_id = $2::uuid`,
        [businessWorkspaceId, bizSharedScopeId],
      );
      const eurBizAccRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-eur-acc",
          "content-type": "application/json",
        },
        payload: {
          name: "Business EUR",
          kind: "checking",
          currency: "EUR",
          visibility: "shared",
          openingBalanceMinor: "100000",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(eurBizAccRes.statusCode).toBe(201);
      const eurBizAccId = (eurBizAccRes.json() as { account: { id: string } })
        .account.id;
      const eurOutRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-eur-ot",
          "content-type": "application/json",
        },
        payload: {
          accountId: eurBizAccId,
          bookedOn: "2026-03-11",
          amountMinor: "-10000",
          payee: "Owner EUR Out",
        },
      });
      expect(eurOutRes.statusCode).toBe(201);
      const eurOutTx = (
        eurOutRes.json() as { transaction: { id: string; revision: string } }
      ).transaction;
      const markEurOt = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${eurOutTx.id}/owner-transfer`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "biz-t55-mark-eur-ot",
          "content-type": "application/json",
        },
        payload: { revision: eurOutTx.revision, confirmed: true, ownerTransfer: true },
      });
      expect(markEurOt.statusCode).toBe(200);

      const healedDetailRes = await app.inject({
        method: "GET",
        url: "/api/v1/business/workspace",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(healedDetailRes.statusCode).toBe(200);
      const healedDetail = healedDetailRes.json() as {
        ownerTransferSummary: {
          markedCount: number;
          currency: string;
          outflowMinor: string;
          byCurrency: Array<{ currency: string; outflowMinor: string }>;
        };
      };
      // Healed DEK count restored to 2
      const restoredKeys = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.key_versions WHERE workspace_id = $1::uuid AND status = 'active'`,
        [businessWorkspaceId],
      );
      expect(restoredKeys.rows).toHaveLength(2);
      // Mixed-currency summary NEVER sums raw EUR (10000) into PLN (40000) directly; byCurrency separates EUR & PLN
      expect(healedDetail.ownerTransferSummary.currency).toBe("PLN");
      expect(healedDetail.ownerTransferSummary.markedCount).toBe(2);
      expect(healedDetail.ownerTransferSummary.outflowMinor).not.toBe("50000");
      expect(
        healedDetail.ownerTransferSummary.byCurrency.find((c) => c.currency === "PLN")
          ?.outflowMinor,
      ).toBe("40000");
      expect(
        healedDetail.ownerTransferSummary.byCurrency.find((c) => c.currency === "EUR")
          ?.outflowMinor,
      ).toBe("10000");
    } finally {
      await app.close();
    }
  }, 60_000);
});
