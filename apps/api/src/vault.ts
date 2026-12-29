import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  DomainError,
  ForbiddenError,
  type Id,
  isUuid,
  isVisibility,
  type Scope,
} from "@tresorium/core";
import { assertScope, type Tx } from "@tresorium/db";
import pg from "pg";

const { Client } = pg;

const ENVELOPE_FORMAT_VERSION = 1;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DEFAULT_REWRAP_BATCH_SIZE = 100;
const MAX_REWRAP_PASSES = 10;
const MAX_OPTIMISTIC_RETRIES = 3;
const DEFAULT_MAX_NONCES_PER_KEY = 250_000;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const HKDF_SALT = Buffer.from("tresorium:vault:hkdf:v1", "utf8");

export interface Envelope {
  readonly keyId: Id;
  readonly version: number;
  readonly nonce: Uint8Array;
  readonly tag: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export type KeyDomain =
  | "dek_wrap"
  | "record_payload"
  | "auth_bootstrap"
  | "signing"
  | "backup";

export interface KekKeyring {
  readonly activeVersion: number;
  readonly keys: ReadonlyMap<number, Uint8Array>;
  readonly authKey?: Uint8Array;
}

export interface KeyringInput {
  readonly activeVersion: number;
  readonly keys:
    | ReadonlyMap<number, Uint8Array | string>
    | Readonly<Record<string, Uint8Array | string>>;
  readonly authKey?: Uint8Array | string;
}

export interface NonceGuard {
  claim(keyRef: string, nonce: Uint8Array): void;
}

export interface VaultAdminClient {
  query: pg.PoolClient["query"];
  release(err?: Error | boolean): void;
}

export interface VaultAdminPoolLike {
  connect(): Promise<VaultAdminClient>;
}

export type VaultAdminDb = pg.Pool | VaultAdminPoolLike;

export interface SealOptions {
  readonly keyring?: KekKeyring;
  readonly nonceGuard?: NonceGuard;
  readonly generateNonce?: () => Uint8Array;
}

export interface OpenOptions {
  readonly keyring?: KekKeyring;
}

export interface RewrapBatchProgress {
  readonly batchNumber: number;
  readonly processedIds: readonly Id[];
  readonly rewrappedCount: number;
}

export interface RewrapOptions {
  readonly keyring?: KekKeyring;
  readonly db?: VaultAdminDb;
  readonly connectionString?: string;
  readonly batchSize?: number;
  readonly nonceGuard?: NonceGuard;
  readonly generateNonce?: () => Uint8Array;
  readonly signal?: AbortSignal;
  readonly onBatch?: (progress: RewrapBatchProgress) => void | Promise<void>;
}

export interface AuthSecretOptions {
  readonly keyring?: KekKeyring;
  readonly authKey?: Uint8Array;
  readonly keyVersion?: number;
  readonly nonceGuard?: NonceGuard;
  readonly generateNonce?: () => Uint8Array;
}

export interface RotatedDekResult {
  readonly keyId: Id;
  readonly dekVersion: number;
  readonly kekVersion: number;
}

export class VaultError extends DomainError {
  constructor(
    message: string,
    options: { statusCode?: number; code: string; cause?: unknown },
  ) {
    super(message, {
      statusCode: options.statusCode ?? 500,
      code: options.code,
      cause: options.cause,
    });
  }
}

export class AuthFailedError extends VaultError {
  constructor(
    message = "AUTH_FAILED: Envelope authentication failed",
    options: { cause?: unknown } = {},
  ) {
    const normalized = message.includes("AUTH_FAILED")
      ? message
      : `AUTH_FAILED: ${message}`;
    super(normalized, {
      statusCode: 400,
      code: "AUTH_FAILED",
      cause: options.cause,
    });
  }
}

export class NonceReuseError extends VaultError {
  constructor(
    message = "NONCE_REUSE: Nonce reuse detected for encryption key",
    options: { cause?: unknown } = {},
  ) {
    const normalized = message.includes("NONCE_REUSE")
      ? message
      : `NONCE_REUSE: ${message}`;
    super(normalized, {
      statusCode: 500,
      code: "NONCE_REUSE",
      cause: options.cause,
    });
  }
}

let defaultKeyring: KekKeyring | null = null;
let defaultAdminDb: VaultAdminDb | null = null;
let defaultNonceGuard: NonceGuard = createNonceGuard();

export function setDefaultVaultKeyring(keyring: KekKeyring | null): void {
  defaultKeyring = keyring;
}

export function setDefaultVaultAdminDb(db: VaultAdminDb | null): void {
  defaultAdminDb = db;
}

export function resetDefaultNonceGuard(): void {
  defaultNonceGuard = createNonceGuard();
}

export function createNonceGuard(
  maxEntriesPerKey = DEFAULT_MAX_NONCES_PER_KEY,
): NonceGuard {
  if (!Number.isSafeInteger(maxEntriesPerKey) || maxEntriesPerKey < 1) {
    throw new RangeError("maxEntriesPerKey must be a positive safe integer");
  }

  const seenByKey = new Map<string, Set<string>>();

  return {
    claim(keyRef: string, nonce: Uint8Array): void {
      if (!(nonce instanceof Uint8Array) || nonce.byteLength !== NONCE_BYTES) {
        throw new VaultError(
          `Invalid GCM nonce length: expected ${NONCE_BYTES} bytes`,
          { statusCode: 400, code: "INVALID_NONCE" },
        );
      }
      const hex = Buffer.from(
        nonce.buffer,
        nonce.byteOffset,
        nonce.byteLength,
      ).toString("hex");

      let seen = seenByKey.get(keyRef);
      if (!seen) {
        seen = new Set<string>();
        seenByKey.set(keyRef, seen);
      }

      if (seen.has(hex)) {
        throw new NonceReuseError(
          `NONCE_REUSE: Duplicate 96-bit nonce refused for key ${keyRef}`,
        );
      }

      if (seen.size >= maxEntriesPerKey) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) {
          seen.delete(oldest);
        }
      }
      seen.add(hex);
    },
  };
}

function readSecretFile(
  filePath: string | undefined,
  envName: string,
): string | undefined {
  if (filePath === undefined) return undefined;
  const trimmedPath = filePath.trim();
  if (!trimmedPath) {
    throw new Error(`${envName} is set but empty`);
  }
  if (!existsSync(trimmedPath)) {
    throw new Error(`${envName} points to a missing file: ${trimmedPath}`);
  }
  const value = readFileSync(trimmedPath, "utf8").trim();
  if (value.length === 0) {
    throw new Error(
      `${envName} points to an empty secret file: ${trimmedPath}`,
    );
  }
  return value;
}

function parseKeyMaterial(
  value: Uint8Array | string,
  label: string,
): Uint8Array {
  if (value instanceof Uint8Array) {
    if (value.byteLength !== KEY_BYTES) {
      throw new RangeError(
        `${label} must be exactly ${KEY_BYTES} bytes (256 bits), got ${value.byteLength}`,
      );
    }
    return new Uint8Array(value);
  }

  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a Uint8Array or encoded string`);
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new RangeError(`${label} must not be empty`);
  }

  let decoded: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    decoded = Buffer.from(trimmed, "hex");
  } else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    if (normalized.length % 4 === 1) {
      throw new RangeError(`${label} has invalid base64 length`);
    }
    decoded = Buffer.from(normalized, "base64");
  } else {
    throw new RangeError(
      `${label} must be a 64-character hex string or base64-encoded 32-byte key`,
    );
  }

  if (decoded.byteLength !== KEY_BYTES) {
    decoded.fill(0);
    throw new RangeError(
      `${label} must decode to exactly ${KEY_BYTES} bytes (256 bits), got ${decoded.byteLength}`,
    );
  }

  const copy = new Uint8Array(decoded);
  decoded.fill(0);
  return copy;
}

function parsePositiveVersion(value: unknown, label: string): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number.parseInt(value.trim(), 10)
        : Number.NaN;
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new RangeError(`${label} must be a positive integer >= 1`);
  }
  return num;
}

export function createKeyring(input: KeyringInput): KekKeyring {
  const activeVersion = parsePositiveVersion(
    input.activeVersion,
    "activeVersion",
  );
  const keys = new Map<number, Uint8Array>();

  const entries: Iterable<[number | string, Uint8Array | string]> =
    input.keys instanceof Map ? input.keys.entries() : Object.entries(input.keys);

  for (const [rawVer, rawKey] of entries) {
    const ver = parsePositiveVersion(rawVer, `KEK version "${String(rawVer)}"`);
    keys.set(ver, parseKeyMaterial(rawKey, `KEK v${ver}`));
  }

  if (!keys.has(activeVersion)) {
    throw new RangeError(
      `KEK keyring is missing activeVersion ${activeVersion}`,
    );
  }

  const authKey =
    input.authKey !== undefined
      ? parseKeyMaterial(input.authKey, "authKey")
      : undefined;

  return {
    activeVersion,
    keys,
    authKey,
  };
}

export function loadKeyringFromEnv(): KekKeyring {
  const rawKekJson =
    process.env.TRESORIUM_KEK_JSON?.trim() ||
    readSecretFile(process.env.TRESORIUM_KEK_FILE, "TRESORIUM_KEK_FILE");

  if (!rawKekJson) {
    throw new Error(
      "Vault KEK keyring not configured: set TRESORIUM_KEK_JSON, TRESORIUM_KEK_FILE, setDefaultVaultKeyring(), or pass options.keyring",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawKekJson);
  } catch {
    throw new Error("Failed to parse vault KEK keyring JSON");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("Vault KEK keyring JSON must be an object");
  }

  const record = parsed as {
    activeVersion?: unknown;
    keys?: unknown;
    authKey?: unknown;
  };
  if (
    !record.keys ||
    typeof record.keys !== "object" ||
    Array.isArray(record.keys)
  ) {
    throw new Error("Vault KEK keyring JSON must contain a 'keys' map object");
  }

  const envAuthKey =
    process.env.TRESORIUM_AUTH_KEY?.trim() ||
    readSecretFile(
      process.env.TRESORIUM_AUTH_KEY_FILE,
      "TRESORIUM_AUTH_KEY_FILE",
    );

  const authKeyInput =
    envAuthKey ??
    (typeof record.authKey === "string" ? record.authKey : undefined);

  return createKeyring({
    activeVersion: parsePositiveVersion(
      record.activeVersion,
      "KEK activeVersion",
    ),
    keys: record.keys as Record<string, string>,
    authKey: authKeyInput,
  });
}

function resolveKeyring(override?: KekKeyring): KekKeyring {
  return override ?? defaultKeyring ?? loadKeyringFromEnv();
}

export function encodeCanonicalAad(parts: readonly (string | number)[]): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const encoded = Buffer.from(String(part), "utf8");
    const lenPrefix = Buffer.allocUnsafe(4);
    lenPrefix.writeUInt32BE(encoded.byteLength, 0);
    chunks.push(lenPrefix, encoded);
  }
  return Buffer.concat(chunks);
}

export function deriveDomainKey(
  rootKey: Uint8Array,
  domain: KeyDomain,
  version: number,
): Buffer {
  if (!(rootKey instanceof Uint8Array) || rootKey.byteLength !== KEY_BYTES) {
    throw new RangeError(`rootKey must be exactly ${KEY_BYTES} bytes`);
  }
  const safeVersion = parsePositiveVersion(version, "domain key version");
  const info = encodeCanonicalAad([
    ENVELOPE_FORMAT_VERSION,
    "domain_key",
    domain,
    safeVersion,
  ]);
  return Buffer.from(
    crypto.hkdfSync("sha256", rootKey, HKDF_SALT, info, KEY_BYTES),
  );
}

function buildRecordAad(
  s: Scope,
  recordId: Id,
  keyId: Id,
  dekVersion: number,
): Buffer {
  return encodeCanonicalAad([
    ENVELOPE_FORMAT_VERSION,
    "record_payload",
    s.workspace_id,
    s.scope_id,
    s.owner_user_id,
    s.visibility,
    recordId,
    keyId,
    dekVersion,
  ]);
}

function buildDekWrapAad(
  s: Scope,
  keyId: Id,
  dekVersion: number,
  kekVersion: number,
): Buffer {
  return encodeCanonicalAad([
    ENVELOPE_FORMAT_VERSION,
    "dek_wrap",
    s.workspace_id,
    s.scope_id,
    s.owner_user_id,
    s.visibility,
    keyId,
    dekVersion,
    kekVersion,
  ]);
}

function buildAuthSecretAad(
  purpose: string,
  secretId: Id,
  keyId: Id,
  version: number,
): Buffer {
  return encodeCanonicalAad([
    ENVELOPE_FORMAT_VERSION,
    "auth_bootstrap",
    purpose,
    secretId,
    keyId,
    version,
  ]);
}

function aesGcmEncrypt(
  key: Buffer,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Buffer,
): { ciphertext: Uint8Array; tag: Uint8Array } {
  if (key.byteLength !== KEY_BYTES) {
    throw new VaultError(
      `Invalid AES-256-GCM key length: expected ${KEY_BYTES} bytes, got ${key.byteLength}`,
      { statusCode: 500, code: "INVALID_KEY_LENGTH" },
    );
  }
  if (nonce.byteLength !== NONCE_BYTES) {
    throw new VaultError(
      `Invalid AES-256-GCM nonce length: expected ${NONCE_BYTES} bytes, got ${nonce.byteLength}`,
      { statusCode: 500, code: "INVALID_NONCE_LENGTH" },
    );
  }
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: new Uint8Array(encrypted),
    tag: new Uint8Array(tag),
  };
}

function aesGcmDecrypt(
  key: Buffer,
  nonce: Uint8Array,
  tag: Uint8Array,
  ciphertext: Uint8Array,
  aad: Buffer,
): Uint8Array {
  if (nonce.byteLength !== NONCE_BYTES || tag.byteLength !== TAG_BYTES) {
    throw new AuthFailedError("AUTH_FAILED: Malformed nonce or tag length");
  }
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return new Uint8Array(decrypted);
  } catch (err) {
    throw new AuthFailedError("AUTH_FAILED: Envelope authentication failed", {
      cause: err,
    });
  }
}

function wrapDek(params: {
  dek: Buffer;
  keyring: KekKeyring;
  kekVersion: number;
  scope: Scope;
  keyId: Id;
  dekVersion: number;
  nonceGuard: NonceGuard;
  generateNonce: () => Uint8Array;
}): { wrappedDek: Buffer; wrapNonce: Buffer; wrapTag: Buffer } {
  const rootKek = params.keyring.keys.get(params.kekVersion);
  if (!rootKek) {
    throw new VaultError(
      `KEK version ${params.kekVersion} is not loaded in keyring`,
      { code: "MISSING_KEK_VERSION" },
    );
  }

  const wrapNonce = new Uint8Array(params.generateNonce());
  params.nonceGuard.claim(`kek:${params.kekVersion}`, wrapNonce);

  const wrapKey = deriveDomainKey(rootKek, "dek_wrap", params.kekVersion);
  try {
    const aad = buildDekWrapAad(
      params.scope,
      params.keyId,
      params.dekVersion,
      params.kekVersion,
    );
    const { ciphertext, tag } = aesGcmEncrypt(
      wrapKey,
      wrapNonce,
      params.dek,
      aad,
    );
    return {
      wrappedDek: Buffer.from(ciphertext),
      wrapNonce: Buffer.from(wrapNonce),
      wrapTag: Buffer.from(tag),
    };
  } finally {
    wrapKey.fill(0);
  }
}

function unwrapDek(params: {
  wrappedDek: Uint8Array;
  wrapNonce: Uint8Array;
  wrapTag: Uint8Array;
  keyring: KekKeyring;
  kekVersion: number;
  scope: Scope;
  keyId: Id;
  dekVersion: number;
}): Buffer {
  const rootKek = params.keyring.keys.get(params.kekVersion);
  if (!rootKek) {
    throw new VaultError(
      `Historical KEK version ${params.kekVersion} is not loaded in keyring`,
      { statusCode: 500, code: "MISSING_KEK_VERSION" },
    );
  }

  const wrapKey = deriveDomainKey(rootKek, "dek_wrap", params.kekVersion);
  try {
    const aad = buildDekWrapAad(
      params.scope,
      params.keyId,
      params.dekVersion,
      params.kekVersion,
    );
    const dekBytes = aesGcmDecrypt(
      wrapKey,
      params.wrapNonce,
      params.wrapTag,
      params.wrappedDek,
      aad,
    );
    if (dekBytes.byteLength !== KEY_BYTES) {
      dekBytes.fill(0);
      throw new AuthFailedError("AUTH_FAILED: Unwrapped DEK length mismatch");
    }
    const dekBuffer = Buffer.from(dekBytes);
    dekBytes.fill(0);
    return dekBuffer;
  } finally {
    wrapKey.fill(0);
  }
}

interface KeyVersionDbRow {
  id: string;
  workspace_id: string;
  scope_id: string;
  owner_user_id: string;
  visibility: string;
  dek_version: number;
  kek_version: number;
  wrapped_dek: Buffer;
  wrap_nonce: Buffer;
  wrap_tag: Buffer;
  revision: string;
}

function rowToScope(row: KeyVersionDbRow): Scope {
  if (!isVisibility(row.visibility)) {
    throw new AuthFailedError("AUTH_FAILED: Corrupted key scope visibility");
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.scope_id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

function assertValidRecordId(id: Id): void {
  if (typeof id !== "string" || id.length === 0) {
    throw new RangeError("Record id must be a non-empty string");
  }
}

async function verifyScopeOrThrowForbidden(tx: Tx, s: Scope): Promise<void> {
  try {
    await assertScope(tx, s);
  } catch (err) {
    if (err instanceof ForbiddenError) {
      if (err.message.includes("FORBIDDEN")) {
        throw err;
      }
      throw new ForbiddenError(`FORBIDDEN: ${err.message}`, {
        code: err.code,
        cause: err,
      });
    }
    throw err;
  }
}

async function assertWriteAccessOrThrowForbidden(
  tx: Tx,
  s: Scope,
): Promise<void> {
  const res = await tx.client.query<{ allowed: boolean | null }>(
    "SELECT app_rls.can_write_row($1::uuid, $2::uuid, $3::text) AS allowed",
    [s.workspace_id, s.owner_user_id, s.visibility],
  );
  if (res.rows[0]?.allowed !== true) {
    throw new ForbiddenError(
      "FORBIDDEN: Write access to scope is denied for current role",
      { code: "FORBIDDEN_SCOPE_WRITE" },
    );
  }
}

function isPgWrapNonceConflict(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const pgErr = err as { code?: unknown; constraint?: unknown };
  return (
    pgErr.code === "23505" &&
    pgErr.constraint === "key_versions_kek_version_wrap_nonce_unique"
  );
}

async function selectActiveDekRow(
  tx: Tx,
  s: Scope,
): Promise<KeyVersionDbRow | undefined> {
  const res = await tx.client.query<KeyVersionDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, revision
     FROM public.key_versions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND status = 'active'
     LIMIT 1`,
    [s.workspace_id, s.scope_id],
  );
  return res.rows[0];
}

async function insertScopeDek(params: {
  tx: Tx;
  scope: Scope;
  dekVersion: number;
  keyring: KekKeyring;
  nonceGuard: NonceGuard;
}): Promise<{ row: KeyVersionDbRow; dek: Buffer }> {
  const keyId = crypto.randomUUID();
  const dek = crypto.randomBytes(KEY_BYTES);

  try {
    const wrapped = wrapDek({
      dek,
      keyring: params.keyring,
      kekVersion: params.keyring.activeVersion,
      scope: params.scope,
      keyId,
      dekVersion: params.dekVersion,
      nonceGuard: params.nonceGuard,
      generateNonce: () => crypto.randomBytes(NONCE_BYTES),
    });

    const inserted = await params.tx.client.query<KeyVersionDbRow>(
      `INSERT INTO public.key_versions (
         id, workspace_id, scope_id, owner_user_id, visibility,
         dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, status
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
         $6::integer, $7::integer, $8::bytea, $9::bytea, $10::bytea, 'active'
       )
       RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                 dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, revision`,
      [
        keyId,
        params.scope.workspace_id,
        params.scope.scope_id,
        params.scope.owner_user_id,
        params.scope.visibility,
        params.dekVersion,
        params.keyring.activeVersion,
        wrapped.wrappedDek,
        wrapped.wrapNonce,
        wrapped.wrapTag,
      ],
    );

    const row = inserted.rows[0];
    if (!row) {
      throw new VaultError("Failed to persist new scope DEK", {
        code: "DEK_PROVISION_FAILED",
      });
    }
    return { row, dek };
  } catch (err) {
    dek.fill(0);
    if (isPgWrapNonceConflict(err)) {
      throw new NonceReuseError(
        "NONCE_REUSE: Duplicate KEK wrap nonce rejected by database",
        { cause: err },
      );
    }
    throw err;
  }
}

async function loadOrProvisionActiveScopeDek(params: {
  tx: Tx;
  scope: Scope;
  keyring: KekKeyring;
  nonceGuard: NonceGuard;
}): Promise<{ row: KeyVersionDbRow; dek: Buffer }> {
  let activeRow = await selectActiveDekRow(params.tx, params.scope);
  if (!activeRow) {
    // Cold path: serialize first-DEK provisioning per (workspace_id, scope_id)
    await params.tx.client.query(
      "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('tresorium:dek:' || $1::text || ':' || $2::text, 0))",
      [params.scope.workspace_id, params.scope.scope_id],
    );

    activeRow = await selectActiveDekRow(params.tx, params.scope);
    if (!activeRow) {
      const maxRes = await params.tx.client.query<{ max_ver: number }>(
        `SELECT COALESCE(MAX(dek_version), 0) AS max_ver
         FROM public.key_versions
         WHERE workspace_id = $1::uuid AND scope_id = $2::uuid`,
        [params.scope.workspace_id, params.scope.scope_id],
      );
      const nextDekVersion = Number(maxRes.rows[0]?.max_ver ?? 0) + 1;
      return await insertScopeDek({
        tx: params.tx,
        scope: params.scope,
        dekVersion: nextDekVersion,
        keyring: params.keyring,
        nonceGuard: params.nonceGuard,
      });
    }
  }

  const dek = unwrapDek({
    wrappedDek: activeRow.wrapped_dek,
    wrapNonce: activeRow.wrap_nonce,
    wrapTag: activeRow.wrap_tag,
    keyring: params.keyring,
    kekVersion: Number(activeRow.kek_version),
    scope: params.scope,
    keyId: activeRow.id,
    dekVersion: Number(activeRow.dek_version),
  });
  return { row: activeRow, dek };
}

export interface WrappedScopeKeyResult {
  readonly keyId: Id;
  readonly keyVersion: number;
  readonly wrappedKey: Buffer;
  readonly wrapNonce: Buffer;
  readonly wrapTag: Buffer;
}

/**
 * Wraps a 32-byte per-file data key (`fileKey`) under the target scope's active
 * DEK from `public.key_versions` using AES-256-GCM and a caller-supplied
 * record-bound AAD. Provisions the scope DEK lazily if none exists yet.
 */
export async function wrapKeyWithScopeDek(
  tx: Tx,
  s: Scope,
  keyMaterial: Uint8Array,
  buildAad: (keyVersion: number) => Buffer,
  options: SealOptions = {},
): Promise<WrappedScopeKeyResult> {
  if (!(keyMaterial instanceof Uint8Array) || keyMaterial.byteLength !== KEY_BYTES) {
    throw new RangeError(
      `keyMaterial must be a ${KEY_BYTES}-byte Uint8Array`,
    );
  }

  await verifyScopeOrThrowForbidden(tx, s);
  await assertWriteAccessOrThrowForbidden(tx, s);

  const keyring = resolveKeyring(options.keyring);
  const nonceGuard = options.nonceGuard ?? defaultNonceGuard;
  const generateNonce =
    options.generateNonce ?? (() => crypto.randomBytes(NONCE_BYTES));

  const { row: activeRow, dek } = await loadOrProvisionActiveScopeDek({
    tx,
    scope: s,
    keyring,
    nonceGuard,
  });

  try {
    const dekVersion = Number(activeRow.dek_version);
    const wrapNonce = new Uint8Array(generateNonce());
    nonceGuard.claim(`dek:${activeRow.id}`, wrapNonce);

    const aad = buildAad(dekVersion);
    const { ciphertext, tag } = aesGcmEncrypt(dek, wrapNonce, keyMaterial, aad);

    return {
      keyId: activeRow.id,
      keyVersion: dekVersion,
      wrappedKey: Buffer.from(ciphertext),
      wrapNonce: Buffer.from(wrapNonce),
      wrapTag: Buffer.from(tag),
    };
  } finally {
    dek.fill(0);
  }
}

/**
 * Unwraps a 32-byte per-file data key (`fileKey`) using the scope's historical
 * or active DEK version (`dek_version`) from `public.key_versions` and verifies
 * the exact record-bound wrap AAD. Works transparently across DEK and KEK rotations.
 */
export async function unwrapKeyWithScopeDek(
  tx: Tx,
  s: Scope,
  params: {
    readonly keyVersion: number;
    readonly wrappedKey: Uint8Array;
    readonly wrapNonce: Uint8Array;
    readonly wrapTag: Uint8Array;
    readonly aad: Buffer;
  },
  options: OpenOptions = {},
): Promise<Buffer> {
  await verifyScopeOrThrowForbidden(tx, s);

  if (
    !Number.isSafeInteger(params.keyVersion) ||
    params.keyVersion < 1 ||
    !(params.wrappedKey instanceof Uint8Array) ||
    params.wrappedKey.byteLength !== KEY_BYTES ||
    !(params.wrapNonce instanceof Uint8Array) ||
    params.wrapNonce.byteLength !== NONCE_BYTES ||
    !(params.wrapTag instanceof Uint8Array) ||
    params.wrapTag.byteLength !== TAG_BYTES
  ) {
    throw new AuthFailedError("AUTH_FAILED: Malformed wrapped file key envelope");
  }

  const keyring = resolveKeyring(options.keyring);

  const res = await tx.client.query<KeyVersionDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, revision
     FROM public.key_versions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND dek_version = $3::integer
     LIMIT 1`,
    [s.workspace_id, s.scope_id, params.keyVersion],
  );

  const row = res.rows[0];
  if (
    !row ||
    row.owner_user_id !== s.owner_user_id ||
    row.visibility !== s.visibility
  ) {
    throw new AuthFailedError(
      "AUTH_FAILED: Scope DEK version not found for document",
    );
  }

  const dek = unwrapDek({
    wrappedDek: row.wrapped_dek,
    wrapNonce: row.wrap_nonce,
    wrapTag: row.wrap_tag,
    keyring,
    kekVersion: Number(row.kek_version),
    scope: s,
    keyId: row.id,
    dekVersion: Number(row.dek_version),
  });

  try {
    const rawKey = aesGcmDecrypt(
      dek,
      params.wrapNonce,
      params.wrapTag,
      params.wrappedKey,
      params.aad,
    );
    if (rawKey.byteLength !== KEY_BYTES) {
      rawKey.fill(0);
      throw new AuthFailedError("AUTH_FAILED: Unwrapped file key length mismatch");
    }
    const result = Buffer.from(rawKey);
    rawKey.fill(0);
    return result;
  } finally {
    dek.fill(0);
  }
}

export async function ensureActiveScopeDek(
  tx: Tx,
  s: Scope,
  options: SealOptions = {},
): Promise<{ readonly keyId: Id; readonly dekVersion: number }> {
  await verifyScopeOrThrowForbidden(tx, s);
  await assertWriteAccessOrThrowForbidden(tx, s);

  const keyring = resolveKeyring(options.keyring);
  const nonceGuard = options.nonceGuard ?? defaultNonceGuard;
  const { row, dek } = await loadOrProvisionActiveScopeDek({
    tx,
    scope: s,
    keyring,
    nonceGuard,
  });
  try {
    return {
      keyId: row.id,
      dekVersion: Number(row.dek_version),
    };
  } finally {
    dek.fill(0);
  }
}

export async function seal(
  tx: Tx,
  s: Scope,
  id: Id,
  bytes: Uint8Array,
  options: SealOptions = {},
): Promise<Envelope> {
  assertValidRecordId(id);
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("bytes must be a Uint8Array");
  }

  await verifyScopeOrThrowForbidden(tx, s);
  await assertWriteAccessOrThrowForbidden(tx, s);

  const keyring = resolveKeyring(options.keyring);
  const nonceGuard = options.nonceGuard ?? defaultNonceGuard;
  const generateNonce =
    options.generateNonce ?? (() => crypto.randomBytes(NONCE_BYTES));

  const { row: activeRow, dek } = await loadOrProvisionActiveScopeDek({
    tx,
    scope: s,
    keyring,
    nonceGuard,
  });

  try {
    const dekVersion = Number(activeRow.dek_version);
    const nonce = new Uint8Array(generateNonce());
    nonceGuard.claim(`dek:${activeRow.id}`, nonce);

    const aad = buildRecordAad(s, id, activeRow.id, dekVersion);
    const { ciphertext, tag } = aesGcmEncrypt(dek, nonce, bytes, aad);

    return {
      keyId: activeRow.id,
      version: dekVersion,
      nonce,
      tag,
      ciphertext,
    };
  } finally {
    dek.fill(0);
  }
}

export async function open(
  tx: Tx,
  s: Scope,
  id: Id,
  e: Envelope,
  options: OpenOptions = {},
): Promise<Uint8Array> {
  // Scope authorization MUST run before validating record ID, touching key material, or inspecting envelope fields
  await verifyScopeOrThrowForbidden(tx, s);

  assertValidRecordId(id);

  if (
    !e ||
    typeof e !== "object" ||
    !isUuid(e.keyId) ||
    !Number.isSafeInteger(e.version) ||
    e.version < 1 ||
    !(e.nonce instanceof Uint8Array) ||
    e.nonce.byteLength !== NONCE_BYTES ||
    !(e.tag instanceof Uint8Array) ||
    e.tag.byteLength !== TAG_BYTES ||
    !(e.ciphertext instanceof Uint8Array)
  ) {
    throw new AuthFailedError("AUTH_FAILED: Malformed envelope");
  }

  const keyring = resolveKeyring(options.keyring);

  const res = await tx.client.query<KeyVersionDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, revision
     FROM public.key_versions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
       AND dek_version = $4::integer
     LIMIT 1`,
    [s.workspace_id, s.scope_id, e.keyId, e.version],
  );

  const row = res.rows[0];
  if (
    !row ||
    row.owner_user_id !== s.owner_user_id ||
    row.visibility !== s.visibility
  ) {
    throw new AuthFailedError(
      "AUTH_FAILED: Key version not found for target scope",
    );
  }

  const dek = unwrapDek({
    wrappedDek: row.wrapped_dek,
    wrapNonce: row.wrap_nonce,
    wrapTag: row.wrap_tag,
    keyring,
    kekVersion: Number(row.kek_version),
    scope: s,
    keyId: row.id,
    dekVersion: Number(row.dek_version),
  });

  try {
    const aad = buildRecordAad(s, id, e.keyId, e.version);
    return aesGcmDecrypt(dek, e.nonce, e.tag, e.ciphertext, aad);
  } finally {
    dek.fill(0);
  }
}

export async function rotateScopeDek(
  tx: Tx,
  s: Scope,
  options: SealOptions = {},
): Promise<RotatedDekResult> {
  await verifyScopeOrThrowForbidden(tx, s);
  await assertWriteAccessOrThrowForbidden(tx, s);

  const keyring = resolveKeyring(options.keyring);
  const nonceGuard = options.nonceGuard ?? defaultNonceGuard;

  await tx.client.query(
    "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('tresorium:dek:' || $1::text || ':' || $2::text, 0))",
    [s.workspace_id, s.scope_id],
  );

  const maxRes = await tx.client.query<{ max_ver: number }>(
    `SELECT COALESCE(MAX(dek_version), 0) AS max_ver
     FROM public.key_versions
     WHERE workspace_id = $1::uuid AND scope_id = $2::uuid`,
    [s.workspace_id, s.scope_id],
  );
  const nextDekVersion = Number(maxRes.rows[0]?.max_ver ?? 0) + 1;

  await tx.client.query(
    `UPDATE public.key_versions
     SET status = 'retired',
         rotated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND status = 'active'`,
    [s.workspace_id, s.scope_id],
  );

  const created = await insertScopeDek({
    tx,
    scope: s,
    dekVersion: nextDekVersion,
    keyring,
    nonceGuard,
  });
  try {
    return {
      keyId: created.row.id,
      dekVersion: Number(created.row.dek_version),
      kekVersion: Number(created.row.kek_version),
    };
  } finally {
    created.dek.fill(0);
  }
}

function resolveAdminClientConfig(
  connectionString?: string,
): pg.ClientConfig {
  if (connectionString !== undefined) {
    const trimmed = connectionString.trim();
    if (!trimmed) {
      throw new Error("Vault admin connectionString is empty");
    }
    return {
      connectionString: trimmed,
      connectionTimeoutMillis: 10_000,
      application_name: "tresorium_key_rewrap",
    };
  }

  const keyAdminUrl =
    process.env.KEY_ADMIN_DATABASE_URL?.trim() ||
    readSecretFile(
      process.env.KEY_ADMIN_DATABASE_URL_FILE,
      "KEY_ADMIN_DATABASE_URL_FILE",
    );
  if (keyAdminUrl) {
    return {
      connectionString: keyAdminUrl,
      connectionTimeoutMillis: 10_000,
      application_name: "tresorium_key_rewrap",
    };
  }

  const migrationUrl =
    process.env.MIGRATION_DATABASE_URL?.trim() ||
    readSecretFile(
      process.env.MIGRATION_DATABASE_URL_FILE,
      "MIGRATION_DATABASE_URL_FILE",
    );
  if (migrationUrl) {
    return {
      connectionString: migrationUrl,
      connectionTimeoutMillis: 10_000,
      application_name: "tresorium_key_rewrap",
    };
  }

  const databaseUrl =
    process.env.DATABASE_URL?.trim() ||
    readSecretFile(process.env.DATABASE_URL_FILE, "DATABASE_URL_FILE");
  if (databaseUrl) {
    return {
      connectionString: databaseUrl,
      connectionTimeoutMillis: 10_000,
      application_name: "tresorium_key_rewrap",
    };
  }

  const passwordFromFile =
    process.env.POSTGRES_PASSWORD_FILE !== undefined
      ? readSecretFile(
          process.env.POSTGRES_PASSWORD_FILE,
          "POSTGRES_PASSWORD_FILE",
        )
      : readSecretFile(process.env.PGPASSWORD_FILE, "PGPASSWORD_FILE");

  const host = process.env.PGHOST?.trim();
  if (host) {
    const port = Number.parseInt(process.env.PGPORT ?? "5432", 10);
    const user = process.env.PGUSER?.trim() || "tresorium";
    const database = process.env.PGDATABASE?.trim() || "tresorium";
    const password = process.env.PGPASSWORD?.trim() || passwordFromFile;

    return {
      host,
      port: Number.isFinite(port) ? port : 5432,
      user,
      database,
      password,
      connectionTimeoutMillis: 10_000,
      application_name: "tresorium_key_rewrap",
    };
  }

  throw new Error(
    "Database configuration missing for vault rewrap: set KEY_ADMIN_DATABASE_URL, MIGRATION_DATABASE_URL, DATABASE_URL, PGHOST, or pass options.db",
  );
}

interface PreparedRewrapRow {
  readonly id: Id;
  readonly oldKekVersion: number;
  readonly oldRevision: string;
  readonly wrappedDek: Buffer;
  readonly wrapNonce: Buffer;
  readonly wrapTag: Buffer;
}

function prepareRewrapRow(
  row: KeyVersionDbRow,
  targetVersion: number,
  keyring: KekKeyring,
  nonceGuard: NonceGuard,
  generateNonce: () => Uint8Array,
): PreparedRewrapRow {
  const scope = rowToScope(row);
  const oldKekVersion = Number(row.kek_version);
  const dekVersion = Number(row.dek_version);

  const dek = unwrapDek({
    wrappedDek: row.wrapped_dek,
    wrapNonce: row.wrap_nonce,
    wrapTag: row.wrap_tag,
    keyring,
    kekVersion: oldKekVersion,
    scope,
    keyId: row.id,
    dekVersion,
  });

  try {
    const rewrapped = wrapDek({
      dek,
      keyring,
      kekVersion: targetVersion,
      scope,
      keyId: row.id,
      dekVersion,
      nonceGuard,
      generateNonce,
    });
    return {
      id: row.id,
      oldKekVersion,
      oldRevision: row.revision,
      wrappedDek: rewrapped.wrappedDek,
      wrapNonce: rewrapped.wrapNonce,
      wrapTag: rewrapped.wrapTag,
    };
  } finally {
    dek.fill(0);
  }
}

async function applyPreparedBatch(
  client: Pick<pg.Client, "query">,
  targetVersion: number,
  prepared: readonly PreparedRewrapRow[],
  onClientPoisoned: () => void,
): Promise<{
  updatedIds: Id[];
  conflictedIds: Id[];
}> {
  const updatedIds: Id[] = [];
  const conflictedIds: Id[] = [];
  let inTransaction = false;

  try {
    await client.query("BEGIN");
    inTransaction = true;

    for (const item of prepared) {
      const updateRes = await client.query(
        `UPDATE public.key_versions
         SET kek_version = $1::integer,
             wrapped_dek = $2::bytea,
             wrap_nonce = $3::bytea,
             wrap_tag = $4::bytea,
             rotated_at = now(),
             revision = revision + 1
         WHERE id = $5::uuid
           AND kek_version = $6::integer
           AND kek_version < $1::integer
           AND revision = $7::bigint`,
        [
          targetVersion,
          item.wrappedDek,
          item.wrapNonce,
          item.wrapTag,
          item.id,
          item.oldKekVersion,
          item.oldRevision,
        ],
      );
      if ((updateRes.rowCount ?? 0) === 1) {
        updatedIds.push(item.id);
      } else {
        conflictedIds.push(item.id);
      }
    }

    const commitResult = (await client.query("COMMIT")) as
      | { command?: string }
      | undefined;
    inTransaction = false;
    if (commitResult?.command === "ROLLBACK") {
      throw new VaultError(
        "Rewrap batch transaction was aborted and rolled back instead of committing",
        { code: "REWRAP_TX_ABORTED" },
      );
    }

    return { updatedIds, conflictedIds };
  } catch (err) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
        inTransaction = false;
      } catch {
        onClientPoisoned();
      }
    } else if (!(err instanceof VaultError && err.code === "REWRAP_TX_ABORTED")) {
      // Failure happened during BEGIN (unknown connection state) -> evict client
      onClientPoisoned();
    }
    if (isPgWrapNonceConflict(err)) {
      throw new NonceReuseError(
        "NONCE_REUSE: Duplicate KEK wrap nonce rejected during rewrap",
        { cause: err },
      );
    }
    throw err;
  }
}

export async function rewrap(
  version: number,
  options: RewrapOptions = {},
): Promise<number> {
  const targetVersion = parsePositiveVersion(version, "target KEK version");
  const batchSize = options.batchSize ?? DEFAULT_REWRAP_BATCH_SIZE;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new RangeError("batchSize must be a positive integer >= 1");
  }

  const keyring = resolveKeyring(options.keyring);
  if (!keyring.keys.has(targetVersion)) {
    throw new VaultError(
      `Target KEK version ${targetVersion} is not loaded in keyring`,
      { code: "MISSING_KEK_VERSION" },
    );
  }

  const nonceGuard = options.nonceGuard ?? defaultNonceGuard;
  const generateNonce =
    options.generateNonce ?? (() => crypto.randomBytes(NONCE_BYTES));

  const poolToUse = options.db ?? defaultAdminDb;
  let borrowedClient: VaultAdminClient | null = null;
  let ownedClient: pg.Client | null = null;
  let clientError: Error | null = null;
  let destroyBorrowedClient = false;
  const markClientPoisoned = () => {
    destroyBorrowedClient = true;
  };

  if (poolToUse) {
    borrowedClient = await poolToUse.connect();
  } else {
    const clientConfig = resolveAdminClientConfig(options.connectionString);
    ownedClient = new Client(clientConfig);
    ownedClient.on("error", (err) => {
      clientError ??= err instanceof Error ? err : new Error(String(err));
    });
    await ownedClient.connect();
  }

  const client: Pick<pg.Client, "query"> = borrowedClient ?? ownedClient!;

  try {
    // Fail closed if connected under an RLS-restricted role (FORCE RLS would otherwise silently yield 0 rows)
    const privilegeRes = await client.query<{
      can_bypass_rls: boolean | null;
    }>(
      "SELECT rolsuper OR rolbypassrls AS can_bypass_rls FROM pg_catalog.pg_roles WHERE rolname = current_user",
    );
    if (privilegeRes.rows[0]?.can_bypass_rls !== true) {
      throw new VaultError(
        "RLS_BYPASS_REQUIRED: Key rewrap requires a PostgreSQL role with SUPERUSER or BYPASSRLS privileges",
        { statusCode: 403, code: "RLS_BYPASS_REQUIRED" },
      );
    }

    let totalRewrapped = 0;
    let batchNumber = 0;
    let afterKekVersion = 0;
    let afterId = NIL_UUID;
    let pass = 1;

    while (pass <= MAX_REWRAP_PASSES) {
      if (options.signal?.aborted) {
        throw new VaultError("Key rewrap aborted", {
          code: "REWRAP_ABORTED",
          cause: options.signal.reason,
        });
      }

      const batchRes = await client.query<KeyVersionDbRow>(
        `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, revision
         FROM public.key_versions
         WHERE kek_version < $1::integer
           AND (kek_version, id) > ($2::integer, $3::uuid)
         ORDER BY kek_version ASC, id ASC
         LIMIT $4::integer`,
        [targetVersion, afterKekVersion, afterId, batchSize],
      );

      if (batchRes.rows.length === 0) {
        const stragglerRes = await client.query<{ id: string }>(
          `SELECT id
           FROM public.key_versions
           WHERE kek_version < $1::integer
           ORDER BY kek_version ASC, id ASC
           LIMIT 1`,
          [targetVersion],
        );
        if (stragglerRes.rows.length === 0) {
          break;
        }
        afterKekVersion = 0;
        afterId = NIL_UUID;
        pass += 1;
        continue;
      }

      const prepared = batchRes.rows.map((row) =>
        prepareRewrapRow(
          row,
          targetVersion,
          keyring,
          nonceGuard,
          generateNonce,
        ),
      );

      const applied = await applyPreparedBatch(
        client,
        targetVersion,
        prepared,
        markClientPoisoned,
      );
      const batchUpdatedIds = applied.updatedIds;
      const conflictedIds = applied.conflictedIds;

      // Retry any rows that experienced concurrent revision updates (e.g., concurrent DEK retirement)
      for (const conflictedId of conflictedIds) {
        for (let attempt = 1; attempt <= MAX_OPTIMISTIC_RETRIES; attempt++) {
          const freshRes = await client.query<KeyVersionDbRow>(
            `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                    dek_version, kek_version, wrapped_dek, wrap_nonce, wrap_tag, revision
             FROM public.key_versions
             WHERE id = $1::uuid
             LIMIT 1`,
            [conflictedId],
          );
          const freshRow = freshRes.rows[0];
          if (!freshRow || Number(freshRow.kek_version) >= targetVersion) {
            break;
          }
          const retryPrepared = prepareRewrapRow(
            freshRow,
            targetVersion,
            keyring,
            nonceGuard,
            generateNonce,
          );
          const retryApplied = await applyPreparedBatch(
            client,
            targetVersion,
            [retryPrepared],
            markClientPoisoned,
          );
          if (retryApplied.updatedIds.length === 1) {
            batchUpdatedIds.push(conflictedId);
            break;
          }
        }
      }

      totalRewrapped += batchUpdatedIds.length;
      batchNumber += 1;
      const lastRow = batchRes.rows[batchRes.rows.length - 1]!;
      afterKekVersion = Number(lastRow.kek_version);
      afterId = lastRow.id;

      if (options.onBatch) {
        await options.onBatch({
          batchNumber,
          processedIds: batchUpdatedIds,
          rewrappedCount: totalRewrapped,
        });
      }
    }

    if (pass > MAX_REWRAP_PASSES) {
      throw new VaultError(
        `Key rewrap to version ${targetVersion} exceeded ${MAX_REWRAP_PASSES} passes with unrotated keys remaining`,
        { code: "REWRAP_INCOMPLETE" },
      );
    }

    if (clientError) {
      throw clientError;
    }

    return totalRewrapped;
  } finally {
    if (borrowedClient) {
      borrowedClient.release(destroyBorrowedClient);
    }
    if (ownedClient) {
      await ownedClient.end().catch(() => undefined);
    }
  }
}

function readEnvAuthKeyMaterial(): Uint8Array | undefined {
  const envAuthKey =
    process.env.TRESORIUM_AUTH_KEY?.trim() ||
    readSecretFile(
      process.env.TRESORIUM_AUTH_KEY_FILE,
      "TRESORIUM_AUTH_KEY_FILE",
    );
  return envAuthKey !== undefined
    ? parseKeyMaterial(envAuthKey, "TRESORIUM_AUTH_KEY")
    : undefined;
}

function resolveAuthDomainKey(
  version: number,
  options: AuthSecretOptions,
): Buffer {
  if (options.authKey) {
    return deriveDomainKey(options.authKey, "auth_bootstrap", version);
  }

  const explicitOrDefaultKeyring = options.keyring ?? defaultKeyring;
  if (explicitOrDefaultKeyring) {
    if (explicitOrDefaultKeyring.authKey) {
      return deriveDomainKey(
        explicitOrDefaultKeyring.authKey,
        "auth_bootstrap",
        version,
      );
    }
    const rootKek = explicitOrDefaultKeyring.keys.get(version);
    if (!rootKek) {
      throw new AuthFailedError(
        `AUTH_FAILED: Auth key version ${version} is not available`,
      );
    }
    return deriveDomainKey(rootKek, "auth_bootstrap", version);
  }

  const standaloneEnvAuthKey = readEnvAuthKeyMaterial();
  if (standaloneEnvAuthKey) {
    try {
      return deriveDomainKey(standaloneEnvAuthKey, "auth_bootstrap", version);
    } finally {
      standaloneEnvAuthKey.fill(0);
    }
  }

  const envKeyring = loadKeyringFromEnv();
  if (envKeyring.authKey) {
    return deriveDomainKey(envKeyring.authKey, "auth_bootstrap", version);
  }
  const rootKek = envKeyring.keys.get(version);
  if (!rootKek) {
    throw new AuthFailedError(
      `AUTH_FAILED: Auth key version ${version} is not available`,
    );
  }
  return deriveDomainKey(rootKek, "auth_bootstrap", version);
}

function resolveDefaultAuthVersion(options: AuthSecretOptions): number {
  if (options.keyVersion !== undefined) {
    return parsePositiveVersion(options.keyVersion, "auth keyVersion");
  }
  if (options.authKey) {
    return 1;
  }
  const explicitOrDefaultKeyring = options.keyring ?? defaultKeyring;
  if (explicitOrDefaultKeyring) {
    return explicitOrDefaultKeyring.activeVersion;
  }
  if (
    process.env.TRESORIUM_AUTH_KEY?.trim() ||
    process.env.TRESORIUM_AUTH_KEY_FILE !== undefined
  ) {
    if (
      !process.env.TRESORIUM_KEK_JSON?.trim() &&
      process.env.TRESORIUM_KEK_FILE === undefined
    ) {
      return 1;
    }
  }
  return loadKeyringFromEnv().activeVersion;
}

export function sealAuthSecret(
  purpose: string,
  secretId: Id,
  bytes: Uint8Array,
  options: AuthSecretOptions = {},
): Envelope {
  if (typeof purpose !== "string" || purpose.trim().length === 0) {
    throw new RangeError("Auth secret purpose must be a non-empty string");
  }
  assertValidRecordId(secretId);
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("bytes must be a Uint8Array");
  }

  const version = resolveDefaultAuthVersion(options);

  const keyId = `auth_bootstrap:v${version}`;
  const nonceGuard = options.nonceGuard ?? defaultNonceGuard;
  const generateNonce =
    options.generateNonce ?? (() => crypto.randomBytes(NONCE_BYTES));
  const nonce = new Uint8Array(generateNonce());
  nonceGuard.claim(`auth:${keyId}`, nonce);

  const authKey = resolveAuthDomainKey(version, options);
  try {
    const aad = buildAuthSecretAad(purpose, secretId, keyId, version);
    const { ciphertext, tag } = aesGcmEncrypt(authKey, nonce, bytes, aad);
    return {
      keyId,
      version,
      nonce,
      tag,
      ciphertext,
    };
  } finally {
    authKey.fill(0);
  }
}

const DOCUMENT_TICKET_HKDF_SALT = Buffer.from(
  "tresorium.doc.ticket.salt",
  "utf8",
);
const DOCUMENT_TICKET_HKDF_INFO = Buffer.from(
  "tresorium.doc.ticket.v1",
  "utf8",
);

export interface DocumentTicketKeyOptions {
  readonly keyring?: KekKeyring;
  readonly masterSecret?: Uint8Array | string;
}

function hkdfDocumentTicketKey(masterSecret: Uint8Array): Uint8Array {
  return new Uint8Array(
    crypto.hkdfSync(
      "sha256",
      masterSecret,
      DOCUMENT_TICKET_HKDF_SALT,
      DOCUMENT_TICKET_HKDF_INFO,
      KEY_BYTES,
    ),
  );
}

function resolveDocumentTicketMasterSecrets(
  options: DocumentTicketKeyOptions = {},
): Array<{ readonly keyVersion: number; readonly secret: Uint8Array; readonly owned: boolean }> {
  if (options.masterSecret !== undefined) {
    const raw =
      options.masterSecret instanceof Uint8Array
        ? new Uint8Array(options.masterSecret)
        : Buffer.from(options.masterSecret, "utf8");
    if (raw.byteLength === 0) {
      throw new Error("Document ticket masterSecret must not be empty");
    }
    return [{ keyVersion: 1, secret: raw, owned: true }];
  }

  const explicitOrDefault = options.keyring ?? defaultKeyring;
  if (explicitOrDefault) {
    const out: Array<{
      readonly keyVersion: number;
      readonly secret: Uint8Array;
      readonly owned: boolean;
    }> = [];
    const active = explicitOrDefault.keys.get(explicitOrDefault.activeVersion);
    if (active) {
      out.push({
        keyVersion: explicitOrDefault.activeVersion,
        secret: active,
        owned: false,
      });
    }
    for (const [ver, key] of explicitOrDefault.keys.entries()) {
      if (ver !== explicitOrDefault.activeVersion) {
        out.push({ keyVersion: ver, secret: key, owned: false });
      }
    }
    if (out.length > 0) return out;
  }

  if (
    process.env.TRESORIUM_KEK_JSON?.trim() ||
    process.env.TRESORIUM_KEK_FILE !== undefined
  ) {
    const envKeyring = loadKeyringFromEnv();
    const out: Array<{
      readonly keyVersion: number;
      readonly secret: Uint8Array;
      readonly owned: boolean;
    }> = [];
    const active = envKeyring.keys.get(envKeyring.activeVersion);
    if (active) {
      out.push({
        keyVersion: envKeyring.activeVersion,
        secret: active,
        owned: true,
      });
    }
    for (const [ver, key] of envKeyring.keys.entries()) {
      if (ver !== envKeyring.activeVersion) {
        out.push({ keyVersion: ver, secret: key, owned: true });
      }
    }
    if (out.length > 0) return out;
  }

  const envAuthKey = readEnvAuthKeyMaterial();
  if (envAuthKey) {
    return [{ keyVersion: 1, secret: envAuthKey, owned: true }];
  }

  const masterKeyRaw =
    process.env.MASTER_ENCRYPTION_KEY?.trim() ||
    readSecretFile(
      process.env.MASTER_ENCRYPTION_KEY_FILE,
      "MASTER_ENCRYPTION_KEY_FILE",
    );
  if (masterKeyRaw) {
    const derived = crypto
      .createHash("sha256")
      .update("tresorium:master_key:v1:", "utf8")
      .update(masterKeyRaw, "utf8")
      .digest();
    return [{ keyVersion: 1, secret: new Uint8Array(derived), owned: true }];
  }

  throw new Error(
    "Document ticket signing key not configured: pass options.keyring, set TRESORIUM_KEK_JSON / TRESORIUM_KEK_FILE, or set MASTER_ENCRYPTION_KEY",
  );
}

/**
 * Derives the active 32-byte HS256 document download ticket signing key via HKDF-SHA256.
 * Caller MUST scrub `key.fill(0)` in a `finally` block.
 */
export function deriveDocumentTicketSigningKey(
  options: DocumentTicketKeyOptions = {},
): { readonly keyVersion: number; readonly key: Uint8Array } {
  const roots = resolveDocumentTicketMasterSecrets(options);
  try {
    const active = roots[0]!;
    return {
      keyVersion: active.keyVersion,
      key: hkdfDocumentTicketKey(active.secret),
    };
  } finally {
    for (const root of roots) {
      if (root.owned) root.secret.fill(0);
    }
  }
}

/**
 * Derives all candidate HS256 verification keys (active KEK version first, then
 * historical loaded versions) so in-flight 60s tickets survive KEK rotation.
 * Caller MUST scrub every `key.fill(0)` in a `finally` block.
 */
export function deriveDocumentTicketVerificationKeys(
  options: DocumentTicketKeyOptions = {},
): Array<{ readonly keyVersion: number; readonly key: Uint8Array }> {
  const roots = resolveDocumentTicketMasterSecrets(options);
  try {
    return roots.map((root) => ({
      keyVersion: root.keyVersion,
      key: hkdfDocumentTicketKey(root.secret),
    }));
  } finally {
    for (const root of roots) {
      if (root.owned) root.secret.fill(0);
    }
  }
}

export function openAuthSecret(
  purpose: string,
  secretId: Id,
  e: Envelope,
  options: AuthSecretOptions = {},
): Uint8Array {
  if (typeof purpose !== "string" || purpose.trim().length === 0) {
    throw new AuthFailedError("AUTH_FAILED: Invalid auth secret purpose");
  }
  assertValidRecordId(secretId);

  if (
    !e ||
    typeof e !== "object" ||
    typeof e.keyId !== "string" ||
    !Number.isSafeInteger(e.version) ||
    e.version < 1 ||
    e.keyId !== `auth_bootstrap:v${e.version}` ||
    !(e.nonce instanceof Uint8Array) ||
    e.nonce.byteLength !== NONCE_BYTES ||
    !(e.tag instanceof Uint8Array) ||
    e.tag.byteLength !== TAG_BYTES ||
    !(e.ciphertext instanceof Uint8Array)
  ) {
    throw new AuthFailedError("AUTH_FAILED: Malformed auth secret envelope");
  }

  const authKey = resolveAuthDomainKey(e.version, options);
  try {
    const aad = buildAuthSecretAad(purpose, secretId, e.keyId, e.version);
    return aesGcmDecrypt(authKey, e.nonce, e.tag, e.ciphertext, aad);
  } finally {
    authKey.fill(0);
  }
}
