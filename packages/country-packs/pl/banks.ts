import {
  assertIsoDay,
  assertPgBigInt,
  type BankParser,
  type BankRow,
  type Currency,
  type Day,
  type Grid,
  minor,
  MoneyOverflowError,
  normalizeCurrency,
  type SupportedCurrency,
  ValidationError,
} from "@tresorium/core";

export const POLISH_BANK_PARSER_IDS = [
  "pl-mbank",
  "pl-pko-bp",
  "pl-ing",
  "pl-santander",
  "pl-pekao",
  "pl-alior",
  "pl-millennium",
  "pl-revolut",
] as const;

export type PolishBankParserId = (typeof POLISH_BANK_PARSER_IDS)[number];

export type CsvDelimiter = "," | ";" | "\t" | "|";

export const SUPPORTED_DATE_FORMATS = [
  "auto",
  "YYYY-MM-DD",
  "DD.MM.YYYY",
  "DD-MM-YYYY",
  "DD/MM/YYYY",
  "MM/DD/YYYY",
  "YYYY/MM/DD",
  "YYYYMMDD",
] as const;

export type SupportedDateFormat = (typeof SUPPORTED_DATE_FORMATS)[number];

export const AMOUNT_MODES = ["signed", "debit_credit", "dc_indicator"] as const;
export type AmountMode = (typeof AMOUNT_MODES)[number];

export const DECIMAL_SEPARATORS = [".", ",", "auto"] as const;
export type DecimalSeparator = (typeof DECIMAL_SEPARATORS)[number];

export const SIGN_CONVENTIONS = ["normal", "inverted"] as const;
export type SignConvention = (typeof SIGN_CONVENTIONS)[number];

export interface MappingColumnsConfig {
  readonly booked: number;
  readonly occurred?: number | null;
  readonly payee?: number | null;
  readonly title?: number | null;
  readonly sourceId?: number | null;
  readonly currency?: number | null;
  readonly amount?: number | null;
  readonly debit?: number | null;
  readonly credit?: number | null;
  readonly dcIndicator?: number | null;
}

export interface MappingConfig {
  readonly delimiter?: CsvDelimiter;
  /** 0-based header row index in the raw Grid, or -1 if the file has no header row. */
  readonly headerRowIndex: number;
  /** Optional 0-based first data row index (defaults to headerRowIndex + 1). */
  readonly firstDataRowIndex?: number;
  readonly columns: MappingColumnsConfig;
  readonly amountMode: AmountMode;
  readonly decimalSeparator: DecimalSeparator;
  readonly signConvention?: SignConvention;
  readonly debitTokens?: readonly string[];
  readonly creditTokens?: readonly string[];
  readonly dateFormat: SupportedDateFormat;
  readonly defaultCurrency?: string;
}

export interface BankParserVariantMeta {
  readonly variantId: string;
  readonly label: string;
  readonly exportVersion: string;
  /**
   * Explicitly false until validated against a real anonymized user bank export.
   * Never mark a synthetic-only variant as true.
   */
  readonly verifiedOnRealSample: boolean;
}

export interface PreviewRowError {
  readonly rowIndex: number;
  readonly gridRowIndex: number;
  readonly code: string;
  readonly message: string;
  readonly rawRow: readonly string[];
}

export type PreviewParsedEntry =
  | {
      readonly kind: "row";
      readonly rowIndex: number;
      readonly gridRowIndex: number;
      readonly row: BankRow;
    }
  | {
      readonly kind: "error";
      readonly rowIndex: number;
      readonly gridRowIndex: number;
      readonly errorCode: string;
      readonly message: string;
      readonly rawRow: readonly string[];
    };

export interface PreviewParseResult {
  readonly parserId: string;
  readonly parserVersion: string;
  readonly bankName: string | null;
  readonly exportVersion: string | null;
  readonly verifiedOnRealSample: boolean;
  readonly headerRowIndex: number;
  readonly rows: readonly BankRow[];
  readonly entries: readonly PreviewParsedEntry[];
  readonly rowErrors: readonly PreviewRowError[];
  readonly totalAmountMinorByCurrency: Readonly<Record<string, bigint>>;
  readonly skippedRowCount: number;
  readonly unmatchedReason?: string;
}

export interface DetailedBankParser extends BankParser {
  readonly bankName?: string;
  readonly exportVersion?: string;
  readonly verifiedOnRealSample: boolean;
  parseDetailed(grid: Grid): PreviewParseResult;
}

export interface PolishBankParser extends DetailedBankParser {
  readonly id: PolishBankParserId;
  readonly bankId: PolishBankParserId;
  readonly bankName: string;
  readonly exportVersion: string;
  readonly verifiedOnRealSample: false;
  readonly variants: readonly BankParserVariantMeta[];
  matches(grid: Grid): boolean;
}

class RowParseError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RowParseError";
    this.code = code;
  }
}

const MAX_HEADER_SCAN_ROWS = 60;
const MAX_PAYEE_LENGTH = 240;
const MAX_TITLE_LENGTH = 512;
const MAX_SOURCE_ID_LENGTH = 256;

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

const DEFAULT_DEBIT_TOKENS = new Set([
  "d",
  "dbit",
  "debit",
  "dr",
  "wn",
  "obc",
  "obciazenie",
  "wydatek",
  "out",
  "-",
]);
const DEFAULT_CREDIT_TOKENS = new Set([
  "c",
  "crdt",
  "credit",
  "cr",
  "ma",
  "uzn",
  "uznanie",
  "wplyw",
  "przychod",
  "in",
  "+",
]);

const TIME_SUFFIX_OPT =
  "(?:[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,9})?)?(?:Z|[+-]\\d{2}:?\\d{2})?)?";
const RE_YMD_DASH = new RegExp(`^(\\d{4})-(\\d{2})-(\\d{2})${TIME_SUFFIX_OPT}$`);
const RE_YMD_SLASH = new RegExp(
  `^(\\d{4})\\/(\\d{2})\\/(\\d{2})${TIME_SUFFIX_OPT}$`,
);
const RE_DMY_DOT = new RegExp(`^(\\d{2})\\.(\\d{2})\\.(\\d{4})${TIME_SUFFIX_OPT}$`);
const RE_DMY_DASH = new RegExp(`^(\\d{2})-(\\d{2})-(\\d{4})${TIME_SUFFIX_OPT}$`);
const RE_DMY_SLASH = new RegExp(
  `^(\\d{2})\\/(\\d{2})\\/(\\d{4})${TIME_SUFFIX_OPT}$`,
);
const RE_YMD_COMPACT = /^(\d{4})(\d{2})(\d{2})$/;

const GROUPING_DOT_RE = /^\d{1,3}(?:\.\d{3})+$/;
const GROUPING_COMMA_RE = /^\d{1,3}(?:,\d{3})+$/;

/**
 * Normalizes a table header cell deterministically for strict header signature
 * matching: strips BOM & leading `#`, folds Polish diacritics (including `ł`/`Ł`),
 * lowercases, and collapses non-alphanumeric separators to single spaces.
 */
export function normalizeHeaderCell(raw: string): string {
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

function normalizeToken(raw: string): string {
  return normalizeHeaderCell(raw);
}

function cleanText(raw: string | undefined, maxLength: number): string {
  if (typeof raw !== "string") return "";
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return collapsed.slice(0, maxLength).trim();
}

function cleanSourceId(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw.trim();
  if (cleaned.startsWith("'")) {
    cleaned = cleaned.slice(1).trim();
  }
  if (cleaned.length === 0) return null;
  if (cleaned.length > MAX_SOURCE_ID_LENGTH) {
    return cleaned.slice(0, MAX_SOURCE_ID_LENGTH).trim() || null;
  }
  return cleaned;
}

function isRowEmpty(row: readonly string[]): boolean {
  for (let i = 0; i < row.length; i += 1) {
    if ((row[i] ?? "").trim().length > 0) {
      return false;
    }
  }
  return true;
}

function validateCalendarDate(
  year: number,
  month: number,
  day: number,
  raw: string,
): Day {
  try {
    const plain = Temporal.PlainDate.from(
      { year, month, day },
      { overflow: "reject" },
    );
    return assertIsoDay(plain.toString());
  } catch {
    throw new RowParseError(
      "INVALID_DATE",
      `Invalid calendar date "${raw}"`,
    );
  }
}

/**
 * Parses a calendar date strictly according to `format` using Node 26 native
 * `Temporal.PlainDate` with `{ overflow: "reject" }`. Never uses `Date.parse`.
 */
export function parseBankDate(
  raw: string,
  format: SupportedDateFormat = "auto",
): Day {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length === 0) {
    throw new RowParseError("MISSING_DATE", "Date cell is empty");
  }

  const tryYmdDash = (): Day | null => {
    const m = RE_YMD_DASH.exec(trimmed);
    if (!m) return null;
    return validateCalendarDate(
      Number.parseInt(m[1]!, 10),
      Number.parseInt(m[2]!, 10),
      Number.parseInt(m[3]!, 10),
      trimmed,
    );
  };

  const tryYmdSlash = (): Day | null => {
    const m = RE_YMD_SLASH.exec(trimmed);
    if (!m) return null;
    return validateCalendarDate(
      Number.parseInt(m[1]!, 10),
      Number.parseInt(m[2]!, 10),
      Number.parseInt(m[3]!, 10),
      trimmed,
    );
  };

  const tryDmyDot = (): Day | null => {
    const m = RE_DMY_DOT.exec(trimmed);
    if (!m) return null;
    return validateCalendarDate(
      Number.parseInt(m[3]!, 10),
      Number.parseInt(m[2]!, 10),
      Number.parseInt(m[1]!, 10),
      trimmed,
    );
  };

  const tryDmyDash = (): Day | null => {
    const m = RE_DMY_DASH.exec(trimmed);
    if (!m) return null;
    return validateCalendarDate(
      Number.parseInt(m[3]!, 10),
      Number.parseInt(m[2]!, 10),
      Number.parseInt(m[1]!, 10),
      trimmed,
    );
  };

  const tryDmySlash = (): Day | null => {
    const m = RE_DMY_SLASH.exec(trimmed);
    if (!m) return null;
    return validateCalendarDate(
      Number.parseInt(m[3]!, 10),
      Number.parseInt(m[2]!, 10),
      Number.parseInt(m[1]!, 10),
      trimmed,
    );
  };

  const tryMdySlash = (): Day | null => {
    const m = RE_DMY_SLASH.exec(trimmed);
    if (!m) return null;
    return validateCalendarDate(
      Number.parseInt(m[3]!, 10),
      Number.parseInt(m[1]!, 10),
      Number.parseInt(m[2]!, 10),
      trimmed,
    );
  };

  const tryCompact = (): Day | null => {
    const m = RE_YMD_COMPACT.exec(trimmed);
    if (!m) return null;
    return validateCalendarDate(
      Number.parseInt(m[1]!, 10),
      Number.parseInt(m[2]!, 10),
      Number.parseInt(m[3]!, 10),
      trimmed,
    );
  };

  let parsed: Day | null = null;
  switch (format) {
    case "YYYY-MM-DD":
      parsed = tryYmdDash();
      break;
    case "YYYY/MM/DD":
      parsed = tryYmdSlash();
      break;
    case "DD.MM.YYYY":
      parsed = tryDmyDot();
      break;
    case "DD-MM-YYYY":
      parsed = tryDmyDash();
      break;
    case "DD/MM/YYYY":
      parsed = tryDmySlash();
      break;
    case "MM/DD/YYYY":
      parsed = tryMdySlash();
      break;
    case "YYYYMMDD":
      parsed = tryCompact();
      break;
    case "auto":
      parsed =
        tryYmdDash() ??
        tryDmyDot() ??
        tryDmyDash() ??
        tryYmdSlash() ??
        tryDmySlash() ??
        tryCompact();
      break;
  }

  if (parsed === null) {
    throw new RowParseError(
      "INVALID_DATE",
      `Date "${trimmed}" does not match expected format ${format}`,
    );
  }
  return parsed;
}

function extractCurrencyAndAmountText(raw: string): {
  readonly amountText: string;
  readonly embeddedCurrency: string | null;
} {
  const trimmed = raw.trim();
  const trailingMatch = /^(.+?)\s+([A-Za-z]{3})$/.exec(trimmed);
  if (trailingMatch) {
    return {
      amountText: trailingMatch[1]!.trim(),
      embeddedCurrency: trailingMatch[2]!.toUpperCase(),
    };
  }
  const leadingMatch = /^([A-Za-z]{3})\s+(.+)$/.exec(trimmed);
  if (leadingMatch) {
    return {
      amountText: leadingMatch[2]!.trim(),
      embeddedCurrency: leadingMatch[1]!.toUpperCase(),
    };
  }
  return { amountText: trimmed, embeddedCurrency: null };
}

/**
 * Parses a localized monetary string into exact `bigint` minor units strictly via
 * `@tresorium/core`'s `minor()`, without ever converting through JS `Number`.
 */
export function parseLocalizedAmountMinor(
  rawAmount: string,
  currency: Currency,
  decimalSeparator: DecimalSeparator = "auto",
): bigint {
  if (typeof rawAmount !== "string") {
    throw new RowParseError("INVALID_AMOUNT", "Amount cell is not a string");
  }

  let normalizedCurrency: SupportedCurrency;
  try {
    normalizedCurrency = normalizeCurrency(currency);
  } catch {
    throw new RowParseError(
      "UNSUPPORTED_CURRENCY",
      `Unsupported currency "${currency}"`,
    );
  }

  let text = rawAmount
    .trim()
    .replace(/[\u00a0\u202f\u2009]/g, " ")
    .replace(/^[\u2212\u2013]/, "-");

  if (text.length === 0) {
    throw new RowParseError("MISSING_AMOUNT", "Amount cell is empty");
  }

  // Handle trailing sign (e.g. "123,45-")
  let sign = "";
  if (text.startsWith("+") || text.startsWith("-")) {
    sign = text[0]!;
    text = text.slice(1).trim();
  } else if (text.endsWith("-") && !text.startsWith("-")) {
    sign = "-";
    text = text.slice(0, -1).trim();
  }

  if (text.startsWith("+") || text.startsWith("-") || text.length === 0) {
    throw new RowParseError(
      "INVALID_AMOUNT",
      `Malformed monetary amount "${rawAmount}"`,
    );
  }

  // Strip valid internal space/apostrophe grouping separators
  const compact = text.replace(/[ ']/g, "");
  if (!/^[\d.,]+$/.test(compact)) {
    throw new RowParseError(
      "INVALID_AMOUNT",
      `Malformed monetary amount "${rawAmount}"`,
    );
  }

  const dotCount = (compact.match(/\./g) ?? []).length;
  const commaCount = (compact.match(/,/g) ?? []).length;
  let canonicalBody: string;

  if (decimalSeparator === ",") {
    if (commaCount > 1) {
      throw new RowParseError(
        "INVALID_AMOUNT",
        `Multiple decimal commas in amount "${rawAmount}"`,
      );
    }
    const [intRaw, fracRaw] = compact.split(",");
    let intClean = intRaw ?? "";
    if (dotCount > 0) {
      if (!GROUPING_DOT_RE.test(intClean)) {
        throw new RowParseError(
          "INVALID_AMOUNT",
          `Invalid thousands grouping in amount "${rawAmount}"`,
        );
      }
      intClean = intClean.replace(/\./g, "");
    }
    canonicalBody = fracRaw !== undefined ? `${intClean}.${fracRaw}` : intClean;
  } else if (decimalSeparator === ".") {
    if (dotCount > 1) {
      throw new RowParseError(
        "INVALID_AMOUNT",
        `Multiple decimal dots in amount "${rawAmount}"`,
      );
    }
    const [intRaw, fracRaw] = compact.split(".");
    let intClean = intRaw ?? "";
    if (commaCount > 0) {
      if (!GROUPING_COMMA_RE.test(intClean)) {
        throw new RowParseError(
          "INVALID_AMOUNT",
          `Invalid thousands grouping in amount "${rawAmount}"`,
        );
      }
      intClean = intClean.replace(/,/g, "");
    }
    canonicalBody = fracRaw !== undefined ? `${intClean}.${fracRaw}` : intClean;
  } else {
    // "auto"
    if (dotCount > 0 && commaCount > 0) {
      const lastDot = compact.lastIndexOf(".");
      const lastComma = compact.lastIndexOf(",");
      if (lastComma > lastDot) {
        return parseLocalizedAmountMinor(
          `${sign}${compact}`,
          normalizedCurrency,
          ",",
        );
      }
      return parseLocalizedAmountMinor(
        `${sign}${compact}`,
        normalizedCurrency,
        ".",
      );
    }
    if (commaCount > 1) {
      if (!GROUPING_COMMA_RE.test(compact)) {
        throw new RowParseError(
          "INVALID_AMOUNT",
          `Invalid grouping in amount "${rawAmount}"`,
        );
      }
      canonicalBody = compact.replace(/,/g, "");
    } else if (commaCount === 1) {
      canonicalBody = compact.replace(",", ".");
    } else if (dotCount > 1) {
      if (!GROUPING_DOT_RE.test(compact)) {
        throw new RowParseError(
          "INVALID_AMOUNT",
          `Invalid grouping in amount "${rawAmount}"`,
        );
      }
      canonicalBody = compact.replace(/\./g, "");
    } else {
      canonicalBody = compact;
    }
  }

  const canonical = `${sign}${canonicalBody}`;
  try {
    return assertPgBigInt(
      minor(canonical, normalizedCurrency),
      "parsed bank amount",
    );
  } catch (err) {
    if (err instanceof MoneyOverflowError) {
      throw new RowParseError(
        "MONEY_OVERFLOW",
        `Monetary amount "${rawAmount}" overflows 64-bit ledger integer bounds`,
      );
    }
    if (err instanceof ValidationError) {
      throw new RowParseError("INVALID_AMOUNT", err.message);
    }
    throw err;
  }
}

function resolveCurrency(
  rawCurrency: string | null | undefined,
  fallbackCurrency?: string,
): SupportedCurrency {
  const candidate =
    typeof rawCurrency === "string" && rawCurrency.trim().length > 0
      ? rawCurrency.trim()
      : fallbackCurrency?.trim() ?? "";
  if (candidate.length === 0) {
    throw new RowParseError("MISSING_CURRENCY", "Currency is required");
  }
  try {
    return normalizeCurrency(candidate);
  } catch {
    throw new RowParseError(
      "UNSUPPORTED_CURRENCY",
      `Unsupported currency "${candidate}"`,
    );
  }
}

function buildCurrencyTotals(
  rows: readonly BankRow[],
): Record<string, bigint> {
  const totals: Record<string, bigint> = {};
  for (const row of rows) {
    const prev = totals[row.amount.currency] ?? 0n;
    totals[row.amount.currency] = assertPgBigInt(
      prev + row.amount.minor,
      "import currency sum",
    );
  }
  return totals;
}

interface LocatedHeader {
  readonly headerRowIndex: number;
  readonly normalizedCells: readonly string[];
  readonly columnByName: ReadonlyMap<string, number>;
}

function findHeaderRow(
  grid: Grid,
  requiredHeaders: readonly string[],
): LocatedHeader | null {
  const scanLimit = Math.min(grid.length, MAX_HEADER_SCAN_ROWS);
  for (let r = 0; r < scanLimit; r += 1) {
    const rawRow = grid[r];
    if (!rawRow || rawRow.length < requiredHeaders.length) continue;
    const normalizedCells = rawRow.map((cell) => normalizeHeaderCell(cell));
    const columnByName = new Map<string, number>();
    for (let c = 0; c < normalizedCells.length; c += 1) {
      const name = normalizedCells[c]!;
      if (name.length > 0 && !columnByName.has(name)) {
        columnByName.set(name, c);
      }
    }
    if (requiredHeaders.every((req) => columnByName.has(req))) {
      return { headerRowIndex: r, normalizedCells, columnByName };
    }
  }
  return null;
}

function finalizeParseResult(params: {
  readonly parserId: string;
  readonly parserVersion: string;
  readonly bankName: string | null;
  readonly exportVersion: string | null;
  readonly verifiedOnRealSample: boolean;
  readonly headerRowIndex: number;
  readonly entries: readonly PreviewParsedEntry[];
  readonly skippedRowCount: number;
}): PreviewParseResult {
  const rows: BankRow[] = [];
  const rowErrors: PreviewRowError[] = [];

  for (const entry of params.entries) {
    if (entry.kind === "row") {
      rows.push(entry.row);
    } else {
      rowErrors.push({
        rowIndex: entry.rowIndex,
        gridRowIndex: entry.gridRowIndex,
        code: entry.errorCode,
        message: entry.message,
        rawRow: entry.rawRow,
      });
    }
  }

  return {
    parserId: params.parserId,
    parserVersion: params.parserVersion,
    bankName: params.bankName,
    exportVersion: params.exportVersion,
    verifiedOnRealSample: params.verifiedOnRealSample,
    headerRowIndex: params.headerRowIndex,
    rows,
    entries: params.entries,
    rowErrors,
    totalAmountMinorByCurrency: buildCurrencyTotals(rows),
    skippedRowCount: params.skippedRowCount,
  };
}

function assertStrictParseResult(result: PreviewParseResult): BankRow[] {
  if (result.rowErrors.length > 0) {
    throw new ValidationError(
      `Parser "${result.parserId}" encountered ${result.rowErrors.length} row parse error(s)`,
      {
        code: "IMPORT_ROW_PARSE_ERRORS",
        details: {
          parserId: result.parserId,
          rowErrors: result.rowErrors.map((e) => ({
            rowIndex: e.rowIndex,
            gridRowIndex: e.gridRowIndex,
            code: e.code,
            message: e.message,
          })),
        },
      },
    );
  }
  return [...result.rows];
}

function createBankParser(spec: {
  readonly id: PolishBankParserId;
  readonly version: string;
  readonly bankName: string;
  readonly exportVersion: string;
  readonly variants: readonly BankParserVariantMeta[];
  readonly matches: (grid: Grid) => boolean;
  readonly parseDetailed: (grid: Grid) => PreviewParseResult;
}): PolishBankParser {
  return {
    id: spec.id,
    version: spec.version,
    bankId: spec.id,
    bankName: spec.bankName,
    exportVersion: spec.exportVersion,
    verifiedOnRealSample: false,
    variants: Object.freeze([...spec.variants]),
    matches: spec.matches,
    parseDetailed: spec.parseDetailed,
    parse(grid: Grid): BankRow[] {
      return assertStrictParseResult(spec.parseDetailed(grid));
    },
  };
}

// ---------------------------------------------------------------------------
// 1. mBank (pl-mbank)
// ---------------------------------------------------------------------------

const MBANK_V1_REQUIRED = [
  "data operacji",
  "opis operacji",
  "rachunek",
  "kategoria",
  "kwota",
] as const;

const MBANK_V2_REQUIRED = [
  "data operacji",
  "data ksiegowania",
  "opis operacji",
  "tytul",
  "nadawca odbiorca",
  "kwota",
] as const;

function extractMbankPreambleCurrency(
  grid: Grid,
  headerRowIndex: number,
): string | undefined {
  for (let r = 0; r < headerRowIndex; r += 1) {
    const row = grid[r];
    if (!row || row.length < 2) continue;
    if (normalizeHeaderCell(row[0] ?? "") === "waluta") {
      const candidate = (row[1] ?? "").trim().toUpperCase();
      if (/^[A-Z]{3}$/.test(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

function isMbankFooterRow(row: readonly string[]): boolean {
  const first = normalizeHeaderCell(row[0] ?? "");
  return (
    first.startsWith("saldo koncowe") ||
    first.startsWith("saldo poczatkowe") ||
    first.startsWith("podsumowanie") ||
    first.startsWith("dokument wygenerowany")
  );
}

export const mbankParser: PolishBankParser = createBankParser({
  id: "pl-mbank",
  version: "1.0.0",
  bankName: "mBank",
  exportVersion: "mbank-retail-csv-v1",
  variants: [
    {
      variantId: "mbank-retail-csv-v1",
      label: "mBank Retail CSV (#Data operacji;#Opis operacji;#Kwota)",
      exportVersion: "mbank-retail-csv-v1",
      verifiedOnRealSample: false,
    },
    {
      variantId: "mbank-retail-csv-v2",
      label: "mBank Detailed CSV (Data operacji;Data księgowania;Tytuł;Nadawca/Odbiorca;Kwota)",
      exportVersion: "mbank-retail-csv-v2",
      verifiedOnRealSample: false,
    },
  ],
  matches(grid) {
    return (
      findHeaderRow(grid, MBANK_V2_REQUIRED) !== null ||
      findHeaderRow(grid, MBANK_V1_REQUIRED) !== null
    );
  },
  parseDetailed(grid) {
    const v2 = findHeaderRow(grid, MBANK_V2_REQUIRED);
    const v1 = v2 === null ? findHeaderRow(grid, MBANK_V1_REQUIRED) : null;
    const header = v2 ?? v1;
    if (!header) {
      throw new ValidationError("Grid does not match mBank CSV headers", {
        code: "BANK_HEADER_MISMATCH",
      });
    }

    const isV2 = v2 !== null;
    const preambleCurrency =
      extractMbankPreambleCurrency(grid, header.headerRowIndex) ?? "PLN";
    const colMap = header.columnByName;

    const opDateIdx = colMap.get("data operacji")!;
    const bookDateIdx = colMap.get("data ksiegowania");
    const descIdx = colMap.get("opis operacji")!;
    const titleIdx = colMap.get("tytul");
    const payeeIdx = colMap.get("nadawca odbiorca");
    const amountIdx = colMap.get("kwota")!;
    const currencyIdx = colMap.get("waluta");

    const entries: PreviewParsedEntry[] = [];
    let skippedRowCount = 0;
    let logicalIndex = 0;

    for (let r = header.headerRowIndex + 1; r < grid.length; r += 1) {
      const row = grid[r]!;
      if (isRowEmpty(row) || isMbankFooterRow(row)) {
        skippedRowCount += 1;
        continue;
      }

      const rowIndex = logicalIndex++;
      try {
        const rawBooked =
          isV2 && bookDateIdx !== undefined && (row[bookDateIdx] ?? "").trim().length > 0
            ? row[bookDateIdx]!
            : row[opDateIdx] ?? "";
        const booked = parseBankDate(rawBooked, "auto");
        const occurred =
          isV2 && (row[opDateIdx] ?? "").trim().length > 0
            ? parseBankDate(row[opDateIdx]!, "auto")
            : null;

        const { amountText, embeddedCurrency } = extractCurrencyAndAmountText(
          row[amountIdx] ?? "",
        );
        const rawCurrency =
          currencyIdx !== undefined && (row[currencyIdx] ?? "").trim().length > 0
            ? row[currencyIdx]
            : embeddedCurrency;
        const currency = resolveCurrency(rawCurrency, preambleCurrency);
        const amountMinor = parseLocalizedAmountMinor(amountText, currency, "auto");

        const payee =
          payeeIdx !== undefined
            ? cleanText(row[payeeIdx], MAX_PAYEE_LENGTH)
            : "";
        const explicitTitle =
          titleIdx !== undefined
            ? cleanText(row[titleIdx], MAX_TITLE_LENGTH)
            : "";
        const fallbackDesc = cleanText(row[descIdx], MAX_TITLE_LENGTH);
        const title = explicitTitle || fallbackDesc;

        entries.push({
          kind: "row",
          rowIndex,
          gridRowIndex: r,
          row: {
            sourceId: null,
            booked,
            occurred,
            amount: { minor: amountMinor, currency },
            payee,
            title,
          },
        });
      } catch (err) {
        const parseErr =
          err instanceof RowParseError
            ? err
            : new RowParseError(
                "ROW_PARSE_ERROR",
                err instanceof Error ? err.message : "Failed to parse mBank row",
              );
        entries.push({
          kind: "error",
          rowIndex,
          gridRowIndex: r,
          errorCode: parseErr.code,
          message: parseErr.message,
          rawRow: [...row],
        });
      }
    }

    return finalizeParseResult({
      parserId: "pl-mbank",
      parserVersion: "1.0.0",
      bankName: "mBank",
      exportVersion: isV2 ? "mbank-retail-csv-v2" : "mbank-retail-csv-v1",
      verifiedOnRealSample: false,
      headerRowIndex: header.headerRowIndex,
      entries,
      skippedRowCount,
    });
  },
});

// ---------------------------------------------------------------------------
// 2. PKO BP / iPKO (pl-pko-bp)
// ---------------------------------------------------------------------------

const PKO_BP_REQUIRED = [
  "data operacji",
  "data waluty",
  "typ transakcji",
  "kwota",
  "waluta",
  "saldo po transakcji",
  "opis transakcji",
] as const;

function parsePkoDescriptionFields(
  descCells: readonly string[],
  fallbackType: string,
): { readonly payee: string; readonly title: string } {
  let payee = "";
  let title = "";
  const extraParts: string[] = [];

  for (const rawCell of descCells) {
    const trimmed = rawCell.trim();
    if (trimmed.length === 0) continue;

    // Handle combined single-cell "Nazwa odbiorcy/nadawcy: ... Tytuł: ..."
    const inlineCombined =
      /^Nazwa (?:odbiorcy|nadawcy)\s*:\s*(.+?)\s+Tytu[łl]\s*:\s*(.+)$/i.exec(
        trimmed,
      );
    if (inlineCombined) {
      if (!payee) payee = cleanText(inlineCombined[1], MAX_PAYEE_LENGTH);
      if (!title) title = cleanText(inlineCombined[2], MAX_TITLE_LENGTH);
      continue;
    }

    const receiverMatch = /^Nazwa odbiorcy\s*:\s*(.+)$/i.exec(trimmed);
    if (receiverMatch) {
      if (!payee) payee = cleanText(receiverMatch[1], MAX_PAYEE_LENGTH);
      continue;
    }
    const senderMatch = /^Nazwa nadawcy\s*:\s*(.+)$/i.exec(trimmed);
    if (senderMatch) {
      if (!payee) payee = cleanText(senderMatch[1], MAX_PAYEE_LENGTH);
      continue;
    }
    const titleMatch = /^Tytu[łl]\s*:\s*(.+)$/i.exec(trimmed);
    if (titleMatch) {
      if (!title) title = cleanText(titleMatch[1], MAX_TITLE_LENGTH);
      continue;
    }
    extraParts.push(trimmed);
  }

  if (!title) {
    title = cleanText(
      extraParts.length > 0 ? extraParts.join(" ") : fallbackType,
      MAX_TITLE_LENGTH,
    );
  }

  return { payee, title };
}

export const pkoBpParser: PolishBankParser = createBankParser({
  id: "pl-pko-bp",
  version: "1.0.0",
  bankName: "PKO BP",
  exportVersion: "ipko-csv-v1",
  variants: [
    {
      variantId: "ipko-csv-v1",
      label: "PKO BP / iPKO CSV",
      exportVersion: "ipko-csv-v1",
      verifiedOnRealSample: false,
    },
  ],
  matches(grid) {
    return findHeaderRow(grid, PKO_BP_REQUIRED) !== null;
  },
  parseDetailed(grid) {
    const header = findHeaderRow(grid, PKO_BP_REQUIRED);
    if (!header) {
      throw new ValidationError("Grid does not match PKO BP CSV headers", {
        code: "BANK_HEADER_MISMATCH",
      });
    }

    const colMap = header.columnByName;
    const opDateIdx = colMap.get("data operacji")!;
    const valDateIdx = colMap.get("data waluty")!;
    const typeIdx = colMap.get("typ transakcji")!;
    const amountIdx = colMap.get("kwota")!;
    const currencyIdx = colMap.get("waluta")!;
    const descIdx = colMap.get("opis transakcji")!;

    const entries: PreviewParsedEntry[] = [];
    let skippedRowCount = 0;
    let logicalIndex = 0;

    for (let r = header.headerRowIndex + 1; r < grid.length; r += 1) {
      const row = grid[r]!;
      if (isRowEmpty(row)) {
        skippedRowCount += 1;
        continue;
      }

      const rowIndex = logicalIndex++;
      try {
        const booked = parseBankDate(row[opDateIdx] ?? "", "auto");
        const rawVal = (row[valDateIdx] ?? "").trim();
        const occurred = rawVal.length > 0 ? parseBankDate(rawVal, "auto") : null;
        const currency = resolveCurrency(row[currencyIdx]);
        const amountMinor = parseLocalizedAmountMinor(
          row[amountIdx] ?? "",
          currency,
          "auto",
        );

        const descCells = row.slice(descIdx);
        const { payee, title } = parsePkoDescriptionFields(
          descCells,
          row[typeIdx] ?? "",
        );

        entries.push({
          kind: "row",
          rowIndex,
          gridRowIndex: r,
          row: {
            sourceId: null,
            booked,
            occurred,
            amount: { minor: amountMinor, currency },
            payee,
            title,
          },
        });
      } catch (err) {
        const parseErr =
          err instanceof RowParseError
            ? err
            : new RowParseError(
                "ROW_PARSE_ERROR",
                err instanceof Error ? err.message : "Failed to parse PKO BP row",
              );
        entries.push({
          kind: "error",
          rowIndex,
          gridRowIndex: r,
          errorCode: parseErr.code,
          message: parseErr.message,
          rawRow: [...row],
        });
      }
    }

    return finalizeParseResult({
      parserId: "pl-pko-bp",
      parserVersion: "1.0.0",
      bankName: "PKO BP",
      exportVersion: "ipko-csv-v1",
      verifiedOnRealSample: false,
      headerRowIndex: header.headerRowIndex,
      entries,
      skippedRowCount,
    });
  },
});

// ---------------------------------------------------------------------------
// 3. ING Bank Śląski (pl-ing)
// ---------------------------------------------------------------------------

const ING_REQUIRED = [
  "data transakcji",
  "data ksiegowania",
  "dane kontrahenta",
  "tytul",
  "nr transakcji",
  "kwota transakcji waluta rachunku",
] as const;

function isIngFooterRow(row: readonly string[]): boolean {
  const first = normalizeHeaderCell(row[0] ?? "");
  return (
    first.startsWith("dokument ma charakter informacyjny") ||
    first.startsWith("wygenerowano") ||
    first.startsWith("saldo")
  );
}

export const ingParser: PolishBankParser = createBankParser({
  id: "pl-ing",
  version: "1.0.0",
  bankName: "ING Bank Śląski",
  exportVersion: "ing-mojeing-csv-v1",
  variants: [
    {
      variantId: "ing-mojeing-csv-v1",
      label: "ING Bank Śląski Moje ING CSV",
      exportVersion: "ing-mojeing-csv-v1",
      verifiedOnRealSample: false,
    },
  ],
  matches(grid) {
    return findHeaderRow(grid, ING_REQUIRED) !== null;
  },
  parseDetailed(grid) {
    const header = findHeaderRow(grid, ING_REQUIRED);
    if (!header) {
      throw new ValidationError("Grid does not match ING CSV headers", {
        code: "BANK_HEADER_MISMATCH",
      });
    }

    const colMap = header.columnByName;
    const txDateIdx = colMap.get("data transakcji")!;
    const bookDateIdx = colMap.get("data ksiegowania")!;
    const payeeIdx = colMap.get("dane kontrahenta")!;
    const titleIdx = colMap.get("tytul")!;
    const sourceIdIdx = colMap.get("nr transakcji")!;
    const amountIdx = colMap.get("kwota transakcji waluta rachunku")!;

    // ING CSV exports multiple "Waluta" columns — pick the one immediately after amountIdx
    let currencyIdx = -1;
    for (let c = amountIdx + 1; c < header.normalizedCells.length; c += 1) {
      if (header.normalizedCells[c] === "waluta") {
        currencyIdx = c;
        break;
      }
    }
    if (currencyIdx === -1) {
      currencyIdx = colMap.get("waluta") ?? -1;
    }

    const entries: PreviewParsedEntry[] = [];
    let skippedRowCount = 0;
    let logicalIndex = 0;

    for (let r = header.headerRowIndex + 1; r < grid.length; r += 1) {
      const row = grid[r]!;
      if (isRowEmpty(row) || isIngFooterRow(row)) {
        skippedRowCount += 1;
        continue;
      }

      const rawBooked = (row[bookDateIdx] ?? "").trim();
      const rawAmount = (row[amountIdx] ?? "").trim();
      const rawSourceId = cleanSourceId(row[sourceIdIdx]);

      // Skip unbooked pending card holds (empty booking date & empty booked transaction amount)
      if (rawBooked.length === 0 && rawAmount.length === 0 && rawSourceId === null) {
        skippedRowCount += 1;
        continue;
      }

      const rowIndex = logicalIndex++;
      try {
        const booked = parseBankDate(
          rawBooked.length > 0 ? rawBooked : (row[txDateIdx] ?? ""),
          "auto",
        );
        const rawTxDate = (row[txDateIdx] ?? "").trim();
        const occurred =
          rawTxDate.length > 0 ? parseBankDate(rawTxDate, "auto") : null;
        const currency = resolveCurrency(
          currencyIdx >= 0 ? row[currencyIdx] : undefined,
        );
        const amountMinor = parseLocalizedAmountMinor(rawAmount, currency, "auto");

        entries.push({
          kind: "row",
          rowIndex,
          gridRowIndex: r,
          row: {
            sourceId: rawSourceId,
            booked,
            occurred,
            amount: { minor: amountMinor, currency },
            payee: cleanText(row[payeeIdx], MAX_PAYEE_LENGTH),
            title: cleanText(row[titleIdx], MAX_TITLE_LENGTH),
          },
        });
      } catch (err) {
        const parseErr =
          err instanceof RowParseError
            ? err
            : new RowParseError(
                "ROW_PARSE_ERROR",
                err instanceof Error ? err.message : "Failed to parse ING row",
              );
        entries.push({
          kind: "error",
          rowIndex,
          gridRowIndex: r,
          errorCode: parseErr.code,
          message: parseErr.message,
          rawRow: [...row],
        });
      }
    }

    return finalizeParseResult({
      parserId: "pl-ing",
      parserVersion: "1.0.0",
      bankName: "ING Bank Śląski",
      exportVersion: "ing-mojeing-csv-v1",
      verifiedOnRealSample: false,
      headerRowIndex: header.headerRowIndex,
      entries,
      skippedRowCount,
    });
  },
});

// ---------------------------------------------------------------------------
// 4. Santander Bank Polska (pl-santander)
// ---------------------------------------------------------------------------

const SANTANDER_REQUIRED = [
  "data ksiegowania",
  "data operacji",
  "tytul transakcji",
  "nadawca odbiorca",
  "rachunek kontrahenta",
  "kwota",
  "waluta",
] as const;

export const santanderParser: PolishBankParser = createBankParser({
  id: "pl-santander",
  version: "1.0.0",
  bankName: "Santander Bank Polska",
  exportVersion: "santander-pl-csv-v1",
  variants: [
    {
      variantId: "santander-pl-csv-v1",
      label: "Santander Bank Polska CSV",
      exportVersion: "santander-pl-csv-v1",
      verifiedOnRealSample: false,
    },
  ],
  matches(grid) {
    return findHeaderRow(grid, SANTANDER_REQUIRED) !== null;
  },
  parseDetailed(grid) {
    const header = findHeaderRow(grid, SANTANDER_REQUIRED);
    if (!header) {
      throw new ValidationError("Grid does not match Santander CSV headers", {
        code: "BANK_HEADER_MISMATCH",
      });
    }

    const colMap = header.columnByName;
    const bookDateIdx = colMap.get("data ksiegowania")!;
    const opDateIdx = colMap.get("data operacji")!;
    const titleIdx = colMap.get("tytul transakcji")!;
    const payeeIdx = colMap.get("nadawca odbiorca")!;
    const amountIdx = colMap.get("kwota")!;
    const currencyIdx = colMap.get("waluta")!;
    const refIdx = colMap.get("numer referencyjny");

    const entries: PreviewParsedEntry[] = [];
    let skippedRowCount = 0;
    let logicalIndex = 0;

    for (let r = header.headerRowIndex + 1; r < grid.length; r += 1) {
      const row = grid[r]!;
      if (isRowEmpty(row)) {
        skippedRowCount += 1;
        continue;
      }

      const rowIndex = logicalIndex++;
      try {
        const booked = parseBankDate(row[bookDateIdx] ?? "", "auto");
        const rawOp = (row[opDateIdx] ?? "").trim();
        const occurred = rawOp.length > 0 ? parseBankDate(rawOp, "auto") : null;
        const currency = resolveCurrency(row[currencyIdx]);
        const amountMinor = parseLocalizedAmountMinor(
          row[amountIdx] ?? "",
          currency,
          "auto",
        );

        entries.push({
          kind: "row",
          rowIndex,
          gridRowIndex: r,
          row: {
            sourceId: refIdx !== undefined ? cleanSourceId(row[refIdx]) : null,
            booked,
            occurred,
            amount: { minor: amountMinor, currency },
            payee: cleanText(row[payeeIdx], MAX_PAYEE_LENGTH),
            title: cleanText(row[titleIdx], MAX_TITLE_LENGTH),
          },
        });
      } catch (err) {
        const parseErr =
          err instanceof RowParseError
            ? err
            : new RowParseError(
                "ROW_PARSE_ERROR",
                err instanceof Error
                  ? err.message
                  : "Failed to parse Santander row",
              );
        entries.push({
          kind: "error",
          rowIndex,
          gridRowIndex: r,
          errorCode: parseErr.code,
          message: parseErr.message,
          rawRow: [...row],
        });
      }
    }

    return finalizeParseResult({
      parserId: "pl-santander",
      parserVersion: "1.0.0",
      bankName: "Santander Bank Polska",
      exportVersion: "santander-pl-csv-v1",
      verifiedOnRealSample: false,
      headerRowIndex: header.headerRowIndex,
      entries,
      skippedRowCount,
    });
  },
});

// ---------------------------------------------------------------------------
// 5. Bank Pekao (pl-pekao)
// ---------------------------------------------------------------------------

const PEKAO_REQUIRED = [
  "data ksiegowania",
  "data waluty",
  "nadawca odbiorca",
  "rachunek zrodlowy",
  "rachunek docelowy",
  "tytul",
  "kwota operacji",
  "waluta",
  "numer referencyjny",
] as const;

export const pekaoParser: PolishBankParser = createBankParser({
  id: "pl-pekao",
  version: "1.0.0",
  bankName: "Bank Pekao",
  exportVersion: "pekao24-csv-v1",
  variants: [
    {
      variantId: "pekao24-csv-v1",
      label: "Bank Pekao Pekao24 CSV",
      exportVersion: "pekao24-csv-v1",
      verifiedOnRealSample: false,
    },
  ],
  matches(grid) {
    return findHeaderRow(grid, PEKAO_REQUIRED) !== null;
  },
  parseDetailed(grid) {
    const header = findHeaderRow(grid, PEKAO_REQUIRED);
    if (!header) {
      throw new ValidationError("Grid does not match Bank Pekao CSV headers", {
        code: "BANK_HEADER_MISMATCH",
      });
    }

    const colMap = header.columnByName;
    const bookDateIdx = colMap.get("data ksiegowania")!;
    const valDateIdx = colMap.get("data waluty")!;
    const payeeIdx = colMap.get("nadawca odbiorca")!;
    const titleIdx = colMap.get("tytul")!;
    const amountIdx = colMap.get("kwota operacji")!;
    const currencyIdx = colMap.get("waluta")!;
    const refIdx = colMap.get("numer referencyjny")!;

    const entries: PreviewParsedEntry[] = [];
    let skippedRowCount = 0;
    let logicalIndex = 0;

    for (let r = header.headerRowIndex + 1; r < grid.length; r += 1) {
      const row = grid[r]!;
      if (isRowEmpty(row)) {
        skippedRowCount += 1;
        continue;
      }

      const rowIndex = logicalIndex++;
      try {
        const booked = parseBankDate(row[bookDateIdx] ?? "", "auto");
        const rawVal = (row[valDateIdx] ?? "").trim();
        const occurred = rawVal.length > 0 ? parseBankDate(rawVal, "auto") : null;
        const currency = resolveCurrency(row[currencyIdx]);
        const amountMinor = parseLocalizedAmountMinor(
          row[amountIdx] ?? "",
          currency,
          "auto",
        );

        entries.push({
          kind: "row",
          rowIndex,
          gridRowIndex: r,
          row: {
            sourceId: cleanSourceId(row[refIdx]),
            booked,
            occurred,
            amount: { minor: amountMinor, currency },
            payee: cleanText(row[payeeIdx], MAX_PAYEE_LENGTH),
            title: cleanText(row[titleIdx], MAX_TITLE_LENGTH),
          },
        });
      } catch (err) {
        const parseErr =
          err instanceof RowParseError
            ? err
            : new RowParseError(
                "ROW_PARSE_ERROR",
                err instanceof Error ? err.message : "Failed to parse Pekao row",
              );
        entries.push({
          kind: "error",
          rowIndex,
          gridRowIndex: r,
          errorCode: parseErr.code,
          message: parseErr.message,
          rawRow: [...row],
        });
      }
    }

    return finalizeParseResult({
      parserId: "pl-pekao",
      parserVersion: "1.0.0",
      bankName: "Bank Pekao",
      exportVersion: "pekao24-csv-v1",
      verifiedOnRealSample: false,
      headerRowIndex: header.headerRowIndex,
      entries,
      skippedRowCount,
    });
  },
});

// ---------------------------------------------------------------------------
// 6. Alior Bank (pl-alior)
// ---------------------------------------------------------------------------

const ALIOR_REQUIRED = [
  "data transakcji",
  "data ksiegowania",
  "nazwa nadawcy",
  "nazwa odbiorcy",
  "szczegoly transakcji",
  "kwota operacji",
  "kwota w walucie rachunku",
  "waluta rachunku",
] as const;

export const aliorParser: PolishBankParser = createBankParser({
  id: "pl-alior",
  version: "1.0.0",
  bankName: "Alior Bank",
  exportVersion: "alior-online-csv-v1",
  variants: [
    {
      variantId: "alior-online-csv-v1",
      label: "Alior Bank Online CSV",
      exportVersion: "alior-online-csv-v1",
      verifiedOnRealSample: false,
    },
  ],
  matches(grid) {
    return findHeaderRow(grid, ALIOR_REQUIRED) !== null;
  },
  parseDetailed(grid) {
    const header = findHeaderRow(grid, ALIOR_REQUIRED);
    if (!header) {
      throw new ValidationError("Grid does not match Alior Bank CSV headers", {
        code: "BANK_HEADER_MISMATCH",
      });
    }

    const colMap = header.columnByName;
    const txDateIdx = colMap.get("data transakcji")!;
    const bookDateIdx = colMap.get("data ksiegowania")!;
    const senderIdx = colMap.get("nazwa nadawcy")!;
    const receiverIdx = colMap.get("nazwa odbiorcy")!;
    const detailsIdx = colMap.get("szczegoly transakcji")!;
    const opAmountIdx = colMap.get("kwota operacji")!;
    const opCurrencyIdx = colMap.get("waluta operacji");
    const accAmountIdx = colMap.get("kwota w walucie rachunku")!;
    const accCurrencyIdx = colMap.get("waluta rachunku")!;

    const entries: PreviewParsedEntry[] = [];
    let skippedRowCount = 0;
    let logicalIndex = 0;

    for (let r = header.headerRowIndex + 1; r < grid.length; r += 1) {
      const row = grid[r]!;
      if (isRowEmpty(row)) {
        skippedRowCount += 1;
        continue;
      }

      const rowIndex = logicalIndex++;
      try {
        const booked = parseBankDate(row[bookDateIdx] ?? "", "auto");
        const rawTx = (row[txDateIdx] ?? "").trim();
        const occurred = rawTx.length > 0 ? parseBankDate(rawTx, "auto") : null;

        const hasAccountAmount = (row[accAmountIdx] ?? "").trim().length > 0;
        const rawAmount = hasAccountAmount
          ? row[accAmountIdx]!
          : row[opAmountIdx] ?? "";
        const rawCurrency = hasAccountAmount
          ? row[accCurrencyIdx]
          : opCurrencyIdx !== undefined
            ? row[opCurrencyIdx]
            : row[accCurrencyIdx];

        const currency = resolveCurrency(rawCurrency);
        const amountMinor = parseLocalizedAmountMinor(rawAmount, currency, "auto");

        const sender = cleanText(row[senderIdx], MAX_PAYEE_LENGTH);
        const receiver = cleanText(row[receiverIdx], MAX_PAYEE_LENGTH);
        const payee =
          amountMinor < 0n ? receiver || sender : sender || receiver;

        entries.push({
          kind: "row",
          rowIndex,
          gridRowIndex: r,
          row: {
            sourceId: null,
            booked,
            occurred,
            amount: { minor: amountMinor, currency },
            payee,
            title: cleanText(row[detailsIdx], MAX_TITLE_LENGTH),
          },
        });
      } catch (err) {
        const parseErr =
          err instanceof RowParseError
            ? err
            : new RowParseError(
                "ROW_PARSE_ERROR",
                err instanceof Error ? err.message : "Failed to parse Alior row",
              );
        entries.push({
          kind: "error",
          rowIndex,
          gridRowIndex: r,
          errorCode: parseErr.code,
          message: parseErr.message,
          rawRow: [...row],
        });
      }
    }

    return finalizeParseResult({
      parserId: "pl-alior",
      parserVersion: "1.0.0",
      bankName: "Alior Bank",
      exportVersion: "alior-online-csv-v1",
      verifiedOnRealSample: false,
      headerRowIndex: header.headerRowIndex,
      entries,
      skippedRowCount,
    });
  },
});

// ---------------------------------------------------------------------------
// 7. Bank Millennium (pl-millennium) — Separate Debit / Credit columns
// ---------------------------------------------------------------------------

const MILLENNIUM_REQUIRED = [
  "numer rachunku",
  "data transakcji",
  "data rozliczenia",
  "odbiorca zleceniodawca",
  "obciazenia",
  "uznania",
  "waluta",
] as const;

export const millenniumParser: PolishBankParser = createBankParser({
  id: "pl-millennium",
  version: "1.0.0",
  bankName: "Bank Millennium",
  exportVersion: "millennium-csv-v1",
  variants: [
    {
      variantId: "millennium-csv-v1",
      label: "Bank Millennium CSV (Obciążenia / Uznania)",
      exportVersion: "millennium-csv-v1",
      verifiedOnRealSample: false,
    },
  ],
  matches(grid) {
    return findHeaderRow(grid, MILLENNIUM_REQUIRED) !== null;
  },
  parseDetailed(grid) {
    const header = findHeaderRow(grid, MILLENNIUM_REQUIRED);
    if (!header) {
      throw new ValidationError(
        "Grid does not match Bank Millennium CSV headers",
        { code: "BANK_HEADER_MISMATCH" },
      );
    }

    const colMap = header.columnByName;
    const txDateIdx = colMap.get("data transakcji")!;
    const settleDateIdx = colMap.get("data rozliczenia")!;
    const typeIdx = colMap.get("rodzaj transakcji");
    const payeeIdx = colMap.get("odbiorca zleceniodawca")!;
    const descIdx = colMap.get("opis");
    const debitIdx = colMap.get("obciazenia")!;
    const creditIdx = colMap.get("uznania")!;
    const currencyIdx = colMap.get("waluta")!;

    const entries: PreviewParsedEntry[] = [];
    let skippedRowCount = 0;
    let logicalIndex = 0;

    for (let r = header.headerRowIndex + 1; r < grid.length; r += 1) {
      const row = grid[r]!;
      if (isRowEmpty(row)) {
        skippedRowCount += 1;
        continue;
      }

      const rowIndex = logicalIndex++;
      try {
        const rawSettle = (row[settleDateIdx] ?? "").trim();
        const rawTx = (row[txDateIdx] ?? "").trim();
        const booked = parseBankDate(
          rawSettle.length > 0 ? rawSettle : rawTx,
          "auto",
        );
        const occurred = rawTx.length > 0 ? parseBankDate(rawTx, "auto") : null;
        const currency = resolveCurrency(row[currencyIdx]);

        const rawDebit = (row[debitIdx] ?? "").trim();
        const rawCredit = (row[creditIdx] ?? "").trim();
        const amountMinor = resolveDebitCreditAmount(
          rawDebit,
          rawCredit,
          currency,
          "auto",
        );

        const desc =
          descIdx !== undefined ? cleanText(row[descIdx], MAX_TITLE_LENGTH) : "";
        const typeText =
          typeIdx !== undefined ? cleanText(row[typeIdx], MAX_TITLE_LENGTH) : "";

        entries.push({
          kind: "row",
          rowIndex,
          gridRowIndex: r,
          row: {
            sourceId: null,
            booked,
            occurred,
            amount: { minor: amountMinor, currency },
            payee: cleanText(row[payeeIdx], MAX_PAYEE_LENGTH),
            title: desc || typeText,
          },
        });
      } catch (err) {
        const parseErr =
          err instanceof RowParseError
            ? err
            : new RowParseError(
                "ROW_PARSE_ERROR",
                err instanceof Error
                  ? err.message
                  : "Failed to parse Millennium row",
              );
        entries.push({
          kind: "error",
          rowIndex,
          gridRowIndex: r,
          errorCode: parseErr.code,
          message: parseErr.message,
          rawRow: [...row],
        });
      }
    }

    return finalizeParseResult({
      parserId: "pl-millennium",
      parserVersion: "1.0.0",
      bankName: "Bank Millennium",
      exportVersion: "millennium-csv-v1",
      verifiedOnRealSample: false,
      headerRowIndex: header.headerRowIndex,
      entries,
      skippedRowCount,
    });
  },
});

// ---------------------------------------------------------------------------
// 8. Revolut (pl-revolut) — English & Polish headers, State filter, Fee math
// ---------------------------------------------------------------------------

const REVOLUT_EN_REQUIRED = [
  "type",
  "product",
  "started date",
  "completed date",
  "description",
  "amount",
  "fee",
  "currency",
  "state",
  "balance",
] as const;

const REVOLUT_PL_REQUIRED = [
  "rodzaj",
  "produkt",
  "data rozpoczecia",
  "data zakonczenia",
  "opis",
  "kwota",
  "oplata",
  "waluta",
  "stan",
  "saldo",
] as const;

const REVOLUT_COMPLETED_STATES = new Set(["completed", "zakonczono"]);
const REVOLUT_SKIPPABLE_STATES = new Set([
  "pending",
  "reverted",
  "failed",
  "declined",
  "cancelled",
  "canceled",
  "oczekujaca",
  "oczekujace",
  "cofnieto",
  "odrzucono",
  "anulowano",
  "nieudana",
]);

export const revolutParser: PolishBankParser = createBankParser({
  id: "pl-revolut",
  version: "1.0.0",
  bankName: "Revolut",
  exportVersion: "revolut-csv-en-v1",
  variants: [
    {
      variantId: "revolut-csv-en-v1",
      label: "Revolut CSV (English headers)",
      exportVersion: "revolut-csv-en-v1",
      verifiedOnRealSample: false,
    },
    {
      variantId: "revolut-csv-pl-v1",
      label: "Revolut CSV (Polish headers)",
      exportVersion: "revolut-csv-pl-v1",
      verifiedOnRealSample: false,
    },
  ],
  matches(grid) {
    return (
      findHeaderRow(grid, REVOLUT_EN_REQUIRED) !== null ||
      findHeaderRow(grid, REVOLUT_PL_REQUIRED) !== null
    );
  },
  parseDetailed(grid) {
    const enHeader = findHeaderRow(grid, REVOLUT_EN_REQUIRED);
    const plHeader =
      enHeader === null ? findHeaderRow(grid, REVOLUT_PL_REQUIRED) : null;
    const header = enHeader ?? plHeader;
    if (!header) {
      throw new ValidationError("Grid does not match Revolut CSV headers", {
        code: "BANK_HEADER_MISMATCH",
      });
    }

    const isPl = enHeader === null;
    const colMap = header.columnByName;

    const typeIdx = colMap.get(isPl ? "rodzaj" : "type")!;
    const startedIdx = colMap.get(isPl ? "data rozpoczecia" : "started date")!;
    const completedIdx = colMap.get(
      isPl ? "data zakonczenia" : "completed date",
    )!;
    const descIdx = colMap.get(isPl ? "opis" : "description")!;
    const amountIdx = colMap.get(isPl ? "kwota" : "amount")!;
    const feeIdx = colMap.get(isPl ? "oplata" : "fee")!;
    const currencyIdx = colMap.get(isPl ? "waluta" : "currency")!;
    const stateIdx = colMap.get(isPl ? "stan" : "state")!;

    const entries: PreviewParsedEntry[] = [];
    let skippedRowCount = 0;
    let logicalIndex = 0;

    for (let r = header.headerRowIndex + 1; r < grid.length; r += 1) {
      const row = grid[r]!;
      if (isRowEmpty(row)) {
        skippedRowCount += 1;
        continue;
      }

      const normalizedState = normalizeToken(row[stateIdx] ?? "");
      if (REVOLUT_SKIPPABLE_STATES.has(normalizedState)) {
        skippedRowCount += 1;
        continue;
      }

      const rowIndex = logicalIndex++;
      try {
        if (!REVOLUT_COMPLETED_STATES.has(normalizedState)) {
          throw new RowParseError(
            "UNSUPPORTED_ROW_STATE",
            `Unrecognized Revolut transaction state "${row[stateIdx] ?? ""}"`,
          );
        }

        const booked = parseBankDate(row[completedIdx] ?? "", "auto");
        const rawStarted = (row[startedIdx] ?? "").trim();
        const occurred =
          rawStarted.length > 0 ? parseBankDate(rawStarted, "auto") : null;
        const currency = resolveCurrency(row[currencyIdx]);

        const baseAmount = parseLocalizedAmountMinor(
          row[amountIdx] ?? "",
          currency,
          "auto",
        );
        const rawFee = (row[feeIdx] ?? "").trim();
        const feeMinor =
          rawFee.length > 0
            ? parseLocalizedAmountMinor(rawFee, currency, "auto")
            : 0n;
        const absFee = feeMinor < 0n ? -feeMinor : feeMinor;
        // Revolut balance equation: Balance_after = Balance_before + Amount - abs(Fee)
        const netMinor = assertPgBigInt(
          baseAmount - absFee,
          "Revolut net amount minus fee",
        );

        entries.push({
          kind: "row",
          rowIndex,
          gridRowIndex: r,
          row: {
            sourceId: null,
            booked,
            occurred,
            amount: { minor: netMinor, currency },
            payee: cleanText(row[descIdx], MAX_PAYEE_LENGTH),
            title: cleanText(row[typeIdx], MAX_TITLE_LENGTH),
          },
        });
      } catch (err) {
        const parseErr =
          err instanceof RowParseError
            ? err
            : new RowParseError(
                "ROW_PARSE_ERROR",
                err instanceof Error ? err.message : "Failed to parse Revolut row",
              );
        entries.push({
          kind: "error",
          rowIndex,
          gridRowIndex: r,
          errorCode: parseErr.code,
          message: parseErr.message,
          rawRow: [...row],
        });
      }
    }

    return finalizeParseResult({
      parserId: "pl-revolut",
      parserVersion: "1.0.0",
      bankName: "Revolut",
      exportVersion: isPl ? "revolut-csv-pl-v1" : "revolut-csv-en-v1",
      verifiedOnRealSample: false,
      headerRowIndex: header.headerRowIndex,
      entries,
      skippedRowCount,
    });
  },
});

export const PL_BANK_PARSERS: readonly PolishBankParser[] = Object.freeze([
  mbankParser,
  pkoBpParser,
  ingParser,
  santanderParser,
  pekaoParser,
  aliorParser,
  millenniumParser,
  revolutParser,
]);

function resolveDebitCreditAmount(
  rawDebit: string,
  rawCredit: string,
  currency: SupportedCurrency,
  decimalSeparator: DecimalSeparator,
): bigint {
  const debitTrimmed = rawDebit.trim();
  const creditTrimmed = rawCredit.trim();

  if (debitTrimmed.length === 0 && creditTrimmed.length === 0) {
    throw new RowParseError(
      "MISSING_AMOUNT",
      "Both debit and credit cells are empty",
    );
  }

  const parsedDebit =
    debitTrimmed.length > 0
      ? parseLocalizedAmountMinor(debitTrimmed, currency, decimalSeparator)
      : 0n;
  const parsedCredit =
    creditTrimmed.length > 0
      ? parseLocalizedAmountMinor(creditTrimmed, currency, decimalSeparator)
      : 0n;

  if (parsedDebit !== 0n && parsedCredit !== 0n) {
    throw new RowParseError(
      "CONFLICTING_DEBIT_CREDIT",
      "Row has both non-zero debit and non-zero credit amounts",
    );
  }

  if (parsedDebit !== 0n) {
    const absDebit = parsedDebit < 0n ? -parsedDebit : parsedDebit;
    return assertPgBigInt(-absDebit, "debit minor");
  }
  if (parsedCredit !== 0n) {
    const absCredit = parsedCredit < 0n ? -parsedCredit : parsedCredit;
    return assertPgBigInt(absCredit, "credit minor");
  }
  return 0n;
}

/**
 * Detects a Polish bank CSV parser strictly from table header structure.
 * NEVER accepts or inspects filenames. Returns `null` if zero or multiple
 * parsers match so callers fall back to the Custom Column Mapper.
 */
export function detectBankParser(
  grid: Grid,
  parsers: readonly BankParser[] = PL_BANK_PARSERS,
): PolishBankParser | null {
  if (!Array.isArray(grid) || grid.length === 0) {
    return null;
  }
  const matches: PolishBankParser[] = [];
  for (const candidate of parsers) {
    const maybePl = candidate as Partial<PolishBankParser>;
    if (typeof maybePl.matches === "function" && maybePl.matches(grid)) {
      matches.push(candidate as PolishBankParser);
    }
  }
  return matches.length === 1 ? matches[0]! : null;
}

function validateColumnIndex(
  value: number | null | undefined,
  field: string,
  required: boolean,
): number | null {
  if (value === undefined || value === null) {
    if (required) {
      throw new ValidationError(
        `Mapping column "${field}" is required`,
        { code: "INVALID_MAPPING_CONFIG" },
      );
    }
    return null;
  }
  if (!Number.isInteger(value) || value < 0 || value > 99) {
    throw new ValidationError(
      `Mapping column "${field}" must be an integer between 0 and 99`,
      { code: "INVALID_MAPPING_CONFIG" },
    );
  }
  return value;
}

export function validateMappingConfig(config: MappingConfig): MappingConfig {
  if (!config || typeof config !== "object") {
    throw new ValidationError("MappingConfig must be an object", {
      code: "INVALID_MAPPING_CONFIG",
    });
  }
  if (
    !Number.isInteger(config.headerRowIndex) ||
    config.headerRowIndex < -1 ||
    config.headerRowIndex > 500
  ) {
    throw new ValidationError(
      "MappingConfig.headerRowIndex must be an integer between -1 and 500",
      { code: "INVALID_MAPPING_CONFIG" },
    );
  }
  if (
    config.firstDataRowIndex !== undefined &&
    (!Number.isInteger(config.firstDataRowIndex) ||
      config.firstDataRowIndex < 0 ||
      config.firstDataRowIndex > 501 ||
      config.firstDataRowIndex <= config.headerRowIndex)
  ) {
    throw new ValidationError(
      "MappingConfig.firstDataRowIndex must be an integer greater than headerRowIndex",
      { code: "INVALID_MAPPING_CONFIG" },
    );
  }
  if (!AMOUNT_MODES.includes(config.amountMode)) {
    throw new ValidationError(`Invalid amountMode "${String(config.amountMode)}"`, {
      code: "INVALID_MAPPING_CONFIG",
    });
  }
  if (!DECIMAL_SEPARATORS.includes(config.decimalSeparator)) {
    throw new ValidationError(
      `Invalid decimalSeparator "${String(config.decimalSeparator)}"`,
      { code: "INVALID_MAPPING_CONFIG" },
    );
  }
  if (!SUPPORTED_DATE_FORMATS.includes(config.dateFormat)) {
    throw new ValidationError(`Invalid dateFormat "${String(config.dateFormat)}"`, {
      code: "INVALID_MAPPING_CONFIG",
    });
  }
  if (
    config.signConvention !== undefined &&
    !SIGN_CONVENTIONS.includes(config.signConvention)
  ) {
    throw new ValidationError(
      `Invalid signConvention "${String(config.signConvention)}"`,
      { code: "INVALID_MAPPING_CONFIG" },
    );
  }
  if (config.defaultCurrency !== undefined && config.defaultCurrency !== "") {
    normalizeCurrency(config.defaultCurrency);
  }

  const cols = config.columns;
  if (!cols || typeof cols !== "object") {
    throw new ValidationError("MappingConfig.columns is required", {
      code: "INVALID_MAPPING_CONFIG",
    });
  }

  validateColumnIndex(cols.booked, "booked", true);
  validateColumnIndex(cols.occurred, "occurred", false);
  validateColumnIndex(cols.payee, "payee", false);
  validateColumnIndex(cols.title, "title", false);
  validateColumnIndex(cols.sourceId, "sourceId", false);
  const currencyIdx = validateColumnIndex(cols.currency, "currency", false);
  if (
    currencyIdx === null &&
    (!config.defaultCurrency || config.defaultCurrency.trim().length === 0)
  ) {
    throw new ValidationError(
      "Either columns.currency or defaultCurrency must be configured",
      { code: "INVALID_MAPPING_CONFIG" },
    );
  }

  if (config.amountMode === "signed") {
    validateColumnIndex(cols.amount, "amount", true);
  } else if (config.amountMode === "debit_credit") {
    validateColumnIndex(cols.debit, "debit", true);
    validateColumnIndex(cols.credit, "credit", true);
  } else if (config.amountMode === "dc_indicator") {
    validateColumnIndex(cols.amount, "amount", true);
    validateColumnIndex(cols.dcIndicator, "dcIndicator", true);
  }

  return config;
}

interface DcTokenMatcher {
  readonly rawTrimmedLower: ReadonlySet<string>;
  readonly normalizedAlnum: ReadonlySet<string>;
}

function buildDcTokenMatcher(tokens: readonly string[]): DcTokenMatcher {
  const rawTrimmedLower = new Set<string>();
  const normalizedAlnum = new Set<string>();
  for (const token of tokens) {
    const raw = token.trim().toLowerCase();
    if (raw.length === 0) continue;
    rawTrimmedLower.add(raw);
    const norm = normalizeToken(token);
    if (norm.length > 0) {
      normalizedAlnum.add(norm);
    }
  }
  return { rawTrimmedLower, normalizedAlnum };
}

function matchesDcToken(rawCell: string, matcher: DcTokenMatcher): boolean {
  const raw = rawCell.trim().toLowerCase();
  if (raw.length === 0) return false;
  if (matcher.rawTrimmedLower.has(raw)) return true;
  const norm = normalizeToken(rawCell);
  return norm.length > 0 && matcher.normalizedAlnum.has(norm);
}

/**
 * Builds a deterministic, zero-float `BankParser` from a user-defined or saved
 * `MappingConfig` template (separator, columns, debit/credit sign mode, dates, currency).
 */
export function createCustomMappingParser(
  config: MappingConfig,
  options?: { readonly id?: string; readonly label?: string },
): DetailedBankParser {
  const validated = validateMappingConfig(config);
  const parserId = options?.id ?? "custom-mapping";
  const label = options?.label ?? "Custom Column Mapping";

  const debitMatcher = buildDcTokenMatcher(
    validated.debitTokens && validated.debitTokens.length > 0
      ? validated.debitTokens
      : [...DEFAULT_DEBIT_TOKENS],
  );
  const creditMatcher = buildDcTokenMatcher(
    validated.creditTokens && validated.creditTokens.length > 0
      ? validated.creditTokens
      : [...DEFAULT_CREDIT_TOKENS],
  );

  const parseDetailed = (grid: Grid): PreviewParseResult => {
    const startRow =
      validated.firstDataRowIndex ?? Math.max(0, validated.headerRowIndex + 1);
    const cols = validated.columns;
    const entries: PreviewParsedEntry[] = [];
    let skippedRowCount = 0;
    let logicalIndex = 0;

    for (let r = startRow; r < grid.length; r += 1) {
      const row = grid[r]!;
      if (isRowEmpty(row)) {
        skippedRowCount += 1;
        continue;
      }

      const rowIndex = logicalIndex++;
      try {
        const booked = parseBankDate(
          row[cols.booked] ?? "",
          validated.dateFormat,
        );
        const rawOccurred =
          cols.occurred !== undefined && cols.occurred !== null
            ? (row[cols.occurred] ?? "").trim()
            : "";
        const occurred =
          rawOccurred.length > 0
            ? parseBankDate(rawOccurred, validated.dateFormat)
            : null;

        let amountMinor: bigint;
        let currency: SupportedCurrency;

        if (validated.amountMode === "debit_credit") {
          const rawDebitCell = row[cols.debit!] ?? "";
          const rawCreditCell = row[cols.credit!] ?? "";
          const debitSplit = extractCurrencyAndAmountText(rawDebitCell);
          const creditSplit = extractCurrencyAndAmountText(rawCreditCell);
          const rawCurrency =
            cols.currency !== undefined && cols.currency !== null
              ? row[cols.currency]
              : debitSplit.embeddedCurrency ?? creditSplit.embeddedCurrency;
          currency = resolveCurrency(rawCurrency, validated.defaultCurrency);
          amountMinor = resolveDebitCreditAmount(
            debitSplit.amountText,
            creditSplit.amountText,
            currency,
            validated.decimalSeparator,
          );
        } else if (validated.amountMode === "dc_indicator") {
          const { amountText, embeddedCurrency } = extractCurrencyAndAmountText(
            row[cols.amount!] ?? "",
          );
          const rawCurrency =
            cols.currency !== undefined && cols.currency !== null
              ? row[cols.currency]
              : embeddedCurrency;
          currency = resolveCurrency(rawCurrency, validated.defaultCurrency);
          const parsedMag = parseLocalizedAmountMinor(
            amountText,
            currency,
            validated.decimalSeparator,
          );
          const absMag = parsedMag < 0n ? -parsedMag : parsedMag;
          const dcRaw = row[cols.dcIndicator!] ?? "";
          if (matchesDcToken(dcRaw, debitMatcher)) {
            amountMinor = absMag === 0n ? 0n : assertPgBigInt(-absMag, "dc debit");
          } else if (matchesDcToken(dcRaw, creditMatcher)) {
            amountMinor = assertPgBigInt(absMag, "dc credit");
          } else {
            throw new RowParseError(
              "INVALID_DC_INDICATOR",
              `Unrecognized debit/credit indicator "${dcRaw}"`,
            );
          }
        } else {
          // "signed"
          const { amountText, embeddedCurrency } = extractCurrencyAndAmountText(
            row[cols.amount!] ?? "",
          );
          const rawCurrency =
            cols.currency !== undefined && cols.currency !== null
              ? row[cols.currency]
              : embeddedCurrency;
          currency = resolveCurrency(rawCurrency, validated.defaultCurrency);
          let signed = parseLocalizedAmountMinor(
            amountText,
            currency,
            validated.decimalSeparator,
          );
          if (validated.signConvention === "inverted" && signed !== 0n) {
            signed = assertPgBigInt(-signed, "inverted signed amount");
          }
          amountMinor = signed;
        }

        const payee =
          cols.payee !== undefined && cols.payee !== null
            ? cleanText(row[cols.payee], MAX_PAYEE_LENGTH)
            : "";
        const title =
          cols.title !== undefined && cols.title !== null
            ? cleanText(row[cols.title], MAX_TITLE_LENGTH)
            : "";
        const sourceId =
          cols.sourceId !== undefined && cols.sourceId !== null
            ? cleanSourceId(row[cols.sourceId])
            : null;

        entries.push({
          kind: "row",
          rowIndex,
          gridRowIndex: r,
          row: {
            sourceId,
            booked,
            occurred,
            amount: { minor: amountMinor, currency },
            payee,
            title,
          },
        });
      } catch (err) {
        const parseErr =
          err instanceof RowParseError
            ? err
            : new RowParseError(
                "ROW_PARSE_ERROR",
                err instanceof Error
                  ? err.message
                  : "Failed to parse mapped row",
              );
        entries.push({
          kind: "error",
          rowIndex,
          gridRowIndex: r,
          errorCode: parseErr.code,
          message: parseErr.message,
          rawRow: [...row],
        });
      }
    }

    return finalizeParseResult({
      parserId,
      parserVersion: "1.0.0",
      bankName: label,
      exportVersion: "custom-mapping-v1",
      verifiedOnRealSample: false,
      headerRowIndex: validated.headerRowIndex,
      entries,
      skippedRowCount,
    });
  };

  return {
    id: parserId,
    version: "1.0.0",
    bankName: label,
    exportVersion: "custom-mapping-v1",
    verifiedOnRealSample: false,
    parseDetailed,
    parse(grid: Grid): BankRow[] {
      return assertStrictParseResult(parseDetailed(grid));
    },
  };
}

/**
 * Canonical M1-16 parser preview entrypoint:
 * `preview(grid: Grid, parser: BankParser): BankRow[]`
 */
export function preview(grid: Grid, parser: BankParser): BankRow[] {
  if (!Array.isArray(grid)) {
    throw new ValidationError("Grid must be a 2D array of strings", {
      code: "INVALID_GRID",
    });
  }
  if (!parser || typeof parser.parse !== "function") {
    throw new ValidationError("A valid BankParser with parse(grid) is required", {
      code: "INVALID_BANK_PARSER",
    });
  }
  return parser.parse(grid);
}

function isBankParser(value: BankParser | MappingConfig): value is BankParser {
  return typeof (value as Partial<BankParser>).parse === "function";
}

/**
 * Extended preview returning parsed `BankRow[]`, ordered `entries`, per-row
 * parse errors, header row index, and exact `bigint` currency totals.
 */
export function previewDetailed(
  grid: Grid,
  parserOrMapping: BankParser | MappingConfig,
): PreviewParseResult {
  if (!Array.isArray(grid)) {
    throw new ValidationError("Grid must be a 2D array of strings", {
      code: "INVALID_GRID",
    });
  }
  if (!isBankParser(parserOrMapping)) {
    return createCustomMappingParser(parserOrMapping).parseDetailed(grid);
  }
  const maybeDetailed = parserOrMapping as Partial<DetailedBankParser>;
  if (typeof maybeDetailed.parseDetailed === "function") {
    return maybeDetailed.parseDetailed(grid);
  }
  const rows = parserOrMapping.parse(grid);
  const entries: PreviewParsedEntry[] = rows.map((row, idx) => ({
    kind: "row",
    rowIndex: idx,
    gridRowIndex: idx + 1,
    row,
  }));
  return finalizeParseResult({
    parserId: parserOrMapping.id,
    parserVersion: parserOrMapping.version,
    bankName: maybeDetailed.bankName ?? null,
    exportVersion: maybeDetailed.exportVersion ?? null,
    verifiedOnRealSample: Boolean(maybeDetailed.verifiedOnRealSample),
    headerRowIndex: 0,
    entries,
    skippedRowCount: 0,
  });
}
