import {
  type Entry,
  ERR_AMBIGUOUS_ARCHIVE,
  ERR_CODEC_OUT_OF_MEMORY,
  ERR_DUPLICATED_NAME,
  ERR_ENCRYPTED,
  ERR_ENCRYPTED_CENTRAL_DIRECTORY,
  ERR_INVALID_UNCOMPRESSED_SIZE,
  ERR_OVERLAPPING_ENTRY,
  ERR_UNSAFE_FILENAME,
  type FileEntry,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "@zip.js/zip.js";
import { CsvError, parse as parseCsvSync } from "csv-parse/sync";
import {
  InvalidInputError,
  InvalidSpreadsheetError,
  readSheet,
  SheetNotFoundError,
} from "read-excel-file/node";
import type { Grid } from "@tresorium/core";
import {
  assertGridBounds,
  assertImportSize,
  assertSafeZipEntryPath,
  ImportLimitError,
  ImportValidationError,
  MAX_CSV_RECORD_SIZE,
  MAX_DECOMPRESSED_BYTES,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_COLS,
  MAX_IMPORT_ROWS,
  MAX_XML_DEPTH,
  MAX_ZIP_ENTRIES,
  PARSE_TIMEOUT_MS,
  runIsolatedParser,
  WORKER_MAX_OLD_SPACE_MB,
} from "./limits.js";
import { parseStrictXmlAttributes } from "./xml.js";

export type SupportedCsvEncoding =
  | "utf-8"
  | "windows-1250"
  | "iso-8859-2"
  | "auto";

export type SupportedCsvDelimiter = "," | ";" | "\t" | "|";

export interface ReadGridOptions {
  readonly delimiter?: SupportedCsvDelimiter;
  readonly sheet?: number | string;
  readonly maxBytes?: number;
  readonly maxRows?: number;
  readonly maxCols?: number;
  readonly maxDecompressedBytes?: number;
  readonly maxZipEntries?: number;
  readonly timeoutMs?: number;
  readonly maxOldSpaceMb?: number;
}

interface ParseGridWorkerMeta {
  readonly encoding: SupportedCsvEncoding;
  readonly delimiter?: SupportedCsvDelimiter;
  readonly sheet?: number | string;
  readonly maxBytes: number;
  readonly maxRows: number;
  readonly maxCols: number;
  readonly maxDecompressedBytes: number;
  readonly maxZipEntries: number;
}

const MAX_XML_TAG_LENGTH = 64 * 1024;

// Magic byte signatures
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // %PDF-
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const; // Legacy .xls / OLE2
const ZIP_LOCAL_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const; // PK\x03\x04
const ZIP_EMPTY_MAGIC = [0x50, 0x4b, 0x05, 0x06] as const; // PK\x05\x06
const ZIP_SPANNED_MAGIC = [0x50, 0x4b, 0x07, 0x08] as const; // PK\x07\x08

const FORBIDDEN_BINARY_MAGICS: ReadonlyArray<readonly number[]> = [
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38], // GIF8
  [0x1f, 0x8b], // GZIP
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00], // SQLite
];

// Legacy Excel BIFF2/3/4 BOF stream signatures (pre-OLE2 .xls)
const LEGACY_BIFF_MAGICS: ReadonlyArray<readonly number[]> = [
  [0x09, 0x00, 0x04, 0x00],
  [0x09, 0x02, 0x06, 0x00],
  [0x09, 0x04, 0x06, 0x00],
  [0x09, 0x08, 0x08, 0x00],
];

const FORBIDDEN_MACRO_PATH_RE =
  /(?:^|\/)(?:vbaproject[^/]*\.bin|vbadata\.xml)$|^xl\/(?:(?:intl)?macrosheets|dialogsheets)\//i;
const FORBIDDEN_FORMULA_PATH_RE = /(?:^|\/)calcchain\.xml$/i;
const FORBIDDEN_EXTERNAL_PATH_RE =
  /^xl\/(?:externallinks\/|connections\.xml$|querytables\/)/i;
const FORBIDDEN_EMBEDDING_PATH_RE =
  /^xl\/(?:embeddings|activex|ctrlprops)\//i;

const DOCTYPE_OR_ENTITY_RE = /<!(?:DOCTYPE|ENTITY)\b/i;
const EXTERNAL_URI_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\\\\)/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MACRO_CONTENT_TYPE_RE =
  /macroenabled|vbaproject|vbadata|macrosheet|excel\.sheet\.macro|excel\.template\.macro/i;
const FORMULA_CONTENT_TYPE_RE = /calcchain/i;
const EXTERNAL_CONTENT_TYPE_RE = /externallink/i;
const EMBEDDED_CONTENT_TYPE_RE = /activex|oleobject/i;
const MACRO_REL_TYPE_RE = /vbaproject|macrosheet|macroenabled/i;
const FORMULA_REL_TYPE_RE = /calcchain/i;
const EXTERNAL_REL_TYPE_RE =
  /externallink|attachedtemplate|hyperlink|oleobject|activex|control/i;

// Strict OOXML uppercase column letters only (matching read-excel-file's ASCII 'A'..'Z' math)
const CELL_REF_RE = /^([A-Z]{1,3})(\d+)$/;

function startsWithMagic(
  bytes: Uint8Array,
  magic: readonly number[],
  offset = 0,
): boolean {
  if (bytes.byteLength < offset + magic.length) {
    return false;
  }
  for (let i = 0; i < magic.length; i += 1) {
    if (bytes[offset + i] !== magic[i]) {
      return false;
    }
  }
  return true;
}

export function normalizeCsvEncoding(encoding: string): SupportedCsvEncoding {
  if (typeof encoding !== "string") {
    throw new ImportValidationError("Encoding must be a string", {
      code: "IMPORT_UNSUPPORTED_ENCODING",
    });
  }
  const normalized = encoding.trim().toLowerCase();
  switch (normalized) {
    case "utf-8":
    case "utf8":
      return "utf-8";
    case "windows-1250":
    case "windows1250":
    case "cp1250":
    case "cp-1250":
    case "x-cp1250":
      return "windows-1250";
    case "iso-8859-2":
    case "iso8859-2":
    case "latin2":
    case "latin-2":
      return "iso-8859-2";
    case "auto":
      return "auto";
    default:
      throw new ImportValidationError(
        `Unsupported text encoding "${encoding}". Supported encodings: utf-8, windows-1250 (cp1250), iso-8859-2, auto.`,
        {
          code: "IMPORT_UNSUPPORTED_ENCODING",
          details: { encoding },
        },
      );
  }
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      }
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      }
      switch (named) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default:
          return match;
      }
    },
  );
}

function parseExcelColumnLetters(letters: string): number {
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.charCodeAt(i);
    if (code < 65 || code > 90) {
      return -1;
    }
    col = col * 26 + (code - 64); // 'A' = 1
  }
  return col;
}

interface ParsedAttributeOccurrence {
  readonly rawName: string;
  readonly value: string;
}

type ParsedAttributeMap = Map<string, ParsedAttributeOccurrence[]>;

/**
 * Parses XML start-tag attributes while:
 * - Skipping `xmlns` / `xmlns:*` namespace declarations so they can never shadow attributes.
 * - Preserving EVERY occurrence of each lowercase local attribute name so trailing
 *   prefixed or duplicate attributes can never overwrite earlier security-checked attributes.
 */
function parseTagAttributes(rawAttrs: string): ParsedAttributeMap {
  const attrs: ParsedAttributeMap = new Map();
  const parsed = parseStrictXmlAttributes(rawAttrs, {
    errorCode: "IMPORT_INVALID_XLSX",
    allowUnicodeNames: true,
    decodeEntities: false,
  });
  for (const { rawName, value } of parsed) {
    const rawLower = rawName.toLowerCase();
    if (rawLower === "xmlns" || rawLower.startsWith("xmlns:")) {
      continue;
    }
    const colonIdx = rawName.indexOf(":");
    const localName = (
      colonIdx >= 0 ? rawName.slice(colonIdx + 1) : rawName
    ).toLowerCase();
    const existing = attrs.get(localName);
    if (existing) {
      existing.push({ rawName, value });
    } else {
      attrs.set(localName, [{ rawName, value }]);
    }
  }
  return attrs;
}

function assertNoDuplicateLocalAttributes(
  attrs: ParsedAttributeMap,
  tagName: string,
  entryPath: string,
): void {
  for (const [localName, occurrences] of attrs.entries()) {
    if (occurrences.length > 1) {
      throw new ImportValidationError(
        `Duplicate or shadowed attribute "${localName}" on <${tagName}> in "${entryPath}"`,
        { code: "IMPORT_INVALID_XLSX", details: { tagName, attribute: localName } },
      );
    }
  }
}

function resolveRelsBaseDir(relsPath: string): string {
  // e.g. "_rels/.rels" -> ""
  // e.g. "xl/_rels/workbook.xml.rels" -> "xl/"
  // e.g. "xl/worksheets/_rels/sheet1.xml.rels" -> "xl/worksheets/"
  const normalized = relsPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("_rels/");
  if (idx <= 0) {
    return "";
  }
  return normalized.slice(0, idx);
}

function assertSafeRelativeRelsTarget(relsPath: string, target: string): void {
  if (CONTROL_CHAR_RE.test(target)) {
    throw new ImportValidationError(
      `Relationship target contains forbidden control characters in "${relsPath}"`,
      { code: "IMPORT_EXTERNAL_REL_FORBIDDEN" },
    );
  }
  const trimmed = target.trim();
  if (trimmed.length === 0) {
    return;
  }
  if (trimmed.includes(":") || EXTERNAL_URI_RE.test(trimmed)) {
    throw new ImportValidationError(
      `External relationship target is forbidden: "${trimmed}"`,
      { code: "IMPORT_EXTERNAL_REL_FORBIDDEN" },
    );
  }
  if (trimmed.includes("\\")) {
    throw new ImportValidationError(
      `Unsafe relationship target path: "${trimmed}"`,
      { code: "IMPORT_ZIP_PATH_TRAVERSAL" },
    );
  }
  if (trimmed.startsWith("/")) {
    const stripped = trimmed.slice(1);
    if (stripped.split("/").some((seg) => seg === "..")) {
      throw new ImportValidationError(
        `Relationship target escapes archive root: "${trimmed}"`,
        { code: "IMPORT_ZIP_PATH_TRAVERSAL" },
      );
    }
    return;
  }
  const baseSegments = resolveRelsBaseDir(relsPath)
    .split("/")
    .filter((seg) => seg.length > 0);
  const targetSegments = trimmed.split("/");
  for (const seg of targetSegments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (baseSegments.length === 0) {
        throw new ImportValidationError(
          `Relationship target escapes archive root: "${trimmed}"`,
          { code: "IMPORT_ZIP_PATH_TRAVERSAL" },
        );
      }
      baseSegments.pop();
    } else {
      baseSegments.push(seg);
    }
  }
}

type XmlEntryKind = "contentTypes" | "rels" | "xml";
type ScannerState = "TEXT" | "TAG" | "COMMENT" | "CDATA" | "PI";

/**
 * Constant-memory streaming security scanner for OOXML `.xml` and `.rels` entries.
 * Validates:
 * - UTF-8 / UTF-16 BOM decoding (rejects NUL bytes & invalid encodings)
 * - No `<!DOCTYPE` or `<!ENTITY` declarations anywhere (even split across chunks)
 * - XML nesting depth <= `MAX_XML_DEPTH` (32)
 * - No macros/VBA/ActiveX/OLE objects/external links/web queries
 * - No external relationships (`TargetMode="External"`, URI schemes, path escapes)
 * - No spreadsheet formulas (`<f>`, `<x:f>`, self-closing `<f/>`)
 * - Row/column indices strictly within `maxRows` and `maxCols` BEFORE `read-excel-file` allocates
 */
class OoxmlSecurityScanner {
  private readonly entryPath: string;
  private readonly entryKind: XmlEntryKind;
  private readonly maxRows: number;
  private readonly maxCols: number;

  private bomBuffer: Uint8Array = new Uint8Array(0);
  private decoder: TextDecoder | null = null;
  private rawTail = "";

  private state: ScannerState = "TEXT";
  private pending = "";
  private tagBuffer = "";
  private depth = 0;

  public sawWorksheet = false;
  private sheetDataCount = 0;
  private sheetDataDepth = 0;
  private seenRowCount = 0;
  private currentRowIndex = 0;
  private currentColIndex = 0;

  constructor(
    entryPath: string,
    maxRows: number,
    maxCols: number,
  ) {
    this.entryPath = entryPath;
    const lower = entryPath.toLowerCase();
    if (lower === "[content_types].xml") {
      this.entryKind = "contentTypes";
    } else if (lower.endsWith(".rels")) {
      this.entryKind = "rels";
    } else {
      this.entryKind = "xml";
    }
    this.maxRows = maxRows;
    this.maxCols = maxCols;
  }

  public push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;

    let bytesToDecode: Uint8Array;
    if (this.decoder === null) {
      const merged = new Uint8Array(this.bomBuffer.byteLength + chunk.byteLength);
      merged.set(this.bomBuffer, 0);
      merged.set(chunk, this.bomBuffer.byteLength);
      if (merged.byteLength < 3) {
        this.bomBuffer = merged;
        return;
      }
      bytesToDecode = this.initializeDecoder(merged);
      this.bomBuffer = new Uint8Array(0);
    } else {
      bytesToDecode = chunk;
    }

    if (bytesToDecode.byteLength === 0) return;
    let decoded: string;
    try {
      decoded = this.decoder!.decode(bytesToDecode, { stream: true });
    } catch {
      throw new ImportValidationError(
        `Invalid character encoding in OOXML entry "${this.entryPath}"`,
        { code: "IMPORT_INVALID_XLSX" },
      );
    }
    if (decoded.length > 0) {
      this.scanText(decoded);
    }
  }

  public finish(): void {
    if (this.decoder === null) {
      const bytesToDecode = this.initializeDecoder(this.bomBuffer);
      this.bomBuffer = new Uint8Array(0);
      if (bytesToDecode.byteLength > 0) {
        let decoded: string;
        try {
          decoded = this.decoder!.decode(bytesToDecode, { stream: true });
        } catch {
          throw new ImportValidationError(
            `Invalid character encoding in OOXML entry "${this.entryPath}"`,
            { code: "IMPORT_INVALID_XLSX" },
          );
        }
        if (decoded.length > 0) {
          this.scanText(decoded);
        }
      }
    }
    let tail: string;
    try {
      tail = this.decoder!.decode();
    } catch {
      throw new ImportValidationError(
        `Truncated character encoding in OOXML entry "${this.entryPath}"`,
        { code: "IMPORT_INVALID_XLSX" },
      );
    }
    if (tail.length > 0) {
      this.scanText(tail);
    }
    if (this.pending.length > 0) {
      // Flush any trailing partial '<...' sequence as plain text check
      const combined = this.rawTail + this.pending;
      if (DOCTYPE_OR_ENTITY_RE.test(combined)) {
        throw new ImportValidationError(
          `XML DOCTYPE/ENTITY declaration is forbidden in "${this.entryPath}"`,
          { code: "IMPORT_XML_DOCTYPE_FORBIDDEN" },
        );
      }
      this.pending = "";
    }
  }

  private initializeDecoder(initialBytes: Uint8Array): Uint8Array {
    if (
      initialBytes.byteLength >= 3 &&
      initialBytes[0] === 0xef &&
      initialBytes[1] === 0xbb &&
      initialBytes[2] === 0xbf
    ) {
      this.decoder = new TextDecoder("utf-8", { fatal: true });
      return initialBytes.subarray(3);
    }
    if (
      initialBytes.byteLength >= 2 &&
      initialBytes[0] === 0xff &&
      initialBytes[1] === 0xfe
    ) {
      this.decoder = new TextDecoder("utf-16le", { fatal: true });
      return initialBytes.subarray(2);
    }
    if (
      initialBytes.byteLength >= 2 &&
      initialBytes[0] === 0xfe &&
      initialBytes[1] === 0xff
    ) {
      this.decoder = new TextDecoder("utf-16be", { fatal: true });
      return initialBytes.subarray(2);
    }
    this.decoder = new TextDecoder("utf-8", { fatal: true });
    return initialBytes;
  }

  private scanText(text: string): void {
    if (text.includes("\u0000")) {
      throw new ImportValidationError(
        `NUL byte forbidden in OOXML entry "${this.entryPath}"`,
        { code: "IMPORT_INVALID_XLSX" },
      );
    }

    const doctypeWindow = this.rawTail + text;
    if (DOCTYPE_OR_ENTITY_RE.test(doctypeWindow)) {
      throw new ImportValidationError(
        `XML DOCTYPE/ENTITY declaration is forbidden in "${this.entryPath}"`,
        { code: "IMPORT_XML_DOCTYPE_FORBIDDEN" },
      );
    }
    this.rawTail = doctypeWindow.slice(-16);

    const input = this.pending + text;
    this.pending = "";
    let i = 0;

    while (i < input.length) {
      if (this.state === "TEXT") {
        const lt = input.indexOf("<", i);
        if (lt === -1) {
          return;
        }
        const rem = input.length - lt;
        // Wait for enough characters to distinguish `<!--`, `<![CDATA[`, `<?`, `<!`
        if (rem < 9) {
          const probe = input.slice(lt);
          if (
            "<!--".startsWith(probe) ||
            "<![CDATA[".startsWith(probe) ||
            "<?".startsWith(probe) ||
            "<!".startsWith(probe)
          ) {
            this.pending = probe;
            return;
          }
        }
        if (input.startsWith("<!--", lt)) {
          this.state = "COMMENT";
          i = lt + 4;
        } else if (input.startsWith("<![CDATA[", lt)) {
          this.state = "CDATA";
          i = lt + 9;
        } else if (input.startsWith("<?", lt)) {
          this.state = "PI";
          i = lt + 2;
        } else {
          this.state = "TAG";
          this.tagBuffer = "";
          i = lt + 1;
        }
      } else if (this.state === "COMMENT") {
        const end = input.indexOf("-->", i);
        if (end === -1) {
          this.pending = input.slice(Math.max(i, input.length - 2));
          return;
        }
        this.state = "TEXT";
        i = end + 3;
      } else if (this.state === "CDATA") {
        const end = input.indexOf("]]>", i);
        if (end === -1) {
          this.pending = input.slice(Math.max(i, input.length - 2));
          return;
        }
        this.state = "TEXT";
        i = end + 3;
      } else if (this.state === "PI") {
        const end = input.indexOf("?>", i);
        if (end === -1) {
          this.pending = input.slice(Math.max(i, input.length - 1));
          return;
        }
        this.state = "TEXT";
        i = end + 2;
      } else {
        // state === "TAG"
        // Scan for closing '>' outside quoted attribute values
        let quote: string | null = null;
        // Recover active quote state if tag spanned chunks
        if (this.tagBuffer.length > 0) {
          for (let q = 0; q < this.tagBuffer.length; q += 1) {
            const ch = this.tagBuffer[q];
            if (quote === null && (ch === '"' || ch === "'")) {
              quote = ch;
            } else if (quote !== null && ch === quote) {
              quote = null;
            }
          }
        }
        let closeIdx = -1;
        for (let k = i; k < input.length; k += 1) {
          const ch = input[k];
          if (quote === null) {
            if (ch === '"' || ch === "'") {
              quote = ch;
            } else if (ch === ">") {
              closeIdx = k;
              break;
            }
          } else if (ch === quote) {
            quote = null;
          }
        }

        if (closeIdx === -1) {
          this.tagBuffer += input.slice(i);
          if (this.tagBuffer.length > MAX_XML_TAG_LENGTH) {
            throw new ImportValidationError(
              `XML tag in "${this.entryPath}" exceeds maximum allowed length`,
              { code: "IMPORT_INVALID_XLSX" },
            );
          }
          return;
        }

        this.tagBuffer += input.slice(i, closeIdx);
        if (this.tagBuffer.length > MAX_XML_TAG_LENGTH) {
          throw new ImportValidationError(
            `XML tag in "${this.entryPath}" exceeds maximum allowed length`,
            { code: "IMPORT_INVALID_XLSX" },
          );
        }
        const rawTag = this.tagBuffer;
        this.tagBuffer = "";
        this.state = "TEXT";
        i = closeIdx + 1;

        this.handleTag(rawTag);
      }
    }
  }

  private handleTag(rawTag: string): void {
    const trimmed = rawTag.trim();
    if (trimmed.length === 0) return;

    if (trimmed.startsWith("!")) {
      // Any residual <!DOCTYPE / <!ENTITY declaration
      if (/^!(?:DOCTYPE|ENTITY)\b/i.test(trimmed)) {
        throw new ImportValidationError(
          `XML DOCTYPE/ENTITY declaration is forbidden in "${this.entryPath}"`,
          { code: "IMPORT_XML_DOCTYPE_FORBIDDEN" },
        );
      }
      return;
    }

    if (trimmed.startsWith("/")) {
      const closeName = trimmed.slice(1).trim().split(/\s+/)[0] ?? "";
      const colonIdx = closeName.indexOf(":");
      const localName =
        colonIdx >= 0 ? closeName.slice(colonIdx + 1) : closeName;
      if (this.depth > 0) {
        this.depth -= 1;
      }
      if (localName.toLowerCase() === "sheetdata") {
        if (this.sheetDataDepth === 0) {
          throw new ImportValidationError(
            `Unexpected closing </${localName}> tag in "${this.entryPath}"`,
            { code: "IMPORT_INVALID_XLSX" },
          );
        }
        this.sheetDataDepth -= 1;
      }
      return;
    }

    const selfClosing = trimmed.endsWith("/");
    const body = selfClosing ? trimmed.slice(0, -1).trim() : trimmed;
    const spaceIdx = body.search(/\s/);
    const rawName = spaceIdx === -1 ? body : body.slice(0, spaceIdx);
    const rawAttrs = spaceIdx === -1 ? "" : body.slice(spaceIdx + 1);
    const colonIdx = rawName.indexOf(":");
    const localName = colonIdx >= 0 ? rawName.slice(colonIdx + 1) : rawName;
    const lowerName = localName.toLowerCase();

    if (!selfClosing) {
      this.depth += 1;
      if (this.depth > MAX_XML_DEPTH) {
        throw new ImportValidationError(
          `XML nesting depth in "${this.entryPath}" exceeds maximum of ${MAX_XML_DEPTH}`,
          { code: "IMPORT_XML_DEPTH_EXCEEDED" },
        );
      }
    }

    if (this.entryKind === "contentTypes") {
      if (lowerName === "default" || lowerName === "override") {
        const attrs = parseTagAttributes(rawAttrs);
        for (const occ of attrs.get("contenttype") ?? []) {
          const contentType = decodeXmlEntities(occ.value);
          if (MACRO_CONTENT_TYPE_RE.test(contentType)) {
            throw new ImportValidationError(
              "Macro-enabled Excel workbooks and VBA projects are forbidden",
              { code: "IMPORT_MACRO_FORBIDDEN" },
            );
          }
          if (FORMULA_CONTENT_TYPE_RE.test(contentType)) {
            throw new ImportValidationError(
              "Excel calculation chains / formulas are forbidden",
              { code: "IMPORT_FORMULA_FORBIDDEN" },
            );
          }
          if (EXTERNAL_CONTENT_TYPE_RE.test(contentType)) {
            throw new ImportValidationError(
              "External workbook links are forbidden in Excel imports",
              { code: "IMPORT_EXTERNAL_REL_FORBIDDEN" },
            );
          }
          if (EMBEDDED_CONTENT_TYPE_RE.test(contentType)) {
            throw new ImportValidationError(
              "Embedded OLE/ActiveX objects are forbidden in Excel imports",
              { code: "IMPORT_EMBEDDED_OBJECT_FORBIDDEN" },
            );
          }
        }
        for (const occ of attrs.get("partname") ?? []) {
          const partName = decodeXmlEntities(occ.value).replace(/^\/+/, "");
          if (FORBIDDEN_MACRO_PATH_RE.test(partName)) {
            throw new ImportValidationError(
              "Macro-enabled Excel workbooks and VBA projects are forbidden",
              { code: "IMPORT_MACRO_FORBIDDEN" },
            );
          }
          if (FORBIDDEN_FORMULA_PATH_RE.test(partName)) {
            throw new ImportValidationError(
              "Excel calculation chains / formulas are forbidden",
              { code: "IMPORT_FORMULA_FORBIDDEN" },
            );
          }
          if (FORBIDDEN_EXTERNAL_PATH_RE.test(partName)) {
            throw new ImportValidationError(
              "External workbook links are forbidden in Excel imports",
              { code: "IMPORT_EXTERNAL_REL_FORBIDDEN" },
            );
          }
          if (FORBIDDEN_EMBEDDING_PATH_RE.test(partName)) {
            throw new ImportValidationError(
              "Embedded OLE/ActiveX objects are forbidden in Excel imports",
              { code: "IMPORT_EMBEDDED_OBJECT_FORBIDDEN" },
            );
          }
        }
        assertNoDuplicateLocalAttributes(attrs, localName, this.entryPath);
      }
      return;
    }

    if (this.entryKind === "rels") {
      if (lowerName === "relationship") {
        const attrs = parseTagAttributes(rawAttrs);
        for (const occ of attrs.get("targetmode") ?? []) {
          const targetMode = decodeXmlEntities(occ.value).trim();
          if (targetMode.toLowerCase() === "external") {
            throw new ImportValidationError(
              `External relationship is forbidden in "${this.entryPath}"`,
              { code: "IMPORT_EXTERNAL_REL_FORBIDDEN" },
            );
          }
        }
        for (const occ of attrs.get("type") ?? []) {
          const type = decodeXmlEntities(occ.value);
          if (MACRO_REL_TYPE_RE.test(type)) {
            throw new ImportValidationError(
              "VBA/macro relationships are forbidden in Excel imports",
              { code: "IMPORT_MACRO_FORBIDDEN" },
            );
          }
          if (FORMULA_REL_TYPE_RE.test(type)) {
            throw new ImportValidationError(
              "Excel calculation chain relationships are forbidden",
              { code: "IMPORT_FORMULA_FORBIDDEN" },
            );
          }
          if (EXTERNAL_REL_TYPE_RE.test(type)) {
            throw new ImportValidationError(
              `Forbidden external or active relationship type in "${this.entryPath}"`,
              { code: "IMPORT_EXTERNAL_REL_FORBIDDEN" },
            );
          }
        }
        for (const occ of attrs.get("target") ?? []) {
          const target = decodeXmlEntities(occ.value);
          assertSafeRelativeRelsTarget(this.entryPath, target);
          if (FORBIDDEN_FORMULA_PATH_RE.test(target.replace(/^\/+/, ""))) {
            throw new ImportValidationError(
              "Excel calculation chain relationships are forbidden",
              { code: "IMPORT_FORMULA_FORBIDDEN" },
            );
          }
        }
        assertNoDuplicateLocalAttributes(attrs, localName, this.entryPath);
      }
      return;
    }

    // Standard OOXML `.xml` security checks — NEVER gated on `inSheetData`.
    if (
      lowerName === "externalreferences" ||
      lowerName === "externalreference" ||
      lowerName === "externallinks" ||
      lowerName === "externallink" ||
      lowerName === "ddelink" ||
      lowerName === "olelink" ||
      lowerName === "webpublishing" ||
      lowerName === "webpr" ||
      lowerName === "querytable" ||
      lowerName === "connections"
    ) {
      throw new ImportValidationError(
        `External data, DDE/OLE link, or web query element <${localName}> is forbidden`,
        { code: "IMPORT_EXTERNAL_REL_FORBIDDEN" },
      );
    }

    if (
      lowerName === "oleobjects" ||
      lowerName === "oleobject" ||
      lowerName === "controls" ||
      lowerName === "control" ||
      lowerName === "activex"
    ) {
      throw new ImportValidationError(
        `Embedded object element <${localName}> is forbidden`,
        { code: "IMPORT_EMBEDDED_OBJECT_FORBIDDEN" },
      );
    }

    if (lowerName === "f") {
      throw new ImportValidationError(
        "Formulas are forbidden in imported Excel workbooks. Export static values before importing.",
        { code: "IMPORT_FORMULA_FORBIDDEN" },
      );
    }

    if (localName === "worksheet") {
      this.sawWorksheet = true;
      return;
    }

    if (lowerName === "sheetdata") {
      this.sheetDataCount += 1;
      if (this.sheetDataCount > 1 || this.sheetDataDepth > 0) {
        throw new ImportValidationError(
          `Nested or duplicate <${localName}> element is forbidden in "${this.entryPath}"`,
          { code: "IMPORT_INVALID_XLSX" },
        );
      }
      if (!selfClosing) {
        this.sheetDataDepth += 1;
      }
      return;
    }

    if (localName === "row") {
      this.seenRowCount += 1;
      const attrs = parseTagAttributes(rawAttrs);
      const rOccurrences = attrs.get("r") ?? [];
      let rowNum = this.currentRowIndex + 1;

      if (rOccurrences.length > 0) {
        for (const occ of rOccurrences) {
          const rVal = occ.value;
          if (rVal.length === 0) {
            continue;
          }
          if (!/^\d+$/.test(rVal)) {
            throw new ImportValidationError(
              `Invalid worksheet row number "${rVal}"`,
              { code: "IMPORT_INVALID_XLSX" },
            );
          }
          const parsedRow = Number.parseInt(rVal, 10);
          if (!Number.isSafeInteger(parsedRow) || parsedRow <= 0) {
            throw new ImportValidationError(
              `Invalid worksheet row number "${rVal}"`,
              { code: "IMPORT_INVALID_XLSX" },
            );
          }
          if (parsedRow > this.maxRows) {
            throw new ImportLimitError(
              `Excel worksheet exceeds maximum row limit of ${this.maxRows}`,
              {
                statusCode: 422,
                code: "IMPORT_TOO_MANY_ROWS",
                details: { row: parsedRow, maxRows: this.maxRows },
              },
            );
          }
          rowNum = parsedRow;
        }
      }

      if (rowNum > this.maxRows || this.seenRowCount > this.maxRows) {
        throw new ImportLimitError(
          `Excel worksheet exceeds maximum row limit of ${this.maxRows}`,
          {
            statusCode: 422,
            code: "IMPORT_TOO_MANY_ROWS",
            details: { row: rowNum, maxRows: this.maxRows },
          },
        );
      }

      assertNoDuplicateLocalAttributes(attrs, localName, this.entryPath);
      this.currentRowIndex = rowNum;
      this.currentColIndex = 0;
      return;
    }

    if (localName === "c") {
      const attrs = parseTagAttributes(rawAttrs);
      const rOccurrences = attrs.get("r") ?? [];
      let rowNum = this.currentRowIndex > 0 ? this.currentRowIndex : 1;
      let colNum = this.currentColIndex + 1;

      if (rOccurrences.length > 0) {
        for (const occ of rOccurrences) {
          const rVal = occ.value.trim();
          if (rVal.length === 0) {
            continue;
          }
          const refMatch = CELL_REF_RE.exec(rVal);
          if (!refMatch) {
            throw new ImportValidationError(
              `Invalid worksheet cell address "${occ.value}"`,
              { code: "IMPORT_INVALID_XLSX" },
            );
          }
          const parsedCol = parseExcelColumnLetters(refMatch[1]!);
          const parsedRow = Number.parseInt(refMatch[2]!, 10);
          if (
            parsedCol <= 0 ||
            !Number.isSafeInteger(parsedRow) ||
            parsedRow <= 0
          ) {
            throw new ImportValidationError(
              `Invalid worksheet cell address "${occ.value}"`,
              { code: "IMPORT_INVALID_XLSX" },
            );
          }
          if (parsedRow > this.maxRows) {
            throw new ImportLimitError(
              `Excel worksheet cell row (${parsedRow}) exceeds maximum row limit of ${this.maxRows}`,
              {
                statusCode: 422,
                code: "IMPORT_TOO_MANY_ROWS",
                details: { row: parsedRow, maxRows: this.maxRows },
              },
            );
          }
          if (parsedCol > this.maxCols) {
            throw new ImportLimitError(
              `Excel worksheet cell column (${parsedCol}) exceeds maximum column limit of ${this.maxCols}`,
              {
                statusCode: 422,
                code: "IMPORT_TOO_MANY_COLS",
                details: { col: parsedCol, maxCols: this.maxCols },
              },
            );
          }
          rowNum = parsedRow;
          colNum = parsedCol;
        }
      }

      if (rowNum > this.maxRows) {
        throw new ImportLimitError(
          `Excel worksheet cell row (${rowNum}) exceeds maximum row limit of ${this.maxRows}`,
          {
            statusCode: 422,
            code: "IMPORT_TOO_MANY_ROWS",
            details: { row: rowNum, maxRows: this.maxRows },
          },
        );
      }
      if (colNum > this.maxCols) {
        throw new ImportLimitError(
          `Excel worksheet cell column (${colNum}) exceeds maximum column limit of ${this.maxCols}`,
          {
            statusCode: 422,
            code: "IMPORT_TOO_MANY_COLS",
            details: { col: colNum, maxCols: this.maxCols },
          },
        );
      }

      assertNoDuplicateLocalAttributes(attrs, localName, this.entryPath);
      this.currentRowIndex = Math.max(this.currentRowIndex, rowNum);
      this.currentColIndex = colNum;
    }
  }
}

function mapZipJsError(err: unknown): Error {
  if (err instanceof ImportLimitError || err instanceof ImportValidationError) {
    return err;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message === ERR_UNSAFE_FILENAME || /unsafe filename/i.test(message)) {
    return new ImportValidationError(
      "ZIP archive contains an unsafe entry path",
      { code: "IMPORT_ZIP_PATH_TRAVERSAL", cause: err },
    );
  }
  if (
    message === ERR_OVERLAPPING_ENTRY ||
    message === ERR_INVALID_UNCOMPRESSED_SIZE ||
    message === ERR_CODEC_OUT_OF_MEMORY ||
    /overlapping|invalid uncompressed size/i.test(message)
  ) {
    return new ImportLimitError(
      "ZIP archive failed decompression integrity/bomb check",
      { statusCode: 413, code: "ZIP_BOMB_DETECTED", cause: err },
    );
  }
  if (
    message === ERR_ENCRYPTED ||
    message === ERR_ENCRYPTED_CENTRAL_DIRECTORY ||
    /encrypted/i.test(message)
  ) {
    return new ImportValidationError(
      "Password-protected or encrypted ZIP/XLSX archives are not supported",
      { code: "IMPORT_ZIP_ENCRYPTED", cause: err },
    );
  }
  if (message === ERR_DUPLICATED_NAME) {
    return new ImportValidationError(
      "ZIP archive contains duplicate entry paths",
      { code: "IMPORT_ZIP_DUPLICATE_ENTRY", cause: err },
    );
  }
  if (message === ERR_AMBIGUOUS_ARCHIVE || /ambiguous/i.test(message)) {
    return new ImportValidationError(
      "ZIP archive structure is ambiguous or tampered",
      { code: "IMPORT_ZIP_AMBIGUOUS", cause: err },
    );
  }
  return new ImportValidationError(
    `Invalid or corrupted XLSX/ZIP archive: ${message}`,
    { code: "IMPORT_INVALID_ZIP", cause: err },
  );
}

interface ZipByteRange {
  readonly start: number;
  readonly end: number;
}

function hasDirectoryExternalAttribute(entry: Entry): boolean {
  const extAttr = entry.externalFileAttributes;
  if (typeof extAttr !== "number") {
    return false;
  }
  const unixFileType = (extAttr >>> 16) & 0o170000;
  const isUnixDir = unixFileType === 0o040000;
  const isMsDosDir = (extAttr & 0x10) !== 0;
  return isUnixDir || isMsDosDir;
}

/**
 * Verifies the Local File Header (and optional Data Descriptor) of a Central Directory
 * entry directly against `bytes` and returns its exact `[start, end)` byte range in
 * the raw archive so we can enforce zero-gap contiguity across `[0, directoryOffset)`.
 */
function computeAndVerifyLocalEntryRange(
  bytes: Uint8Array,
  entry: Entry,
): ZipByteRange {
  const offset = entry.offset;
  if (
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset + 30 > bytes.byteLength
  ) {
    throw new ImportValidationError(
      `ZIP entry "${entry.filename}" has out-of-bounds local header offset`,
      { code: "IMPORT_ZIP_AMBIGUOUS" },
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(offset, true) !== 0x04034b50) {
    throw new ImportValidationError(
      `ZIP entry "${entry.filename}" does not point to a valid local file header`,
      { code: "IMPORT_ZIP_AMBIGUOUS" },
    );
  }

  const localFlags = view.getUint16(offset + 6, true);
  const localMethod = view.getUint16(offset + 8, true);
  const localCrc32 = view.getUint32(offset + 14, true);
  const localCompSize = view.getUint32(offset + 18, true);
  const localUncompSize = view.getUint32(offset + 22, true);
  const localNameLen = view.getUint16(offset + 26, true);
  const localExtraLen = view.getUint16(offset + 28, true);

  if ((localFlags & 0x0001) !== 0) {
    throw new ImportValidationError(
      "Encrypted ZIP/XLSX entries are not supported",
      { code: "IMPORT_ZIP_ENCRYPTED" },
    );
  }
  if (localMethod !== entry.compressionMethod) {
    throw new ImportValidationError(
      `ZIP entry "${entry.filename}" local compression method mismatches central directory`,
      { code: "IMPORT_ZIP_AMBIGUOUS" },
    );
  }
  if (
    localNameLen !== entry.rawFilename.byteLength ||
    offset + 30 + localNameLen + localExtraLen > bytes.byteLength
  ) {
    throw new ImportValidationError(
      `ZIP entry "${entry.filename}" local header filename length mismatches central directory`,
      { code: "IMPORT_ZIP_AMBIGUOUS" },
    );
  }
  for (let i = 0; i < localNameLen; i += 1) {
    if (bytes[offset + 30 + i] !== entry.rawFilename[i]) {
      throw new ImportValidationError(
        `ZIP entry "${entry.filename}" local header filename mismatches central directory`,
        { code: "IMPORT_ZIP_AMBIGUOUS" },
      );
    }
  }

  const dataStart = offset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (!Number.isSafeInteger(dataEnd) || dataEnd > bytes.byteLength) {
    throw new ImportValidationError(
      `ZIP entry "${entry.filename}" compressed payload extends past archive EOF`,
      { code: "IMPORT_ZIP_AMBIGUOUS" },
    );
  }

  const hasDataDescriptor = (localFlags & 0x0008) !== 0;
  if (!hasDataDescriptor) {
    const isZip64Sentinel =
      localCompSize === 0xffffffff || localUncompSize === 0xffffffff;
    if (isZip64Sentinel) {
      if (!entry.zip64) {
        throw new ImportValidationError(
          `ZIP entry "${entry.filename}" uses Zip64 sentinel without Zip64 metadata`,
          { code: "IMPORT_ZIP_AMBIGUOUS" },
        );
      }
    } else if (
      localCompSize !== entry.compressedSize ||
      localUncompSize !== entry.uncompressedSize ||
      (typeof entry.crc32 === "number" && localCrc32 !== entry.crc32)
    ) {
      throw new ImportValidationError(
        `ZIP entry "${entry.filename}" local header size/CRC mismatches central directory`,
        { code: "IMPORT_ZIP_AMBIGUOUS" },
      );
    }
    return { start: offset, end: dataEnd };
  }

  // Data descriptor flag (bit 3) is set: local header sizes must be 0 or match CD sizes.
  const validLocalComp =
    localCompSize === 0 ||
    localCompSize === entry.compressedSize ||
    (entry.zip64 && localCompSize === 0xffffffff);
  const validLocalUncomp =
    localUncompSize === 0 ||
    localUncompSize === entry.uncompressedSize ||
    (entry.zip64 && localUncompSize === 0xffffffff);
  if (!validLocalComp || !validLocalUncomp) {
    throw new ImportValidationError(
      `ZIP entry "${entry.filename}" local header sizes conflict with data descriptor`,
      { code: "IMPORT_ZIP_AMBIGUOUS" },
    );
  }

  const sizeFieldBytes = entry.zip64 ? 8 : 4;
  const readDescSize = (pos: number): number =>
    sizeFieldBytes === 8
      ? Number(view.getBigUint64(pos, true))
      : view.getUint32(pos, true);

  // Try signed data descriptor (PK\x07\x08 + crc32 + comp + uncomp)
  const signedLen = 8 + 2 * sizeFieldBytes;
  if (
    dataEnd + signedLen <= bytes.byteLength &&
    view.getUint32(dataEnd, true) === 0x08074b50
  ) {
    const ddCrc = view.getUint32(dataEnd + 4, true);
    const ddComp = readDescSize(dataEnd + 8);
    const ddUncomp = readDescSize(dataEnd + 8 + sizeFieldBytes);
    if (
      (entry.crc32 === undefined || ddCrc === entry.crc32) &&
      ddComp === entry.compressedSize &&
      ddUncomp === entry.uncompressedSize
    ) {
      return { start: offset, end: dataEnd + signedLen };
    }
  }

  // Fallback: unsigned data descriptor (crc32 + comp + uncomp)
  const unsignedLen = 4 + 2 * sizeFieldBytes;
  if (dataEnd + unsignedLen <= bytes.byteLength) {
    const ddCrc = view.getUint32(dataEnd, true);
    const ddComp = readDescSize(dataEnd + 4);
    const ddUncomp = readDescSize(dataEnd + 4 + sizeFieldBytes);
    if (
      (entry.crc32 === undefined || ddCrc === entry.crc32) &&
      ddComp === entry.compressedSize &&
      ddUncomp === entry.uncompressedSize
    ) {
      return { start: offset, end: dataEnd + unsignedLen };
    }
  }

  throw new ImportValidationError(
    `ZIP entry "${entry.filename}" has invalid or mismatched data descriptor`,
    { code: "IMPORT_ZIP_AMBIGUOUS" },
  );
}

function concatUint8Arrays(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 1) {
    return chunks[0]!;
  }
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Single-pass streaming ZIP & OOXML pre-flight audit using `@zip.js/zip.js`.
 *
 * Security guarantees:
 * 1. Decompresses every entry sequentially through a streaming counter capping total
 *    actual decompressed bytes at `maxDecompressedBytes` (50 MiB).
 * 2. Verifies every entry's Local File Header against its Central Directory record and
 *    enforces strict zero-gap byte-range contiguity across `[0, zipReader.directoryOffset)`,
 *    blocking unreferenced Local File Header gap injection and parser differentials.
 * 3. Rejects spoofed directory entries (`entry.directory` or Unix `S_IFDIR` / MS-DOS `0x10`
 *    on non-trailing-`/` or non-zero-byte entries).
 * 4. Repacks ONLY the already-validated, already-decompressed `.xml` and `.rels` entries
 *    into a freshly built STORE-only (`level: 0`, `dataDescriptor: false`) ZIP so
 *    `read-excel-file` never parses raw untrusted ZIP bytes.
 */
async function inspectAndRepackXlsx(
  bytes: Uint8Array,
  meta: ParseGridWorkerMeta,
): Promise<Uint8Array> {
  const zipReader = new ZipReader(new Uint8ArrayReader(bytes), {
    useWebWorkers: false,
    useCompressionStream: true,
    strictness: "strict",
    filenameValidation: "strict",
    checkOverlappingEntry: true,
    checkCrc32: true,
  });

  const cleanZipOutput = new Uint8ArrayWriter();
  const cleanZipWriter = new ZipWriter(cleanZipOutput, {
    useWebWorkers: false,
    useCompressionStream: false,
  });

  let entryCount = 0;
  let totalDecompressedBytes = 0;
  const seenPathsLower = new Set<string>();
  const entryRanges: ZipByteRange[] = [];
  let hasWorkbookXml = false;
  let hasWorksheet = false;

  try {
    for await (const entry of zipReader.getEntriesGenerator({
      strictness: "strict",
      filenameValidation: "strict",
    })) {
      entryCount += 1;
      if (entryCount > meta.maxZipEntries) {
        throw new ImportLimitError(
          `ZIP archive contains more than ${meta.maxZipEntries} entries`,
          {
            statusCode: 422,
            code: "IMPORT_TOO_MANY_ZIP_ENTRIES",
            details: { maxZipEntries: meta.maxZipEntries },
          },
        );
      }

      const safePath = assertSafeZipEntryPath(entry.filename, entry.rawFilename);
      const lowerPath = safePath.toLowerCase();

      if (seenPathsLower.has(lowerPath)) {
        throw new ImportValidationError(
          `ZIP archive contains duplicate entry path: "${safePath}"`,
          { code: "IMPORT_ZIP_DUPLICATE_ENTRY", details: { filename: safePath } },
        );
      }
      seenPathsLower.add(lowerPath);

      if (entry.symlink) {
        throw new ImportValidationError(
          `ZIP archive contains a symbolic link entry: "${safePath}"`,
          { code: "IMPORT_ZIP_SYMLINK_FORBIDDEN", details: { filename: safePath } },
        );
      }
      if (entry.encrypted) {
        throw new ImportValidationError(
          "Encrypted ZIP/XLSX entries are not supported",
          { code: "IMPORT_ZIP_ENCRYPTED", details: { filename: safePath } },
        );
      }

      if (FORBIDDEN_MACRO_PATH_RE.test(lowerPath)) {
        throw new ImportValidationError(
          "Excel workbooks containing VBA macros or macrosheets are forbidden",
          { code: "IMPORT_MACRO_FORBIDDEN", details: { filename: safePath } },
        );
      }
      if (FORBIDDEN_FORMULA_PATH_RE.test(lowerPath)) {
        throw new ImportValidationError(
          "Excel workbooks containing calculation chains / formulas are forbidden",
          { code: "IMPORT_FORMULA_FORBIDDEN", details: { filename: safePath } },
        );
      }
      if (FORBIDDEN_EXTERNAL_PATH_RE.test(lowerPath)) {
        throw new ImportValidationError(
          "Excel workbooks containing external links or queries are forbidden",
          { code: "IMPORT_EXTERNAL_REL_FORBIDDEN", details: { filename: safePath } },
        );
      }
      if (FORBIDDEN_EMBEDDING_PATH_RE.test(lowerPath)) {
        throw new ImportValidationError(
          "Excel workbooks containing embedded OLE/ActiveX objects are forbidden",
          {
            code: "IMPORT_EMBEDDED_OBJECT_FORBIDDEN",
            details: { filename: safePath },
          },
        );
      }

      // Directory spoofing check: reject `entry.directory` or Unix S_IFDIR / MS-DOS 0x10
      // unless the path ends with `/` AND has zero compressed and uncompressed bytes.
      const isDirPath = safePath.endsWith("/");
      const isDirFlagged =
        entry.directory || hasDirectoryExternalAttribute(entry);
      if (isDirPath || isDirFlagged) {
        if (
          !entry.directory ||
          !isDirPath ||
          entry.compressedSize !== 0 ||
          entry.uncompressedSize !== 0
        ) {
          throw new ImportValidationError(
            `Ambiguous or spoofed ZIP directory entry: "${safePath}"`,
            { code: "IMPORT_ZIP_AMBIGUOUS", details: { filename: safePath } },
          );
        }
        entryRanges.push(computeAndVerifyLocalEntryRange(bytes, entry));
        // Never include directory entries in the clean repacked archive.
        continue;
      }

      entryRanges.push(computeAndVerifyLocalEntryRange(bytes, entry));

      const fileEntry = entry as FileEntry;

      // Fast-fail if declared size alone already exceeds remaining decompressed budget.
      // (Spoofed smaller declared sizes are caught below on the REAL decompressed stream.)
      if (
        typeof fileEntry.uncompressedSize === "number" &&
        fileEntry.uncompressedSize >
          meta.maxDecompressedBytes - totalDecompressedBytes
      ) {
        throw new ImportLimitError(
          `Decompressed archive size exceeds maximum allowed limit of ${meta.maxDecompressedBytes} bytes`,
          {
            statusCode: 413,
            code: "ZIP_BOMB_DETECTED",
            details: {
              maxDecompressedBytes: meta.maxDecompressedBytes,
              declaredEntryBytes: fileEntry.uncompressedSize,
            },
          },
        );
      }

      if (lowerPath === "xl/workbook.xml") {
        hasWorkbookXml = true;
      }

      const isXmlOrRels =
        lowerPath.endsWith(".xml") || lowerPath.endsWith(".rels");
      const scanner = isXmlOrRels
        ? new OoxmlSecurityScanner(safePath, meta.maxRows, meta.maxCols)
        : null;

      const entryChunks: Uint8Array[] = [];
      let entryByteLength = 0;

      const abortController = new AbortController();
      let streamFailure: Error | null = null;

      const sink = new WritableStream<Uint8Array>({
        write(chunk) {
          totalDecompressedBytes += chunk.byteLength;
          if (totalDecompressedBytes > meta.maxDecompressedBytes) {
            streamFailure = new ImportLimitError(
              `Decompressed archive stream exceeded maximum allowed limit of ${meta.maxDecompressedBytes} bytes`,
              {
                statusCode: 413,
                code: "ZIP_BOMB_DETECTED",
                details: {
                  maxDecompressedBytes: meta.maxDecompressedBytes,
                  decompressedBytes: totalDecompressedBytes,
                },
              },
            );
            abortController.abort(streamFailure);
            throw streamFailure;
          }
          if (scanner !== null) {
            try {
              scanner.push(chunk);
            } catch (scanErr) {
              streamFailure =
                scanErr instanceof Error ? scanErr : new Error(String(scanErr));
              abortController.abort(streamFailure);
              throw streamFailure;
            }
            if (chunk.byteLength > 0) {
              entryChunks.push(chunk.slice());
              entryByteLength += chunk.byteLength;
            }
          }
        },
        close() {
          if (scanner !== null) {
            scanner.finish();
          }
        },
      });

      try {
        await fileEntry.getData(sink, {
          useWebWorkers: false,
          useCompressionStream: true,
          strictness: "strict",
          checkOverlappingEntry: true,
          checkCrc32: true,
          signal: abortController.signal,
        });
      } catch (entryErr) {
        if (streamFailure !== null) {
          throw streamFailure;
        }
        throw mapZipJsError(entryErr);
      }

      if (scanner?.sawWorksheet) {
        hasWorksheet = true;
      }

      if (isXmlOrRels) {
        const validatedEntryBytes = concatUint8Arrays(entryChunks, entryByteLength);
        entryChunks.length = 0;
        await cleanZipWriter.add(
          safePath,
          new Uint8ArrayReader(validatedEntryBytes),
          {
            level: 0,
            dataDescriptor: false,
          },
        );
      }
    }

    // Strict zero-gap byte-range contiguity across [0, zipReader.directoryOffset)
    const dirOffset = zipReader.directoryOffset;
    if (
      typeof dirOffset !== "number" ||
      !Number.isSafeInteger(dirOffset) ||
      dirOffset <= 0 ||
      dirOffset > bytes.byteLength ||
      entryRanges.length === 0
    ) {
      throw new ImportValidationError(
        "ZIP archive central directory layout is invalid or ambiguous",
        { code: "IMPORT_ZIP_AMBIGUOUS" },
      );
    }

    entryRanges.sort((a, b) => a.start - b.start);
    if (entryRanges[0]!.start !== 0) {
      throw new ImportValidationError(
        "ZIP archive contains unreferenced leading bytes before the first entry",
        { code: "IMPORT_ZIP_AMBIGUOUS" },
      );
    }
    for (let i = 1; i < entryRanges.length; i += 1) {
      if (entryRanges[i]!.start !== entryRanges[i - 1]!.end) {
        throw new ImportValidationError(
          "ZIP archive contains unreferenced gap bytes or overlapping local entries",
          { code: "IMPORT_ZIP_AMBIGUOUS" },
        );
      }
    }
    if (entryRanges[entryRanges.length - 1]!.end !== dirOffset) {
      throw new ImportValidationError(
        "ZIP archive contains unreferenced gap bytes before the central directory",
        { code: "IMPORT_ZIP_AMBIGUOUS" },
      );
    }
  } catch (err) {
    throw mapZipJsError(err);
  } finally {
    try {
      await zipReader.close();
    } catch {
      // ignore close errors during failure unwinding
    }
  }

  if (!hasWorkbookXml || !hasWorksheet) {
    throw new ImportValidationError(
      "ZIP archive is not a valid Excel (.xlsx) workbook",
      { code: "IMPORT_NOT_XLSX" },
    );
  }

  await cleanZipWriter.close();
  return cleanZipOutput.getData();
}

function formatExcelDateCell(value: Date): string {
  const ms = value.getTime();
  if (!Number.isFinite(ms)) {
    throw new ImportValidationError("Excel workbook contains an invalid date cell", {
      code: "IMPORT_INVALID_XLSX",
    });
  }
  const zdt = Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO("UTC");
  const datePart = zdt.toPlainDate().toString();
  if (
    zdt.hour === 0 &&
    zdt.minute === 0 &&
    zdt.second === 0 &&
    zdt.millisecond === 0
  ) {
    return datePart;
  }
  return zdt.toInstant().toString();
}

function stringifyExcelCell(cell: unknown): string {
  if (cell === null || cell === undefined) {
    return "";
  }
  if (typeof cell === "string") {
    return cell;
  }
  if (cell instanceof Date) {
    return formatExcelDateCell(cell);
  }
  if (typeof cell === "boolean") {
    return cell ? "TRUE" : "FALSE";
  }
  return String(cell);
}

async function parseXlsxSecure(
  bytes: Uint8Array,
  meta: ParseGridWorkerMeta,
): Promise<Grid> {
  const cleanXlsxZip = await inspectAndRepackXlsx(bytes, meta);

  let rawRows: unknown[][];
  try {
    rawRows = await readSheet<string>(
      Buffer.from(
        cleanXlsxZip.buffer,
        cleanXlsxZip.byteOffset,
        cleanXlsxZip.byteLength,
      ),
      meta.sheet ?? 1,
      {
        // Preserve raw lexical digits verbatim without converting through IEEE-754 float64.
        // Digits already rounded by Excel before saving are intentionally NOT fabricated or recovered.
        parseNumber: (value: string) => value,
        trim: false,
        worker: false,
      },
    );
  } catch (err) {
    if (
      err instanceof InvalidInputError ||
      err instanceof InvalidSpreadsheetError ||
      err instanceof SheetNotFoundError
    ) {
      throw new ImportValidationError(
        `Invalid Excel (.xlsx) spreadsheet: ${err.message}`,
        { code: "IMPORT_INVALID_XLSX", cause: err },
      );
    }
    throw err;
  }

  let maxColsSeen = 0;
  const grid: string[][] = new Array(rawRows.length);
  for (let r = 0; r < rawRows.length; r += 1) {
    const rawRow = rawRows[r] ?? [];
    if (rawRow.length > maxColsSeen) {
      maxColsSeen = rawRow.length;
    }
    if (r + 1 > meta.maxRows || maxColsSeen > meta.maxCols) {
      assertGridBounds(r + 1, maxColsSeen, meta);
    }
    const row = new Array<string>(rawRow.length);
    for (let c = 0; c < rawRow.length; c += 1) {
      row[c] = stringifyExcelCell(rawRow[c]);
    }
    grid[r] = row;
  }

  assertGridBounds(grid.length, maxColsSeen, meta);
  return grid;
}

function decodeCsvBytes(
  bytes: Uint8Array,
  encoding: SupportedCsvEncoding,
): string {
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] === 0x00) {
      throw new ImportValidationError(
        "Binary NUL bytes are not allowed in CSV text imports",
        { code: "IMPORT_BINARY_CONTENT_FORBIDDEN" },
      );
    }
  }

  const hasUtf8Bom =
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf;

  const stripLeadingBom = (text: string): string =>
    text.startsWith("\uFEFF") ? text.slice(1) : text;

  if (encoding === "auto") {
    if (hasUtf8Bom) {
      try {
        return stripLeadingBom(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
      } catch {
        throw new ImportValidationError(
          "CSV file starts with a UTF-8 BOM but contains invalid UTF-8 bytes",
          { code: "IMPORT_INVALID_ENCODING", details: { encoding } },
        );
      }
    }
    try {
      return stripLeadingBom(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
    } catch {
      try {
        return new TextDecoder("windows-1250", { fatal: true }).decode(bytes);
      } catch {
        throw new ImportValidationError(
          "CSV bytes could not be decoded as UTF-8 or Windows-1250",
          { code: "IMPORT_INVALID_ENCODING", details: { encoding } },
        );
      }
    }
  }

  try {
    const decoded = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return encoding === "utf-8" ? stripLeadingBom(decoded) : decoded;
  } catch {
    throw new ImportValidationError(
      `CSV bytes are not valid ${encoding}`,
      { code: "IMPORT_INVALID_ENCODING", details: { encoding } },
    );
  }
}

/**
 * Quote-aware Unicode-safe CSV delimiter detector over `,`, `;`, `\t`, and `|`.
 * Ignores delimiters inside `"..."` quoted strings and handles Polish bank CSVs
 * with preamble lines and comma decimal separators cleanly.
 */
export function detectCsvDelimiter(text: string): SupportedCsvDelimiter {
  const candidates: readonly SupportedCsvDelimiter[] = [",", ";", "\t", "|"];
  const countsByCandidate: Record<SupportedCsvDelimiter, number[]> = {
    ",": [],
    ";": [],
    "\t": [],
    "|": [],
  };

  let inQuotes = false;
  let lineHasContent = false;
  let lineCount = 0;
  const lineCounts: Record<SupportedCsvDelimiter, number> = {
    ",": 0,
    ";": 0,
    "\t": 0,
    "|": 0,
  };

  const commitLine = (): void => {
    if (!lineHasContent) return;
    for (const c of candidates) {
      countsByCandidate[c].push(lineCounts[c]);
      lineCounts[c] = 0;
    }
    lineHasContent = false;
    lineCount += 1;
  };

  const maxChars = Math.min(text.length, 64 * 1024);
  for (let i = 0; i < maxChars && lineCount < 30; i += 1) {
    const ch = text[i]!;
    if (ch === '"') {
      if (inQuotes && i + 1 < maxChars && text[i + 1] === '"') {
        i += 1; // escaped quote ""
      } else {
        inQuotes = !inQuotes;
      }
      lineHasContent = true;
    } else if (!inQuotes && (ch === "\n" || ch === "\r")) {
      if (ch === "\r" && i + 1 < maxChars && text[i + 1] === "\n") {
        i += 1;
      }
      commitLine();
    } else {
      if (ch !== " " && ch !== "\t") {
        lineHasContent = true;
      }
      if (!inQuotes) {
        if (ch === ",") {
          lineCounts[","] += 1;
          lineHasContent = true;
        } else if (ch === ";") {
          lineCounts[";"] += 1;
          lineHasContent = true;
        } else if (ch === "\t") {
          lineCounts["\t"] += 1;
          lineHasContent = true;
        } else if (ch === "|") {
          lineCounts["|"] += 1;
          lineHasContent = true;
        }
      }
    }
  }
  commitLine();

  if (lineCount === 0) {
    return ",";
  }

  let best: SupportedCsvDelimiter = ",";
  let bestScore = -1;

  for (const candidate of candidates) {
    const counts = countsByCandidate[candidate];
    const nonZeroLines = counts.filter((n) => n > 0);
    if (nonZeroLines.length === 0) {
      continue;
    }

    // Frequency of the modal non-zero count across sampled lines
    const freq = new Map<number, number>();
    let modalCount = 0;
    let modalFreq = 0;
    for (const n of nonZeroLines) {
      const next = (freq.get(n) ?? 0) + 1;
      freq.set(n, next);
      if (next > modalFreq || (next === modalFreq && n > modalCount)) {
        modalFreq = next;
        modalCount = n;
      }
    }

    const total = nonZeroLines.reduce((acc, n) => acc + n, 0);
    const coverage = nonZeroLines.length / lineCount;
    const consistency = modalFreq / lineCount;
    const score =
      consistency * 1000 + coverage * 500 + Math.min(modalCount, 50) * 10 + Math.min(total, 500) * 0.01;

    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  return best;
}

export interface ParseCsvGridOptions {
  readonly delimiter?: SupportedCsvDelimiter;
  readonly maxRows?: number;
  readonly maxCols?: number;
}

/**
 * Synchronously parses an already-decoded CSV string into a `Grid` using
 * bounded RFC-4180 parsing (`csv-parse/sync`) and NUL-byte / row / column caps.
 */
export function parseCsvTextToGrid(
  text: string,
  options: ParseCsvGridOptions = {},
): Grid {
  if (typeof text !== "string") {
    throw new ImportValidationError("CSV input text must be a string", {
      code: "IMPORT_INVALID_INPUT",
    });
  }
  if (text.includes("\u0000")) {
    throw new ImportValidationError(
      "Binary NUL bytes are not allowed in CSV text imports",
      { code: "IMPORT_BINARY_CONTENT_FORBIDDEN" },
    );
  }
  if (text.length === 0) {
    return [];
  }

  const maxRows = options.maxRows ?? MAX_IMPORT_ROWS;
  const maxCols = options.maxCols ?? MAX_IMPORT_COLS;
  const delimiter = options.delimiter ?? detectCsvDelimiter(text);
  let rowCount = 0;

  try {
    const rows = parseCsvSync(text, {
      delimiter,
      bom: true,
      cast: false,
      relax_column_count: true,
      relax_quotes: false,
      skip_empty_lines: false,
      max_record_size: MAX_CSV_RECORD_SIZE,
      on_record(record: string[]) {
        rowCount += 1;
        if (rowCount > maxRows) {
          throw new ImportLimitError(
            `CSV exceeds maximum row limit of ${maxRows}`,
            {
              statusCode: 422,
              code: "IMPORT_TOO_MANY_ROWS",
              details: { rows: rowCount, maxRows },
            },
          );
        }
        if (record.length > maxCols) {
          throw new ImportLimitError(
            `CSV row ${rowCount} has ${record.length} columns, exceeding maximum of ${maxCols}`,
            {
              statusCode: 422,
              code: "IMPORT_TOO_MANY_COLS",
              details: {
                row: rowCount,
                cols: record.length,
                maxCols,
              },
            },
          );
        }
        return record;
      },
    }) as string[][];

    return rows;
  } catch (err) {
    if (err instanceof ImportLimitError || err instanceof ImportValidationError) {
      throw err;
    }
    if (err instanceof CsvError) {
      throw new ImportValidationError(`Invalid CSV syntax: ${err.message}`, {
        code: "IMPORT_INVALID_CSV",
        details: { csvCode: err.code },
        cause: err,
      });
    }
    throw err;
  }
}

/**
 * Synchronously decodes CSV bytes (`utf-8`, `windows-1250`, `iso-8859-2`, or `auto`)
 * or accepts a string and parses it into a `Grid`.
 */
export function parseCsvGridSync(
  input: Uint8Array | string,
  encoding: string = "utf-8",
  options: ParseCsvGridOptions = {},
): Grid {
  const text =
    typeof input === "string"
      ? input
      : decodeCsvBytes(input, normalizeCsvEncoding(encoding));
  return parseCsvTextToGrid(text, options);
}

function parseCsvSecure(bytes: Uint8Array, meta: ParseGridWorkerMeta): Grid {
  return parseCsvGridSync(bytes, meta.encoding, meta);
}

/**
 * Worker entrypoint executed inside the isolated no-network child process.
 * Detects format strictly from magic bytes (never filenames), enforces all
 * security pre-flight rules, and returns a raw string `Grid`.
 */
export async function __parseGridInWorker(
  bytes: Uint8Array,
  meta: ParseGridWorkerMeta,
): Promise<Grid> {
  assertImportSize(bytes, meta.maxBytes);

  if (bytes.byteLength === 0) {
    return [];
  }

  const bomOffset =
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
      ? 3
      : 0;

  if (
    startsWithMagic(bytes, PDF_MAGIC, 0) ||
    (bomOffset > 0 && startsWithMagic(bytes, PDF_MAGIC, bomOffset))
  ) {
    throw new ImportValidationError(
      "PDF files are not supported for deterministic tabular imports. Export your bank statement as CSV, XLSX, MT940, CAMT.053, or OFX.",
      { code: "UNSUPPORTED_PDF" },
    );
  }

  if (
    startsWithMagic(bytes, OLE2_MAGIC, 0) ||
    LEGACY_BIFF_MAGICS.some((magic) => startsWithMagic(bytes, magic, 0))
  ) {
    throw new ImportValidationError(
      "Legacy binary Excel (.xls / OLE2) files are not supported for security reasons. Open the file in Microsoft Excel or LibreOffice Calc and save/export it as .xlsx or UTF-8 .csv, then import the converted file.",
      {
        code: "LEGACY_XLS_UNSUPPORTED",
        details: {
          conversionInstructions:
            "Convert .xls to .xlsx or UTF-8 .csv locally in Microsoft Excel or LibreOffice Calc before importing.",
        },
      },
    );
  }

  if (
    startsWithMagic(bytes, ZIP_LOCAL_MAGIC, 0) ||
    startsWithMagic(bytes, ZIP_EMPTY_MAGIC, 0) ||
    startsWithMagic(bytes, ZIP_SPANNED_MAGIC, 0)
  ) {
    return parseXlsxSecure(bytes, meta);
  }

  for (const magic of FORBIDDEN_BINARY_MAGICS) {
    if (startsWithMagic(bytes, magic, 0)) {
      throw new ImportValidationError(
        "Unsupported binary file format. Only CSV and XLSX spreadsheets are accepted.",
        { code: "IMPORT_UNSUPPORTED_BINARY" },
      );
    }
  }

  return parseCsvSecure(bytes, meta);
}

/**
 * Safely parses a CSV or XLSX byte buffer into a raw string `Grid` inside an
 * isolated, no-network, memory-capped (256 MiB), timeout-bounded (10 s) child
 * process while preserving lexical numeric digits verbatim.
 */
export async function readGrid(
  bytes: Uint8Array,
  encoding: string = "utf-8",
  options?: ReadGridOptions,
): Promise<Grid> {
  const maxBytes = options?.maxBytes ?? MAX_IMPORT_BYTES;
  const maxRows = options?.maxRows ?? MAX_IMPORT_ROWS;
  const maxCols = options?.maxCols ?? MAX_IMPORT_COLS;
  const maxDecompressedBytes =
    options?.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES;
  const maxZipEntries = options?.maxZipEntries ?? MAX_ZIP_ENTRIES;

  if (!Number.isInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_IMPORT_BYTES) {
    throw new ImportValidationError(
      `maxBytes must be an integer between 1 and ${MAX_IMPORT_BYTES}`,
      { code: "IMPORT_INVALID_LIMIT" },
    );
  }
  if (!Number.isInteger(maxRows) || maxRows <= 0 || maxRows > MAX_IMPORT_ROWS) {
    throw new ImportValidationError(
      `maxRows must be an integer between 1 and ${MAX_IMPORT_ROWS}`,
      { code: "IMPORT_INVALID_LIMIT" },
    );
  }
  if (!Number.isInteger(maxCols) || maxCols <= 0 || maxCols > MAX_IMPORT_COLS) {
    throw new ImportValidationError(
      `maxCols must be an integer between 1 and ${MAX_IMPORT_COLS}`,
      { code: "IMPORT_INVALID_LIMIT" },
    );
  }
  if (
    !Number.isInteger(maxDecompressedBytes) ||
    maxDecompressedBytes <= 0 ||
    maxDecompressedBytes > MAX_DECOMPRESSED_BYTES
  ) {
    throw new ImportValidationError(
      `maxDecompressedBytes must be an integer between 1 and ${MAX_DECOMPRESSED_BYTES}`,
      { code: "IMPORT_INVALID_LIMIT" },
    );
  }
  if (
    !Number.isInteger(maxZipEntries) ||
    maxZipEntries <= 0 ||
    maxZipEntries > MAX_ZIP_ENTRIES
  ) {
    throw new ImportValidationError(
      `maxZipEntries must be an integer between 1 and ${MAX_ZIP_ENTRIES}`,
      { code: "IMPORT_INVALID_LIMIT" },
    );
  }

  assertImportSize(bytes, maxBytes);

  const normalizedEncoding = normalizeCsvEncoding(encoding);

  const workerMeta: ParseGridWorkerMeta = {
    encoding: normalizedEncoding,
    ...(options?.delimiter !== undefined ? { delimiter: options.delimiter } : {}),
    ...(options?.sheet !== undefined ? { sheet: options.sheet } : {}),
    maxBytes,
    maxRows,
    maxCols,
    maxDecompressedBytes,
    maxZipEntries,
  };

  return runIsolatedParser<ParseGridWorkerMeta, Grid>({
    moduleUrl: import.meta.url,
    exportName: "__parseGridInWorker",
    bytes,
    meta: workerMeta,
    maxInputBytes: maxBytes,
    timeoutMs: options?.timeoutMs ?? PARSE_TIMEOUT_MS,
    maxOldSpaceMb: options?.maxOldSpaceMb ?? WORKER_MAX_OLD_SPACE_MB,
  });
}
