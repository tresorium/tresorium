import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveTargetScope } from "../../apps/api/src/accounts.js";
import { closeAuditPool } from "../../apps/api/src/audit.js";
import { closeBootstrapPool } from "../../apps/api/src/bootstrap.js";
import {
  downloadDocumentStream,
  issueTicket,
} from "../../apps/api/src/documents/download.js";
import {
  search,
  searchArchiveDetailed,
} from "../../apps/api/src/documents/search.js";
import {
  cleanupExpiredStagedDocuments,
  commitStagedDocumentInTx,
  createDiskStorageBackend,
  type DocumentStorageBackend,
  put,
} from "../../apps/api/src/documents/store.js";
import { exportAll } from "../../apps/api/src/export.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  syncTresoStagedCleanupSchedule,
  TRESO_STAGED_CLEANUP_CRON,
  TRESO_STAGED_CLEANUP_QUEUE,
} from "../../apps/api/src/jobs.js";
import { PgBoss } from "../../apps/api/node_modules/pg-boss/dist/index.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  type Ctx,
  type Id,
  NotFoundError,
  type Scope,
} from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  TextWriter,
  Uint8ArrayReader,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ALL_CANONICAL_PROPOSAL_KINDS = [
  // Wave 1 (7)
  "propose_rule",
  "propose_budget",
  "propose_goal",
  "propose_transaction",
  "propose_transaction_update",
  "propose_receipt_commit",
  "propose_refresh_free_quotes",
  // Wave 2 (12)
  "propose_account",
  "propose_account_archive",
  "propose_category",
  "propose_tag",
  "propose_subscription",
  "propose_subscription_update",
  "propose_contract",
  "propose_contract_update",
  "propose_project",
  "propose_personal_loan",
  "propose_household_settlement",
  "propose_inbox_book",
  // Wave 3 (12)
  "propose_manual_valuation",
  "propose_crypto_holding",
  "propose_metal_holding",
  "propose_bond_lot",
  "propose_portfolio_trade",
  "propose_property_asset",
  "propose_asset_cost",
  "propose_business_cost",
  "propose_budget_update",
  "propose_goal_update",
  "propose_rule_update",
  "propose_workspace_modules",
] as const;

const ALL_SOURCE_MODES = [
  "assistant_llm",
  "local_command",
  "local_quick_action",
  "chat_receipt",
  "mcp_external",
] as const;

function createMinimalPdf(label: string): Buffer {
  return Buffer.from(
    [
      "%PDF-1.4",
      `% ${label}`,
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj",
      "xref",
      "0 4",
      "0000000000 65535 f ",
      "trailer << /Size 4 /Root 1 0 R >>",
      "startxref",
      "140",
      "%%EOF",
      "",
    ].join("\n"),
    "utf8",
  );
}

function extractSetCookies(
  header: string | string[] | undefined,
): Map<string, string> {
  const jar = new Map<string, string>();
  if (!header) return jar;
  const list = Array.isArray(header) ? header : [header];
  for (const raw of list) {
    const first = raw.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return jar;
}

function toCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function collectBytes(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function unzipAllEntries(
  zipBytes: Uint8Array,
): Promise<Map<string, string>> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    const out = new Map<string, string>();
    for (const entry of entries) {
      if (entry.directory || !entry.getData) continue;
      out.set(entry.filename, await entry.getData(new TextWriter()));
    }
    return out;
  } finally {
    await reader.close();
  }
}

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function pgCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof e.code === "string") return e.code;
  if (e.cause && typeof e.cause.code === "string") return e.cause.code;
  return undefined;
}

describe("064_treso_action_proposals migration, RLS & staged document isolation", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;

  let tempRoot: string;
  let storageRoot: string;
  let storage: DocumentStorageBackend;
  let bufferDir: string;
  let app: Awaited<ReturnType<typeof buildServer>>;

  const origin = "http://localhost:3264";
  const keyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
    authKey: crypto.randomBytes(32),
  });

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
  let scopeAPriv: Scope;
  let scopeShared: Scope;
  let ownerAccountId: Id;

  async function signUpVerifiedUser(name: string): Promise<TestUser> {
    const email = `m064-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Treso064Pass!-${crypto.randomBytes(6).toString("hex")}`;
    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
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

  async function insertProposal(params: {
    ctx: Ctx;
    scope: Scope;
    proposalKind: string;
    sourceMode: string;
    payloadJson?: Record<string, unknown>;
    stagedDocumentId?: Id | null;
    status?: string;
    applyingStartedAt?: Date | null;
    createdAt?: Date;
    expiresAt?: Date;
  }): Promise<Id> {
    const id = crypto.randomUUID();
    const createdAt = params.createdAt ?? new Date();
    const expiresAt =
      params.expiresAt ?? new Date(createdAt.getTime() + 24 * 60 * 60 * 1000);
    await withScope(
      params.ctx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.ai_proposals (
             id, workspace_id, scope_id, owner_user_id, visibility,
             proposal_kind, source_mode, status, title, rationale, payload_json,
             staged_document_id, applying_started_at,
             created_by_user_id, created_at, expires_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
             $6::text, $7::text, $8::text, 'Test proposal', 'Test rationale', $9::jsonb,
             $10::uuid, $11::timestamptz,
             $12::uuid, $13::timestamptz, $14::timestamptz
           )`,
          [
            id,
            params.scope.workspace_id,
            params.scope.scope_id,
            params.scope.owner_user_id,
            params.scope.visibility,
            params.proposalKind,
            params.sourceMode,
            params.status ?? "pending",
            JSON.stringify(params.payloadJson ?? { amountMinor: "1000" }),
            params.stagedDocumentId ?? null,
            params.applyingStartedAt ? params.applyingStartedAt.toISOString() : null,
            params.ctx.user_id,
            createdAt.toISOString(),
            expiresAt.toISOString(),
          ],
        );
      },
      { pool: appPool },
    );
    return id;
  }

  async function stagePdf(params: {
    ctx: Ctx;
    scope: Scope;
    label: string;
    vendorName: string;
    stagingState?: "staged" | "committed";
    createdAt?: Date;
  }): Promise<Id> {
    const pdf = createMinimalPdf(params.label);
    return await withScope(
      params.ctx,
      (tx) =>
        put(tx, params.scope, Readable.from(pdf), {
          storage,
          keyring,
          declaredFilename: `${params.label}.pdf`,
          declaredMime: "application/pdf",
          originalFilename: `${params.label}.pdf`,
          vendorName: params.vendorName,
          capturedOn: "2026-12-20",
          currency: "PLN",
          totalMinor: "4820",
          ...(params.stagingState ? { stagingState: params.stagingState } : {}),
          ...(params.createdAt ? { createdAt: params.createdAt } : {}),
        }),
      { pool: appPool },
    );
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

    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m064-"));
    storageRoot = path.join(tempRoot, "storage");
    bufferDir = path.join(tempRoot, "buffers");
    await fs.mkdir(storageRoot, { mode: 0o700 });
    await fs.mkdir(bufferDir, { mode: 0o700 });
    storage = createDiskStorageBackend(storageRoot);

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      scopePool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      documentStorage: storage,
      documentBufferDir: bufferDir,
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

    ownerA = await signUpVerifiedUser("Owner Anna");
    memberB = await signUpVerifiedUser("Member Bartosz");
    viewerC = await signUpVerifiedUser("Viewer Celina");

    const ws = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Treso 064 Test Family",
        country: "PL",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = ws.workspace.id;
    ctxA = ws.ctx;

    const enableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `m064-mods-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: ["receipts_invoices", "household"] },
    });
    expect(enableRes.statusCode).toBe(200);

    const invB = await invite(ctxA, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accB = await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxB = { workspace_id: accB.workspaceId, user_id: memberB.userId, role: "member" };

    const invC = await invite(ctxA, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accC = await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxC = { workspace_id: accC.workspaceId, user_id: viewerC.userId, role: "viewer" };

    scopeAPriv = await withScope(
      ctxA,
      (tx) => resolveTargetScope(tx, ctxA, "private"),
      { pool: appPool },
    );
    scopeShared = await withScope(
      ctxA,
      (tx) => resolveTargetScope(tx, ctxA, "shared"),
      { pool: appPool },
    );

    ownerAccountId = await withScope(
      ctxA,
      async (tx) => {
        const res = await tx.client.query<{ id: Id }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Main PLN', 'checking', 'PLN', '2026-01-01')
           RETURNING id`,
          [scopeAPriv.workspace_id, scopeAPriv.scope_id, scopeAPriv.owner_user_id],
        );
        return res.rows[0]!.id;
      },
      { pool: appPool },
    );
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await closeAuditPool().catch(() => undefined);
    await closeBootstrapPool().catch(() => undefined);
    await db?.cleanup().catch(() => undefined);
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("accepts all registered Wave 1-3 proposal_kind and source_mode values and enforces immutability trigger on source_mode, payload_json, staged_document_id", async () => {
    expect(ALL_CANONICAL_PROPOSAL_KINDS).toHaveLength(31);

    // Every canonical proposal_kind accepted
    for (const kind of ALL_CANONICAL_PROPOSAL_KINDS) {
      const pid = await insertProposal({
        ctx: ctxA,
        scope: scopeAPriv,
        proposalKind: kind,
        sourceMode: "local_command",
      });
      expect(pid).toMatch(/^[0-9a-f-]{36}$/);
    }

    // Every source_mode accepted
    for (const sourceMode of ALL_SOURCE_MODES) {
      const pid = await insertProposal({
        ctx: ctxA,
        scope: scopeAPriv,
        proposalKind: "propose_transaction",
        sourceMode,
      });
      expect(pid).toMatch(/^[0-9a-f-]{36}$/);
    }

    // Invalid proposal_kind and source_mode rejected
    await expect(
      insertProposal({
        ctx: ctxA,
        scope: scopeAPriv,
        proposalKind: "propose_not_real",
        sourceMode: "local_command",
      }),
    ).rejects.toSatisfy((err) => pgCode(err) === "23514");

    await expect(
      insertProposal({
        ctx: ctxA,
        scope: scopeAPriv,
        proposalKind: "propose_transaction",
        sourceMode: "rogue_mode",
      }),
    ).rejects.toSatisfy((err) => pgCode(err) === "23514");

    // Stage two documents for immutability & ON DELETE SET NULL (staged_document_id) checks
    const stagedDoc1 = await stagePdf({
      ctx: ctxA,
      scope: scopeAPriv,
      label: "immut-1",
      vendorName: "ImmutVendor1",
      stagingState: "staged",
    });
    const stagedDoc2 = await stagePdf({
      ctx: ctxA,
      scope: scopeAPriv,
      label: "immut-2",
      vendorName: "ImmutVendor2",
      stagingState: "staged",
    });

    const proposalId = await insertProposal({
      ctx: ctxA,
      scope: scopeAPriv,
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      payloadJson: { vendor: "ImmutVendor1", totalMinor: "4820" },
      stagedDocumentId: stagedDoc1,
    });

    // Direct UPDATE of source_mode -> 22023
    await expect(
      withScope(
        ctxA,
        (tx) =>
          tx.client.query(
            `UPDATE public.ai_proposals SET source_mode = 'assistant_llm' WHERE id = $1::uuid`,
            [proposalId],
          ),
        { pool: appPool },
      ),
    ).rejects.toSatisfy((err) => pgCode(err) === "22023");

    // Direct UPDATE of payload_json -> 22023
    await expect(
      withScope(
        ctxA,
        (tx) =>
          tx.client.query(
            `UPDATE public.ai_proposals SET payload_json = '{}'::jsonb WHERE id = $1::uuid`,
            [proposalId],
          ),
        { pool: appPool },
      ),
    ).rejects.toSatisfy((err) => pgCode(err) === "22023");

    // Direct UPDATE of staged_document_id to another UUID -> 22023
    await expect(
      withScope(
        ctxA,
        (tx) =>
          tx.client.query(
            `UPDATE public.ai_proposals SET staged_document_id = $2::uuid WHERE id = $1::uuid`,
            [proposalId, stagedDoc2],
          ),
        { pool: appPool },
      ),
    ).rejects.toSatisfy((err) => pgCode(err) === "22023");

    // Direct UPDATE of staged_document_id to NULL -> 22023
    await expect(
      withScope(
        ctxA,
        (tx) =>
          tx.client.query(
            `UPDATE public.ai_proposals SET staged_document_id = NULL WHERE id = $1::uuid`,
            [proposalId],
          ),
        { pool: appPool },
      ),
    ).rejects.toSatisfy((err) => pgCode(err) === "22023");

    // status='applying' without applying_started_at fails CHECK
    await expect(
      withScope(
        ctxA,
        (tx) =>
          tx.client.query(
            `UPDATE public.ai_proposals SET status = 'applying' WHERE id = $1::uuid`,
            [proposalId],
          ),
        { pool: appPool },
      ),
    ).rejects.toSatisfy((err) => pgCode(err) === "23514");

    // status='applying' with applying_started_at succeeds, and transitions back to 'pending' or 'approved'
    await withScope(
      ctxA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.ai_proposals
           SET status = 'applying', applying_started_at = now()
           WHERE id = $1::uuid`,
          [proposalId],
        );
        await tx.client.query(
          `UPDATE public.ai_proposals
           SET status = 'pending', applying_started_at = NULL
           WHERE id = $1::uuid`,
          [proposalId],
        );
        await tx.client.query(
          `UPDATE public.ai_proposals
           SET status = 'applying', applying_started_at = now()
           WHERE id = $1::uuid`,
          [proposalId],
        );
        await tx.client.query(
          `UPDATE public.ai_proposals
           SET status = 'approved', applying_started_at = NULL,
               decided_by_user_id = $2::uuid, decided_at = now(),
               applied_resource_kind = 'receipt', applied_summary_json = '{"ok":true}'::jsonb
           WHERE id = $1::uuid`,
          [proposalId, ctxA.user_id],
        );
      },
      { pool: appPool },
    );

    // Hard-deleting staged document succeeds cleanly via ON DELETE SET NULL (staged_document_id)
    // and clears staged_document_id to NULL inside the RI FK cascade without triggering 22023.
    await adminPool.query(`DELETE FROM public.documents WHERE id = $1::uuid`, [
      stagedDoc1,
    ]);
    const afterDelRes = await withScope(
      ctxA,
      (tx) =>
        tx.client.query<{ staged_document_id: string | null }>(
          `SELECT staged_document_id FROM public.ai_proposals WHERE id = $1::uuid`,
          [proposalId],
        ),
      { pool: appPool },
    );
    expect(afterDelRes.rows[0]?.staged_document_id).toBeNull();

    // RLS: Member B cannot see Owner A's private proposal; Viewer C cannot insert/update
    const memberReadRes = await withScope(
      ctxB,
      (tx) =>
        tx.client.query<{ id: string }>(
          `SELECT id FROM public.ai_proposals WHERE id = $1::uuid`,
          [proposalId],
        ),
      { pool: appPool },
    );
    expect(memberReadRes.rows).toHaveLength(0);

    await expect(
      insertProposal({
        ctx: ctxC,
        scope: scopeShared,
        proposalKind: "propose_transaction",
        sourceMode: "local_command",
      }),
    ).rejects.toSatisfy((err) => pgCode(err) === "42501");

    // Clean up temporary stagedDoc2 so subsequent isolation assertions start clean
    await adminPool.query(`DELETE FROM public.documents WHERE id = $1::uuid`, [
      stagedDoc2,
    ]);
  });

  it("hides staging_state='staged' documents from listDocuments, detail, searchReceipts, and ZIP export while allowing writer-only download ticket preview", async () => {
    const privateStagedId = await stagePdf({
      ctx: ctxA,
      scope: scopeAPriv,
      label: "priv-staged",
      vendorName: "UniqueStagedPrivateVendor99",
      stagingState: "staged",
    });
    const sharedStagedId = await stagePdf({
      ctx: ctxA,
      scope: scopeShared,
      label: "shared-staged",
      vendorName: "UniqueStagedSharedVendor99",
      stagingState: "staged",
    });

    // 1. GET /api/v1/documents hides both staged documents across all views
    for (const view of ["all", "mine", "ours"]) {
      const listRes = await app.inject({
        method: "GET",
        url: `/api/v1/documents?view=${view}`,
        headers: { cookie: ownerA.cookie, "x-workspace-id": workspaceId },
      });
      expect(listRes.statusCode).toBe(200);
      const ids = (listRes.json() as { documents: Array<{ id: string }> }).documents.map(
        (d) => d.id,
      );
      expect(ids).not.toContain(privateStagedId);
      expect(ids).not.toContain(sharedStagedId);
    }

    // 2. GET /api/v1/documents/:id and GET /api/v1/documents/:id/suggestions hide staged documents (404)
    const privDetailRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${privateStagedId}`,
      headers: { cookie: ownerA.cookie, "x-workspace-id": workspaceId },
    });
    expect(privDetailRes.statusCode).toBe(404);
    const sharedDetailRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sharedStagedId}`,
      headers: { cookie: ownerA.cookie, "x-workspace-id": workspaceId },
    });
    expect(sharedDetailRes.statusCode).toBe(404);

    const privSuggestionsRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${privateStagedId}/suggestions`,
      headers: { cookie: ownerA.cookie, "x-workspace-id": workspaceId },
    });
    expect(privSuggestionsRes.statusCode).toBe(404);
    const viewerSharedSuggestionsRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sharedStagedId}/suggestions`,
      headers: { cookie: viewerC.cookie, "x-workspace-id": workspaceId },
    });
    expect(viewerSharedSuggestionsRes.statusCode).toBe(404);

    // 3. search & searchArchiveDetailed hide staged documents and facets
    const searchHits = await withScope(
      ctxA,
      (tx) => search(tx, "UniqueStagedPrivateVendor99", "all"),
      { pool: appPool },
    );
    expect(searchHits).toHaveLength(0);
    const detailed = await withScope(
      ctxA,
      (tx) => searchArchiveDetailed(tx, ctxA, { view: "all" }),
      { pool: appPool },
    );
    expect(detailed.totalCount).toBe(0);
    expect(detailed.items).toHaveLength(0);
    expect(detailed.facets.receipt).toBe(0);

    // 4. ZIP export omits both staged documents
    const exportBytes = await collectBytes(
      exportAll(ctxA, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        documentStorage: storage,
        documentBufferDir: bufferDir,
        keyring,
        view: "all",
      }),
    );
    const entries = await unzipAllEntries(exportBytes);
    const docEntryNames = [...entries.keys()].filter((name) =>
      name.startsWith("documents/"),
    );
    expect(
      docEntryNames.some(
        (n) => n.includes(privateStagedId) || n.includes(sharedStagedId),
      ),
    ).toBe(false);
    const manifest = JSON.parse(entries.get("manifest.json")!) as {
      documentsIncluded?: boolean;
    };
    expect(manifest.documentsIncluded).toBe(false);

    // 5. Writer preview ticket works for owner on private AND shared staged docs
    const privTicket = await issueTicket(ctxA, privateStagedId, {
      pool: appPool,
      keyring,
    });
    const privDownload = await downloadDocumentStream(ctxA, privTicket, {
      pool: appPool,
      keyring,
      storage,
      bufferDir,
      expectedDocumentId: privateStagedId,
    });
    const downloadedBuf = await streamToBuffer(privDownload.stream);
    await privDownload.cleanup();
    expect(downloadedBuf.toString("utf8")).toContain("priv-staged");

    const sharedWriterTicket = await issueTicket(ctxB, sharedStagedId, {
      pool: appPool,
      keyring,
    });
    expect(typeof sharedWriterTicket).toBe("string");

    // 6. Member B cannot preview Owner A's private staged doc (404)
    await expect(
      issueTicket(ctxB, privateStagedId, { pool: appPool, keyring }),
    ).rejects.toBeInstanceOf(NotFoundError);

    // 7. Viewer C cannot preview EVEN a shared staged doc (404) — both ticket & download
    await expect(
      issueTicket(ctxC, sharedStagedId, { pool: appPool, keyring }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      downloadDocumentStream(
        { ...ctxB, role: "viewer" },
        sharedWriterTicket,
        {
          pool: appPool,
          keyring,
          storage,
          bufferDir,
          expectedDocumentId: sharedStagedId,
        },
      ),
    ).rejects.toBeInstanceOf(NotFoundError);

    // 8. Commit private staged doc -> now visible in list, detail, search, and export
    await withScope(
      ctxA,
      (tx) => commitStagedDocumentInTx(tx, privateStagedId),
      { pool: appPool },
    );

    const listAfter = await app.inject({
      method: "GET",
      url: "/api/v1/documents?view=all",
      headers: { cookie: ownerA.cookie, "x-workspace-id": workspaceId },
    });
    expect(listAfter.statusCode).toBe(200);
    const idsAfter = (
      listAfter.json() as { documents: Array<{ id: string }> }
    ).documents.map((d) => d.id);
    expect(idsAfter).toContain(privateStagedId);
    expect(idsAfter).not.toContain(sharedStagedId);

    const detailAfter = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${privateStagedId}`,
      headers: { cookie: ownerA.cookie, "x-workspace-id": workspaceId },
    });
    expect(detailAfter.statusCode).toBe(200);

    const suggestionsAfter = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${privateStagedId}/suggestions`,
      headers: { cookie: ownerA.cookie, "x-workspace-id": workspaceId },
    });
    expect(suggestionsAfter.statusCode).toBe(200);

    const searchAfter = await withScope(
      ctxA,
      (tx) => search(tx, "UniqueStagedPrivateVendor99", "all"),
      { pool: appPool },
    );
    expect(searchAfter).toEqual([privateStagedId]);

    const exportAfter = await collectBytes(
      exportAll(ctxA, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        documentStorage: storage,
        documentBufferDir: bufferDir,
        keyring,
        view: "all",
      }),
    );
    const entriesAfter = await unzipAllEntries(exportAfter);
    expect(
      [...entriesAfter.keys()].some((n) => n.includes(privateStagedId)),
    ).toBe(true);
    expect(
      [...entriesAfter.keys()].some((n) => n.includes(sharedStagedId)),
    ).toBe(false);

    // Viewer C still cannot preview the still-staged shared doc
    // Clean up both test docs so sweeper test starts with a known set
    await adminPool.query(
      `DELETE FROM public.documents WHERE id = ANY($1::uuid[])`,
      [[privateStagedId, sharedStagedId]],
    );
  });

  it("sweeper deletes expired unlinked staged documents and preserves committed or linked documents", async () => {
    const now = new Date("2026-12-25T12:00:00.000Z");
    const expiredCreated = new Date(now.getTime() - 48 * 60 * 60 * 1000);
    const expiredAt = new Date(now.getTime() - 1 * 60 * 60 * 1000);
    const activeExpiresAt = new Date(now.getTime() + 12 * 60 * 60 * 1000);

    const docAExpired = await stagePdf({
      ctx: ctxA,
      scope: scopeAPriv,
      label: "sweep-a-expired",
      vendorName: "SweepA",
      stagingState: "staged",
      createdAt: expiredCreated,
    });
    const docBCommitted = await stagePdf({
      ctx: ctxA,
      scope: scopeAPriv,
      label: "sweep-b-committed",
      vendorName: "SweepB",
      stagingState: "committed",
      createdAt: expiredCreated,
    });
    const docCActive = await stagePdf({
      ctx: ctxA,
      scope: scopeAPriv,
      label: "sweep-c-active",
      vendorName: "SweepC",
      stagingState: "staged",
      createdAt: now,
    });

    await insertProposal({
      ctx: ctxA,
      scope: scopeAPriv,
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: docAExpired,
      status: "pending",
      createdAt: expiredCreated,
      expiresAt: expiredAt,
    });
    await insertProposal({
      ctx: ctxA,
      scope: scopeAPriv,
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: docCActive,
      status: "pending",
      createdAt: now,
      expiresAt: activeExpiresAt,
    });

    const result = await cleanupExpiredStagedDocuments(workerPool, {
      storage,
      now,
    });
    expect(result.deletedCount).toBe(1);

    const statusRes = await adminPool.query<{ id: string; status: string }>(
      `SELECT id, status FROM public.documents WHERE id = ANY($1::uuid[])`,
      [[docAExpired, docBCommitted, docCActive]],
    );
    const statusById = new Map(statusRes.rows.map((r) => [r.id, r.status]));
    expect(statusById.get(docAExpired)).toBe("deleted");
    expect(statusById.get(docBCommitted)).toBe("ready");
    expect(statusById.get(docCActive)).toBe("ready");

    // Clean up remaining rows before next test
    await adminPool.query(
      `DELETE FROM public.documents WHERE id = ANY($1::uuid[])`,
      [[docAExpired, docBCommitted, docCActive]],
    );
  });

  it("sweeper handles rejected, orphan >24h, orphan <24h, approved, and linked staged documents and exposes syncTresoStagedCleanupSchedule", async () => {
    const now = new Date("2026-12-25T12:00:00.000Z");
    const oldCreated = new Date(now.getTime() - 26 * 60 * 60 * 1000);
    const recentCreated = new Date(now.getTime() - 2 * 60 * 60 * 1000);

    const docRejected = await stagePdf({
      ctx: ctxA,
      scope: scopeAPriv,
      label: "sweep-rejected",
      vendorName: "SweepRejected",
      stagingState: "staged",
      createdAt: recentCreated,
    });
    const docOrphanOld = await stagePdf({
      ctx: ctxA,
      scope: scopeAPriv,
      label: "sweep-orphan-old",
      vendorName: "SweepOrphanOld",
      stagingState: "staged",
      createdAt: oldCreated,
    });
    const docOrphanRecent = await stagePdf({
      ctx: ctxA,
      scope: scopeAPriv,
      label: "sweep-orphan-recent",
      vendorName: "SweepOrphanRecent",
      stagingState: "staged",
      createdAt: recentCreated,
    });
    const docApproved = await stagePdf({
      ctx: ctxA,
      scope: scopeAPriv,
      label: "sweep-approved",
      vendorName: "SweepApproved",
      stagingState: "staged",
      createdAt: oldCreated,
    });
    const docLinked = await stagePdf({
      ctx: ctxA,
      scope: scopeAPriv,
      label: "sweep-linked",
      vendorName: "SweepLinked",
      stagingState: "staged",
      createdAt: oldCreated,
    });

    await insertProposal({
      ctx: ctxA,
      scope: scopeAPriv,
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: docRejected,
      status: "rejected",
      createdAt: recentCreated,
      expiresAt: new Date(now.getTime() + 12 * 60 * 60 * 1000),
    });
    await insertProposal({
      ctx: ctxA,
      scope: scopeAPriv,
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: docApproved,
      status: "approved",
      createdAt: oldCreated,
      expiresAt: new Date(now.getTime() - 1 * 60 * 60 * 1000),
    });
    await insertProposal({
      ctx: ctxA,
      scope: scopeAPriv,
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: docLinked,
      status: "pending",
      createdAt: oldCreated,
      expiresAt: new Date(now.getTime() - 1 * 60 * 60 * 1000),
    });

    await withScope(
      ctxA,
      async (tx) => {
        const txRes = await tx.client.query<{ id: Id }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, currency, amount_minor,
             base_currency, base_amount_minor, payee, title
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, '2026-12-20', 'PLN', -4820,
             'PLN', -4820, 'SweepLinked', 'Linked receipt'
           )
           RETURNING id`,
          [
            scopeAPriv.workspace_id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            ownerAccountId,
          ],
        );
        await tx.client.query(
          `INSERT INTO public.document_transaction_links (
             workspace_id, scope_id, owner_user_id, visibility,
             document_id, transaction_id, allocated_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 4820)`,
          [
            scopeAPriv.workspace_id,
            scopeAPriv.scope_id,
            scopeAPriv.owner_user_id,
            docLinked,
            txRes.rows[0]!.id,
          ],
        );
      },
      { pool: appPool },
    );

    const res = await cleanupExpiredStagedDocuments(workerPool, {
      storage,
      now,
    });
    expect(res.deletedCount).toBe(2);
    expect(res.failedCount).toBe(0);

    const statusRes = await adminPool.query<{ id: string; status: string }>(
      `SELECT id, status FROM public.documents WHERE id = ANY($1::uuid[])`,
      [[docRejected, docOrphanOld, docOrphanRecent, docApproved, docLinked]],
    );
    const statusById = new Map(statusRes.rows.map((r) => [r.id, r.status]));
    expect(statusById.get(docRejected)).toBe("deleted");
    expect(statusById.get(docOrphanOld)).toBe("deleted");
    expect(statusById.get(docOrphanRecent)).toBe("ready");
    expect(statusById.get(docApproved)).toBe("ready");
    expect(statusById.get(docLinked)).toBe("ready");

    // Verify tresorium_app cannot execute the worker-only helper or assume tresorium_worker
    await expect(
      appPool.query(
        `SELECT * FROM app_worker.list_expired_staged_documents(now(), 10, NULL, NULL)`,
      ),
    ).rejects.toSatisfy((err) => pgCode(err) === "42501");
    await expect(
      cleanupExpiredStagedDocuments(appPool, { storage, now }),
    ).rejects.toSatisfy((err) => pgCode(err) === "42501");

    // Verify clean up of remaining rows before next test
    await adminPool.query(
      `DELETE FROM public.document_transaction_links WHERE document_id = $1::uuid`,
      [docLinked],
    );
    await adminPool.query(
      `DELETE FROM public.documents WHERE id = ANY($1::uuid[])`,
      [[docRejected, docOrphanOld, docOrphanRecent, docApproved, docLinked]],
    );
  });

  it("uses SET LOCAL ROLE tresorium_worker under NOINHERIT role, paginates with cursor, logs failures without starving newer docs, and registers real PgBoss schedule", async () => {
    const now = new Date("2026-12-25T12:00:00.000Z");
    const oldestCreated = new Date(now.getTime() - 72 * 60 * 60 * 1000);
    const newerCreated = new Date(now.getTime() - 48 * 60 * 60 * 1000);

    // 1. Create a NOINHERIT login role granted tresorium_worker (cannot call app_worker.* without SET LOCAL ROLE)
    const noInheritRole = `test_noinh_${crypto.randomBytes(6).toString("hex")}`;
    const noInheritPass = crypto.randomBytes(16).toString("hex");
    await adminPool.query(
      `CREATE ROLE ${noInheritRole} LOGIN PASSWORD '${noInheritPass}' NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
    await adminPool.query(`GRANT tresorium_worker TO ${noInheritRole}`);
    await adminPool.query(
      `GRANT CONNECT ON DATABASE ${db.databaseName} TO ${noInheritRole}`,
    );
    const noInheritUrl = new URL(db.connectionString);
    noInheritUrl.username = noInheritRole;
    noInheritUrl.password = noInheritPass;
    const noInheritPool = db.createPool(noInheritUrl.toString());
    let boss: PgBoss | undefined;
    try {
      const docFailingOld = await stagePdf({
        ctx: ctxA,
        scope: scopeAPriv,
        label: "sweep-fail-old",
        vendorName: "SweepFailOld",
        stagingState: "staged",
        createdAt: oldestCreated,
      });
      const docValidNewer = await stagePdf({
        ctx: ctxA,
        scope: scopeAPriv,
        label: "sweep-valid-newer",
        vendorName: "SweepValidNewer",
        stagingState: "staged",
        createdAt: newerCreated,
      });

      // Attach a consented inflation basket reference so deleting docFailingOld fails with RECEIPT_ITEM_IN_INFLATION_BASKET
      await withScope(
        ctxA,
        async (tx) => {
          const itemRes = await tx.client.query<{ id: Id }>(
            `INSERT INTO public.receipt_items (
               workspace_id, scope_id, owner_user_id, visibility,
               document_id, line_no, label, gross_minor, discount_minor, amount_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 1, 'Milk', 500, 0, 500)
             RETURNING id`,
            [
              scopeAPriv.workspace_id,
              scopeAPriv.scope_id,
              scopeAPriv.owner_user_id,
              docFailingOld,
            ],
          );
          const basketRes = await tx.client.query<{ id: Id }>(
            `INSERT INTO public.inflation_baskets (
               workspace_id, scope_id, owner_user_id, visibility,
               consent_granted, consent_granted_at
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', true, now())
             RETURNING id`,
            [
              scopeAPriv.workspace_id,
              scopeAPriv.scope_id,
              scopeAPriv.owner_user_id,
            ],
          );
          await tx.client.query(
            `INSERT INTO public.basket_items (
               workspace_id, scope_id, owner_user_id, visibility,
               basket_id, receipt_item_scope_id, receipt_item_id,
               product_key, pack_atoms, pack_scale, unit
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $2::uuid, $5::uuid, 'milk-1l', 1000, 3, 'ml')`,
            [
              scopeAPriv.workspace_id,
              scopeAPriv.scope_id,
              scopeAPriv.owner_user_id,
              basketRes.rows[0]!.id,
              itemRes.rows[0]!.id,
            ],
          );
        },
        { pool: appPool },
      );

      // Confirm cursor pagination returns docFailingOld then docValidNewer
      const client = await noInheritPool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE tresorium_worker");
        const page1 = await client.query<{ document_id: Id; created_at_text: string }>(
          `SELECT document_id, created_at_text
           FROM app_worker.list_expired_staged_documents($1::timestamptz, 1, NULL, NULL)`,
          [now.toISOString()],
        );
        expect(page1.rows).toHaveLength(1);
        expect(page1.rows[0]!.document_id).toBe(docFailingOld);

        const page2 = await client.query<{ document_id: Id }>(
          `SELECT document_id
           FROM app_worker.list_expired_staged_documents($1::timestamptz, 1, $2::timestamptz, $3::uuid)`,
          [now.toISOString(), page1.rows[0]!.created_at_text, page1.rows[0]!.document_id],
        );
        expect(page2.rows).toHaveLength(1);
        expect(page2.rows[0]!.document_id).toBe(docValidNewer);
        await client.query("COMMIT");
      } finally {
        client.release();
      }

      const warnings: unknown[] = [];
      const sweepRes = await cleanupExpiredStagedDocuments(noInheritPool, {
        storage,
        now,
        logger: {
          warn: (...args) => warnings.push(args),
        },
      });
      expect(sweepRes.failedCount).toBe(1);
      expect(sweepRes.deletedCount).toBe(1);
      expect(warnings).toHaveLength(1);

      const statusRes = await adminPool.query<{ id: string; status: string }>(
        `SELECT id, status FROM public.documents WHERE id = ANY($1::uuid[])`,
        [[docFailingOld, docValidNewer]],
      );
      const statusById = new Map(statusRes.rows.map((r) => [r.id, r.status]));
      expect(statusById.get(docFailingOld)).toBe("ready");
      expect(statusById.get(docValidNewer)).toBe("deleted");

      // 2. Real PgBoss instance backed by workerPool (tresorium_worker, schedule: true)
      const bossDb = {
        async executeSql(text: string, values?: unknown[]) {
          const c = await workerPool.connect();
          let failed = false;
          try {
            await c.query("SET ROLE tresorium_worker");
            const out =
              !values || values.length === 0
                ? await c.query(text)
                : await c.query(text, values);
            const rows = Array.isArray(out)
              ? out.flatMap((r) => (Array.isArray(r.rows) ? r.rows : []))
              : Array.isArray(out.rows)
                ? out.rows
                : [];
            return { rows };
          } catch (err) {
            failed = true;
            throw err;
          } finally {
            if (!failed) {
              await c.query("RESET ROLE").catch(() => {
                failed = true;
              });
            }
            c.release(failed);
          }
        },
      };
      boss = new PgBoss({
        schema: "pgboss",
        migrate: false,
        createSchema: false,
        db: bossDb,
        schedule: true,
        supervise: false,
        reindex: false,
        monitorVacuum: false,
        persistQueueStats: false,
        persistWarnings: false,
        registerInstance: true,
        instanceName: "tresorium-treso-test",
      });

      await boss.start();
      await syncTresoStagedCleanupSchedule(boss, workerPool, { storage });
      // Verify idempotent re-registration and logger forwarding through worker callback
      const forwardedWarnings: Array<{ obj: unknown; msg?: string }> = [];
      let capturedHandler: (() => Promise<void>) | undefined;
      const bossProxy = {
        createQueue: boss.createQueue.bind(boss),
        schedule: boss.schedule.bind(boss),
        work: async (
          name: string,
          opts: Parameters<PgBoss["work"]>[1],
          handler: () => Promise<void>,
        ) => {
          capturedHandler = handler;
          return await boss!.work(name, opts, handler);
        },
      } as unknown as PgBoss;
      await syncTresoStagedCleanupSchedule(bossProxy, workerPool, {
        storage,
        logger: {
          warn: (obj, msg) => forwardedWarnings.push({ obj, msg }),
        },
      });
      expect(capturedHandler).toBeDefined();
      await capturedHandler!();
      // docFailingOld is still blocked by basket_items, so both per-row and summary warnings are forwarded
      expect(forwardedWarnings.length).toBeGreaterThanOrEqual(2);
      expect(
        forwardedWarnings.some(
          (w) =>
            w.msg === "Treso staged document cleanup completed with failures" &&
            typeof w.obj === "object" &&
            w.obj !== null &&
            (w.obj as { failedCount?: number }).failedCount === 1,
        ),
      ).toBe(true);

      const schedRes = await adminPool.query<{ name: string; cron: string; timezone: string }>(
        `SELECT name, cron, timezone FROM pgboss.schedule WHERE name = $1::text`,
        [TRESO_STAGED_CLEANUP_QUEUE],
      );
      expect(schedRes.rows).toHaveLength(1);
      expect(schedRes.rows[0]?.cron).toBe(TRESO_STAGED_CLEANUP_CRON);
      expect(schedRes.rows[0]?.timezone).toBe("UTC");
    } finally {
      if (boss) {
        await boss.offWork(TRESO_STAGED_CLEANUP_QUEUE, { wait: false }).catch(() => undefined);
        await boss.stop({ close: false, graceful: false, timeout: 1_000 }).catch(() => undefined);
      }
      await noInheritPool.end().catch(() => undefined);
      await adminPool.query(`DROP ROLE IF EXISTS ${noInheritRole}`).catch(() => undefined);
    }
  });
});
