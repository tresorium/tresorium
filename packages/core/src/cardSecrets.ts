import { assertIsoDay } from "./money.js";
import { type Day, ValidationError } from "./types.js";

export const PAYMENT_METHOD_KINDS = [
  "physical",
  "virtual",
  "apple_pay",
  "google_pay",
  "paypal",
  "standing_order",
] as const;

export type PaymentMethodKind = (typeof PAYMENT_METHOD_KINDS)[number];

export const CARD_PAYMENT_METHOD_KINDS = ["physical", "virtual"] as const;
export type CardPaymentMethodKind = (typeof CARD_PAYMENT_METHOD_KINDS)[number];

const PAYMENT_METHOD_KIND_SET: ReadonlySet<string> = new Set(
  PAYMENT_METHOD_KINDS,
);

const ASCII_LAST4_RE = /^[0-9]{4}$/;
const EXPIRY_MONTH_RE = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

/**
 * Normalized (lowercase, separator-stripped) object/query keys that are strictly
 * forbidden because Tresorium NEVER ingests, logs, or stores full card numbers
 * (PAN), CVV/CVC/CID security codes, PINs, or magstripe tracks.
 */
const FORBIDDEN_CARD_SECRET_KEYS: ReadonlySet<string> = new Set([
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
  "cardverificationcode",
  "cardverificationvalue",
  "pin",
  "cardpin",
  "track1",
  "track2",
  "trackdata",
]);

/**
 * Official ISO-13616 IBAN lengths by ISO-3166 alpha-2 country code so complete
 * numeric and alphanumeric IBANs (e.g. `GB29 NWBK 6016 1331 9268 19`,
 * `DE89 3704 0044 0532 0130 00`, `PL61 1090 1014 0000 0712 1981 2874`) are
 * cleanly exempted before PAN detection.
 */
const ISO_IBAN_LENGTHS: Readonly<Record<string, number>> = {
  AD: 24,
  AE: 23,
  AL: 28,
  AT: 20,
  AZ: 28,
  BA: 20,
  BE: 16,
  BG: 22,
  BH: 22,
  BR: 29,
  BY: 28,
  CH: 21,
  CR: 22,
  CY: 28,
  CZ: 24,
  DE: 22,
  DK: 18,
  DO: 28,
  EE: 20,
  EG: 29,
  ES: 24,
  FI: 18,
  FO: 18,
  FR: 27,
  GB: 22,
  GE: 22,
  GI: 23,
  GL: 18,
  GR: 27,
  GT: 28,
  HR: 21,
  HU: 28,
  IE: 22,
  IL: 23,
  IQ: 23,
  IS: 26,
  IT: 27,
  JO: 30,
  KW: 30,
  KZ: 20,
  LB: 28,
  LC: 32,
  LI: 21,
  LT: 20,
  LU: 20,
  LV: 21,
  LY: 25,
  MC: 27,
  MD: 24,
  ME: 22,
  MK: 19,
  MR: 27,
  MT: 31,
  MU: 30,
  NL: 18,
  NO: 15,
  PK: 24,
  PL: 28,
  PS: 29,
  PT: 25,
  QA: 29,
  RO: 24,
  RS: 22,
  SA: 24,
  SC: 31,
  SD: 18,
  SE: 24,
  SI: 19,
  SK: 24,
  SM: 27,
  SO: 23,
  ST: 25,
  SV: 28,
  TL: 23,
  TN: 24,
  TR: 26,
  UA: 29,
  VA: 22,
  VG: 24,
  XK: 20,
};

const UNICODE_DIGIT_RE = /^\p{Nd}$/u;
const ZERO_WIDTH_CHAR_RE = /^[\u200B-\u200D\uFEFF\u00AD]$/;
const IBAN_SEP_CHAR_RE = /^[ \t\u00A0\u2009\u202F\-–—\u2011]$/;
const ALNUM_ASCII_RE = /^[A-Za-z0-9]$/;
const IBAN_START_RE = /(?<![A-Za-z0-9])([A-Za-z]{2})(\d{2})/g;
const POLISH_NRB_GROUPED_REGEXES: readonly RegExp[] = [
  // Uniform horizontal whitespace separator (optional `PL ` + 2 digits + 6x4 digits)
  /(?<![A-Za-z0-9/.:,\-–—\u2011])(?:PL[ \t\u00A0\u2009\u202F]?)?\d{2}(?:[ \t\u00A0\u2009\u202F]+\d{4}){6}(?!\d)/gi,
  // Uniform dash separator (optional `PL-` + 2 digits + 6x4 digits)
  /(?<![A-Za-z0-9/.:,\-–—\u2011])(?:PL[-–—\u2011]?)?\d{2}(?:[-–—\u2011]\d{4}){6}(?!\d)/gi,
];
const ISO_DATE_RE =
  /(?<!\d)(?:19|20)\d{2}([-/.])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?!\d)/g;
const DMY_DATE_RE =
  /(?<!\d)(?:0[1-9]|[12]\d|3[01])([-/.])(?:0[1-9]|1[0-2])\1(?:19|20)\d{2}(?!\d)/g;
const TIME_HMS_RE =
  /(?<!\d)(?:[01]\d|2[0-3])([:.])(?:[0-5]\d)\1(?:[0-5]\d)(?!\d)/g;
// Standard RFC 4122 / RFC 9562 UUIDs (8-4-4-4-12 hex with version 1..8 and variant 8..b)
const RFC4122_UUID_RE =
  /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;

const unicodeDigitCache = new Map<number, string>();

const PAN_UNIFORM_SEPARATORS = [
  "[ \\t\\u00A0\\u2009\\u202F]+",
  "[ \\t\\u00A0\\u2009\\u202F]*[-–—\\u2011][ \\t\\u00A0\\u2009\\u202F]*",
  "\\.",
  "[ \\t\\u00A0\\u2009\\u202F]*\\/[ \\t\\u00A0\\u2009\\u202F]*",
  "_",
] as const;

const MIXED_PAN_SEP =
  "(?:[ \\t\\u00A0\\u2009\\u202F]*[-–—\\u2011][ \\t\\u00A0\\u2009\\u202F]*|[ \\t\\u00A0\\u2009\\u202F]+)";

/**
 * Pass 1 structured PAN matchers (continuous 13–19 digits and non-4x4 uniform
 * separator layouts). Consecutive 4-digit group runs (`N >= 4`) are scanned
 * separately by `collectFourDigitRunCandidates` so sliding 4-group windows
 * catch leading/multi-group PANs without leaking trailing PAN digits.
 */
const UNIFORM_NON_4X4_PAN_REGEXES: readonly RegExp[] = [
  // Continuous 13-19 digits
  /(?<!\d)\d{13,19}(?!\d)/g,
  ...PAN_UNIFORM_SEPARATORS.flatMap((sep) => [
    // 17-19 digits: 4-4-4-4-(1..3), without eating decimal/expiry tails like 08.27, 55.00, 08/27, 08-27
    new RegExp(
      `(?<!\\d)\\d{4}${sep}\\d{4}${sep}\\d{4}${sep}\\d{4}${sep}\\d{1,3}(?!\\d|\\.\\d|,\\d|\\/\\d|[-–—\\u2011]\\d)`,
      "g",
    ),
    // 15 digits: Amex 4-6-5
    new RegExp(`(?<!\\d)\\d{4}${sep}\\d{6}${sep}\\d{5}(?!\\d)`, "g"),
    // 14 digits: Diners 4-6-4
    new RegExp(`(?<!\\d)\\d{4}${sep}\\d{6}${sep}\\d{4}(?!\\d)`, "g"),
    // 13-15 digits: 4-4-4-(1..3)
    new RegExp(
      `(?<!\\d)\\d{4}${sep}\\d{4}${sep}\\d{4}${sep}\\d{1,3}(?!\\d|\\.\\d|,\\d|\\/\\d|[-–—\\u2011]\\d)`,
      "g",
    ),
    // 13-15 digits: 4-5-(4..6)
    new RegExp(`(?<!\\d)\\d{4}${sep}\\d{5}${sep}\\d{4,6}(?!\\d)`, "g"),
    // 13-16 digits: 5-5-(3..6)
    new RegExp(`(?<!\\d)\\d{5}${sep}\\d{5}${sep}\\d{3,6}(?!\\d)`, "g"),
    // 13-19 digits: BIN-6 + 7..13
    new RegExp(`(?<!\\d)\\d{6}${sep}\\d{7,13}(?!\\d)`, "g"),
    // 13-19 digits: 8 + 5..11
    new RegExp(`(?<!\\d)\\d{8}${sep}\\d{5,11}(?!\\d)`, "g"),
  ]),
];

const UNIFORM_4X4_RUN_REGEXES: readonly RegExp[] = PAN_UNIFORM_SEPARATORS.map(
  (sep) => new RegExp(`(?<!\\d)\\d{4}(?:${sep}\\d{4}){3,}(?!\\d)`, "g"),
);

// Pass 2 mixed space/dash fallback (evaluated ONLY on spans not covered by Pass 1)
const MIXED_4X4_RUN_RE = new RegExp(
  `(?<!\\d)\\d{4}(?:${MIXED_PAN_SEP}\\d{4}){3,}(?!\\d)`,
  "g",
);
const MIXED_17_19_PAN_RE = new RegExp(
  `(?<!\\d)\\d{4}${MIXED_PAN_SEP}\\d{4}${MIXED_PAN_SEP}\\d{4}${MIXED_PAN_SEP}\\d{4}${MIXED_PAN_SEP}\\d{1,3}(?!\\d|\\.\\d|,\\d|\\/\\d|[-–—\\u2011]\\d)`,
  "g",
);

// CVV / CVC / CID / CSC / CVN / security code / Polish security code / PIN paired with 3-4 digits
const CVV_FORWARD_RE =
  /(?:^|[^\p{L}\p{N}_])(?:cvv2?|cvc2?|cid|csc|cvn|security[\s_\-–—\u2011]*code|card[\s_\-–—\u2011]*verification(?:[\s_\-–—\u2011]*(?:code|value|number))?|kod[\s_\-–—\u2011]*zabezpieczaj[aą]cy|kod[\s_\-–—\u2011]*bezpiecze[nń]stwa|pin)\b[\s\u00A0\u2009\u202F:=\-–—\u2011#/()[\].]*(?:(?:is|to|nr|no|code|kod)[\s\u00A0\u2009\u202F:=\-–—\u2011#.]*)?(?<!\d)\d{3,4}(?!\d)/giu;

const CVV_REVERSE_RE =
  /(?<!\d)\d{3,4}(?!\d)[\s\u00A0\u2009\u202F:=\-–—\u2011#/()[\]]*(?:cvv2?|cvc2?|cid|csc|cvn)\b/giu;

export interface CardSecretDetection {
  readonly kind: "pan_sequence" | "cvv_pattern";
}

export function isPaymentMethodKind(value: unknown): value is PaymentMethodKind {
  return typeof value === "string" && PAYMENT_METHOD_KIND_SET.has(value);
}

export function requiresLast4ForMethodKind(kind: PaymentMethodKind): boolean {
  return kind === "physical" || kind === "virtual";
}

function normalizeObjectKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s_\-–—\u2011]+/g, "");
}

/**
 * Shared predicate identifying forbidden card-secret keys regardless of case
 * or separator style (e.g. `cvn`, `card_pin`, `security-code`, `cardNumber`,
 * `PAN`, `track2`). Used across HTTP body guards and URL/query log redaction.
 */
export function isForbiddenCardSecretKey(key: string): boolean {
  return FORBIDDEN_CARD_SECRET_KEYS.has(normalizeObjectKey(key));
}

function sanitizeFieldNameForError(fieldName: string): string {
  const safe = fieldName.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
  return safe.length > 0 ? safe : "field";
}

function unicodeDigitToAscii(cp: number): string {
  if (cp >= 0x30 && cp <= 0x39) {
    return String.fromCharCode(cp);
  }
  const cached = unicodeDigitCache.get(cp);
  if (cached !== undefined) {
    return cached;
  }
  // Every Unicode Decimal_Number (Nd) script block consists of contiguous sets of 10 digits (0..9).
  let start = cp;
  while (start > 0 && UNICODE_DIGIT_RE.test(String.fromCodePoint(start - 1))) {
    start -= 1;
  }
  const digit = String((cp - start) % 10);
  unicodeDigitCache.set(cp, digit);
  return digit;
}

interface NormalizedTextMap {
  readonly text: string;
  readonly spans: ReadonlyArray<readonly [number, number]>;
}

/**
 * Normalizes all Unicode decimal digits (`\p{Nd}`) to ASCII `0..9` and strips
 * invisible zero-width joiners/soft-hyphens so obfuscated PAN/CVV sequences
 * cannot bypass detection, while preserving the strict invariant
 * `spans.length === text.length` (pushing one UTF-16 `[start, end]` span per
 * emitted UTF-16 code unit, including astral characters such as `💳`).
 */
function buildNormalizedTextMap(input: string): NormalizedTextMap {
  const chars: string[] = [];
  const spans: Array<readonly [number, number]> = [];
  let i = 0;
  while (i < input.length) {
    const cp = input.codePointAt(i)!;
    const width = cp > 0xffff ? 2 : 1;
    const ch = input.slice(i, i + width);
    if (!ZERO_WIDTH_CHAR_RE.test(ch)) {
      let outCh: string;
      if (cp >= 0x30 && cp <= 0x39) {
        outCh = ch;
      } else if (UNICODE_DIGIT_RE.test(ch)) {
        outCh = unicodeDigitToAscii(cp);
      } else {
        outCh = ch;
      }
      chars.push(outCh);
      const span: readonly [number, number] = [i, i + width];
      for (let u = 0; u < outCh.length; u += 1) {
        spans.push(span);
      }
    }
    i += width;
  }
  return { text: chars.join(""), spans };
}

/**
 * Verifies ISO 13616 IBAN mod-97 checksum on a compact uppercase alphanumeric IBAN.
 */
function isValidIsoIbanFull(compactUpper: string): boolean {
  if (compactUpper.length < 15 || compactUpper.length > 34) return false;
  const rearranged = `${compactUpper.slice(4)}${compactUpper.slice(0, 4)}`;
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i += 1) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      const val = code - 55; // A=10 .. Z=35
      remainder = (remainder * 100 + val) % 97;
    } else {
      return false;
    }
  }
  return remainder === 1;
}

/**
 * Replaces exempt non-PAN financial tokens (complete ISO-13616 IBANs including
 * alphanumeric ones like GB/NL/FR, 26-digit Polish NRB/IBANs, ISO/DMY calendar
 * dates, and HH:MM:SS / HH.MM.SS timestamps) with equal-length ASCII spaces so
 * they NEVER falsely trigger PAN detection and NEVER merge into an adjacent PAN.
 */
function blankExemptTokensForPanScan(normalized: string): string {
  // Split strictly by UTF-16 code unit (NOT Array.from) so indices stay aligned
  // with RegExp.exec().index even when astral characters (e.g. 💳) precede matches.
  const buf = normalized.split("");
  const blankRange = (start: number, end: number): void => {
    for (let idx = start; idx < end; idx += 1) {
      buf[idx] = " ";
    }
  };

  // 1. Complete ISO-13616 IBANs (numeric and alphanumeric, exact official country length + mod-97)
  IBAN_START_RE.lastIndex = 0;
  let ibanMatch: RegExpExecArray | null;
  while ((ibanMatch = IBAN_START_RE.exec(normalized)) !== null) {
    const country = ibanMatch[1]!.toUpperCase();
    const expectedLen = ISO_IBAN_LENGTHS[country];
    if (expectedLen === undefined) continue;

    const start = ibanMatch.index;
    let pos = start;
    let compact = "";
    let prevWasSep = false;
    while (pos < normalized.length && compact.length < expectedLen) {
      const ch = normalized.charAt(pos);
      if (ALNUM_ASCII_RE.test(ch)) {
        compact += ch.toUpperCase();
        prevWasSep = false;
        pos += 1;
      } else if (IBAN_SEP_CHAR_RE.test(ch) && !prevWasSep && compact.length >= 2) {
        prevWasSep = true;
        pos += 1;
      } else {
        break;
      }
    }

    if (
      compact.length === expectedLen &&
      (pos === normalized.length || !ALNUM_ASCII_RE.test(normalized.charAt(pos))) &&
      isValidIsoIbanFull(compact)
    ) {
      blankRange(start, pos);
      IBAN_START_RE.lastIndex = pos;
    }
  }

  // 2. Calendar dates (YYYY-MM-DD, DD.MM.YYYY, etc.), timestamps (HH:MM:SS, HH.MM.SS),
  // and RFC 4122/9562 UUIDs (only when they cannot mask a preceding BIN-6/8 grouped PAN)
  // MUST run BEFORE grouped Polish NRB scanning so they never falsely trigger PAN
  // detection or contribute digits to form a fake 26-digit NRB around a real PAN.
  const afterIban = buf.join("");
  RFC4122_UUID_RE.lastIndex = 0;
  let uuidMatch: RegExpExecArray | null;
  while ((uuidMatch = RFC4122_UUID_RE.exec(afterIban)) !== null) {
    const matchedUuid = uuidMatch[0];
    const beforeUuid = afterIban.slice(0, uuidMatch.index);
    if (
      /^\d{8}-/.test(matchedUuid) &&
      /(?<!\d)\d{5,8}[ \t\u00A0\u2009\u202F\-–—\u2011./_]+$/.test(beforeUuid)
    ) {
      continue;
    }
    blankRange(uuidMatch.index, uuidMatch.index + matchedUuid.length);
  }
  for (const regex of [ISO_DATE_RE, DMY_DATE_RE, TIME_HMS_RE]) {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(afterIban)) !== null) {
      blankRange(m.index, m.index + m[0].length);
    }
  }

  // 3. Validated 26-digit grouped Polish NRBs (uniform separator + mod-97 checksum).
  // Unspaced 26-digit NRBs already never match `(?<!\d)\d{13,19}(?!\d)`.
  const afterDates = buf.join("");
  for (const nrbRegex of POLISH_NRB_GROUPED_REGEXES) {
    nrbRegex.lastIndex = 0;
    let nrbMatch: RegExpExecArray | null;
    while ((nrbMatch = nrbRegex.exec(afterDates)) !== null) {
      const digits26 = nrbMatch[0].replace(/\D/g, "");
      if (digits26.length === 26 && isValidIsoIbanFull(`PL${digits26}`)) {
        blankRange(nrbMatch.index, nrbMatch.index + nrbMatch[0].length);
      }
    }
  }

  return buf.join("");
}

interface TextMatchRange {
  readonly start: number;
  readonly end: number;
  readonly kind: "pan_sequence" | "cvv_pattern";
  readonly replacement: string;
}

function isStandaloneYear(group4: string): boolean {
  const n = Number.parseInt(group4, 10);
  return n >= 1900 && n <= 2099;
}

function isCardNetworkPrefix(group4: string): boolean {
  const n = Number.parseInt(group4, 10);
  return (n >= 2200 && n <= 2720) || (n >= 3000 && n <= 6999);
}

function collectFourDigitRunCandidates(
  scanText: string,
  runRegex: RegExp,
): TextMatchRange[] {
  const out: TextMatchRange[] = [];
  runRegex.lastIndex = 0;
  let runMatch: RegExpExecArray | null;
  while ((runMatch = runRegex.exec(scanText)) !== null) {
    const groups: Array<{
      readonly start: number;
      readonly end: number;
      readonly text: string;
    }> = [];
    const groupRe = /\d{4}/g;
    let gm: RegExpExecArray | null;
    while ((gm = groupRe.exec(runMatch[0])) !== null) {
      const gStart = runMatch.index + gm.index;
      groups.push({ start: gStart, end: gStart + 4, text: gm[0] });
    }
    const n = groups.length;
    if (n < 4) continue;

    if (n === 4) {
      out.push({
        start: groups[0]!.start,
        end: groups[3]!.end,
        kind: "pan_sequence",
        replacement: `****${groups[3]!.text}`,
      });
      continue;
    }

    // Preserve a trailing standalone 4-digit year (e.g. `Visa 4111 1111 1111 1111 2027`)
    // ONLY when the first group is a payment-card IIN and the second group cannot
    // itself start an overlapping card PAN whose last4 happens to be a year.
    if (
      n === 5 &&
      isStandaloneYear(groups[4]!.text) &&
      isCardNetworkPrefix(groups[0]!.text) &&
      !isCardNetworkPrefix(groups[1]!.text)
    ) {
      out.push({
        start: groups[0]!.start,
        end: groups[3]!.end,
        kind: "pan_sequence",
        replacement: `****${groups[3]!.text}`,
      });
      continue;
    }

    // For all other 5+ consecutive 4-digit runs, emit every sliding 4-group window
    // so overlapping windows merge cleanly into full redaction with zero PAN leakage.
    for (let i = 0; i <= n - 4; i += 1) {
      out.push({
        start: groups[i]!.start,
        end: groups[i + 3]!.end,
        kind: "pan_sequence",
        replacement: `****${groups[i + 3]!.text}`,
      });
    }
  }
  return out;
}

function collectRegexPanCandidates(
  scanText: string,
  regexes: readonly RegExp[],
): TextMatchRange[] {
  const out: TextMatchRange[] = [];
  for (const regex of regexes) {
    regex.lastIndex = 0;
    let panMatch: RegExpExecArray | null;
    while ((panMatch = regex.exec(scanText)) !== null) {
      const rawMatched = panMatch[0];
      const digitsOnly = rawMatched.replace(/\D/g, "");
      if (digitsOnly.length < 13 || digitsOnly.length > 19) {
        continue;
      }
      out.push({
        start: panMatch.index,
        end: panMatch.index + rawMatched.length,
        kind: "pan_sequence",
        replacement: `****${digitsOnly.slice(-4)}`,
      });
    }
  }
  return out;
}

function mergePanCandidates(
  candidates: readonly TextMatchRange[],
): TextMatchRange[] {
  if (candidates.length === 0) return [];
  const sorted = [...candidates].sort(
    (a, b) => a.start - b.start || b.end - a.end,
  );
  const merged: Array<{
    start: number;
    end: number;
    kind: "pan_sequence";
    replacement: string;
  }> = [];

  for (const cand of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && cand.start < prev.end) {
      if (cand.end > prev.end) {
        // Overlapping PAN candidates extending past prev.end merge into full
        // redaction so shifted/overlapping windows never leak PAN digits.
        prev.end = cand.end;
        prev.replacement = "[REDACTED]";
      } else if (
        cand.start > prev.start ||
        cand.replacement === "[REDACTED]"
      ) {
        // A shifted overlapping sub-match (starting strictly after prev.start)
        // or a candidate already requesting full redaction upgrades to [REDACTED]
        // so ambiguous multi-window spans expose zero PAN digits.
        prev.replacement = "[REDACTED]";
      }
    } else {
      merged.push({
        start: cand.start,
        end: cand.end,
        kind: "pan_sequence",
        replacement: cand.replacement,
      });
    }
  }

  return merged;
}

/**
 * Returns true ONLY for a standalone, card-IIN-prefixed Pass 1 PAN matched
 * with a non-space separator (e.g. `4539-8821-7743-0042` inside
 * `ZAKUP 2026 4539-8821-7743-0042`) that is safe to blank before Pass 2 so
 * Pass 2 does not unnecessarily absorb adjacent non-PAN tokens.
 *
 * Space-separated Pass 1 matches and non-IIN / dash-adjacent matches NEVER
 * blank `mixedScanBuf`, ensuring Pass 2 sees every mixed-separator PAN span
 * and merges overlaps into `[REDACTED]` with zero PAN digit leakage.
 */
function shouldBlankBeforeMixedFallback(
  panScanText: string,
  range: TextMatchRange,
): boolean {
  if (range.replacement === "[REDACTED]") {
    return false;
  }
  const matched = panScanText.slice(range.start, range.end);
  if (!/[-–—\u2011./_]/.test(matched)) {
    return false;
  }
  const before = panScanText.slice(0, range.start);
  if (/[-–—\u2011][ \t\u00A0\u2009\u202F]*$/.test(before)) {
    return false;
  }
  const after = panScanText.slice(range.end);
  if (/^[ \t\u00A0\u2009\u202F]*[-–—\u2011][ \t\u00A0\u2009\u202F]*\d/.test(after)) {
    return false;
  }
  const digitsOnly = matched.replace(/\D/g, "");
  if (digitsOnly.length < 8) {
    return false;
  }
  const first4 = digitsOnly.slice(0, 4);
  if (!isCardNetworkPrefix(first4)) {
    return false;
  }
  const prev4Match = /(?<!\d)(\d{4})[ \t\u00A0\u2009\u202F]+$/.exec(before);
  if (prev4Match && isCardNetworkPrefix(prev4Match[1]!)) {
    return false;
  }
  const next4Match = /^[ \t\u00A0\u2009\u202F]+(\d{4})(?!\d)/.exec(after);
  if (next4Match && isCardNetworkPrefix(digitsOnly.slice(4, 8))) {
    return false;
  }
  return true;
}

function findCardSecretMatches(normalized: string): TextMatchRange[] {
  const panScanText = blankExemptTokensForPanScan(normalized);

  // Pass 1: continuous 13-19 digits and uniform-separator PAN patterns & 4-digit runs
  const pass1Candidates: TextMatchRange[] = [
    ...collectRegexPanCandidates(panScanText, UNIFORM_NON_4X4_PAN_REGEXES),
    ...UNIFORM_4X4_RUN_REGEXES.flatMap((runRe) =>
      collectFourDigitRunCandidates(panScanText, runRe),
    ),
  ];
  const pass1Merged = mergePanCandidates(pass1Candidates);

  // Pass 2: mixed space/dash fallback. Only blank standalone non-space
  // card-IIN-prefixed Pass 1 PANs (so e.g. `ZAKUP 2026 4539-8821-7743-0042`
  // keeps `2026` intact), while leaving space-separated and ambiguous Pass 1
  // spans unblanked so Pass 2 catches mixed-separator PANs and merges overlaps.
  const mixedScanBuf = panScanText.split("");
  for (const range of pass1Merged) {
    if (!shouldBlankBeforeMixedFallback(panScanText, range)) {
      continue;
    }
    for (let idx = range.start; idx < range.end; idx += 1) {
      mixedScanBuf[idx] = " ";
    }
  }
  const mixedScanText = mixedScanBuf.join("");
  const pass2Candidates: TextMatchRange[] = [
    ...collectRegexPanCandidates(mixedScanText, [MIXED_17_19_PAN_RE]),
    ...collectFourDigitRunCandidates(mixedScanText, MIXED_4X4_RUN_RE),
  ];

  const ranges: TextMatchRange[] = mergePanCandidates([
    ...pass1Merged,
    ...pass2Candidates,
  ]);

  const forwardCvvRanges: TextMatchRange[] = [];
  CVV_FORWARD_RE.lastIndex = 0;
  let fwdMatch: RegExpExecArray | null;
  while ((fwdMatch = CVV_FORWARD_RE.exec(normalized)) !== null) {
    let matchStart = fwdMatch.index;
    let matchText = fwdMatch[0];
    // Preserve a leading boundary separator code point matched by `(?:^|[^\p{L}\p{N}_])`
    if (matchText.length > 0) {
      const firstCp = matchText.codePointAt(0)!;
      const firstWidth = firstCp > 0xffff ? 2 : 1;
      const firstChar = matchText.slice(0, firstWidth);
      if (/^[^\p{L}\p{N}_]$/u.test(firstChar)) {
        matchStart += firstWidth;
        matchText = matchText.slice(firstWidth);
      }
    }
    const range: TextMatchRange = {
      start: matchStart,
      end: matchStart + matchText.length,
      kind: "cvv_pattern",
      replacement: "[REDACTED]",
    };
    forwardCvvRanges.push(range);
    ranges.push(range);
  }

  // Only emit reverse `<3-4 digits> CVV` matches when the CVV keyword is NOT
  // already part of a forward `CVV <3-4 digits>` match (so `PAN CVV 739` masks
  // cleanly to `****9903 [REDACTED]` without erroneously consuming the PAN's
  // trailing 4 digits as a reversed CVV).
  CVV_REVERSE_RE.lastIndex = 0;
  let revMatch: RegExpExecArray | null;
  while ((revMatch = CVV_REVERSE_RE.exec(normalized)) !== null) {
    const revStart = revMatch.index;
    const revEnd = revStart + revMatch[0].length;
    const overlapsForward = forwardCvvRanges.some(
      (fwd) => revStart < fwd.end && revEnd > fwd.start,
    );
    if (overlapsForward) continue;
    ranges.push({
      start: revStart,
      end: revEnd,
      kind: "cvv_pattern",
      replacement: "[REDACTED]",
    });
  }

  return ranges;
}

/**
 * Inspects free-form text for PAN-like 13–19 digit sequences (including
 * Unicode digits, Unicode dashes/spaces, slashes, and trailing dates/amounts)
 * or CVV/CVC/PIN patterns.
 */
export function detectCardSecretInText(
  value: string,
): CardSecretDetection | null {
  if (value.length === 0) return null;
  const { text } = buildNormalizedTextMap(value);
  const matches = findCardSecretMatches(text);
  if (matches.length === 0) return null;
  return { kind: matches[0]!.kind };
}

/**
 * Shared validator for user-authored text fields (payment method labels,
 * transaction payee/title/costCenter/split notes, and future M2-11/M2-16
 * document notes & manual OCR edits).
 *
 * Throws `422 ValidationError` (`code: "CARD_SECRET_FORBIDDEN"`) without ever
 * echoing the rejected secret value in the error message or details.
 */
export function assertNoCardSecretsInText(
  value: string | null | undefined,
  fieldName: string,
): void {
  if (value === null || value === undefined || value.length === 0) {
    return;
  }
  const hit = detectCardSecretInText(value);
  if (hit !== null) {
    const safeField = sanitizeFieldNameForError(fieldName);
    throw new ValidationError(
      `Card secrets (PAN, CVV/CVC, or PIN) are strictly forbidden in ${safeField}`,
      {
        code: "CARD_SECRET_FORBIDDEN",
        details: {
          field: safeField,
          reason: hit.kind,
        },
      },
    );
  }
}

/**
 * Rejects any forbidden card-secret keys (PAN, cardNumber, CVV/CVC/CVV2,
 * securityCode, PIN, track1/track2) recursively on a payload BEFORE logging,
 * validation, or database access. When `allowedKeys` is provided, also rejects
 * unknown top-level keys with HTTP 422.
 */
export function assertNoForbiddenCardKeys(
  payload: unknown,
  allowedKeys?: ReadonlySet<string>,
): void {
  if (payload === null || payload === undefined || typeof payload !== "object") {
    return;
  }

  const visit = (node: unknown, depth: number, isRoot: boolean): void => {
    if (depth > 16 || node === null || typeof node !== "object") {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth + 1, false);
      }
      return;
    }

    const record = node as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (isForbiddenCardSecretKey(key)) {
        const safeKey = sanitizeFieldNameForError(key);
        throw new ValidationError(
          `Field '${safeKey}' is strictly forbidden: Tresorium never accepts full card numbers, CVV/CVC, or PINs`,
          {
            code: "CARD_SECRET_FORBIDDEN",
            details: {
              field: safeKey,
              reason: "forbidden_key",
            },
          },
        );
      }
      if (isRoot && allowedKeys !== undefined && !allowedKeys.has(key)) {
        const safeKey = sanitizeFieldNameForError(key);
        throw new ValidationError(`Unknown field '${safeKey}' is not allowed`, {
          code: "UNKNOWN_FIELD",
          details: {
            field: safeKey,
          },
        });
      }
      visit(record[key], depth + 1, false);
    }
  };

  visit(payload, 0, true);
}

/**
 * Validates `last4` strictly as 4 ASCII digits (`^[0-9]{4}$`), preserving
 * leading zeros (e.g. `"0042"`). Required for `physical` and `virtual` cards,
 * optional (`null`) for wallets, PayPal, and standing orders.
 */
export function validateAsciiLast4(
  last4: string | null | undefined,
  kind: PaymentMethodKind,
): string | null {
  if (last4 === null || last4 === undefined) {
    if (requiresLast4ForMethodKind(kind)) {
      throw new ValidationError(
        "Card payment methods require exactly 4 ASCII digits in last4",
        {
          code: "LAST4_REQUIRED",
          details: { field: "last4" },
        },
      );
    }
    return null;
  }

  if (typeof last4 !== "string") {
    throw new ValidationError("last4 must be a 4-digit ASCII string or null", {
      code: "INVALID_LAST4",
      details: { field: "last4" },
    });
  }

  if (last4.length === 0) {
    if (requiresLast4ForMethodKind(kind)) {
      throw new ValidationError(
        "Card payment methods require exactly 4 ASCII digits in last4",
        {
          code: "LAST4_REQUIRED",
          details: { field: "last4" },
        },
      );
    }
    return null;
  }

  if (!ASCII_LAST4_RE.test(last4)) {
    // Never echo the invalid value in case the caller mistakenly typed a full PAN
    throw new ValidationError(
      "last4 must contain strictly 4 ASCII digits (0-9)",
      {
        code: "INVALID_LAST4",
        details: { field: "last4" },
      },
    );
  }

  return last4;
}

/**
 * Validates optional card expiry month (`YYYY-MM`, ASCII digits only, month `01..12`).
 */
export function validateExpiryMonth(
  expiryMonth: string | null | undefined,
): string | null {
  if (expiryMonth === null || expiryMonth === undefined) {
    return null;
  }
  if (typeof expiryMonth !== "string" || !EXPIRY_MONTH_RE.test(expiryMonth)) {
    throw new ValidationError("expiryMonth must use YYYY-MM format (01..12)", {
      code: "INVALID_EXPIRY_MONTH",
      details: { field: "expiryMonth" },
    });
  }
  return expiryMonth;
}

/**
 * Computes the last calendar day (`YYYY-MM-DD`) of a validated `YYYY-MM` month,
 * including leap-year February handling (`2026-02` -> `2026-02-28`, `2028-02` -> `2028-02-29`).
 */
export function lastDayOfExpiryMonth(expiryMonth: string): Day {
  const valid = validateExpiryMonth(expiryMonth);
  if (valid === null) {
    throw new ValidationError("expiryMonth is required", {
      code: "INVALID_EXPIRY_MONTH",
      details: { field: "expiryMonth" },
    });
  }
  const year = Number.parseInt(valid.slice(0, 4), 10);
  const month = Number.parseInt(valid.slice(5, 7), 10);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return assertIsoDay(
    `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`,
  );
}

/**
 * A payment method with `expiryMonth` is valid strictly through the last
 * calendar day of that month in the workspace's local timezone and expires on
 * the first day of the following month.
 */
export function isMethodExpired(
  expiryMonth: string | null | undefined,
  asOfDay: Day,
): boolean {
  const valid = validateExpiryMonth(expiryMonth);
  if (valid === null) return false;
  const safeDay = assertIsoDay(asOfDay);
  const validThrough = lastDayOfExpiryMonth(valid);
  return safeDay > validThrough;
}

/**
 * Masks any PAN-like 13–19 digit sequences (preserving at most `****` + ASCII
 * last4) and strips CVV/CVC/PIN patterns in untrusted imported bank rows or
 * OCR text, safely handling astral Unicode characters (e.g. `💳`) and merging
 * overlapping secret spans (e.g. `CVV 4539 8821 7743 0042` -> `[REDACTED]`)
 * while preserving surrounding text, dates, amounts, and IBANs intact.
 */
export function maskCardSecretsInImportedText(text: string): string {
  if (text.length === 0) return text;
  const { text: normalized, spans } = buildNormalizedTextMap(text);
  const matches = findCardSecretMatches(normalized);
  if (matches.length === 0) return text;

  const rawEdits = matches
    .map((m) => ({
      start: spans[m.start]![0],
      end: spans[m.end - 1]![1],
      replacement: m.replacement,
    }))
    .sort((a, b) => a.start - b.start || b.end - a.end);

  // Merge overlapping intervals instead of dropping them so overlapping CVV/PIN + PAN
  // spans redact the entire combined secret range with zero digit leakage.
  const merged: Array<{ start: number; end: number; replacement: string }> = [];
  for (const edit of rawEdits) {
    const prev = merged[merged.length - 1];
    if (prev && edit.start < prev.end) {
      prev.end = Math.max(prev.end, edit.end);
      prev.replacement = "[REDACTED]";
    } else {
      merged.push({ ...edit });
    }
  }

  let out = "";
  let pos = 0;
  for (const edit of merged) {
    out += text.slice(pos, edit.start);
    out += edit.replacement;
    pos = edit.end;
  }
  out += text.slice(pos);
  return out;
}

/**
 * Alias ready for M2-11/M2-16 document OCR pipelines so OCR text passes through
 * the exact same PAN/CVV masking rules as imported bank rows.
 */
export const maskCardSecretsInOcrText = maskCardSecretsInImportedText;
