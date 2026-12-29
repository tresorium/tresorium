import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { DocumentSummaryDto, DocumentTypeDto } from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  ConflictError,
  DomainError,
  ForbiddenError,
  type Id,
  isUuid,
  isVisibility,
  normalizeCurrency,
  NotFoundError,
  type Scope,
  ValidationError,
} from "@tresorium/core";
import {
  assertScope,
  registerAfterCommit,
  registerAfterRollback,
  type Tx,
  withScope,
} from "@tresorium/db";
import type pg from "pg";
import type { LockedAccountStorageBudget } from "../entitlements.js";
import {
  AuthFailedError,
  type KekKeyring,
  type NonceGuard,
  unwrapKeyWithScopeDek,
  wrapKeyWithScopeDek,
} from "../vault.js";
import {
  MAX_DOCUMENT_BYTES,
  sanitize,
  type SanitizedDocument,
  type SanitizedOutputMime,
} from "./ingest.js";

const FILE_KEY_BYTES = 32;
const GCM_NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
const PASS2_CHUNK_BYTES = 64 * 1024;
const DEFAULT_STALE_TEMP_AGE_MS = 60 * 60 * 1000; // 1 hour

const STORAGE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9/._-]*[a-zA-Z0-9]$/;
const VALID_DOC_TYPES: ReadonlySet<string> = new Set([
  "receipt",
  "invoice",
  "bill",
]);
const VALID_MIMES: ReadonlySet<string> = new Set([
  "image/webp",
  "application/pdf",
]);

export type DocumentStorageBackendKind = "disk" | "s3";

export type DocumentStorageErrorCode =
  | "STORAGE_INVALID_KEY"
  | "STORAGE_SYMLINK_FORBIDDEN"
  | "STORAGE_INSECURE_PERMISSIONS"
  | "STORAGE_OBJECT_NOT_FOUND"
  | "STORAGE_WRITE_FAILED"
  | "STORAGE_READ_FAILED"
  | "STORAGE_DELETE_FAILED"
  | "STORAGE_BACKEND_MISMATCH"
  | "STORAGE_NOT_CONFIGURED";

export class DocumentStorageError extends DomainError {
  constructor(
    message: string,
    options: {
      readonly statusCode?: number;
      readonly code: DocumentStorageErrorCode;
      readonly cause?: unknown;
    },
  ) {
    super(message, {
      statusCode: options.statusCode ?? 500,
      code: options.code,
      cause: options.cause,
    });
  }
}

export class DocumentIntegrityError extends DomainError {
  constructor(
    message = "Encrypted document failed AES-256-GCM integrity verification",
    options: { readonly cause?: unknown } = {},
  ) {
    super(message, {
      statusCode: 500,
      code: "DOCUMENT_INTEGRITY_FAILED",
      cause: options.cause,
    });
  }
}

export interface DocumentStorageBackend {
  readonly backend: DocumentStorageBackendKind;
  writeStream(
    key: string,
    stream: Readable,
    options?: {
      readonly expectedLength?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<void>;
  readStream(
    key: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Readable>;
  deleteObject(key: string): Promise<void>;
  cleanupStaleTempFiles?(maxAgeMs?: number): Promise<number>;
  close?(): Promise<void> | void;
}

export interface S3StorageConfig {
  readonly bucket: string;
  readonly region: string;
  readonly endpoint?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  readonly sessionToken?: string;
  readonly forcePathStyle?: boolean;
  readonly keyPrefix?: string;
  readonly client?: S3Client;
}

export interface DocumentDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "private" | "shared";
  readonly doc_type: DocumentTypeDto;
  readonly counterparty_tax_id: string | null;
  readonly net_minor: string | null;
  readonly vat_minor: string | null;
  readonly vat_rate_bps: number | null;
  readonly original_filename: string | null;
  readonly mime_type: SanitizedOutputMime;
  readonly plain_size_bytes: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly captured_on: string | null;
  readonly currency: string | null;
  readonly total_minor: string | null;
  readonly vendor_name: string | null;
  readonly notes: string | null;
  readonly warranty_until: string | null;
  readonly statutory_warranty_until: string | null;
  readonly uploaded_by_user_id: string;
  readonly source_document_id: string | null;
  readonly source_settlement_id: string | null;
  readonly asset_id: string | null;
  readonly status: "pending" | "ready" | "revoked" | "deleted";
  readonly staging_state?: "staged" | "committed";
  readonly storage_backend: DocumentStorageBackendKind;
  readonly storage_key: string;
  readonly cipher_size_bytes: string | null;
  readonly plain_sha256: Buffer | null;
  readonly wrapped_file_key: Buffer | null;
  readonly wrap_nonce: Buffer | null;
  readonly wrap_tag: Buffer | null;
  readonly content_nonce: Buffer | null;
  readonly content_tag: Buffer | null;
  readonly key_version: number;
  readonly version: number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly deleted_at: Date | string | null;
  readonly revision: string;
}

export interface PutDocumentOptions {
  readonly storage?: DocumentStorageBackend;
  readonly keyring?: KekKeyring;
  readonly nonceGuard?: NonceGuard;
  readonly docType?: DocumentTypeDto;
  readonly originalFilename?: string | null;
  readonly declaredFilename?: string | null;
  readonly declaredMime?: string | null;
  readonly capturedOn?: string | null;
  readonly currency?: string | null;
  readonly totalMinor?: string | bigint | null;
  readonly vendorName?: string | null;
  readonly notes?: string | null;
  readonly warrantyUntil?: string | null;
  readonly statutoryWarrantyUntil?: string | null;
  readonly counterpartyTaxId?: string | null;
  readonly netMinor?: string | bigint | null;
  readonly vatMinor?: string | bigint | null;
  readonly vatRateBps?: number | null;
  readonly uploadedByUserId?: Id;
  readonly sourceDocumentId?: Id | null;
  readonly sourceSettlementId?: Id | null;
  readonly assetId?: Id | null;
  /** Optional explicit staging visibility (`'staged'` hides from Archive/search/export until committed). */
  readonly stagingState?: "staged" | "committed";
  /** Optional explicit UUID for pre-allocated document IDs (e.g. portable restore). */
  readonly documentId?: Id;
  /** Optional historical creation timestamp preserved during portable restore. */
  readonly createdAt?: Date | string | null;
  /** Optional callback invoked right before writing ciphertext to storage for caller-level cleanup tracking. */
  readonly onStorageObjectWritten?: (storageKey: string) => void;
  /**
   * Internal-only pre-sanitized metadata (used by HTTP upload after
   * `parseDocumentMultipartUpload()` and by `copyDocumentToScope()` after full
   * two-pass GCM verification). Plaintext stream is STILL hashed & verified.
   */
  readonly preSanitized?: Omit<SanitizedDocument, "stream">;
}

export interface CopyDocumentToScopeOptions {
  readonly storage?: DocumentStorageBackend;
  readonly targetStorage?: DocumentStorageBackend;
  readonly keyring?: KekKeyring;
  readonly nonceGuard?: NonceGuard;
  readonly bufferDir?: string;
  readonly sourceSettlementId?: Id | null;
  readonly uploadedByUserId?: Id;
  /**
   * Already-locked account storage budget obtained via outer
   * `withLockedAccountStorageBudget(...)` around `withScope(...)`.
   */
  readonly storageQuotaBudget?: LockedAccountStorageBudget | null;
  /**
   * Bytes of an existing document being revoked/replaced in the exact same
   * transaction (e.g. republishing a shared settlement receipt).
   */
  readonly replacedBytes?: bigint;
}

export interface RevokeDocumentOptions {
  readonly storage?: DocumentStorageBackend;
  readonly deleteStorageImmediately?: boolean;
}

export interface RevokedDocumentResult {
  readonly id: Id;
  readonly scope: Scope;
  readonly storageBackend: DocumentStorageBackendKind;
  readonly storageKey: string;
  readonly version: number;
}

export interface PreparedDocumentDecryption {
  readonly stream: Readable;
  readonly mime: SanitizedOutputMime;
  readonly sizeBytes: number;
  readonly sha256Hex: string;
  readonly safeFilename: string;
  readonly documentId: Id;
  readonly cleanup: () => Promise<void>;
}

let defaultDocumentStorage: DocumentStorageBackend | null = null;
let defaultDocumentBufferDir: string | null = null;

export function setDefaultDocumentStorageBackend(
  backend: DocumentStorageBackend | null,
): void {
  defaultDocumentStorage = backend;
}

export function setDefaultDocumentBufferDir(dir: string | null): void {
  defaultDocumentBufferDir = dir;
}

function buildUidScopedTmpDir(prefix: string): string {
  const uidSuffix =
    typeof process.getuid === "function" ? `-${process.getuid()}` : "";
  return path.join(os.tmpdir(), `${prefix}${uidSuffix}`);
}

export function resolveDocumentBufferDir(override?: string): string {
  const configured =
    override ??
    defaultDocumentBufferDir ??
    process.env.TRESORIUM_DOCUMENT_BUFFER_DIR?.trim();
  if (configured && configured.length > 0) {
    return path.resolve(configured);
  }
  return buildUidScopedTmpDir("tresorium-doc-verify");
}

export function resolveDocumentStorageBackend(
  override?: DocumentStorageBackend,
): DocumentStorageBackend {
  if (override) return override;
  if (defaultDocumentStorage) return defaultDocumentStorage;

  const backendEnv = (
    process.env.TRESORIUM_DOCUMENT_STORAGE_BACKEND?.trim().toLowerCase() ||
    "disk"
  );
  if (backendEnv === "s3") {
    const bucket = process.env.TRESORIUM_S3_BUCKET?.trim();
    if (!bucket) {
      throw new DocumentStorageError(
        "TRESORIUM_S3_BUCKET must be configured when TRESORIUM_DOCUMENT_STORAGE_BACKEND=s3",
        { statusCode: 500, code: "STORAGE_NOT_CONFIGURED" },
      );
    }
    const region = process.env.TRESORIUM_S3_REGION?.trim() || "auto";
    const endpoint = process.env.TRESORIUM_S3_ENDPOINT?.trim() || undefined;
    const accessKeyId =
      process.env.TRESORIUM_S3_ACCESS_KEY_ID?.trim() || undefined;
    const secretAccessKey =
      process.env.TRESORIUM_S3_SECRET_ACCESS_KEY?.trim() || undefined;
    const forcePathStyleRaw =
      process.env.TRESORIUM_S3_FORCE_PATH_STYLE?.trim().toLowerCase();
    const forcePathStyle =
      forcePathStyleRaw === "true" || forcePathStyleRaw === "1";

    defaultDocumentStorage = createS3StorageBackend({
      bucket,
      region,
      ...(endpoint ? { endpoint } : {}),
      ...(accessKeyId ? { accessKeyId } : {}),
      ...(secretAccessKey ? { secretAccessKey } : {}),
      ...(forcePathStyleRaw !== undefined ? { forcePathStyle } : {}),
    });
    return defaultDocumentStorage;
  }

  const rootDir =
    process.env.TRESORIUM_DOCUMENT_STORAGE_DIR?.trim() ||
    buildUidScopedTmpDir("tresorium-documents");
  defaultDocumentStorage = createDiskStorageBackend(rootDir);
  return defaultDocumentStorage;
}

export function generateStorageKey(): string {
  return `docs/${crypto.randomBytes(24).toString("hex")}.enc`;
}

export function assertValidStorageKey(key: string): string {
  if (
    typeof key !== "string" ||
    key.length < 16 ||
    key.length > 255 ||
    !STORAGE_KEY_RE.test(key) ||
    key.includes("..") ||
    key.includes("//") ||
    key.includes("/.") ||
    key.includes("./") ||
    key.includes("\\") ||
    key.includes("\u0000")
  ) {
    throw new DocumentStorageError("Invalid encrypted document storage key", {
      statusCode: 500,
      code: "STORAGE_INVALID_KEY",
    });
  }
  const segments = key.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new DocumentStorageError("Invalid encrypted document storage key", {
        statusCode: 500,
        code: "STORAGE_INVALID_KEY",
      });
    }
  }
  return key;
}

export function buildDocumentWrapAad(params: {
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly documentId: Id;
  readonly keyVersion: number;
  readonly version: number;
}): Buffer {
  return Buffer.from(
    `tresorium:doc-wrap:v1|${params.workspaceId}|${params.scopeId}|${params.documentId}|${params.keyVersion}|${params.version}`,
    "utf8",
  );
}

export function buildDocumentContentAad(params: {
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly documentId: Id;
  readonly mime: SanitizedOutputMime;
  readonly keyVersion: number;
  readonly version: number;
  readonly backend: DocumentStorageBackendKind;
  readonly storageKey: string;
}): Buffer {
  return Buffer.from(
    `tresorium:doc-content:v1|${params.workspaceId}|${params.scopeId}|${params.documentId}|${params.mime}|${params.keyVersion}|${params.version}|${params.backend}|${params.storageKey}`,
    "utf8",
  );
}

export function buildSafeDocumentFilename(
  documentId: Id,
  mime: SanitizedOutputMime,
): string {
  const safeId = documentId.toLowerCase().replace(/[^a-f0-9-]/g, "");
  const ext = mime === "application/pdf" ? "pdf" : "webp";
  return `document-${safeId}.${ext}`;
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

export function mapDocumentRowToSummary(row: DocumentDbRow): DocumentSummaryDto {
  if (!row.plain_sha256 || row.plain_sha256.byteLength !== 32) {
    throw new DocumentIntegrityError("Document record is missing plain SHA-256");
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    docType: row.doc_type,
    mimeType: row.mime_type,
    plainSizeBytes: Number(row.plain_size_bytes),
    width: row.width !== null ? Number(row.width) : null,
    height: row.height !== null ? Number(row.height) : null,
    sha256Hex: Buffer.from(row.plain_sha256).toString("hex"),
    originalFilename: row.original_filename ?? null,
    capturedOn: row.captured_on ? String(row.captured_on).slice(0, 10) : null,
    currency: row.currency ?? null,
    totalMinor: row.total_minor !== null ? String(row.total_minor) : null,
    vendorName: row.vendor_name ?? null,
    notes: row.notes ?? null,
    warrantyUntil: row.warranty_until
      ? String(row.warranty_until).slice(0, 10)
      : null,
    statutoryWarrantyUntil: row.statutory_warranty_until
      ? String(row.statutory_warranty_until).slice(0, 10)
      : null,
    counterpartyTaxId: row.counterparty_tax_id ?? null,
    netMinor: row.net_minor !== null ? String(row.net_minor) : null,
    vatMinor: row.vat_minor !== null ? String(row.vat_minor) : null,
    vatRateBps: row.vat_rate_bps !== null ? Number(row.vat_rate_bps) : null,
    sourceSettlementId: row.source_settlement_id ?? null,
    assetId: row.asset_id ?? null,
    version: Number(row.version),
    revision: BigInt(row.revision ?? "1").toString(10),
    createdAt: toIsoInstant(row.created_at),
  };
}

function isErrno(err: unknown, code: string): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

/**
 * Verifies a directory exists (optionally creating it with 0o700), is NOT a
 * symlink, is owned by the current POSIX process UID, and has strict `0o700`
 * permissions (group/world bits cleared and re-verified after `chmod`).
 */
async function ensurePrivateNonSymlinkDir(
  dirPath: string,
  createIfMissing: boolean,
): Promise<void> {
  const resolved = path.resolve(dirPath);
  if (createIfMissing) {
    await fs.mkdir(resolved, { recursive: true, mode: 0o700 });
  }
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(resolved);
  } catch (err) {
    if (isErrno(err, "ENOENT")) {
      throw new DocumentStorageError(
        "Document storage directory does not exist",
        { statusCode: 500, code: "STORAGE_READ_FAILED", cause: err },
      );
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new DocumentStorageError(
      "Symlink or non-directory refused in document storage path",
      { statusCode: 500, code: "STORAGE_SYMLINK_FORBIDDEN" },
    );
  }
  if (typeof process.getuid === "function") {
    const expectedUid = process.getuid();
    if (stat.uid !== expectedUid) {
      throw new DocumentStorageError(
        "Document storage directory is not owned by the current process user",
        { statusCode: 500, code: "STORAGE_INSECURE_PERMISSIONS" },
      );
    }
  }
  if (process.platform !== "win32") {
    if ((stat.mode & 0o077) !== 0) {
      try {
        await fs.chmod(resolved, 0o700);
      } catch (err) {
        throw new DocumentStorageError(
          "Failed to restrict document storage directory permissions to 0700",
          {
            statusCode: 500,
            code: "STORAGE_INSECURE_PERMISSIONS",
            cause: err,
          },
        );
      }
    }
    const statAfter = await fs.lstat(resolved);
    if (statAfter.isSymbolicLink() || !statAfter.isDirectory()) {
      throw new DocumentStorageError(
        "Symlink or non-directory refused in document storage path",
        { statusCode: 500, code: "STORAGE_SYMLINK_FORBIDDEN" },
      );
    }
    if (
      typeof process.getuid === "function" &&
      statAfter.uid !== process.getuid()
    ) {
      throw new DocumentStorageError(
        "Document storage directory ownership changed unexpectedly",
        { statusCode: 500, code: "STORAGE_INSECURE_PERMISSIONS" },
      );
    }
    if ((statAfter.mode & 0o077) !== 0) {
      throw new DocumentStorageError(
        "Document storage directory permissions are not restricted to owner (0700)",
        { statusCode: 500, code: "STORAGE_INSECURE_PERMISSIONS" },
      );
    }
  }
}

/**
 * Walks every path segment under `rootDir` using `lstat`, ensuring zero
 * symlinks exist anywhere along the path and optionally creating intermediate
 * subdirectories with strict owner-only mode `0o700`.
 */
async function resolveSafePathWithoutSymlinks(
  rootDir: string,
  relativeKey: string,
  options: { readonly createDirs: boolean },
): Promise<{ readonly fullPath: string; readonly parentDir: string }> {
  const cleanKey = assertValidStorageKey(relativeKey);
  const resolvedRoot = path.resolve(rootDir);
  await ensurePrivateNonSymlinkDir(resolvedRoot, options.createDirs);

  const segments = cleanKey.split("/");
  const dirSegments = segments.slice(0, -1);
  const leafName = segments[segments.length - 1]!;

  let current = resolvedRoot;
  for (const seg of dirSegments) {
    const next = path.join(current, seg);
    if (path.dirname(next) !== current) {
      throw new DocumentStorageError("Path traversal refused in storage key", {
        statusCode: 500,
        code: "STORAGE_INVALID_KEY",
      });
    }
    try {
      const st = await fs.lstat(next);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new DocumentStorageError(
          "Symlink refused in document storage directory segment",
          { statusCode: 500, code: "STORAGE_SYMLINK_FORBIDDEN" },
        );
      }
      await ensurePrivateNonSymlinkDir(next, false);
    } catch (err) {
      if (err instanceof DocumentStorageError) throw err;
      if (isErrno(err, "ENOENT")) {
        if (!options.createDirs) {
          throw new DocumentStorageError("Encrypted document object not found", {
            statusCode: 404,
            code: "STORAGE_OBJECT_NOT_FOUND",
            cause: err,
          });
        }
        await fs.mkdir(next, { mode: 0o700 });
        await ensurePrivateNonSymlinkDir(next, false);
      } else {
        throw err;
      }
    }
    current = next;
  }

  const fullPath = path.join(current, leafName);
  if (path.dirname(fullPath) !== current) {
    throw new DocumentStorageError("Path traversal refused in storage key", {
      statusCode: 500,
      code: "STORAGE_INVALID_KEY",
    });
  }

  try {
    const leafStat = await fs.lstat(fullPath);
    if (leafStat.isSymbolicLink()) {
      throw new DocumentStorageError(
        "Symlink refused at document storage object path",
        { statusCode: 500, code: "STORAGE_SYMLINK_FORBIDDEN" },
      );
    }
  } catch (err) {
    if (err instanceof DocumentStorageError) throw err;
    if (!isErrno(err, "ENOENT")) {
      throw err;
    }
  }

  return { fullPath, parentDir: current };
}

async function writeAllToHandle(
  handle: FileHandle,
  buffer: Buffer,
  fileOffset: number,
): Promise<void> {
  let written = 0;
  while (written < buffer.byteLength) {
    const res = await handle.write(
      buffer,
      written,
      buffer.byteLength - written,
      fileOffset + written,
    );
    if (res.bytesWritten <= 0) {
      throw new Error("Short write while writing ciphertext file");
    }
    written += res.bytesWritten;
  }
}

async function fsyncDirectoryBestEffort(dirPath: string): Promise<void> {
  let dirHandle: FileHandle | null = null;
  try {
    dirHandle = await fs.open(
      dirPath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
    await dirHandle.sync();
  } catch {
    // Some filesystems disallow fsync on directory descriptors
  } finally {
    await dirHandle?.close().catch(() => undefined);
  }
}

/**
 * Local disk ciphertext storage backend:
 * - Random cryptographic keys (`docs/<48-hex>.enc`), NEVER user filenames
 * - Rejects symlinks at root, subdirectories, temp dir, and leaf objects (`lstat` + `O_NOFOLLOW`)
 * - Atomic `0o600` temp file write -> `fsync` -> `rename` -> immediate cleanup on error/abort
 */
export function createDiskStorageBackend(
  rootDir: string,
): DocumentStorageBackend {
  const resolvedRoot = path.resolve(rootDir);
  const tmpDir = path.join(resolvedRoot, "tmp");

  return {
    backend: "disk",

    async writeStream(key, stream, options = {}) {
      const { fullPath, parentDir } = await resolveSafePathWithoutSymlinks(
        resolvedRoot,
        key,
        { createDirs: true },
      );
      await ensurePrivateNonSymlinkDir(tmpDir, true);

      const tmpName = `put-${crypto.randomBytes(16).toString("hex")}.tmp`;
      const tmpPath = path.join(tmpDir, tmpName);
      let handle: FileHandle | null = null;
      let renamed = false;

      try {
        handle = await fs.open(
          tmpPath,
          fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            fsConstants.O_WRONLY |
            fsConstants.O_NOFOLLOW,
          0o600,
        );

        let writtenBytes = 0;
        const maxAllowed =
          options.expectedLength !== undefined
            ? options.expectedLength
            : MAX_DOCUMENT_BYTES;

        for await (const rawChunk of stream) {
          if (options.signal?.aborted) {
            throw new DocumentStorageError("Document storage write aborted", {
              statusCode: 500,
              code: "STORAGE_WRITE_FAILED",
            });
          }
          const chunk = Buffer.isBuffer(rawChunk)
            ? rawChunk
            : Buffer.from(rawChunk as Uint8Array);
          if (writtenBytes + chunk.byteLength > maxAllowed) {
            throw new DocumentStorageError(
              "Ciphertext stream exceeded expected length",
              { statusCode: 500, code: "STORAGE_WRITE_FAILED" },
            );
          }
          await writeAllToHandle(handle, chunk, writtenBytes);
          writtenBytes += chunk.byteLength;
        }

        if (
          options.expectedLength !== undefined &&
          writtenBytes !== options.expectedLength
        ) {
          throw new DocumentStorageError(
            "Ciphertext stream truncated before expected length",
            { statusCode: 500, code: "STORAGE_WRITE_FAILED" },
          );
        }

        await handle.sync();
        await handle.close();
        handle = null;

        // Re-verify target path & parent dir have no symlinks before atomic publish
        await resolveSafePathWithoutSymlinks(resolvedRoot, key, {
          createDirs: false,
        });
        await fs.rename(tmpPath, fullPath);
        renamed = true;
        await fsyncDirectoryBestEffort(parentDir);
      } catch (err) {
        stream.destroy();
        if (handle) {
          await handle.close().catch(() => undefined);
          handle = null;
        }
        if (!renamed) {
          await fs.unlink(tmpPath).catch(() => undefined);
        }
        if (err instanceof DocumentStorageError) throw err;
        throw new DocumentStorageError(
          "Failed to write encrypted document to disk storage",
          { statusCode: 500, code: "STORAGE_WRITE_FAILED", cause: err },
        );
      }
    },

    async readStream(key) {
      const { fullPath } = await resolveSafePathWithoutSymlinks(
        resolvedRoot,
        key,
        { createDirs: false },
      );

      let handle: FileHandle | null = null;
      try {
        handle = await fs.open(
          fullPath,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
        );
        const stat = await handle.stat();
        if (!stat.isFile()) {
          await handle.close();
          handle = null;
          throw new DocumentStorageError(
            "Storage object path is not a regular file",
            { statusCode: 500, code: "STORAGE_SYMLINK_FORBIDDEN" },
          );
        }
        const readStream = handle.createReadStream({
          autoClose: true,
          highWaterMark: PASS2_CHUNK_BYTES,
        });
        const ownedHandle = handle;
        handle = null;
        readStream.once("error", () => {
          void ownedHandle.close().catch(() => undefined);
        });
        return readStream;
      } catch (err) {
        if (handle) {
          await handle.close().catch(() => undefined);
        }
        if (err instanceof DocumentStorageError) throw err;
        if (isErrno(err, "ENOENT")) {
          throw new DocumentStorageError(
            "Encrypted document object not found on disk",
            { statusCode: 404, code: "STORAGE_OBJECT_NOT_FOUND", cause: err },
          );
        }
        if (isErrno(err, "ELOOP")) {
          throw new DocumentStorageError(
            "Symlink refused when opening document storage object",
            { statusCode: 500, code: "STORAGE_SYMLINK_FORBIDDEN", cause: err },
          );
        }
        throw new DocumentStorageError(
          "Failed to read encrypted document from disk storage",
          { statusCode: 500, code: "STORAGE_READ_FAILED", cause: err },
        );
      }
    },

    async deleteObject(key) {
      try {
        const { fullPath } = await resolveSafePathWithoutSymlinks(
          resolvedRoot,
          key,
          { createDirs: false },
        );
        await fs.unlink(fullPath);
      } catch (err) {
        if (
          isErrno(err, "ENOENT") ||
          (err instanceof DocumentStorageError &&
            err.code === "STORAGE_OBJECT_NOT_FOUND")
        ) {
          return;
        }
        if (err instanceof DocumentStorageError) throw err;
        throw new DocumentStorageError(
          "Failed to delete encrypted document from disk storage",
          { statusCode: 500, code: "STORAGE_DELETE_FAILED", cause: err },
        );
      }
    },

    async cleanupStaleTempFiles(maxAgeMs = DEFAULT_STALE_TEMP_AGE_MS) {
      try {
        await ensurePrivateNonSymlinkDir(tmpDir, false);
      } catch {
        return 0;
      }
      const cutoff = Date.now() - Math.max(0, maxAgeMs);
      const entries = await fs.readdir(tmpDir);
      let removed = 0;
      for (const name of entries) {
        if (!name.endsWith(".tmp")) continue;
        const full = path.join(tmpDir, name);
        try {
          const st = await fs.lstat(full);
          if (st.isFile() && !st.isSymbolicLink() && st.mtimeMs <= cutoff) {
            await fs.unlink(full);
            removed += 1;
          }
        } catch {
          // Best-effort sweep
        }
      }
      return removed;
    },
  };
}

function isS3NotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    name?: unknown;
    Code?: unknown;
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  return (
    e.name === "NoSuchKey" ||
    e.name === "NotFound" ||
    e.Code === "NoSuchKey" ||
    e.code === "NoSuchKey" ||
    e.$metadata?.httpStatusCode === 404
  );
}

function toNodeReadable(body: unknown): Readable {
  if (body instanceof Readable) {
    return body;
  }
  if (
    body &&
    typeof body === "object" &&
    "transformToWebStream" in body &&
    typeof (body as { transformToWebStream?: unknown }).transformToWebStream ===
      "function"
  ) {
    const webStream = (
      body as { transformToWebStream(): ReadableStream<Uint8Array> }
    ).transformToWebStream();
    return Readable.fromWeb(webStream as never);
  }
  if (body && typeof body === "object" && Symbol.asyncIterator in body) {
    return Readable.from(body as AsyncIterable<Uint8Array>);
  }
  throw new DocumentStorageError(
    "S3 GetObject response body is not a readable stream",
    { statusCode: 500, code: "STORAGE_READ_FAILED" },
  );
}

/**
 * Private S3 / Cloudflare R2 ciphertext storage backend using official
 * `@aws-sdk/client-s3` v3.
 * - Private bucket access only (NEVER sets public ACLs, NEVER generates presigned URLs)
 * - Uses `WHEN_REQUIRED` checksum mode for full AWS S3 + Cloudflare R2 compatibility
 */
export function createS3StorageBackend(
  config: S3StorageConfig,
): DocumentStorageBackend {
  const bucket = config.bucket.trim();
  if (!bucket) {
    throw new DocumentStorageError("S3 bucket name is required", {
      statusCode: 500,
      code: "STORAGE_NOT_CONFIGURED",
    });
  }
  const normalizedPrefix = config.keyPrefix
    ? config.keyPrefix.replace(/^\/+|\/+$/g, "")
    : "";

  const ownedClient = !config.client;
  const client =
    config.client ??
    new S3Client({
      region: config.region || "auto",
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
      ...(config.forcePathStyle !== undefined
        ? { forcePathStyle: config.forcePathStyle }
        : {}),
      ...(config.accessKeyId && config.secretAccessKey
        ? {
            credentials: {
              accessKeyId: config.accessKeyId,
              secretAccessKey: config.secretAccessKey,
              ...(config.sessionToken
                ? { sessionToken: config.sessionToken }
                : {}),
            },
          }
        : {}),
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });

  const resolveObjectKey = (key: string): string => {
    const clean = assertValidStorageKey(key);
    return normalizedPrefix ? `${normalizedPrefix}/${clean}` : clean;
  };

  return {
    backend: "s3",

    async writeStream(key, stream, options = {}) {
      const objectKey = resolveObjectKey(key);
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: objectKey,
            Body: stream,
            ContentType: "application/octet-stream",
            ...(options.expectedLength !== undefined
              ? { ContentLength: options.expectedLength }
              : {}),
          }),
          options.signal ? { abortSignal: options.signal } : undefined,
        );
      } catch (err) {
        stream.destroy();
        // Best-effort cleanup of any partially committed object
        await client
          .send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey }))
          .catch(() => undefined);
        throw new DocumentStorageError(
          "Failed to stream encrypted document to S3 storage",
          { statusCode: 500, code: "STORAGE_WRITE_FAILED", cause: err },
        );
      }
    },

    async readStream(key, options = {}) {
      const objectKey = resolveObjectKey(key);
      try {
        const res = await client.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: objectKey,
          }),
          options.signal ? { abortSignal: options.signal } : undefined,
        );
        if (!res.Body) {
          throw new DocumentStorageError(
            "S3 GetObject returned an empty body",
            { statusCode: 404, code: "STORAGE_OBJECT_NOT_FOUND" },
          );
        }
        return toNodeReadable(res.Body);
      } catch (err) {
        if (err instanceof DocumentStorageError) throw err;
        if (isS3NotFoundError(err)) {
          throw new DocumentStorageError(
            "Encrypted document object not found in S3 storage",
            { statusCode: 404, code: "STORAGE_OBJECT_NOT_FOUND", cause: err },
          );
        }
        throw new DocumentStorageError(
          "Failed to read encrypted document from S3 storage",
          { statusCode: 500, code: "STORAGE_READ_FAILED", cause: err },
        );
      }
    },

    async deleteObject(key) {
      const objectKey = resolveObjectKey(key);
      try {
        await client.send(
          new DeleteObjectCommand({
            Bucket: bucket,
            Key: objectKey,
          }),
        );
      } catch (err) {
        if (isS3NotFoundError(err)) {
          return;
        }
        throw new DocumentStorageError(
          "Failed to delete encrypted document from S3 storage",
          { statusCode: 500, code: "STORAGE_DELETE_FAILED", cause: err },
        );
      }
    },

    close() {
      if (ownedClient) {
        client.destroy();
      }
    },
  };
}

async function assertWriteAccessToScope(tx: Tx, s: Scope): Promise<Id> {
  await assertScope(tx, s);
  const res = await tx.client.query<{
    allowed: boolean | null;
    user_id: string | null;
  }>(
    `SELECT
       app_rls.can_write_row($1::uuid, $2::uuid, $3::text) AS allowed,
       app_rls.ctx_user_id()::text AS user_id`,
    [s.workspace_id, s.owner_user_id, s.visibility],
  );
  const row = res.rows[0];
  if (row?.allowed !== true || !row.user_id || !isUuid(row.user_id)) {
    throw new ForbiddenError(
      "Write access to document scope is denied for current role",
      { code: "FORBIDDEN_SCOPE_WRITE" },
    );
  }
  return row.user_id;
}

function parseOptionalBigIntString(
  raw: string | bigint | null | undefined,
  label: string,
): string | null {
  if (raw === undefined || raw === null) return null;
  const bi = typeof raw === "bigint" ? raw : BigInt(raw);
  return assertPgBigInt(bi, label).toString(10);
}

/**
 * Sanitizes (via M2-11 `sanitize`), stream-encrypts with a per-file random
 * 256-bit data key wrapped under the target scope DEK (M1-04 `vault.ts`),
 * streams AES-256-GCM ciphertext directly to private storage (`disk` or `s3`)
 * with record-bound AAD, finalizes `content_tag` & lengths in PostgreSQL, and
 * atomically publishes the `ready` document record.
 *
 * Cleans up any staged/written object on failure, abort, or transaction rollback.
 */
export async function put(
  tx: Tx,
  s: Scope,
  input: Readable,
  options: PutDocumentOptions = {},
): Promise<Id> {
  const ctxUserId = await assertWriteAccessToScope(tx, s);
  const uploadedByUserId = options.uploadedByUserId ?? ctxUserId;
  if (!isUuid(uploadedByUserId)) {
    throw new ValidationError("Invalid uploadedByUserId: expected UUID", {
      code: "VALIDATION_ERROR",
    });
  }

  const docType: DocumentTypeDto = options.docType ?? "receipt";
  if (!VALID_DOC_TYPES.has(docType)) {
    throw new ValidationError(`Invalid document type: ${String(docType)}`, {
      code: "VALIDATION_ERROR",
    });
  }

  const trimmedOriginalFilename =
    options.originalFilename !== undefined && options.originalFilename !== null
      ? options.originalFilename.trim()
      : "";
  if (trimmedOriginalFilename) {
    assertNoCardSecretsInText(trimmedOriginalFilename, "originalFilename");
  }
  const originalFilename = trimmedOriginalFilename.slice(0, 255) || null;

  const trimmedCounterpartyTaxId =
    options.counterpartyTaxId !== undefined && options.counterpartyTaxId !== null
      ? options.counterpartyTaxId.trim()
      : "";
  if (trimmedCounterpartyTaxId) {
    assertNoCardSecretsInText(trimmedCounterpartyTaxId, "counterpartyTaxId");
  }
  const counterpartyTaxId = trimmedCounterpartyTaxId.slice(0, 64) || null;

  const capturedOn =
    options.capturedOn !== undefined && options.capturedOn !== null
      ? assertIsoDay(options.capturedOn)
      : null;
  const currency =
    options.currency !== undefined && options.currency !== null
      ? normalizeCurrency(options.currency)
      : null;
  const totalMinor = parseOptionalBigIntString(options.totalMinor, "total_minor");
  const trimmedVendorName =
    options.vendorName !== undefined && options.vendorName !== null
      ? options.vendorName.trim()
      : "";
  if (trimmedVendorName) {
    assertNoCardSecretsInText(trimmedVendorName, "vendorName");
  }
  const vendorName = trimmedVendorName.slice(0, 200) || null;

  const trimmedNotes =
    options.notes !== undefined && options.notes !== null
      ? options.notes.trim()
      : "";
  if (trimmedNotes) {
    assertNoCardSecretsInText(trimmedNotes, "notes");
  }
  const notes = trimmedNotes.slice(0, 2000) || null;
  const warrantyUntil =
    options.warrantyUntil !== undefined && options.warrantyUntil !== null
      ? assertIsoDay(options.warrantyUntil)
      : null;
  const statutoryWarrantyUntil =
    options.statutoryWarrantyUntil !== undefined &&
    options.statutoryWarrantyUntil !== null
      ? assertIsoDay(options.statutoryWarrantyUntil)
      : null;
  const netMinor = parseOptionalBigIntString(options.netMinor, "net_minor");
  const vatMinor = parseOptionalBigIntString(options.vatMinor, "vat_minor");
  const vatRateBps =
    options.vatRateBps !== undefined && options.vatRateBps !== null
      ? Math.trunc(options.vatRateBps)
      : null;
  if (vatRateBps !== null && (vatRateBps < 0 || vatRateBps > 10000)) {
    throw new ValidationError("vatRateBps must be between 0 and 10000", {
      code: "VALIDATION_ERROR",
    });
  }

  const stagingState: "staged" | "committed" = options.stagingState ?? "committed";
  if (stagingState !== "staged" && stagingState !== "committed") {
    throw new ValidationError(
      `Invalid stagingState: ${String(stagingState)}`,
      { code: "VALIDATION_ERROR" },
    );
  }

  const storage = resolveDocumentStorageBackend(options.storage);

  let sanitized: SanitizedDocument;
  if (options.preSanitized) {
    if (
      !VALID_MIMES.has(options.preSanitized.mime) ||
      !Number.isSafeInteger(options.preSanitized.sizeBytes) ||
      options.preSanitized.sizeBytes <= 0 ||
      options.preSanitized.sizeBytes > MAX_DOCUMENT_BYTES ||
      options.preSanitized.sha256.byteLength !== 32
    ) {
      input.destroy();
      throw new ValidationError("Invalid pre-sanitized document metadata", {
        code: "VALIDATION_ERROR",
      });
    }
    sanitized = {
      stream: input,
      ...options.preSanitized,
    };
  } else {
    sanitized = await sanitize(input, {
      ...(options.declaredFilename !== undefined
        ? { declaredFilename: options.declaredFilename }
        : {}),
      ...(options.declaredMime !== undefined
        ? { declaredMime: options.declaredMime }
        : {}),
    });
  }

  let documentId: Id;
  if (options.documentId !== undefined) {
    if (!isUuid(options.documentId)) {
      sanitized.stream.destroy();
      throw new ValidationError("Invalid documentId: expected UUID", {
        code: "VALIDATION_ERROR",
      });
    }
    documentId = options.documentId;
  } else {
    documentId = crypto.randomUUID();
  }

  let createdAtIso: string | null = null;
  if (options.createdAt !== undefined && options.createdAt !== null) {
    const parsedCreatedAt = new Date(options.createdAt);
    if (Number.isNaN(parsedCreatedAt.getTime())) {
      sanitized.stream.destroy();
      throw new ValidationError("Invalid createdAt timestamp", {
        code: "VALIDATION_ERROR",
      });
    }
    createdAtIso = parsedCreatedAt.toISOString();
  }

  const storageKey = generateStorageKey();
  const version = 1;
  const fileKey = crypto.randomBytes(FILE_KEY_BYTES);
  const contentNonce = crypto.randomBytes(GCM_NONCE_BYTES);
  let storageWritten = false;

  try {
    // 1. Wrap per-file data key under active scope DEK from M1-04 vault
    const wrapped = await wrapKeyWithScopeDek(
      tx,
      s,
      fileKey,
      (keyVersion) =>
        buildDocumentWrapAad({
          workspaceId: s.workspace_id,
          scopeId: s.scope_id,
          documentId,
          keyVersion,
          version,
        }),
      {
        ...(options.keyring ? { keyring: options.keyring } : {}),
        ...(options.nonceGuard ? { nonceGuard: options.nonceGuard } : {}),
      },
    );

    const keyVersion = wrapped.keyVersion;
    const contentAad = buildDocumentContentAad({
      workspaceId: s.workspace_id,
      scopeId: s.scope_id,
      documentId,
      mime: sanitized.mime,
      keyVersion,
      version,
      backend: storage.backend,
      storageKey,
    });

    // 2. Stage pending record inside tx (validates all DB FKs/checks before streaming to storage)
    await tx.client.query(
      `INSERT INTO public.documents (
         id, workspace_id, scope_id, owner_user_id, visibility,
         doc_type, counterparty_tax_id, net_minor, vat_minor, vat_rate_bps,
         original_filename, mime_type, plain_size_bytes, width, height,
         captured_on, currency, total_minor,
         vendor_name, notes, warranty_until, statutory_warranty_until, search_tsv,
         uploaded_by_user_id,
         source_document_id, source_settlement_id, asset_id,
         status, staging_state, storage_backend, storage_key, key_version, version,
         created_at
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
         $6::text, $7::text, $8::bigint, $9::bigint, $10::integer,
         $11::text, $12::text, $13::bigint, $14::integer, $15::integer,
         $16::date, $17::char(3), $18::bigint,
         $19::text, $20::text, $21::date, $22::date,
         to_tsvector(
           'simple',
           concat_ws(
             ' ',
             COALESCE($19::text, ''),
             COALESCE($20::text, ''),
             COALESCE($11::text, ''),
             COALESCE($7::text, '')
           )
         ),
         $23::uuid,
         $24::uuid, $25::uuid, $31::uuid,
         'pending', $32::text, $26::text, $27::text, $28::integer, $29::integer,
         COALESCE($30::timestamptz, now())
       )`,
      [
        documentId,
        s.workspace_id,
        s.scope_id,
        s.owner_user_id,
        s.visibility,
        docType,
        counterpartyTaxId,
        netMinor,
        vatMinor,
        vatRateBps,
        originalFilename,
        sanitized.mime,
        String(sanitized.sizeBytes),
        sanitized.width ?? null,
        sanitized.height ?? null,
        capturedOn,
        currency,
        totalMinor,
        vendorName,
        notes,
        warrantyUntil,
        statutoryWarrantyUntil,
        uploadedByUserId,
        options.sourceDocumentId ?? null,
        options.sourceSettlementId ?? null,
        storage.backend,
        storageKey,
        keyVersion,
        version,
        createdAtIso,
        options.assetId ?? null,
        stagingState,
      ],
    );

    // Register compensating rollback deletion BEFORE writing object so an outer tx rollback leaves 0 orphans
    registerAfterRollback(tx, async () => {
      await storage.deleteObject(storageKey).catch(() => undefined);
    });
    options.onStorageObjectWritten?.(storageKey);

    // 3. Stream-encrypt plaintext directly into private storage object (zero plaintext on disk/S3)
    const cipher = crypto.createCipheriv("aes-256-gcm", fileKey, contentNonce, {
      authTagLength: GCM_TAG_BYTES,
    });
    cipher.setAAD(contentAad);

    const plainHasher = crypto.createHash("sha256");
    let actualPlainBytes = 0;
    let actualCipherBytes = 0;

    const hashPlainTransform = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        actualPlainBytes += buf.byteLength;
        plainHasher.update(buf);
        callback(null, buf);
      },
    });

    const countCipherTransform = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        actualCipherBytes += buf.byteLength;
        callback(null, buf);
      },
    });

    const storageInput = new PassThrough();
    storageWritten = true;

    const pipePromise = pipeline(
      sanitized.stream,
      hashPlainTransform,
      cipher,
      countCipherTransform,
      storageInput,
    );
    const writePromise = storage.writeStream(storageKey, storageInput, {
      expectedLength: sanitized.sizeBytes,
    });

    const [pipeOutcome, writeOutcome] = await Promise.allSettled([
      pipePromise,
      writePromise,
    ]);
    if (writeOutcome.status === "rejected") {
      throw writeOutcome.reason;
    }
    if (pipeOutcome.status === "rejected") {
      throw pipeOutcome.reason;
    }

    const computedPlainSha256 = plainHasher.digest();
    const contentTag = cipher.getAuthTag();

    if (
      actualPlainBytes !== sanitized.sizeBytes ||
      actualCipherBytes !== actualPlainBytes ||
      contentTag.byteLength !== GCM_TAG_BYTES ||
      computedPlainSha256.byteLength !== 32 ||
      !crypto.timingSafeEqual(computedPlainSha256, sanitized.sha256)
    ) {
      throw new DocumentIntegrityError(
        "Streaming encryption verification mismatch before publish",
      );
    }

    // 4. Atomically finalize GCM auth tag, lengths, and publish status = 'ready' in PostgreSQL
    const publishRes = await tx.client.query(
      `UPDATE public.documents
       SET status = 'ready',
           cipher_size_bytes = $1::bigint,
           plain_sha256 = $2::bytea,
           wrapped_file_key = $3::bytea,
           wrap_nonce = $4::bytea,
           wrap_tag = $5::bytea,
           content_nonce = $6::bytea,
           content_tag = $7::bytea,
           updated_at = now(),
           revision = revision + 1
       WHERE id = $8::uuid
         AND workspace_id = $9::uuid
         AND scope_id = $10::uuid
         AND status = 'pending'`,
      [
        String(actualCipherBytes),
        computedPlainSha256,
        wrapped.wrappedKey,
        wrapped.wrapNonce,
        wrapped.wrapTag,
        contentNonce,
        contentTag,
        documentId,
        s.workspace_id,
        s.scope_id,
      ],
    );

    if ((publishRes.rowCount ?? 0) !== 1) {
      throw new DocumentStorageError(
        "Failed to atomically publish encrypted document record",
        { statusCode: 500, code: "STORAGE_WRITE_FAILED" },
      );
    }

    return documentId;
  } catch (err) {
    sanitized.stream.destroy();
    if (storageWritten) {
      await storage.deleteObject(storageKey).catch(() => undefined);
    }
    throw err;
  } finally {
    fileKey.fill(0);
  }
}

export interface VerifyAndPrepareDocumentOptions {
  readonly storage: DocumentStorageBackend;
  readonly bufferDir?: string;
  readonly onAfterPass1BeforePass2?: () => Promise<void> | void;
}

/**
 * Core TWO-PASS VERIFY-BEFORE-SEND decryption engine shared by:
 * - `download.ts` (`download` / `GET /api/v1/documents/:id/download`)
 * - `copyDocumentToScope()` (shared settlement receipt copy)
 * - `export.ts` (decrypted ZIP archive export)
 *
 * Security invariants:
 * - Pass 1 streams ciphertext from storage into a `0o600` non-symlink private
 *   buffer (`O_CREAT | O_EXCL | O_RDWR | O_NOFOLLOW` — **ciphertext ONLY**,
 *   ZERO plaintext ever written to disk!) while decrypting through AES-256-GCM
 *   into a SHA-256 hasher + zeroed null sink.
 * - Verifies full GCM tag, exact ciphertext length, exact plaintext length, and
 *   constant-time `plain_sha256` BEFORE invoking `onAfterPass1BeforePass2` or
 *   returning any stream (`bytesSent === 0` on ANY corruption!).
 * - Pass 2 decrypts directly from offset 0 of the **exact same open FileHandle
 *   descriptor** verified in Pass 1 (immune to filesystem TOCTOU swap) and
 *   deterministically unlinks the buffer & scrubs `fileKey` on finish/error/abort.
 */
export async function verifyAndPrepareDocumentDecryption(params: {
  readonly row: DocumentDbRow;
  readonly fileKey: Buffer;
  readonly storage: DocumentStorageBackend;
  readonly bufferDir?: string;
  readonly onAfterPass1BeforePass2?: () => Promise<void> | void;
}): Promise<PreparedDocumentDecryption> {
  const { row, storage } = params;
  // Take ownership of a private copy of fileKey so caller's copy can be scrubbed immediately
  const ownedFileKey = Buffer.from(params.fileKey);

  if (row.storage_backend !== storage.backend) {
    ownedFileKey.fill(0);
    throw new DocumentStorageError(
      `Document storage backend '${row.storage_backend}' does not match configured backend '${storage.backend}'`,
      { statusCode: 500, code: "STORAGE_BACKEND_MISMATCH" },
    );
  }

  if (
    row.cipher_size_bytes === null ||
    !row.plain_sha256 ||
    row.plain_sha256.byteLength !== 32 ||
    !row.content_nonce ||
    row.content_nonce.byteLength !== GCM_NONCE_BYTES ||
    !row.content_tag ||
    row.content_tag.byteLength !== GCM_TAG_BYTES
  ) {
    ownedFileKey.fill(0);
    throw new DocumentIntegrityError(
      "Document record is missing required AES-256-GCM envelope fields",
    );
  }

  const expectedPlainBytes = Number(row.plain_size_bytes);
  const expectedCipherBytes = Number(row.cipher_size_bytes);
  if (
    !Number.isSafeInteger(expectedPlainBytes) ||
    expectedPlainBytes <= 0 ||
    expectedPlainBytes > MAX_DOCUMENT_BYTES ||
    !Number.isSafeInteger(expectedCipherBytes) ||
    expectedCipherBytes !== expectedPlainBytes
  ) {
    ownedFileKey.fill(0);
    throw new DocumentIntegrityError(
      "Document ciphertext/plaintext byte lengths are inconsistent",
    );
  }

  const contentNonce = Buffer.from(row.content_nonce);
  const contentTag = Buffer.from(row.content_tag);
  const expectedSha256 = Buffer.from(row.plain_sha256);
  const contentAad = buildDocumentContentAad({
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    documentId: row.id,
    mime: row.mime_type,
    keyVersion: Number(row.key_version),
    version: Number(row.version),
    backend: row.storage_backend,
    storageKey: row.storage_key,
  });

  const bufferDir = resolveDocumentBufferDir(params.bufferDir);
  await ensurePrivateNonSymlinkDir(bufferDir, true);

  const bufFilename = `buf-${crypto.randomBytes(16).toString("hex")}.enc`;
  const bufPath = path.join(bufferDir, bufFilename);
  let bufHandle: FileHandle | null = null;
  let closing = false;
  let cleanupPromise: Promise<void> | null = null;
  let activeReadPromise: Promise<{ bytesRead: number }> | null = null;

  const cleanup = (): Promise<void> => {
    if (cleanupPromise !== null) {
      return cleanupPromise;
    }
    closing = true;
    cleanupPromise = (async () => {
      ownedFileKey.fill(0);
      const inFlightRead = activeReadPromise;
      if (inFlightRead !== null) {
        await inFlightRead.catch(() => undefined);
      }
      const h = bufHandle;
      bufHandle = null;
      if (h) {
        await h.close().catch(() => undefined);
      }
      await fs.unlink(bufPath).catch(() => undefined);
    })();
    return cleanupPromise;
  };

  try {
    bufHandle = await fs.open(
      bufPath,
      fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_RDWR |
        fsConstants.O_NOFOLLOW,
      0o600,
    );

    // =========================================================================
    // PASS 1: Full AES-256-GCM verification to null sink + ciphertext-only buffer
    // =========================================================================
    let sourceStream: Readable;
    try {
      sourceStream = await storage.readStream(row.storage_key);
    } catch (err) {
      throw new DocumentIntegrityError(
        "Encrypted document object could not be retrieved from storage",
        { cause: err },
      );
    }

    const pass1Decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      ownedFileKey,
      contentNonce,
      { authTagLength: GCM_TAG_BYTES },
    );
    pass1Decipher.setAAD(contentAad);
    pass1Decipher.setAuthTag(contentTag);

    const plainHasher = crypto.createHash("sha256");
    let actualCipherBytes = 0;
    let actualPlainBytes = 0;

    try {
      for await (const rawChunk of sourceStream) {
        const chunk = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : Buffer.from(rawChunk as Uint8Array);
        if (actualCipherBytes + chunk.byteLength > expectedCipherBytes) {
          sourceStream.destroy();
          throw new DocumentIntegrityError(
            "Encrypted document ciphertext exceeds expected length",
          );
        }
        // Buffer ONLY ciphertext into private immutable file descriptor
        await writeAllToHandle(bufHandle, chunk, actualCipherBytes);
        actualCipherBytes += chunk.byteLength;

        // Decrypt to null sink while computing SHA-256 (never store or emit plaintext in Pass 1)
        const plainChunk = pass1Decipher.update(chunk);
        actualPlainBytes += plainChunk.byteLength;
        plainHasher.update(plainChunk);
        plainChunk.fill(0);
      }

      if (actualCipherBytes !== expectedCipherBytes) {
        throw new DocumentIntegrityError(
          "Encrypted document ciphertext was truncated",
        );
      }

      const finalPlain = pass1Decipher.final();
      actualPlainBytes += finalPlain.byteLength;
      plainHasher.update(finalPlain);
      finalPlain.fill(0);
    } catch (err) {
      sourceStream.destroy();
      if (err instanceof DocumentIntegrityError) throw err;
      throw new DocumentIntegrityError(
        "Encrypted document failed AES-256-GCM authentication in Pass 1",
        { cause: err },
      );
    }

    if (actualPlainBytes !== expectedPlainBytes) {
      throw new DocumentIntegrityError(
        "Decrypted document size does not match recorded plain_size_bytes",
      );
    }

    const computedSha256 = plainHasher.digest();
    if (
      computedSha256.byteLength !== expectedSha256.byteLength ||
      !crypto.timingSafeEqual(computedSha256, expectedSha256)
    ) {
      throw new DocumentIntegrityError(
        "Decrypted document SHA-256 digest mismatch",
      );
    }

    // =========================================================================
    // PRE-SEND HOOK (e.g., live DB revocation + membership epoch re-check)
    // =========================================================================
    if (params.onAfterPass1BeforePass2) {
      await params.onAfterPass1BeforePass2();
    }

    // =========================================================================
    // PASS 2: Stream-decrypt directly from the EXACT verified FileHandle fd
    // =========================================================================
    const verifiedHandle = bufHandle;
    const pass2Decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      ownedFileKey,
      contentNonce,
      { authTagLength: GCM_TAG_BYTES },
    );
    pass2Decipher.setAAD(contentAad);
    pass2Decipher.setAuthTag(contentTag);
    // OpenSSL has expanded the AES key schedule; scrub JS heap copy immediately.
    ownedFileKey.fill(0);

    let readOffset = 0;
    let finalized = false;
    const readBuf = Buffer.allocUnsafe(PASS2_CHUNK_BYTES);

    const outStream = new Readable({
      highWaterMark: PASS2_CHUNK_BYTES,
      read() {
        if (closing || finalized || this.destroyed || activeReadPromise !== null) {
          return;
        }
        void (async () => {
          try {
            if (closing || finalized || this.destroyed) {
              return;
            }
            if (readOffset >= expectedCipherBytes) {
              finalized = true;
              const tail = pass2Decipher.final();
              await cleanup();
              if (this.destroyed) {
                return;
              }
              if (tail.byteLength > 0) {
                this.push(tail);
              }
              this.push(null);
              return;
            }

            const toRead = Math.min(
              PASS2_CHUNK_BYTES,
              expectedCipherBytes - readOffset,
            );
            const readOp = verifiedHandle.read(readBuf, 0, toRead, readOffset);
            activeReadPromise = readOp;
            let bytesRead: number;
            try {
              ({ bytesRead } = await readOp);
            } finally {
              if (activeReadPromise === readOp) {
                activeReadPromise = null;
              }
            }

            if (closing || this.destroyed) {
              return;
            }
            if (bytesRead <= 0) {
              throw new DocumentIntegrityError(
                "Unexpected EOF reading verified ciphertext buffer",
              );
            }
            readOffset += bytesRead;
            const cipherSlice = readBuf.subarray(0, bytesRead);
            const plainChunk = pass2Decipher.update(cipherSlice);
            if (readOffset >= expectedCipherBytes) {
              finalized = true;
              const tail = pass2Decipher.final();
              const combined =
                tail.byteLength > 0
                  ? Buffer.concat([plainChunk, tail])
                  : plainChunk;
              await cleanup();
              if (this.destroyed) {
                return;
              }
              if (combined.byteLength > 0) {
                this.push(combined);
              }
              this.push(null);
            } else {
              this.push(plainChunk);
            }
          } catch (err) {
            if (closing || this.destroyed) {
              await cleanup();
              return;
            }
            await cleanup();
            this.destroy(err instanceof Error ? err : new Error(String(err)));
          }
        })();
      },
      destroy(err, callback) {
        void cleanup().finally(() => callback(err));
      },
    });

    outStream.once("close", () => {
      void cleanup();
    });

    return {
      stream: outStream,
      mime: row.mime_type,
      sizeBytes: expectedPlainBytes,
      sha256Hex: expectedSha256.toString("hex"),
      safeFilename: buildSafeDocumentFilename(row.id, row.mime_type),
      documentId: row.id,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export async function loadReadyDocumentRow(
  tx: Tx,
  documentId: Id,
): Promise<DocumentDbRow | null> {
  if (!isUuid(documentId)) return null;
  const res = await tx.client.query<DocumentDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       doc_type, counterparty_tax_id,
       net_minor::text AS net_minor,
       vat_minor::text AS vat_minor,
       vat_rate_bps,
       original_filename, mime_type,
       plain_size_bytes::text AS plain_size_bytes,
       width, height,
       to_char(captured_on, 'YYYY-MM-DD') AS captured_on,
       currency,
       total_minor::text AS total_minor,
       vendor_name,
       notes,
       to_char(warranty_until, 'YYYY-MM-DD') AS warranty_until,
       to_char(statutory_warranty_until, 'YYYY-MM-DD') AS statutory_warranty_until,
       uploaded_by_user_id,
       source_document_id, source_settlement_id, asset_id,
       status, staging_state, storage_backend, storage_key,
       cipher_size_bytes::text AS cipher_size_bytes,
       plain_sha256,
       wrapped_file_key, wrap_nonce, wrap_tag,
       content_nonce, content_tag,
       key_version, version,
       created_at, updated_at, deleted_at,
       revision::text AS revision
     FROM public.documents
     WHERE id = $1::uuid
       AND status = 'ready'
       AND deleted_at IS NULL
     LIMIT 1`,
    [documentId],
  );
  return res.rows[0] ?? null;
}

export async function unwrapDocumentFileKey(
  tx: Tx,
  row: DocumentDbRow,
  options: { readonly keyring?: KekKeyring } = {},
): Promise<Buffer> {
  if (
    !row.wrapped_file_key ||
    !row.wrap_nonce ||
    !row.wrap_tag ||
    !isVisibility(row.visibility)
  ) {
    throw new DocumentIntegrityError(
      "Document record is missing wrapped file key envelope",
    );
  }
  const docScope: Scope = {
    workspace_id: row.workspace_id,
    scope_id: row.scope_id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
  const wrapAad = buildDocumentWrapAad({
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    documentId: row.id,
    keyVersion: Number(row.key_version),
    version: Number(row.version),
  });
  try {
    return await unwrapKeyWithScopeDek(
      tx,
      docScope,
      {
        keyVersion: Number(row.key_version),
        wrappedKey: new Uint8Array(row.wrapped_file_key),
        wrapNonce: new Uint8Array(row.wrap_nonce),
        wrapTag: new Uint8Array(row.wrap_tag),
        aad: wrapAad,
      },
      options.keyring ? { keyring: options.keyring } : {},
    );
  } catch (err) {
    if (err instanceof AuthFailedError) {
      throw new DocumentIntegrityError(
        "Failed to authenticate wrapped document file key",
        { cause: err },
      );
    }
    throw err;
  }
}

/**
 * Verifies a single source document (full two-pass GCM check) and re-encrypts
 * an independent copy under `targetScope`'s DEK with a brand-new `fileKey`,
 * `contentNonce`, and random `storage_key` (used by M2-03/M2-12 shared
 * settlement receipt sharing so ONLY the selected receipt is copied under the
 * workspace `shared` DEK).
 */
export async function copyDocumentToScope(
  tx: Tx,
  sourceDocumentId: Id,
  targetScope: Scope,
  options: CopyDocumentToScopeOptions = {},
): Promise<Id> {
  if (!isUuid(sourceDocumentId)) {
    throw new ValidationError("Invalid sourceDocumentId: expected UUID", {
      code: "INVALID_DOCUMENT_ID",
    });
  }

  const sourceRow = await loadReadyDocumentRow(tx, sourceDocumentId);
  if (!sourceRow) {
    throw new NotFoundError("Source document not found", {
      code: "NOT_FOUND",
    });
  }

  if (options.storageQuotaBudget) {
    const incomingBytes = BigInt(sourceRow.plain_size_bytes);
    const replacedBytes =
      options.replacedBytes !== undefined && options.replacedBytes > 0n
        ? options.replacedBytes
        : 0n;
    const netBytes =
      options.storageQuotaBudget.usedBytes + incomingBytes - replacedBytes;
    if (netBytes > options.storageQuotaBudget.limitBytes) {
      throw new ForbiddenError(
        "Account document storage quota exceeded across owned workspaces",
        { code: "STORAGE_QUOTA_EXCEEDED" },
      );
    }
  }

  const sourceStorage = resolveDocumentStorageBackend(options.storage);
  const targetStorage = resolveDocumentStorageBackend(
    options.targetStorage ?? options.storage,
  );

  const sourceFileKey = await unwrapDocumentFileKey(tx, sourceRow, {
    ...(options.keyring ? { keyring: options.keyring } : {}),
  });

  let prepared: PreparedDocumentDecryption | null = null;
  try {
    prepared = await verifyAndPrepareDocumentDecryption({
      row: sourceRow,
      fileKey: sourceFileKey,
      storage: sourceStorage,
      ...(options.bufferDir ? { bufferDir: options.bufferDir } : {}),
    });
  } finally {
    sourceFileKey.fill(0);
  }

  try {
    return await put(tx, targetScope, prepared.stream, {
      storage: targetStorage,
      ...(options.keyring ? { keyring: options.keyring } : {}),
      ...(options.nonceGuard ? { nonceGuard: options.nonceGuard } : {}),
      docType: sourceRow.doc_type,
      // Do NOT copy private original_filename or B2B tax fields into a shared settlement copy unless non-private
      originalFilename:
        targetScope.visibility === "shared"
          ? null
          : sourceRow.original_filename,
      capturedOn: sourceRow.captured_on,
      currency: sourceRow.currency,
      totalMinor: sourceRow.total_minor,
      ...(options.uploadedByUserId
        ? { uploadedByUserId: options.uploadedByUserId }
        : {}),
      sourceDocumentId: sourceRow.id,
      sourceSettlementId: options.sourceSettlementId ?? null,
      preSanitized: {
        mime: sourceRow.mime_type,
        ...(sourceRow.width !== null ? { width: Number(sourceRow.width) } : {}),
        ...(sourceRow.height !== null
          ? { height: Number(sourceRow.height) }
          : {}),
        sizeBytes: Number(sourceRow.plain_size_bytes),
        sha256: Buffer.from(sourceRow.plain_sha256!),
      },
    });
  } finally {
    await prepared.cleanup();
  }
}

/**
 * Atomically revokes and soft-deletes a document inside `tx` (setting
 * `status = 'deleted'`, `deleted_at = now()`, and incrementing `version` so
 * every previously issued 60s JWS ticket is immediately invalidated before send)
 * and schedules deletion of the encrypted storage object strictly post-commit.
 */
export async function revokeAndDeleteDocument(
  tx: Tx,
  documentId: Id,
  options: RevokeDocumentOptions = {},
): Promise<RevokedDocumentResult | null> {
  if (!isUuid(documentId)) {
    return null;
  }

  const res = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: "private" | "shared";
    storage_backend: DocumentStorageBackendKind;
    storage_key: string;
    version: number;
  }>(
    `UPDATE public.documents
     SET status = 'deleted',
         version = version + 1,
         deleted_at = COALESCE(deleted_at, now()),
         search_tsv = ''::tsvector,
         updated_at = now(),
         revision = revision + 1
     WHERE id = $1::uuid
       AND status <> 'deleted'
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       storage_backend, storage_key, version`,
    [documentId],
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  // Release document-transaction link allocations without touching ledger transactions or balances,
  // wipe manual receipt line items so deleted document text cannot leak into exports/search,
  // and cancel any active warranty reminders for the deleted document.
  await tx.client.query(
    `DELETE FROM public.document_transaction_links
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND document_id = $3::uuid`,
    [row.workspace_id, row.scope_id, row.id],
  );
  const docReceiptItemsRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.receipt_items
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND document_id = $3::uuid`,
    [row.workspace_id, row.scope_id, row.id],
  );
  const docReceiptItemIds = docReceiptItemsRes.rows.map((r) => r.id);
  if (row.visibility === "shared" && docReceiptItemIds.length > 0) {
    await tx.client.query(
      `SELECT app_rls.release_non_owner_or_revoked_basket_refs($1::uuid, $2::uuid, $3::uuid[])`,
      [row.workspace_id, row.scope_id, docReceiptItemIds],
    );
  }
  await tx.client.query("SAVEPOINT sp_revoke_doc_receipt_items_del");
  try {
    await tx.client.query(
      `DELETE FROM public.receipt_items
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND document_id = $3::uuid`,
      [row.workspace_id, row.scope_id, row.id],
    );
    await tx.client.query("RELEASE SAVEPOINT sp_revoke_doc_receipt_items_del");
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      ((err as { code?: unknown }).code === "23503" ||
        (err as { code?: unknown }).code === "23001") &&
      (err as { constraint?: unknown }).constraint ===
        "basket_items_receipt_item_fk"
    ) {
      await tx.client.query("ROLLBACK TO SAVEPOINT sp_revoke_doc_receipt_items_del");
      await tx.client.query("RELEASE SAVEPOINT sp_revoke_doc_receipt_items_del");
      let callerOwnsBasketRef = false;
      if (docReceiptItemIds.length > 0) {
        const ownRefRes = await tx.client.query<{ id: string }>(
          `SELECT bi.id
           FROM public.basket_items AS bi
           JOIN public.inflation_baskets AS ib
             ON ib.workspace_id = bi.workspace_id
            AND ib.scope_id = bi.scope_id
            AND ib.owner_user_id = bi.owner_user_id
            AND ib.id = bi.basket_id
           WHERE bi.workspace_id = $1::uuid
             AND bi.receipt_item_scope_id = $2::uuid
             AND bi.receipt_item_id = ANY($3::uuid[])
             AND ib.consent_granted = true
           LIMIT 1`,
          [row.workspace_id, row.scope_id, docReceiptItemIds],
        );
        callerOwnsBasketRef = ownRefRes.rows.length > 0;
      }
      if (callerOwnsBasketRef) {
        throw new ConflictError(
          "Cannot delete a document whose receipt items are referenced by your personal inflation basket; remove them from the basket first",
          {
            code: "RECEIPT_ITEM_IN_INFLATION_BASKET",
            cause: err,
          },
        );
      }
      throw new ConflictError("Resource is currently in use", {
        code: "RESOURCE_IN_USE",
        cause: err,
      });
    }
    throw err;
  }
  await tx.client.query(
    `UPDATE public.document_warranty_alerts
     SET status = 'cancelled',
         cancelled_at = COALESCE(cancelled_at, now()),
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND document_id = $3::uuid
       AND status <> 'cancelled'`,
    [row.workspace_id, row.scope_id, row.id],
  );

  const storage = resolveDocumentStorageBackend(options.storage);
  const deleteStorageObject = async (): Promise<void> => {
    if (row.storage_backend === storage.backend) {
      await storage.deleteObject(row.storage_key).catch(() => undefined);
    }
  };

  if (options.deleteStorageImmediately) {
    await deleteStorageObject();
  } else {
    const registered = registerAfterCommit(tx, deleteStorageObject);
    if (!registered) {
      await deleteStorageObject();
    }
  }

  return {
    id: row.id,
    scope: {
      workspace_id: row.workspace_id,
      scope_id: row.scope_id,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
    },
    storageBackend: row.storage_backend,
    storageKey: row.storage_key,
    version: Number(row.version),
  };
}

export interface CleanupOrphanedDocumentsOptions {
  readonly olderThanSeconds?: number;
  readonly batchSize?: number;
  readonly maxRows?: number;
}

export interface CleanupOrphanedDocumentsResult {
  readonly scannedRows: number;
  readonly deletedObjects: number;
  readonly deletedPendingRows: number;
  readonly removedTempFiles: number;
  readonly failedObjects: number;
}

/**
 * Sweeps stale `'pending'` / `'deleted'` document objects and leftover disk
 * temp files under a scoped transaction (`Tx` inside `withScope`) or compatible
 * query runner using deterministic `(created_at, id)` keyset pagination so the
 * sweeper never starves behind older deleted tombstones.
 *
 * After deleting an abandoned `'pending'` object, removes the stale `'pending'`
 * row from `public.documents` so abandoned uploads do not accumulate.
 */
export async function cleanupOrphanedDocuments(
  txOrDb: Tx | Pick<pg.Pool, "query">,
  storage: DocumentStorageBackend,
  options: CleanupOrphanedDocumentsOptions = {},
): Promise<CleanupOrphanedDocumentsResult> {
  const queryRunner: Pick<pg.Pool, "query"> =
    "client" in txOrDb ? txOrDb.client : txOrDb;
  const olderThanSeconds = Math.max(0, Math.trunc(options.olderThanSeconds ?? 300));
  const batchSize = Math.max(1, Math.min(500, Math.trunc(options.batchSize ?? 200)));
  const maxRows = Math.max(1, Math.trunc(options.maxRows ?? 10_000));

  const cutoffRes = await queryRunner.query<{ cutoff: string }>(
    `SELECT (now() - ($1::bigint * interval '1 second'))::text AS cutoff`,
    [String(olderThanSeconds)],
  );
  const cutoff = cutoffRes.rows[0]!.cutoff;

  let cursorCreatedAt: string | null = null;
  let cursorId: string | null = null;
  let scannedRows = 0;
  let deletedObjects = 0;
  let deletedPendingRows = 0;
  let failedObjects = 0;

  interface OrphanCleanupRow {
    id: string;
    status: "pending" | "deleted";
    storage_key: string;
    created_at_text: string;
  }

  while (scannedRows < maxRows) {
    const limit = Math.min(batchSize, maxRows - scannedRows);
    const res: pg.QueryResult<OrphanCleanupRow> =
      await queryRunner.query<OrphanCleanupRow>(
      `SELECT
         id,
         status,
         storage_key,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_text
       FROM public.documents
       WHERE status IN ('pending', 'deleted')
         AND storage_backend = $1::text
         AND updated_at <= $2::timestamptz
         AND (
           $3::timestamptz IS NULL
           OR (created_at, id) > ($3::timestamptz, $4::uuid)
         )
       ORDER BY created_at ASC, id ASC
       LIMIT $5::integer`,
      [storage.backend, cutoff, cursorCreatedAt, cursorId, limit],
    );

    if (res.rows.length === 0) {
      break;
    }

    for (const row of res.rows) {
      scannedRows += 1;
      cursorCreatedAt = row.created_at_text;
      cursorId = row.id;
      try {
        await storage.deleteObject(row.storage_key);
        deletedObjects += 1;
        if (row.status === "pending") {
          const delRes = await queryRunner.query(
            `DELETE FROM public.documents
             WHERE id = $1::uuid
               AND status = 'pending'`,
            [row.id],
          );
          if ((delRes.rowCount ?? 0) === 1) {
            deletedPendingRows += 1;
          }
        }
      } catch {
        // Record failure and advance cursor so one failing object never blocks newer orphans
        failedObjects += 1;
      }
    }

    if (res.rows.length < limit) {
      break;
    }
  }

  const removedTempFiles = storage.cleanupStaleTempFiles
    ? await storage.cleanupStaleTempFiles(olderThanSeconds * 1000)
    : 0;

  return {
    scannedRows,
    deletedObjects,
    deletedPendingRows,
    removedTempFiles,
    failedObjects,
  };
}

/**
 * Transitions a staged document row (`staging_state = 'staged'`) to `'committed'`
 * inside the caller's atomic approval transaction. Idempotent when already committed.
 */
export async function commitStagedDocumentInTx(
  tx: Tx,
  documentId: Id,
): Promise<void> {
  if (!isUuid(documentId)) {
    return;
  }
  await tx.client.query(
    `UPDATE public.documents
     SET staging_state = 'committed',
         updated_at = now(),
         revision = revision + 1
     WHERE id = $1::uuid
       AND staging_state = 'staged'
       AND status = 'ready'
       AND deleted_at IS NULL`,
    [documentId],
  );
}

interface ExpiredStagedDocumentRow {
  readonly document_id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: "private" | "shared";
  readonly actor_user_id: Id;
  readonly actor_role: "owner" | "member";
  readonly actor_epoch: string;
  readonly created_at_text: string;
}

/**
 * Executes narrow `app_worker.*` discovery SQL inside a dedicated transaction
 * strictly under `SET LOCAL ROLE tresorium_worker` (verified non-privileged),
 * matching `withWorkerSql` in `apps/api/src/jobs.ts`.
 */
async function withWorkerDiscoverySql<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    await client.query("SET LOCAL ROLE tresorium_worker");

    const roleCheck = await client.query<{ privileged: boolean | null }>(
      `SELECT (rolsuper OR rolbypassrls) AS privileged
       FROM pg_catalog.pg_roles
       WHERE rolname = current_user`,
    );
    if (roleCheck.rows[0]?.privileged !== false) {
      throw new ForbiddenError(
        "Worker transaction cannot execute under a privileged or BYPASSRLS database role",
        { code: "PRIVILEGED_WORKER_ROLE_FORBIDDEN" },
      );
    }

    const result = await fn(client);
    await client.query("COMMIT");
    inTx = false;
    return result;
  } catch (err) {
    if (inTx) {
      try {
        await client.query("ROLLBACK");
        inTx = false;
      } catch {
        destroyClient = true;
      }
    } else {
      destroyClient = true;
    }
    throw err;
  } finally {
    client.release(destroyClient);
  }
}

/**
 * Sweeps expired, rejected, or >24h-orphaned unlinked `staging_state = 'staged'`
 * documents across workspaces via `tresorium_worker`. Discovers ONLY opaque UUID
 * coordinates through `app_worker.list_expired_staged_documents` using
 * `(created_at, id)` keyset pagination, then locks `public.documents` first and
 * re-checks `document_transaction_links` and `ai_proposals` on a fresh READ
 * COMMITTED snapshot (avoiding EvalPlanQual pre-wait snapshot hazards) under
 * `FORCE RLS` before calling `revokeAndDeleteDocument`.
 */
export async function cleanupExpiredStagedDocuments(
  pool: pg.Pool,
  options: {
    readonly storage?: DocumentStorageBackend;
    readonly now?: Date;
    readonly logger?: { warn?: (obj: unknown, msg?: string) => void };
  } = {},
): Promise<{ deletedCount: number; failedCount: number }> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const batchSize = 100;
  const maxScanned = 5_000;
  let cursorCreatedAt: string | null = null;
  let cursorId: Id | null = null;
  let scannedCount = 0;
  let deletedCount = 0;
  let failedCount = 0;

  while (scannedCount < maxScanned) {
    const limit = Math.min(batchSize, maxScanned - scannedCount);
    const res = await withWorkerDiscoverySql(pool, (client) =>
      client.query<ExpiredStagedDocumentRow>(
        `SELECT
           document_id,
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           actor_user_id,
           actor_role,
           actor_epoch::text AS actor_epoch,
           created_at_text
         FROM app_worker.list_expired_staged_documents(
           $1::timestamptz,
           $2::integer,
           $3::timestamptz,
           $4::uuid
         )`,
        [nowIso, limit, cursorCreatedAt, cursorId],
      ),
    );

    if (res.rows.length === 0) {
      break;
    }

    for (const row of res.rows) {
      scannedCount += 1;
      cursorCreatedAt = row.created_at_text;
      cursorId = row.document_id;
      try {
        const deleted = await withScope(
          {
            workspace_id: row.workspace_id,
            user_id: row.actor_user_id,
            role: row.actor_role,
          },
          async (tx) => {
            // Step 1: Lock ONLY the document row FOR UPDATE (no subqueries)
            const lockRes = await tx.client.query<{
              id: Id;
              workspace_id: Id;
              scope_id: Id;
              owner_user_id: Id;
              visibility: "private" | "shared";
              created_at_text: string;
            }>(
              `SELECT
                 id,
                 workspace_id,
                 scope_id,
                 owner_user_id,
                 visibility,
                 to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_text
               FROM public.documents
               WHERE id = $1::uuid
                 AND workspace_id = $2::uuid
                 AND scope_id = $3::uuid
                 AND staging_state = 'staged'
                 AND status IN ('pending', 'ready')
                 AND deleted_at IS NULL
               FOR UPDATE`,
              [row.document_id, row.workspace_id, row.scope_id],
            );
            const lockedDoc = lockRes.rows[0];
            if (!lockedDoc) {
              return false;
            }

            // Step 2: Re-evaluate links & proposals on a fresh READ COMMITTED snapshot
            // after holding FOR UPDATE on public.documents (prevents EvalPlanQual hazard).
            const stateRes = await tx.client.query<{
              has_link: boolean;
              has_any_proposal: boolean;
              has_blocking_proposal: boolean;
              is_orphan_expired: boolean;
            }>(
              `SELECT
                 EXISTS (
                   SELECT 1
                   FROM public.document_transaction_links AS dtl
                   WHERE dtl.workspace_id = $1::uuid
                     AND dtl.scope_id = $2::uuid
                     AND dtl.document_id = $3::uuid
                 ) AS has_link,
                 EXISTS (
                   SELECT 1
                   FROM public.ai_proposals AS p
                   WHERE p.workspace_id = $1::uuid
                     AND p.scope_id = $2::uuid
                     AND p.owner_user_id = $4::uuid
                     AND p.visibility = $5::text
                     AND p.staged_document_id = $3::uuid
                 ) AS has_any_proposal,
                 EXISTS (
                   SELECT 1
                   FROM public.ai_proposals AS p
                   WHERE p.workspace_id = $1::uuid
                     AND p.scope_id = $2::uuid
                     AND p.owner_user_id = $4::uuid
                     AND p.visibility = $5::text
                     AND p.staged_document_id = $3::uuid
                     AND (
                       p.status = 'approved'
                       OR (p.status IN ('pending', 'applying') AND p.expires_at > $6::timestamptz)
                     )
                 ) AS has_blocking_proposal,
                 ($7::timestamptz < $6::timestamptz - interval '24 hours') AS is_orphan_expired`,
              [
                lockedDoc.workspace_id,
                lockedDoc.scope_id,
                lockedDoc.id,
                lockedDoc.owner_user_id,
                lockedDoc.visibility,
                nowIso,
                lockedDoc.created_at_text,
              ],
            );
            const state = stateRes.rows[0];
            if (
              !state ||
              state.has_link ||
              state.has_blocking_proposal ||
              (!state.has_any_proposal && !state.is_orphan_expired)
            ) {
              return false;
            }

            const revoked = await revokeAndDeleteDocument(tx, lockedDoc.id, {
              ...(options.storage ? { storage: options.storage } : {}),
            });
            return revoked !== null;
          },
          {
            pool,
            role: "tresorium_worker",
            expectedEpoch: BigInt(row.actor_epoch),
          },
        );
        if (deleted) {
          deletedCount += 1;
        }
      } catch (err) {
        failedCount += 1;
        options.logger?.warn?.(
          { err, documentId: row.document_id },
          "Failed to sweep expired staged document",
        );
      }
    }

    if (res.rows.length < limit) {
      break;
    }
  }

  return { deletedCount, failedCount };
}
