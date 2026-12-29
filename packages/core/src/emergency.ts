import {
  detectCardSecretInText,
  isForbiddenCardSecretKey,
} from "./cardSecrets.js";
import { ValidationError } from "./types.js";
import {
  assertNoCryptoSecretsInText,
  assertPublicCryptoAddress,
  type CryptoChain,
  normalizeCryptoChain,
} from "./wealth/crypto.js";

/**
 * Closed set of Emergency Vault sections from specification §7.2.
 */
export const EMERGENCY_SECTIONS = [
  "banks",
  "brokers",
  "bonds",
  "crypto",
  "metals",
  "real_estate",
  "vehicles",
  "loans",
  "policies",
  "business",
  "instructions",
] as const;

export type EmergencySection = (typeof EMERGENCY_SECTIONS)[number];

const EMERGENCY_SECTION_SET: ReadonlySet<string> = new Set(EMERGENCY_SECTIONS);

export const MAX_VAULT_LABEL_LENGTH = 120 as const;
export const MAX_VAULT_TEXT_LENGTH = 240 as const;

/**
 * Mandatory security limitation disclosure per §7.4 and M3v2-50:
 * pattern checks cannot guarantee detection of arbitrary passwords written as
 * ordinary words, so the Emergency Vault accepts only structured short fields
 * and never auto-imports free-form notes, credentials, seeds, or attachment text.
 */
export const VAULT_SECRET_DETECTION_LIMITATION_NOTE =
  "Pattern validation blocks structured credentials, card secrets, private keys, seeds, 2FA secrets, and API tokens, but cannot guarantee detection of arbitrary passwords written as ordinary words. Never enter passwords or secrets; Emergency Vault never auto-imports free-form notes or attachment text." as const;

export interface VaultItem {
  readonly section: EmergencySection;
  readonly label: string;
  readonly contact: string | null;
  readonly instruction: string | null;
  readonly last4: string | null;
  readonly location: string | null;
  readonly publicAddress: string | null;
  readonly network?: CryptoChain | null;
}

const ALLOWED_VAULT_ITEM_KEYS: ReadonlySet<string> = new Set([
  "section",
  "label",
  "contact",
  "instruction",
  "last4",
  "location",
  "publicAddress",
  "network",
]);

const FORBIDDEN_VAULT_KEYS: ReadonlySet<string> = new Set([
  "password",
  "passwd",
  "passphrase",
  "pwd",
  "haslo",
  "hasla",
  "login",
  "banklogin",
  "loginbankowy",
  "username",
  "userlogin",
  "clientid",
  "identyfikator",
  "identyfikatorklienta",
  "nik",
  "pin",
  "cardpin",
  "kodpin",
  "pan",
  "cardnumber",
  "cardno",
  "fullnumber",
  "primaryaccountnumber",
  "cvv",
  "cvv2",
  "cvc",
  "cvc2",
  "cid",
  "csc",
  "cvn",
  "securitycode",
  "cardsecuritycode",
  "track1",
  "track2",
  "trackdata",
  "recoverycode",
  "recoverycodes",
  "kodyodzyskiwania",
  "kododzyskiwania",
  "backupcode",
  "backupcodes",
  "kodyzapasowe",
  "2fa",
  "twofactor",
  "totp",
  "totpsecret",
  "mfasecret",
  "otp",
  "otpsecret",
  "otpauth",
  "apitoken",
  "apikey",
  "token",
  "accesstoken",
  "refreshtoken",
  "bearertoken",
  "secret",
  "clientsecret",
  "secretkey",
  "privatekey",
  "privkey",
  "kluczprywatny",
  "seed",
  "seedphrase",
  "frazaodzyskiwania",
  "mnemonic",
  "keystore",
  "wif",
  "xprv",
  "agekey",
  "agesecretkey",
  "credentials",
  "credential",
  "rawnotes",
  "notes",
  "attachment",
  "attachments",
  "attachmenttext",
]);

// Strip ALL Unicode Format characters (ZWSP, ZWNJ, ZWJ, WORD JOINER U+2060,
// soft hyphen U+00AD, BOM U+FEFF, bidi marks/overrides) plus CGJ U+034F.
const INVISIBLE_FORMAT_RE = /[\p{Cf}\u034F\u180E]/gu;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const ASCII_LAST4_RE = /^[0-9]{4}$/;
const UNICODE_DIGIT_GLOBAL_RE = /\p{Nd}/gu;

// Common Cyrillic & Greek single-character visual confusables mapped to ASCII
// Latin skeleton so mixed-script credential labels (e.g. `pаssword`, `hаsło`,
// `pіn`) cannot bypass structured secret detection.
const CONFUSABLE_MAP: Readonly<Record<string, string>> = {
  // Cyrillic lowercase
  "\u0430": "a", // а
  "\u0432": "b", // в
  "\u0441": "c", // с
  "\u0435": "e", // е
  "\u0451": "e", // ё
  "\u0454": "e", // є
  "\u043d": "h", // н
  "\u0456": "i", // і
  "\u0457": "i", // ї
  "\u0458": "j", // ј
  "\u043a": "k", // к
  "\u043c": "m", // м
  "\u043e": "o", // о
  "\u0440": "p", // р
  "\u0455": "s", // ѕ
  "\u0442": "t", // т
  "\u0443": "y", // у
  "\u0445": "x", // х
  "\u04bb": "h", // һ
  "\u04cf": "l", // ӏ
  // Cyrillic uppercase
  "\u0410": "A", // А
  "\u0412": "B", // В
  "\u0421": "C", // С
  "\u0415": "E", // Е
  "\u0401": "E", // Ё
  "\u041d": "H", // Н
  "\u0406": "I", // І
  "\u0408": "J", // Ј
  "\u041a": "K", // К
  "\u041c": "M", // М
  "\u041e": "O", // О
  "\u0420": "P", // Р
  "\u0405": "S", // Ѕ
  "\u0422": "T", // Т
  "\u0425": "X", // Х
  "\u0423": "Y", // У
  // Greek lowercase & uppercase
  "\u03b1": "a", // α
  "\u03b2": "b", // β
  "\u03b5": "e", // ε
  "\u03b9": "i", // ι
  "\u03ba": "k", // κ
  "\u03bd": "v", // ν
  "\u03bf": "o", // ο
  "\u03c1": "p", // ρ
  "\u03c2": "c", // ς
  "\u03c4": "t", // τ
  "\u03c5": "u", // υ
  "\u03c7": "x", // χ
  "\u0391": "A", // Α
  "\u0392": "B", // Β
  "\u0395": "E", // Ε
  "\u0396": "Z", // Ζ
  "\u0397": "H", // Η
  "\u0399": "I", // Ι
  "\u039a": "K", // Κ
  "\u039c": "M", // Μ
  "\u039d": "N", // Ν
  "\u039f": "O", // Ο
  "\u03a1": "P", // Ρ
  "\u03a4": "T", // Τ
  "\u03a5": "Y", // Υ
  "\u03a7": "X", // Χ
};
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLE_MAP).join("")}]`, "g");

const PEM_PRIVATE_KEY_RE = /-----BEGIN\s+[A-Z0-9\s-]*PRIVATE\s+KEY-----/i;
const AGE_SECRET_KEY_RE = /\bAGE-SECRET-KEY-(?:PQ-)?1[0-9A-Z]{10,}\b/i;
const OTPAUTH_URI_RE = /\botpauth:\/\/(?:totp|hotp)\//i;
const API_TOKEN_PREFIX_RE =
  /\b(?:trs_(?:pat|rt|inv|shl)_[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|sk-(?:proj|svcacct|admin|ant|live|test)-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,})\b/;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/-]{12,}\b/i;
const JWT_TOKEN_RE =
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;

// Folded ASCII patterns (applied after NFKC + invisible strip + confusable & diacritic folding)
const LABELED_PASSWORD_RE =
  /\b(?:password|passwd|passphrase|pwd|haslo|hasla)\b(?:\s+(?:do|for|to|jest|is)\b(?:\s+[a-z0-9_.-]+){0,3})?\s*[:=\-]\s*\S+/i;
const SPACED_PASSWORD_RE =
  /\b(?:password|passwd|passphrase|haslo)\s+(?!(?:manager|policy|reset|required|not|never|hint|rules|none|brak|nie|bez|do)\b)[A-Za-z0-9!@#$%^&*_.-]{4,}/i;
const LABELED_BANK_LOGIN_RE =
  /(?:\b(?:bank\s+(?:login|username|user\s*id)|login\s+bankowy|login\s+(?:do\s+)?(?:bank\w*|kont\w*|aplikacj\w*|system\w*|portal\w*)|login|username|user\s*id|client\s*(?:id|number|no\.?)|customer\s*(?:id|number|no\.?)|identyfikator(?:\s+(?:klienta|bankowy|do\s+bank\w*))?|(?:nr|numer)\.?\s+klienta|nik)\b\s*[:=\-]\s*\S+|\b(?:bank\s+(?:login|username|user\s*id)|login\s+bankowy|login\s+do\s+(?:bank\w*|kont\w*|aplikacj\w*|system\w*|portal\w*)|user\s*id|client\s*(?:id|number|no\.?)|customer\s*(?:id|number|no\.?)|identyfikator(?:\s+(?:klienta|bankowy|do\s+bank\w*))?|(?:nr|numer)\.?\s+klienta|nik)\s+(?!(?:required|missing|unknown|none|brak|nie|bez|at|in|on|w|na|do|z|jest|to|is|via|by|with|reset|instructions|instrukcj\w*)(?![A-Za-z0-9._-]))(?:(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9._-]{4,}|(?:\d[\s-]?){5,16}\b)|\b(?:bank\s+(?:login|username)|login\s+bankowy|login\s+do\s+(?:bank\w*|kont\w*))\s+(?!(?:required|missing|unknown|none|brak|nie|bez|at|in|on|w|na|do|z|jest|to|is|via|by|with|reset|access|details|info|credentials|recovery|help|support|never|not|only|kept|stored|saved|changed|lost|locked|blocked|card|app|token|method|branch|office|oddzial\w*|instructions|instrukcj\w*|binder|folder|safe|sejf\w*|znajdziesz|znajduje|przechowywan\w*|zapisan\w*|trzyman\w*|dane|dostep\w*|odzyskiwan\w*|wskazowk\w*|informacj\w*)(?![A-Za-z0-9._-]))(?:(?=[A-Za-z0-9._-]*[._-])[A-Za-z0-9._-]{3,}|[A-Za-z][A-Za-z0-9._-]{2,}(?=\s*(?:$|\r|\n|[,;()[\]]|\.(?:\s*$|\s*\r|\s*\n)))))/i;
const LABELED_PIN_RE =
  /(?:\b(?:kod\s+)?pin\b(?:\s+(?:do\s+)?(?:kart\w*(?:\s+(?:debetow\w*|kredytow\w*|platnicz\w*))?|bankomatu|aplikacj\w*|telefon\w*|card|debit\s+card|credit\s+card|atm|app))?\s*(?:[:=\-#]|to|is|jest)?\s*(?:\d{4,12}|(?:\d[\s-]?){4,12})\b|\b(?:\d{4,12}|(?:\d[\s-]?){4,12})\s+(?:kod\s+)?pin\b)/i;
const LABELED_2FA_SECRET_RE =
  /(?:\b(?:2fa|mfa|totp|otp|authenticator)\b(?:\s+(?:secret|key|seed|code|sekret|klucz|kod))?\s*[:=\-]\s*(?:[A-Za-z0-9+/=_-]{6,}|(?:[A-Za-z0-9]{4}(?:[\s-][A-Za-z0-9]{4}){2,})|(?:[A-Za-z0-9]{3,6}(?:[\s-][A-Za-z0-9]{3,6}){3,}))|\b(?:2fa|mfa|totp|otp|authenticator)\s+(?:secret|key|seed|sekret|klucz)\s+(?!(?:manager|app|required|enabled|disabled|not|never|none|brak|nie|stored|kept|saved|inside|with|in|at|on|is|to|jest|u|na|do|w|sejf\w*|hasl\w*|menedzer\w*)\b)(?:[A-Za-z0-9+/=_-]{8,}|(?:[A-Za-z0-9]{4}(?:[\s-][A-Za-z0-9]{4}){2,})|(?:[A-Za-z0-9]{3,6}(?:[\s-][A-Za-z0-9]{3,6}){3,}))|\b(?:sekret|klucz|kod)\s+(?:(?:weryfikacj\w*|uwierzytelni\w*)\s+)?(?:2fa|mfa|totp|otp|dwuetapow\w*)\s*(?:[:=\-]\s*|\s+)(?!(?:zapisan\w*|schowan\w*|brak|nie|w|sejf\w*|jest|u|na|do|menedzer\w*|aplikacj\w*)\b)(?:[A-Za-z0-9+/=_-]{8,}|(?:[A-Za-z0-9]{4}(?:[\s-][A-Za-z0-9]{4}){2,})|(?:[A-Za-z0-9]{3,6}(?:[\s-][A-Za-z0-9]{3,6}){3,})))/i;
const LABELED_RECOVERY_CODE_RE =
  /(?:\b(?:recovery|backup|zapasow[a-z]*|odzyskiwani[a-z]*)\s+(?:code|codes|phrase|key|kod|kody|fraza)\b(?:\s*[:=\-]\s*|\s+)(?!(?:saved|stored|kept|missing|none|brak|nie|safe|sejf)\b)[A-Za-z0-9-]{4,}|\b(?:kod|kody|fraza|klucz)\s+(?:odzyskiwani[a-z]*|zapasow[a-z]*|awaryjn[a-z]*)\b(?:\s*[:=\-]\s*|\s+)(?!(?:zapisan\w*|schowan\w*|brak|nie|w|sejf\w*)\b)[A-Za-z0-9-]{4,})/i;
const MULTI_SEGMENT_RECOVERY_CODE_RE =
  /(?<![A-Za-z0-9])[A-Z0-9]{4}(?:-[A-Z0-9]{4}){2,}(?![A-Za-z0-9])/;
const LABELED_API_OR_SECRET_RE =
  /\b(?:api[_\s-]?key|api[_\s-]?token|access[_\s-]?token|refresh[_\s-]?token|client[_\s-]?secret|secret[_\s-]?key|private[_\s-]?key|klucz\s+prywatny|seed\s*phrase|fraza\s+odzyskiwania|mnemonic|seed)\b\s*[:=\-]\s*\S+/i;

const RFC4122_UUID_EXACT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isEmergencySection(value: unknown): value is EmergencySection {
  return typeof value === "string" && EMERGENCY_SECTION_SET.has(value);
}

function sanitizeFieldLabel(fieldName: string): string {
  const safe = fieldName.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
  return safe.length > 0 ? safe : "field";
}

function foldForPatternMatch(input: string): string {
  return input
    .normalize("NFKC")
    .replace(INVISIBLE_FORMAT_RE, "")
    .replace(CONFUSABLE_RE, (ch) => CONFUSABLE_MAP[ch] ?? ch)
    .replace(UNICODE_DIGIT_GLOBAL_RE, (ch) => {
      const cp = ch.codePointAt(0)!;
      if (cp >= 0x30 && cp <= 0x39) return ch;
      let start = cp;
      while (start > 0 && /^\p{Nd}$/u.test(String.fromCodePoint(start - 1))) {
        start -= 1;
      }
      return String((cp - start) % 10);
    })
    .replace(/ł/g, "l")
    .replace(/Ł/g, "L")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .normalize("NFC");
}

function normalizeObjectKey(key: string): string {
  return foldForPatternMatch(key)
    .trim()
    .toLowerCase()
    .replace(/[\s_\-–—\u2011]+/g, "");
}

export function isForbiddenVaultKey(key: string): boolean {
  if (isForbiddenCardSecretKey(key)) return true;
  return FORBIDDEN_VAULT_KEYS.has(normalizeObjectKey(key));
}

/**
 * Inspects a single controlled Emergency Vault text field for forbidden secrets
 * (card PAN/CVV/PIN, crypto private keys/seeds, passwords, bank logins, 2FA
 * secrets, recovery codes, API tokens, PEM/age keys).
 *
 * Throws HTTP 422 `ValidationError` without ever echoing the rejected content.
 */
export function assertNoForbiddenVaultSecrets(
  raw: string,
  fieldName: string,
): void {
  const safeField = sanitizeFieldLabel(fieldName);
  const cleaned = raw.normalize("NFKC").replace(INVISIBLE_FORMAT_RE, "");
  const folded = foldForPatternMatch(raw);

  // 1. Existing M2 card secret detector (PAN, CVV/CVC, PIN, Unicode digits)
  const cardHit = detectCardSecretInText(cleaned) ?? detectCardSecretInText(folded);
  if (cardHit !== null) {
    throw new ValidationError(
      `Forbidden card secret (${cardHit.kind}) is not permitted in Emergency Vault field '${safeField}'`,
      {
        code: "VAULT_SECRET_FORBIDDEN",
        details: { field: safeField, reason: cardHit.kind },
      },
    );
  }

  // 2. Existing M3 crypto secret detector (WIF, xprv, 64/128-hex, Solana secret, BIP-39 seed, keystore)
  try {
    assertNoCryptoSecretsInText(cleaned, safeField, "prose");
    if (folded !== cleaned) {
      assertNoCryptoSecretsInText(folded, safeField, "prose");
    }
  } catch (err) {
    if (err instanceof ValidationError) {
      throw new ValidationError(
        `Forbidden cryptographic secret is not permitted in Emergency Vault field '${safeField}'`,
        {
          code: "VAULT_SECRET_FORBIDDEN",
          details: { field: safeField, reason: "crypto_secret" },
        },
      );
    }
    throw err;
  }

  // 3. Dedicated vault credential / 2FA / token / recovery-code / PEM / age checks
  const checks: ReadonlyArray<readonly [string, RegExp, string]> = [
    ["pem_private_key", PEM_PRIVATE_KEY_RE, cleaned],
    ["age_secret_key", AGE_SECRET_KEY_RE, cleaned],
    ["otpauth_secret", OTPAUTH_URI_RE, cleaned],
    ["api_token", API_TOKEN_PREFIX_RE, cleaned],
    ["bearer_token", BEARER_TOKEN_RE, cleaned],
    ["jwt_token", JWT_TOKEN_RE, cleaned],
    ["password", LABELED_PASSWORD_RE, folded],
    ["password", SPACED_PASSWORD_RE, folded],
    ["bank_login", LABELED_BANK_LOGIN_RE, folded],
    ["pin", LABELED_PIN_RE, folded],
    ["totp_2fa_secret", LABELED_2FA_SECRET_RE, folded],
    ["recovery_code", LABELED_RECOVERY_CODE_RE, folded],
    ["api_or_secret_value", LABELED_API_OR_SECRET_RE, folded],
  ];

  for (const [reason, regex, target] of checks) {
    if (regex.test(target)) {
      throw new ValidationError(
        `Forbidden secret (${reason}) is not permitted in Emergency Vault field '${safeField}'`,
        {
          code: "VAULT_SECRET_FORBIDDEN",
          details: { field: safeField, reason },
        },
      );
    }
  }

  // Multi-segment alphanumeric recovery codes (e.g. ABCD-1234-EFGH-5678), exempting valid UUIDs
  const multiCodeMatch = MULTI_SEGMENT_RECOVERY_CODE_RE.exec(folded);
  if (multiCodeMatch && !RFC4122_UUID_EXACT_RE.test(multiCodeMatch[0])) {
    throw new ValidationError(
      `Forbidden recovery code pattern is not permitted in Emergency Vault field '${safeField}'`,
      {
        code: "VAULT_SECRET_FORBIDDEN",
        details: { field: safeField, reason: "recovery_code" },
      },
    );
  }
}

function normalizeControlledText(
  raw: unknown,
  fieldName: string,
  options: { readonly required: boolean; readonly maxLength: number },
): string | null {
  const safeField = sanitizeFieldLabel(fieldName);
  if (raw === null || raw === undefined) {
    if (options.required) {
      throw new ValidationError(`Emergency Vault field '${safeField}' is required`, {
        code: "VAULT_FIELD_REQUIRED",
        details: { field: safeField },
      });
    }
    return null;
  }
  if (typeof raw !== "string") {
    throw new ValidationError(`Emergency Vault field '${safeField}' must be a string`, {
      code: "VAULT_INVALID_FIELD",
      details: { field: safeField },
    });
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new ValidationError(
      `Control characters are not permitted in Emergency Vault field '${safeField}'`,
      {
        code: "VAULT_INVALID_FIELD",
        details: { field: safeField },
      },
    );
  }

  // Run secret checks BEFORE collapsing whitespace or stripping zero-width markers
  assertNoForbiddenVaultSecrets(raw, safeField);

  const normalized = raw
    .normalize("NFKC")
    .replace(INVISIBLE_FORMAT_RE, "")
    .replace(/\s+/g, " ")
    .trim();

  if (normalized.length === 0) {
    if (options.required) {
      throw new ValidationError(`Emergency Vault field '${safeField}' must not be empty`, {
        code: "VAULT_FIELD_REQUIRED",
        details: { field: safeField },
      });
    }
    return null;
  }

  if (normalized.length > options.maxLength) {
    throw new ValidationError(
      `Emergency Vault field '${safeField}' exceeds maximum length of ${options.maxLength} characters`,
      {
        code: "VAULT_FIELD_TOO_LONG",
        details: { field: safeField, maxLength: options.maxLength },
      },
    );
  }

  // Re-check normalized text so NFKC composition cannot form a secret
  assertNoForbiddenVaultSecrets(normalized, safeField);
  return normalized;
}

function normalizeLast4(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new ValidationError("Emergency Vault field 'last4' must be a 4-digit ASCII string or null", {
      code: "VAULT_INVALID_LAST4",
      details: { field: "last4" },
    });
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new ValidationError("Control characters are not permitted in 'last4'", {
      code: "VAULT_INVALID_LAST4",
      details: { field: "last4" },
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (!ASCII_LAST4_RE.test(trimmed)) {
    throw new ValidationError(
      "Emergency Vault field 'last4' must contain exactly 4 ASCII digits (0-9)",
      {
        code: "VAULT_INVALID_LAST4",
        details: { field: "last4" },
      },
    );
  }
  return trimmed;
}

function validateVaultPublicAddress(
  rawAddress: unknown,
  rawNetwork: unknown,
  section: EmergencySection,
): { readonly publicAddress: string | null; readonly network?: CryptoChain | null } {
  const hasExplicitNetwork = rawNetwork !== undefined;
  let parsedNetwork: CryptoChain | null = null;
  if (rawNetwork !== null && rawNetwork !== undefined) {
    if (typeof rawNetwork !== "string") {
      throw new ValidationError("Emergency Vault field 'network' must be a supported crypto network", {
        code: "VAULT_INVALID_NETWORK",
        details: { field: "network" },
      });
    }
    parsedNetwork = normalizeCryptoChain(rawNetwork.normalize("NFKC"));
  }

  if (rawAddress === null || rawAddress === undefined) {
    if (parsedNetwork !== null) {
      throw new ValidationError(
        "Emergency Vault field 'network' requires a valid 'publicAddress'",
        {
          code: "VAULT_INVALID_ADDRESS",
          details: { field: "publicAddress" },
        },
      );
    }
    return hasExplicitNetwork
      ? { publicAddress: null, network: null }
      : { publicAddress: null };
  }

  if (typeof rawAddress !== "string") {
    throw new ValidationError(
      "Emergency Vault field 'publicAddress' must be a string or null",
      {
        code: "VAULT_INVALID_ADDRESS",
        details: { field: "publicAddress" },
      },
    );
  }

  if (CONTROL_CHAR_RE.test(rawAddress)) {
    throw new ValidationError(
      "Control characters are not permitted in 'publicAddress'",
      {
        code: "VAULT_INVALID_ADDRESS",
        details: { field: "publicAddress" },
      },
    );
  }

  const trimmed = rawAddress
    .normalize("NFKC")
    .replace(INVISIBLE_FORMAT_RE, "")
    .trim();
  if (trimmed.length === 0) {
    if (parsedNetwork !== null) {
      throw new ValidationError(
        "Emergency Vault field 'network' requires a valid 'publicAddress'",
        {
          code: "VAULT_INVALID_ADDRESS",
          details: { field: "publicAddress" },
        },
      );
    }
    return hasExplicitNetwork
      ? { publicAddress: null, network: null }
      : { publicAddress: null };
  }

  if (trimmed.length > MAX_VAULT_TEXT_LENGTH) {
    throw new ValidationError(
      "Emergency Vault field 'publicAddress' exceeds maximum length",
      {
        code: "VAULT_FIELD_TOO_LONG",
        details: { field: "publicAddress", maxLength: MAX_VAULT_TEXT_LENGTH },
      },
    );
  }

  // Reject private keys, seeds, card secrets, tokens BEFORE format checks
  assertNoForbiddenVaultSecrets(trimmed, "publicAddress");
  try {
    assertNoCryptoSecretsInText(trimmed, "publicAddress", "address");
  } catch (err) {
    if (err instanceof ValidationError) {
      throw new ValidationError(
        "Private keys and seed phrases are strictly forbidden in 'publicAddress'",
        {
          code: "VAULT_SECRET_FORBIDDEN",
          details: { field: "publicAddress", reason: "crypto_secret" },
        },
      );
    }
    throw err;
  }

  if (section !== "crypto") {
    throw new ValidationError(
      "Emergency Vault field 'publicAddress' is only allowed in the 'crypto' section",
      {
        code: "VAULT_INVALID_ADDRESS",
        details: { field: "publicAddress", section },
      },
    );
  }

  // Case 1: explicit `network` field provided
  if (parsedNetwork !== null) {
    const validated = assertPublicCryptoAddress(parsedNetwork, trimmed);
    return {
      publicAddress: validated.address,
      network: validated.chain,
    };
  }

  // Case 2: explicit `<chain>:<address>` prefix (supports all networks including Solana/L2 EVM)
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0 && colonIdx < 24) {
    const prefix = trimmed.slice(0, colonIdx);
    const addrPart = trimmed.slice(colonIdx + 1);
    const chain = normalizeCryptoChain(prefix);
    const validated = assertPublicCryptoAddress(chain, addrPart);
    return hasExplicitNetwork
      ? { publicAddress: `${validated.chain}:${validated.address}`, network: validated.chain }
      : { publicAddress: `${validated.chain}:${validated.address}` };
  }

  // Case 3: standalone self-checksummed / unambiguous mainnet format (Bitcoin or EVM)
  // Solana addresses have no built-in checksum, so they require explicit `network: "solana"` or `"solana:<addr>"`.
  if (
    trimmed.toLowerCase().startsWith("bc1") ||
    trimmed.startsWith("1") ||
    trimmed.startsWith("3")
  ) {
    const validated = assertPublicCryptoAddress("bitcoin", trimmed);
    return hasExplicitNetwork
      ? { publicAddress: validated.address, network: validated.chain }
      : { publicAddress: validated.address };
  }

  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) {
    const validated = assertPublicCryptoAddress("ethereum", trimmed);
    return hasExplicitNetwork
      ? { publicAddress: validated.address, network: validated.chain }
      : { publicAddress: validated.address };
  }

  throw new ValidationError(
    "Emergency Vault 'publicAddress' must pass supported network validation (e.g. Bitcoin, Ethereum, or '<network>:<address>')",
    {
      code: "VAULT_INVALID_ADDRESS",
      details: { field: "publicAddress" },
    },
  );
}

/**
 * Strictly validates an Emergency Vault item against §7.2 closed sections,
 * field allowlist (rejecting unknown and forbidden keys with HTTP 422),
 * Unicode normalization, short description length bounds (<= 240 chars),
 * M2 card secret detection, M3 crypto secret detection, forbidden secret patterns,
 * and network-validated public crypto addresses.
 */
export function validateVaultItem(raw: unknown): VaultItem {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("Emergency Vault item must be a JSON object", {
      code: "VAULT_INVALID_PAYLOAD",
    });
  }

  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (isForbiddenVaultKey(key)) {
      const safeKey = sanitizeFieldLabel(key);
      throw new ValidationError(
        `Field '${safeKey}' is strictly forbidden in Emergency Vault`,
        {
          code: "VAULT_SECRET_FORBIDDEN",
          details: { field: safeKey, reason: "forbidden_key" },
        },
      );
    }
    if (!ALLOWED_VAULT_ITEM_KEYS.has(key)) {
      const safeKey = sanitizeFieldLabel(key);
      throw new ValidationError(
        `Unknown field '${safeKey}' is not allowed in Emergency Vault`,
        {
          code: "UNKNOWN_FIELD",
          details: { field: safeKey },
        },
      );
    }
  }

  const rawSection =
    typeof record.section === "string"
      ? record.section.normalize("NFKC").trim()
      : record.section;
  if (!isEmergencySection(rawSection)) {
    throw new ValidationError(
      `Invalid Emergency Vault section; allowed sections: ${EMERGENCY_SECTIONS.join(", ")}`,
      {
        code: "VAULT_INVALID_SECTION",
        details: { field: "section" },
      },
    );
  }

  const label = normalizeControlledText(record.label, "label", {
    required: true,
    maxLength: MAX_VAULT_LABEL_LENGTH,
  })!;
  const contact = normalizeControlledText(record.contact, "contact", {
    required: false,
    maxLength: MAX_VAULT_TEXT_LENGTH,
  });
  const instruction = normalizeControlledText(record.instruction, "instruction", {
    required: false,
    maxLength: MAX_VAULT_TEXT_LENGTH,
  });
  const last4 = normalizeLast4(record.last4);
  const location = normalizeControlledText(record.location, "location", {
    required: false,
    maxLength: MAX_VAULT_TEXT_LENGTH,
  });
  const addressResult = validateVaultPublicAddress(
    record.publicAddress,
    record.network,
    rawSection,
  );

  const item: VaultItem = {
    section: rawSection,
    label,
    contact,
    instruction,
    last4,
    location,
    publicAddress: addressResult.publicAddress,
    ...(addressResult.network !== undefined
      ? { network: addressResult.network }
      : {}),
  };

  return item;
}
