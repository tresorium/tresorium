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
  MAX_XML_DEPTH,
} from "./limits.js";
import {
  assertNoDoctypeOrEntity,
  asXmlArray,
  decodePredefinedXmlEntities,
  getXmlText,
  isXmlRecord,
  parseSafeXmlBytes,
  type XmlPreflightResult,
} from "./xml.js";

const MAX_SGML_TAG_LENGTH = 64 * 1024;
const SGML_TAG_NAME_RE = /^[A-Za-z_][A-Za-z0-9._-]*$/;
const OFX_DATE_RE =
  /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(?:(\d{2})(?:\.(\d{1,6}))?)?)?(?:\[([+-]?\d{1,2}(?:\.\d{1,2})?)(?::([A-Za-z0-9_+-]{1,16}))?\])?$/;
const OFX_AMOUNT_RE = /^[+-]?\d+(?:[.,]\d+)?$/;
const OFX_POSITIVE_RATE_RE = /^(?=.*[1-9])\d+(?:[.,]\d+)?$/;

const ALLOWED_OFX_XML_NAMESPACES = new Set<string>([
  "",
  "http://ofx.net/types/2003/04",
]);

/**
 * Known OFX 1.x SGML leaf tags that may legitimately appear empty without an
 * explicit closing tag (e.g. `<MEMO>\n<FITID>123`). All aggregate container tags
 * MUST be explicitly closed with `</TAG>`.
 */
const KNOWN_OFX_LEAF_TAGS = new Set<string>([
  "TRNTYPE",
  "DTPOSTED",
  "DTUSER",
  "DTAVAIL",
  "TRNAMT",
  "FITID",
  "CORRECTFITID",
  "CORRECTACTION",
  "SRVRTID",
  "CHECKNUM",
  "REFNUM",
  "SIC",
  "PAYEEID",
  "NAME",
  "EXTDNAME",
  "MEMO",
  "CURDEF",
  "CURSYM",
  "CURRATE",
  "BALAMT",
  "DTASOF",
  "DTSTART",
  "DTEND",
  "TRNUID",
  "CLTCOOKIE",
  "CODE",
  "SEVERITY",
  "MESSAGE",
  "BANKID",
  "BRANCHID",
  "ACCTID",
  "ACCTTYPE",
  "ACCTKEY",
  "LANGUAGE",
  "DTSERVER",
  "DTPROFUP",
  "DTACCTUP",
  "ORG",
  "FID",
  "INTU.BID",
  "INTU.USERID",
  "ADDR1",
  "ADDR2",
  "ADDR3",
  "CITY",
  "STATE",
  "POSTALCODE",
  "COUNTRY",
  "PHONE",
  "MKTGINFO",
]);

export interface OfxBalance {
  readonly money: Money;
  readonly date: Day | null;
}

export interface OfxStatementResult {
  readonly version: "1.x" | "2.x";
  readonly rows: BankRow[];
  readonly accountId?: string;
  readonly currency: Currency;
  readonly closingBalance?: OfxBalance;
}

function formatOffsetIso(offsetRaw: string, fieldName: string, fullRaw: string): string {
  const negative = offsetRaw.startsWith("-");
  const unsigned =
    offsetRaw.startsWith("+") || offsetRaw.startsWith("-")
      ? offsetRaw.slice(1)
      : offsetRaw;

  const [hoursStr, fracStr] = unsigned.split(".");
  const hours = Number.parseInt(hoursStr ?? "", 10);
  if (!Number.isInteger(hours) || hours < 0 || hours > 14) {
    throw new ImportValidationError(
      `Invalid OFX timezone offset "${offsetRaw}" in ${fieldName}: "${fullRaw}"`,
      {
        code: "OFX_INVALID_DATE",
        details: { field: fieldName, raw: fullRaw, offset: offsetRaw },
      },
    );
  }

  let minutes = 0;
  if (fracStr !== undefined) {
    // OFX 2.3 allows fractional hours like +5.5 (+05:30), +5.75 (+05:45), or +5.00 (+05:00)
    const numerator = Number.parseInt(fracStr, 10);
    const scale = 10 ** fracStr.length;
    const rawMinutes = (numerator * 60) / scale;
    if (!Number.isInteger(rawMinutes) || rawMinutes < 0 || rawMinutes >= 60) {
      throw new ImportValidationError(
        `Invalid fractional OFX timezone offset "${offsetRaw}" in ${fieldName}: "${fullRaw}"`,
        {
          code: "OFX_INVALID_DATE",
          details: { field: fieldName, raw: fullRaw, offset: offsetRaw },
        },
      );
    }
    minutes = rawMinutes;
  }

  const totalMinutes = hours * 60 + minutes;
  if (totalMinutes > 14 * 60) {
    throw new ImportValidationError(
      `OFX timezone offset "${offsetRaw}" exceeds [-14:00, +14:00] in ${fieldName}`,
      {
        code: "OFX_INVALID_DATE",
        details: { field: fieldName, raw: fullRaw, offset: offsetRaw },
      },
    );
  }

  const signChar = negative && totalMinutes !== 0 ? "-" : "+";
  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  return `${signChar}${hh}:${mm}`;
}

/**
 * Strictly validates an OFX date/datetime string (e.g. `20260315`,
 * `20260315003000.000[+2:CEST]`, `20260315233000[-5:EST]`) using native
 * `Temporal` and returns the statement's local calendar date (`YYYY-MM-DD`)
 * without UTC day-shift bugs.
 */
export function parseOfxDate(raw: string, fieldName: string): Day {
  const trimmed = raw.trim();
  const match = OFX_DATE_RE.exec(trimmed);
  if (!match) {
    throw new ImportValidationError(
      `Invalid OFX date "${trimmed}" in ${fieldName}`,
      {
        code: "OFX_INVALID_DATE",
        details: { field: fieldName, raw: trimmed },
      },
    );
  }

  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  const hourStr = match[4];
  const minuteStr = match[5];
  const secondStr = match[6];
  const offsetRaw = match[8];

  let plainDate: Temporal.PlainDate;
  try {
    plainDate = Temporal.PlainDate.from(
      { year, month, day },
      { overflow: "reject" },
    );
  } catch (err) {
    throw new ImportValidationError(
      `Invalid OFX calendar date "${trimmed}" in ${fieldName}`,
      {
        code: "OFX_INVALID_DATE",
        details: { field: fieldName, raw: trimmed },
        cause: err,
      },
    );
  }

  const hour = hourStr !== undefined ? Number.parseInt(hourStr, 10) : 0;
  const minute = minuteStr !== undefined ? Number.parseInt(minuteStr, 10) : 0;
  const second = secondStr !== undefined ? Number.parseInt(secondStr, 10) : 0;

  let plainTime: Temporal.PlainTime;
  try {
    plainTime = Temporal.PlainTime.from(
      { hour, minute, second },
      { overflow: "reject" },
    );
  } catch (err) {
    throw new ImportValidationError(
      `Invalid OFX time component "${trimmed}" in ${fieldName}`,
      {
        code: "OFX_INVALID_DATE",
        details: { field: fieldName, raw: trimmed },
        cause: err,
      },
    );
  }

  if (offsetRaw !== undefined) {
    const offsetIso = formatOffsetIso(offsetRaw, fieldName, trimmed);
    const isoInstantStr = `${plainDate.toString()}T${plainTime.toString()}${offsetIso}`;
    try {
      Temporal.Instant.from(isoInstantStr);
    } catch (err) {
      throw new ImportValidationError(
        `Invalid OFX timestamp "${trimmed}" in ${fieldName}`,
        {
          code: "OFX_INVALID_DATE",
          details: { field: fieldName, raw: trimmed },
          cause: err,
        },
      );
    }
  }

  return plainDate.toString();
}

function parseOfxAmount(
  raw: string,
  currency: Currency,
  fieldName: string,
): bigint {
  const trimmed = raw.trim();
  if (!OFX_AMOUNT_RE.test(trimmed)) {
    throw new ImportValidationError(
      `Invalid OFX monetary amount "${trimmed}" in ${fieldName}`,
      {
        code: "OFX_INVALID_AMOUNT",
        details: { field: fieldName, raw: trimmed, currency },
      },
    );
  }
  const canonical = trimmed.replace(",", ".");
  try {
    return assertPgBigInt(minor(canonical, currency), `OFX ${fieldName}`);
  } catch (err) {
    if (err instanceof ValidationError || err instanceof MoneyOverflowError) {
      throw new ImportValidationError(
        `Invalid OFX monetary amount "${trimmed}" (${currency}) in ${fieldName}: ${err.message}`,
        {
          code: "OFX_INVALID_AMOUNT",
          details: {
            field: fieldName,
            raw: trimmed,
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

function attachSgmlChild(
  parent: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (key === "__proto__" || key === "constructor" || key === "prototype") {
    throw new ImportValidationError(`Forbidden OFX tag name "${key}"`, {
      code: "OFX_INVALID_FORMAT",
    });
  }
  if (!(key in parent)) {
    parent[key] = value;
  } else if (Array.isArray(parent[key])) {
    (parent[key] as unknown[]).push(value);
  } else {
    parent[key] = [parent[key], value];
  }
}

function parseOfx1SgmlBody(
  body: string,
  maxDepth: number = MAX_XML_DEPTH,
): Record<string, unknown> {
  assertNoDoctypeOrEntity(body);

  interface SgmlFrame {
    readonly tagName: string;
    readonly obj: Record<string, unknown>;
  }

  const rootHolder: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  const stack: SgmlFrame[] = [];
  let rootCount = 0;

  let i = 0;
  const len = body.length;

  while (i < len) {
    // Skip leading whitespace outside tags
    while (i < len && /\s/.test(body[i]!)) {
      i += 1;
    }
    if (i >= len) {
      break;
    }

    if (body[i] !== "<") {
      throw new ImportValidationError(
        "Unexpected stray text outside OFX 1.x SGML tags",
        { code: "OFX_INVALID_FORMAT" },
      );
    }

    if (body.startsWith("<!--", i)) {
      const end = body.indexOf("-->", i + 4);
      if (end === -1) {
        throw new ImportValidationError("Unterminated comment in OFX 1.x SGML", {
          code: "OFX_TRUNCATED_FIELD",
        });
      }
      i = end + 3;
      continue;
    }

    if (body.startsWith("<?", i)) {
      const end = body.indexOf("?>", i + 2);
      if (end === -1) {
        throw new ImportValidationError(
          "Unterminated processing instruction in OFX 1.x SGML",
          { code: "OFX_TRUNCATED_FIELD" },
        );
      }
      i = end + 2;
      continue;
    }

    if (body.startsWith("<!", i)) {
      throw new ImportValidationError(
        "XML DOCTYPE/ENTITY declarations are forbidden in OFX statements",
        { code: "IMPORT_XML_DOCTYPE_FORBIDDEN" },
      );
    }

    const gt = body.indexOf(">", i + 1);
    if (gt === -1 || gt - i > MAX_SGML_TAG_LENGTH) {
      throw new ImportValidationError(
        "Truncated or oversized tag in OFX 1.x SGML statement",
        { code: "OFX_TRUNCATED_FIELD" },
      );
    }

    const rawTag = body.slice(i + 1, gt).trim();
    if (rawTag.length === 0) {
      throw new ImportValidationError("Empty tag in OFX 1.x SGML statement", {
        code: "OFX_INVALID_FORMAT",
      });
    }

    if (rawTag.startsWith("/")) {
      const closeName = rawTag.slice(1).trim();
      if (!SGML_TAG_NAME_RE.test(closeName)) {
        throw new ImportValidationError(
          `Malformed OFX 1.x closing tag "</${closeName}>"`,
          { code: "OFX_INVALID_FORMAT" },
        );
      }
      const top = stack.pop();
      if (!top || top.tagName !== closeName) {
        throw new ImportValidationError(
          `Mismatched or truncated OFX 1.x closing tag "</${closeName}>"`,
          { code: "OFX_TRUNCATED_FIELD", details: { closeTag: closeName } },
        );
      }
      i = gt + 1;
      continue;
    }

    const selfClosing = rawTag.endsWith("/");
    const tagName = (selfClosing ? rawTag.slice(0, -1) : rawTag).trim();
    if (!SGML_TAG_NAME_RE.test(tagName)) {
      throw new ImportValidationError(
        `Malformed OFX 1.x opening tag "<${tagName}>"`,
        { code: "OFX_INVALID_FORMAT" },
      );
    }

    if (stack.length === 0) {
      rootCount += 1;
      if (rootCount > 1) {
        throw new ImportValidationError(
          "Multiple root elements are not allowed in OFX 1.x SGML",
          { code: "OFX_INVALID_FORMAT" },
        );
      }
    }

    if (stack.length + 1 > maxDepth) {
      throw new ImportValidationError(
        `OFX nesting depth exceeds maximum allowed limit of ${maxDepth}`,
        {
          code: "IMPORT_XML_DEPTH_EXCEEDED",
          details: { maxDepth },
        },
      );
    }

    const parentObj =
      stack.length > 0 ? stack[stack.length - 1]!.obj : rootHolder;

    if (selfClosing) {
      attachSgmlChild(parentObj, tagName, "");
      i = gt + 1;
      continue;
    }

    const nextLt = body.indexOf("<", gt + 1);
    const rawBetween =
      nextLt === -1 ? body.slice(gt + 1) : body.slice(gt + 1, nextLt);
    const trimmedBetween = rawBetween.trim();

    if (trimmedBetween.length > 0) {
      // Leaf element with value
      if (stack.length === 0) {
        throw new ImportValidationError(
          `Root element <${tagName}> cannot be a bare SGML leaf`,
          { code: "OFX_INVALID_FORMAT" },
        );
      }
      // Validate entity references during SGML parse, and keep raw text so `getXmlText` decodes exactly once.
      decodePredefinedXmlEntities(trimmedBetween);
      attachSgmlChild(parentObj, tagName, trimmedBetween);
      i = nextLt === -1 ? len : nextLt;

      // Consume optional explicit closing tag </TAG>
      if (i < len && body.startsWith(`</${tagName}`, i)) {
        const closeGt = body.indexOf(">", i + 2 + tagName.length);
        if (closeGt !== -1) {
          const betweenClose = body.slice(i + 2 + tagName.length, closeGt).trim();
          if (betweenClose.length === 0) {
            i = closeGt + 1;
          }
        }
      }
      continue;
    }

    // No text before the next '<': check if immediately closed by </TAG>, empty leaf, or container
    if (nextLt === -1) {
      throw new ImportValidationError(
        `Truncated OFX 1.x SGML statement: unclosed tag <${tagName}>`,
        { code: "OFX_TRUNCATED_FIELD", details: { unclosedTag: tagName } },
      );
    }

    if (body.startsWith(`</${tagName}`, nextLt)) {
      const closeGt = body.indexOf(">", nextLt + 2 + tagName.length);
      if (
        closeGt !== -1 &&
        body.slice(nextLt + 2 + tagName.length, closeGt).trim().length === 0
      ) {
        attachSgmlChild(parentObj, tagName, "");
        i = closeGt + 1;
        continue;
      }
    }

    if (stack.length > 0 && KNOWN_OFX_LEAF_TAGS.has(tagName)) {
      attachSgmlChild(parentObj, tagName, "");
      i = nextLt;
      continue;
    }

    const containerObj: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    attachSgmlChild(parentObj, tagName, containerObj);
    stack.push({ tagName, obj: containerObj });
    i = nextLt;
  }

  if (stack.length !== 0) {
    const unclosed = stack[stack.length - 1]!.tagName;
    throw new ImportValidationError(
      `Truncated OFX 1.x SGML statement: unclosed aggregate <${unclosed}>`,
      { code: "OFX_TRUNCATED_FIELD", details: { unclosedTag: unclosed } },
    );
  }

  if (rootCount !== 1 || !isXmlRecord(rootHolder.OFX)) {
    throw new ImportValidationError(
      "OFX 1.x SGML payload is missing root <OFX> aggregate",
      { code: "OFX_INVALID_FORMAT" },
    );
  }

  return rootHolder;
}

function decodeOfx1SgmlBytes(
  bytes: Uint8Array,
  maxBytes: number = MAX_IMPORT_BYTES,
): { readonly headers: Map<string, string>; readonly body: string } {
  assertImportSize(bytes, maxBytes);

  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] === 0x00) {
      throw new ImportValidationError(
        "Binary NUL bytes are forbidden in OFX statements",
        { code: "IMPORT_BINARY_CONTENT_FORBIDDEN" },
      );
    }
  }

  // Strip optional UTF-8 BOM
  let startOffset = 0;
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    startOffset = 3;
  }

  // Locate first '<' byte (start of <OFX> or forbidden <!DOCTYPE)
  let firstLtByte = -1;
  for (let i = startOffset; i < bytes.byteLength; i += 1) {
    if (bytes[i] === 0x3c) {
      firstLtByte = i;
      break;
    }
  }
  if (firstLtByte === -1) {
    throw new ImportValidationError(
      "Truncated OFX 1.x statement: missing <OFX> SGML body",
      { code: "OFX_TRUNCATED_FIELD" },
    );
  }

  const headerText = new TextDecoder("ascii").decode(
    bytes.subarray(startOffset, firstLtByte),
  );
  const headers = new Map<string, string>();
  for (const rawLine of headerText.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) {
      throw new ImportValidationError(
        `Malformed OFX 1.x header line: "${trimmed.slice(0, 64)}"`,
        { code: "OFX_INVALID_FORMAT" },
      );
    }
    const key = trimmed.slice(0, colon).trim().toUpperCase();
    const val = trimmed.slice(colon + 1).trim();
    headers.set(key, val);
  }

  if (!headers.has("OFXHEADER")) {
    throw new ImportValidationError("Missing OFXHEADER in OFX 1.x statement", {
      code: "OFX_INVALID_FORMAT",
    });
  }

  const dataHeader = headers.get("DATA")?.toUpperCase();
  if (dataHeader && dataHeader !== "OFXSGML") {
    throw new ImportValidationError(
      `Unsupported OFX DATA header "${dataHeader}"`,
      {
        code: "OFX_UNSUPPORTED_VARIANT",
        details: { unsupportedVariants: [dataHeader] },
      },
    );
  }

  const compression = headers.get("COMPRESSION")?.toUpperCase();
  if (compression && compression !== "NONE") {
    throw new ImportValidationError(
      `Compressed OFX statements ("${compression}") are not supported`,
      {
        code: "OFX_UNSUPPORTED_VARIANT",
        details: { unsupportedVariants: [`COMPRESSION:${compression}`] },
      },
    );
  }

  const encodingHeader = headers.get("ENCODING")?.toUpperCase() ?? "USASCII";
  const charsetHeader = headers.get("CHARSET")?.toUpperCase() ?? "NONE";
  const bodyBytes = bytes.subarray(firstLtByte);

  let body: string;
  if (
    encodingHeader === "UTF-8" ||
    encodingHeader === "UTF8" ||
    charsetHeader === "UTF-8" ||
    charsetHeader === "UTF8"
  ) {
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes);
    } catch {
      throw new ImportValidationError(
        "OFX 1.x body declared as UTF-8 contains invalid UTF-8 bytes",
        { code: "IMPORT_INVALID_ENCODING" },
      );
    }
  } else if (
    charsetHeader === "1250" ||
    charsetHeader === "WINDOWS-1250" ||
    charsetHeader === "CP1250"
  ) {
    try {
      body = new TextDecoder("windows-1250", { fatal: true }).decode(bodyBytes);
    } catch {
      throw new ImportValidationError(
        "OFX 1.x body contains invalid Windows-1250 bytes",
        { code: "IMPORT_INVALID_ENCODING" },
      );
    }
  } else if (
    charsetHeader === "ISO-8859-2" ||
    charsetHeader === "8859-2"
  ) {
    try {
      body = new TextDecoder("iso-8859-2", { fatal: true }).decode(bodyBytes);
    } catch {
      throw new ImportValidationError(
        "OFX 1.x body contains invalid ISO-8859-2 bytes",
        { code: "IMPORT_INVALID_ENCODING" },
      );
    }
  } else if (
    charsetHeader === "1252" ||
    charsetHeader === "WINDOWS-1252" ||
    charsetHeader === "CP1252" ||
    charsetHeader === "ISO-8859-1" ||
    charsetHeader === "8859-1"
  ) {
    try {
      body = new TextDecoder("windows-1252", { fatal: true }).decode(bodyBytes);
    } catch {
      throw new ImportValidationError(
        "OFX 1.x body contains invalid Windows-1252 bytes",
        { code: "IMPORT_INVALID_ENCODING" },
      );
    }
  } else if (
    (encodingHeader === "USASCII" || encodingHeader === "UNICODE") &&
    charsetHeader === "NONE"
  ) {
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes);
    } catch {
      body = new TextDecoder("windows-1252", { fatal: true }).decode(bodyBytes);
    }
  } else {
    throw new ImportValidationError(
      `Unsupported OFX 1.x encoding/charset: ENCODING=${encodingHeader}, CHARSET=${charsetHeader}`,
      {
        code: "IMPORT_INVALID_ENCODING",
        details: { encoding: encodingHeader, charset: charsetHeader },
      },
    );
  }

  return { headers, body };
}

function checkOfxStatus(statusNode: unknown, context: string): void {
  if (!isXmlRecord(statusNode)) return;
  const severity = getXmlText(statusNode.SEVERITY)?.toUpperCase();
  const code = getXmlText(statusNode.CODE);
  if (severity === "ERROR") {
    const message = getXmlText(statusNode.MESSAGE) ?? `OFX ${context} error`;
    throw new ImportValidationError(
      `OFX statement reported error status (code=${code ?? "unknown"}): ${message}`,
      {
        code: "OFX_STATEMENT_ERROR",
        details: { context, statusCode: code, severity, message },
      },
    );
  }
}

function mapOfxTreeToStatement(
  rootObj: Record<string, unknown>,
  version: "1.x" | "2.x",
  maxRows: number = MAX_IMPORT_ROWS,
): OfxStatementResult {
  const ofx = rootObj.OFX;
  if (!isXmlRecord(ofx)) {
    throw new ImportValidationError("Missing <OFX> root object", {
      code: "OFX_INVALID_FORMAT",
    });
  }

  const unsupportedVariants: string[] = [];
  for (const key of Object.keys(ofx)) {
    if (key.startsWith("@_")) continue;
    if (
      key === "SIGNONMSGSRSV1" ||
      key === "BANKMSGSRSV1" ||
      key === "CREDITCARDMSGSRSV1"
    ) {
      continue;
    }
    unsupportedVariants.push(key);
  }

  const hasBank = "BANKMSGSRSV1" in ofx;
  const hasCreditCard = "CREDITCARDMSGSRSV1" in ofx;

  if (unsupportedVariants.length > 0 || (!hasBank && !hasCreditCard)) {
    const reported =
      unsupportedVariants.length > 0 ? unsupportedVariants : ["UNKNOWN"];
    const errorReport = reported.map((variant) => ({
      code: "OFX_UNSUPPORTED_VARIANT",
      message: `Unsupported OFX variant "${variant}". Supported profiles: BANKMSGSRSV1 and CREDITCARDMSGSRSV1.`,
      details: { variant },
    }));
    throw new ImportValidationError(
      `Unsupported OFX variant(s): ${reported.join(", ")}`,
      {
        code: "OFX_UNSUPPORTED_VARIANT",
        details: {
          unsupportedVariants: reported,
          errors: errorReport,
        },
      },
    );
  }

  if (isXmlRecord(ofx.SIGNONMSGSRSV1) && isXmlRecord(ofx.SIGNONMSGSRSV1.SONRS)) {
    checkOfxStatus(ofx.SIGNONMSGSRSV1.SONRS.STATUS, "SONRS");
  }

  const statementBodies: Array<{
    readonly stmtRs: Record<string, unknown>;
    readonly kind: "bank" | "creditcard";
  }> = [];

  if (hasBank) {
    const bankSet = ofx.BANKMSGSRSV1;
    if (!isXmlRecord(bankSet)) {
      throw new ImportValidationError("Malformed <BANKMSGSRSV1> envelope", {
        code: "OFX_TRUNCATED_FIELD",
      });
    }
    const trnRsList = asXmlArray(bankSet.STMTTRNRS);
    if (trnRsList.length === 0) {
      throw new ImportValidationError(
        "OFX <BANKMSGSRSV1> is missing <STMTTRNRS>",
        { code: "OFX_TRUNCATED_FIELD" },
      );
    }
    for (const trnRs of trnRsList) {
      if (!isXmlRecord(trnRs)) {
        throw new ImportValidationError("Malformed <STMTTRNRS> block", {
          code: "OFX_TRUNCATED_FIELD",
        });
      }
      checkOfxStatus(trnRs.STATUS, "STMTTRNRS");
      const stmtRsList = asXmlArray(trnRs.STMTRS);
      if (stmtRsList.length === 0) {
        throw new ImportValidationError(
          "OFX <STMTTRNRS> is missing <STMTRS>",
          { code: "OFX_TRUNCATED_FIELD" },
        );
      }
      for (const stmtRs of stmtRsList) {
        if (!isXmlRecord(stmtRs)) {
          throw new ImportValidationError("Malformed <STMTRS> block", {
            code: "OFX_TRUNCATED_FIELD",
          });
        }
        statementBodies.push({ stmtRs, kind: "bank" });
      }
    }
  }

  if (hasCreditCard) {
    const ccSet = ofx.CREDITCARDMSGSRSV1;
    if (!isXmlRecord(ccSet)) {
      throw new ImportValidationError(
        "Malformed <CREDITCARDMSGSRSV1> envelope",
        { code: "OFX_TRUNCATED_FIELD" },
      );
    }
    const ccTrnRsList = asXmlArray(ccSet.CCSTMTTRNRS);
    if (ccTrnRsList.length === 0) {
      throw new ImportValidationError(
        "OFX <CREDITCARDMSGSRSV1> is missing <CCSTMTTRNRS>",
        { code: "OFX_TRUNCATED_FIELD" },
      );
    }
    for (const trnRs of ccTrnRsList) {
      if (!isXmlRecord(trnRs)) {
        throw new ImportValidationError("Malformed <CCSTMTTRNRS> block", {
          code: "OFX_TRUNCATED_FIELD",
        });
      }
      checkOfxStatus(trnRs.STATUS, "CCSTMTTRNRS");
      const ccStmtRsList = asXmlArray(trnRs.CCSTMTRS);
      if (ccStmtRsList.length === 0) {
        throw new ImportValidationError(
          "OFX <CCSTMTTRNRS> is missing <CCSTMTRS>",
          { code: "OFX_TRUNCATED_FIELD" },
        );
      }
      for (const stmtRs of ccStmtRsList) {
        if (!isXmlRecord(stmtRs)) {
          throw new ImportValidationError("Malformed <CCSTMTRS> block", {
            code: "OFX_TRUNCATED_FIELD",
          });
        }
        statementBodies.push({ stmtRs, kind: "creditcard" });
      }
    }
  }

  const rows: BankRow[] = [];
  let primaryCurrency: Currency | undefined;
  let primaryAccountId: string | undefined;
  let lastClosingBalance: OfxBalance | undefined;

  for (const { stmtRs, kind } of statementBodies) {
    const rawCurdef = getXmlText(stmtRs.CURDEF);
    if (!rawCurdef) {
      throw new ImportValidationError(
        "OFX statement is missing required <CURDEF> currency",
        { code: "OFX_TRUNCATED_FIELD" },
      );
    }

    let stmtCurrency: Currency;
    try {
      stmtCurrency = normalizeCurrency(rawCurdef);
    } catch (err) {
      throw new ImportValidationError(
        `Unsupported OFX statement currency "${rawCurdef}"`,
        {
          code: "OFX_UNSUPPORTED_CURRENCY",
          details: { currency: rawCurdef },
          cause: err,
        },
      );
    }
    if (primaryCurrency === undefined) {
      primaryCurrency = stmtCurrency;
    }

    if (primaryAccountId === undefined) {
      const acctNode =
        kind === "bank" ? stmtRs.BANKACCTFROM : stmtRs.CCACCTFROM;
      if (isXmlRecord(acctNode)) {
        const acctId = getXmlText(acctNode.ACCTID);
        if (acctId) {
          primaryAccountId = acctId;
        }
      }
    }

    if (stmtRs.LEDGERBAL !== undefined) {
      if (!isXmlRecord(stmtRs.LEDGERBAL)) {
        throw new ImportValidationError("Malformed <LEDGERBAL> block", {
          code: "OFX_TRUNCATED_FIELD",
        });
      }
      const balAmtRaw = getXmlText(stmtRs.LEDGERBAL.BALAMT);
      const dtAsOfRaw = getXmlText(stmtRs.LEDGERBAL.DTASOF);
      if (!balAmtRaw || !dtAsOfRaw) {
        throw new ImportValidationError(
          "OFX <LEDGERBAL> is missing required <BALAMT> or <DTASOF>",
          { code: "OFX_TRUNCATED_FIELD" },
        );
      }
      const balMinor = parseOfxAmount(balAmtRaw, stmtCurrency, "LEDGERBAL/BALAMT");
      const balDate = parseOfxDate(dtAsOfRaw, "LEDGERBAL/DTASOF");
      lastClosingBalance = {
        money: { minor: balMinor, currency: stmtCurrency },
        date: balDate,
      };
    }

    const tranList = stmtRs.BANKTRANLIST;
    if (tranList !== undefined) {
      if (!isXmlRecord(tranList)) {
        throw new ImportValidationError("Malformed <BANKTRANLIST> block", {
          code: "OFX_TRUNCATED_FIELD",
        });
      }
      const dtStart = getXmlText(tranList.DTSTART);
      if (dtStart) {
        parseOfxDate(dtStart, "BANKTRANLIST/DTSTART");
      }
      const dtEnd = getXmlText(tranList.DTEND);
      if (dtEnd) {
        parseOfxDate(dtEnd, "BANKTRANLIST/DTEND");
      }

      const transactions = asXmlArray(tranList.STMTTRN);
      for (let i = 0; i < transactions.length; i += 1) {
        if (rows.length + 1 > maxRows) {
          throw new ImportLimitError(
            `Statement row count exceeds maximum allowed limit of ${maxRows}`,
            {
              statusCode: 413,
              code: "IMPORT_TOO_MANY_ROWS",
              details: { rows: rows.length + 1, maxRows },
            },
          );
        }

        const trn = transactions[i];
        if (!isXmlRecord(trn)) {
          throw new ImportValidationError(
            `Malformed OFX <STMTTRN> at index ${i}`,
            { code: "OFX_TRUNCATED_FIELD", details: { index: i } },
          );
        }

        const fitid = getXmlText(trn.FITID);
        const trnamtRaw = getXmlText(trn.TRNAMT);
        const dtpostedRaw = getXmlText(trn.DTPOSTED);

        if (!fitid || !trnamtRaw || !dtpostedRaw) {
          throw new ImportValidationError(
            `Truncated OFX <STMTTRN> at index ${i}: missing required FITID, TRNAMT, or DTPOSTED`,
            {
              code: "OFX_TRUNCATED_FIELD",
              details: {
                index: i,
                hasFitid: Boolean(fitid),
                hasTrnamt: Boolean(trnamtRaw),
                hasDtposted: Boolean(dtpostedRaw),
              },
            },
          );
        }

        let txCurrency: Currency = stmtCurrency;
        if (trn.CURRENCY !== undefined) {
          if (!isXmlRecord(trn.CURRENCY)) {
            throw new ImportValidationError(
              `Malformed <CURRENCY> block in <STMTTRN> at index ${i}`,
              { code: "OFX_INVALID_FORMAT", details: { index: i } },
            );
          }
          const curSym = getXmlText(trn.CURRENCY.CURSYM);
          if (!curSym) {
            throw new ImportValidationError(
              `Missing <CURSYM> inside <CURRENCY> in <STMTTRN> at index ${i}`,
              { code: "OFX_TRUNCATED_FIELD", details: { index: i } },
            );
          }
          const curRate = getXmlText(trn.CURRENCY.CURRATE);
          if (curRate && !OFX_POSITIVE_RATE_RE.test(curRate)) {
            throw new ImportValidationError(
              `Invalid <CURRATE> "${curRate}" in <STMTTRN> at index ${i}`,
              { code: "OFX_INVALID_FORMAT", details: { index: i, curRate } },
            );
          }
          try {
            txCurrency = normalizeCurrency(curSym);
          } catch (err) {
            throw new ImportValidationError(
              `Unsupported per-transaction OFX currency "${curSym}"`,
              {
                code: "OFX_UNSUPPORTED_CURRENCY",
                details: { index: i, currency: curSym },
                cause: err,
              },
            );
          }
        }

        const booked = parseOfxDate(dtpostedRaw, "STMTTRN/DTPOSTED");
        const dtuserRaw = getXmlText(trn.DTUSER);
        const occurred = dtuserRaw
          ? parseOfxDate(dtuserRaw, "STMTTRN/DTUSER")
          : null;
        const amountMinor = parseOfxAmount(
          trnamtRaw,
          txCurrency,
          "STMTTRN/TRNAMT",
        );

        let payee = getXmlText(trn.NAME) ?? "";
        if (!payee && isXmlRecord(trn.PAYEE)) {
          payee = getXmlText(trn.PAYEE.NAME) ?? "";
        }
        const memo = getXmlText(trn.MEMO) ?? "";
        const title = memo || payee;

        rows.push({
          sourceId: fitid,
          booked,
          occurred,
          amount: {
            minor: amountMinor,
            currency: txCurrency,
          },
          payee,
          title,
        });
      }
    }
  }

  return {
    version,
    rows,
    ...(primaryAccountId !== undefined ? { accountId: primaryAccountId } : {}),
    currency: primaryCurrency!,
    ...(lastClosingBalance !== undefined
      ? { closingBalance: lastClosingBalance }
      : {}),
  };
}

/**
 * Maps an already preflighted + `fast-xml-parser` parsed OFX 2.x XML document.
 */
export function parseOfx2XmlFromParsed(
  preflight: XmlPreflightResult,
  parsed: Record<string, unknown>,
  maxRows: number = MAX_IMPORT_ROWS,
): OfxStatementResult {
  if (preflight.rootLocalName !== "OFX") {
    throw new ImportValidationError(
      `Unsupported XML root element <${preflight.rootLocalName}> for OFX 2.x statement`,
      {
        code: "IMPORT_UNSUPPORTED_NAMESPACE",
        details: {
          rootElement: preflight.rootLocalName,
          namespace: preflight.rootNamespace,
        },
      },
    );
  }

  if (!ALLOWED_OFX_XML_NAMESPACES.has(preflight.rootNamespace)) {
    throw new ImportValidationError(
      `Unsupported XML namespace "${preflight.rootNamespace}" on <OFX>`,
      {
        code: "IMPORT_UNSUPPORTED_NAMESPACE",
        details: { namespace: preflight.rootNamespace },
      },
    );
  }

  for (const ns of preflight.elementNamespaces) {
    if (ns !== preflight.rootNamespace) {
      throw new ImportValidationError(
        `Foreign XML namespace "${ns}" is not allowed inside OFX 2.x statement`,
        {
          code: "IMPORT_UNSUPPORTED_NAMESPACE",
          details: { namespace: ns },
        },
      );
    }
  }

  return mapOfxTreeToStatement(parsed, "2.x", maxRows);
}

/**
 * Parses either OFX 2.x (XML) or OFX 1.x (SGML Bank Profile) into detailed
 * statement metadata and `BankRow[]`.
 */
export function parseOfxDetailed(
  bytes: Uint8Array,
  maxRows: number = MAX_IMPORT_ROWS,
): OfxStatementResult {
  assertImportSize(bytes);

  // Skip leading ASCII whitespace (after optional UTF-8 BOM) to distinguish OFX 1.x SGML header vs OFX 2.x XML
  let start = 0;
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    start = 3;
  }
  let firstNonWs = start;
  while (firstNonWs < bytes.byteLength) {
    const b = bytes[firstNonWs]!;
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      break;
    }
    firstNonWs += 1;
  }
  const peekLen = Math.min(bytes.byteLength - firstNonWs, 64);
  let trimmedPeek = "";
  for (let i = 0; i < peekLen; i += 1) {
    const b = bytes[firstNonWs + i]!;
    trimmedPeek += b < 0x80 ? String.fromCharCode(b) : " ";
  }

  if (/^OFXHEADER\s*:/i.test(trimmedPeek)) {
    const { body } = decodeOfx1SgmlBytes(bytes);
    const sgmlTree = parseOfx1SgmlBody(body, MAX_XML_DEPTH);
    return mapOfxTreeToStatement(sgmlTree, "1.x", maxRows);
  }

  const { preflight, parsed } = parseSafeXmlBytes(bytes, MAX_XML_DEPTH);
  return parseOfx2XmlFromParsed(preflight, parsed, maxRows);
}

export function parseOfx(bytes: Uint8Array): BankRow[] {
  return parseOfxDetailed(bytes).rows;
}
