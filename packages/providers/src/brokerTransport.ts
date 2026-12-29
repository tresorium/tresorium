import dns from "node:dns/promises";
import net from "node:net";
import {
  type BrokerTransport,
  type BrokerTransportRequest,
  ForbiddenError,
  ValidationError,
} from "@tresorium/core";

export const DEFAULT_BROKER_TIMEOUT_MS = 15_000;
export const DEFAULT_BROKER_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_BROKER_MAX_PAGES = 100;

export const ALLOWED_BROKER_OPERATIONS = new Set<string>([
  "connect",
  "verify_permissions",
  "list_accounts",
  "pull_events",
  "pull_positions",
  "pull_balances",
  "poll_statement",
  "revoke",
  "GET",
  "POST",
  "DELETE",
]);

export interface BrokerTransportLogEntry {
  readonly provider: string;
  readonly operation: string;
  readonly status: number;
  readonly durationMs: number;
}

export type HostLookupFn = (host: string) => Promise<readonly string[]>;

export interface BrokerTransportOptions {
  readonly provider: string;
  readonly allowedHosts: readonly string[];
  readonly allowedPathPrefixes: readonly string[];
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly onLog?: (entry: BrokerTransportLogEntry) => void;
  readonly fetchImpl?: typeof fetch;
  readonly lookupHost?: HostLookupFn;
}

const PRIVATE_OR_LOCAL_HOST_PATTERNS: readonly RegExp[] = [
  /^localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /\.localhost$/i,
];

function isPrivateOrLocalIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  // Strip IPv6 zone index if present
  const withoutZone = ip.split("%")[0] ?? ip;
  const v = net.isIP(withoutZone);
  if (v === 4) {
    const parts = withoutZone.split(".").map(Number);
    if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
      return true;
    }
    const [a, b] = parts as [number, number, number, number];
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (v === 6) {
    if (withoutZone === "::" || withoutZone === "::1") return true;
    if (withoutZone.startsWith("::ffff:")) {
      const mapped = withoutZone.slice(7);
      return isPrivateOrLocalIp(mapped);
    }
    if (
      withoutZone.startsWith("fe8") ||
      withoutZone.startsWith("fe9") ||
      withoutZone.startsWith("fea") ||
      withoutZone.startsWith("feb") ||
      withoutZone.startsWith("fc") ||
      withoutZone.startsWith("fd") ||
      withoutZone.startsWith("ff")
    ) {
      return true;
    }
    return false;
  }
  return true;
}

function isLocalOrPrivateHost(host: string): boolean {
  const cleaned = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (cleaned.length === 0) return true;
  if (net.isIP(cleaned) !== 0) {
    return isPrivateOrLocalIp(cleaned);
  }
  if (cleaned.includes(":")) return true; // reject port-qualified or malformed IPv6
  return PRIVATE_OR_LOCAL_HOST_PATTERNS.some((re) => re.test(cleaned));
}

function assertAllowedRequest(
  request: BrokerTransportRequest,
  allowedHosts: ReadonlySet<string>,
  allowedPathPrefixes: readonly string[],
): { readonly url: string; readonly host: string } {
  const host = request.host.trim().toLowerCase();
  if (isLocalOrPrivateHost(host)) {
    throw new ForbiddenError("Broker transport blocked local or private host", {
      code: "BROKER_HOST_BLOCKED",
    });
  }
  if (!allowedHosts.has(host)) {
    throw new ForbiddenError("Broker transport blocked unofficial host", {
      code: "BROKER_HOST_NOT_ALLOWED",
    });
  }
  if (
    typeof request.path !== "string" ||
    !request.path.startsWith("/") ||
    request.path.startsWith("//") ||
    request.path.includes("..") ||
    request.path.includes("\\") ||
    /%2e|%2f|%5c/i.test(request.path)
  ) {
    throw new ForbiddenError("Broker transport blocked malformed path", {
      code: "BROKER_PATH_BLOCKED",
    });
  }

  let url: URL;
  try {
    url = new URL(`https://${host}${request.path}`);
  } catch {
    throw new ForbiddenError("Broker transport blocked unparseable URL", {
      code: "BROKER_PATH_BLOCKED",
    });
  }

  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== host ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new ForbiddenError("Broker transport requires exact HTTPS allowlist host", {
      code: "BROKER_PROTOCOL_BLOCKED",
    });
  }

  // Authorize canonicalized pathname AFTER URL parsing
  const canonicalPath = url.pathname;
  const pathAllowed = allowedPathPrefixes.some((prefix) =>
    canonicalPath.startsWith(prefix),
  );
  if (!pathAllowed) {
    throw new ForbiddenError("Broker transport blocked disallowed API path", {
      code: "BROKER_PATH_NOT_ALLOWED",
    });
  }

  return { url: url.toString(), host };
}

async function readResponseWithCap(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const contentLength = res.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength.trim())) {
    if (Number(contentLength.trim()) > maxBytes) {
      throw new ValidationError(
        `Broker response exceeded maximum allowed size (${maxBytes} bytes)`,
        { code: "BROKER_RESPONSE_TOO_LARGE" },
      );
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new ValidationError(
              `Broker response exceeded maximum allowed size (${maxBytes} bytes)`,
              { code: "BROKER_RESPONSE_TOO_LARGE" },
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new ValidationError(
      `Broker response exceeded maximum allowed size (${maxBytes} bytes)`,
      { code: "BROKER_RESPONSE_TOO_LARGE" },
    );
  }
  return buf;
}

function sanitizeOperation(raw: string | undefined, method: string): string {
  if (raw && ALLOWED_BROKER_OPERATIONS.has(raw)) {
    return raw;
  }
  if (ALLOWED_BROKER_OPERATIONS.has(method)) {
    return method;
  }
  return "unknown";
}

export class BrokerHttpError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  readonly code: string;

  constructor(
    message: string,
    status: number,
    retryAfterSeconds: number | null = null,
    code = "BROKER_HTTP_ERROR",
  ) {
    super(message);
    this.name = "BrokerHttpError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.code = code;
  }
}

export function createBrokerTransport(
  options: BrokerTransportOptions,
): BrokerTransport {
  const provider = options.provider.trim();
  const allowedHosts = new Set(
    options.allowedHosts.map((h) => h.trim().toLowerCase()),
  );
  const allowedPathPrefixes = [...options.allowedPathPrefixes];
  const timeoutMs = options.timeoutMs ?? DEFAULT_BROKER_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_BROKER_MAX_BYTES;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const lookupFn: HostLookupFn | null = options.lookupHost
    ? options.lookupHost
    : options.fetchImpl
      ? null
      : async (host: string) => {
          const records = await dns.lookup(host, { all: true, verbatim: true });
          return records.map((r) => r.address);
        };

  return async (request: BrokerTransportRequest): Promise<Uint8Array> => {
    const operation = sanitizeOperation(request.operation, request.method);
    const startedAt = Date.now();
    const { url: targetUrl, host } = assertAllowedRequest(
      request,
      allowedHosts,
      allowedPathPrefixes,
    );

    const controller = new AbortController();
    let timeoutReject: ((err: Error) => void) | null = null;
    const timer = setTimeout(() => {
      controller.abort();
      const rej = timeoutReject;
      timeoutReject = null;
      rej?.(new DOMException("Broker transport timed out", "AbortError"));
    }, timeoutMs);
    let status = 0;

    try {
      if (lookupFn) {
        const lookupTimeout = new Promise<never>((_resolve, reject) => {
          timeoutReject = reject;
        });
        const resolvedIps = await Promise.race([
          lookupFn(host),
          lookupTimeout,
        ]);
        timeoutReject = null;
        if (
          resolvedIps.length === 0 ||
          resolvedIps.some((ip) => isPrivateOrLocalIp(ip))
        ) {
          throw new ForbiddenError(
            "Broker transport blocked host resolving to local or private IP",
            { code: "BROKER_RESOLVED_IP_BLOCKED" },
          );
        }
      }

      const res = await fetchFn(targetUrl, {
        method: request.method,
        headers: request.headers,
        body: request.body ? Buffer.from(request.body) : undefined,
        redirect: "manual",
        signal: controller.signal,
      });

      status = res.status;

      // Strictly forbid any HTTP redirect
      if (status >= 300 && status < 400) {
        throw new ForbiddenError("Broker transport rejected HTTP redirect", {
          code: "BROKER_REDIRECT_BLOCKED",
        });
      }

      if (status < 200 || status >= 300) {
        const retryHeader = res.headers.get("retry-after");
        const parsedRetry =
          retryHeader && /^\d+$/.test(retryHeader.trim())
            ? Number(retryHeader.trim())
            : null;
        throw new BrokerHttpError(
          `Broker provider '${provider}' returned HTTP ${status}`,
          status,
          parsedRetry,
          status === 429
            ? "BROKER_RATE_LIMITED"
            : status === 401 || status === 403
              ? "BROKER_AUTH_REJECTED"
              : "BROKER_HTTP_ERROR",
        );
      }

      return await readResponseWithCap(res, maxBytes);
    } finally {
      clearTimeout(timer);
      if (options.onLog) {
        // Strictly log ONLY provider, allowlisted operation, status, durationMs — NEVER URL, query, headers, or secret
        options.onLog({
          provider,
          operation,
          status,
          durationMs: Math.max(0, Date.now() - startedAt),
        });
      }
    }
  };
}
