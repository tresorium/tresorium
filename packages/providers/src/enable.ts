import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  assertIsoDay,
  type BankRef,
  type BankRow,
  type BankSyncProvider,
  type Ctx,
  type Day,
  DomainError,
  ForbiddenError,
  type Instant,
  minor,
  type Money,
  NotConfiguredError,
  normalizeCurrency,
  type Page,
  ValidationError,
} from "@tresorium/core";
import { type CryptoKey as JoseCryptoKey, importPKCS8, SignJWT } from "jose";
import { type Dispatcher, request as undiciRequest } from "undici";

export const ENABLE_BANKING_PROVIDER_ID = "enable_banking" as const;
export const ENABLE_BANKING_API_ORIGIN = "https://api.enablebanking.com" as const;
export const ENABLE_BANKING_API_HOST = "api.enablebanking.com" as const;
export const ENABLE_BANKING_JWT_ISSUER = "enablebanking.com" as const;
export const ENABLE_BANKING_JWT_AUDIENCE = "api.enablebanking.com" as const;
export const DEFAULT_ENABLE_JWT_TTL_SECONDS = 60;
export const MAX_ENABLE_JWT_TTL_SECONDS = 300;
export const DEFAULT_ENABLE_TIMEOUT_MS = 15_000;
export const DEFAULT_ENABLE_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_CONSENT_VALIDITY_DAYS = 90;
export const MAX_CONSENT_VALIDITY_DAYS = 180;

const COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const SAFE_PATH_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SESSION_PATH_RE = /^\/sessions\/([A-Za-z0-9._-]{1,128})$/;
const ACCOUNT_BALANCES_PATH_RE = /^\/accounts\/([A-Za-z0-9._-]{1,128})\/balances$/;
const ACCOUNT_TRANSACTIONS_PATH_RE =
  /^\/accounts\/([A-Za-z0-9._-]{1,128})\/transactions$/;
const SENSITIVE_TEXT_RE =
  /(?:bearer\s+\S+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN[\s\S]*?PRIVATE KEY-----)/gi;

export type EnablePsuType = "personal" | "business";

export interface EnableFetchInit {
  readonly method: "GET" | "POST" | "DELETE";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
}

export interface EnableFetchResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: {
    get(name: string): string | null;
  };
  text(): Promise<string>;
}

export type EnableFetch = (
  url: string,
  init: EnableFetchInit,
) => Promise<EnableFetchResponse>;

export interface EnableAspsp {
  readonly name: string;
  readonly country: string;
  readonly logo: string | null;
  readonly bic: string | null;
  readonly maximumConsentValiditySeconds: number | null;
  readonly psuTypes: readonly EnablePsuType[];
  readonly beta: boolean;
}

export interface EnableBeginAuthorizationInput {
  readonly aspspName: string;
  readonly aspspCountry: string;
  readonly state: string;
  readonly redirectUrl: string;
  readonly validUntil: Instant;
  readonly psuType?: EnablePsuType;
  readonly language?: string;
}

export interface EnableBeginAuthorizationResult {
  readonly url: string;
  readonly authorizationId: string | null;
}

export interface EnableRemoteAccount {
  readonly uid: string;
  readonly ibanMasked: string | null;
  readonly name: string;
  readonly currency: string;
  readonly cashAccountType: string | null;
}

export interface EnableAuthorizedSession {
  readonly sessionId: string;
  readonly validUntil: Instant;
  readonly aspspName: string;
  readonly aspspCountry: string;
  readonly psuType: EnablePsuType;
  readonly accounts: readonly EnableRemoteAccount[];
}

export interface EnableSessionInfo {
  readonly sessionId: string;
  readonly status: string;
  readonly validUntil: Instant;
  readonly authorizedAt: Instant | null;
  readonly aspspName: string | null;
  readonly aspspCountry: string | null;
  readonly psuType: EnablePsuType;
  readonly accountUids: readonly string[];
}

export interface EnableAccountBalance {
  readonly name: string | null;
  readonly balanceType: string | null;
  readonly amount: Money;
  readonly referenceDate: Day | null;
  readonly lastChangeDateTime: Instant | null;
}

export interface EnableRemoteTransaction {
  readonly entryReference: string | null;
  readonly transactionId: string | null;
  readonly status: "BOOK" | "PDNG" | string;
  readonly bookingDate: Day | null;
  readonly valueDate: Day | null;
  readonly transactionDate: Day | null;
  readonly amount: Money;
  readonly payee: string;
  readonly title: string;
}

export interface EnableTransactionsPage {
  readonly transactions: readonly EnableRemoteTransaction[];
  readonly continuationKey: string | null;
}

export interface EnableRevokeResult {
  readonly alreadyRevoked: boolean;
}

export interface EnableProviderOptions {
  readonly appId?: string;
  readonly privateKeyPem?: string;
  readonly redirectUrl?: string;
  readonly psuType?: EnablePsuType;
  readonly jwtTtlSeconds?: number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly dispatcher?: Dispatcher;
  readonly fetchImpl?: EnableFetch;
  readonly now?: () => number;
}

export interface EnableBankSyncProvider extends BankSyncProvider {
  readonly providerId: typeof ENABLE_BANKING_PROVIDER_ID;
  isConfigured(): boolean;
  listAspsps(
    country: string,
    options?: { readonly psuType?: EnablePsuType },
  ): Promise<EnableAspsp[]>;
  beginAuthorization(
    input: EnableBeginAuthorizationInput,
  ): Promise<EnableBeginAuthorizationResult>;
  completeAuthorization(code: string): Promise<EnableAuthorizedSession>;
  getSession(sessionId: string): Promise<EnableSessionInfo>;
  getAccountBalances(accountUid: string): Promise<EnableAccountBalance[]>;
  getAccountTransactions(
    accountUid: string,
    options?: {
      readonly dateFrom?: Day;
      readonly dateTo?: Day;
      readonly continuationKey?: string | null;
      readonly transactionStatus?: "BOOK" | "PDNG";
    },
  ): Promise<EnableTransactionsPage>;
  revokeSession(sessionId: string): Promise<EnableRevokeResult>;
}

export const DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS = 60;

const CONSENT_EXPIRED_UPSTREAM_CODES = new Set([
  "EXPIRED_SESSION",
  "SESSION_EXPIRED",
  "CONSENT_EXPIRED",
  "CONSENT_REVOKED",
  "ACCESS_REVOKED",
  "SESSION_CLOSED",
  "INVALID_SESSION",
  "UNAUTHORIZED_ACCESS",
]);

export class EnableBankingHttpError extends DomainError {
  readonly upstreamStatus: number;
  readonly retryAfterSeconds: number | null;
  readonly retryable: boolean;
  readonly upstreamCode: string | null;

  constructor(
    message: string,
    options: {
      readonly upstreamStatus: number;
      readonly retryAfterSeconds?: number | null;
      readonly retryable?: boolean;
      readonly upstreamCode?: string | null;
      readonly code?: string;
      readonly statusCode?: number;
      readonly cause?: unknown;
    },
  ) {
    const retryable =
      options.retryable ??
      (options.upstreamStatus === 408 ||
        options.upstreamStatus === 429 ||
        options.upstreamStatus >= 500 ||
        options.upstreamStatus === 0);
    const httpStatus =
      options.statusCode ??
      (options.upstreamStatus === 429
        ? 429
        : options.upstreamStatus === 408
          ? 504
          : retryable
            ? 503
            : 502);
    super(sanitizeUpstreamMessage(message), {
      statusCode: httpStatus,
      code:
        options.code ??
        (options.upstreamStatus === 429
          ? "BANK_RATE_LIMITED"
          : retryable
            ? "ENABLE_BANKING_UNAVAILABLE"
            : "ENABLE_BANKING_HTTP_ERROR"),
      cause: options.cause,
    });
    this.upstreamStatus = options.upstreamStatus;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    this.retryable = retryable;
    this.upstreamCode = options.upstreamCode ?? null;
  }
}

export class BankRateLimitError extends EnableBankingHttpError {
  override readonly retryAfterSeconds: number;
  readonly retryAfterAt: Instant;

  constructor(
    message: string,
    options: {
      readonly retryAfterSeconds: number;
      readonly retryAfterAt: Instant;
      readonly upstreamCode?: string | null;
      readonly cause?: unknown;
    },
  ) {
    const safeSeconds = Math.max(0, Math.trunc(options.retryAfterSeconds));
    super(message, {
      upstreamStatus: 429,
      statusCode: 429,
      code: "BANK_RATE_LIMITED",
      retryAfterSeconds: safeSeconds,
      retryable: true,
      upstreamCode: options.upstreamCode,
      cause: options.cause,
    });
    this.retryAfterSeconds = safeSeconds;
    this.retryAfterAt = options.retryAfterAt;
  }
}

export class BankConsentExpiredError extends EnableBankingHttpError {
  constructor(
    message: string,
    options: {
      readonly upstreamStatus: number;
      readonly upstreamCode?: string | null;
      readonly cause?: unknown;
    },
  ) {
    super(message, {
      upstreamStatus: options.upstreamStatus,
      statusCode: 502,
      code: "BANK_CONSENT_EXPIRED",
      retryable: false,
      upstreamCode: options.upstreamCode,
      cause: options.cause,
    });
  }
}

function sanitizeUpstreamMessage(raw: string): string {
  return raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
    .replace(SENSITIVE_TEXT_RE, "[redacted]")
    .trim()
    .slice(0, 300);
}

function readSecretFile(
  filePath: string | undefined,
  envName: string,
): string | undefined {
  if (filePath === undefined) return undefined;
  const trimmed = filePath.trim();
  if (!trimmed) {
    throw new Error(`${envName} is set but empty`);
  }
  if (!existsSync(trimmed)) {
    throw new Error(`${envName} points to a missing file: ${trimmed}`);
  }
  const contents = readFileSync(trimmed, "utf8").trim();
  if (!contents) {
    throw new Error(`${envName} points to an empty file: ${trimmed}`);
  }
  return contents;
}

function normalizeCountryCode(country: string): string {
  const normalized = country.trim().toUpperCase();
  if (!COUNTRY_CODE_RE.test(normalized)) {
    throw new ValidationError(
      `Invalid ISO-3166 alpha-2 country code: "${country}"`,
      { code: "INVALID_COUNTRY_CODE" },
    );
  }
  return normalized;
}

function assertSafePathSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (
    !SAFE_PATH_ID_RE.test(trimmed) ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..")
  ) {
    throw new ValidationError(`Invalid ${label} path segment`, {
      code: "INVALID_PATH_SEGMENT",
    });
  }
  return trimmed;
}

/**
 * Masks an IBAN for safe storage and UI display while never persisting raw
 * account numbers in operational bank link metadata.
 */
export function maskIban(rawIban: string | null | undefined): string | null {
  if (typeof rawIban !== "string") return null;
  const compact = rawIban.replace(/\s+/g, "").toUpperCase();
  if (compact.length < 8) return null;
  const prefix = compact.slice(0, 4);
  const suffix = compact.slice(-4);
  const middleLen = compact.length - 8;
  const maskedMiddle = "*".repeat(Math.max(4, middleLen));
  const combined = `${prefix}${maskedMiddle}${suffix}`;
  return combined.replace(/(.{4})(?=.)/g, "$1 ").trim();
}

/**
 * Normalizes an RSA private key PEM (PKCS#1 or PKCS#8) into PKCS#8 PEM and
 * verifies it is genuinely an RSA private key before signing or sealing.
 */
export function normalizeRsaPrivateKeyToPkcs8(rawPem: string): string {
  const trimmed = rawPem.trim();
  if (trimmed.length === 0) {
    throw new ValidationError("Enable Banking RSA private key PEM is required", {
      code: "INVALID_RSA_PRIVATE_KEY",
    });
  }
  let keyObj: crypto.KeyObject;
  try {
    keyObj = crypto.createPrivateKey(trimmed);
  } catch (err) {
    throw new ValidationError(
      "Enable Banking private key must be a valid PEM-encoded RSA private key",
      { code: "INVALID_RSA_PRIVATE_KEY", cause: err },
    );
  }
  if (keyObj.type !== "private" || keyObj.asymmetricKeyType !== "rsa") {
    throw new ValidationError(
      "Enable Banking signing key must be an RSA private key (RS256)",
      { code: "INVALID_RSA_PRIVATE_KEY" },
    );
  }
  return keyObj.export({ type: "pkcs8", format: "pem" }).toString();
}

/**
 * Enforces the hard Enable Banking AIS-only security boundary:
 * - Origin MUST be strictly `https://api.enablebanking.com` (default port, no userinfo)
 * - ZERO path traversal / encoded separators
 * - Strictly ONLY the 7 read-only AIS endpoints (ZERO PISP / payment endpoints!)
 */
export function assertAllowedEnableEndpoint(
  method: string,
  rawUrl: string | URL,
): URL {
  const rawStr = typeof rawUrl === "string" ? rawUrl : rawUrl.toString();
  const upperMethod = method.trim().toUpperCase();

  const qIdx = rawStr.indexOf("?");
  const pathPart = qIdx === -1 ? rawStr : rawStr.slice(0, qIdx);

  if (
    rawStr.includes("\\") ||
    rawStr.includes("\0") ||
    rawStr.includes("#") ||
    pathPart.includes("..") ||
    /%2e/i.test(pathPart) ||
    /%2f/i.test(pathPart) ||
    /%5c/i.test(pathPart)
  ) {
    throw new ForbiddenError(
      "Enable Banking request rejected: disallowed path traversal sequence",
      { code: "ENABLE_BANKING_ENDPOINT_FORBIDDEN" },
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawStr);
  } catch {
    throw new ForbiddenError("Enable Banking request rejected: malformed URL", {
      code: "ENABLE_BANKING_ENDPOINT_FORBIDDEN",
    });
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== ENABLE_BANKING_API_HOST ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== ""
  ) {
    throw new ForbiddenError(
      `Enable Banking request rejected: origin must be strictly ${ENABLE_BANKING_API_ORIGIN}`,
      { code: "ENABLE_BANKING_ENDPOINT_FORBIDDEN" },
    );
  }

  const pathname = parsed.pathname;

  if (upperMethod === "GET" && pathname === "/aspsps") {
    const service = parsed.searchParams.get("service");
    if (service !== null && service.toUpperCase() !== "AIS") {
      throw new ForbiddenError(
        "Enable Banking PISP service queries are strictly forbidden; AIS only",
        { code: "ENABLE_BANKING_ENDPOINT_FORBIDDEN" },
      );
    }
    if (parsed.searchParams.has("payment_type")) {
      throw new ForbiddenError(
        "Enable Banking payment_type queries are strictly forbidden; AIS only",
        { code: "ENABLE_BANKING_ENDPOINT_FORBIDDEN" },
      );
    }
    return parsed;
  }

  if (upperMethod === "POST" && pathname === "/auth") {
    return parsed;
  }

  if (upperMethod === "POST" && pathname === "/sessions") {
    return parsed;
  }

  if (
    (upperMethod === "GET" || upperMethod === "DELETE") &&
    SESSION_PATH_RE.test(pathname)
  ) {
    const segment = SESSION_PATH_RE.exec(pathname)![1]!;
    if (segment !== "." && segment !== "..") {
      return parsed;
    }
  }

  if (upperMethod === "GET" && ACCOUNT_BALANCES_PATH_RE.test(pathname)) {
    const segment = ACCOUNT_BALANCES_PATH_RE.exec(pathname)![1]!;
    if (segment !== "." && segment !== "..") {
      return parsed;
    }
  }

  if (upperMethod === "GET" && ACCOUNT_TRANSACTIONS_PATH_RE.test(pathname)) {
    const segment = ACCOUNT_TRANSACTIONS_PATH_RE.exec(pathname)![1]!;
    if (segment !== "." && segment !== "..") {
      return parsed;
    }
  }

  throw new ForbiddenError(
    `Enable Banking endpoint "${upperMethod} ${pathname}" is outside the read-only AIS allowlist`,
    { code: "ENABLE_BANKING_ENDPOINT_FORBIDDEN" },
  );
}

export async function signEnableBankingJwt(params: {
  readonly appId: string;
  readonly privateKey: JoseCryptoKey | string;
  readonly ttlSeconds?: number;
  readonly now?: () => number;
}): Promise<string> {
  const appId = params.appId.trim();
  if (!appId) {
    throw new ValidationError("Enable Banking appId is required", {
      code: "INVALID_ENABLE_CONFIG",
    });
  }
  const rawTtl = Math.trunc(params.ttlSeconds ?? DEFAULT_ENABLE_JWT_TTL_SECONDS);
  const ttlSeconds = Math.max(1, Math.min(MAX_ENABLE_JWT_TTL_SECONDS, rawTtl));
  const nowSec = Math.floor((params.now?.() ?? Date.now()) / 1000);

  const signingKey =
    typeof params.privateKey === "string"
      ? await importPKCS8(
          normalizeRsaPrivateKeyToPkcs8(params.privateKey),
          "RS256",
        )
      : params.privateKey;

  return await new SignJWT({})
    .setProtectedHeader({
      alg: "RS256",
      typ: "JWT",
      kid: appId,
    })
    .setIssuer(ENABLE_BANKING_JWT_ISSUER)
    .setAudience(ENABLE_BANKING_JWT_AUDIENCE)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + ttlSeconds)
    .sign(signingKey);
}

const MAX_RETRY_AFTER_SECONDS = 86_400;

export function parseRetryAfter(
  rawValue: string | null,
  nowMs: number = Date.now(),
): { readonly retryAfterSeconds: number; readonly retryAfterAt: Instant } | null {
  if (!rawValue) return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isNaN(parsed) || parsed < 0) return null;
    const secs = Number.isFinite(parsed)
      ? Math.min(parsed, MAX_RETRY_AFTER_SECONDS)
      : MAX_RETRY_AFTER_SECONDS;
    return {
      retryAfterSeconds: secs,
      retryAfterAt: new Date(nowMs + secs * 1000).toISOString(),
    };
  }
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const maxRetryAtMs = nowMs + MAX_RETRY_AFTER_SECONDS * 1000;
    const clampedMs = Math.min(Math.max(nowMs, parsedDateMs), maxRetryAtMs);
    const secs = Math.min(
      Math.max(0, Math.ceil((clampedMs - nowMs) / 1000)),
      MAX_RETRY_AFTER_SECONDS,
    );
    return {
      retryAfterSeconds: secs,
      retryAfterAt: new Date(clampedMs).toISOString(),
    };
  }
  return null;
}

function createDefaultUndiciFetch(options: {
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly dispatcher?: Dispatcher;
}): EnableFetch {
  return async (url, init) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    const onExternalAbort = () => controller.abort();
    init.signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const response = await undiciRequest(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        headersTimeout: options.timeoutMs,
        bodyTimeout: options.timeoutMs,
        signal: controller.signal,
        ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      });

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const rawChunk of response.body) {
        const buf = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : Buffer.from(rawChunk as Uint8Array);
        totalBytes += buf.byteLength;
        if (totalBytes > options.maxResponseBytes) {
          response.body.destroy();
          throw new EnableBankingHttpError(
            `Enable Banking response exceeded ${options.maxResponseBytes} byte limit`,
            { upstreamStatus: 502, retryable: false },
          );
        }
        chunks.push(buf);
      }

      const textBody = Buffer.concat(chunks).toString("utf8");
      const rawHeaders = response.headers;
      return {
        status: response.statusCode,
        ok: response.statusCode >= 200 && response.statusCode < 300,
        headers: {
          get(name: string) {
            const val = rawHeaders[name.toLowerCase()];
            if (Array.isArray(val)) return val[0] ?? null;
            return typeof val === "string" ? val : null;
          },
        },
        async text() {
          return textBody;
        },
      };
    } catch (err) {
      if (err instanceof DomainError) {
        throw err;
      }
      throw new EnableBankingHttpError(
        "Enable Banking upstream request failed",
        {
          upstreamStatus: 0,
          retryable: true,
          cause: err,
        },
      );
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener("abort", onExternalAbort);
    }
  };
}

function parseIsoInstant(raw: unknown, fallbackLabel: string): Instant {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new EnableBankingHttpError(
      `Enable Banking response missing valid timestamp (${fallbackLabel})`,
      { upstreamStatus: 502, retryable: false },
    );
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new EnableBankingHttpError(
      `Enable Banking response returned invalid timestamp (${fallbackLabel})`,
      { upstreamStatus: 502, retryable: false },
    );
  }
  return new Date(ms).toISOString();
}

function parseOptionalDay(raw: unknown): Day | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  try {
    return assertIsoDay(trimmed);
  } catch {
    return null;
  }
}

function parseEnableMoney(
  rawAmount: unknown,
  rawCurrency: unknown,
  creditDebitIndicator?: unknown,
): Money {
  if (typeof rawAmount !== "string" || typeof rawCurrency !== "string") {
    throw new EnableBankingHttpError(
      "Enable Banking response contained malformed monetary amount",
      { upstreamStatus: 502, retryable: false },
    );
  }
  const currency = normalizeCurrency(rawCurrency);
  const trimmedAmt = rawAmount.trim();
  const parsedMinor = minor(trimmedAmt, currency);
  const indicator =
    typeof creditDebitIndicator === "string"
      ? creditDebitIndicator.trim().toUpperCase()
      : null;

  if (indicator === "DBIT" && parsedMinor > 0n) {
    return { minor: -parsedMinor, currency };
  }
  if (indicator === "CRDT" && parsedMinor < 0n) {
    return { minor: -parsedMinor, currency };
  }
  return { minor: parsedMinor, currency };
}

function resolveEnvCredentials(options: EnableProviderOptions): {
  readonly appId: string;
  readonly privateKeyPem: string;
  readonly redirectUrl: string | null;
} | null {
  const explicitAppId = options.appId?.trim();
  const explicitKey = options.privateKeyPem?.trim();
  if (explicitAppId && explicitKey) {
    return {
      appId: explicitAppId,
      privateKeyPem: explicitKey,
      redirectUrl:
        options.redirectUrl?.trim() ||
        process.env.ENABLE_BANKING_REDIRECT_URL?.trim() ||
        null,
    };
  }
  if (explicitAppId || explicitKey) {
    return null;
  }

  const envAppId = process.env.ENABLE_BANKING_APP_ID?.trim();
  const envKey =
    process.env.ENABLE_BANKING_PRIVATE_KEY?.trim() ||
    readSecretFile(
      process.env.ENABLE_BANKING_PRIVATE_KEY_FILE,
      "ENABLE_BANKING_PRIVATE_KEY_FILE",
    );

  if (!envAppId || !envKey) {
    return null;
  }

  return {
    appId: envAppId,
    privateKeyPem: envKey,
    redirectUrl:
      options.redirectUrl?.trim() ||
      process.env.ENABLE_BANKING_REDIRECT_URL?.trim() ||
      null,
  };
}

class EnableBankingProviderImpl implements EnableBankSyncProvider {
  readonly providerId = ENABLE_BANKING_PROVIDER_ID;

  private readonly creds: {
    readonly appId: string;
    readonly privateKeyPem: string;
    readonly redirectUrl: string | null;
  } | null;
  private readonly defaultPsuType: EnablePsuType;
  private readonly jwtTtlSeconds: number;
  private readonly fetchImpl: EnableFetch;
  private readonly now: () => number;
  private importedKeyPromise: Promise<JoseCryptoKey> | null = null;

  constructor(options: EnableProviderOptions = {}) {
    this.creds = resolveEnvCredentials(options);
    this.defaultPsuType = options.psuType ?? "personal";
    this.jwtTtlSeconds = Math.max(
      1,
      Math.min(
        MAX_ENABLE_JWT_TTL_SECONDS,
        Math.trunc(options.jwtTtlSeconds ?? DEFAULT_ENABLE_JWT_TTL_SECONDS),
      ),
    );
    this.now = options.now ?? (() => Date.now());
    this.fetchImpl =
      options.fetchImpl ??
      createDefaultUndiciFetch({
        timeoutMs: Math.max(
          1000,
          Math.trunc(options.timeoutMs ?? DEFAULT_ENABLE_TIMEOUT_MS),
        ),
        maxResponseBytes: Math.max(
          1024,
          Math.trunc(
            options.maxResponseBytes ?? DEFAULT_ENABLE_MAX_RESPONSE_BYTES,
          ),
        ),
        ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      });
  }

  isConfigured(): boolean {
    return this.creds !== null;
  }

  private requireConfigured(): {
    readonly appId: string;
    readonly privateKeyPem: string;
    readonly redirectUrl: string | null;
  } {
    if (!this.creds) {
      throw new NotConfiguredError(
        "Enable Banking AIS provider is not configured (set self-host app ID and RSA private key)",
        { code: "NOT_CONFIGURED" },
      );
    }
    return this.creds;
  }

  private async getSigningKey(): Promise<{
    readonly appId: string;
    readonly key: JoseCryptoKey;
  }> {
    const creds = this.requireConfigured();
    if (!this.importedKeyPromise) {
      const pkcs8 = normalizeRsaPrivateKeyToPkcs8(creds.privateKeyPem);
      this.importedKeyPromise = importPKCS8(pkcs8, "RS256");
    }
    const key = await this.importedKeyPromise;
    return { appId: creds.appId, key };
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "DELETE",
    pathWithQuery: string,
    options: {
      readonly body?: unknown;
      readonly allowStatuses?: readonly number[];
    } = {},
  ): Promise<{ readonly status: number; readonly data: T }> {
    // 1. Fail closed when unconfigured (0 outbound calls)
    const { appId, key } = await this.getSigningKey();

    // 2. Enforce strict origin + read-only AIS endpoint allowlist BEFORE signing or fetch!
    const fullUrl = `${ENABLE_BANKING_API_ORIGIN}${pathWithQuery}`;
    const validatedUrl = assertAllowedEnableEndpoint(method, fullUrl);

    // 3. Sign short-lived RS256 JWT (exp <= 300s)
    const jwt = await signEnableBankingJwt({
      appId,
      privateKey: key,
      ttlSeconds: this.jwtTtlSeconds,
      now: this.now,
    });

    const headers: Record<string, string> = {
      accept: "application/json",
      authorization: `Bearer ${jwt}`,
    };
    let encodedBody: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      encodedBody = JSON.stringify(options.body);
    }

    const res = await this.fetchImpl(validatedUrl.toString(), {
      method,
      headers,
      ...(encodedBody !== undefined ? { body: encodedBody } : {}),
    });

    // Reject redirects explicitly so upstream can never bounce to a non-allowlisted endpoint
    if (res.status >= 300 && res.status < 400) {
      throw new EnableBankingHttpError(
        "Enable Banking upstream redirect rejected",
        { upstreamStatus: res.status, retryable: false },
      );
    }

    const rawText = await res.text();
    const isAllowedStatus =
      res.ok || (options.allowStatuses?.includes(res.status) ?? false);

    if (!isAllowedStatus) {
      const nowMs = this.now();
      const parsedRetryAfter = parseRetryAfter(
        res.headers.get("retry-after"),
        nowMs,
      );
      let upstreamCode: string | null = null;
      let detailMessage = `Enable Banking API returned HTTP ${res.status}`;
      if (rawText.trim().length > 0) {
        try {
          const parsedErr = JSON.parse(rawText) as {
            code?: unknown;
            error?: unknown;
            message?: unknown;
          };
          if (typeof parsedErr.code === "string" || typeof parsedErr.code === "number") {
            upstreamCode = String(parsedErr.code).slice(0, 64);
          } else if (typeof parsedErr.error === "string") {
            upstreamCode = parsedErr.error.slice(0, 64);
          }
          if (typeof parsedErr.message === "string" && parsedErr.message.trim()) {
            detailMessage = `Enable Banking API error (${res.status}): ${parsedErr.message}`;
          }
        } catch {
          // Non-JSON error body; keep generic sanitized message
        }
      }

      if (res.status === 429) {
        const retryAfterSeconds =
          parsedRetryAfter?.retryAfterSeconds ??
          DEFAULT_RATE_LIMIT_RETRY_AFTER_SECONDS;
        const retryAfterAt =
          parsedRetryAfter?.retryAfterAt ??
          new Date(nowMs + retryAfterSeconds * 1000).toISOString();
        throw new BankRateLimitError(detailMessage, {
          retryAfterSeconds,
          retryAfterAt,
          upstreamCode,
        });
      }

      const isSessionOrAccountPath =
        SESSION_PATH_RE.test(validatedUrl.pathname) ||
        ACCOUNT_BALANCES_PATH_RE.test(validatedUrl.pathname) ||
        ACCOUNT_TRANSACTIONS_PATH_RE.test(validatedUrl.pathname);
      const normalizedUpstreamCode = upstreamCode?.trim().toUpperCase() ?? "";
      if (
        (isSessionOrAccountPath &&
          (res.status === 401 ||
            res.status === 403 ||
            res.status === 404 ||
            res.status === 410)) ||
        CONSENT_EXPIRED_UPSTREAM_CODES.has(normalizedUpstreamCode)
      ) {
        throw new BankConsentExpiredError(detailMessage, {
          upstreamStatus: res.status,
          upstreamCode,
        });
      }

      throw new EnableBankingHttpError(detailMessage, {
        upstreamStatus: res.status,
        retryAfterSeconds: parsedRetryAfter?.retryAfterSeconds ?? null,
        upstreamCode,
      });
    }

    if (rawText.trim().length === 0) {
      return { status: res.status, data: {} as T };
    }

    try {
      const parsed = JSON.parse(rawText) as T;
      return { status: res.status, data: parsed };
    } catch (err) {
      throw new EnableBankingHttpError(
        "Enable Banking API returned malformed JSON response",
        { upstreamStatus: 502, retryable: false, cause: err },
      );
    }
  }

  async listAspsps(
    country: string,
    options: { readonly psuType?: EnablePsuType } = {},
  ): Promise<EnableAspsp[]> {
    const normalizedCountry = normalizeCountryCode(country);
    const params = new URLSearchParams({
      country: normalizedCountry,
      service: "AIS",
    });
    if (options.psuType) {
      params.set("psu_type", options.psuType);
    }

    const { data } = await this.requestJson<{
      aspsps?: ReadonlyArray<{
        name?: unknown;
        country?: unknown;
        logo?: unknown;
        bic?: unknown;
        maximum_consent_validity?: unknown;
        psu_types?: unknown;
        beta?: unknown;
      }>;
    }>("GET", `/aspsps?${params.toString()}`);

    const rawList = Array.isArray(data.aspsps) ? data.aspsps : [];
    const results: EnableAspsp[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      const itemCountry =
        typeof item.country === "string"
          ? item.country.trim().toUpperCase()
          : normalizedCountry;
      if (!name || !COUNTRY_CODE_RE.test(itemCountry)) continue;

      const rawLogo = typeof item.logo === "string" ? item.logo.trim() : "";
      let safeLogo: string | null = null;
      if (rawLogo.startsWith("https://")) {
        try {
          safeLogo = new URL(rawLogo).toString();
        } catch {
          safeLogo = null;
        }
      }

      const rawBic = typeof item.bic === "string" ? item.bic.trim() : "";
      const maxValidity =
        typeof item.maximum_consent_validity === "number" &&
        Number.isFinite(item.maximum_consent_validity) &&
        item.maximum_consent_validity > 0
          ? Math.trunc(item.maximum_consent_validity)
          : null;

      const rawPsuTypes = Array.isArray(item.psu_types) ? item.psu_types : [];
      const psuTypes = rawPsuTypes.filter(
        (v: unknown): v is EnablePsuType =>
          v === "personal" || v === "business",
      );

      results.push({
        name,
        country: itemCountry,
        logo: safeLogo,
        bic: rawBic || null,
        maximumConsentValiditySeconds: maxValidity,
        psuTypes: psuTypes.length > 0 ? psuTypes : ["personal"],
        beta: Boolean(item.beta),
      });
    }

    results.sort((a, b) => a.name.localeCompare(b.name));
    return results;
  }

  async beginAuthorization(
    input: EnableBeginAuthorizationInput,
  ): Promise<EnableBeginAuthorizationResult> {
    const aspspName = input.aspspName.trim();
    if (aspspName.length === 0 || aspspName.length > 200) {
      throw new ValidationError("ASPSP name must be 1..200 characters", {
        code: "INVALID_ASPSP",
      });
    }
    const aspspCountry = normalizeCountryCode(input.aspspCountry);
    const state = input.state.trim();
    if (state.length < 16 || state.length > 256) {
      throw new ValidationError("OAuth state must be 16..256 characters", {
        code: "INVALID_STATE",
      });
    }
    const redirectUrl = input.redirectUrl.trim();
    let parsedRedirect: URL;
    try {
      parsedRedirect = new URL(redirectUrl);
    } catch {
      throw new ValidationError("Invalid redirectUrl for Enable Banking", {
        code: "INVALID_REDIRECT_URL",
      });
    }
    if (
      parsedRedirect.protocol !== "https:" &&
      parsedRedirect.protocol !== "http:"
    ) {
      throw new ValidationError("redirectUrl must use http or https", {
        code: "INVALID_REDIRECT_URL",
      });
    }

    const validUntil = parseIsoInstant(input.validUntil, "access.valid_until");
    const psuType: EnablePsuType = input.psuType ?? this.defaultPsuType;

    const payload: Record<string, unknown> = {
      access: {
        valid_until: validUntil,
      },
      aspsp: {
        name: aspspName,
        country: aspspCountry,
      },
      state,
      redirect_url: parsedRedirect.toString(),
      psu_type: psuType,
    };
    if (input.language && /^[a-z]{2}$/i.test(input.language.trim())) {
      payload.language = input.language.trim().toLowerCase();
    }

    const { data } = await this.requestJson<{
      url?: unknown;
      authorization_id?: unknown;
    }>("POST", "/auth", { body: payload });

    const rawAuthUrl = typeof data.url === "string" ? data.url.trim() : "";
    let validatedAuthUrl: URL;
    try {
      validatedAuthUrl = new URL(rawAuthUrl);
    } catch {
      throw new EnableBankingHttpError(
        "Enable Banking POST /auth did not return a valid redirect URL",
        { upstreamStatus: 502, retryable: false },
      );
    }
    if (validatedAuthUrl.protocol !== "https:") {
      throw new EnableBankingHttpError(
        "Enable Banking POST /auth redirect URL must use HTTPS",
        { upstreamStatus: 502, retryable: false },
      );
    }

    return {
      url: validatedAuthUrl.toString(),
      authorizationId:
        typeof data.authorization_id === "string" &&
        data.authorization_id.trim().length > 0
          ? data.authorization_id.trim()
          : null,
    };
  }

  async begin(
    _ctx: Ctx,
    bank: string,
    state: string,
  ): Promise<{ url: string }> {
    const creds = this.requireConfigured();
    const redirectUrl = creds.redirectUrl;
    if (!redirectUrl) {
      throw new NotConfiguredError(
        "Enable Banking redirect URL is not configured",
        { code: "NOT_CONFIGURED" },
      );
    }

    const trimmedBank = bank.trim();
    const colonIdx = trimmedBank.indexOf(":");
    let aspspCountry = "PL";
    let aspspName = trimmedBank;
    if (colonIdx === 2 && COUNTRY_CODE_RE.test(trimmedBank.slice(0, 2).toUpperCase())) {
      aspspCountry = trimmedBank.slice(0, 2).toUpperCase();
      aspspName = trimmedBank.slice(3).trim();
    }

    const validUntil = new Date(
      this.now() + DEFAULT_CONSENT_VALIDITY_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();

    const started = await this.beginAuthorization({
      aspspName,
      aspspCountry,
      state,
      redirectUrl,
      validUntil,
      psuType: this.defaultPsuType,
    });
    return { url: started.url };
  }

  async completeAuthorization(code: string): Promise<EnableAuthorizedSession> {
    const trimmedCode = code.trim();
    if (!trimmedCode || trimmedCode.length > 2048) {
      throw new ValidationError("Authorization code is required", {
        code: "INVALID_AUTH_CODE",
      });
    }

    const { data } = await this.requestJson<{
      session_id?: unknown;
      aspsp?: { name?: unknown; country?: unknown };
      psu_type?: unknown;
      access?: { valid_until?: unknown };
      accounts?: ReadonlyArray<{
        uid?: unknown;
        account_id?: { iban?: unknown } | null;
        name?: unknown;
        details?: unknown;
        product?: unknown;
        currency?: unknown;
        cash_account_type?: unknown;
      }>;
    }>("POST", "/sessions", { body: { code: trimmedCode } });

    const sessionId =
      typeof data.session_id === "string" ? data.session_id.trim() : "";
    if (!sessionId || !SAFE_PATH_ID_RE.test(sessionId)) {
      throw new EnableBankingHttpError(
        "Enable Banking POST /sessions did not return a valid session_id",
        { upstreamStatus: 502, retryable: false },
      );
    }

    const validUntil = parseIsoInstant(
      data.access?.valid_until,
      "session.access.valid_until",
    );
    const aspspName =
      typeof data.aspsp?.name === "string" ? data.aspsp.name.trim() : "";
    const aspspCountry =
      typeof data.aspsp?.country === "string"
        ? data.aspsp.country.trim().toUpperCase()
        : "";
    const psuType: EnablePsuType =
      data.psu_type === "business" ? "business" : "personal";

    const rawAccounts = Array.isArray(data.accounts) ? data.accounts : [];
    const accounts: EnableRemoteAccount[] = [];
    const seenUids = new Set<string>();
    for (const acc of rawAccounts) {
      if (!acc || typeof acc !== "object") continue;
      const uid = typeof acc.uid === "string" ? acc.uid.trim() : "";
      if (!uid || seenUids.has(uid)) continue;
      seenUids.add(uid);

      const rawCurrency =
        typeof acc.currency === "string" && acc.currency.trim().length === 3
          ? acc.currency.trim().toUpperCase()
          : "EUR";
      const safeCurrency = /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : "EUR";

      const rawName =
        (typeof acc.name === "string" && acc.name.trim()) ||
        (typeof acc.product === "string" && acc.product.trim()) ||
        (typeof acc.details === "string" && acc.details.trim()) ||
        `Account ${uid.slice(0, 8)}`;

      const iban =
        acc.account_id &&
        typeof acc.account_id === "object" &&
        typeof acc.account_id.iban === "string"
          ? acc.account_id.iban
          : null;

      accounts.push({
        uid,
        ibanMasked: maskIban(iban),
        name: rawName.slice(0, 160),
        currency: safeCurrency,
        cashAccountType:
          typeof acc.cash_account_type === "string" &&
          acc.cash_account_type.trim()
            ? acc.cash_account_type.trim()
            : null,
      });
    }

    return {
      sessionId,
      validUntil,
      aspspName,
      aspspCountry,
      psuType,
      accounts,
    };
  }

  async getSession(sessionId: string): Promise<EnableSessionInfo> {
    const safeSessionId = assertSafePathSegment(sessionId, "session_id");
    const { data } = await this.requestJson<{
      status?: unknown;
      authorized?: unknown;
      psu_type?: unknown;
      aspsp?: { name?: unknown; country?: unknown };
      access?: { valid_until?: unknown };
      accounts?: unknown;
      accounts_data?: ReadonlyArray<{ uid?: unknown }>;
    }>("GET", `/sessions/${safeSessionId}`);

    const status =
      typeof data.status === "string" && data.status.trim()
        ? data.status.trim().toUpperCase()
        : "UNKNOWN";
    const validUntil = parseIsoInstant(
      data.access?.valid_until,
      "getSession.access.valid_until",
    );
    const authorizedAt =
      typeof data.authorized === "string" && Number.isFinite(Date.parse(data.authorized))
        ? new Date(data.authorized).toISOString()
        : null;

    const uids = new Set<string>();
    if (Array.isArray(data.accounts)) {
      for (const entry of data.accounts) {
        if (typeof entry === "string" && entry.trim()) {
          uids.add(entry.trim());
        }
      }
    }
    if (Array.isArray(data.accounts_data)) {
      for (const entry of data.accounts_data) {
        if (entry && typeof entry.uid === "string" && entry.uid.trim()) {
          uids.add(entry.uid.trim());
        }
      }
    }

    return {
      sessionId: safeSessionId,
      status,
      validUntil,
      authorizedAt,
      aspspName:
        typeof data.aspsp?.name === "string" && data.aspsp.name.trim()
          ? data.aspsp.name.trim()
          : null,
      aspspCountry:
        typeof data.aspsp?.country === "string" &&
        COUNTRY_CODE_RE.test(data.aspsp.country.trim().toUpperCase())
          ? data.aspsp.country.trim().toUpperCase()
          : null,
      psuType: data.psu_type === "business" ? "business" : "personal",
      accountUids: [...uids],
    };
  }

  async complete(
    _ctx: Ctx,
    code: string,
    _state: string,
  ): Promise<{ ref: BankRef; validUntil: Instant }> {
    const authorized = await this.completeAuthorization(code);
    const verified = await this.getSession(authorized.sessionId);
    if (verified.status !== "AUTHORIZED") {
      throw new EnableBankingHttpError(
        `Enable Banking session is not AUTHORIZED (status=${verified.status})`,
        { upstreamStatus: 502, retryable: false },
      );
    }
    return {
      ref: {
        id: authorized.sessionId,
        provider: ENABLE_BANKING_PROVIDER_ID,
      },
      validUntil: verified.validUntil || authorized.validUntil,
    };
  }

  async getAccountBalances(accountUid: string): Promise<EnableAccountBalance[]> {
    const safeUid = assertSafePathSegment(accountUid, "account_id");
    const { data } = await this.requestJson<{
      balances?: ReadonlyArray<{
        name?: unknown;
        balance_type?: unknown;
        balance_amount?: { amount?: unknown; currency?: unknown };
        reference_date?: unknown;
        last_change_date_time?: unknown;
      }>;
    }>("GET", `/accounts/${safeUid}/balances`);

    const rawBalances = Array.isArray(data.balances) ? data.balances : [];
    const out: EnableAccountBalance[] = [];
    for (const bal of rawBalances) {
      if (!bal || typeof bal !== "object" || !bal.balance_amount) continue;
      const amount = parseEnableMoney(
        bal.balance_amount.amount,
        bal.balance_amount.currency,
      );
      out.push({
        name:
          typeof bal.name === "string" && bal.name.trim()
            ? bal.name.trim()
            : null,
        balanceType:
          typeof bal.balance_type === "string" && bal.balance_type.trim()
            ? bal.balance_type.trim()
            : null,
        amount,
        referenceDate: parseOptionalDay(bal.reference_date),
        lastChangeDateTime:
          typeof bal.last_change_date_time === "string" &&
          Number.isFinite(Date.parse(bal.last_change_date_time))
            ? new Date(bal.last_change_date_time).toISOString()
            : null,
      });
    }
    return out;
  }

  async getAccountTransactions(
    accountUid: string,
    options: {
      readonly dateFrom?: Day;
      readonly dateTo?: Day;
      readonly continuationKey?: string | null;
      readonly transactionStatus?: "BOOK" | "PDNG";
    } = {},
  ): Promise<EnableTransactionsPage> {
    const safeUid = assertSafePathSegment(accountUid, "account_id");
    const params = new URLSearchParams();
    if (options.dateFrom) {
      params.set("date_from", assertIsoDay(options.dateFrom));
    }
    if (options.dateTo) {
      params.set("date_to", assertIsoDay(options.dateTo));
    }
    if (options.continuationKey) {
      params.set("continuation_key", options.continuationKey);
    }
    if (options.transactionStatus) {
      params.set("transaction_status", options.transactionStatus);
    }

    const qs = params.toString();
    const pathWithQuery = qs
      ? `/accounts/${safeUid}/transactions?${qs}`
      : `/accounts/${safeUid}/transactions`;

    const { data } = await this.requestJson<{
      transactions?: ReadonlyArray<{
        entry_reference?: unknown;
        transaction_id?: unknown;
        status?: unknown;
        booking_date?: unknown;
        value_date?: unknown;
        transaction_date?: unknown;
        credit_debit_indicator?: unknown;
        transaction_amount?: { amount?: unknown; currency?: unknown };
        creditor?: { name?: unknown } | null;
        debtor?: { name?: unknown } | null;
        remittance_information?: unknown;
        note?: unknown;
      }>;
      continuation_key?: unknown;
    }>("GET", pathWithQuery);

    const rawTxs = Array.isArray(data.transactions) ? data.transactions : [];
    const transactions: EnableRemoteTransaction[] = [];
    for (const tx of rawTxs) {
      if (!tx || typeof tx !== "object" || !tx.transaction_amount) continue;
      const amount = parseEnableMoney(
        tx.transaction_amount.amount,
        tx.transaction_amount.currency,
        tx.credit_debit_indicator,
      );
      const isDebit = amount.minor < 0n;
      const counterparty = isDebit
        ? typeof tx.creditor?.name === "string"
          ? tx.creditor.name.trim()
          : ""
        : typeof tx.debtor?.name === "string"
          ? tx.debtor.name.trim()
          : "";
      const fallbackCounterparty =
        counterparty ||
        (typeof tx.creditor?.name === "string" ? tx.creditor.name.trim() : "") ||
        (typeof tx.debtor?.name === "string" ? tx.debtor.name.trim() : "");

      const remittanceLines = Array.isArray(tx.remittance_information)
        ? tx.remittance_information
            .filter(
              (s: unknown): s is string =>
                typeof s === "string" && s.trim().length > 0,
            )
            .map((s: string) => s.trim())
        : [];
      const note = typeof tx.note === "string" ? tx.note.trim() : "";
      const title =
        remittanceLines.join(" ").trim() || note || fallbackCounterparty;

      transactions.push({
        entryReference:
          typeof tx.entry_reference === "string" && tx.entry_reference.trim()
            ? tx.entry_reference.trim()
            : null,
        transactionId:
          typeof tx.transaction_id === "string" && tx.transaction_id.trim()
            ? tx.transaction_id.trim()
            : null,
        status:
          typeof tx.status === "string" && tx.status.trim()
            ? tx.status.trim().toUpperCase()
            : "BOOK",
        bookingDate: parseOptionalDay(tx.booking_date),
        valueDate: parseOptionalDay(tx.value_date),
        transactionDate: parseOptionalDay(tx.transaction_date),
        amount,
        payee: fallbackCounterparty.slice(0, 200),
        title: title.slice(0, 500),
      });
    }

    const continuationKey =
      typeof data.continuation_key === "string" &&
      data.continuation_key.trim().length > 0
        ? data.continuation_key.trim()
        : null;

    return {
      transactions,
      continuationKey,
    };
  }

  async pull(
    _ctx: Ctx,
    ref: BankRef,
    since: Day,
    cursor: string | null,
  ): Promise<Page> {
    const safeSince = assertIsoDay(since);
    const txPage = await this.getAccountTransactions(ref.id, {
      dateFrom: safeSince,
      ...(cursor ? { continuationKey: cursor } : {}),
    });

    let balance: Money | null = null;
    if (!cursor) {
      const balances = await this.getAccountBalances(ref.id);
      const preferred =
        balances.find((b) => b.balanceType === "CLBD") ??
        balances.find((b) => b.balanceType === "ITBD") ??
        balances.find((b) => b.balanceType === "CLAV") ??
        balances[0] ??
        null;
      balance = preferred ? preferred.amount : null;
    }

    const rows: BankRow[] = [];
    const pendingRows: BankRow[] = [];
    for (const tx of txPage.transactions) {
      const status = tx.status.trim().toUpperCase();
      if (status === "PDNG") {
        pendingRows.push({
          sourceId: tx.entryReference ?? tx.transactionId,
          booked: tx.bookingDate ?? tx.valueDate ?? tx.transactionDate ?? safeSince,
          occurred: tx.transactionDate ?? tx.valueDate,
          amount: tx.amount,
          payee: tx.payee,
          title: tx.title,
        });
        continue;
      }
      if (status !== "BOOK") {
        continue;
      }
      const booked = tx.bookingDate ?? tx.valueDate ?? tx.transactionDate;
      if (!booked) continue;
      rows.push({
        sourceId: tx.entryReference ?? tx.transactionId,
        booked,
        occurred: tx.transactionDate ?? tx.valueDate,
        amount: tx.amount,
        payee: tx.payee,
        title: tx.title,
      });
    }

    return {
      rows,
      next: txPage.continuationKey,
      balance,
      pendingCount: pendingRows.length,
      pendingRows,
    };
  }

  async revokeSession(sessionId: string): Promise<EnableRevokeResult> {
    const safeSessionId = assertSafePathSegment(sessionId, "session_id");
    const { status } = await this.requestJson<{ message?: unknown }>(
      "DELETE",
      `/sessions/${safeSessionId}`,
      { allowStatuses: [404] },
    );
    return { alreadyRevoked: status === 404 };
  }

  async revoke(_ctx: Ctx, ref: BankRef): Promise<void> {
    await this.revokeSession(ref.id);
  }
}

export function createEnableProvider(
  options: EnableProviderOptions = {},
): EnableBankSyncProvider {
  return new EnableBankingProviderImpl(options);
}
