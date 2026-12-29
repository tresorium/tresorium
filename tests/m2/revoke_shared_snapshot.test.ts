import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import {
  download,
  issueTicket,
} from "../../apps/api/src/documents/download.js";
import {
  createDiskStorageBackend,
  createS3StorageBackend,
  type DocumentStorageBackend,
  put,
} from "../../apps/api/src/documents/store.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  getJobHandler,
  registerJobHandler,
  runJobWithResult,
} from "../../apps/api/src/jobs.js";
import { buildServer } from "../../apps/api/src/server.js";
import {
  createSettlementCleanupJobHandler,
  getSharedSettlement,
  processSettlementCleanupQueue,
  SETTLEMENT_CLEANUP_JOB_KIND,
  share,
  unshare,
} from "../../apps/api/src/settlements.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  type Ctx,
  ForbiddenError,
  type Id,
  NotFoundError,
  type Scope,
  ValidationError,
} from "../../packages/core/src/types.js";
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

describe("M2-03 · Rozliczenie jednej pozycji (revoke_shared_snapshot)", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let workerPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let keyring: ReturnType<typeof createKeyring>;
  const origin = "http://localhost:3203";

  interface TestUser {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;

  let workspaceId: Id;
  let ctxA: Ctx;
  let ctxB: Ctx;
  let ctxC: Ctx;

  let scopeSharedId: Id;
  let scopeBPrivId: Id;

  let sharedAccId: Id;
  let memberPrivAccId: Id;
  let memberPrivCatId: Id;
  let memberPrivTagId: Id;

  let sharedTxId: Id;
  let tx1Id: Id;
  let tx1InitialRevision: string;
  let tx1Revision: string;
  let tx2SiblingId: Id;
  let tx3DisableModuleId: Id;

  async function signUpVerifiedUser(name: string): Promise<TestUser> {
    const email = `settle-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `SettlePass!-${crypto.randomBytes(6).toString("hex")}`;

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
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [userId],
    );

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

    return {
      userId,
      email,
      cookie: toCookieHeader(jar),
      csrfToken,
    };
  }

  function writeHeaders(user: TestUser, keySuffix: string) {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": `m203-${keySuffix}-${crypto.randomBytes(4).toString("hex")}`,
      "content-type": "application/json",
    };
  }

  function deleteHeaders(user: TestUser, keySuffix: string) {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": `m203-${keySuffix}-${crypto.randomBytes(4).toString("hex")}`,
    };
  }

  function previewHeaders(user: TestUser) {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "content-type": "application/json",
    };
  }

  function readHeaders(user: TestUser) {
    return {
      cookie: user.cookie,
      "x-workspace-id": workspaceId,
    };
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

    keyring = createKeyring({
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

    ownerA = await signUpVerifiedUser("Owner A");
    memberB = await signUpVerifiedUser("Member B");
    viewerC = await signUpVerifiedUser("Viewer C");

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Household Settlement Test",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = hh.workspace.id;
    ctxA = hh.ctx;

    const invB = await invite(ctxA, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const acceptedB = await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxB = {
      workspace_id: acceptedB.workspaceId,
      user_id: memberB.userId,
      role: acceptedB.role,
    };

    const invC = await invite(ctxA, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    const acceptedC = await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxC = {
      workspace_id: acceptedC.workspaceId,
      user_id: viewerC.userId,
      role: acceptedC.role,
    };

    const scopeRows = await adminPool.query<{
      id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    scopeSharedId = scopeRows.rows.find((r) => r.visibility === "shared")!.id;
    scopeBPrivId = scopeRows.rows.find(
      (r) => r.visibility === "private" && r.owner_user_id === memberB.userId,
    )!.id;

    // Seed shared account (opening 100000) & Member B private account (opening 500000)
    const sharedAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(ownerA, "shared-acc"),
      payload: {
        name: "Wspólne konto domowe",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(sharedAccRes.statusCode).toBe(201);
    sharedAccId = (sharedAccRes.json() as { account: { id: Id } }).account.id;

    const privAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(memberB, "priv-acc"),
      payload: {
        name: "Prywatne konto B Tajne",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "500000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(privAccRes.statusCode).toBe(201);
    memberPrivAccId = (privAccRes.json() as { account: { id: Id } }).account.id;

    const privCatRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: writeHeaders(memberB, "priv-cat"),
      payload: {
        name: "Zdrowie prywatne",
        kind: "expense",
        visibility: "private",
      },
    });
    expect(privCatRes.statusCode).toBe(201);
    memberPrivCatId = (privCatRes.json() as { category: { id: Id } }).category
      .id;

    const privTagRes = await app.inject({
      method: "POST",
      url: "/api/v1/tags",
      headers: writeHeaders(memberB, "priv-tag"),
      payload: {
        name: "prywatny-tag-sekret",
        visibility: "private",
      },
    });
    expect(privTagRes.statusCode).toBe(201);
    memberPrivTagId = (privTagRes.json() as { tag: { id: Id } }).tag.id;

    // Seed one shared transaction
    const sharedTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(ownerA, "shared-tx"),
      payload: {
        accountId: sharedAccId,
        bookedOn: "2026-03-05",
        amountMinor: "-20000",
        payee: "Czynsz",
        title: "Opłata miesięczna",
      },
    });
    expect(sharedTxRes.statusCode).toBe(201);
    sharedTxId = (sharedTxRes.json() as { transaction: { id: Id } }).transaction
      .id;

    // Seed Member B private purchase #1 (the ONE purchase to share) with private category & tag
    const tx1Res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(memberB, "priv-tx1"),
      payload: {
        accountId: memberPrivAccId,
        bookedOn: "2026-03-10",
        amountMinor: "-12500",
        payee: "Apteka Zdrowie",
        title: "Leki dla dzieci",
        categoryId: memberPrivCatId,
      },
    });
    expect(tx1Res.statusCode).toBe(201);
    const tx1Body = tx1Res.json() as {
      transaction: { id: Id; revision: string };
    };
    tx1Id = tx1Body.transaction.id;

    const tagAttachRes = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${tx1Id}/tags`,
      headers: writeHeaders(memberB, "priv-tx1-tags"),
      payload: { tagIds: [memberPrivTagId] },
    });
    expect(tagAttachRes.statusCode).toBe(200);
    tx1InitialRevision = (
      tagAttachRes.json() as { transaction: { revision: string } }
    ).transaction.revision;
    tx1Revision = tx1InitialRevision;

    // Seed Member B private sibling purchase #2 (NEVER shared)
    const tx2Res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(memberB, "priv-tx2"),
      payload: {
        accountId: memberPrivAccId,
        bookedOn: "2026-03-11",
        amountMinor: "-89000",
        payee: "Sekretny Sklep",
        title: "Prywatny zakup rodzeństwa",
      },
    });
    expect(tx2Res.statusCode).toBe(201);
    tx2SiblingId = (tx2Res.json() as { transaction: { id: Id } }).transaction
      .id;

    // Seed Member B private purchase #3 (for HTTP share + disabled-module revocation test)
    const tx3Res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(memberB, "priv-tx3"),
      payload: {
        accountId: memberPrivAccId,
        bookedOn: "2026-03-14",
        amountMinor: "-6400",
        payee: "Piekarnia Rzemieślnicza",
        title: "Pieczywo na weekend",
      },
    });
    expect(tx3Res.statusCode).toBe(201);
    tx3DisableModuleId = (tx3Res.json() as { transaction: { id: Id } })
      .transaction.id;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  });

  it("enforces minimal 4-key shared projection with zero private leakage, zero balance double-counting, manual republish, receipt rejection, role checks, and 404 on copy+link after revoke", async () => {
    // 1. Capture balances & cashflow BEFORE sharing to prove zero double-counting
    const sharedBalanceBefore = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${sharedAccId}/balance?day=2026-03-31`,
      headers: readHeaders(ownerA),
    });
    expect(sharedBalanceBefore.statusCode).toBe(200);

    const privBalanceBefore = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${memberPrivAccId}/balance?day=2026-03-31`,
      headers: readHeaders(memberB),
    });
    expect(privBalanceBefore.statusCode).toBe(200);

    const ownerCashflowBefore = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2026-03-01&to=2026-03-31",
      headers: readHeaders(ownerA),
    });
    expect(ownerCashflowBefore.statusCode).toBe(200);

    const memberCashflowBefore = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2026-03-01&to=2026-03-31",
      headers: readHeaders(memberB),
    });
    expect(memberCashflowBefore.statusCode).toBe(200);

    // 2. M2-12 receipt sharing active: requesting includeReceipt=true without sourceDocumentId is rejected (422 SOURCE_DOCUMENT_REQUIRED)
    const previewReceiptRes = await app.inject({
      method: "POST",
      url: "/api/v1/settlements/preview",
      headers: previewHeaders(memberB),
      payload: {
        transactionId: tx1Id,
        includeReceipt: true,
      },
    });
    expect(previewReceiptRes.statusCode).toBe(422);
    expect(previewReceiptRes.json().code).toBe("SOURCE_DOCUMENT_REQUIRED");

    const createReceiptRes = await app.inject({
      method: "POST",
      url: "/api/v1/settlements",
      headers: writeHeaders(memberB, "reject-receipt"),
      payload: {
        transactionId: tx1Id,
        includeReceipt: true,
      },
    });
    expect(createReceiptRes.statusCode).toBe(422);
    expect(createReceiptRes.json().code).toBe("SOURCE_DOCUMENT_REQUIRED");

    await expect(
      withScope(
        ctxB,
        async (tx) => share(tx, tx1Id, true, { keyring }),
        { pool: appPool },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ValidationError &&
        err.code === "SOURCE_DOCUMENT_REQUIRED",
    );

    // 3. Explicit preview before sharing shows exact minimal 4-key projection
    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/settlements/preview",
      headers: previewHeaders(memberB),
      payload: {
        transactionId: tx1Id,
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewPayload = previewRes.json() as {
      preview: Record<string, unknown>;
      includeReceipt: boolean;
      receiptSupported: boolean;
      alreadyShared: boolean;
      existingShareId: string | null;
    };
    expect(Object.keys(previewPayload.preview).sort()).toEqual([
      "amount",
      "day",
      "id",
      "label",
    ]);
    expect(previewPayload.preview).toEqual({
      id: null,
      day: "2026-03-10",
      amount: { minor: "-12500", currency: "PLN" },
      label: "Apteka Zdrowie — Leki dla dzieci",
    });
    expect(previewPayload.includeReceipt).toBe(false);
    expect(previewPayload.receiptSupported).toBe(true);
    expect(previewPayload.alreadyShared).toBe(false);
    expect(previewPayload.existingShareId).toBeNull();

    // 4. Cannot share a shared-scope transaction (only private purchases can be projected)
    const shareSharedTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/settlements",
      headers: writeHeaders(ownerA, "reject-shared-src"),
      payload: {
        transactionId: sharedTxId,
      },
    });
    expect(shareSharedTxRes.statusCode).toBe(422);
    expect(shareSharedTxRes.json().code).toBe("PRIVATE_TRANSACTION_REQUIRED");

    // 5. Member B shares ONE purchase via domain interface share(tx, tx1, false)
    const shareId = await withScope(
      ctxB,
      async (tx) =>
        share(tx, tx1Id, false, {
          keyring,
          auditDb: auditPool,
        }),
      { pool: appPool },
    );
    expect(shareId).toBeTruthy();
    expect(shareId).not.toBe(tx1Id);

    // Verify DB storage uses shared scope DEK (NEVER private DEK) and seals payload ciphertext
    const storedRowRes = await adminPool.query<{
      scope_id: string;
      visibility: string;
      payload_key_id: string;
      key_scope_id: string;
      key_visibility: string;
      payload_ciphertext: Buffer;
      shared_document_id: string | null;
    }>(
      `SELECT
         s.scope_id,
         s.visibility,
         s.payload_key_id,
         kv.scope_id AS key_scope_id,
         kv.visibility AS key_visibility,
         s.payload_ciphertext,
         s.shared_document_id
       FROM public.shared_settlements AS s
       JOIN public.key_versions AS kv ON kv.id = s.payload_key_id
       WHERE s.id = $1::uuid`,
      [shareId],
    );
    expect(storedRowRes.rows).toHaveLength(1);
    const stored = storedRowRes.rows[0]!;
    expect(stored.scope_id).toBe(scopeSharedId);
    expect(stored.visibility).toBe("shared");
    expect(stored.key_scope_id).toBe(scopeSharedId);
    expect(stored.key_scope_id).not.toBe(scopeBPrivId);
    expect(stored.key_visibility).toBe("shared");
    expect(stored.shared_document_id).toBeNull();
    expect(stored.payload_ciphertext.toString("utf8")).not.toContain("Apteka");
    expect(stored.payload_ciphertext.toString("utf8")).not.toContain("Leki");

    // 6. Owner A reads the shared copy: EXACT 4 keys ["amount", "day", "id", "label"]
    const ownerCopyRes = await app.inject({
      method: "GET",
      url: `/api/v1/settlements/${shareId}`,
      headers: readHeaders(ownerA),
    });
    expect(ownerCopyRes.statusCode).toBe(200);
    const sharedCopy = (
      ownerCopyRes.json() as { settlement: Record<string, unknown> }
    ).settlement;
    const keys = Object.keys(sharedCopy).sort();
    expect(keys).toEqual(["amount", "day", "id", "label"]);
    expect(sharedCopy).toEqual({
      id: shareId,
      day: "2026-03-10",
      amount: { minor: "-12500", currency: "PLN" },
      label: "Apteka Zdrowie — Leki dla dzieci",
    });

    // Direct domain getter also returns strictly those 4 keys
    const directCopy = await withScope(
      ctxA,
      async (tx) => getSharedSettlement(tx, shareId, { keyring }),
      { pool: appPool },
    );
    expect(directCopy).not.toBeNull();
    expect(Object.keys(directCopy!).sort()).toEqual([
      "amount",
      "day",
      "id",
      "label",
    ]);

    // Link endpoint is active (200) before revocation
    const ownerLinkBefore = await app.inject({
      method: "GET",
      url: `/api/v1/settlements/${shareId}/link`,
      headers: readHeaders(ownerA),
    });
    expect(ownerLinkBefore.statusCode).toBe(200);
    expect(ownerLinkBefore.json().link).toEqual({
      settlementId: shareId,
      copyUrl: `/api/v1/settlements/${shareId}`,
      hasReceipt: false,
      sharedDocumentId: null,
      attachmentUrl: null,
    });

    // Owner A list view exposes only minimal 4-key items and ZERO private links
    const ownerListRes = await app.inject({
      method: "GET",
      url: "/api/v1/settlements",
      headers: readHeaders(ownerA),
    });
    expect(ownerListRes.statusCode).toBe(200);
    const ownerListBody = ownerListRes.json() as {
      settlements: Array<Record<string, unknown>>;
      myLinks: unknown[];
    };
    expect(ownerListBody.settlements).toHaveLength(1);
    expect(Object.keys(ownerListBody.settlements[0]!).sort()).toEqual([
      "amount",
      "day",
      "id",
      "label",
    ]);
    expect(ownerListBody.myLinks).toEqual([]);

    // 7. Zero leakage scan across ALL Owner A settlement responses + RLS private mapping check
    const ownerCombinedText =
      ownerCopyRes.body + ownerLinkBefore.body + ownerListRes.body;
    expect(ownerCombinedText).not.toContain(tx1Id);
    expect(ownerCombinedText).not.toContain(tx2SiblingId);
    expect(ownerCombinedText).not.toContain(memberPrivAccId);
    expect(ownerCombinedText).not.toContain("Sekretny Sklep");
    expect(ownerCombinedText).not.toContain("Prywatny zakup rodzeństwa");
    expect(ownerCombinedText).not.toContain("Prywatne konto B Tajne");
    expect(ownerCombinedText).not.toContain("500000");
    expect(ownerCombinedText).not.toContain("392100");
    expect(ownerCombinedText).not.toContain("prywatny-tag-sekret");
    expect(ownerCombinedText).not.toContain("Zdrowie prywatne");

    // Owner A has 0 access to Member B's private source link table under RLS
    const ownerPrivateLinksCount = await withScope(
      ctxA,
      async (tx) => {
        const res = await tx.client.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM public.settlement_source_links",
        );
        return Number(res.rows[0]?.cnt ?? "0");
      },
      { pool: appPool },
    );
    expect(ownerPrivateLinksCount).toBe(0);

    // Owner A still has 0 access to Member B's sibling tx, original private tx, or private account
    const ownerProbeTx1 = await app.inject({
      method: "GET",
      url: `/api/v1/transactions/${tx1Id}`,
      headers: readHeaders(ownerA),
    });
    const ownerProbeTx2 = await app.inject({
      method: "GET",
      url: `/api/v1/transactions/${tx2SiblingId}`,
      headers: readHeaders(ownerA),
    });
    const ownerProbeAcc = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${memberPrivAccId}/balance?day=2026-03-31`,
      headers: readHeaders(ownerA),
    });
    expect(ownerProbeTx1.statusCode).toBe(404);
    expect(ownerProbeTx2.statusCode).toBe(404);
    expect(ownerProbeAcc.statusCode).toBe(404);

    // 8. Zero double-counting: balances and cashflow totals are completely unchanged
    const sharedBalanceAfter = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${sharedAccId}/balance?day=2026-03-31`,
      headers: readHeaders(ownerA),
    });
    const privBalanceAfter = await app.inject({
      method: "GET",
      url: `/api/v1/accounts/${memberPrivAccId}/balance?day=2026-03-31`,
      headers: readHeaders(memberB),
    });
    const ownerCashflowAfter = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2026-03-01&to=2026-03-31",
      headers: readHeaders(ownerA),
    });
    const memberCashflowAfter = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2026-03-01&to=2026-03-31",
      headers: readHeaders(memberB),
    });
    expect(sharedBalanceAfter.json()).toEqual(sharedBalanceBefore.json());
    expect(privBalanceAfter.json()).toEqual(privBalanceBefore.json());
    expect(ownerCashflowAfter.json()).toEqual(ownerCashflowBefore.json());
    expect(memberCashflowAfter.json()).toEqual(memberCashflowBefore.json());

    // 9. Editing the original private transaction NEVER auto-updates the shared copy
    const editTx1Res = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${tx1Id}`,
      headers: writeHeaders(memberB, "edit-tx1"),
      payload: {
        revision: tx1Revision,
        amountMinor: "-14500",
        title: "Leki i witaminy",
      },
    });
    expect(editTx1Res.statusCode).toBe(200);
    tx1Revision = (editTx1Res.json() as { transaction: { revision: string } })
      .transaction.revision;

    const ownerCopyAfterEdit = await app.inject({
      method: "GET",
      url: `/api/v1/settlements/${shareId}`,
      headers: readHeaders(ownerA),
    });
    expect(ownerCopyAfterEdit.statusCode).toBe(200);
    expect(ownerCopyAfterEdit.json().settlement).toEqual({
      id: shareId,
      day: "2026-03-10",
      amount: { minor: "-12500", currency: "PLN" },
      label: "Apteka Zdrowie — Leki dla dzieci",
    });

    // Member B sees outdated=true ONLY in their private myLinks; Owner A still sees myLinks=[]
    const memberListAfterEdit = await app.inject({
      method: "GET",
      url: "/api/v1/settlements",
      headers: readHeaders(memberB),
    });
    expect(memberListAfterEdit.statusCode).toBe(200);
    const memberLinks = memberListAfterEdit.json().myLinks as Array<{
      shareId: string;
      sourceTransactionId: string;
      outdated: boolean;
      publishedSourceRevision: string;
      currentSourceRevision: string | null;
      sourceVoided: boolean;
      sourceDeleted: boolean;
    }>;
    expect(memberLinks).toHaveLength(1);
    expect(memberLinks[0]).toMatchObject({
      shareId,
      sourceTransactionId: tx1Id,
      outdated: true,
      publishedSourceRevision: tx1InitialRevision,
      currentSourceRevision: tx1Revision,
      sourceVoided: false,
      sourceDeleted: false,
    });

    // Owner A cannot republish Member B's share (403)
    const ownerRepublishRes = await app.inject({
      method: "POST",
      url: `/api/v1/settlements/${shareId}/republish`,
      headers: writeHeaders(ownerA, "owner-republish"),
      payload: {},
    });
    expect(ownerRepublishRes.statusCode).toBe(403);

    // Republish with includeReceipt=true without sourceDocumentId (when none attached) is rejected (422 SOURCE_DOCUMENT_REQUIRED)
    const republishReceiptRes = await app.inject({
      method: "POST",
      url: `/api/v1/settlements/${shareId}/republish`,
      headers: writeHeaders(memberB, "republish-receipt"),
      payload: { includeReceipt: true },
    });
    expect(republishReceiptRes.statusCode).toBe(422);
    expect(republishReceiptRes.json().code).toBe("SOURCE_DOCUMENT_REQUIRED");

    // Member B explicitly republishes -> shared copy updates and outdated becomes false
    const republishRes = await app.inject({
      method: "POST",
      url: `/api/v1/settlements/${shareId}/republish`,
      headers: writeHeaders(memberB, "member-republish"),
      payload: {},
    });
    expect(republishRes.statusCode).toBe(200);
    expect(republishRes.json().settlement).toEqual({
      id: shareId,
      day: "2026-03-10",
      amount: { minor: "-14500", currency: "PLN" },
      label: "Apteka Zdrowie — Leki i witaminy",
    });

    const ownerCopyAfterRepublish = await app.inject({
      method: "GET",
      url: `/api/v1/settlements/${shareId}`,
      headers: readHeaders(ownerA),
    });
    expect(ownerCopyAfterRepublish.statusCode).toBe(200);
    expect(ownerCopyAfterRepublish.json().settlement.amount).toEqual({
      minor: "-14500",
      currency: "PLN",
    });

    const memberListAfterRepublish = await app.inject({
      method: "GET",
      url: "/api/v1/settlements",
      headers: readHeaders(memberB),
    });
    expect(memberListAfterRepublish.json().myLinks[0].outdated).toBe(false);

    // 10. Viewer C can read minimal 4-key shared copy, CANNOT share/republish/unshare (403)
    const viewerCopyRes = await app.inject({
      method: "GET",
      url: `/api/v1/settlements/${shareId}`,
      headers: readHeaders(viewerC),
    });
    expect(viewerCopyRes.statusCode).toBe(200);
    expect(Object.keys(viewerCopyRes.json().settlement).sort()).toEqual([
      "amount",
      "day",
      "id",
      "label",
    ]);

    const viewerPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/settlements/preview",
      headers: previewHeaders(viewerC),
      payload: { transactionId: tx1Id },
    });
    expect(viewerPreviewRes.statusCode).toBe(403);

    const viewerShareRes = await app.inject({
      method: "POST",
      url: "/api/v1/settlements",
      headers: writeHeaders(viewerC, "viewer-share"),
      payload: { transactionId: tx1Id },
    });
    expect(viewerShareRes.statusCode).toBe(403);

    const viewerUnshareRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/settlements/${shareId}`,
      headers: deleteHeaders(viewerC, "viewer-unshare"),
    });
    expect(viewerUnshareRes.statusCode).toBe(403);

    await expect(
      withScope(
        ctxC,
        async (tx) => unshare(tx, shareId),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Owner A CANNOT unshare Member B's share (403 both via HTTP and direct unshare)
    const ownerUnshareRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/settlements/${shareId}`,
      headers: deleteHeaders(ownerA, "owner-unshare"),
    });
    expect(ownerUnshareRes.statusCode).toBe(403);

    await expect(
      withScope(
        ctxA,
        async (tx) => unshare(tx, shareId),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // 11. Member B revokes share via DELETE /api/v1/settlements/:id -> BOTH link & copy return 404!
    const revokeRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/settlements/${shareId}`,
      headers: deleteHeaders(memberB, "member-unshare"),
    });
    expect(revokeRes.statusCode).toBe(204);

    const link = await app.inject({
      method: "GET",
      url: `/api/v1/settlements/${shareId}/link`,
      headers: readHeaders(ownerA),
    });
    const copy = await app.inject({
      method: "GET",
      url: `/api/v1/settlements/${shareId}`,
      headers: readHeaders(ownerA),
    });
    expect([link.statusCode, copy.statusCode]).toEqual([404, 404]);

    // Member B also sees 404 on link & copy and 0 remaining source links
    const memberLinkAfter = await app.inject({
      method: "GET",
      url: `/api/v1/settlements/${shareId}/link`,
      headers: readHeaders(memberB),
    });
    const memberCopyAfter = await app.inject({
      method: "GET",
      url: `/api/v1/settlements/${shareId}`,
      headers: readHeaders(memberB),
    });
    expect([memberLinkAfter.statusCode, memberCopyAfter.statusCode]).toEqual([
      404, 404,
    ]);

    // Verify cleanup queue row was persisted and source link was removed
    const cleanupRes = await adminPool.query<{
      shared_settlement_id: string;
      shared_document_id: string | null;
      status: string;
      revoked_by_user_id: string;
      share_link_token_hash: string;
    }>(
      `SELECT shared_settlement_id, shared_document_id, status, revoked_by_user_id, share_link_token_hash
       FROM public.settlement_cleanup_queue
       WHERE shared_settlement_id = $1::uuid`,
      [shareId],
    );
    expect(cleanupRes.rows).toHaveLength(1);
    expect(cleanupRes.rows[0]).toMatchObject({
      shared_settlement_id: shareId,
      shared_document_id: null,
      status: "pending",
      revoked_by_user_id: memberB.userId,
    });
    expect(cleanupRes.rows[0]!.share_link_token_hash).toMatch(/^[0-9a-f]{64}$/);

    const remainingLinksRes = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.settlement_source_links
       WHERE shared_settlement_id = $1::uuid`,
      [shareId],
    );
    expect(Number(remainingLinksRes.rows[0]?.cnt ?? "0")).toBe(0);

    // Verify minimal tamper-evident audit recorded share, republish, and revoke with ZERO private data
    const auditRows = await adminPool.query<{
      actor_user_id: string;
      action: string;
      result: string;
      scope_id: string | null;
      scope_visibility: string | null;
    }>(
      `SELECT actor_user_id, action, result, scope_id, scope_visibility
       FROM public.audit_events
       WHERE actor_user_id = $1::uuid
         AND action = ANY($2::text[])
       ORDER BY seq ASC`,
      [
        memberB.userId,
        [
          AUDIT_ACTIONS.SETTLEMENT_SHARE,
          AUDIT_ACTIONS.SETTLEMENT_REPUBLISH,
          AUDIT_ACTIONS.SETTLEMENT_REVOKE,
        ],
      ],
    );
    expect(auditRows.rows.map((r) => r.action)).toEqual([
      AUDIT_ACTIONS.SETTLEMENT_SHARE,
      AUDIT_ACTIONS.SETTLEMENT_REPUBLISH,
      AUDIT_ACTIONS.SETTLEMENT_REVOKE,
    ]);
    for (const row of auditRows.rows) {
      expect(row.result).toBe("success");
      expect(row.scope_id).toBe(scopeSharedId);
      expect(row.scope_id).not.toBe(scopeBPrivId);
      expect(row.scope_visibility).toBe("shared");
    }
    const chainCheck = await verifyAuditChain({ db: auditPool, keyring });
    expect(chainCheck.ok).toBe(true);
  });

  it("gates sharing behind household module while keeping read and revocation always available after household module is disabled", async () => {
    // 1. Share tx3 via HTTP POST /api/v1/settlements while household module is enabled
    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/settlements",
      headers: writeHeaders(memberB, "share-tx3"),
      payload: {
        transactionId: tx3DisableModuleId,
        includeReceipt: false,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json() as {
      settlement: Record<string, unknown>;
      link: { settlementId: string; copyUrl: string; hasReceipt: boolean };
    };
    const share3Id = String(created.settlement.id);
    expect(share3Id).not.toBe(tx3DisableModuleId);
    expect(Object.keys(created.settlement).sort()).toEqual([
      "amount",
      "day",
      "id",
      "label",
    ]);
    expect(created.link.hasReceipt).toBe(false);

    // 2. Owner disables household module
    const disableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(ownerA, "disable-household"),
      payload: { enabledModules: [] },
    });
    expect(disableRes.statusCode).toBe(200);

    try {
      // Preview, create, and republish are gated behind household module -> 403 MODULE_DISABLED
      const gatedPreview = await app.inject({
        method: "POST",
        url: "/api/v1/settlements/preview",
        headers: previewHeaders(memberB),
        payload: { transactionId: tx2SiblingId },
      });
      expect(gatedPreview.statusCode).toBe(403);
      expect(gatedPreview.json().code).toBe("MODULE_DISABLED");

      const gatedCreate = await app.inject({
        method: "POST",
        url: "/api/v1/settlements",
        headers: writeHeaders(memberB, "gated-create"),
        payload: { transactionId: tx2SiblingId },
      });
      expect(gatedCreate.statusCode).toBe(403);
      expect(gatedCreate.json().code).toBe("MODULE_DISABLED");

      const gatedRepublish = await app.inject({
        method: "POST",
        url: `/api/v1/settlements/${share3Id}/republish`,
        headers: writeHeaders(memberB, "gated-republish"),
        payload: {},
      });
      expect(gatedRepublish.statusCode).toBe(403);
      expect(gatedRepublish.json().code).toBe("MODULE_DISABLED");

      // Reading existing shares & links stays available
      const listWhileDisabled = await app.inject({
        method: "GET",
        url: "/api/v1/settlements",
        headers: readHeaders(memberB),
      });
      expect(listWhileDisabled.statusCode).toBe(200);
      expect(listWhileDisabled.json().settlements).toHaveLength(1);

      const copyWhileDisabled = await app.inject({
        method: "GET",
        url: `/api/v1/settlements/${share3Id}`,
        headers: readHeaders(ownerA),
      });
      const linkWhileDisabled = await app.inject({
        method: "GET",
        url: `/api/v1/settlements/${share3Id}/link`,
        headers: readHeaders(ownerA),
      });
      expect([copyWhileDisabled.statusCode, linkWhileDisabled.statusCode]).toEqual([
        200, 200,
      ]);

      // Revoking a previously shared item ALWAYS works even when household module is disabled!
      const revokeWhileDisabled = await app.inject({
        method: "DELETE",
        url: `/api/v1/settlements/${share3Id}`,
        headers: deleteHeaders(memberB, "revoke-while-disabled"),
      });
      expect(revokeWhileDisabled.statusCode).toBe(204);

      const linkAfter = await app.inject({
        method: "GET",
        url: `/api/v1/settlements/${share3Id}/link`,
        headers: readHeaders(ownerA),
      });
      const copyAfter = await app.inject({
        method: "GET",
        url: `/api/v1/settlements/${share3Id}`,
        headers: readHeaders(ownerA),
      });
      expect([linkAfter.statusCode, copyAfter.statusCode]).toEqual([404, 404]);
    } finally {
      // Restore household module
      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: writeHeaders(ownerA, "restore-household"),
        payload: { enabledModules: ["household"] },
      });
    }
  });

  it("preserves custom redacted shared labels across preview and republish without leaking raw private payee/title", async () => {
    const sensitiveTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(memberB, "sensitive-tx"),
      payload: {
        accountId: memberPrivAccId,
        bookedOn: "2026-03-18",
        amountMinor: "-25000",
        payee: "Klinika Psychiatrii Prywatna",
        title: "Poufna konsultacja #991",
      },
    });
    expect(sensitiveTxRes.statusCode).toBe(201);
    const sensitiveTx = (
      sensitiveTxRes.json() as { transaction: { id: Id; revision: string } }
    ).transaction;

    const redactedLabel = "Wspólne zdrowie (zredagowane)";
    const shareRes = await app.inject({
      method: "POST",
      url: "/api/v1/settlements",
      headers: writeHeaders(memberB, "share-redacted"),
      payload: {
        transactionId: sensitiveTx.id,
        includeReceipt: false,
        label: redactedLabel,
      },
    });
    expect(shareRes.statusCode).toBe(201);
    const shareId = String(shareRes.json().settlement.id);
    expect(shareRes.json().settlement.label).toBe(redactedLabel);

    // Update private transaction amount (or tags/category) while keeping sensitive private payee/title
    const editRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${sensitiveTx.id}`,
      headers: writeHeaders(memberB, "edit-sensitive-tx"),
      payload: {
        revision: sensitiveTx.revision,
        amountMinor: "-27500",
      },
    });
    expect(editRes.statusCode).toBe(200);

    // Previewing for republish without explicit label MUST preserve the redacted label
    const previewAfterEdit = await app.inject({
      method: "POST",
      url: "/api/v1/settlements/preview",
      headers: previewHeaders(memberB),
      payload: {
        transactionId: sensitiveTx.id,
        includeReceipt: false,
      },
    });
    expect(previewAfterEdit.statusCode).toBe(200);
    expect(previewAfterEdit.json().preview).toEqual({
      id: null,
      day: "2026-03-18",
      amount: { minor: "-27500", currency: "PLN" },
      label: redactedLabel,
    });

    // Re-publishing with omitted label MUST update amount while preserving the redacted label
    const republishOmittedLabel = await app.inject({
      method: "POST",
      url: `/api/v1/settlements/${shareId}/republish`,
      headers: writeHeaders(memberB, "republish-keep-redacted"),
      payload: {
        includeReceipt: false,
      },
    });
    expect(republishOmittedLabel.statusCode).toBe(200);
    expect(republishOmittedLabel.json().settlement).toEqual({
      id: shareId,
      day: "2026-03-18",
      amount: { minor: "-27500", currency: "PLN" },
      label: redactedLabel,
    });

    // Verify Owner A sees updated amount and ZERO trace of raw private payee/title
    const ownerRead = await app.inject({
      method: "GET",
      url: `/api/v1/settlements/${shareId}`,
      headers: readHeaders(ownerA),
    });
    expect(ownerRead.statusCode).toBe(200);
    expect(ownerRead.json().settlement.label).toBe(redactedLabel);
    expect(ownerRead.body).not.toContain("Klinika");
    expect(ownerRead.body).not.toContain("Psychiatrii");
    expect(ownerRead.body).not.toContain("Poufna");

    // Explicit new label on republish updates cleanly and stays pinned
    const updatedRedactedLabel = "Wspólne zdrowie — korekta";
    const republishExplicitLabel = await app.inject({
      method: "POST",
      url: `/api/v1/settlements/${shareId}/republish`,
      headers: writeHeaders(memberB, "republish-explicit-label"),
      payload: {
        includeReceipt: false,
        label: updatedRedactedLabel,
      },
    });
    expect(republishExplicitLabel.statusCode).toBe(200);
    expect(republishExplicitLabel.json().settlement.label).toBe(
      updatedRedactedLabel,
    );

    // Clean up
    const cleanupDel = await app.inject({
      method: "DELETE",
      url: `/api/v1/settlements/${shareId}`,
      headers: deleteHeaders(memberB, "cleanup-redacted"),
    });
    expect(cleanupDel.statusCode).toBe(204);
  });

  it("emits settlement audit events strictly post-commit so rolled-back transactions never write false success entries", async () => {
    const countAuditEvents = async (action: string): Promise<number> => {
      const res = await adminPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM public.audit_events
         WHERE actor_user_id = $1::uuid
           AND action = $2::text`,
        [memberB.userId, action],
      );
      return Number(res.rows[0]?.cnt ?? "0");
    };

    const shareAuditBefore = await countAuditEvents(
      AUDIT_ACTIONS.SETTLEMENT_SHARE,
    );
    const revokeAuditBefore = await countAuditEvents(
      AUDIT_ACTIONS.SETTLEMENT_REVOKE,
    );

    // 1. Roll back a transaction AFTER share() succeeds inside tx -> ZERO new share audit rows!
    await expect(
      withScope(
        ctxB,
        async (tx) => {
          await share(tx, tx2SiblingId, false, {
            keyring,
            auditDb: auditPool,
          });
          throw new Error("SIMULATED_ROLLBACK_AFTER_SHARE");
        },
        { pool: appPool },
      ),
    ).rejects.toThrow("SIMULATED_ROLLBACK_AFTER_SHARE");

    expect(await countAuditEvents(AUDIT_ACTIONS.SETTLEMENT_SHARE)).toBe(
      shareAuditBefore,
    );
    const abortedLinks = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.settlement_source_links
       WHERE source_transaction_id = $1::uuid`,
      [tx2SiblingId],
    );
    expect(Number(abortedLinks.rows[0]?.cnt ?? "0")).toBe(0);

    // 2. Commit a real share, then roll back a transaction AFTER unshare() succeeds -> ZERO new revoke audit rows!
    const committedShareId = await withScope(
      ctxB,
      async (tx) =>
        share(tx, tx2SiblingId, false, {
          keyring,
          auditDb: auditPool,
        }),
      { pool: appPool },
    );
    expect(await countAuditEvents(AUDIT_ACTIONS.SETTLEMENT_SHARE)).toBe(
      shareAuditBefore + 1,
    );

    await expect(
      withScope(
        ctxB,
        async (tx) => {
          await unshare(tx, committedShareId, { auditDb: auditPool });
          throw new Error("SIMULATED_ROLLBACK_AFTER_UNSHARE");
        },
        { pool: appPool },
      ),
    ).rejects.toThrow("SIMULATED_ROLLBACK_AFTER_UNSHARE");

    expect(await countAuditEvents(AUDIT_ACTIONS.SETTLEMENT_REVOKE)).toBe(
      revokeAuditBefore,
    );

    // Committed share still exists because unshare rolled back; now revoke cleanly
    await withScope(
      ctxB,
      async (tx) => unshare(tx, committedShareId, { auditDb: auditPool }),
      { pool: appPool },
    );
    expect(await countAuditEvents(AUDIT_ACTIONS.SETTLEMENT_REVOKE)).toBe(
      revokeAuditBefore + 1,
    );

    const chainCheck = await verifyAuditChain({ db: auditPool, keyring });
    expect(chainCheck.ok).toBe(true);
  });

  it("enqueues settlements.cleanup durable job on unshare() and drains settlement_cleanup_queue via M2-04 worker even when household module is disabled", async () => {
    const shareId = await withScope(
      ctxB,
      async (tx) =>
        share(tx, tx2SiblingId, false, {
          keyring,
          auditDb: auditPool,
          label: "Worker cleanup drain check",
        }),
      { pool: appPool },
    );

    // Disable household module before revoking to prove cleanup still runs with moduleKey: null
    const prevModulesRes = await adminPool.query<{ enabled_modules: unknown }>(
      `SELECT enabled_modules FROM public.workspaces WHERE id = $1::uuid`,
      [workspaceId],
    );
    const prevModulesJson = JSON.stringify(
      prevModulesRes.rows[0]?.enabled_modules ?? ["household"],
    );
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '[]'::jsonb
       WHERE id = $1::uuid`,
      [workspaceId],
    );

    try {
      await withScope(
        ctxB,
        async (tx) => unshare(tx, shareId, { auditDb: auditPool }),
        { pool: appPool },
      );

      const queueRow = (
        await adminPool.query<{ id: string; status: string }>(
          `SELECT id, status
           FROM public.settlement_cleanup_queue
           WHERE shared_settlement_id = $1::uuid`,
          [shareId],
        )
      ).rows[0]!;
      expect(queueRow).toBeDefined();
      expect(queueRow.status).toBe("pending");

      const outboxRow = (
        await adminPool.query<{
          id: string;
          kind: string;
          module_key: string | null;
          status: string;
        }>(
          `SELECT id, kind, module_key, status
           FROM public.job_outbox
           WHERE kind = $1::text AND resource_id = $2::uuid`,
          [SETTLEMENT_CLEANUP_JOB_KIND, queueRow.id],
        )
      ).rows[0]!;
      expect(outboxRow).toBeDefined();
      expect(outboxRow.kind).toBe(SETTLEMENT_CLEANUP_JOB_KIND);
      expect(outboxRow.module_key).toBeNull();
      expect(outboxRow.status).toBe("pending");

      const runRes = await runJobWithResult(outboxRow.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(runRes.outcome).toBe("completed");
      expect(runRes.effectApplied).toBe(true);

      const drainedRow = (
        await adminPool.query<{
          status: string;
          last_error: string | null;
          processed_at: Date | null;
        }>(
          `SELECT status, last_error, processed_at
           FROM public.settlement_cleanup_queue
           WHERE id = $1::uuid`,
          [queueRow.id],
        )
      ).rows[0]!;
      expect(drainedRow.status).toBe("completed");
      expect(drainedRow.last_error).toBeNull();
      expect(drainedRow.processed_at).not.toBeNull();
    } finally {
      await adminPool.query(
        `UPDATE public.workspaces
         SET enabled_modules = $2::jsonb
         WHERE id = $1::uuid`,
        [workspaceId, prevModulesJson],
      );
    }
  });

  describe.each(["disk", "s3"] as const)(
    "M2-12 shared settlement receipt attachment & pre-send revocation (%s backend)",
    (backendKind) => {
      let tempRoot: string;
      let diskDir: string;
      let bufferDir: string;
      let storage: DocumentStorageBackend;
      let s3Server: http.Server | null = null;
      const s3Objects = new Map<string, Buffer>();
      let receiptApp: Awaited<ReturnType<typeof buildServer>>;
      let beforeSendHook: ((docId: Id) => Promise<void> | void) | null = null;
      let scopeBPrivObj: Scope;

      function createReceiptPdf(label: string): Buffer {
        const pad = crypto.randomBytes(2048).toString("hex");
        return Buffer.from(
          [
            "%PDF-1.4",
            `% ${label}`,
            "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
            "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
            `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Note (${pad}) >> endobj`,
            "xref",
            "0 4",
            "0000000000 65535 f ",
            "trailer << /Size 4 /Root 1 0 R >>",
            "startxref",
            "170",
            "%%EOF",
            "",
          ].join("\n"),
          "utf8",
        );
      }

      async function storedObjectExists(storageKey: string): Promise<boolean> {
        if (backendKind === "disk") {
          try {
            await fs.stat(path.join(diskDir, storageKey));
            return true;
          } catch {
            return false;
          }
        }
        return s3Objects.has(storageKey);
      }

      beforeAll(async () => {
        tempRoot = await fs.mkdtemp(
          path.join(os.tmpdir(), `tresorium-settle-rcpt-${backendKind}-`),
        );
        bufferDir = path.join(tempRoot, "buf");
        await fs.mkdir(bufferDir, { recursive: true, mode: 0o700 });

        if (backendKind === "disk") {
          diskDir = path.join(tempRoot, "disk");
          storage = createDiskStorageBackend(diskDir);
        } else {
          const bucket = "tresorium-settle-bucket";
          s3Server = http.createServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            const pathname = url.pathname.replace(/^\/+/, "");
            const slashIdx = pathname.indexOf("/");
            const reqBucket = slashIdx === -1 ? pathname : pathname.slice(0, slashIdx);
            const key =
              slashIdx === -1 ? "" : decodeURIComponent(pathname.slice(slashIdx + 1));
            if (reqBucket !== bucket) {
              res.writeHead(404);
              res.end();
              return;
            }
            if (req.method === "PUT") {
              const chunks: Buffer[] = [];
              req.on("data", (c: Buffer) => chunks.push(c));
              req.on("end", () => {
                const body = Buffer.concat(chunks);
                s3Objects.set(key, body);
                res.writeHead(200, {
                  etag: `"${crypto.createHash("md5").update(body).digest("hex")}"`,
                });
                res.end();
              });
              return;
            }
            if (req.method === "GET") {
              const obj = s3Objects.get(key);
              if (!obj) {
                res.writeHead(404, { "content-type": "application/xml" });
                res.end(
                  "<Error><Code>NoSuchKey</Code><Message>Not found</Message></Error>",
                );
                return;
              }
              res.writeHead(200, {
                "content-type": "application/octet-stream",
                "content-length": String(obj.byteLength),
              });
              res.end(obj);
              return;
            }
            if (req.method === "DELETE") {
              s3Objects.delete(key);
              res.writeHead(204);
              res.end();
              return;
            }
            res.writeHead(405);
            res.end();
          });
          await new Promise<void>((resolve) =>
            s3Server!.listen(0, "127.0.0.1", () => resolve()),
          );
          const addr = s3Server.address();
          if (!addr || typeof addr === "string") {
            throw new Error("Failed to bind settlement S3 mock server");
          }
          storage = createS3StorageBackend({
            bucket,
            region: "auto",
            endpoint: `http://127.0.0.1:${addr.port}`,
            accessKeyId: "test-key",
            secretAccessKey: "test-secret",
            forcePathStyle: true,
          });
        }

        receiptApp = await buildServer({
          logger: false,
          staticDir: false,
          pool: appPool,
          verifyMigrations: false,
          rateLimit: false,
          keyring,
          documentStorage: storage,
          documentBufferDir: bufferDir,
          documentOnBeforeSend: async (docId) => {
            if (beforeSendHook) await beforeSendHook(docId);
          },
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

        scopeBPrivObj = {
          workspace_id: workspaceId,
          scope_id: scopeBPrivId,
          owner_user_id: memberB.userId,
          visibility: "private",
        };

        await adminPool.query(
          `UPDATE public.workspaces
           SET enabled_modules = '["household","receipts_invoices"]'::jsonb
           WHERE id = $1::uuid`,
          [workspaceId],
        );
      });

      afterAll(async () => {
        await adminPool.query(
          `UPDATE public.workspaces
           SET enabled_modules = '["household"]'::jsonb
           WHERE id = $1::uuid`,
          [workspaceId],
        );
        await receiptApp?.close();
        await storage?.close?.();
        if (s3Server) {
          await new Promise<void>((resolve) => s3Server!.close(() => resolve()));
        }
        if (tempRoot) {
          await fs
            .rm(tempRoot, { recursive: true, force: true })
            .catch(() => undefined);
        }
      });

      it("copies ONLY the selected receipt under shared DEK, invalidates already-issued & in-flight tickets on revoke with 0 bytes sent, deletes shared copy object, and keeps private original intact", async () => {
        const receipt1Pdf = createReceiptPdf(`receipt-1-${backendKind}`);
        const receipt1Sha = crypto
          .createHash("sha256")
          .update(receipt1Pdf)
          .digest("hex");
        const siblingPdf = createReceiptPdf(`receipt-sibling-${backendKind}`);

        // Member B stores TWO private receipts
        const receipt1Id = await withScope(
          ctxB,
          (tx) =>
            put(tx, scopeBPrivObj, Readable.from(receipt1Pdf), {
              storage,
              keyring,
              declaredFilename: "apteka-paragon.pdf",
              declaredMime: "application/pdf",
              originalFilename: "apteka-tajny-paragon.pdf",
            }),
          { pool: appPool },
        );
        const siblingReceiptId = await withScope(
          ctxB,
          (tx) =>
            put(tx, scopeBPrivObj, Readable.from(siblingPdf), {
              storage,
              keyring,
              declaredFilename: "sibling-secret.pdf",
              declaredMime: "application/pdf",
            }),
          { pool: appPool },
        );

        // Create a dedicated private transaction to share with receipt1
        const txRes = await receiptApp.inject({
          method: "POST",
          url: "/api/v1/transactions",
          headers: writeHeaders(memberB, `rcpt-tx-${backendKind}`),
          payload: {
            accountId: memberPrivAccId,
            bookedOn: "2026-04-02",
            amountMinor: "-9800",
            payee: "Apteka Centrum",
            title: "Zakup z paragonem",
          },
        });
        expect(txRes.statusCode).toBe(201);
        const txId = (txRes.json() as { transaction: { id: Id } }).transaction.id;

        // Share transaction WITH ONLY receipt1
        const shareRes = await receiptApp.inject({
          method: "POST",
          url: "/api/v1/settlements",
          headers: writeHeaders(memberB, `rcpt-share-${backendKind}`),
          payload: {
            transactionId: txId,
            includeReceipt: true,
            sourceDocumentId: receipt1Id,
          },
        });
        expect(shareRes.statusCode).toBe(201);
        const created = shareRes.json() as {
          settlement: Record<string, unknown>;
          link: {
            settlementId: Id;
            copyUrl: string;
            hasReceipt: boolean;
            sharedDocumentId: Id | null;
            attachmentUrl: string | null;
          };
        };
        const settlementId = String(created.settlement.id);
        expect(Object.keys(created.settlement).sort()).toEqual([
          "amount",
          "day",
          "id",
          "label",
        ]);
        expect(created.link.hasReceipt).toBe(true);
        expect(created.link.sharedDocumentId).toBeTruthy();
        const sharedDocId = created.link.sharedDocumentId!;
        expect(sharedDocId).not.toBe(receipt1Id);
        expect(sharedDocId).not.toBe(siblingReceiptId);
        expect(created.link.attachmentUrl).toBe(
          `/api/v1/documents/${sharedDocId}/download`,
        );

        // Verify shared copy uses workspace shared scope & shared DEK + distinct storage_key
        const docMetaRes = await adminPool.query<{
          id: string;
          scope_id: string;
          visibility: string;
          storage_key: string;
          original_filename: string | null;
          source_document_id: string | null;
          source_settlement_id: string | null;
        }>(
          `SELECT id, scope_id, visibility, storage_key, original_filename,
                  source_document_id, source_settlement_id
           FROM public.documents
           WHERE id = ANY($1::uuid[])`,
          [[receipt1Id, sharedDocId]],
        );
        const origMeta = docMetaRes.rows.find((r) => r.id === receipt1Id)!;
        const sharedMeta = docMetaRes.rows.find((r) => r.id === sharedDocId)!;
        expect(sharedMeta.scope_id).toBe(scopeSharedId);
        expect(sharedMeta.visibility).toBe("shared");
        expect(sharedMeta.storage_key).not.toBe(origMeta.storage_key);
        expect(sharedMeta.original_filename).toBeNull();
        expect(sharedMeta.source_document_id).toBe(receipt1Id);
        expect(sharedMeta.source_settlement_id).toBe(settlementId);

        // Owner A downloads shared copy cleanly, CANNOT see original or sibling private receipts (404)
        const ownerTicketRes = await receiptApp.inject({
          method: "POST",
          url: `/api/v1/documents/${sharedDocId}/ticket`,
          headers: {
            origin,
            cookie: ownerA.cookie,
            "x-csrf-token": ownerA.csrfToken,
            "x-workspace-id": workspaceId,
          },
        });
        expect(ownerTicketRes.statusCode).toBe(200);
        const ownerTicketBeforeRevoke = (
          ownerTicketRes.json() as { ticket: string }
        ).ticket;

        const ownerDlOk = await receiptApp.inject({
          method: "GET",
          url: `/api/v1/documents/${sharedDocId}/download`,
          headers: {
            cookie: ownerA.cookie,
            "x-workspace-id": workspaceId,
            "x-download-ticket": ownerTicketBeforeRevoke,
          },
        });
        expect(ownerDlOk.statusCode).toBe(200);
        expect(
          crypto.createHash("sha256").update(ownerDlOk.rawPayload).digest("hex"),
        ).toBe(receipt1Sha);
        expect(ownerDlOk.headers["content-security-policy"]).toBe("sandbox");

        const probeOrig = await receiptApp.inject({
          method: "POST",
          url: `/api/v1/documents/${receipt1Id}/ticket`,
          headers: {
            origin,
            cookie: ownerA.cookie,
            "x-csrf-token": ownerA.csrfToken,
            "x-workspace-id": workspaceId,
          },
        });
        const probeSibling = await receiptApp.inject({
          method: "POST",
          url: `/api/v1/documents/${siblingReceiptId}/ticket`,
          headers: {
            origin,
            cookie: ownerA.cookie,
            "x-csrf-token": ownerA.csrfToken,
            "x-workspace-id": workspaceId,
          },
        });
        expect([probeOrig.statusCode, probeSibling.statusCode]).toEqual([404, 404]);

        // Pre-send revocation: revoke settlement right between Pass 1 verify & Pass 2 send!
        let revokedMidDownload = false;
        beforeSendHook = async (docId) => {
          if (docId === sharedDocId && !revokedMidDownload) {
            revokedMidDownload = true;
            const revokeRes = await receiptApp.inject({
              method: "DELETE",
              url: `/api/v1/settlements/${settlementId}`,
              headers: deleteHeaders(memberB, `rcpt-revoke-${backendKind}`),
            });
            expect(revokeRes.statusCode).toBe(204);
          }
        };
        try {
          const raceDlRes = await receiptApp.inject({
            method: "GET",
            url: `/api/v1/documents/${sharedDocId}/download`,
            headers: {
              cookie: ownerA.cookie,
              "x-workspace-id": workspaceId,
              "x-download-ticket": ownerTicketBeforeRevoke,
            },
          });
          expect(revokedMidDownload).toBe(true);
          expect(raceDlRes.statusCode).toBe(404);
          expect(raceDlRes.headers["content-disposition"]).toBeUndefined();
        } finally {
          beforeSendHook = null;
        }

        // Subsequent download with the already-issued valid ticket ALSO returns 404 with 0 bytes sent!
        let postRevokeBytes = 0;
        await expect(
          download(ctxA, ownerTicketBeforeRevoke, {
            pool: appPool,
            keyring,
            storage,
            bufferDir,
          }).then(async (s) => {
            for await (const c of s) postRevokeBytes += Buffer.from(c).byteLength;
          }),
        ).rejects.toBeInstanceOf(NotFoundError);
        expect(postRevokeBytes).toBe(0);

        // Shared copy storage object is DELETED, cleanup queue captured shared_document_id,
        // and Member B's original private receipt remains 100% intact & downloadable!
        expect(await storedObjectExists(sharedMeta.storage_key)).toBe(false);
        expect(await storedObjectExists(origMeta.storage_key)).toBe(true);

        const cleanupRow = (
          await adminPool.query<{ shared_document_id: string | null }>(
            `SELECT shared_document_id
             FROM public.settlement_cleanup_queue
             WHERE shared_settlement_id = $1::uuid`,
            [settlementId],
          )
        ).rows[0]!;
        expect(cleanupRow.shared_document_id).toBe(sharedDocId);

        const memberOrigTicket = await issueTicket(ctxB, receipt1Id, {
          pool: appPool,
          keyring,
        });
        const origStream = await download(ctxB, memberOrigTicket, {
          pool: appPool,
          keyring,
          storage,
          bufferDir,
        });
        const origChunks: Buffer[] = [];
        for await (const c of origStream) origChunks.push(Buffer.from(c));
        expect(
          crypto
            .createHash("sha256")
            .update(Buffer.concat(origChunks))
            .digest("hex"),
        ).toBe(receipt1Sha);
      });

      it("blocks direct DELETE /documents/:sharedDocId with 409, preserves/replaces/detaches receipts across republish, guards stale shared receipts, and records cleanup queue backend mismatches", async () => {
        const doc1Pdf = createReceiptPdf(`republish-doc1-${backendKind}`);
        const doc1Sha = crypto
          .createHash("sha256")
          .update(doc1Pdf)
          .digest("hex");
        const doc2Pdf = createReceiptPdf(`republish-doc2-${backendKind}`);
        const doc2Sha = crypto
          .createHash("sha256")
          .update(doc2Pdf)
          .digest("hex");

        const doc1Id = await withScope(
          ctxB,
          (tx) =>
            put(tx, scopeBPrivObj, Readable.from(doc1Pdf), {
              storage,
              keyring,
              declaredFilename: "doc1.pdf",
              declaredMime: "application/pdf",
            }),
          { pool: appPool },
        );
        const doc2Id = await withScope(
          ctxB,
          (tx) =>
            put(tx, scopeBPrivObj, Readable.from(doc2Pdf), {
              storage,
              keyring,
              declaredFilename: "doc2.pdf",
              declaredMime: "application/pdf",
            }),
          { pool: appPool },
        );

        // Create private transaction and share with doc1 attached
        const txRes = await receiptApp.inject({
          method: "POST",
          url: "/api/v1/transactions",
          headers: writeHeaders(memberB, `rep-rcpt-tx-${backendKind}`),
          payload: {
            accountId: memberPrivAccId,
            bookedOn: "2026-04-05",
            amountMinor: "-14500",
            payee: "Sklep Domowy",
            title: "Zakupy kwartalne",
          },
        });
        expect(txRes.statusCode).toBe(201);
        const createdTx = (
          txRes.json() as { transaction: { id: Id; revision: string } }
        ).transaction;

        const shareRes = await receiptApp.inject({
          method: "POST",
          url: "/api/v1/settlements",
          headers: writeHeaders(memberB, `rep-rcpt-share-${backendKind}`),
          payload: {
            transactionId: createdTx.id,
            includeReceipt: true,
            sourceDocumentId: doc1Id,
          },
        });
        expect(shareRes.statusCode).toBe(201);
        const shareId = String(shareRes.json().settlement.id);
        const sharedDoc1Id = String(shareRes.json().link.sharedDocumentId);
        expect(shareRes.json().link.hasReceipt).toBe(true);

        // 1. Direct DELETE /api/v1/documents/:sharedDocId MUST return 409 for BOTH other member AND sharer
        const memberADirectDelete = await receiptApp.inject({
          method: "DELETE",
          url: `/api/v1/documents/${sharedDoc1Id}`,
          headers: deleteHeaders(ownerA, `direct-del-ownerA-${backendKind}`),
        });
        expect(memberADirectDelete.statusCode).toBe(409);
        expect(memberADirectDelete.json().code).toBe("SETTLEMENT_MANAGED_DOCUMENT");

        const sharerDirectDelete = await receiptApp.inject({
          method: "DELETE",
          url: `/api/v1/documents/${sharedDoc1Id}`,
          headers: deleteHeaders(memberB, `direct-del-memberB-${backendKind}`),
        });
        expect(sharerDirectDelete.statusCode).toBe(409);
        expect(sharerDirectDelete.json().code).toBe("SETTLEMENT_MANAGED_DOCUMENT");

        // Link and shared receipt copy must still be intact
        const linkAfterBlockedDel = await receiptApp.inject({
          method: "GET",
          url: `/api/v1/settlements/${shareId}/link`,
          headers: readHeaders(ownerA),
        });
        expect(linkAfterBlockedDel.statusCode).toBe(200);
        expect(linkAfterBlockedDel.json().link.sharedDocumentId).toBe(sharedDoc1Id);

        // 2. Update private tx amount and republish with `{}` (omitting includeReceipt) -> MUST preserve sharedDoc1!
        const patchTxRes = await receiptApp.inject({
          method: "PATCH",
          url: `/api/v1/transactions/${createdTx.id}`,
          headers: writeHeaders(memberB, `rep-rcpt-patch-${backendKind}`),
          payload: {
            revision: createdTx.revision,
            amountMinor: "-15900",
          },
        });
        expect(patchTxRes.statusCode).toBe(200);

        const republishEmpty = await receiptApp.inject({
          method: "POST",
          url: `/api/v1/settlements/${shareId}/republish`,
          headers: writeHeaders(memberB, `rep-empty-${backendKind}`),
          payload: {},
        });
        expect(republishEmpty.statusCode).toBe(200);
        expect(republishEmpty.json().settlement.amount.minor).toBe("-15900");

        const linkAfterEmptyRepublish = await receiptApp.inject({
          method: "GET",
          url: `/api/v1/settlements/${shareId}/link`,
          headers: readHeaders(ownerA),
        });
        expect(linkAfterEmptyRepublish.statusCode).toBe(200);
        expect(linkAfterEmptyRepublish.json().link.hasReceipt).toBe(true);
        expect(linkAfterEmptyRepublish.json().link.sharedDocumentId).toBe(
          sharedDoc1Id,
        );

        const t1 = await issueTicket(ctxA, sharedDoc1Id, {
          pool: appPool,
          keyring,
        });
        const dl1Chunks: Buffer[] = [];
        for await (const c of await download(ctxA, t1, {
          pool: appPool,
          keyring,
          storage,
          bufferDir,
        })) {
          dl1Chunks.push(Buffer.from(c));
        }
        expect(
          crypto
            .createHash("sha256")
            .update(Buffer.concat(dl1Chunks))
            .digest("hex"),
        ).toBe(doc1Sha);

        // 3. Republish with `{ includeReceipt: true, sourceDocumentId: doc2Id }` -> replaces copy & revokes old copy!
        const sharedDoc1MetaBefore = (
          await adminPool.query<{ storage_key: string }>(
            `SELECT storage_key FROM public.documents WHERE id = $1::uuid`,
            [sharedDoc1Id],
          )
        ).rows[0]!;

        const republishReplace = await receiptApp.inject({
          method: "POST",
          url: `/api/v1/settlements/${shareId}/republish`,
          headers: writeHeaders(memberB, `rep-replace-${backendKind}`),
          payload: {
            includeReceipt: true,
            sourceDocumentId: doc2Id,
          },
        });
        expect(republishReplace.statusCode).toBe(200);

        const linkAfterReplace = await receiptApp.inject({
          method: "GET",
          url: `/api/v1/settlements/${shareId}/link`,
          headers: readHeaders(ownerA),
        });
        expect(linkAfterReplace.statusCode).toBe(200);
        const sharedDoc2Id = String(linkAfterReplace.json().link.sharedDocumentId);
        expect(sharedDoc2Id).not.toBe(sharedDoc1Id);
        expect(await storedObjectExists(sharedDoc1MetaBefore.storage_key)).toBe(
          false,
        );
        await expect(
          download(ctxA, t1, { pool: appPool, keyring, storage, bufferDir }),
        ).rejects.toBeInstanceOf(NotFoundError);

        const t2 = await issueTicket(ctxA, sharedDoc2Id, {
          pool: appPool,
          keyring,
        });
        const dl2Chunks: Buffer[] = [];
        for await (const c of await download(ctxA, t2, {
          pool: appPool,
          keyring,
          storage,
          bufferDir,
        })) {
          dl2Chunks.push(Buffer.from(c));
        }
        expect(
          crypto
            .createHash("sha256")
            .update(Buffer.concat(dl2Chunks))
            .digest("hex"),
        ).toBe(doc2Sha);

        // 4. Stale shared receipt guard: if sharedDoc2 is unexpectedly no longer ready, republishing
        //    with `{}` OR `{ includeReceipt: true }` (without sourceDocumentId) fails with 409 SHARED_DOCUMENT_UNAVAILABLE!
        await adminPool.query(
          `UPDATE public.documents
           SET status = 'deleted', deleted_at = now()
           WHERE id = $1::uuid`,
          [sharedDoc2Id],
        );
        try {
          const staleOmit = await receiptApp.inject({
            method: "POST",
            url: `/api/v1/settlements/${shareId}/republish`,
            headers: writeHeaders(memberB, `rep-stale-omit-${backendKind}`),
            payload: {},
          });
          expect(staleOmit.statusCode).toBe(409);
          expect(staleOmit.json().code).toBe("SHARED_DOCUMENT_UNAVAILABLE");

          const staleKeepTrue = await receiptApp.inject({
            method: "POST",
            url: `/api/v1/settlements/${shareId}/republish`,
            headers: writeHeaders(memberB, `rep-stale-true-${backendKind}`),
            payload: { includeReceipt: true },
          });
          expect(staleKeepTrue.statusCode).toBe(409);
          expect(staleKeepTrue.json().code).toBe("SHARED_DOCUMENT_UNAVAILABLE");
        } finally {
          await adminPool.query(
            `UPDATE public.documents
             SET status = 'ready', deleted_at = NULL
             WHERE id = $1::uuid`,
            [sharedDoc2Id],
          );
        }

        // 5. Republish with `{ includeReceipt: false }` -> explicitly detaches & revokes sharedDoc2
        const sharedDoc2Meta = (
          await adminPool.query<{ storage_key: string }>(
            `SELECT storage_key FROM public.documents WHERE id = $1::uuid`,
            [sharedDoc2Id],
          )
        ).rows[0]!;

        const republishDetach = await receiptApp.inject({
          method: "POST",
          url: `/api/v1/settlements/${shareId}/republish`,
          headers: writeHeaders(memberB, `rep-detach-${backendKind}`),
          payload: { includeReceipt: false },
        });
        expect(republishDetach.statusCode).toBe(200);

        const linkAfterDetach = await receiptApp.inject({
          method: "GET",
          url: `/api/v1/settlements/${shareId}/link`,
          headers: readHeaders(ownerA),
        });
        expect(linkAfterDetach.statusCode).toBe(200);
        expect(linkAfterDetach.json().link.hasReceipt).toBe(false);
        expect(linkAfterDetach.json().link.sharedDocumentId).toBeNull();
        expect(linkAfterDetach.json().link.attachmentUrl).toBeNull();
        expect(await storedObjectExists(sharedDoc2Meta.storage_key)).toBe(false);
        await expect(
          download(ctxA, t2, { pool: appPool, keyring, storage, bufferDir }),
        ).rejects.toBeInstanceOf(NotFoundError);

        // 6. Re-attach doc1, revoke settlement via DELETE /api/v1/settlements/:id, and verify
        //    processSettlementCleanupQueue() leaves status='pending' + records error on backend mismatch
        const reattachRes = await receiptApp.inject({
          method: "POST",
          url: `/api/v1/settlements/${shareId}/republish`,
          headers: writeHeaders(memberB, `rep-reattach-${backendKind}`),
          payload: {
            includeReceipt: true,
            sourceDocumentId: doc1Id,
          },
        });
        expect(reattachRes.statusCode).toBe(200);

        const revokeRes = await receiptApp.inject({
          method: "DELETE",
          url: `/api/v1/settlements/${shareId}`,
          headers: deleteHeaders(memberB, `rep-final-revoke-${backendKind}`),
        });
        expect(revokeRes.statusCode).toBe(204);

        const mismatchedStorage: DocumentStorageBackend = {
          backend: backendKind === "disk" ? "s3" : "disk",
          writeStream: async () => {
            throw new Error("unused");
          },
          readStream: async () => {
            throw new Error("unused");
          },
          deleteObject: async () => {
            throw new Error("must not be called on backend mismatch");
          },
        };

        // Earlier receipt-less revocations (`shared_document_id IS NULL`) may complete on any backend,
        // so verify specifically that OUR receipt-backed queue row stays `pending` with a mismatch error!
        await withScope(
          ctxA,
          (tx) =>
            processSettlementCleanupQueue(tx, {
              storage: mismatchedStorage,
              limit: 50,
            }),
          { pool: workerPool },
        );

        const queueAfterMismatch = (
          await adminPool.query<{
            status: string;
            attempts: number;
            last_error: string | null;
          }>(
            `SELECT status, attempts, last_error
             FROM public.settlement_cleanup_queue
             WHERE shared_settlement_id = $1::uuid`,
            [shareId],
          )
        ).rows[0]!;
        expect(queueAfterMismatch.status).toBe("pending");
        expect(queueAfterMismatch.attempts).toBe(1);
        expect(queueAfterMismatch.last_error).toContain("backend mismatch");

        // Second pass with mismatched backend still skips completion (returns 0) and increments attempts
        const secondMismatchProcessed = await withScope(
          ctxA,
          (tx) =>
            processSettlementCleanupQueue(tx, {
              storage: mismatchedStorage,
              limit: 50,
            }),
          { pool: workerPool },
        );
        expect(secondMismatchProcessed).toBe(0);

        const queueAfterSecondMismatch = (
          await adminPool.query<{
            status: string;
            attempts: number;
            last_error: string | null;
          }>(
            `SELECT status, attempts, last_error
             FROM public.settlement_cleanup_queue
             WHERE shared_settlement_id = $1::uuid`,
            [shareId],
          )
        ).rows[0]!;
        expect(queueAfterSecondMismatch.status).toBe("pending");
        expect(queueAfterSecondMismatch.attempts).toBe(2);
        expect(queueAfterSecondMismatch.last_error).toContain("backend mismatch");

        // Matching backend processes & completes the pending queue item cleanly
        const matchedProcessed = await withScope(
          ctxA,
          (tx) =>
            processSettlementCleanupQueue(tx, {
              storage,
              limit: 50,
            }),
          { pool: workerPool },
        );
        expect(matchedProcessed).toBeGreaterThanOrEqual(1);

        const queueAfterMatch = (
          await adminPool.query<{
            status: string;
            last_error: string | null;
            processed_at: Date | null;
          }>(
            `SELECT status, last_error, processed_at
             FROM public.settlement_cleanup_queue
             WHERE shared_settlement_id = $1::uuid`,
            [shareId],
          )
        ).rows[0]!;
        expect(queueAfterMatch.status).toBe("completed");
        expect(queueAfterMatch.last_error).toBeNull();
        expect(queueAfterMatch.processed_at).not.toBeNull();
      });

      it("retries settlements.cleanup worker job with backoff when storage deletion fails transiently and completes on recovery", async () => {
        const retryPdf = createReceiptPdf(`retry-receipt-${backendKind}`);
        const docId = await withScope(
          ctxB,
          async (tx) =>
            put(tx, scopeBPrivObj, Readable.from(retryPdf), {
              keyring,
              storage,
              docType: "receipt",
              declaredFilename: `retry-receipt-${backendKind}.pdf`,
              declaredMime: "application/pdf",
            }),
          { pool: appPool },
        );

        const shareId = await withScope(
          ctxB,
          async (tx) =>
            share(tx, tx2SiblingId, true, {
              keyring,
              storage,
              bufferDir,
              sourceDocumentId: docId,
              auditDb: auditPool,
              label: `Transient retry ${backendKind}`,
            }),
          { pool: appPool },
        );

        let failDelete = true;
        let deleteAttempts = 0;
        const flakyStorage: DocumentStorageBackend = {
          backend: storage.backend,
          writeStream: (key, stream, len) =>
            storage.writeStream(key, stream, len),
          readStream: (key) => storage.readStream(key),
          deleteObject: async (key) => {
            deleteAttempts += 1;
            if (failDelete) {
              throw new Error("Simulated transient storage 503 outage");
            }
            await storage.deleteObject(key);
          },
        };

        // Revoke while storage is experiencing a transient outage so post-commit delete fails
        await withScope(
          ctxB,
          async (tx) =>
            unshare(tx, shareId, {
              auditDb: auditPool,
              storage: flakyStorage,
            }),
          { pool: appPool },
        );

        const queueRow = (
          await adminPool.query<{ id: string; status: string }>(
            `SELECT id, status
             FROM public.settlement_cleanup_queue
             WHERE shared_settlement_id = $1::uuid`,
            [shareId],
          )
        ).rows[0]!;
        expect(queueRow.status).toBe("pending");

        const outboxRow = (
          await adminPool.query<{ id: string }>(
            `SELECT id
             FROM public.job_outbox
             WHERE kind = $1::text AND resource_id = $2::uuid`,
            [SETTLEMENT_CLEANUP_JOB_KIND, queueRow.id],
          )
        ).rows[0]!;

        const prevHandler = getJobHandler(SETTLEMENT_CLEANUP_JOB_KIND);
        const unregister = registerJobHandler(
          SETTLEMENT_CLEANUP_JOB_KIND,
          createSettlementCleanupJobHandler({ storage: flakyStorage }),
        );
        try {
          // Attempt 1: storage still failing -> MUST schedule retry (NOT mark completed)
          const firstAttempt = await runJobWithResult(outboxRow.id, {
            pool: workerPool,
            bootstrapDb: bootstrapPool,
          });
          expect(firstAttempt.outcome).toBe("retry_scheduled");
          expect(firstAttempt.effectApplied).toBe(false);
          expect(deleteAttempts).toBeGreaterThanOrEqual(2);

          const queueAfterFail = (
            await adminPool.query<{
              status: string;
              attempts: number;
              last_error: string | null;
            }>(
              `SELECT status, attempts, last_error
               FROM public.settlement_cleanup_queue
               WHERE id = $1::uuid`,
              [queueRow.id],
            )
          ).rows[0]!;
          expect(queueAfterFail.status).toBe("pending");
          expect(queueAfterFail.attempts).toBe(1);
          expect(queueAfterFail.last_error).toContain("503 outage");

          // Storage recovers; make retry immediately due and run attempt 2
          failDelete = false;
          await adminPool.query(
            `UPDATE public.job_outbox
             SET available_at = now() - interval '1 second'
             WHERE id = $1::uuid`,
            [outboxRow.id],
          );

          const secondAttempt = await runJobWithResult(outboxRow.id, {
            pool: workerPool,
            bootstrapDb: bootstrapPool,
          });
          expect(secondAttempt.outcome).toBe("completed");
          expect(secondAttempt.effectApplied).toBe(true);

          const queueAfterRecovery = (
            await adminPool.query<{
              status: string;
              attempts: number;
              last_error: string | null;
              processed_at: Date | null;
            }>(
              `SELECT status, attempts, last_error, processed_at
               FROM public.settlement_cleanup_queue
               WHERE id = $1::uuid`,
              [queueRow.id],
            )
          ).rows[0]!;
          expect(queueAfterRecovery.status).toBe("completed");
          expect(queueAfterRecovery.attempts).toBe(2);
          expect(queueAfterRecovery.last_error).toBeNull();
          expect(queueAfterRecovery.processed_at).not.toBeNull();
        } finally {
          unregister();
          if (prevHandler) {
            registerJobHandler(SETTLEMENT_CLEANUP_JOB_KIND, prevHandler);
          }
        }
      });
    },
  );
});
