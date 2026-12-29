import crypto from "node:crypto";
import dns from "node:dns";
import net from "node:net";
import tls from "node:tls";
import {
  type AiCloudProtocolProfileDto,
  type AiCloudProviderDto,
  type AiDisclosuresDto,
  type AiProviderModeDto,
  type AiPurposeDto,
  type AiSettingsResponseDto,
  AiSettingsResponseSchema,
  PutAiSettingsBodySchema,
  RevokeAiConsentBodySchema,
} from "@tresorium/contracts";
import {
  assertNoCardSecretsInText,
  ConflictError,
  type Ctx,
  DomainError,
  enabled,
  ForbiddenError,
  type Id,
  type ModuleKey,
  NotFoundError,
  type Scope,
  ValidationError,
} from "@tresorium/core";
import {
  registerAfterCommit,
  type ScopeDb,
  type Tx,
  withScope,
} from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Agent, type buildConnector, request as undiciRequest } from "undici";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "../audit.js";
import { registerV1Route } from "../routes.js";
import {
  type Envelope,
  type KekKeyring,
  open,
  seal,
} from "../vault.js";
import { readActiveMembershipEpoch } from "../visibility.js";

export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1" as const;
export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1" as const;
export const DEFAULT_GEMINI_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta" as const;
export const DEFAULT_AI_TIMEOUT_MS = 30_000;
export const MAX_AI_TIMEOUT_MS = 30_000;
export const MAX_AI_RESPONSE_BYTES = 1_048_576; // 1 MiB
export const LOCAL_AI_ORIGIN_ENV = "TRESORIUM_LOCAL_AI_ORIGIN" as const;
export const LOCAL_AI_PROFILE_ENV_NAME = "TRESORIUM_LOCAL_AI_PROFILE" as const;
export const DEFAULT_LOCAL_AI_PROFILE_NAME = "openai_responses_strict" as const;
export const DEFAULT_AI_REQUEST_PATH = "/chat/completions" as const;
export const DEFAULT_LOCAL_AI_REQUEST_PATH = "/v1/chat/completions" as const;

/**
 * Migration 019 (`public.ai_settings`) opt-in consents govern strictly outbound
 * LLM transport (`receipt_ocr`, `category_suggestions`, `bank_pdf_preview`,
 * `assistant`) and remain completely independent of scoped `read:finance` PATs
 * used by the built-in read-only MCP endpoint (`/api/v1/mcp`).
 */
export const AI_TRANSPORT_CONSENTS_INDEPENDENT_OF_MCP_PAT = true as const;

export type AiPurpose = AiPurposeDto;
export type AiProviderMode = AiProviderModeDto;
export type AiCloudProvider = AiCloudProviderDto;
export type AiCloudProtocolProfile = AiCloudProtocolProfileDto;

export function resolveDefaultCloudBaseUrl(
  cloudProvider: AiCloudProvider | null,
): string | null {
  switch (cloudProvider) {
    case "openai":
    case null:
      return DEFAULT_OPENAI_BASE_URL;
    case "anthropic":
      return DEFAULT_ANTHROPIC_BASE_URL;
    case "gemini":
      return DEFAULT_GEMINI_BASE_URL;
    case "openai_compatible":
      return null;
  }
}

export function resolveDefaultCloudProtocolProfile(
  cloudProvider: AiCloudProvider | null,
): AiCloudProtocolProfile | null {
  switch (cloudProvider) {
    case "anthropic":
      return "anthropic_messages";
    case "gemini":
      return "gemini_generate_content";
    case "openai":
    case "openai_compatible":
      return "openai_responses";
    case null:
      return null;
  }
}

export function isCloudProtocolProfileCompatible(
  cloudProvider: AiCloudProvider | null,
  profile: AiCloudProtocolProfile | null,
): boolean {
  if (profile === null) return true;
  if (cloudProvider === "anthropic") return profile === "anthropic_messages";
  if (cloudProvider === "gemini") return profile === "gemini_generate_content";
  return (
    profile === "openai_responses" || profile === "openai_chat_completions"
  );
}

export type AiTransportErrorCode =
  | "AI_CONSENT_REQUIRED"
  | "AI_KEY_MISSING"
  | "AI_KEY_ROTATION_REQUIRED"
  | "AI_CAPABILITY_UNSUPPORTED"
  | "AI_LOCAL_ENGINE_UNCONFIGURED"
  | "AI_URL_FORBIDDEN"
  | "AI_SSRF_BLOCKED"
  | "AI_DNS_RESOLUTION_FAILED"
  | "AI_PEER_IP_MISMATCH"
  | "AI_TLS_VERIFICATION_FAILED"
  | "AI_REDIRECT_FORBIDDEN"
  | "AI_TIMEOUT"
  | "AI_RESPONSE_TOO_LARGE"
  | "AI_UPSTREAM_HTTP_ERROR"
  | "AI_UPSTREAM_ERROR";

const SENSITIVE_ERROR_PATTERN =
  /(?:bearer\s+\S+|sk-[a-z0-9_-]{8,}|authorization\s*[:=]\s*\S+|api[_-]?key\s*[:=]\s*\S+)/gi;

function sanitizeAiErrorMessage(raw: string): string {
  return raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
    .replace(SENSITIVE_ERROR_PATTERN, "[redacted]")
    .trim()
    .slice(0, 300);
}

export class AiTransportError extends DomainError {
  override readonly code: AiTransportErrorCode;

  constructor(
    message: string,
    options: {
      readonly statusCode: number;
      readonly code: AiTransportErrorCode;
      readonly cause?: unknown;
    },
  ) {
    super(sanitizeAiErrorMessage(message), {
      statusCode: options.statusCode,
      code: options.code,
      cause: options.cause,
    });
    this.code = options.code;
  }
}

export interface AiDnsAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type AiDnsLookupFn = (hostname: string) => Promise<readonly AiDnsAddress[]>;

export interface AiTransportAuditMetadata {
  readonly purpose: AiPurpose | null;
  readonly providerMode: AiProviderMode;
  readonly targetHost: string | null;
  readonly modelName: string | null;
  readonly outcome: AuditResult;
  readonly requestBytes: number;
  readonly responseBytes: number;
}

export interface AiTransportContext extends Ctx {
  readonly purpose?: AiPurpose;
  readonly path?: string;
  readonly method?: "POST" | "GET";
  readonly contentType?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface AiFetchOptions {
  readonly purpose?: AiPurpose;
  readonly path?: string;
  readonly method?: "POST" | "GET";
  readonly contentType?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly pool?: ScopeDb;
  readonly expectedEpoch?: bigint;
  readonly requiredModule?: ModuleKey;
  readonly expectedSettingsRevision?: bigint;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
  readonly localAiOrigin?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
  readonly dnsLookup?: AiDnsLookupFn;
  readonly tlsCa?: string | Buffer | readonly (string | Buffer)[];
  readonly onAuditMetadata?: (meta: AiTransportAuditMetadata) => void;
  readonly logger?: { info(obj: Record<string, unknown>, msg: string): void };
  /**
   * Programmatic test hook ONLY (never populated from HTTP or environment) for
   * routing a validated public IP to an ephemeral local TLS test server.
   */
  readonly testDialOverride?: (
    pinnedIp: string,
    port: number,
  ) => { readonly host: string; readonly port: number };
  /**
   * Programmatic test hook ONLY for inspecting/overriding raw `tls.connect`
   * while keeping production peer-IP and TLS verification active.
   */
  readonly connectTlsSocket?: (opts: tls.ConnectionOptions) => tls.TLSSocket;
}

export interface RegisterAiSettingsRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly localAiOrigin?: string;
  readonly localAiProfile?: string;
}

export interface CanonicalIp {
  readonly ip: string;
  readonly family: 4 | 6;
  readonly bits: bigint;
}

export interface ParsedOperatorLocalOrigin {
  readonly url: URL;
  readonly origin: string;
  readonly host: string;
}

// =============================================================================
// 1. OWASP SSRF IP Classification (Bit-Exact IPv4 & IPv6 CIDR Validation)
// =============================================================================

const STRICT_IPV4_RE =
  /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;

function parseIpv4ToBigInt(ip: string): bigint | null {
  if (!STRICT_IPV4_RE.test(ip)) return null;
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    const n = Number.parseInt(part, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function parseIpv6ToBigInt(raw: string): bigint | null {
  if (raw.length === 0 || raw.includes("%") || raw.includes("[") || raw.includes("]")) {
    return null;
  }
  let working = raw.toLowerCase();

  // Handle trailing dotted-quad IPv4 notation (e.g. ::ffff:127.0.0.1, 64:ff9b::169.254.169.254)
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4Part = working.slice(lastColon + 1);
    const v4Bits = parseIpv4ToBigInt(v4Part);
    if (v4Bits === null) return null;
    const hi = Number((v4Bits >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4Bits & 0xffffn).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) return null;

  let hextets: string[];
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(":") : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(":") : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    hextets = working.split(":");
    if (hextets.length !== 8) return null;
  }

  if (hextets.length !== 8) return null;

  let bits = 0n;
  for (const h of hextets) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    const n = Number.parseInt(h, 16);
    bits = (bits << 16n) | BigInt(n);
  }
  return bits;
}

export function canonicalizeIp(rawIp: string): CanonicalIp | null {
  if (typeof rawIp !== "string" || rawIp.length === 0 || rawIp !== rawIp.trim()) {
    return null;
  }
  if (rawIp.includes("%") || rawIp.includes("[") || rawIp.includes("]")) {
    return null;
  }
  const family = net.isIP(rawIp);
  if (family === 4) {
    const bits = parseIpv4ToBigInt(rawIp);
    if (bits === null) return null;
    return { ip: rawIp, family: 4, bits };
  }
  if (family === 6) {
    const bits = parseIpv6ToBigInt(rawIp);
    if (bits === null) return null;
    return { ip: rawIp.toLowerCase(), family: 6, bits };
  }
  return null;
}

export function canonicalIpEqual(a: string, b: string): boolean {
  const ca = canonicalizeIp(a);
  const cb = canonicalizeIp(b);
  if (!ca || !cb) return false;
  return ca.family === cb.family && ca.bits === cb.bits;
}

function inCidr(bits: bigint, width: bigint, prefixBits: bigint, prefixLen: bigint): boolean {
  const shift = width - prefixLen;
  return (bits >> shift) === (prefixBits >> shift);
}

const BLOCKED_IPV4_CIDRS: ReadonlyArray<{
  readonly prefix: bigint;
  readonly len: bigint;
  readonly label: string;
}> = [
  { prefix: 0x00000000n, len: 8n, label: "0.0.0.0/8 (this network)" },
  { prefix: 0x0a000000n, len: 8n, label: "10.0.0.0/8 (RFC1918 private)" },
  { prefix: 0x64400000n, len: 10n, label: "100.64.0.0/10 (CGNAT / metadata)" },
  { prefix: 0x7f000000n, len: 8n, label: "127.0.0.0/8 (loopback)" },
  { prefix: 0xa9fe0000n, len: 16n, label: "169.254.0.0/16 (link-local / cloud metadata)" },
  { prefix: 0xac100000n, len: 12n, label: "172.16.0.0/12 (RFC1918 private)" },
  { prefix: 0xc0000000n, len: 24n, label: "192.0.0.0/24 (IETF protocol)" },
  { prefix: 0xc0000200n, len: 24n, label: "192.0.2.0/24 (TEST-NET-1)" },
  { prefix: 0xc0586300n, len: 24n, label: "192.88.99.0/24 (6to4 relay)" },
  { prefix: 0xc0a80000n, len: 16n, label: "192.168.0.0/16 (RFC1918 private)" },
  { prefix: 0xc6120000n, len: 15n, label: "198.18.0.0/15 (benchmarking)" },
  { prefix: 0xc6336400n, len: 24n, label: "198.51.100.0/24 (TEST-NET-2)" },
  { prefix: 0xcb007100n, len: 24n, label: "203.0.113.0/24 (TEST-NET-3)" },
  { prefix: 0xe0000000n, len: 4n, label: "224.0.0.0/4 (multicast)" },
  { prefix: 0xf0000000n, len: 4n, label: "240.0.0.0/4 (reserved/broadcast)" },
];

const BLOCKED_IPV6_CIDRS: ReadonlyArray<{
  readonly prefix: bigint;
  readonly len: bigint;
  readonly label: string;
}> = [
  { prefix: 0x00000000000000000000000000000000n, len: 128n, label: "::/128 (unspecified)" },
  { prefix: 0x00000000000000000000000000000001n, len: 128n, label: "::1/128 (loopback)" },
  { prefix: 0x00000000000000000000000000000000n, len: 96n, label: "::/96 (IPv4-compatible)" },
  { prefix: 0x00000000000000000000ffff00000000n, len: 96n, label: "::ffff:0:0/96 (IPv4-mapped)" },
  { prefix: 0x0000000000000000ffff000000000000n, len: 96n, label: "::ffff:0:0:0/96 (IPv4-translated)" },
  { prefix: 0x0064ff9b000000000000000000000000n, len: 96n, label: "64:ff9b::/96 (NAT64)" },
  { prefix: 0x0064ff9b000100000000000000000000n, len: 48n, label: "64:ff9b:1::/48 (NAT64 local)" },
  { prefix: 0x01000000000000000000000000000000n, len: 64n, label: "100::/64 (discard)" },
  { prefix: 0x20010000000000000000000000000000n, len: 32n, label: "2001::/32 (Teredo)" },
  { prefix: 0x20010002000000000000000000000000n, len: 48n, label: "2001:2::/48 (BMWG)" },
  { prefix: 0x20010010000000000000000000000000n, len: 28n, label: "2001:10::/28 (ORCHID)" },
  { prefix: 0x20010020000000000000000000000000n, len: 28n, label: "2001:20::/28 (ORCHIDv2)" },
  { prefix: 0x20010db8000000000000000000000000n, len: 32n, label: "2001:db8::/32 (documentation)" },
  { prefix: 0x20020000000000000000000000000000n, len: 16n, label: "2002::/16 (6to4)" },
  { prefix: 0xfc000000000000000000000000000000n, len: 7n, label: "fc00::/7 (ULA private IPv6)" },
  { prefix: 0xfe800000000000000000000000000000n, len: 10n, label: "fe80::/10 (link-local IPv6)" },
  { prefix: 0xfec00000000000000000000000000000n, len: 10n, label: "fec0::/10 (site-local IPv6)" },
  { prefix: 0xff000000000000000000000000000000n, len: 8n, label: "ff00::/8 (multicast IPv6)" },
];

export function isPublicUnicastIp(rawIp: string): boolean {
  const parsed = canonicalizeIp(rawIp);
  if (!parsed) return false;
  if (parsed.family === 4) {
    for (const range of BLOCKED_IPV4_CIDRS) {
      if (inCidr(parsed.bits, 32n, range.prefix, range.len)) {
        return false;
      }
    }
    return true;
  }
  // IPv6: explicit special/private denylist + Global Unicast 2000::/3 allowlist
  for (const range of BLOCKED_IPV6_CIDRS) {
    if (inCidr(parsed.bits, 128n, range.prefix, range.len)) {
      return false;
    }
  }
  return inCidr(parsed.bits, 128n, 0x20000000000000000000000000000000n, 3n);
}

export function validatePublicUnicastIp(rawIp: string): CanonicalIp {
  const parsed = canonicalizeIp(rawIp);
  if (!parsed) {
    throw new AiTransportError(
      "AI remote endpoint resolved to an invalid or zoned IP address",
      { statusCode: 403, code: "AI_SSRF_BLOCKED" },
    );
  }
  if (!isPublicUnicastIp(parsed.ip)) {
    throw new AiTransportError(
      "AI remote endpoint resolved to a blocked private, loopback, or special-use IP range",
      { statusCode: 403, code: "AI_SSRF_BLOCKED" },
    );
  }
  return parsed;
}

// =============================================================================
// 2. Strict Remote HTTPS URL & Operator-Only Local Origin Parsers
// =============================================================================

const RAW_HTTPS_AUTHORITY_RE = /^https:\/\/([^/?#]+)/i;
const STRICT_DNS_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const STRICT_DNS_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i;
const FORBIDDEN_INTERNAL_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".localdomain",
  ".intranet",
  ".corp",
  ".lan",
] as const;

function hasForbiddenPathTraversal(rawPathPart: string): boolean {
  if (
    rawPathPart.includes("\\") ||
    rawPathPart.includes("\0") ||
    rawPathPart.includes("..") ||
    /%2e/i.test(rawPathPart) ||
    /%2f/i.test(rawPathPart) ||
    /%5c/i.test(rawPathPart)
  ) {
    return true;
  }
  return false;
}

function throwUrlForbidden(
  message: string,
  asValidationError: boolean,
): never {
  if (asValidationError) {
    throw new ValidationError(message, { code: "AI_URL_FORBIDDEN" });
  }
  throw new AiTransportError(message, {
    statusCode: 403,
    code: "AI_URL_FORBIDDEN",
  });
}

export function parseRemoteAiUrl(
  rawUrl: string,
  allowedBaseUrl?: string,
  options: {
    readonly asValidationError?: boolean;
    readonly maxLength?: number;
    readonly allowQuery?: boolean;
  } = {},
): URL {
  const asVal = options.asValidationError ?? false;
  const maxLength = options.maxLength ?? 2048;
  const allowQuery = options.allowQuery ?? true;

  if (typeof rawUrl !== "string") {
    throwUrlForbidden("AI remote URL must be a string", asVal);
  }
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLength ||
    trimmed !== rawUrl ||
    /[\u0000-\u001f\u007f\s\\#]/.test(trimmed)
  ) {
    throwUrlForbidden(
      "AI remote URL contains forbidden whitespace, control characters, backslash, or fragment",
      asVal,
    );
  }

  const authorityMatch = RAW_HTTPS_AUTHORITY_RE.exec(trimmed);
  if (!authorityMatch) {
    throwUrlForbidden("AI remote URL must strictly use https://", asVal);
  }
  const rawAuthority = authorityMatch[1]!;
  if (
    rawAuthority.includes("@") ||
    rawAuthority.includes("[") ||
    rawAuthority.includes("]")
  ) {
    throwUrlForbidden(
      "AI remote URL must not contain userinfo or raw IPv6 literals",
      asVal,
    );
  }

  const colonIdx = rawAuthority.indexOf(":");
  let rawHost = rawAuthority;
  if (colonIdx !== -1) {
    const rawPort = rawAuthority.slice(colonIdx + 1);
    rawHost = rawAuthority.slice(0, colonIdx);
    if (rawPort !== "443") {
      throwUrlForbidden(
        "AI remote URL must strictly use default HTTPS port 443",
        asVal,
      );
    }
  }

  const lowerRawHost = rawHost.toLowerCase();
  if (
    lowerRawHost.length === 0 ||
    lowerRawHost.length > 253 ||
    net.isIP(lowerRawHost) !== 0 ||
    !STRICT_DNS_HOSTNAME_RE.test(lowerRawHost)
  ) {
    throwUrlForbidden(
      "AI remote URL must target a valid public DNS hostname (raw IP literals are forbidden)",
      asVal,
    );
  }
  const tld = lowerRawHost.slice(lowerRawHost.lastIndexOf(".") + 1);
  if (!STRICT_DNS_TLD_RE.test(tld)) {
    throwUrlForbidden(
      "AI remote URL must target a valid public DNS hostname with an alphabetic TLD",
      asVal,
    );
  }

  const rest = trimmed.slice(authorityMatch[0].length);
  const qIdx = rest.indexOf("?");
  const rawPathPart = qIdx === -1 ? rest : rest.slice(0, qIdx);
  if (hasForbiddenPathTraversal(rawPathPart)) {
    throwUrlForbidden(
      "AI remote URL contains disallowed path traversal sequences",
      asVal,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throwUrlForbidden("AI remote URL is malformed", asVal);
  }

  const normalizedHost = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== "" ||
    (!allowQuery && parsed.search !== "") ||
    net.isIP(normalizedHost) !== 0 ||
    normalizedHost !== lowerRawHost
  ) {
    throwUrlForbidden(
      "AI remote URL failed strict HTTPS / host / port 443 verification",
      asVal,
    );
  }

  if (
    normalizedHost === "localhost" ||
    FORBIDDEN_INTERNAL_HOST_SUFFIXES.some((suffix) =>
      normalizedHost.endsWith(suffix),
    )
  ) {
    throwUrlForbidden(
      "AI remote URL cannot target local or internal DNS hostnames",
      asVal,
    );
  }

  if (allowedBaseUrl !== undefined) {
    const allowed = parseRemoteAiUrl(allowedBaseUrl, undefined, {
      asValidationError: asVal,
      maxLength: 255,
    });
    if (
      parsed.origin !== allowed.origin ||
      parsed.hostname.toLowerCase() !== allowed.hostname.toLowerCase()
    ) {
      throwUrlForbidden(
        "AI request target host does not match configured allowed remote host",
        asVal,
      );
    }
    const basePath = allowed.pathname.replace(/\/+$/, "");
    if (
      basePath.length > 0 &&
      parsed.pathname !== basePath &&
      !parsed.pathname.startsWith(`${basePath}/`)
    ) {
      throwUrlForbidden(
        "AI request path escapes configured remote base path",
        asVal,
      );
    }
  }

  return parsed;
}

export function parseOperatorLocalOrigin(
  rawOrigin: string | undefined,
): ParsedOperatorLocalOrigin {
  const trimmed = rawOrigin?.trim();
  if (!trimmed) {
    throw new AiTransportError(
      "Local AI engine is not configured by the server operator (TRESORIUM_LOCAL_AI_ORIGIN is unset)",
      { statusCode: 503, code: "AI_LOCAL_ENGINE_UNCONFIGURED" },
    );
  }
  if (/[\u0000-\u001f\u007f\s\\#?]/.test(trimmed)) {
    throw new AiTransportError(
      "Operator TRESORIUM_LOCAL_AI_ORIGIN is invalid",
      { statusCode: 503, code: "AI_LOCAL_ENGINE_UNCONFIGURED" },
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AiTransportError(
      "Operator TRESORIUM_LOCAL_AI_ORIGIN is not a valid URL",
      { statusCode: 503, code: "AI_LOCAL_ENGINE_UNCONFIGURED" },
    );
  }

  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    throw new AiTransportError(
      "Operator TRESORIUM_LOCAL_AI_ORIGIN must be an explicit http(s) origin without credentials, path, or query",
      { statusCode: 503, code: "AI_LOCAL_ENGINE_UNCONFIGURED" },
    );
  }

  return {
    url: parsed,
    origin: parsed.origin,
    host: parsed.host,
  };
}

export function resolveOperatorLocalOriginStatus(
  overrideOrigin?: string,
  overrideProfile?: string,
): {
  readonly available: boolean;
  readonly host: string | null;
  readonly protocolProfile: string | null;
} {
  const raw = overrideOrigin ?? process.env[LOCAL_AI_ORIGIN_ENV];
  if (!raw || raw.trim().length === 0) {
    return { available: false, host: null, protocolProfile: null };
  }
  try {
    const parsed = parseOperatorLocalOrigin(raw);
    const rawProfile = (
      overrideProfile ??
      process.env[LOCAL_AI_PROFILE_ENV_NAME] ??
      DEFAULT_LOCAL_AI_PROFILE_NAME
    )
      .trim()
      .toLowerCase();
    return {
      available: true,
      host: parsed.host,
      protocolProfile: rawProfile.length > 0 ? rawProfile.slice(0, 64) : null,
    };
  } catch {
    return { available: false, host: null, protocolProfile: null };
  }
}

const RAW_HTTP_OR_HTTPS_AUTHORITY_RE = /^https?:\/\/([^/?#]+)/i;

function parseLocalAiRequestUrl(
  rawUrl: string,
  localOrigin: ParsedOperatorLocalOrigin,
): URL {
  if (typeof rawUrl !== "string") {
    throw new AiTransportError("AI local request URL must be a string", {
      statusCode: 403,
      code: "AI_URL_FORBIDDEN",
    });
  }
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 2048 ||
    trimmed !== rawUrl ||
    /[\u0000-\u001f\u007f\s\\#]/.test(trimmed)
  ) {
    throw new AiTransportError(
      "AI local request URL contains forbidden whitespace, control characters, backslash, or fragment",
      { statusCode: 403, code: "AI_URL_FORBIDDEN" },
    );
  }
  const authorityMatch = RAW_HTTP_OR_HTTPS_AUTHORITY_RE.exec(trimmed);
  if (!authorityMatch) {
    throw new AiTransportError(
      "AI local request URL must use http:// or https://",
      { statusCode: 403, code: "AI_URL_FORBIDDEN" },
    );
  }
  const rawAuthority = authorityMatch[1]!;
  if (rawAuthority.includes("@")) {
    throw new AiTransportError(
      "AI local request URL must not contain userinfo",
      { statusCode: 403, code: "AI_URL_FORBIDDEN" },
    );
  }
  const rest = trimmed.slice(authorityMatch[0].length);
  const qIdx = rest.indexOf("?");
  const rawPathPart = qIdx === -1 ? rest : rest.slice(0, qIdx);
  if (hasForbiddenPathTraversal(rawPathPart)) {
    throw new AiTransportError(
      "AI local request URL contains disallowed path traversal sequences",
      { statusCode: 403, code: "AI_URL_FORBIDDEN" },
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AiTransportError("Invalid AI local request URL", {
      statusCode: 403,
      code: "AI_URL_FORBIDDEN",
    });
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== "" ||
    parsed.origin !== localOrigin.origin
  ) {
    throw new AiTransportError(
      "AI fetch URL does not match operator-configured local origin",
      { statusCode: 403, code: "AI_URL_FORBIDDEN" },
    );
  }
  return parsed;
}

function normalizeRelativeAiPath(
  rawPath: string | undefined,
  defaultPath: string,
): string {
  const candidate = (rawPath ?? defaultPath).trim();
  if (
    candidate.length === 0 ||
    !candidate.startsWith("/") ||
    candidate.startsWith("//") ||
    /[\u0000-\u001f\u007f\s\\#]/.test(candidate) ||
    hasForbiddenPathTraversal(candidate.split("?")[0] ?? candidate)
  ) {
    throw new AiTransportError("AI request path is invalid", {
      statusCode: 403,
      code: "AI_URL_FORBIDDEN",
    });
  }
  return candidate;
}

function joinBaseUrlAndPath(baseUrl: URL, relativePath: string): string {
  const basePath = baseUrl.pathname.replace(/\/+$/, "");
  if (
    basePath.length > 0 &&
    (relativePath === basePath || relativePath.startsWith(`${basePath}/`))
  ) {
    return `${baseUrl.origin}${relativePath}`;
  }
  return `${baseUrl.origin}${basePath}${relativePath}`;
}

// =============================================================================
// 3. Disclosures, Private-Scope Helpers & Masked BYOK Key Hint
// =============================================================================

export const AI_DISCLOSURES: AiDisclosuresDto = Object.freeze({
  transmissionScopes: Object.freeze({
    receiptOcr:
      "Sends only the selected sanitized receipt or invoice image/PDF to extract draft merchant, date, totals, and line items. Nothing is transmitted unless opted in.",
    categorySuggestions:
      "Sends only sanitized payee, title, amount, and your category list to propose draft category mappings. Raw bank credentials and card numbers are never sent.",
    bankPdfPreview:
      "Sends the complete selected PDF statement file to build a draft preview before manual review. Nothing is posted to the ledger automatically.",
    assistant:
      "Sends only your explicit prompt and minimal scoped summary metrics required to answer or propose TTL-bounded draft rules, budgets, or goals.",
  }),
  costPolicy: Object.freeze({
    cloudByok:
      "Cloud BYOK uses your own API key and is billed directly by your chosen AI provider according to their token pricing.",
    localOperator:
      "Local operator engine runs on infrastructure configured by your Tresorium server operator with no cloud provider API billing.",
  }),
});

export function buildApiKeyHint(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length <= 6) {
    return "••••";
  }
  if (trimmed.length < 12) {
    return `••••${trimmed.slice(-2)}`;
  }
  const prefixMatch = /^([A-Za-z0-9_-]{2,4}-)/.exec(trimmed);
  const prefix = prefixMatch ? prefixMatch[1]!.slice(0, 4) : trimmed.slice(0, 3);
  const suffix = trimmed.slice(-4);
  return `${prefix}…${suffix}`.slice(0, 16);
}

interface AiSettingsDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "private";
  readonly consent_receipt_ocr: boolean;
  readonly consent_category_suggestions: boolean;
  readonly consent_bank_pdf_preview: boolean;
  readonly consent_assistant: boolean;
  readonly consent_updated_at: Date | string | null;
  readonly provider_mode: AiProviderMode;
  readonly cloud_provider: AiCloudProvider | null;
  readonly cloud_base_url: string | null;
  readonly cloud_protocol_profile: AiCloudProtocolProfile | null;
  readonly model_name: string | null;
  readonly local_model_name: string | null;
  readonly api_key_version_id: string | null;
  readonly api_key_version: number | null;
  readonly api_key_nonce: Buffer | null;
  readonly api_key_tag: Buffer | null;
  readonly api_key_ciphertext: Buffer | null;
  readonly api_key_hint: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

function toIsoInstant(value: Date | string | null): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function canCtxWrite(ctx: Ctx): boolean {
  return ctx.role === "owner" || ctx.role === "member";
}

function assertWriterCtx(ctx: Ctx, actionDescription: string): void {
  if (!canCtxWrite(ctx)) {
    throw new ForbiddenError(`Viewers cannot ${actionDescription}`, {
      code: "FORBIDDEN",
    });
  }
}

async function resolveCallerPrivateScope(tx: Tx): Promise<Scope> {
  const res = await tx.client.query<{
    id: string;
    workspace_id: string;
    owner_user_id: string;
    visibility: "private";
  }>(
    `SELECT id, workspace_id, owner_user_id, visibility
     FROM public.scopes
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND owner_user_id = app_rls.ctx_user_id()
       AND visibility = 'private'
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Private scope not found for active user", {
      code: "NOT_FOUND",
    });
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: "private",
  };
}

async function selectPrivateAiSettingsRow(
  tx: Tx,
  forUpdate = false,
): Promise<AiSettingsDbRow | null> {
  const res = await tx.client.query<AiSettingsDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            consent_receipt_ocr, consent_category_suggestions,
            consent_bank_pdf_preview, consent_assistant, consent_updated_at,
            provider_mode, cloud_provider, cloud_base_url, cloud_protocol_profile,
            model_name, local_model_name,
            api_key_version_id, api_key_version, api_key_nonce,
            api_key_tag, api_key_ciphertext, api_key_hint,
            created_at, updated_at, revision::text AS revision
     FROM public.ai_settings
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND owner_user_id = app_rls.ctx_user_id()
       AND visibility = 'private'
     LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
  );
  return res.rows[0] ?? null;
}

function computeEffectiveRecipientHost(
  providerMode: AiProviderMode,
  cloudProvider: AiCloudProvider | null,
  cloudBaseUrl: string | null,
  localStatus: { readonly available: boolean; readonly host: string | null },
): string | null {
  if (providerMode === "disabled") {
    return null;
  }
  if (providerMode === "local_operator") {
    return localStatus.available ? localStatus.host : null;
  }
  const effectiveUrl =
    cloudBaseUrl ?? resolveDefaultCloudBaseUrl(cloudProvider);
  if (!effectiveUrl) return null;
  try {
    return parseRemoteAiUrl(effectiveUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function canonicalCloudRecipientKey(
  cloudProvider: AiCloudProvider | null,
  cloudBaseUrl: string | null,
): string | null {
  if (cloudProvider === null && cloudBaseUrl === null) {
    return null;
  }
  const effectiveProvider: AiCloudProvider = cloudProvider ?? "openai";
  const effectiveUrl =
    cloudBaseUrl ?? resolveDefaultCloudBaseUrl(effectiveProvider);
  if (!effectiveUrl) {
    return `${effectiveProvider}|`;
  }
  try {
    const parsed = parseRemoteAiUrl(effectiveUrl);
    const cleanPath =
      parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${effectiveProvider}|${parsed.origin.toLowerCase()}${cleanPath}`;
  } catch {
    return `${effectiveProvider}|${effectiveUrl.trim().toLowerCase()}`;
  }
}

function mapAiSettingsToDto(
  ctx: Ctx,
  privateScope: Scope,
  row: AiSettingsDbRow | null,
  localAiOriginOverride?: string,
  localAiProfileOverride?: string,
): AiSettingsResponseDto {
  const localOperator = resolveOperatorLocalOriginStatus(
    localAiOriginOverride,
    localAiProfileOverride,
  );
  if (!row) {
    return {
      workspaceId: privateScope.workspace_id,
      scopeId: privateScope.scope_id,
      ownerUserId: privateScope.owner_user_id,
      canWrite: canCtxWrite(ctx),
      providerMode: "disabled",
      cloudProvider: null,
      cloudBaseUrl: null,
      cloudProtocolProfile: null,
      effectiveRecipientHost: null,
      modelName: null,
      localModelName: null,
      hasApiKey: false,
      apiKeyHint: null,
      consents: {
        receiptOcr: false,
        categorySuggestions: false,
        bankPdfPreview: false,
        assistant: false,
        updatedAt: null,
      },
      localOperator,
      disclosures: AI_DISCLOSURES,
      updatedAt: null,
      revision: "0",
    };
  }

  const hasApiKey =
    row.api_key_version_id !== null &&
    row.api_key_version !== null &&
    row.api_key_nonce !== null &&
    row.api_key_tag !== null &&
    row.api_key_ciphertext !== null;

  return {
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    canWrite: canCtxWrite(ctx),
    providerMode: row.provider_mode,
    cloudProvider: row.cloud_provider,
    cloudBaseUrl: row.cloud_base_url,
    cloudProtocolProfile: row.cloud_protocol_profile,
    effectiveRecipientHost: computeEffectiveRecipientHost(
      row.provider_mode,
      row.cloud_provider,
      row.cloud_base_url,
      localOperator,
    ),
    modelName: row.model_name,
    localModelName: row.local_model_name,
    hasApiKey,
    apiKeyHint: hasApiKey ? (row.api_key_hint ?? "••••") : null,
    consents: {
      receiptOcr: row.consent_receipt_ocr,
      categorySuggestions: row.consent_category_suggestions,
      bankPdfPreview: row.consent_bank_pdf_preview,
      assistant: row.consent_assistant,
      updatedAt: toIsoInstant(row.consent_updated_at),
    },
    localOperator,
    disclosures: AI_DISCLOSURES,
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

const VALID_AI_PURPOSES: ReadonlySet<AiPurpose> = new Set<AiPurpose>([
  "receipt_ocr",
  "category_suggestions",
  "bank_pdf_preview",
  "assistant",
]);

function resolveExplicitAiPurpose(
  ctx: AiTransportContext,
  options: AiFetchOptions,
): AiPurpose | null {
  const candidate = options.purpose ?? ctx.purpose;
  if (candidate && VALID_AI_PURPOSES.has(candidate)) {
    return candidate;
  }
  return null;
}

function hasPurposeConsent(row: AiSettingsDbRow, purpose: AiPurpose): boolean {
  switch (purpose) {
    case "receipt_ocr":
      return row.consent_receipt_ocr === true;
    case "category_suggestions":
      return row.consent_category_suggestions === true;
    case "bank_pdf_preview":
      return row.consent_bank_pdf_preview === true;
    case "assistant":
      return row.consent_assistant === true;
    default:
      return false;
  }
}

// =============================================================================
// 4. Hardened Outbound AI Transport (aiFetch + createControlledAiFetch)
// =============================================================================

async function defaultDnsLookup(hostname: string): Promise<readonly AiDnsAddress[]> {
  const results = await dns.promises.lookup(hostname, {
    all: true,
    verbatim: true,
  });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

function isTlsVerificationError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code ?? "");
  const message = String((err as { message?: unknown }).message ?? "");
  return (
    code.startsWith("ERR_TLS_") ||
    code.includes("CERT_") ||
    code.includes("DEPTH_ZERO_SELF_SIGNED") ||
    code.includes("UNABLE_TO_VERIFY") ||
    code.includes("SELF_SIGNED") ||
    code.includes("HOSTNAME_MISMATCH") ||
    /certificate|altnames|hostname\/ip does not match|self-signed|tls/i.test(
      message,
    )
  );
}

function isTimeoutOrAbortError(err: unknown, timedOut: boolean): boolean {
  if (timedOut) return true;
  if (!err || typeof err !== "object") return false;
  const name = String((err as { name?: unknown }).name ?? "");
  const code = String((err as { code?: unknown }).code ?? "");
  return (
    name === "AbortError" ||
    name === "TimeoutError" ||
    name === "HeadersTimeoutError" ||
    name === "BodyTimeoutError" ||
    name === "ConnectTimeoutError" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "ABORT_ERR" ||
    code === "ETIMEDOUT"
  );
}

function findNestedAiTransportError(err: unknown): AiTransportError | null {
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (current instanceof AiTransportError) {
      return current;
    }
    if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return null;
}

const FORBIDDEN_CALLER_HEADERS = new Set([
  "host",
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "cookie",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "openai-organization",
  "openai-project",
]);

function buildSafeOutboundHeaders(
  callerHeaders: Readonly<Record<string, string>> | undefined,
  contentType: string,
  cloudApiKey: string | null,
  cloudProvider: AiCloudProvider | null,
  hostHeader?: string,
): Record<string, string> {
  const out: Record<string, string> = {
    accept: "application/json",
    "content-type": contentType,
  };
  if (callerHeaders) {
    for (const [rawKey, rawVal] of Object.entries(callerHeaders)) {
      const lower = rawKey.trim().toLowerCase();
      if (!lower || FORBIDDEN_CALLER_HEADERS.has(lower)) {
        continue;
      }
      if (/[\r\n\u0000]/.test(lower) || /[\r\n\u0000]/.test(rawVal)) {
        continue;
      }
      out[lower] = rawVal;
    }
  }
  if (hostHeader) {
    out.host = hostHeader;
  }
  // Server-owned auth header injection: ONLY in cloud_byok mode, NEVER in local_operator mode!
  // Codecs and callers NEVER receive decrypted keys or pass auth headers.
  if (cloudApiKey !== null) {
    if (cloudProvider === "anthropic") {
      out["x-api-key"] = cloudApiKey;
    } else if (cloudProvider === "gemini") {
      out["x-goog-api-key"] = cloudApiKey;
    } else {
      out.authorization = `Bearer ${cloudApiKey}`;
    }
  }
  return out;
}

async function emitSafeTransportAudit(params: {
  readonly ctx: Ctx;
  readonly scope: Scope | null;
  readonly metadata: AiTransportAuditMetadata;
  readonly options: AiFetchOptions;
}): Promise<void> {
  params.options.onAuditMetadata?.(params.metadata);
  params.options.logger?.info(
    { aiTransport: params.metadata },
    "AI transport request completed",
  );
  if (!params.options.auditDb && !params.options.auditEnabled) {
    return;
  }
  try {
    await audit(
      {
        actor: params.ctx.user_id,
        action: AUDIT_ACTIONS.AI_TRANSPORT_REQUEST,
        result: params.metadata.outcome,
        ip: sanitizeAuditIp(params.options.auditIp ?? null),
        userAgent: sanitizeAuditUserAgent(params.options.auditUserAgent ?? null),
        at: new Date().toISOString(),
        scope: params.scope,
      },
      params.options.auditDb ? { db: params.options.auditDb } : {},
    );
  } catch {
    // Audit logging failures must not mask transport security errors or leak keys
  }
}

interface PreparedTransportPlan {
  readonly privateScope: Scope;
  readonly providerMode: "cloud_byok" | "local_operator";
  readonly cloudProvider: AiCloudProvider | null;
  readonly modelName: string | null;
  readonly targetUrl: URL;
  readonly allowedRemoteBaseUrl: string | null;
  readonly apiKeyBytes: Uint8Array | null;
}

async function loadAndAuthorizeAiTransportPlan(
  ctx: AiTransportContext,
  purpose: AiPurpose,
  options: AiFetchOptions,
): Promise<PreparedTransportPlan> {
  return await withScope(
    ctx,
    async (tx) => {
      // Re-verify active membership & pinned live epoch before any AI transport
      const liveEpoch = await readActiveMembershipEpoch(tx);
      if (
        options.expectedEpoch !== undefined &&
        liveEpoch !== options.expectedEpoch
      ) {
        throw new ForbiddenError("Workspace membership epoch has changed", {
          code: "MEMBERSHIP_EPOCH_CHANGED",
        });
      }
      if (
        options.requiredModule !== undefined &&
        !(await enabled(tx, options.requiredModule))
      ) {
        throw new ForbiddenError(
          `Module '${options.requiredModule}' is disabled for this workspace`,
          { code: "MODULE_DISABLED" },
        );
      }
      const privateScope = await resolveCallerPrivateScope(tx);
      const row = await selectPrivateAiSettingsRow(tx, false);

      if (!row || row.provider_mode === "disabled") {
        throw new AiTransportError(
          "AI transport is disabled for this user; explicit opt-in consent is required",
          { statusCode: 403, code: "AI_CONSENT_REQUIRED" },
        );
      }

      if (!hasPurposeConsent(row, purpose)) {
        throw new AiTransportError(
          `Explicit user opt-in consent for AI purpose '${purpose}' is required`,
          { statusCode: 403, code: "AI_CONSENT_REQUIRED" },
        );
      }

      if (
        options.expectedSettingsRevision !== undefined &&
        BigInt(row.revision) !== options.expectedSettingsRevision
      ) {
        throw new ConflictError("AI settings revision changed during request", {
          code: "REVISION_CONFLICT",
        });
      }

      if (row.provider_mode === "local_operator") {
        // NEVER decrypt or touch any stored BYOK cloud key for local_operator mode
        const localOrigin = parseOperatorLocalOrigin(
          options.localAiOrigin ?? process.env[LOCAL_AI_ORIGIN_ENV],
        );
        const relPath = normalizeRelativeAiPath(
          options.path ?? ctx.path,
          DEFAULT_LOCAL_AI_REQUEST_PATH,
        );
        const targetUrl = new URL(`${localOrigin.origin}${relPath}`);
        if (targetUrl.origin !== localOrigin.origin) {
          throw new AiTransportError(
            "Local AI request escaped operator-configured origin",
            { statusCode: 403, code: "AI_URL_FORBIDDEN" },
          );
        }
        return {
          privateScope,
          providerMode: "local_operator",
          cloudProvider: null,
          modelName: row.local_model_name,
          targetUrl,
          allowedRemoteBaseUrl: null,
          apiKeyBytes: null,
        };
      }

      // cloud_byok mode
      if (
        !row.api_key_version_id ||
        !row.api_key_version ||
        !row.api_key_nonce ||
        !row.api_key_tag ||
        !row.api_key_ciphertext
      ) {
        throw new AiTransportError(
          "BYOK API key is required when cloud_byok mode is enabled",
          { statusCode: 422, code: "AI_KEY_MISSING" },
        );
      }

      const baseUrlRaw =
        row.cloud_base_url ?? resolveDefaultCloudBaseUrl(row.cloud_provider);
      if (!baseUrlRaw) {
        throw new AiTransportError(
          "Configured remote HTTPS base URL is required for openai_compatible provider",
          { statusCode: 422, code: "AI_URL_FORBIDDEN" },
        );
      }

      const parsedBase = parseRemoteAiUrl(baseUrlRaw);
      const relPath = normalizeRelativeAiPath(
        options.path ?? ctx.path,
        DEFAULT_AI_REQUEST_PATH,
      );
      const fullUrlStr = joinBaseUrlAndPath(parsedBase, relPath);
      const targetUrl = parseRemoteAiUrl(fullUrlStr, parsedBase.toString());

      const envelope: Envelope = {
        keyId: row.api_key_version_id,
        version: Number(row.api_key_version),
        nonce: new Uint8Array(row.api_key_nonce),
        tag: new Uint8Array(row.api_key_tag),
        ciphertext: new Uint8Array(row.api_key_ciphertext),
      };
      const apiKeyBytes = await open(
        tx,
        privateScope,
        row.id,
        envelope,
        options.keyring ? { keyring: options.keyring } : {},
      );

      return {
        privateScope,
        providerMode: "cloud_byok",
        cloudProvider: row.cloud_provider ?? "openai",
        modelName: row.model_name,
        targetUrl,
        allowedRemoteBaseUrl: parsedBase.toString(),
        apiKeyBytes,
      };
    },
    {
      ...(options.pool ? { pool: options.pool } : {}),
      ...(options.expectedEpoch !== undefined
        ? { expectedEpoch: options.expectedEpoch }
        : {}),
    },
  );
}

/**
 * OWASP SSRF-hardened AI transport entrypoint.
 *
 * Guarantees:
 * - Zero DNS lookups and zero outbound sockets when disabled or missing per-purpose opt-in consent.
 * - Remote `cloud_byok`: strictly HTTPS port 443 to configured public DNS host, resolves all A/AAAA
 *   once and rejects if ANY record is private/loopback/metadata/IPv4-mapped/ULA/special-use,
 *   pins undici socket directly to the validated IP (zero DNS rebinding), verifies peer IP + TLS + SNI
 *   on `secureConnect` before writing HTTP bytes, ignores env proxies, rejects 3xx redirects, enforces
 *   <= 30s timeout and strict 1 MiB response cap.
 * - Local `local_operator`: uses ONLY explicit server-operator `TRESORIUM_LOCAL_AI_ORIGIN` and
 *   never transmits any cloud BYOK key.
 */
export async function aiFetch(
  ctx: AiTransportContext,
  body: Uint8Array,
  options: AiFetchOptions = {},
): Promise<Uint8Array> {
  if (!(body instanceof Uint8Array)) {
    throw new TypeError("aiFetch body must be a Uint8Array");
  }

  const resolvedPurpose = resolveExplicitAiPurpose(ctx, options);
  if (resolvedPurpose === null) {
    await emitSafeTransportAudit({
      ctx,
      scope: null,
      metadata: {
        purpose: null,
        providerMode: "disabled",
        targetHost: null,
        modelName: null,
        outcome: "denied",
        requestBytes: body.byteLength,
        responseBytes: 0,
      },
      options,
    });
    throw new AiTransportError(
      "Explicit AI purpose is required; opt-in consent is fail-closed",
      { statusCode: 403, code: "AI_CONSENT_REQUIRED" },
    );
  }
  const purpose: AiPurpose = resolvedPurpose;
  const method = options.method ?? ctx.method ?? "POST";
  const contentType =
    options.contentType ?? ctx.contentType ?? "application/json";
  const timeoutMs = Math.min(
    MAX_AI_TIMEOUT_MS,
    Math.max(50, Math.trunc(options.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS)),
  );
  const maxResponseBytes = Math.min(
    MAX_AI_RESPONSE_BYTES,
    Math.max(1, Math.trunc(options.maxResponseBytes ?? MAX_AI_RESPONSE_BYTES)),
  );

  // 1. Pre-request consent & config gate inside scoped RLS transaction (ZERO DNS/HTTP if denied)
  let plan: PreparedTransportPlan;
  try {
    plan = await loadAndAuthorizeAiTransportPlan(ctx, purpose, options);
  } catch (err) {
    await emitSafeTransportAudit({
      ctx,
      scope: null,
      metadata: {
        purpose,
        providerMode: "disabled",
        targetHost: null,
        modelName: null,
        outcome: "denied",
        requestBytes: body.byteLength,
        responseBytes: 0,
      },
      options,
    });
    throw err;
  }

  const targetHost =
    plan.providerMode === "cloud_byok"
      ? plan.targetUrl.hostname.toLowerCase()
      : plan.targetUrl.host;

  let agent: Agent | null = null;
  let timedOut = false;
  const abortController = new AbortController();
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    abortController.abort(new Error("AI request timeout"));
  }, timeoutMs);
  const onExternalAbort = () => {
    abortController.abort(options.signal?.reason ?? new Error("Aborted"));
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  try {
    if (abortController.signal.aborted) {
      throw new AiTransportError("AI transport request aborted", {
        statusCode: 504,
        code: "AI_TIMEOUT",
      });
    }

    let cloudApiKey: string | null = null;
    if (plan.providerMode === "cloud_byok") {
      // Re-validate remote URL against configured base URL right before DNS
      parseRemoteAiUrl(
        plan.targetUrl.toString(),
        plan.allowedRemoteBaseUrl ?? undefined,
      );

      const expectedHostname = plan.targetUrl.hostname.toLowerCase();
      const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
      let resolved: readonly AiDnsAddress[];
      try {
        resolved = await dnsLookup(expectedHostname);
      } catch (err) {
        throw new AiTransportError("AI remote host DNS lookup failed", {
          statusCode: 502,
          code: "AI_DNS_RESOLUTION_FAILED",
          cause: err,
        });
      }
      if (!Array.isArray(resolved) || resolved.length === 0) {
        throw new AiTransportError(
          "AI remote host DNS lookup returned zero addresses",
          { statusCode: 502, code: "AI_DNS_RESOLUTION_FAILED" },
        );
      }

      // Reject if ANY returned A or AAAA record is non-public / special-use
      const validatedIps = resolved.map((rec) => {
        const validated = validatePublicUnicastIp(rec.address);
        if (rec.family !== validated.family) {
          throw new AiTransportError(
            "AI DNS record address family mismatch",
            { statusCode: 403, code: "AI_SSRF_BLOCKED" },
          );
        }
        return validated;
      });
      const pinned = validatedIps[0]!;

      const dialOverride = options.testDialOverride?.(pinned.ip, 443);
      const dialHost = dialOverride ? dialOverride.host : pinned.ip;
      const dialPort = dialOverride ? dialOverride.port : 443;
      const dialFamily = dialOverride
        ? ((net.isIP(dialHost) || undefined) as 4 | 6 | undefined)
        : pinned.family;
      const expectedPeerIp = dialOverride ? dialOverride.host : pinned.ip;
      const enforcePublicPeerIp = dialOverride === undefined;

      const pinnedConnector: buildConnector.connector = (
        connectOpts,
        callback,
      ) => {
        if (
          connectOpts.protocol !== "https:" ||
          connectOpts.hostname.toLowerCase() !== expectedHostname ||
          (connectOpts.port !== "" &&
            connectOpts.port !== undefined &&
            String(connectOpts.port) !== "443")
        ) {
          callback(
            new AiTransportError(
              "Outbound socket target violated pinned HTTPS host/port policy",
              { statusCode: 403, code: "AI_URL_FORBIDDEN" },
            ),
            null,
          );
          return;
        }

        if (abortController.signal.aborted) {
          callback(
            new AiTransportError("AI transport request aborted", {
              statusCode: 504,
              code: "AI_TIMEOUT",
            }),
            null,
          );
          return;
        }

        let settled = false;
        let connectTimer: ReturnType<typeof setTimeout> | null = null;
        let tlsSocket: tls.TLSSocket | null = null;

        const finish = (
          err: Error | null,
          sock: tls.TLSSocket | null,
        ): void => {
          if (settled) return;
          settled = true;
          if (connectTimer !== null) {
            clearTimeout(connectTimer);
            connectTimer = null;
          }
          abortController.signal.removeEventListener("abort", onAbort);
          if (tlsSocket) {
            tlsSocket.off("close", onClose);
            tlsSocket.off("secureConnect", onSecureConnect);
            if (!err) {
              tlsSocket.off("error", onError);
            }
          }
          if (err) {
            callback(err, null);
          } else {
            callback(null, sock!);
          }
        };

        const failSocket = (err: Error): void => {
          if (settled) return;
          if (tlsSocket) {
            tlsSocket.off("close", onClose);
            if (!tlsSocket.destroyed) {
              tlsSocket.destroy();
            }
          }
          finish(err, null);
        };

        const onError = (err: Error): void => {
          if (err instanceof AiTransportError) {
            failSocket(err);
            return;
          }
          if (isTlsVerificationError(err)) {
            failSocket(
              new AiTransportError("AI TLS handshake verification failed", {
                statusCode: 502,
                code: "AI_TLS_VERIFICATION_FAILED",
                cause: err,
              }),
            );
            return;
          }
          failSocket(
            new AiTransportError("AI remote TLS socket connection failed", {
              statusCode: 502,
              code: "AI_UPSTREAM_ERROR",
              cause: err,
            }),
          );
        };

        const onAbort = (): void => {
          failSocket(
            new AiTransportError("AI transport request aborted", {
              statusCode: 504,
              code: "AI_TIMEOUT",
            }),
          );
        };

        const onClose = (): void => {
          finish(
            new AiTransportError(
              "AI remote TLS socket closed before handshake completed",
              { statusCode: 502, code: "AI_UPSTREAM_ERROR" },
            ),
            null,
          );
        };

        const onSecureConnect = (): void => {
          const sock = tlsSocket!;
          if (!sock.authorized) {
            failSocket(
              new AiTransportError("AI TLS peer certificate is not authorized", {
                statusCode: 502,
                code: "AI_TLS_VERIFICATION_FAILED",
              }),
            );
            return;
          }

          const peerAddr = sock.remoteAddress;
          if (!peerAddr || !canonicalIpEqual(peerAddr, expectedPeerIp)) {
            failSocket(
              new AiTransportError(
                "AI connected peer IP does not match validated pinned address",
                { statusCode: 403, code: "AI_PEER_IP_MISMATCH" },
              ),
            );
            return;
          }

          if (enforcePublicPeerIp && !isPublicUnicastIp(peerAddr)) {
            failSocket(
              new AiTransportError(
                "AI connected peer IP is outside public unicast space",
                { statusCode: 403, code: "AI_SSRF_BLOCKED" },
              ),
            );
            return;
          }

          const peerCert = sock.getPeerCertificate();
          if (
            !peerCert ||
            Object.keys(peerCert).length === 0 ||
            tls.checkServerIdentity(expectedHostname, peerCert) !== undefined
          ) {
            failSocket(
              new AiTransportError(
                "AI TLS certificate hostname verification failed",
                { statusCode: 502, code: "AI_TLS_VERIFICATION_FAILED" },
              ),
            );
            return;
          }

          finish(null, sock);
        };

        const tlsOpts: tls.ConnectionOptions = {
          host: dialHost,
          port: dialPort,
          ...(dialFamily ? { family: dialFamily } : {}),
          servername: expectedHostname,
          rejectUnauthorized: true,
          minVersion: "TLSv1.2",
          ALPNProtocols: ["http/1.1"],
          ...(options.tlsCa
            ? {
                ca: Array.isArray(options.tlsCa)
                  ? [...options.tlsCa]
                  : (options.tlsCa as string | Buffer),
              }
            : {}),
          lookup: (_h, lookupOpts, cb) => {
            const fam = dialFamily ?? (net.isIP(dialHost) || 4);
            if (
              typeof lookupOpts === "object" &&
              lookupOpts !== null &&
              "all" in lookupOpts &&
              lookupOpts.all
            ) {
              (
                cb as (
                  err: NodeJS.ErrnoException | null,
                  addresses: dns.LookupAddress[],
                ) => void
              )(null, [{ address: dialHost, family: fam }]);
            } else {
              (
                cb as (
                  err: NodeJS.ErrnoException | null,
                  address: string,
                  family: number,
                ) => void
              )(null, dialHost, fam);
            }
          },
          checkServerIdentity: (_host, cert) =>
            tls.checkServerIdentity(expectedHostname, cert),
        };

        tlsSocket = (options.connectTlsSocket ?? tls.connect)(tlsOpts);

        connectTimer = setTimeout(() => {
          timedOut = true;
          failSocket(
            new AiTransportError("AI TLS connection timed out", {
              statusCode: 504,
              code: "AI_TIMEOUT",
            }),
          );
        }, timeoutMs);

        tlsSocket.setNoDelay(true);
        tlsSocket.once("secureConnect", onSecureConnect);
        tlsSocket.once("close", onClose);
        tlsSocket.on("error", onError);

        abortController.signal.addEventListener("abort", onAbort, {
          once: true,
        });
        if (abortController.signal.aborted) {
          onAbort();
        }

        // Return the underlying stream so undici's client[kCancelConnect] can cancel in-flight handshakes
        return tlsSocket;
      };

      // Dedicated Agent: never honors HTTP_PROXY / HTTPS_PROXY / ALL_PROXY, never follows redirects
      agent = new Agent({
        allowH2: false,
        connections: 1,
        maxOrigins: 1,
        connectTimeout: timeoutMs,
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
        connect: pinnedConnector,
      });

      cloudApiKey = plan.apiKeyBytes
        ? Buffer.from(plan.apiKeyBytes).toString("utf8")
        : null;
    } else {
      // Dedicated direct Agent for operator local origin: ignores env proxies, zero redirects
      agent = new Agent({
        allowH2: false,
        connections: 1,
        maxOrigins: 1,
        connectTimeout: timeoutMs,
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
        ...(options.tlsCa
          ? {
              connect: {
                ca: Array.isArray(options.tlsCa)
                  ? [...options.tlsCa]
                  : (options.tlsCa as string | Buffer),
                rejectUnauthorized: true,
              },
            }
          : {}),
      });
      cloudApiKey = null;
    }

    const mergedCallerHeaders = {
      ...(ctx.headers ?? {}),
      ...(options.headers ?? {}),
    };
    const outboundHeaders = buildSafeOutboundHeaders(
      mergedCallerHeaders,
      contentType,
      cloudApiKey,
      plan.providerMode === "cloud_byok" ? plan.cloudProvider : null,
      plan.providerMode === "cloud_byok"
        ? plan.targetUrl.hostname.toLowerCase()
        : undefined,
    );

    const response = await undiciRequest(plan.targetUrl, {
      dispatcher: agent,
      method,
      headers: outboundHeaders,
      ...(method === "POST" ? { body } : {}),
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
      signal: abortController.signal,
    });

    // Reject ANY 3xx redirect strictly without inspecting or following Location
    if (response.statusCode >= 300 && response.statusCode < 400) {
      response.body.destroy();
      throw new AiTransportError(
        "AI upstream HTTP redirects are strictly forbidden",
        { statusCode: 403, code: "AI_REDIRECT_FORBIDDEN" },
      );
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const rawChunk of response.body) {
      const buf = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(rawChunk as Uint8Array);
      totalBytes += buf.byteLength;
      if (totalBytes > maxResponseBytes) {
        response.body.destroy();
        throw new AiTransportError(
          `AI response exceeded strict ${maxResponseBytes}-byte cap`,
          { statusCode: 502, code: "AI_RESPONSE_TOO_LARGE" },
        );
      }
      chunks.push(buf);
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new AiTransportError(
        `AI upstream returned HTTP ${response.statusCode}`,
        { statusCode: 502, code: "AI_UPSTREAM_HTTP_ERROR" },
      );
    }

    const responseBytes = new Uint8Array(Buffer.concat(chunks));
    await emitSafeTransportAudit({
      ctx,
      scope: plan.privateScope,
      metadata: {
        purpose,
        providerMode: plan.providerMode,
        targetHost,
        modelName: plan.modelName,
        outcome: "success",
        requestBytes: body.byteLength,
        responseBytes: responseBytes.byteLength,
      },
      options,
    });
    return responseBytes;
  } catch (err) {
    const nested = findNestedAiTransportError(err);
    let finalErr: AiTransportError;
    if (nested) {
      finalErr = nested;
    } else if (
      isTimeoutOrAbortError(err, timedOut || abortController.signal.aborted)
    ) {
      finalErr = new AiTransportError(
        timedOut
          ? "AI transport request timed out"
          : "AI transport request aborted",
        {
          statusCode: 504,
          code: "AI_TIMEOUT",
          cause: err,
        },
      );
    } else if (isTlsVerificationError(err)) {
      finalErr = new AiTransportError("AI TLS handshake verification failed", {
        statusCode: 502,
        code: "AI_TLS_VERIFICATION_FAILED",
        cause: err,
      });
    } else {
      finalErr = new AiTransportError("AI upstream transport request failed", {
        statusCode: 502,
        code: "AI_UPSTREAM_ERROR",
        cause: err,
      });
    }

    const outcome: AuditResult =
      finalErr.statusCode === 403 ? "denied" : "error";
    await emitSafeTransportAudit({
      ctx,
      scope: plan.privateScope,
      metadata: {
        purpose,
        providerMode: plan.providerMode,
        targetHost,
        modelName: plan.modelName,
        outcome,
        requestBytes: body.byteLength,
        responseBytes: 0,
      },
      options,
    });
    throw finalErr;
  } finally {
    clearTimeout(timeoutTimer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
    if (plan.apiKeyBytes) {
      plan.apiKeyBytes.fill(0);
    }
    if (agent) {
      await agent.destroy().catch(() => undefined);
    }
  }
}

/**
 * Creates a `fetch`-compatible adapter backed strictly by `aiFetch` for M2-16
 * (`openai` SDK) and M2-17 (AI Assistant). Validates that the SDK target URL
 * matches the user's configured origin (never allowing host escape) and routes
 * every byte through the pinned SSRF-hardened transport.
 */
export function createControlledAiFetch(
  ctx: AiTransportContext,
  options: AiFetchOptions = {},
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const resolvedPurpose = resolveExplicitAiPurpose(ctx, options);
    if (resolvedPurpose === null) {
      await emitSafeTransportAudit({
        ctx,
        scope: null,
        metadata: {
          purpose: null,
          providerMode: "disabled",
          targetHost: null,
          modelName: null,
          outcome: "denied",
          requestBytes: 0,
          responseBytes: 0,
        },
        options,
      });
      throw new AiTransportError(
        "Explicit AI purpose is required; opt-in consent is fail-closed",
        { statusCode: 403, code: "AI_CONSENT_REQUIRED" },
      );
    }

    const isRequest =
      typeof Request !== "undefined" && input instanceof Request;
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const methodRaw = (
      init?.method ?? (isRequest ? input.method : "POST")
    ).toUpperCase();
    if (methodRaw !== "POST" && methodRaw !== "GET") {
      throw new AiTransportError(`Unsupported AI HTTP method: ${methodRaw}`, {
        statusCode: 403,
        code: "AI_URL_FORBIDDEN",
      });
    }

    // Validate rawUrl directly (before URL normalization) against caller's configured origin
    const validatedReqUrl = await withScope(
      ctx,
      async (tx) => {
        const liveEpoch = await readActiveMembershipEpoch(tx);
        if (
          options.expectedEpoch !== undefined &&
          liveEpoch !== options.expectedEpoch
        ) {
          throw new ForbiddenError("Workspace membership epoch has changed", {
            code: "MEMBERSHIP_EPOCH_CHANGED",
          });
        }
        if (
          options.requiredModule !== undefined &&
          !(await enabled(tx, options.requiredModule))
        ) {
          throw new ForbiddenError(
            `Module '${options.requiredModule}' is disabled for this workspace`,
            { code: "MODULE_DISABLED" },
          );
        }
        const row = await selectPrivateAiSettingsRow(tx, false);
        if (!row || row.provider_mode === "disabled") {
          throw new AiTransportError(
            "AI transport is disabled for this user; explicit opt-in consent is required",
            { statusCode: 403, code: "AI_CONSENT_REQUIRED" },
          );
        }
        if (!hasPurposeConsent(row, resolvedPurpose)) {
          throw new AiTransportError(
            `Explicit user opt-in consent for AI purpose '${resolvedPurpose}' is required`,
            { statusCode: 403, code: "AI_CONSENT_REQUIRED" },
          );
        }
        if (
          options.expectedSettingsRevision !== undefined &&
          BigInt(row.revision) !== options.expectedSettingsRevision
        ) {
          throw new ConflictError("AI settings revision changed during request", {
            code: "REVISION_CONFLICT",
          });
        }
        if (row.provider_mode === "local_operator") {
          const localOrigin = parseOperatorLocalOrigin(
            options.localAiOrigin ?? process.env[LOCAL_AI_ORIGIN_ENV],
          );
          return parseLocalAiRequestUrl(rawUrl, localOrigin);
        }
        const configuredBase =
          row.cloud_base_url ?? resolveDefaultCloudBaseUrl(row.cloud_provider);
        if (!configuredBase) {
          throw new AiTransportError(
            "Configured remote HTTPS base URL is required",
            { statusCode: 422, code: "AI_URL_FORBIDDEN" },
          );
        }
        return parseRemoteAiUrl(rawUrl, configuredBase);
      },
      {
        ...(options.pool ? { pool: options.pool } : {}),
        ...(options.expectedEpoch !== undefined
          ? { expectedEpoch: options.expectedEpoch }
          : {}),
      },
    );

    const headersRecord: Record<string, string> = {};
    if (options.headers) {
      for (const [key, value] of Object.entries(options.headers)) {
        const lower = key.trim().toLowerCase();
        if (lower && !FORBIDDEN_CALLER_HEADERS.has(lower)) {
          headersRecord[lower] = value;
        }
      }
    }
    let contentType = options.contentType ?? ctx.contentType ?? "application/json";
    const sourceHeaders =
      init?.headers !== undefined
        ? init.headers
        : isRequest
          ? input.headers
          : undefined;
    if (sourceHeaders !== undefined) {
      const h = new Headers(sourceHeaders);
      h.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower === "content-type") {
          contentType = value;
        } else if (!FORBIDDEN_CALLER_HEADERS.has(lower)) {
          headersRecord[lower] = value;
        }
      });
    }

    let bodyBytes: Uint8Array;
    if (init?.body !== undefined) {
      if (init.body === null) {
        bodyBytes = new Uint8Array(0);
      } else if (typeof init.body === "string") {
        bodyBytes = new TextEncoder().encode(init.body);
      } else if (init.body instanceof Uint8Array) {
        bodyBytes = init.body;
      } else if (init.body instanceof ArrayBuffer) {
        bodyBytes = new Uint8Array(init.body);
      } else if (ArrayBuffer.isView(init.body)) {
        bodyBytes = new Uint8Array(
          init.body.buffer,
          init.body.byteOffset,
          init.body.byteLength,
        );
      } else {
        const buf = await new Response(init.body).arrayBuffer();
        bodyBytes = new Uint8Array(buf);
      }
    } else if (isRequest && methodRaw !== "GET" && input.body !== null) {
      const buf = await input.arrayBuffer();
      bodyBytes = new Uint8Array(buf);
    } else {
      bodyBytes = new Uint8Array(0);
    }

    const requestSignal =
      init?.signal !== undefined
        ? init.signal
        : isRequest
          ? input.signal
          : undefined;
    const activeSignals: AbortSignal[] = [];
    if (options.signal) activeSignals.push(options.signal);
    if (requestSignal) activeSignals.push(requestSignal);
    const combinedSignal =
      activeSignals.length > 1
        ? AbortSignal.any(activeSignals)
        : activeSignals[0];

    const relPathWithSearch = `${validatedReqUrl.pathname}${validatedReqUrl.search}`;
    const responseBytes = await aiFetch(ctx, bodyBytes, {
      ...options,
      purpose: resolvedPurpose,
      method: methodRaw,
      path: relPathWithSearch,
      contentType,
      headers: headersRecord,
      ...(combinedSignal ? { signal: combinedSignal } : {}),
    });

    return new Response(Buffer.from(responseBytes), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

// =============================================================================
// 5. Private AI Settings Service & HTTP v1 Routes
// =============================================================================

function schedulePostCommitAiAudit(
  tx: Tx,
  request: FastifyRequest,
  ctx: Ctx,
  scope: Scope,
  action: string,
  options: RegisterAiSettingsRoutesOptions,
): void {
  if (!options.auditDb && !options.auditEnabled) return;
  const ip = sanitizeAuditIp(request.ip);
  const userAgent = sanitizeAuditUserAgent(
    typeof request.headers["user-agent"] === "string"
      ? request.headers["user-agent"]
      : null,
  );
  registerAfterCommit(tx, async () => {
    try {
      await audit(
        {
          actor: ctx.user_id,
          action,
          result: "success",
          ip,
          userAgent,
          at: new Date().toISOString(),
          scope,
        },
        options.auditDb ? { db: options.auditDb } : {},
      );
    } catch (err) {
      request.log.error({ err, action }, "Failed to emit AI settings audit event");
    }
  });
}

export function registerAiSettingsRoutes(
  app: FastifyInstance,
  options: RegisterAiSettingsRoutesOptions = {},
): void {
  // 1. GET /api/v1/ai/settings (caller's own private settings, masked hint, disclosures)
  registerV1Route(app, {
    method: "GET",
    path: "/ai/settings",
    scope: "read:security",
    summary:
      "Read caller's own private AI opt-in consents, masked BYOK key status, transmission disclosures, and local operator availability",
    tags: ["ai"],
    responseSchema: AiSettingsResponseSchema,
    handler: async ({ ctx, withScope: runScoped }) => {
      const dto = await runScoped(async (tx) => {
        const privateScope = await resolveCallerPrivateScope(tx);
        const row = await selectPrivateAiSettingsRow(tx, false);
        return mapAiSettingsToDto(
          ctx,
          privateScope,
          row,
          options.localAiOrigin,
          options.localAiProfile,
        );
      });
      return {
        statusCode: 200,
        body: dto,
      };
    },
  });

  // 2. PUT /api/v1/ai/settings (upsert private consents, strict HTTPS URL, private-DEK sealed BYOK)
  registerV1Route(app, {
    method: "PUT",
    path: "/ai/settings",
    scope: "write:security",
    summary:
      "Update caller's private AI provider mode, per-purpose opt-in consents, strict HTTPS remote host, and private-DEK sealed BYOK API key",
    tags: ["ai"],
    bodySchema: PutAiSettingsBodySchema,
    responseSchema: AiSettingsResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      assertWriterCtx(ctx, "update AI settings");
      const activeTx = tx!;

      // Explicit defense-in-depth card-secret check on all non-key text fields
      assertNoCardSecretsInText(body.cloudBaseUrl, "cloudBaseUrl");
      assertNoCardSecretsInText(body.modelName, "modelName");
      assertNoCardSecretsInText(body.localModelName, "localModelName");

      let normalizedBaseUrl: string | null | undefined = undefined;
      if (body.cloudBaseUrl !== undefined) {
        if (body.cloudBaseUrl === null || body.cloudBaseUrl.length === 0) {
          normalizedBaseUrl = null;
        } else {
          const parsed = parseRemoteAiUrl(body.cloudBaseUrl, undefined, {
            asValidationError: true,
            maxLength: 255,
            allowQuery: false,
          });
          // Store canonical origin + trimmed pathname (no trailing slash on non-root)
          const cleanPath =
            parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
          normalizedBaseUrl = `${parsed.origin}${cleanPath}`;
        }
      }

      const privateScope = await resolveCallerPrivateScope(activeTx);
      const existing = await selectPrivateAiSettingsRow(activeTx, true);

      if (body.revision !== undefined) {
        const expectedRev = BigInt(body.revision);
        const currentRev = existing ? BigInt(existing.revision) : 0n;
        if (expectedRev !== currentRev) {
          throw new ConflictError("AI settings revision mismatch", {
            code: "REVISION_CONFLICT",
          });
        }
      }

      const nextProviderMode: AiProviderMode =
        body.providerMode ?? existing?.provider_mode ?? "disabled";
      const nextCloudProvider: AiCloudProvider | null =
        body.cloudProvider !== undefined
          ? body.cloudProvider
          : (existing?.cloud_provider ??
            (nextProviderMode === "cloud_byok" ? "openai" : null));

      const isNativePinnedProvider =
        nextCloudProvider === "anthropic" || nextCloudProvider === "gemini";

      if (
        isNativePinnedProvider &&
        normalizedBaseUrl !== undefined &&
        normalizedBaseUrl !== null
      ) {
        throw new ValidationError(
          `Native provider '${nextCloudProvider}' strictly pins its official host and does not accept a custom cloudBaseUrl`,
          { code: "AI_URL_FORBIDDEN" },
        );
      }

      const cloudProviderSwitched =
        body.cloudProvider !== undefined &&
        existing !== null &&
        body.cloudProvider !== existing.cloud_provider;

      const nextCloudBaseUrl: string | null = isNativePinnedProvider
        ? null
        : normalizedBaseUrl !== undefined
          ? normalizedBaseUrl
          : cloudProviderSwitched
            ? null
            : (existing?.cloud_base_url ?? null);

      const nextCloudProtocolProfile: AiCloudProtocolProfile | null =
        body.cloudProtocolProfile !== undefined
          ? body.cloudProtocolProfile
          : existing?.cloud_protocol_profile &&
              isCloudProtocolProfileCompatible(
                nextCloudProvider,
                existing.cloud_protocol_profile,
              )
            ? existing.cloud_protocol_profile
            : resolveDefaultCloudProtocolProfile(nextCloudProvider);

      if (
        !isCloudProtocolProfileCompatible(
          nextCloudProvider,
          nextCloudProtocolProfile,
        )
      ) {
        throw new ValidationError(
          `Protocol profile '${nextCloudProtocolProfile}' is incompatible with cloudProvider '${nextCloudProvider}'`,
          { code: "VALIDATION_ERROR" },
        );
      }

      const nextModelName: string | null =
        body.modelName !== undefined
          ? body.modelName
          : (existing?.model_name ?? null);
      const nextLocalModelName: string | null =
        body.localModelName !== undefined
          ? body.localModelName
          : (existing?.local_model_name ?? null);

      if (nextProviderMode === "local_operator") {
        // Fail closed if server operator has not configured TRESORIUM_LOCAL_AI_ORIGIN
        parseOperatorLocalOrigin(
          options.localAiOrigin ?? process.env[LOCAL_AI_ORIGIN_ENV],
        );
      }

      if (
        nextProviderMode === "cloud_byok" &&
        nextCloudProvider === "openai_compatible" &&
        !nextCloudBaseUrl
      ) {
        throw new ValidationError(
          "An HTTPS cloudBaseUrl is required for openai_compatible provider",
          { code: "AI_URL_FORBIDDEN" },
        );
      }

      const existingHasKey =
        existing !== null &&
        existing.api_key_version_id !== null &&
        existing.api_key_version !== null &&
        existing.api_key_nonce !== null &&
        existing.api_key_tag !== null &&
        existing.api_key_ciphertext !== null;

      const existingRecipientKey = existing
        ? canonicalCloudRecipientKey(
            existing.cloud_provider,
            existing.cloud_base_url,
          )
        : null;
      const nextRecipientKey = canonicalCloudRecipientKey(
        nextCloudProvider,
        nextCloudBaseUrl,
      );
      const cloudRecipientChanged =
        existingRecipientKey !== null &&
        nextRecipientKey !== null &&
        nextRecipientKey !== existingRecipientKey;

      if (
        cloudRecipientChanged &&
        existingHasKey &&
        body.apiKey === undefined
      ) {
        throw new AiTransportError(
          "Changing cloud AI provider or base URL requires rotating your BYOK API key in the same request",
          { statusCode: 422, code: "AI_KEY_ROTATION_REQUIRED" },
        );
      }

      const resetConsentsForRecipientChange =
        cloudRecipientChanged && body.recipientChangeConfirmed !== true;

      const nextConsentReceiptOcr = resetConsentsForRecipientChange
        ? false
        : (body.consents?.receiptOcr ??
          existing?.consent_receipt_ocr ??
          false);
      const nextConsentCategorySuggestions = resetConsentsForRecipientChange
        ? false
        : (body.consents?.categorySuggestions ??
          existing?.consent_category_suggestions ??
          false);
      const nextConsentBankPdfPreview = resetConsentsForRecipientChange
        ? false
        : (body.consents?.bankPdfPreview ??
          existing?.consent_bank_pdf_preview ??
          false);
      const nextConsentAssistant = resetConsentsForRecipientChange
        ? false
        : (body.consents?.assistant ?? existing?.consent_assistant ?? false);

      const consentsChanged =
        existing === null
          ? nextConsentReceiptOcr ||
            nextConsentCategorySuggestions ||
            nextConsentBankPdfPreview ||
            nextConsentAssistant
          : nextConsentReceiptOcr !== existing.consent_receipt_ocr ||
            nextConsentCategorySuggestions !==
              existing.consent_category_suggestions ||
            nextConsentBankPdfPreview !== existing.consent_bank_pdf_preview ||
            nextConsentAssistant !== existing.consent_assistant;

      const rowId: Id = existing?.id ?? crypto.randomUUID();

      let keyVersionId: string | null = existing?.api_key_version_id ?? null;
      let keyVersion: number | null = existing?.api_key_version ?? null;
      let keyNonce: Buffer | null = existing?.api_key_nonce ?? null;
      let keyTag: Buffer | null = existing?.api_key_tag ?? null;
      let keyCiphertext: Buffer | null = existing?.api_key_ciphertext ?? null;
      let keyHint: string | null = existing?.api_key_hint ?? null;

      if (body.apiKey !== undefined) {
        const keyBytes = new Uint8Array(Buffer.from(body.apiKey, "utf8"));
        try {
          const sealed = await seal(
            activeTx,
            privateScope,
            rowId,
            keyBytes,
            options.keyring ? { keyring: options.keyring } : {},
          );
          keyVersionId = sealed.keyId;
          keyVersion = sealed.version;
          keyNonce = Buffer.from(sealed.nonce);
          keyTag = Buffer.from(sealed.tag);
          keyCiphertext = Buffer.from(sealed.ciphertext);
          keyHint = buildApiKeyHint(body.apiKey);
        } finally {
          keyBytes.fill(0);
        }
      }

      let persisted: AiSettingsDbRow;
      if (!existing) {
        const ins = await activeTx.client.query<AiSettingsDbRow>(
          `INSERT INTO public.ai_settings (
             id, workspace_id, scope_id, owner_user_id, visibility,
             consent_receipt_ocr, consent_category_suggestions,
             consent_bank_pdf_preview, consent_assistant, consent_updated_at,
             provider_mode, cloud_provider, cloud_base_url, cloud_protocol_profile,
             model_name, local_model_name,
             api_key_version_id, api_key_version, api_key_nonce,
             api_key_tag, api_key_ciphertext, api_key_hint
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             $5::boolean, $6::boolean, $7::boolean, $8::boolean,
             CASE WHEN $9::boolean THEN now() ELSE NULL END,
             $10::text, $11::text, $12::text, $13::text,
             $14::text, $15::text,
             $16::uuid, $17::integer, $18::bytea,
             $19::bytea, $20::bytea, $21::text
           )
           RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                     consent_receipt_ocr, consent_category_suggestions,
                     consent_bank_pdf_preview, consent_assistant, consent_updated_at,
                     provider_mode, cloud_provider, cloud_base_url, cloud_protocol_profile,
                     model_name, local_model_name,
                     api_key_version_id, api_key_version, api_key_nonce,
                     api_key_tag, api_key_ciphertext, api_key_hint,
                     created_at, updated_at, revision::text AS revision`,
          [
            rowId,
            privateScope.workspace_id,
            privateScope.scope_id,
            privateScope.owner_user_id,
            nextConsentReceiptOcr,
            nextConsentCategorySuggestions,
            nextConsentBankPdfPreview,
            nextConsentAssistant,
            consentsChanged,
            nextProviderMode,
            nextCloudProvider,
            nextCloudBaseUrl,
            nextCloudProtocolProfile,
            nextModelName,
            nextLocalModelName,
            keyVersionId,
            keyVersion,
            keyNonce,
            keyTag,
            keyCiphertext,
            keyHint,
          ],
        );
        persisted = ins.rows[0]!;
      } else {
        const upd = await activeTx.client.query<AiSettingsDbRow>(
          `UPDATE public.ai_settings
           SET consent_receipt_ocr = $2::boolean,
               consent_category_suggestions = $3::boolean,
               consent_bank_pdf_preview = $4::boolean,
               consent_assistant = $5::boolean,
               consent_updated_at = CASE WHEN $6::boolean THEN now() ELSE consent_updated_at END,
               provider_mode = $7::text,
               cloud_provider = $8::text,
               cloud_base_url = $9::text,
               cloud_protocol_profile = $10::text,
               model_name = $11::text,
               local_model_name = $12::text,
               api_key_version_id = $13::uuid,
               api_key_version = $14::integer,
               api_key_nonce = $15::bytea,
               api_key_tag = $16::bytea,
               api_key_ciphertext = $17::bytea,
               api_key_hint = $18::text,
               updated_at = now(),
               revision = revision + 1
           WHERE id = $1::uuid
           RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                     consent_receipt_ocr, consent_category_suggestions,
                     consent_bank_pdf_preview, consent_assistant, consent_updated_at,
                     provider_mode, cloud_provider, cloud_base_url, cloud_protocol_profile,
                     model_name, local_model_name,
                     api_key_version_id, api_key_version, api_key_nonce,
                     api_key_tag, api_key_ciphertext, api_key_hint,
                     created_at, updated_at, revision::text AS revision`,
          [
            existing.id,
            nextConsentReceiptOcr,
            nextConsentCategorySuggestions,
            nextConsentBankPdfPreview,
            nextConsentAssistant,
            consentsChanged,
            nextProviderMode,
            nextCloudProvider,
            nextCloudBaseUrl,
            nextCloudProtocolProfile,
            nextModelName,
            nextLocalModelName,
            keyVersionId,
            keyVersion,
            keyNonce,
            keyTag,
            keyCiphertext,
            keyHint,
          ],
        );
        persisted = upd.rows[0]!;
      }

      schedulePostCommitAiAudit(
        activeTx,
        request,
        ctx,
        privateScope,
        AUDIT_ACTIONS.AI_SETTINGS_UPDATE,
        options,
      );

      return {
        statusCode: 200,
        body: mapAiSettingsToDto(
          ctx,
          privateScope,
          persisted,
          options.localAiOrigin,
          options.localAiProfile,
        ),
      };
    },
  });

  // 3. DELETE /api/v1/ai/settings/key (wipe sealed BYOK key and revert cloud_byok -> disabled)
  registerV1Route(app, {
    method: "DELETE",
    path: "/ai/settings/key",
    scope: "write:security",
    summary:
      "Wipe caller's sealed BYOK API key from private AI settings and disable cloud_byok mode",
    tags: ["ai"],
    responseSchema: AiSettingsResponseSchema,
    handler: async ({ request, ctx, tx }) => {
      assertWriterCtx(ctx, "delete AI BYOK key");
      const activeTx = tx!;
      const privateScope = await resolveCallerPrivateScope(activeTx);
      const existing = await selectPrivateAiSettingsRow(activeTx, true);

      let persisted: AiSettingsDbRow | null = null;
      if (existing) {
        const nextMode: AiProviderMode =
          existing.provider_mode === "cloud_byok"
            ? "disabled"
            : existing.provider_mode;
        const upd = await activeTx.client.query<AiSettingsDbRow>(
          `UPDATE public.ai_settings
           SET provider_mode = $2::text,
               api_key_version_id = NULL,
               api_key_version = NULL,
               api_key_nonce = NULL,
               api_key_tag = NULL,
               api_key_ciphertext = NULL,
               api_key_hint = NULL,
               updated_at = now(),
               revision = revision + 1
           WHERE id = $1::uuid
           RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                     consent_receipt_ocr, consent_category_suggestions,
                     consent_bank_pdf_preview, consent_assistant, consent_updated_at,
                     provider_mode, cloud_provider, cloud_base_url, cloud_protocol_profile,
                     model_name, local_model_name,
                     api_key_version_id, api_key_version, api_key_nonce,
                     api_key_tag, api_key_ciphertext, api_key_hint,
                     created_at, updated_at, revision::text AS revision`,
          [existing.id, nextMode],
        );
        persisted = upd.rows[0] ?? null;
      }

      schedulePostCommitAiAudit(
        activeTx,
        request,
        ctx,
        privateScope,
        AUDIT_ACTIONS.AI_KEY_DELETE,
        options,
      );

      return {
        statusCode: 200,
        body: mapAiSettingsToDto(
          ctx,
          privateScope,
          persisted,
          options.localAiOrigin,
          options.localAiProfile,
        ),
      };
    },
  });

  // 4. POST /api/v1/ai/settings/revoke-consent (one-click revoke all consents + disable + optional wipeKey)
  // Strictly touches only migration-019 `public.ai_settings` outbound consents; never revokes or reads MCP PATs.
  registerV1Route(app, {
    method: "POST",
    path: "/ai/settings/revoke-consent",
    scope: "write:security",
    capability: "consent_revocation",
    summary:
      "Revoke all per-purpose AI consents in one click, disable AI transport immediately, and optionally wipe the sealed BYOK key",
    tags: ["ai"],
    bodySchema: RevokeAiConsentBodySchema,
    responseSchema: AiSettingsResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      assertWriterCtx(ctx, "revoke AI consent");
      const activeTx = tx!;
      const wipeKey = body.wipeKey === true;
      const privateScope = await resolveCallerPrivateScope(activeTx);
      const existing = await selectPrivateAiSettingsRow(activeTx, true);

      let persisted: AiSettingsDbRow | null = null;
      if (existing) {
        const upd = await activeTx.client.query<AiSettingsDbRow>(
          `UPDATE public.ai_settings
           SET consent_receipt_ocr = false,
               consent_category_suggestions = false,
               consent_bank_pdf_preview = false,
               consent_assistant = false,
               consent_updated_at = now(),
               provider_mode = 'disabled',
               api_key_version_id = CASE WHEN $2::boolean THEN NULL ELSE api_key_version_id END,
               api_key_version = CASE WHEN $2::boolean THEN NULL ELSE api_key_version END,
               api_key_nonce = CASE WHEN $2::boolean THEN NULL ELSE api_key_nonce END,
               api_key_tag = CASE WHEN $2::boolean THEN NULL ELSE api_key_tag END,
               api_key_ciphertext = CASE WHEN $2::boolean THEN NULL ELSE api_key_ciphertext END,
               api_key_hint = CASE WHEN $2::boolean THEN NULL ELSE api_key_hint END,
               updated_at = now(),
               revision = revision + 1
           WHERE id = $1::uuid
           RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                     consent_receipt_ocr, consent_category_suggestions,
                     consent_bank_pdf_preview, consent_assistant, consent_updated_at,
                     provider_mode, cloud_provider, cloud_base_url, cloud_protocol_profile,
                     model_name, local_model_name,
                     api_key_version_id, api_key_version, api_key_nonce,
                     api_key_tag, api_key_ciphertext, api_key_hint,
                     created_at, updated_at, revision::text AS revision`,
          [existing.id, wipeKey],
        );
        persisted = upd.rows[0] ?? null;
      }

      schedulePostCommitAiAudit(
        activeTx,
        request,
        ctx,
        privateScope,
        AUDIT_ACTIONS.AI_CONSENT_REVOKE,
        options,
      );

      return {
        statusCode: 200,
        body: mapAiSettingsToDto(
          ctx,
          privateScope,
          persisted,
          options.localAiOrigin,
          options.localAiProfile,
        ),
      };
    },
  });
}
