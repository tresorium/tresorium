import { assertNoCardSecretsInText } from "./cardSecrets.js";
import {
  assertIsoDay,
  assertPgBigInt,
  currencyScale,
  minor,
  MoneyOverflowError,
  normalizeCurrency,
  roundRatio,
  type SupportedCurrency,
} from "./money.js";
import type { BrokerParser, Grid } from "./ports.js";
import {
  type Currency,
  type Day,
  type Id,
  type Instant,
  isUuid,
  type Money,
  type Qty,
  type Ratio,
  ValidationError,
} from "./types.js";
import {
  computeTradeCashDeltaMinor,
  DEFAULT_INSTRUMENT_SCALE,
  type InstrumentKind,
  type InstrumentSpec,
  isInstrumentKind,
  MAX_INSTRUMENT_SCALE,
  type Trade,
  type TradeKind,
} from "./wealth/trades.js";

export const UNBOUND_PORTFOLIO_ID: Id =
  "00000000-0000-0000-0000-000000000000";

export const BROKER_DATE_FORMATS = [
  "auto",
  "YYYY-MM-DD",
  "DD.MM.YYYY",
  "DD-MM-YYYY",
  "DD/MM/YYYY",
  "MM/DD/YYYY",
  "YYYY/MM/DD",
  "YYYYMMDD",
  "excel_serial",
] as const;
export type BrokerDateFormat = (typeof BROKER_DATE_FORMATS)[number];

export const BROKER_DECIMAL_SEPARATORS = [".", ",", "auto"] as const;
export type BrokerDecimalSeparator = (typeof BROKER_DECIMAL_SEPARATORS)[number];

export const BROKER_SIGN_CONVENTIONS = ["normal", "inverted"] as const;
export type BrokerSignConvention = (typeof BROKER_SIGN_CONVENTIONS)[number];

export interface BrokerMappingColumnsConfig {
  readonly occurredAt?: number | null;
  readonly occurredDate?: number | null;
  readonly occurredTime?: number | null;
  readonly taxDay?: number | null;
  readonly kind?: number | null;
  readonly symbol?: number | null;
  readonly isin?: number | null;
  readonly mic?: number | null;
  readonly name?: number | null;
  readonly instrumentKind?: number | null;
  readonly quantity?: number | null;
  readonly unitPrice?: number | null;
  readonly gross?: number | null;
  readonly fee?: number | null;
  readonly currency?: number | null;
  readonly feeCurrency?: number | null;
  readonly externalId?: number | null;
  readonly splitRatio?: number | null;
  readonly comment?: number | null;
}

export interface BrokerMappingConfig {
  readonly delimiter?: "," | ";" | "\t" | "|";
  readonly headerRowIndex: number;
  readonly firstDataRowIndex?: number;
  readonly columns: BrokerMappingColumnsConfig;
  readonly dateFormat: BrokerDateFormat;
  readonly decimalSeparator: BrokerDecimalSeparator;
  readonly signConvention?: BrokerSignConvention;
  readonly defaultCurrency?: string;
  readonly defaultKind?: TradeKind;
  readonly defaultInstrumentKind?: InstrumentKind;
}

export interface BrokerImportConfirmations {
  readonly intradayOrder?: boolean;
  readonly taxDay?: boolean;
}

export interface ParseTradesOptions {
  readonly portfolioId?: Id;
  readonly mapping?: BrokerMappingConfig;
  readonly isinOverrides?: Readonly<Record<string, string>>;
  readonly taxDayOverrides?: Readonly<Record<string, Day>>;
  readonly sequenceOverrides?: Readonly<Record<string, number>>;
  readonly confirmations?: BrokerImportConfirmations;
  readonly parsers?: readonly BrokerParser[];
}

export interface BrokerPreviewTradeEntry {
  readonly rowIndex: number;
  readonly gridRowIndex: number;
  readonly trade: Trade;
  readonly hasExplicitTime: boolean;
  readonly hasExplicitTaxDay: boolean;
}

export interface BrokerRejectedRow {
  readonly rowIndex: number;
  readonly gridRowIndex: number;
  readonly code: string;
  readonly message: string;
  readonly rawRow: readonly string[];
}

export interface BrokerMissingIsin {
  readonly rowIndex: number;
  readonly gridRowIndex: number;
  readonly symbol: string;
  readonly name: string;
  readonly kind: InstrumentKind;
  readonly currency: SupportedCurrency;
}

export type BrokerIntradayConflictReason =
  | "MISSING_INTRADAY_TIME"
  | "EQUAL_TIMESTAMP_CONFLICT";

export interface BrokerIntradayConflict {
  readonly day: Day;
  readonly instrumentKey: string;
  readonly symbol: string;
  readonly isin: string | null;
  readonly reason: BrokerIntradayConflictReason;
  readonly hasMixedDirections: boolean;
  readonly rowIndices: readonly number[];
  readonly suggestedSequences: Readonly<Record<string, number>>;
}

export type BrokerAmbiguousTaxDayReason =
  | "MISSING_SETTLEMENT_DATE"
  | "AMBIGUOUS_NUMERIC_DATE"
  | "CROSS_YEAR_SETTLEMENT"
  | "SETTLEMENT_BEFORE_TRADE";

export interface BrokerAmbiguousTaxDay {
  readonly rowIndex: number;
  readonly gridRowIndex: number;
  readonly symbol: string | null;
  readonly kind: TradeKind;
  readonly occurredDay: Day;
  readonly inferredTaxDay: Day;
  readonly reason: BrokerAmbiguousTaxDayReason;
}

export interface BrokerDeclaredControlSummary {
  readonly tradeCount?: number;
  readonly grossByCurrency?: Readonly<Record<string, string>>;
  readonly feeByCurrency?: Readonly<Record<string, string>>;
  readonly netCashByCurrency?: Readonly<Record<string, string>>;
}

export interface BrokerControlCheck {
  readonly matched: boolean;
  readonly tradeCount: number;
  readonly grossByCurrency: Readonly<Record<string, string>>;
  readonly feeByCurrency: Readonly<Record<string, string>>;
  readonly netCashByCurrency: Readonly<Record<string, string>>;
  readonly rowMismatches: number;
  readonly declaredSummary: BrokerDeclaredControlSummary | null;
  readonly declaredMismatchMessage: string | null;
}

export interface BrokerImportPreview {
  readonly brokerId: string;
  readonly brokerName: string;
  readonly exportVersion: string;
  readonly verifiedOnRealSample: boolean;
  readonly headerRowIndex: number;
  readonly needsMapping: boolean;
  readonly events: readonly Trade[];
  readonly entries: readonly BrokerPreviewTradeEntry[];
  readonly rejectedRows: readonly BrokerRejectedRow[];
  readonly missingIsins: readonly BrokerMissingIsin[];
  readonly intradayOrderConflicts: readonly BrokerIntradayConflict[];
  readonly ambiguousTaxDays: readonly BrokerAmbiguousTaxDay[];
  readonly controlCheck: BrokerControlCheck;
  readonly skippedRowCount: number;
  readonly requiresConfirmation: {
    readonly intradayOrder: boolean;
    readonly taxDay: boolean;
  };
}

export interface DetailedBrokerParser extends BrokerParser {
  readonly brokerKey: string;
  readonly brokerName: string;
  readonly exportVersion: string;
  readonly confirmedHeaders: readonly string[];
  readonly verifiedOnRealSample: false;
  matches(grid: Grid): boolean;
  preview(grid: Grid, options?: ParseTradesOptions): BrokerImportPreview;
}

export interface BrokerKindRule {
  readonly tokens: readonly string[];
  readonly kind: TradeKind;
  readonly instrumentKindHint?: InstrumentKind;
}

export interface TabularBrokerHeaderAliases {
  readonly occurredAt?: readonly string[];
  readonly occurredDate?: readonly string[];
  readonly occurredTime?: readonly string[];
  readonly taxDay?: readonly string[];
  readonly kind?: readonly string[];
  readonly symbol?: readonly string[];
  readonly isin?: readonly string[];
  readonly mic?: readonly string[];
  readonly name?: readonly string[];
  readonly instrumentKind?: readonly string[];
  readonly quantity?: readonly string[];
  readonly unitPrice?: readonly string[];
  readonly gross?: readonly string[];
  readonly fee?: readonly string[];
  readonly currency?: readonly string[];
  readonly feeCurrency?: readonly string[];
  readonly externalId?: readonly string[];
  readonly splitRatio?: readonly string[];
  readonly comment?: readonly string[];
}

export interface TabularBrokerProfile {
  readonly id: string;
  readonly version: string;
  readonly brokerKey: string;
  readonly brokerName: string;
  readonly exportVersion: string;
  readonly verifiedOnRealSample: false;
  readonly confirmedHeaders: readonly string[];
  readonly requiredHeaderGroups: readonly (readonly string[])[];
  readonly headerAliases: TabularBrokerHeaderAliases;
  readonly dateFormat: BrokerDateFormat;
  readonly decimalSeparator: BrokerDecimalSeparator;
  readonly signConvention?: BrokerSignConvention;
  readonly defaultCurrency?: SupportedCurrency;
  readonly allowNetCashGrossColumn?: boolean;
  readonly kindRules?: readonly BrokerKindRule[];
  readonly exchangeToMic?: Readonly<Record<string, string>>;
  readonly instrumentKindRules?: Readonly<Record<string, InstrumentKind>>;
  readonly shouldSkipRow?: (
    row: readonly string[],
    normalizedByCol: ReadonlyMap<string, number>,
  ) => boolean;
  readonly extractControlSummary?: (
    grid: Grid,
    headerRowIndex: number,
  ) => BrokerDeclaredControlSummary | null;
}

class BrokerRowParseError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BrokerRowParseError";
    this.code = code;
  }
}

const MAX_HEADER_SCAN_ROWS = 60;
const MAX_SYMBOL_LENGTH = 64;
const MAX_INSTRUMENT_NAME_LENGTH = 200;
const MAX_ISIN_LENGTH = 32;
const MAX_MIC_LENGTH = 16;

const LATIN_SPECIAL_MAP: Readonly<Record<string, string>> = {
  ł: "l",
  Ł: "l",
  đ: "d",
  Đ: "d",
  ø: "o",
  Ø: "o",
  ß: "ss",
  æ: "ae",
  Æ: "ae",
  œ: "oe",
  Œ: "oe",
};
const LATIN_SPECIAL_RE = /[łŁđĐøØßæÆœŒ]/g;
const DIACRITIC_RE = /\p{Diacritic}/gu;
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu;

const GROUPING_DOT_RE = /^\d{1,3}(?:\.\d{3})+$/;
const GROUPING_COMMA_RE = /^\d{1,3}(?:,\d{3})+$/;

const TIME_HMS_OPT =
  "(?:[T ](\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d{1,3}))?)?(Z|[+-]\\d{2}:?\\d{2})?)?";
const RE_YMD_DASH_DT = new RegExp(`^(\\d{4})-(\\d{2})-(\\d{2})${TIME_HMS_OPT}$`);
const RE_YMD_SLASH_DT = new RegExp(
  `^(\\d{4})\\/(\\d{2})\\/(\\d{2})${TIME_HMS_OPT}$`,
);
const RE_DMY_DOT_DT = new RegExp(`^(\\d{2})\\.(\\d{2})\\.(\\d{4})${TIME_HMS_OPT}$`);
const RE_DMY_DASH_DT = new RegExp(`^(\\d{2})-(\\d{2})-(\\d{4})${TIME_HMS_OPT}$`);
const RE_SLASH_2_2_4_DT = new RegExp(
  `^(\\d{2})\\/(\\d{2})\\/(\\d{4})${TIME_HMS_OPT}$`,
);
const RE_YMD_COMPACT = /^(\d{4})(\d{2})(\d{2})$/;
const RE_TIME_ONLY = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;
const RE_EXCEL_SERIAL = /^(\d{4,5})(?:\.(\d+))?$/;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Pure TypeScript FIPS 180-4 SHA-256 hex digest over UTF-8 bytes.
 * Runs synchronously in both Node.js and browser bundles with zero dependencies.
 */
export function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, hh] = [
      h[0]!,
      h[1]!,
      h[2]!,
      h[3]!,
      h[4]!,
      h[5]!,
      h[6]!,
      h[7]!,
    ];

    for (let i = 0; i < 64; i += 1) {
      const S1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }

  let hex = "";
  for (let i = 0; i < 8; i += 1) {
    hex += h[i]!.toString(16).padStart(8, "0");
  }
  return hex;
}

/**
 * Normalizes a header cell deterministically for matching: strips BOM & `#`,
 * folds Latin diacritics (including `ł`/`Ł`), lowercases, and collapses punctuation.
 */
export function normalizeBrokerHeaderCell(raw: string): string {
  if (typeof raw !== "string") return "";
  const stripped = raw.replace(/^\uFEFF/, "").trim().replace(/^#+/, "");
  const folded = stripped.replace(
    LATIN_SPECIAL_RE,
    (ch) => LATIN_SPECIAL_MAP[ch] ?? ch,
  );
  return folded
    .normalize("NFKD")
    .replace(DIACRITIC_RE, "")
    .toLowerCase()
    .replace(NON_ALNUM_RE, " ")
    .trim();
}

function isRowEmpty(row: readonly string[]): boolean {
  for (let i = 0; i < row.length; i += 1) {
    if ((row[i] ?? "").trim().length > 0) return false;
  }
  return true;
}

function validateUtcCalendarDay(
  year: number,
  month: number,
  day: number,
  raw: string,
): Day {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1900 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    throw new BrokerRowParseError(
      "INVALID_DATE",
      `Invalid calendar date "${raw}"`,
    );
  }
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  try {
    return assertIsoDay(iso);
  } catch {
    throw new BrokerRowParseError(
      "INVALID_DATE",
      `Invalid calendar date "${raw}"`,
    );
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

interface ParsedDateTimeResult {
  readonly day: Day;
  readonly instant: Instant;
  readonly hasExplicitTime: boolean;
  readonly isAmbiguousNumericDate: boolean;
}

function parseOptionalTimeParts(
  rawTime: string | undefined,
  rawFull: string,
): {
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly ms: number;
  readonly hasExplicitTime: boolean;
} {
  if (!rawTime || rawTime.trim().length === 0) {
    return { hour: 0, minute: 0, second: 0, ms: 0, hasExplicitTime: false };
  }
  const m = RE_TIME_ONLY.exec(rawTime.trim());
  if (!m) {
    throw new BrokerRowParseError(
      "INVALID_TIME",
      `Invalid execution time "${rawTime}" in "${rawFull}"`,
    );
  }
  const hour = Number.parseInt(m[1]!, 10);
  const minute = Number.parseInt(m[2]!, 10);
  const second = m[3] ? Number.parseInt(m[3], 10) : 0;
  const ms = m[4] ? Number.parseInt(m[4].padEnd(3, "0"), 10) : 0;
  if (hour > 23 || minute > 59 || second > 59 || ms > 999) {
    throw new BrokerRowParseError(
      "INVALID_TIME",
      `Out-of-range execution time "${rawTime}"`,
    );
  }
  return { hour, minute, second, ms, hasExplicitTime: true };
}

function parseTimezoneOffsetMinutes(tzRaw: string | undefined): number {
  if (!tzRaw || tzRaw === "Z") return 0;
  const clean = tzRaw.replace(":", "");
  const sign = clean[0] === "-" ? -1 : 1;
  const hh = Number.parseInt(clean.slice(1, 3), 10);
  const mm = Number.parseInt(clean.slice(3, 5), 10);
  return sign * (hh * 60 + mm);
}

function buildUtcInstant(
  day: Day,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  tzRaw?: string,
): { readonly day: Day; readonly instant: Instant } {
  const [y, m, d] = day.split("-").map((v) => Number.parseInt(v, 10));
  const offsetMin = parseTimezoneOffsetMinutes(tzRaw);
  const utcMs =
    Date.UTC(y!, m! - 1, d!, hour, minute, second, ms) - offsetMin * 60_000;
  const dt = new Date(utcMs);
  if (Number.isNaN(dt.getTime())) {
    throw new BrokerRowParseError("INVALID_DATE", `Invalid timestamp "${day}"`);
  }
  const instant = dt.toISOString();
  return { day: instant.slice(0, 10), instant };
}

export function parseBrokerDateTime(
  rawDate: string,
  format: BrokerDateFormat = "auto",
  separateTime?: string,
): ParsedDateTimeResult {
  const trimmed = typeof rawDate === "string" ? rawDate.trim() : "";
  if (trimmed.length === 0) {
    throw new BrokerRowParseError("MISSING_DATE", "Date cell is empty");
  }

  const fromRegexMatch = (
    m: RegExpExecArray,
    yearIdx: number,
    monthIdx: number,
    dayIdx: number,
    ambiguousNumeric: boolean,
  ): ParsedDateTimeResult => {
    const day = validateUtcCalendarDay(
      Number.parseInt(m[yearIdx]!, 10),
      Number.parseInt(m[monthIdx]!, 10),
      Number.parseInt(m[dayIdx]!, 10),
      trimmed,
    );
    const hasEmbeddedTime = m[4] !== undefined && m[5] !== undefined;
    if (hasEmbeddedTime) {
      const hour = Number.parseInt(m[4]!, 10);
      const minute = Number.parseInt(m[5]!, 10);
      const second = m[6] ? Number.parseInt(m[6], 10) : 0;
      const ms = m[7] ? Number.parseInt(m[7].padEnd(3, "0"), 10) : 0;
      if (hour > 23 || minute > 59 || second > 59) {
        throw new BrokerRowParseError(
          "INVALID_TIME",
          `Out-of-range time in "${trimmed}"`,
        );
      }
      const built = buildUtcInstant(day, hour, minute, second, ms, m[8]);
      return {
        day: built.day,
        instant: built.instant,
        hasExplicitTime: true,
        isAmbiguousNumericDate: ambiguousNumeric,
      };
    }

    const sep = parseOptionalTimeParts(separateTime, trimmed);
    const built = buildUtcInstant(
      day,
      sep.hour,
      sep.minute,
      sep.second,
      sep.ms,
    );
    return {
      day: built.day,
      instant: built.instant,
      hasExplicitTime: sep.hasExplicitTime,
      isAmbiguousNumericDate: ambiguousNumeric,
    };
  };

  const tryExcelSerial = (): ParsedDateTimeResult | null => {
    const m = RE_EXCEL_SERIAL.exec(trimmed);
    if (!m) return null;
    const serialInt = Number.parseInt(m[1]!, 10);
    if (serialInt < 1 || serialInt > 2958465) {
      throw new BrokerRowParseError(
        "INVALID_DATE",
        `Invalid Excel serial date "${trimmed}"`,
      );
    }
    // Excel 1900 epoch with 1900 leap-year bug adjustment -> Unix epoch diff = 25569 days
    const unixDays = serialInt - 25569;
    let fracMs = 0;
    let hasExplicitTime = false;
    if (m[2] !== undefined) {
      const fracStr = m[2];
      const scale = 10 ** fracStr.length;
      fracMs = Math.round((Number.parseInt(fracStr, 10) / scale) * 86_400_000);
      hasExplicitTime = fracMs > 0;
    }
    const utcMs = unixDays * 86_400_000 + fracMs;
    const dt = new Date(utcMs);
    const iso = dt.toISOString();
    if (!hasExplicitTime && separateTime && separateTime.trim().length > 0) {
      const sep = parseOptionalTimeParts(separateTime, trimmed);
      const built = buildUtcInstant(
        iso.slice(0, 10),
        sep.hour,
        sep.minute,
        sep.second,
        sep.ms,
      );
      return {
        day: built.day,
        instant: built.instant,
        hasExplicitTime: sep.hasExplicitTime,
        isAmbiguousNumericDate: false,
      };
    }
    return {
      day: iso.slice(0, 10),
      instant: iso,
      hasExplicitTime,
      isAmbiguousNumericDate: false,
    };
  };

  switch (format) {
    case "YYYY-MM-DD": {
      const m = RE_YMD_DASH_DT.exec(trimmed);
      if (m) return fromRegexMatch(m, 1, 2, 3, false);
      break;
    }
    case "YYYY/MM/DD": {
      const m = RE_YMD_SLASH_DT.exec(trimmed);
      if (m) return fromRegexMatch(m, 1, 2, 3, false);
      break;
    }
    case "DD.MM.YYYY": {
      const m = RE_DMY_DOT_DT.exec(trimmed);
      if (m) return fromRegexMatch(m, 3, 2, 1, false);
      break;
    }
    case "DD-MM-YYYY": {
      const m = RE_DMY_DASH_DT.exec(trimmed);
      if (m) return fromRegexMatch(m, 3, 2, 1, false);
      break;
    }
    case "DD/MM/YYYY": {
      const m = RE_SLASH_2_2_4_DT.exec(trimmed);
      if (m) return fromRegexMatch(m, 3, 2, 1, false);
      break;
    }
    case "MM/DD/YYYY": {
      const m = RE_SLASH_2_2_4_DT.exec(trimmed);
      if (m) return fromRegexMatch(m, 3, 1, 2, false);
      break;
    }
    case "YYYYMMDD": {
      const m = RE_YMD_COMPACT.exec(trimmed);
      if (m) {
        const day = validateUtcCalendarDay(
          Number.parseInt(m[1]!, 10),
          Number.parseInt(m[2]!, 10),
          Number.parseInt(m[3]!, 10),
          trimmed,
        );
        const sep = parseOptionalTimeParts(separateTime, trimmed);
        const built = buildUtcInstant(
          day,
          sep.hour,
          sep.minute,
          sep.second,
          sep.ms,
        );
        return {
          day: built.day,
          instant: built.instant,
          hasExplicitTime: sep.hasExplicitTime,
          isAmbiguousNumericDate: false,
        };
      }
      break;
    }
    case "excel_serial": {
      const res = tryExcelSerial();
      if (res) return res;
      break;
    }
    case "auto": {
      const ymd = RE_YMD_DASH_DT.exec(trimmed);
      if (ymd) return fromRegexMatch(ymd, 1, 2, 3, false);

      const dmyDot = RE_DMY_DOT_DT.exec(trimmed);
      if (dmyDot) return fromRegexMatch(dmyDot, 3, 2, 1, false);

      const dmyDash = RE_DMY_DASH_DT.exec(trimmed);
      if (dmyDash) return fromRegexMatch(dmyDash, 3, 2, 1, false);

      const ymdSlash = RE_YMD_SLASH_DT.exec(trimmed);
      if (ymdSlash) return fromRegexMatch(ymdSlash, 1, 2, 3, false);

      const slash = RE_SLASH_2_2_4_DT.exec(trimmed);
      if (slash) {
        const p1 = Number.parseInt(slash[1]!, 10);
        const p2 = Number.parseInt(slash[2]!, 10);
        if (p1 > 12) {
          return fromRegexMatch(slash, 3, 2, 1, false);
        }
        if (p2 > 12) {
          return fromRegexMatch(slash, 3, 1, 2, false);
        }
        // Both <= 12 under auto -> DD/MM assumed, flagged ambiguous!
        return fromRegexMatch(slash, 3, 2, 1, p1 !== p2);
      }

      const compact = RE_YMD_COMPACT.exec(trimmed);
      if (compact) {
        return parseBrokerDateTime(trimmed, "YYYYMMDD", separateTime);
      }
      break;
    }
  }

  throw new BrokerRowParseError(
    "INVALID_DATE",
    `Date "${trimmed}" does not match expected format ${format}`,
  );
}

function extractCurrencyAndNumberText(raw: string): {
  readonly numberText: string;
  readonly embeddedCurrency: string | null;
} {
  const trimmed = raw.trim();
  const trailing = /^(.+?)\s+([A-Za-z]{3})$/.exec(trimmed);
  if (trailing) {
    return {
      numberText: trailing[1]!.trim(),
      embeddedCurrency: trailing[2]!.toUpperCase(),
    };
  }
  const leading = /^([A-Za-z]{3})\s+(.+)$/.exec(trimmed);
  if (leading) {
    return {
      numberText: leading[2]!.trim(),
      embeddedCurrency: leading[1]!.toUpperCase(),
    };
  }
  return { numberText: trimmed, embeddedCurrency: null };
}

function normalizeLocalizedDecimalString(
  raw: string,
  decimalSeparator: BrokerDecimalSeparator,
): { readonly canonical: string; readonly negative: boolean } {
  let text = raw
    .trim()
    .replace(/[\u00a0\u202f\u2009]/g, " ")
    .replace(/^[\u2212\u2013]/, "-");

  if (text.length === 0) {
    throw new BrokerRowParseError("MISSING_NUMBER", "Numeric cell is empty");
  }

  let sign = "";
  if (text.startsWith("+") || text.startsWith("-")) {
    sign = text[0]!;
    text = text.slice(1).trim();
  } else if (text.endsWith("-") && !text.startsWith("-")) {
    sign = "-";
    text = text.slice(0, -1).trim();
  }

  if (text.startsWith("+") || text.startsWith("-") || text.length === 0) {
    throw new BrokerRowParseError(
      "INVALID_AMOUNT",
      `Malformed numeric value "${raw}"`,
    );
  }

  const compact = text.replace(/[ ']/g, "");
  if (!/^[\d.,]+$/.test(compact)) {
    throw new BrokerRowParseError(
      "INVALID_AMOUNT",
      `Malformed numeric value "${raw}"`,
    );
  }

  const dotCount = (compact.match(/\./g) ?? []).length;
  const commaCount = (compact.match(/,/g) ?? []).length;
  let canonicalBody: string;

  if (decimalSeparator === ",") {
    if (commaCount > 1) {
      throw new BrokerRowParseError(
        "INVALID_AMOUNT",
        `Multiple decimal commas in "${raw}"`,
      );
    }
    const [intRaw, fracRaw] = compact.split(",");
    let intClean = intRaw ?? "";
    if (dotCount > 0) {
      if (!GROUPING_DOT_RE.test(intClean)) {
        throw new BrokerRowParseError(
          "INVALID_AMOUNT",
          `Invalid thousands grouping in "${raw}"`,
        );
      }
      intClean = intClean.replace(/\./g, "");
    }
    canonicalBody = fracRaw !== undefined ? `${intClean}.${fracRaw}` : intClean;
  } else if (decimalSeparator === ".") {
    if (dotCount > 1) {
      throw new BrokerRowParseError(
        "INVALID_AMOUNT",
        `Multiple decimal dots in "${raw}"`,
      );
    }
    const [intRaw, fracRaw] = compact.split(".");
    let intClean = intRaw ?? "";
    if (commaCount > 0) {
      if (!GROUPING_COMMA_RE.test(intClean)) {
        throw new BrokerRowParseError(
          "INVALID_AMOUNT",
          `Invalid thousands grouping in "${raw}"`,
        );
      }
      intClean = intClean.replace(/,/g, "");
    }
    canonicalBody = fracRaw !== undefined ? `${intClean}.${fracRaw}` : intClean;
  } else {
    if (dotCount > 0 && commaCount > 0) {
      const lastDot = compact.lastIndexOf(".");
      const lastComma = compact.lastIndexOf(",");
      return normalizeLocalizedDecimalString(
        `${sign}${compact}`,
        lastComma > lastDot ? "," : ".",
      );
    }
    if (commaCount > 1) {
      if (!GROUPING_COMMA_RE.test(compact)) {
        throw new BrokerRowParseError(
          "INVALID_AMOUNT",
          `Invalid grouping in "${raw}"`,
        );
      }
      canonicalBody = compact.replace(/,/g, "");
    } else if (commaCount === 1) {
      canonicalBody = compact.replace(",", ".");
    } else if (dotCount > 1) {
      if (!GROUPING_DOT_RE.test(compact)) {
        throw new BrokerRowParseError(
          "INVALID_AMOUNT",
          `Invalid grouping in "${raw}"`,
        );
      }
      canonicalBody = compact.replace(/\./g, "");
    } else {
      canonicalBody = compact;
    }
  }

  if (!/^\d+(?:\.\d+)?$/.test(canonicalBody)) {
    throw new BrokerRowParseError(
      "INVALID_AMOUNT",
      `Malformed decimal number "${raw}"`,
    );
  }

  return {
    canonical: `${sign}${canonicalBody}`,
    negative: sign === "-",
  };
}

function parseExactScaledDecimal(
  raw: string,
  decimalSeparator: BrokerDecimalSeparator,
  minScale = 0,
  maxScale = MAX_INSTRUMENT_SCALE,
): { readonly atoms: bigint; readonly scale: number; readonly negative: boolean } {
  const { canonical, negative } = normalizeLocalizedDecimalString(
    raw,
    decimalSeparator,
  );
  const unsigned = canonical.startsWith("-") || canonical.startsWith("+")
    ? canonical.slice(1)
    : canonical;
  const [intPart, rawFrac = ""] = unsigned.split(".");
  const trimmedFrac = rawFrac.replace(/0+$/, "");
  if (trimmedFrac.length > maxScale) {
    throw new BrokerRowParseError(
      "INVALID_QUANTITY",
      `Decimal precision (${trimmedFrac.length}) exceeds maximum scale ${maxScale}`,
    );
  }
  const scale = Math.max(minScale, trimmedFrac.length);
  const digits = `${(intPart ?? "0").replace(/^0+/, "") || "0"}${trimmedFrac.padEnd(scale, "0")}`;
  const magnitude = BigInt(digits);
  return {
    atoms: negative && magnitude !== 0n ? -magnitude : magnitude,
    scale,
    negative: negative && magnitude !== 0n,
  };
}

function parseBrokerMoney(
  raw: string,
  currency: SupportedCurrency,
  decimalSeparator: BrokerDecimalSeparator,
): bigint {
  const { canonical } = normalizeLocalizedDecimalString(raw, decimalSeparator);
  try {
    return assertPgBigInt(minor(canonical, currency), "broker money");
  } catch (err) {
    if (err instanceof MoneyOverflowError) {
      throw new BrokerRowParseError("MONEY_OVERFLOW", err.message);
    }
    if (err instanceof ValidationError) {
      throw new BrokerRowParseError("INVALID_AMOUNT", err.message);
    }
    throw err;
  }
}

function parseSplitRatioText(raw: string): Ratio {
  const trimmed = raw.trim();
  const m = /^([1-9]\d*)\s*[:/]\s*([1-9]\d*)$/.exec(trimmed);
  if (!m) {
    throw new BrokerRowParseError(
      "INVALID_SPLIT_RATIO",
      `Invalid split ratio "${raw}" (expected N:D or N/D)`,
    );
  }
  return { n: BigInt(m[1]!), d: BigInt(m[2]!) };
}

function sanitizeOptionalIsin(raw: string | undefined): string | null {
  if (!raw) return null;
  const clean = raw.trim().toUpperCase();
  if (clean.length === 0) return null;
  if (
    clean.length < 2 ||
    clean.length > MAX_ISIN_LENGTH ||
    !/^[A-Z0-9._-]+$/.test(clean)
  ) {
    throw new BrokerRowParseError(
      "INVALID_ISIN",
      `Invalid ISIN format "${clean}"`,
    );
  }
  assertNoCardSecretsInText(clean, "isin");
  return clean;
}

function sanitizeOptionalMic(
  raw: string | undefined,
  exchangeMap?: Readonly<Record<string, string>>,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const norm = normalizeBrokerHeaderCell(trimmed).toUpperCase();
  const mapped =
    exchangeMap?.[norm] ??
    exchangeMap?.[trimmed.toUpperCase()] ??
    trimmed.toUpperCase();
  if (
    mapped.length < 2 ||
    mapped.length > MAX_MIC_LENGTH ||
    !/^[A-Z0-9]+$/.test(mapped)
  ) {
    return null;
  }
  return mapped;
}

function resolveCurrencyStrict(
  rawCell: string | undefined,
  embeddedCurrency: string | null,
  fallbackCurrency?: string,
): SupportedCurrency {
  const candidate =
    rawCell && rawCell.trim().length > 0
      ? rawCell.trim()
      : embeddedCurrency ?? fallbackCurrency?.trim() ?? "";
  if (candidate.length === 0) {
    throw new BrokerRowParseError("MISSING_CURRENCY", "Currency is required");
  }
  try {
    return normalizeCurrency(candidate);
  } catch {
    throw new BrokerRowParseError(
      "UNSUPPORTED_CURRENCY",
      `Unsupported currency "${candidate}"`,
    );
  }
}

function resolveTradeKind(
  rawKind: string,
  rules: readonly BrokerKindRule[],
  defaultKind?: TradeKind,
): { readonly kind: TradeKind; readonly instrumentKindHint?: InstrumentKind } {
  const norm = normalizeBrokerHeaderCell(rawKind);
  if (norm.length === 0) {
    if (defaultKind) return { kind: defaultKind };
    throw new BrokerRowParseError("MISSING_KIND", "Transaction kind is empty");
  }
  for (const rule of rules) {
    for (const token of rule.tokens) {
      if (norm === normalizeBrokerHeaderCell(token)) {
        return {
          kind: rule.kind,
          ...(rule.instrumentKindHint
            ? { instrumentKindHint: rule.instrumentKindHint }
            : {}),
        };
      }
    }
  }
  for (const rule of rules) {
    for (const token of rule.tokens) {
      const nt = normalizeBrokerHeaderCell(token);
      if (nt.length >= 3 && norm.includes(nt)) {
        return {
          kind: rule.kind,
          ...(rule.instrumentKindHint
            ? { instrumentKindHint: rule.instrumentKindHint }
            : {}),
        };
      }
    }
  }
  throw new BrokerRowParseError(
    "UNKNOWN_TRADE_KIND",
    `Unrecognized broker event kind "${rawKind}"`,
  );
}

const GENERIC_KIND_RULES: readonly BrokerKindRule[] = [
  { tokens: ["buy", "purchase", "open buy", "long"], kind: "buy" },
  { tokens: ["sell", "sale", "close sell", "short"], kind: "sell" },
  { tokens: ["split", "stock split", "reverse split"], kind: "split" },
  { tokens: ["dividend", "div", "cash dividend"], kind: "dividend" },
  { tokens: ["fee", "commission", "custody fee", "charge"], kind: "fee" },
  { tokens: ["deposit", "cash in", "topup", "transfer in"], kind: "deposit" },
  {
    tokens: ["withdrawal", "withdraw", "cash out", "payout", "transfer out"],
    kind: "withdrawal",
  },
];

function resolveInstrumentKind(
  rawInstKind: string | undefined,
  symbol: string,
  name: string,
  comment: string,
  hint?: InstrumentKind,
  customMap?: Readonly<Record<string, InstrumentKind>>,
  fallback: InstrumentKind = "equity",
): InstrumentKind {
  if (rawInstKind && rawInstKind.trim().length > 0) {
    const norm = normalizeBrokerHeaderCell(rawInstKind);
    if (isInstrumentKind(norm)) return norm;
    if (customMap && customMap[norm]) return customMap[norm]!;
    if (norm === "stock" || norm === "shares") return "equity";
    if (norm === "etf" || norm === "etp") return "etf";
    if (norm === "bond" || norm === "bonds") return "bond";
    if (norm === "fund" || norm === "mutual fund") return "fund";
    if (norm === "crypto" || norm === "cryptocurrency") return "crypto";
    if (norm === "metal" || norm === "metals") return "metal";
  }
  if (hint) return hint;
  const combined = `${symbol} ${name} ${comment}`.toUpperCase();
  if (/\b(ETF|UCITS)\b/.test(combined)) return "etf";
  if (/\b(BOND|TREASURY)\b/.test(combined)) return "bond";
  return fallback;
}

function cleanExternalIdSegment(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._:-]+/g, "_");
  assertNoCardSecretsInText(cleaned, "externalId");
  return cleaned.slice(0, 96);
}

function buildDeterministicExternalId(
  parserId: string,
  nativeId: string | null,
  canonicalPayload: string,
  occurrenceCounter: Map<string, number>,
): string {
  if (nativeId !== null && nativeId.trim().length > 0) {
    const seg = cleanExternalIdSegment(nativeId);
    const baseKey = `id:${seg}`;
    const occ = (occurrenceCounter.get(baseKey) ?? 0) + 1;
    occurrenceCounter.set(baseKey, occ);
    return `brk:${parserId}:${baseKey}:${occ}`;
  }
  const digest = sha256HexSync(canonicalPayload).slice(0, 32);
  // Chunk every 8 hex chars with ":" so digits can never form a >=13-digit PAN false positive
  const grouped = `${digest.slice(0, 8)}:${digest.slice(8, 16)}:${digest.slice(16, 24)}:${digest.slice(24, 32)}`;
  const baseKey = `h:${grouped}`;
  const occ = (occurrenceCounter.get(baseKey) ?? 0) + 1;
  occurrenceCounter.set(baseKey, occ);
  return `brk:${parserId}:${baseKey}:${occ}`;
}

function locateHeaderRowByAliases(
  grid: Grid,
  requiredGroups: readonly (readonly string[])[],
  aliases: TabularBrokerHeaderAliases,
): {
  readonly headerRowIndex: number;
  readonly colByField: Readonly<Record<keyof TabularBrokerHeaderAliases, number | null>>;
  readonly normalizedByCol: ReadonlyMap<string, number>;
} | null {
  const scanLimit = Math.min(grid.length, MAX_HEADER_SCAN_ROWS);
  for (let r = 0; r < scanLimit; r += 1) {
    const rawRow = grid[r];
    if (!rawRow || rawRow.length === 0) continue;
    const normalizedByCol = new Map<string, number>();
    for (let c = 0; c < rawRow.length; c += 1) {
      const n = normalizeBrokerHeaderCell(rawRow[c] ?? "");
      if (n.length > 0 && !normalizedByCol.has(n)) {
        normalizedByCol.set(n, c);
      }
    }
    const matchesRequired = requiredGroups.every((group) =>
      group.some((alias) => normalizedByCol.has(normalizeBrokerHeaderCell(alias))),
    );
    if (!matchesRequired) continue;

    const findCol = (names?: readonly string[]): number | null => {
      if (!names) return null;
      for (const alias of names) {
        const idx = normalizedByCol.get(normalizeBrokerHeaderCell(alias));
        if (idx !== undefined) return idx;
      }
      return null;
    };

    return {
      headerRowIndex: r,
      normalizedByCol,
      colByField: {
        occurredAt: findCol(aliases.occurredAt),
        occurredDate: findCol(aliases.occurredDate),
        occurredTime: findCol(aliases.occurredTime),
        taxDay: findCol(aliases.taxDay),
        kind: findCol(aliases.kind),
        symbol: findCol(aliases.symbol),
        isin: findCol(aliases.isin),
        mic: findCol(aliases.mic),
        name: findCol(aliases.name),
        instrumentKind: findCol(aliases.instrumentKind),
        quantity: findCol(aliases.quantity),
        unitPrice: findCol(aliases.unitPrice),
        gross: findCol(aliases.gross),
        fee: findCol(aliases.fee),
        currency: findCol(aliases.currency),
        feeCurrency: findCol(aliases.feeCurrency),
        externalId: findCol(aliases.externalId),
        splitRatio: findCol(aliases.splitRatio),
        comment: findCol(aliases.comment),
      },
    };
  }
  return null;
}

function addCurrencyBigInt(
  map: Record<string, bigint>,
  currency: SupportedCurrency,
  delta: bigint,
): void {
  map[currency] = assertPgBigInt((map[currency] ?? 0n) + delta, "broker total");
}

function serializeCurrencyTotals(
  map: Readonly<Record<string, bigint>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    out[k] = v.toString(10);
  }
  return out;
}

function parseWithColumnLayout(params: {
  readonly grid: Grid;
  readonly parserId: string;
  readonly brokerName: string;
  readonly exportVersion: string;
  readonly verifiedOnRealSample: boolean;
  readonly headerRowIndex: number;
  readonly firstDataRowIndex: number;
  readonly columns: BrokerMappingColumnsConfig;
  readonly dateFormat: BrokerDateFormat;
  readonly decimalSeparator: BrokerDecimalSeparator;
  readonly signConvention: BrokerSignConvention;
  readonly defaultCurrency?: string;
  readonly defaultKind?: TradeKind;
  readonly defaultInstrumentKind?: InstrumentKind;
  readonly allowNetCashGrossColumn?: boolean;
  readonly kindRules: readonly BrokerKindRule[];
  readonly exchangeToMic?: Readonly<Record<string, string>>;
  readonly instrumentKindRules?: Readonly<Record<string, InstrumentKind>>;
  readonly shouldSkipRow?: (row: readonly string[]) => boolean;
  readonly declaredSummary?: BrokerDeclaredControlSummary | null;
  readonly options?: ParseTradesOptions;
}): BrokerImportPreview {
  const portfolioId = params.options?.portfolioId ?? UNBOUND_PORTFOLIO_ID;
  if (!isUuid(portfolioId)) {
    throw new ValidationError("Invalid portfolioId: expected UUID", {
      code: "INVALID_PORTFOLIO_ID",
    });
  }

  const cols = params.columns;
  const entries: BrokerPreviewTradeEntry[] = [];
  const rejectedRows: BrokerRejectedRow[] = [];
  const missingIsins: BrokerMissingIsin[] = [];
  const ambiguousTaxDays: BrokerAmbiguousTaxDay[] = [];
  const occurrenceCounter = new Map<string, number>();

  const grossTotals: Record<string, bigint> = {};
  const feeTotals: Record<string, bigint> = {};
  const netCashTotals: Record<string, bigint> = {};
  const knownCurrencyByInstrument = new Map<string, SupportedCurrency>();

  let skippedRowCount = 0;
  let logicalIndex = 0;
  let rowMismatches = 0;

  const readCell = (
    row: readonly string[],
    colIdx: number | null | undefined,
  ): string => {
    if (colIdx === null || colIdx === undefined || colIdx < 0) return "";
    return (row[colIdx] ?? "").trim();
  };

  for (let r = params.firstDataRowIndex; r < params.grid.length; r += 1) {
    const row = params.grid[r] ?? [];
    if (isRowEmpty(row) || params.shouldSkipRow?.(row)) {
      skippedRowCount += 1;
      continue;
    }

    const rowIndex = logicalIndex++;
    try {
      // 1. Parse occurredAt date + optional time
      const rawDateCell =
        readCell(row, cols.occurredDate) || readCell(row, cols.occurredAt);
      const rawTimeCell = readCell(row, cols.occurredTime);
      const occurredParsed = parseBrokerDateTime(
        rawDateCell,
        params.dateFormat,
        rawTimeCell,
      );

      // 2. Parse taxDay (settlement date) + check ambiguity
      const rawTaxDayCell = readCell(row, cols.taxDay);
      const taxOverride =
        params.options?.taxDayOverrides?.[String(rowIndex)];
      let resolvedTaxDay: Day;
      let hasExplicitTaxDay = false;
      let taxDayAmbiguityReason: BrokerAmbiguousTaxDayReason | null = null;

      if (taxOverride !== undefined) {
        resolvedTaxDay = assertIsoDay(taxOverride);
        hasExplicitTaxDay = true;
      } else if (rawTaxDayCell.length > 0) {
        const taxParsed = parseBrokerDateTime(rawTaxDayCell, params.dateFormat);
        resolvedTaxDay = taxParsed.day;
        hasExplicitTaxDay = true;
        if (taxParsed.isAmbiguousNumericDate) {
          taxDayAmbiguityReason = "AMBIGUOUS_NUMERIC_DATE";
        } else if (resolvedTaxDay < occurredParsed.day) {
          taxDayAmbiguityReason = "SETTLEMENT_BEFORE_TRADE";
        } else if (
          resolvedTaxDay.slice(0, 4) !== occurredParsed.day.slice(0, 4)
        ) {
          taxDayAmbiguityReason = "CROSS_YEAR_SETTLEMENT";
        }
      } else {
        resolvedTaxDay = occurredParsed.day;
        hasExplicitTaxDay = false;
        if (occurredParsed.isAmbiguousNumericDate) {
          taxDayAmbiguityReason = "AMBIGUOUS_NUMERIC_DATE";
        }
      }

      // 3. Parse event kind
      const rawKindCell = readCell(row, cols.kind);
      const { kind, instrumentKindHint } = resolveTradeKind(
        rawKindCell,
        params.kindRules,
        params.defaultKind,
      );

      // Missing settlement date on trade/dividend is ambiguous for tax-day attribution
      if (
        taxOverride === undefined &&
        taxDayAmbiguityReason === null &&
        !hasExplicitTaxDay &&
        (kind === "buy" || kind === "sell" || kind === "dividend")
      ) {
        taxDayAmbiguityReason = "MISSING_SETTLEMENT_DATE";
      }

      const rawSymbol = readCell(row, cols.symbol);
      const rawComment = readCell(row, cols.comment);
      const rawName = readCell(row, cols.name) || rawSymbol;

      if (taxDayAmbiguityReason !== null) {
        ambiguousTaxDays.push({
          rowIndex,
          gridRowIndex: r,
          symbol: rawSymbol ? rawSymbol.toUpperCase() : null,
          kind,
          occurredDay: occurredParsed.day,
          inferredTaxDay: resolvedTaxDay,
          reason: taxDayAmbiguityReason,
        });
      }

      // 4. Parse money & quantity fields
      const rawGrossCell = readCell(row, cols.gross);
      const rawFeeCell = readCell(row, cols.fee);
      const rawQtyCell = readCell(row, cols.quantity);
      const rawPriceCell = readCell(row, cols.unitPrice);
      const rawCurrencyCell = readCell(row, cols.currency);
      const rawFeeCurrencyCell = readCell(row, cols.feeCurrency);

      const grossExtract = extractCurrencyAndNumberText(rawGrossCell);
      const feeExtract = extractCurrencyAndNumberText(rawFeeCell);
      const priceExtract = extractCurrencyAndNumberText(rawPriceCell);

      const rawIsinCellForLookup = sanitizeOptionalIsin(
        params.options?.isinOverrides?.[String(rowIndex)] ??
          (rawSymbol
            ? params.options?.isinOverrides?.[rawSymbol.toUpperCase()]
            : undefined) ??
          readCell(row, cols.isin),
      );
      const knownInstCurrency =
        (rawIsinCellForLookup
          ? knownCurrencyByInstrument.get(`isin:${rawIsinCellForLookup}`)
          : undefined) ??
        (rawSymbol
          ? knownCurrencyByInstrument.get(`sym:${rawSymbol.toUpperCase()}`)
          : undefined);

      const tradeCurrency = resolveCurrencyStrict(
        rawCurrencyCell,
        grossExtract.embeddedCurrency ??
          priceExtract.embeddedCurrency ??
          feeExtract.embeddedCurrency,
        params.defaultCurrency ?? (kind === "split" ? knownInstCurrency : undefined),
      );
      const feeCurrency =
        rawFeeCurrencyCell.length > 0 || feeExtract.embeddedCurrency !== null
          ? resolveCurrencyStrict(
              rawFeeCurrencyCell,
              feeExtract.embeddedCurrency,
              tradeCurrency,
            )
          : tradeCurrency;

      let parsedQty: Qty | null = null;
      if (kind === "buy" || kind === "sell") {
        if (rawQtyCell.length === 0) {
          throw new BrokerRowParseError(
            "MISSING_QUANTITY",
            `${kind} row is missing quantity`,
          );
        }
        const qParsed = parseExactScaledDecimal(
          rawQtyCell,
          params.decimalSeparator,
          DEFAULT_INSTRUMENT_SCALE,
          MAX_INSTRUMENT_SCALE,
        );
        const absAtoms =
          qParsed.atoms < 0n ? -qParsed.atoms : qParsed.atoms;
        if (absAtoms <= 0n) {
          throw new BrokerRowParseError(
            "INVALID_QUANTITY",
            `Quantity must be strictly positive, received "${rawQtyCell}"`,
          );
        }
        parsedQty = { atoms: absAtoms, scale: qParsed.scale };
      }

      let parsedFee: Money | null = null;
      if (kind !== "split") {
        let feeMinor = 0n;
        if (rawFeeCell.length > 0) {
          const signedFee = parseBrokerMoney(
            feeExtract.numberText,
            feeCurrency,
            params.decimalSeparator,
          );
          feeMinor = signedFee < 0n ? -signedFee : signedFee;
        }
        parsedFee = { minor: feeMinor, currency: feeCurrency };
      }

      let parsedGross: Money | null = null;
      if (
        kind === "buy" ||
        kind === "sell" ||
        kind === "dividend" ||
        kind === "deposit" ||
        kind === "withdrawal"
      ) {
        let computedFromPriceMinor: bigint | null = null;
        if (parsedQty !== null && rawPriceCell.length > 0) {
          const priceParsed = parseExactScaledDecimal(
            priceExtract.numberText,
            params.decimalSeparator,
            0,
            MAX_INSTRUMENT_SCALE,
          );
          if (priceParsed.atoms < 0n) {
            throw new BrokerRowParseError(
              "INVALID_PRICE",
              `Unit price must be non-negative, received "${rawPriceCell}"`,
            );
          }
          const ccyScale = currencyScale(tradeCurrency);
          const num =
            parsedQty.atoms * priceParsed.atoms * 10n ** BigInt(ccyScale);
          const den = 10n ** BigInt(parsedQty.scale + priceParsed.scale);
          computedFromPriceMinor = assertPgBigInt(
            roundRatio(num, den),
            "computed trade gross",
          );
        }

        let statementGrossAbsMinor: bigint | null = null;
        if (rawGrossCell.length > 0) {
          let signedGross = parseBrokerMoney(
            grossExtract.numberText,
            tradeCurrency,
            params.decimalSeparator,
          );
          if (params.signConvention === "inverted") {
            signedGross = -signedGross;
          }
          statementGrossAbsMinor =
            signedGross < 0n ? -signedGross : signedGross;
        }

        if (
          computedFromPriceMinor !== null &&
          statementGrossAbsMinor !== null
        ) {
          const diff =
            statementGrossAbsMinor >= computedFromPriceMinor
              ? statementGrossAbsMinor - computedFromPriceMinor
              : computedFromPriceMinor - statementGrossAbsMinor;
          const feeMinorForCheck = parsedFee?.minor ?? 0n;
          const netCashTarget =
            kind === "buy"
              ? computedFromPriceMinor + feeMinorForCheck
              : computedFromPriceMinor >= feeMinorForCheck
                ? computedFromPriceMinor - feeMinorForCheck
                : computedFromPriceMinor;
          const netCashDiff =
            statementGrossAbsMinor >= netCashTarget
              ? statementGrossAbsMinor - netCashTarget
              : netCashTarget - statementGrossAbsMinor;

          if (diff <= 1n) {
            parsedGross = {
              minor: statementGrossAbsMinor,
              currency: tradeCurrency,
            };
          } else if (
            params.allowNetCashGrossColumn &&
            feeMinorForCheck > 0n &&
            netCashDiff <= 1n
          ) {
            parsedGross = {
              minor: computedFromPriceMinor,
              currency: tradeCurrency,
            };
          } else {
            rowMismatches += 1;
            throw new BrokerRowParseError(
              "STATEMENT_VALUE_MISMATCH",
              `Row gross (${statementGrossAbsMinor.toString()}) does not match quantity * price (${computedFromPriceMinor.toString()}) in ${tradeCurrency}`,
            );
          }
        } else if (statementGrossAbsMinor !== null) {
          parsedGross = {
            minor: statementGrossAbsMinor,
            currency: tradeCurrency,
          };
        } else if (computedFromPriceMinor !== null) {
          parsedGross = {
            minor: computedFromPriceMinor,
            currency: tradeCurrency,
          };
        } else {
          throw new BrokerRowParseError(
            "MISSING_GROSS",
            `${kind} row requires gross amount or quantity + price`,
          );
        }

        if (
          (kind === "dividend" || kind === "deposit" || kind === "withdrawal") &&
          parsedGross.minor <= 0n
        ) {
          throw new BrokerRowParseError(
            "INVALID_AMOUNT",
            `${kind} row requires strictly positive gross amount`,
          );
        }
      } else if (kind === "fee") {
        if ((parsedFee?.minor ?? 0n) <= 0n) {
          if (rawGrossCell.length > 0) {
            const signed = parseBrokerMoney(
              grossExtract.numberText,
              tradeCurrency,
              params.decimalSeparator,
            );
            const absFee = signed < 0n ? -signed : signed;
            if (absFee <= 0n) {
              throw new BrokerRowParseError(
                "INVALID_FEE",
                "Fee event requires strictly positive fee amount",
              );
            }
            parsedFee = { minor: absFee, currency: tradeCurrency };
          } else {
            throw new BrokerRowParseError(
              "INVALID_FEE",
              "Fee event requires strictly positive fee amount",
            );
          }
        }
      }

      let parsedSplitRatio: Ratio | null = null;
      if (kind === "split") {
        const rawSplit = readCell(row, cols.splitRatio) || rawComment;
        if (rawSplit.length === 0) {
          throw new BrokerRowParseError(
            "MISSING_SPLIT_RATIO",
            "Split event requires split ratio (e.g. 2:1)",
          );
        }
        parsedSplitRatio = parseSplitRatioText(rawSplit);
      }

      // 5. Instrument resolution & missing ISIN tracking
      let instrument: InstrumentSpec | null = null;
      const needsInstrument =
        kind === "buy" ||
        kind === "sell" ||
        kind === "split" ||
        kind === "dividend" ||
        (kind === "fee" && rawSymbol.length > 0);

      if (needsInstrument) {
        if (rawSymbol.length === 0) {
          throw new BrokerRowParseError(
            "MISSING_SYMBOL",
            `Instrument symbol is required for ${kind} event`,
          );
        }
        const symbol = rawSymbol.toUpperCase().slice(0, MAX_SYMBOL_LENGTH);
        assertNoCardSecretsInText(symbol, "symbol");
        const name = (rawName || symbol).slice(0, MAX_INSTRUMENT_NAME_LENGTH);
        assertNoCardSecretsInText(name, "name");

        const overriddenIsin =
          params.options?.isinOverrides?.[String(rowIndex)] ??
          params.options?.isinOverrides?.[symbol];
        const rawIsin = overriddenIsin ?? readCell(row, cols.isin);
        const isin = sanitizeOptionalIsin(rawIsin);
        const mic = sanitizeOptionalMic(
          readCell(row, cols.mic),
          params.exchangeToMic,
        );
        const instKind = resolveInstrumentKind(
          readCell(row, cols.instrumentKind),
          symbol,
          name,
          rawComment,
          instrumentKindHint,
          params.instrumentKindRules,
          params.defaultInstrumentKind ?? "equity",
        );
        const instScale = parsedQty
          ? Math.max(DEFAULT_INSTRUMENT_SCALE, parsedQty.scale)
          : DEFAULT_INSTRUMENT_SCALE;

        instrument = {
          isin,
          mic,
          symbol,
          name,
          kind: instKind,
          currency: tradeCurrency,
          scale: instScale,
        };
        if (isin) {
          knownCurrencyByInstrument.set(`isin:${isin}`, tradeCurrency);
        }
        knownCurrencyByInstrument.set(`sym:${symbol}`, tradeCurrency);

        if (isin === null && kind !== "fee") {
          missingIsins.push({
            rowIndex,
            gridRowIndex: r,
            symbol,
            name,
            kind: instKind,
            currency: tradeCurrency,
          });
        }
      }

      // 6. Sequence override & deterministic externalId
      const seqOverride = params.options?.sequenceOverrides?.[String(rowIndex)];
      if (
        seqOverride !== undefined &&
        (!Number.isInteger(seqOverride) || seqOverride < 0)
      ) {
        throw new BrokerRowParseError(
          "INVALID_SEQUENCE",
          `Invalid sequence override for row ${rowIndex}`,
        );
      }
      const sequence = seqOverride ?? 0;

      const rawNativeExternalId = readCell(row, cols.externalId) || null;
      const canonicalPayload = [
        params.parserId,
        kind,
        occurredParsed.instant,
        resolvedTaxDay,
        instrument?.isin ?? "",
        instrument?.symbol ?? "",
        instrument?.mic ?? "",
        parsedQty ? `${parsedQty.atoms.toString(10)}@${parsedQty.scale}` : "",
        parsedGross
          ? `${parsedGross.minor.toString(10)}:${parsedGross.currency}`
          : "",
        parsedFee ? `${parsedFee.minor.toString(10)}:${parsedFee.currency}` : "",
        parsedSplitRatio
          ? `${parsedSplitRatio.n.toString(10)}:${parsedSplitRatio.d.toString(10)}`
          : "",
      ].join("|");

      const externalId = buildDeterministicExternalId(
        params.parserId,
        rawNativeExternalId,
        canonicalPayload,
        occurrenceCounter,
      );

      const trade: Trade = {
        portfolioId,
        instrument,
        kind,
        occurredAt: occurredParsed.instant,
        sequence,
        taxDay: resolvedTaxDay,
        quantity: parsedQty,
        gross: parsedGross,
        fee: parsedFee,
        splitRatio: parsedSplitRatio,
        externalId,
      };

      if (parsedGross) {
        addCurrencyBigInt(
          grossTotals,
          parsedGross.currency as SupportedCurrency,
          parsedGross.minor,
        );
      }
      if (parsedFee) {
        addCurrencyBigInt(
          feeTotals,
          parsedFee.currency as SupportedCurrency,
          parsedFee.minor,
        );
      }
      if (kind !== "split") {
        const cashCurrency = (parsedGross?.currency ??
          parsedFee?.currency ??
          tradeCurrency) as SupportedCurrency;
        if (!parsedGross || !parsedFee || parsedGross.currency === parsedFee.currency) {
          addCurrencyBigInt(
            netCashTotals,
            cashCurrency,
            computeTradeCashDeltaMinor({
              kind,
              gross: parsedGross,
              fee: parsedFee,
            }),
          );
        } else {
          addCurrencyBigInt(
            netCashTotals,
            parsedGross.currency as SupportedCurrency,
            computeTradeCashDeltaMinor({
              kind,
              gross: parsedGross,
              fee: null,
            }),
          );
          addCurrencyBigInt(
            netCashTotals,
            parsedFee.currency as SupportedCurrency,
            -parsedFee.minor,
          );
        }
      }

      entries.push({
        rowIndex,
        gridRowIndex: r,
        trade,
        hasExplicitTime: occurredParsed.hasExplicitTime,
        hasExplicitTaxDay,
      });
    } catch (err) {
      const parseErr =
        err instanceof BrokerRowParseError
          ? err
          : err instanceof ValidationError
            ? new BrokerRowParseError(err.code, err.message)
            : new BrokerRowParseError(
                "ROW_PARSE_ERROR",
                err instanceof Error ? err.message : "Failed to parse row",
              );
      rejectedRows.push({
        rowIndex,
        gridRowIndex: r,
        code: parseErr.code,
        message: parseErr.message,
        rawRow: [...row],
      });
    }
  }

  // 7. Detect intraday conflicts for position-affecting events on same day & instrument
  const intradayOrderConflicts: BrokerIntradayConflict[] = [];
  const positionGroups = new Map<
    string,
    {
      readonly day: Day;
      readonly instrumentKey: string;
      readonly symbol: string;
      readonly isin: string | null;
      readonly items: BrokerPreviewTradeEntry[];
    }
  >();

  for (const entry of entries) {
    const t = entry.trade;
    if (t.kind !== "buy" && t.kind !== "sell" && t.kind !== "split") {
      continue;
    }
    const inst = t.instrument as InstrumentSpec | null;
    if (!inst) continue;
    const day = t.occurredAt.slice(0, 10);
    const instrumentKey =
      inst.isin ?? `${inst.symbol}|${inst.mic ?? ""}|${inst.currency}`;
    const groupKey = `${day}::${instrumentKey}`;
    let bucket = positionGroups.get(groupKey);
    if (!bucket) {
      bucket = {
        day,
        instrumentKey,
        symbol: inst.symbol,
        isin: inst.isin ?? null,
        items: [],
      };
      positionGroups.set(groupKey, bucket);
    }
    bucket.items.push(entry);
  }

  for (const group of positionGroups.values()) {
    if (group.items.length < 2) continue;
    const kinds = new Set(group.items.map((it) => it.trade.kind));
    const hasMixedDirections = kinds.size > 1;
    const hasMissingTime = group.items.some((it) => !it.hasExplicitTime);

    const rawTimestampSet = new Set(
      group.items.map((it) => it.trade.occurredAt),
    );
    const hasEqualTimestamp = rawTimestampSet.size < group.items.length;

    if (hasMixedDirections && (hasMissingTime || hasEqualTimestamp)) {
      const suggestedSequences: Record<string, number> = {};
      group.items.forEach((it, idx) => {
        suggestedSequences[String(it.rowIndex)] = idx + 1;
      });
      intradayOrderConflicts.push({
        day: group.day,
        instrumentKey: group.instrumentKey,
        symbol: group.symbol,
        isin: group.isin,
        reason: hasMissingTime
          ? "MISSING_INTRADAY_TIME"
          : "EQUAL_TIMESTAMP_CONFLICT",
        hasMixedDirections,
        rowIndices: group.items.map((it) => it.rowIndex),
        suggestedSequences,
      });
    }
  }

  // 8. Control checksums verification
  const grossByCurrency = serializeCurrencyTotals(grossTotals);
  const feeByCurrency = serializeCurrencyTotals(feeTotals);
  const netCashByCurrency = serializeCurrencyTotals(netCashTotals);

  let declaredMismatchMessage: string | null = null;
  const declared = params.declaredSummary ?? null;
  if (declared) {
    if (
      declared.tradeCount !== undefined &&
      declared.tradeCount !== entries.length
    ) {
      declaredMismatchMessage = `Statement trade count (${declared.tradeCount}) does not match parsed trades (${entries.length})`;
    }
    if (!declaredMismatchMessage && declared.netCashByCurrency) {
      for (const [ccy, expectedStr] of Object.entries(
        declared.netCashByCurrency,
      )) {
        const actualStr = netCashByCurrency[ccy] ?? "0";
        if (actualStr !== expectedStr) {
          declaredMismatchMessage = `Statement net cash control total for ${ccy} (${expectedStr}) does not match parsed sum (${actualStr})`;
          break;
        }
      }
    }
    if (!declaredMismatchMessage && declared.grossByCurrency) {
      for (const [ccy, expectedStr] of Object.entries(
        declared.grossByCurrency,
      )) {
        const actualStr = grossByCurrency[ccy] ?? "0";
        if (actualStr !== expectedStr) {
          declaredMismatchMessage = `Statement gross control total for ${ccy} (${expectedStr}) does not match parsed sum (${actualStr})`;
          break;
        }
      }
    }
    if (!declaredMismatchMessage && declared.feeByCurrency) {
      for (const [ccy, expectedStr] of Object.entries(
        declared.feeByCurrency,
      )) {
        const actualStr = feeByCurrency[ccy] ?? "0";
        if (actualStr !== expectedStr) {
          declaredMismatchMessage = `Statement fee control total for ${ccy} (${expectedStr}) does not match parsed sum (${actualStr})`;
          break;
        }
      }
    }
  }

  const controlMatched =
    rowMismatches === 0 && declaredMismatchMessage === null;

  return {
    brokerId: params.parserId,
    brokerName: params.brokerName,
    exportVersion: params.exportVersion,
    verifiedOnRealSample: params.verifiedOnRealSample,
    headerRowIndex: params.headerRowIndex,
    needsMapping: false,
    events: entries.map((e) => e.trade),
    entries,
    rejectedRows,
    missingIsins,
    intradayOrderConflicts,
    ambiguousTaxDays,
    controlCheck: {
      matched: controlMatched,
      tradeCount: entries.length,
      grossByCurrency,
      feeByCurrency,
      netCashByCurrency,
      rowMismatches,
      declaredSummary: declared,
      declaredMismatchMessage,
    },
    skippedRowCount,
    requiresConfirmation: {
      intradayOrder: intradayOrderConflicts.length > 0,
      taxDay: ambiguousTaxDays.length > 0,
    },
  };
}

function assertStrictPreviewReady(preview: BrokerImportPreview): Trade[] {
  if (preview.needsMapping) {
    throw new ValidationError(
      `Statement headers do not match ${preview.brokerName} (${preview.brokerId})`,
      {
        code: "UNRECOGNIZED_BROKER_HEADERS",
        details: { brokerId: preview.brokerId },
      },
    );
  }
  if (!preview.controlCheck.matched) {
    throw new ValidationError(
      preview.controlCheck.declaredMismatchMessage ??
        "Statement value control check failed",
      {
        code: "STATEMENT_VALUE_MISMATCH",
        details: {
          rowMismatches: preview.controlCheck.rowMismatches,
          rejectedRows: preview.rejectedRows,
        },
      },
    );
  }
  if (preview.rejectedRows.length > 0) {
    const first = preview.rejectedRows[0]!;
    throw new ValidationError(
      `Failed to parse row ${first.gridRowIndex + 1}: ${first.message}`,
      {
        code: first.code,
        details: { rowErrors: preview.rejectedRows },
      },
    );
  }
  if (preview.intradayOrderConflicts.length > 0) {
    throw new ValidationError(
      "Intraday buy/sell/split conflict detected without execution time order; explicit confirmation is required",
      {
        code: "CONFIRMATION_REQUIRED",
        details: {
          reason: "intraday_order_conflict",
          intradayOrderConflicts: preview.intradayOrderConflicts,
        },
      },
    );
  }
  if (preview.ambiguousTaxDays.length > 0) {
    throw new ValidationError(
      "Ambiguous or missing settlement taxDay detected; explicit confirmation is required",
      {
        code: "CONFIRMATION_REQUIRED",
        details: {
          reason: "ambiguous_tax_day",
          ambiguousTaxDays: preview.ambiguousTaxDays,
        },
      },
    );
  }
  return [...preview.events];
}

function applyConfirmedSequences(
  preview: BrokerImportPreview,
  options?: ParseTradesOptions,
): BrokerImportPreview {
  const confirmIntraday = options?.confirmations?.intradayOrder === true;
  const confirmTaxDay = options?.confirmations?.taxDay === true;

  let nextEntries = preview.entries;
  let remainingConflicts = preview.intradayOrderConflicts;

  if (confirmIntraday && remainingConflicts.length > 0) {
    const entryByRowIndex = new Map(
      nextEntries.map((entry) => [entry.rowIndex, entry]),
    );
    const overrideSeq = new Map<number, number>();
    for (const conflict of remainingConflicts) {
      const seenSeq = new Set<number>();
      const seenTimedSeq = new Set<string>();
      conflict.rowIndices.forEach((rowIdx, pos) => {
        const userSeq = options?.sequenceOverrides?.[String(rowIdx)];
        if (
          userSeq !== undefined &&
          (!Number.isInteger(userSeq) || userSeq < 0)
        ) {
          throw new ValidationError(
            `Invalid sequence override for row ${rowIdx}`,
            {
              code: "INVALID_SEQUENCE",
              details: { rowIndex: rowIdx, sequence: userSeq },
            },
          );
        }
        const resolvedSeq = userSeq ?? pos + 1;
        const entry = entryByRowIndex.get(rowIdx);
        if (entry && !entry.hasExplicitTime) {
          if (seenSeq.has(resolvedSeq)) {
            throw new ValidationError(
              `Conflicting intraday trades on ${conflict.day} (${conflict.symbol}) must have distinct sequence numbers`,
              {
                code: "INVALID_SEQUENCE",
                details: {
                  day: conflict.day,
                  symbol: conflict.symbol,
                  rowIndices: conflict.rowIndices,
                },
              },
            );
          }
        }
        const timeSeqKey = `${entry?.trade.occurredAt ?? conflict.day}#${resolvedSeq}`;
        if (seenTimedSeq.has(timeSeqKey)) {
          throw new ValidationError(
            `Conflicting intraday trades on ${conflict.day} (${conflict.symbol}) must have distinct sequence numbers`,
            {
              code: "INVALID_SEQUENCE",
              details: {
                day: conflict.day,
                symbol: conflict.symbol,
                rowIndices: conflict.rowIndices,
              },
            },
          );
        }
        seenSeq.add(resolvedSeq);
        seenTimedSeq.add(timeSeqKey);
        overrideSeq.set(rowIdx, resolvedSeq);
      });
    }
    nextEntries = nextEntries.map((entry) => {
      const nextSeq = overrideSeq.get(entry.rowIndex);
      if (nextSeq === undefined) return entry;
      return {
        ...entry,
        trade: {
          ...entry.trade,
          sequence: nextSeq,
        },
      };
    });
    remainingConflicts = [];
  }

  const remainingTaxDays = confirmTaxDay ? [] : preview.ambiguousTaxDays;

  return {
    ...preview,
    entries: nextEntries,
    events: nextEntries.map((e) => e.trade),
    intradayOrderConflicts: remainingConflicts,
    ambiguousTaxDays: remainingTaxDays,
    requiresConfirmation: {
      intradayOrder: remainingConflicts.length > 0,
      taxDay: remainingTaxDays.length > 0,
    },
  };
}

/**
 * Creates a deterministic, zero-float `BrokerParser` (`Extension<Grid, Trade[]>`)
 * from a declarative `TabularBrokerProfile`.
 */
export function createTabularBrokerParser(
  profile: TabularBrokerProfile,
): DetailedBrokerParser {
  const kindRules = [...(profile.kindRules ?? []), ...GENERIC_KIND_RULES];

  const matches = (grid: Grid): boolean => {
    if (!Array.isArray(grid) || grid.length === 0) return false;
    return (
      locateHeaderRowByAliases(
        grid,
        profile.requiredHeaderGroups,
        profile.headerAliases,
      ) !== null
    );
  };

  const preview = (
    grid: Grid,
    options?: ParseTradesOptions,
  ): BrokerImportPreview => {
    if (!Array.isArray(grid)) {
      throw new ValidationError("Grid must be a 2D array of strings", {
        code: "INVALID_GRID",
      });
    }
    const located = locateHeaderRowByAliases(
      grid,
      profile.requiredHeaderGroups,
      profile.headerAliases,
    );
    if (!located) {
      return {
        brokerId: profile.id,
        brokerName: profile.brokerName,
        exportVersion: profile.exportVersion,
        verifiedOnRealSample: profile.verifiedOnRealSample,
        headerRowIndex: -1,
        needsMapping: true,
        events: [],
        entries: [],
        rejectedRows: [],
        missingIsins: [],
        intradayOrderConflicts: [],
        ambiguousTaxDays: [],
        controlCheck: {
          matched: false,
          tradeCount: 0,
          grossByCurrency: {},
          feeByCurrency: {},
          netCashByCurrency: {},
          rowMismatches: 0,
          declaredSummary: null,
          declaredMismatchMessage: `Headers do not match ${profile.brokerName}`,
        },
        skippedRowCount: 0,
        requiresConfirmation: { intradayOrder: false, taxDay: false },
      };
    }

    const declaredSummary =
      profile.extractControlSummary?.(grid, located.headerRowIndex) ?? null;

    const rawPreview = parseWithColumnLayout({
      grid,
      parserId: profile.id,
      brokerName: profile.brokerName,
      exportVersion: profile.exportVersion,
      verifiedOnRealSample: profile.verifiedOnRealSample,
      headerRowIndex: located.headerRowIndex,
      firstDataRowIndex: located.headerRowIndex + 1,
      columns: located.colByField,
      dateFormat: profile.dateFormat,
      decimalSeparator: profile.decimalSeparator,
      signConvention: profile.signConvention ?? "normal",
      defaultCurrency: profile.defaultCurrency,
      allowNetCashGrossColumn: profile.allowNetCashGrossColumn,
      kindRules,
      exchangeToMic: profile.exchangeToMic,
      instrumentKindRules: profile.instrumentKindRules,
      shouldSkipRow: profile.shouldSkipRow
        ? (row) => profile.shouldSkipRow!(row, located.normalizedByCol)
        : undefined,
      declaredSummary,
      options,
    });

    return applyConfirmedSequences(rawPreview, options);
  };

  return {
    id: profile.id,
    version: profile.version,
    brokerKey: profile.brokerKey,
    brokerName: profile.brokerName,
    exportVersion: profile.exportVersion,
    confirmedHeaders: [...profile.confirmedHeaders],
    verifiedOnRealSample: profile.verifiedOnRealSample,
    matches,
    preview,
    run(grid: Grid): Trade[] {
      return assertStrictPreviewReady(preview(grid));
    },
  };
}

/**
 * Builds the built-in broker-agnostic Generic CSV parser supporting standard
 * English canonical columns as well as explicit custom `BrokerMappingConfig`.
 */
export function createGenericBrokerParser(): DetailedBrokerParser {
  const baseParser = createTabularBrokerParser({
    id: "generic",
    version: "1.0.0",
    brokerKey: "generic",
    brokerName: "Generic CSV",
    exportVersion: "generic-broker-csv-v1",
    verifiedOnRealSample: false,
    confirmedHeaders: [
      "occurred_at",
      "tax_day",
      "kind",
      "symbol",
      "isin",
      "mic",
      "name",
      "instrument_kind",
      "quantity",
      "price",
      "gross",
      "fee",
      "currency",
      "external_id",
      "split_ratio",
    ],
    requiredHeaderGroups: [
      ["occurred at", "date", "trade date", "timestamp", "time"],
      ["kind", "type", "side", "action"],
    ],
    headerAliases: {
      occurredAt: ["occurred at", "timestamp", "datetime"],
      occurredDate: ["date", "trade date", "occurred date"],
      occurredTime: ["time", "trade time", "occurred time"],
      taxDay: ["tax day", "settlement date", "settle date", "value date"],
      kind: ["kind", "type", "side", "action", "operation"],
      symbol: ["symbol", "ticker", "instrument"],
      isin: ["isin"],
      mic: ["mic", "exchange", "venue"],
      name: ["name", "instrument name", "description"],
      instrumentKind: ["instrument kind", "asset class", "instrument type"],
      quantity: ["quantity", "qty", "shares", "units", "volume"],
      unitPrice: ["price", "unit price"],
      gross: ["gross", "amount", "value", "total"],
      fee: ["fee", "commission", "fees"],
      currency: ["currency", "ccy"],
      feeCurrency: ["fee currency", "fee ccy"],
      externalId: ["external id", "id", "order id", "trade id"],
      splitRatio: ["split ratio", "ratio"],
      comment: ["comment", "notes", "memo"],
    },
    dateFormat: "auto",
    decimalSeparator: "auto",
    allowNetCashGrossColumn: false,
  });

  const previewWithCustom = (
    grid: Grid,
    options?: ParseTradesOptions,
  ): BrokerImportPreview => {
    if (!options?.mapping) {
      return baseParser.preview(grid, options);
    }
    const m = options.mapping;
    const rawPreview = parseWithColumnLayout({
      grid,
      parserId: "generic",
      brokerName: "Generic CSV (Custom Mapping)",
      exportVersion: "generic-custom-mapping-v1",
      verifiedOnRealSample: false,
      headerRowIndex: m.headerRowIndex,
      firstDataRowIndex:
        m.firstDataRowIndex ?? Math.max(0, m.headerRowIndex + 1),
      columns: m.columns,
      dateFormat: m.dateFormat,
      decimalSeparator: m.decimalSeparator,
      signConvention: m.signConvention ?? "normal",
      defaultCurrency: m.defaultCurrency,
      defaultKind: m.defaultKind,
      defaultInstrumentKind: m.defaultInstrumentKind,
      kindRules: GENERIC_KIND_RULES,
      options,
    });
    return applyConfirmedSequences(rawPreview, options);
  };

  return {
    ...baseParser,
    preview: previewWithCustom,
    run(grid: Grid): Trade[] {
      return assertStrictPreviewReady(previewWithCustom(grid));
    },
  };
}

// In-memory compiled parser registry (populated by country packs; core remains PL-agnostic)
const registeredBrokerParsers = new Map<string, BrokerParser>();
const aliasToParserId = new Map<string, string>();
let genericParserSingleton: DetailedBrokerParser | null = null;

function getGenericParser(): DetailedBrokerParser {
  if (!genericParserSingleton) {
    genericParserSingleton = createGenericBrokerParser();
  }
  return genericParserSingleton;
}

function normalizeBrokerKey(key: string): string {
  return key.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "");
}

/**
 * Registers a compiled `BrokerParser` (e.g. from a CountryPack) with optional aliases.
 */
export function registerBrokerParser(
  parser: BrokerParser,
  options?: { readonly aliases?: readonly string[] },
): void {
  if (!parser || typeof parser.run !== "function") {
    throw new ValidationError("BrokerParser must implement run(grid)", {
      code: "INVALID_BROKER_PARSER",
    });
  }
  const canonical = normalizeBrokerKey(parser.id);
  if (canonical.length === 0) {
    throw new ValidationError("BrokerParser.id must be non-empty", {
      code: "INVALID_BROKER_PARSER",
    });
  }
  registeredBrokerParsers.set(canonical, parser);
  aliasToParserId.set(canonical, canonical);
  const detailed = parser as Partial<DetailedBrokerParser>;
  if (typeof detailed.brokerKey === "string") {
    const bk = normalizeBrokerKey(detailed.brokerKey);
    if (bk.length > 0) aliasToParserId.set(bk, canonical);
  }
  if (options?.aliases) {
    for (const alias of options.aliases) {
      const na = normalizeBrokerKey(alias);
      if (na.length > 0) aliasToParserId.set(na, canonical);
    }
  }
}

export function getBrokerParser(
  broker: string,
  extraParsers?: readonly BrokerParser[],
): BrokerParser | undefined {
  const norm = normalizeBrokerKey(broker);
  if (norm === "generic") {
    return getGenericParser();
  }
  if (extraParsers) {
    for (const p of extraParsers) {
      const pid = normalizeBrokerKey(p.id);
      const bk = normalizeBrokerKey(
        (p as Partial<DetailedBrokerParser>).brokerKey ?? "",
      );
      if (pid === norm || (bk && bk === norm)) {
        return p;
      }
    }
  }
  const mappedId = aliasToParserId.get(norm) ?? norm;
  return registeredBrokerParsers.get(mappedId);
}

export function listBrokerParsers(): readonly BrokerParser[] {
  return [...registeredBrokerParsers.values(), getGenericParser()];
}

export function clearRegisteredBrokerParsersForTesting(): void {
  registeredBrokerParsers.clear();
  aliasToParserId.clear();
}

export function detectBrokerParser(
  grid: Grid,
  parsers?: readonly BrokerParser[],
): BrokerParser | null {
  if (!Array.isArray(grid) || grid.length === 0) return null;
  const candidates = parsers ?? [...registeredBrokerParsers.values()];
  for (const parser of candidates) {
    const detailed = parser as Partial<DetailedBrokerParser>;
    if (typeof detailed.matches === "function" && detailed.matches(grid)) {
      return parser;
    }
  }
  const generic = getGenericParser();
  if (generic.matches(grid)) {
    return generic;
  }
  return null;
}

function resolveParserForPreview(
  grid: Grid,
  broker: string,
  options?: ParseTradesOptions,
): BrokerParser {
  const norm = normalizeBrokerKey(broker);
  if (norm === "auto") {
    if (options?.mapping !== undefined) {
      return getGenericParser();
    }
    const detected = detectBrokerParser(grid, options?.parsers);
    if (!detected) {
      throw new ValidationError(
        "Could not detect a supported broker statement format from grid headers",
        { code: "UNKNOWN_BROKER_PARSER" },
      );
    }
    return detected;
  }
  const parser = getBrokerParser(broker, options?.parsers);
  if (!parser) {
    throw new ValidationError(`Unsupported broker parser "${broker}"`, {
      code: "UNKNOWN_BROKER_PARSER",
      details: { broker },
    });
  }
  if (
    options?.mapping !== undefined &&
    normalizeBrokerKey(parser.id) !== "generic"
  ) {
    throw new ValidationError(
      `Custom column mapping is only supported with "generic" or "auto" broker, not "${parser.id}"`,
      {
        code: "INVALID_MAPPING_BROKER",
        details: { broker, parserId: parser.id },
      },
    );
  }
  return parser;
}

/**
 * Previews a parsed broker statement grid with full diagnostics:
 * normalized events, rejected rows, missing ISINs, intraday order conflicts,
 * ambiguous `taxDay` dates, and statement value control totals.
 */
export function previewBrokerImport(
  grid: Grid,
  broker: string,
  options?: ParseTradesOptions,
): BrokerImportPreview {
  if (!Array.isArray(grid)) {
    throw new ValidationError("Grid must be a 2D array of strings", {
      code: "INVALID_GRID",
    });
  }
  const parser = resolveParserForPreview(grid, broker, options);
  const detailed = parser as Partial<DetailedBrokerParser>;
  if (typeof detailed.preview === "function") {
    return detailed.preview(grid, options);
  }
  const events = parser.run(grid);
  return {
    brokerId: parser.id,
    brokerName: parser.id,
    exportVersion: parser.version,
    verifiedOnRealSample: false,
    headerRowIndex: 0,
    needsMapping: false,
    events,
    entries: events.map((trade, idx) => ({
      rowIndex: idx,
      gridRowIndex: idx + 1,
      trade,
      hasExplicitTime: true,
      hasExplicitTaxDay: true,
    })),
    rejectedRows: [],
    missingIsins: [],
    intradayOrderConflicts: [],
    ambiguousTaxDays: [],
    controlCheck: {
      matched: true,
      tradeCount: events.length,
      grossByCurrency: {},
      feeByCurrency: {},
      netCashByCurrency: {},
      rowMismatches: 0,
      declaredSummary: null,
      declaredMismatchMessage: null,
    },
    skippedRowCount: 0,
    requiresConfirmation: { intradayOrder: false, taxDay: false },
  };
}

/**
 * Canonical M3-02 broker normalization entrypoint:
 * `parseTrades(grid: Grid, broker: string, options?: ParseTradesOptions): Trade[]`
 */
export function parseTrades(
  grid: Grid,
  broker: string,
  options?: ParseTradesOptions,
): Trade[] {
  const preview = previewBrokerImport(grid, broker, options);
  return assertStrictPreviewReady(preview);
}
