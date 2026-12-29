import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { BankRow } from "../../packages/core/src/ports.js";
import { DomainError, ValidationError } from "../../packages/core/src/types.js";
import {
  ImportLimitError,
  ImportValidationError,
  MAX_IMPORT_BYTES,
  MAX_XML_DEPTH,
} from "../../packages/imports/src/limits.js";
import { parseMt940Detailed } from "../../packages/imports/src/mt940.js";
import { parseOfxDetailed } from "../../packages/imports/src/ofx.js";
import {
  parseCamt053,
  readStatement,
  readStatementDetailed,
  readStatementIsolated,
} from "../../packages/imports/src/statement.js";
import { parsePreflightedXml } from "../../packages/imports/src/xml.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_PATH = path.resolve(__dirname, "../fixtures/statements.json");

interface StatementFixtures {
  readonly valid: Record<string, string>;
  readonly invalid: Record<string, string>;
}

const fixtures = JSON.parse(
  readFileSync(FIXTURES_PATH, "utf8"),
) as StatementFixtures;

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function buildDeepNestedXml(depth: number, root: "camt" | "ofx"): Uint8Array {
  const innerLayers = Math.max(0, depth - 1);
  const openTags = Array.from({ length: innerLayers }, (_, i) => `<L${i + 1}>`).join("");
  const closeTags = Array.from(
    { length: innerLayers },
    (_, i) => `</L${innerLayers - i}>`,
  ).join("");
  if (root === "camt") {
    return encodeUtf8(
      `<?xml version="1.0" encoding="UTF-8"?>\n<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">${openTags}x${closeTags}</Document>`,
    );
  }
  return encodeUtf8(
    `<?xml version="1.0" encoding="UTF-8"?>\n<OFX>${openTags}x${closeTags}</OFX>`,
  );
}

function buildDeepNestedOfx1Sgml(depth: number): Uint8Array {
  const innerLayers = Math.max(0, depth - 1);
  const openTags = Array.from({ length: innerLayers }, (_, i) => `<L${i + 1}>`).join("");
  const closeTags = Array.from(
    { length: innerLayers },
    (_, i) => `</L${innerLayers - i}>`,
  ).join("");
  return encodeUtf8(
    `OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\nSECURITY:NONE\nENCODING:UTF-8\nCHARSET:NONE\nCOMPRESSION:NONE\nOLDFILEUID:NONE\nNEWFILEUID:NONE\n\n<OFX>${openTags}<LEAF>1${closeTags}</OFX>`,
  );
}

function expectImportRejection(
  bytes: Uint8Array,
  expectedCode: string,
  expectedStatusCode = 422,
): DomainError {
  const persisted: BankRow[] = [];
  let caught: unknown;
  try {
    const parsed = readStatement(bytes);
    persisted.push(...parsed);
  } catch (err) {
    caught = err;
  }
  expect(persisted).toHaveLength(0);
  expect(caught).toBeInstanceOf(DomainError);
  const domainErr = caught as DomainError;
  expect(domainErr.code).toBe(expectedCode);
  expect(domainErr.statusCode).toBe(expectedStatusCode);
  return domainErr;
}

describe("M1-15: bank statement standards (MT940, CAMT.053, OFX 2.x & 1.x)", () => {
  it("parses MT940, CAMT.053, and OFX 2.x statements into identical -1234n minor units", () => {
    const mt940Rows = readStatement(encodeUtf8(fixtures.valid.mt940_single!));
    const camtRows = readStatement(encodeUtf8(fixtures.valid.camt053_single!));
    const ofx2Rows = readStatement(encodeUtf8(fixtures.valid.ofx2_single!));

    expect(mt940Rows).toHaveLength(1);
    expect(camtRows).toHaveLength(1);
    expect(ofx2Rows).toHaveLength(1);

    const rows = [...mt940Rows, ...camtRows, ...ofx2Rows];
    expect(rows.map((r) => r.amount.minor)).toEqual([-1234n, -1234n, -1234n]);
    expect(rows.map((r) => r.amount.currency)).toEqual(["PLN", "PLN", "PLN"]);
    expect(rows.map((r) => r.booked)).toEqual([
      "2026-03-15",
      "2026-03-15",
      "2026-03-15",
    ]);

    // Also verify OFX 1.x SGML bank profile produces the same -1234n minor unit & local calendar date
    const ofx1Rows = readStatement(encodeUtf8(fixtures.valid.ofx1_sgml_single!));
    expect(ofx1Rows).toHaveLength(1);
    expect(ofx1Rows[0]).toMatchObject({
      sourceId: "OFX1-20260315-001",
      booked: "2026-03-15",
      occurred: null,
      amount: { minor: -1234n, currency: "PLN" },
      payee: "Piekarnia & Kawiarnia",
      title: "Kawa i pieczywo",
    });
  });

  describe("MT940 parser", () => {
    it("handles storno RC/RD, Dec/Jan year rollovers, and multi-line :86: continuations with colons", () => {
      const detailed = readStatementDetailed(
        encodeUtf8(fixtures.valid.mt940_complex!),
      );

      expect(detailed.format).toBe("mt940");
      expect(detailed.accountIban).toBe("PL61109010140000071219812874");
      expect(detailed.currency).toBe("PLN");
      expect(detailed.openingBalance?.money).toEqual({
        minor: 10000n,
        currency: "PLN",
      });
      expect(detailed.closingBalance?.money).toEqual({
        minor: 10950n,
        currency: "PLN",
      });

      expect(detailed.rows).toHaveLength(4);

      // 1) Dec 31 valueDate + Jan 02 entryDate -> year rollover to 2026-01-02
      expect(detailed.rows[0]).toEqual({
        sourceId: "ROLLOVER-DEC-JAN",
        booked: "2026-01-02",
        occurred: "2025-12-31",
        amount: { minor: -1550n, currency: "PLN" },
        payee: "Dostawca Energii SA",
        title: "Rozliczenie roczne Umowa:2025:12 Czas:14:35",
      });

      // 2) Jan 02 valueDate + Dec 31 entryDate -> year rollover back to 2025-12-31
      expect(detailed.rows[1]).toEqual({
        sourceId: "ROLLOVER-JAN-DEC",
        booked: "2025-12-31",
        occurred: "2026-01-02",
        amount: { minor: 4000n, currency: "PLN" },
        payee: "",
        title: "Zwrot nadplaty za grudzien Nr:ZW/2025/99",
      });

      // 3) Storno RC (Reversal of Credit) -> -25.00 PLN
      expect(detailed.rows[2]).toMatchObject({
        sourceId: "STORNO-RC",
        booked: "2026-01-02",
        amount: { minor: -2500n, currency: "PLN" },
        payee: "Bank Spoldzielczy",
        title: "Storno uznania",
      });

      // 4) Storno RD (Reversal of Debit) -> +10.00 PLN
      expect(detailed.rows[3]).toMatchObject({
        sourceId: "STORNO-RD",
        booked: "2026-01-02",
        amount: { minor: 1000n, currency: "PLN" },
        payee: "Sklep Spozywczy",
        title: "Storno obciazenia",
      });
    });

    it("supports multi-page MT940 statements with :60F:/:62M: -> :60M:/:62F: continuity", () => {
      const detailed = readStatementDetailed(
        encodeUtf8(fixtures.valid.mt940_multipage!),
      );
      expect(detailed.format).toBe("mt940");
      expect(detailed.rows.map((r) => r.amount.minor)).toEqual([-1234n, 234n]);
      expect(detailed.openingBalance?.money).toEqual({
        minor: 10000n,
        currency: "PLN",
      });
      expect(detailed.closingBalance?.money).toEqual({
        minor: 9000n,
        currency: "PLN",
      });
    });

    it("decodes Polish Windows-1250 MT940 bytes cleanly", () => {
      // CP1250 bytes for "Żółć łąka" inside :86:
      // Ż=0xAF, ó=0xF3, ł=0xB3, ć=0xE6, ą=0xB9
      const prefix = encodeUtf8(
        ":20:STMT-CP1250\r\n:25:PL61109010140000071219812874\r\n:28C:1/1\r\n:60F:C260315PLN50,00\r\n:61:2603150315D12,34NTRFNONREF//CP1250-1\r\n:86:076~20Op",
      );
      const middle = new Uint8Array([0xb3, 0x61, 0x74, 0x61, 0x20, 0xaf, 0xf3, 0xb3, 0xe6]); // "łata Żółć"
      const suffix = encodeUtf8("~32Sp");
      const payeeTail = new Uint8Array([0xf3, 0xb3, 0x6b, 0x61]); // "ółka"
      const end = encodeUtf8("\r\n:62F:C260315PLN37,66\r\n-\r\n");

      const combined = new Uint8Array(
        prefix.length + middle.length + suffix.length + payeeTail.length + end.length,
      );
      let offset = 0;
      for (const part of [prefix, middle, suffix, payeeTail, end]) {
        combined.set(part, offset);
        offset += part.length;
      }

      const rows = readStatement(combined);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.amount.minor).toBe(-1234n);
      expect(rows[0]!.title).toBe("Opłata Żółć");
      expect(rows[0]!.payee).toBe("Spółka");
    });

    it("rejects unbalanced MT940 closing balance, multipage gaps, truncated fields, and invalid dates with 0 rows", () => {
      expectImportRejection(
        encodeUtf8(fixtures.invalid.mt940_unbalanced!),
        "MT940_BALANCE_MISMATCH",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.mt940_multipage_gap!),
        "MT940_BALANCE_MISMATCH",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.mt940_truncated_line61!),
        "MT940_TRUNCATED_FIELD",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.mt940_missing_closing!),
        "MT940_TRUNCATED_FIELD",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.mt940_invalid_date!),
        "MT940_INVALID_DATE",
      );
    });
  });

  describe("CAMT.053 parser", () => {
    it("filters BOOK vs PDNG, decodes predefined XML entities, and prevents Ntry/TxDtls double-counting", () => {
      const detailed = readStatementDetailed(
        encodeUtf8(fixtures.valid.camt053_single!),
      );
      expect(detailed.format).toBe("camt053");
      expect(detailed.accountIban).toBe("PL61109010140000071219812874");
      expect(detailed.currency).toBe("PLN");
      expect(detailed.rows).toHaveLength(1);
      expect(detailed.rows[0]).toEqual({
        sourceId: "CAMT-REF-001",
        booked: "2026-03-15",
        occurred: "2026-03-15",
        amount: { minor: -1234n, currency: "PLN" },
        payee: "Piekarnia & Kawiarnia",
        title: "Kawa i pieczywo",
      });
    });

    it("splits multi-TxDtls batch entries without double-counting and handles RvslInd + prefixed namespaces", () => {
      const batchRows = readStatement(
        encodeUtf8(fixtures.valid.camt053_batch_and_reversal!),
      );
      expect(batchRows).toHaveLength(3);
      expect(batchRows.map((r) => r.amount.minor)).toEqual([
        -1234n,
        -1766n,
        500n,
      ]);
      expect(batchRows[0]).toMatchObject({
        sourceId: "BATCH-TX-1",
        payee: "Dostawca A",
        title: "Faktura A",
      });
      expect(batchRows[1]).toMatchObject({
        sourceId: "BATCH-TX-2",
        payee: "Dostawca B",
        title: "Faktura B",
      });
      expect(batchRows[2]).toMatchObject({
        sourceId: "REV-001",
        booked: "2026-03-16",
        title: "Zwrot prowizji",
      });

      const prefixedRows = readStatement(
        encodeUtf8(fixtures.valid.camt053_prefixed!),
      );
      expect(prefixedRows).toHaveLength(1);
      expect(prefixedRows[0]!.amount).toEqual({
        minor: -1234n,
        currency: "EUR",
      });
    });

    it("preserves exact bigint precision beyond Number.MAX_SAFE_INTEGER without float conversion", () => {
      // 90071992547409.93 PLN -> 9007199254740993n minor units (> 2^53 - 1 = 9007199254740991)
      const hugeCamt = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
  <BkToCstmrStmt>
    <Stmt>
      <Id>HUGE-PRECISION</Id>
      <Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="PLN">0.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-03-15</Dt></Dt></Bal>
      <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="PLN">90071992547409.93</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-03-15</Dt></Dt></Bal>
      <Ntry>
        <NtryRef>HUGE-1</NtryRef>
        <Amt Ccy="PLN">90071992547409.93</Amt>
        <CdtDbtInd>CRDT</CdtDbtInd>
        <Sts><Cd>BOOK</Cd></Sts>
        <BookgDt><Dt>2026-03-15</Dt></BookgDt>
      </Ntry>
    </Stmt>
  </BkToCstmrStmt>
</Document>`;
      const rows = readStatement(encodeUtf8(hugeCamt));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.amount.minor).toBe(9007199254740993n);
    });

    it("rejects DTD, external entities, XML depth > 32, foreign namespace, unbalanced balance, batch mismatch, and truncated XML with 0 rows", () => {
      expectImportRejection(
        encodeUtf8(fixtures.invalid.camt053_doctype!),
        "IMPORT_XML_DOCTYPE_FORBIDDEN",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.camt053_external_entity!),
        "IMPORT_XML_ENTITY_FORBIDDEN",
      );
      expectImportRejection(
        buildDeepNestedXml(MAX_XML_DEPTH + 1, "camt"),
        "IMPORT_XML_DEPTH_EXCEEDED",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.camt053_foreign_namespace!),
        "IMPORT_UNSUPPORTED_NAMESPACE",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.camt053_wrong_iso_namespace!),
        "IMPORT_UNSUPPORTED_NAMESPACE",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.camt053_unbalanced!),
        "CAMT053_BALANCE_MISMATCH",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.camt053_batch_mismatch!),
        "CAMT053_ENTRY_DETAIL_MISMATCH",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.camt053_single_detail_mismatch!),
        "CAMT053_ENTRY_DETAIL_MISMATCH",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.camt053_truncated!),
        "IMPORT_INVALID_XML",
      );

      // UTF-16LE BOM DOCTYPE must still be rejected before fast-xml-parser
      const utf16DoctypeBody = Buffer.from(
        fixtures.invalid.camt053_doctype!,
        "utf16le",
      );
      const utf16Doctype = new Uint8Array(2 + utf16DoctypeBody.length);
      utf16Doctype[0] = 0xff;
      utf16Doctype[1] = 0xfe;
      utf16Doctype.set(utf16DoctypeBody, 2);
      expectImportRejection(utf16Doctype, "IMPORT_XML_DOCTYPE_FORBIDDEN");

      // Leading >512 bytes of whitespace before DOCTYPE must not evade pre-flight
      const paddedDoctype = encodeUtf8(
        `${" ".repeat(600)}${fixtures.invalid.camt053_doctype!}`,
      );
      expectImportRejection(paddedDoctype, "IMPORT_XML_DOCTYPE_FORBIDDEN");

      // Child element foreign namespace override inside CAMT.053 must be rejected
      const childNsOverride = encodeUtf8(
        `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
  <BkToCstmrStmt xmlns="http://evil.example/ns"><Stmt/></BkToCstmrStmt>
</Document>`,
      );
      expectImportRejection(childNsOverride, "IMPORT_UNSUPPORTED_NAMESPACE");
    });

    it("does not double-decode escaped entities (&amp;xxe; stays literal) and enforces single-pass safety", () => {
      const escapedEntityCamt = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
  <BkToCstmrStmt>
    <Stmt>
      <Id>ESC-1</Id>
      <Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="PLN">20.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-03-15</Dt></Dt></Bal>
      <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="PLN">7.66</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-03-15</Dt></Dt></Bal>
      <Ntry>
        <NtryRef>ESC-TX-1</NtryRef>
        <Amt Ccy="PLN">12.34</Amt>
        <CdtDbtInd>DBIT</CdtDbtInd>
        <Sts><Cd>BOOK</Cd></Sts>
        <BookgDt><Dt>2026-03-15</Dt></BookgDt>
        <AddtlNtryInf>Literal &amp;xxe; &lt;tag&gt;</AddtlNtryInf>
      </Ntry>
    </Stmt>
  </BkToCstmrStmt>
</Document>`;
      const rows = readStatement(encodeUtf8(escapedEntityCamt));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.title).toBe("Literal &xxe; <tag>");
    });
  });

  describe("OFX 2.x (XML) and OFX 1.x (SGML) parser", () => {
    it("maps FITID, TRNAMT, DTPOSTED with timezone offsets, DTUSER, CURDEF, and credit card per-tx currency", () => {
      const ofx2 = readStatementDetailed(encodeUtf8(fixtures.valid.ofx2_single!));
      expect(ofx2.format).toBe("ofx");
      expect(ofx2.currency).toBe("PLN");
      expect(ofx2.closingBalance?.money).toEqual({
        minor: 8766n,
        currency: "PLN",
      });
      expect(ofx2.rows).toEqual([
        {
          sourceId: "OFX2-20260315-001",
          booked: "2026-03-15",
          occurred: "2026-03-14",
          amount: { minor: -1234n, currency: "PLN" },
          payee: "Piekarnia & Kawiarnia",
          title: "Kawa i pieczywo",
        },
      ]);

      const ccRows = readStatement(encodeUtf8(fixtures.valid.ofx2_creditcard!));
      expect(ccRows).toEqual([
        {
          sourceId: "CC-20260320-01",
          booked: "2026-03-20",
          occurred: null,
          amount: { minor: -1999n, currency: "EUR" },
          payee: "Cloud Host",
          title: "Cloud Host",
        },
      ]);
    });

    it("rejects DOCTYPE, depth > 32, foreign namespace, truncated STMTTRN, invalid offset, and unknown OFX variants with structured error report", () => {
      expectImportRejection(
        encodeUtf8(fixtures.invalid.ofx2_doctype!),
        "IMPORT_XML_DOCTYPE_FORBIDDEN",
      );
      expectImportRejection(
        buildDeepNestedXml(MAX_XML_DEPTH + 1, "ofx"),
        "IMPORT_XML_DEPTH_EXCEEDED",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.ofx2_foreign_namespace!),
        "IMPORT_UNSUPPORTED_NAMESPACE",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.ofx2_truncated_stmttrn!),
        "OFX_TRUNCATED_FIELD",
      );
      const ofx2VariantErr = expectImportRejection(
        encodeUtf8(fixtures.invalid.ofx2_unknown_variant!),
        "OFX_UNSUPPORTED_VARIANT",
      );
      expect(ofx2VariantErr.details).toMatchObject({
        unsupportedVariants: ["INVSTMTMSGSRSV1"],
      });

      expectImportRejection(
        encodeUtf8(fixtures.invalid.ofx1_doctype!),
        "IMPORT_XML_DOCTYPE_FORBIDDEN",
      );
      expectImportRejection(
        buildDeepNestedOfx1Sgml(MAX_XML_DEPTH + 1),
        "IMPORT_XML_DEPTH_EXCEEDED",
      );
      expectImportRejection(
        encodeUtf8(fixtures.invalid.ofx1_truncated!),
        "OFX_TRUNCATED_FIELD",
      );
      const ofx1VariantErr = expectImportRejection(
        encodeUtf8(fixtures.invalid.ofx1_unknown_variant!),
        "OFX_UNSUPPORTED_VARIANT",
      );
      expect(ofx1VariantErr.details).toMatchObject({
        unsupportedVariants: ["INVSTMTMSGSRSV1"],
      });
      expectImportRejection(
        encodeUtf8(fixtures.invalid.ofx1_invalid_offset!),
        "OFX_INVALID_DATE",
      );

      // OFX 1.x SGML external entity without DOCTYPE must also be rejected
      const ofx1Entity = encodeUtf8(
        fixtures.valid.ofx1_sgml_single!.replace("&amp;", "&xxe;"),
      );
      expectImportRejection(ofx1Entity, "IMPORT_XML_ENTITY_FORBIDDEN");
    });

    it("decodes Polish CP1250 OFX 1.x SGML statements cleanly", () => {
      const header = encodeUtf8(
        "OFXHEADER:100\r\nDATA:OFXSGML\r\nVERSION:102\r\nSECURITY:NONE\r\nENCODING:USASCII\r\nCHARSET:1250\r\nCOMPRESSION:NONE\r\nOLDFILEUID:NONE\r\nNEWFILEUID:NONE\r\n\r\n<OFX><BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STMTRS><CURDEF>PLN<BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260315<TRNAMT>-12.34<FITID>CP1250-OFX1<NAME>",
      );
      const cp1250Name = new Uint8Array([0xaf, 0xf3, 0xb3, 0xe6]); // "Żółć" in CP1250
      const tail = encodeUtf8(
        "</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>\r\n",
      );
      const bytes = new Uint8Array(header.length + cp1250Name.length + tail.length);
      bytes.set(header, 0);
      bytes.set(cp1250Name, header.length);
      bytes.set(tail, header.length + cp1250Name.length);

      const rows = readStatement(bytes);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.payee).toBe("Żółć");
      expect(rows[0]!.amount.minor).toBe(-1234n);
    });
  });

  describe("Hard limits, NUL rejection, unknown format, and isolated subprocess execution", () => {
    it("rejects payloads exceeding 10 MiB with ImportLimitError (413), NUL bytes, and unknown formats", () => {
      const oversized = new Uint8Array(MAX_IMPORT_BYTES + 1);
      let caughtOversized: unknown;
      try {
        readStatement(oversized);
      } catch (err) {
        caughtOversized = err;
      }
      expect(caughtOversized).toBeInstanceOf(ImportLimitError);
      expect((caughtOversized as ImportLimitError).statusCode).toBe(413);
      expect((caughtOversized as ImportLimitError).code).toBe(
        "IMPORT_FILE_TOO_LARGE",
      );

      const withNul = encodeUtf8(fixtures.valid.mt940_single!);
      const nulBytes = new Uint8Array(withNul.length + 1);
      nulBytes.set(withNul, 0);
      nulBytes[withNul.length] = 0x00;
      expectImportRejection(nulBytes, "IMPORT_BINARY_CONTENT_FORBIDDEN");

      expectImportRejection(
        encodeUtf8(fixtures.invalid.unknown_format!),
        "IMPORT_UNSUPPORTED_FORMAT",
      );

      // Enforce MAX_IMPORT_ROWS cap with ImportLimitError (413) across all 3 standards
      expect(() =>
        parseMt940Detailed(encodeUtf8(fixtures.valid.mt940_complex!), 2),
      ).toThrowError(ImportLimitError);
      expect(() =>
        parseCamt053(encodeUtf8(fixtures.valid.camt053_batch_and_reversal!), 2),
      ).toThrowError(ImportLimitError);
      try {
        parseOfxDetailed(encodeUtf8(fixtures.valid.ofx2_single!), 0);
        expect.unreachable("Expected ImportLimitError");
      } catch (err) {
        expect(err).toBeInstanceOf(ImportLimitError);
        expect((err as ImportLimitError).statusCode).toBe(413);
        expect((err as ImportLimitError).code).toBe("IMPORT_TOO_MANY_ROWS");
      }
    });

    it("executes inside isolated Node --permission worker via readStatementIsolated preserving bigint amounts and errors", async () => {
      const mt940Rows = await readStatementIsolated(
        encodeUtf8(fixtures.valid.mt940_single!),
      );
      const camtRows = await readStatementIsolated(
        encodeUtf8(fixtures.valid.camt053_single!),
      );
      const ofx2Rows = await readStatementIsolated(
        encodeUtf8(fixtures.valid.ofx2_single!),
      );

      expect(
        [...mt940Rows, ...camtRows, ...ofx2Rows].map((r) => r.amount.minor),
      ).toEqual([-1234n, -1234n, -1234n]);

      await expect(
        readStatementIsolated(encodeUtf8(fixtures.invalid.camt053_unbalanced!)),
      ).rejects.toSatisfy((err: unknown) => {
        return (
          err instanceof ImportValidationError &&
          err instanceof ValidationError &&
          err.code === "CAMT053_BALANCE_MISMATCH" &&
          err.statusCode === 422
        );
      });
    });
  });

  describe("Fix Round 1 security & correctness regressions", () => {
    it("blocks PI quote smuggling (<?pi x='?> and <?OFX x='?>), non-prolog PIs, and depth-33 parity in fast-xml-parser", () => {
      // Critical #1a: arbitrary PI with quoted '?> smuggling decoy + comment-wrapped malicious Document
      const piSmuggle = `<?pi x='?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"/><!-- '?><Document xmlns="http://evil.example/foreign"><BkToCstmrStmt><GrpHdr><MsgId>&xxe;</MsgId></GrpHdr><Stmt><Id>S1</Id><Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="PLN">100.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-03-15</Dt></Dt></Bal><Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="PLN">87.66</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-03-15</Dt></Dt></Bal><Ntry><Amt Ccy="PLN">12.34</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-03-15</Dt></BookgDt></Ntry></Stmt></BkToCstmrStmt></Document> -->`;
      expectImportRejection(encodeUtf8(piSmuggle), "IMPORT_INVALID_XML");

      // Critical #1b: allowed <?OFX ...?> target attempting the same quoted '?> smuggling
      const ofxPiSmuggle = `<?OFX OFXHEADER='?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"/><!-- '?><Document xmlns="http://evil.example/foreign"><BkToCstmrStmt><Stmt><Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="PLN">100.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-03-15</Dt></Dt></Bal><Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="PLN">87.66</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-03-15</Dt></Dt></Bal><Ntry><Amt Ccy="PLN">12.34</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-03-15</Dt></BookgDt></Ntry></Stmt></BkToCstmrStmt></Document> -->`;
      expectImportRejection(encodeUtf8(ofxPiSmuggle), "IMPORT_INVALID_XML");

      // Critical #1c: PI appearing after root element opens or closes is rejected
      const piInsideRoot = fixtures.valid.camt053_single!.replace(
        "<BkToCstmrStmt>",
        '<?OFX OFXHEADER="200"?><BkToCstmrStmt>',
      );
      expectImportRejection(encodeUtf8(piInsideRoot), "IMPORT_INVALID_XML");

      const piAfterRoot = `${fixtures.valid.ofx2_single!}<?OFX OFXHEADER="200"?>`;
      expectImportRejection(encodeUtf8(piAfterRoot), "IMPORT_INVALID_XML");

      // Critical #1d: fast-xml-parser's own maxNestedTags cap (maxDepth - 1) rejects depth 33 independently
      const depth33Xml = new TextDecoder().decode(
        buildDeepNestedXml(MAX_XML_DEPTH + 1, "camt"),
      );
      const fakePreflight = {
        rootTagRaw: "Document",
        rootLocalName: "Document",
        rootNamespace: "urn:iso:std:iso:20022:tech:xsd:camt.053.001.08",
        elementNamespaces: new Set([
          "urn:iso:std:iso:20022:tech:xsd:camt.053.001.08",
        ]),
        processingInstructions: [],
      };
      expect(() =>
        parsePreflightedXml(depth33Xml, fakePreflight, MAX_XML_DEPTH),
      ).toThrowError(ImportValidationError);
      try {
        parsePreflightedXml(depth33Xml, fakePreflight, MAX_XML_DEPTH);
        expect.unreachable("Expected IMPORT_XML_DEPTH_EXCEEDED");
      } catch (err) {
        expect((err as ImportValidationError).code).toBe(
          "IMPORT_XML_DEPTH_EXCEEDED",
        );
      }
      // While exact depth 32 is accepted by fast-xml-parser
      const depth32Xml = new TextDecoder().decode(
        buildDeepNestedXml(MAX_XML_DEPTH, "camt"),
      );
      expect(() =>
        parsePreflightedXml(depth32Xml, fakePreflight, MAX_XML_DEPTH),
      ).not.toThrow();
    });

    it("blocks foreign XML attribute namespaces (evil:Ccy) and xsi attribute collisions (xsi:Ccy) while allowing valid xsi:schemaLocation", () => {
      // Critical #2a: foreign-namespace attribute colliding with Ccy via removeNSPrefix
      const evilAttrCamt = fixtures.valid.camt053_single!
        .replace(
          'xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"',
          'xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08" xmlns:evil="http://evil.example/ns"',
        )
        .replace(
          '<Amt Ccy="PLN">12.34</Amt>',
          '<Amt Ccy="USD" evil:Ccy="PLN">12.34</Amt>',
        );
      expectImportRejection(
        encodeUtf8(evilAttrCamt),
        "IMPORT_UNSUPPORTED_NAMESPACE",
      );

      // Critical #2b: xsi-prefixed non-standard attribute attempting to overwrite Ccy
      const xsiCcyCamt = fixtures.valid.camt053_single!
        .replace(
          'xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"',
          'xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
        )
        .replace(
          '<Amt Ccy="PLN">12.34</Amt>',
          '<Amt Ccy="USD" xsi:Ccy="PLN">12.34</Amt>',
        );
      expectImportRejection(
        encodeUtf8(xsiCcyCamt),
        "IMPORT_UNSUPPORTED_NAMESPACE",
      );

      // Critical #2c: local-name collision with an allowed xsi attribute (type vs xsi:type)
      const xsiTypeCollision = fixtures.valid.camt053_single!
        .replace(
          'xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"',
          'xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
        )
        .replace(
          "<Stmt>",
          '<Stmt type="a" xsi:type="b">',
        );
      expectImportRejection(
        encodeUtf8(xsiTypeCollision),
        "IMPORT_INVALID_XML",
      );

      // Positive control: standard xsi:schemaLocation on Document remains valid
      const validXsiSchemaLoc = fixtures.valid.camt053_single!.replace(
        'xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"',
        'xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08 camt.053.001.08.xsd"',
      );
      const rows = readStatement(encodeUtf8(validXsiSchemaLoc));
      expect(rows.map((r) => r.amount.minor)).toEqual([-1234n]);
    });

    it("rejects malformed tag whitespace differentials (<AddtlNtryInf / >, < /Tag>, < Tag>, </ Tag>)", () => {
      const spaceBeforeGtSelfClose = fixtures.valid.camt053_single!.replace(
        "<NtryRef>NTRY-BOOK-001</NtryRef>",
        "<NtryRef>NTRY-BOOK-001</NtryRef><AddtlNtryInf / >",
      );
      expectImportRejection(
        encodeUtf8(spaceBeforeGtSelfClose),
        "IMPORT_INVALID_XML",
      );

      const spaceBeforeSlashClose = fixtures.valid.camt053_single!.replace(
        "</NtryRef>",
        "< /NtryRef>",
      );
      expectImportRejection(
        encodeUtf8(spaceBeforeSlashClose),
        "IMPORT_INVALID_XML",
      );

      const spaceAfterLtOpen = fixtures.valid.camt053_single!.replace(
        "<NtryRef>",
        "< NtryRef>",
      );
      expectImportRejection(
        encodeUtf8(spaceAfterLtOpen),
        "IMPORT_INVALID_XML",
      );

      const spaceAfterSlashClose = fixtures.valid.camt053_single!.replace(
        "</NtryRef>",
        "</ NtryRef>",
      );
      expectImportRejection(
        encodeUtf8(spaceAfterSlashClose),
        "IMPORT_INVALID_XML",
      );
    });

    it("accepts valid ISO 20022 CAMT.053 proprietary <Bal><Tp><CdOrPrtry><Prtry> balances alongside OPBD/CLBD", () => {
      const camtWithPrtryBal = fixtures.valid.camt053_single!.replace(
        "<Ntry>",
        `<Bal>
        <Tp><CdOrPrtry><Prtry>AVAIL</Prtry></CdOrPrtry></Tp>
        <Amt Ccy="PLN">87.66</Amt>
        <CdtDbtInd>CRDT</CdtDbtInd>
        <Dt><Dt>2026-03-15</Dt></Dt>
      </Bal>
      <Ntry>`,
      );
      const rows = readStatement(encodeUtf8(camtWithPrtryBal));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.amount).toEqual({ minor: -1234n, currency: "PLN" });

      // Still reject a <Bal> missing BOTH <Cd> and <Prtry>
      const camtEmptyBalTp = fixtures.valid.camt053_single!.replace(
        "<Ntry>",
        `<Bal>
        <Tp><CdOrPrtry></CdOrPrtry></Tp>
        <Amt Ccy="PLN">87.66</Amt>
        <CdtDbtInd>CRDT</CdtDbtInd>
        <Dt><Dt>2026-03-15</Dt></Dt>
      </Bal>
      <Ntry>`,
      );
      expectImportRejection(
        encodeUtf8(camtEmptyBalTp),
        "CAMT053_TRUNCATED_FIELD",
      );
    });

    it("wraps MoneyOverflowError cleanly as ImportValidationError (422) across MT940, CAMT.053, and OFX", () => {
      // 1) MT940 overflowing single amount & running sum
      const mt940Overflow = fixtures.valid.mt940_single!.replace(
        "12,34",
        "99999999999999999999,00",
      );
      const mtErr = expectImportRejection(
        encodeUtf8(mt940Overflow),
        "MT940_INVALID_AMOUNT",
        422,
      );
      expect(mtErr).toBeInstanceOf(ImportValidationError);
      expect(mtErr.details).toMatchObject({ reason: "MONEY_OVERFLOW" });

      // MT940 running sum overflow (2 lines each just below PG_BIGINT_MAX/2 + opening)
      const mt940SumOverflow =
        ":20:OVF-SUM\r\n:25:PL61109010140000071219812874\r\n:28C:1/1\r\n" +
        ":60F:C260315PLN50000000000000000,00\r\n" +
        ":61:2603150315C50000000000000000,00NTRFNONREF//OVF1\r\n" +
        ":62F:C260315PLN50000000000000000,00\r\n-\r\n";
      const mtSumErr = expectImportRejection(
        encodeUtf8(mt940SumOverflow),
        "MT940_INVALID_AMOUNT",
        422,
      );
      expect(mtSumErr).toBeInstanceOf(ImportValidationError);

      // 2) CAMT.053 overflowing amount & running sum
      const camtOverflow = fixtures.valid.camt053_single!.replace(
        '<Amt Ccy="PLN">12.34</Amt>',
        '<Amt Ccy="PLN">99999999999999999999.00</Amt>',
      );
      const camtErr = expectImportRejection(
        encodeUtf8(camtOverflow),
        "CAMT053_INVALID_AMOUNT",
        422,
      );
      expect(camtErr).toBeInstanceOf(ImportValidationError);
      expect(camtErr.details).toMatchObject({ reason: "MONEY_OVERFLOW" });

      const camtSumOverflow = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
  <BkToCstmrStmt>
    <Stmt>
      <Id>OVF-SUM</Id>
      <Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="PLN">50000000000000000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-03-15</Dt></Dt></Bal>
      <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="PLN">50000000000000000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-03-15</Dt></Dt></Bal>
      <Ntry><Amt Ccy="PLN">50000000000000000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-03-15</Dt></BookgDt></Ntry>
    </Stmt>
  </BkToCstmrStmt>
</Document>`;
      const camtSumErr = expectImportRejection(
        encodeUtf8(camtSumOverflow),
        "CAMT053_INVALID_AMOUNT",
        422,
      );
      expect(camtSumErr).toBeInstanceOf(ImportValidationError);

      // 3) OFX 2.x & OFX 1.x overflowing amount
      const ofx2Overflow = fixtures.valid.ofx2_single!.replace(
        "<TRNAMT>-12.34</TRNAMT>",
        "<TRNAMT>-99999999999999999999.00</TRNAMT>",
      );
      const ofx2Err = expectImportRejection(
        encodeUtf8(ofx2Overflow),
        "OFX_INVALID_AMOUNT",
        422,
      );
      expect(ofx2Err).toBeInstanceOf(ImportValidationError);
      expect(ofx2Err.details).toMatchObject({ reason: "MONEY_OVERFLOW" });

      const ofx1Overflow = fixtures.valid.ofx1_sgml_single!.replace(
        "<TRNAMT>-12.34",
        "<TRNAMT>-99999999999999999999.00",
      );
      const ofx1Err = expectImportRejection(
        encodeUtf8(ofx1Overflow),
        "OFX_INVALID_AMOUNT",
        422,
      );
      expect(ofx1Err).toBeInstanceOf(ImportValidationError);
      expect(ofx1Err.details).toMatchObject({ reason: "MONEY_OVERFLOW" });
    });

    it("rejects zero currency rates (<CURRATE>0 / 0.0000 / 0,00) in OFX 2.x and OFX 1.x statements", () => {
      for (const badRate of ["0", "0.0", "0.0000", "0,00"]) {
        const ofx2ZeroRate = fixtures.valid.ofx2_single!.replace(
          "<FITID>OFX2-20260315-001</FITID>",
          `<FITID>OFX2-20260315-001</FITID><CURRENCY><CURSYM>EUR</CURSYM><CURRATE>${badRate}</CURRATE></CURRENCY>`,
        );
        expectImportRejection(
          encodeUtf8(ofx2ZeroRate),
          "OFX_INVALID_FORMAT",
          422,
        );

        const ofx1ZeroRate = fixtures.valid.ofx1_sgml_single!.replace(
          "<FITID>OFX1-20260315-001",
          `<FITID>OFX1-20260315-001\n<CURRENCY><CURSYM>EUR<CURRATE>${badRate}</CURRENCY>`,
        );
        expectImportRejection(
          encodeUtf8(ofx1ZeroRate),
          "OFX_INVALID_FORMAT",
          422,
        );
      }

      // Sanity check: strictly positive fractional rate (e.g. 0.0001) is accepted
      const ofx2ValidRate = fixtures.valid.ofx2_single!.replace(
        "<FITID>OFX2-20260315-001</FITID>",
        "<FITID>OFX2-20260315-001</FITID><CURRENCY><CURSYM>EUR</CURSYM><CURRATE>0.0001</CURRATE></CURRENCY>",
      );
      const validRows = readStatement(encodeUtf8(ofx2ValidRate));
      expect(validRows).toHaveLength(1);
      expect(validRows[0]!.amount.currency).toBe("EUR");
    });
  });
});
