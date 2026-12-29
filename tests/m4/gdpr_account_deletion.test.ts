import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  deleteSelfAccount,
} from "../../apps/api/src/accountDeletion.js";
import {
  createAuditCheckpoint,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import { withBootstrapTx } from "../../apps/api/src/bootstrap.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
} from "../../apps/api/src/documents/store.js";
import {
  DEFAULT_OPERATOR_JWS_AUDIENCE,
  DEFAULT_OPERATOR_JWS_ISSUER,
  type OperatorJwsAlgorithm,
} from "../../apps/api/src/entitlements.js";
import {
  createJobRuntime,
  PENDING_STORAGE_DELETES_QUEUE,
  runPendingStorageDeleteDrain,
} from "../../apps/api/src/jobs.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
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

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function generateTestKeyPair(alg: OperatorJwsAlgorithm): {
  privateKey: crypto.KeyObject;
  publicKey: crypto.KeyObject;
  publicJwk: Record<string, unknown>;
} {
  const pair =
    alg === "EdDSA"
      ? crypto.generateKeyPairSync("ed25519")
      : crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicJwk: pair.publicKey.export({ format: "jwk" }) as Record<
      string,
      unknown
    >,
  };
}

function signOperatorRequest(params: {
  privateKey: crypto.KeyObject;
  alg: OperatorJwsAlgorithm;
  kid: string;
  method: string;
  path: string;
  rawBody: Uint8Array;
  nowSec?: number;
  iss?: string;
  aud?: string;
}): string {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const iat = nowSec;
  const exp = iat + 30;
  const claims = {
    iss: params.iss ?? DEFAULT_OPERATOR_JWS_ISSUER,
    aud: params.aud ?? DEFAULT_OPERATOR_JWS_AUDIENCE,
    iat,
    exp,
    jti: crypto.randomUUID(),
    method: params.method.toUpperCase(),
    path: params.path,
    bodySha256: sha256Hex(params.rawBody),
  };

  const encodedHeader = Buffer.from(
    JSON.stringify({ alg: params.alg, kid: params.kid }),
    "utf8",
  ).toString("base64url");
  const encodedPayloadB64 = Buffer.from(
    JSON.stringify(claims),
    "utf8",
  ).toString("base64url");
  const signingInput = Buffer.from(
    `${encodedHeader}.${encodedPayloadB64}`,
    "ascii",
  );

  const sig =
    params.alg === "EdDSA"
      ? crypto.sign(null, signingInput, params.privateKey)
      : crypto.sign("sha256", signingInput, {
          key: params.privateKey,
          dsaEncoding: "ieee-p1363",
        });

  return `${encodedHeader}.${encodedPayloadB64}.${sig.toString("base64url")}`;
}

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
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function buildMinimalValidPdfBytes(marker: string): Buffer {
  const body = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>
endobj
4 0 obj
<< /Length ${marker.length + 12} >>
stream
BT (${marker}) Tj ET
endstream
endobj
xref
0 5
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000198 00000 n 
trailer
<< /Size 5 /Root 1 0 R >>
startxref
290
%%EOF
`;
  return Buffer.from(body, "utf8");
}

function buildMultipartPdfUpload(params: {
  filename: string;
  pdfBytes: Buffer;
  visibility?: "private" | "shared";
  docType?: "receipt" | "invoice" | "bill";
}): { contentType: string; payload: Buffer } {
  const boundary = `----TresoriumGdprTest${crypto.randomBytes(8).toString("hex")}`;
  const parts: Buffer[] = [];
  const addField = (name: string, value: string) => {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  };
  if (params.visibility) addField("visibility", params.visibility);
  if (params.docType) addField("docType", params.docType);
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${params.filename}"\r\nContent-Type: application/pdf\r\n\r\n`,
      "utf8",
    ),
  );
  parts.push(params.pdfBytes);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat(parts),
  };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.stat(filePath);
    return true;
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return false;
    }
    throw err;
  }
}

describe("M4-01 · Safe GDPR Hard-Deletion (DELETE /api/v1/account & DELETE /api/v1/operator/accounts/:userId)", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let kekKeyring: KekKeyring;
  let storageRootDir: string;
  let documentStorage: DocumentStorageBackend;
  let app: Awaited<ReturnType<typeof buildServer>>;

  const edOperatorKey = generateTestKeyPair("EdDSA");
  const ORIGIN = "http://localhost:3476";
  const RP_ID = "localhost";

  async function signUpAndGetSession(name: string): Promise<{
    userId: string;
    email: string;
    password: string;
    cookie: string;
    csrfToken: string;
    personalWorkspaceId: string;
  }> {
    const email = `gdpr-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `GdprPass!-${crypto.randomBytes(6).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
      },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const { csrfToken } = csrfRes.json() as { csrfToken: string };
    const cookie = toCookieHeader(jar);

    const wsRes = await app.inject({
      method: "GET",
      url: "/api/v1/workspaces",
      headers: { cookie },
    });
    expect(wsRes.statusCode).toBe(200);
    const personalWorkspaceId = (
      wsRes.json() as { workspaces: Array<{ id: string }> }
    ).workspaces[0]!.id;

    // Mark user emailVerified=true so household invite acceptance succeeds in tests
    await adminPool.query(
      `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
      [userId],
    );

    // Seed an active account_entitlements row to mirror Cloud Early Access slot tracking
    await adminPool.query(
      `INSERT INTO public.account_entitlements (
         owner_user_id, plan_code, status, revision,
         expires_at, grace_until, max_owned_workspaces,
         max_members_per_workspace, max_storage_bytes
       )
       VALUES (
         $1::uuid, 'trial', 'active', 1,
         now() + interval '90 days', now() + interval '150 days',
         3, 5, 524288000
       )
       ON CONFLICT (owner_user_id) DO NOTHING`,
      [userId],
    );

    return {
      userId,
      email,
      password,
      cookie,
      csrfToken,
      personalWorkspaceId,
    };
  }

  async function uploadPdfDocument(params: {
    cookie: string;
    csrfToken: string;
    workspaceId: string;
    visibility: "private" | "shared";
    filename: string;
    marker: string;
  }): Promise<{ documentId: string; storageKey: string; diskPath: string }> {
    // Ensure `receipts_invoices` module is enabled on the target workspace before upload
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = (
         SELECT jsonb_agg(DISTINCT elem)
         FROM jsonb_array_elements(enabled_modules || '["receipts_invoices"]'::jsonb) AS elem
       )
       WHERE id = $1::uuid`,
      [params.workspaceId],
    );

    const mp = buildMultipartPdfUpload({
      filename: params.filename,
      pdfBytes: buildMinimalValidPdfBytes(params.marker),
      visibility: params.visibility,
      docType: "receipt",
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/documents",
      headers: {
        origin: ORIGIN,
        cookie: params.cookie,
        "x-csrf-token": params.csrfToken,
        "x-workspace-id": params.workspaceId,
        "content-type": mp.contentType,
      },
      payload: mp.payload,
    });
    expect(res.statusCode).toBe(201);
    const documentId = (res.json() as { document: { id: string } }).document.id;
    const keyRes = await adminPool.query<{ storage_key: string }>(
      `SELECT storage_key FROM public.documents WHERE id = $1::uuid`,
      [documentId],
    );
    const storageKey = keyRes.rows[0]!.storage_key;
    const diskPath = path.join(storageRootDir, storageKey);
    expect(await fileExists(diskPath)).toBe(true);
    return { documentId, storageKey, diskPath };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(65);

    adminPool = db.createPool(db.connectionString);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);
    appPool = db.createPool(appUrl);

    kekKeyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    storageRootDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-gdpr-docs-"),
    );
    await fs.chmod(storageRootDir, 0o700);
    documentStorage = createDiskStorageBackend(storageRootDir);

    await adminPool.query(
      `UPDATE public.operator_runtime_settings
       SET registration_mode = 'open',
           max_accounts = 150,
           default_trial_days = 90,
           default_grace_days = 60,
           default_max_owned_workspaces = 3,
           default_max_members = 5,
           default_max_storage_bytes = 524288000
       WHERE id = 1`,
    );

    const authOptions: AuthOptions = {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      scopePool: appPool,
      keyring: kekKeyring,
      baseURL: ORIGIN,
      rpID: RP_ID,
      rpName: "Tresorium GDPR Test",
      secureCookies: false,
      trustedOrigins: [ORIGIN],
      freshAgeSeconds: 300,
      rateLimitEnabled: false,
    };

    const primaryPubJwk = {
      ...edOperatorKey.publicJwk,
      kid: "ops-gdpr-ed-1",
      alg: "EdDSA",
    };

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      bootstrapDb: bootstrapPool,
      keyring: kekKeyring,
      documentStorage,
      verifyMigrations: false,
      authOptions,
      entitlementsMode: "local_grants",
      publicRegistrationStatus: true,
      operatorJwsPublicKey: JSON.stringify(primaryPubJwk),
      rateLimit: false,
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (storageRootDir) {
      await fs.rm(storageRootDir, { recursive: true, force: true });
    }
  });

  it("1. blocks self-delete by sole owner of a shared household with 409 OWNERSHIP_TRANSFER_REQUIRED and deletes zero DB rows or disk files", async () => {
    const alice = await signUpAndGetSession("Alice Sole Owner");
    const bob = await signUpAndGetSession("Bob Household Member");

    // Alice creates a shared household workspace
    const hhRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: alice.cookie,
        "x-csrf-token": alice.csrfToken,
        "content-type": "application/json",
      },
      payload: { name: "Kowalski Family", baseCurrency: "PLN" },
    });
    expect(hhRes.statusCode).toBe(201);
    const householdWsId = (hhRes.json() as { workspace: { id: string } })
      .workspace.id;

    // Alice invites Bob and Bob accepts
    const invRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin: ORIGIN,
        cookie: alice.cookie,
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": householdWsId,
        "content-type": "application/json",
      },
      payload: { email: bob.email, role: "member" },
    });
    expect(invRes.statusCode).toBe(201);
    const inviteToken = (invRes.json() as { token: string }).token;

    const acceptRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin: ORIGIN,
        cookie: bob.cookie,
        "x-csrf-token": bob.csrfToken,
        "content-type": "application/json",
      },
      payload: { token: inviteToken },
    });
    expect(acceptRes.statusCode).toBe(200);

    // Upload encrypted files in Alice's personal and shared household workspaces
    const alicePersonalDoc = await uploadPdfDocument({
      cookie: alice.cookie,
      csrfToken: alice.csrfToken,
      workspaceId: alice.personalWorkspaceId,
      visibility: "private",
      filename: "alice-personal.pdf",
      marker: "ALICE_PERSONAL_DOC",
    });
    const sharedHouseholdDoc = await uploadPdfDocument({
      cookie: alice.cookie,
      csrfToken: alice.csrfToken,
      workspaceId: householdWsId,
      visibility: "shared",
      filename: "household-shared.pdf",
      marker: "HOUSEHOLD_SHARED_DOC",
    });

    // Alice attempts self-delete while still sole active owner of shared household
    const delRes = await app.inject({
      method: "DELETE",
      url: "/api/v1/account",
      headers: {
        origin: ORIGIN,
        cookie: alice.cookie,
        "x-csrf-token": alice.csrfToken,
      },
    });
    expect(delRes.statusCode).toBe(409);
    expect(delRes.json().code).toBe("OWNERSHIP_TRANSFER_REQUIRED");

    // Zero DB rows and zero disk files deleted!
    const aliceUserCheck = await adminPool.query(
      `SELECT id FROM auth."user" WHERE id = $1::uuid`,
      [alice.userId],
    );
    expect(aliceUserCheck.rows.length).toBe(1);

    const wsCheck = await adminPool.query(
      `SELECT id FROM public.workspaces WHERE id = ANY($1::uuid[])`,
      [[alice.personalWorkspaceId, householdWsId]],
    );
    expect(wsCheck.rows.length).toBe(2);

    const entCheck = await adminPool.query(
      `SELECT owner_user_id FROM public.account_entitlements WHERE owner_user_id = $1::uuid`,
      [alice.userId],
    );
    expect(entCheck.rows.length).toBe(1);

    expect(await fileExists(alicePersonalDoc.diskPath)).toBe(true);
    expect(await fileExists(sharedHouseholdDoc.diskPath)).toBe(true);
  });

  it("2. self-delete by non-owner member of a shared household purges their private accounts, transactions, and disk files while keeping shared household data and other members 100% intact", async () => {
    const owner = await signUpAndGetSession("Household Owner");
    const member = await signUpAndGetSession("Household Member To Delete");

    // Create household workspace & invite member
    const hhRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: { name: "Shared Home", baseCurrency: "PLN" },
    });
    expect(hhRes.statusCode).toBe(201);
    const householdWsId = (hhRes.json() as { workspace: { id: string } })
      .workspace.id;

    const invRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin: ORIGIN,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdWsId,
        "content-type": "application/json",
      },
      payload: { email: member.email, role: "member" },
    });
    expect(invRes.statusCode).toBe(201);
    const inviteToken = (invRes.json() as { token: string }).token;

    const acceptRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin: ORIGIN,
        cookie: member.cookie,
        "x-csrf-token": member.csrfToken,
        "content-type": "application/json",
      },
      payload: { token: inviteToken },
    });
    expect(acceptRes.statusCode).toBe(200);

    // Owner creates shared household account + transaction + shared document
    const sharedAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin: ORIGIN,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdWsId,
        "idempotency-key": "gdpr-hh-shared-acc",
        "content-type": "application/json",
      },
      payload: {
        name: "Household Joint Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "500000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(sharedAccRes.statusCode).toBe(201);
    const sharedAccId = (sharedAccRes.json() as { account: { id: string } })
      .account.id;

    const sharedTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin: ORIGIN,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdWsId,
        "idempotency-key": "gdpr-hh-shared-tx",
        "content-type": "application/json",
      },
      payload: {
        accountId: sharedAccId,
        bookedOn: "2026-06-15",
        amountMinor: "-25000",
        payee: "Shared Rent",
        title: "June Rent",
      },
    });
    expect(sharedTxRes.statusCode).toBe(201);
    const sharedTxId = (sharedTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    const sharedDoc = await uploadPdfDocument({
      cookie: owner.cookie,
      csrfToken: owner.csrfToken,
      workspaceId: householdWsId,
      visibility: "shared",
      filename: "shared-lease.pdf",
      marker: "SHARED_LEASE_DOC",
    });

    // Member creates PRIVATE account + PRIVATE transaction + PRIVATE encrypted file INSIDE the shared household
    const memberPrivAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin: ORIGIN,
        cookie: member.cookie,
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": householdWsId,
        "idempotency-key": "gdpr-hh-member-priv-acc",
        "content-type": "application/json",
      },
      payload: {
        name: "Member Private Account",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "120000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(memberPrivAccRes.statusCode).toBe(201);
    const memberPrivAccId = (
      memberPrivAccRes.json() as { account: { id: string } }
    ).account.id;

    const memberPrivTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin: ORIGIN,
        cookie: member.cookie,
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": householdWsId,
        "idempotency-key": "gdpr-hh-member-priv-tx",
        "content-type": "application/json",
      },
      payload: {
        accountId: memberPrivAccId,
        bookedOn: "2026-06-16",
        amountMinor: "-9900",
        payee: "Member Secret Clinic",
        title: "Private Visit",
      },
    });
    expect(memberPrivTxRes.statusCode).toBe(201);
    const memberPrivTxId = (
      memberPrivTxRes.json() as { transaction: { id: string } }
    ).transaction.id;

    const memberPrivDoc = await uploadPdfDocument({
      cookie: member.cookie,
      csrfToken: member.csrfToken,
      workspaceId: householdWsId,
      visibility: "private",
      filename: "member-private-receipt.pdf",
      marker: "MEMBER_PRIVATE_RECEIPT",
    });

    // Member self-deletes
    const delRes = await app.inject({
      method: "DELETE",
      url: "/api/v1/account",
      headers: {
        origin: ORIGIN,
        cookie: member.cookie,
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": householdWsId,
      },
    });
    expect(delRes.statusCode).toBe(200);
    const delBody = delRes.json() as {
      deleted: boolean;
      userId: string;
      deletedWorkspaceIds: string[];
      departedWorkspaceIds: string[];
      deletedDocumentObjects: number;
    };
    expect(delBody.deleted).toBe(true);
    expect(delBody.userId).toBe(member.userId);
    expect(delBody.departedWorkspaceIds).toContain(householdWsId);
    expect(delBody.deletedWorkspaceIds).toContain(member.personalWorkspaceId);
    expect(delBody.deletedDocumentObjects).toBeGreaterThanOrEqual(1);

    // Member's private data in household, personal workspace, and auth.user are ALL gone
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.accounts WHERE id = $1::uuid`,
          [memberPrivAccId],
        )
      ).rows.length,
    ).toBe(0);
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.transactions WHERE id = $1::uuid`,
          [memberPrivTxId],
        )
      ).rows.length,
    ).toBe(0);
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.documents WHERE id = $1::uuid`,
          [memberPrivDoc.documentId],
        )
      ).rows.length,
    ).toBe(0);
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND owner_user_id = $2::uuid AND visibility = 'private'`,
          [householdWsId, member.userId],
        )
      ).rows.length,
    ).toBe(0);
    expect(
      (
        await adminPool.query(
          `SELECT user_id FROM public.memberships WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
          [householdWsId, member.userId],
        )
      ).rows.length,
    ).toBe(0);
    expect(
      (
        await adminPool.query(`SELECT id FROM auth."user" WHERE id = $1::uuid`, [
          member.userId,
        ])
      ).rows.length,
    ).toBe(0);
    // Plaintext email PII in surviving workspace_invites targeting deleted member must be erased
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.workspace_invites
           WHERE workspace_id = $1::uuid
             AND (accepted_by_user_id = $2::uuid OR email = lower(btrim($3::text)))`,
          [householdWsId, member.userId, member.email],
        )
      ).rows.length,
    ).toBe(0);
    expect(await fileExists(memberPrivDoc.diskPath)).toBe(false);

    // Shared household data and owner remain 100% intact!
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.workspaces WHERE id = $1::uuid`,
          [householdWsId],
        )
      ).rows.length,
    ).toBe(1);
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.transactions WHERE id = $1::uuid`,
          [sharedTxId],
        )
      ).rows.length,
    ).toBe(1);
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.documents WHERE id = $1::uuid`,
          [sharedDoc.documentId],
        )
      ).rows.length,
    ).toBe(1);
    expect(await fileExists(sharedDoc.diskPath)).toBe(true);

    // Owner can still read household transactions cleanly
    const ownerTxList = await app.inject({
      method: "GET",
      url: "/api/v1/transactions",
      headers: {
        cookie: owner.cookie,
        "x-workspace-id": householdWsId,
      },
    });
    expect(ownerTxList.statusCode).toBe(200);
    expect(
      (
        ownerTxList.json() as { transactions: Array<{ id: string }> }
      ).transactions.some((t) => t.id === sharedTxId),
    ).toBe(true);

    // Member's old cookie is now unauthorized
    const staleCookieCheck = await app.inject({
      method: "GET",
      url: "/api/v1/workspaces",
      headers: { cookie: member.cookie },
    });
    expect(staleCookieCheck.statusCode).toBe(401);
  });

  it("3. enforces fresh re-auth, allows expired-trial self-delete (Zero Data Hostage), purges rich solo workspace + append-only rows + disk files, and keeps audit_events hash chain intact", async () => {
    const solo = await signUpAndGetSession("Solo Rich User");

    // Create a second owned business workspace
    const bizRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/business",
      headers: {
        origin: ORIGIN,
        cookie: solo.cookie,
        "x-csrf-token": solo.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        name: "Solo JDG Studio",
        country: "PL",
        baseCurrency: "PLN",
      },
    });
    expect(bizRes.statusCode).toBe(201);
    const bizWsId = (bizRes.json() as { workspace: { id: string } }).workspace
      .id;

    // Seed parent + child categories (self-referencing FK), accounts, transactions, portfolio, receipts/documents on disk, AI settings, append-only wealth_days & appraisals, PAT, refresh token
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin: ORIGIN,
        cookie: solo.cookie,
        "x-csrf-token": solo.csrfToken,
        "x-workspace-id": solo.personalWorkspaceId,
        "idempotency-key": "gdpr-solo-acc-1",
        "content-type": "application/json",
      },
      payload: {
        name: "Solo Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "250000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accId = (accRes.json() as { account: { id: string } }).account.id;
    const sharedScopeId = (accRes.json() as { account: { scopeId: string } })
      .account.scopeId;

    const parentCatRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: {
        origin: ORIGIN,
        cookie: solo.cookie,
        "x-csrf-token": solo.csrfToken,
        "x-workspace-id": solo.personalWorkspaceId,
        "idempotency-key": "gdpr-solo-cat-parent",
        "content-type": "application/json",
      },
      payload: { name: "Food", kind: "expense", visibility: "shared" },
    });
    expect(parentCatRes.statusCode).toBe(201);
    const parentCatId = (parentCatRes.json() as { category: { id: string } })
      .category.id;

    const childCatRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: {
        origin: ORIGIN,
        cookie: solo.cookie,
        "x-csrf-token": solo.csrfToken,
        "x-workspace-id": solo.personalWorkspaceId,
        "idempotency-key": "gdpr-solo-cat-child",
        "content-type": "application/json",
      },
      payload: {
        name: "Groceries",
        kind: "expense",
        visibility: "shared",
        parentCategoryId: parentCatId,
      },
    });
    expect(childCatRes.statusCode).toBe(201);
    const childCatId = (childCatRes.json() as { category: { id: string } })
      .category.id;

    const txRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin: ORIGIN,
        cookie: solo.cookie,
        "x-csrf-token": solo.csrfToken,
        "x-workspace-id": solo.personalWorkspaceId,
        "idempotency-key": "gdpr-solo-tx-1",
        "content-type": "application/json",
      },
      payload: {
        accountId: accId,
        bookedOn: "2026-06-10",
        amountMinor: "-14500",
        payee: "Biedronka",
        title: "Weekly food",
        categoryId: childCatId,
      },
    });
    expect(txRes.statusCode).toBe(201);

    // Seed portfolio & AI settings & append-only wealth_days & property + appraisal
    await adminPool.query(
      `INSERT INTO public.portfolios (
         workspace_id, scope_id, owner_user_id, visibility,
         name, tax_wrapper, broker_name, currency
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'shared',
         'Solo ETF Portfolio', 'ike', 'XTB', 'PLN'
       )`,
      [solo.personalWorkspaceId, sharedScopeId, solo.userId],
    );

    const privScopeRes = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.scopes
       WHERE workspace_id = $1::uuid AND owner_user_id = $2::uuid AND visibility = 'private'`,
      [solo.personalWorkspaceId, solo.userId],
    );
    const privScopeId = privScopeRes.rows[0]!.id;

    await adminPool.query(
      `INSERT INTO public.ai_settings (
         workspace_id, scope_id, owner_user_id, visibility,
         provider_mode, cloud_provider, model_name,
         consent_receipt_ocr, consent_updated_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         'cloud_byok', 'openai', 'gpt-4o-mini',
         true, now()
       )`,
      [solo.personalWorkspaceId, privScopeId, solo.userId],
    );

    // Append-only table: valuation_runs + wealth_days
    const runRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.valuation_runs (
         workspace_id, scope_id, owner_user_id, visibility,
         generation, state, base_currency, from_day, to_day,
         source_revision, membership_epoch
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'shared',
         1, 'published', 'PLN', '2026-06-10', '2026-06-10',
         'rev-1', 1
       )
       RETURNING id::text AS id`,
      [solo.personalWorkspaceId, sharedScopeId, solo.userId],
    );
    const runId = runRes.rows[0]!.id;

    await adminPool.query(
      `INSERT INTO public.wealth_days (
         workspace_id, scope_id, owner_user_id, visibility,
         run_id, generation, day, base_currency,
         cash_minor, broker_minor, wallet_minor, manual_crypto_minor,
         metals_minor, property_minor, bonds_minor, loans_minor,
         assets_minor, liabilities_minor, total_minor,
         is_complete, source_revision
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'shared',
         $4::uuid, 1, '2026-06-10', 'PLN',
         250000, 0, NULL, 0,
         0, 0, 0, 0,
         250000, 0, 250000,
         true, 'rev-1'
       )`,
      [solo.personalWorkspaceId, sharedScopeId, solo.userId, runId],
    );

    // Verify tresorium_app STILL cannot bypass append-only trigger on wealth_days even if it tries to set the GUC!
    await expect(
      withScope(
        {
          workspace_id: solo.personalWorkspaceId,
          user_id: solo.userId,
          role: "owner",
        },
        async (tx) => {
          await tx.client.query(
            `SELECT pg_catalog.set_config('app_bootstrap.hard_delete_workspace_id', $1::text, true)`,
            [solo.personalWorkspaceId],
          );
          await tx.client.query(
            `DELETE FROM public.wealth_days WHERE workspace_id = $1::uuid`,
            [solo.personalWorkspaceId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toThrow(/append-only|immutable|permission denied/i);

    // Upload encrypted documents on disk in both personal & business workspaces
    const soloDocPersonal = await uploadPdfDocument({
      cookie: solo.cookie,
      csrfToken: solo.csrfToken,
      workspaceId: solo.personalWorkspaceId,
      visibility: "private",
      filename: "solo-receipt.pdf",
      marker: "SOLO_RECEIPT_PDF",
    });
    const soloDocBiz = await uploadPdfDocument({
      cookie: solo.cookie,
      csrfToken: solo.csrfToken,
      workspaceId: bizWsId,
      visibility: "shared",
      filename: "solo-invoice.pdf",
      marker: "SOLO_INVOICE_PDF",
    });

    // Mint a PAT + create a chained refresh token (tests self-referencing auth.refresh_tokens.replaced_by_id)
    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin: ORIGIN,
        cookie: solo.cookie,
        "x-csrf-token": solo.csrfToken,
        "x-workspace-id": solo.personalWorkspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "Solo CLI Token",
        scopes: ["read:transactions"],
        expiresInDays: 7,
      },
    });
    expect(patRes.statusCode).toBe(201);

    const famId = crypto.randomUUID();
    const rt1Id = crypto.randomUUID();
    const rt2Id = crypto.randomUUID();
    const sessRes = await adminPool.query<{ id: string }>(
      `SELECT id::text AS id FROM auth."session" WHERE "userId" = $1::uuid LIMIT 1`,
      [solo.userId],
    );
    const soloSessionId = sessRes.rows[0]!.id;
    await adminPool.query(
      `INSERT INTO auth.refresh_families (id, user_id, session_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid)`,
      [famId, solo.userId, soloSessionId],
    );
    await adminPool.query(
      `INSERT INTO auth.refresh_tokens (id, family_id, user_id, session_id, token_hash, expires_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text, now() + interval '7 days'),
              ($6::uuid, $2::uuid, $3::uuid, $4::uuid, $7::text, now() + interval '7 days')`,
      [
        rt1Id,
        famId,
        solo.userId,
        soloSessionId,
        crypto.randomBytes(32).toString("hex"),
        rt2Id,
        crypto.randomBytes(32).toString("hex"),
      ],
    );
    await adminPool.query(
      `UPDATE auth.refresh_tokens SET replaced_by_id = $1::uuid WHERE id = $2::uuid`,
      [rt2Id, rt1Id],
    );

    // Create a signed audit checkpoint before deletion
    await createAuditCheckpoint({ db: auditPool, keyring: kekKeyring });
    const auditCountBefore = Number(
      (
        await adminPool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.audit_events`,
        )
      ).rows[0]!.cnt,
    );

    // Expire solo's Cloud trial to prove Zero Data Hostage allows DELETE /api/v1/account even while expired!
    await adminPool.query(
      `UPDATE public.account_entitlements
       SET status = 'expired',
           expires_at = now() - interval '10 days',
           grace_until = now() + interval '50 days'
       WHERE owner_user_id = $1::uuid`,
      [solo.userId],
    );

    // Make session stale (> 300s) -> DELETE /api/v1/account MUST fail with 403 REAUTHENTICATION_REQUIRED!
    await adminPool.query(
      `UPDATE auth."session"
       SET "createdAt" = now() - interval '20 minutes'
       WHERE "userId" = $1::uuid`,
      [solo.userId],
    );

    const staleDelRes = await app.inject({
      method: "DELETE",
      url: "/api/v1/account",
      headers: {
        origin: ORIGIN,
        cookie: solo.cookie,
        "x-csrf-token": solo.csrfToken,
      },
    });
    expect(staleDelRes.statusCode).toBe(403);
    expect(staleDelRes.json().code).toBe("REAUTHENTICATION_REQUIRED");
    expect(await fileExists(soloDocPersonal.diskPath)).toBe(true);
    expect(await fileExists(soloDocBiz.diskPath)).toBe(true);

    // Re-authenticate with password -> refreshes session freshness even while trial is expired!
    const reauthRes = await app.inject({
      method: "POST",
      url: "/api/security/reauthenticate",
      headers: {
        origin: ORIGIN,
        cookie: solo.cookie,
        "x-csrf-token": solo.csrfToken,
        "content-type": "application/json",
      },
      payload: { password: solo.password },
    });
    expect(reauthRes.statusCode).toBe(200);

    // Now DELETE /api/v1/account MUST succeed with 200 OK!
    const delRes = await app.inject({
      method: "DELETE",
      url: "/api/v1/account",
      headers: {
        origin: ORIGIN,
        cookie: solo.cookie,
        "x-csrf-token": solo.csrfToken,
      },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toMatchObject({
      deleted: true,
      userId: solo.userId,
      departedWorkspaceIds: [],
      deletedDocumentObjects: 2,
    });
    expect(
      (delRes.json() as { deletedWorkspaceIds: string[] }).deletedWorkspaceIds.sort(),
    ).toEqual([solo.personalWorkspaceId, bizWsId].sort());

    // Auth cookies cleared on response
    const setCookies = delRes.headers["set-cookie"];
    const setCookieArr = Array.isArray(setCookies)
      ? setCookies
      : setCookies
        ? [setCookies]
        : [];
    expect(
      setCookieArr.some((c) => c.includes("Max-Age=0")),
    ).toBe(true);

    // Verify ALL DB records & encrypted disk files are completely gone
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.workspaces WHERE id = ANY($1::uuid[])`,
          [[solo.personalWorkspaceId, bizWsId]],
        )
      ).rows.length,
    ).toBe(0);
    expect(
      (
        await adminPool.query(
          `SELECT owner_user_id FROM public.account_entitlements WHERE owner_user_id = $1::uuid`,
          [solo.userId],
        )
      ).rows.length,
    ).toBe(0);
    expect(
      (
        await adminPool.query(`SELECT id FROM auth."user" WHERE id = $1::uuid`, [
          solo.userId,
        ])
      ).rows.length,
    ).toBe(0);
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.wealth_days WHERE workspace_id = $1::uuid`,
          [solo.personalWorkspaceId],
        )
      ).rows.length,
    ).toBe(0);
    expect(await fileExists(soloDocPersonal.diskPath)).toBe(false);
    expect(await fileExists(soloDocBiz.diskPath)).toBe(false);

    // Verify audit_events rows remain 100% intact AND hash chain verification passes!
    const auditCountAfter = Number(
      (
        await adminPool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.audit_events`,
        )
      ).rows[0]!.cnt,
    );
    expect(auditCountAfter).toBeGreaterThanOrEqual(auditCountBefore + 1);

    const chainCheck = await verifyAuditChain({
      db: auditPool,
      keyring: kekKeyring,
    });
    expect(chainCheck.ok).toBe(true);
    expect(chainCheck.eventCount).toBe(auditCountAfter);
  });

  it("4. operator DELETE /api/v1/operator/accounts/:userId hard-deletes owned workspaces + disk files + orphaned members, preserves multi-workspace members & hook tombstones, and frees slot in usedAccounts", async () => {
    const owner = await signUpAndGetSession("Operator Delete Target");
    const multiWsMember = await signUpAndGetSession("Multi-Workspace Member");

    // Create a household owned by `owner`
    const hhRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: { name: "Operator Purged Household", baseCurrency: "PLN" },
    });
    expect(hhRes.statusCode).toBe(201);
    const householdWsId = (hhRes.json() as { workspace: { id: string } })
      .workspace.id;

    // Invite multiWsMember (has their own personal workspace -> must NOT be deleted!)
    const inv1Res = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin: ORIGIN,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": householdWsId,
        "content-type": "application/json",
      },
      payload: { email: multiWsMember.email, role: "member" },
    });
    expect(inv1Res.statusCode).toBe(201);
    const inv1Token = (inv1Res.json() as { token: string }).token;
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/household/invites/accept",
          headers: {
            origin: ORIGIN,
            cookie: multiWsMember.cookie,
            "x-csrf-token": multiWsMember.csrfToken,
            "content-type": "application/json",
          },
          payload: { token: inv1Token },
        })
      ).statusCode,
    ).toBe(200);

    // Seed an invited-only household member who has ZERO other workspaces (orphan -> MUST be deleted!)
    const orphanRes = await adminPool.query<{ id: string }>(
      `INSERT INTO auth."user" (name, email, "emailVerified")
       VALUES ('Orphaned Family Member', $1::text, true)
       RETURNING id::text AS id`,
      [`orphan-${crypto.randomBytes(4).toString("hex")}@tresorium.test`],
    );
    const orphanUserId = orphanRes.rows[0]!.id;
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'member', 'active')`,
      [householdWsId, orphanUserId],
    );
    await adminPool.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'private')`,
      [householdWsId, orphanUserId],
    );

    // Upload encrypted document in owner's personal & household workspaces
    const ownerDoc = await uploadPdfDocument({
      cookie: owner.cookie,
      csrfToken: owner.csrfToken,
      workspaceId: owner.personalWorkspaceId,
      visibility: "private",
      filename: "owner-secret.pdf",
      marker: "OP_OWNER_SECRET",
    });
    const hhDoc = await uploadPdfDocument({
      cookie: owner.cookie,
      csrfToken: owner.csrfToken,
      workspaceId: householdWsId,
      visibility: "shared",
      filename: "hh-secret.pdf",
      marker: "OP_HH_SECRET",
    });

    // Deliver a signed M4-01 entitlement hook event so entitlement_hook_events has a tombstone
    const hookEventId = `evt-gdpr-${crypto.randomUUID()}`;
    const hookPayloadRaw = JSON.stringify({
      eventId: hookEventId,
      ownerUserId: owner.userId,
      grant: {
        planCode: "trial",
        status: "expired",
        revision: 5,
        expiresAt: "2026-10-01T00:00:00.000Z",
        graceUntil: "2026-12-01T00:00:00.000Z",
        maxOwnedWorkspaces: 3,
        limits: {
          members: 5,
          connections: null,
          storageBytes: 524288000,
        },
      },
    });
    const hookJws = signOperatorRequest({
      privateKey: edOperatorKey.privateKey,
      alg: "EdDSA",
      kid: "ops-gdpr-ed-1",
      method: "POST",
      path: "/api/v1/hooks/entitlements",
      rawBody: new TextEncoder().encode(hookPayloadRaw),
    });
    const hookRes = await app.inject({
      method: "POST",
      url: "/api/v1/hooks/entitlements",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hookJws}`,
      },
      payload: hookPayloadRaw,
    });
    expect([200, 202]).toContain(hookRes.statusCode);

    // Read usedAccounts BEFORE operator deletion
    const regBefore = await app.inject({
      method: "GET",
      url: "/api/v1/public/registration-status",
    });
    expect(regBefore.statusCode).toBe(200);
    const usedBefore = (regBefore.json() as { usedAccounts: number })
      .usedAccounts;

    // Unsigned request -> 401
    const unsignedRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/operator/accounts/${owner.userId}`,
    });
    expect(unsignedRes.statusCode).toBe(401);

    // Invalid UUID -> 400
    const badPath = "/api/v1/operator/accounts/not-a-uuid";
    const badUuidJws = signOperatorRequest({
      privateKey: edOperatorKey.privateKey,
      alg: "EdDSA",
      kid: "ops-gdpr-ed-1",
      method: "DELETE",
      path: badPath,
      rawBody: new Uint8Array(0),
    });
    const badUuidRes = await app.inject({
      method: "DELETE",
      url: badPath,
      headers: { authorization: `Bearer ${badUuidJws}` },
    });
    expect(badUuidRes.statusCode).toBe(400);

    // Nonexistent user -> 404
    const missingPath = `/api/v1/operator/accounts/${crypto.randomUUID()}`;
    const missingJws = signOperatorRequest({
      privateKey: edOperatorKey.privateKey,
      alg: "EdDSA",
      kid: "ops-gdpr-ed-1",
      method: "DELETE",
      path: missingPath,
      rawBody: new Uint8Array(0),
    });
    const missingRes = await app.inject({
      method: "DELETE",
      url: missingPath,
      headers: { authorization: `Bearer ${missingJws}` },
    });
    expect(missingRes.statusCode).toBe(404);

    // Signed operator DELETE /api/v1/operator/accounts/:userId -> 200 OK
    const targetPath = `/api/v1/operator/accounts/${owner.userId}`;
    const deleteJws = signOperatorRequest({
      privateKey: edOperatorKey.privateKey,
      alg: "EdDSA",
      kid: "ops-gdpr-ed-1",
      method: "DELETE",
      path: targetPath,
      rawBody: new Uint8Array(0),
    });
    const opDelRes = await app.inject({
      method: "DELETE",
      url: targetPath,
      headers: { authorization: `Bearer ${deleteJws}` },
    });
    expect(opDelRes.statusCode).toBe(200);
    expect(opDelRes.headers["cache-control"]).toBe("no-store");

    const opBody = opDelRes.json() as {
      deleted: boolean;
      userId: string;
      deletedWorkspaceIds: string[];
      departedWorkspaceIds: string[];
      deletedUserIds: string[];
      deletedDocumentObjects: number;
    };
    expect(opBody.deleted).toBe(true);
    expect(opBody.userId).toBe(owner.userId);
    expect([...opBody.deletedWorkspaceIds].sort()).toEqual(
      [owner.personalWorkspaceId, householdWsId].sort(),
    );
    expect([...opBody.deletedUserIds].sort()).toEqual(
      [owner.userId, orphanUserId].sort(),
    );
    expect(opBody.deletedDocumentObjects).toBe(2);

    // Owner workspaces, owner auth.user, orphan auth.user, and encrypted files are gone!
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.workspaces WHERE id = ANY($1::uuid[])`,
          [[owner.personalWorkspaceId, householdWsId]],
        )
      ).rows.length,
    ).toBe(0);
    expect(
      (
        await adminPool.query(
          `SELECT id FROM auth."user" WHERE id = ANY($1::uuid[])`,
          [[owner.userId, orphanUserId]],
        )
      ).rows.length,
    ).toBe(0);
    expect(await fileExists(ownerDoc.diskPath)).toBe(false);
    expect(await fileExists(hhDoc.diskPath)).toBe(false);

    // Multi-workspace member & their personal workspace are 100% intact!
    expect(
      (
        await adminPool.query(`SELECT id FROM auth."user" WHERE id = $1::uuid`, [
          multiWsMember.userId,
        ])
      ).rows.length,
    ).toBe(1);
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.workspaces WHERE id = $1::uuid`,
          [multiWsMember.personalWorkspaceId],
        )
      ).rows.length,
    ).toBe(1);

    // entitlement_hook_events tombstone is 100% preserved!
    expect(
      (
        await adminPool.query(
          `SELECT event_id FROM public.entitlement_hook_events WHERE event_id = $1::text`,
          [hookEventId],
        )
      ).rows.length,
    ).toBe(1);

    // Slot freed in usedAccounts!
    const regAfter = await app.inject({
      method: "GET",
      url: "/api/v1/public/registration-status",
    });
    expect(regAfter.statusCode).toBe(200);
    expect((regAfter.json() as { usedAccounts: number }).usedAccounts).toBe(
      usedBefore - 1,
    );

    // Audit hash chain remains 100% intact!
    const chainCheck = await verifyAuditChain({
      db: auditPool,
      keyring: kekKeyring,
    });
    expect(chainCheck.ok).toBe(true);
  });

  it("5. allows co-owner self-delete when another active owner remains, transferring billing_owner_user_id and keeping shared household intact", async () => {
    const ownerA = await signUpAndGetSession("Co-Owner A (Departing)");
    const ownerB = await signUpAndGetSession("Co-Owner B (Remaining)");

    // ownerA creates household workspace (so billing_owner_user_id = ownerA)
    const hhRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "content-type": "application/json",
      },
      payload: { name: "Co-Owned Family", baseCurrency: "PLN" },
    });
    expect(hhRes.statusCode).toBe(201);
    const householdWsId = (hhRes.json() as { workspace: { id: string } })
      .workspace.id;

    // Invite ownerB as member and promote to owner
    const invRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": householdWsId,
        "content-type": "application/json",
      },
      payload: { email: ownerB.email, role: "member" },
    });
    expect(invRes.statusCode).toBe(201);
    const acceptRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin: ORIGIN,
        cookie: ownerB.cookie,
        "x-csrf-token": ownerB.csrfToken,
        "content-type": "application/json",
      },
      payload: { token: (invRes.json() as { token: string }).token },
    });
    expect(acceptRes.statusCode).toBe(200);

    const promoteRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/household/members/${ownerB.userId}`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": householdWsId,
        "content-type": "application/json",
      },
      payload: { role: "owner" },
    });
    expect(promoteRes.statusCode).toBe(200);

    // ownerA creates a pending invite before self-deleting -> MUST be revoked upon ownerA's deletion
    const pendingThirdEmail = `pending-third-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const pendingInvRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": householdWsId,
        "content-type": "application/json",
      },
      payload: { email: pendingThirdEmail, role: "member" },
    });
    expect(pendingInvRes.statusCode).toBe(201);
    const pendingInviteId = (
      pendingInvRes.json() as { invite: { id: string } }
    ).invite.id;

    // ownerA self-deletes -> succeeds because ownerB is an active co-owner!
    const delRes = await app.inject({
      method: "DELETE",
      url: "/api/v1/account",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
      },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toMatchObject({
      deleted: true,
      userId: ownerA.userId,
      deletedWorkspaceIds: [ownerA.personalWorkspaceId],
      departedWorkspaceIds: [householdWsId],
    });

    // Pending invite created by departing co-owner A is now revoked and no longer acceptable
    const pendingInvCheck = await adminPool.query<{
      revoked_at: Date | null;
      revoke_reason: string | null;
    }>(
      `SELECT revoked_at, revoke_reason
       FROM public.workspace_invites
       WHERE id = $1::uuid`,
      [pendingInviteId],
    );
    expect(pendingInvCheck.rows[0]?.revoked_at).not.toBeNull();
    expect(pendingInvCheck.rows[0]?.revoke_reason).toBe("member_deleted");

    // billing_owner_user_id on household transferred cleanly to ownerB
    const wsCheck = await adminPool.query<{ billing_owner_user_id: string }>(
      `SELECT billing_owner_user_id::text AS billing_owner_user_id
       FROM public.workspaces WHERE id = $1::uuid`,
      [householdWsId],
    );
    expect(wsCheck.rows[0]?.billing_owner_user_id).toBe(ownerB.userId);
  });

  it("6. returns 404 for DELETE /api/v1/operator/accounts/:userId when TRESORIUM_OPERATOR_JWS_PUBLIC_KEY is not configured", async () => {
    const prevKey = process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY;
    const prevKeyFile = process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_FILE;
    const prevKeyNext = process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT;
    const prevKeyNextFile =
      process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT_FILE;
    delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY;
    delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_FILE;
    delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT;
    delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT_FILE;

    const unconfiguredApp = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      bootstrapDb: bootstrapPool,
      verifyMigrations: false,
      authOptions: {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        scopePool: appPool,
        keyring: kekKeyring,
        baseURL: ORIGIN,
        rpID: RP_ID,
        rpName: "Tresorium Unconfigured Operator Test",
        secureCookies: false,
        trustedOrigins: [ORIGIN],
      },
      rateLimit: false,
    });

    try {
      const res = await unconfiguredApp.inject({
        method: "DELETE",
        url: `/api/v1/operator/accounts/${crypto.randomUUID()}`,
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await unconfiguredApp.close();
      if (prevKey !== undefined) {
        process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY = prevKey;
      }
      if (prevKeyFile !== undefined) {
        process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_FILE = prevKeyFile;
      }
      if (prevKeyNext !== undefined) {
        process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT = prevKeyNext;
      }
      if (prevKeyNextFile !== undefined) {
        process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT_FILE = prevKeyNextFile;
      }
    }
  });

  it("7. operator hard-delete promotes a surviving member when deleting the sole active owner of a household billed to a demoted/other user (and hard-deletes a stranded workspace with zero other active members)", async () => {
    const billingMember = await signUpAndGetSession(
      "Demoted Billing Owner",
    );
    const soleActiveOwner = await signUpAndGetSession(
      "Sole Active Non-Billing Owner",
    );

    // billingMember creates household A (billing_owner_user_id = billingMember),
    // promotes soleActiveOwner to owner, then demotes self to member
    const hhARes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: billingMember.cookie,
        "x-csrf-token": billingMember.csrfToken,
        "content-type": "application/json",
      },
      payload: { name: "Surviving Household A", baseCurrency: "PLN" },
    });
    expect(hhARes.statusCode).toBe(201);
    const householdAId = (hhARes.json() as { workspace: { id: string } })
      .workspace.id;

    const invARes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin: ORIGIN,
        cookie: billingMember.cookie,
        "x-csrf-token": billingMember.csrfToken,
        "x-workspace-id": householdAId,
        "content-type": "application/json",
      },
      payload: { email: soleActiveOwner.email, role: "owner" },
    });
    expect(invARes.statusCode).toBe(201);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/household/invites/accept",
          headers: {
            origin: ORIGIN,
            cookie: soleActiveOwner.cookie,
            "x-csrf-token": soleActiveOwner.csrfToken,
            "content-type": "application/json",
          },
          payload: { token: (invARes.json() as { token: string }).token },
        })
      ).statusCode,
    ).toBe(200);

    // Demote billingMember to 'member' so soleActiveOwner is the ONLY active owner of household A
    const demoteRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/household/members/${billingMember.userId}`,
      headers: {
        origin: ORIGIN,
        cookie: soleActiveOwner.cookie,
        "x-csrf-token": soleActiveOwner.csrfToken,
        "x-workspace-id": householdAId,
        "content-type": "application/json",
      },
      payload: { role: "member" },
    });
    expect(demoteRes.statusCode).toBe(200);

    // Also create household B (billing_owner_user_id = billingMember) where billingMember
    // left (status='revoked') so soleActiveOwner is the ONLY active member -> must be hard-deleted!
    const hhBRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: billingMember.cookie,
        "x-csrf-token": billingMember.csrfToken,
        "content-type": "application/json",
      },
      payload: { name: "Stranded Household B", baseCurrency: "PLN" },
    });
    expect(hhBRes.statusCode).toBe(201);
    const householdBId = (hhBRes.json() as { workspace: { id: string } })
      .workspace.id;

    const invBRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin: ORIGIN,
        cookie: billingMember.cookie,
        "x-csrf-token": billingMember.csrfToken,
        "x-workspace-id": householdBId,
        "content-type": "application/json",
      },
      payload: { email: soleActiveOwner.email, role: "owner" },
    });
    expect(invBRes.statusCode).toBe(201);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/household/invites/accept",
          headers: {
            origin: ORIGIN,
            cookie: soleActiveOwner.cookie,
            "x-csrf-token": soleActiveOwner.csrfToken,
            "content-type": "application/json",
          },
          payload: { token: (invBRes.json() as { token: string }).token },
        })
      ).statusCode,
    ).toBe(200);

    // billingMember leaves household B -> soleActiveOwner is the last active member
    const leaveBRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/leave",
      headers: {
        origin: ORIGIN,
        cookie: billingMember.cookie,
        "x-csrf-token": billingMember.csrfToken,
        "x-workspace-id": householdBId,
      },
    });
    expect(leaveBRes.statusCode).toBe(200);

    // Upload an encrypted document in household B to verify its disk file is also purged
    const hhBDoc = await uploadPdfDocument({
      cookie: soleActiveOwner.cookie,
      csrfToken: soleActiveOwner.csrfToken,
      workspaceId: householdBId,
      visibility: "shared",
      filename: "stranded-hh-b.pdf",
      marker: "STRANDED_HH_B_DOC",
    });

    // Operator hard-deletes soleActiveOwner
    const targetPath = `/api/v1/operator/accounts/${soleActiveOwner.userId}`;
    const deleteJws = signOperatorRequest({
      privateKey: edOperatorKey.privateKey,
      alg: "EdDSA",
      kid: "ops-gdpr-ed-1",
      method: "DELETE",
      path: targetPath,
      rawBody: new Uint8Array(0),
    });
    const opDelRes = await app.inject({
      method: "DELETE",
      url: targetPath,
      headers: { authorization: `Bearer ${deleteJws}` },
    });
    expect(opDelRes.statusCode).toBe(200);
    const opBody = opDelRes.json() as {
      deletedWorkspaceIds: string[];
      departedWorkspaceIds: string[];
      deletedDocumentObjects: number;
    };
    expect(opBody.departedWorkspaceIds).toContain(householdAId);
    expect(opBody.deletedWorkspaceIds).toContain(soleActiveOwner.personalWorkspaceId);
    expect(opBody.deletedWorkspaceIds).toContain(householdBId);
    expect(opBody.deletedDocumentObjects).toBe(1);
    expect(await fileExists(hhBDoc.diskPath)).toBe(false);

    // Household A survives and billingMember was promoted to active 'owner' (never stranded!)
    const promotedCheck = await adminPool.query<{
      role: string;
      status: string;
    }>(
      `SELECT role, status FROM public.memberships
       WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
      [householdAId, billingMember.userId],
    );
    expect(promotedCheck.rows[0]).toEqual({ role: "owner", status: "active" });

    // Household B (zero other active members) was cleanly hard-deleted
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.workspaces WHERE id = $1::uuid`,
          [householdBId],
        )
      ).rows.length,
    ).toBe(0);

    // Plaintext invite rows for soleActiveOwner in surviving Household A were purged
    expect(
      (
        await adminPool.query(
          `SELECT id FROM public.workspace_invites
           WHERE workspace_id = $1::uuid
             AND (accepted_by_user_id = $2::uuid OR email = lower(btrim($3::text)))`,
          [householdAId, soleActiveOwner.userId, soleActiveOwner.email],
        )
      ).rows.length,
    ).toBe(0);
  });

  it("8. DELETE /api/v1/account succeeds (200 OK) when tresorium.workspace_id cookie points to a stale/revoked workspace ID", async () => {
    const user = await signUpAndGetSession("Stale Cookie Self-Deleter");
    const staleWorkspaceId = crypto.randomUUID();

    const delRes = await app.inject({
      method: "DELETE",
      url: "/api/v1/account",
      headers: {
        origin: ORIGIN,
        cookie: `${user.cookie}; tresorium.workspace_id=${staleWorkspaceId}`,
        "x-csrf-token": user.csrfToken,
      },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toMatchObject({
      deleted: true,
      userId: user.userId,
      deletedWorkspaceIds: [user.personalWorkspaceId],
      departedWorkspaceIds: [],
    });

    expect(
      (
        await adminPool.query(`SELECT id FROM auth."user" WHERE id = $1::uuid`, [
          user.userId,
        ])
      ).rows.length,
    ).toBe(0);
  });

  it("9. I3: zero-membership invited-only user removed from their last household can still self-delete via DELETE /api/v1/account (200 OK)", async () => {
    const owner = await signUpAndGetSession("I3 Household Owner");
    const invited = await signUpAndGetSession("I3 Zero-Membership Invited");

    const hhRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: { name: "I3 Removal Household", baseCurrency: "PLN" },
    });
    expect(hhRes.statusCode).toBe(201);
    const hhId = (hhRes.json() as { workspace: { id: string } }).workspace.id;

    const invRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin: ORIGIN,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "content-type": "application/json",
      },
      payload: { email: invited.email, role: "member" },
    });
    expect(invRes.statusCode).toBe(201);
    const acceptRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin: ORIGIN,
        cookie: invited.cookie,
        "x-csrf-token": invited.csrfToken,
        "content-type": "application/json",
      },
      payload: { token: (invRes.json() as { token: string }).token },
    });
    expect(acceptRes.statusCode).toBe(200);

    // Convert invited user into an invited-only member (zero owned workspaces, zero account_entitlements)
    await withBootstrapTx(bootstrapPool, async (client) => {
      await client.query(
        "SELECT * FROM app_bootstrap.hard_delete_workspace($1::uuid)",
        [invited.personalWorkspaceId],
      );
    });
    await adminPool.query(
      "DELETE FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
      [invited.userId],
    );

    // Owner removes invited member -> invited now has ZERO active memberships anywhere!
    const removeRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/household/members/${invited.userId}`,
      headers: {
        origin: ORIGIN,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
      },
    });
    expect(removeRes.statusCode).toBe(200);

    // Confirm zero active memberships
    const activeMems = await adminPool.query(
      "SELECT workspace_id FROM public.memberships WHERE user_id = $1::uuid AND status = 'active'",
      [invited.userId],
    );
    expect(activeMems.rows).toHaveLength(0);

    // Invited user can STILL self-delete cleanly (200 OK)!
    const delRes = await app.inject({
      method: "DELETE",
      url: "/api/v1/account",
      headers: {
        origin: ORIGIN,
        cookie: invited.cookie,
        "x-csrf-token": invited.csrfToken,
      },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.headers["cache-control"]).toBe("no-store");
    expect(delRes.json()).toMatchObject({
      deleted: true,
      userId: invited.userId,
    });
    expect(
      (
        await adminPool.query(`SELECT id FROM auth."user" WHERE id = $1::uuid`, [
          invited.userId,
        ])
      ).rows,
    ).toHaveLength(0);
  });

  it("10. I4: durable pending_storage_deletes queue persists on storage unlink failure and drains cleanly on retry", async () => {
    const user = await signUpAndGetSession("I4 Durable Storage Queue User");
    const uploadedDoc = await uploadPdfDocument({
      cookie: user.cookie,
      csrfToken: user.csrfToken,
      workspaceId: user.personalWorkspaceId,
      visibility: "private",
      filename: "i4-retry-doc.pdf",
      marker: "I4_RETRY_DOC_MARKER",
    });
    expect(await fileExists(uploadedDoc.diskPath)).toBe(true);

    const failingStorage: DocumentStorageBackend = {
      backend: documentStorage.backend,
      async writeStream(key, stream, options) {
        return await documentStorage.writeStream(key, stream, options);
      },
      async readStream(key, options) {
        return await documentStorage.readStream(key, options);
      },
      async deleteObject(_key) {
        throw new Error("Simulated transient disk/S3 EIO failure");
      },
    };

    const failNow = new Date("2027-02-01T10:00:00.000Z");
    const delResult = await deleteSelfAccount(
      { user_id: user.userId },
      {
        bootstrapDb: bootstrapPool,
        storage: failingStorage,
        auditDb: auditPool,
        auditEnabled: true,
        now: () => failNow,
      },
    );
    expect(delResult.deleted).toBe(true);
    expect(delResult.deletedDocumentObjects).toBe(0);
    // File still on disk AND pending_storage_deletes row persists with attempts >= 1!
    expect(await fileExists(uploadedDoc.diskPath)).toBe(true);

    const pendingBefore = await adminPool.query<{
      storage_key: string;
      attempts: number;
      last_error: string | null;
      next_attempt_at: Date;
    }>(
      `SELECT storage_key, attempts, last_error, next_attempt_at
       FROM public.pending_storage_deletes
       WHERE storage_key = $1::text`,
      [uploadedDoc.storageKey],
    );
    expect(pendingBefore.rows).toHaveLength(1);
    expect(pendingBefore.rows[0]!.attempts).toBeGreaterThanOrEqual(1);
    expect(pendingBefore.rows[0]!.last_error).toContain("Simulated transient");
    expect(pendingBefore.rows[0]!.next_attempt_at.getTime()).toBeGreaterThan(
      failNow.getTime(),
    );

    // Switch to working storage backend and run drain after backoff window elapses
    const drainResult = await runPendingStorageDeleteDrain({
      bootstrapDb: bootstrapPool,
      storage: documentStorage,
      now: new Date(failNow.getTime() + 120_000),
    });
    expect(drainResult.deleted).toBeGreaterThanOrEqual(1);
    expect(drainResult.failed).toBe(0);

    // File is now unlinked on disk AND queue row is cleared!
    expect(await fileExists(uploadedDoc.diskPath)).toBe(false);
    const pendingAfter = await adminPool.query(
      "SELECT id FROM public.pending_storage_deletes WHERE storage_key = $1::text",
      [uploadedDoc.storageKey],
    );
    expect(pendingAfter.rows).toHaveLength(0);
  });

  it("11. I2: racing DELETE /api/v1/operator/accounts/:userId against POST /api/v1/hooks/entitlements and workspace creation leaves zero orphaned entitlements or workspaces", async () => {
    const raced = await signUpAndGetSession("I2 Concurrency Race User");

    const delPath = `/api/v1/operator/accounts/${raced.userId}`;
    const delJws = signOperatorRequest({
      privateKey: edOperatorKey.privateKey,
      alg: "EdDSA",
      kid: "ops-gdpr-ed-1",
      method: "DELETE",
      path: delPath,
      rawBody: new Uint8Array(0),
    });

    const hookPayloads = [1, 2, 3].map((rev) => {
      const raw = JSON.stringify({
        eventId: `evt-race-${rev}-${crypto.randomUUID()}`,
        ownerUserId: raced.userId,
        grant: {
          planCode: "annual",
          status: "active",
          revision: rev,
          expiresAt: "2028-01-01T00:00:00.000Z",
        },
      });
      return {
        raw,
        jws: signOperatorRequest({
          privateKey: edOperatorKey.privateKey,
          alg: "EdDSA",
          kid: "ops-gdpr-ed-1",
          method: "POST",
          path: "/api/v1/hooks/entitlements",
          rawBody: new TextEncoder().encode(raw),
        }),
      };
    });

    const [opDelRes, ...concurrentRes] = await Promise.all([
      app.inject({
        method: "DELETE",
        url: delPath,
        headers: { authorization: `Bearer ${delJws}` },
      }),
      ...hookPayloads.map((hp) =>
        app.inject({
          method: "POST",
          url: "/api/v1/hooks/entitlements",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${hp.jws}`,
          },
          payload: hp.raw,
        }),
      ),
      app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: raced.cookie,
          "x-csrf-token": raced.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Raced Household", baseCurrency: "PLN" },
      }),
    ]);

    expect(opDelRes.statusCode).toBe(200);
    // Every concurrent request either completed cleanly BEFORE deletion or was rejected AFTER deletion (never 500)
    for (const res of concurrentRes) {
      expect(res.statusCode).toBeLessThan(500);
    }

    // Zero orphaned user, account_entitlements, account_consents, or workspaces remain!
    expect(
      (
        await adminPool.query('SELECT id FROM auth."user" WHERE id = $1::uuid', [
          raced.userId,
        ])
      ).rows,
    ).toHaveLength(0);
    expect(
      (
        await adminPool.query(
          "SELECT owner_user_id FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
          [raced.userId],
        )
      ).rows,
    ).toHaveLength(0);
    expect(
      (
        await adminPool.query(
          "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid OR billing_owner_user_id = $1::uuid",
          [raced.userId],
        )
      ).rows,
    ).toHaveLength(0);
  });

  it("12. I4 production parity: createJobRuntime({ logger }) WITHOUT options.bootstrapDb registers PENDING_STORAGE_DELETES_QUEUE on start()", async () => {
    const workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
    );
    const runtime = createJobRuntime({
      pool: workerPool,
      supervise: false,
      autoStart: false,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    await runtime.start();
    try {
      const schedRes = await adminPool.query<{ name: string }>(
        "SELECT name FROM pgboss.schedule WHERE name = $1::text",
        [PENDING_STORAGE_DELETES_QUEUE],
      );
      expect(schedRes.rows).toHaveLength(1);
    } finally {
      await runtime.stop({ graceful: false });
      await workerPool.end();
    }
  });

  it("13. Post-commit storage drain DB failure still returns deleted:true, records success audit, and leaves rows queued in pending_storage_deletes", async () => {
    const target = await signUpAndGetSession("Drain DB Fail User");
    const uploadedDoc = await uploadPdfDocument({
      cookie: target.cookie,
      csrfToken: target.csrfToken,
      workspaceId: target.personalWorkspaceId,
      visibility: "private",
      filename: "drain-db-fail.pdf",
      marker: "DRAIN_DB_FAIL_SECRET",
    });

    // Wrap bootstrapPool so the 1st connect() (the hard_delete_self_account tx) succeeds,
    // and the 2nd connect() (listDuePendingStorageDeletes during post-commit drain) throws a DB error!
    let connectCalls = 0;
    const flakyBootstrapDb = {
      connect: async () => {
        connectCalls += 1;
        if (connectCalls >= 2) {
          throw new Error("Simulated transient bootstrap DB error during drain");
        }
        return await bootstrapPool.connect();
      },
    };

    const warnLogs: unknown[] = [];
    const result = await deleteSelfAccount(
      {
        user_id: target.userId,
      },
      {
        bootstrapDb: flakyBootstrapDb,
        storage: documentStorage,
        auditDb: auditPool,
        auditEnabled: true,
        logger: {
          warn: (...args: unknown[]) => {
            warnLogs.push(args);
          },
          error: () => {},
        } as unknown as NonNullable<Parameters<typeof deleteSelfAccount>[1]>["logger"],
      },
    );

    expect(result.deleted).toBe(true);
    expect(result.userId).toBe(target.userId);
    expect(result.deletedDocumentObjects).toBe(0);
    expect(warnLogs.length).toBeGreaterThanOrEqual(1);

    // Success audit event WAS written despite post-commit drain DB error
    const auditRes = await adminPool.query<{ action: string; result: string }>(
      `SELECT action, result FROM public.audit_events
       WHERE actor_user_id = $1::uuid AND action = 'account.delete'`,
      [target.userId],
    );
    expect(auditRes.rows.some((r) => r.result === "success")).toBe(true);

    // Storage key remains durably queued in pending_storage_deletes for periodic retry
    const queuedRes = await adminPool.query<{ storage_key: string }>(
      "SELECT storage_key FROM public.pending_storage_deletes WHERE storage_key = $1::text",
      [uploadedDoc.storageKey],
    );
    expect(queuedRes.rows).toHaveLength(1);

    // Subsequent periodic drain cleans it up cleanly
    const retryDrain = await runPendingStorageDeleteDrain({
      bootstrapDb: bootstrapPool,
      storage: documentStorage,
    });
    expect(retryDrain.deleted).toBeGreaterThanOrEqual(1);
    expect(await fileExists(uploadedDoc.diskPath)).toBe(false);
  });

  it("14. C1: multi-successor account deletion never multiplies 1 slot above max_accounts (first successor inherits slot, additional successor gets read-only succession_grace excluded from usedAccounts)", async () => {
    // Isolate test accounts cleanly under max_accounts = 1
    const priorSettings = await adminPool.query<{
      registration_mode: string;
      max_accounts: number | null;
    }>(
      "SELECT registration_mode, max_accounts FROM public.operator_runtime_settings WHERE id = 1",
    );

    // Clean any leftover entitlements from earlier tests so max_accounts=1 is exact
    await adminPool.query("DELETE FROM public.account_entitlements");
    await adminPool.query(
      "UPDATE public.operator_runtime_settings SET registration_mode = 'open', max_accounts = NULL WHERE id = 1",
    );

    try {
      // Owner A holds the single occupied slot (1/1) and owns 2 households H1 and H2
      const ownerA = await signUpAndGetSession("C1 Departing Owner A");

      const createHh = async (name: string): Promise<string> => {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/workspaces",
          headers: {
            origin: ORIGIN,
            cookie: ownerA.cookie,
            "x-csrf-token": ownerA.csrfToken,
            "content-type": "application/json",
          },
          payload: { name, baseCurrency: "PLN" },
        });
        expect(res.statusCode).toBe(201);
        return (res.json() as { workspace: { id: string } }).workspace.id;
      };

      const hh1Id = await createHh("C1 Household 1");
      const hh2Id = await createHh("C1 Household 2");
      const orderedHhIds = [hh1Id, hh2Id].sort();
      const firstHhId = orderedHhIds[0]!;
      const secondHhId = orderedHhIds[1]!;

      // Create two distinct invited-only co-owners B (in firstHhId) and C (in secondHhId)
      const createInvitedCoOwner = async (name: string, wsId: string) => {
        const u = await signUpAndGetSession(name);

        const invRes = await app.inject({
          method: "POST",
          url: "/api/v1/household/invites",
          headers: {
            origin: ORIGIN,
            cookie: ownerA.cookie,
            "x-csrf-token": ownerA.csrfToken,
            "x-workspace-id": wsId,
            "content-type": "application/json",
          },
          payload: { email: u.email, role: "owner" },
        });
        expect(invRes.statusCode).toBe(201);
        const token = (invRes.json() as { token: string }).token;

        const accRes = await app.inject({
          method: "POST",
          url: "/api/v1/household/invites/accept",
          headers: {
            origin: ORIGIN,
            cookie: u.cookie,
            "x-csrf-token": u.csrfToken,
            "content-type": "application/json",
          },
          payload: { token },
        });
        expect(accRes.statusCode).toBe(200);

        // Strip auto-provisioned personal workspace & entitlement to represent invited-only co-owner
        await withBootstrapTx(bootstrapPool, async (client) => {
          await client.query(
            "SELECT * FROM app_bootstrap.hard_delete_workspace($1::uuid)",
            [u.personalWorkspaceId],
          );
        });
        await adminPool.query(
          "DELETE FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
          [u.userId],
        );
        return u;
      };

      const coOwnerB = await createInvitedCoOwner("C1 Co-Owner B", firstHhId);
      const coOwnerC = await createInvitedCoOwner("C1 Co-Owner C", secondHhId);

      // Now enforce max_accounts = 1 (1/1 occupied by ownerA only)
      await adminPool.query(
        "UPDATE public.operator_runtime_settings SET registration_mode = 'open', max_accounts = 1 WHERE id = 1",
      );

      // Confirm 1/1 occupied BEFORE deletion
      const statusBefore = await app.inject({
        method: "GET",
        url: "/api/v1/public/registration-status",
      });
      expect(statusBefore.statusCode).toBe(200);
      expect(statusBefore.json()).toMatchObject({
        maxAccounts: 1,
        usedAccounts: 1,
        remainingAccounts: 0,
      });

      // Owner A self-deletes -> both H1 and H2 depart and transfer billing ownership to B and C
      const delRes = await app.inject({
        method: "DELETE",
        url: "/api/v1/account",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
        },
      });
      expect(delRes.statusCode).toBe(200);

      // usedAccounts MUST stay <= maxAccounts (1 <= 1)!
      const statusAfter = await app.inject({
        method: "GET",
        url: "/api/v1/public/registration-status",
      });
      expect(statusAfter.statusCode).toBe(200);
      expect(statusAfter.json()).toMatchObject({
        maxAccounts: 1,
        usedAccounts: 1,
        remainingAccounts: 0,
      });

      // Co-owner B (first household in deterministic ID order) inherited the active trial slot
      const entB = await adminPool.query<{
        plan_code: string;
        status: string;
      }>(
        "SELECT plan_code, status FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
        [coOwnerB.userId],
      );
      expect(entB.rows).toEqual([{ plan_code: "trial", status: "active" }]);

      // Co-owner C (second household) received read-only succession_grace excluded from usedAccounts
      const entC = await adminPool.query<{
        plan_code: string;
        status: string;
        grace_until: Date | null;
      }>(
        "SELECT plan_code, status, grace_until FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
        [coOwnerC.userId],
      );
      expect(entC.rows).toHaveLength(1);
      expect(entC.rows[0]!.plan_code).toBe("succession_grace");
      expect(entC.rows[0]!.status).toBe("expired");
      expect(entC.rows[0]!.grace_until).not.toBeNull();
      expect(entC.rows[0]!.grace_until!.getTime()).toBeGreaterThan(
        Date.now() + 59 * 86_400_000,
      );

      // Co-owner C can still export their household portable ZIP archive during grace!
      const exportCRes = await app.inject({
        method: "GET",
        url: "/api/v1/export",
        headers: {
          cookie: coOwnerC.cookie,
          "x-workspace-id": secondHhId,
        },
      });
      expect(exportCRes.statusCode).toBe(200);

      // Also verify operator deletion multi-successor path (2 departed workspaces with missing billing owners)
      // Temporarily lift cap to sign up test users, then restore max_accounts = 1 with only 1 active owner D
      await adminPool.query("DELETE FROM public.account_entitlements");
      await adminPool.query(
        "UPDATE public.operator_runtime_settings SET registration_mode = 'open', max_accounts = NULL WHERE id = 1",
      );
      const ownerD = await signUpAndGetSession("C1 Operator Target D");
      const memberE = await signUpAndGetSession("C1 Promoted E");
      const memberF = await signUpAndGetSession("C1 Promoted F");
      for (const m of [memberE, memberF]) {
        await withBootstrapTx(bootstrapPool, async (client) => {
          await client.query(
            "SELECT * FROM app_bootstrap.hard_delete_workspace($1::uuid)",
            [m.personalWorkspaceId],
          );
        });
        await adminPool.query(
          "DELETE FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
          [m.userId],
        );
      }
      await adminPool.query(
        "UPDATE public.operator_runtime_settings SET registration_mode = 'open', max_accounts = 1 WHERE id = 1",
      );

      // Create 2 households with missing billing_owner_user_id where ownerD is sole active owner
      // and memberE / memberF are active members
      const ghostBillingOwner = crypto.randomUUID();
      const wsIds: string[] = [];
      for (const [label, member] of [
        ["C1 Ghost HH 1", memberE],
        ["C1 Ghost HH 2", memberF],
      ] as const) {
        const wsRow = await adminPool.query<{ id: string }>(
          `INSERT INTO public.workspaces (kind, name, base_currency, timezone, country, billing_owner_user_id)
           VALUES ('household', $1::text, 'PLN', 'Europe/Warsaw', 'PL', $2::uuid)
           RETURNING id::text AS id`,
          [label, ghostBillingOwner],
        );
        const wsId = wsRow.rows[0]!.id;
        wsIds.push(wsId);
        await adminPool.query(
          `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
           VALUES ($1::uuid, $2::uuid, 'shared'), ($1::uuid, $2::uuid, 'private'), ($1::uuid, $3::uuid, 'private')`,
          [wsId, ownerD.userId, member.userId],
        );
        await adminPool.query(
          `INSERT INTO public.memberships (workspace_id, user_id, role, status)
           VALUES ($1::uuid, $2::uuid, 'owner', 'active'), ($1::uuid, $3::uuid, 'member', 'active')`,
          [wsId, ownerD.userId, member.userId],
        );
      }

      const opDelPath = `/api/v1/operator/accounts/${ownerD.userId}`;
      const opDelJws = signOperatorRequest({
        privateKey: edOperatorKey.privateKey,
        alg: "EdDSA",
        kid: "ops-gdpr-ed-1",
        method: "DELETE",
        path: opDelPath,
        rawBody: new Uint8Array(0),
      });
      const opDelRes = await app.inject({
        method: "DELETE",
        url: opDelPath,
        headers: { authorization: `Bearer ${opDelJws}` },
      });
      expect(opDelRes.statusCode).toBe(200);

      // usedAccounts stays strictly 1 <= maxAccounts (1)
      const statusAfterOp = await app.inject({
        method: "GET",
        url: "/api/v1/public/registration-status",
      });
      expect(statusAfterOp.statusCode).toBe(200);
      expect(statusAfterOp.json()).toMatchObject({
        maxAccounts: 1,
        usedAccounts: 1,
        remainingAccounts: 0,
      });

      const promotedPlans = await adminPool.query<{
        owner_user_id: string;
        plan_code: string;
        status: string;
      }>(
        `SELECT owner_user_id::text AS owner_user_id, plan_code, status
         FROM public.account_entitlements
         WHERE owner_user_id = ANY($1::uuid[])
         ORDER BY plan_code ASC`,
        [[memberE.userId, memberF.userId]],
      );
      expect(promotedPlans.rows.map((r) => r.plan_code).sort()).toEqual([
        "succession_grace",
        "trial",
      ]);

      // Direct invocation of internal helper _assign_successor_entitlement MUST be denied to tresorium_bootstrap
      await expect(
        withBootstrapTx(bootstrapPool, async (client) => {
          await client.query(
            "SELECT app_bootstrap._assign_successor_entitlement($1::uuid, $2::uuid)",
            [memberE.userId, memberF.userId],
          );
        }),
      ).rejects.toMatchObject({ code: "42501" });

      // Identify the succession_grace successor and verify hook rejects reserved planCode
      // and rejects reactivating succession_grace without an explicit non-reserved planCode
      const graceSuccessor = promotedPlans.rows.find(
        (r) => r.plan_code === "succession_grace",
      )!;
      const hookPath = "/api/v1/hooks/entitlements";

      const reservedPlanBody = JSON.stringify({
        eventId: `evt-reserved-${crypto.randomUUID()}`,
        ownerUserId: graceSuccessor.owner_user_id,
        grant: {
          revision: "99",
          planCode: "succession_grace",
          status: "active",
        },
      });
      const reservedRes = await app.inject({
        method: "POST",
        url: hookPath,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signOperatorRequest({
            privateKey: edOperatorKey.privateKey,
            alg: "EdDSA",
            kid: "ops-gdpr-ed-1",
            method: "POST",
            path: hookPath,
            rawBody: Buffer.from(reservedPlanBody, "utf8"),
          })}`,
        },
        payload: reservedPlanBody,
      });
      expect(reservedRes.statusCode).toBe(400);

      const implicitReactivateBody = JSON.stringify({
        eventId: `evt-implicit-${crypto.randomUUID()}`,
        ownerUserId: graceSuccessor.owner_user_id,
        grant: {
          revision: "100",
          status: "active",
          expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
        },
      });
      const implicitRes = await app.inject({
        method: "POST",
        url: hookPath,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signOperatorRequest({
            privateKey: edOperatorKey.privateKey,
            alg: "EdDSA",
            kid: "ops-gdpr-ed-1",
            method: "POST",
            path: hookPath,
            rawBody: Buffer.from(implicitReactivateBody, "utf8"),
          })}`,
        },
        payload: implicitReactivateBody,
      });
      expect(implicitRes.statusCode).toBe(400);

      // Explicit conversion to a real plan_code succeeds AND immediately counts toward usedAccounts (2)
      const explicitReactivateBody = JSON.stringify({
        eventId: `evt-explicit-${crypto.randomUUID()}`,
        ownerUserId: graceSuccessor.owner_user_id,
        grant: {
          revision: "101",
          planCode: "early_access_annual",
          status: "active",
          expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(),
        },
      });
      const explicitRes = await app.inject({
        method: "POST",
        url: hookPath,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signOperatorRequest({
            privateKey: edOperatorKey.privateKey,
            alg: "EdDSA",
            kid: "ops-gdpr-ed-1",
            method: "POST",
            path: hookPath,
            rawBody: Buffer.from(explicitReactivateBody, "utf8"),
          })}`,
        },
        payload: explicitReactivateBody,
      });
      expect(explicitRes.statusCode).toBe(202);

      const statusAfterReactivate = await app.inject({
        method: "GET",
        url: "/api/v1/public/registration-status",
      });
      expect(statusAfterReactivate.statusCode).toBe(200);
      expect(statusAfterReactivate.json()).toMatchObject({
        maxAccounts: 1,
        usedAccounts: 2,
        remainingAccounts: 0,
        open: false,
      });
    } finally {
      await adminPool.query(
        `UPDATE public.operator_runtime_settings
         SET registration_mode = $1::text, max_accounts = $2::integer
         WHERE id = 1`,
        [
          priorSettings.rows[0]?.registration_mode ?? "open",
          priorSettings.rows[0]?.max_accounts ?? null,
        ],
      );
    }
  });
});
