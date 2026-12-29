import crypto from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sharp from "../../apps/api/node_modules/sharp/dist/index.mjs";
import { PAT_SCOPES, roleAllowsScope } from "../../apps/api/src/access.js";
import {
  AUDIT_ACTIONS,
  closeAuditPool,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import { closeBootstrapPool } from "../../apps/api/src/bootstrap.js";
import {
  DocumentIngestError,
  MAX_DOCUMENT_BYTES,
  MAX_INPUT_PIXELS,
  sanitize,
} from "../../apps/api/src/documents/ingest.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * Extracts raw GPS IFD presence & tag count from a sharp-provided EXIF Buffer.
 * Returns `undefined` when no EXIF block or no GPS Info IFD (0x8825) exists.
 */
function extractGpsFromExif(
  exif: Buffer | undefined,
): { readonly gpsTagCount: number } | undefined {
  if (!exif || exif.byteLength < 14) return undefined;
  const tiffStart = exif.subarray(0, 6).equals(Buffer.from("Exif\0\0")) ? 6 : 0;
  if (exif.byteLength < tiffStart + 8) return undefined;

  const endian = exif.subarray(tiffStart, tiffStart + 2).toString("ascii");
  if (endian !== "II" && endian !== "MM") return undefined;
  const littleEndian = endian === "II";

  const readU16 = (offset: number): number =>
    littleEndian
      ? exif.readUInt16LE(tiffStart + offset)
      : exif.readUInt16BE(tiffStart + offset);
  const readU32 = (offset: number): number =>
    littleEndian
      ? exif.readUInt32LE(tiffStart + offset)
      : exif.readUInt32BE(tiffStart + offset);

  const ifd0Offset = readU32(4);
  if (tiffStart + ifd0Offset + 2 > exif.byteLength) return undefined;
  const entryCount = readU16(ifd0Offset);

  for (let i = 0; i < entryCount; i += 1) {
    const entryOff = ifd0Offset + 2 + i * 12;
    if (tiffStart + entryOff + 12 > exif.byteLength) break;
    const tag = readU16(entryOff);
    if (tag === 0x8825) {
      const gpsIfdOffset = readU32(entryOff + 8);
      if (tiffStart + gpsIfdOffset + 2 <= exif.byteLength) {
        return { gpsTagCount: readU16(gpsIfdOffset) };
      }
      return { gpsTagCount: 0 };
    }
  }
  return undefined;
}

/**
 * Generates a real 600x800 JPEG carrying EXIF Orientation 6 (90° CW),
 * camera Make/Model, and Warsaw GPS coordinates in EXIF IFD3.
 */
async function createRotatedJpegWithGps(): Promise<Buffer> {
  return await sharp({
    create: {
      width: 600,
      height: 800,
      channels: 3,
      background: { r: 28, g: 132, b: 196 },
    },
  })
    .withMetadata({ orientation: 6 })
    .withExifMerge({
      IFD0: {
        Make: "TresoriumCam",
        Model: "TestPhone-9",
        Orientation: "6",
      },
      IFD3: {
        GPSLatitudeRef: "N",
        GPSLatitude: "52/1 13/1 47/1",
        GPSLongitudeRef: "E",
        GPSLongitude: "21/1 0/1 44/1",
      },
    })
    .jpeg({ quality: 82 })
    .toBuffer();
}

async function createStaticPng(): Promise<Buffer> {
  return await sharp({
    create: {
      width: 120,
      height: 80,
      channels: 4,
      background: { r: 40, g: 180, b: 90, alpha: 1 },
    },
  })
    .withMetadata()
    .png()
    .toBuffer();
}

async function createStaticWebp(): Promise<Buffer> {
  return await sharp({
    create: {
      width: 160,
      height: 90,
      channels: 3,
      background: { r: 210, g: 140, b: 30 },
    },
  })
    .webp({ quality: 80 })
    .toBuffer();
}

async function createAnimatedWebp(): Promise<Buffer> {
  const frame1 = await sharp({
    create: {
      width: 16,
      height: 16,
      channels: 4,
      background: { r: 255, g: 0, b: 0, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  const frame2 = await sharp({
    create: {
      width: 16,
      height: 16,
      channels: 4,
      background: { r: 0, g: 0, b: 255, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  return await sharp([frame1, frame2], { join: { animated: true } })
    .webp({ delay: [100, 100], loop: 0 })
    .toBuffer();
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.byteLength; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Injects a valid APNG `acTL` (Animation Control) chunk with 2 frames right
 * after the PNG `IHDR` chunk so both `file-type` and PNG chunk scanners see APNG.
 */
async function createAnimatedPng(): Promise<Buffer> {
  const basePng = await createStaticPng();
  // PNG signature (8 bytes) + IHDR chunk: 4-byte length + 4-byte type + length data + 4-byte CRC
  const ihdrLen = basePng.readUInt32BE(8);
  const afterIhdr = 8 + 4 + 4 + ihdrLen + 4;

  const actlType = Buffer.from("acTL", "ascii");
  const actlData = Buffer.alloc(8);
  actlData.writeUInt32BE(2, 0); // num_frames = 2
  actlData.writeUInt32BE(0, 4); // num_plays = 0 (infinite)
  const actlCrcBuf = Buffer.alloc(4);
  actlCrcBuf.writeUInt32BE(crc32(Buffer.concat([actlType, actlData])), 0);
  const actlLenBuf = Buffer.alloc(4);
  actlLenBuf.writeUInt32BE(actlData.byteLength, 0);
  const actlChunk = Buffer.concat([actlLenBuf, actlType, actlData, actlCrcBuf]);

  return Buffer.concat([
    basePng.subarray(0, afterIhdr),
    actlChunk,
    basePng.subarray(afterIhdr),
  ]);
}

async function createPixelBombPng(): Promise<Buffer> {
  // 6000 x 5500 = 33,000,000 pixels (> 30 MP limit) while compressing to < 1 MiB
  return await sharp({
    create: {
      width: 6000,
      height: 5500,
      channels: 3,
      background: { r: 250, g: 250, b: 250 },
    },
  })
    .png({ compressionLevel: 1 })
    .toBuffer();
}

function createMinimalValidPdf(): Buffer {
  return Buffer.from(
    [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj",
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

function buildMultipartPayload(params: {
  readonly fields?:
    | Record<string, string>
    | ReadonlyArray<readonly [string, string]>;
  readonly file?: {
    readonly fieldName?: string;
    readonly filename: string;
    readonly contentType: string;
    readonly data: Buffer;
  };
}): { readonly boundary: string; readonly payload: Buffer } {
  const boundary = `----TresoriumTestBoundary${crypto.randomBytes(8).toString("hex")}`;
  const parts: Buffer[] = [];

  const fieldEntries: ReadonlyArray<readonly [string, string]> = Array.isArray(
    params.fields,
  )
    ? params.fields
    : Object.entries(params.fields ?? {});

  for (const [name, value] of fieldEntries) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  }

  if (params.file) {
    const fieldName = params.file.fieldName ?? "file";
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${params.file.filename}"\r\nContent-Type: ${params.file.contentType}\r\n\r\n`,
        "utf8",
      ),
    );
    parts.push(params.file.data);
    parts.push(Buffer.from("\r\n", "utf8"));
  }

  parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return { boundary, payload: Buffer.concat(parts) };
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

describe("M2-11 · Camera capture & safe document ingest (strip_exif_before_storage)", () => {
  describe("sanitize() binary pipeline & adversarial rejections", () => {
    it("auto-orients a rotated 600x800 JPEG with EXIF Orientation 6 + GPS and strips ALL metadata into WebP", async () => {
      const inputJpeg = await createRotatedJpegWithGps();

      // Prove input fixture genuinely carries Orientation 6 + GPS coordinates before sanitize()
      const inMeta = await sharp(inputJpeg).metadata();
      expect(inMeta.width).toBe(600);
      expect(inMeta.height).toBe(800);
      expect(inMeta.orientation).toBe(6);
      const inGps = extractGpsFromExif(inMeta.exif);
      expect(inGps).toBeDefined();
      expect(inGps?.gpsTagCount).toBeGreaterThanOrEqual(4);

      const sanitized = await sanitize(Readable.from(inputJpeg), {
        declaredFilename: "receipt-photo.jpg",
        declaredMime: "image/jpeg",
      });

      expect(sanitized.mime).toBe("image/webp");
      expect(sanitized.width).toBe(800);
      expect(sanitized.height).toBe(600);

      const outBuf = await streamToBuffer(sanitized.stream);
      expect(outBuf.byteLength).toBe(sanitized.sizeBytes);
      expect(
        crypto.createHash("sha256").update(outBuf).digest().equals(sanitized.sha256),
      ).toBe(true);

      const outMeta = await sharp(outBuf).metadata();
      const width = outMeta.width;
      const height = outMeta.height;
      const gps = extractGpsFromExif(outMeta.exif);

      expect([width, height, gps]).toEqual([800, 600, undefined]);
      expect(outMeta.format).toBe("webp");
      expect(outMeta.orientation).toBeUndefined();
      expect(outMeta.exif).toBeUndefined();
      expect(outMeta.xmp).toBeUndefined();
      expect(outMeta.iptc).toBeUndefined();
      expect(outMeta.icc).toBeUndefined();
      expect(outBuf.includes(Buffer.from("TresoriumCam"))).toBe(false);
      expect(outBuf.includes(Buffer.from("TestPhone-9"))).toBe(false);
    });

    it("accepts static PNG and static WebP, strips metadata, and outputs WebP", async () => {
      const pngBuf = await createStaticPng();
      const pngOut = await sanitize(Readable.from(pngBuf), {
        declaredFilename: "scan.png",
        declaredMime: "image/png",
      });
      expect(pngOut.mime).toBe("image/webp");
      expect(pngOut.width).toBe(120);
      expect(pngOut.height).toBe(80);
      const pngWebp = await streamToBuffer(pngOut.stream);
      const pngMeta = await sharp(pngWebp).metadata();
      expect(pngMeta.format).toBe("webp");
      expect(pngMeta.exif).toBeUndefined();
      expect(pngMeta.icc).toBeUndefined();

      const webpBuf = await createStaticWebp();
      const webpOut = await sanitize(Readable.from(webpBuf), {
        declaredFilename: "receipt.webp",
        declaredMime: "image/webp",
      });
      expect(webpOut.mime).toBe("image/webp");
      expect(webpOut.width).toBe(160);
      expect(webpOut.height).toBe(90);
      const webpFinal = await streamToBuffer(webpOut.stream);
      const webpMeta = await sharp(webpFinal).metadata();
      expect(webpMeta.format).toBe("webp");
    });

    it("accepts a valid PDF strictly as untrusted download-only attachment without rendering or modifying bytes", async () => {
      const pdfBuf = createMinimalValidPdf();
      const sanitized = await sanitize(Readable.from(pdfBuf), {
        declaredFilename: "invoice-2026-04.pdf",
        declaredMime: "application/pdf",
      });
      expect(sanitized.mime).toBe("application/pdf");
      expect(sanitized.width).toBeUndefined();
      expect(sanitized.height).toBeUndefined();

      const outBuf = await streamToBuffer(sanitized.stream);
      expect(outBuf.equals(pdfBuf)).toBe(true);
      expect(sanitized.sizeBytes).toBe(pdfBuf.byteLength);
      expect(
        crypto.createHash("sha256").update(pdfBuf).digest().equals(sanitized.sha256),
      ).toBe(true);
    });

    it("rejects empty streams, SVG (raw, XML-prefixed, and disguised as .jpg), GIF, and truncated PDF", async () => {
      await expect(sanitize(Readable.from([]))).rejects.toMatchObject({
        code: "DOCUMENT_EMPTY",
        statusCode: 422,
      });

      const rawSvg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><script>alert(1)</script></svg>',
        "utf8",
      );
      await expect(
        sanitize(Readable.from(rawSvg), {
          declaredFilename: "vector.svg",
          declaredMime: "image/svg+xml",
        }),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_MEDIA_TYPE",
        statusCode: 422,
      });

      // SVG disguised with .jpg extension and image/jpeg MIME
      await expect(
        sanitize(Readable.from(rawSvg), {
          declaredFilename: "receipt.jpg",
          declaredMime: "image/jpeg",
        }),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_MEDIA_TYPE",
        statusCode: 422,
      });

      const xmlSvg = Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg"></svg>',
        "utf8",
      );
      await expect(
        sanitize(Readable.from(xmlSvg), {
          declaredFilename: "photo.jpg",
          declaredMime: "image/jpeg",
        }),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_MEDIA_TYPE",
        statusCode: 422,
      });

      // GIF rejected
      const gifBuf = await sharp({
        create: { width: 16, height: 16, channels: 3, background: { r: 1, g: 2, b: 3 } },
      })
        .gif()
        .toBuffer();
      await expect(
        sanitize(Readable.from(gifBuf), {
          declaredFilename: "receipt.gif",
          declaredMime: "image/gif",
        }),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_MEDIA_TYPE",
        statusCode: 422,
      });

      // Truncated PDF without %%EOF rejected
      const truncatedPdf = Buffer.from("%PDF-1.4\n1 0 obj << >> endobj\n", "utf8");
      await expect(
        sanitize(Readable.from(truncatedPdf), {
          declaredFilename: "broken.pdf",
          declaredMime: "application/pdf",
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PDF",
        statusCode: 422,
      });
    });

    it("rejects spoofed extensions and mismatched declared MIME types", async () => {
      const pngBuf = await createStaticPng();
      const pdfBuf = createMinimalValidPdf();
      const jpegBuf = await createRotatedJpegWithGps();

      // PNG bytes claiming .jpg extension
      await expect(
        sanitize(Readable.from(pngBuf), {
          declaredFilename: "receipt.jpg",
        }),
      ).rejects.toMatchObject({
        code: "SPOOFED_FILE_TYPE",
        statusCode: 422,
      });

      // PDF bytes claiming .png extension
      await expect(
        sanitize(Readable.from(pdfBuf), {
          declaredFilename: "receipt.png",
        }),
      ).rejects.toMatchObject({
        code: "SPOOFED_FILE_TYPE",
        statusCode: 422,
      });

      // JPEG bytes claiming .pdf extension
      await expect(
        sanitize(Readable.from(jpegBuf), {
          declaredFilename: "invoice.pdf",
        }),
      ).rejects.toMatchObject({
        code: "SPOOFED_FILE_TYPE",
        statusCode: 422,
      });

      // PNG bytes claiming .svg extension
      await expect(
        sanitize(Readable.from(pngBuf), {
          declaredFilename: "diagram.svg",
        }),
      ).rejects.toMatchObject({
        code: "SPOOFED_FILE_TYPE",
        statusCode: 422,
      });

      // JPEG bytes claiming declared MIME image/png
      await expect(
        sanitize(Readable.from(jpegBuf), {
          declaredFilename: "photo.jpg",
          declaredMime: "image/png",
        }),
      ).rejects.toMatchObject({
        code: "SPOOFED_FILE_TYPE",
        statusCode: 422,
      });
    });

    it("rejects animated WebP (multi-frame) and animated PNG (APNG with acTL chunk)", async () => {
      const animWebp = await createAnimatedWebp();
      await expect(
        sanitize(Readable.from(animWebp), {
          declaredFilename: "animated.webp",
          declaredMime: "image/webp",
        }),
      ).rejects.toMatchObject({
        code: "ANIMATED_IMAGE_NOT_ALLOWED",
        statusCode: 422,
      });

      const apng = await createAnimatedPng();
      await expect(
        sanitize(Readable.from(apng), {
          declaredFilename: "animated.png",
          declaredMime: "image/png",
        }),
      ).rejects.toMatchObject({
        code: "ANIMATED_IMAGE_NOT_ALLOWED",
        statusCode: 422,
      });
    });

    it("aborts immediately when an incoming stream exceeds 20 MiB (21 MiB rejected without full buffering)", async () => {
      expect(MAX_DOCUMENT_BYTES).toBe(20 * 1024 * 1024);

      const chunkSize = 1024 * 1024; // 1 MiB
      const totalChunks = 25; // > 21 MiB
      let chunksProduced = 0;
      let streamDestroyed = false;

      const oversizedStream = new Readable({
        read() {
          if (chunksProduced >= totalChunks) {
            this.push(null);
            return;
          }
          chunksProduced += 1;
          this.push(Buffer.alloc(chunkSize, 0x41));
        },
        destroy(err, cb) {
          streamDestroyed = true;
          cb(err);
        },
      });

      await expect(
        sanitize(oversizedStream, {
          declaredFilename: "huge.jpg",
          declaredMime: "image/jpeg",
        }),
      ).rejects.toSatisfy((err: unknown) => {
        return (
          err instanceof DocumentIngestError &&
          err.code === "DOCUMENT_TOO_LARGE" &&
          err.statusCode === 413
        );
      });

      // Must abort right after crossing 20 MiB (chunk 21), NOT read all 25 chunks
      expect(chunksProduced).toBeLessThanOrEqual(22);
      expect(streamDestroyed || oversizedStream.destroyed).toBe(true);
    });

    it("rejects pixel bombs exceeding 30 MP (> 30,000,000 pixels) and corrupt/truncated JPEG bytes", async () => {
      expect(MAX_INPUT_PIXELS).toBe(30_000_000);

      const bombPng = await createPixelBombPng();
      expect(bombPng.byteLength).toBeLessThan(MAX_DOCUMENT_BYTES);
      await expect(
        sanitize(Readable.from(bombPng), {
          declaredFilename: "bomb.png",
          declaredMime: "image/png",
        }),
      ).rejects.toMatchObject({
        code: "IMAGE_PIXEL_LIMIT_EXCEEDED",
        statusCode: 422,
      });

      // Valid JPEG magic bytes (SOI + APP0 JFIF) followed by truncated/corrupt garbage
      const corruptJpeg = Buffer.from([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
        0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x04,
      ]);
      await expect(
        sanitize(Readable.from(corruptJpeg), {
          declaredFilename: "corrupt.jpg",
          declaredMime: "image/jpeg",
        }),
      ).rejects.toMatchObject({
        code: "IMAGE_DECODE_FAILED",
        statusCode: 422,
      });
    });
  });

  describe("HTTP endpoint POST /api/v1/documents/sanitize, write:receipts scope, receipts_invoices module gate, DB 017_documents, & audit chain", () => {
    let db: TestDatabase;
    let adminPool: TestPgPool;
    let appPool: TestPgPool;
    let authPool: TestPgPool;
    let bootstrapPool: TestPgPool;
    let auditPool: TestPgPool;
    let app: Awaited<ReturnType<typeof buildServer>>;

    const origin = "http://localhost:3191";
    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    interface SignedInUser {
      readonly userId: string;
      readonly email: string;
      readonly cookie: string;
      readonly csrfToken: string;
    }

    async function signUp(name: string): Promise<SignedInUser> {
      const email = `doc-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const password = `DocPass!-${crypto.randomBytes(6).toString("hex")}`;
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin, "content-type": "application/json" },
        payload: { name, email, password },
      });
      expect(res.statusCode).toBe(200);
      const userId = (res.json() as { user: { id: string } }).user.id;
      await authPool.query(
        'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
        [userId],
      );
      const cookie = toCookieHeader(extractSetCookies(res.headers["set-cookie"]));
      const csrfRes = await app.inject({
        method: "GET",
        url: "/api/security/csrf",
        headers: { cookie },
      });
      expect(csrfRes.statusCode).toBe(200);
      const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;
      return { userId, email, cookie, csrfToken };
    }

    let workspaceId: string;
    let owner: SignedInUser;
    let member: SignedInUser;
    let viewer: SignedInUser;
    let ownerWritePat: string;
    let ownerReadOnlyPat: string;
    let memberWritePat: string;

    beforeAll(async () => {
      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });

      const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
      const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
      const bootstrapUrl = await db.createRestrictedLoginUrl([
        "tresorium_bootstrap",
      ]);
      const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

      adminPool = db.createPool(db.connectionString);
      appPool = db.createPool(appUrl);
      authPool = db.createPool(authUrl);
      bootstrapPool = db.createPool(bootstrapUrl);
      auditPool = db.createPool(auditUrl);

      app = await buildServer({
        logger: false,
        staticDir: false,
        pool: appPool,
        verifyMigrations: false,
        rateLimit: false,
        keyring,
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

      owner = await signUp("Receipt Owner");
      member = await signUp("Receipt Member");
      viewer = await signUp("Receipt Viewer");

      const hh = await createHouseholdWorkspace(
        owner.userId,
        {
          name: "Receipts Household",
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
          country: "PL",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      workspaceId = hh.workspace.id;

      const memberInvite = await invite(hh.ctx, member.email, "member", {
        pool: appPool,
        auditDb: auditPool,
      });
      await acceptInvite(member.userId, memberInvite, {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
      });

      const viewerInvite = await invite(hh.ctx, viewer.email, "viewer", {
        pool: appPool,
        auditDb: auditPool,
      });
      await acceptInvite(viewer.userId, viewerInvite, {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
      });

      const mintPat = async (
        user: SignedInUser,
        name: string,
        scopes: string[],
      ): Promise<string> => {
        const res = await app.inject({
          method: "POST",
          url: "/api/security/tokens",
          headers: {
            origin,
            cookie: user.cookie,
            "x-csrf-token": user.csrfToken,
            "x-workspace-id": workspaceId,
            "content-type": "application/json",
          },
          payload: { name, scopes },
        });
        expect(res.statusCode).toBe(201);
        return (res.json() as { token: string }).token;
      };

      ownerWritePat = await mintPat(owner, "Owner Receipts Write PAT", [
        "write:receipts",
        "read:receipts",
      ]);
      ownerReadOnlyPat = await mintPat(owner, "Owner Receipts Read-Only PAT", [
        "read:receipts",
        "read:accounts",
      ]);
      memberWritePat = await mintPat(member, "Member Receipts Write PAT", [
        "write:receipts",
      ]);
    }, 60_000);

    afterAll(async () => {
      await app?.close();
      await closeBootstrapPool();
      await closeAuditPool();
      await db?.cleanup();
    }, 60_000);

    it("enforces PAT_SCOPES and roleAllowsScope for read:receipts and write:receipts", async () => {
      expect(PAT_SCOPES).toContain("read:receipts");
      expect(PAT_SCOPES).toContain("write:receipts");
      expect(roleAllowsScope("owner", "write:receipts")).toBe(true);
      expect(roleAllowsScope("owner", "read:receipts")).toBe(true);
      expect(roleAllowsScope("member", "write:receipts")).toBe(true);
      expect(roleAllowsScope("member", "read:receipts")).toBe(true);
      expect(roleAllowsScope("viewer", "read:receipts")).toBe(true);
      expect(roleAllowsScope("viewer", "write:receipts")).toBe(false);

      // Viewer cannot mint a PAT with write:receipts
      const viewerPatDeny = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin,
          cookie: viewer.cookie,
          "x-csrf-token": viewer.csrfToken,
          "x-workspace-id": workspaceId,
          "content-type": "application/json",
        },
        payload: {
          name: "Viewer Forbidden Write PAT",
          scopes: ["write:receipts"],
        },
      });
      expect(viewerPatDeny.statusCode).toBe(403);
    });

    it("enforces receipts_invoices module gate, write:receipts PAT/role authorization, card secret rejection, sanitization, and audit chain integrity", async () => {
      const rotatedJpeg = await createRotatedJpegWithGps();
      const { boundary: b1, payload: p1 } = buildMultipartPayload({
        fields: { docType: "receipt" },
        file: {
          filename: "grocery.jpg",
          contentType: "image/jpeg",
          data: rotatedJpeg,
        },
      });

      // 1. Unauthenticated -> 401
      const unauthRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          "content-type": `multipart/form-data; boundary=${b1}`,
        },
        payload: p1,
      });
      expect(unauthRes.statusCode).toBe(401);

      // 2. Module receipts_invoices disabled -> 403 MODULE_DISABLED
      const disabledRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          authorization: `Bearer ${ownerWritePat}`,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${b1}`,
        },
        payload: p1,
      });
      expect(disabledRes.statusCode).toBe(403);
      expect(disabledRes.json()).toMatchObject({ code: "MODULE_DISABLED" });

      // Enable receipts_invoices module
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": workspaceId,
          "idempotency-key": "enable-receipts-m2-11",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["receipts_invoices", "household"] },
      });
      expect(enableRes.statusCode).toBe(200);

      // 3. PAT lacking write:receipts (read:receipts only) -> 403
      const wrongScopeRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          authorization: `Bearer ${ownerReadOnlyPat}`,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${b1}`,
        },
        payload: p1,
      });
      expect(wrongScopeRes.statusCode).toBe(403);

      // 4. Viewer -> 403
      const viewerRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          origin,
          cookie: viewer.cookie,
          "x-csrf-token": viewer.csrfToken,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${b1}`,
        },
        payload: p1,
      });
      expect(viewerRes.statusCode).toBe(403);

      // 5. Owner with write:receipts PAT -> 200 OK (EXIF auto-oriented to 800x600 WebP, stripped)
      const ownerOkRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          authorization: `Bearer ${ownerWritePat}`,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${b1}`,
        },
        payload: p1,
      });
      expect(ownerOkRes.statusCode).toBe(200);
      expect(ownerOkRes.json()).toMatchObject({
        document: {
          mime: "image/webp",
          width: 800,
          height: 600,
          docType: "receipt",
          exifStripped: true,
          b2bFieldsPresent: false,
        },
      });
      expect(ownerOkRes.json().document.sha256Hex).toMatch(/^[0-9a-f]{64}$/);
      expect(ownerOkRes.json().document.sizeBytes).toBeGreaterThan(0);

      // 6. Member with write:receipts PAT -> 200 OK on invoice PDF with B2B metadata
      const pdfBuf = createMinimalValidPdf();
      const { boundary: bPdf, payload: pPdf } = buildMultipartPayload({
        fields: {
          docType: "invoice",
          counterpartyTaxId: "PL5261040828",
          netMinor: "10000",
          vatMinor: "2300",
          vatRateBps: "2300",
          notes: "Office monitor invoice",
        },
        file: {
          filename: "fv-2026-001.pdf",
          contentType: "application/pdf",
          data: pdfBuf,
        },
      });
      const memberPdfRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          authorization: `Bearer ${memberWritePat}`,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${bPdf}`,
        },
        payload: pPdf,
      });
      expect(memberPdfRes.statusCode).toBe(200);
      expect(memberPdfRes.json()).toMatchObject({
        document: {
          mime: "application/pdf",
          width: null,
          height: null,
          sizeBytes: pdfBuf.byteLength,
          docType: "invoice",
          exifStripped: false,
          b2bFieldsPresent: true,
        },
      });

      // 7. Card secret (PAN / CVV) in filename or notes -> 422 CARD_SECRET_FORBIDDEN without echoing secret
      const { boundary: bPan, payload: pPan } = buildMultipartPayload({
        fields: {
          docType: "receipt",
          notes: "Paid with 4532-0151-1283-0366 CVV 739",
        },
        file: {
          filename: "receipt.jpg",
          contentType: "image/jpeg",
          data: rotatedJpeg,
        },
      });
      const panRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          authorization: `Bearer ${ownerWritePat}`,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${bPan}`,
        },
        payload: pPan,
      });
      expect(panRes.statusCode).toBe(422);
      expect(panRes.json()).toMatchObject({ code: "CARD_SECRET_FORBIDDEN" });
      expect(panRes.body).not.toContain("4532");
      expect(panRes.body).not.toContain("739");

      // 7b. Card secret (PAN) inside filename -> 422 CARD_SECRET_FORBIDDEN without echoing PAN
      const { boundary: bPanFile, payload: pPanFile } = buildMultipartPayload({
        fields: { docType: "receipt" },
        file: {
          filename: "card-4532-0151-1283-0366.jpg",
          contentType: "image/jpeg",
          data: rotatedJpeg,
        },
      });
      const panFileRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          authorization: `Bearer ${ownerWritePat}`,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${bPanFile}`,
        },
        payload: pPanFile,
      });
      expect(panFileRes.statusCode).toBe(422);
      expect(panFileRes.json()).toMatchObject({ code: "CARD_SECRET_FORBIDDEN" });
      expect(panFileRes.body).not.toContain("4532");

      // 7c. Duplicate multipart 'notes' field carrying PAN in 1st copy -> 422 CARD_SECRET_FORBIDDEN
      const { boundary: bDupPan1, payload: pDupPan1 } = buildMultipartPayload({
        fields: [
          ["notes", "4532-0151-1283-0366"],
          ["notes", "groceries"],
        ],
        file: {
          filename: "receipt.jpg",
          contentType: "image/jpeg",
          data: rotatedJpeg,
        },
      });
      const dupPan1Res = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          authorization: `Bearer ${ownerWritePat}`,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${bDupPan1}`,
        },
        payload: pDupPan1,
      });
      expect(dupPan1Res.statusCode).toBe(422);
      expect(dupPan1Res.json()).toMatchObject({ code: "CARD_SECRET_FORBIDDEN" });
      expect(dupPan1Res.body).not.toContain("4532");

      // 7d. Duplicate multipart 'notes' field carrying PAN in 2nd copy -> 422 CARD_SECRET_FORBIDDEN
      const { boundary: bDupPan2, payload: pDupPan2 } = buildMultipartPayload({
        fields: [
          ["notes", "groceries"],
          ["notes", "4532-0151-1283-0366"],
        ],
        file: {
          filename: "receipt.jpg",
          contentType: "image/jpeg",
          data: rotatedJpeg,
        },
      });
      const dupPan2Res = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          authorization: `Bearer ${ownerWritePat}`,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${bDupPan2}`,
        },
        payload: pDupPan2,
      });
      expect(dupPan2Res.statusCode).toBe(422);
      expect(dupPan2Res.json()).toMatchObject({ code: "CARD_SECRET_FORBIDDEN" });
      expect(dupPan2Res.body).not.toContain("4532");

      // 7e. Duplicate benign multipart field (including empty + non-empty) -> 422 VALIDATION_ERROR
      for (const dupFields of [
        [
          ["notes", "first"],
          ["notes", "second"],
        ],
        [
          ["notes", "   "],
          ["notes", "second"],
        ],
      ] as const) {
        const { boundary: bDup, payload: pDup } = buildMultipartPayload({
          fields: dupFields,
          file: {
            filename: "receipt.jpg",
            contentType: "image/jpeg",
            data: rotatedJpeg,
          },
        });
        const dupRes = await app.inject({
          method: "POST",
          url: "/api/v1/documents/sanitize",
          headers: {
            authorization: `Bearer ${ownerWritePat}`,
            "x-workspace-id": workspaceId,
            "content-type": `multipart/form-data; boundary=${bDup}`,
          },
          payload: pDup,
        });
        expect(dupRes.statusCode).toBe(422);
        expect(dupRes.json()).toMatchObject({ code: "VALIDATION_ERROR" });
      }

      // 7f. Truncated >4096B multipart field padded with whitespace before PAN -> rejected (422 VALIDATION_ERROR)
      const { boundary: bTrunc, payload: pTrunc } = buildMultipartPayload({
        fields: [["notes", `${" ".repeat(4096)}4532-0151-1283-0366`]],
        file: {
          filename: "receipt.jpg",
          contentType: "image/jpeg",
          data: rotatedJpeg,
        },
      });
      const truncRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          authorization: `Bearer ${ownerWritePat}`,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${bTrunc}`,
        },
        payload: pTrunc,
      });
      expect(truncRes.statusCode).toBe(422);
      expect(truncRes.json()).toMatchObject({ code: "VALIDATION_ERROR" });
      expect(truncRes.body).not.toContain("4532");

      // 7g. Multipart foreign scope override (empty scopeId, UUID scopeId, UUID ownerUserId) -> 403 FORBIDDEN_SCOPE_OVERRIDE
      for (const scopeOverride of [
        ["scopeId", ""],
        ["scopeId", crypto.randomUUID()],
        ["ownerUserId", crypto.randomUUID()],
      ] as const) {
        const { boundary: bScope, payload: pScope } = buildMultipartPayload({
          fields: [scopeOverride],
          file: {
            filename: "receipt.jpg",
            contentType: "image/jpeg",
            data: rotatedJpeg,
          },
        });
        const scopeRes = await app.inject({
          method: "POST",
          url: "/api/v1/documents/sanitize",
          headers: {
            authorization: `Bearer ${ownerWritePat}`,
            "x-workspace-id": workspaceId,
            "content-type": `multipart/form-data; boundary=${bScope}`,
          },
          payload: pScope,
        });
        expect(scopeRes.statusCode).toBe(403);
        expect(scopeRes.json()).toMatchObject({
          code: "FORBIDDEN_SCOPE_OVERRIDE",
        });
      }

      // 8. Disguised SVG over HTTP -> 422 UNSUPPORTED_MEDIA_TYPE
      const { boundary: bSvg, payload: pSvg } = buildMultipartPayload({
        file: {
          filename: "receipt.jpg",
          contentType: "image/jpeg",
          data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', "utf8"),
        },
      });
      const svgRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          authorization: `Bearer ${ownerWritePat}`,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${bSvg}`,
        },
        payload: pSvg,
      });
      expect(svgRes.statusCode).toBe(422);
      expect(svgRes.json()).toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });

      // 9. Animated WebP over HTTP -> 422 ANIMATED_IMAGE_NOT_ALLOWED
      const animWebp = await createAnimatedWebp();
      const { boundary: bAnim, payload: pAnim } = buildMultipartPayload({
        file: {
          filename: "receipt.webp",
          contentType: "image/webp",
          data: animWebp,
        },
      });
      const animRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          authorization: `Bearer ${ownerWritePat}`,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${bAnim}`,
        },
        payload: pAnim,
      });
      expect(animRes.statusCode).toBe(422);
      expect(animRes.json()).toMatchObject({ code: "ANIMATED_IMAGE_NOT_ALLOWED" });

      // 9b. Oversized 21 MiB multipart upload over HTTP -> 413 DOCUMENT_TOO_LARGE
      const { boundary: bHuge, payload: pHuge } = buildMultipartPayload({
        file: {
          filename: "huge.jpg",
          contentType: "image/jpeg",
          data: Buffer.alloc(21 * 1024 * 1024, 0xff),
        },
      });
      const hugeRes = await app.inject({
        method: "POST",
        url: "/api/v1/documents/sanitize",
        headers: {
          authorization: `Bearer ${ownerWritePat}`,
          "x-workspace-id": workspaceId,
          "content-type": `multipart/form-data; boundary=${bHuge}`,
        },
        payload: pHuge,
      });
      expect(hugeRes.statusCode).toBe(413);
      expect(hugeRes.json()).toMatchObject({ code: "DOCUMENT_TOO_LARGE" });

      // 10. Audit events recorded and chain remains 100% valid
      const auditEvents = await adminPool.query<{ action: string; result: string }>(
        `SELECT action, result
         FROM public.audit_events
         WHERE action = $1::text
         ORDER BY seq ASC`,
        [AUDIT_ACTIONS.DOCUMENT_SANITIZE],
      );
      expect(auditEvents.rows.some((r) => r.result === "success")).toBe(true);

      const chain = await verifyAuditChain({ db: auditPool, keyring });
      expect(chain.ok).toBe(true);
    });

    it("enforces public.documents 017_documents.sql schema constraints (doc_type, nullable B2B gate, ready crypto CHECK)", async () => {
      const scopeRes = await adminPool.query<{
        id: string;
        owner_user_id: string;
      }>(
        `SELECT id, owner_user_id
         FROM public.scopes
         WHERE workspace_id = $1::uuid AND visibility = 'shared'
         LIMIT 1`,
        [workspaceId],
      );
      const sharedScope = scopeRes.rows[0]!;

      await withScope(
        { workspace_id: workspaceId, user_id: owner.userId, role: "owner" },
        async (tx) => {
          // Default doc_type='receipt' with all B2B columns NULL succeeds in pending status
          const insReceipt = await tx.client.query<{
            id: string;
            doc_type: string;
            counterparty_tax_id: string | null;
            net_minor: string | null;
            vat_minor: string | null;
            vat_rate_bps: number | null;
          }>(
            `INSERT INTO public.documents (
               workspace_id, scope_id, owner_user_id, visibility,
               mime_type, plain_size_bytes, width, height, uploaded_by_user_id,
               storage_backend, storage_key
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'image/webp', 12345, 800, 600, $4::uuid, 'disk', $5::text)
             RETURNING id, doc_type, counterparty_tax_id, net_minor::text, vat_minor::text, vat_rate_bps`,
            [
              workspaceId,
              sharedScope.id,
              sharedScope.owner_user_id,
              owner.userId,
              `docs/test-${crypto.randomBytes(12).toString("hex")}`,
            ],
          );
          expect(insReceipt.rows[0]).toMatchObject({
            doc_type: "receipt",
            counterparty_tax_id: null,
            net_minor: null,
            vat_minor: null,
            vat_rate_bps: null,
          });

          // Invalid doc_type -> 23514
          await tx.client.query("SAVEPOINT sp_bad_doc_type");
          await expect(
            tx.client.query(
              `INSERT INTO public.documents (
                 workspace_id, scope_id, owner_user_id, visibility,
                 doc_type, mime_type, plain_size_bytes, uploaded_by_user_id,
                 storage_backend, storage_key
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'contract', 'application/pdf', 100, $4::uuid, 'disk', $5::text)`,
              [
                workspaceId,
                sharedScope.id,
                sharedScope.owner_user_id,
                owner.userId,
                `docs/bad-type-${crypto.randomBytes(8).toString("hex")}`,
              ],
            ),
          ).rejects.toMatchObject({ code: "23514" });
          await tx.client.query("ROLLBACK TO SAVEPOINT sp_bad_doc_type");

          // status='ready' without crypto envelope metadata -> 23514
          await tx.client.query("SAVEPOINT sp_ready_missing_crypto");
          await expect(
            tx.client.query(
              `INSERT INTO public.documents (
                 workspace_id, scope_id, owner_user_id, visibility,
                 status, mime_type, plain_size_bytes, uploaded_by_user_id,
                 storage_backend, storage_key
               )
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'ready', 'image/webp', 100, $4::uuid, 'disk', $5::text)`,
              [
                workspaceId,
                sharedScope.id,
                sharedScope.owner_user_id,
                owner.userId,
                `docs/no-crypto-${crypto.randomBytes(8).toString("hex")}`,
              ],
            ),
          ).rejects.toMatchObject({ code: "23514" });
          await tx.client.query("ROLLBACK TO SAVEPOINT sp_ready_missing_crypto");

          // status='ready' WITH full crypto envelope + invoice B2B columns -> succeeds
          const insInvoice = await tx.client.query<{
            doc_type: string;
            counterparty_tax_id: string;
            net_minor: string;
            vat_minor: string;
            vat_rate_bps: number;
            status: string;
          }>(
            `INSERT INTO public.documents (
               workspace_id, scope_id, owner_user_id, visibility,
               doc_type, counterparty_tax_id, net_minor, vat_minor, vat_rate_bps,
               mime_type, plain_size_bytes, uploaded_by_user_id,
               status, storage_backend, storage_key,
               cipher_size_bytes, plain_sha256, wrapped_file_key,
               wrap_nonce, wrap_tag, content_nonce, content_tag
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               'invoice', 'PL5261040828', 10000, 2300, 2300,
               'application/pdf', 512, $4::uuid,
               'ready', 'disk', $5::text,
               512, $6::bytea, $7::bytea,
               $8::bytea, $9::bytea, $10::bytea, $11::bytea
             )
             RETURNING doc_type, counterparty_tax_id, net_minor::text, vat_minor::text, vat_rate_bps, status`,
            [
              workspaceId,
              sharedScope.id,
              sharedScope.owner_user_id,
              owner.userId,
              `docs/ready-inv-${crypto.randomBytes(8).toString("hex")}.enc`,
              crypto.randomBytes(32),
              crypto.randomBytes(32),
              crypto.randomBytes(12),
              crypto.randomBytes(16),
              crypto.randomBytes(12),
              crypto.randomBytes(16),
            ],
          );
          expect(insInvoice.rows[0]).toEqual({
            doc_type: "invoice",
            counterparty_tax_id: "PL5261040828",
            net_minor: "10000",
            vat_minor: "2300",
            vat_rate_bps: 2300,
            status: "ready",
          });
        },
        { pool: appPool },
      );
    });
  });
});
