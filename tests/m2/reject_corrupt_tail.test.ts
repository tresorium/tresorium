import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sharp from "../../apps/api/node_modules/sharp/dist/index.mjs";
import {
  AUDIT_ACTIONS,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import {
  download,
  downloadDocumentStream,
  issueTicket,
} from "../../apps/api/src/documents/download.js";
import {
  cleanupOrphanedDocuments,
  createDiskStorageBackend,
  createS3StorageBackend,
  DocumentIntegrityError,
  DocumentStorageError,
  type DocumentStorageBackend,
  put,
  resolveDocumentBufferDir,
  revokeAndDeleteDocument,
} from "../../apps/api/src/documents/store.js";
import { exportAll } from "../../apps/api/src/export.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, rotateScopeDek } from "../../apps/api/src/vault.js";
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
  Uint8ArrayWriter,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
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

function sha256Hex(data: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

async function createLargeExifJpeg(): Promise<Buffer> {
  // Multi-chunk (~180 KiB+) noisy RGB image with EXIF + GPS so chunk-reordering
  // and last-byte corruption tests run across multiple 64 KiB stream chunks.
  const width = 480;
  const height = 480;
  const rawPixels = crypto.randomBytes(width * height * 3);
  return await sharp(rawPixels, {
    raw: { width, height, channels: 3 },
  })
    .withMetadata({ orientation: 6 })
    .withExifMerge({
      IFD0: { Make: "TresoriumTestCam", Model: "M2-12" },
      IFD3: {
        GPSLatitudeRef: "N",
        GPSLatitude: "52/1 13/1 47/1",
        GPSLongitudeRef: "E",
        GPSLongitude: "21/1 0/1 44/1",
      },
    })
    .jpeg({ quality: 92 })
    .toBuffer();
}

function createSamplePdf(
  marker = "TRESORIUM-PDF-CONTENT",
  padBytes = 8192,
): Buffer {
  const padding = crypto.randomBytes(padBytes).toString("hex");
  return Buffer.from(
    [
      "%PDF-1.4",
      `% ${marker}`,
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Note (${padding}) >> endobj`,
      "xref",
      "0 4",
      "0000000000 65535 f ",
      "trailer << /Size 4 /Root 1 0 R >>",
      "startxref",
      "190",
      "%%EOF",
      "",
    ].join("\n"),
    "utf8",
  );
}

function buildMultipartUpload(params: {
  readonly fields?: Record<string, string>;
  readonly filename: string;
  readonly contentType: string;
  readonly data: Buffer;
}): { readonly boundary: string; readonly payload: Buffer } {
  const boundary = `----TresoriumM212${crypto.randomBytes(8).toString("hex")}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(params.fields ?? {})) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        "utf8",
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${params.filename}"\r\nContent-Type: ${params.contentType}\r\n\r\n`,
      "utf8",
    ),
  );
  parts.push(params.data);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));
  return { boundary, payload: Buffer.concat(parts) };
}

interface MockS3Server {
  readonly endpoint: string;
  readonly bucket: string;
  readonly objects: Map<string, Buffer>;
  failNextPut: boolean;
  close(): Promise<void>;
}

/**
 * Lightweight S3-compatible path-style HTTP server (`PUT`, `GET`, `DELETE`)
 * exercising real `@aws-sdk/client-s3` SigV4 signing, streaming, and error paths.
 */
async function startMockS3Server(bucket = "tresorium-private"): Promise<MockS3Server> {
  const objects = new Map<string, Buffer>();
  const state: { failNextPut: boolean } = { failNextPut: false };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname.replace(/^\/+/, "");
    const slashIdx = pathname.indexOf("/");
    const reqBucket = slashIdx === -1 ? pathname : pathname.slice(0, slashIdx);
    const key = slashIdx === -1 ? "" : decodeURIComponent(pathname.slice(slashIdx + 1));

    if (reqBucket !== bucket) {
      res.writeHead(404, { "content-type": "application/xml" });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchBucket</Code><Message>Bucket not found</Message></Error>`,
      );
      return;
    }

    if (req.method === "PUT") {
      if (state.failNextPut) {
        state.failNextPut = false;
        req.resume();
        res.writeHead(500, { "content-type": "application/xml" });
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>Injected storage failure</Message></Error>`,
        );
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const buf = Buffer.concat(chunks);
        objects.set(key, buf);
        const etag = `"${crypto.createHash("md5").update(buf).digest("hex")}"`;
        res.writeHead(200, { etag });
        res.end();
      });
      req.on("error", () => {
        res.destroy();
      });
      return;
    }

    if (req.method === "GET") {
      const obj = objects.get(key);
      if (!obj) {
        res.writeHead(404, { "content-type": "application/xml" });
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message><Key>${key}</Key></Error>`,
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
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock S3 server");
  }

  return {
    endpoint: `http://127.0.0.1:${addr.port}`,
    bucket,
    objects,
    get failNextPut() {
      return state.failNextPut;
    },
    set failNextPut(val: boolean) {
      state.failNextPut = val;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function readStreamCountingBytes(
  stream: Readable,
): Promise<{ readonly bytesSent: number; readonly data: Buffer }> {
  const chunks: Buffer[] = [];
  let bytesSent = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytesSent += buf.byteLength;
    chunks.push(buf);
  }
  return { bytesSent, data: Buffer.concat(chunks) };
}

async function countFilesInDir(dirPath: string): Promise<number> {
  try {
    const entries = await fs.readdir(dirPath);
    return entries.length;
  } catch {
    return 0;
  }
}

async function collectZipBytes(
  iterable: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function unzipBinaryEntries(
  zipBytes: Uint8Array,
): Promise<Map<string, Uint8Array>> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    const out = new Map<string, Uint8Array>();
    for (const entry of entries) {
      if (entry.directory || !entry.getData) continue;
      if (entry.filename.endsWith(".json") || entry.filename.endsWith(".csv")) {
        const text = await entry.getData(new TextWriter());
        out.set(entry.filename, new Uint8Array(Buffer.from(text, "utf8")));
      } else {
        const bin = await entry.getData(new Uint8ArrayWriter());
        out.set(entry.filename, bin);
      }
    }
    return out;
  } finally {
    await reader.close();
  }
}

describe("M2-12 · Szyfrowanie i pobieranie (reject_corrupt_tail — Disk & S3)", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: ReturnType<typeof createKeyring>;
  let sampleJpeg: Buffer;
  let samplePdf: Buffer;
  let tempRoot: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    sampleJpeg = await createLargeExifJpeg();
    samplePdf = createSamplePdf();
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m212-"));
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  describe.each(["disk", "s3"] as const)(
    "storage backend: %s",
    (backendKind) => {
      let storage: DocumentStorageBackend;
      let diskRootDir: string;
      let bufferDir: string;
      let mockS3: MockS3Server | null = null;
      let app: Awaited<ReturnType<typeof buildServer>>;
      const capturedLogs: string[] = [];
      let beforeSendHook: ((documentId: Id) => Promise<void> | void) | null = null;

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
      const origin =
        backendKind === "disk"
          ? "http://localhost:3212"
          : "http://localhost:3213";

      async function mutateCiphertextObject(
        storageKey: string,
        transform: (buf: Buffer) => Buffer,
      ): Promise<void> {
        if (backendKind === "disk") {
          const fullPath = path.join(diskRootDir, storageKey);
          const original = await fs.readFile(fullPath);
          await fs.writeFile(fullPath, transform(original), { mode: 0o600 });
        } else {
          const original = mockS3!.objects.get(storageKey);
          if (!original) {
            throw new Error(`Missing mock S3 object: ${storageKey}`);
          }
          mockS3!.objects.set(storageKey, transform(Buffer.from(original)));
        }
      }

      async function readRawStoredCiphertext(
        storageKey: string,
      ): Promise<Buffer | null> {
        if (backendKind === "disk") {
          try {
            return await fs.readFile(path.join(diskRootDir, storageKey));
          } catch {
            return null;
          }
        }
        const raw = mockS3!.objects.get(storageKey);
        return raw ? Buffer.from(raw) : null;
      }

      async function signUpVerifiedUser(name: string): Promise<TestUser> {
        const email = `m212-${backendKind}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
        const password = `DocPass!-${crypto.randomBytes(6).toString("hex")}`;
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

      beforeAll(async () => {
        bufferDir = path.join(tempRoot, `buf-${backendKind}`);
        await fs.mkdir(bufferDir, { recursive: true, mode: 0o700 });

        if (backendKind === "disk") {
          diskRootDir = path.join(tempRoot, "disk-store");
          storage = createDiskStorageBackend(diskRootDir);
        } else {
          mockS3 = await startMockS3Server("tresorium-private-docs");
          storage = createS3StorageBackend({
            bucket: mockS3.bucket,
            region: "auto",
            endpoint: mockS3.endpoint,
            accessKeyId: "test-r2-access-key",
            secretAccessKey: "test-r2-secret-key",
            forcePathStyle: true,
          });
        }

        const logStream = {
          write(chunk: string) {
            capturedLogs.push(chunk);
          },
        };

        app = await buildServer({
          logger: {
            level: "info",
            stream: logStream,
          },
          staticDir: false,
          pool: appPool,
          verifyMigrations: false,
          rateLimit: false,
          keyring,
          documentStorage: storage,
          documentBufferDir: bufferDir,
          documentOnBeforeSend: async (docId) => {
            if (beforeSendHook) {
              await beforeSendHook(docId);
            }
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

        ownerA = await signUpVerifiedUser("Doc Owner A");
        memberB = await signUpVerifiedUser("Doc Member B");
        viewerC = await signUpVerifiedUser("Doc Viewer C");

        const hh = await createHouseholdWorkspace(
          ownerA.userId,
          {
            name: `M2-12 Vault (${backendKind})`,
            baseCurrency: "PLN",
            timezone: "Europe/Warsaw",
            country: "PL",
          },
          { bootstrapDb: bootstrapPool, auditDb: auditPool },
        );
        workspaceId = hh.workspace.id;
        ctxA = hh.ctx;

        // Enable receipts_invoices + household modules
        await adminPool.query(
          `UPDATE public.workspaces
           SET enabled_modules = '["household","receipts_invoices"]'::jsonb
           WHERE id = $1::uuid`,
          [workspaceId],
        );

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

        const scopeRows = await adminPool.query<{
          id: string;
          workspace_id: string;
          owner_user_id: string;
          visibility: "private" | "shared";
        }>(
          `SELECT id, workspace_id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid`,
          [workspaceId],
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
        scopeShared = toScope(
          scopeRows.rows.find((r) => r.visibility === "shared")!,
        );
        scopeAPriv = toScope(
          scopeRows.rows.find(
            (r) => r.visibility === "private" && r.owner_user_id === ownerA.userId,
          )!,
        );
        scopeBPriv = toScope(
          scopeRows.rows.find(
            (r) => r.visibility === "private" && r.owner_user_id === memberB.userId,
          )!,
        );
      }, 60_000);

      afterAll(async () => {
        await app?.close();
        await storage?.close?.();
        await mockS3?.close();
      });

      it("encrypts streaming uploads with envelope DEK, verifies SHA-256 on download, enforces strict security headers & log redaction, and never exposes storage keys or URLs", async () => {
        // 1. Upload EXIF JPEG via HTTP POST /api/v1/documents (sanitized to WebP + encrypted!)
        const upload = buildMultipartUpload({
          fields: {
            docType: "receipt",
            visibility: "private",
            capturedOn: "2026-04-10",
            currency: "PLN",
            totalMinor: "4599",
          },
          filename: "camera-gps-receipt.jpg",
          contentType: "image/jpeg",
          data: sampleJpeg,
        });

        const uploadRes = await app.inject({
          method: "POST",
          url: "/api/v1/documents",
          headers: {
            origin,
            cookie: ownerA.cookie,
            "x-csrf-token": ownerA.csrfToken,
            "x-workspace-id": workspaceId,
            "content-type": `multipart/form-data; boundary=${upload.boundary}`,
          },
          payload: upload.payload,
        });
        expect(uploadRes.statusCode).toBe(201);
        const uploadBody = uploadRes.json() as {
          document: {
            id: Id;
            mimeType: string;
            plainSizeBytes: number;
            sha256Hex: string;
            visibility: string;
            docType: string;
            version: number;
          };
        };
        const docId = uploadBody.document.id;
        expect(uploadBody.document.mimeType).toBe("image/webp");
        expect(uploadBody.document.visibility).toBe("private");
        expect(uploadBody.document.docType).toBe("receipt");
        expect(uploadBody.document.version).toBe(1);

        // Fetch DB row via admin to inspect encrypted storage metadata
        const dbRowRes = await adminPool.query<{
          status: string;
          storage_backend: string;
          storage_key: string;
          cipher_size_bytes: string;
          plain_size_bytes: string;
          plain_sha256: Buffer;
          wrapped_file_key: Buffer;
          content_nonce: Buffer;
          content_tag: Buffer;
          key_version: number;
        }>(
          `SELECT status, storage_backend, storage_key,
                  cipher_size_bytes::text, plain_size_bytes::text,
                  plain_sha256, wrapped_file_key, content_nonce, content_tag, key_version
           FROM public.documents
           WHERE id = $1::uuid`,
          [docId],
        );
        const dbRow = dbRowRes.rows[0]!;
        expect(dbRow.status).toBe("ready");
        expect(dbRow.storage_backend).toBe(backendKind);
        expect(dbRow.storage_key).toMatch(/^docs\/[0-9a-f]{48}\.enc$/);
        expect(dbRow.storage_key).not.toContain("camera-gps-receipt");
        expect(dbRow.plain_sha256.toString("hex")).toBe(
          uploadBody.document.sha256Hex,
        );
        expect(Number(dbRow.cipher_size_bytes)).toBe(
          Number(dbRow.plain_size_bytes),
        );

        // Raw stored bytes MUST be ciphertext (NOT RIFF/WEBP plaintext!)
        const rawStored = await readRawStoredCiphertext(dbRow.storage_key);
        expect(rawStored).not.toBeNull();
        expect(rawStored!.byteLength).toBe(Number(dbRow.cipher_size_bytes));
        expect(rawStored!.subarray(0, 4).toString("ascii")).not.toBe("RIFF");
        expect(rawStored!.toString("latin1")).not.toContain("TresoriumTestCam");

        // API upload & list responses MUST NOT leak storage_key, backend, or URLs
        expect(uploadRes.body).not.toContain(dbRow.storage_key);
        expect(uploadRes.body).not.toContain("http://127.0.0.1");
        expect(uploadRes.body).not.toContain("wrapped_file_key");
        expect(uploadRes.body).not.toContain("content_tag");

        const listRes = await app.inject({
          method: "GET",
          url: "/api/v1/documents?view=mine",
          headers: {
            cookie: ownerA.cookie,
            "x-workspace-id": workspaceId,
          },
        });
        expect(listRes.statusCode).toBe(200);
        expect(listRes.body).not.toContain(dbRow.storage_key);
        expect(
          (listRes.json() as { documents: Array<{ id: string }> }).documents.some(
            (d) => d.id === docId,
          ),
        ).toBe(true);

        // 2. Issue 60s JWS ticket
        const ticketRes = await app.inject({
          method: "POST",
          url: `/api/v1/documents/${docId}/ticket`,
          headers: {
            origin,
            cookie: ownerA.cookie,
            "x-csrf-token": ownerA.csrfToken,
            "x-workspace-id": workspaceId,
          },
        });
        expect(ticketRes.statusCode).toBe(200);
        expect(ticketRes.headers["cache-control"]).toBe("no-store");
        const { ticket, expiresInSeconds } = ticketRes.json() as {
          ticket: string;
          expiresInSeconds: number;
        };
        expect(expiresInSeconds).toBe(60);
        expect(ticket.split(".")).toHaveLength(3);

        // 3. Reject Range requests with 416 & 0 document bytes sent
        const rangeRes = await app.inject({
          method: "GET",
          url: `/api/v1/documents/${docId}/download?ticket=${encodeURIComponent(ticket)}`,
          headers: {
            cookie: ownerA.cookie,
            "x-workspace-id": workspaceId,
            range: "bytes=0-31",
          },
        });
        expect(rangeRes.statusCode).toBe(416);
        expect(rangeRes.headers["accept-ranges"]).toBe("none");
        expect(rangeRes.headers["content-disposition"]).toBeUndefined();

        // 4. Reject unauthenticated download even with valid ticket -> 401
        const unauthRes = await app.inject({
          method: "GET",
          url: `/api/v1/documents/${docId}/download?ticket=${encodeURIComponent(ticket)}`,
        });
        expect(unauthRes.statusCode).toBe(401);

        // 5. Valid download via ?ticket= query AND via X-Download-Ticket header
        const dlRes = await app.inject({
          method: "GET",
          url: `/api/v1/documents/${docId}/download?ticket=${encodeURIComponent(ticket)}`,
          headers: {
            cookie: ownerA.cookie,
            "x-workspace-id": workspaceId,
          },
        });
        expect(dlRes.statusCode).toBe(200);
        expect(dlRes.headers["content-type"]).toBe("image/webp");
        expect(String(dlRes.headers["content-disposition"])).toMatch(
          /^attachment; filename="[A-Za-z0-9._-]+\.webp"$/,
        );
        expect(dlRes.headers["content-security-policy"]).toBe("sandbox");
        expect(dlRes.headers["x-content-type-options"]).toBe("nosniff");
        expect(dlRes.headers["cache-control"]).toBe("no-store");
        expect(dlRes.headers["referrer-policy"]).toBe("no-referrer");
        expect(dlRes.headers["accept-ranges"]).toBe("none");
        expect(sha256Hex(dlRes.rawPayload)).toBe(uploadBody.document.sha256Hex);
        expect(dlRes.rawPayload.subarray(0, 4).toString("ascii")).toBe("RIFF");

        // Verify zero storage URL/key in headers
        const allHeadersText = JSON.stringify(dlRes.headers);
        expect(allHeadersText).not.toContain(dbRow.storage_key);
        expect(allHeadersText).not.toContain("tresorium-private-docs");
        expect(allHeadersText).not.toContain("X-Amz-Signature");

        // Header-based ticket download also works
        const dlHeaderRes = await app.inject({
          method: "GET",
          url: `/api/v1/documents/${docId}/download`,
          headers: {
            cookie: ownerA.cookie,
            "x-workspace-id": workspaceId,
            "x-download-ticket": ticket,
          },
        });
        expect(dlHeaderRes.statusCode).toBe(200);
        expect(sha256Hex(dlHeaderRes.rawPayload)).toBe(
          uploadBody.document.sha256Hex,
        );

        // Verify ticket was NEVER written into Fastify logs (neither query nor header)
        const allLogs = capturedLogs.join("\n");
        expect(allLogs).not.toContain(ticket);
        expect(allLogs).not.toContain(ticket.slice(0, 32));
        expect(allLogs).not.toContain(dbRow.storage_key);

        // Verify immutable private ciphertext buffer cleaned up (0 leftover files)
        expect(await countFilesInDir(bufferDir)).toBe(0);

        // Verify early stream abort ALSO cleans up private ciphertext buffer immediately
        const abortedStream = await download(ctxA, ticket, {
          pool: appPool,
          keyring,
          storage,
          bufferDir,
        });
        abortedStream.on("error", () => undefined);
        abortedStream.destroy(new Error("CLIENT_ABORTED"));
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(await countFilesInDir(bufferDir)).toBe(0);

        // Verify DEK rotation preserves readability of previously stored document
        await withScope(
          ctxA,
          async (tx) => {
            await rotateScopeDek(tx, scopeAPriv, { keyring });
          },
          { pool: appPool },
        );
        const afterRotateStream = await download(ctxA, ticket, {
          pool: appPool,
          keyring,
          storage,
          bufferDir,
        });
        const afterRotate = await readStreamCountingBytes(afterRotateStream);
        expect(sha256Hex(afterRotate.data)).toBe(uploadBody.document.sha256Hex);
        expect(await countFilesInDir(bufferDir)).toBe(0);
      });

      it("rejects corrupt last byte, corrupt auth tag, reordered chunks, swapped objects, truncated stream, and extra trailing bytes with bytesSent === 0", async () => {
        const docAId = await withScope(
          ctxA,
          async (tx) =>
            put(tx, scopeAPriv, Readable.from(sampleJpeg), {
              storage,
              keyring,
              declaredFilename: "multi-chunk.jpg",
              declaredMime: "image/jpeg",
            }),
          { pool: appPool },
        );
        const docBId = await withScope(
          ctxA,
          async (tx) =>
            put(tx, scopeAPriv, Readable.from(samplePdf), {
              storage,
              keyring,
              declaredFilename: "second.pdf",
              declaredMime: "application/pdf",
            }),
          { pool: appPool },
        );

        const metaA = (
          await adminPool.query<{
            storage_key: string;
            content_tag: Buffer;
            plain_sha256: Buffer;
          }>(
            `SELECT storage_key, content_tag, plain_sha256
             FROM public.documents WHERE id = $1::uuid`,
            [docAId],
          )
        ).rows[0]!;
        const metaB = (
          await adminPool.query<{ storage_key: string }>(
            `SELECT storage_key FROM public.documents WHERE id = $1::uuid`,
            [docBId],
          )
        ).rows[0]!;

        const cleanCipherA = (await readRawStoredCiphertext(metaA.storage_key))!;
        const cleanCipherB = (await readRawStoredCiphertext(metaB.storage_key))!;
        expect(cleanCipherA.byteLength).toBeGreaterThan(64 * 1024);

        const ticketA = await issueTicket(ctxA, docAId, {
          pool: appPool,
          keyring,
        });

        async function assertZeroBytesOnCorruptDownload(label: string) {
          let bytesSent = 0;
          let caughtErr: unknown = null;
          try {
            const stream = await download(ctxA, ticketA, {
              pool: appPool,
              keyring,
              storage,
              bufferDir,
            });
            for await (const chunk of stream) {
              bytesSent += Buffer.from(chunk).byteLength;
            }
          } catch (err) {
            caughtErr = err;
          }
          expect(caughtErr, `${label} must fail verification`).toBeInstanceOf(
            DocumentIntegrityError,
          );
          expect(bytesSent, `${label} must send 0 bytes`).toBe(0);
          expect(await countFilesInDir(bufferDir)).toBe(0);

          // HTTP route must also emit 0 document bytes (no 200, no attachment)
          const httpRes = await app.inject({
            method: "GET",
            url: `/api/v1/documents/${docAId}/download`,
            headers: {
              cookie: ownerA.cookie,
              "x-workspace-id": workspaceId,
              "x-download-ticket": ticketA,
            },
          });
          expect(httpRes.statusCode).toBe(500);
          expect(httpRes.headers["content-disposition"]).toBeUndefined();
          expect(httpRes.json().code).toBe("DOCUMENT_INTEGRITY_FAILED");
          expect(await countFilesInDir(bufferDir)).toBe(0);
        }

        // Case 1: Corrupt LAST byte of ciphertext
        await mutateCiphertextObject(metaA.storage_key, (buf) => {
          const copy = Buffer.from(buf);
          copy[copy.byteLength - 1] = copy[copy.byteLength - 1]! ^ 0x01;
          return copy;
        });
        await assertZeroBytesOnCorruptDownload("corrupt last byte");

        // Case 2: Reordered / swapped ciphertext chunks (first half <-> second half)
        await mutateCiphertextObject(metaA.storage_key, () => {
          const mid = Math.floor(cleanCipherA.byteLength / 2);
          return Buffer.concat([
            cleanCipherA.subarray(mid),
            cleanCipherA.subarray(0, mid),
          ]);
        });
        await assertZeroBytesOnCorruptDownload("reordered chunks");

        // Case 3: Truncated ciphertext (missing last 17 bytes)
        await mutateCiphertextObject(metaA.storage_key, () =>
          cleanCipherA.subarray(0, cleanCipherA.byteLength - 17),
        );
        await assertZeroBytesOnCorruptDownload("truncated ciphertext");

        // Case 4: Extra trailing byte appended
        await mutateCiphertextObject(metaA.storage_key, () =>
          Buffer.concat([cleanCipherA, Buffer.from([0x42])]),
        );
        await assertZeroBytesOnCorruptDownload("extra trailing byte");

        // Case 5: Cross-record object swap (replace A's ciphertext with B's ciphertext)
        await mutateCiphertextObject(metaA.storage_key, () =>
          Buffer.from(cleanCipherB),
        );
        await assertZeroBytesOnCorruptDownload("cross-record swapped object");

        // Restore valid ciphertext, then Case 6: Corrupt GCM auth tag in DB
        await mutateCiphertextObject(metaA.storage_key, () =>
          Buffer.from(cleanCipherA),
        );
        const badTag = Buffer.from(metaA.content_tag);
        badTag[badTag.byteLength - 1] = badTag[badTag.byteLength - 1]! ^ 0xff;
        await adminPool.query(
          `UPDATE public.documents SET content_tag = $1::bytea WHERE id = $2::uuid`,
          [badTag, docAId],
        );
        await assertZeroBytesOnCorruptDownload("corrupt GCM auth tag");

        // Restore valid tag -> valid download succeeds with matching SHA-256!
        await adminPool.query(
          `UPDATE public.documents SET content_tag = $1::bytea WHERE id = $2::uuid`,
          [metaA.content_tag, docAId],
        );
        const okStream = await download(ctxA, ticketA, {
          pool: appPool,
          keyring,
          storage,
          bufferDir,
        });
        const ok = await readStreamCountingBytes(okStream);
        expect(sha256Hex(ok.data)).toBe(metaA.plain_sha256.toString("hex"));
      });

      it("returns 404 with bytesSent === 0 for another user, expired ticket, revoked/deleted doc, epoch bump, and pre-send revocation race", async () => {
        const sharedDocId = await withScope(
          ctxA,
          async (tx) =>
            put(tx, scopeShared, Readable.from(samplePdf), {
              storage,
              keyring,
              declaredFilename: "shared-bill.pdf",
              declaredMime: "application/pdf",
            }),
          { pool: appPool },
        );
        const privateDocId = await withScope(
          ctxA,
          async (tx) =>
            put(tx, scopeAPriv, Readable.from(samplePdf), {
              storage,
              keyring,
              declaredFilename: "private-receipt.pdf",
              declaredMime: "application/pdf",
            }),
          { pool: appPool },
        );

        const ticketForA = await issueTicket(ctxA, sharedDocId, {
          pool: appPool,
          keyring,
        });
        const ticketForB = await issueTicket(ctxB, sharedDocId, {
          pool: appPool,
          keyring,
        });

        // 1. Valid ticket minted for Owner A used by Member B -> 404 & bytesSent === 0
        let crossUserBytes = 0;
        await expect(
          download(ctxB, ticketForA, {
            pool: appPool,
            keyring,
            storage,
            bufferDir,
          }).then(async (s) => {
            for await (const c of s) crossUserBytes += Buffer.from(c).byteLength;
          }),
        ).rejects.toBeInstanceOf(NotFoundError);
        expect(crossUserBytes).toBe(0);

        const httpCrossUser = await app.inject({
          method: "GET",
          url: `/api/v1/documents/${sharedDocId}/download`,
          headers: {
            cookie: memberB.cookie,
            "x-workspace-id": workspaceId,
            "x-download-ticket": ticketForA,
          },
        });
        expect(httpCrossUser.statusCode).toBe(404);
        expect(httpCrossUser.headers["content-disposition"]).toBeUndefined();

        // 2. Member B cannot mint ticket for Owner A's private doc -> 404
        const foreignTicketRes = await app.inject({
          method: "POST",
          url: `/api/v1/documents/${privateDocId}/ticket`,
          headers: {
            origin,
            cookie: memberB.cookie,
            "x-csrf-token": memberB.csrfToken,
            "x-workspace-id": workspaceId,
          },
        });
        expect(foreignTicketRes.statusCode).toBe(404);

        // 3. Valid ticket used against mismatched URL :id -> 404
        const mismatchIdRes = await app.inject({
          method: "GET",
          url: `/api/v1/documents/${privateDocId}/download`,
          headers: {
            cookie: ownerA.cookie,
            "x-workspace-id": workspaceId,
            "x-download-ticket": ticketForA,
          },
        });
        expect(mismatchIdRes.statusCode).toBe(404);

        // 4. Expired 60s ticket (now + 61s) -> 404 & bytesSent === 0
        await expect(
          download(ctxA, ticketForA, {
            pool: appPool,
            keyring,
            storage,
            bufferDir,
            now: new Date(Date.now() + 61_000),
          }),
        ).rejects.toBeInstanceOf(NotFoundError);

        // 5. Tampered JWS signature -> 404
        const tampered = `${ticketForA.slice(0, -4)}AAAA`;
        const tamperedRes = await app.inject({
          method: "GET",
          url: `/api/v1/documents/${sharedDocId}/download`,
          headers: {
            cookie: ownerA.cookie,
            "x-workspace-id": workspaceId,
            "x-download-ticket": tampered,
          },
        });
        expect(tamperedRes.statusCode).toBe(404);

        // 6. Viewer C can download shared doc with own ticket, CANNOT upload or delete (403)
        const viewerTicketRes = await app.inject({
          method: "POST",
          url: `/api/v1/documents/${sharedDocId}/ticket`,
          headers: {
            origin,
            cookie: viewerC.cookie,
            "x-csrf-token": viewerC.csrfToken,
            "x-workspace-id": workspaceId,
          },
        });
        expect(viewerTicketRes.statusCode).toBe(200);
        const viewerDlRes = await app.inject({
          method: "GET",
          url: `/api/v1/documents/${sharedDocId}/download`,
          headers: {
            cookie: viewerC.cookie,
            "x-workspace-id": workspaceId,
            "x-download-ticket": (viewerTicketRes.json() as { ticket: string }).ticket,
          },
        });
        expect(viewerDlRes.statusCode).toBe(200);

        const viewerDelRes = await app.inject({
          method: "DELETE",
          url: `/api/v1/documents/${sharedDocId}`,
          headers: {
            origin,
            cookie: viewerC.cookie,
            "x-csrf-token": viewerC.csrfToken,
            "x-workspace-id": workspaceId,
            "idempotency-key": `viewer-del-${crypto.randomBytes(4).toString("hex")}`,
          },
        });
        expect(viewerDelRes.statusCode).toBe(403);

        // 7. Membership epoch bump invalidates previously minted ticket -> 404
        await adminPool.query(
          `UPDATE public.memberships
           SET epoch = epoch + 1, updated_at = now()
           WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
          [workspaceId, memberB.userId],
        );
        const staleEpochRes = await app.inject({
          method: "GET",
          url: `/api/v1/documents/${sharedDocId}/download`,
          headers: {
            cookie: memberB.cookie,
            "x-workspace-id": workspaceId,
            "x-download-ticket": ticketForB,
          },
        });
        expect(staleEpochRes.statusCode).toBe(404);

        // 8. Pre-send revocation race (document revoked right between Pass 1 verify & Pass 2 send) -> 404 & bytesSent === 0
        const raceTicket = await issueTicket(ctxA, sharedDocId, {
          pool: appPool,
          keyring,
        });
        let raceFired = false;
        beforeSendHook = async (id) => {
          if (id === sharedDocId && !raceFired) {
            raceFired = true;
            await withScope(
              ctxA,
              async (tx) => {
                await revokeAndDeleteDocument(tx, sharedDocId, { storage });
              },
              { pool: appPool },
            );
          }
        };
        try {
          const raceRes = await app.inject({
            method: "GET",
            url: `/api/v1/documents/${sharedDocId}/download`,
            headers: {
              cookie: ownerA.cookie,
              "x-workspace-id": workspaceId,
              "x-download-ticket": raceTicket,
            },
          });
          expect(raceFired).toBe(true);
          expect(raceRes.statusCode).toBe(404);
          expect(raceRes.headers["content-disposition"]).toBeUndefined();
          expect(await countFilesInDir(bufferDir)).toBe(0);
        } finally {
          beforeSendHook = null;
        }

        // 9. Deleting a document via DELETE /api/v1/documents/:id bumps version, deletes object, and invalidates ticket -> 404
        const privTicket = await issueTicket(ctxA, privateDocId, {
          pool: appPool,
          keyring,
        });
        const privKeyBefore = (
          await adminPool.query<{ storage_key: string }>(
            `SELECT storage_key FROM public.documents WHERE id = $1::uuid`,
            [privateDocId],
          )
        ).rows[0]!.storage_key;

        const delRes = await app.inject({
          method: "DELETE",
          url: `/api/v1/documents/${privateDocId}`,
          headers: {
            origin,
            cookie: ownerA.cookie,
            "x-csrf-token": ownerA.csrfToken,
            "x-workspace-id": workspaceId,
            "idempotency-key": `del-priv-${crypto.randomBytes(4).toString("hex")}`,
          },
        });
        expect(delRes.statusCode).toBe(204);

        const afterDelRow = (
          await adminPool.query<{
            status: string;
            version: number;
            deleted_at: Date | null;
          }>(
            `SELECT status, version, deleted_at
             FROM public.documents WHERE id = $1::uuid`,
            [privateDocId],
          )
        ).rows[0]!;
        expect(afterDelRow.status).toBe("deleted");
        expect(afterDelRow.version).toBe(2);
        expect(afterDelRow.deleted_at).not.toBeNull();
        expect(await readRawStoredCiphertext(privKeyBefore)).toBeNull();

        const afterDelDl = await app.inject({
          method: "GET",
          url: `/api/v1/documents/${privateDocId}/download`,
          headers: {
            cookie: ownerA.cookie,
            "x-workspace-id": workspaceId,
            "x-download-ticket": privTicket,
          },
        });
        expect(afterDelDl.statusCode).toBe(404);
      });

      it("cleans up orphaned storage objects on interrupted write and enclosing transaction rollback", async () => {
        // 1. Transaction rollback after put() succeeds -> rollback hook deletes storage object!
        let rolledBackDocId: Id | null = null;
        let rolledBackStorageKey: string | null = null;

        await expect(
          withScope(
            ctxA,
            async (tx) => {
              rolledBackDocId = await put(tx, scopeAPriv, Readable.from(samplePdf), {
                storage,
                keyring,
                declaredFilename: "rollback-test.pdf",
                declaredMime: "application/pdf",
              });
              const r = await tx.client.query<{ storage_key: string }>(
                `SELECT storage_key FROM public.documents WHERE id = $1::uuid`,
                [rolledBackDocId],
              );
              rolledBackStorageKey = r.rows[0]!.storage_key;
              throw new Error("SIMULATED_TX_ROLLBACK");
            },
            { pool: appPool },
          ),
        ).rejects.toThrow("SIMULATED_TX_ROLLBACK");

        expect(rolledBackDocId).not.toBeNull();
        expect(rolledBackStorageKey).not.toBeNull();

        const rowAfterRollback = await adminPool.query(
          `SELECT id FROM public.documents WHERE id = $1::uuid`,
          [rolledBackDocId],
        );
        expect(rowAfterRollback.rows).toHaveLength(0);
        expect(await readRawStoredCiphertext(rolledBackStorageKey!)).toBeNull();

        // 2. Storage backend write failure -> zero rows persisted & zero temp leftovers!
        if (backendKind === "s3") {
          const objectCountBefore = mockS3!.objects.size;
          mockS3!.failNextPut = true;
          await expect(
            withScope(
              ctxA,
              async (tx) =>
                put(tx, scopeAPriv, Readable.from(samplePdf), {
                  storage,
                  keyring,
                  declaredFilename: "fail-s3.pdf",
                  declaredMime: "application/pdf",
                }),
              { pool: appPool },
            ),
          ).rejects.toThrow();
          expect(mockS3!.objects.size).toBe(objectCountBefore);
        } else {
          // Stream error mid-upload -> zero temp files left in diskRootDir/tmp
          const failingStream = new Readable({
            read() {
              this.push(samplePdf.subarray(0, 64));
              this.destroy(new Error("SIMULATED_UPLOAD_ABORT"));
            },
          });
          await expect(
            withScope(
              ctxA,
              async (tx) =>
                put(tx, scopeAPriv, failingStream, {
                  storage,
                  keyring,
                  declaredFilename: "aborted.pdf",
                  declaredMime: "application/pdf",
                }),
              { pool: appPool },
            ),
          ).rejects.toThrow();
          expect(await countFilesInDir(path.join(diskRootDir, "tmp"))).toBe(0);
        }
      });

      it("exports verified decrypted visible documents in ZIP without leaking private other-member docs or crypto/storage keys", async () => {
        const ownerPrivDocId = await withScope(
          ctxA,
          async (tx) =>
            put(tx, scopeAPriv, Readable.from(sampleJpeg), {
              storage,
              keyring,
              docType: "receipt",
              declaredFilename: "owner-private.jpg",
              declaredMime: "image/jpeg",
              originalFilename: "owner-private.jpg",
            }),
          { pool: appPool },
        );
        const sharedDocId = await withScope(
          ctxA,
          async (tx) =>
            put(tx, scopeShared, Readable.from(samplePdf), {
              storage,
              keyring,
              docType: "invoice",
              declaredFilename: "shared-invoice.pdf",
              declaredMime: "application/pdf",
              originalFilename: "shared-invoice.pdf",
              counterpartyTaxId: "PL5261040828",
              netMinor: "10000",
              vatMinor: "2300",
              vatRateBps: 2300,
            }),
          { pool: appPool },
        );
        const memberPrivDocId = await withScope(
          ctxB,
          async (tx) =>
            put(tx, scopeBPriv, Readable.from(createSamplePdf("MEMBER-B-SECRET")), {
              storage,
              keyring,
              docType: "receipt",
              declaredFilename: "member-b-secret.pdf",
              declaredMime: "application/pdf",
              originalFilename: "member-b-secret.pdf",
            }),
          { pool: appPool },
        );

        const expectedMeta = await adminPool.query<{
          id: string;
          storage_key: string;
          plain_sha256: Buffer;
        }>(
          `SELECT id, storage_key, plain_sha256
           FROM public.documents
           WHERE id = ANY($1::uuid[])`,
          [[ownerPrivDocId, sharedDocId, memberPrivDocId]],
        );
        const metaById = new Map(expectedMeta.rows.map((r) => [r.id, r]));

        // Even with receipts_invoices disabled, export MUST stay available and include decrypted visible docs!
        await adminPool.query(
          `UPDATE public.workspaces SET enabled_modules = '[]'::jsonb WHERE id = $1::uuid`,
          [workspaceId],
        );

        try {
          const zipBytes = await collectZipBytes(
            exportAll(ctxA, {
              pool: appPool,
              bootstrapDb: bootstrapPool,
              auditDb: auditPool,
              keyring,
              documentStorage: storage,
              documentBufferDir: bufferDir,
            }),
          );
          const entries = await unzipBinaryEntries(zipBytes);
          const manifest = JSON.parse(
            Buffer.from(entries.get("manifest.json")!).toString("utf8"),
          ) as {
            documentsIncluded: boolean;
            files: Array<{ path: string; sha256: string; bytes: number; rows: number }>;
          };
          expect(manifest.documentsIncluded).toBe(true);

          const docsJsonRaw = Buffer.from(entries.get("documents.json")!).toString(
            "utf8",
          );
          const docsJson = JSON.parse(docsJsonRaw) as Array<{
            id: string;
            zipPath: string;
            plainSha256Hex: string;
          }>;
          const exportedDocIds = docsJson.map((d) => d.id);
          expect(exportedDocIds).toContain(ownerPrivDocId);
          expect(exportedDocIds).toContain(sharedDocId);
          expect(exportedDocIds).not.toContain(memberPrivDocId);

          // Zero storage keys or crypto metadata in documents.json
          for (const row of expectedMeta.rows) {
            expect(docsJsonRaw).not.toContain(row.storage_key);
          }
          expect(docsJsonRaw).not.toContain("wrappedFileKey");
          expect(docsJsonRaw).not.toContain("wrapped_file_key");
          expect(docsJsonRaw).not.toContain("contentTag");
          expect(docsJsonRaw).not.toContain("content_tag");
          expect(docsJsonRaw).not.toContain("member-b-secret");

          // Verify decrypted binary files match exact SHA-256 and manifest entries
          const ownerBin = entries.get(`documents/${ownerPrivDocId}.webp`);
          const sharedBin = entries.get(`documents/${sharedDocId}.pdf`);
          expect(ownerBin).toBeDefined();
          expect(sharedBin).toBeDefined();
          expect(entries.has(`documents/${memberPrivDocId}.pdf`)).toBe(false);

          expect(sha256Hex(ownerBin!)).toBe(
            metaById.get(ownerPrivDocId)!.plain_sha256.toString("hex"),
          );
          expect(sha256Hex(sharedBin!)).toBe(
            metaById.get(sharedDocId)!.plain_sha256.toString("hex"),
          );

          for (const f of manifest.files) {
            const entryBytes = entries.get(f.path);
            expect(entryBytes, `Missing manifest entry ${f.path}`).toBeDefined();
            expect(sha256Hex(entryBytes!)).toBe(f.sha256);
            expect(entryBytes!.byteLength).toBe(f.bytes);
          }
          expect(await countFilesInDir(bufferDir)).toBe(0);

          // Corrupted ciphertext in storage MUST abort export cleanly before emitting corrupt document bytes
          const sharedMeta = metaById.get(sharedDocId)!;
          const cleanSharedCipher = (await readRawStoredCiphertext(
            sharedMeta.storage_key,
          ))!;
          await mutateCiphertextObject(sharedMeta.storage_key, (buf) => {
            const copy = Buffer.from(buf);
            copy[copy.byteLength - 1] = copy[copy.byteLength - 1]! ^ 0x80;
            return copy;
          });
          try {
            await expect(
              collectZipBytes(
                exportAll(ctxA, {
                  pool: appPool,
                  bootstrapDb: bootstrapPool,
                  auditDb: auditPool,
                  keyring,
                  documentStorage: storage,
                  documentBufferDir: bufferDir,
                }),
              ),
            ).rejects.toBeInstanceOf(DocumentIntegrityError);
            expect(await countFilesInDir(bufferDir)).toBe(0);
          } finally {
            await mutateCiphertextObject(sharedMeta.storage_key, () =>
              Buffer.from(cleanSharedCipher),
            );
          }
        } finally {
          await adminPool.query(
            `UPDATE public.workspaces
             SET enabled_modules = '["household","receipts_invoices"]'::jsonb
             WHERE id = $1::uuid`,
            [workspaceId],
          );
        }

        // Verify tamper-evident audit chain stayed completely valid
        const chainCheck = await verifyAuditChain({ db: auditPool, keyring });
        expect(chainCheck.ok).toBe(true);
        const docAuditRes = await adminPool.query<{ action: string }>(
          `SELECT DISTINCT action FROM public.audit_events
           WHERE action = ANY($1::text[])`,
          [
            [
              AUDIT_ACTIONS.DOCUMENT_UPLOAD,
              AUDIT_ACTIONS.DOCUMENT_TICKET_ISSUE,
              AUDIT_ACTIONS.DOCUMENT_DOWNLOAD,
              AUDIT_ACTIONS.DOCUMENT_DELETE,
            ],
          ],
        );
        expect(docAuditRes.rows.map((r) => r.action).sort()).toEqual(
          [
            AUDIT_ACTIONS.DOCUMENT_DELETE,
            AUDIT_ACTIONS.DOCUMENT_DOWNLOAD,
            AUDIT_ACTIONS.DOCUMENT_TICKET_ISSUE,
            AUDIT_ACTIONS.DOCUMENT_UPLOAD,
          ].sort(),
        );
      });

      it("serializes mid-read Pass 2 aborts with memoized cleanup() and paginates cleanupOrphanedDocuments() under FORCE RLS", async () => {
        // 1. Multi-chunk (>192 KiB) valid PDF so Pass 2 performs multiple FileHandle reads
        const bigPdf = createSamplePdf(`pass2-abort-${backendKind}`, 100 * 1024);
        const docId = await withScope(
          ctxA,
          (tx) =>
            put(tx, scopeAPriv, Readable.from(bigPdf), {
              storage,
              keyring,
              declaredFilename: "big-abort.pdf",
              declaredMime: "application/pdf",
            }),
          { pool: appPool },
        );

        const ticket = await issueTicket(ctxA, docId, { pool: appPool, keyring });
        const prepared = await downloadDocumentStream(ctxA, ticket, {
          pool: appPool,
          keyring,
          storage,
          bufferDir,
        });

        prepared.stream.on("error", () => undefined);
        // Kick off Pass 2 read and concurrently destroy + invoke cleanup() from multiple callers
        prepared.stream.resume();
        prepared.stream.destroy(new Error("CLIENT_ABORT_MID_READ"));
        await Promise.all([
          prepared.cleanup(),
          prepared.cleanup(),
          prepared.cleanup(),
        ]);
        // Every concurrent caller awaited the exact same memoized close+unlink promise
        expect(await countFilesInDir(bufferDir)).toBe(0);

        // 2. cleanupOrphanedDocuments() under real FORCE RLS withScope() paginates past batchSize: 2 across 5 orphaned rows (3 deleted + 2 pending)
        const createdDeletedIds: Id[] = [];
        const createdDeletedKeys: string[] = [];
        const createdPendingIds: Id[] = [];
        const createdPendingKeys: string[] = [];

        for (let i = 0; i < 3; i += 1) {
          const id = await withScope(
            ctxA,
            (tx) =>
              put(
                tx,
                scopeAPriv,
                Readable.from(createSamplePdf(`sweep-del-${backendKind}-${i}`, 1024)),
                {
                  storage,
                  keyring,
                  declaredFilename: `del-${i}.pdf`,
                  declaredMime: "application/pdf",
                },
              ),
            { pool: appPool },
          );
          createdDeletedIds.push(id);
          const key = (
            await adminPool.query<{ storage_key: string }>(
              `SELECT storage_key FROM public.documents WHERE id = $1::uuid`,
              [id],
            )
          ).rows[0]!.storage_key;
          createdDeletedKeys.push(key);
          // Mark deleted in DB WITHOUT deleting storage object yet (simulating crashed post-commit delete)
          await adminPool.query(
            `UPDATE public.documents
             SET status = 'deleted', deleted_at = now(), updated_at = now() - interval '10 minutes'
             WHERE id = $1::uuid`,
            [id],
          );
        }

        for (let i = 0; i < 2; i += 1) {
          const pendingId = crypto.randomUUID();
          const pendingKey = `docs/${crypto.randomBytes(24).toString("hex")}.enc`;
          const payload = Buffer.from(`stale-pending-${backendKind}-${i}`);
          await storage.writeStream(pendingKey, Readable.from(payload), {
            expectedLength: payload.byteLength,
          });
          await withScope(
            ctxA,
            async (tx) => {
              await tx.client.query(
                `INSERT INTO public.documents (
                   id, workspace_id, scope_id, owner_user_id, visibility,
                   doc_type, mime_type, plain_size_bytes, uploaded_by_user_id,
                   status, storage_backend, storage_key,
                   created_at, updated_at
                 )
                 VALUES (
                   $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
                   'receipt', 'application/pdf', 128, $4::uuid,
                   'pending', $5::text, $6::text,
                   now() - interval '10 minutes', now() - interval '10 minutes'
                 )`,
                [
                  pendingId,
                  workspaceId,
                  scopeAPriv.scope_id,
                  ownerA.userId,
                  backendKind,
                  pendingKey,
                ],
              );
            },
            { pool: appPool },
          );
          createdPendingIds.push(pendingId);
          createdPendingKeys.push(pendingKey);
        }

        const sweepResult = await withScope(
          ctxA,
          (tx) =>
            cleanupOrphanedDocuments(tx, storage, {
              olderThanSeconds: 60,
              batchSize: 2,
              maxRows: 100,
            }),
          { pool: appPool },
        );

        expect(sweepResult.scannedRows).toBeGreaterThanOrEqual(5);
        expect(sweepResult.deletedObjects).toBeGreaterThanOrEqual(5);
        expect(sweepResult.deletedPendingRows).toBe(2);
        expect(sweepResult.failedObjects).toBe(0);

        // Every single one of the 5 storage objects (across 3+ keyset pages of batchSize=2) is gone
        for (const k of [...createdDeletedKeys, ...createdPendingKeys]) {
          expect(await readRawStoredCiphertext(k)).toBeNull();
        }

        // Abandoned 'pending' rows were deleted from PG; 'deleted' tombstones remain
        const remainingPending = await adminPool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM public.documents
           WHERE id = ANY($1::uuid[])`,
          [createdPendingIds],
        );
        expect(Number(remainingPending.rows[0]?.cnt ?? "0")).toBe(0);

        const remainingDeleted = await adminPool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM public.documents
           WHERE id = ANY($1::uuid[]) AND status = 'deleted'`,
          [createdDeletedIds],
        );
        expect(Number(remainingDeleted.rows[0]?.cnt ?? "0")).toBe(3);
      });
    },
  );

  it("refuses symlink attacks on disk storage root, subdirectories, and target object paths, and enforces UID-scoped 0700 dirs", async () => {
    // 0. Default tmp buffer dir is UID-namespaced on POSIX
    const prevBufEnv = process.env.TRESORIUM_DOCUMENT_BUFFER_DIR;
    delete process.env.TRESORIUM_DOCUMENT_BUFFER_DIR;
    try {
      const defaultBuf = resolveDocumentBufferDir();
      if (typeof process.getuid === "function") {
        expect(path.basename(defaultBuf)).toBe(
          `tresorium-doc-verify-${process.getuid()}`,
        );
      }
    } finally {
      if (prevBufEnv !== undefined) {
        process.env.TRESORIUM_DOCUMENT_BUFFER_DIR = prevBufEnv;
      }
    }

    // 0b. Permissive 0755 storage root is tightened and verified to 0700 on write
    const permRoot = path.join(tempRoot, "perm-hardening-dir");
    await fs.mkdir(permRoot, { recursive: true, mode: 0o755 });
    await fs.chmod(permRoot, 0o755);
    const permBackend = createDiskStorageBackend(permRoot);
    await permBackend.writeStream(
      `docs/${crypto.randomBytes(24).toString("hex")}.enc`,
      Readable.from(Buffer.from("ciphertext-perm")),
      { expectedLength: 15 },
    );
    if (process.platform !== "win32") {
      const rootStat = await fs.lstat(permRoot);
      expect(rootStat.mode & 0o077).toBe(0);
      const docsStat = await fs.lstat(path.join(permRoot, "docs"));
      expect(docsStat.mode & 0o077).toBe(0);
    }

    const symlinkBase = path.join(tempRoot, "symlink-attack");
    const realTargetDir = path.join(tempRoot, "symlink-target");
    await fs.mkdir(symlinkBase, { recursive: true, mode: 0o700 });
    await fs.mkdir(realTargetDir, { recursive: true, mode: 0o700 });

    // 1. Symlinked docs/ subdirectory -> refused on writeStream
    await fs.symlink(realTargetDir, path.join(symlinkBase, "docs"));
    const diskBackend = createDiskStorageBackend(symlinkBase);

    await expect(
      diskBackend.writeStream(
        `docs/${crypto.randomBytes(24).toString("hex")}.enc`,
        Readable.from(Buffer.from("ciphertext")),
        { expectedLength: 10 },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DocumentStorageError &&
        err.code === "STORAGE_SYMLINK_FORBIDDEN",
    );

    // 2. Symlinked target file inside a clean storage dir -> refused on readStream
    const cleanRoot = path.join(tempRoot, "symlink-file-check");
    const cleanBackend = createDiskStorageBackend(cleanRoot);
    await fs.mkdir(path.join(cleanRoot, "docs"), { recursive: true, mode: 0o700 });
    const secretFile = path.join(realTargetDir, "outside.txt");
    await fs.writeFile(secretFile, "outside-secret", { mode: 0o600 });
    const fakeKey = `docs/${crypto.randomBytes(24).toString("hex")}.enc`;
    await fs.symlink(secretFile, path.join(cleanRoot, fakeKey));

    await expect(cleanBackend.readStream(fakeKey)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DocumentStorageError &&
        err.code === "STORAGE_SYMLINK_FORBIDDEN",
    );
  });
});
