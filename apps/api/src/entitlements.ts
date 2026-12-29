import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { Readable } from "node:stream";
import {
  EntitlementHookPayloadSchema,
  type EntitlementHookResponseDto,
  OperatorAccountUserIdParamsSchema,
  OperatorAccountsQuerySchema,
  type OperatorAccountsResponseDto,
  OperatorAccountsResponseSchema,
  type OperatorDeleteAccountResponseDto,
  OperatorDeleteAccountResponseSchema,
  type OperatorEffectiveStatusDto,
  type OperatorOverviewResponseDto,
  OperatorOverviewResponseSchema,
  type OperatorRuntimeSettingsDto,
  type OperatorSlotsSummaryDto,
  PatchOperatorSettingsBodySchema,
  type PatchOperatorSettingsResponseDto,
  PatchOperatorSettingsResponseSchema,
} from "@tresorium/contracts";
import {
  ConflictError,
  DomainError,
  type EntitlementProvider,
  ForbiddenError,
  type Grant,
  type GrantStatus,
  type Id,
  type Instant,
  isUuid,
  UnauthorizedError,
} from "@tresorium/core";
import type {
  FastifyInstance,
  FastifyRequest,
  preParsingHookHandler,
} from "fastify";
import {
  compactVerify,
  decodeProtectedHeader,
  importJWK,
  type JWK,
} from "jose";
import { hardDeleteAccountForOperator } from "./accountDeletion.js";
import type { AuditDb } from "./audit.js";
import {
  type BootstrapClient,
  type BootstrapDb,
  withBootstrapTx,
} from "./bootstrap.js";
import type { DocumentStorageBackend } from "./documents/store.js";

export const DEFAULT_OPERATOR_JWS_ISSUER = "tresorium-ops";
export const DEFAULT_OPERATOR_JWS_AUDIENCE = "tresorium-core";
export const DEFAULT_OPERATOR_JWS_MAX_LIFETIME_SECONDS = 60;
export const DEFAULT_OPERATOR_JWS_CLOCK_TOLERANCE_SECONDS = 30;
export const DEFAULT_OPERATOR_MAX_BODY_BYTES = 64 * 1024;
export const DEFAULT_OPERATOR_ALLOWED_CIDRS =
  "127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7";

export const ALLOWED_OPERATOR_JWS_ALGS = ["EdDSA", "ES256"] as const;
export type OperatorJwsAlgorithm = (typeof ALLOWED_OPERATOR_JWS_ALGS)[number];

export type EntitlementsMode = "self_host" | "local_grants";

const DEFAULT_FAIL_CLOSED_TRIAL_DAYS = 90;
const DEFAULT_FAIL_CLOSED_GRACE_DAYS = 60;
export const DEFAULT_FAIL_CLOSED_MAX_OWNED_WORKSPACES = 3;
const DEFAULT_FAIL_CLOSED_MAX_MEMBERS = 5n;
const DEFAULT_FAIL_CLOSED_MAX_STORAGE_BYTES = 524_288_000n; // 500 MiB

const MS_PER_DAY = 86_400_000;
const LOWERCASE_SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const COMPACT_JWS_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const PRIVATE_JWK_FIELDS = ["d", "p", "q", "dp", "dq", "qi", "k", "oth"] as const;

const VERIFIED_OPERATOR_REQUEST_SYMBOL = Symbol(
  "tresorium.verifiedOperatorRequest",
);

export interface OperatorJwsPublicKeyEntry {
  readonly kid: string;
  readonly alg: OperatorJwsAlgorithm;
  readonly key: CryptoKey;
}

export interface OperatorJwsKeyring {
  readonly keys: ReadonlyMap<string, OperatorJwsPublicKeyEntry>;
  readonly expectedIssuer: string;
  readonly expectedAudience: string;
  readonly maxLifetimeSeconds?: number;
  readonly clockToleranceSeconds?: number;
  readonly now?: () => Date;
}

export interface LoadOperatorJwsKeyringOptions {
  readonly secondaryPublicKeyJson?: string;
  readonly expectedIssuer?: string;
  readonly expectedAudience?: string;
  readonly maxLifetimeSeconds?: number;
  readonly clockToleranceSeconds?: number;
  readonly now?: () => Date;
}

export interface VerifiedOperatorClaims {
  readonly kid: string;
  readonly alg: OperatorJwsAlgorithm;
  readonly iss: string;
  readonly aud: string;
  readonly iat: number;
  readonly exp: number;
  readonly jti: string;
  readonly method: string;
  readonly path: string;
  readonly bodySha256: string;
}

export interface VerifiedOperatorRequestContext {
  readonly claims: VerifiedOperatorClaims;
  readonly rawBody: Uint8Array;
}

type OperatorTaggedRequest = FastifyRequest & {
  [VERIFIED_OPERATOR_REQUEST_SYMBOL]?: VerifiedOperatorRequestContext;
};

export interface DbEntitlementProviderOptions {
  readonly now?: () => Instant;
}

export interface EntitlementHookDeps {
  readonly bootstrapDb?: BootstrapDb;
  readonly keyring: OperatorJwsKeyring;
  readonly maxBodyBytes?: number;
  readonly allowedCidrs?: string | readonly string[];
}

export interface OperatorRoutesDeps {
  readonly bootstrapDb?: BootstrapDb;
  readonly keyring: OperatorJwsKeyring;
  readonly documentStorage?: DocumentStorageBackend;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly maxBodyBytes?: number;
  readonly allowedCidrs?: string | readonly string[];
  readonly now?: () => Date;
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return (
    bufA.byteLength === bufB.byteLength && crypto.timingSafeEqual(bufA, bufB)
  );
}

function isAllowedOperatorJwsAlg(value: unknown): value is OperatorJwsAlgorithm {
  return value === "EdDSA" || value === "ES256";
}

function isGrantStatus(value: unknown): value is GrantStatus {
  return value === "active" || value === "expired" || value === "suspended";
}

function readOptionalEnvOrFile(
  env: NodeJS.ProcessEnv,
  valueName: string,
  fileName: string,
): string | undefined {
  const direct = env[valueName]?.trim();
  if (direct) return direct;
  const filePath = env[fileName]?.trim();
  if (!filePath) return undefined;
  if (!existsSync(filePath)) {
    throw new Error(`${fileName} points to a missing file: ${filePath}`);
  }
  const content = readFileSync(filePath, "utf8").trim();
  if (!content) {
    throw new Error(`${fileName} points to an empty file: ${filePath}`);
  }
  return content;
}

export function parseEntitlementsModeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): EntitlementsMode {
  const raw = env.TRESORIUM_ENTITLEMENTS_MODE?.trim().toLowerCase();
  if (!raw || raw === "self_host") {
    return "self_host";
  }
  if (raw === "local_grants") {
    return "local_grants";
  }
  throw new Error(
    `Invalid TRESORIUM_ENTITLEMENTS_MODE "${raw}": expected "self_host" or "local_grants"`,
  );
}

function extractRawJwkCandidates(rawJson: string, label: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`${label} is not valid JSON`, { cause: err });
  }

  if (Array.isArray(parsed)) {
    return parsed;
  }

  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if ("keys" in obj) {
      if (!Array.isArray(obj.keys)) {
        throw new Error(`${label} JWKS "keys" field must be an array`);
      }
      return obj.keys;
    }
    return [obj];
  }

  throw new Error(
    `${label} must be a JWK JSON object, a JWKS object ({ keys: [...] }), or an array of JWKs`,
  );
}

async function importOperatorPublicJwk(
  candidate: unknown,
  label: string,
): Promise<OperatorJwsPublicKeyEntry> {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error(`${label} entry must be a JSON object`);
  }

  const record = candidate as Record<string, unknown>;
  for (const secretField of PRIVATE_JWK_FIELDS) {
    if (record[secretField] !== undefined) {
      throw new Error(
        `${label} must contain only public JWK material (forbidden private field "${secretField}")`,
      );
    }
  }

  const kid = typeof record.kid === "string" ? record.kid.trim() : "";
  if (kid.length === 0 || kid.length > 128) {
    throw new Error(
      `${label} JWK must include a non-empty string "kid" (1-128 chars)`,
    );
  }

  const kty = typeof record.kty === "string" ? record.kty : "";
  const crv = typeof record.crv === "string" ? record.crv : "";

  let alg: OperatorJwsAlgorithm;
  if (record.alg !== undefined) {
    if (!isAllowedOperatorJwsAlg(record.alg)) {
      throw new Error(
        `${label} JWK "${kid}" uses unsupported alg "${String(record.alg)}" (allowed: EdDSA, ES256)`,
      );
    }
    alg = record.alg;
  } else if (kty === "OKP" && crv === "Ed25519") {
    alg = "EdDSA";
  } else if (kty === "EC" && crv === "P-256") {
    alg = "ES256";
  } else {
    throw new Error(
      `${label} JWK "${kid}" must be OKP/Ed25519 (EdDSA) or EC/P-256 (ES256)`,
    );
  }

  if (alg === "EdDSA" && (kty !== "OKP" || crv !== "Ed25519")) {
    throw new Error(
      `${label} JWK "${kid}" with alg EdDSA requires kty="OKP" and crv="Ed25519"`,
    );
  }
  if (alg === "ES256" && (kty !== "EC" || crv !== "P-256")) {
    throw new Error(
      `${label} JWK "${kid}" with alg ES256 requires kty="EC" and crv="P-256"`,
    );
  }

  const imported = await importJWK(record as JWK, alg);
  if (imported instanceof Uint8Array) {
    throw new Error(
      `${label} JWK "${kid}" resolved to symmetric key material; asymmetric public key required`,
    );
  }

  return {
    kid,
    alg,
    key: imported,
  };
}

export async function loadOperatorJwsKeyring(
  rawPublicKeyJson: string,
  options: LoadOperatorJwsKeyringOptions = {},
): Promise<OperatorJwsKeyring> {
  const rawCandidates = [
    ...extractRawJwkCandidates(
      rawPublicKeyJson,
      "TRESORIUM_OPERATOR_JWS_PUBLIC_KEY",
    ),
    ...(options.secondaryPublicKeyJson
      ? extractRawJwkCandidates(
          options.secondaryPublicKeyJson,
          "TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT",
        )
      : []),
  ];

  if (rawCandidates.length === 0) {
    throw new Error(
      "TRESORIUM_OPERATOR_JWS_PUBLIC_KEY must configure at least 1 public key",
    );
  }
  if (rawCandidates.length > 2) {
    throw new Error(
      "Operator JWS keyring supports at most 2 active public keys for rotation",
    );
  }

  const keys = new Map<string, OperatorJwsPublicKeyEntry>();
  for (const candidate of rawCandidates) {
    const entry = await importOperatorPublicJwk(
      candidate,
      "TRESORIUM_OPERATOR_JWS_PUBLIC_KEY",
    );
    if (keys.has(entry.kid)) {
      throw new Error(
        `Duplicate operator JWS public key kid "${entry.kid}" in keyring`,
      );
    }
    keys.set(entry.kid, entry);
  }

  const expectedIssuer =
    options.expectedIssuer?.trim() || DEFAULT_OPERATOR_JWS_ISSUER;
  const expectedAudience =
    options.expectedAudience?.trim() || DEFAULT_OPERATOR_JWS_AUDIENCE;

  return {
    keys,
    expectedIssuer,
    expectedAudience,
    ...(options.maxLifetimeSeconds !== undefined
      ? { maxLifetimeSeconds: options.maxLifetimeSeconds }
      : {}),
    ...(options.clockToleranceSeconds !== undefined
      ? { clockToleranceSeconds: options.clockToleranceSeconds }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  };
}

export async function loadOperatorJwsKeyringFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<LoadOperatorJwsKeyringOptions, "secondaryPublicKeyJson"> = {},
): Promise<OperatorJwsKeyring | null> {
  const primary = readOptionalEnvOrFile(
    env,
    "TRESORIUM_OPERATOR_JWS_PUBLIC_KEY",
    "TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_FILE",
  );
  const secondary = readOptionalEnvOrFile(
    env,
    "TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT",
    "TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT_FILE",
  );

  if (!primary) {
    if (secondary) {
      throw new Error(
        "TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT is set without TRESORIUM_OPERATOR_JWS_PUBLIC_KEY",
      );
    }
    return null;
  }

  const expectedIssuer =
    options.expectedIssuer ??
    env.TRESORIUM_OPERATOR_JWS_ISSUER?.trim() ??
    DEFAULT_OPERATOR_JWS_ISSUER;
  const expectedAudience =
    options.expectedAudience ??
    env.TRESORIUM_OPERATOR_JWS_AUDIENCE?.trim() ??
    DEFAULT_OPERATOR_JWS_AUDIENCE;

  return await loadOperatorJwsKeyring(primary, {
    ...options,
    ...(secondary ? { secondaryPublicKeyJson: secondary } : {}),
    expectedIssuer,
    expectedAudience,
  });
}

function rejectOperatorJws(reason: string): never {
  throw new UnauthorizedError(reason, { code: "INVALID_OPERATOR_JWS" });
}

export async function verifyOperatorJws(
  jws: string,
  rawBody: Uint8Array,
  method: string,
  path: string,
  keyring: OperatorJwsKeyring,
): Promise<VerifiedOperatorClaims> {
  const token = typeof jws === "string" ? jws.trim() : "";
  if (!token || !COMPACT_JWS_RE.test(token)) {
    rejectOperatorJws("Malformed operator JWS");
  }

  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(token);
  } catch {
    rejectOperatorJws("Invalid operator JWS header");
  }

  if (!isAllowedOperatorJwsAlg(header.alg)) {
    rejectOperatorJws("Unsupported operator JWS algorithm");
  }

  const kid = typeof header.kid === "string" ? header.kid.trim() : "";
  if (!kid) {
    rejectOperatorJws("Missing operator JWS kid");
  }

  const keyEntry = keyring.keys.get(kid);
  if (!keyEntry) {
    rejectOperatorJws("Unknown operator JWS kid");
  }

  if (keyEntry.alg !== header.alg) {
    rejectOperatorJws("Operator JWS algorithm does not match pinned key");
  }

  let verifiedPayloadBytes: Uint8Array;
  try {
    const result = await compactVerify(token, keyEntry.key, {
      algorithms: [keyEntry.alg],
    });
    verifiedPayloadBytes = result.payload;
  } catch {
    rejectOperatorJws("Operator JWS signature verification failed");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(verifiedPayloadBytes));
  } catch {
    rejectOperatorJws("Operator JWS payload is not valid JSON");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    rejectOperatorJws("Operator JWS payload must be a JSON object");
  }

  const claims = parsed as Record<string, unknown>;
  const iss = typeof claims.iss === "string" ? claims.iss : "";
  const aud = typeof claims.aud === "string" ? claims.aud : "";
  const jti = typeof claims.jti === "string" ? claims.jti.trim() : "";
  const claimMethod = typeof claims.method === "string" ? claims.method : "";
  const claimPath = typeof claims.path === "string" ? claims.path : "";
  const claimBodySha256 =
    typeof claims.bodySha256 === "string" ? claims.bodySha256 : "";
  const iat = claims.iat;
  const exp = claims.exp;

  if (!timingSafeStringEqual(iss, keyring.expectedIssuer)) {
    rejectOperatorJws("Invalid operator JWS issuer");
  }
  if (!timingSafeStringEqual(aud, keyring.expectedAudience)) {
    rejectOperatorJws("Invalid operator JWS audience");
  }

  if (
    typeof iat !== "number" ||
    !Number.isSafeInteger(iat) ||
    typeof exp !== "number" ||
    !Number.isSafeInteger(exp)
  ) {
    rejectOperatorJws("Invalid operator JWS iat/exp timestamps");
  }

  const maxLifetime =
    keyring.maxLifetimeSeconds ?? DEFAULT_OPERATOR_JWS_MAX_LIFETIME_SECONDS;
  const clockSkew =
    keyring.clockToleranceSeconds ??
    DEFAULT_OPERATOR_JWS_CLOCK_TOLERANCE_SECONDS;

  if (exp <= iat || exp - iat > maxLifetime) {
    rejectOperatorJws("Operator JWS lifetime exceeds allowed window");
  }

  const nowSeconds = Math.floor(
    (keyring.now ? keyring.now() : new Date()).getTime() / 1000,
  );
  if (iat > nowSeconds + clockSkew) {
    rejectOperatorJws("Operator JWS iat is too far in the future");
  }
  if (nowSeconds > exp + clockSkew) {
    rejectOperatorJws("Operator JWS has expired");
  }

  if (jti.length === 0 || jti.length > 256) {
    rejectOperatorJws("Missing or invalid operator JWS jti");
  }

  const expectedMethod = method.toUpperCase();
  if (claimMethod !== expectedMethod) {
    rejectOperatorJws("Operator JWS HTTP method mismatch");
  }

  if (claimPath !== path) {
    rejectOperatorJws("Operator JWS request path mismatch");
  }

  if (!LOWERCASE_SHA256_HEX_RE.test(claimBodySha256)) {
    rejectOperatorJws("Invalid operator JWS bodySha256 format");
  }

  const actualBodySha256 = sha256Hex(rawBody);
  if (!timingSafeStringEqual(claimBodySha256, actualBodySha256)) {
    rejectOperatorJws("Operator JWS bodySha256 mismatch");
  }

  return {
    kid,
    alg: keyEntry.alg,
    iss,
    aud,
    iat,
    exp,
    jti,
    method: claimMethod,
    path: claimPath,
    bodySha256: claimBodySha256,
  };
}

function getHeaderSingle(
  value: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function extractOperatorJwsHeader(request: FastifyRequest): string {
  const auth = getHeaderSingle(request.headers.authorization)?.trim();
  if (auth) {
    const match = /^Bearer\s+(\S+)$/i.exec(auth);
    if (!match || !match[1]) {
      rejectOperatorJws("Invalid Authorization header for operator JWS");
    }
    return match[1];
  }

  const fallback = getHeaderSingle(
    request.headers["x-tresorium-operator-jws"],
  )?.trim();
  if (fallback) {
    return fallback;
  }

  rejectOperatorJws("Missing operator JWS authorization");
}

async function readStreamWithLimit(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of stream) {
    const buf =
      typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new DomainError(
        `Operator request body exceeds maximum allowed size (${maxBytes} bytes)`,
        { statusCode: 413, code: "OPERATOR_BODY_TOO_LARGE" },
      );
    }
    chunks.push(buf);
  }

  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
}

export function getVerifiedOperatorRequest(
  request: FastifyRequest,
): VerifiedOperatorRequestContext {
  const verified = (request as OperatorTaggedRequest)[
    VERIFIED_OPERATOR_REQUEST_SYMBOL
  ];
  if (!verified) {
    rejectOperatorJws("Operator JWS context missing");
  }
  return verified;
}

function normalizeRemoteAddress(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  let addr = raw.trim();
  if (!addr) return null;
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx !== -1) {
    addr = addr.slice(0, zoneIdx);
  }
  const v4MappedMatch = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr);
  if (v4MappedMatch?.[1]) {
    addr = v4MappedMatch[1];
  }
  return net.isIP(addr) !== 0 ? addr : null;
}

const STRICT_CIDR_PREFIX_RE = /^[1-9]\d*$/;

export function buildOperatorAllowedNetworkBlockList(
  allowedCidrs?: string | readonly string[],
): net.BlockList {
  const isStringInput = typeof allowedCidrs === "string";
  const entries =
    allowedCidrs === undefined
      ? DEFAULT_OPERATOR_ALLOWED_CIDRS.split(",")
      : isStringInput
        ? allowedCidrs.split(",")
        : [...allowedCidrs];

  const blockList = new net.BlockList();
  let added = 0;

  for (let idx = 0; idx < entries.length; idx += 1) {
    const rawEntry = entries[idx] ?? "";
    if (rawEntry.length === 0) continue;
    // Allow optional ASCII space/tab separator strictly after a comma in string env values,
    // but reject any leading whitespace on the first/array entry and ANY trailing whitespace.
    const candidate =
      (allowedCidrs === undefined || isStringInput) && idx > 0
        ? rawEntry.replace(/^[ \t]+/, "")
        : rawEntry;
    if (candidate.length === 0) continue;
    if (candidate !== candidate.trim()) {
      throw new Error(
        `Invalid TRESORIUM_OPERATOR_ALLOWED_CIDRS entry "${rawEntry}"`,
      );
    }
    if (!candidate.includes("/")) {
      const normalized = normalizeRemoteAddress(candidate);
      if (!normalized) {
        throw new Error(
          `Invalid TRESORIUM_OPERATOR_ALLOWED_CIDRS entry "${candidate}"`,
        );
      }
      const family = net.isIP(normalized) === 6 ? "ipv6" : "ipv4";
      blockList.addAddress(normalized, family);
      added += 1;
      continue;
    }

    const parts = candidate.split("/");
    if (parts.length !== 2) {
      throw new Error(
        `Invalid TRESORIUM_OPERATOR_ALLOWED_CIDRS CIDR "${candidate}"`,
      );
    }
    const [rawIp, prefixRaw] = parts as [string, string];
    if (
      rawIp.length === 0 ||
      rawIp !== rawIp.trim() ||
      !STRICT_CIDR_PREFIX_RE.test(prefixRaw)
    ) {
      throw new Error(
        `Invalid TRESORIUM_OPERATOR_ALLOWED_CIDRS CIDR "${candidate}"`,
      );
    }
    const ipPart = normalizeRemoteAddress(rawIp);
    const prefix = Number(prefixRaw);
    if (!ipPart || !Number.isInteger(prefix)) {
      throw new Error(
        `Invalid TRESORIUM_OPERATOR_ALLOWED_CIDRS CIDR "${candidate}"`,
      );
    }
    const ipVersion = net.isIP(ipPart);
    const maxPrefix = ipVersion === 6 ? 128 : 32;
    if (prefix < 1 || prefix > maxPrefix) {
      throw new Error(
        `Invalid TRESORIUM_OPERATOR_ALLOWED_CIDRS prefix "${candidate}"`,
      );
    }
    blockList.addSubnet(ipPart, prefix, ipVersion === 6 ? "ipv6" : "ipv4");
    added += 1;
  }

  if (added === 0) {
    throw new Error(
      "TRESORIUM_OPERATOR_ALLOWED_CIDRS must specify at least one valid IP or CIDR",
    );
  }

  return blockList;
}

export function assertOperatorNetworkAllowed(
  request: FastifyRequest,
  allowedBlockList: net.BlockList,
): void {
  const forwarded = request.headers["x-forwarded-for"];
  const hasForwarded =
    (typeof forwarded === "string" && forwarded.trim().length > 0) ||
    (Array.isArray(forwarded) &&
      forwarded.some((v) => typeof v === "string" && v.trim().length > 0));
  if (hasForwarded) {
    throw new ForbiddenError(
      "Operator endpoints cannot be accessed via forwarded proxy headers",
      { code: "OPERATOR_NETWORK_FORBIDDEN" },
    );
  }

  const remoteAddr = normalizeRemoteAddress(request.socket?.remoteAddress);
  if (!remoteAddr) {
    throw new ForbiddenError(
      "Operator endpoints require a valid internal remote address",
      { code: "OPERATOR_NETWORK_FORBIDDEN" },
    );
  }

  const family = net.isIP(remoteAddr) === 6 ? "ipv6" : "ipv4";
  if (!allowedBlockList.check(remoteAddr, family)) {
    throw new ForbiddenError(
      "Operator endpoints are restricted to internal network addresses",
      { code: "OPERATOR_NETWORK_FORBIDDEN" },
    );
  }
}

/**
 * Fastify `preParsing` hook that enforces the internal-network CIDR boundary
 * (rejecting external IPs and `x-forwarded-for` BEFORE JWS verification),
 * captures the exact raw wire body bytes, verifies the operator JWS signature
 * + method + path + raw body SHA-256 BEFORE JSON parsing, and replays the exact
 * verified buffer downstream.
 */
export function createOperatorJwsPreParsingHook(
  keyring: OperatorJwsKeyring,
  options: {
    readonly maxBodyBytes?: number;
    readonly allowedCidrs?: string | readonly string[];
  } = {},
): preParsingHookHandler {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_OPERATOR_MAX_BODY_BYTES;
  const allowedBlockList = buildOperatorAllowedNetworkBlockList(
    options.allowedCidrs ?? process.env.TRESORIUM_OPERATOR_ALLOWED_CIDRS,
  );

  return async (request, _reply, payload) => {
    assertOperatorNetworkAllowed(request, allowedBlockList);
    const rawBuf = await readStreamWithLimit(payload, maxBodyBytes);
    const rawBytes = new Uint8Array(
      rawBuf.buffer,
      rawBuf.byteOffset,
      rawBuf.byteLength,
    );
    const jws = extractOperatorJwsHeader(request);
    const claims = await verifyOperatorJws(
      jws,
      rawBytes,
      request.method,
      request.url,
      keyring,
    );

    (request as OperatorTaggedRequest)[VERIFIED_OPERATOR_REQUEST_SYMBOL] = {
      claims,
      rawBody: rawBytes,
    };

    return Readable.from(rawBuf.byteLength > 0 ? [rawBuf] : []);
  };
}

interface WorkspaceEntitlementRow {
  owner_user_id: string | null;
  workspace_created_at: Date | string;
  has_entitlement: boolean;
  plan_code: string | null;
  status: string | null;
  revision: string;
  expires_at: Date | string | null;
  grace_until: Date | string | null;
  max_owned_workspaces: number | null;
  max_members_per_workspace: string | null;
  max_connections: string | null;
  max_storage_bytes: string | null;
  storage_used_bytes: string;
  default_trial_days: number | null;
  default_grace_days: number | null;
  default_max_owned_workspaces: number | null;
  default_max_members: string | null;
  default_max_storage_bytes: string | null;
}

function toInstantOrNull(value: Date | string | null | undefined): Instant | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
}

function toBigIntOrNull(value: string | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;
  return BigInt(value);
}

function failClosedMissingWorkspaceGrant(): Grant {
  const epochIso = new Date(0).toISOString();
  return {
    revision: 0n,
    expiresAt: epochIso,
    graceUntil: epochIso,
    planCode: "trial",
    status: "expired",
    maxOwnedWorkspaces: 1,
    storageUsedBytes: 0n,
    limits: {
      members: 1n,
      connections: 0n,
      storageBytes: 0n,
    },
  };
}

export interface DbEntitlementProvider extends EntitlementProvider {
  getOnClient(client: BootstrapClient, workspaceId: Id): Promise<Grant>;
}

export function isDbEntitlementProvider(
  provider: EntitlementProvider | undefined,
): provider is DbEntitlementProvider {
  return (
    provider !== undefined &&
    typeof (provider as Partial<DbEntitlementProvider>).getOnClient ===
      "function"
  );
}

export function createDbEntitlementProvider(
  bootstrapDb?: BootstrapDb,
  options: DbEntitlementProviderOptions = {},
): DbEntitlementProvider {
  const getOnClient = async (
    client: BootstrapClient,
    workspaceId: Id,
  ): Promise<Grant> => {
    if (!isUuid(workspaceId)) {
      return failClosedMissingWorkspaceGrant();
    }

    const res = await client.query<WorkspaceEntitlementRow>(
      `SELECT
         owner_user_id::text AS owner_user_id,
         workspace_created_at,
         has_entitlement,
         plan_code,
         status,
         revision::text AS revision,
         expires_at,
         grace_until,
         max_owned_workspaces,
         max_members_per_workspace::text AS max_members_per_workspace,
         max_connections::text AS max_connections,
         max_storage_bytes::text AS max_storage_bytes,
         storage_used_bytes::text AS storage_used_bytes,
         default_trial_days,
         default_grace_days,
         default_max_owned_workspaces,
         default_max_members::text AS default_max_members,
         default_max_storage_bytes::text AS default_max_storage_bytes
       FROM app_bootstrap.get_workspace_entitlement($1::uuid)`,
      [workspaceId],
    );
    const row = res.rows[0] ?? null;

    if (!row) {
      return failClosedMissingWorkspaceGrant();
    }

    const storageUsedBytes = BigInt(row.storage_used_bytes ?? "0");
    const ownerUserId = row.owner_user_id ?? undefined;

    if (!ownerUserId) {
      return failClosedMissingWorkspaceGrant();
    }

    if (row.has_entitlement) {
      const status: GrantStatus = isGrantStatus(row.status)
        ? row.status
        : "expired";
      return {
        revision: BigInt(row.revision ?? "0"),
        expiresAt: toInstantOrNull(row.expires_at),
        graceUntil: toInstantOrNull(row.grace_until),
        ...(ownerUserId ? { ownerUserId } : {}),
        planCode: row.plan_code ?? "trial",
        status,
        maxOwnedWorkspaces: row.max_owned_workspaces,
        storageUsedBytes,
        limits: {
          members: toBigIntOrNull(row.max_members_per_workspace),
          connections: toBigIntOrNull(row.max_connections),
          storageBytes: toBigIntOrNull(row.max_storage_bytes),
        },
      };
    }

    // Fail closed in local_grants mode when an owned workspace lacks an explicit
    // account_entitlements row: derive deterministic trial defaults (never unlimited).
    const createdAtMs =
      row.workspace_created_at instanceof Date
        ? row.workspace_created_at.getTime()
        : Date.parse(String(row.workspace_created_at));
    const nowMs = options.now ? Date.parse(options.now()) : Date.now();
    const baseMs = Number.isFinite(createdAtMs) ? createdAtMs : nowMs;

    const trialDays =
      row.default_trial_days !== null && row.default_trial_days >= 1
        ? row.default_trial_days
        : DEFAULT_FAIL_CLOSED_TRIAL_DAYS;
    const graceDays =
      row.default_grace_days !== null && row.default_grace_days >= 0
        ? row.default_grace_days
        : DEFAULT_FAIL_CLOSED_GRACE_DAYS;

    const expiresAtMs = baseMs + trialDays * MS_PER_DAY;
    const graceUntilMs = expiresAtMs + graceDays * MS_PER_DAY;
    const status: GrantStatus = nowMs > expiresAtMs ? "expired" : "active";

    const maxOwnedWorkspaces =
      row.default_max_owned_workspaces !== null
        ? row.default_max_owned_workspaces
        : DEFAULT_FAIL_CLOSED_MAX_OWNED_WORKSPACES;
    const maxMembers =
      row.default_max_members !== null
        ? BigInt(row.default_max_members)
        : DEFAULT_FAIL_CLOSED_MAX_MEMBERS;
    const maxStorageBytes =
      row.default_max_storage_bytes !== null
        ? BigInt(row.default_max_storage_bytes)
        : DEFAULT_FAIL_CLOSED_MAX_STORAGE_BYTES;

    return {
      revision: 0n,
      expiresAt: new Date(expiresAtMs).toISOString(),
      graceUntil: new Date(graceUntilMs).toISOString(),
      ...(ownerUserId ? { ownerUserId } : {}),
      planCode: "trial",
      status,
      maxOwnedWorkspaces,
      storageUsedBytes,
      limits: {
        members: maxMembers,
        connections: null,
        storageBytes: maxStorageBytes,
      },
    };
  };

  return {
    getOnClient,
    async get(workspaceId: Id): Promise<Grant> {
      if (!isUuid(workspaceId)) {
        return failClosedMissingWorkspaceGrant();
      }
      return await withBootstrapTx(bootstrapDb, (client) =>
        getOnClient(client, workspaceId),
      );
    },
  };
}

interface ApplyHookEventRow {
  outcome: "applied" | "replayed" | "conflict" | "stale" | "owner_not_found";
  resolved_owner_user_id: string | null;
  saved_revision: string | null;
  saved_plan_code: string | null;
  saved_status: string | null;
  saved_expires_at: Date | string | null;
  saved_grace_until: Date | string | null;
  saved_max_owned_workspaces: number | null;
  saved_max_members_per_workspace: string | null;
  saved_max_connections: string | null;
  saved_max_storage_bytes: string | null;
}

function resolveOptionalBigIntPair(
  direct: string | number | null | undefined,
  nested: string | number | null | undefined,
): { readonly present: boolean; readonly value: string | null } {
  if (direct !== undefined) {
    return { present: true, value: direct === null ? null : BigInt(direct).toString() };
  }
  if (nested !== undefined) {
    return { present: true, value: nested === null ? null : BigInt(nested).toString() };
  }
  return { present: false, value: null };
}

export function registerEntitlementHookRoute(
  app: FastifyInstance,
  deps: EntitlementHookDeps,
): void {
  const preParsing = createOperatorJwsPreParsingHook(deps.keyring, {
    ...(deps.maxBodyBytes !== undefined
      ? { maxBodyBytes: deps.maxBodyBytes }
      : {}),
    ...(deps.allowedCidrs !== undefined
      ? { allowedCidrs: deps.allowedCidrs }
      : {}),
  });

  app.post(
    "/api/v1/hooks/entitlements",
    {
      preParsing,
    },
    async (request, reply) => {
      const verified = getVerifiedOperatorRequest(request);
      const parsed = EntitlementHookPayloadSchema.safeParse(request.body);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0];
        throw new DomainError(
          firstIssue
            ? `Invalid entitlement hook payload: ${firstIssue.path.join(".") || "body"} ${firstIssue.message}`
            : "Invalid entitlement hook payload",
          { statusCode: 400, code: "INVALID_ENTITLEMENT_HOOK_PAYLOAD" },
        );
      }

      const payload = parsed.data;
      const grant = payload.grant;
      const revisionStr = BigInt(grant.revision).toString();
      const hasExpiresAt = grant.expiresAt !== undefined;
      const hasGraceUntil = grant.graceUntil !== undefined;
      const hasMaxOwnedWorkspaces = grant.maxOwnedWorkspaces !== undefined;
      const members = resolveOptionalBigIntPair(
        grant.maxMembersPerWorkspace,
        grant.limits?.members,
      );
      const connections = resolveOptionalBigIntPair(
        grant.maxConnections,
        grant.limits?.connections,
      );
      const storageBytes = resolveOptionalBigIntPair(
        grant.maxStorageBytes,
        grant.limits?.storageBytes,
      );

      let row: ApplyHookEventRow | null;
      try {
        row = await withBootstrapTx(deps.bootstrapDb, async (client) => {
          const res = await client.query<ApplyHookEventRow>(
            `SELECT
               outcome,
               resolved_owner_user_id::text AS resolved_owner_user_id,
               saved_revision::text AS saved_revision,
               saved_plan_code,
               saved_status,
               saved_expires_at,
               saved_grace_until,
               saved_max_owned_workspaces,
               saved_max_members_per_workspace::text AS saved_max_members_per_workspace,
               saved_max_connections::text AS saved_max_connections,
               saved_max_storage_bytes::text AS saved_max_storage_bytes
             FROM app_bootstrap.apply_entitlement_hook_event(
               $1::text,
               $2::text,
               $3::uuid,
               $4::uuid,
               $5::bigint,
               $6::text,
               $7::text,
               $8::timestamptz,
               $9::boolean,
               $10::timestamptz,
               $11::boolean,
               $12::integer,
               $13::boolean,
               $14::bigint,
               $15::boolean,
               $16::bigint,
               $17::boolean,
               $18::bigint,
               $19::boolean
             )`,
            [
              payload.eventId,
              verified.claims.bodySha256,
              payload.ownerUserId ?? null,
              payload.workspaceId ?? null,
              revisionStr,
              grant.planCode ?? null,
              grant.status ?? null,
              hasExpiresAt ? (grant.expiresAt ?? null) : null,
              hasExpiresAt,
              hasGraceUntil ? (grant.graceUntil ?? null) : null,
              hasGraceUntil,
              hasMaxOwnedWorkspaces ? (grant.maxOwnedWorkspaces ?? null) : null,
              hasMaxOwnedWorkspaces,
              members.value,
              members.present,
              connections.value,
              connections.present,
              storageBytes.value,
              storageBytes.present,
            ],
          );
          return res.rows[0] ?? null;
        });
      } catch (err) {
        const pgCode =
          err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code)
            : undefined;
        if (pgCode === "22003" || pgCode === "22023" || pgCode === "23514") {
          throw new DomainError(
            "Entitlement grant values violate schema constraints or numeric bounds",
            {
              statusCode: 400,
              code: "INVALID_ENTITLEMENT_HOOK_PAYLOAD",
              cause: err,
            },
          );
        }
        throw err;
      }

      if (!row) {
        throw new Error("apply_entitlement_hook_event returned no result row");
      }

      if (row.outcome === "replayed") {
        reply.header("x-request-id", request.id);
        return reply.code(204).send();
      }

      if (row.outcome === "conflict") {
        throw new ConflictError(
          "Entitlement hook eventId was already processed with a different payload",
          { code: "ENTITLEMENT_EVENT_CONFLICT" },
        );
      }

      if (row.outcome === "owner_not_found" || !row.resolved_owner_user_id) {
        throw new ForbiddenError(
          "Target workspace or account owner does not exist or does not match",
          { code: "ENTITLEMENT_TARGET_UNKNOWN" },
        );
      }

      const responseBody: EntitlementHookResponseDto = {
        status: row.outcome,
        ownerUserId: row.resolved_owner_user_id,
        revision: row.saved_revision ?? "0",
        planCode: row.saved_plan_code ?? "trial",
        grantStatus: isGrantStatus(row.saved_status)
          ? row.saved_status
          : "active",
        expiresAt: toInstantOrNull(row.saved_expires_at),
        graceUntil: toInstantOrNull(row.saved_grace_until),
        maxOwnedWorkspaces: row.saved_max_owned_workspaces,
        limits: {
          members: row.saved_max_members_per_workspace,
          connections: row.saved_max_connections,
          storageBytes: row.saved_max_storage_bytes,
        },
      };

      reply.header("x-request-id", request.id);
      return reply.code(202).send(responseBody);
    },
  );
}

// =============================================================================
// Account Writability, Strict Read-Only Grace Allowlist & Account-Scoped Quotas
// =============================================================================

export type GrantPauseReason = "account_suspended" | "account_expired";

/**
 * Returns the pause reason if a resolved grant is suspended or expired as of
 * `now`, or `null` when writes and background jobs are permitted.
 * Default self-host grants (`status === undefined && expiresAt === null`)
 * always return `null`.
 */
export function getGrantPauseReason(
  grant: Grant,
  now: Date = new Date(),
): GrantPauseReason | null {
  if (grant.status === "suspended") {
    return "account_suspended";
  }
  if (grant.status === "expired") {
    return "account_expired";
  }
  if (grant.expiresAt !== null) {
    const expiresMs = Date.parse(grant.expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs <= now.getTime()) {
      return "account_expired";
    }
  }
  return null;
}

/**
 * Enforces that an account grant is writable. Throws `ForbiddenError` with:
 * - `WORKSPACE_SUSPENDED` when `grant.status === "suspended"`
 * - `WORKSPACE_TRIAL_EXPIRED` when `grant.status === "expired"` or `grant.expiresAt <= now`
 *
 * Clean no-op in default self-host mode (`SelfHostEntitlementProvider`).
 */
export function assertAccountWritable(
  grant: Grant,
  now: Date = new Date(),
): void {
  const pauseReason = getGrantPauseReason(grant, now);
  if (pauseReason === "account_suspended") {
    throw new ForbiddenError(
      "Workspace account is suspended; reads, exports, and account deletion remain available",
      { code: "WORKSPACE_SUSPENDED" },
    );
  }
  if (pauseReason === "account_expired") {
    throw new ForbiddenError(
      "Workspace trial or subscription has expired; account is in read-only grace mode",
      { code: "WORKSPACE_TRIAL_EXPIRED" },
    );
  }
}

/**
 * Resolves the workspace's effective grant via `provider`, enforces
 * `assertAccountWritable`, and returns the resolved grant.
 */
export async function assertWorkspaceWritable(
  workspaceId: Id,
  provider: EntitlementProvider,
  now: Date = new Date(),
): Promise<Grant> {
  const grant = await provider.get(workspaceId);
  assertAccountWritable(grant, now);
  return grant;
}

const READ_ONLY_SAFE_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
]);

const READ_ONLY_ALLOWED_POST_PATHS: ReadonlySet<string> = new Set([
  "/api/v1/workspaces/switch",
  "/api/v1/household/leave",
  "/api/v1/household/invites/accept",
  "/api/v1/emergency/export",
  "/api/v1/emergency/export/age",
  "/api/v1/emergency/bundle",
  "/api/v1/accountant-pack",
  "/api/v1/business/accountant-pack",
  "/api/v1/mcp",
  "/api/v1/hooks/entitlements",
  "/api/security/reauthenticate",
]);

const READ_ONLY_DOCUMENT_TICKET_RE = /^\/api\/v1\/documents\/[^/]+\/ticket$/;
const READ_ONLY_HOUSEHOLD_MEMBER_ROLE_RE =
  /^\/api\/v1\/household\/members\/[^/]+$/;

function normalizeRoutePathForReadOnlyCheck(urlPath: string): string {
  const withoutQuery = (urlPath.split("?")[0] ?? urlPath).trim();
  const stripped =
    withoutQuery.length > 1 ? withoutQuery.replace(/\/+$/, "") : withoutQuery;
  if (
    stripped.startsWith("/api/") ||
    stripped === "/api" ||
    stripped === "/"
  ) {
    return stripped;
  }
  return stripped.startsWith("/") ? `/api/v1${stripped}` : `/api/v1/${stripped}`;
}

/**
 * Explicit Zero Data Hostage allowlist for expired/suspended read-only grace
 * mode. Allows all GET/HEAD/OPTIONS/DELETE requests (normal auth/RLS/dependency
 * checks still apply), auth/reauth, workspace switching, household leave,
 * narrow ownership-transfer promotion (`PATCH /api/v1/household/members/:userId`,
 * further gated in `household.ts` strictly to `role === "owner"`), read-only MCP,
 * document download ticket issuance, and all export routes (`POST` & `GET`).
 */
export function isReadOnlyAllowedRoute(
  method: string,
  urlPath: string,
): boolean {
  const upperMethod = method.trim().toUpperCase();
  if (READ_ONLY_SAFE_METHODS.has(upperMethod)) {
    return true;
  }

  const normalizedPath = normalizeRoutePathForReadOnlyCheck(urlPath);

  if (
    normalizedPath === "/api/auth" ||
    normalizedPath.startsWith("/api/auth/") ||
    normalizedPath === "/api/security/reauthenticate"
  ) {
    return true;
  }

  if (upperMethod === "DELETE") {
    return true;
  }

  if (upperMethod === "PATCH") {
    return READ_ONLY_HOUSEHOLD_MEMBER_ROLE_RE.test(normalizedPath);
  }

  if (upperMethod === "POST") {
    if (READ_ONLY_ALLOWED_POST_PATHS.has(normalizedPath)) {
      return true;
    }
    if (READ_ONLY_DOCUMENT_TICKET_RE.test(normalizedPath)) {
      return true;
    }
  }

  return false;
}

/**
 * Serializes per `ownerUserId` via `pg_advisory_xact_lock` inside the caller's
 * bootstrap transaction, sums active document storage across ALL workspaces
 * owned by `ownerUserId`, and rejects overflow with `403 STORAGE_QUOTA_EXCEEDED`.
 */
export async function assertStorageQuota(
  tx: BootstrapClient,
  ownerUserId: Id,
  incomingBytes: bigint,
  limitBytes: bigint | null,
): Promise<void> {
  if (limitBytes === null) {
    return;
  }
  if (!isUuid(ownerUserId)) {
    throw new ForbiddenError("Account storage quota owner is invalid", {
      code: "STORAGE_QUOTA_EXCEEDED",
    });
  }
  const safeIncoming = incomingBytes < 0n ? 0n : incomingBytes;
  const res = await tx.query<{ used_bytes: string }>(
    `SELECT app_bootstrap.lock_and_get_account_storage_bytes($1::uuid)::text AS used_bytes`,
    [ownerUserId],
  );
  const usedBytes = BigInt(res.rows[0]?.used_bytes ?? "0");
  if (usedBytes + safeIncoming > limitBytes) {
    throw new ForbiddenError(
      "Account document storage quota exceeded across owned workspaces",
      { code: "STORAGE_QUOTA_EXCEEDED" },
    );
  }
}

export interface StorageQuotaLockParams {
  readonly bootstrapDb?: BootstrapDb;
  readonly ownerUserId?: Id;
  readonly incomingBytes: bigint;
  readonly limitBytes: bigint | null;
}

export interface LockedAccountStorageBudget {
  readonly usedBytes: bigint;
  readonly limitBytes: bigint;
  readonly bootstrapClient: BootstrapClient;
}

/**
 * Acquires the owner-account storage advisory lock inside a bootstrap
 * transaction, reads the exact current cross-workspace storage usage, and
 * holds the lock across `fn(budget)` (used by batch operations like portable
 * archive restore and shared settlement receipt copies).
 *
 * Fail-closed: if `limitBytes !== null`, `ownerUserId` MUST be a valid UUID.
 */
export async function withLockedAccountStorageBudget<T>(
  params: {
    readonly bootstrapDb?: BootstrapDb;
    readonly ownerUserId?: Id;
    readonly limitBytes: bigint | null;
  },
  fn: (budget: LockedAccountStorageBudget | null) => Promise<T>,
): Promise<T> {
  if (params.limitBytes === null) {
    return await fn(null);
  }
  if (!params.ownerUserId || !isUuid(params.ownerUserId)) {
    throw new ForbiddenError(
      "Account storage quota owner is missing or invalid",
      { code: "STORAGE_QUOTA_EXCEEDED" },
    );
  }
  return await withBootstrapTx(params.bootstrapDb, async (bootClient) => {
    const res = await bootClient.query<{ used_bytes: string }>(
      `SELECT app_bootstrap.lock_and_get_account_storage_bytes($1::uuid)::text AS used_bytes`,
      [params.ownerUserId],
    );
    const usedBytes = BigInt(res.rows[0]?.used_bytes ?? "0");
    return await fn({
      usedBytes,
      limitBytes: params.limitBytes!,
      bootstrapClient: bootClient,
    });
  });
}

/**
 * Acquires the owner-account storage advisory lock inside a bootstrap
 * transaction, enforces `assertStorageQuota`, and holds the lock across `fn()`
 * (the scoped document insert + commit) so concurrent uploads across `personal`,
 * `household`, and `business` workspaces cannot race past `limitBytes`.
 *
 * Fail-closed: if `limitBytes !== null`, `ownerUserId` MUST be a valid UUID.
 */
export async function withStorageQuotaLock<T>(
  params: StorageQuotaLockParams,
  fn: () => Promise<T>,
): Promise<T> {
  if (params.limitBytes === null) {
    return await fn();
  }
  if (!params.ownerUserId || !isUuid(params.ownerUserId)) {
    throw new ForbiddenError(
      "Account storage quota owner is missing or invalid",
      { code: "STORAGE_QUOTA_EXCEEDED" },
    );
  }
  return await withBootstrapTx(params.bootstrapDb, async (bootClient) => {
    await assertStorageQuota(
      bootClient,
      params.ownerUserId!,
      params.incomingBytes,
      params.limitBytes,
    );
    return await fn();
  });
}

interface AccountWorkspaceQuotaRow {
  owned_workspace_count: number;
  has_entitlement: boolean;
  status: string | null;
  expires_at: Date | string | null;
  max_owned_workspaces: number | null;
  default_max_owned_workspaces: number | null;
  earliest_workspace_created_at: Date | string | null;
  default_trial_days: number | null;
}

export interface AssertCanCreateOwnedWorkspaceOptions {
  readonly maxOwnedWorkspaces?: number | null;
  readonly failClosedDefault?: number | null;
  readonly checkAccountWritable?: boolean;
  readonly requireAccountEntitlement?: boolean;
  readonly fallbackTrialDays?: number | null;
  readonly fallbackGraceDays?: number | null;
  readonly fallbackMaxOwnedWorkspaces?: number | null;
  readonly fallbackMaxMembers?: bigint | null;
  readonly fallbackMaxStorageBytes?: bigint | null;
  readonly now?: Date;
}

/**
 * Serializes per `ownerUserId` via `pg_advisory_xact_lock` inside the caller's
 * bootstrap workspace-creation transaction and verifies that creating another
 * owned workspace will not exceed `maxOwnedWorkspaces`.
 * When `requireAccountEntitlement` is true (`local_grants` mode), atomically
 * promotes an invited-only member (zero `account_entitlements`, zero owned
 * workspaces) to a registered owner under `tresorium_registration_cap` +
 * `tresorium_account_lifecycle`, rejecting with `403 REGISTRATION_CLOSED` or
 * `403 REGISTRATION_CAP_REACHED` if registration is closed or at capacity.
 * Throws `ForbiddenError` with code `MAX_WORKSPACES_PER_ACCOUNT`.
 */
export async function assertCanCreateOwnedWorkspace(
  tx: BootstrapClient,
  ownerUserId: Id,
  options: AssertCanCreateOwnedWorkspaceOptions = {},
): Promise<void> {
  if (!isUuid(ownerUserId)) {
    throw new ForbiddenError("Invalid account owner identifier", {
      code: "INVALID_USER",
    });
  }

  if (options.requireAccountEntitlement) {
    const promoteRes = await tx.query<{ outcome: string }>(
      `SELECT app_bootstrap.ensure_owner_entitlement_for_workspace_creation(
         $1::uuid,
         $2::integer,
         $3::integer,
         $4::integer,
         $5::bigint,
         $6::bigint
       ) AS outcome`,
      [
        ownerUserId,
        options.fallbackTrialDays ?? null,
        options.fallbackGraceDays ?? null,
        options.fallbackMaxOwnedWorkspaces ?? null,
        options.fallbackMaxMembers !== undefined &&
        options.fallbackMaxMembers !== null
          ? options.fallbackMaxMembers.toString()
          : null,
        options.fallbackMaxStorageBytes !== undefined &&
        options.fallbackMaxStorageBytes !== null
          ? options.fallbackMaxStorageBytes.toString()
          : null,
      ],
    );
    const outcome = promoteRes.rows[0]?.outcome ?? "user_not_found";
    if (outcome === "registration_closed") {
      throw new ForbiddenError(
        "New account registration is currently closed",
        { code: "REGISTRATION_CLOSED" },
      );
    }
    if (outcome === "registration_cap_reached") {
      throw new ForbiddenError(
        "Early access registration capacity has been reached",
        { code: "REGISTRATION_CAP_REACHED" },
      );
    }
    if (outcome === "user_not_found") {
      throw new ForbiddenError("Account not found", {
        code: "ACCOUNT_NOT_FOUND",
      });
    }
  }

  const res = await tx.query<AccountWorkspaceQuotaRow>(
    `SELECT
       owned_workspace_count,
       has_entitlement,
       status,
       expires_at,
       max_owned_workspaces,
       default_max_owned_workspaces,
       earliest_workspace_created_at,
       default_trial_days
     FROM app_bootstrap.lock_and_get_account_workspace_quota($1::uuid)`,
    [ownerUserId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new ForbiddenError("Unable to evaluate account workspace quota", {
      code: "MAX_WORKSPACES_PER_ACCOUNT",
    });
  }

  if (options.checkAccountWritable) {
    const now = options.now ?? new Date();
    if (row.has_entitlement) {
      const status: GrantStatus = isGrantStatus(row.status)
        ? row.status
        : "expired";
      assertAccountWritable(
        {
          revision: 0n,
          status,
          expiresAt: toInstantOrNull(row.expires_at),
          limits: { members: null, connections: null, storageBytes: null },
        },
        now,
      );
    } else if (
      options.failClosedDefault !== undefined &&
      options.failClosedDefault !== null &&
      row.earliest_workspace_created_at !== null
    ) {
      const createdAtMs =
        row.earliest_workspace_created_at instanceof Date
          ? row.earliest_workspace_created_at.getTime()
          : Date.parse(String(row.earliest_workspace_created_at));
      if (Number.isFinite(createdAtMs)) {
        const trialDays =
          row.default_trial_days !== null && row.default_trial_days >= 1
            ? row.default_trial_days
            : DEFAULT_FAIL_CLOSED_TRIAL_DAYS;
        const expiresAtIso = new Date(
          createdAtMs + trialDays * MS_PER_DAY,
        ).toISOString();
        assertAccountWritable(
          {
            revision: 0n,
            status: "active",
            expiresAt: expiresAtIso,
            limits: { members: null, connections: null, storageBytes: null },
          },
          now,
        );
      }
    }
  }

  const effectiveLimit =
    options.maxOwnedWorkspaces !== undefined
      ? options.maxOwnedWorkspaces
      : row.has_entitlement
        ? row.max_owned_workspaces
        : (row.default_max_owned_workspaces ??
          options.failClosedDefault ??
          null);

  if (
    effectiveLimit !== null &&
    Number(row.owned_workspace_count) >= effectiveLimit
  ) {
    throw new ForbiddenError(
      `Account has reached the maximum number of owned workspaces (${effectiveLimit})`,
      { code: "MAX_WORKSPACES_PER_ACCOUNT" },
    );
  }
}

export const assertOwnedWorkspaceQuota = assertCanCreateOwnedWorkspace;

// =============================================================================
// Loopback/JWS Operator Metadata & Control API (/api/v1/operator/*)
// =============================================================================

interface OperatorOverviewRow {
  registration_mode: string;
  max_accounts: number | null;
  default_trial_days: number | null;
  default_grace_days: number | null;
  default_max_owned_workspaces: number | null;
  default_max_members: string | null;
  default_max_storage_bytes: string | null;
  settings_updated_at: Date | string;
  used_accounts: string;
  verified_owner_accounts: string;
  active_accounts: string;
  expiring_soon_accounts: string;
  expired_grace_accounts: string;
  past_grace_accounts: string;
  suspended_accounts: string;
  unverified_pending_users: string;
  updates_opt_in_count: string;
  total_storage_bytes_used: string;
}

interface UpdatedOperatorSettingsRow {
  registration_mode: string;
  max_accounts: number | null;
  default_trial_days: number | null;
  default_grace_days: number | null;
  default_max_owned_workspaces: number | null;
  default_max_members: string | null;
  default_max_storage_bytes: string | null;
  updated_at: Date | string;
  used_accounts: string;
}

interface OperatorAccountRow {
  user_id: string;
  email: string;
  name: string | null;
  email_verified: boolean;
  created_at: Date | string;
  signup_locale: string | null;
  terms_version: string | null;
  terms_accepted_at: Date | string | null;
  updates_opt_in: boolean;
  updates_opt_in_at: Date | string | null;
  owned_workspace_count: number;
  total_members: number;
  storage_bytes_used: string;
  effective_status: string;
  plan_code: string;
  grant_status: string;
  revision: string;
  expires_at: Date | string | null;
  grace_until: Date | string | null;
  max_owned_workspaces: number | null;
  max_members_per_workspace: string | null;
  max_connections: string | null;
  max_storage_bytes: string | null;
  expiry_notice_14d_sent_at: Date | string | null;
  purge_notice_30d_sent_at: Date | string | null;
  purge_notice_7d_sent_at: Date | string | null;
  grant_updated_at: Date | string;
}

function isOperatorEffectiveStatus(
  value: unknown,
): value is OperatorEffectiveStatusDto {
  return (
    value === "active" ||
    value === "expiring_soon" ||
    value === "expired" ||
    value === "past_grace" ||
    value === "suspended"
  );
}

function toRequiredInstant(value: Date | string): Instant {
  return toInstantOrNull(value) ?? new Date(0).toISOString();
}

function mapOperatorSettingsAndSlots(row: {
  registration_mode: string;
  max_accounts: number | null;
  default_trial_days: number | null;
  default_grace_days: number | null;
  default_max_owned_workspaces: number | null;
  default_max_members: string | null;
  default_max_storage_bytes: string | null;
  updated_at: Date | string;
  used_accounts: string;
}): {
  readonly settings: OperatorRuntimeSettingsDto;
  readonly slots: OperatorSlotsSummaryDto;
} {
  const mode: "open" | "closed" =
    row.registration_mode === "closed" ? "closed" : "open";
  const maxAccounts =
    row.max_accounts !== null && row.max_accounts !== undefined
      ? Number(row.max_accounts)
      : null;
  const usedAccounts = Number(row.used_accounts ?? "0");
  const remainingSlots =
    maxAccounts === null ? null : Math.max(0, maxAccounts - usedAccounts);
  const open =
    mode === "open" && (maxAccounts === null || usedAccounts < maxAccounts);

  return {
    settings: {
      registrationMode: mode,
      maxAccounts,
      defaultTrialDays:
        row.default_trial_days !== null && row.default_trial_days !== undefined
          ? Number(row.default_trial_days)
          : null,
      defaultGraceDays:
        row.default_grace_days !== null && row.default_grace_days !== undefined
          ? Number(row.default_grace_days)
          : null,
      defaultMaxOwnedWorkspaces:
        row.default_max_owned_workspaces !== null &&
        row.default_max_owned_workspaces !== undefined
          ? Number(row.default_max_owned_workspaces)
          : null,
      defaultMaxMembers: row.default_max_members ?? null,
      defaultMaxStorageBytes: row.default_max_storage_bytes ?? null,
      updatedAt: toRequiredInstant(row.updated_at),
    },
    slots: {
      mode,
      open,
      maxAccounts,
      usedAccounts,
      remainingSlots,
    },
  };
}

const OPERATOR_ACCOUNTS_KNOWN_QUERY_KEYS: ReadonlySet<string> = new Set([
  "status",
  "search",
  "updatesOptIn",
  "limit",
  "offset",
]);

function normalizeOperatorAccountsQueryInput(
  rawQuery: unknown,
): Record<string, unknown> {
  if (!rawQuery || typeof rawQuery !== "object" || Array.isArray(rawQuery)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(
    rawQuery as Record<string, unknown>,
  )) {
    if (value === "" && OPERATOR_ACCOUNTS_KNOWN_QUERY_KEYS.has(key)) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Registers the loopback/JWS-authenticated Operator Metadata & Control API:
 *   - `GET /api/v1/operator/overview`
 *   - `PATCH /api/v1/operator/settings`
 *   - `GET /api/v1/operator/accounts`
 *
 * Mounted ONLY when `TRESORIUM_OPERATOR_JWS_PUBLIC_KEY` is configured.
 * Strictly zero financial data: queries only metadata tables via pinned
 * `app_bootstrap` SECURITY DEFINER helpers.
 */
export function registerOperatorRoutes(
  app: FastifyInstance,
  deps: OperatorRoutesDeps,
): void {
  const preParsing = createOperatorJwsPreParsingHook(deps.keyring, {
    ...(deps.maxBodyBytes !== undefined
      ? { maxBodyBytes: deps.maxBodyBytes }
      : {}),
    ...(deps.allowedCidrs !== undefined
      ? { allowedCidrs: deps.allowedCidrs }
      : {}),
  });

  app.get(
    "/api/v1/operator/overview",
    {
      preParsing,
    },
    async (request, reply) => {
      getVerifiedOperatorRequest(request);
      const nowIso = (deps.now ? deps.now() : new Date()).toISOString();

      const row = await withBootstrapTx(deps.bootstrapDb, async (client) => {
        const res = await client.query<OperatorOverviewRow>(
          `SELECT
             registration_mode,
             max_accounts,
             default_trial_days,
             default_grace_days,
             default_max_owned_workspaces,
             default_max_members::text AS default_max_members,
             default_max_storage_bytes::text AS default_max_storage_bytes,
             settings_updated_at,
             used_accounts::text AS used_accounts,
             verified_owner_accounts::text AS verified_owner_accounts,
             active_accounts::text AS active_accounts,
             expiring_soon_accounts::text AS expiring_soon_accounts,
             expired_grace_accounts::text AS expired_grace_accounts,
             past_grace_accounts::text AS past_grace_accounts,
             suspended_accounts::text AS suspended_accounts,
             unverified_pending_users::text AS unverified_pending_users,
             updates_opt_in_count::text AS updates_opt_in_count,
             total_storage_bytes_used::text AS total_storage_bytes_used
           FROM app_bootstrap.get_operator_overview($1::timestamptz)`,
          [nowIso],
        );
        return res.rows[0] ?? null;
      });

      if (!row) {
        throw new Error("get_operator_overview returned no result row");
      }

      const { settings, slots } = mapOperatorSettingsAndSlots({
        registration_mode: row.registration_mode,
        max_accounts: row.max_accounts,
        default_trial_days: row.default_trial_days,
        default_grace_days: row.default_grace_days,
        default_max_owned_workspaces: row.default_max_owned_workspaces,
        default_max_members: row.default_max_members,
        default_max_storage_bytes: row.default_max_storage_bytes,
        updated_at: row.settings_updated_at,
        used_accounts: row.used_accounts,
      });

      const body: OperatorOverviewResponseDto =
        OperatorOverviewResponseSchema.parse({
          settings,
          counts: {
            verifiedOwnerAccounts: Number(row.verified_owner_accounts ?? "0"),
            activeAccounts: Number(row.active_accounts ?? "0"),
            expiringSoonAccounts: Number(row.expiring_soon_accounts ?? "0"),
            expiredGraceAccounts: Number(row.expired_grace_accounts ?? "0"),
            pastGraceAccounts: Number(row.past_grace_accounts ?? "0"),
            suspendedAccounts: Number(row.suspended_accounts ?? "0"),
            unverifiedPendingUsers: Number(row.unverified_pending_users ?? "0"),
            updatesOptInCount: Number(row.updates_opt_in_count ?? "0"),
            totalStorageBytesUsed: row.total_storage_bytes_used ?? "0",
          },
          slots,
        });

      reply.header("x-request-id", request.id);
      reply.header("cache-control", "no-store");
      return reply.code(200).send(body);
    },
  );

  app.patch(
    "/api/v1/operator/settings",
    {
      preParsing,
    },
    async (request, reply) => {
      getVerifiedOperatorRequest(request);
      const parsed = PatchOperatorSettingsBodySchema.safeParse(request.body);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0];
        throw new DomainError(
          firstIssue
            ? `Invalid operator settings payload: ${firstIssue.path.join(".") || "body"} ${firstIssue.message}`
            : "Invalid operator settings payload",
          { statusCode: 400, code: "INVALID_OPERATOR_SETTINGS_PAYLOAD" },
        );
      }

      const payload = parsed.data;
      const hasRegistrationMode = payload.registrationMode !== undefined;
      const hasMaxAccounts = payload.maxAccounts !== undefined;
      const hasDefaultTrialDays = payload.defaultTrialDays !== undefined;
      const hasDefaultGraceDays = payload.defaultGraceDays !== undefined;
      const hasDefaultMaxOwnedWorkspaces =
        payload.defaultMaxOwnedWorkspaces !== undefined;
      const hasDefaultMaxMembers = payload.defaultMaxMembers !== undefined;
      const hasDefaultMaxStorageBytes =
        payload.defaultMaxStorageBytes !== undefined;

      const defaultMaxMembersValue =
        hasDefaultMaxMembers && payload.defaultMaxMembers !== null
          ? BigInt(payload.defaultMaxMembers!).toString()
          : null;
      const defaultMaxStorageBytesValue =
        hasDefaultMaxStorageBytes && payload.defaultMaxStorageBytes !== null
          ? BigInt(payload.defaultMaxStorageBytes!).toString()
          : null;

      let row: UpdatedOperatorSettingsRow | null;
      try {
        row = await withBootstrapTx(deps.bootstrapDb, async (client) => {
          const res = await client.query<UpdatedOperatorSettingsRow>(
            `SELECT
               registration_mode,
               max_accounts,
               default_trial_days,
               default_grace_days,
               default_max_owned_workspaces,
               default_max_members::text AS default_max_members,
               default_max_storage_bytes::text AS default_max_storage_bytes,
               updated_at,
               used_accounts::text AS used_accounts
             FROM app_bootstrap.update_operator_runtime_settings(
               $1::text,
               $2::boolean,
               $3::integer,
               $4::boolean,
               $5::integer,
               $6::boolean,
               $7::integer,
               $8::boolean,
               $9::integer,
               $10::boolean,
               $11::bigint,
               $12::boolean,
               $13::bigint,
               $14::boolean
             )`,
            [
              hasRegistrationMode ? (payload.registrationMode ?? null) : null,
              hasRegistrationMode,
              hasMaxAccounts ? (payload.maxAccounts ?? null) : null,
              hasMaxAccounts,
              hasDefaultTrialDays ? (payload.defaultTrialDays ?? null) : null,
              hasDefaultTrialDays,
              hasDefaultGraceDays ? (payload.defaultGraceDays ?? null) : null,
              hasDefaultGraceDays,
              hasDefaultMaxOwnedWorkspaces
                ? (payload.defaultMaxOwnedWorkspaces ?? null)
                : null,
              hasDefaultMaxOwnedWorkspaces,
              defaultMaxMembersValue,
              hasDefaultMaxMembers,
              defaultMaxStorageBytesValue,
              hasDefaultMaxStorageBytes,
            ],
          );
          return res.rows[0] ?? null;
        });
      } catch (err) {
        const pgCode =
          err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code)
            : undefined;
        if (pgCode === "22003" || pgCode === "22023" || pgCode === "23514") {
          throw new DomainError(
            "Operator settings values violate schema constraints or numeric bounds",
            {
              statusCode: 400,
              code: "INVALID_OPERATOR_SETTINGS_PAYLOAD",
              cause: err,
            },
          );
        }
        throw err;
      }

      if (!row) {
        throw new Error(
          "update_operator_runtime_settings returned no result row",
        );
      }

      const body: PatchOperatorSettingsResponseDto =
        PatchOperatorSettingsResponseSchema.parse(
          mapOperatorSettingsAndSlots(row),
        );

      reply.header("x-request-id", request.id);
      reply.header("cache-control", "no-store");
      return reply.code(200).send(body);
    },
  );

  app.get(
    "/api/v1/operator/accounts",
    {
      preParsing,
    },
    async (request, reply) => {
      getVerifiedOperatorRequest(request);
      const normalizedQuery = normalizeOperatorAccountsQueryInput(
        request.query,
      );
      const parsed = OperatorAccountsQuerySchema.safeParse(normalizedQuery);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0];
        throw new DomainError(
          firstIssue
            ? `Invalid operator accounts query: ${firstIssue.path.join(".") || "query"} ${firstIssue.message}`
            : "Invalid operator accounts query",
          { statusCode: 400, code: "INVALID_OPERATOR_ACCOUNTS_QUERY" },
        );
      }

      const query = parsed.data;
      const status = query.status ?? "all";
      const search = query.search?.trim() ? query.search.trim() : null;
      const updatesOptIn =
        query.updatesOptIn === "true"
          ? true
          : query.updatesOptIn === "false"
            ? false
            : null;
      const limit = query.limit !== undefined ? Number(query.limit) : 50;
      const offset = query.offset !== undefined ? Number(query.offset) : 0;
      const nowIso = (deps.now ? deps.now() : new Date()).toISOString();

      const { total, rows } = await withBootstrapTx(
        deps.bootstrapDb,
        async (client) => {
          const countRes = await client.query<{ total: string }>(
            `SELECT app_bootstrap.count_operator_accounts(
               $1::text,
               $2::text,
               $3::boolean,
               $4::timestamptz
             )::text AS total`,
            [status, search, updatesOptIn, nowIso],
          );
          const listRes = await client.query<OperatorAccountRow>(
            `SELECT
               user_id::text AS user_id,
               email,
               name,
               email_verified,
               created_at,
               signup_locale,
               terms_version,
               terms_accepted_at,
               updates_opt_in,
               updates_opt_in_at,
               owned_workspace_count,
               total_members,
               storage_bytes_used::text AS storage_bytes_used,
               effective_status,
               plan_code,
               grant_status,
               revision::text AS revision,
               expires_at,
               grace_until,
               max_owned_workspaces,
               max_members_per_workspace::text AS max_members_per_workspace,
               max_connections::text AS max_connections,
               max_storage_bytes::text AS max_storage_bytes,
               expiry_notice_14d_sent_at,
               purge_notice_30d_sent_at,
               purge_notice_7d_sent_at,
               grant_updated_at
             FROM app_bootstrap.list_operator_accounts(
               $1::text,
               $2::text,
               $3::boolean,
               $4::integer,
               $5::integer,
               $6::timestamptz
             )`,
            [status, search, updatesOptIn, limit, offset, nowIso],
          );
          return {
            total: Number(countRes.rows[0]?.total ?? "0"),
            rows: listRes.rows,
          };
        },
      );

      const body: OperatorAccountsResponseDto =
        OperatorAccountsResponseSchema.parse({
          total,
          limit,
          offset,
          accounts: rows.map((row) => ({
            userId: row.user_id,
            email: row.email,
            name: row.name,
            emailVerified: row.email_verified === true,
            createdAt: toRequiredInstant(row.created_at),
            signupLocale: row.signup_locale,
            termsVersion: row.terms_version,
            termsAcceptedAt: toInstantOrNull(row.terms_accepted_at),
            updatesOptIn: row.updates_opt_in === true,
            updatesOptInAt: toInstantOrNull(row.updates_opt_in_at),
            ownedWorkspaceCount: Number(row.owned_workspace_count ?? 0),
            totalMembers: Number(row.total_members ?? 0),
            storageBytesUsed: row.storage_bytes_used ?? "0",
            effectiveStatus: isOperatorEffectiveStatus(row.effective_status)
              ? row.effective_status
              : "active",
            grant: {
              planCode: row.plan_code,
              status: isGrantStatus(row.grant_status)
                ? row.grant_status
                : "active",
              revision: row.revision ?? "0",
              expiresAt: toInstantOrNull(row.expires_at),
              graceUntil: toInstantOrNull(row.grace_until),
              maxOwnedWorkspaces: row.max_owned_workspaces,
              maxMembersPerWorkspace: row.max_members_per_workspace,
              maxConnections: row.max_connections,
              maxStorageBytes: row.max_storage_bytes,
              expiryNotice14dSentAt: toInstantOrNull(
                row.expiry_notice_14d_sent_at,
              ),
              purgeNotice30dSentAt: toInstantOrNull(
                row.purge_notice_30d_sent_at,
              ),
              purgeNotice7dSentAt: toInstantOrNull(row.purge_notice_7d_sent_at),
              updatedAt: toRequiredInstant(row.grant_updated_at),
            },
          })),
        });

      reply.header("x-request-id", request.id);
      reply.header("cache-control", "no-store");
      return reply.code(200).send(body);
    },
  );

  app.delete(
    "/api/v1/operator/accounts/:userId",
    {
      preParsing,
    },
    async (request, reply) => {
      getVerifiedOperatorRequest(request);
      const parsedParams = OperatorAccountUserIdParamsSchema.safeParse(
        request.params,
      );
      if (!parsedParams.success) {
        throw new DomainError("Invalid operator account userId (UUID required)", {
          statusCode: 400,
          code: "INVALID_OPERATOR_USER_ID",
        });
      }

      const rawUa = request.headers["user-agent"];
      const userAgent = Array.isArray(rawUa) ? rawUa[0] : rawUa;

      const result = await hardDeleteAccountForOperator(
        parsedParams.data.userId,
        {
          ...(deps.bootstrapDb ? { bootstrapDb: deps.bootstrapDb } : {}),
          ...(deps.documentStorage ? { storage: deps.documentStorage } : {}),
          ...(deps.auditDb ? { auditDb: deps.auditDb } : {}),
          ...(deps.auditEnabled !== undefined
            ? { auditEnabled: deps.auditEnabled }
            : {}),
          ...(deps.now ? { now: deps.now } : {}),
          ip: request.ip,
          userAgent: userAgent ?? null,
          logger: request.log,
        },
      );

      const body: OperatorDeleteAccountResponseDto =
        OperatorDeleteAccountResponseSchema.parse(result);

      reply.header("x-request-id", request.id);
      reply.header("cache-control", "no-store");
      return reply.code(200).send(body);
    },
  );
}
