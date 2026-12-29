import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../../apps/api/src/audit.js";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import { syncIssueTermsCatalog } from "../../apps/api/src/bonds.js";
import {
  createDiskStorageBackend,
  put as putDocument,
} from "../../apps/api/src/documents/store.js";
import {
  exportAll,
  replayWealthDaysFromExport,
} from "../../apps/api/src/export.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { syncMacroSeriesToDb } from "../../apps/api/src/macro.js";
import {
  getRestoreSections,
  planRestore,
  pruneRestorableModuleCandidates,
  RESTORE_MAX_ARCHIVE_BYTES,
  RESTORE_MAX_ENTRIES,
  RESTORE_MAX_UNCOMPRESSED_BYTES,
  RESTORE_SECTIONS,
  restoreArchive,
  type RestorePlan,
} from "../../apps/api/src/restore.js";
import { planRollback, reverseBatch } from "../../apps/api/src/rollback.js";
import {
  requireFreshExport,
  verifyLiveMembershipEpoch,
} from "../../apps/api/src/sensitiveExport.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  ApiErrorSchema,
  type ExportManifestDto,
  RestorePlanSchema,
} from "../../packages/contracts/src/http.js";
import { buildOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import {
  ConflictError,
  type Ctx,
  type Day,
  ForbiddenError,
  type Id,
  MODULE_KEYS,
  type Quote,
  reconcileDetailed,
  type Scope,
  ValidationError,
} from "../../packages/core/src/index.js";
import { loadVerifiedRepoMacroSnapshot } from "../../packages/country-packs/pl/macro.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import legacyFixture from "../fixtures/m3v2/legacy.json" with { type: "json" };
import { loadWebLocaleNamespaces } from "../locales.js";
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

async function collectAsyncIterable(
  iterable: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function unzipAllBinaryEntries(
  zipBytes: Uint8Array,
): Promise<Map<string, Uint8Array>> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    const out = new Map<string, Uint8Array>();
    for (const entry of entries) {
      if (entry.directory || !entry.getData) continue;
      const writer = new Uint8ArrayWriter();
      const data = await entry.getData(writer);
      out.set(entry.filename, data);
    }
    return out;
  } finally {
    await reader.close();
  }
}

async function zipEntries(
  entries: ReadonlyArray<{ readonly name: string; readonly data: Uint8Array | string }>,
): Promise<Uint8Array> {
  const writer = new Uint8ArrayWriter();
  const zipWriter = new ZipWriter(writer, { bufferedWrite: true });
  for (const entry of entries) {
    const bytes =
      typeof entry.data === "string"
        ? new Uint8Array(Buffer.from(entry.data, "utf8"))
        : entry.data;
    await zipWriter.add(entry.name, new Uint8ArrayReader(bytes));
  }
  await zipWriter.close();
  return writer.getData();
}

/**
 * Builds a raw uncompressed (STORED) ZIP archive allowing duplicate entry paths
 * in the central directory so duplicate-path validation can be tested faithfully.
 */
function buildRawZipWithExactEntries(
  entries: ReadonlyArray<{ readonly name: string; readonly data: Uint8Array }>,
): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array): number => {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.byteLength; i++) {
      crc = crcTable[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = Buffer.from(entry.data);
    const crc = crc32(entry.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(0, 8); // stored
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.byteLength, 18);
    localHeader.writeUInt32LE(dataBuf.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.byteLength, 20);
    centralHeader.writeUInt32LE(dataBuf.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.byteLength + nameBuf.byteLength + dataBuf.byteLength;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, centralBuf, eocd]));
}

function buildMultipartPayload(params: {
  readonly file: Uint8Array;
  readonly filename?: string;
  readonly fields?: Readonly<Record<string, string>>;
}): { readonly body: Buffer; readonly contentType: string } {
  const boundary = `----TresoriumRestore${crypto.randomBytes(8).toString("hex")}`;
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(params.fields ?? {})) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        "utf8",
      ),
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${params.filename ?? "archive.zip"}"\r\nContent-Type: application/zip\r\n\r\n`,
      "utf8",
    ),
  );
  chunks.push(Buffer.from(params.file));
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function createMinimalValidPdfBuffer(marker: string): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n% ${marker}\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`,
    "utf8",
  );
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const out: string[] = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await listFilesRecursive(full)));
      } else {
        out.push(full);
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function buildLegacy100Archive(): Promise<Uint8Array> {
  const manifestFiles: Array<{
    path: string;
    sha256: string;
    bytes: number;
    rows: number;
  }> = [];
  const entries: Array<{ name: string; data: Uint8Array }> = [];

  for (const [tableName, rows] of Object.entries(legacyFixture.tables)) {
    const jsonBytes = Buffer.from(`${JSON.stringify(rows, null, 2)}\n`, "utf8");
    const sha256 = crypto.createHash("sha256").update(jsonBytes).digest("hex");
    entries.push({ name: `${tableName}.json`, data: new Uint8Array(jsonBytes) });
    manifestFiles.push({
      path: `${tableName}.json`,
      sha256,
      bytes: jsonBytes.byteLength,
      rows: rows.length,
    });
  }

  // Legacy 1.0.0 manifest WITHOUT wealth or extensions.m3v2
  const manifest = {
    schemaVersion: legacyFixture.schemaVersion,
    format: legacyFixture.format,
    view: legacyFixture.view,
    exportedAt: legacyFixture.exportedAt,
    workspaceId: legacyFixture.workspaceId,
    workspaceKind: legacyFixture.workspaceKind,
    baseCurrency: legacyFixture.baseCurrency,
    timezone: legacyFixture.timezone,
    country: legacyFixture.country,
    enabledModules: legacyFixture.enabledModules,
    documentsIncluded: false,
    documentsNote: "M1 legacy export without documents",
    files: manifestFiles,
  };
  entries.push({
    name: "manifest.json",
    data: new Uint8Array(
      Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
    ),
  });

  return zipEntries(entries);
}

describe("M3v2-02 · Portable Manifest Extensions & Safe Visible Archive Restore", () => {
  const origin = "http://localhost:3122";
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: KekKeyring;
  let storageDir: string;
  let bufferDir: string;
  let app: Awaited<ReturnType<typeof buildServer>>;

  interface UserSession {
    readonly userId: Id;
    readonly email: string;
    readonly password: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  async function signUpSession(name: string): Promise<UserSession> {
    const email = `restore-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `RestorePass!-${crypto.randomBytes(6).toString("hex")}`;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { name, email, password },
    });
    expect(res.statusCode).toBe(200);
    const jar = extractSetCookies(res.headers["set-cookie"]);
    const userId = (res.json() as { user: { id: string } }).user.id;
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
      password,
      cookie: toCookieHeader(jar),
      csrfToken,
    };
  }

  async function reauthenticateSession(user: UserSession): Promise<void> {
    const res = await app.inject({
      method: "POST",
      url: "/api/security/reauthenticate",
      headers: {
        origin,
        cookie: user.cookie,
        "x-csrf-token": user.csrfToken,
        "content-type": "application/json",
      },
      payload: { password: user.password },
    });
    expect(res.statusCode).toBe(200);
  }

  async function loadScope(
    workspaceId: Id,
    visibility: "shared" | "private",
    ownerUserId?: Id,
  ): Promise<Scope> {
    const res = ownerUserId
      ? await adminPool.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid AND visibility = $2::text AND owner_user_id = $3::uuid
           LIMIT 1`,
          [workspaceId, visibility, ownerUserId],
        )
      : await adminPool.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid AND visibility = $2::text
           LIMIT 1`,
          [workspaceId, visibility],
        );
    const row = res.rows[0]!;
    return {
      workspace_id: row.workspace_id,
      scope_id: row.id,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );

    await syncIssueTermsCatalog(workerPool);
    const repoMacro = loadVerifiedRepoMacroSnapshot();
    await syncMacroSeriesToDb(workerPool, repoMacro.cpiObservations, {
      country: "PL",
      sourceSha256: repoMacro.cpiSha256,
      useWorkerRole: false,
    });
    await syncMacroSeriesToDb(workerPool, repoMacro.referenceObservations, {
      country: "PL",
      sourceSha256: repoMacro.referenceSha256,
      useWorkerRole: false,
    });

    storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-restore-docs-"));
    bufferDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-restore-buf-"));
    const storage = createDiskStorageBackend(storageDir);

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      workerPool,
      verifyMigrations: true,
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
    await app.ready();
  }, 90_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (storageDir) {
      await fs.rm(storageDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (bufferDir) {
      await fs.rm(bufferDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it("restore_visible_archive: restores M3 archive with -4299n entry, remaps all UUIDs by FK graph, recalculates wealth_days matching original.days, enforces 422/409/403, reauth, PAT denial, and cleans up files on rollback", async () => {
    // Static registry & limits sanity checks
    expect(RESTORE_MAX_ARCHIVE_BYTES).toBe(256 * 1024 * 1024);
    expect(RESTORE_MAX_UNCOMPRESSED_BYTES).toBe(1024 * 1024 * 1024);
    expect(RESTORE_MAX_ENTRIES).toBe(20_000);
    expect(RESTORE_SECTIONS.length).toBeGreaterThanOrEqual(40);
    expect(typeof requireFreshExport).toBe("function");

    // 1. Create source household workspace with owner, member, viewer
    const srcOwner = await signUpSession("Source Owner");
    const srcMember = await signUpSession("Source Member");
    const srcViewer = await signUpSession("Source Viewer");

    const srcHh = await createHouseholdWorkspace(
      srcOwner.userId,
      {
        name: "Source Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const srcWsId = srcHh.workspace.id;
    const srcOwnerCtx: Ctx = srcHh.ctx;

    const invMember = await invite(srcOwnerCtx, srcMember.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(srcMember.userId, invMember, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    const invViewer = await invite(srcOwnerCtx, srcViewer.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(srcViewer.userId, invViewer, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    const srcWriteHeaders = (user: UserSession) => ({
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": srcWsId,
      "idempotency-key": `src-${crypto.randomUUID()}`,
      "content-type": "application/json",
    });

    // Enable modules (including ai_assistant to prove restore does NOT auto-activate AI!)
    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: srcWriteHeaders(srcOwner),
      payload: {
        enabledModules: [
          "budgets",
          "goals",
          "receipts_invoices",
          "investments_net_worth",
          "household",
          "country_packs",
          "ai_assistant",
        ],
      },
    });
    expect(modRes.statusCode).toBe(200);

    // Seed shared & owner-private accounts
    const sharedAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: srcWriteHeaders(srcOwner),
      payload: {
        name: "Household Main PLN",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "500000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(sharedAccRes.statusCode).toBe(201);
    const srcSharedAccId = sharedAccRes.json().account.id as string;

    const privAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: srcWriteHeaders(srcOwner),
      payload: {
        name: "Owner Private Vault",
        kind: "savings",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "120000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(privAccRes.statusCode).toBe(201);
    const srcPrivAccId = privAccRes.json().account.id as string;

    // Seed member private account (MUST NOT appear in owner's export or restored target!)
    const memberPrivAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: srcWriteHeaders(srcMember),
      payload: {
        name: "Member Secret Stash",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "999999",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(memberPrivAccRes.statusCode).toBe(201);
    const memberSecretAccId = memberPrivAccRes.json().account.id as string;

    // Parent & child category hierarchy (tests self-FK topological restore!)
    const parentCatRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: srcWriteHeaders(srcOwner),
      payload: { name: "Home", kind: "expense", visibility: "shared" },
    });
    expect(parentCatRes.statusCode).toBe(201);
    const srcParentCatId = parentCatRes.json().category.id as string;

    const childCatRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: srcWriteHeaders(srcOwner),
      payload: {
        name: "Groceries",
        kind: "expense",
        visibility: "shared",
        parentCategoryId: srcParentCatId,
      },
    });
    expect(childCatRes.statusCode).toBe(201);
    const srcChildCatId = childCatRes.json().category.id as string;

    // Seed the exact -4299n transaction required by the brief + an owner-private transaction!
    const txNeg4299Res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: srcWriteHeaders(srcOwner),
      payload: {
        accountId: srcSharedAccId,
        bookedOn: "2026-01-03",
        amountMinor: (-4299n).toString(10),
        payee: "Biedronka",
        title: "Zakupy codzienne",
        categoryId: srcChildCatId,
      },
    });
    expect(txNeg4299Res.statusCode).toBe(201);
    const srcTxNeg4299Id = txNeg4299Res.json().transaction.id as string;

    const privTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: srcWriteHeaders(srcOwner),
      payload: {
        accountId: srcPrivAccId,
        bookedOn: "2026-01-04",
        amountMinor: "15000",
        payee: "Premia prywatna",
        title: "Wpływ prywatny",
      },
    });
    expect(privTxRes.statusCode).toBe(201);
    const srcPrivTxId = privTxRes.json().transaction.id as string;

    // Seed a real encrypted PDF document + link to -4299n transaction
    const srcSharedScope = await loadScope(srcWsId, "shared");
    const pdfBytes = createMinimalValidPdfBuffer("restore-e2e-receipt-4299");
    const storage = createDiskStorageBackend(storageDir);
    const srcDocId = await withScope(
      srcOwnerCtx,
      async (tx) => {
        const docId = await putDocument(tx, srcSharedScope, Readable.from(pdfBytes), {
          storage,
          keyring,
          docType: "receipt",
          declaredFilename: "paragon-4299.pdf",
          declaredMime: "application/pdf",
          originalFilename: "paragon-4299.pdf",
          capturedOn: "2026-01-03",
          currency: "PLN",
          totalMinor: "4299",
          vendorName: "Biedronka",
        });
        await tx.client.query(
          `INSERT INTO public.document_transaction_links (
             workspace_id, scope_id, owner_user_id, visibility,
             document_id, transaction_id, allocated_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid, 4299)`,
          [
            srcSharedScope.workspace_id,
            srcSharedScope.scope_id,
            srcSharedScope.owner_user_id,
            srcSharedScope.visibility,
            docId,
            srcTxNeg4299Id,
          ],
        );
        return docId;
      },
      { pool: appPool },
    );

    // Seed an IKE portfolio + trade + manual_csv quotes so wealth + instruments + lots round-trip
    const pfRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: srcWriteHeaders(srcOwner),
      payload: {
        name: "Household IKE",
        taxWrapper: "ike",
        assetClass: "etf",
        currency: "PLN",
        visibility: "shared",
        settlementAccountId: srcSharedAccId,
      },
    });
    expect(pfRes.statusCode).toBe(201);
    const srcPortfolioId = pfRes.json().portfolio.id as string;

    const tradeRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: srcWriteHeaders(srcOwner),
      payload: {
        portfolioId: srcPortfolioId,
        instrument: {
          symbol: "ETFPL",
          mic: "XWAR",
          isin: "PLBETAETF001",
          kind: "etf",
          currency: "PLN",
          scale: 4,
          name: "Beta ETF WIG20",
        },
        kind: "buy",
        occurredAt: "2026-01-02T10:00:00.000Z",
        taxDay: "2026-01-02",
        quantity: { atoms: "100000", scale: 4 },
        gross: { minor: "100000", currency: "PLN" },
        fee: { minor: "0", currency: "PLN" },
      },
    });
    expect(tradeRes.statusCode).toBe(201);

    const recomputeLotsRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${srcPortfolioId}/lots/recompute`,
      headers: srcWriteHeaders(srcOwner),
      payload: {},
    });
    expect(recomputeLotsRes.statusCode).toBe(200);

    const csvQuotesRes = await app.inject({
      method: "POST",
      url: "/api/v1/quotes/import-csv",
      headers: srcWriteHeaders(srcOwner),
      payload: {
        visibility: "shared",
        csvText: [
          "day,instrument,currency,price,basis",
          "2026-01-02,equity:XWAR:ETFPL,PLN,10.00,raw",
          "2026-01-05,equity:XWAR:ETFPL,PLN,10.50,raw",
        ].join("\n"),
      },
    });
    expect(csvQuotesRes.statusCode).toBe(201);

    // Run wealth backfill & publish on source workspace for 2026-01-01..2026-01-05
    const bfFrom: Day = "2026-01-01";
    const bfTo: Day = "2026-01-05";
    const srcPrivScope = await loadScope(srcWsId, "private", srcOwner.userId);
    for (const sc of [srcSharedScope, srcPrivScope]) {
      const runId = await backfill(srcOwnerCtx, sc, bfFrom, bfTo, {
        pool: appPool,
        workerPool,
      });
      await publish(runId, { ctx: srcOwnerCtx, pool: appPool });
    }

    // Export visible archive as srcOwner
    const originalZip = await collectAsyncIterable(
      exportAll(srcOwnerCtx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        documentStorage: storage,
        documentBufferDir: bufferDir,
      }),
    );
    const originalDigest = crypto
      .createHash("sha256")
      .update(originalZip)
      .digest("hex");
    const originalEntries = await unzipAllBinaryEntries(originalZip);

    // Check manifest.wealth.version = "wealth.v1" + schemaVersion = "1.0.0" + extensions.m3v2
    const originalManifest = JSON.parse(
      Buffer.from(originalEntries.get("manifest.json")!).toString("utf8"),
    ) as ExportManifestDto;
    expect(originalManifest.schemaVersion).toBe("1.0.0");
    expect(originalManifest.wealth.version).toBe("wealth.v1");
    expect(originalManifest.wealth.extensions?.m3v2).toBeDefined();
    expect(originalManifest.wealth.extensions?.m3v2?.version).toBe(1);
    expect(originalManifest.wealth.extensions?.m3v2?.limits).toEqual({
      maxArchiveBytes: RESTORE_MAX_ARCHIVE_BYTES,
      maxUncompressedBytes: RESTORE_MAX_UNCOMPRESSED_BYTES,
      maxEntries: RESTORE_MAX_ENTRIES,
    });
    expect(originalManifest.wealth.extensions?.m3v2?.sections).toContain(
      "transactions",
    );
    expect(originalManifest.wealth.extensions?.m3v2?.sections).toContain(
      "documents",
    );
    const m3v2Limitations =
      originalManifest.wealth.extensions?.m3v2?.limitations ?? [];
    expect(m3v2Limitations.length).toBeGreaterThanOrEqual(5);
    expect(m3v2Limitations.some((l) => /Personal Access Tokens/i.test(l))).toBe(
      true,
    );
    expect(m3v2Limitations.some((l) => /AI settings/i.test(l))).toBe(true);
    expect(m3v2Limitations.some((l) => /bank connections/i.test(l))).toBe(true);
    expect(m3v2Limitations.some((l) => /shared settlement/i.test(l))).toBe(
      true,
    );
    expect(m3v2Limitations.some((l) => /other workspace members/i.test(l))).toBe(
      true,
    );

    const original = replayWealthDaysFromExport(originalEntries);
    expect(original.days.length).toBe(5);

    // 2. Provision EMPTY target household workspace (owned by dstOwner) + dstViewer + dstMember
    const dstOwner = await signUpSession("Target Owner");
    const dstViewer = await signUpSession("Target Viewer");
    const dstHh = await createHouseholdWorkspace(
      dstOwner.userId,
      {
        name: "Empty Target Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const dstWsId = dstHh.workspace.id;
    const dstOwnerCtx: Ctx = dstHh.ctx;

    const dstInvViewer = await invite(dstOwnerCtx, dstViewer.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(dstViewer.userId, dstInvViewer, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    // 3. RBAC & Auth security gates BEFORE restoring
    // 3a. Viewer -> 403 on preview, commit, and direct planRestore
    const viewerPayload = buildMultipartPayload({ file: originalZip });
    const viewerPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/preview",
      headers: {
        origin,
        cookie: dstViewer.cookie,
        "x-csrf-token": dstViewer.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": viewerPayload.contentType,
      },
      payload: viewerPayload.body,
    });
    expect(viewerPreviewRes.statusCode).toBe(403);

    const viewerCommitPayload = buildMultipartPayload({
      file: originalZip,
      fields: { digest: originalDigest },
    });
    const viewerCommitRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/commit",
      headers: {
        origin,
        cookie: dstViewer.cookie,
        "x-csrf-token": dstViewer.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": viewerCommitPayload.contentType,
      },
      payload: viewerCommitPayload.body,
    });
    expect(viewerCommitRes.statusCode).toBe(403);

    await expect(
      planRestore(
        { workspace_id: dstWsId, user_id: dstViewer.userId, role: "viewer" },
        originalZip,
        { pool: appPool },
      ),
    ).rejects.toThrow(ForbiddenError);

    // 3b. PAT with admin:workspace -> 403 SESSION_REQUIRED (never accepts PAT!)
    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": "application/json",
      },
      payload: {
        name: "Owner Admin PAT",
        scopes: ["admin:workspace", "read:export"],
        expiresInDays: 7,
      },
    });
    expect(patRes.statusCode).toBe(201);
    const ownerPat = patRes.json().token as string;

    const patPreviewPayload = buildMultipartPayload({ file: originalZip });
    const patPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/preview",
      headers: {
        authorization: `Bearer ${ownerPat}`,
        "content-type": patPreviewPayload.contentType,
      },
      payload: patPreviewPayload.body,
    });
    expect(patPreviewRes.statusCode).toBe(403);
    expect(ApiErrorSchema.parse(patPreviewRes.json()).code).toBe(
      "SESSION_REQUIRED",
    );

    // 3c. Stale session -> 403 REAUTHENTICATION_REQUIRED until POST /api/security/reauthenticate!
    await authPool.query(
      'UPDATE auth."session" SET "createdAt" = now() - interval \'10 minutes\' WHERE "userId" = $1::uuid',
      [dstOwner.userId],
    );
    const stalePreviewPayload = buildMultipartPayload({ file: originalZip });
    const stalePreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/preview",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": stalePreviewPayload.contentType,
      },
      payload: stalePreviewPayload.body,
    });
    expect(stalePreviewRes.statusCode).toBe(403);
    expect(ApiErrorSchema.parse(stalePreviewRes.json()).code).toBe(
      "REAUTHENTICATION_REQUIRED",
    );

    // Re-authenticate via POST /api/security/reauthenticate -> now fresh!
    await reauthenticateSession(dstOwner);

    // 4. Tampered archives -> 422 and ZERO writes!
    // 4a. Changed hash (modify transactions.json without updating manifest SHA-256)
    const tamperedHashEntries = [...originalEntries.entries()].map(
      ([name, data]) => {
        if (name !== "transactions.json") return { name, data };
        const mutated = Buffer.from(data).toString("utf8").replace("-4299", "-4298");
        return { name, data: new Uint8Array(Buffer.from(mutated, "utf8")) };
      },
    );
    const tamperedHashZip = await zipEntries(tamperedHashEntries);
    const tamperedHashPayload = buildMultipartPayload({
      file: tamperedHashZip,
      fields: {
        digest: crypto.createHash("sha256").update(tamperedHashZip).digest("hex"),
      },
    });
    const tamperedHashRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/commit",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": tamperedHashPayload.contentType,
      },
      payload: tamperedHashPayload.body,
    });
    expect(tamperedHashRes.statusCode).toBe(422);

    // 4b. Duplicate path (two transactions.json entries in ZIP central directory)
    const dupEntries = [
      ...[...originalEntries.entries()].map(([name, data]) => ({ name, data })),
      {
        name: "transactions.json",
        data: originalEntries.get("transactions.json")!,
      },
    ];
    const duplicatePathZip = buildRawZipWithExactEntries(dupEntries);
    const dupPayload = buildMultipartPayload({
      file: duplicatePathZip,
      fields: {
        digest: crypto
          .createHash("sha256")
          .update(duplicatePathZip)
          .digest("hex"),
      },
    });
    const dupRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/commit",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": dupPayload.contentType,
      },
      payload: dupPayload.body,
    });
    expect(dupRes.statusCode).toBe(422);

    // 4c. Foreign / dangling FK (point transactions.json account_id to unknown UUID, with recomputed valid manifest hash!)
    const foreignAccId = crypto.randomUUID();
    const origTxRows = JSON.parse(
      Buffer.from(originalEntries.get("transactions.json")!).toString("utf8"),
    ) as Array<Record<string, unknown>>;
    const foreignFkTxBytes = Buffer.from(
      `${JSON.stringify(
        origTxRows.map((row, idx) =>
          idx === 0 ? { ...row, account_id: foreignAccId } : row,
        ),
        null,
        2,
      )}\n`,
      "utf8",
    );
    const foreignFkManifest = structuredClone(originalManifest);
    const txFileMeta = foreignFkManifest.files.find(
      (f) => f.path === "transactions.json",
    )!;
    txFileMeta.sha256 = crypto
      .createHash("sha256")
      .update(foreignFkTxBytes)
      .digest("hex");
    txFileMeta.bytes = foreignFkTxBytes.byteLength;
    const foreignFkEntries = [...originalEntries.entries()].map(
      ([name, data]) => {
        if (name === "transactions.json") {
          return { name, data: new Uint8Array(foreignFkTxBytes) };
        }
        if (name === "manifest.json") {
          return {
            name,
            data: new Uint8Array(
              Buffer.from(`${JSON.stringify(foreignFkManifest, null, 2)}\n`, "utf8"),
            ),
          };
        }
        return { name, data };
      },
    );
    const foreignFkZip = await zipEntries(foreignFkEntries);
    const foreignFkPayload = buildMultipartPayload({
      file: foreignFkZip,
      fields: {
        digest: crypto.createHash("sha256").update(foreignFkZip).digest("hex"),
      },
    });
    const foreignFkRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/commit",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": foreignFkPayload.contentType,
      },
      payload: foreignFkPayload.body,
    });
    expect(foreignFkRes.statusCode).toBe(422);

    // Confirm ZERO writes occurred in target workspace after all 422 rejections!
    const preCommitAccCount = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.accounts WHERE workspace_id = $1::uuid",
      [dstWsId],
    );
    expect(preCommitAccCount.rows[0]!.cnt).toBe("0");

    // 4d. Mismatched workspace kind (household archive into dstOwner's personal workspace) -> 409!
    const personalWsRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
      [dstOwner.userId],
    );
    const dstPersonalWsId = personalWsRes.rows[0]!.id;
    const kindMismatchPayload = buildMultipartPayload({ file: originalZip });
    const kindMismatchRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/preview",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstPersonalWsId,
        "content-type": kindMismatchPayload.contentType,
      },
      payload: kindMismatchPayload.body,
    });
    expect(kindMismatchRes.statusCode).toBe(409);

    // 5a. Default POST /api/v1/restore/preview omits includeShared -> defaults to includeShared=false (private only!)
    const defaultPreviewPayload = buildMultipartPayload({ file: originalZip });
    const defaultPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/preview",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": defaultPreviewPayload.contentType,
      },
      payload: defaultPreviewPayload.body,
    });
    expect(defaultPreviewRes.statusCode).toBe(200);
    const defaultPreviewPlan: RestorePlan = RestorePlanSchema.parse(
      defaultPreviewRes.json(),
    );
    expect(defaultPreviewPlan.counts.accounts).toBe(1);
    expect(defaultPreviewPlan.counts.transactions).toBe(1);
    expect(defaultPreviewPlan.counts.documents).toBe(0);
    expect(defaultPreviewPlan.counts.portfolios).toBe(0);
    expect(defaultPreviewPlan.counts.trades).toBe(0);

    // 5a-bis. Scope-bound digest: preview digest generated with includeShared=false MUST be rejected
    // when submitted to /restore/commit with includeShared=true -> 422 RESTORE_DIGEST_MISMATCH!
    const scopeTamperPayload = buildMultipartPayload({
      file: originalZip,
      fields: {
        digest: defaultPreviewPlan.digest,
        includePrivate: "true",
        includeShared: "true",
      },
    });
    const scopeTamperRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/commit",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": scopeTamperPayload.contentType,
      },
      payload: scopeTamperPayload.body,
    });
    expect(scopeTamperRes.statusCode).toBe(422);
    expect(ApiErrorSchema.parse(scopeTamperRes.json()).code).toBe(
      "RESTORE_DIGEST_MISMATCH",
    );

    // 5. POST /api/v1/restore/preview with explicit includeShared=true on empty target household -> 200 RestorePlan (0 writes!)
    const previewPayload = buildMultipartPayload({
      file: originalZip,
      fields: { includePrivate: "true", includeShared: "true" },
    });
    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/preview",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": previewPayload.contentType,
      },
      payload: previewPayload.body,
    });
    expect(previewRes.statusCode).toBe(200);
    const previewPlan: RestorePlan = RestorePlanSchema.parse(previewRes.json());
    expect(previewPlan.digest).not.toBe(defaultPreviewPlan.digest);
    expect(previewPlan.digest).not.toBe(originalDigest);
    expect(previewPlan.counts.accounts).toBe(2);
    expect(previewPlan.counts.categories).toBe(2);
    expect(previewPlan.counts.transactions).toBe(2);
    expect(previewPlan.counts.documents).toBe(1);
    expect(previewPlan.counts.portfolios).toBe(1);
    expect(previewPlan.counts.trades).toBe(1);
    // AI MUST NOT be auto-activated on restore!
    expect(previewPlan.modules).not.toContain("ai_assistant");
    expect(previewPlan.modules).toContain("investments_net_worth");
    expect(previewPlan.missing).toContain("module:ai_assistant");

    // 5b. Wrong digest on /restore/commit -> 422!
    const badDigestPayload = buildMultipartPayload({
      file: originalZip,
      fields: {
        digest: "0".repeat(64),
        includePrivate: "true",
        includeShared: "true",
      },
    });
    const badDigestRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/commit",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": badDigestPayload.contentType,
      },
      payload: badDigestPayload.body,
    });
    expect(badDigestRes.statusCode).toBe(422);

    // 6. POST /api/v1/restore/commit -> 200!
    const commitPayload = buildMultipartPayload({
      file: originalZip,
      fields: {
        digest: previewPlan.digest,
        includePrivate: "true",
        includeShared: "true",
      },
    });
    const commitRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/commit",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": commitPayload.contentType,
      },
      payload: commitPayload.body,
    });
    expect(commitRes.statusCode).toBe(200);
    const committedPlan = RestorePlanSchema.parse(commitRes.json());
    expect(committedPlan.digest).toBe(previewPlan.digest);
    expect(committedPlan.counts.transactions).toBe(2);
    expect(committedPlan.counts.documents).toBe(1);

    // 7. Re-running commit/preview on now NON-EMPTY target -> 409!
    const nonEmptyPreviewPayload = buildMultipartPayload({
      file: originalZip,
      fields: { includePrivate: "true", includeShared: "true" },
    });
    const nonEmptyPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/preview",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": nonEmptyPreviewPayload.contentType,
      },
      payload: nonEmptyPreviewPayload.body,
    });
    expect(nonEmptyPreviewRes.statusCode).toBe(409);

    const nonEmptyCommitPayload = buildMultipartPayload({
      file: originalZip,
      fields: {
        digest: previewPlan.digest,
        includePrivate: "true",
        includeShared: "true",
      },
    });
    const nonEmptyCommitRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/commit",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstWsId,
        "content-type": nonEmptyCommitPayload.contentType,
      },
      payload: nonEmptyCommitPayload.body,
    });
    expect(nonEmptyCommitRes.statusCode).toBe(409);

    // 8. Verify restored DB rows: -4299n intact, brand-new UUIDs, 0 member secrets, 0 AI/bank/settlements
    const restoredTxs = await adminPool.query<{
      id: string;
      account_id: string;
      category_id: string | null;
      amount_minor: string;
      payee: string;
      visibility: string;
    }>(
      `SELECT id, account_id, category_id, amount_minor::text AS amount_minor, payee, visibility
       FROM public.transactions
       WHERE workspace_id = $1::uuid
       ORDER BY booked_on ASC`,
      [dstWsId],
    );
    expect(restoredTxs.rows).toHaveLength(2);
    const restoredNeg4299 = restoredTxs.rows.find((r) => r.amount_minor === "-4299");
    expect(restoredNeg4299).toBeDefined();
    expect(restoredNeg4299!.id).not.toBe(srcTxNeg4299Id);
    expect(restoredNeg4299!.account_id).not.toBe(srcSharedAccId);
    expect(restoredNeg4299!.category_id).not.toBe(srcChildCatId);
    expect(restoredNeg4299!.payee).toBe("Biedronka");

    // Verify member's private account never leaked
    const restoredAccs = await adminPool.query<{ id: string; name: string }>(
      "SELECT id, name FROM public.accounts WHERE workspace_id = $1::uuid",
      [dstWsId],
    );
    expect(restoredAccs.rows.map((r) => r.id)).not.toContain(memberSecretAccId);
    expect(restoredAccs.rows.map((r) => r.name)).not.toContain("Member Secret Stash");

    // Verify document restored via put() with new ID & linked to remapped -4299n transaction
    const restoredDocs = await adminPool.query<{
      id: string;
      status: string;
      storage_key: string;
    }>(
      "SELECT id, status, storage_key FROM public.documents WHERE workspace_id = $1::uuid",
      [dstWsId],
    );
    expect(restoredDocs.rows).toHaveLength(1);
    expect(restoredDocs.rows[0]!.status).toBe("ready");
    expect(restoredDocs.rows[0]!.id).not.toBe(srcDocId);

    const restoredLinks = await adminPool.query<{
      document_id: string;
      transaction_id: string;
      allocated_minor: string;
    }>(
      "SELECT document_id, transaction_id, allocated_minor::text AS allocated_minor FROM public.document_transaction_links WHERE workspace_id = $1::uuid",
      [dstWsId],
    );
    expect(restoredLinks.rows).toEqual([
      {
        document_id: restoredDocs.rows[0]!.id,
        transaction_id: restoredNeg4299!.id,
        allocated_minor: "4299",
      },
    ]);

    // Verify NO automatic AI activation, shared settlements, or bank connections!
    const dstWsMeta = await adminPool.query<{ enabled_modules: string[] }>(
      "SELECT enabled_modules FROM public.workspaces WHERE id = $1::uuid",
      [dstWsId],
    );
    expect(dstWsMeta.rows[0]!.enabled_modules).not.toContain("ai_assistant");
    expect(
      (
        await adminPool.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM public.ai_settings WHERE workspace_id = $1::uuid",
          [dstWsId],
        )
      ).rows[0]!.cnt,
    ).toBe("0");
    expect(
      (
        await adminPool.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM public.bank_connections WHERE workspace_id = $1::uuid",
          [dstWsId],
        )
      ).rows[0]!.cnt,
    ).toBe("0");
    expect(
      (
        await adminPool.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM public.shared_settlements WHERE workspace_id = $1::uuid",
          [dstWsId],
        )
      ).rows[0]!.cnt,
    ).toBe("0");

    // 9. Re-export restored target workspace & replay wealth days -> MUST equal original.days!
    const reExportedZip = await collectAsyncIterable(
      exportAll(dstOwnerCtx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        documentStorage: storage,
        documentBufferDir: bufferDir,
      }),
    );
    const reExportedEntries = await unzipAllBinaryEntries(reExportedZip);
    const replayed = replayWealthDaysFromExport(reExportedEntries);
    expect(replayed.days).toEqual(original.days);

    // Also verify HTTP GET /api/v1/net-worth/history on restored workspace matches original.days!
    const historyRes = await app.inject({
      method: "GET",
      url: `/api/v1/net-worth/history?from=${bfFrom}&to=${bfTo}&view=all`,
      headers: {
        cookie: dstOwner.cookie,
        "x-workspace-id": dstWsId,
      },
    });
    expect(historyRes.statusCode).toBe(200);
    const historyDays = (historyRes.json() as { days: unknown[] }).days;
    expect(historyDays).toEqual(original.days);

    // Verify audit chain stays valid and recorded restore.preview + restore.commit
    const chain = await verifyAuditChain({ db: auditPool, keyring });
    expect(chain.ok).toBe(true);

    // 10. Direct restoreArchive(tx, ctx, zip, digest) + ID map verification + rollback file cleanup!
    const directOwner = await signUpSession("Direct Restore Owner");
    const directHh = await createHouseholdWorkspace(
      directOwner.userId,
      {
        name: "Direct Target Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const directCtx = directHh.ctx;

    const directFullPlanDigest = previewPlan.digest;

    // 10a. Rollback cleans up newly written encrypted document files from storage!
    const rollbackStorageDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-restore-rb-"),
    );
    const rollbackStorage = createDiskStorageBackend(rollbackStorageDir);
    try {
      await expect(
        withScope(
          directCtx,
          async (tx) => {
            await restoreArchive(tx, directCtx, originalZip, directFullPlanDigest, {
              includePrivate: true,
              includeShared: true,
              keyring,
              documentStorage: rollbackStorage,
              onBeforeCommit: async () => {
                throw new Error("Simulated failure before commit");
              },
            });
          },
          { pool: appPool },
        ),
      ).rejects.toThrow("Simulated failure before commit");

      const remainingEncFiles = (
        await listFilesRecursive(rollbackStorageDir)
      ).filter((p) => p.endsWith(".enc"));
      expect(remainingEncFiles).toEqual([]);

      const directCountAfterRb = await adminPool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM public.transactions WHERE workspace_id = $1::uuid",
        [directCtx.workspace_id],
      );
      expect(directCountAfterRb.rows[0]!.cnt).toBe("0");

      // 10a-bis. Mid-restore membership epoch bump -> 403 MEMBERSHIP_EPOCH_CHANGED + rollback + 0 orphan .enc files!
      const initialEpochRow = await adminPool.query<{ epoch: string }>(
        "SELECT epoch::text AS epoch FROM public.memberships WHERE workspace_id = $1::uuid AND user_id = $2::uuid",
        [directCtx.workspace_id, directCtx.user_id],
      );
      const initialDirectEpoch = BigInt(initialEpochRow.rows[0]!.epoch);
      await expect(
        withScope(
          directCtx,
          async (tx) => {
            await restoreArchive(tx, directCtx, originalZip, directFullPlanDigest, {
              includePrivate: true,
              includeShared: true,
              keyring,
              documentStorage: rollbackStorage,
              bootstrapDb: bootstrapPool,
              expectedEpoch: initialDirectEpoch,
              onBeforeCommit: async () => {
                await adminPool.query(
                  "UPDATE public.memberships SET epoch = epoch + 1 WHERE workspace_id = $1::uuid AND user_id = $2::uuid",
                  [directCtx.workspace_id, directCtx.user_id],
                );
              },
            });
          },
          { pool: appPool, expectedEpoch: initialDirectEpoch },
        ),
      ).rejects.toThrow(ForbiddenError);

      const remainingAfterEpochBump = (
        await listFilesRecursive(rollbackStorageDir)
      ).filter((p) => p.endsWith(".enc"));
      expect(remainingAfterEpochBump).toEqual([]);
      const countAfterEpochBump = await adminPool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM public.transactions WHERE workspace_id = $1::uuid",
        [directCtx.workspace_id],
      );
      expect(countAfterEpochBump.rows[0]!.cnt).toBe("0");

      // 10a-ter. Direct 4-arg-style restoreArchive (WITHOUT options.expectedEpoch / pool / bootstrapDb)
      // MUST STILL detect mid-restore epoch bump inside tx, abort with 403, rollback DB & clean .enc!
      await expect(
        withScope(
          directCtx,
          async (tx) => {
            await restoreArchive(tx, directCtx, originalZip, directFullPlanDigest, {
              includePrivate: true,
              includeShared: true,
              keyring,
              documentStorage: rollbackStorage,
              onBeforeCommit: async () => {
                await adminPool.query(
                  "UPDATE public.memberships SET epoch = epoch + 1 WHERE workspace_id = $1::uuid AND user_id = $2::uuid",
                  [directCtx.workspace_id, directCtx.user_id],
                );
              },
            });
          },
          { pool: appPool },
        ),
      ).rejects.toThrow(ForbiddenError);

      const remainingAfterDirectEpochBump = (
        await listFilesRecursive(rollbackStorageDir)
      ).filter((p) => p.endsWith(".enc"));
      expect(remainingAfterDirectEpochBump).toEqual([]);
      const countAfterDirectEpochBump = await adminPool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM public.transactions WHERE workspace_id = $1::uuid",
        [directCtx.workspace_id],
      );
      expect(countAfterDirectEpochBump.rows[0]!.cnt).toBe("0");

      // verifyLiveMembershipEpoch MUST fail closed when no pool/bootstrapDb/DATABASE_URL is available
      const savedDbUrl = process.env.DATABASE_URL;
      delete process.env.DATABASE_URL;
      try {
        await expect(
          verifyLiveMembershipEpoch(directCtx, 1n),
        ).rejects.toThrow();
      } finally {
        if (savedDbUrl !== undefined) {
          process.env.DATABASE_URL = savedDbUrl;
        }
      }

      // 10b. Successful direct restoreArchive with ID map inspection
      const idMap = new Map<string, Id>();
      const directPlan = await withScope(
        directCtx,
        async (tx) =>
          restoreArchive(tx, directCtx, originalZip, directFullPlanDigest, {
            includePrivate: true,
            includeShared: true,
            keyring,
            documentStorage: rollbackStorage,
            onIdMap: (map) => {
              for (const [oldId, newId] of map.entries()) {
                idMap.set(oldId, newId);
              }
            },
          }),
        { pool: appPool },
      );
      expect(directPlan.counts.transactions).toBe(2);
      // Verify FK graph remapping via import map
      const mappedParentCatId = idMap.get(srcParentCatId);
      const mappedChildCatId = idMap.get(srcChildCatId);
      const mappedAccId = idMap.get(srcSharedAccId);
      const mappedTxId = idMap.get(srcTxNeg4299Id);
      const mappedPrivTxId = idMap.get(srcPrivTxId);
      const mappedDocId = idMap.get(srcDocId);
      expect(mappedParentCatId).toBeDefined();
      expect(mappedChildCatId).toBeDefined();
      expect(mappedAccId).toBeDefined();
      expect(mappedTxId).toBeDefined();
      expect(mappedPrivTxId).toBeDefined();
      expect(mappedDocId).toBeDefined();
      expect(mappedTxId).not.toBe(srcTxNeg4299Id);

      const childCatRow = await adminPool.query<{
        parent_category_id: string | null;
      }>("SELECT parent_category_id FROM public.categories WHERE id = $1::uuid", [
        mappedChildCatId,
      ]);
      expect(childCatRow.rows[0]!.parent_category_id).toBe(mappedParentCatId);

      const txRow = await adminPool.query<{
        account_id: string;
        category_id: string | null;
        amount_minor: string;
      }>(
        "SELECT account_id, category_id, amount_minor::text AS amount_minor FROM public.transactions WHERE id = $1::uuid",
        [mappedTxId],
      );
      expect(txRow.rows[0]).toEqual({
        account_id: mappedAccId,
        category_id: mappedChildCatId,
        amount_minor: "-4299",
      });

      const docLinkRow = await adminPool.query<{
        document_id: string;
        transaction_id: string;
      }>(
        "SELECT document_id, transaction_id FROM public.document_transaction_links WHERE workspace_id = $1::uuid",
        [directCtx.workspace_id],
      );
      expect(docLinkRow.rows[0]).toEqual({
        document_id: mappedDocId,
        transaction_id: mappedTxId,
      });

      const directReExport = await collectAsyncIterable(
        exportAll(directCtx, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: rollbackStorage,
          documentBufferDir: bufferDir,
        }),
      );
      const directReplayed = replayWealthDaysFromExport(
        await unzipAllBinaryEntries(directReExport),
      );
      expect(directReplayed.days).toEqual(original.days);
    } finally {
      await fs
        .rm(rollbackStorageDir, { recursive: true, force: true })
        .catch(() => undefined);
    }

    // 11. Legacy 1.0.0 archive (without wealth or extensions.m3v2) + approved-scope filtering!
    const legacyZip = await buildLegacy100Archive();
    const legacyDigest = crypto
      .createHash("sha256")
      .update(legacyZip)
      .digest("hex");

    // 11a. Full legacy 1.0.0 restore into dstOwner's empty personal workspace (explicit includeShared: true)
    const legacyPreview = await planRestore(
      { workspace_id: dstPersonalWsId, user_id: dstOwner.userId, role: "owner" },
      legacyZip,
      { pool: appPool, includePrivate: true, includeShared: true },
    );
    expect(legacyPreview.digest).not.toBe(legacyDigest);
    expect(legacyPreview.counts.accounts).toBe(2);
    expect(legacyPreview.counts.transactions).toBe(2);
    expect(legacyPreview.missing).toContain("manifest.wealth");
    expect(legacyPreview.missing).toContain("module:ai_assistant");
    expect(legacyPreview.modules).toEqual(["budgets"]);

    const legacyCommitted = await withScope(
      { workspace_id: dstPersonalWsId, user_id: dstOwner.userId, role: "owner" },
      async (tx) =>
        restoreArchive(
          tx,
          { workspace_id: dstPersonalWsId, user_id: dstOwner.userId, role: "owner" },
          legacyZip,
          legacyPreview.digest,
          { includePrivate: true, includeShared: true },
        ),
      { pool: appPool },
    );
    expect(legacyCommitted.counts.transactions).toBe(2);
    const legacyNegTx = await adminPool.query<{ amount_minor: string }>(
      "SELECT amount_minor::text AS amount_minor FROM public.transactions WHERE workspace_id = $1::uuid AND amount_minor = -4299",
      [dstPersonalWsId],
    );
    expect(legacyNegTx.rows).toHaveLength(1);

    // 11b. Default includeShared=false restores ONLY private rows!
    const privateOnlyOwner = await signUpSession("Private Only Owner");
    const privOnlyWsId = (
      await adminPool.query<{ id: string }>(
        "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
        [privateOnlyOwner.userId],
      )
    ).rows[0]!.id;
    const privOnlyCtx: Ctx = {
      workspace_id: privOnlyWsId,
      user_id: privateOnlyOwner.userId,
      role: "owner",
    };

    const privOnlyDefaultPlan = await planRestore(privOnlyCtx, legacyZip, {
      pool: appPool,
    });
    const privOnlyPlan = await planRestore(privOnlyCtx, legacyZip, {
      pool: appPool,
      includeShared: false,
      includePrivate: true,
    });
    expect(privOnlyDefaultPlan.digest).toBe(privOnlyPlan.digest);
    expect(privOnlyPlan.counts.accounts).toBe(1);
    expect(privOnlyPlan.counts.transactions).toBe(1);

    await withScope(
      privOnlyCtx,
      async (tx) =>
        restoreArchive(tx, privOnlyCtx, legacyZip, privOnlyPlan.digest, {
          includeShared: false,
          includePrivate: true,
        }),
      { pool: appPool },
    );
    const privOnlyVisibilities = await adminPool.query<{ visibility: string }>(
      "SELECT DISTINCT visibility FROM public.transactions WHERE workspace_id = $1::uuid",
      [privOnlyWsId],
    );
    expect(privOnlyVisibilities.rows).toEqual([{ visibility: "private" }]);

    // 11c. Uncompressed limit, maxEntries limit, and view-mismatch rejection (422)
    await expect(
      planRestore(privOnlyCtx, legacyZip, {
        pool: appPool,
        maxEntries: 1,
      }),
    ).rejects.toThrow(ValidationError);

    await expect(
      planRestore(privOnlyCtx, legacyZip, {
        pool: appPool,
        maxUncompressedBytes: 64,
      }),
    ).rejects.toThrow(ValidationError);

    // View mismatch: claim view="mine" in manifest while archive contains shared rows -> 422!
    const viewMismatchEntries = [...originalEntries.entries()].map(
      ([name, data]) => {
        if (name !== "manifest.json") return { name, data };
        const m = JSON.parse(Buffer.from(data).toString("utf8")) as Record<
          string,
          unknown
        >;
        m.view = "mine";
        return {
          name,
          data: new Uint8Array(Buffer.from(JSON.stringify(m), "utf8")),
        };
      },
    );
    const viewMismatchZip = await zipEntries(viewMismatchEntries);
    await expect(
      planRestore(privOnlyCtx, viewMismatchZip, { pool: appPool }),
    ).rejects.toThrow(ValidationError);

    // 11d. Regression tests for review findings (Critical #1 + Important #2, #3, #4)
    // Critical #1a: includeShared=false against a household workspace that has populated shared data
    // and an EMPTY private scope MUST return 409 RESTORE_TARGET_NOT_EMPTY and NOT clobber workspace config!
    const partialOwner = await signUpSession("Partial Non-Empty Owner");
    const partialHh = await createHouseholdWorkspace(
      partialOwner.userId,
      {
        name: "Partial Non-Empty Household",
        baseCurrency: "EUR",
        timezone: "UTC",
        country: "DE",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const partialWsId = partialHh.workspace.id;
    const partialCtx = partialHh.ctx;
    await reauthenticateSession(partialOwner);

    const partialAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: partialOwner.cookie,
        "x-csrf-token": partialOwner.csrfToken,
        "x-workspace-id": partialWsId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        name: "Existing Shared Account",
        kind: "checking",
        currency: "EUR",
        visibility: "shared",
        openingBalanceMinor: "10000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(partialAccRes.statusCode).toBe(201);

    await expect(
      planRestore(partialCtx, originalZip, {
        pool: appPool,
        includeShared: false,
        includePrivate: true,
      }),
    ).rejects.toThrow(ConflictError);

    const partialCommitPayload = buildMultipartPayload({
      file: originalZip,
      fields: {
        digest: defaultPreviewPlan.digest,
        includeShared: "false",
        includePrivate: "true",
      },
    });
    const partialCommitRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/commit",
      headers: {
        origin,
        cookie: partialOwner.cookie,
        "x-csrf-token": partialOwner.csrfToken,
        "x-workspace-id": partialWsId,
        "content-type": partialCommitPayload.contentType,
      },
      payload: partialCommitPayload.body,
    });
    expect(partialCommitRes.statusCode).toBe(409);
    expect(ApiErrorSchema.parse(partialCommitRes.json()).code).toBe(
      "RESTORE_TARGET_NOT_EMPTY",
    );
    const partialWsAfter = await adminPool.query<{
      base_currency: string;
      timezone: string;
      country: string;
    }>(
      "SELECT base_currency, timezone, country FROM public.workspaces WHERE id = $1::uuid",
      [partialWsId],
    );
    expect(partialWsAfter.rows[0]).toEqual({
      base_currency: "EUR",
      timezone: "UTC",
      country: "DE",
    });

    // Critical #1b: Non-exported RLS-scoped tenant table (ai_settings) makes target non-empty -> 409!
    const aiOnlyOwner = await signUpSession("AI-Settings Non-Empty Owner");
    const aiOnlyHh = await createHouseholdWorkspace(
      aiOnlyOwner.userId,
      {
        name: "AI-Settings Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const aiOnlyPrivScope = await loadScope(
      aiOnlyHh.workspace.id,
      "private",
      aiOnlyOwner.userId,
    );
    await adminPool.query(
      `INSERT INTO public.ai_settings (
         workspace_id, scope_id, owner_user_id, visibility, provider_mode
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'disabled')`,
      [aiOnlyHh.workspace.id, aiOnlyPrivScope.scope_id, aiOnlyOwner.userId],
    );
    await expect(
      planRestore(aiOnlyHh.ctx, originalZip, { pool: appPool }),
    ).rejects.toThrow(ConflictError);

    // Helper to clone original archive with a mutated manifest.json (re-using clean empty household target)
    const emptyCheckOwner = await signUpSession("Manifest Guard Owner");
    const emptyCheckHh = await createHouseholdWorkspace(
      emptyCheckOwner.userId,
      {
        name: "Manifest Guard Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const emptyCheckCtx = emptyCheckHh.ctx;
    await reauthenticateSession(emptyCheckOwner);

    const buildArchiveWithManifestMutation = async (
      mutate: (m: Record<string, unknown>) => void,
    ): Promise<Uint8Array> => {
      const entries = [...originalEntries.entries()].map(([name, data]) => {
        if (name !== "manifest.json") return { name, data };
        const m = JSON.parse(Buffer.from(data).toString("utf8")) as Record<
          string,
          unknown
        >;
        mutate(m);
        return {
          name,
          data: new Uint8Array(Buffer.from(JSON.stringify(m), "utf8")),
        };
      });
      return zipEntries(entries);
    };

    // Important #2a: manifest.wealth currency/view/country/timezone mismatches -> 422
    const badWealthCurrencyZip = await buildArchiveWithManifestMutation((m) => {
      (m.wealth as Record<string, unknown>).baseCurrency = "EUR";
    });
    await expect(
      planRestore(emptyCheckCtx, badWealthCurrencyZip, { pool: appPool }),
    ).rejects.toThrow(ValidationError);

    const badWealthTimezoneZip = await buildArchiveWithManifestMutation((m) => {
      (m.wealth as Record<string, unknown>).timezone = "UTC";
    });
    await expect(
      planRestore(emptyCheckCtx, badWealthTimezoneZip, { pool: appPool }),
    ).rejects.toThrow(ValidationError);

    const badWealthCountryZip = await buildArchiveWithManifestMutation((m) => {
      (m.wealth as Record<string, unknown>).country = "DE";
    });
    await expect(
      planRestore(emptyCheckCtx, badWealthCountryZip, { pool: appPool }),
    ).rejects.toThrow(ValidationError);

    const badWealthViewZip = await buildArchiveWithManifestMutation((m) => {
      (m.wealth as Record<string, unknown>).view = "mine";
    });
    await expect(
      planRestore(emptyCheckCtx, badWealthViewZip, { pool: appPool }),
    ).rejects.toThrow(ValidationError);

    // Important #2b: wealthPeriod partial null, from > to, and unbounded span -> 422
    const partialNullPeriodZip = await buildArchiveWithManifestMutation((m) => {
      (m.wealth as Record<string, unknown>).wealthPeriod = {
        from: "2026-01-01",
        to: null,
        dayCount: 0,
      };
    });
    await expect(
      planRestore(emptyCheckCtx, partialNullPeriodZip, { pool: appPool }),
    ).rejects.toThrow(ValidationError);

    const invertedPeriodZip = await buildArchiveWithManifestMutation((m) => {
      (m.wealth as Record<string, unknown>).wealthPeriod = {
        from: "2026-01-10",
        to: "2026-01-01",
        dayCount: 0,
      };
    });
    await expect(
      planRestore(emptyCheckCtx, invertedPeriodZip, { pool: appPool }),
    ).rejects.toThrow(ValidationError);

    const hugeSpanPeriodZip = await buildArchiveWithManifestMutation((m) => {
      (m.wealth as Record<string, unknown>).wealthPeriod = {
        from: "0001-01-01",
        to: "9999-12-31",
        dayCount: 0,
      };
    });
    await expect(
      planRestore(emptyCheckCtx, hugeSpanPeriodZip, { pool: appPool }),
    ).rejects.toThrow(ValidationError);

    // Important #2c: documentsIncluded=false while documents.json/documents/* exist -> 422
    const docsFlagFalseZip = await buildArchiveWithManifestMutation((m) => {
      m.documentsIncluded = false;
    });
    await expect(
      planRestore(emptyCheckCtx, docsFlagFalseZip, { pool: appPool }),
    ).rejects.toThrow(ValidationError);

    // Important #2d: Duplicate doc.zipPath across items in documents.json -> 422
    const origDocsArr = JSON.parse(
      Buffer.from(originalEntries.get("documents.json")!).toString("utf8"),
    ) as Array<Record<string, unknown>>;
    const dupDocZipPathArr = [
      origDocsArr[0]!,
      { ...origDocsArr[0]!, id: crypto.randomUUID() },
    ];
    const dupDocZipPathBytes = Buffer.from(
      JSON.stringify(dupDocZipPathArr),
      "utf8",
    );
    const dupDocZipPathSha = crypto
      .createHash("sha256")
      .update(dupDocZipPathBytes)
      .digest("hex");
    const dupDocZipPathEntries = [...originalEntries.entries()].map(
      ([name, data]) => {
        if (name === "documents.json") {
          return { name, data: new Uint8Array(dupDocZipPathBytes) };
        }
        if (name === "manifest.json") {
          const m = JSON.parse(Buffer.from(data).toString("utf8")) as {
            files: Array<{
              path: string;
              sha256: string;
              bytes: number;
              rows: number;
            }>;
          };
          for (const f of m.files) {
            if (f.path === "documents.json") {
              f.sha256 = dupDocZipPathSha;
              f.bytes = dupDocZipPathBytes.byteLength;
              f.rows = dupDocZipPathArr.length;
            }
          }
          return {
            name,
            data: new Uint8Array(Buffer.from(JSON.stringify(m), "utf8")),
          };
        }
        return { name, data };
      },
    );
    const dupDocZipPathArchive = await zipEntries(dupDocZipPathEntries);
    await expect(
      planRestore(emptyCheckCtx, dupDocZipPathArchive, { pool: appPool }),
    ).rejects.toThrow(ValidationError);

    // Important #2e: Unreferenced documents/<uuid>.pdf entry listed in manifest.files but not documents.json -> 422
    const extraDocPath = `documents/${crypto.randomUUID()}.pdf`;
    const extraDocBytes = Buffer.from("%PDF-1.4\n%%EOF\n", "utf8");
    const extraDocSha = crypto
      .createHash("sha256")
      .update(extraDocBytes)
      .digest("hex");
    const unreferencedDocEntries = [
      ...[...originalEntries.entries()].map(([name, data]) => {
        if (name !== "manifest.json") return { name, data };
        const m = JSON.parse(Buffer.from(data).toString("utf8")) as {
          files: Array<{
            path: string;
            sha256: string;
            bytes: number;
            rows: number;
          }>;
        };
        m.files.push({
          path: extraDocPath,
          sha256: extraDocSha,
          bytes: extraDocBytes.byteLength,
          rows: 1,
        });
        return {
          name,
          data: new Uint8Array(Buffer.from(JSON.stringify(m), "utf8")),
        };
      }),
      { name: extraDocPath, data: new Uint8Array(extraDocBytes) },
    ];
    const unreferencedDocArchive = await zipEntries(unreferencedDocEntries);
    await expect(
      planRestore(emptyCheckCtx, unreferencedDocArchive, { pool: appPool }),
    ).rejects.toThrow(ValidationError);

    // Important #3: resolveRestorableModules / pruneRestorableModuleCandidates preserves valid modules
    // even when >=2 modules fail workspaceKind or parent dependency checks simultaneously!
    const allModulesReleased = new Set(MODULE_KEYS);
    const prunedPersonal = pruneRestorableModuleCandidates(
      ["business", "family_allowances", "budgets"],
      "personal",
      { releasedModules: allModulesReleased },
    );
    expect(prunedPersonal.modules).toEqual(["budgets"]);
    expect(prunedPersonal.omittedModules).toContain("module:business");
    expect(prunedPersonal.omittedModules).toContain("module:family_allowances");

    const prunedMissingParents = pruneRestorableModuleCandidates(
      ["asset_costs", "portfolio_planning", "goals"],
      "household",
      { releasedModules: allModulesReleased },
    );
    expect(prunedMissingParents.modules).toEqual(["goals"]);
    expect(prunedMissingParents.omittedModules).toContain("module:asset_costs");
    expect(prunedMissingParents.omittedModules).toContain(
      "module:portfolio_planning",
    );

    // Important #4: Malformed catalog instrument (invalid kind / out-of-range scale / bad ISIN) -> HTTP 422 (NOT 500)
    const badInstrumentKindZip = await buildArchiveWithManifestMutation((m) => {
      const cat = (
        m.wealth as {
          referenceCatalog: { instruments: Array<Record<string, unknown>> };
        }
      ).referenceCatalog;
      cat.instruments[0]!.kind = "invalid_kind";
    });
    await expect(
      planRestore(emptyCheckCtx, badInstrumentKindZip, { pool: appPool }),
    ).rejects.toThrow(ValidationError);

    const badInstrumentScaleZip = await buildArchiveWithManifestMutation((m) => {
      const cat = (
        m.wealth as {
          referenceCatalog: { instruments: Array<Record<string, unknown>> };
        }
      ).referenceCatalog;
      cat.instruments[0]!.scale = 99;
    });
    const badInstPreviewPayload = buildMultipartPayload({
      file: badInstrumentScaleZip,
    });
    const badInstPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/preview",
      headers: {
        origin,
        cookie: emptyCheckOwner.cookie,
        "x-csrf-token": emptyCheckOwner.csrfToken,
        "x-workspace-id": emptyCheckHh.workspace.id,
        "content-type": badInstPreviewPayload.contentType,
      },
      payload: badInstPreviewPayload.body,
    });
    expect(badInstPreviewRes.statusCode).toBe(422);
    expect(ApiErrorSchema.parse(badInstPreviewRes.json()).code).toBe(
      "ARCHIVE_INVALID_VALUE",
    );

    // Verify restore & reauth NEVER buffer anything in idempotency_keys
    const idemRestoreRows = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.idempotency_keys WHERE operation LIKE '%restore%' OR operation LIKE '%reauthenticate%'",
    );
    expect(idemRestoreRows.rows[0]!.cnt).toBe("0");

    // Verify extensible restore section registry resolves cleanly with all sections
    expect(getRestoreSections().length).toBe(RESTORE_SECTIONS.length);
    expect(RESTORE_SECTIONS.length).toBeGreaterThanOrEqual(45);

    // 12. OpenAPI 3.0.3 parity & Restore UI + day0 EN/PL locale parity
    const oapiRes = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
      headers: {
        cookie: dstOwner.cookie,
        "x-workspace-id": dstWsId,
      },
    });
    expect(oapiRes.statusCode).toBe(200);
    const staticDoc = buildOpenApiDocument();
    const liveDoc = oapiRes.json() as { paths: Record<string, unknown> };
    expect(Object.keys(liveDoc.paths).sort()).toEqual(
      Object.keys(staticDoc.paths).sort(),
    );
    expect(liveDoc.paths["/api/v1/restore/preview"]).toBeDefined();
    expect(liveDoc.paths["/api/v1/restore/commit"]).toBeDefined();

    const enByNs = loadWebLocaleNamespaces("en");
    const plByNs = loadWebLocaleNamespaces("pl");
    expect(Object.keys(enByNs.day0).sort()).toEqual(
      Object.keys(plByNs.day0).sort(),
    );

    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const restoreUiSrc = await fs.readFile(
      path.join(repoRoot, "apps/web/src/features/Restore.tsx"),
      "utf8",
    );
    const exportUiSrc = await fs.readFile(
      path.join(repoRoot, "apps/web/src/features/Export.tsx"),
      "utf8",
    );
    expect(restoreUiSrc).toContain("/api/v1/restore/preview");
    expect(restoreUiSrc).toContain("/api/v1/restore/commit");
    expect(restoreUiSrc).toContain("/api/security/reauthenticate");
    expect(restoreUiSrc).toContain("useState(false)");
    expect(restoreUiSrc).not.toMatch(/includeShared.*useState\(true\)/);
    expect(restoreUiSrc).not.toMatch(/\bstyle=/);
    expect(restoreUiSrc).not.toMatch(
      /text-muted-foreground|destructive|text-primary|text-foreground/,
    );
    expect(exportUiSrc).toContain("Restore");
    expect(exportUiSrc).toContain("day0");
  }, 120_000);

  it("isolates private vs shared BYOK market quotes and FX snapshots across export/restore, remaps & validates rules.filters.accountId, enforces bank_provider_credentials empty check, and restores legacy wealth.v1 archives omitting M3v2 columns", async () => {
    // 1. Seed source household with conflicting PRIVATE vs SHARED BYOK prices & FX snapshots
    //    plus an account-scoped custom rule.
    const srcOwner = await signUpSession("C1 Isolation Source Owner");
    const srcHh = await createHouseholdWorkspace(
      srcOwner.userId,
      {
        name: "C1 Isolation Source Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const srcWsId = srcHh.workspace.id;
    const srcCtx = srcHh.ctx;
    const srcPrivScope = await loadScope(srcWsId, "private", srcOwner.userId);
    const srcSharedScope = await loadScope(srcWsId, "shared");

    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["investments_net_worth","country_packs"]'::jsonb,
           revision = revision + 1
       WHERE id = $1::uuid`,
      [srcWsId],
    );

    // Seed global instrument (NO public market_quotes for it — priced strictly via scoped BYOK quotes!)
    const sym = `BYOKISO${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const instRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
       VALUES (NULL, 'XWAR', $1::text, 'BYOK Scope Isolated Equity', 'equity', 'PLN', 4)
       RETURNING id`,
      [sym],
    );
    const instId = instRes.rows[0]!.id;
    const instKey = `equity:XWAR:${sym}`;

    const seeded = await withScope(
      srcCtx,
      async (tx) => {
        // Shared EUR cash account (100.00 EUR) + private EUR cash account (100.00 EUR)
        const sharedAcc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared EUR Account', 'checking', 'EUR', 10000, '2026-02-01')
           RETURNING id`,
          [srcWsId, srcSharedScope.scope_id, srcSharedScope.owner_user_id],
        );
        const privAcc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Private EUR Account', 'checking', 'EUR', 10000, '2026-02-01')
           RETURNING id`,
          [srcWsId, srcPrivScope.scope_id, srcPrivScope.owner_user_id],
        );

        // Conflicting FX snapshots: SHARED EUR/PLN = 4.00 (400/100) vs PRIVATE EUR/PLN = 9.00 (900/100)
        await tx.client.query(
          `INSERT INTO public.fx_snapshots (
             workspace_id, scope_id, owner_user_id, visibility,
             from_currency, to_currency, effective_day, requested_day, mode,
             rate_n, rate_d, source_minor, base_minor, basis, source, quoted_at
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', 'EUR', 'PLN', '2026-02-01', '2026-02-01', 'ledger', 400, 100, 10000, 40000, 'fixing', 'nbp:table_a', '2026-02-01T12:00:00Z'),
             ($1::uuid, $4::uuid, $5::uuid, 'private', 'EUR', 'PLN', '2026-02-01', '2026-02-01', 'ledger', 900, 100, 10000, 90000, 'fixing', 'nbp:table_a', '2026-02-01T12:00:00Z')`,
          [
            srcWsId,
            srcSharedScope.scope_id,
            srcSharedScope.owner_user_id,
            srcPrivScope.scope_id,
            srcPrivScope.owner_user_id,
          ],
        );

        // Shared & private portfolios both hold 10 units of `instId`
        const sharedPort = await tx.client.query<{ id: string }>(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, broker_name, currency, tax_wrapper
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared Broker', 'XTB', 'PLN', 'taxable')
           RETURNING id`,
          [srcWsId, srcSharedScope.scope_id, srcSharedScope.owner_user_id],
        );
        const privPort = await tx.client.query<{ id: string }>(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, broker_name, currency, tax_wrapper
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Private Broker', 'XTB', 'PLN', 'taxable')
           RETURNING id`,
          [srcWsId, srcPrivScope.scope_id, srcPrivScope.owner_user_id],
        );

        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, status, occurred_at, tax_day, sequence,
             qty_atoms, qty_scale, gross_minor, gross_currency, fee_minor, fee_currency
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'buy', 'active', '2026-02-01T10:00:00Z', '2026-02-01', 1, 100000, 4, 100000, 'PLN', 0, 'PLN'),
             ($1::uuid, $6::uuid, $7::uuid, 'private', $8::uuid, $5::uuid, 'buy', 'active', '2026-02-01T10:00:00Z', '2026-02-01', 1, 100000, 4, 100000, 'PLN', 0, 'PLN')`,
          [
            srcWsId,
            srcSharedScope.scope_id,
            srcSharedScope.owner_user_id,
            sharedPort.rows[0]!.id,
            instId,
            srcPrivScope.scope_id,
            srcPrivScope.owner_user_id,
            privPort.rows[0]!.id,
          ],
        );

        // Conflicting BYOK quotes on the exact same instrument & day (with non-manual_csv redistributable source 'csv:custom' and quote_revision=2!):
        // SHARED = 100.00 PLN (10 shares -> 100_000 minor) vs PRIVATE = 999.00 PLN (10 shares -> 999_000 minor, higher revision & later timestamp!)
        await tx.client.query(
          `INSERT INTO public.byok_market_quotes (
             workspace_id, scope_id, owner_user_id, visibility,
             byok_key_fingerprint, source, license_tier, instrument, mic, currency,
             basis, interval, effective_day, quoted_at, value_n, value_d,
             quote_revision, is_current
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $7::text, 'csv:custom', 'user_csv', $4::text, 'XWAR', 'PLN', 'raw', '1day', '2026-02-02', '2026-02-02T16:00:00Z', 100, 1, 2, true),
             ($1::uuid, $5::uuid, $6::uuid, 'private', $8::text, 'csv:custom', 'user_csv', $4::text, 'XWAR', 'PLN', 'raw', '1day', '2026-02-02', '2026-02-02T22:00:00Z', 999, 1, 9, true)`,
          [
            srcWsId,
            srcSharedScope.scope_id,
            srcSharedScope.owner_user_id,
            instKey,
            srcPrivScope.scope_id,
            srcPrivScope.owner_user_id,
            "a".repeat(64),
            "b".repeat(64),
          ],
        );

        // Account-scoped custom rule on sharedAcc (I3)
        const sharedCat = await tx.client.query<{ id: string }>(
          `INSERT INTO public.categories (
             workspace_id, scope_id, owner_user_id, visibility, name, kind
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Scoped Merchant Category', 'expense')
           RETURNING id`,
          [srcWsId, srcSharedScope.scope_id, srcSharedScope.owner_user_id],
        );
        const scopedRule = await tx.client.query<{ id: string }>(
          `INSERT INTO public.rules (
             workspace_id, scope_id, owner_user_id, visibility,
             priority, name, filters, category_id, enabled
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             50, 'Shared EUR Account Rule',
             jsonb_build_object('payee', 'kawiarnia', 'accountId', $4::text),
             $5::uuid, true
           )
           RETURNING id`,
          [
            srcWsId,
            srcSharedScope.scope_id,
            srcSharedScope.owner_user_id,
            sharedAcc.rows[0]!.id,
            sharedCat.rows[0]!.id,
          ],
        );

        return {
          sharedAccId: sharedAcc.rows[0]!.id,
          privAccId: privAcc.rows[0]!.id,
          sharedCatId: sharedCat.rows[0]!.id,
          scopedRuleId: scopedRule.rows[0]!.id,
        };
      },
      { pool: appPool },
    );

    // Backfill & publish wealth_days on BOTH source scopes (2026-02-02..2026-02-02)
    const srcSharedRun = await backfill(
      srcCtx,
      srcSharedScope,
      "2026-02-02",
      "2026-02-02",
      { pool: appPool, baseCurrency: "PLN" },
    );
    await publish(srcSharedRun, { ctx: srcCtx, pool: appPool });
    const srcPrivRun = await backfill(
      srcCtx,
      srcPrivScope,
      "2026-02-02",
      "2026-02-02",
      { pool: appPool, baseCurrency: "PLN" },
    );
    await publish(srcPrivRun, { ctx: srcCtx, pool: appPool });

    // Export full all-scopes archive
    const allScopesZip = await collectAsyncIterable(
      exportAll(srcCtx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        view: "all",
      }),
    );

    // Verify exported manifest.wealth.referenceCatalog.permittedQuotes carries scopeId & visibility for BYOK entries
    const exportedEntries = await unzipAllBinaryEntries(allScopesZip);
    const exportedManifest = JSON.parse(
      Buffer.from(exportedEntries.get("manifest.json")!).toString("utf8"),
    ) as ExportManifestDto;
    const byokManifestQuotes =
      exportedManifest.wealth.referenceCatalog.permittedQuotes.filter(
        (q) => q.scope === "byok",
      );
    expect(byokManifestQuotes.length).toBe(2);
    expect(byokManifestQuotes.every((q) => q.scopeId && q.visibility)).toBe(true);

    // 2a. Full restore (private + shared): shared wealth_days MUST use shared BYOK price (100*10 = 100_000)
    //     and shared FX (100 EUR * 4.00 = 40_000), NEVER private 999 or private FX 9.00!
    const fullDstOwner = await signUpSession("C1 Full Restore Owner");
    const fullDstHh = await createHouseholdWorkspace(
      fullDstOwner.userId,
      {
        name: "C1 Full Restore Target",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const fullPlan = await planRestore(fullDstHh.ctx, allScopesZip, {
      pool: appPool,
      includePrivate: true,
      includeShared: true,
    });
    const fullIdMap = new Map<string, Id>();
    await withScope(
      fullDstHh.ctx,
      (tx) =>
        restoreArchive(tx, fullDstHh.ctx, allScopesZip, fullPlan.digest, {
          includePrivate: true,
          includeShared: true,
          onIdMap: (m) => {
            for (const [k, v] of m.entries()) fullIdMap.set(k, v);
          },
        }),
      { pool: appPool },
    );

    const fullWealthRows = await adminPool.query<{
      visibility: string;
      cash_minor: string;
      broker_minor: string;
    }>(
      `SELECT visibility, cash_minor::text AS cash_minor, broker_minor::text AS broker_minor
       FROM public.wealth_days
       WHERE workspace_id = $1::uuid
         AND day = '2026-02-02'
       ORDER BY visibility ASC`,
      [fullDstHh.workspace.id],
    );
    expect(fullWealthRows.rows).toEqual([
      { visibility: "private", cash_minor: "90000", broker_minor: "999000" },
      { visibility: "shared", cash_minor: "40000", broker_minor: "100000" },
    ]);

    // 2b. Shared-only restore from an ALL-SCOPES archive: private BYOK price & private FX MUST NEVER leak into shared!
    const sharedOnlyDstOwner = await signUpSession("C1 Shared-Only Restore Owner");
    const sharedOnlyDstHh = await createHouseholdWorkspace(
      sharedOnlyDstOwner.userId,
      {
        name: "C1 Shared-Only Target",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const sharedOnlyPlan = await planRestore(sharedOnlyDstHh.ctx, allScopesZip, {
      pool: appPool,
      includePrivate: false,
      includeShared: true,
    });
    await withScope(
      sharedOnlyDstHh.ctx,
      (tx) =>
        restoreArchive(
          tx,
          sharedOnlyDstHh.ctx,
          allScopesZip,
          sharedOnlyPlan.digest,
          {
            includePrivate: false,
            includeShared: true,
          },
        ),
      { pool: appPool },
    );
    const sharedOnlyWealthRows = await adminPool.query<{
      visibility: string;
      cash_minor: string;
      broker_minor: string;
    }>(
      `SELECT visibility, cash_minor::text AS cash_minor, broker_minor::text AS broker_minor
       FROM public.wealth_days
       WHERE workspace_id = $1::uuid
         AND day = '2026-02-02'`,
      [sharedOnlyDstHh.workspace.id],
    );
    expect(sharedOnlyWealthRows.rows).toEqual([
      { visibility: "shared", cash_minor: "40000", broker_minor: "100000" },
    ]);

    // 3. I3: Verify restored account-scoped rule had filters.accountId remapped to the NEW restored account UUID
    //    and actively classifies a new transaction posted to that restored account!
    const mappedSharedAccId = fullIdMap.get(seeded.sharedAccId)!;
    const mappedSharedCatId = fullIdMap.get(seeded.sharedCatId)!;
    const mappedScopedRuleId = fullIdMap.get(seeded.scopedRuleId)!;
    expect(mappedSharedAccId).toBeDefined();
    expect(mappedSharedAccId).not.toBe(seeded.sharedAccId);

    const restoredRuleRes = await adminPool.query<{
      filters: { payee?: string; accountId?: string };
    }>("SELECT filters FROM public.rules WHERE id = $1::uuid", [
      mappedScopedRuleId,
    ]);
    expect(restoredRuleRes.rows[0]?.filters.accountId).toBe(mappedSharedAccId);

    // Post a transaction matching 'kawiarnia' on the restored shared account -> auto-classified by remapped rule!
    const txMatchRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: fullDstOwner.cookie,
        "x-csrf-token": fullDstOwner.csrfToken,
        "x-workspace-id": fullDstHh.workspace.id,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        accountId: mappedSharedAccId,
        bookedOn: "2026-02-02",
        amountMinor: "-1500",
        payee: "Kawiarnia Centrum",
        title: "Espresso",
      },
    });
    expect(txMatchRes.statusCode).toBe(201);
    expect(
      (txMatchRes.json() as { transaction: { categoryId: string | null } })
        .transaction.categoryId,
    ).toBe(mappedSharedCatId);

    // Dangling rules.filters.accountId in archive -> 422 ARCHIVE_FOREIGN_KEY_ERROR!
    const origRuleRows = JSON.parse(
      Buffer.from(exportedEntries.get("rules.json")!).toString("utf8"),
    ) as Array<Record<string, unknown>>;
    const badRuleRows = origRuleRows.map((r) => ({
      ...r,
      filters: {
        ...(r.filters as Record<string, unknown>),
        accountId: crypto.randomUUID(),
      },
    }));
    const badRuleBytes = Buffer.from(`${JSON.stringify(badRuleRows, null, 2)}\n`, "utf8");
    const badRuleManifest = structuredClone(exportedManifest);
    const rulesMeta = badRuleManifest.files.find((f) => f.path === "rules.json")!;
    rulesMeta.sha256 = crypto.createHash("sha256").update(badRuleBytes).digest("hex");
    rulesMeta.bytes = badRuleBytes.byteLength;
    const badRuleZip = await zipEntries(
      [...exportedEntries.entries()].map(([name, data]) => {
        if (name === "rules.json") return { name, data: new Uint8Array(badRuleBytes) };
        if (name === "manifest.json") {
          return {
            name,
            data: new Uint8Array(
              Buffer.from(`${JSON.stringify(badRuleManifest, null, 2)}\n`, "utf8"),
            ),
          };
        }
        return { name, data };
      }),
    );
    const badRuleDstOwner = await signUpSession("I3 Bad Rule Owner");
    const badRuleDstHh = await createHouseholdWorkspace(
      badRuleDstOwner.userId,
      {
        name: "I3 Bad Rule Target",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    await expect(
      planRestore(badRuleDstHh.ctx, badRuleZip, {
        pool: appPool,
        includePrivate: true,
        includeShared: true,
      }),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "ARCHIVE_FOREIGN_KEY_ERROR",
    });

    // 4. Restore minor: bank_provider_credentials makes target workspace non-empty -> 409 RESTORE_TARGET_NOT_EMPTY!
    const bankCredTargetOwner = await signUpSession("BankCred NonEmpty Owner");
    const bankCredTargetHh = await createHouseholdWorkspace(
      bankCredTargetOwner.userId,
      {
        name: "BankCred NonEmpty Target",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const bankCredSharedScope = await loadScope(
      bankCredTargetHh.workspace.id,
      "shared",
    );
    const kvRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.key_versions (
         workspace_id, scope_id, owner_user_id, visibility,
         dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, status
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 1, 1, $4::bytea, $5::bytea, $6::bytea, 'active')
       RETURNING id`,
      [
        bankCredTargetHh.workspace.id,
        bankCredSharedScope.scope_id,
        bankCredSharedScope.owner_user_id,
        crypto.randomBytes(32),
        crypto.randomBytes(12),
        crypto.randomBytes(16),
      ],
    );
    await adminPool.query(
      `INSERT INTO public.bank_provider_credentials (
         workspace_id, scope_id, owner_user_id, visibility,
         provider, app_id, redirect_url,
         secret_key_id, secret_dek_version, secret_nonce, secret_tag, secret_ciphertext,
         configured_by_user_id
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'shared',
         'enable_banking', 'test-app-id', 'https://example.test/callback',
         $4::uuid, 1, $5::bytea, $6::bytea, $7::bytea,
         $8::uuid
       )`,
      [
        bankCredTargetHh.workspace.id,
        bankCredSharedScope.scope_id,
        bankCredSharedScope.owner_user_id,
        kvRes.rows[0]!.id,
        crypto.randomBytes(12),
        crypto.randomBytes(16),
        crypto.randomBytes(32),
        bankCredTargetOwner.userId,
      ],
    );
    await expect(
      planRestore(bankCredTargetHh.ctx, allScopesZip, {
        pool: appPool,
        includePrivate: true,
        includeShared: false,
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "RESTORE_TARGET_NOT_EMPTY",
    });

    // 5. C1 legacy wealth.v1 archive fixture omitting opening_state, posting_kind, and adjustment_reason!
    const legacyV1WsId = crypto.randomUUID();
    const legacyV1PrivScopeId = crypto.randomUUID();
    const legacyV1OwnerId = crypto.randomUUID();
    const legacyV1AccId = crypto.randomUUID();
    const legacyV1TxId = crypto.randomUUID();

    const legacyV1AccountsJson = JSON.stringify([
      {
        id: legacyV1AccId,
        workspace_id: legacyV1WsId,
        scope_id: legacyV1PrivScopeId,
        owner_user_id: legacyV1OwnerId,
        visibility: "private",
        name: "Legacy M3 Checking",
        kind: "checking",
        currency: "PLN",
        parent_account_id: null,
        // Intentionally OMIT opening_state (M3v2 column)
        opening_balance_minor: "50000",
        opening_balance_on: "2026-01-01",
        archived_at: null,
        created_at: "2026-01-01T00:00:00.000Z",
        revision: "1",
      },
    ]);
    const legacyV1TxJson = JSON.stringify([
      {
        id: legacyV1TxId,
        workspace_id: legacyV1WsId,
        scope_id: legacyV1PrivScopeId,
        owner_user_id: legacyV1OwnerId,
        visibility: "private",
        account_id: legacyV1AccId,
        booked_on: "2026-01-05",
        occurred_on: "2026-01-05",
        amount_minor: "-12500",
        currency: "PLN",
        base_amount_minor: "-12500",
        base_currency: "PLN",
        fx_snapshot_id: null,
        payee: "Legacy Store",
        title: "Groceries",
        category_id: null,
        payment_method_id: null,
        source: "manual",
        source_id: null,
        fingerprint: null,
        tax_deductible_pct_bps: null,
        cost_center: null,
        // Intentionally OMIT posting_kind and adjustment_reason (M3v2 columns)
        status: "posted",
        voided_at: null,
        created_at: "2026-01-05T10:00:00.000Z",
        revision: "1",
      },
    ]);
    const legacyV1AccBytes = Buffer.from(legacyV1AccountsJson, "utf8");
    const legacyV1TxBytes = Buffer.from(legacyV1TxJson, "utf8");
    const legacyV1Manifest = {
      schemaVersion: "1.0.0",
      format: "tresorium-export-v1",
      view: "mine",
      exportedAt: "2026-01-10T00:00:00.000Z",
      workspaceId: legacyV1WsId,
      workspaceKind: "personal",
      baseCurrency: "PLN",
      timezone: "Europe/Warsaw",
      country: "PL",
      enabledModules: ["investments_net_worth"],
      documentsIncluded: false,
      documentsNote: "Documents excluded",
      files: [
        {
          path: "accounts.json",
          sha256: crypto.createHash("sha256").update(legacyV1AccBytes).digest("hex"),
          bytes: legacyV1AccBytes.byteLength,
          rows: 1,
        },
        {
          path: "transactions.json",
          sha256: crypto.createHash("sha256").update(legacyV1TxBytes).digest("hex"),
          bytes: legacyV1TxBytes.byteLength,
          rows: 1,
        },
      ],
      wealth: {
        version: "wealth.v1",
        view: "mine",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
        enabledModules: ["investments_net_worth"],
        uiPreferences: {
          locale: "pl",
          theme: "emerald",
          colorMode: "system",
          layout: "sidebar",
          preset: null,
          onboardingCompleted: true,
        },
        wealthPeriod: {
          from: "2026-01-05",
          to: "2026-01-05",
          dayCount: 1,
        },
        referenceCatalog: {
          instruments: [],
          issueTerms: [],
          contributionLimits: [],
          macroObservations: [],
          permittedQuotes: [],
          permittedFxQuotes: [],
        },
        nonRedistributableSeries: [],
        recoveryInstructions: {
          docPath: "docs/market-recovery.md",
          summary: "Manual CSV import",
          csvImportEndpoint: "/api/v1/market-quotes/import",
          csvHeader: "instrument,day,currency,price",
          steps: ["Import CSV"],
        },
      },
    };
    const legacyV1Zip = await zipEntries([
      { name: "manifest.json", data: JSON.stringify(legacyV1Manifest) },
      { name: "accounts.json", data: new Uint8Array(legacyV1AccBytes) },
      { name: "transactions.json", data: new Uint8Array(legacyV1TxBytes) },
    ]);

    const legacyV1DstOwner = await signUpSession("Legacy Wealth V1 Owner");
    const legacyV1DstWsId = (
      await adminPool.query<{ id: string }>(
        "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
        [legacyV1DstOwner.userId],
      )
    ).rows[0]!.id;
    const legacyV1DstCtx: Ctx = {
      workspace_id: legacyV1DstWsId,
      user_id: legacyV1DstOwner.userId,
      role: "owner",
    };

    const legacyV1Plan = await planRestore(legacyV1DstCtx, legacyV1Zip, {
      pool: appPool,
    });
    expect(legacyV1Plan.counts.accounts).toBe(1);
    expect(legacyV1Plan.counts.transactions).toBe(1);
    expect(legacyV1Plan.missing).toContain("manifest.wealth.extensions.m3v2");

    await withScope(
      legacyV1DstCtx,
      (tx) =>
        restoreArchive(tx, legacyV1DstCtx, legacyV1Zip, legacyV1Plan.digest),
      { pool: appPool },
    );

    const restoredLegacyAcc = await adminPool.query<{
      opening_state: string;
      opening_balance_minor: string;
    }>(
      "SELECT opening_state, opening_balance_minor::text AS opening_balance_minor FROM public.accounts WHERE workspace_id = $1::uuid",
      [legacyV1DstWsId],
    );
    expect(restoredLegacyAcc.rows).toEqual([
      { opening_state: "known", opening_balance_minor: "50000" },
    ]);

    const restoredLegacyTx = await adminPool.query<{
      posting_kind: string;
      adjustment_reason: string | null;
      amount_minor: string;
    }>(
      "SELECT posting_kind, adjustment_reason, amount_minor::text AS amount_minor FROM public.transactions WHERE workspace_id = $1::uuid",
      [legacyV1DstWsId],
    );
    expect(restoredLegacyTx.rows).toEqual([
      {
        posting_kind: "ordinary",
        adjustment_reason: null,
        amount_minor: "-12500",
      },
    ]);

    const restoredLegacyWealth = await adminPool.query<{ cash_minor: string }>(
      "SELECT cash_minor::text AS cash_minor FROM public.wealth_days WHERE workspace_id = $1::uuid AND day = '2026-01-05'",
      [legacyV1DstWsId],
    );
    expect(restoredLegacyWealth.rows).toEqual([{ cash_minor: "37500" }]);
  }, 120_000);

  it("C1a: restricts legacy unscoped BYOK fallback in replayWealthDaysFromExport strictly to single-visibility archives", async () => {
    const day: Day = "2026-02-02";
    const buyDay: Day = "2026-02-01";
    const sym = `C1ALEG${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const instId = crypto.randomUUID();
    const instKey = `equity:XWAR:${sym}`;
    const wsId = crypto.randomUUID();
    const ownerUserId = crypto.randomUUID();
    const sharedScopeId = crypto.randomUUID();
    const privateScopeId = crypto.randomUUID();
    const sharedPortfolioId = crypto.randomUUID();
    const privatePortfolioId = crypto.randomUUID();

    const buildLegacyArchiveEntries = (params: {
      readonly view: "all" | "ours" | "mine";
      readonly includePrivateScope?: boolean;
    }): Map<string, string | Uint8Array> => {
      const portfolios: Array<Record<string, unknown>> = [];
      const trades: Array<Record<string, unknown>> = [];

      if (params.view === "all" || params.view === "ours") {
        portfolios.push({
          id: sharedPortfolioId,
          workspace_id: wsId,
          scope_id: sharedScopeId,
          owner_user_id: ownerUserId,
          visibility: "shared",
          name: "Legacy Shared Portfolio",
          broker_name: "XTB",
          currency: "PLN",
          tax_wrapper: "taxable",
        });
        trades.push({
          id: crypto.randomUUID(),
          workspace_id: wsId,
          scope_id: sharedScopeId,
          owner_user_id: ownerUserId,
          visibility: "shared",
          portfolio_id: sharedPortfolioId,
          instrument_id: instId,
          kind: "buy",
          status: "active",
          occurred_at: `${buyDay}T10:00:00.000Z`,
          tax_day: buyDay,
          sequence: 1,
          qty_atoms: "10000",
          qty_scale: 4,
        });
      }

      if (params.view === "mine" || params.includePrivateScope) {
        portfolios.push({
          id: privatePortfolioId,
          workspace_id: wsId,
          scope_id: privateScopeId,
          owner_user_id: ownerUserId,
          visibility: "private",
          name: "Legacy Private Portfolio",
          broker_name: "XTB",
          currency: "PLN",
          tax_wrapper: "taxable",
        });
        trades.push({
          id: crypto.randomUUID(),
          workspace_id: wsId,
          scope_id: privateScopeId,
          owner_user_id: ownerUserId,
          visibility: "private",
          portfolio_id: privatePortfolioId,
          instrument_id: instId,
          kind: "buy",
          status: "active",
          occurred_at: `${buyDay}T10:00:00.000Z`,
          tax_day: buyDay,
          sequence: 1,
          qty_atoms: "10000",
          qty_scale: 4,
        });
      }

      const manifest = {
        schemaVersion: "1.0.0",
        format: "tresorium-export-v1",
        view: params.view,
        exportedAt: "2026-02-03T00:00:00.000Z",
        workspaceId: wsId,
        workspaceKind: params.view === "mine" ? "personal" : "household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
        enabledModules: ["investments_net_worth"],
        documentsIncluded: false,
        documentsNote: "Documents excluded",
        files: [],
        wealth: {
          version: "wealth.v1",
          view: params.view,
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
          enabledModules: ["investments_net_worth"],
          uiPreferences: {
            locale: "pl",
            theme: "emerald",
            colorMode: "system",
            layout: "sidebar",
            preset: null,
            onboardingCompleted: true,
          },
          wealthPeriod: { from: day, to: day, dayCount: 1 },
          referenceCatalog: {
            instruments: [
              {
                id: instId,
                symbol: sym,
                mic: "XWAR",
                isin: null,
                kind: "equity",
                currency: "PLN",
                scale: 4,
                name: "C1a Legacy Equity",
              },
            ],
            issueTerms: [],
            contributionLimits: [],
            macroObservations: [],
            permittedQuotes: [
              {
                // Intentionally unscoped legacy BYOK reference (no scopeId, no visibility)
                scope: "byok",
                source: "csv:custom",
                instrument: instKey,
                mic: "XWAR",
                currency: "PLN",
                effectiveDay: day,
                basis: "raw",
                interval: "1day",
                valueN: "999",
                valueD: "1",
                revision: 1,
                quotedAt: `${day}T16:00:00.000Z`,
              },
            ],
            permittedFxQuotes: [],
          },
          nonRedistributableSeries: [],
          recoveryInstructions: {
            docPath: "docs/self-hosting.md",
            summary: "Manual CSV import",
            csvImportEndpoint: "/api/v1/quotes/import-csv",
            csvHeader: "day,instrument,currency,price,basis",
            steps: ["Import CSV"],
          },
        },
      };

      // Deliberately omit byok_market_quotes.json (legacy archive shape)
      return new Map<string, string | Uint8Array>([
        ["manifest.json", JSON.stringify(manifest)],
        ["portfolios.json", JSON.stringify(portfolios)],
        ["trades.json", JSON.stringify(trades)],
      ]);
    };

    // 1. All-view legacy archive (single shared scope only AND multi-scope) without byok_market_quotes.json:
    //    replaying with view="ours" MUST NOT leak the unscoped 99,900 minor BYOK quote onto the shared holding!
    const allViewSharedOnlyEntries = buildLegacyArchiveEntries({
      view: "all",
      includePrivateScope: false,
    });
    const replayedAllViewSharedOnly = replayWealthDaysFromExport(
      allViewSharedOnlyEntries,
      { view: "ours" },
    );
    expect(replayedAllViewSharedOnly.days).toHaveLength(1);
    expect(replayedAllViewSharedOnly.days[0]!.brokerMinor).toBe("0");
    expect(replayedAllViewSharedOnly.days[0]!.isComplete).toBe(false);

    const allViewMultiScopeEntries = buildLegacyArchiveEntries({
      view: "all",
      includePrivateScope: true,
    });
    const replayedAllViewMultiScope = replayWealthDaysFromExport(
      allViewMultiScopeEntries,
      { view: "ours" },
    );
    expect(replayedAllViewMultiScope.days).toHaveLength(1);
    expect(replayedAllViewMultiScope.days[0]!.brokerMinor).toBe("0");
    expect(replayedAllViewMultiScope.days[0]!.isComplete).toBe(false);

    // 2. Multi-visibility archive claiming view="ours" but containing a private row must ALSO refuse unscoped fallback!
    const multiVisSpoofEntries = buildLegacyArchiveEntries({
      view: "ours",
      includePrivateScope: true,
    });
    const replayedMultiVisSpoof = replayWealthDaysFromExport(
      multiVisSpoofEntries,
      { view: "ours" },
    );
    expect(replayedMultiVisSpoof.days).toHaveLength(1);
    expect(replayedMultiVisSpoof.days[0]!.brokerMinor).toBe("0");

    // 3. Genuinely single-visibility legacy archives (view: "ours" and view: "mine") STILL replay cleanly!
    const oursEntries = buildLegacyArchiveEntries({ view: "ours" });
    const replayedOurs = replayWealthDaysFromExport(oursEntries);
    expect(replayedOurs.days).toHaveLength(1);
    expect(replayedOurs.days[0]!.brokerMinor).toBe("99900");
    expect(replayedOurs.days[0]!.isComplete).toBe(true);

    const mineEntries = buildLegacyArchiveEntries({ view: "mine" });
    const replayedMine = replayWealthDaysFromExport(mineEntries);
    expect(replayedMine.days).toHaveLength(1);
    expect(replayedMine.days[0]!.brokerMinor).toBe("99900");
    expect(replayedMine.days[0]!.isComplete).toBe(true);
  }, 60_000);

  it("C1b: rejects archives with contradicting scopeId vs visibility on permittedQuotes with 422 and zero DB writes", async () => {
    const srcOwner = await signUpSession("C1b Source Owner");
    const srcHh = await createHouseholdWorkspace(
      srcOwner.userId,
      {
        name: "C1b Source Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const srcWsId = srcHh.workspace.id;
    const srcCtx = srcHh.ctx;
    const srcPrivScope = await loadScope(srcWsId, "private", srcOwner.userId);
    const srcSharedScope = await loadScope(srcWsId, "shared");

    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["investments_net_worth","country_packs"]'::jsonb,
           revision = revision + 1
       WHERE id = $1::uuid`,
      [srcWsId],
    );

    const sym = `C1BPROV${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const instRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
       VALUES (NULL, 'XWAR', $1::text, 'C1b Provenance Equity', 'equity', 'PLN', 4)
       RETURNING id`,
      [sym],
    );
    const instId = instRes.rows[0]!.id;
    const instKey = `equity:XWAR:${sym}`;

    await withScope(
      srcCtx,
      async (tx) => {
        const sharedPort = await tx.client.query<{ id: string }>(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, broker_name, currency, tax_wrapper
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared Broker', 'XTB', 'PLN', 'taxable')
           RETURNING id`,
          [srcWsId, srcSharedScope.scope_id, srcSharedScope.owner_user_id],
        );
        const privPort = await tx.client.query<{ id: string }>(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, broker_name, currency, tax_wrapper
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Private Broker', 'XTB', 'PLN', 'taxable')
           RETURNING id`,
          [srcWsId, srcPrivScope.scope_id, srcPrivScope.owner_user_id],
        );
        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, status, occurred_at, tax_day, sequence,
             qty_atoms, qty_scale, gross_minor, gross_currency, fee_minor, fee_currency
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'buy', 'active', '2026-02-01T10:00:00Z', '2026-02-01', 1, 10000, 4, 10000, 'PLN', 0, 'PLN'),
             ($1::uuid, $6::uuid, $7::uuid, 'private', $8::uuid, $5::uuid, 'buy', 'active', '2026-02-01T10:00:00Z', '2026-02-01', 1, 10000, 4, 10000, 'PLN', 0, 'PLN')`,
          [
            srcWsId,
            srcSharedScope.scope_id,
            srcSharedScope.owner_user_id,
            sharedPort.rows[0]!.id,
            instId,
            srcPrivScope.scope_id,
            srcPrivScope.owner_user_id,
            privPort.rows[0]!.id,
          ],
        );
        await tx.client.query(
          `INSERT INTO public.byok_market_quotes (
             workspace_id, scope_id, owner_user_id, visibility,
             byok_key_fingerprint, source, license_tier, instrument, mic, currency,
             basis, interval, effective_day, quoted_at, value_n, value_d,
             quote_revision, is_current
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::text, 'csv:custom', 'user_csv', $5::text, 'XWAR', 'PLN',
             'raw', '1day', '2026-02-02', '2026-02-02T18:00:00Z', 999, 1,
             1, true
           )`,
          [
            srcWsId,
            srcPrivScope.scope_id,
            srcPrivScope.owner_user_id,
            "c".repeat(64),
            instKey,
          ],
        );
      },
      { pool: appPool },
    );

    const srcPrivRun = await backfill(
      srcCtx,
      srcPrivScope,
      "2026-02-02",
      "2026-02-02",
      { pool: appPool, baseCurrency: "PLN" },
    );
    await publish(srcPrivRun, { ctx: srcCtx, pool: appPool });

    const validZip = await collectAsyncIterable(
      exportAll(srcCtx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        view: "all",
      }),
    );
    const validEntries = await unzipAllBinaryEntries(validZip);
    const tamperedManifest = JSON.parse(
      Buffer.from(validEntries.get("manifest.json")!).toString("utf8"),
    ) as ExportManifestDto;

    // Tamper the private BYOK quote ref: keep private scopeId, spoof visibility="shared"
    const privQuoteRef =
      tamperedManifest.wealth.referenceCatalog.permittedQuotes.find(
        (q) =>
          q.scope === "byok" &&
          q.scopeId?.toLowerCase() === srcPrivScope.scope_id.toLowerCase(),
      );
    expect(privQuoteRef).toBeDefined();
    (privQuoteRef as { visibility?: string }).visibility = "shared";

    const tamperedEntries = new Map<string, Uint8Array>(validEntries);
    tamperedEntries.set(
      "manifest.json",
      new Uint8Array(
        Buffer.from(`${JSON.stringify(tamperedManifest, null, 2)}\n`, "utf8"),
      ),
    );
    const tamperedZip = await zipEntries(
      [...tamperedEntries.entries()].map(([name, data]) => ({ name, data })),
    );

    // Offline replay must also fail closed on contradicting scopeId vs visibility
    expect(() =>
      replayWealthDaysFromExport(tamperedEntries, { view: "ours" }),
    ).toThrow(/contradicts|visibility|scopeId/i);

    const dstOwner = await signUpSession("C1b Target Owner");
    const dstHh = await createHouseholdWorkspace(
      dstOwner.userId,
      {
        name: "C1b Target Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    await reauthenticateSession(dstOwner);

    // 1. planRestore must reject with 422 ARCHIVE_INVALID_MANIFEST
    await expect(
      planRestore(dstHh.ctx, tamperedZip, {
        pool: appPool,
        includePrivate: true,
        includeShared: true,
      }),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "ARCHIVE_INVALID_MANIFEST",
    });

    // 2. HTTP POST /api/v1/restore/preview must reject with 422
    const previewPayload = buildMultipartPayload({
      file: tamperedZip,
      fields: { includePrivate: "true", includeShared: "true" },
    });
    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/preview",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstHh.workspace.id,
        "content-type": previewPayload.contentType,
      },
      payload: previewPayload.body,
    });
    expect(previewRes.statusCode).toBe(422);
    expect((previewRes.json() as { code: string }).code).toBe(
      "ARCHIVE_INVALID_MANIFEST",
    );

    // 3. HTTP POST /api/v1/restore/commit (even with matching confirmation digest) must reject with 422 & 0 DB writes!
    const rawZipSha256 = crypto
      .createHash("sha256")
      .update(tamperedZip)
      .digest("hex");
    const forgedConfirmDigest = crypto
      .createHash("sha256")
      .update(
        `tresorium-restore-plan-v1:${rawZipSha256}:private=1:shared=1`,
      )
      .digest("hex");
    const commitPayload = buildMultipartPayload({
      file: tamperedZip,
      fields: {
        digest: forgedConfirmDigest,
        includePrivate: "true",
        includeShared: "true",
      },
    });
    const commitRes = await app.inject({
      method: "POST",
      url: "/api/v1/restore/commit",
      headers: {
        origin,
        cookie: dstOwner.cookie,
        "x-csrf-token": dstOwner.csrfToken,
        "x-workspace-id": dstHh.workspace.id,
        "content-type": commitPayload.contentType,
      },
      payload: commitPayload.body,
    });
    expect(commitRes.statusCode).toBe(422);
    expect((commitRes.json() as { code: string }).code).toBe(
      "ARCHIVE_INVALID_MANIFEST",
    );

    const dbCheck = await adminPool.query<{
      portfolios: string;
      trades: string;
      byok_quotes: string;
      wealth_days: string;
    }>(
      `SELECT
         (SELECT COUNT(*)::text FROM public.portfolios WHERE workspace_id = $1::uuid) AS portfolios,
         (SELECT COUNT(*)::text FROM public.trades WHERE workspace_id = $1::uuid) AS trades,
         (SELECT COUNT(*)::text FROM public.byok_market_quotes WHERE workspace_id = $1::uuid) AS byok_quotes,
         (SELECT COUNT(*)::text FROM public.wealth_days WHERE workspace_id = $1::uuid) AS wealth_days`,
      [dstHh.workspace.id],
    );
    expect(dbCheck.rows[0]).toEqual({
      portfolios: "0",
      trades: "0",
      byok_quotes: "0",
      wealth_days: "0",
    });
  }, 120_000);

  it("equal-revision quote dedup: preserves later quotedAt shared BYOK quote over earlier equal-revision public quote in both replayWealthDaysFromExport and restoreArchive", async () => {
    const srcOwner = await signUpSession("QuoteDedup Source Owner");
    const srcHh = await createHouseholdWorkspace(
      srcOwner.userId,
      {
        name: "QuoteDedup Source Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const srcWsId = srcHh.workspace.id;
    const srcCtx = srcHh.ctx;
    const srcSharedScope = await loadScope(srcWsId, "shared");

    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["investments_net_worth","country_packs"]'::jsonb,
           revision = revision + 1
       WHERE id = $1::uuid`,
      [srcWsId],
    );

    const sym = `EQREV${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const instRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
       VALUES (NULL, 'XWAR', $1::text, 'Equal Revision Dedup Equity', 'equity', 'PLN', 4)
       RETURNING id`,
      [sym],
    );
    const instId = instRes.rows[0]!.id;
    const instKey = `equity:XWAR:${sym}`;

    // 1. Seed public quote: 100.00 PLN (1 share -> 10,000 minor), revision=1, EARLIER quoted_at
    await workerPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency,
         effective_day, quoted_at, basis, interval, value_n, value_d,
         revision, is_current
       )
       VALUES (
         'csv:custom', 'public', $1::text, 'XWAR', 'PLN',
         '2026-02-02', '2026-02-02T10:00:00.000Z', 'raw', '1day', 100, 1,
         1, true
       )`,
      [instKey],
    );

    // 2. Seed shared holding (1 share) + shared BYOK quote: 999.00 PLN (1 share -> 99,900 minor),
    //    IDENTICAL source/instrument/mic/currency/day/basis AND SAME revision=1, LATER quoted_at!
    await withScope(
      srcCtx,
      async (tx) => {
        const sharedPort = await tx.client.query<{ id: string }>(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, broker_name, currency, tax_wrapper
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Shared Broker', 'XTB', 'PLN', 'taxable')
           RETURNING id`,
          [srcWsId, srcSharedScope.scope_id, srcSharedScope.owner_user_id],
        );
        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, status, occurred_at, tax_day, sequence,
             qty_atoms, qty_scale, gross_minor, gross_currency, fee_minor, fee_currency
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, $5::uuid, 'buy', 'active', '2026-02-01T10:00:00Z', '2026-02-01', 1,
             10000, 4, 10000, 'PLN', 0, 'PLN'
           )`,
          [
            srcWsId,
            srcSharedScope.scope_id,
            srcSharedScope.owner_user_id,
            sharedPort.rows[0]!.id,
            instId,
          ],
        );
        await tx.client.query(
          `INSERT INTO public.byok_market_quotes (
             workspace_id, scope_id, owner_user_id, visibility,
             byok_key_fingerprint, source, license_tier, instrument, mic, currency,
             basis, interval, effective_day, quoted_at, value_n, value_d,
             quote_revision, is_current
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::text, 'csv:custom', 'user_csv', $5::text, 'XWAR', 'PLN',
             'raw', '1day', '2026-02-02', '2026-02-02T18:00:00.000Z', 999, 1,
             1, true
           )`,
          [
            srcWsId,
            srcSharedScope.scope_id,
            srcSharedScope.owner_user_id,
            "d".repeat(64),
            instKey,
          ],
        );
      },
      { pool: appPool },
    );

    // Live netWorth.ts:450-456 resolves equal-revision tie to later quotedAt -> 99,900 minor
    const srcRun = await backfill(
      srcCtx,
      srcSharedScope,
      "2026-02-02",
      "2026-02-02",
      { pool: appPool, baseCurrency: "PLN" },
    );
    await publish(srcRun, { ctx: srcCtx, pool: appPool });
    const liveWealth = await adminPool.query<{ broker_minor: string }>(
      `SELECT broker_minor::text AS broker_minor
       FROM public.wealth_days
       WHERE workspace_id = $1::uuid AND visibility = 'shared' AND day = '2026-02-02'`,
      [srcWsId],
    );
    expect(liveWealth.rows).toEqual([{ broker_minor: "99900" }]);

    const exportedZip = await collectAsyncIterable(
      exportAll(srcCtx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        view: "all",
      }),
    );
    const exportedEntries = await unzipAllBinaryEntries(exportedZip);

    // 3. Offline replay MUST preserve later quotedAt shared BYOK quote -> 99,900 minor!
    const replayed = replayWealthDaysFromExport(exportedEntries, { view: "ours" });
    expect(replayed.days).toHaveLength(1);
    expect(replayed.days[0]!.brokerMinor).toBe("99900");

    // 4. Restore MUST preserve later quotedAt shared BYOK quote -> 99,900 minor!
    const dstOwner = await signUpSession("QuoteDedup Target Owner");
    const dstHh = await createHouseholdWorkspace(
      dstOwner.userId,
      {
        name: "QuoteDedup Target Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const plan = await planRestore(dstHh.ctx, exportedZip, {
      pool: appPool,
      includePrivate: false,
      includeShared: true,
    });
    await withScope(
      dstHh.ctx,
      (tx) =>
        restoreArchive(tx, dstHh.ctx, exportedZip, plan.digest, {
          includePrivate: false,
          includeShared: true,
        }),
      { pool: appPool },
    );

    const restoredWealth = await adminPool.query<{ broker_minor: string }>(
      `SELECT broker_minor::text AS broker_minor
       FROM public.wealth_days
       WHERE workspace_id = $1::uuid AND visibility = 'shared' AND day = '2026-02-02'`,
      [dstHh.workspace.id],
    );
    expect(restoredWealth.rows).toEqual([{ broker_minor: "99900" }]);
  }, 120_000);

  it("I7 & Promoted Minor 2: rejects archives with malformed bank_row_payload and excludes dismissed booking confirmations from restored rollback digests", async () => {
    const srcOwner = await signUpSession("I7 PM2 Source Owner");
    const srcHh = await createHouseholdWorkspace(
      srcOwner.userId,
      {
        name: "I7 PM2 Source Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const srcWsId = srcHh.workspace.id;
    const srcCtx = srcHh.ctx;
    const srcPrivScope = await loadScope(srcWsId, "private", srcOwner.userId);

    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["inbox"]'::jsonb,
           revision = revision + 1
       WHERE id = $1::uuid`,
      [srcWsId],
    );

    const identityPlnFx: Quote = {
      instrument: "PLN/PLN",
      currency: "PLN",
      value: { n: 1n, d: 1n },
      at: "2026-02-10T12:00:00.000Z",
      source: "identity",
      basis: "fixing",
    };

    const { srcBatchId } = await withScope(
      srcCtx,
      async (tx) => {
        const acc = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'I7 Checking', 'checking', 'PLN', 100000, '2026-01-01')
             RETURNING id`,
            [srcWsId, srcPrivScope.scope_id, srcPrivScope.owner_user_id],
          )
        ).rows[0]!;

        const batch = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.import_batches (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, format, input_hash, status, row_count, expires_at
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 'csv', $5::text, 'preview', 1, now() + interval '1 day'
             )
             RETURNING id`,
            [
              srcWsId,
              srcPrivScope.scope_id,
              srcPrivScope.owner_user_id,
              acc.id,
              "e".repeat(64),
            ],
          )
        ).rows[0]!;

        const rec = await reconcileDetailed(
          tx,
          acc.id,
          [
            {
              booked: "2026-02-10",
              occurred: "2026-02-10",
              amount: { minor: -3250n, currency: "PLN" },
              payee: "PIEKARNIA GRODZKA",
              title: "CHLEB",
              sourceId: "src-pm2-batch-row-1",
            },
          ],
          {
            source: "csv",
            batchId: batch.id,
            quote: identityPlnFx,
          },
        );
        expect(rec.postedIds).toHaveLength(1);
        const txId = rec.postedIds[0]!;

        await tx.client.query(
          `UPDATE public.import_batches
           SET status = 'committed', committed_at = now(), revision = revision + 1
           WHERE id = $1::uuid`,
          [batch.id],
        );

        // Seed a 'review_required' confirmation + a 'dismissed' confirmation attached to the imported tx
        const reviewConf = (
          await tx.client.query<{ id: string }>(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, booking_id, state, account_id, batch_id,
               source, source_ref, row_ref, bank_row_version, bank_row_payload
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               NULL, NULL, 'review_required', $4::uuid, NULL,
               'csv', 'src-pm2-review-1', 'src-pm2-review-1',
               1,
               $5::jsonb
             )
             RETURNING id`,
            [
              srcWsId,
              srcPrivScope.scope_id,
              srcPrivScope.owner_user_id,
              acc.id,
              JSON.stringify({
                booked: "2026-02-10",
                occurred: "2026-02-10",
                amountMinor: "-3250",
                currency: "PLN",
                payee: "PIEKARNIA GRODZKA",
                title: "CHLEB",
                sourceId: "src-pm2-review-1",
                fingerprint: null,
              }),
            ],
          )
        ).rows[0]!;

        await tx.client.query(
          `INSERT INTO public.booking_confirmations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, booking_id, state, account_id, batch_id,
             source, source_ref, resolves_confirmation_id
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, NULL, 'dismissed', $5::uuid, NULL,
             'csv', 'src-pm2-review-1', $6::uuid
           )`,
          [
            srcWsId,
            srcPrivScope.scope_id,
            srcPrivScope.owner_user_id,
            txId,
            acc.id,
            reviewConf.id,
          ],
        );

        return { srcBatchId: batch.id };
      },
      { pool: appPool },
    );

    const exportedZip = await collectAsyncIterable(
      exportAll(srcCtx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        view: "all",
      }),
    );

    // 1. Promoted Minor 2: Restore into clean target workspace -> planRollback + reverseBatch MUST succeed cleanly
    //    (proving 'dismissed' confirmations were excluded from restored after_digest just like live importEffects.ts!)
    const dstOwner = await signUpSession("I7 PM2 Target Owner");
    const dstHh = await createHouseholdWorkspace(
      dstOwner.userId,
      {
        name: "I7 PM2 Target Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );

    const validPlan = await planRestore(dstHh.ctx, exportedZip, {
      pool: appPool,
      includePrivate: true,
      includeShared: true,
    });
    const restored = await withScope(
      dstHh.ctx,
      (tx) =>
        restoreArchive(tx, dstHh.ctx, exportedZip, validPlan.digest, {
          includePrivate: true,
          includeShared: true,
        }),
      { pool: appPool },
    );
    expect(restored.counts.import_batches).toBe(1);

    const restoredBatchId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM public.import_batches WHERE workspace_id = $1::uuid`,
        [dstHh.workspace.id],
      )
    ).rows[0]!.id;
    expect(restoredBatchId).not.toBe(srcBatchId);

    const rbPlan = await withScope(
      dstHh.ctx,
      (tx) => planRollback(tx, restoredBatchId),
      { pool: appPool },
    );
    expect(rbPlan.safe).toHaveLength(1);
    expect(rbPlan.blocked).toHaveLength(0);

    const rbRes = await withScope(
      dstHh.ctx,
      (tx) => reverseBatch(tx, dstHh.ctx, restoredBatchId, rbPlan.digest, "full"),
      { pool: appPool },
    );
    expect(rbRes.safe).toHaveLength(1);
    expect(rbRes.blocked).toHaveLength(0);

    // 2. I7: Malformed bank_row_payload in booking_confirmations.json MUST be rejected by planRestore!
    const baseEntries = await unzipAllBinaryEntries(exportedZip);
    const rebuildTamperedZip = async (
      mutateConfirmations: (rows: Record<string, unknown>[]) => void,
    ): Promise<Uint8Array> => {
      const cloned = new Map<string, Uint8Array>(baseEntries);
      const rawJson = Buffer.from(
        cloned.get("booking_confirmations.json")!,
      ).toString("utf8");
      const rows = JSON.parse(rawJson) as Record<string, unknown>[];
      mutateConfirmations(rows);
      cloned.set(
        "booking_confirmations.json",
        new Uint8Array(Buffer.from(JSON.stringify(rows), "utf8")),
      );
      return zipEntries(
        [...cloned.entries()].map(([name, data]) => ({ name, data })),
      );
    };

    const badPayloads: ReadonlyArray<{
      name: string;
      mutate: (rows: Record<string, unknown>[]) => void;
    }> = [
      {
        name: "impossible calendar date 2026-02-30",
        mutate: (rows) => {
          const rev = rows.find((r) => r.state === "review_required")!;
          (rev.bank_row_payload as Record<string, unknown>).booked =
            "2026-02-30";
        },
      },
      {
        name: "zero amountMinor",
        mutate: (rows) => {
          const rev = rows.find((r) => r.state === "review_required")!;
          (rev.bank_row_payload as Record<string, unknown>).amountMinor = "0";
        },
      },
      {
        name: "missing title field",
        mutate: (rows) => {
          const rev = rows.find((r) => r.state === "review_required")!;
          delete (rev.bank_row_payload as Record<string, unknown>).title;
        },
      },
      {
        name: "null bank_row_version paired with non-null bank_row_payload",
        mutate: (rows) => {
          const rev = rows.find((r) => r.state === "review_required")!;
          rev.bank_row_version = null;
        },
      },
    ];

    const rejectDstOwner = await signUpSession("I7 Reject Target Owner");
    const rejectDstHh = await createHouseholdWorkspace(
      rejectDstOwner.userId,
      {
        name: "I7 Reject Target Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );

    for (const tc of badPayloads) {
      const tamperedZip = await rebuildTamperedZip(tc.mutate);
      await expect(
        planRestore(rejectDstHh.ctx, tamperedZip, {
          pool: appPool,
          includePrivate: true,
          includeShared: true,
        }),
        `expected rejection for ${tc.name}`,
      ).rejects.toThrow(ValidationError);
    }
  }, 120_000);
});
