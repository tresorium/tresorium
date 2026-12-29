export const TURNSTILE_SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const MAX_TURNSTILE_TOKEN_LENGTH = 2048;
const DEFAULT_TURNSTILE_TIMEOUT_MS = 5_000;

export interface TurnstileVerificationResult {
  readonly ok: boolean;
  readonly hostname?: string;
  readonly errorCodes?: readonly string[];
  readonly reason?: string;
}

export interface VerifyTurnstileOptions {
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

interface TurnstileSiteVerifyResponse {
  readonly success?: unknown;
  readonly hostname?: unknown;
  readonly "error-codes"?: unknown;
}

export async function verifyTurnstileToken(
  token: string,
  remoteIp: string | null | undefined,
  secretKey: string,
  expectedHostname: string,
  options: VerifyTurnstileOptions = {},
): Promise<TurnstileVerificationResult> {
  const trimmedToken = typeof token === "string" ? token.trim() : "";
  if (
    trimmedToken.length === 0 ||
    trimmedToken.length > MAX_TURNSTILE_TOKEN_LENGTH
  ) {
    return { ok: false, reason: "missing_or_invalid_token" };
  }

  const trimmedSecret = typeof secretKey === "string" ? secretKey.trim() : "";
  if (trimmedSecret.length === 0) {
    return { ok: false, reason: "missing_secret_key" };
  }

  const normalizedExpectedHost = expectedHostname.trim().toLowerCase();
  if (normalizedExpectedHost.length === 0) {
    return { ok: false, reason: "missing_expected_hostname" };
  }

  const body = new URLSearchParams();
  body.set("secret", trimmedSecret);
  body.set("response", trimmedToken);
  const trimmedIp = typeof remoteIp === "string" ? remoteIp.trim() : "";
  if (trimmedIp.length > 0) {
    body.set("remoteip", trimmedIp);
  }

  const fetchImpl = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = Math.max(
    250,
    Math.trunc(options.timeoutMs ?? DEFAULT_TURNSTILE_TIMEOUT_MS),
  );

  let response: Response;
  try {
    response = await fetchImpl(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, reason: "verification_request_failed" };
  }

  if (!response.ok) {
    return { ok: false, reason: `http_${response.status}` };
  }

  let parsed: TurnstileSiteVerifyResponse;
  try {
    parsed = (await response.json()) as TurnstileSiteVerifyResponse;
  } catch {
    return { ok: false, reason: "invalid_json_response" };
  }

  const errorCodes = Array.isArray(parsed["error-codes"])
    ? parsed["error-codes"].filter((c): c is string => typeof c === "string")
    : [];

  if (parsed.success !== true) {
    return {
      ok: false,
      errorCodes,
      reason: errorCodes[0] ?? "challenge_failed",
    };
  }

  const returnedHost =
    typeof parsed.hostname === "string"
      ? parsed.hostname.trim().toLowerCase()
      : "";
  if (returnedHost.length === 0 || returnedHost !== normalizedExpectedHost) {
    return {
      ok: false,
      hostname: returnedHost || undefined,
      reason: "hostname_mismatch",
    };
  }

  return {
    ok: true,
    hostname: returnedHost,
    errorCodes,
  };
}
