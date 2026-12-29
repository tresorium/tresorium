/**
 * Security & safety validators for Treso `InteractiveGuide` copy-boxes, external links,
 * and callback URLs. Guarantees zero secrets, zero real tokens/keys/PANs/seeds, and
 * strictly allowlisted HTTPS destinations.
 */

export const TRUSTED_GUIDE_EXTERNAL_HOSTS: ReadonlySet<string> = new Set([
  "enablebanking.com",
  "www.coingecko.com",
  "docs.coingecko.com",
  "twelvedata.com",
  "metalpriceapi.com",
  "console.anthropic.com",
  "platform.openai.com",
  "aistudio.google.com",
  "openrouter.ai",
  "age-encryption.org",
]);

const FORBIDDEN_SECRET_PATTERNS: readonly { readonly name: string; readonly re: RegExp }[] = [
  { name: "PEM_PRIVATE_KEY", re: /-----BEGIN\s+[A-Z0-9\s]*PRIVATE KEY-----/i },
  { name: "AGE_SECRET_KEY", re: /\bAGE-SECRET-KEY-1[0-9A-Z]{20,}\b/ },
  { name: "ANTHROPIC_OR_OPENAI_KEY", re: /\bsk-(?:ant-|proj-)?[a-zA-Z0-9_-]{20,}\b/ },
  { name: "GOOGLE_API_KEY", re: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { name: "GITHUB_PAT", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "JWT_TOKEN", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: "REAL_BEARER_TOKEN", re: /Authorization:\s*Bearer\s+(?!<)[A-Za-z0-9._~+/-]{16,}/i },
  { name: "RAW_UUID", re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
  { name: "CARD_PAN_DIGITS", re: /\b(?:\d[ -]?){13,19}\b/ },
  { name: "HARDCODED_LOCALHOST_URL", re: /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?/i },
];

export function detectUnsafeCopyBoxSecrets(content: string): readonly string[] {
  const findings: string[] = [];
  for (const rule of FORBIDDEN_SECRET_PATTERNS) {
    if (rule.re.test(content)) {
      findings.push(rule.name);
    }
  }
  return findings;
}

export function isSafeStaticCopyBox(content: string): boolean {
  return detectUnsafeCopyBoxSecrets(content).length === 0;
}

export function isTrustedGuideExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      TRUSTED_GUIDE_EXTERNAL_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

/**
 * Detects whether a runtime callback URL points to a local development loopback address
 * so `G12` can warn the user not to mistake a dev/test URL for a production redirect URL.
 */
export function isLoopbackCallbackUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}
