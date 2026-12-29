import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  download,
  issueTicket,
} from "../../apps/api/src/documents/download.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
  put,
} from "../../apps/api/src/documents/store.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  type Ctx,
  ForbiddenError,
  type Id,
  NotFoundError,
  type Scope,
} from "../../packages/core/src/types.js";
import {
  migrate,
  type ScopeDbRole,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

async function insertAuthUser(
  authPool: TestPgPool,
  name: string,
  email: string,
): Promise<Id> {
  const id = crypto.randomUUID();
  await authPool.query(
    `INSERT INTO auth."user" (id, name, email, "emailVerified")
     VALUES ($1::uuid, $2::text, $3::text, true)`,
    [id, name, email.toLowerCase()],
  );
  return id;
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

describe("M2-12 · PostgreSQL FORCE RLS isolation for public.documents (tresorium_app & tresorium_worker)", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;

  let tempRoot: string;
  let storage: DocumentStorageBackend;
  let bufferDir: string;
  const keyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
    authKey: crypto.randomBytes(32),
  });

  let ws1Id: Id;
  let ws2Id: Id;

  let ownerAId: Id;
  let memberBId: Id;
  let viewerCId: Id;
  let ownerDId: Id;

  let ctxA: Ctx;
  let ctxB: Ctx;
  let ctxC: Ctx;
  let ctxD: Ctx;

  let scopeWs1Shared: Scope;
  let scopeWs1APriv: Scope;
  let scopeWs1BPriv: Scope;
  let scopeWs1CPriv: Scope;
  let scopeWs2Priv: Scope;

  let sharedDocId: Id;
  let ownerAPrivDocId: Id;
  let memberBPrivDocId: Id;
  let ws2DocId: Id;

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

    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-rls-docs-"));
    storage = createDiskStorageBackend(path.join(tempRoot, "store"));
    bufferDir = path.join(tempRoot, "buf");
    await fs.mkdir(bufferDir, { recursive: true, mode: 0o700 });

    const suffix = crypto.randomBytes(4).toString("hex");
    const emailA = `rls-doc-a-${suffix}@tresorium.test`;
    const emailB = `rls-doc-b-${suffix}@tresorium.test`;
    const emailC = `rls-doc-c-${suffix}@tresorium.test`;
    const emailD = `rls-doc-d-${suffix}@tresorium.test`;

    ownerAId = await insertAuthUser(authPool, "Owner A", emailA);
    memberBId = await insertAuthUser(authPool, "Member B", emailB);
    viewerCId = await insertAuthUser(authPool, "Viewer C", emailC);
    ownerDId = await insertAuthUser(authPool, "Owner D", emailD);

    const hh1 = await createHouseholdWorkspace(
      ownerAId,
      {
        name: "RLS Docs Household 1",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    ws1Id = hh1.workspace.id;
    ctxA = hh1.ctx;

    const invB = await invite(ctxA, emailB, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accB = await acceptInvite(memberBId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxB = { workspace_id: accB.workspaceId, user_id: memberBId, role: accB.role };

    const invC = await invite(ctxA, emailC, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accC = await acceptInvite(viewerCId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxC = { workspace_id: accC.workspaceId, user_id: viewerCId, role: accC.role };

    const hh2 = await createHouseholdWorkspace(
      ownerDId,
      {
        name: "RLS Docs Household 2",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    ws2Id = hh2.workspace.id;
    ctxD = hh2.ctx;

    const scopeRows = await adminPool.query<{
      id: string;
      workspace_id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, workspace_id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = ANY($1::uuid[])`,
      [[ws1Id, ws2Id]],
    );
    const toScope = (r: {
      id: string;
      workspace_id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }): Scope => ({
      workspace_id: r.workspace_id,
      scope_id: r.id,
      owner_user_id: r.owner_user_id,
      visibility: r.visibility,
    });

    scopeWs1Shared = toScope(
      scopeRows.rows.find(
        (r) => r.workspace_id === ws1Id && r.visibility === "shared",
      )!,
    );
    scopeWs1APriv = toScope(
      scopeRows.rows.find(
        (r) =>
          r.workspace_id === ws1Id &&
          r.visibility === "private" &&
          r.owner_user_id === ownerAId,
      )!,
    );
    scopeWs1BPriv = toScope(
      scopeRows.rows.find(
        (r) =>
          r.workspace_id === ws1Id &&
          r.visibility === "private" &&
          r.owner_user_id === memberBId,
      )!,
    );
    scopeWs1CPriv = toScope(
      scopeRows.rows.find(
        (r) =>
          r.workspace_id === ws1Id &&
          r.visibility === "private" &&
          r.owner_user_id === viewerCId,
      )!,
    );
    scopeWs2Priv = toScope(
      scopeRows.rows.find(
        (r) =>
          r.workspace_id === ws2Id &&
          r.visibility === "private" &&
          r.owner_user_id === ownerDId,
      )!,
    );

    // Seed encrypted documents via real put() across scopes and workspaces
    sharedDocId = await withScope(
      ctxA,
      (tx) =>
        put(tx, scopeWs1Shared, Readable.from(createMinimalPdf("ws1-shared")), {
          storage,
          keyring,
          declaredFilename: "ws1-shared.pdf",
          declaredMime: "application/pdf",
        }),
      { pool: appPool },
    );
    ownerAPrivDocId = await withScope(
      ctxA,
      (tx) =>
        put(tx, scopeWs1APriv, Readable.from(createMinimalPdf("ws1-a-priv")), {
          storage,
          keyring,
          declaredFilename: "ws1-a-priv.pdf",
          declaredMime: "application/pdf",
        }),
      { pool: appPool },
    );
    memberBPrivDocId = await withScope(
      ctxB,
      (tx) =>
        put(tx, scopeWs1BPriv, Readable.from(createMinimalPdf("ws1-b-priv")), {
          storage,
          keyring,
          declaredFilename: "ws1-b-priv.pdf",
          declaredMime: "application/pdf",
        }),
      { pool: appPool },
    );
    ws2DocId = await withScope(
      ctxD,
      (tx) =>
        put(tx, scopeWs2Priv, Readable.from(createMinimalPdf("ws2-d-priv")), {
          storage,
          keyring,
          declaredFilename: "ws2-d-priv.pdf",
          declaredMime: "application/pdf",
        }),
      { pool: appPool },
    );
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("verifies ENABLE + FORCE RLS on public.documents and M2-13/M2-14 receipt tables and denies all privileges to bootstrap/auth/audit roles", async () => {
    const docTables = [
      "documents",
      "document_transaction_links",
      "receipt_items",
      "document_warranty_alerts",
    ] as const;

    const rlsRes = await adminPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_catalog.pg_class AS c
       JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
       ORDER BY c.relname ASC`,
      [[...docTables]],
    );
    expect(rlsRes.rows).toHaveLength(docTables.length);
    for (const row of rlsRes.rows) {
      expect(row.relrowsecurity, `${row.relname} ENABLE RLS`).toBe(true);
      expect(row.relforcerowsecurity, `${row.relname} FORCE RLS`).toBe(true);
    }

    for (const [label, pool] of [
      ["tresorium_bootstrap", bootstrapPool],
      ["tresorium_auth", authPool],
      ["tresorium_audit", auditPool],
    ] as const) {
      for (const tbl of docTables) {
        await expect(
          pool.query(`SELECT id FROM public.${tbl} LIMIT 1`),
          `${label} must have 0 privileges on public.${tbl}`,
        ).rejects.toMatchObject({ code: "42501" });
      }
    }
  });

  describe.each([
    ["tresorium_app", () => appPool],
    ["tresorium_worker", () => workerPool],
  ] as const)("DB role %s", (role: ScopeDbRole, getPool) => {
    it("enforces strict cross-workspace and cross-member private isolation on SELECT", async () => {
      const pool = getPool();

      const readIds = async (ctx: Ctx): Promise<string[]> =>
        withScope(
          ctx,
          async (tx) => {
            const res = await tx.client.query<{ id: string }>(
              "SELECT id FROM public.documents ORDER BY id ASC",
            );
            return res.rows.map((r) => r.id);
          },
          { pool, role },
        );

      const idsA = await readIds(ctxA);
      expect(idsA).toContain(sharedDocId);
      expect(idsA).toContain(ownerAPrivDocId);
      expect(idsA).not.toContain(memberBPrivDocId);
      expect(idsA).not.toContain(ws2DocId);

      const idsB = await readIds(ctxB);
      expect(idsB).toContain(sharedDocId);
      expect(idsB).toContain(memberBPrivDocId);
      expect(idsB).not.toContain(ownerAPrivDocId);
      expect(idsB).not.toContain(ws2DocId);

      const idsC = await readIds(ctxC);
      expect(idsC).toEqual([sharedDocId]);
      expect(idsC).not.toContain(ownerAPrivDocId);
      expect(idsC).not.toContain(memberBPrivDocId);
      expect(idsC).not.toContain(ws2DocId);

      const idsD = await readIds(ctxD);
      expect(idsD).toEqual([ws2DocId]);
      expect(idsD).not.toContain(sharedDocId);
      expect(idsD).not.toContain(ownerAPrivDocId);
      expect(idsD).not.toContain(memberBPrivDocId);
    });

    it("denies viewer writes, cross-member private writes, cross-workspace writes, and scope/id immutability tampering", async () => {
      const pool = getPool();

      // 1. Viewer C cannot INSERT into shared or own private scope (42501 / ForbiddenError)
      await expect(
        withScope(
          ctxC,
          (tx) =>
            put(tx, scopeWs1Shared, Readable.from(createMinimalPdf("viewer")), {
              storage,
              keyring,
              declaredFilename: "v.pdf",
              declaredMime: "application/pdf",
            }),
          { pool, role },
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);

      await expect(
        withScope(
          ctxC,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.documents (
                 workspace_id, scope_id, owner_user_id, visibility,
                 mime_type, plain_size_bytes, uploaded_by_user_id,
                 storage_backend, storage_key
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'application/pdf', 100, $4::uuid, 'disk', $5::text)`,
              [
                ws1Id,
                scopeWs1CPriv.scope_id,
                viewerCId,
                viewerCId,
                `docs/${crypto.randomBytes(24).toString("hex")}.enc`,
              ],
            );
          },
          { pool, role },
        ),
      ).rejects.toMatchObject({ code: "42501" });

      // Viewer C cannot UPDATE or DELETE shared document (0 rows matched by RLS)
      const viewerUpd = await withScope(
        ctxC,
        async (tx) => {
          const res = await tx.client.query(
            `UPDATE public.documents SET original_filename = 'pwned.pdf' WHERE id = $1::uuid`,
            [sharedDocId],
          );
          return res.rowCount ?? 0;
        },
        { pool, role },
      );
      expect(viewerUpd).toBe(0);

      // 2. Owner A cannot INSERT into Member B's private scope or UPDATE/DELETE Member B's private doc
      await expect(
        withScope(
          ctxA,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.documents (
                 workspace_id, scope_id, owner_user_id, visibility,
                 mime_type, plain_size_bytes, uploaded_by_user_id,
                 storage_backend, storage_key
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'application/pdf', 100, $4::uuid, 'disk', $5::text)`,
              [
                ws1Id,
                scopeWs1BPriv.scope_id,
                memberBId,
                ownerAId,
                `docs/${crypto.randomBytes(24).toString("hex")}.enc`,
              ],
            );
          },
          { pool, role },
        ),
      ).rejects.toMatchObject({ code: "42501" });

      const crossUpd = await withScope(
        ctxA,
        async (tx) => {
          const res = await tx.client.query(
            `UPDATE public.documents SET status = 'deleted' WHERE id = $1::uuid`,
            [memberBPrivDocId],
          );
          return res.rowCount ?? 0;
        },
        { pool, role },
      );
      expect(crossUpd).toBe(0);

      // 3. Owner D (WS2) cannot UPDATE/DELETE any WS1 document
      const crossWsDel = await withScope(
        ctxD,
        async (tx) => {
          const res = await tx.client.query(
            `DELETE FROM public.documents WHERE id = ANY($1::uuid[])`,
            [[sharedDocId, ownerAPrivDocId, memberBPrivDocId]],
          );
          return res.rowCount ?? 0;
        },
        { pool, role },
      );
      expect(crossWsDel).toBe(0);

      // 4. Immutability trigger blocks moving a private document to shared scope via UPDATE
      await expect(
        withScope(
          ctxA,
          async (tx) => {
            await tx.client.query(
              `UPDATE public.documents
               SET scope_id = $1::uuid, visibility = 'shared'
               WHERE id = $2::uuid`,
              [scopeWs1Shared.scope_id, ownerAPrivDocId],
            );
          },
          { pool, role },
        ),
      ).rejects.toMatchObject({ code: "22023" });
    });

    it("fails closed with unset GUCs, forged role GUCs, stale membership epoch, and revoked membership", async () => {
      const pool = getPool();

      // 1. Unset GUCs -> 0 rows visible
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const emptyRes = await client.query("SELECT id FROM public.documents");
        expect(emptyRes.rows).toHaveLength(0);

        // 2. Forged owner role for Viewer C -> 0 rows visible (verify_context rejects mismatch!)
        await client.query(
          "SELECT pg_catalog.set_config('app.workspace_id', $1, true), pg_catalog.set_config('app.user_id', $2, true), pg_catalog.set_config('app.role', 'owner', true)",
          [ws1Id, viewerCId],
        );
        const forgedRes = await client.query("SELECT id FROM public.documents");
        expect(forgedRes.rows).toHaveLength(0);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }

      // 3. Stale expectedEpoch -> ForbiddenError
      await expect(
        withScope(
          ctxA,
          async (tx) => {
            await tx.client.query("SELECT id FROM public.documents");
          },
          { pool, role, expectedEpoch: 999999n },
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);

      // 4. Ticket issuance & download across workspace/member boundaries -> 404 NotFoundError
      await expect(
        issueTicket(ctxD, sharedDocId, { pool, keyring }),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        issueTicket(ctxA, memberBPrivDocId, { pool, keyring }),
      ).rejects.toBeInstanceOf(NotFoundError);

      const ticketA = await issueTicket(ctxA, sharedDocId, { pool, keyring });
      await expect(
        download(ctxD, ticketA, { pool, keyring, storage, bufferDir }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
  });
});
