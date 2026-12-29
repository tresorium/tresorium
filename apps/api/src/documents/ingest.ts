import crypto from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import {
  API_PREFIX,
  type DocumentTypeDto,
  type SanitizeDocumentFieldsDto,
  SanitizeDocumentFieldsSchema,
  type SanitizeDocumentResponseDto,
  SanitizeDocumentResponseSchema,
  validateInput,
  validateOutput,
} from "@tresorium/contracts";
import {
  assertNoCardSecretsInText,
  assertNoForbiddenCardKeys,
  DomainError,
  enabled,
  ForbiddenError,
  type Id,
  ValidationError,
} from "@tresorium/core";
import { type ScopeDb, withScope } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { fileTypeFromBuffer } from "file-type";
import sharp, { type Metadata, type OutputInfo } from "sharp";
import { authorize } from "../access.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "../audit.js";
import { assertWorkspaceWritable } from "../entitlements.js";
import {
  getV1RuntimeContext,
  registerV1CustomRouteMetadata,
} from "../routes.js";
import { rejectForeignScopeOverride } from "../visibility.js";

export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024; // 20 MiB hard streaming cap
export const MAX_INPUT_PIXELS = 30_000_000; // 30 MP pixel bomb limit
export const DEFAULT_DECODE_TIMEOUT_SECONDS = 10;
export const DEFAULT_WEBP_QUALITY = 82;

export const ALLOWED_INPUT_MIMES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
] as const;

export type AllowedInputMime = (typeof ALLOWED_INPUT_MIMES)[number];
export type SanitizedOutputMime = "image/webp" | "application/pdf";

const ALLOWED_INPUT_MIME_SET: ReadonlySet<string> = new Set(ALLOWED_INPUT_MIMES);

const EXTENSION_TO_MIME: ReadonlyMap<string, AllowedInputMime> = new Map([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".jpe", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".pdf", "application/pdf"],
]);

const SHARP_FORMAT_TO_MIME: ReadonlyMap<string, AllowedInputMime> = new Map([
  ["jpeg", "image/jpeg"],
  ["png", "image/png"],
  ["webp", "image/webp"],
]);

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const PDF_HEADER_RE = /%PDF-[12]\.\d/;
const PDF_EOF_MARKER = Buffer.from("%%EOF", "ascii");

export type DocumentIngestErrorCode =
  | "DOCUMENT_TOO_LARGE"
  | "DOCUMENT_EMPTY"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "SPOOFED_FILE_TYPE"
  | "ANIMATED_IMAGE_NOT_ALLOWED"
  | "IMAGE_PIXEL_LIMIT_EXCEEDED"
  | "IMAGE_DECODE_TIMEOUT"
  | "IMAGE_DECODE_FAILED"
  | "INVALID_PDF";

export class DocumentIngestError extends DomainError {
  constructor(
    message: string,
    options: {
      readonly statusCode: 413 | 415 | 422;
      readonly code: DocumentIngestErrorCode;
      readonly cause?: unknown;
    },
  ) {
    super(message, {
      statusCode: options.statusCode,
      code: options.code,
      cause: options.cause,
    });
  }
}

export interface SanitizeInputOptions {
  readonly declaredFilename?: string | null;
  readonly declaredMime?: string | null;
  readonly maxBytes?: number;
  readonly maxInputPixels?: number;
  readonly decodeTimeoutSeconds?: number;
  readonly webpQuality?: number;
}

export interface SanitizedDocument {
  readonly stream: Readable;
  readonly mime: SanitizedOutputMime;
  readonly width?: number;
  readonly height?: number;
  readonly sizeBytes: number;
  readonly sha256: Buffer;
}

interface SanitizedDocumentInternal extends SanitizedDocument {
  readonly detectedInputMime: AllowedInputMime;
}

export interface RegisterDocumentIngestRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

function normalizeDeclaredMime(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const mediaType = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType.length === 0 || mediaType === "application/octet-stream") {
    return null;
  }
  return mediaType;
}

function extractFilenameExtension(
  filename: string | null | undefined,
): string | null {
  if (!filename) return null;
  const trimmed = filename.trim();
  if (!trimmed) return null;
  const base = path.posix.basename(trimmed.replace(/\\/g, "/"));
  const ext = path.posix.extname(base).toLowerCase();
  return ext.length > 0 ? ext : null;
}

function assertDeclaredTypeMatches(
  detectedMime: AllowedInputMime,
  declaredFilename?: string | null,
  declaredMime?: string | null,
): void {
  const ext = extractFilenameExtension(declaredFilename);
  if (ext !== null) {
    const expectedFromExt = EXTENSION_TO_MIME.get(ext);
    if (expectedFromExt !== detectedMime) {
      throw new DocumentIngestError(
        "File extension does not match actual binary file signature",
        { statusCode: 422, code: "SPOOFED_FILE_TYPE" },
      );
    }
  }

  const normalizedMime = normalizeDeclaredMime(declaredMime);
  if (normalizedMime !== null && normalizedMime !== detectedMime) {
    throw new DocumentIngestError(
      "Declared Content-Type does not match actual binary file signature",
      { statusCode: 422, code: "SPOOFED_FILE_TYPE" },
    );
  }
}

/**
 * Parses PNG chunks strictly within buffer bounds to detect APNG animation
 * chunks (`acTL`, `fcTL`, `fdAT`) even when libvips reports a single page.
 */
function hasAnimatedPngChunks(buf: Buffer): boolean {
  if (buf.byteLength < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return false;
  }
  let offset = 8;
  while (offset + 12 <= buf.byteLength) {
    const chunkLen = buf.readUInt32BE(offset);
    const chunkType = buf.subarray(offset + 4, offset + 8).toString("ascii");
    if (chunkType === "acTL" || chunkType === "fcTL" || chunkType === "fdAT") {
      return true;
    }
    if (chunkType === "IEND") {
      return false;
    }
    const nextOffset = offset + 12 + chunkLen;
    if (nextOffset <= offset || nextOffset > buf.byteLength) {
      return false;
    }
    offset = nextOffset;
  }
  return false;
}

/**
 * Parses RIFF/WEBP container chunks strictly within buffer bounds to detect
 * animated WebP (`VP8X` animation flag bit 1, `ANIM`, or `ANMF` chunks).
 */
function hasAnimatedWebpChunks(buf: Buffer): boolean {
  if (
    buf.byteLength < 12 ||
    buf.subarray(0, 4).toString("ascii") !== "RIFF" ||
    buf.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    return false;
  }
  let offset = 12;
  while (offset + 8 <= buf.byteLength) {
    const fourcc = buf.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataOffset = offset + 8;

    if (fourcc === "ANIM" || fourcc === "ANMF") {
      return true;
    }
    if (fourcc === "VP8X" && chunkSize >= 1 && dataOffset < buf.byteLength) {
      const flags = buf[dataOffset]!;
      // Bit 1 (0x02) of VP8X flags marks an animated WebP container
      if ((flags & 0x02) !== 0) {
        return true;
      }
    }

    const paddedSize = chunkSize + (chunkSize & 1);
    const nextOffset = dataOffset + paddedSize;
    if (nextOffset <= offset || nextOffset > buf.byteLength) {
      return false;
    }
    offset = nextOffset;
  }
  return false;
}

function verifyPdfStructure(buf: Buffer): void {
  const headerSlice = buf
    .subarray(0, Math.min(buf.byteLength, 1024))
    .toString("latin1");
  if (!PDF_HEADER_RE.test(headerSlice)) {
    throw new DocumentIngestError("Invalid PDF header signature", {
      statusCode: 422,
      code: "INVALID_PDF",
    });
  }

  const tailStart = Math.max(0, buf.byteLength - 4096);
  const tailSlice = buf.subarray(tailStart);
  if (!tailSlice.includes(PDF_EOF_MARKER)) {
    throw new DocumentIngestError("PDF file is truncated or missing %%EOF marker", {
      statusCode: 422,
      code: "INVALID_PDF",
    });
  }
}

function classifySharpError(err: unknown): DocumentIngestError {
  if (err instanceof DocumentIngestError) return err;
  const message =
    err instanceof Error ? err.message : String(err ?? "Image decode failed");
  if (/timeout|timed out/i.test(message)) {
    return new DocumentIngestError("Image decode timed out", {
      statusCode: 422,
      code: "IMAGE_DECODE_TIMEOUT",
      cause: err,
    });
  }
  if (/pixel limit|exceeds pixel|image too large|maximum image/i.test(message)) {
    return new DocumentIngestError(
      `Image exceeds maximum allowed pixel limit (${MAX_INPUT_PIXELS} pixels)`,
      {
        statusCode: 422,
        code: "IMAGE_PIXEL_LIMIT_EXCEEDED",
        cause: err,
      },
    );
  }
  return new DocumentIngestError("Image could not be decoded safely", {
    statusCode: 422,
    code: "IMAGE_DECODE_FAILED",
    cause: err,
  });
}

function isMultipartSizeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code =
    "code" in err && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";
  const statusCode =
    "statusCode" in err &&
    typeof (err as { statusCode?: unknown }).statusCode === "number"
      ? (err as { statusCode: number }).statusCode
      : 0;
  return code === "FST_REQ_FILE_TOO_LARGE" || statusCode === 413;
}

async function readBoundedStream(
  input: Readable,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    for await (const rawChunk of input) {
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : typeof rawChunk === "string"
          ? Buffer.from(rawChunk, "utf8")
          : Buffer.from(rawChunk as Uint8Array);

      if (totalBytes + chunk.byteLength > maxBytes) {
        chunks.length = 0;
        input.destroy();
        throw new DocumentIngestError(
          `Document exceeds maximum allowed size of ${maxBytes} bytes`,
          { statusCode: 413, code: "DOCUMENT_TOO_LARGE" },
        );
      }
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
    }

    if ((input as { truncated?: boolean }).truncated === true) {
      chunks.length = 0;
      throw new DocumentIngestError(
        `Document exceeds maximum allowed size of ${maxBytes} bytes`,
        { statusCode: 413, code: "DOCUMENT_TOO_LARGE" },
      );
    }
  } catch (err) {
    chunks.length = 0;
    if (err instanceof DocumentIngestError) {
      throw err;
    }
    if (isMultipartSizeError(err)) {
      throw new DocumentIngestError(
        `Document exceeds maximum allowed size of ${maxBytes} bytes`,
        { statusCode: 413, code: "DOCUMENT_TOO_LARGE", cause: err },
      );
    }
    throw new DocumentIngestError("Failed to read uploaded document stream", {
      statusCode: 422,
      code: "IMAGE_DECODE_FAILED",
      cause: err,
    });
  }

  if (totalBytes === 0) {
    throw new DocumentIngestError("Uploaded document is empty", {
      statusCode: 422,
      code: "DOCUMENT_EMPTY",
    });
  }

  // Always copy into an owned internal working buffer (Buffer.concat returns
  // list[0] directly when length === 1, which would alias a caller's Buffer).
  const combined = Buffer.allocUnsafe(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    chunk.copy(combined, offset);
    offset += chunk.byteLength;
  }
  chunks.length = 0;
  return combined;
}

async function sanitizeInternal(
  input: Readable,
  options: SanitizeInputOptions = {},
): Promise<SanitizedDocumentInternal> {
  const maxBytes = options.maxBytes ?? MAX_DOCUMENT_BYTES;
  const maxInputPixels = options.maxInputPixels ?? MAX_INPUT_PIXELS;
  const decodeTimeoutSeconds =
    options.decodeTimeoutSeconds ?? DEFAULT_DECODE_TIMEOUT_SECONDS;
  const webpQuality = options.webpQuality ?? DEFAULT_WEBP_QUALITY;

  const rawBuffer = await readBoundedStream(input, maxBytes);

  try {
    const detected = await fileTypeFromBuffer(rawBuffer);
    if (!detected) {
      throw new DocumentIngestError(
        "Unsupported or unrecognized file signature (allowed: JPEG, PNG, WebP, PDF)",
        { statusCode: 422, code: "UNSUPPORTED_MEDIA_TYPE" },
      );
    }

    if (detected.mime === "image/apng") {
      throw new DocumentIngestError(
        "Animated PNG (APNG) files are not allowed; upload a single-frame image",
        { statusCode: 422, code: "ANIMATED_IMAGE_NOT_ALLOWED" },
      );
    }

    if (!ALLOWED_INPUT_MIME_SET.has(detected.mime)) {
      throw new DocumentIngestError(
        "Unsupported file type (allowed: JPEG, PNG, WebP, PDF)",
        { statusCode: 422, code: "UNSUPPORTED_MEDIA_TYPE" },
      );
    }

    const detectedMime = detected.mime as AllowedInputMime;
    assertDeclaredTypeMatches(
      detectedMime,
      options.declaredFilename,
      options.declaredMime,
    );

    if (detectedMime === "application/pdf") {
      verifyPdfStructure(rawBuffer);
      const pdfCopy = Buffer.from(rawBuffer);
      const sha256 = crypto.createHash("sha256").update(pdfCopy).digest();
      return {
        stream: Readable.from(pdfCopy),
        mime: "application/pdf",
        sizeBytes: pdfCopy.byteLength,
        sha256,
        detectedInputMime: detectedMime,
      };
    }

    // Explicit binary container checks BEFORE invoking libvips/sharp
    if (detectedMime === "image/png" && hasAnimatedPngChunks(rawBuffer)) {
      throw new DocumentIngestError(
        "Animated PNG (APNG) files are not allowed; upload a single-frame image",
        { statusCode: 422, code: "ANIMATED_IMAGE_NOT_ALLOWED" },
      );
    }
    if (detectedMime === "image/webp" && hasAnimatedWebpChunks(rawBuffer)) {
      throw new DocumentIngestError(
        "Animated WebP files are not allowed; upload a single-frame image",
        { statusCode: 422, code: "ANIMATED_IMAGE_NOT_ALLOWED" },
      );
    }

    let meta: Metadata;
    try {
      meta = await sharp(rawBuffer, {
        animated: true,
        limitInputPixels: maxInputPixels,
        failOn: "error",
      })
        .timeout({ seconds: decodeTimeoutSeconds })
        .metadata();
    } catch (err) {
      throw classifySharpError(err);
    }

    const sharpDetectedMime = SHARP_FORMAT_TO_MIME.get(String(meta.format));
    if (sharpDetectedMime !== detectedMime) {
      throw new DocumentIngestError(
        "Decoded image format does not match detected file signature",
        { statusCode: 422, code: "SPOOFED_FILE_TYPE" },
      );
    }

    if (
      (meta.pages !== undefined && meta.pages > 1) ||
      (meta.delay !== undefined && meta.delay.length > 1)
    ) {
      throw new DocumentIngestError(
        "Multi-frame or animated images are not allowed; upload a single-frame image",
        { statusCode: 422, code: "ANIMATED_IMAGE_NOT_ALLOWED" },
      );
    }

    const frameWidth = meta.width;
    const frameHeight = meta.pageHeight ?? meta.height;
    if (
      !Number.isInteger(frameWidth) ||
      !Number.isInteger(frameHeight) ||
      frameWidth <= 0 ||
      frameHeight <= 0
    ) {
      throw new DocumentIngestError("Image has invalid dimensions", {
        statusCode: 422,
        code: "IMAGE_DECODE_FAILED",
      });
    }

    if (frameWidth * frameHeight > maxInputPixels) {
      throw new DocumentIngestError(
        `Image exceeds maximum allowed pixel limit (${maxInputPixels} pixels)`,
        { statusCode: 422, code: "IMAGE_PIXEL_LIMIT_EXCEEDED" },
      );
    }

    let webpBuffer: Buffer;
    let info: OutputInfo;
    try {
      // Full pixel decode + EXIF auto-orient + WebP re-encode WITHOUT
      // .withMetadata() / .keepMetadata() so EXIF, GPS, XMP, IPTC, ICC are stripped.
      const encoded = await sharp(rawBuffer, {
        animated: false,
        pages: 1,
        limitInputPixels: maxInputPixels,
        failOn: "error",
      })
        .timeout({ seconds: decodeTimeoutSeconds })
        .rotate()
        .webp({ quality: webpQuality })
        .toBuffer({ resolveWithObject: true });
      webpBuffer = encoded.data;
      info = encoded.info;
    } catch (err) {
      throw classifySharpError(err);
    }

    if (
      info.format !== "webp" ||
      info.width <= 0 ||
      info.height <= 0 ||
      webpBuffer.byteLength === 0
    ) {
      throw new DocumentIngestError("Image re-encoding failed verification", {
        statusCode: 422,
        code: "IMAGE_DECODE_FAILED",
      });
    }

    if (webpBuffer.byteLength > maxBytes) {
      webpBuffer.fill(0);
      throw new DocumentIngestError(
        `Sanitized document exceeds maximum allowed size of ${maxBytes} bytes`,
        { statusCode: 413, code: "DOCUMENT_TOO_LARGE" },
      );
    }

    const sha256 = crypto.createHash("sha256").update(webpBuffer).digest();
    return {
      stream: Readable.from(webpBuffer),
      mime: "image/webp",
      width: info.width,
      height: info.height,
      sizeBytes: webpBuffer.byteLength,
      sha256,
      detectedInputMime: detectedMime,
    };
  } finally {
    // Scrub untrusted original plaintext bytes immediately in memory
    rawBuffer.fill(0);
  }
}

/**
 * Safely ingests an untrusted document stream (JPEG, PNG, WebP, or PDF):
 * - Enforces a hard 20 MiB streaming cap without buffering oversized inputs
 * - Verifies magic-byte signature via `file-type` and rejects spoofed extensions/MIMEs & SVG
 * - Rejects animated PNG (APNG), animated WebP, and multi-page images
 * - Enforces 30 MP pixel cap and libvips decode timeout
 * - Fully decodes raster images, auto-orients via EXIF `.rotate()`, strips ALL metadata
 *   (EXIF, GPS, XMP, IPTC, ICC), re-encodes to WebP, and scrubs the original buffer
 * - Treats PDF strictly as an untrusted download-only attachment (no rendering/parsing)
 */
export async function sanitize(
  input: Readable,
  options: SanitizeInputOptions = {},
): Promise<SanitizedDocument> {
  const result = await sanitizeInternal(input, options);
  return {
    stream: result.stream,
    mime: result.mime,
    ...(result.width !== undefined ? { width: result.width } : {}),
    ...(result.height !== undefined ? { height: result.height } : {}),
    sizeBytes: result.sizeBytes,
    sha256: result.sha256,
  };
}

function getRequestAuditMeta(request: FastifyRequest): {
  readonly auditIp: string | null;
  readonly auditUserAgent: string | null;
} {
  const rawUa = request.headers["user-agent"];
  const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  return {
    auditIp: sanitizeAuditIp(request.ip),
    auditUserAgent: sanitizeAuditUserAgent(ua),
  };
}

async function emitDocumentAuditEvent(
  options: RegisterDocumentIngestRoutesOptions,
  request: FastifyRequest,
  params: {
    readonly actor: Id | null;
    readonly result: AuditResult;
  },
): Promise<void> {
  if (!options.auditDb && !options.auditEnabled) return;
  const meta = getRequestAuditMeta(request);
  try {
    await audit(
      {
        actor: params.actor,
        action: AUDIT_ACTIONS.DOCUMENT_SANITIZE,
        result: params.result,
        ip: meta.auditIp,
        userAgent: meta.auditUserAgent,
        at: new Date().toISOString(),
        scope: null,
      },
      options.auditDb ? { db: options.auditDb } : {},
    );
  } catch {
    // Post-commit audit logging must not break already-processed responses
  }
}

export interface ParsedDocumentMultipartUpload {
  readonly sanitized: SanitizedDocument;
  readonly detectedInputMime: AllowedInputMime;
  readonly fields: SanitizeDocumentFieldsDto;
  readonly uploadedFilename: string | null;
}

/**
 * Hardened multipart/form-data parser shared by `/documents/sanitize` and
 * `/documents`. Enforces:
 * - Strict plain-text string fields (rejects JSON-parsed non-string field values)
 * - Immediate rejection of foreign scope override keys & card-secret keys/text
 * - Rejection of busboy-truncated and duplicate field names
 * - Exactly one `file` part validated & sanitized via `sanitizeInternal()`
 */
export async function parseDocumentMultipartUpload(
  request: FastifyRequest,
  options: { readonly keepStream?: boolean } = {},
): Promise<ParsedDocumentMultipartUpload> {
  if (!request.isMultipart()) {
    throw new DocumentIngestError(
      "Expected multipart/form-data document upload",
      { statusCode: 415, code: "UNSUPPORTED_MEDIA_TYPE" },
    );
  }

  const rawFields: Record<string, string> = {};
  const seenFieldNames = new Set<string>();
  let sanitized: SanitizedDocumentInternal | null = null;
  let uploadedFilename: string | null = null;

  try {
    const parts = request.parts({
      limits: {
        fileSize: MAX_DOCUMENT_BYTES,
        files: 1,
        fields: 16,
        fieldNameSize: 64,
        fieldSize: 4096,
        parts: 18,
      },
    });

    for await (const part of parts) {
      if (part.type === "field") {
        const fieldName = part.fieldname;

        // Fail-closed on non-string multipart values (e.g. JSON-parsed objects/arrays)
        if (typeof part.value !== "string") {
          rejectForeignScopeOverride({ [fieldName]: part.value });
          assertNoForbiddenCardKeys({ [fieldName]: part.value });
          throw new ValidationError(
            "Multipart form fields must be plain text strings",
            { code: "VALIDATION_ERROR" },
          );
        }

        const fieldVal = part.value;

        // Fail-closed on forbidden scope override keys and card-secret keys (even if empty/whitespace)
        rejectForeignScopeOverride({ [fieldName]: fieldVal });
        assertNoForbiddenCardKeys({ [fieldName]: fieldVal });

        // Scan every incoming field copy immediately so duplicate fields can never mask a PAN/CVV
        assertNoCardSecretsInText(fieldVal, fieldName);

        // Reject busboy-truncated field names or values (fieldSize/fieldNameSize exceeded)
        if (part.fieldnameTruncated || part.valueTruncated) {
          throw new ValidationError(
            "Multipart form field exceeds maximum allowed length",
            { code: "VALIDATION_ERROR" },
          );
        }

        // Reject duplicate multipart field keys (including empty/whitespace duplicates)
        if (seenFieldNames.has(fieldName)) {
          throw new ValidationError(
            "Duplicate multipart form field is not allowed",
            { code: "VALIDATION_ERROR" },
          );
        }
        seenFieldNames.add(fieldName);

        if (fieldVal.trim().length > 0) {
          rawFields[fieldName] = fieldVal;
        }
      } else {
        if (part.fieldname !== "file" || sanitized !== null) {
          part.file.resume();
          rejectForeignScopeOverride({ [part.fieldname]: "" });
          assertNoForbiddenCardKeys({ [part.fieldname]: "" });
          throw new ValidationError(
            "Upload must contain a single multipart 'file' part",
            { code: "VALIDATION_ERROR" },
          );
        }
        uploadedFilename = part.filename || null;
        if (uploadedFilename) {
          try {
            assertNoCardSecretsInText(uploadedFilename, "originalFilename");
          } catch (err) {
            part.file.resume();
            throw err;
          }
        }
        sanitized = await sanitizeInternal(part.file, {
          declaredFilename: uploadedFilename,
          declaredMime: part.mimetype,
        });
        if (!options.keepStream) {
          sanitized.stream.destroy();
        }
      }
    }
  } catch (err) {
    sanitized?.stream.destroy();
    if (err instanceof DomainError) {
      throw err;
    }
    if (isMultipartSizeError(err)) {
      throw new DocumentIngestError(
        `Document exceeds maximum allowed size of ${MAX_DOCUMENT_BYTES} bytes`,
        { statusCode: 413, code: "DOCUMENT_TOO_LARGE", cause: err },
      );
    }
    throw new ValidationError("Invalid multipart upload request", {
      code: "VALIDATION_ERROR",
      cause: err,
    });
  }

  if (sanitized === null) {
    throw new DocumentIngestError("No document file was uploaded", {
      statusCode: 422,
      code: "DOCUMENT_EMPTY",
    });
  }

  let fields: SanitizeDocumentFieldsDto;
  try {
    fields = validateInput(SanitizeDocumentFieldsSchema, rawFields);
    if (fields.originalFilename) {
      assertDeclaredTypeMatches(
        sanitized.detectedInputMime,
        fields.originalFilename,
        null,
      );
    }
  } catch (err) {
    sanitized.stream.destroy();
    throw err;
  }

  return {
    sanitized: {
      stream: sanitized.stream,
      mime: sanitized.mime,
      ...(sanitized.width !== undefined ? { width: sanitized.width } : {}),
      ...(sanitized.height !== undefined ? { height: sanitized.height } : {}),
      sizeBytes: sanitized.sizeBytes,
      sha256: sanitized.sha256,
    },
    detectedInputMime: sanitized.detectedInputMime,
    fields,
    uploadedFilename,
  };
}

export function registerDocumentIngestRoutes(
  app: FastifyInstance,
  options: RegisterDocumentIngestRoutesOptions = {},
): void {
  const fullPath = `${API_PREFIX}/documents/sanitize`;
  const summary =
    "Validate, auto-orient, strip EXIF/GPS/XMP/IPTC/ICC metadata, and verify a JPEG/PNG/WebP/PDF upload without persisting plaintext";

  registerV1CustomRouteMetadata(app, {
    method: "POST",
    path: "/documents/sanitize",
    fullPath,
    scope: "write:receipts",
    moduleKey: "receipts_invoices",
    idempotent: false,
    requestContentType: "multipart/form-data",
    bodySchema: SanitizeDocumentFieldsSchema,
    responseSchema: SanitizeDocumentResponseSchema,
    responseContentType: "application/json",
    summary,
    tags: ["documents"],
  });

  app.route({
    method: "POST",
    url: fullPath,
    config: {
      v1OpenApi: {
        method: "POST",
        fullPath,
        scope: "write:receipts",
        moduleKey: "receipts_invoices",
        idempotent: false,
        requestContentType: "multipart/form-data",
        bodySchema: SanitizeDocumentFieldsSchema,
        responseSchema: SanitizeDocumentResponseSchema,
        responseContentType: "application/json",
        summary,
        tags: ["documents"],
      },
    },
    handler: async (request, reply) => {
      reply.header("x-request-id", request.id);

      const ctx = await authorize(request, "write:receipts");
      rejectForeignScopeOverride(request.query);
      assertNoForbiddenCardKeys(request.query);

      const v1Runtime = getV1RuntimeContext(app);
      if (v1Runtime.entitlementProvider) {
        await assertWorkspaceWritable(
          ctx.workspace_id,
          v1Runtime.entitlementProvider,
          v1Runtime.now ? new Date(v1Runtime.now()) : undefined,
        );
      }

      const moduleIsEnabled = await withScope(
        ctx,
        (tx) => enabled(tx, "receipts_invoices"),
        options.scopePool ? { pool: options.scopePool } : {},
      );
      if (!moduleIsEnabled) {
        throw new ForbiddenError(
          "Module 'receipts_invoices' is disabled for this workspace",
          { code: "MODULE_DISABLED" },
        );
      }

      let parsed: ParsedDocumentMultipartUpload;
      try {
        parsed = await parseDocumentMultipartUpload(request, {
          keepStream: false,
        });
      } catch (err) {
        await emitDocumentAuditEvent(options, request, {
          actor: ctx.user_id,
          result: "denied",
        });
        throw err;
      }

      const { sanitized, fields } = parsed;
      const docType: DocumentTypeDto = fields.docType ?? "receipt";
      const b2bFieldsPresent = Boolean(
        fields.counterpartyTaxId !== undefined ||
          fields.netMinor !== undefined ||
          fields.vatMinor !== undefined ||
          fields.vatRateBps !== undefined,
      );

      const responseBody: SanitizeDocumentResponseDto = validateOutput(
        SanitizeDocumentResponseSchema,
        {
          document: {
            mime: sanitized.mime,
            width: sanitized.width ?? null,
            height: sanitized.height ?? null,
            sizeBytes: sanitized.sizeBytes,
            sha256Hex: sanitized.sha256.toString("hex"),
            docType,
            exifStripped: sanitized.mime === "image/webp",
            b2bFieldsPresent,
          },
        },
      );

      await emitDocumentAuditEvent(options, request, {
        actor: ctx.user_id,
        result: "success",
      });

      return reply.code(200).send(responseBody);
    },
  });
}
