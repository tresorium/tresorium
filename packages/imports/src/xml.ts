import { XMLParser } from "fast-xml-parser";
import {
  assertImportSize,
  ImportValidationError,
  MAX_IMPORT_BYTES,
  MAX_XML_DEPTH,
} from "./limits.js";

const MAX_XML_TAG_LENGTH = 64 * 1024;
const DOCTYPE_OR_DTD_RE = /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i;
const XML_NAME_RE = /^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?$/;
const XML_NCNAME_START =
  "A-Za-z_\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}";
const XML_NCNAME_CHAR = `${XML_NCNAME_START}0-9.\\-\\u00B7\\u0300-\\u036F\\u203F-\\u2040`;
const XML_UNICODE_NAME_RE = new RegExp(
  `^[${XML_NCNAME_START}][${XML_NCNAME_CHAR}]*(?::[${XML_NCNAME_START}][${XML_NCNAME_CHAR}]*)?$`,
  "u",
);
const XML_ENCODING_DECL_RE =
  /^\s*<\?xml\b[^>]*\bencoding\s*=\s*(?:"([^"]+)"|'([^']+)')/i;

const XML_NAMESPACE_URI = "http://www.w3.org/XML/1998/namespace";
const XSI_NAMESPACE_URI = "http://www.w3.org/2001/XMLSchema-instance";

const ALLOWED_XML_NS_ATTRS = new Set<string>(["lang", "space"]);
const ALLOWED_XSI_NS_ATTRS = new Set<string>([
  "schemaLocation",
  "noNamespaceSchemaLocation",
  "type",
  "nil",
]);
const ALLOWED_XML_DECL_ATTRS = new Set<string>([
  "version",
  "encoding",
  "standalone",
]);
const ALLOWED_OFX_PI_ATTRS = new Set<string>([
  "OFXHEADER",
  "VERSION",
  "SECURITY",
  "OLDFILEUID",
  "NEWFILEUID",
]);

const CDATA_PROP_NAME = "__tresorium_cdata";

export interface XmlProcessingInstruction {
  readonly target: string;
  readonly body: string;
}

export interface XmlPreflightResult {
  readonly rootTagRaw: string;
  readonly rootLocalName: string;
  readonly rootNamespace: string;
  readonly elementNamespaces: ReadonlySet<string>;
  readonly processingInstructions: readonly XmlProcessingInstruction[];
}

export interface SafeXmlParseResult {
  readonly preflight: XmlPreflightResult;
  readonly parsed: Record<string, unknown>;
  readonly xmlText: string;
}

function isValidXmlCharCodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

/**
 * Decodes ONLY the 5 predefined XML entities (`amp`, `lt`, `gt`, `quot`, `apos`)
 * and valid XML 1.0 numeric character references (`&#...;`, `&#x...;`) in a single
 * non-recursive pass. Immediately rejects any custom/external entity reference
 * (`&xxe;`, `&secret;`, etc.) or malformed bare `&`.
 */
export function decodePredefinedXmlEntities(text: string): string {
  if (!text.includes("&")) {
    return text;
  }

  let out = "";
  let pos = 0;
  while (pos < text.length) {
    const amp = text.indexOf("&", pos);
    if (amp === -1) {
      out += text.slice(pos);
      break;
    }
    out += text.slice(pos, amp);

    const semi = text.indexOf(";", amp + 1);
    if (semi === -1 || semi === amp + 1) {
      throw new ImportValidationError("Malformed XML entity reference", {
        code: "IMPORT_INVALID_XML",
      });
    }

    const body = text.slice(amp + 1, semi);
    if (
      body.includes("&") ||
      body.includes("<") ||
      /\s/.test(body)
    ) {
      throw new ImportValidationError("Malformed XML entity reference", {
        code: "IMPORT_INVALID_XML",
      });
    }

    if (body === "amp") {
      out += "&";
    } else if (body === "lt") {
      out += "<";
    } else if (body === "gt") {
      out += ">";
    } else if (body === "quot") {
      out += '"';
    } else if (body === "apos") {
      out += "'";
    } else if (body.startsWith("#x") || body.startsWith("#X")) {
      const hex = body.slice(2);
      if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) {
        throw new ImportValidationError(
          `Invalid numeric XML character reference "&${body};"`,
          {
            code: "IMPORT_XML_ENTITY_FORBIDDEN",
            details: { entity: body },
          },
        );
      }
      const cp = Number.parseInt(hex, 16);
      if (!isValidXmlCharCodePoint(cp)) {
        throw new ImportValidationError(
          `Forbidden Unicode code point in XML character reference "&${body};"`,
          {
            code: "IMPORT_XML_ENTITY_FORBIDDEN",
            details: { entity: body },
          },
        );
      }
      out += String.fromCodePoint(cp);
    } else if (body.startsWith("#")) {
      const dec = body.slice(1);
      if (!/^[0-9]{1,7}$/.test(dec)) {
        throw new ImportValidationError(
          `Invalid numeric XML character reference "&${body};"`,
          {
            code: "IMPORT_XML_ENTITY_FORBIDDEN",
            details: { entity: body },
          },
        );
      }
      const cp = Number.parseInt(dec, 10);
      if (!isValidXmlCharCodePoint(cp)) {
        throw new ImportValidationError(
          `Forbidden Unicode code point in XML character reference "&${body};"`,
          {
            code: "IMPORT_XML_ENTITY_FORBIDDEN",
            details: { entity: body },
          },
        );
      }
      out += String.fromCodePoint(cp);
    } else {
      throw new ImportValidationError(
        `External or custom XML entity reference "&${body};" is forbidden`,
        {
          code: "IMPORT_XML_ENTITY_FORBIDDEN",
          details: { entity: body },
        },
      );
    }

    pos = semi + 1;
  }

  return out;
}

/**
 * Rejects any DTD / DOCTYPE / ENTITY declaration unconditionally before any
 * XML or SGML parser touches the payload.
 */
export function assertNoDoctypeOrEntity(text: string): void {
  if (DOCTYPE_OR_DTD_RE.test(text)) {
    throw new ImportValidationError(
      "XML DOCTYPE/ENTITY declarations are forbidden",
      { code: "IMPORT_XML_DOCTYPE_FORBIDDEN" },
    );
  }
}

function normalizeDeclaredXmlEncoding(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  switch (normalized) {
    case "utf-8":
    case "utf8":
      return "utf-8";
    case "windows-1250":
    case "cp1250":
    case "cp-1250":
      return "windows-1250";
    case "iso-8859-2":
    case "latin2":
    case "latin-2":
      return "iso-8859-2";
    case "windows-1252":
    case "cp1252":
    case "iso-8859-1":
    case "latin1":
    case "us-ascii":
    case "ascii":
      return "windows-1252";
    default:
      throw new ImportValidationError(
        `Unsupported XML encoding "${raw}"`,
        {
          code: "IMPORT_INVALID_ENCODING",
          details: { encoding: raw },
        },
      );
  }
}

/**
 * Decodes XML bytes with BOM awareness (UTF-8, UTF-16LE, UTF-16BE) and declared
 * XML header encoding support, rejecting NUL bytes and invalid byte sequences.
 */
export function decodeXmlBytes(
  bytes: Uint8Array,
  maxBytes: number = MAX_IMPORT_BYTES,
): string {
  assertImportSize(bytes, maxBytes);

  let decoded: string;
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    for (let i = 3; i < bytes.byteLength; i += 1) {
      if (bytes[i] === 0x00) {
        throw new ImportValidationError(
          "Binary NUL bytes are forbidden in XML statements",
          { code: "IMPORT_BINARY_CONTENT_FORBIDDEN" },
        );
      }
    }
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(3),
      );
    } catch {
      throw new ImportValidationError(
        "XML payload starts with UTF-8 BOM but contains invalid UTF-8 bytes",
        { code: "IMPORT_INVALID_ENCODING" },
      );
    }
  } else if (
    bytes.byteLength >= 2 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xfe
  ) {
    try {
      decoded = new TextDecoder("utf-16le", { fatal: true }).decode(
        bytes.subarray(2),
      );
    } catch {
      throw new ImportValidationError(
        "XML payload starts with UTF-16LE BOM but contains invalid bytes",
        { code: "IMPORT_INVALID_ENCODING" },
      );
    }
  } else if (
    bytes.byteLength >= 2 &&
    bytes[0] === 0xfe &&
    bytes[1] === 0xff
  ) {
    try {
      decoded = new TextDecoder("utf-16be", { fatal: true }).decode(
        bytes.subarray(2),
      );
    } catch {
      throw new ImportValidationError(
        "XML payload starts with UTF-16BE BOM but contains invalid bytes",
        { code: "IMPORT_INVALID_ENCODING" },
      );
    }
  } else {
    for (let i = 0; i < bytes.byteLength; i += 1) {
      if (bytes[i] === 0x00) {
        throw new ImportValidationError(
          "Binary NUL bytes are forbidden in XML statements",
          { code: "IMPORT_BINARY_CONTENT_FORBIDDEN" },
        );
      }
    }

    const headLen = Math.min(bytes.byteLength, 256);
    let headAscii = "";
    for (let i = 0; i < headLen; i += 1) {
      const b = bytes[i]!;
      headAscii += b < 0x80 ? String.fromCharCode(b) : " ";
    }
    const declMatch = XML_ENCODING_DECL_RE.exec(headAscii);
    const encoding = declMatch
      ? normalizeDeclaredXmlEncoding(declMatch[1] ?? declMatch[2] ?? "utf-8")
      : "utf-8";

    try {
      decoded = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      throw new ImportValidationError(
        `XML payload contains invalid ${encoding} byte sequences`,
        {
          code: "IMPORT_INVALID_ENCODING",
          details: { encoding },
        },
      );
    }
  }

  if (decoded.includes("\u0000")) {
    throw new ImportValidationError(
      "Binary NUL characters are forbidden in XML statements",
      { code: "IMPORT_BINARY_CONTENT_FORBIDDEN" },
    );
  }

  return decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded;
}

export interface ParsedXmlAttr {
  readonly rawName: string;
  readonly value: string;
}

export interface ParseStrictXmlAttributesOptions {
  readonly errorCode?: string;
  readonly allowUnicodeNames?: boolean;
  readonly decodeEntities?: boolean;
}

export function parseStrictXmlAttributes(
  rawAttrs: string,
  options: ParseStrictXmlAttributesOptions = {},
): ParsedXmlAttr[] {
  const errorCode = options.errorCode ?? "IMPORT_INVALID_XML";
  const nameRe = options.allowUnicodeNames ? XML_UNICODE_NAME_RE : XML_NAME_RE;
  const shouldDecodeEntities = options.decodeEntities !== false;
  const attrs: ParsedXmlAttr[] = [];
  const seenRawNames = new Set<string>();
  let pos = 0;
  const len = rawAttrs.length;

  while (pos < len) {
    while (pos < len && /\s/.test(rawAttrs[pos]!)) {
      pos += 1;
    }
    if (pos >= len) {
      break;
    }

    const nameStart = pos;
    while (
      pos < len &&
      !/[\s=<>/"']/.test(rawAttrs[pos]!)
    ) {
      pos += 1;
    }
    const rawName = rawAttrs.slice(nameStart, pos);
    if (!nameRe.test(rawName)) {
      throw new ImportValidationError(
        `Malformed XML attribute name "${rawName}"`,
        { code: errorCode },
      );
    }
    if (seenRawNames.has(rawName)) {
      throw new ImportValidationError(
        `Duplicate XML attribute "${rawName}"`,
        { code: errorCode },
      );
    }
    seenRawNames.add(rawName);

    while (pos < len && /\s/.test(rawAttrs[pos]!)) {
      pos += 1;
    }
    if (pos >= len || rawAttrs[pos] !== "=") {
      throw new ImportValidationError(
        `XML attribute "${rawName}" is missing "="`,
        { code: errorCode },
      );
    }
    pos += 1;

    while (pos < len && /\s/.test(rawAttrs[pos]!)) {
      pos += 1;
    }
    const quote = rawAttrs[pos];
    if (quote !== '"' && quote !== "'") {
      throw new ImportValidationError(
        `XML attribute "${rawName}" must be quoted`,
        { code: errorCode },
      );
    }
    pos += 1;

    const valStart = pos;
    const closeQuote = rawAttrs.indexOf(quote, pos);
    if (closeQuote === -1) {
      throw new ImportValidationError(
        `Unterminated XML attribute value for "${rawName}"`,
        { code: errorCode },
      );
    }
    const rawValue = rawAttrs.slice(valStart, closeQuote);
    if (rawValue.includes("<")) {
      throw new ImportValidationError(
        `Forbidden "<" inside XML attribute "${rawName}"`,
        { code: errorCode },
      );
    }

    const value = shouldDecodeEntities
      ? decodePredefinedXmlEntities(rawValue)
      : rawValue;
    attrs.push({ rawName, value });
    pos = closeQuote + 1;

    // XML 1.0 requires whitespace before the next attribute.
    if (pos < len && !/\s/.test(rawAttrs[pos]!)) {
      throw new ImportValidationError(
        `Missing whitespace after XML attribute "${rawName}"`,
        { code: errorCode },
      );
    }
  }

  return attrs;
}

interface OpenTagFrame {
  readonly rawName: string;
  readonly nsBindings: ReadonlyMap<string, string>;
}

/**
 * Single-pass O(n) XML security pre-flight scanner executed BEFORE `fast-xml-parser`:
 * - Rejects `<!DOCTYPE` / `<!ENTITY` / DTD markup unconditionally
 * - Enforces XML nesting depth `<= maxDepth` (default `MAX_XML_DEPTH` = 32)
 * - Rejects custom/external entity references `&foo;` outside the 5 XML predefined entities
 *   and valid XML 1.0 numeric character references
 * - Enforces well-formed tag nesting, exact closing tag match, single root element,
 *   no duplicate attributes, and resolves XML namespaces for every element
 */
export function preflightXml(
  xmlText: string,
  maxDepth: number = MAX_XML_DEPTH,
): XmlPreflightResult {
  assertNoDoctypeOrEntity(xmlText);

  const stack: OpenTagFrame[] = [];
  const elementNamespaces = new Set<string>();
  const processingInstructions: XmlProcessingInstruction[] = [];
  let rootTagRaw: string | null = null;
  let rootLocalName: string | null = null;
  let rootNamespace = "";
  let rootCount = 0;
  let seenXmlDecl = false;
  let seenOfxPi = false;
  let seenPrologMarkup = false;

  let i = 0;
  const len = xmlText.length;

  while (i < len) {
    const lt = xmlText.indexOf("<", i);
    const textChunk = lt === -1 ? xmlText.slice(i) : xmlText.slice(i, lt);
    if (textChunk.length > 0) {
      if (stack.length === 0) {
        if (textChunk.trim().length > 0) {
          throw new ImportValidationError(
            "Unexpected non-whitespace text outside XML root element",
            { code: "IMPORT_INVALID_XML" },
          );
        }
      } else {
        decodePredefinedXmlEntities(textChunk);
      }
    }

    if (lt === -1) {
      break;
    }

    if (xmlText.startsWith("<!--", lt)) {
      const end = xmlText.indexOf("-->", lt + 4);
      if (end === -1) {
        throw new ImportValidationError("Unterminated XML comment", {
          code: "IMPORT_INVALID_XML",
        });
      }
      if (rootCount === 0) {
        seenPrologMarkup = true;
      }
      i = end + 3;
      continue;
    }

    if (xmlText.startsWith("<![CDATA[", lt)) {
      if (stack.length === 0) {
        throw new ImportValidationError(
          "CDATA section is not allowed outside XML root element",
          { code: "IMPORT_INVALID_XML" },
        );
      }
      const end = xmlText.indexOf("]]>", lt + 9);
      if (end === -1) {
        throw new ImportValidationError("Unterminated XML CDATA section", {
          code: "IMPORT_INVALID_XML",
        });
      }
      i = end + 3;
      continue;
    }

    if (xmlText.startsWith("<?", lt)) {
      // Strictly allow PIs ONLY in the XML prolog (before the root element opens)
      if (rootCount > 0) {
        throw new ImportValidationError(
          "XML processing instructions are only allowed in the document prolog",
          { code: "IMPORT_INVALID_XML" },
        );
      }

      // Quote-aware scan that also guarantees zero '?>' or '<' inside quotes,
      // closing any parser differential with fast-xml-parser's PI tokenizer.
      const naiveEnd = xmlText.indexOf("?>", lt + 2);
      if (naiveEnd === -1) {
        throw new ImportValidationError(
          "Unterminated XML processing instruction",
          { code: "IMPORT_INVALID_XML" },
        );
      }
      const piScanLimit = Math.min(len, lt + 2 + MAX_XML_TAG_LENGTH);
      let piQuote: string | null = null;
      let quoteAwareEnd = -1;
      for (let k = lt + 2; k < piScanLimit; k += 1) {
        const ch = xmlText[k]!;
        if (ch === "<") {
          throw new ImportValidationError(
            'Forbidden "<" inside XML processing instruction',
            { code: "IMPORT_INVALID_XML" },
          );
        }
        if (piQuote === null) {
          if (ch === '"' || ch === "'") {
            piQuote = ch;
          } else if (ch === "?" && k + 1 < len && xmlText[k + 1] === ">") {
            quoteAwareEnd = k;
            break;
          }
        } else if (ch === piQuote) {
          piQuote = null;
        } else if (ch === "?" && k + 1 < len && xmlText[k + 1] === ">") {
          throw new ImportValidationError(
            'Forbidden "?>" inside quoted XML processing instruction attribute',
            { code: "IMPORT_INVALID_XML" },
          );
        }
      }

      if (quoteAwareEnd === -1 || piQuote !== null || quoteAwareEnd !== naiveEnd) {
        throw new ImportValidationError(
          "Malformed or unterminated XML processing instruction",
          { code: "IMPORT_INVALID_XML" },
        );
      }

      const piRaw = xmlText.slice(lt + 2, quoteAwareEnd);
      if (piRaw.length === 0 || /^\s/.test(piRaw)) {
        throw new ImportValidationError(
          "Malformed XML processing instruction",
          { code: "IMPORT_INVALID_XML" },
        );
      }

      const spaceIdx = piRaw.search(/\s/);
      const target = spaceIdx === -1 ? piRaw : piRaw.slice(0, spaceIdx);
      const body = spaceIdx === -1 ? "" : piRaw.slice(spaceIdx + 1).trim();

      if (target === "xml") {
        if (seenXmlDecl || seenPrologMarkup || lt !== 0) {
          throw new ImportValidationError(
            'XML declaration "<?xml ...?>" may only appear once at the start of the document',
            { code: "IMPORT_INVALID_XML" },
          );
        }
        const declAttrs = parseStrictXmlAttributes(body);
        for (const attr of declAttrs) {
          if (!ALLOWED_XML_DECL_ATTRS.has(attr.rawName)) {
            throw new ImportValidationError(
              `Unsupported XML declaration attribute "${attr.rawName}"`,
              { code: "IMPORT_INVALID_XML" },
            );
          }
        }
        seenXmlDecl = true;
      } else if (target === "OFX") {
        if (seenOfxPi) {
          throw new ImportValidationError(
            'Duplicate "<?OFX ...?>" processing instruction is forbidden',
            { code: "IMPORT_INVALID_XML" },
          );
        }
        const ofxAttrs = parseStrictXmlAttributes(body);
        if (ofxAttrs.length === 0) {
          throw new ImportValidationError(
            'Empty "<?OFX ...?>" processing instruction',
            { code: "IMPORT_INVALID_XML" },
          );
        }
        for (const attr of ofxAttrs) {
          if (!ALLOWED_OFX_PI_ATTRS.has(attr.rawName)) {
            throw new ImportValidationError(
              `Unsupported OFX processing instruction attribute "${attr.rawName}"`,
              { code: "IMPORT_INVALID_XML" },
            );
          }
        }
        seenOfxPi = true;
      } else {
        throw new ImportValidationError(
          `Unsupported XML processing instruction "<?${target}?>"`,
          { code: "IMPORT_INVALID_XML", details: { target } },
        );
      }

      seenPrologMarkup = true;
      processingInstructions.push({ target, body });
      i = quoteAwareEnd + 2;
      continue;
    }

    if (xmlText.startsWith("<!", lt)) {
      throw new ImportValidationError(
        "XML DOCTYPE/DTD declarations are forbidden",
        { code: "IMPORT_XML_DOCTYPE_FORBIDDEN" },
      );
    }

    // Regular opening, self-closing, or closing tag: find '>' outside quotes
    let quote: string | null = null;
    let closeIdx = -1;
    const tagScanLimit = Math.min(len, lt + 1 + MAX_XML_TAG_LENGTH);
    for (let k = lt + 1; k < tagScanLimit; k += 1) {
      const ch = xmlText[k]!;
      if (quote === null) {
        if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "<") {
          throw new ImportValidationError(
            'Unexpected "<" inside XML tag',
            { code: "IMPORT_INVALID_XML" },
          );
        } else if (ch === ">") {
          closeIdx = k;
          break;
        }
      } else if (ch === quote) {
        quote = null;
      }
    }

    if (closeIdx === -1) {
      throw new ImportValidationError(
        "Unterminated or oversized XML tag",
        { code: "IMPORT_INVALID_XML" },
      );
    }

    const rawTag = xmlText.slice(lt + 1, closeIdx);
    if (rawTag.length === 0) {
      throw new ImportValidationError("Empty XML tag", {
        code: "IMPORT_INVALID_XML",
      });
    }

    // XML 1.0 forbids whitespace immediately after '<' (eliminates '< Tag>' / '< /Tag>' differentials).
    if (/^\s/.test(rawTag)) {
      throw new ImportValidationError(
        'Whitespace is forbidden immediately after "<" in XML tag',
        { code: "IMPORT_INVALID_XML" },
      );
    }

    if (rawTag.startsWith("/")) {
      const afterSlash = rawTag.slice(1);
      if (afterSlash.length === 0 || /^\s/.test(afterSlash)) {
        throw new ImportValidationError(
          'Malformed XML closing tag: whitespace or empty name after "</"',
          { code: "IMPORT_INVALID_XML" },
        );
      }
      const closeName = afterSlash.trimEnd();
      if (!XML_NAME_RE.test(closeName)) {
        throw new ImportValidationError(
          `Malformed XML closing tag "</${closeName}>"`,
          { code: "IMPORT_INVALID_XML" },
        );
      }
      const top = stack.pop();
      if (!top || top.rawName !== closeName) {
        throw new ImportValidationError(
          `Mismatched XML closing tag "</${closeName}>"`,
          { code: "IMPORT_INVALID_XML" },
        );
      }
      i = closeIdx + 1;
      continue;
    }

    // Check trailing '/' BEFORE trimming so '<Tag / >' cannot pass as self-closing.
    const selfClosing = rawTag.endsWith("/");
    const tagBody = selfClosing ? rawTag.slice(0, -1).trimEnd() : rawTag.trimEnd();
    const spaceIdx = tagBody.search(/\s/);
    const tagRawName = spaceIdx === -1 ? tagBody : tagBody.slice(0, spaceIdx);
    const rawAttrs = spaceIdx === -1 ? "" : tagBody.slice(spaceIdx + 1);

    if (!XML_NAME_RE.test(tagRawName)) {
      throw new ImportValidationError(
        `Malformed XML tag name "${tagRawName}"`,
        { code: "IMPORT_INVALID_XML" },
      );
    }

    if (stack.length === 0) {
      rootCount += 1;
      if (rootCount > 1) {
        throw new ImportValidationError(
          "Multiple root elements are not allowed in XML statements",
          { code: "IMPORT_INVALID_XML" },
        );
      }
    }

    const nextDepth = stack.length + 1;
    if (nextDepth > maxDepth) {
      throw new ImportValidationError(
        `XML nesting depth exceeds maximum allowed limit of ${maxDepth}`,
        {
          code: "IMPORT_XML_DEPTH_EXCEEDED",
          details: { maxDepth },
        },
      );
    }

    const attrs = parseStrictXmlAttributes(rawAttrs);
    const parentNs = stack.length > 0 ? stack[stack.length - 1]!.nsBindings : null;
    const nsBindings = new Map<string, string>(
      parentNs ?? [["xml", XML_NAMESPACE_URI]],
    );

    // First pass on attributes: collect namespace declarations
    for (const attr of attrs) {
      if (attr.rawName === "xmlns") {
        nsBindings.set("", attr.value);
      } else if (attr.rawName.startsWith("xmlns:")) {
        const prefix = attr.rawName.slice(6);
        if (prefix.length === 0 || prefix === "xmlns" || prefix === "xml") {
          throw new ImportValidationError(
            `Invalid XML namespace prefix declaration "${attr.rawName}"`,
            { code: "IMPORT_INVALID_XML" },
          );
        }
        if (attr.value.length === 0) {
          throw new ImportValidationError(
            `Empty namespace URI for prefix "${prefix}" is forbidden in XML 1.0`,
            { code: "IMPORT_INVALID_XML" },
          );
        }
        nsBindings.set(prefix, attr.value);
      }
    }

    // Second pass on attributes: reject foreign attribute namespaces and local-name collisions
    // (critical because fast-xml-parser runs with `removeNSPrefix: true`).
    const seenExpandedAttrs = new Set<string>();
    const seenLocalAttrNames = new Set<string>();
    for (const attr of attrs) {
      if (attr.rawName === "xmlns" || attr.rawName.startsWith("xmlns:")) {
        continue;
      }
      const colonIdx = attr.rawName.indexOf(":");
      let expandedKey: string;
      let localAttrName: string;
      if (colonIdx >= 0) {
        const prefix = attr.rawName.slice(0, colonIdx);
        const local = attr.rawName.slice(colonIdx + 1);
        const uri = nsBindings.get(prefix);
        if (!uri) {
          throw new ImportValidationError(
            `Unbound XML attribute prefix "${prefix}" on "${attr.rawName}"`,
            { code: "IMPORT_INVALID_XML" },
          );
        }
        if (uri === XML_NAMESPACE_URI) {
          if (!ALLOWED_XML_NS_ATTRS.has(local)) {
            throw new ImportValidationError(
              `Unsupported xml-namespace attribute "${attr.rawName}"`,
              {
                code: "IMPORT_UNSUPPORTED_NAMESPACE",
                details: { attribute: attr.rawName, namespace: uri },
              },
            );
          }
        } else if (uri === XSI_NAMESPACE_URI) {
          if (!ALLOWED_XSI_NS_ATTRS.has(local)) {
            throw new ImportValidationError(
              `Unsupported xsi-namespace attribute "${attr.rawName}"`,
              {
                code: "IMPORT_UNSUPPORTED_NAMESPACE",
                details: { attribute: attr.rawName, namespace: uri },
              },
            );
          }
        } else {
          throw new ImportValidationError(
            `Foreign XML attribute namespace "${uri}" is forbidden on "${attr.rawName}"`,
            {
              code: "IMPORT_UNSUPPORTED_NAMESPACE",
              details: { attribute: attr.rawName, namespace: uri },
            },
          );
        }
        expandedKey = `{${uri}}${local}`;
        localAttrName = local;
      } else {
        expandedKey = attr.rawName;
        localAttrName = attr.rawName;
      }
      if (
        seenExpandedAttrs.has(expandedKey) ||
        seenLocalAttrNames.has(localAttrName)
      ) {
        throw new ImportValidationError(
          `Duplicate or colliding XML attribute "${attr.rawName}"`,
          {
            code: "IMPORT_INVALID_XML",
            details: { attribute: attr.rawName, localName: localAttrName },
          },
        );
      }
      seenExpandedAttrs.add(expandedKey);
      seenLocalAttrNames.add(localAttrName);
    }

    // Resolve element namespace
    const colonIdx = tagRawName.indexOf(":");
    let localName: string;
    let elementNs: string;
    if (colonIdx >= 0) {
      const prefix = tagRawName.slice(0, colonIdx);
      localName = tagRawName.slice(colonIdx + 1);
      const uri = nsBindings.get(prefix);
      if (!uri) {
        throw new ImportValidationError(
          `Unbound XML namespace prefix "${prefix}" on <${tagRawName}>`,
          { code: "IMPORT_INVALID_XML" },
        );
      }
      elementNs = uri;
    } else {
      localName = tagRawName;
      elementNs = nsBindings.get("") ?? "";
    }

    elementNamespaces.add(elementNs);
    if (rootTagRaw === null) {
      rootTagRaw = tagRawName;
      rootLocalName = localName;
      rootNamespace = elementNs;
    }

    if (!selfClosing) {
      stack.push({ rawName: tagRawName, nsBindings });
    }

    i = closeIdx + 1;
  }

  if (stack.length !== 0) {
    const unclosed = stack[stack.length - 1]!.rawName;
    throw new ImportValidationError(
      `Truncated XML statement: unclosed tag <${unclosed}>`,
      { code: "IMPORT_INVALID_XML", details: { unclosedTag: unclosed } },
    );
  }

  if (rootCount !== 1 || rootTagRaw === null || rootLocalName === null) {
    throw new ImportValidationError(
      "XML statement has no root element",
      { code: "IMPORT_INVALID_XML" },
    );
  }

  return {
    rootTagRaw,
    rootLocalName,
    rootNamespace,
    elementNamespaces,
    processingInstructions,
  };
}

/**
 * Parses decoded, preflight-validated XML text using `fast-xml-parser` with:
 * - `processEntities: false` (ZERO entity expansion)
 * - `parseTagValue: false` and `parseAttributeValue: false` (ZERO float/number conversion)
 * - `maxNestedTags: maxDepth` (defense-in-depth nesting cap)
 * - `removeNSPrefix: true` (safe only because `preflightXml` already validated every namespace)
 */
export function parsePreflightedXml(
  xmlText: string,
  preflight: XmlPreflightResult,
  maxDepth: number = MAX_XML_DEPTH,
): SafeXmlParseResult {
  const parser = new XMLParser({
    processEntities: false,
    parseTagValue: false,
    parseAttributeValue: false,
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
    cdataPropName: CDATA_PROP_NAME,
    trimValues: true,
    // fast-xml-parser throws when `tagsNodeStack.length > maxNestedTags`, where
    // depth D reaches `tagsNodeStack.length === D - 1`, so `maxDepth - 1` enforces <= maxDepth.
    maxNestedTags: Math.max(1, maxDepth - 1),
    ignoreDeclaration: true,
    ignorePiTags: true,
    removeNSPrefix: true,
    strictReservedNames: true,
  });

  let parsed: unknown;
  try {
    parsed = parser.parse(xmlText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/maximum nested tags exceeded/i.test(msg)) {
      throw new ImportValidationError(
        `XML nesting depth exceeds maximum allowed limit of ${maxDepth}`,
        { code: "IMPORT_XML_DEPTH_EXCEEDED", cause: err },
      );
    }
    throw new ImportValidationError(`Invalid XML statement: ${msg}`, {
      code: "IMPORT_INVALID_XML",
      cause: err,
    });
  }

  if (!isXmlRecord(parsed)) {
    throw new ImportValidationError("XML statement did not parse to an object", {
      code: "IMPORT_INVALID_XML",
    });
  }

  return { preflight, parsed, xmlText };
}

export function parseSafeXmlBytes(
  bytes: Uint8Array,
  maxDepth: number = MAX_XML_DEPTH,
): SafeXmlParseResult {
  const xmlText = decodeXmlBytes(bytes);
  const preflight = preflightXml(xmlText, maxDepth);
  return parsePreflightedXml(xmlText, preflight, maxDepth);
}

export function isXmlRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function asXmlArray(value: unknown): unknown[] {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function extractCdataString(node: unknown): string {
  if (typeof node === "string") {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map(extractCdataString).join("");
  }
  if (isXmlRecord(node) && typeof node["#text"] === "string") {
    return node["#text"];
  }
  return "";
}

/**
 * Extracts trimmed text content from a `fast-xml-parser` node, decoding ONLY
 * predefined XML entities in `#text` while preserving literal CDATA text verbatim.
 */
export function getXmlText(node: unknown): string | null {
  if (typeof node === "string") {
    return decodePredefinedXmlEntities(node).trim();
  }
  if (isXmlRecord(node)) {
    const parts: string[] = [];
    if (typeof node["#text"] === "string") {
      parts.push(decodePredefinedXmlEntities(node["#text"]));
    }
    if (CDATA_PROP_NAME in node) {
      parts.push(extractCdataString(node[CDATA_PROP_NAME]));
    }
    if (parts.length > 0) {
      return parts.join("").trim();
    }
    return null;
  }
  return null;
}

export function getXmlAttr(node: unknown, attrName: string): string | null {
  if (!isXmlRecord(node)) {
    return null;
  }
  const raw = node[`@_${attrName}`];
  if (typeof raw !== "string") {
    return null;
  }
  return decodePredefinedXmlEntities(raw).trim();
}
