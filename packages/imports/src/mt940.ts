import {
  assertPgBigInt,
  type BankRow,
  type Currency,
  type Day,
  minor,
  type Money,
  MoneyOverflowError,
  normalizeCurrency,
  ValidationError,
} from "@tresorium/core";
import {
  assertImportSize,
  ImportLimitError,
  ImportValidationError,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ROWS,
} from "./limits.js";

const MAX_FIELD86_LINES = 64;
const MAX_FIELD86_CHARS = 16 * 1024;
const MAX_MT940_PAGES = 10_000;

const RECOGNIZED_MT940_TAGS = new Set<string>([
  "13D",
  "20",
  "21",
  "25",
  "25P",
  "28",
  "28C",
  "60F",
  "60M",
  "61",
  "62F",
  "62M",
  "64",
  "65",
  "86",
  "NS",
]);

const MT940_TAG_LINE_RE = /^:([0-9]{2}[A-Z]?):(.*)$/;
const TRUNCATED_TAG_RE =
  /^:(?:13D|20|21|25P?|28C?|60[FM]|61|62[FM]|64|65|86)(?:\s|$)/;
const SWIFT_HEADER_OR_TRAILER_RE =
  /^(?:\{[1-5]:[^\n]*\})*(?:\{4:)?$|^-\}?(?:\{5:[^\n]*\})?$/;
const BALANCE_FIELD_RE = /^([CD])(\d{6})([A-Z]{3})(\d+(?:,\d*)?)$/;
const LINE61_RE =
  /^(\d{6})(\d{4})?(RC|RD|C|D)([A-Z])?(\d+(?:,\d*)?)([NFS][A-Z0-9]{3})(.+)$/;
const STRUCTURED_86_PREFIX_RE = /^(?:[A-Z0-9]{3})?([~?<^@])(\d{2})/;

export interface Mt940Balance {
  readonly money: Money;
  readonly date: Day;
  readonly isIntermediate: boolean;
}

export interface Mt940StatementResult {
  readonly rows: BankRow[];
  readonly accountIban?: string;
  readonly currency: Currency;
  readonly openingBalance: Mt940Balance;
  readonly closingBalance: Mt940Balance;
  readonly pages: number;
}

interface RawMt940Field {
  readonly tag: string;
  readonly lines: string[];
}

interface ParsedMt940Page {
  readonly accountIban: string;
  readonly currency: Currency;
  readonly openingBalance: Mt940Balance;
  readonly closingBalance: Mt940Balance;
  readonly rows: BankRow[];
}

function decodeMt940Bytes(
  bytes: Uint8Array,
  maxBytes: number = MAX_IMPORT_BYTES,
): string {
  assertImportSize(bytes, maxBytes);

  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] === 0x00) {
      throw new ImportValidationError(
        "Binary NUL bytes are forbidden in MT940 statements",
        { code: "IMPORT_BINARY_CONTENT_FORBIDDEN" },
      );
    }
  }

  const hasUtf8Bom =
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf;

  if (hasUtf8Bom) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(3));
    } catch {
      throw new ImportValidationError(
        "MT940 file starts with UTF-8 BOM but contains invalid UTF-8 bytes",
        { code: "IMPORT_INVALID_ENCODING" },
      );
    }
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("windows-1250", { fatal: true }).decode(bytes);
    } catch {
      try {
        return new TextDecoder("iso-8859-2", { fatal: true }).decode(bytes);
      } catch {
        throw new ImportValidationError(
          "MT940 statement could not be decoded as UTF-8, Windows-1250, or ISO-8859-2",
          { code: "IMPORT_INVALID_ENCODING" },
        );
      }
    }
  }
}

function expandSwiftYear(yy: number): number {
  return yy >= 80 ? 1900 + yy : 2000 + yy;
}

function parseSwiftDateYYMMDD(yymmdd: string, fieldName: string): Temporal.PlainDate {
  const yy = Number.parseInt(yymmdd.slice(0, 2), 10);
  const month = Number.parseInt(yymmdd.slice(2, 4), 10);
  const day = Number.parseInt(yymmdd.slice(4, 6), 10);
  const year = expandSwiftYear(yy);

  try {
    return Temporal.PlainDate.from({ year, month, day }, { overflow: "reject" });
  } catch (err) {
    throw new ImportValidationError(
      `Invalid calendar date "${yymmdd}" in MT940 field ${fieldName}`,
      {
        code: "MT940_INVALID_DATE",
        details: { field: fieldName, raw: yymmdd },
        cause: err,
      },
    );
  }
}

/**
 * Resolves an MT940 `:61:` entry date (`MMDD`, which carries no year) relative to
 * the entry's full `valueDate` (`YYMMDD`), accurately handling Dec -> Jan and
 * Jan -> Dec year rollovers using native `Temporal.PlainDate`.
 */
function resolveEntryDateMMDD(
  mmdd: string,
  valueDate: Temporal.PlainDate,
): Temporal.PlainDate {
  const month = Number.parseInt(mmdd.slice(0, 2), 10);
  const day = Number.parseInt(mmdd.slice(2, 4), 10);

  let year = valueDate.year;
  if (month - valueDate.month >= 6) {
    year -= 1;
  } else if (valueDate.month - month >= 6) {
    year += 1;
  }

  try {
    return Temporal.PlainDate.from({ year, month, day }, { overflow: "reject" });
  } catch (err) {
    throw new ImportValidationError(
      `Invalid MT940 :61: entry date "${mmdd}" relative to value date ${valueDate.toString()}`,
      {
        code: "MT940_INVALID_DATE",
        details: { entryDate: mmdd, valueDate: valueDate.toString() },
        cause: err,
      },
    );
  }
}

function assertMt940PgBigInt(value: bigint, context: string): bigint {
  try {
    return assertPgBigInt(value, context);
  } catch (err) {
    if (err instanceof MoneyOverflowError) {
      throw new ImportValidationError(
        `Monetary amount overflow in ${context}: ${err.message}`,
        {
          code: "MT940_INVALID_AMOUNT",
          details: { context, reason: "MONEY_OVERFLOW" },
          cause: err,
        },
      );
    }
    throw err;
  }
}

function parseMt940Amount(
  rawAmount: string,
  currency: Currency,
  fieldName: string,
): bigint {
  let canonical = rawAmount.replace(",", ".");
  if (canonical.endsWith(".")) {
    canonical = canonical.slice(0, -1);
  }
  try {
    return minor(canonical, currency);
  } catch (err) {
    if (err instanceof ValidationError || err instanceof MoneyOverflowError) {
      throw new ImportValidationError(
        `Invalid monetary amount "${rawAmount}" (${currency}) in MT940 ${fieldName}: ${err.message}`,
        {
          code: "MT940_INVALID_AMOUNT",
          details: {
            field: fieldName,
            rawAmount,
            currency,
            ...(err instanceof MoneyOverflowError
              ? { reason: "MONEY_OVERFLOW" }
              : {}),
          },
          cause: err,
        },
      );
    }
    throw err;
  }
}

function parseBalanceField(
  rawValue: string,
  tag: "60F" | "60M" | "62F" | "62M",
): Mt940Balance {
  const trimmed = rawValue.trim();
  const match = BALANCE_FIELD_RE.exec(trimmed);
  if (!match) {
    throw new ImportValidationError(
      `Malformed or truncated MT940 balance field :${tag}: "${trimmed}"`,
      {
        code: "MT940_TRUNCATED_FIELD",
        details: { tag, raw: trimmed },
      },
    );
  }

  const dcMark = match[1]!;
  const dateRaw = match[2]!;
  const rawCcy = match[3]!;
  const amountRaw = match[4]!;

  const date = parseSwiftDateYYMMDD(dateRaw, `:${tag}:`).toString();

  let currency: Currency;
  try {
    currency = normalizeCurrency(rawCcy);
  } catch (err) {
    throw new ImportValidationError(
      `Unsupported currency "${rawCcy}" in MT940 :${tag}:`,
      {
        code: "MT940_UNSUPPORTED_CURRENCY",
        details: { tag, currency: rawCcy },
        cause: err,
      },
    );
  }

  const magnitude = parseMt940Amount(amountRaw, currency, `:${tag}:`);
  const signed = dcMark === "D" && magnitude !== 0n ? -magnitude : magnitude;

  return {
    money: {
      minor: assertMt940PgBigInt(signed, `MT940 :${tag}:`),
      currency,
    },
    date,
    isIntermediate: tag === "60M" || tag === "62M",
  };
}

function extractField86Info(
  lines: readonly string[],
  supplementaryDetails: string | null,
): { readonly payee: string; readonly title: string } {
  if (lines.length === 0) {
    return {
      payee: "",
      title: supplementaryDetails ?? "",
    };
  }

  const firstLine = lines[0] ?? "";
  const structuredMatch = STRUCTURED_86_PREFIX_RE.exec(firstLine);

  if (structuredMatch) {
    const delimiter = structuredMatch[1]!;
    const escapedDelim = delimiter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nextSubfieldStartRe = new RegExp(`^\\s*${escapedDelim}\\d{2}`);

    let joined = firstLine;
    for (let i = 1; i < lines.length; i += 1) {
      const nextLine = lines[i]!;
      if (nextSubfieldStartRe.test(nextLine)) {
        joined += nextLine.trimStart();
      } else {
        const trimmedNext = nextLine.trim();
        if (trimmedNext.length > 0) {
          if (joined.length > 0 && !/\s$/.test(joined)) {
            joined += " ";
          }
          joined += trimmedNext;
        }
      }
    }

    const firstDelimIdx = joined.indexOf(delimiter);
    const body = firstDelimIdx >= 0 ? joined.slice(firstDelimIdx) : joined;

    const subfields = new Map<string, string[]>();
    const tokenRe = new RegExp(`${escapedDelim}(\\d{2})`, "g");
    const markers: Array<{ code: string; contentStart: number; markerStart: number }> = [];
    let tokenMatch: RegExpExecArray | null;
    while ((tokenMatch = tokenRe.exec(body)) !== null) {
      markers.push({
        code: tokenMatch[1]!,
        markerStart: tokenMatch.index,
        contentStart: tokenMatch.index + tokenMatch[0].length,
      });
    }

    for (let i = 0; i < markers.length; i += 1) {
      const current = markers[i]!;
      const end = i + 1 < markers.length ? markers[i + 1]!.markerStart : body.length;
      const value = body.slice(current.contentStart, end).replace(/\s+/g, " ").trim();
      if (value.length > 0) {
        const list = subfields.get(current.code);
        if (list) {
          list.push(value);
        } else {
          subfields.set(current.code, [value]);
        }
      }
    }

    const titleParts: string[] = [];
    for (const code of ["20", "21", "22", "23", "24", "25", "26", "27", "28", "29"]) {
      const vals = subfields.get(code);
      if (vals) {
        titleParts.push(...vals);
      }
    }
    if (titleParts.length === 0) {
      const desc = subfields.get("00");
      if (desc) {
        titleParts.push(...desc);
      }
    }

    const payeeParts: string[] = [];
    for (const code of ["32", "33"]) {
      const vals = subfields.get(code);
      if (vals) {
        payeeParts.push(...vals);
      }
    }

    const title = titleParts.join(" ").trim() || supplementaryDetails || "";
    const payee = payeeParts.join(" ").trim();
    return { payee, title };
  }

  // Free-text multi-line :86:
  const combined = lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  return {
    payee: "",
    title: combined || supplementaryDetails || "",
  };
}

function parseMt940Page(
  fields: readonly RawMt940Field[],
  existingRowCount: number,
  maxRows: number,
): ParsedMt940Page {
  let ref20: string | null = null;
  let account25: string | null = null;
  let seq28: string | null = null;
  let openingBalance: Mt940Balance | null = null;
  let closingBalance: Mt940Balance | null = null;

  interface PendingTx {
    readonly line61: string;
    readonly supplementary: string | null;
    field86Lines: string[];
  }
  const pendingTxs: PendingTx[] = [];
  let lastTx: PendingTx | null = null;

  for (const field of fields) {
    switch (field.tag) {
      case "20": {
        const val = field.lines.join("").trim();
        if (val.length === 0) {
          throw new ImportValidationError("MT940 :20: reference is empty", {
            code: "MT940_TRUNCATED_FIELD",
          });
        }
        ref20 = val;
        lastTx = null;
        break;
      }
      case "25":
      case "25P": {
        const val = field.lines[0]?.trim() ?? "";
        if (val.length === 0) {
          throw new ImportValidationError(`MT940 :${field.tag}: account is empty`, {
            code: "MT940_TRUNCATED_FIELD",
          });
        }
        account25 = val.replace(/\s+/g, "");
        lastTx = null;
        break;
      }
      case "28":
      case "28C": {
        const val = field.lines.join("").trim();
        if (val.length === 0) {
          throw new ImportValidationError(`MT940 :${field.tag}: statement number is empty`, {
            code: "MT940_TRUNCATED_FIELD",
          });
        }
        seq28 = val;
        lastTx = null;
        break;
      }
      case "60F":
      case "60M": {
        if (openingBalance !== null) {
          throw new ImportValidationError(
            "Duplicate opening balance (:60F:/:60M:) in MT940 statement block",
            { code: "MT940_INVALID_FORMAT" },
          );
        }
        openingBalance = parseBalanceField(field.lines.join(""), field.tag);
        lastTx = null;
        break;
      }
      case "62F":
      case "62M": {
        if (closingBalance !== null) {
          throw new ImportValidationError(
            "Duplicate closing balance (:62F:/:62M:) in MT940 statement block",
            { code: "MT940_INVALID_FORMAT" },
          );
        }
        closingBalance = parseBalanceField(field.lines.join(""), field.tag);
        lastTx = null;
        break;
      }
      case "61": {
        if (closingBalance !== null) {
          throw new ImportValidationError(
            "MT940 :61: statement line cannot appear after closing balance :62F:/:62M:",
            { code: "MT940_INVALID_FORMAT" },
          );
        }
        const firstLine = field.lines[0]?.trim() ?? "";
        const supplementary =
          field.lines.length > 1
            ? field.lines
                .slice(1)
                .map((l) => l.trim())
                .filter((l) => l.length > 0)
                .join(" ") || null
            : null;
        const tx: PendingTx = {
          line61: firstLine,
          supplementary,
          field86Lines: [],
        };
        pendingTxs.push(tx);
        lastTx = tx;
        break;
      }
      case "86": {
        if (lastTx !== null) {
          lastTx.field86Lines.push(...field.lines);
        }
        // Statement-level :86: (before first :61: or after :62F:) is allowed by some Polish banks and ignored cleanly.
        break;
      }
      case "64":
      case "65":
      case "13D":
      case "21":
      case "NS": {
        lastTx = null;
        break;
      }
      default: {
        throw new ImportValidationError(
          `Unsupported MT940 tag :${field.tag}:`,
          { code: "MT940_INVALID_FORMAT", details: { tag: field.tag } },
        );
      }
    }
  }

  if (ref20 === null || account25 === null || seq28 === null) {
    throw new ImportValidationError(
      "MT940 statement block is missing required header fields (:20:, :25:, or :28C:)",
      {
        code: "MT940_TRUNCATED_FIELD",
        details: {
          has20: ref20 !== null,
          has25: account25 !== null,
          has28C: seq28 !== null,
        },
      },
    );
  }

  if (openingBalance === null || closingBalance === null) {
    throw new ImportValidationError(
      "MT940 statement block is missing required opening (:60F:/:60M:) or closing (:62F:/:62M:) balance",
      {
        code: "MT940_TRUNCATED_FIELD",
        details: {
          hasOpening: openingBalance !== null,
          hasClosing: closingBalance !== null,
        },
      },
    );
  }

  if (openingBalance.money.currency !== closingBalance.money.currency) {
    throw new ImportValidationError(
      `MT940 currency mismatch between opening (${openingBalance.money.currency}) and closing (${closingBalance.money.currency}) balances`,
      {
        code: "MT940_CURRENCY_MISMATCH",
        details: {
          openingCurrency: openingBalance.money.currency,
          closingCurrency: closingBalance.money.currency,
        },
      },
    );
  }

  const currency = openingBalance.money.currency;
  const rows: BankRow[] = [];
  let sumMinor = 0n;

  for (let i = 0; i < pendingTxs.length; i += 1) {
    if (existingRowCount + rows.length + 1 > maxRows) {
      throw new ImportLimitError(
        `Statement row count exceeds maximum allowed limit of ${maxRows}`,
        {
          statusCode: 413,
          code: "IMPORT_TOO_MANY_ROWS",
          details: { rows: existingRowCount + rows.length + 1, maxRows },
        },
      );
    }

    const tx = pendingTxs[i]!;
    const match = LINE61_RE.exec(tx.line61);
    if (!match) {
      throw new ImportValidationError(
        `Malformed or truncated MT940 :61: line: "${tx.line61}"`,
        {
          code: "MT940_TRUNCATED_FIELD",
          details: { lineIndex: i, raw: tx.line61 },
        },
      );
    }

    const valueDateRaw = match[1]!;
    const entryDateRaw = match[2];
    const mark = match[3] as "C" | "D" | "RC" | "RD";
    // match[4] is optional 1-char funds code
    const amountRaw = match[5]!;
    // match[6] is 4-char SWIFT transaction type code ([NFS][A-Z0-9]{3})
    const refPart = match[7]!;

    const valueDate = parseSwiftDateYYMMDD(valueDateRaw, ":61:");
    let booked: Day;
    let occurred: Day | null;
    if (entryDateRaw !== undefined) {
      const entryDate = resolveEntryDateMMDD(entryDateRaw, valueDate);
      booked = entryDate.toString();
      occurred = valueDate.toString();
    } else {
      booked = valueDate.toString();
      occurred = null;
    }

    const magnitude = parseMt940Amount(amountRaw, currency, ":61:");
    let signedMinor: bigint;
    switch (mark) {
      case "C":
      case "RD": // Reversal of Debit (storno obciążenia) increases balance (+)
        signedMinor = magnitude;
        break;
      case "D":
      case "RC": // Reversal of Credit (storno uznania) decreases balance (-)
        signedMinor = magnitude === 0n ? 0n : -magnitude;
        break;
    }
    signedMinor = assertMt940PgBigInt(signedMinor, "MT940 :61: amount");

    const slashIdx = refPart.indexOf("//");
    const customerRef = (
      slashIdx === -1 ? refPart : refPart.slice(0, slashIdx)
    ).trim();
    const bankRef =
      slashIdx === -1 ? null : refPart.slice(slashIdx + 2).trim() || null;

    if (customerRef.length === 0) {
      throw new ImportValidationError(
        `Truncated MT940 :61: reference in "${tx.line61}"`,
        {
          code: "MT940_TRUNCATED_FIELD",
          details: { lineIndex: i, raw: tx.line61 },
        },
      );
    }

    const sourceId =
      bankRef !== null && bankRef.toUpperCase() !== "NONREF"
        ? bankRef
        : customerRef.toUpperCase() !== "NONREF"
          ? customerRef
          : null;

    const { payee, title } = extractField86Info(
      tx.field86Lines,
      tx.supplementary,
    );

    sumMinor = assertMt940PgBigInt(sumMinor + signedMinor, "MT940 running sum");

    rows.push({
      sourceId,
      booked,
      occurred,
      amount: {
        minor: signedMinor,
        currency,
      },
      payee,
      title,
    });
  }

  const expectedClosing = assertMt940PgBigInt(
    openingBalance.money.minor + sumMinor,
    "MT940 expected closing balance",
  );
  if (expectedClosing !== closingBalance.money.minor) {
    throw new ImportValidationError(
      `MT940 balance mismatch: opening (${openingBalance.money.minor}) + transactions (${sumMinor}) = ${expectedClosing}, but closing balance is ${closingBalance.money.minor} (${currency})`,
      {
        code: "MT940_BALANCE_MISMATCH",
        details: {
          openingMinor: openingBalance.money.minor.toString(),
          transactionsSumMinor: sumMinor.toString(),
          expectedClosingMinor: expectedClosing.toString(),
          actualClosingMinor: closingBalance.money.minor.toString(),
          currency,
        },
      },
    );
  }

  return {
    accountIban: account25,
    currency,
    openingBalance,
    closingBalance,
    rows,
  };
}

/**
 * Parses a bounded SWIFT / Polish-bank MT940 statement into structured metadata
 * and reconciled `BankRow[]`. Rejects any malformed, truncated, or unbalanced
 * statement without returning partial rows.
 */
export function parseMt940Detailed(
  bytes: Uint8Array,
  maxRows: number = MAX_IMPORT_ROWS,
): Mt940StatementResult {
  const text = decodeMt940Bytes(bytes);
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  const pageFieldLists: RawMt940Field[][] = [];
  let currentFields: RawMt940Field[] | null = null;
  let currentField: RawMt940Field | null = null;
  let currentField86Chars = 0;

  const flushPage = (): void => {
    if (currentFields !== null && currentFields.length > 0) {
      if (pageFieldLists.length >= MAX_MT940_PAGES) {
        throw new ImportLimitError(
          `MT940 file exceeds maximum allowed statement page count of ${MAX_MT940_PAGES}`,
          {
            statusCode: 413,
            code: "IMPORT_TOO_MANY_ROWS",
            details: { maxPages: MAX_MT940_PAGES },
          },
        );
      }
      pageFieldLists.push(currentFields);
    }
    currentFields = null;
    currentField = null;
    currentField86Chars = 0;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (currentFields === null) {
      if (trimmed.length === 0 || trimmed === "-" || SWIFT_HEADER_OR_TRAILER_RE.test(trimmed)) {
        continue;
      }
      const tagMatch = MT940_TAG_LINE_RE.exec(line);
      if (tagMatch && tagMatch[1] === "20") {
        currentFields = [];
        currentField = { tag: "20", lines: [tagMatch[2]!] };
        currentFields.push(currentField);
        continue;
      }
      throw new ImportValidationError(
        `Unexpected line before MT940 :20: header: "${trimmed.slice(0, 64)}"`,
        {
          code: "MT940_INVALID_FORMAT",
          details: { lineNumber: i + 1 },
        },
      );
    }

    // Inside an open statement block
    if (trimmed === "-" || trimmed === "-}" || /^-\}?(?:\{5:[^\n]*\})?$/.test(trimmed)) {
      flushPage();
      continue;
    }

    const tagMatch = MT940_TAG_LINE_RE.exec(line);
    if (tagMatch && RECOGNIZED_MT940_TAGS.has(tagMatch[1]!)) {
      const tag = tagMatch[1]!;
      const value = tagMatch[2]!;
      if (tag === "20") {
        flushPage();
        currentFields = [];
      }
      currentField = { tag, lines: [value] };
      currentFields.push(currentField);
      currentField86Chars = tag === "86" ? value.length : 0;
      continue;
    }

    if (TRUNCATED_TAG_RE.test(line)) {
      throw new ImportValidationError(
        `Truncated or malformed MT940 field tag at line ${i + 1}: "${trimmed.slice(0, 64)}"`,
        {
          code: "MT940_TRUNCATED_FIELD",
          details: { lineNumber: i + 1 },
        },
      );
    }

    if (trimmed.length === 0) {
      // Allow trailing blank lines between fields/blocks cleanly
      continue;
    }

    if (currentField === null) {
      throw new ImportValidationError(
        `Unexpected MT940 continuation line at line ${i + 1}`,
        { code: "MT940_INVALID_FORMAT", details: { lineNumber: i + 1 } },
      );
    }

    if (currentField.tag === "86") {
      currentField86Chars += line.length;
      if (
        currentField.lines.length >= MAX_FIELD86_LINES ||
        currentField86Chars > MAX_FIELD86_CHARS
      ) {
        throw new ImportValidationError(
          "MT940 :86: field exceeds maximum continuation length",
          { code: "MT940_INVALID_FORMAT", details: { lineNumber: i + 1 } },
        );
      }
      currentField.lines.push(line);
      continue;
    }

    if (currentField.tag === "61") {
      if (currentField.lines.length >= 2) {
        throw new ImportValidationError(
          `MT940 :61: field has too many continuation lines at line ${i + 1}`,
          { code: "MT940_INVALID_FORMAT", details: { lineNumber: i + 1 } },
        );
      }
      currentField.lines.push(line);
      continue;
    }

    if (currentField.tag === "25P" && currentField.lines.length < 2) {
      currentField.lines.push(line);
      continue;
    }

    throw new ImportValidationError(
      `Unexpected continuation line after MT940 :${currentField.tag}: at line ${i + 1}`,
      {
        code: "MT940_INVALID_FORMAT",
        details: { tag: currentField.tag, lineNumber: i + 1 },
      },
    );
  }

  flushPage();

  if (pageFieldLists.length === 0) {
    throw new ImportValidationError(
      "MT940 input contains no statement blocks",
      { code: "MT940_INVALID_FORMAT" },
    );
  }

  const allRows: BankRow[] = [];
  let firstPage: ParsedMt940Page | null = null;
  let prevPage: ParsedMt940Page | null = null;

  for (let p = 0; p < pageFieldLists.length; p += 1) {
    const parsedPage = parseMt940Page(
      pageFieldLists[p]!,
      allRows.length,
      maxRows,
    );

    if (
      prevPage !== null &&
      (prevPage.closingBalance.isIntermediate ||
        parsedPage.openingBalance.isIntermediate)
    ) {
      if (
        prevPage.closingBalance.money.currency !==
          parsedPage.openingBalance.money.currency ||
        prevPage.closingBalance.money.minor !==
          parsedPage.openingBalance.money.minor
      ) {
        throw new ImportValidationError(
          `MT940 multi-page balance continuity mismatch between page ${p} closing (${prevPage.closingBalance.money.minor} ${prevPage.closingBalance.money.currency}) and page ${p + 1} opening (${parsedPage.openingBalance.money.minor} ${parsedPage.openingBalance.money.currency})`,
          {
            code: "MT940_BALANCE_MISMATCH",
            details: {
              page: p + 1,
              previousClosingMinor: prevPage.closingBalance.money.minor.toString(),
              previousClosingCurrency: prevPage.closingBalance.money.currency,
              nextOpeningMinor: parsedPage.openingBalance.money.minor.toString(),
              nextOpeningCurrency: parsedPage.openingBalance.money.currency,
            },
          },
        );
      }
    }

    if (firstPage === null) {
      firstPage = parsedPage;
    }
    prevPage = parsedPage;
    allRows.push(...parsedPage.rows);
  }

  return {
    rows: allRows,
    accountIban: firstPage!.accountIban,
    currency: firstPage!.currency,
    openingBalance: firstPage!.openingBalance,
    closingBalance: prevPage!.closingBalance,
    pages: pageFieldLists.length,
  };
}

export function parseMt940(bytes: Uint8Array): BankRow[] {
  return parseMt940Detailed(bytes).rows;
}
