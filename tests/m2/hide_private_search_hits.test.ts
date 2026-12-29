import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import {
  saveReceiptItems,
  updateDocumentMetadata,
} from "../../apps/api/src/documents/match.js";
import {
  acknowledgeDocumentWarrantyAlert,
  computeWarrantyAlertWindow,
  createDocumentReindexJobHandler,
  createDocumentWarrantyAlertsJobHandler,
  DOCUMENT_REINDEX_JOB_KIND,
  DOCUMENT_WARRANTY_ALERTS_JOB_KIND,
  evaluateDocumentWarrantyAlerts,
  listDocumentWarrantyAlerts,
  search,
  searchArchiveDetailed,
} from "../../apps/api/src/documents/search.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
  put,
  revokeAndDeleteDocument,
} from "../../apps/api/src/documents/store.js";
import {
  acceptInvite,
  changeMemberRole,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { enqueueJob, runJobWithResult } from "../../apps/api/src/jobs.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { type Ctx, type Id, type Scope } from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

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

describe("M2-14 · Archiwum i gwarancje (hide_private_search_hits)", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let workerPool: TestPgPool;
  let tempRoot: string;
  let storage: DocumentStorageBackend;
  let bufferDir: string;
  let app: Awaited<ReturnType<typeof buildServer>>;

  const origin = "http://localhost:3214";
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
  let scopeShared: Scope;
  let scopeAPriv: Scope;
  let scopeBPriv: Scope;

  async function signUpVerifiedUser(name: string): Promise<TestUser> {
    const email = `m214-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `ArchivePass!-${crypto.randomBytes(6).toString("hex")}`;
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

  function authedReadHeaders(user: TestUser) {
    return {
      cookie: user.cookie,
      "x-workspace-id": workspaceId,
    };
  }

  function authedWriteHeaders(user: TestUser, key?: string) {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": key ?? `m214-${crypto.randomUUID()}`,
      "content-type": "application/json",
    };
  }

  function authedEmptyWriteHeaders(user: TestUser, key?: string) {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": key ?? `m214-${crypto.randomUUID()}`,
    };
  }

  async function setWorkspaceModules(enabledModules: string[]): Promise<void> {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: authedWriteHeaders(ownerA),
      payload: { enabledModules },
    });
    expect(res.statusCode).toBe(200);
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
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);
    workerPool = db.createPool(workerUrl);

    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m214-"));
    const storageRoot = path.join(tempRoot, "storage");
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
        name: "M2-14 Archive Family",
        country: "PL",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = ws.workspace.id;
    ctxA = ws.ctx;

    await setWorkspaceModules(["receipts_invoices", "household"]);

    const invB = await invite(ctxA, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accB = await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxB = {
      workspace_id: accB.workspaceId,
      user_id: memberB.userId,
      role: accB.role,
    };

    const invC = await invite(ctxA, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accC = await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxC = {
      workspace_id: accC.workspaceId,
      user_id: viewerC.userId,
      role: accC.role,
    };

    const scopesRes = await adminPool.query<{
      id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    const sharedRow = scopesRes.rows.find((r) => r.visibility === "shared")!;
    const privARow = scopesRes.rows.find(
      (r) => r.visibility === "private" && r.owner_user_id === ownerA.userId,
    )!;
    const privBRow = scopesRes.rows.find(
      (r) => r.visibility === "private" && r.owner_user_id === memberB.userId,
    )!;

    scopeShared = {
      workspace_id: workspaceId,
      scope_id: sharedRow.id,
      owner_user_id: sharedRow.owner_user_id,
      visibility: "shared",
    };
    scopeAPriv = {
      workspace_id: workspaceId,
      scope_id: privARow.id,
      owner_user_id: privARow.owner_user_id,
      visibility: "private",
    };
    scopeBPriv = {
      workspace_id: workspaceId,
      scope_id: privBRow.id,
      owner_user_id: privBRow.owner_user_id,
      visibility: "private",
    };
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("computes exact 30-day and 7-day warranty alert windows across non-leap and leap February dates", () => {
    // Non-leap February 2027-02-28
    expect(computeWarrantyAlertWindow("2027-02-28", "2027-01-28")).toBeNull(); // 31d
    expect(computeWarrantyAlertWindow("2027-02-28", "2027-01-29")).toBe(30); // 30d
    expect(computeWarrantyAlertWindow("2027-02-28", "2027-02-10")).toBe(30); // 18d
    expect(computeWarrantyAlertWindow("2027-02-28", "2027-02-20")).toBe(30); // 8d
    expect(computeWarrantyAlertWindow("2027-02-28", "2027-02-21")).toBe(7); // 7d
    expect(computeWarrantyAlertWindow("2027-02-28", "2027-02-28")).toBe(7); // 0d
    expect(computeWarrantyAlertWindow("2027-02-28", "2027-03-01")).toBeNull(); // -1d

    // Leap February 2028-02-29
    expect(computeWarrantyAlertWindow("2028-02-29", "2028-01-29")).toBeNull(); // 31d
    expect(computeWarrantyAlertWindow("2028-02-29", "2028-01-30")).toBe(30); // 30d
    expect(computeWarrantyAlertWindow("2028-02-29", "2028-02-21")).toBe(30); // 8d
    expect(computeWarrantyAlertWindow("2028-02-29", "2028-02-22")).toBe(7); // 7d
    expect(computeWarrantyAlertWindow("2028-02-29", "2028-02-29")).toBe(7); // 0d
    expect(computeWarrantyAlertWindow("2028-02-29", "2028-03-01")).toBeNull(); // -1d
  });

  it("hides private search hits, counts, and facets completely from other workspace members while enforcing strict view narrowing", async () => {
    // Member B uploads a strictly PRIVATE receipt with unique vendor, note, and receipt item keyword
    const privateDocBId = await withScope(
      ctxB,
      async (tx) => {
        const docId = await put(
          tx,
          scopeBPriv,
          Readable.from([createMinimalPdf("private-b-mixer")]),
          {
            storage,
            keyring,
            docType: "receipt",
            originalFilename: "bartosz-private-receipt.pdf",
            vendorName: "SecretBotiqueB",
            notes: "PrivateSecretNoteXYZ",
            capturedOn: "2026-11-15",
            currency: "PLN",
            totalMinor: "49900",
            warrantyUntil: "2027-02-28",
            uploadedByUserId: memberB.userId,
          },
        );
        await saveReceiptItems(tx, ctxB, docId, [
          {
            label: "HyperionTurboMixer9000",
            grossMinor: "49900",
            notes: "UltraPrivateItemNote77",
          },
        ]);
        return docId;
      },
      { pool: appPool },
    );

    // Shared household receipt visible to Owner A, Member B, and Viewer C
    const sharedDocId = await withScope(
      ctxA,
      async (tx) => {
        const docId = await put(
          tx,
          scopeShared,
          Readable.from([createMinimalPdf("shared-dishwasher")]),
          {
            storage,
            keyring,
            docType: "receipt",
            originalFilename: "agdeuro-zmywarka.pdf",
            vendorName: "KrakówElectro",
            notes: "Gwarancja rozszerzona kuchnia Łódź",
            capturedOn: "2026-10-10",
            currency: "PLN",
            totalMinor: "249900",
            warrantyUntil: "2027-02-28",
            statutoryWarrantyUntil: "2027-02-28",
            uploadedByUserId: ownerA.userId,
          },
        );
        await saveReceiptItems(tx, ctxA, docId, [
          {
            label: "Zmywarka Bosch SilencePlus",
            grossMinor: "249900",
            notes: "Seria 6 zabudowa",
          },
        ]);
        return docId;
      },
      { pool: appPool },
    );

    // Owner A private B2B invoice
    const ownerPrivInvoiceId = await withScope(
      ctxA,
      async (tx) =>
        put(
          tx,
          scopeAPriv,
          Readable.from([createMinimalPdf("owner-priv-invoice")]),
          {
            storage,
            keyring,
            docType: "invoice",
            originalFilename: "fv-2026-11-laptop.pdf",
            vendorName: "WorkstationPro",
            notes: "Faktura firmowa laptop",
            counterpartyTaxId: "PL5261040828",
            capturedOn: "2026-11-01",
            currency: "PLN",
            totalMinor: "890000",
            warrantyUntil: "2028-02-29",
            uploadedByUserId: ownerA.userId,
          },
        ),
      { pool: appPool },
    );

    // 1. Exact brief vector #1: keyword ONLY in B's private product -> Owner gets [] + zero leaking counts/facets!
    for (const view of ["all", "mine", "ours"] as const) {
      const ownerHits = await withScope(
        ctxA,
        (tx) => search(tx, "HyperionTurboMixer9000", view),
        { pool: appPool },
      );
      expect(ownerHits).toEqual([]);

      const ownerVendorHits = await withScope(
        ctxA,
        (tx) => search(tx, "SecretBotiqueB", view),
        { pool: appPool },
      );
      expect(ownerVendorHits).toEqual([]);

      const ownerNoteHits = await withScope(
        ctxA,
        (tx) => search(tx, "PrivateSecretNoteXYZ", view),
        { pool: appPool },
      );
      expect(ownerNoteHits).toEqual([]);

      const ownerHttpRes = await app.inject({
        method: "GET",
        url: `/api/v1/documents/search?q=HyperionTurboMixer9000&view=${view}`,
        headers: authedReadHeaders(ownerA),
      });
      expect(ownerHttpRes.statusCode).toBe(200);
      const body = ownerHttpRes.json() as {
        view: string;
        query: string;
        totalCount: number;
        facets: { receipt: number; invoice: number; bill: number };
        warrantyFacets: {
          active: number;
          expiring30: number;
          expiring7: number;
          expired: number;
        };
        items: unknown[];
      };
      expect(body.view).toBe(view);
      expect(body.items).toEqual([]);
      expect(body.totalCount).toBe(0);
      expect(body.facets).toEqual({ receipt: 0, invoice: 0, bill: 0 });
      expect(body.warrantyFacets).toEqual({
        active: 0,
        expiring30: 0,
        expiring7: 0,
        expired: 0,
      });
      // Raw response must NEVER mention B's private id, vendor, or item
      const rawText = ownerHttpRes.body;
      expect(rawText).not.toContain(privateDocBId);
      expect(rawText).not.toContain("SecretBotiqueB");
      expect(rawText).not.toContain("storage_key");
      expect(rawText).not.toContain("wrapped_file_key");
    }

    // 2. Member B DOES find their own private receipt under "mine" and "all", but NOT under "ours"
    const bMineHits = await withScope(
      ctxB,
      (tx) => search(tx, "HyperionTurboMixer9000", "mine"),
      { pool: appPool },
    );
    expect(bMineHits).toEqual([privateDocBId]);

    const bAllHits = await withScope(
      ctxB,
      (tx) => search(tx, "HyperionTurboMixer9000", "all"),
      { pool: appPool },
    );
    expect(bAllHits).toEqual([privateDocBId]);

    const bOursHits = await withScope(
      ctxB,
      (tx) => search(tx, "HyperionTurboMixer9000", "ours"),
      { pool: appPool },
    );
    expect(bOursHits).toEqual([]);

    // 3. Shared document with Polish diacritics is found under "ours" and "all", hidden under "mine"
    const aOursShared = await withScope(
      ctxA,
      (tx) => search(tx, "Zmywarka Łódź", "ours"),
      { pool: appPool },
    );
    expect(aOursShared).toEqual([sharedDocId]);

    const aMineShared = await withScope(
      ctxA,
      (tx) => search(tx, "Zmywarka", "mine"),
      { pool: appPool },
    );
    expect(aMineShared).toEqual([]);

    const bOursShared = await withScope(
      ctxB,
      (tx) => search(tx, "KrakówElectro", "ours"),
      { pool: appPool },
    );
    expect(bOursShared).toEqual([sharedDocId]);

    // 4. Owner A private invoice is searchable by tax ID for Owner A ("mine"/"all"), invisible to B & C
    const aInvoiceHits = await withScope(
      ctxA,
      (tx) => search(tx, "PL5261040828", "mine"),
      { pool: appPool },
    );
    expect(aInvoiceHits).toEqual([ownerPrivInvoiceId]);

    const bSeesAInvoice = await withScope(
      ctxB,
      (tx) => search(tx, "PL5261040828", "all"),
      { pool: appPool },
    );
    expect(bSeesAInvoice).toEqual([]);

    // 5. Hostile punctuation / tsquery syntax characters never throw 42601
    const punctRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/search?q=${encodeURIComponent("KrakówElectro' & (|):!*")}&view=all`,
      headers: authedReadHeaders(ownerA),
    });
    expect(punctRes.statusCode).toBe(200);
    expect(
      (punctRes.json() as { items: Array<{ document: { id: string } }> }).items.map(
        (h) => h.document.id,
      ),
    ).toEqual([sharedDocId]);

    const onlyPunctRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/search?q=${encodeURIComponent("!!! --- ()")}&view=all`,
      headers: authedReadHeaders(ownerA),
    });
    expect(onlyPunctRes.statusCode).toBe(200);
    expect((onlyPunctRes.json() as { totalCount: number }).totalCount).toBe(0);

    // Foreign scopeId / ownerUserId override is strictly forbidden (403)
    const scopeOverrideRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/search?scopeId=${scopeBPriv.scope_id}`,
      headers: authedReadHeaders(ownerA),
    });
    expect(scopeOverrideRes.statusCode).toBe(403);
    expect((scopeOverrideRes.json() as { code: string }).code).toBe(
      "FORBIDDEN_SCOPE_OVERRIDE",
    );

    const invalidDateRangeRes = await app.inject({
      method: "GET",
      url: "/api/v1/documents/search?from=2027-05-01&to=2027-04-01",
      headers: authedReadHeaders(ownerA),
    });
    expect(invalidDateRangeRes.statusCode).toBe(422);

    // Direct domain search for Viewer C sees shared docs, NEVER Owner A or Member B private docs
    const viewerDirectHits = await withScope(
      ctxC,
      (tx) => search(tx, "", "all"),
      { pool: appPool },
    );
    expect(viewerDirectHits).toContain(sharedDocId);
    expect(viewerDirectHits).not.toContain(privateDocBId);
    expect(viewerDirectHits).not.toContain(ownerPrivInvoiceId);

    // 6. Verify detailed hit payload has zero storage_key/crypto columns and has authorized targetPath
    const detailSearchRes = await app.inject({
      method: "GET",
      url: "/api/v1/documents/search?q=Bosch&view=all&asOf=2027-02-01",
      headers: authedReadHeaders(ownerA),
    });
    expect(detailSearchRes.statusCode).toBe(200);
    const detailSearchJson = detailSearchRes.json() as {
      totalCount: number;
      facets: { receipt: number; invoice: number; bill: number };
      items: Array<{
        document: Record<string, unknown>;
        matchedItems: string[];
        itemCount: number;
        warrantyDaysRemaining: number | null;
        statutoryWarrantyDaysRemaining: number | null;
        targetPath: string;
      }>;
    };
    expect(detailSearchJson.totalCount).toBe(1);
    expect(detailSearchJson.facets).toEqual({ receipt: 1, invoice: 0, bill: 0 });
    const hit = detailSearchJson.items[0]!;
    expect(hit.document.id).toBe(sharedDocId);
    expect(hit.matchedItems).toContain("Zmywarka Bosch SilencePlus");
    expect(hit.itemCount).toBe(1);
    expect(hit.warrantyDaysRemaining).toBe(27);
    expect(hit.statutoryWarrantyDaysRemaining).toBe(27);
    expect(hit.targetPath).toBe(`/receipts/${sharedDocId}`);
    expect(hit.document).not.toHaveProperty("storageKey");
    expect(hit.document).not.toHaveProperty("storage_key");
    expect(hit.document).not.toHaveProperty("wrappedFileKey");
    expect(hit.document).not.toHaveProperty("searchTsv");
  });

  it("refreshes FTS vector on receipt item edits and executes durable M2-04 reindex job obeying epoch and module gates", async () => {
    const docId = await withScope(
      ctxA,
      async (tx) => {
        const id = await put(
          tx,
          scopeShared,
          Readable.from([createMinimalPdf("reindex-test")]),
          {
            storage,
            keyring,
            docType: "receipt",
            vendorName: "CoffeeLab",
            capturedOn: "2026-12-01",
            currency: "PLN",
            totalMinor: "35000",
            uploadedByUserId: ownerA.userId,
          },
        );
        await saveReceiptItems(tx, ctxA, id, [
          { label: "OldBlenderTerm777", grossMinor: "35000" },
        ]);
        return id;
      },
      { pool: appPool },
    );

    expect(
      await withScope(ctxA, (tx) => search(tx, "OldBlenderTerm777", "all"), {
        pool: appPool,
      }),
    ).toEqual([docId]);

    // Update receipt items via HTTP PUT /api/v1/documents/:id/items
    const updateItemsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        items: [{ label: "NewEspressoGrinder888", grossMinor: "35000" }],
      },
    });
    expect(updateItemsRes.statusCode).toBe(200);

    // Immediately searchable under new item term; old term no longer matches
    expect(
      await withScope(
        ctxA,
        (tx) => search(tx, "NewEspressoGrinder888", "all"),
        { pool: appPool },
      ),
    ).toEqual([docId]);
    expect(
      await withScope(ctxA, (tx) => search(tx, "OldBlenderTerm777", "all"), {
        pool: appPool,
      }),
    ).toEqual([]);

    // Confirm durable outbox job was enqueued for documents.reindex
    const outboxRes = await adminPool.query<{
      id: string;
      kind: string;
      module_key: string | null;
      status: string;
    }>(
      `SELECT id, kind, module_key, status
       FROM public.job_outbox
       WHERE workspace_id = $1::uuid
         AND resource_id = $2::uuid
         AND kind = $3::text
       ORDER BY created_at DESC`,
      [workspaceId, docId, DOCUMENT_REINDEX_JOB_KIND],
    );
    expect(outboxRes.rows.length).toBeGreaterThanOrEqual(1);
    expect(outboxRes.rows[0]!.module_key).toBe("receipts_invoices");

    // Simulate blanked search_tsv and verify M2-04 worker restores it cleanly under tresorium_worker
    await adminPool.query(
      `UPDATE public.documents SET search_tsv = ''::tsvector WHERE id = $1::uuid`,
      [docId],
    );
    expect(
      await withScope(
        ctxA,
        (tx) => search(tx, "NewEspressoGrinder888", "all"),
        { pool: appPool },
      ),
    ).toEqual([]);

    const reindexJob = await enqueueJob(
      DOCUMENT_REINDEX_JOB_KIND,
      docId,
      `manual-reindex-${crypto.randomUUID()}`,
      {
        ctx: ctxA,
        pool: appPool,
        scope: scopeShared,
        moduleKey: "receipts_invoices",
      },
    );
    const workerRun = await runJobWithResult(reindexJob.id, {
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      handlers: {
        [DOCUMENT_REINDEX_JOB_KIND]: createDocumentReindexJobHandler(),
      },
    });
    expect(workerRun.outcome).toBe("completed");
    expect(workerRun.effectApplied).toBe(true);

    // Search works again after worker reindex!
    expect(
      await withScope(
        ctxA,
        (tx) => search(tx, "NewEspressoGrinder888", "all"),
        { pool: appPool },
      ),
    ).toEqual([docId]);

    // Verify module_disabled cancels queued reindex job cleanly
    const disabledReindexJob = await enqueueJob(
      DOCUMENT_REINDEX_JOB_KIND,
      docId,
      `module-off-${crypto.randomUUID()}`,
      {
        ctx: ctxA,
        pool: appPool,
        scope: scopeShared,
        moduleKey: "receipts_invoices",
      },
    );
    await setWorkspaceModules(["household"]);
    const disabledRun = await runJobWithResult(disabledReindexJob.id, {
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      handlers: {
        [DOCUMENT_REINDEX_JOB_KIND]: createDocumentReindexJobHandler(),
      },
    });
    expect(disabledRun.outcome).toBe("cancelled");
    expect(disabledRun.cancelReason).toBe("module_disabled");

    // Re-enable receipts_invoices for subsequent tests
    await setWorkspaceModules(["receipts_invoices", "household"]);
  });

  it("emits strictly 1 alert per 30d/7d window for February-end warranties & rękojmia, deep-links to authorized view, cancels on edit/delete, and isolates private alerts", async () => {
    // Dedicated shared doc with Feb-end non-leap warranty & rękojmia (2027-02-28)
    const feb28DocId = await withScope(
      ctxA,
      async (tx) =>
        put(
          tx,
          scopeShared,
          Readable.from([createMinimalPdf("feb-2027-warranty")]),
          {
            storage,
            keyring,
            docType: "receipt",
            originalFilename: "feb-28-camera.pdf",
            vendorName: "FotoKraków",
            capturedOn: "2025-02-28",
            currency: "PLN",
            totalMinor: "320000",
            warrantyUntil: "2027-02-28",
            statutoryWarrantyUntil: "2027-02-28",
            uploadedByUserId: ownerA.userId,
          },
        ),
      { pool: appPool },
    );

    // Dedicated shared doc with leap-year Feb-end warranty (2028-02-29)
    const feb29DocId = await withScope(
      ctxA,
      async (tx) =>
        put(
          tx,
          scopeShared,
          Readable.from([createMinimalPdf("feb-2028-leap-warranty")]),
          {
            storage,
            keyring,
            docType: "invoice",
            originalFilename: "feb-29-monitor.pdf",
            vendorName: "DisplayLab",
            capturedOn: "2026-02-28",
            currency: "PLN",
            totalMinor: "180000",
            warrantyUntil: "2028-02-29",
            uploadedByUserId: ownerA.userId,
          },
        ),
      { pool: appPool },
    );

    // Member B private doc with 2027-02-28 warranty -> Owner must NEVER see alerts for it!
    const privFeb28BDocId = await withScope(
      ctxB,
      async (tx) =>
        put(
          tx,
          scopeBPriv,
          Readable.from([createMinimalPdf("priv-b-feb-warranty")]),
          {
            storage,
            keyring,
            docType: "receipt",
            vendorName: "PrivateWatchShopB",
            capturedOn: "2025-02-28",
            currency: "PLN",
            totalMinor: "90000",
            warrantyUntil: "2027-02-28",
            uploadedByUserId: memberB.userId,
          },
        ),
      { pool: appPool },
    );

    // 1. Day 31 before 2027-02-28 (2027-01-28) -> 0 alerts for feb28DocId
    const evalDay31 = await withScope(
      ctxA,
      (tx) =>
        evaluateDocumentWarrantyAlerts(tx, ctxA, {
          asOf: "2027-01-28",
          documentId: feb28DocId,
        }),
      { pool: appPool },
    );
    expect(evalDay31.insertedAlerts).toEqual([]);

    // 2. Multiple evaluations inside 30-day window (2027-01-29 = 30d, 2027-02-10 = 18d, 2027-02-20 = 8d)
    //    -> strictly 1 alert for warranty (windowDays: 30) and 1 for statutory (windowDays: 30)
    const evalDay30 = await app.inject({
      method: "POST",
      url: "/api/v1/documents/warranty-alerts/evaluate",
      headers: authedWriteHeaders(ownerA),
      payload: { asOf: "2027-01-29", documentId: feb28DocId },
    });
    expect(evalDay30.statusCode).toBe(200);
    const day30Body = evalDay30.json() as {
      insertedAlerts: Array<{
        id: string;
        documentId: string;
        warrantyKind: "warranty" | "statutory";
        dueOn: string;
        windowDays: 30 | 7;
        daysRemaining: number;
        status: string;
        targetPath: string;
      }>;
    };
    expect(day30Body.insertedAlerts).toHaveLength(2);
    expect(
      day30Body.insertedAlerts.map((a) => `${a.warrantyKind}:${a.windowDays}`).sort(),
    ).toEqual(["statutory:30", "warranty:30"]);
    for (const alert of day30Body.insertedAlerts) {
      expect(alert.dueOn).toBe("2027-02-28");
      expect(alert.daysRemaining).toBe(30);
      expect(alert.targetPath).toBe(`/receipts/${feb28DocId}`);
    }

    // Re-evaluate mid-window (2027-02-10, 18d) and end of 30d window (2027-02-20, 8d): ZERO duplicates!
    const evalDay18 = await withScope(
      ctxA,
      (tx) =>
        evaluateDocumentWarrantyAlerts(tx, ctxA, {
          asOf: "2027-02-10",
          documentId: feb28DocId,
        }),
      { pool: appPool },
    );
    expect(evalDay18.insertedAlerts).toEqual([]);

    const evalDay8 = await withScope(
      ctxA,
      (tx) =>
        evaluateDocumentWarrantyAlerts(tx, ctxA, {
          asOf: "2027-02-20",
          documentId: feb28DocId,
        }),
      { pool: appPool },
    );
    expect(evalDay8.insertedAlerts).toEqual([]);

    // 3. Multiple evaluations inside 7-day window (2027-02-21 = 7d via M2-04 worker job, 2027-02-28 = 0d)
    //    -> strictly 1 alert per kind for windowDays: 7!
    const workerAlertJob = await enqueueJob(
      DOCUMENT_WARRANTY_ALERTS_JOB_KIND,
      scopeShared.scope_id,
      "2027-02-21",
      {
        ctx: ctxA,
        pool: appPool,
        scope: scopeShared,
        moduleKey: "receipts_invoices",
      },
    );
    const workerAlertRun = await runJobWithResult(workerAlertJob.id, {
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      handlers: {
        [DOCUMENT_WARRANTY_ALERTS_JOB_KIND]:
          createDocumentWarrantyAlertsJobHandler(),
      },
    });
    expect(workerAlertRun.outcome).toBe("completed");
    expect(workerAlertRun.effectApplied).toBe(true);

    // Re-evaluate on due day 2027-02-28 (0d): ZERO duplicates!
    const evalDay0 = await withScope(
      ctxA,
      (tx) =>
        evaluateDocumentWarrantyAlerts(tx, ctxA, {
          asOf: "2027-02-28",
          documentId: feb28DocId,
        }),
      { pool: appPool },
    );
    expect(evalDay0.insertedAlerts).toEqual([]);

    // Verify exact count in DB for feb28DocId: strictly 1 alert in 30d window and 1 in 7d window per kind
    const feb28Alerts = await withScope(
      ctxA,
      (tx) => listDocumentWarrantyAlerts(tx, ctxA, { view: "all", asOf: "2027-02-22" }),
      { pool: appPool },
    );
    const forFeb28 = feb28Alerts.alerts.filter((a) => a.documentId === feb28DocId);
    expect(forFeb28).toHaveLength(4);
    expect(
      forFeb28.map((a) => `${a.warrantyKind}:${a.windowDays}`).sort(),
    ).toEqual(["statutory:30", "statutory:7", "warranty:30", "warranty:7"]);

    // 4. Leap-year February-end (2028-02-29): 1 alert in 30d window + 1 alert in 7d window
    await withScope(
      ctxA,
      async (tx) => {
        expect(
          (
            await evaluateDocumentWarrantyAlerts(tx, ctxA, {
              asOf: "2028-01-29",
              documentId: feb29DocId,
            })
          ).insertedAlerts,
        ).toHaveLength(0);
        expect(
          (
            await evaluateDocumentWarrantyAlerts(tx, ctxA, {
              asOf: "2028-01-30",
              documentId: feb29DocId,
            })
          ).insertedAlerts,
        ).toHaveLength(1);
        expect(
          (
            await evaluateDocumentWarrantyAlerts(tx, ctxA, {
              asOf: "2028-02-15",
              documentId: feb29DocId,
            })
          ).insertedAlerts,
        ).toHaveLength(0);
        expect(
          (
            await evaluateDocumentWarrantyAlerts(tx, ctxA, {
              asOf: "2028-02-22",
              documentId: feb29DocId,
            })
          ).insertedAlerts,
        ).toHaveLength(1);
        expect(
          (
            await evaluateDocumentWarrantyAlerts(tx, ctxA, {
              asOf: "2028-02-29",
              documentId: feb29DocId,
            })
          ).insertedAlerts,
        ).toHaveLength(0);
      },
      { pool: appPool },
    );

    const feb29Active = (
      await withScope(
        ctxA,
        (tx) => listDocumentWarrantyAlerts(tx, ctxA, { view: "all", asOf: "2028-02-25" }),
        { pool: appPool },
      )
    ).alerts.filter((a) => a.documentId === feb29DocId);
    expect(feb29Active.map((a) => a.windowDays).sort((a, b) => a - b)).toEqual([
      7, 30,
    ]);

    // 5. Member B evaluates their private doc -> Owner A NEVER sees Member B's private warranty alert!
    const privBAlertEval = await withScope(
      ctxB,
      (tx) =>
        evaluateDocumentWarrantyAlerts(tx, ctxB, {
          asOf: "2027-02-01",
          documentId: privFeb28BDocId,
        }),
      { pool: appPool },
    );
    expect(privBAlertEval.insertedAlerts).toHaveLength(1);
    const privBAlertId = privBAlertEval.insertedAlerts[0]!.id;

    const ownerAlertsRes = await app.inject({
      method: "GET",
      url: "/api/v1/documents/warranty-alerts?view=all&asOf=2027-02-01",
      headers: authedReadHeaders(ownerA),
    });
    expect(ownerAlertsRes.statusCode).toBe(200);
    const ownerAlertsBody = ownerAlertsRes.json() as {
      alerts: Array<{ id: string; documentId: string; targetPath: string }>;
    };
    expect(
      ownerAlertsBody.alerts.some((a) => a.documentId === privFeb28BDocId),
    ).toBe(false);
    expect(ownerAlertsRes.body).not.toContain("PrivateWatchShopB");

    // Owner A attempting to acknowledge Member B's private alert gets 404 (zero existence leak)
    const crossAckRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/warranty-alerts/${privBAlertId}/acknowledge`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(crossAckRes.statusCode).toBe(404);

    // 6. Alert leads to authorized view: unauthenticated -> 401, wrong user -> 404, authorized -> 200
    const unauthTarget = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${feb28DocId}`,
    });
    expect(unauthTarget.statusCode).toBe(401);

    const wrongUserTarget = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${privFeb28BDocId}`,
      headers: authedReadHeaders(ownerA),
    });
    expect(wrongUserTarget.statusCode).toBe(404);

    const authedTarget = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${feb28DocId}`,
      headers: authedReadHeaders(ownerA),
    });
    expect(authedTarget.statusCode).toBe(200);

    // 7. Acknowledge an alert via HTTP (idempotent + audit event)
    const alertToAck = forFeb28.find(
      (a) => a.warrantyKind === "statutory" && a.windowDays === 30,
    )!;
    const ackKey = `ack-${crypto.randomUUID()}`;
    const ackRes1 = await app.inject({
      method: "POST",
      url: `/api/v1/documents/warranty-alerts/${alertToAck.id}/acknowledge`,
      headers: authedEmptyWriteHeaders(ownerA, ackKey),
    });
    expect(ackRes1.statusCode).toBe(200);
    expect(
      (ackRes1.json() as { alert: { status: string } }).alert.status,
    ).toBe("acknowledged");

    const ackRes2 = await app.inject({
      method: "POST",
      url: `/api/v1/documents/warranty-alerts/${alertToAck.id}/acknowledge`,
      headers: authedEmptyWriteHeaders(ownerA, ackKey),
    });
    expect(ackRes2.statusCode).toBe(200);
    expect(ackRes2.headers["idempotency-replayed"]).toBe("true");

    // Default list hides acknowledged alerts; includeAcknowledged=true returns it
    const activeOnlyList = await app.inject({
      method: "GET",
      url: "/api/v1/documents/warranty-alerts?view=all",
      headers: authedReadHeaders(ownerA),
    });
    expect(
      (activeOnlyList.json() as { alerts: Array<{ id: string }> }).alerts.some(
        (a) => a.id === alertToAck.id,
      ),
    ).toBe(false);

    const withAckList = await app.inject({
      method: "GET",
      url: "/api/v1/documents/warranty-alerts?view=all&includeAcknowledged=true",
      headers: authedReadHeaders(ownerA),
    });
    expect(
      (withAckList.json() as { alerts: Array<{ id: string }> }).alerts.some(
        (a) => a.id === alertToAck.id,
      ),
    ).toBe(true);

    // 8. Editing warranty_until & statutory_warranty_until cancels stale active AND acknowledged alerts for the old date!
    const editRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${feb28DocId}`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        warrantyUntil: "2027-06-30",
        statutoryWarrantyUntil: "2027-08-31",
      },
    });
    expect(editRes.statusCode).toBe(200);

    const afterEditAlerts = await adminPool.query<{
      id: string;
      warranty_kind: string;
      due_on: string;
      status: string;
      cancelled_at: Date | string | null;
    }>(
      `SELECT id, warranty_kind, to_char(due_on, 'YYYY-MM-DD') AS due_on, status, cancelled_at
       FROM public.document_warranty_alerts
       WHERE document_id = $1::uuid`,
      [feb28DocId],
    );
    const oldWarrantyAlerts = afterEditAlerts.rows.filter(
      (r) => r.warranty_kind === "warranty" && r.due_on === "2027-02-28",
    );
    expect(oldWarrantyAlerts).toHaveLength(2);
    expect(oldWarrantyAlerts.every((r) => r.status === "cancelled")).toBe(true);

    // Previously acknowledged statutory alert for 2027-02-28 must ALSO be cancelled and absent from includeAcknowledged=true
    const oldStatutoryAlerts = afterEditAlerts.rows.filter(
      (r) => r.warranty_kind === "statutory" && r.due_on === "2027-02-28",
    );
    expect(oldStatutoryAlerts).toHaveLength(2);
    expect(
      oldStatutoryAlerts.every(
        (r) => r.status === "cancelled" && r.cancelled_at !== null,
      ),
    ).toBe(true);

    const withAckAfterEdit = await app.inject({
      method: "GET",
      url: "/api/v1/documents/warranty-alerts?view=all&includeAcknowledged=true",
      headers: authedReadHeaders(ownerA),
    });
    expect(withAckAfterEdit.statusCode).toBe(200);
    expect(
      (
        withAckAfterEdit.json() as { alerts: Array<{ id: string }> }
      ).alerts.some((a) => a.id === alertToAck.id),
    ).toBe(false);

    // Also verify evaluateDocumentWarrantyAlerts cancels stale acknowledged alerts when date is cleared
    const feb29AckAlert = feb29Active.find((a) => a.windowDays === 30)!;
    const feb29AckRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/warranty-alerts/${feb29AckAlert.id}/acknowledge`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(feb29AckRes.statusCode).toBe(200);
    // Simulate out-of-band date removal and confirm evaluateDocumentWarrantyAlerts cancels the acknowledged alert
    await adminPool.query(
      `UPDATE public.documents SET warranty_until = NULL WHERE id = $1::uuid`,
      [feb29DocId],
    );
    const evalCancelledAck = await withScope(
      ctxA,
      (tx) =>
        evaluateDocumentWarrantyAlerts(tx, ctxA, {
          asOf: "2028-02-25",
          documentId: feb29DocId,
        }),
      { pool: appPool },
    );
    expect(evalCancelledAck.cancelledStaleCount).toBe(2);
    const feb29AlertsAfterClear = await app.inject({
      method: "GET",
      url: "/api/v1/documents/warranty-alerts?view=all&includeAcknowledged=true",
      headers: authedReadHeaders(ownerA),
    });
    expect(
      (
        feb29AlertsAfterClear.json() as {
          alerts: Array<{ documentId: string }>;
        }
      ).alerts.some((a) => a.documentId === feb29DocId),
    ).toBe(false);
    // Restore feb29DocId warranty_until for downstream filter assertions
    await adminPool.query(
      `UPDATE public.documents SET warranty_until = '2028-02-29'::date WHERE id = $1::uuid`,
      [feb29DocId],
    );

    // Attempting to acknowledge a cancelled alert returns 409 Conflict
    const ackCancelledRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/warranty-alerts/${oldWarrantyAlerts[0]!.id}/acknowledge`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(ackCancelledRes.statusCode).toBe(409);
    expect((ackCancelledRes.json() as { code: string }).code).toBe(
      "WARRANTY_ALERT_CANCELLED",
    );

    // 9. Deleting document cancels all remaining alerts, hides from search & alerts, and never resurrects!
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/documents/${feb28DocId}`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(delRes.statusCode).toBe(204);

    expect(
      await withScope(ctxA, (tx) => search(tx, "FotoKraków", "all"), {
        pool: appPool,
      }),
    ).toEqual([]);

    const alertsAfterDelete = await app.inject({
      method: "GET",
      url: "/api/v1/documents/warranty-alerts?view=all&includeAcknowledged=true",
      headers: authedReadHeaders(ownerA),
    });
    expect(
      (
        alertsAfterDelete.json() as { alerts: Array<{ documentId: string }> }
      ).alerts.some((a) => a.documentId === feb28DocId),
    ).toBe(false);

    // Re-evaluating after delete must NOT create or resurrect alerts for deleted doc
    const evalDeleted = await withScope(
      ctxA,
      (tx) =>
        evaluateDocumentWarrantyAlerts(tx, ctxA, {
          asOf: "2027-06-15",
          documentId: feb28DocId,
        }),
      { pool: appPool },
    );
    expect(evalDeleted.insertedAlerts).toEqual([]);

    const dbDeletedAlerts = await adminPool.query<{ status: string }>(
      `SELECT status FROM public.document_warranty_alerts WHERE document_id = $1::uuid`,
      [feb28DocId],
    );
    expect(dbDeletedAlerts.rows.every((r) => r.status === "cancelled")).toBe(
      true,
    );

    // Ensure direct helper exports are callable
    expect(typeof acknowledgeDocumentWarrantyAlert).toBe("function");
    expect(typeof searchArchiveDetailed).toBe("function");
    expect(typeof updateDocumentMetadata).toBe("function");
    expect(typeof revokeAndDeleteDocument).toBe("function");
  });

  it("enforces docType/warranty filters, viewer RBAC, module gating, stale-epoch worker cancellation, and tamper-evident audit chain", async () => {
    // Seed a shared bill with an expired warranty and a shared invoice with active warranty
    const expiredBillId = await withScope(
      ctxA,
      (tx) =>
        put(
          tx,
          scopeShared,
          Readable.from([createMinimalPdf("expired-bill")]),
          {
            storage,
            keyring,
            docType: "bill",
            vendorName: "TauronEnergia",
            capturedOn: "2025-05-01",
            currency: "PLN",
            totalMinor: "42000",
            warrantyUntil: "2026-01-15",
            uploadedByUserId: ownerA.userId,
          },
        ),
      { pool: appPool },
    );

    const activeInvoiceId = await withScope(
      ctxA,
      (tx) =>
        put(
          tx,
          scopeShared,
          Readable.from([createMinimalPdf("active-invoice")]),
          {
            storage,
            keyring,
            docType: "invoice",
            vendorName: "SolarPanelPro",
            capturedOn: "2026-08-20",
            currency: "PLN",
            totalMinor: "1500000",
            warrantyUntil: "2029-08-20",
            uploadedByUserId: ownerA.userId,
          },
        ),
      { pool: appPool },
    );

    // Filter by docType=bill & warrantyStatus=expired as of 2026-09-01
    const billRes = await app.inject({
      method: "GET",
      url: "/api/v1/documents/search?view=ours&docType=bill&warrantyStatus=expired&asOf=2026-09-01",
      headers: authedReadHeaders(ownerA),
    });
    expect(billRes.statusCode).toBe(200);
    const billBody = billRes.json() as {
      totalCount: number;
      items: Array<{ document: { id: string; docType: string } }>;
    };
    expect(billBody.items.map((i) => i.document.id)).toEqual([expiredBillId]);

    // Filter by docType=invoice & warrantyStatus=active & date range
    const invRes = await app.inject({
      method: "GET",
      url: "/api/v1/documents/search?view=ours&docType=invoice&warrantyStatus=active&from=2026-08-01&to=2026-08-31&asOf=2026-09-01",
      headers: authedReadHeaders(ownerA),
    });
    expect(invRes.statusCode).toBe(200);
    expect(
      (
        invRes.json() as { items: Array<{ document: { id: string } }> }
      ).items.map((i) => i.document.id),
    ).toEqual([activeInvoiceId]);

    // Viewer C CAN read search & warranty alerts (200, canWrite: false), CANNOT evaluate/acknowledge (403)
    const viewerSearch = await app.inject({
      method: "GET",
      url: "/api/v1/documents/search?q=SolarPanelPro&view=all",
      headers: authedReadHeaders(viewerC),
    });
    expect(viewerSearch.statusCode).toBe(200);
    const viewerSearchBody = viewerSearch.json() as {
      canWrite: boolean;
      items: Array<{ document: { id: string } }>;
    };
    expect(viewerSearchBody.canWrite).toBe(false);
    expect(viewerSearchBody.items.map((i) => i.document.id)).toEqual([
      activeInvoiceId,
    ]);

    const viewerAlerts = await app.inject({
      method: "GET",
      url: "/api/v1/documents/warranty-alerts?view=all",
      headers: authedReadHeaders(viewerC),
    });
    expect(viewerAlerts.statusCode).toBe(200);
    const viewerAlertsBody = viewerAlerts.json() as {
      canWrite: boolean;
      alerts: Array<{ id: string }>;
    };
    expect(viewerAlertsBody.canWrite).toBe(false);

    const viewerEval = await app.inject({
      method: "POST",
      url: "/api/v1/documents/warranty-alerts/evaluate",
      headers: authedWriteHeaders(viewerC),
      payload: { asOf: "2028-02-25" },
    });
    expect(viewerEval.statusCode).toBe(403);

    const anyAlertId = viewerAlertsBody.alerts[0]?.id;
    expect(anyAlertId).toBeTruthy();
    const viewerAck = await app.inject({
      method: "POST",
      url: `/api/v1/documents/warranty-alerts/${anyAlertId}/acknowledge`,
      headers: authedEmptyWriteHeaders(viewerC),
    });
    expect(viewerAck.statusCode).toBe(403);

    // Direct domain RBAC guard for Viewer C
    await expect(
      withScope(
        ctxC,
        (tx) => evaluateDocumentWarrantyAlerts(tx, ctxC, { asOf: "2028-02-25" }),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });

    // Warranty filter expiring_7 / expiring_30 & hasWarranty=false
    const exp7Res = await app.inject({
      method: "GET",
      url: "/api/v1/documents/search?view=ours&warrantyStatus=expiring_7&asOf=2028-02-25",
      headers: authedReadHeaders(ownerA),
    });
    expect(exp7Res.statusCode).toBe(200);
    expect(
      (exp7Res.json() as { items: Array<{ document: { vendorName: string } }> })
        .items.map((i) => i.document.vendorName),
    ).toContain("DisplayLab");

    const noWarrantyRes = await app.inject({
      method: "GET",
      url: "/api/v1/documents/search?view=ours&hasWarranty=false",
      headers: authedReadHeaders(ownerA),
    });
    expect(noWarrantyRes.statusCode).toBe(200);
    expect(
      (
        noWarrantyRes.json() as {
          items: Array<{
            document: {
              warrantyUntil: string | null;
              statutoryWarrantyUntil: string | null;
            };
          }>;
        }
      ).items.every(
        (i) =>
          i.document.warrantyUntil === null &&
          i.document.statutoryWarrantyUntil === null,
      ),
    ).toBe(true);

    // Verify globally registered worker handlers execute cleanly without custom handlers override
    const globalReindexJob = await enqueueJob(
      DOCUMENT_REINDEX_JOB_KIND,
      activeInvoiceId,
      `global-reg-${crypto.randomUUID()}`,
      {
        ctx: ctxA,
        pool: appPool,
        scope: scopeShared,
        moduleKey: "receipts_invoices",
      },
    );
    const globalRun = await runJobWithResult(globalReindexJob.id, {
      pool: workerPool,
      bootstrapDb: bootstrapPool,
    });
    expect(globalRun.outcome).toBe("completed");

    // Module disabled: reads still work (200, moduleEnabled: false); writes blocked (403 MODULE_DISABLED)
    await setWorkspaceModules(["household"]);

    const disabledSearch = await app.inject({
      method: "GET",
      url: "/api/v1/documents/search?q=SolarPanelPro&view=all",
      headers: authedReadHeaders(ownerA),
    });
    expect(disabledSearch.statusCode).toBe(200);
    expect(
      (disabledSearch.json() as { moduleEnabled: boolean; totalCount: number })
        .moduleEnabled,
    ).toBe(false);
    expect(
      (disabledSearch.json() as { moduleEnabled: boolean; totalCount: number })
        .totalCount,
    ).toBe(1);

    const disabledAlerts = await app.inject({
      method: "GET",
      url: "/api/v1/documents/warranty-alerts?view=all",
      headers: authedReadHeaders(ownerA),
    });
    expect(disabledAlerts.statusCode).toBe(200);
    expect(
      (disabledAlerts.json() as { moduleEnabled: boolean }).moduleEnabled,
    ).toBe(false);

    const disabledEval = await app.inject({
      method: "POST",
      url: "/api/v1/documents/warranty-alerts/evaluate",
      headers: authedWriteHeaders(ownerA),
      payload: { asOf: "2028-02-25" },
    });
    expect(disabledEval.statusCode).toBe(403);
    expect((disabledEval.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    const disabledAck = await app.inject({
      method: "POST",
      url: `/api/v1/documents/warranty-alerts/${anyAlertId}/acknowledge`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(disabledAck.statusCode).toBe(403);
    expect((disabledAck.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    // Re-enable module and verify stale-epoch worker cancellation after member demotion
    await setWorkspaceModules(["receipts_invoices", "household"]);
    const memberReindexJob = await enqueueJob(
      DOCUMENT_REINDEX_JOB_KIND,
      activeInvoiceId,
      `epoch-test-${crypto.randomUUID()}`,
      {
        ctx: ctxB,
        pool: appPool,
        scope: scopeShared,
        moduleKey: "receipts_invoices",
      },
    );
    await changeMemberRole(ctxA, memberB.userId, "viewer", {
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    const staleEpochRun = await runJobWithResult(memberReindexJob.id, {
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      handlers: {
        [DOCUMENT_REINDEX_JOB_KIND]: createDocumentReindexJobHandler(),
      },
    });
    expect(staleEpochRun.outcome).toBe("cancelled");

    // Verify tamper-evident audit chain integrity and recorded warranty alert audit actions
    const auditChain = await verifyAuditChain({ db: auditPool, keyring });
    expect(auditChain.ok).toBe(true);
    const auditActions = await auditPool.query<{ action: string }>(
      `SELECT DISTINCT action FROM public.audit_events WHERE action LIKE 'document.warranty_%'`,
    );
    const actionSet = new Set(auditActions.rows.map((r) => r.action));
    expect(actionSet.has(AUDIT_ACTIONS.DOCUMENT_WARRANTY_ALERT_ACKNOWLEDGE)).toBe(
      true,
    );
    expect(actionSet.has(AUDIT_ACTIONS.DOCUMENT_WARRANTY_ALERTS_EVALUATE)).toBe(
      true,
    );
  });
});
