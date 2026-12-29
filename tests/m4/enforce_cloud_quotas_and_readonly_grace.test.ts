import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolvePinnedAgeBinary } from "../../apps/api/src/age.js";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import {
  provisionOwnerWorkspaceIfEntitled,
  withBootstrapTx,
} from "../../apps/api/src/bootstrap.js";
import { createDiskStorageBackend } from "../../apps/api/src/documents/store.js";
import { saveVaultItem } from "../../apps/api/src/emergency.js";
import {
  assertAccountWritable,
  assertCanCreateOwnedWorkspace,
  assertStorageQuota,
  createDbEntitlementProvider,
  isReadOnlyAllowedRoute,
  withLockedAccountStorageBudget,
  withStorageQuotaLock,
} from "../../apps/api/src/entitlements.js";
import { acceptInvite, invite } from "../../apps/api/src/household.js";
import {
  enqueueJob,
  registerJobHandler,
  runJobWithResult,
  tickSchedules,
  upsertJobSchedule,
} from "../../apps/api/src/jobs.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import { ForbiddenError, type Grant } from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const execFileAsync = promisify(execFile);
const ORIGIN = "http://localhost:3466";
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

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }

  header(): string {
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

/**
 * Generates a syntactically valid PDF buffer of approximately `targetBytes`
 * (passes `file-type` magic bytes and `verifyPdfStructure` %PDF + %%EOF checks).
 */
function buildValidPdfOfSize(targetBytes: number): Buffer {
  const header = Buffer.from(
    "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n%",
    "ascii",
  );
  const trailer = Buffer.from(
    "\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
    "ascii",
  );
  const padLen = Math.max(0, targetBytes - header.byteLength - trailer.byteLength);
  const pad = Buffer.alloc(padLen, 0x41); // ASCII 'A' inside PDF comment
  return Buffer.concat([header, pad, trailer]);
}

function buildMultipartFormData(params: {
  fields?: Record<string, string>;
  file?: {
    fieldName: string;
    filename: string;
    contentType: string;
    content: Buffer;
  };
}): { contentType: string; payload: Buffer } {
  const boundary = `----TresoriumM4Boundary${crypto.randomBytes(8).toString("hex")}`;
  const chunks: Buffer[] = [];

  for (const [name, value] of Object.entries(params.fields ?? {})) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  }

  if (params.file) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${params.file.fieldName}"; filename="${params.file.filename}"\r\nContent-Type: ${params.file.contentType}\r\n\r\n`,
        "utf8",
      ),
    );
    chunks.push(params.file.content);
    chunks.push(Buffer.from("\r\n", "utf8"));
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat(chunks),
  };
}

async function generateEphemeralAgeRecipient(tmpDir: string): Promise<string> {
  const ageBinPath = await resolvePinnedAgeBinary();
  const keygenBin = path.join(path.dirname(ageBinPath), "age-keygen");
  const identityFile = path.join(
    tmpDir,
    `ephemeral-${crypto.randomUUID()}.key`,
  );
  await execFileAsync(keygenBin, ["-o", identityFile], { env: { PATH: "" } });
  const content = await fs.readFile(identityFile, "utf8");
  const match = /^#\s*public key:\s*(\S+)\s*$/m.exec(content);
  if (!match?.[1]) {
    throw new Error("Failed to extract age public key");
  }
  return match[1];
}

async function countEncryptedDocFiles(rootDir: string): Promise<number> {
  const docsDir = path.join(rootDir, "docs");
  try {
    const entries = await fs.readdir(docsDir);
    return entries.filter((name) => name.endsWith(".enc")).length;
  } catch {
    return 0;
  }
}

describe("M4-01 · Account-Scoped Quotas, Strict Read-Only Grace Mode & pg-boss Worker Pause", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let kekKeyring: KekKeyring;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m4-t3-"));
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());

    adminPool = db.createPool(db.connectionString);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const workerUrl = await db.createRestrictedLoginUrl(["tresorium_worker"]);

    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);
    appPool = db.createPool(appUrl);
    workerPool = db.createPool(workerUrl);

    kekKeyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  function buildAuthOptions(): AuthOptions {
    return {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      scopePool: appPool,
      keyring: kekKeyring,
      baseURL: ORIGIN,
      rpID: RP_ID,
      rpName: "Tresorium M4 Quotas Test",
      secureCookies: false,
      trustedOrigins: [ORIGIN],
    };
  }

  async function signUpUser(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
  ): Promise<{
    jar: CookieJar;
    csrfToken: string;
    userId: string;
    workspaceId: string;
    privateScopeId: string;
    sharedScopeId: string;
    email: string;
    password: string;
  }> {
    const email = `m4-t3-${label}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `M4QuotaPass!${crypto.randomBytes(4).toString("hex")}`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
      },
      payload: {
        email,
        password,
        name: `User ${label}`,
      },
    });
    expect(signUpRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(signUpRes.headers));

    const body = signUpRes.json() as { user: { id: string } };
    const userId = body.user.id;
    const wsRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
      [userId],
    );
    const workspaceId = wsRes.rows[0]!.id;

    const scopesRes = await adminPool.query<{ id: string; visibility: string }>(
      "SELECT id, visibility FROM public.scopes WHERE workspace_id = $1::uuid",
      [workspaceId],
    );
    const privateScopeId = scopesRes.rows.find(
      (r) => r.visibility === "private",
    )!.id;
    const sharedScopeId = scopesRes.rows.find(
      (r) => r.visibility === "shared",
    )!.id;

    // Fetch CSRF token via /api/security/csrf
    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: {
        origin: ORIGIN,
        cookie: jar.header(),
      },
    });
    expect(csrfRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(csrfRes.headers));

    const csrfToken =
      (csrfRes.json() as { csrfToken?: string }).csrfToken ??
      jar.get("tresorium.csrf_token") ??
      "";
    expect(csrfToken.length).toBeGreaterThan(0);

    return {
      jar,
      csrfToken,
      userId,
      workspaceId,
      privateScopeId,
      sharedScopeId,
      email,
      password,
    };
  }

  async function seedEntitlement(params: {
    ownerUserId: string;
    status: "active" | "expired" | "suspended";
    expiresAt: string | null;
    graceUntil?: string | null;
    maxOwnedWorkspaces?: number | null;
    maxStorageBytes?: bigint | null;
    revision?: number;
  }): Promise<void> {
    await adminPool.query(
      `INSERT INTO public.account_entitlements (
         owner_user_id, plan_code, status, revision, expires_at, grace_until,
         max_owned_workspaces, max_members_per_workspace, max_connections, max_storage_bytes
       )
       VALUES ($1::uuid, 'trial', $2::text, $3::bigint, $4::timestamptz, $5::timestamptz, $6::integer, 5, NULL, $7::bigint)
       ON CONFLICT (owner_user_id) DO UPDATE SET
         status = EXCLUDED.status,
         revision = EXCLUDED.revision,
         expires_at = EXCLUDED.expires_at,
         grace_until = EXCLUDED.grace_until,
         max_owned_workspaces = EXCLUDED.max_owned_workspaces,
         max_storage_bytes = EXCLUDED.max_storage_bytes,
         updated_at = now()`,
      [
        params.ownerUserId,
        params.status,
        String(params.revision ?? 1),
        params.expiresAt,
        params.graceUntil ?? null,
        params.maxOwnedWorkspaces === undefined ? 3 : params.maxOwnedWorkspaces,
        params.maxStorageBytes === undefined
          ? "524288000"
          : params.maxStorageBytes === null
            ? null
            : params.maxStorageBytes.toString(),
      ],
    );
  }

  it("enforces pure helpers assertAccountWritable and isReadOnlyAllowedRoute accurately", () => {
    const now = new Date("2026-12-28T12:00:00.000Z");

    // Self-host default grant is always writable
    const selfHostGrant: Grant = {
      revision: 0n,
      expiresAt: null,
      limits: { members: null, connections: null, storageBytes: null },
    };
    expect(() => assertAccountWritable(selfHostGrant, now)).not.toThrow();

    // Active future grant is writable
    const activeGrant: Grant = {
      revision: 1n,
      status: "active",
      expiresAt: "2027-03-28T12:00:00.000Z",
      limits: { members: 5n, connections: null, storageBytes: 512_000n },
    };
    expect(() => assertAccountWritable(activeGrant, now)).not.toThrow();

    // Expired by status
    try {
      assertAccountWritable({ ...activeGrant, status: "expired" }, now);
      expect.unreachable("Should throw WORKSPACE_TRIAL_EXPIRED");
    } catch (err) {
      expect(err).toBeInstanceOf(ForbiddenError);
      expect((err as ForbiddenError).code).toBe("WORKSPACE_TRIAL_EXPIRED");
    }

    // Expired by expiresAt <= now even if status still 'active'
    try {
      assertAccountWritable(
        { ...activeGrant, status: "active", expiresAt: "2026-12-28T12:00:00.000Z" },
        now,
      );
      expect.unreachable("Should throw WORKSPACE_TRIAL_EXPIRED when expiresAt <= now");
    } catch (err) {
      expect(err).toBeInstanceOf(ForbiddenError);
      expect((err as ForbiddenError).code).toBe("WORKSPACE_TRIAL_EXPIRED");
    }

    // Suspended
    try {
      assertAccountWritable({ ...activeGrant, status: "suspended" }, now);
      expect.unreachable("Should throw WORKSPACE_SUSPENDED");
    } catch (err) {
      expect(err).toBeInstanceOf(ForbiddenError);
      expect((err as ForbiddenError).code).toBe("WORKSPACE_SUSPENDED");
    }

    // Read-only route allowlist
    expect(isReadOnlyAllowedRoute("GET", "/api/v1/dashboard/summary")).toBe(true);
    expect(isReadOnlyAllowedRoute("HEAD", "/api/v1/export")).toBe(true);
    expect(isReadOnlyAllowedRoute("OPTIONS", "/api/v1/transactions")).toBe(true);
    expect(isReadOnlyAllowedRoute("DELETE", "/api/v1/account")).toBe(true);
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/workspaces/switch")).toBe(true);
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/household/leave")).toBe(true);
    expect(
      isReadOnlyAllowedRoute("POST", "/api/v1/household/invites/accept"),
    ).toBe(true);
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/emergency/export")).toBe(true);
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/emergency/export/age")).toBe(true);
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/emergency/bundle")).toBe(true);
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/accountant-pack")).toBe(true);
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/business/accountant-pack")).toBe(true);
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/mcp")).toBe(true);
    expect(isReadOnlyAllowedRoute("POST", "/api/security/reauthenticate")).toBe(true);
    expect(
      isReadOnlyAllowedRoute(
        "POST",
        `/api/v1/documents/${crypto.randomUUID()}/ticket`,
      ),
    ).toBe(true);

    expect(
      isReadOnlyAllowedRoute(
        "PATCH",
        `/api/v1/household/members/${crypto.randomUUID()}`,
      ),
    ).toBe(true);
    // I6: DELETE methods are allowed by read-only route allowlist (normal auth/RLS/dependency checks still apply)
    expect(isReadOnlyAllowedRoute("DELETE", "/api/v1/documents/123")).toBe(true);

    // Mutating routes NOT allowed in read-only mode
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/transactions")).toBe(false);
    expect(isReadOnlyAllowedRoute("PUT", "/api/v1/modules")).toBe(false);
    expect(isReadOnlyAllowedRoute("PATCH", "/api/v1/accounts/123")).toBe(false);
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/workspaces")).toBe(false);
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/workspaces/business")).toBe(false);
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/restore/commit")).toBe(false);
    expect(isReadOnlyAllowedRoute("POST", "/api/v1/inbox")).toBe(false);
  });

  it("fails closed on withStorageQuotaLock and withLockedAccountStorageBudget when limitBytes !== null and ownerUserId is missing or invalid", async () => {
    let lockFnCalled = false;
    await expect(
      withStorageQuotaLock(
        {
          bootstrapDb: bootstrapPool,
          ownerUserId: undefined,
          incomingBytes: 100n,
          limitBytes: 1024n,
        },
        async () => {
          lockFnCalled = true;
        },
      ),
    ).rejects.toMatchObject({ code: "STORAGE_QUOTA_EXCEEDED" });
    expect(lockFnCalled).toBe(false);

    await expect(
      withStorageQuotaLock(
        {
          bootstrapDb: bootstrapPool,
          ownerUserId: "not-a-uuid",
          incomingBytes: 100n,
          limitBytes: 1024n,
        },
        async () => {
          lockFnCalled = true;
        },
      ),
    ).rejects.toMatchObject({ code: "STORAGE_QUOTA_EXCEEDED" });
    expect(lockFnCalled).toBe(false);

    let budgetFnCalled = false;
    await expect(
      withLockedAccountStorageBudget(
        {
          bootstrapDb: bootstrapPool,
          ownerUserId: undefined,
          limitBytes: 1024n,
        },
        async () => {
          budgetFnCalled = true;
        },
      ),
    ).rejects.toMatchObject({ code: "STORAGE_QUOTA_EXCEEDED" });
    expect(budgetFnCalled).toBe(false);

    // Self-host unlimited (limitBytes === null) remains a clean passthrough even without ownerUserId
    const unlimitedResult = await withLockedAccountStorageBudget(
      {
        bootstrapDb: bootstrapPool,
        ownerUserId: undefined,
        limitBytes: null,
      },
      async (budget) => {
        expect(budget).toBeNull();
        return "ok";
      },
    );
    expect(unlimitedResult).toBe("ok");
  });

  it("enforces storage quota on shared settlement receipt copy (POST /api/v1/settlements & republish) with zero orphan blobs", async () => {
    const storageDir = path.join(tmpDir, "docs-settlement-quota");
    const bufferDir = path.join(tmpDir, "buf-settlement-quota");
    const storage = createDiskStorageBackend(storageDir);

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      entitlementsMode: "local_grants",
      bootstrapDb: bootstrapPool,
      documentStorage: storage,
      documentBufferDir: bufferDir,
      rateLimit: false,
    });

    try {
      const owner = await signUpUser(app, "settlement-quota");
      const futureIso = new Date(Date.now() + 90 * 86_400_000).toISOString();
      await seedEntitlement({
        ownerUserId: owner.userId,
        status: "active",
        expiresAt: futureIso,
        maxOwnedWorkspaces: 3,
        maxStorageBytes: 500n * 1024n, // 500 KiB
      });

      const hhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Settlement Quota HH" },
      });
      expect(hhRes.statusCode).toBe(201);
      owner.jar.absorb(extractSetCookies(hhRes.headers));
      const householdId = (hhRes.json() as { workspace: { id: string } })
        .workspace.id;

      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": householdId,
          "idempotency-key": "settle-quota-mods",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["household", "receipts_invoices"] },
      });
      expect(modRes.statusCode).toBe(200);

      // Create private account + transaction + 300 KiB private receipt
      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": householdId,
          "idempotency-key": "settle-quota-acc",
          "content-type": "application/json",
        },
        payload: {
          name: "Private Checking",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "100000",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(accRes.statusCode).toBe(201);
      const accountId = (accRes.json() as { account: { id: string } }).account
        .id;

      const txRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": householdId,
          "idempotency-key": "settle-quota-tx",
          "content-type": "application/json",
        },
        payload: {
          accountId,
          amountMinor: "-12000",
          bookedOn: "2026-12-20",
          payee: "Groceries",
        },
      });
      expect(txRes.statusCode).toBe(201);
      const transactionId = (txRes.json() as { transaction: { id: string } })
        .transaction.id;

      const mp300 = buildMultipartFormData({
        fields: { docType: "receipt", visibility: "private" },
        file: {
          fieldName: "file",
          filename: "private-300k.pdf",
          contentType: "application/pdf",
          content: buildValidPdfOfSize(300 * 1024),
        },
      });
      const docRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": householdId,
          "content-type": mp300.contentType,
        },
        payload: mp300.payload,
      });
      expect(docRes.statusCode).toBe(201);
      const sourceDocumentId = (docRes.json() as { document: { id: string } })
        .document.id;
      expect(await countEncryptedDocFiles(storageDir)).toBe(1);

      // Sharing with includeReceipt: true duplicates 300 KiB -> 600 KiB > 500 KiB -> 403 STORAGE_QUOTA_EXCEEDED & 0 orphan blobs
      const shareBlocked = await app.inject({
        method: "POST",
        url: "/api/v1/settlements",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": householdId,
          "idempotency-key": "settle-quota-blocked",
          "content-type": "application/json",
        },
        payload: {
          transactionId,
          includeReceipt: true,
          sourceDocumentId,
        },
      });
      expect(shareBlocked.statusCode).toBe(403);
      expect((shareBlocked.json() as { code: string }).code).toBe(
        "STORAGE_QUOTA_EXCEEDED",
      );
      expect(await countEncryptedDocFiles(storageDir)).toBe(1);

      // Raise quota to 650 KiB -> sharing succeeds (used = 600 KiB, 2 blobs)
      await seedEntitlement({
        ownerUserId: owner.userId,
        status: "active",
        expiresAt: futureIso,
        maxOwnedWorkspaces: 3,
        maxStorageBytes: 650n * 1024n,
        revision: 2,
      });

      const shareOk = await app.inject({
        method: "POST",
        url: "/api/v1/settlements",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": householdId,
          "idempotency-key": "settle-quota-ok",
          "content-type": "application/json",
        },
        payload: {
          transactionId,
          includeReceipt: true,
          sourceDocumentId,
        },
      });
      expect(shareOk.statusCode).toBe(201);
      const settlementId = (
        shareOk.json() as { settlement: { id: string } }
      ).settlement.id;
      expect(await countEncryptedDocFiles(storageDir)).toBe(2);

      // Republish replacing the 300 KiB shared copy with the same 300 KiB doc -> net 600 KiB <= 650 KiB -> 200 OK
      const republishOk = await app.inject({
        method: "POST",
        url: `/api/v1/settlements/${settlementId}/republish`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": householdId,
          "idempotency-key": "settle-quota-republish-ok",
          "content-type": "application/json",
        },
        payload: {
          includeReceipt: true,
          sourceDocumentId,
        },
      });
      expect(republishOk.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("validates the target invited workspace on POST /api/v1/household/invites/accept (blocks expired/suspended target, allows expired user joining active household)", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      entitlementsMode: "local_grants",
      bootstrapDb: bootstrapPool,
      rateLimit: false,
    });

    try {
      const ownerExpired = await signUpUser(app, "inv-owner-exp");
      const ownerActive = await signUpUser(app, "inv-owner-act");
      const inviteeActive = await signUpUser(app, "inv-member-act");
      const inviteeExpired = await signUpUser(app, "inv-member-exp");

      const futureIso = new Date(Date.now() + 90 * 86_400_000).toISOString();
      const pastIso = new Date(Date.now() - 86_400_000).toISOString();

      await seedEntitlement({
        ownerUserId: ownerExpired.userId,
        status: "active",
        expiresAt: futureIso,
      });
      await seedEntitlement({
        ownerUserId: ownerActive.userId,
        status: "active",
        expiresAt: futureIso,
      });
      await seedEntitlement({
        ownerUserId: inviteeActive.userId,
        status: "active",
        expiresAt: futureIso,
      });
      await seedEntitlement({
        ownerUserId: inviteeExpired.userId,
        status: "expired",
        expiresAt: pastIso,
      });

      // Mark invitees' emails verified
      await adminPool.query(
        'UPDATE auth."user" SET "emailVerified" = true WHERE id = ANY($1::uuid[])',
        [[inviteeActive.userId, inviteeExpired.userId]],
      );

      // Create both households while active and issue invites
      const hhExpRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: ownerExpired.jar.header(),
          "x-csrf-token": ownerExpired.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Soon-Expired HH" },
      });
      expect(hhExpRes.statusCode).toBe(201);
      const expiredHouseholdId = (
        hhExpRes.json() as { workspace: { id: string } }
      ).workspace.id;

      const tokenForExpiredHh = await invite(
        {
          workspace_id: expiredHouseholdId,
          user_id: ownerExpired.userId,
          role: "owner",
        },
        inviteeActive.email,
        "member",
        { pool: appPool },
      );

      const hhActRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: ownerActive.jar.header(),
          "x-csrf-token": ownerActive.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Active HH" },
      });
      expect(hhActRes.statusCode).toBe(201);
      const activeHouseholdId = (
        hhActRes.json() as { workspace: { id: string } }
      ).workspace.id;

      const tokenForActiveHh = await invite(
        {
          workspace_id: activeHouseholdId,
          user_id: ownerActive.userId,
          role: "owner",
        },
        inviteeExpired.email,
        "member",
        { pool: appPool },
      );

      // 1. Expire ownerExpired -> active invitee MUST get 403 WORKSPACE_TRIAL_EXPIRED (and invite stays unconsumed!)
      await seedEntitlement({
        ownerUserId: ownerExpired.userId,
        status: "expired",
        expiresAt: pastIso,
        revision: 2,
      });

      const acceptExpiredRes = await app.inject({
        method: "POST",
        url: "/api/v1/household/invites/accept",
        headers: {
          origin: ORIGIN,
          cookie: inviteeActive.jar.header(),
          "x-csrf-token": inviteeActive.csrfToken,
          "x-workspace-id": inviteeActive.workspaceId,
          "content-type": "application/json",
        },
        payload: { token: tokenForExpiredHh },
      });
      expect(acceptExpiredRes.statusCode).toBe(403);
      expect((acceptExpiredRes.json() as { code: string }).code).toBe(
        "WORKSPACE_TRIAL_EXPIRED",
      );

      // Verify rollback: zero membership created and invite still unaccepted
      const memAfterExpired = await adminPool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM public.memberships WHERE workspace_id = $1::uuid AND user_id = $2::uuid",
        [expiredHouseholdId, inviteeActive.userId],
      );
      expect(memAfterExpired.rows[0]!.cnt).toBe("0");

      // 2. Suspend ownerExpired -> same unconsumed token MUST get 403 WORKSPACE_SUSPENDED
      await seedEntitlement({
        ownerUserId: ownerExpired.userId,
        status: "suspended",
        expiresAt: futureIso,
        revision: 3,
      });

      const acceptSuspendedRes = await app.inject({
        method: "POST",
        url: "/api/v1/household/invites/accept",
        headers: {
          origin: ORIGIN,
          cookie: inviteeActive.jar.header(),
          "x-csrf-token": inviteeActive.csrfToken,
          "x-workspace-id": inviteeActive.workspaceId,
          "content-type": "application/json",
        },
        payload: { token: tokenForExpiredHh },
      });
      expect(acceptSuspendedRes.statusCode).toBe(403);
      expect((acceptSuspendedRes.json() as { code: string }).code).toBe(
        "WORKSPACE_SUSPENDED",
      );

      // 3. Expired invitee accepting an invite into ownerActive's ACTIVE household MUST succeed (200 OK)
      const acceptActiveRes = await app.inject({
        method: "POST",
        url: "/api/v1/household/invites/accept",
        headers: {
          origin: ORIGIN,
          cookie: inviteeExpired.jar.header(),
          "x-csrf-token": inviteeExpired.csrfToken,
          "x-workspace-id": inviteeExpired.workspaceId,
          "content-type": "application/json",
        },
        payload: { token: tokenForActiveHh },
      });
      expect(acceptActiveRes.statusCode).toBe(200);
      expect(
        (acceptActiveRes.json() as { workspaceId: string }).workspaceId,
      ).toBe(activeHouseholdId);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("shares maxOwnedWorkspaces (3) and combined maxStorageBytes (500 KiB) across personal + household + business, and prevents concurrent races (Review Focus #1)", async () => {
    const storageDir = path.join(tmpDir, "docs-quota-r1");
    const bufferDir = path.join(tmpDir, "buf-quota-r1");
    const storage = createDiskStorageBackend(storageDir);

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      entitlementsMode: "local_grants",
      bootstrapDb: bootstrapPool,
      documentStorage: storage,
      documentBufferDir: bufferDir,
      rateLimit: false,
    });

    try {
      const owner = await signUpUser(app, "quota-owner");
      const futureIso = new Date(Date.now() + 90 * 86_400_000).toISOString();
      const maxStorageBytes = 500n * 1024n; // 500 KiB = 512,000 bytes
      await seedEntitlement({
        ownerUserId: owner.userId,
        status: "active",
        expiresAt: futureIso,
        maxOwnedWorkspaces: 3,
        maxStorageBytes,
      });

      // 1. Create household (2nd owned workspace) -> 201
      const hhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Family Household" },
      });
      expect(hhRes.statusCode).toBe(201);
      owner.jar.absorb(extractSetCookies(hhRes.headers));
      const householdId = (hhRes.json() as { workspace: { id: string } })
        .workspace.id;

      // 2. Create business (3rd owned workspace) -> 201
      const bizRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/business",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "JDG Studio", country: "PL" },
      });
      expect(bizRes.statusCode).toBe(201);
      const businessId = (bizRes.json() as { workspace: { id: string } })
        .workspace.id;

      // Verify billing_owner_user_id is set on all 3 owned workspaces
      const ownerWsRes = await adminPool.query<{
        id: string;
        billing_owner_user_id: string | null;
      }>(
        "SELECT id, billing_owner_user_id FROM public.workspaces WHERE id = ANY($1::uuid[])",
        [[owner.workspaceId, householdId, businessId]],
      );
      expect(ownerWsRes.rows).toHaveLength(3);
      for (const row of ownerWsRes.rows) {
        expect(row.billing_owner_user_id).toBe(owner.userId);
      }

      // 3. Creating a 4th workspace (household OR business) -> 403 MAX_WORKSPACES_PER_ACCOUNT
      const fourthHhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Fourth Household Blocked" },
      });
      expect(fourthHhRes.statusCode).toBe(403);
      expect((fourthHhRes.json() as { code: string }).code).toBe(
        "MAX_WORKSPACES_PER_ACCOUNT",
      );

      const fourthBizRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/business",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Fourth Business Blocked", country: "PL" },
      });
      expect(fourthBizRes.statusCode).toBe(403);
      expect((fourthBizRes.json() as { code: string }).code).toBe(
        "MAX_WORKSPACES_PER_ACCOUNT",
      );

      // Direct helper check on assertCanCreateOwnedWorkspace & assertStorageQuota
      await expect(
        withBootstrapTx(bootstrapPool, (client) =>
          assertCanCreateOwnedWorkspace(client, owner.userId),
        ),
      ).rejects.toMatchObject({ code: "MAX_WORKSPACES_PER_ACCOUNT" });

      // 4. Enable receipts_invoices in personal and household
      for (const wsId of [owner.workspaceId, householdId]) {
        const modRes = await app.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "x-workspace-id": wsId,
            "idempotency-key": `enable-docs-${wsId}`,
            "content-type": "application/json",
          },
          payload: {
            enabledModules:
              wsId === householdId
                ? ["household", "receipts_invoices"]
                : ["receipts_invoices"],
          },
        });
        expect(modRes.statusCode).toBe(200);
      }

      // 5. Upload 300 KiB PDF in personal -> 201
      const pdf300 = buildValidPdfOfSize(300 * 1024);
      const mp300 = buildMultipartFormData({
        fields: { docType: "receipt", visibility: "private" },
        file: {
          fieldName: "file",
          filename: "personal-300k.pdf",
          contentType: "application/pdf",
          content: pdf300,
        },
      });
      const upPersonalRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": mp300.contentType,
        },
        payload: mp300.payload,
      });
      expect(upPersonalRes.statusCode).toBe(201);
      expect(await countEncryptedDocFiles(storageDir)).toBe(1);

      // 6. Upload 250 KiB PDF in household -> 403 STORAGE_QUOTA_EXCEEDED (combined 550 > 500 KiB)
      const pdf250 = buildValidPdfOfSize(250 * 1024);
      const mp250 = buildMultipartFormData({
        fields: { docType: "receipt", visibility: "private" },
        file: {
          fieldName: "file",
          filename: "household-250k.pdf",
          contentType: "application/pdf",
          content: pdf250,
        },
      });
      const upHouseholdBlocked = await app.inject({
        method: "POST",
        url: "/api/v1/documents",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": householdId,
          "content-type": mp250.contentType,
        },
        payload: mp250.payload,
      });
      expect(upHouseholdBlocked.statusCode).toBe(403);
      expect((upHouseholdBlocked.json() as { code: string }).code).toBe(
        "STORAGE_QUOTA_EXCEEDED",
      );
      // Zero orphan ciphertext files written on quota rejection
      expect(await countEncryptedDocFiles(storageDir)).toBe(1);

      // Direct helper check on assertStorageQuota
      await expect(
        withBootstrapTx(bootstrapPool, (client) =>
          assertStorageQuota(
            client,
            owner.userId,
            250n * 1024n,
            maxStorageBytes,
          ),
        ),
      ).rejects.toMatchObject({ code: "STORAGE_QUOTA_EXCEEDED" });

      // 7. Upload 100 KiB PDF in household -> 201 (combined 400 KiB <= 500 KiB)
      const pdf100 = buildValidPdfOfSize(100 * 1024);
      const mp100 = buildMultipartFormData({
        fields: { docType: "receipt", visibility: "private" },
        file: {
          fieldName: "file",
          filename: "household-100k.pdf",
          contentType: "application/pdf",
          content: pdf100,
        },
      });
      const upHouseholdOk = await app.inject({
        method: "POST",
        url: "/api/v1/documents",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": householdId,
          "content-type": mp100.contentType,
        },
        payload: mp100.payload,
      });
      expect(upHouseholdOk.statusCode).toBe(201);
      expect(await countEncryptedDocFiles(storageDir)).toBe(2);

      // 8. Concurrent storage upload race across personal & household (~100 KiB remaining, two 80 KiB parallel uploads -> strictly 1 succeeds)
      const pdf80a = buildValidPdfOfSize(80 * 1024);
      const pdf80b = buildValidPdfOfSize(80 * 1024);
      const mp80a = buildMultipartFormData({
        fields: { docType: "receipt", visibility: "private" },
        file: {
          fieldName: "file",
          filename: "race-a.pdf",
          contentType: "application/pdf",
          content: pdf80a,
        },
      });
      const mp80b = buildMultipartFormData({
        fields: { docType: "receipt", visibility: "private" },
        file: {
          fieldName: "file",
          filename: "race-b.pdf",
          contentType: "application/pdf",
          content: pdf80b,
        },
      });

      const [raceDocA, raceDocB] = await Promise.all([
        app.inject({
          method: "POST",
          url: "/api/v1/documents",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "x-workspace-id": owner.workspaceId,
            "content-type": mp80a.contentType,
          },
          payload: mp80a.payload,
        }),
        app.inject({
          method: "POST",
          url: "/api/v1/documents",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "x-workspace-id": householdId,
            "content-type": mp80b.contentType,
          },
          payload: mp80b.payload,
        }),
      ]);
      const docStatuses = [raceDocA.statusCode, raceDocB.statusCode].sort();
      expect(docStatuses).toEqual([201, 403]);
      const failedDoc = raceDocA.statusCode === 403 ? raceDocA : raceDocB;
      expect((failedDoc.json() as { code: string }).code).toBe(
        "STORAGE_QUOTA_EXCEEDED",
      );
      expect(await countEncryptedDocFiles(storageDir)).toBe(3);

      // 9. Concurrent workspace creation race (maxOwnedWorkspaces = 2, 1 personal already exists, 3 parallel POST /workspaces -> strictly 1 succeeds)
      const raceUser = await signUpUser(app, "ws-race");
      await seedEntitlement({
        ownerUserId: raceUser.userId,
        status: "active",
        expiresAt: futureIso,
        maxOwnedWorkspaces: 2,
      });

      const raceWsResults = await Promise.all(
        [1, 2, 3].map((idx) =>
          app.inject({
            method: "POST",
            url: "/api/v1/workspaces",
            headers: {
              origin: ORIGIN,
              cookie: raceUser.jar.header(),
              "x-csrf-token": raceUser.csrfToken,
              "content-type": "application/json",
            },
            payload: { name: `Race HH ${idx}` },
          }),
        ),
      );
      const wsStatuses = raceWsResults.map((r) => r.statusCode).sort();
      expect(wsStatuses).toEqual([201, 403, 403]);
      for (const failed of raceWsResults.filter((r) => r.statusCode === 403)) {
        expect((failed.json() as { code: string }).code).toBe(
          "MAX_WORKSPACES_PER_ACCOUNT",
        );
      }
      const totalRaceWs = await adminPool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM public.workspaces WHERE billing_owner_user_id = $1::uuid",
        [raceUser.userId],
      );
      expect(totalRaceWs.rows[0]!.cnt).toBe("2");
    } finally {
      await app.close();
    }
  }, 60_000);

  it("enforces account-scoped storage quota on POST /api/v1/restore/commit with embedded documents and cleans up on rejection", async () => {
    const storageDir = path.join(tmpDir, "docs-restore-quota");
    const bufferDir = path.join(tmpDir, "buf-restore-quota");
    const storage = createDiskStorageBackend(storageDir);

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      entitlementsMode: "local_grants",
      bootstrapDb: bootstrapPool,
      documentStorage: storage,
      documentBufferDir: bufferDir,
      rateLimit: false,
    });

    try {
      const owner = await signUpUser(app, "restore-quota");
      const futureIso = new Date(Date.now() + 90 * 86_400_000).toISOString();
      await seedEntitlement({
        ownerUserId: owner.userId,
        status: "active",
        expiresAt: futureIso,
        maxOwnedWorkspaces: 3,
        maxStorageBytes: 500n * 1024n, // 500 KiB
      });

      // 1. Create source household (2nd workspace), enable receipts_invoices, upload a 300 KiB PDF
      const srcHhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Source Household" },
      });
      expect(srcHhRes.statusCode).toBe(201);
      owner.jar.absorb(extractSetCookies(srcHhRes.headers));
      const srcHouseholdId = (srcHhRes.json() as { workspace: { id: string } })
        .workspace.id;

      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": srcHouseholdId,
          "idempotency-key": "restore-quota-enable-docs",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["household", "receipts_invoices"] },
      });
      expect(modRes.statusCode).toBe(200);

      const mp300 = buildMultipartFormData({
        fields: { docType: "receipt", visibility: "private" },
        file: {
          fieldName: "file",
          filename: "source-300k.pdf",
          contentType: "application/pdf",
          content: buildValidPdfOfSize(300 * 1024),
        },
      });
      const upRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": srcHouseholdId,
          "content-type": mp300.contentType,
        },
        payload: mp300.payload,
      });
      expect(upRes.statusCode).toBe(201);
      expect(await countEncryptedDocFiles(storageDir)).toBe(1);

      // 2. Reauth and export the source household ZIP (contains the 300 KiB PDF)
      const reauth1 = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { password: owner.password },
      });
      expect(reauth1.statusCode).toBe(200);

      const exportRes = await app.inject({
        method: "GET",
        url: "/api/v1/export?view=mine",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-workspace-id": srcHouseholdId,
        },
      });
      expect(exportRes.statusCode).toBe(200);
      const archiveBuf = Buffer.from(exportRes.rawPayload);

      // 3. Create empty target household (3rd workspace) and preview restore
      const dstHhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Target Household" },
      });
      expect(dstHhRes.statusCode).toBe(201);
      owner.jar.absorb(extractSetCookies(dstHhRes.headers));
      const dstHouseholdId = (dstHhRes.json() as { workspace: { id: string } })
        .workspace.id;

      const previewMp = buildMultipartFormData({
        fields: { includePrivate: "true", includeShared: "false" },
        file: {
          fieldName: "file",
          filename: "export.zip",
          contentType: "application/zip",
          content: archiveBuf,
        },
      });
      const previewRes = await app.inject({
        method: "POST",
        url: "/api/v1/restore/preview",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": dstHouseholdId,
          "content-type": previewMp.contentType,
        },
        payload: previewMp.payload,
      });
      expect(previewRes.statusCode).toBe(200);
      const digest = (previewRes.json() as { digest: string }).digest;

      // 4. Commit restore into Target Household -> 300 KiB existing + 300 KiB restored = 600 KiB > 500 KiB -> 403 STORAGE_QUOTA_EXCEEDED
      const commitMp = buildMultipartFormData({
        fields: {
          digest,
          includePrivate: "true",
          includeShared: "false",
        },
        file: {
          fieldName: "file",
          filename: "export.zip",
          contentType: "application/zip",
          content: archiveBuf,
        },
      });
      const commitBlocked = await app.inject({
        method: "POST",
        url: "/api/v1/restore/commit",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": dstHouseholdId,
          "content-type": commitMp.contentType,
        },
        payload: commitMp.payload,
      });
      expect(commitBlocked.statusCode).toBe(403);
      expect((commitBlocked.json() as { code: string }).code).toBe(
        "STORAGE_QUOTA_EXCEEDED",
      );
      // Zero orphan encrypted files left on disk and 0 documents inserted in Target Household
      expect(await countEncryptedDocFiles(storageDir)).toBe(1);
      const dstDocsAfterReject = await adminPool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM public.documents WHERE workspace_id = $1::uuid",
        [dstHouseholdId],
      );
      expect(dstDocsAfterReject.rows[0]!.cnt).toBe("0");

      // 5. Raise quota to 700 KiB -> exact same restore commit now succeeds (200 OK)
      await seedEntitlement({
        ownerUserId: owner.userId,
        status: "active",
        expiresAt: futureIso,
        maxOwnedWorkspaces: 3,
        maxStorageBytes: 700n * 1024n,
        revision: 2,
      });

      const commitAllowedMp = buildMultipartFormData({
        fields: {
          digest,
          includePrivate: "true",
          includeShared: "false",
        },
        file: {
          fieldName: "file",
          filename: "export.zip",
          contentType: "application/zip",
          content: archiveBuf,
        },
      });
      const commitAllowed = await app.inject({
        method: "POST",
        url: "/api/v1/restore/commit",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": dstHouseholdId,
          "content-type": commitAllowedMp.contentType,
        },
        payload: commitAllowedMp.payload,
      });
      expect(commitAllowed.statusCode).toBe(200);
      expect(await countEncryptedDocFiles(storageDir)).toBe(2);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("enforces strict read-only grace mode on expired and suspended accounts while guaranteeing 200 OK on all reads, exports, switch, leave, MCP, and reauth (Review Focus #4)", async () => {
    const storageDir = path.join(tmpDir, "docs-readonly-r4");
    const bufferDir = path.join(tmpDir, "buf-readonly-r4");
    const storage = createDiskStorageBackend(storageDir);
    const ageRecipient = await generateEphemeralAgeRecipient(tmpDir);

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      entitlementsMode: "local_grants",
      bootstrapDb: bootstrapPool,
      documentStorage: storage,
      documentBufferDir: bufferDir,
      rateLimit: false,
      inboxRateLimit: false,
    });

    try {
      const owner = await signUpUser(app, "grace-owner");
      const member = await signUpUser(app, "grace-member");
      const futureIso = new Date(Date.now() + 90 * 86_400_000).toISOString();

      await seedEntitlement({
        ownerUserId: owner.userId,
        status: "active",
        expiresAt: futureIso,
        maxOwnedWorkspaces: 3,
      });
      await seedEntitlement({
        ownerUserId: member.userId,
        status: "active",
        expiresAt: futureIso,
        maxOwnedWorkspaces: 3,
      });

      // Set up active state BEFORE expiry:
      // - Enable receipts_invoices, inbox, emergency_vault, ai_assistant
      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "grace-setup-mods",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: [
            "receipts_invoices",
            "inbox",
            "emergency_vault",
            "ai_assistant",
          ],
        },
      });
      expect(modRes.statusCode).toBe(200);

      // - Create an account & upload a document while active
      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "grace-setup-acc",
          "content-type": "application/json",
        },
        payload: {
          name: "Main Checking",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "100000",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(accRes.statusCode).toBe(201);
      const accountId = (accRes.json() as { account: { id: string } }).account.id;

      const mpDoc = buildMultipartFormData({
        fields: { docType: "receipt", visibility: "private" },
        file: {
          fieldName: "file",
          filename: "existing-receipt.pdf",
          contentType: "application/pdf",
          content: buildValidPdfOfSize(4096),
        },
      });
      const docUploadRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": mpDoc.contentType,
        },
        payload: mpDoc.payload,
      });
      expect(docUploadRes.statusCode).toBe(201);
      const existingDocId = (docUploadRes.json() as { document: { id: string } })
        .document.id;

      // - Save an Emergency Vault item while active
      const vaultItemId = await withScope(
        {
          workspace_id: owner.workspaceId,
          user_id: owner.userId,
          role: "owner",
        },
        (tx) =>
          saveVaultItem(
            tx,
            {
              workspace_id: owner.workspaceId,
              scope_id: owner.privateScopeId,
              owner_user_id: owner.userId,
              visibility: "private",
            },
            {
              section: "banks",
              label: "Emergency Bank Entry",
              contact: null,
              instruction: "Contact branch",
              last4: "1234",
              location: null,
              publicAddress: null,
            },
            { keyring: kekKeyring },
          ),
        { pool: appPool },
      );

      // - Create household (invite member so we can test POST /household/leave during expiry) + business workspace (for accountant-pack)
      const hhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Grace Household" },
      });
      expect(hhRes.statusCode).toBe(201);
      owner.jar.absorb(extractSetCookies(hhRes.headers));
      const householdId = (hhRes.json() as { workspace: { id: string } })
        .workspace.id;

      await adminPool.query(
        'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
        [member.userId],
      );
      const invToken = await invite(
        { workspace_id: householdId, user_id: owner.userId, role: "owner" },
        member.email,
        "member",
        { pool: appPool },
      );
      await acceptInvite(member.userId, invToken, {
        bootstrapDb: bootstrapPool,
        authPool,
      });

      const bizRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/business",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Grace JDG", country: "PL" },
      });
      expect(bizRes.statusCode).toBe(201);
      const businessId = (bizRes.json() as { workspace: { id: string } })
        .workspace.id;

      // - Issue write:inbox PAT and read:finance PAT while active (requires fresh reauth)
      const reauthPatRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { password: owner.password },
      });
      expect(reauthPatRes.statusCode).toBe(200);

      const inboxPatRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          name: "Inbox Webhook PAT",
          scopes: ["write:inbox"],
          inboxSource: "apple_pay",
        },
      });
      expect(inboxPatRes.statusCode).toBe(201);
      const inboxPat = (inboxPatRes.json() as { token: string }).token;

      const mcpPatRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          name: "MCP Read PAT",
          scopes: ["read:finance"],
        },
      });
      expect(mcpPatRes.statusCode).toBe(201);
      const mcpPat = (mcpPatRes.json() as { token: string }).token;

      // =====================================================================
      // EXPIRE THE OWNER ACCOUNT (90-day trial ended, now in 60-day grace)
      // =====================================================================
      const pastIso = new Date(Date.now() - 86_400_000).toISOString();
      const graceIso = new Date(Date.now() + 59 * 86_400_000).toISOString();
      await seedEntitlement({
        ownerUserId: owner.userId,
        status: "active", // expiresAt <= now MUST enforce read-only even before status flips to 'expired'
        expiresAt: pastIso,
        graceUntil: graceIso,
        maxOwnedWorkspaces: 3,
        revision: 2,
      });

      // --- BLOCKED MUTATIONS (403 WORKSPACE_TRIAL_EXPIRED) ---
      const txRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "expired-tx-1",
          "content-type": "application/json",
        },
        payload: {
          accountId,
          amountMinor: "-1500",
          bookedOn: "2026-12-28",
          payee: "Coffee Shop",
        },
      });
      expect(txRes.statusCode).toBe(403);
      expect((txRes.json() as { code: string }).code).toBe(
        "WORKSPACE_TRIAL_EXPIRED",
      );

      const mpBlockedDoc = buildMultipartFormData({
        fields: { docType: "receipt", visibility: "private" },
        file: {
          fieldName: "file",
          filename: "blocked.pdf",
          contentType: "application/pdf",
          content: buildValidPdfOfSize(2048),
        },
      });
      const docBlockedRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": mpBlockedDoc.contentType,
        },
        payload: mpBlockedDoc.payload,
      });
      expect(docBlockedRes.statusCode).toBe(403);
      expect((docBlockedRes.json() as { code: string }).code).toBe(
        "WORKSPACE_TRIAL_EXPIRED",
      );

      const sanitizeBlockedRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": mpBlockedDoc.contentType,
        },
        payload: mpBlockedDoc.payload,
      });
      expect(sanitizeBlockedRes.statusCode).toBe(403);
      expect((sanitizeBlockedRes.json() as { code: string }).code).toBe(
        "WORKSPACE_TRIAL_EXPIRED",
      );

      const restorePreviewBlocked = await app.inject({
        method: "POST",
        url: "/api/v1/restore/preview",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(restorePreviewBlocked.statusCode).toBe(403);
      expect((restorePreviewBlocked.json() as { code: string }).code).toBe(
        "WORKSPACE_TRIAL_EXPIRED",
      );

      const restoreCommitBlocked = await app.inject({
        method: "POST",
        url: "/api/v1/restore/commit",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(restoreCommitBlocked.statusCode).toBe(403);
      expect((restoreCommitBlocked.json() as { code: string }).code).toBe(
        "WORKSPACE_TRIAL_EXPIRED",
      );

      const inboxBlockedRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${inboxPat}`,
          "idempotency-key": "expired-inbox-1",
          "content-type": "application/json",
        },
        payload: {
          amountMinor: "-2500",
          currency: "PLN",
          occurredAt: "2026-12-28T10:00:00.000Z",
          merchant: "Bakery",
          accountAlias: "main",
          source: "apple_pay",
          externalEventId: "evt-expired-1",
        },
      });
      expect(inboxBlockedRes.statusCode).toBe(403);
      expect((inboxBlockedRes.json() as { code: string }).code).toBe(
        "WORKSPACE_TRIAL_EXPIRED",
      );

      const putModulesBlocked = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "expired-mods-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: [] },
      });
      expect(putModulesBlocked.statusCode).toBe(403);
      expect((putModulesBlocked.json() as { code: string }).code).toBe(
        "WORKSPACE_TRIAL_EXPIRED",
      );

      // --- ALLOWED READS, EXPORTS, SWITCH, LEAVE, MCP & REAUTH (200 OK) ---
      const summaryRes = await app.inject({
        method: "GET",
        url: "/api/v1/dashboard/summary?from=2026-12-01&to=2027-01-01",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(summaryRes.statusCode).toBe(200);

      const switchRes = await app.inject({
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
      expect(switchRes.statusCode).toBe(200);
      owner.jar.absorb(extractSetCookies(switchRes.headers));

      const reauthRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { password: owner.password },
      });
      expect(reauthRes.statusCode).toBe(200);

      const exportZipRes = await app.inject({
        method: "GET",
        url: "/api/v1/export",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(exportZipRes.statusCode).toBe(200);

      // Document ticket + download must remain accessible in read-only grace mode
      const ticketRes = await app.inject({
        method: "POST",
        url: `/api/v1/documents/${existingDocId}/ticket`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(ticketRes.statusCode).toBe(200);
      const downloadTicket = (ticketRes.json() as { ticket: string }).ticket;

      const downloadRes = await app.inject({
        method: "GET",
        url: `/api/v1/documents/${existingDocId}/download`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-workspace-id": owner.workspaceId,
          "x-download-ticket": downloadTicket,
        },
      });
      expect(downloadRes.statusCode).toBe(200);

      // I6: DELETE methods remain allowed in read-only grace mode (normal auth/RLS/dependency checks still apply)
      const deleteDocAllowed = await app.inject({
        method: "DELETE",
        url: `/api/v1/documents/${existingDocId}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "expired-del-doc-1",
        },
      });
      expect(deleteDocAllowed.statusCode).toBe(204);

      // Emergency HTML Export (POST /api/v1/emergency/export)
      const emergencySelection = {
        view: "mine" as const,
        amounts: "none" as const,
        locations: false,
        addresses: false,
        ids: [vaultItemId],
        inventoryIds: [] as string[],
      };
      const emergGrantRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          password: owner.password,
          exportGrant: {
            purpose: "emergency_export",
            params: emergencySelection,
          },
        },
      });
      expect(emergGrantRes.statusCode).toBe(200);
      const emergGrantNonce = (
        emergGrantRes.json() as { exportGrant: { nonce: string } }
      ).exportGrant.nonce;

      const emergExportRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          ...emergencySelection,
          grantNonce: emergGrantNonce,
        },
      });
      expect(emergExportRes.statusCode).toBe(200);

      // Emergency age-encrypted bundle (POST /api/v1/emergency/bundle)
      const bundleGrantRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          password: owner.password,
          exportGrant: {
            purpose: "emergency_bundle",
            params: { ...emergencySelection, recipient: ageRecipient },
          },
        },
      });
      expect(bundleGrantRes.statusCode).toBe(200);
      const bundleGrantNonce = (
        bundleGrantRes.json() as { exportGrant: { nonce: string } }
      ).exportGrant.nonce;

      const bundleRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/bundle",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          ...emergencySelection,
          recipient: ageRecipient,
          grantNonce: bundleGrantNonce,
        },
      });
      expect(bundleRes.statusCode).toBe(200);

      // Accountant Pack (POST /api/v1/business/accountant-pack)
      const accPackGrantRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": businessId,
          "content-type": "application/json",
        },
        payload: {
          password: owner.password,
          exportGrant: {
            purpose: "accountant_pack",
            workspaceId: businessId,
            params: { period: "2026-12" },
          },
        },
      });
      expect(accPackGrantRes.statusCode).toBe(200);
      const accPackNonce = (
        accPackGrantRes.json() as { exportGrant: { nonce: string } }
      ).exportGrant.nonce;

      const accPackRes = await app.inject({
        method: "POST",
        url: "/api/v1/business/accountant-pack",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": businessId,
          "content-type": "application/json",
        },
        payload: {
          period: "2026-12",
          exportGrantNonce: accPackNonce,
        },
      });
      expect(accPackRes.statusCode).toBe(200);

      // Read-only MCP (POST /api/v1/mcp)
      const mcpRes = await app.inject({
        method: "POST",
        url: "/api/v1/mcp",
        headers: {
          authorization: `Bearer ${mcpPat}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        },
      });
      expect(mcpRes.statusCode).toBe(200);

      // Member leaving an expired household (POST /api/v1/household/leave)
      const leaveRes = await app.inject({
        method: "POST",
        url: "/api/v1/household/leave",
        headers: {
          origin: ORIGIN,
          cookie: member.jar.header(),
          "x-csrf-token": member.csrfToken,
          "x-workspace-id": householdId,
        },
      });
      expect(leaveRes.statusCode).toBe(200);

      // =====================================================================
      // SUSPEND THE OWNER ACCOUNT -> WORKSPACE_SUSPENDED on mutations, 200 on reads/exports
      // =====================================================================
      await seedEntitlement({
        ownerUserId: owner.userId,
        status: "suspended",
        expiresAt: futureIso,
        maxOwnedWorkspaces: 3,
        revision: 3,
      });

      const suspendedTxRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "suspended-tx-1",
          "content-type": "application/json",
        },
        payload: {
          accountId,
          amountMinor: "-1500",
          bookedOn: "2026-12-28",
          payee: "Coffee Shop",
        },
      });
      expect(suspendedTxRes.statusCode).toBe(403);
      expect((suspendedTxRes.json() as { code: string }).code).toBe(
        "WORKSPACE_SUSPENDED",
      );

      const suspendedInboxRes = await app.inject({
        method: "POST",
        url: "/api/v1/inbox",
        headers: {
          authorization: `Bearer ${inboxPat}`,
          "idempotency-key": "suspended-inbox-1",
          "content-type": "application/json",
        },
        payload: {
          amountMinor: "-2500",
          currency: "PLN",
          occurredAt: "2026-12-28T10:00:00.000Z",
          merchant: "Bakery",
          accountAlias: "main",
          source: "apple_pay",
          externalEventId: "evt-suspended-1",
        },
      });
      expect(suspendedInboxRes.statusCode).toBe(403);
      expect((suspendedInboxRes.json() as { code: string }).code).toBe(
        "WORKSPACE_SUSPENDED",
      );

      const suspendedExportRes = await app.inject({
        method: "GET",
        url: "/api/v1/export",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(suspendedExportRes.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("pauses pg-boss workspace jobs and schedules cleanly without error when account is expired or suspended, and resumes when reactivated", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      entitlementsMode: "local_grants",
      bootstrapDb: bootstrapPool,
      rateLimit: false,
    });

    const jobKind = "test.m4.recurring_sync";
    let handlerCalls = 0;
    const unregister = registerJobHandler(jobKind, {
      moduleKey: null,
      allowedRoles: ["owner", "member"],
      prepare: async () => {
        handlerCalls += 1;
      },
      commit: async () => {
        handlerCalls += 1;
      },
    });

    try {
      const owner = await signUpUser(app, "jobs-owner");
      const actorCtx = {
        workspace_id: owner.workspaceId,
        user_id: owner.userId,
        role: "owner" as const,
      };
      const privateScope = {
        workspace_id: owner.workspaceId,
        scope_id: owner.privateScopeId,
        owner_user_id: owner.userId,
        visibility: "private" as const,
      };

      const entitlementProvider = createDbEntitlementProvider(bootstrapPool);
      const infoLogs: Array<{ obj: unknown; msg?: unknown }> = [];
      const logger = {
        info(...args: unknown[]) {
          infoLogs.push({ obj: args[0], msg: args[1] });
        },
        warn() {},
        error() {},
      };

      // 1. Expired account: job execution skipped cleanly, 0 handler calls, structured non-PII log
      const pastIso = new Date(Date.now() - 86_400_000).toISOString();
      await seedEntitlement({
        ownerUserId: owner.userId,
        status: "expired",
        expiresAt: pastIso,
        revision: 1,
      });

      const expiredJob = await enqueueJob(
        jobKind,
        owner.privateScopeId,
        "window-expired-1",
        {
          ctx: actorCtx,
          pool: appPool,
          scope: privateScope,
          moduleKey: null,
        },
      );

      const expiredOutcome = await runJobWithResult(expiredJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        entitlementProvider,
        logger,
        rethrowOnFailure: true,
      });
      expect(expiredOutcome.outcome).toBe("cancelled");
      expect(expiredOutcome.cancelReason).toBe("account_expired");
      expect(expiredOutcome.effectApplied).toBe(false);
      expect(handlerCalls).toBe(0);
      expect(
        infoLogs.some(
          (entry) =>
            entry.obj &&
            typeof entry.obj === "object" &&
            (entry.obj as Record<string, unknown>).reason === "account_expired" &&
            (entry.obj as Record<string, unknown>).workspaceId === owner.workspaceId &&
            !JSON.stringify(entry).includes(owner.email),
        ),
      ).toBe(true);

      // Due recurring schedule for expired account is skipped without disabling schedule
      const schedule = await upsertJobSchedule(
        {
          kind: jobKind,
          resourceId: owner.privateScopeId,
          scheduleKey: "m4_pause_sched",
          intervalSeconds: 3600,
          nextRunAt: new Date(Date.now() - 60_000),
          moduleKey: null,
          enabled: true,
        },
        {
          ctx: actorCtx,
          pool: appPool,
          scope: privateScope,
        },
      );

      const enqueuedExpired = await tickSchedules({
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        entitlementProvider,
        logger,
      });
      expect(enqueuedExpired).toEqual([]);
      const schedStateExpired = await adminPool.query<{ enabled: boolean }>(
        "SELECT enabled FROM public.job_schedules WHERE id = $1::uuid",
        [schedule.id],
      );
      expect(schedStateExpired.rows[0]!.enabled).toBe(true);

      // 2. Suspended account: job execution skipped cleanly with account_suspended
      const futureIso = new Date(Date.now() + 90 * 86_400_000).toISOString();
      await seedEntitlement({
        ownerUserId: owner.userId,
        status: "suspended",
        expiresAt: futureIso,
        revision: 2,
      });

      const suspendedJob = await enqueueJob(
        jobKind,
        owner.privateScopeId,
        "window-suspended-1",
        {
          ctx: actorCtx,
          pool: appPool,
          scope: privateScope,
          moduleKey: null,
        },
      );

      const suspendedOutcome = await runJobWithResult(suspendedJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        entitlementProvider,
        logger,
        rethrowOnFailure: true,
      });
      expect(suspendedOutcome.outcome).toBe("cancelled");
      expect(suspendedOutcome.cancelReason).toBe("account_suspended");
      expect(suspendedOutcome.effectApplied).toBe(false);
      expect(handlerCalls).toBe(0);

      // 3. Reactivate account -> job runs normally!
      await seedEntitlement({
        ownerUserId: owner.userId,
        status: "active",
        expiresAt: futureIso,
        revision: 3,
      });

      const activeJob = await enqueueJob(
        jobKind,
        owner.privateScopeId,
        "window-active-1",
        {
          ctx: actorCtx,
          pool: appPool,
          scope: privateScope,
          moduleKey: null,
        },
      );

      const activeOutcome = await runJobWithResult(activeJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        entitlementProvider,
        logger,
        rethrowOnFailure: true,
      });
      expect(activeOutcome.outcome).toBe("completed");
      expect(activeOutcome.effectApplied).toBe(true);
      expect(handlerCalls).toBe(2); // prepare + commit
    } finally {
      unregister();
      await app.close();
    }
  }, 60_000);

  it("imposes zero workspace or storage limits in default self-host mode", async () => {
    const prevMode = process.env.TRESORIUM_ENTITLEMENTS_MODE;
    delete process.env.TRESORIUM_ENTITLEMENTS_MODE;

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    try {
      const owner = await signUpUser(app, "selfhost-unlimited");

      // Create 3 additional households (total 4 owned workspaces) -> all succeed in self-host mode
      for (let i = 1; i <= 3; i += 1) {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/workspaces",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "content-type": "application/json",
          },
          payload: { name: `Self-Host HH ${i}` },
        });
        expect(res.statusCode).toBe(201);
        owner.jar.absorb(extractSetCookies(res.headers));
      }
    } finally {
      await app.close();
      if (prevMode !== undefined) {
        process.env.TRESORIUM_ENTITLEMENTS_MODE = prevMode;
      }
    }
  }, 60_000);

  it("C1 + Task 2 minor + I3: gates invited-only workspace creation against registration cap/closed mode, fails closed on ownerless workspaces, and allows expired sole owner to promote a co-owner and self-delete", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      entitlementsMode: "local_grants",
      publicRegistrationStatus: true,
      authOptions: { ...buildAuthOptions(), entitlementsMode: "local_grants" },
      rateLimit: false,
    });

    try {
      const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const graceIso = new Date(Date.now() + 90 * 86_400_000).toISOString();

      // Task 2 minor: DbEntitlementProvider.get returns fail-closed expired grant when owner_user_id is null
      const ownerlessWsId = (
        await adminPool.query<{ id: string }>(
          `INSERT INTO public.workspaces (kind, name, base_currency, timezone, country, enabled_modules, personal_owner_user_id, billing_owner_user_id)
           VALUES ('household', 'Ownerless WS', 'PLN', 'Europe/Warsaw', 'PL', '["household"]'::jsonb, NULL, NULL)
           RETURNING id`,
        )
      ).rows[0]!.id;
      const dbProvider = createDbEntitlementProvider(bootstrapPool);
      const ownerlessGrant = await dbProvider.get(ownerlessWsId);
      expect(ownerlessGrant.status).toBe("expired");
      expect(ownerlessGrant.limits.storageBytes).toBe(0n);

      // Provision a registered owner + household
      const owner = await signUpUser(app, "c1-owner");
      await seedEntitlement({
        ownerUserId: owner.userId,
        status: "active",
        expiresAt: futureIso,
        graceUntil: graceIso,
      });

      const hhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "C1 Shared Household" },
      });
      expect(hhRes.statusCode).toBe(201);
      const householdWsId = (hhRes.json() as { workspace: { id: string } })
        .workspace.id;

      // Helper to create an invited-only member (zero owned workspaces, zero account_entitlements, consent in account_consents)
      const createInvitedOnlyMember = async (label: string) => {
        const invited = await signUpUser(app, label);
        await adminPool.query(
          `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
          [invited.userId],
        );
        // Remove auto-created personal workspace (since requireEmailVerification=false in this harness)
        // and ensure zero account_entitlements, then invite into owner's household!
        await withBootstrapTx(bootstrapPool, async (client) => {
          await client.query(
            "SELECT * FROM app_bootstrap.hard_delete_workspace($1::uuid)",
            [invited.workspaceId],
          );
        });
        await adminPool.query(
          "DELETE FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
          [invited.userId],
        );
        await adminPool.query(
          `INSERT INTO public.account_consents (user_id, signup_locale, terms_version, terms_accepted_at, updates_opt_in, updates_opt_in_at)
           VALUES ($1::uuid, 'pl', '2026-12-28', now(), true, now())
           ON CONFLICT (user_id) DO NOTHING`,
          [invited.userId],
        );
        const invToken = await invite(
          { workspace_id: householdWsId, user_id: owner.userId, role: "owner" },
          invited.email,
          "member",
          { pool: appPool, auditDb: auditPool },
        );
        await acceptInvite(invited.userId, invToken, {
          authPool,
          bootstrapDb: bootstrapPool,
          auditDb: auditPool,
        });
        // Switch invited member's cookie to householdWsId
        const switchRes = await app.inject({
          method: "POST",
          url: "/api/v1/workspaces/switch",
          headers: {
            origin: ORIGIN,
            cookie: invited.jar.header(),
            "x-csrf-token": invited.csrfToken,
            "content-type": "application/json",
          },
          payload: { workspaceId: householdWsId },
        });
        expect(switchRes.statusCode).toBe(200);
        invited.jar.absorb(extractSetCookies(switchRes.headers));
        return invited;
      };

      const invitedHh = await createInvitedOnlyMember("c1-invited-hh");
      const invitedBiz = await createInvitedOnlyMember("c1-invited-biz");

      const countUsedAccounts = async (): Promise<number> => {
        const r = await adminPool.query<{ c: string }>(
          "SELECT COUNT(*)::text AS c FROM public.account_entitlements",
        );
        return Number(r.rows[0]!.c);
      };

      // 1. Registration CLOSED -> BOTH POST /workspaces and POST /workspaces/business rejected 403 REGISTRATION_CLOSED
      const usedStart = await countUsedAccounts();
      await adminPool.query(
        "UPDATE public.operator_runtime_settings SET registration_mode = 'closed', max_accounts = NULL WHERE id = 1",
      );

      const closedHhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: invitedHh.jar.header(),
          "x-csrf-token": invitedHh.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Closed Blocked HH" },
      });
      expect(closedHhRes.statusCode).toBe(403);
      expect(closedHhRes.json()).toMatchObject({ code: "REGISTRATION_CLOSED" });

      const closedBizRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/business",
        headers: {
          origin: ORIGIN,
          cookie: invitedBiz.jar.header(),
          "x-csrf-token": invitedBiz.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Closed Blocked Biz", country: "PL" },
      });
      expect(closedBizRes.statusCode).toBe(403);
      expect(closedBizRes.json()).toMatchObject({ code: "REGISTRATION_CLOSED" });
      expect(await countUsedAccounts()).toBe(usedStart);

      // 2. Registration FULL CAP -> BOTH POST /workspaces and POST /workspaces/business rejected 403 REGISTRATION_CAP_REACHED
      await adminPool.query(
        "UPDATE public.operator_runtime_settings SET registration_mode = 'open', max_accounts = $1::integer WHERE id = 1",
        [usedStart],
      );

      const capHhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: invitedHh.jar.header(),
          "x-csrf-token": invitedHh.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Cap Blocked HH" },
      });
      expect(capHhRes.statusCode).toBe(403);
      expect(capHhRes.json()).toMatchObject({
        code: "REGISTRATION_CAP_REACHED",
      });

      const capBizRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/business",
        headers: {
          origin: ORIGIN,
          cookie: invitedBiz.jar.header(),
          "x-csrf-token": invitedBiz.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Cap Blocked Biz", country: "PL" },
      });
      expect(capBizRes.statusCode).toBe(403);
      expect(capBizRes.json()).toMatchObject({
        code: "REGISTRATION_CAP_REACHED",
      });
      expect(await countUsedAccounts()).toBe(usedStart);

      // 3. Open 2 slots -> invitedHh succeeds on POST /workspaces AND invitedBiz succeeds on POST /workspaces/business!
      await adminPool.query(
        "UPDATE public.operator_runtime_settings SET registration_mode = 'open', max_accounts = $1::integer WHERE id = 1",
        [usedStart + 2],
      );

      const okHhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: invitedHh.jar.header(),
          "x-csrf-token": invitedHh.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Promoted Invited HH" },
      });
      expect(okHhRes.statusCode).toBe(201);
      expect(await countUsedAccounts()).toBe(usedStart + 1);
      // Consent carried from public.account_consents into public.account_entitlements
      const promotedHhEnt = await adminPool.query<{
        signup_locale: string | null;
        terms_version: string | null;
        updates_opt_in: boolean;
      }>(
        "SELECT signup_locale, terms_version, updates_opt_in FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
        [invitedHh.userId],
      );
      expect(promotedHhEnt.rows[0]).toEqual({
        signup_locale: "pl",
        terms_version: "2026-12-28",
        updates_opt_in: true,
      });

      const okBizRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/business",
        headers: {
          origin: ORIGIN,
          cookie: invitedBiz.jar.header(),
          "x-csrf-token": invitedBiz.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Promoted Invited Biz", country: "PL" },
      });
      expect(okBizRes.statusCode).toBe(201);
      expect(await countUsedAccounts()).toBe(usedStart + 2);

      // Reset runtime settings to open/unlimited
      await adminPool.query(
        "UPDATE public.operator_runtime_settings SET registration_mode = 'open', max_accounts = NULL WHERE id = 1",
      );

      // I3: Expired sole household owner during read-only grace:
      // - Demotion (PATCH role='viewer') -> 403 WORKSPACE_TRIAL_EXPIRED
      // - Promotion (PATCH role='owner') -> 200 OK
      // - Self-delete (DELETE /api/v1/account) -> 200 OK, transferring billing_owner_user_id + entitlement!
      const expOwner = await signUpUser(app, "i3-expired-sole-owner");
      await seedEntitlement({
        ownerUserId: expOwner.userId,
        status: "active",
        expiresAt: futureIso,
        graceUntil: graceIso,
      });
      const expHhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: expOwner.jar.header(),
          "x-csrf-token": expOwner.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "I3 Grace Transfer Household" },
      });
      expect(expHhRes.statusCode).toBe(201);
      const expHhId = (expHhRes.json() as { workspace: { id: string } })
        .workspace.id;

      // Invite a member (with zero account_entitlements)
      const graceMember = await signUpUser(app, "i3-grace-member");
      await adminPool.query(
        `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
        [graceMember.userId],
      );
      await withBootstrapTx(bootstrapPool, async (client) => {
        await client.query(
          "SELECT * FROM app_bootstrap.hard_delete_workspace($1::uuid)",
          [graceMember.workspaceId],
        );
      });
      await adminPool.query(
        "DELETE FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
        [graceMember.userId],
      );
      const graceInvToken = await invite(
        { workspace_id: expHhId, user_id: expOwner.userId, role: "owner" },
        graceMember.email,
        "member",
        { pool: appPool, auditDb: auditPool },
      );
      await acceptInvite(graceMember.userId, graceInvToken, {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
      });

      // Now expire expOwner into read-only grace mode
      const pastIso = new Date(Date.now() - 2 * 86_400_000).toISOString();
      await seedEntitlement({
        ownerUserId: expOwner.userId,
        status: "expired",
        expiresAt: pastIso,
        graceUntil: graceIso,
        revision: 2,
      });

      // Demoting member to viewer during read-only grace MUST stay blocked with 403 WORKSPACE_TRIAL_EXPIRED
      const demoteRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/household/members/${graceMember.userId}`,
        headers: {
          origin: ORIGIN,
          cookie: expOwner.jar.header(),
          "x-csrf-token": expOwner.csrfToken,
          "x-workspace-id": expHhId,
          "content-type": "application/json",
        },
        payload: { role: "viewer" },
      });
      expect(demoteRes.statusCode).toBe(403);
      expect(demoteRes.json()).toMatchObject({
        code: "WORKSPACE_TRIAL_EXPIRED",
      });

      // Promoting active member to owner during read-only grace SUCCEEDS (200 OK)!
      const promoteRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/household/members/${graceMember.userId}`,
        headers: {
          origin: ORIGIN,
          cookie: expOwner.jar.header(),
          "x-csrf-token": expOwner.csrfToken,
          "x-workspace-id": expHhId,
          "content-type": "application/json",
        },
        payload: { role: "owner" },
      });
      expect(promoteRes.statusCode).toBe(200);

      // Now expired owner can self-delete cleanly (200 OK)!
      const selfDelRes = await app.inject({
        method: "DELETE",
        url: "/api/v1/account",
        headers: {
          origin: ORIGIN,
          cookie: expOwner.jar.header(),
          "x-csrf-token": expOwner.csrfToken,
        },
      });
      expect(selfDelRes.statusCode).toBe(200);

      // Surviving household billing_owner_user_id moved to graceMember AND graceMember inherited
      // a valid account_entitlements row (keeping expired status so trials cannot be laundered!)
      const wsCheck = await adminPool.query<{ billing_owner_user_id: string }>(
        "SELECT billing_owner_user_id FROM public.workspaces WHERE id = $1::uuid",
        [expHhId],
      );
      expect(wsCheck.rows[0]?.billing_owner_user_id).toBe(graceMember.userId);
      const inheritedEnt = await adminPool.query<{
        status: string;
      }>(
        "SELECT status FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
        [graceMember.userId],
      );
      expect(inheritedEnt.rows).toHaveLength(1);
      expect(inheritedEnt.rows[0]?.status).toBe("expired");
    } finally {
      await app.close();
    }
  }, 60_000);

  it("provision_owner_workspace_if_entitled respects max_owned_workspaces & grant status (no 2nd personal workspace on sign-in for promoted member, while 0-workspace active owner recovers)", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      entitlementsMode: "local_grants",
      publicRegistrationStatus: true,
      authOptions: { ...buildAuthOptions(), entitlementsMode: "local_grants" },
      rateLimit: false,
    });
    try {
      // 1. Promoted invited member with max_owned_workspaces = 1 owning 1 household
      const promoted = await signUpUser(app, "promoted-quota-1");
      await adminPool.query(
        `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
        [promoted.userId],
      );
      // Remove personal workspace and replace with 1 owned household + max_owned_workspaces = 1
      await withBootstrapTx(bootstrapPool, async (client) => {
        await client.query(
          "SELECT * FROM app_bootstrap.hard_delete_workspace($1::uuid)",
          [promoted.workspaceId],
        );
      });
      const futureIso = new Date(Date.now() + 90 * 86_400_000).toISOString();
      const graceIso = new Date(Date.now() + 150 * 86_400_000).toISOString();
      await seedEntitlement({
        ownerUserId: promoted.userId,
        status: "active",
        expiresAt: futureIso,
        graceUntil: graceIso,
        maxOwnedWorkspaces: 1,
      });
      await withBootstrapTx(bootstrapPool, async (client) => {
        await client.query(
          `SELECT * FROM app_bootstrap.create_household_workspace($1::uuid, 'Promoted Only Household', 'PLN', 'Europe/Warsaw', 'PL')`,
          [promoted.userId],
        );
      });

      // Sign in again -> triggers session.create.after -> provision_owner_workspace_if_entitled
      const signInRes = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        payload: { email: promoted.email, password: promoted.password },
      });
      expect(signInRes.statusCode).toBe(200);

      // Direct call must also return false and NOT mint a 2nd personal workspace
      const extraProvisioned = await provisionOwnerWorkspaceIfEntitled(
        promoted.userId,
        bootstrapPool,
      );
      expect(extraProvisioned).toBe(false);

      const ownedWs = await adminPool.query<{ kind: string }>(
        `SELECT kind FROM public.workspaces
         WHERE billing_owner_user_id = $1::uuid OR personal_owner_user_id = $1::uuid`,
        [promoted.userId],
      );
      expect(ownedWs.rows).toEqual([{ kind: "household" }]);

      // 2. Expired/suspended owner with 0 workspaces MUST NOT get auto-provisioned
      const expiredStrandedId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified")
         VALUES ($1::uuid, 'Expired Stranded', $2::text, true)`,
        [expiredStrandedId, `expired-stranded-${expiredStrandedId}@tresorium.test`],
      );
      await seedEntitlement({
        ownerUserId: expiredStrandedId,
        status: "expired",
        expiresAt: new Date(Date.now() - 86_400_000).toISOString(),
        graceUntil: graceIso,
        maxOwnedWorkspaces: 1,
      });
      expect(
        await provisionOwnerWorkspaceIfEntitled(
          expiredStrandedId,
          bootstrapPool,
        ),
      ).toBe(false);

      // 3. Crash-stranded verified owner with 0 workspaces and active grant DOES recover cleanly
      const activeStrandedId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified")
         VALUES ($1::uuid, 'Active Stranded', $2::text, true)`,
        [activeStrandedId, `active-stranded-${activeStrandedId}@tresorium.test`],
      );
      await seedEntitlement({
        ownerUserId: activeStrandedId,
        status: "active",
        expiresAt: futureIso,
        graceUntil: graceIso,
        maxOwnedWorkspaces: 1,
      });
      expect(
        await provisionOwnerWorkspaceIfEntitled(
          activeStrandedId,
          bootstrapPool,
        ),
      ).toBe(true);
      const recoveredWs = await adminPool.query<{ kind: string }>(
        `SELECT kind FROM public.workspaces
         WHERE personal_owner_user_id = $1::uuid`,
        [activeStrandedId],
      );
      expect(recoveredWs.rows).toEqual([{ kind: "personal" }]);
    } finally {
      await app.close();
    }
  }, 60_000);
});
