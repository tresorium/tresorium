import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { minor } from "../../packages/core/src/money.js";
import { DomainError, ValidationError } from "../../packages/core/src/types.js";
import { readGrid } from "../../packages/imports/src/grid.js";
import {
  MAX_DECOMPRESSED_BYTES,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_COLS,
  MAX_IMPORT_ROWS,
  PARSE_TIMEOUT_MS,
  runIsolatedParser,
  WORKER_MAX_OLD_SPACE_MB,
} from "../../packages/imports/src/limits.js";
import {
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "../fixtures");

async function buildZip(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly content: string | Uint8Array;
    readonly level?: number;
    readonly dataDescriptor?: boolean;
  }>,
): Promise<Uint8Array> {
  const writer = new Uint8ArrayWriter();
  const zipWriter = new ZipWriter(writer, {
    useWebWorkers: false,
    useCompressionStream: true,
  });
  for (const entry of entries) {
    const reader =
      typeof entry.content === "string"
        ? new TextReader(entry.content)
        : new Uint8ArrayReader(entry.content);
    await zipWriter.add(entry.name, reader, {
      level: entry.level ?? 6,
      ...(entry.dataDescriptor !== undefined
        ? { dataDescriptor: entry.dataDescriptor }
        : {}),
    });
  }
  await zipWriter.close();
  return writer.getData();
}

function makeMinimalXlsxEntries(overrides?: {
  readonly contentTypes?: string;
  readonly rootRels?: string;
  readonly workbook?: string;
  readonly workbookRels?: string;
  readonly styles?: string;
  readonly sharedStrings?: string;
  readonly sheet1?: string;
  readonly extraEntries?: ReadonlyArray<{
    readonly name: string;
    readonly content: string | Uint8Array;
    readonly level?: number;
  }>;
}): Array<{ name: string; content: string | Uint8Array; level?: number }> {
  const entries: Array<{ name: string; content: string | Uint8Array; level?: number }> = [
    {
      name: "[Content_Types].xml",
      content:
        overrides?.contentTypes ??
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`,
    },
    {
      name: "_rels/.rels",
      content:
        overrides?.rootRels ??
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      content:
        overrides?.workbook ??
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <workbookPr date1904="0"/>
  <sheets>
    <sheet name="Sheet1" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content:
        overrides?.workbookRels ??
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    },
    {
      name: "xl/styles.xml",
      content:
        overrides?.styles ??
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>
  </numFmts>
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
  <borders count="1"><border/></borders>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      content:
        overrides?.sheet1 ??
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Value</t></is></c></row>
    <row r="2"><c r="A2" t="n"><v>12.34</v></c></row>
  </sheetData>
</worksheet>`,
    },
  ];
  if (overrides?.sharedStrings) {
    entries.push({
      name: "xl/sharedStrings.xml",
      content: overrides.sharedStrings,
    });
  }
  if (overrides?.extraEntries) {
    entries.push(...overrides.extraEntries);
  }
  return entries;
}

/**
 * Patches all local file header (PK\x03\x04) and central directory header (PK\x01\x02)
 * uncompressedSize fields for entries whose filename matches `targetFilename` so the
 * archive lies about its decompressed size while keeping local == central headers.
 */
function spoofZipEntryUncompressedSize(
  zipBytes: Uint8Array,
  targetFilename: string,
  spoofedSize: number,
): Uint8Array {
  const patched = new Uint8Array(zipBytes);
  const view = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);
  const targetBytes = new TextEncoder().encode(targetFilename);

  for (let i = 0; i <= patched.length - 30; i += 1) {
    // Local File Header: 0x04034b50
    if (
      patched[i] === 0x50 &&
      patched[i + 1] === 0x4b &&
      patched[i + 2] === 0x03 &&
      patched[i + 3] === 0x04
    ) {
      const nameLen = view.getUint16(i + 26, true);
      if (
        nameLen === targetBytes.length &&
        i + 30 + nameLen <= patched.length &&
        targetBytes.every((b, idx) => patched[i + 30 + idx] === b)
      ) {
        view.setUint32(i + 22, spoofedSize, true);
      }
    }
    // Central Directory Header: 0x02014b50
    if (
      i <= patched.length - 46 &&
      patched[i] === 0x50 &&
      patched[i + 1] === 0x4b &&
      patched[i + 2] === 0x01 &&
      patched[i + 3] === 0x02
    ) {
      const nameLen = view.getUint16(i + 28, true);
      if (
        nameLen === targetBytes.length &&
        i + 46 + nameLen <= patched.length &&
        targetBytes.every((b, idx) => patched[i + 46 + idx] === b)
      ) {
        view.setUint32(i + 24, spoofedSize, true);
      }
    }
  }
  return patched;
}

/**
 * Patches an entry filename inside a valid ZIP archive in-place (preserving length)
 * so we can construct adversarial path-traversal ZIPs that ZipWriter itself refuses to emit.
 */
function patchZipFilenameInPlace(
  zipBytes: Uint8Array,
  originalName: string,
  replacementName: string,
): Uint8Array {
  if (originalName.length !== replacementName.length) {
    throw new Error("In-place filename patch requires identical byte length");
  }
  const patched = new Uint8Array(zipBytes);
  const orig = new TextEncoder().encode(originalName);
  const repl = new TextEncoder().encode(replacementName);
  let occurrences = 0;

  for (let i = 0; i <= patched.length - orig.length; i += 1) {
    let matches = true;
    for (let j = 0; j < orig.length; j += 1) {
      if (patched[i + j] !== orig[j]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      patched.set(repl, i);
      occurrences += 1;
    }
  }
  if (occurrences < 2) {
    throw new Error(`Expected >= 2 occurrences of ${originalName}, got ${occurrences}`);
  }
  return patched;
}

describe("M1-14 · keep_excel_digits · Safe CSV & Excel imports", () => {
  it("preserves every lexical digit in tests/fixtures/precision.xlsx (90071992547409.93 -> 9007199254740993n)", async () => {
    // Sanity check: IEEE-754 float64 loses the last digit on this exact value (.93 -> .94)
    expect(Number("90071992547409.93").toFixed(2)).toBe("90071992547409.94");

    const bytes = new Uint8Array(
      readFileSync(path.join(FIXTURES_DIR, "precision.xlsx")),
    );
    const grid = await readGrid(bytes, "utf-8");

    expect(grid).toEqual([
      ["Data", "Opis", "Kwota", "Waluta"],
      ["2025-01-01", "Przelew główny — Łódź", "90071992547409.93", "PLN"],
    ]);

    const result = minor(grid[1]![2]!, "PLN");
    expect(result).toBe(9007199254740993n);
  });

  it("does not fabricate or recover digits already rounded in Excel XML", async () => {
    const xlsxBytes = await buildZip(
      makeMinimalXlsxEntries({
        sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="n"><v>90071992547409.92</v></c><c r="B1" t="n"><v>1.23456789012345E+15</v></c></row>
  </sheetData>
</worksheet>`,
      }),
    );

    const grid = await readGrid(xlsxBytes, "utf-8");
    expect(grid[0]).toEqual(["90071992547409.92", "1.23456789012345E+15"]);
    expect(minor(grid[0]![0]!, "PLN")).toBe(9007199254740992n);
  });

  it("decodes tests/fixtures/precision.csv with CP1250 Polish diacritics, quotes, embedded commas, and exact bigint digits", async () => {
    const bytes = new Uint8Array(
      readFileSync(path.join(FIXTURES_DIR, "precision.csv")),
    );

    // Explicit UTF-8 must reject CP1250 bytes instead of silently producing U+FFFD
    await expect(readGrid(bytes, "utf-8")).rejects.toMatchObject({
      code: "IMPORT_INVALID_ENCODING",
    });

    const gridCp1250 = await readGrid(bytes, "cp1250");
    const gridWin1250 = await readGrid(bytes, "windows-1250");

    const expected = [
      ["Data", "Odbiorca", "Opis", "Kwota", "Waluta"],
      [
        "2025-01-01",
        "Kowalski, Jan",
        'Zażółć gęślą jaźń — "Łódź", przelew',
        "90071992547409.93",
        "PLN",
      ],
    ];
    expect(gridCp1250).toEqual(expected);
    expect(gridWin1250).toEqual(expected);

    const result = minor(gridCp1250[1]![3]!, "PLN");
    expect(result).toBe(9007199254740993n);
  });

  it("handles semicolon-delimited UTF-8 Polish bank CSV with BOM, multiline quoted fields, and negative amounts", async () => {
    const csv =
      '\uFEFFData;Odbiorca;Tytuł;Kwota\r\n' +
      '2025-02-14;"Żabka Polska Sp. z o.o.";"Zakupy, paragon ""123""\nKraków";-1234,56\r\n' +
      '2025-02-15;Pracodawca;Wynagrodzenie;+12500,00\r\n';
    const bytes = new TextEncoder().encode(csv);

    const grid = await readGrid(bytes, "utf-8");
    expect(grid).toEqual([
      ["Data", "Odbiorca", "Tytuł", "Kwota"],
      [
        "2025-02-14",
        "Żabka Polska Sp. z o.o.",
        'Zakupy, paragon "123"\nKraków',
        "-1234,56",
      ],
      ["2025-02-15", "Pracodawca", "Wynagrodzenie", "+12500,00"],
    ]);
  });

  it("decodes Excel dates accurately across both 1900 (including leap-year bug boundary) and 1904 epochs", async () => {
    const xlsx1900 = await buildZip(
      makeMinimalXlsxEntries({
        workbook: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <workbookPr date1904="0"/>
  <sheets><sheet name="Epoch1900" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
        sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" s="1" t="n"><v>1</v></c></row>
    <row r="2"><c r="A2" s="1" t="n"><v>59</v></c></row>
    <row r="3"><c r="A3" s="1" t="n"><v>61</v></c></row>
    <row r="4"><c r="A4" s="1" t="n"><v>45658</v></c></row>
  </sheetData>
</worksheet>`,
      }),
    );

    const grid1900 = await readGrid(xlsx1900, "utf-8");
    expect(grid1900).toEqual([
      ["1900-01-01"],
      ["1900-02-28"],
      ["1900-03-01"],
      ["2025-01-01"],
    ]);

    const xlsx1904 = await buildZip(
      makeMinimalXlsxEntries({
        workbook: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <workbookPr date1904="1"/>
  <sheets><sheet name="Epoch1904" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
        sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" s="1" t="n"><v>0</v></c></row>
    <row r="2"><c r="A2" s="1" t="n"><v>1</v></c></row>
    <row r="3"><c r="A3" s="1" t="n"><v>44196</v></c></row>
    <row r="4"><c r="A4" s="1" t="n"><v>44561</v></c></row>
  </sheetData>
</worksheet>`,
      }),
    );

    const grid1904 = await readGrid(xlsx1904, "utf-8");
    expect(grid1904).toEqual([
      ["1904-01-01"],
      ["1904-01-02"],
      ["2025-01-01"],
      ["2026-01-01"],
    ]);
  });

  describe("security rejections", () => {
    it("rejects ZIP bomb expanding beyond 50 MiB (both honest and spoofed small uncompressedSize headers)", async () => {
      // 52 MiB of zeros compresses down to ~52 KiB (well under the 10 MiB input limit!)
      const bombPayload = new Uint8Array(52 * 1024 * 1024);
      const honestBomb = await buildZip([
        ...makeMinimalXlsxEntries(),
        {
          name: "xl/media/bomb.dat",
          content: bombPayload,
          level: 9,
          dataDescriptor: false,
        },
      ]);
      expect(honestBomb.byteLength).toBeLessThan(200 * 1024);

      await expect(readGrid(honestBomb, "utf-8")).rejects.toMatchObject({
        statusCode: 413,
        code: "ZIP_BOMB_DETECTED",
      });

      // Now spoof BOTH local & central directory headers (with no data descriptor)
      // to claim uncompressedSize = 16 bytes so local == central == 16, bypassing
      // header-only checks and forcing the real streaming decompressor counter to abort at 50 MiB!
      const spoofedBomb = spoofZipEntryUncompressedSize(
        honestBomb,
        "xl/media/bomb.dat",
        16,
      );

      await expect(readGrid(spoofedBomb, "utf-8")).rejects.toMatchObject({
        statusCode: 413,
        code: "ZIP_BOMB_DETECTED",
      });

      // Multi-entry cumulative bomb: 6 entries x 9 MiB = 54 MiB (> 50 MiB total)
      // Each entry alone is under 50 MiB, proving cumulative stream tracking across entries.
      const chunk9MiB = new Uint8Array(9 * 1024 * 1024);
      const multiEntryBomb = await buildZip([
        ...makeMinimalXlsxEntries(),
        { name: "xl/media/part1.dat", content: chunk9MiB, level: 9 },
        { name: "xl/media/part2.dat", content: chunk9MiB, level: 9 },
        { name: "xl/media/part3.dat", content: chunk9MiB, level: 9 },
        { name: "xl/media/part4.dat", content: chunk9MiB, level: 9 },
        { name: "xl/media/part5.dat", content: chunk9MiB, level: 9 },
        { name: "xl/media/part6.dat", content: chunk9MiB, level: 9 },
      ]);
      expect(multiEntryBomb.byteLength).toBeLessThan(200 * 1024);
      await expect(readGrid(multiEntryBomb, "utf-8")).rejects.toMatchObject({
        statusCode: 413,
        code: "ZIP_BOMB_DETECTED",
      });
    });

    it("rejects ZIP path traversal entries", async () => {
      const zipWithPlaceholder = await buildZip([
        ...makeMinimalXlsxEntries(),
        { name: "xl/safe01.xml", content: "<x/>" },
      ]);
      // Patch "xl/safe01.xml" (13 bytes) -> "../evil01.xml" (13 bytes)
      const traversalZip = patchZipFilenameInPlace(
        zipWithPlaceholder,
        "xl/safe01.xml",
        "../evil01.xml",
      );

      await expect(readGrid(traversalZip, "utf-8")).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ValidationError &&
          err.code === "IMPORT_ZIP_PATH_TRAVERSAL",
      );
    });

    it("rejects XLSX files containing formulas (<f>, self-closing shared <f/>, or prefixed <x:f>)", async () => {
      const directFormula = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="n"><f>1+1</f><v>2</v></c></row>
  </sheetData>
</worksheet>`,
        }),
      );
      await expect(readGrid(directFormula, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_FORMULA_FORBIDDEN",
      });

      const sharedFormula = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="n"><f t="shared" si="0"/><v>42</v></c></row>
  </sheetData>
</worksheet>`,
        }),
      );
      await expect(readGrid(sharedFormula, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_FORMULA_FORBIDDEN",
      });

      const prefixedFormula = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <x:sheetData>
    <x:row r="1"><x:c r="A1" t="n"><x:f>SUM(B1:B2)</x:f><x:v>10</x:v></x:c></x:row>
  </x:sheetData>
</x:worksheet>`,
        }),
      );
      await expect(readGrid(prefixedFormula, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_FORMULA_FORBIDDEN",
      });
    });

    it("rejects XLSX files containing VBA macros or macro-enabled content types", async () => {
      const withVbaBin = await buildZip(
        makeMinimalXlsxEntries({
          extraEntries: [
            {
              name: "xl/vbaProject.bin",
              content: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]),
            },
          ],
        }),
      );
      await expect(readGrid(withVbaBin, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_MACRO_FORBIDDEN",
      });

      const withMacroContentType = await buildZip(
        makeMinimalXlsxEntries({
          contentTypes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`,
        }),
      );
      await expect(readGrid(withMacroContentType, "utf-8")).rejects.toMatchObject(
        {
          statusCode: 422,
          code: "IMPORT_MACRO_FORBIDDEN",
        },
      );
    });

    it("rejects XLSX files containing external relationships or XML DOCTYPE/XXE", async () => {
      const withExternalRel = await buildZip(
        makeMinimalXlsxEntries({
          workbookRels: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://evil.example/exfil" TargetMode="External"/>
</Relationships>`,
        }),
      );
      await expect(readGrid(withExternalRel, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_EXTERNAL_REL_FORBIDDEN",
      });

      const withDoctypeXxe = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<!DOCTYPE worksheet [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>&xxe;</t></is></c></row>
  </sheetData>
</worksheet>`,
        }),
      );
      await expect(readGrid(withDoctypeXxe, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_XML_DOCTYPE_FORBIDDEN",
      });
    });

    it("rejects PDF files immediately by magic bytes", async () => {
      const pdfBytes = new TextEncoder().encode(
        "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
      );
      await expect(readGrid(pdfBytes, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "UNSUPPORTED_PDF",
      });
    });

    it("rejects legacy binary .xls (OLE2) with clear conversion guidance to .xlsx/.csv", async () => {
      const ole2Bytes = new Uint8Array([
        0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00, 0x00, 0x00,
      ]);

      let caught: unknown;
      try {
        await readGrid(ole2Bytes, "utf-8");
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ValidationError);
      expect((caught as ValidationError).code).toBe("LEGACY_XLS_UNSUPPORTED");
      expect((caught as ValidationError).message).toMatch(/\.xlsx/i);
      expect((caught as ValidationError).message).toMatch(/\.csv/i);
    });
  });

  describe("hard limits & isolated no-network parser subprocess", () => {
    it("exports the exact required security limit constants", () => {
      expect(MAX_IMPORT_BYTES).toBe(10 * 1024 * 1024);
      expect(MAX_IMPORT_ROWS).toBe(100_000);
      expect(MAX_IMPORT_COLS).toBe(100);
      expect(MAX_DECOMPRESSED_BYTES).toBe(50 * 1024 * 1024);
      expect(PARSE_TIMEOUT_MS).toBe(10_000);
      expect(WORKER_MAX_OLD_SPACE_MB).toBe(256);
    });

    it("rejects inputs larger than 10 MiB with HTTP 413", async () => {
      const oversized = new Uint8Array(MAX_IMPORT_BYTES + 1);
      oversized.fill(0x61); // 'a'

      await expect(readGrid(oversized, "utf-8")).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof DomainError &&
          err.statusCode === 413 &&
          err.code === "IMPORT_FILE_TOO_LARGE",
      );
    });

    it("rejects CSV and XLSX inputs exceeding 100 columns or 100,000 rows (including sparse XLSX coordinate bombs)", async () => {
      // 101 columns in CSV
      const wideCsv = new TextEncoder().encode(
        `${Array.from({ length: 101 }, (_, i) => `c${i}`).join(",")}\n`,
      );
      await expect(readGrid(wideCsv, "utf-8")).rejects.toMatchObject({
        code: "IMPORT_TOO_MANY_COLS",
      });

      // 100,001 rows in CSV
      const tallCsv = new TextEncoder().encode("1\n".repeat(100_001));
      await expect(readGrid(tallCsv, "utf-8")).rejects.toMatchObject({
        code: "IMPORT_TOO_MANY_ROWS",
      });

      // Sparse XLSX coordinate bomb: column CW (101)
      const wideXlsx = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="CW1" t="n"><v>1</v></c></row>
  </sheetData>
</worksheet>`,
        }),
      );
      await expect(readGrid(wideXlsx, "utf-8")).rejects.toMatchObject({
        code: "IMPORT_TOO_MANY_COLS",
      });

      // Sparse XLSX coordinate bomb: row 100001 (would otherwise allocate 100k+ empty rows!)
      const tallXlsx = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="100001"><c r="A100001" t="n"><v>1</v></c></row>
  </sheetData>
</worksheet>`,
        }),
      );
      await expect(readGrid(tallXlsx, "utf-8")).rejects.toMatchObject({
        code: "IMPORT_TOO_MANY_ROWS",
      });
    });

    it("executes parsers in a separate Node child process with 256 MiB heap cap, zero network, zero fs.write, sanitized env, and hard SIGKILL timeout", async () => {
      const secretKey = "TRESORIUM_TEST_SECRET_DO_NOT_LEAK";
      process.env[secretKey] = "super-secret-value";
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tresorium-sandbox-probe-"));
      const probePath = path.join(tmpDir, "probe.mjs");
      writeFileSync(
        probePath,
        `
import fs from "node:fs";
import net from "node:net";

export async function probeSandbox(_bytes, meta) {
  let netBlockedCode = "ALLOWED";
  try {
    await new Promise((resolve, reject) => {
      const sock = net.connect(80, "127.0.0.1", () => {
        sock.destroy();
        resolve();
      });
      sock.on("error", reject);
    });
  } catch (err) {
    netBlockedCode = err?.code ?? String(err);
  }

  let fetchBlockedCode = "ALLOWED";
  try {
    await fetch("http://127.0.0.1:80");
  } catch (err) {
    fetchBlockedCode = err?.code ?? err?.cause?.code ?? String(err);
  }

  let fsReadOutsideBlockedCode = "ALLOWED";
  try {
    fs.readFileSync("/etc/hosts", "utf8");
  } catch (err) {
    fsReadOutsideBlockedCode = err?.code ?? String(err);
  }

  let evalBlocked = false;
  try {
    new Function("return 1")();
  } catch {
    evalBlocked = true;
  }

  return {
    pid: process.pid,
    execArgv: process.execArgv,
    hasNet: process.permission.has("net"),
    hasFsWrite: process.permission.has("fs.write"),
    hasChild: process.permission.has("child"),
    hasWorker: process.permission.has("worker"),
    leakedSecret: Object.prototype.hasOwnProperty.call(process.env, meta.secretKey),
    netBlockedCode,
    fetchBlockedCode,
    fsReadOutsideBlockedCode,
    evalBlocked,
    bigintRoundtrip: 9007199254740993n,
  };
}

export async function stallWorker(_bytes, meta) {
  await new Promise((resolve) => setTimeout(resolve, meta.delayMs));
  return "done";
}

export async function noisyOomWorker() {
  // Emit >24 KiB of stderr noise (exceeding old 8 KiB cap and 16 KiB rolling tail)
  // before triggering a real V8 heap OOM so incremental OOM detection is proven.
  const noiseLine = "warning: noisy diagnostic stack line ".padEnd(120, "x") + "\\n";
  for (let i = 0; i < 250; i += 1) {
    process.stderr.write(noiseLine);
  }
  const chunks = [];
  while (true) {
    chunks.push(new Array(1024 * 64).fill("oom-payload-" + chunks.length));
  }
}
`,
      );

      try {
        const probeModuleUrl = pathToFileURL(probePath).href;

        const probe = await runIsolatedParser<
          { readonly secretKey: string },
          {
            readonly pid: number;
            readonly execArgv: readonly string[];
            readonly hasNet: boolean;
            readonly hasFsWrite: boolean;
            readonly hasChild: boolean;
            readonly hasWorker: boolean;
            readonly leakedSecret: boolean;
            readonly netBlockedCode: string;
            readonly fetchBlockedCode: string;
            readonly fsReadOutsideBlockedCode: string;
            readonly evalBlocked: boolean;
            readonly bigintRoundtrip: bigint;
          }
        >({
          moduleUrl: probeModuleUrl,
          exportName: "probeSandbox",
          bytes: new Uint8Array([1, 2, 3]),
          meta: { secretKey },
          extraReadRoots: [tmpDir],
        });

        expect(probe.pid).not.toBe(process.pid);
        expect(probe.execArgv).toContain("--permission");
        expect(probe.execArgv).toContain(
          `--max-old-space-size=${WORKER_MAX_OLD_SPACE_MB}`,
        );
        expect(probe.execArgv).toContain(
          "--disallow-code-generation-from-strings",
        );
        expect(probe.hasNet).toBe(false);
        expect(probe.hasFsWrite).toBe(false);
        expect(probe.hasChild).toBe(false);
        expect(probe.hasWorker).toBe(false);
        expect(probe.leakedSecret).toBe(false);
        expect(probe.netBlockedCode).toBe("ERR_ACCESS_DENIED");
        expect(probe.fetchBlockedCode).toBe("ERR_ACCESS_DENIED");
        expect(probe.fsReadOutsideBlockedCode).toBe("ERR_ACCESS_DENIED");
        expect(probe.evalBlocked).toBe(true);
        expect(probe.bigintRoundtrip).toBe(9007199254740993n);

        // Verify hard wall-clock timeout kills a stalled parser worker
        const startedAt = Date.now();
        await expect(
          runIsolatedParser({
            moduleUrl: probeModuleUrl,
            exportName: "stallWorker",
            bytes: new Uint8Array(0),
            meta: { delayMs: 5_000 },
            timeoutMs: 250,
            extraReadRoots: [tmpDir],
          }),
        ).rejects.toMatchObject({
          statusCode: 408,
          code: "IMPORT_TIMEOUT",
        });
        expect(Date.now() - startedAt).toBeLessThan(3_000);

        // Verify V8 OOM detection still returns 413 IMPORT_MEMORY_LIMIT_EXCEEDED even after >24 KiB of stderr noise
        await expect(
          runIsolatedParser({
            moduleUrl: probeModuleUrl,
            exportName: "noisyOomWorker",
            bytes: new Uint8Array(0),
            timeoutMs: 8_000,
            maxOldSpaceMb: 32,
            extraReadRoots: [tmpDir],
          }),
        ).rejects.toMatchObject({
          statusCode: 413,
          code: "IMPORT_MEMORY_LIMIT_EXCEEDED",
        });
      } finally {
        delete process.env[secretKey];
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("security review Fix Round 1 adversarial bypass regressions", () => {
    /**
     * Builds a raw STORE Local File Header (PK\x03\x04) for smuggling into an unreferenced gap.
     */
    function buildRawLocalFileHeader(
      filename: string,
      payload: Uint8Array,
      declaredUncompressedSize = payload.byteLength,
    ): Uint8Array {
      const nameBytes = new TextEncoder().encode(filename);
      const out = new Uint8Array(30 + nameBytes.byteLength + payload.byteLength);
      const view = new DataView(out.buffer);
      view.setUint32(0, 0x04034b50, true); // LFH signature
      view.setUint16(4, 20, true); // version needed
      view.setUint16(6, 0, true); // flags
      view.setUint16(8, 0, true); // method = STORE
      view.setUint32(14, 0, true); // crc32
      view.setUint32(18, payload.byteLength, true); // compressed size
      view.setUint32(22, declaredUncompressedSize, true); // uncompressed size
      view.setUint16(26, nameBytes.byteLength, true); // filename length
      view.setUint16(28, 0, true); // extra length
      out.set(nameBytes, 30);
      out.set(payload, 30 + nameBytes.byteLength);
      return out;
    }

    /**
     * Locates EOCDR and returns { eocdrOffset, cdOffset, cdSize }.
     */
    function findEocdr(zipBytes: Uint8Array): {
      eocdrOffset: number;
      cdOffset: number;
      cdSize: number;
    } {
      const view = new DataView(
        zipBytes.buffer,
        zipBytes.byteOffset,
        zipBytes.byteLength,
      );
      for (let i = zipBytes.byteLength - 22; i >= 0; i -= 1) {
        if (view.getUint32(i, true) === 0x06054b50) {
          return {
            eocdrOffset: i,
            cdSize: view.getUint32(i + 12, true),
            cdOffset: view.getUint32(i + 16, true),
          };
        }
      }
      throw new Error("EOCDR not found");
    }

    /**
     * Splices `injectedBytes` at `insertOffset` (<= cdOffset) and adjusts all Central
     * Directory localHeaderOffset values >= insertOffset plus EOCDR.cdOffset so the
     * Central Directory remains 100% consistent while hiding an unreferenced gap entry.
     */
    function spliceZipGap(
      zipBytes: Uint8Array,
      insertOffset: number,
      injectedBytes: Uint8Array,
    ): Uint8Array {
      const { eocdrOffset, cdOffset } = findEocdr(zipBytes);
      const out = new Uint8Array(zipBytes.byteLength + injectedBytes.byteLength);
      out.set(zipBytes.subarray(0, insertOffset), 0);
      out.set(injectedBytes, insertOffset);
      out.set(zipBytes.subarray(insertOffset), insertOffset + injectedBytes.byteLength);

      const view = new DataView(out.buffer);
      const newCdOffset = cdOffset + injectedBytes.byteLength;
      const newEocdrOffset = eocdrOffset + injectedBytes.byteLength;

      // Update EOCDR cdOffset
      view.setUint32(newEocdrOffset + 16, newCdOffset, true);

      // Update every CD entry whose local header offset >= insertOffset
      let pos = newCdOffset;
      while (pos < newEocdrOffset) {
        if (view.getUint32(pos, true) !== 0x02014b50) {
          throw new Error(`Invalid CDH signature at ${pos}`);
        }
        const nameLen = view.getUint16(pos + 28, true);
        const extraLen = view.getUint16(pos + 30, true);
        const commentLen = view.getUint16(pos + 32, true);
        const origLocalOffset = view.getUint32(pos + 42, true);
        if (origLocalOffset >= insertOffset) {
          view.setUint32(pos + 42, origLocalOffset + injectedBytes.byteLength, true);
        }
        pos += 46 + nameLen + extraLen + commentLen;
      }

      return out;
    }

    /**
     * Patches Central Directory `versionMadeBy` and `externalFileAttributes` for a target entry.
     */
    function patchCdExternalAttrs(
      zipBytes: Uint8Array,
      targetFilename: string,
      externalAttrs: number,
      versionMadeBy?: number,
    ): Uint8Array {
      const out = new Uint8Array(zipBytes);
      const view = new DataView(out.buffer);
      const { eocdrOffset, cdOffset } = findEocdr(out);
      const targetBytes = new TextEncoder().encode(targetFilename);
      let pos = cdOffset;
      let patched = 0;
      while (pos < eocdrOffset) {
        if (view.getUint32(pos, true) !== 0x02014b50) {
          throw new Error(`Invalid CDH signature at ${pos}`);
        }
        const nameLen = view.getUint16(pos + 28, true);
        const extraLen = view.getUint16(pos + 30, true);
        const commentLen = view.getUint16(pos + 32, true);
        if (
          nameLen === targetBytes.byteLength &&
          targetBytes.every((b, idx) => out[pos + 46 + idx] === b)
        ) {
          if (versionMadeBy !== undefined) {
            view.setUint16(pos + 4, versionMadeBy, true);
          }
          view.setUint32(pos + 38, externalAttrs >>> 0, true);
          patched += 1;
        }
        pos += 46 + nameLen + extraLen + commentLen;
      }
      if (patched !== 1) {
        throw new Error(`Expected 1 CD entry for ${targetFilename}, patched ${patched}`);
      }
      return out;
    }

    it("Finding #1: blocks unreferenced Local File Header gap injection (both formula injection and bogus huge-size LFH)", async () => {
      const cleanXlsx = await buildZip(makeMinimalXlsxEntries());
      const { cdOffset } = findEocdr(cleanXlsx);

      // 1a: Splice an unreferenced Local File Header with a formula worksheet right before Central Directory
      const evilSheetPayload = new TextEncoder().encode(
        `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="n"><f>1+1</f><v>42</v></c></row></sheetData></worksheet>`,
      );
      const smuggledFormulaLfh = buildRawLocalFileHeader(
        "xl/worksheets/sheet1.xml",
        evilSheetPayload,
      );
      const gapFormulaZip = spliceZipGap(cleanXlsx, cdOffset, smuggledFormulaLfh);
      await expect(readGrid(gapFormulaZip, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_ZIP_AMBIGUOUS",
      });

      // 1b: Splice an unreferenced Local File Header with bogus 2 GiB declared uncompressedSize
      // in a gap BETWEEN two legitimate entries (offset of 2nd CD entry)
      const view = new DataView(cleanXlsx.buffer, cleanXlsx.byteOffset, cleanXlsx.byteLength);
      const firstCdNameLen = view.getUint16(cdOffset + 28, true);
      const firstCdExtraLen = view.getUint16(cdOffset + 30, true);
      const firstCdCommentLen = view.getUint16(cdOffset + 32, true);
      const secondCdPos = cdOffset + 46 + firstCdNameLen + firstCdExtraLen + firstCdCommentLen;
      const secondLocalOffset = view.getUint32(secondCdPos + 42, true);

      const smuggledBombLfh = buildRawLocalFileHeader(
        "xl/worksheets/sheet99.xml",
        new TextEncoder().encode("<x/>"),
        0x7fffffff, // 2 GiB bogus size that would trigger off-heap Buffer.alloc if reached
      );
      const midGapBombZip = spliceZipGap(cleanXlsx, secondLocalOffset, smuggledBombLfh);
      await expect(readGrid(midGapBombZip, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_ZIP_AMBIGUOUS",
      });
    });

    it("Finding #2: blocks spoofed Central Directory directory bits (Unix S_IFDIR & MS-DOS 0x10) while allowing valid empty trailing-slash directory entries", async () => {
      const formulaXlsx = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="n"><f>1+1</f><v>99</v></c></row>
  </sheetData>
</worksheet>`,
        }),
      );

      // 2a: Unix S_IFDIR (0x41ed0000, versionMadeBy = Unix 3<<8 | 20)
      const unixSpoofedDir = patchCdExternalAttrs(
        formulaXlsx,
        "xl/worksheets/sheet1.xml",
        0x41ed0000,
        (3 << 8) | 20,
      );
      await expect(readGrid(unixSpoofedDir, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_ZIP_AMBIGUOUS",
      });

      // 2b: MS-DOS directory bit (0x10, versionMadeBy = DOS 0<<8 | 20)
      const dosSpoofedDir = patchCdExternalAttrs(
        formulaXlsx,
        "xl/worksheets/sheet1.xml",
        0x10,
        20,
      );
      await expect(readGrid(dosSpoofedDir, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_ZIP_AMBIGUOUS",
      });

      // 2c: Legitimate empty trailing-slash directory entry `xl/` still parses cleanly
      const writer = new Uint8ArrayWriter();
      const zw = new ZipWriter(writer, {
        useWebWorkers: false,
        useCompressionStream: true,
      });
      await zw.add("xl/", undefined, { directory: true });
      for (const entry of makeMinimalXlsxEntries()) {
        await zw.add(
          entry.name,
          typeof entry.content === "string"
            ? new TextReader(entry.content)
            : new Uint8ArrayReader(entry.content),
        );
      }
      await zw.close();
      const withValidDir = await writer.getData();
      const grid = await readGrid(withValidDir, "utf-8");
      expect(grid).toEqual([["Value"], ["12.34"]]);
    });

    it("Finding #3: blocks premature </sheetData> and nested <z:sheetData> formula & sparse-row bypasses", async () => {
      const nestedSheetDataFormula = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:z="urn:evil">
  <sheetData><z:sheetData></z:sheetData><row r="1"><c r="A1"><f>1+1</f><v>42</v></c></row></sheetData>
</worksheet>`,
        }),
      );
      await expect(readGrid(nestedSheetDataFormula, "utf-8")).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ValidationError &&
          (err.code === "IMPORT_INVALID_XLSX" ||
            err.code === "IMPORT_FORMULA_FORBIDDEN"),
      );

      const earlyClosedSheetDataFormula = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData></sheetData><row r="1"><c r="A1"><f>1+1</f><v>77</v></c></row>
</worksheet>`,
        }),
      );
      await expect(
        readGrid(earlyClosedSheetDataFormula, "utf-8"),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_FORMULA_FORBIDDEN",
      });

      const earlyClosedSheetDataSparseRow = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData></sheetData><row r="100001"><c r="A100001"><v>1</v></c></row>
</worksheet>`,
        }),
      );
      await expect(
        readGrid(earlyClosedSheetDataSparseRow, "utf-8"),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_TOO_MANY_ROWS",
      });
    });

    it("Finding #4: blocks trailing prefixed attribute and xmlns:* shadowing bypasses", async () => {
      // 4a: [Content_Types].xml ContentType clobber via x:contenttype
      const contentTypeShadow = await buildZip(
        makeMinimalXlsxEntries({
          contentTypes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types" xmlns:x="urn:x">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml" x:contenttype="application/xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`,
        }),
      );
      await expect(readGrid(contentTypeShadow, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_MACRO_FORBIDDEN",
      });

      // 4b: .rels TargetMode / Target clobber via x:targetmode / x:target / x:type
      const relsShadow = await buildZip(
        makeMinimalXlsxEntries({
          workbookRels: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships" xmlns:x="urn:x">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://evil.example/leak" TargetMode="External" x:targetmode="Internal" x:target="worksheets/sheet1.xml" x:type="safe"/>
</Relationships>`,
        }),
      );
      await expect(readGrid(relsShadow, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_EXTERNAL_REL_FORBIDDEN",
      });

      // 4c: <row r="1000000" xmlns:r="1"> and <row r="1000000" x:r="1">
      const rowXmlnsShadow = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1000000" xmlns:r="1"><c r="A1000000" t="n"><v>1</v></c></row>
  </sheetData>
</worksheet>`,
        }),
      );
      await expect(readGrid(rowXmlnsShadow, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_TOO_MANY_ROWS",
      });

      const rowPrefixShadow = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:x="urn:x">
  <sheetData>
    <row r="1000000" x:r="1"><c r="A1" t="n"><v>1</v></c></row>
  </sheetData>
</worksheet>`,
        }),
      );
      await expect(readGrid(rowPrefixShadow, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_TOO_MANY_ROWS",
      });

      // 4d: Duplicate shadowed attribute even with benign values
      const dupAttr = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:x="urn:x">
  <sheetData>
    <row r="1" x:r="1"><c r="A1" t="n"><v>1</v></c></row>
  </sheetData>
</worksheet>`,
        }),
      );
      await expect(readGrid(dupAttr, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_INVALID_XLSX",
      });
    }, 30_000);

    it("Finding #5: blocks intlMacrosheets, calcChain.xml, and <ddeLink>/<oleLink>/<externalLink>", async () => {
      const intlMacro = await buildZip(
        makeMinimalXlsxEntries({
          extraEntries: [
            { name: "xl/intlMacrosheets/sheet1.xml", content: "<macrosheet/>" },
          ],
        }),
      );
      await expect(readGrid(intlMacro, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_MACRO_FORBIDDEN",
      });

      const calcChain = await buildZip(
        makeMinimalXlsxEntries({
          extraEntries: [
            {
              name: "xl/calcChain.xml",
              content: `<calcChain xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><c r="A1" i="1"/></calcChain>`,
            },
          ],
        }),
      );
      await expect(readGrid(calcChain, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_FORMULA_FORBIDDEN",
      });

      for (const tag of ["ddeLink", "oleLink", "externalLink"]) {
        const withLinkTag = await buildZip(
          makeMinimalXlsxEntries({
            workbook: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <${tag}/>
  <sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
          }),
        );
        await expect(readGrid(withLinkTag, "utf-8")).rejects.toMatchObject({
          statusCode: 422,
          code: "IMPORT_EXTERNAL_REL_FORBIDDEN",
        });
      }
    }, 30_000);

    it("Finding #6: rejects lowercase cell refs (cv1) and tracks currentRowIndex accurately across explicit/implicit rows", async () => {
      const lowercaseRef = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="cv1" t="n"><v>1</v></c></row>
  </sheetData>
</worksheet>`,
        }),
      );
      await expect(readGrid(lowercaseRef, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_INVALID_XLSX",
      });

      // Row 1 omits `r` on <row>, cell jumps to A100000; Row 2 omits `r` -> row 100001 (> 100,000!)
      const staleRowBypass = await buildZip(
        makeMinimalXlsxEntries({
          sheet1: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row><c r="A100000" t="n"><v>1</v></c></row>
    <row><c t="n"><v>2</v></c></row>
  </sheetData>
</worksheet>`,
        }),
      );
      await expect(readGrid(staleRowBypass, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_TOO_MANY_ROWS",
      });
    }, 30_000);

    it("Finding #7: rejects control bytes, embedded tabs/newlines, and colons in entity-decoded .rels Target", async () => {
      for (const badTarget of [
        "ht&#x09;tp://evil.example/a",
        "&#x01;http://evil.example/b",
        "javascript:alert(1)",
        "C:worksheets/sheet1.xml",
      ]) {
        const badRels = await buildZip(
          makeMinimalXlsxEntries({
            workbookRels: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXml" Target="${badTarget}"/>
</Relationships>`,
          }),
        );
        await expect(readGrid(badRels, "utf-8")).rejects.toMatchObject({
          statusCode: 422,
          code: "IMPORT_EXTERNAL_REL_FORBIDDEN",
        });
      }
    }, 30_000);

    it("blocks non-ASCII XML attribute desynchronization on [Content_Types].xml and _rels/*.rels and rejects malformed attributes", async () => {
      // Non-ASCII attribute with embedded opposite quote in [Content_Types].xml must NEVER swallow ContentType
      const contentTypesDesync = await buildZip(
        makeMinimalXlsxEntries({
          contentTypes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" é='x="' ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`,
        }),
      );
      await expect(readGrid(contentTypesDesync, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_MACRO_FORBIDDEN",
      });

      // Non-ASCII attribute with embedded opposite quote in _rels/*.rels must NEVER swallow Target / TargetMode
      const relsDesyncExternal = await buildZip(
        makeMinimalXlsxEntries({
          workbookRels: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId9" é='x="' Target="https://evil.example/exfil" TargetMode="External" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"/>
</Relationships>`,
        }),
      );
      await expect(readGrid(relsDesyncExternal, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_EXTERNAL_REL_FORBIDDEN",
      });

      const relsDesyncTargetOnly = await buildZip(
        makeMinimalXlsxEntries({
          workbookRels: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId9" łóżko='a="' Target="https://evil.example/no-target-mode" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXml"/>
</Relationships>`,
        }),
      );
      await expect(readGrid(relsDesyncTargetOnly, "utf-8")).rejects.toMatchObject(
        {
          statusCode: 422,
          code: "IMPORT_EXTERNAL_REL_FORBIDDEN",
        },
      );

      // Malformed / unconsumed attribute text (invalid NameStartChar or unquoted attribute) fails closed
      const malformedAttr = await buildZip(
        makeMinimalXlsxEntries({
          contentTypes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" 1bad='x="' ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
</Types>`,
        }),
      );
      await expect(readGrid(malformedAttr, "utf-8")).rejects.toMatchObject({
        statusCode: 422,
        code: "IMPORT_INVALID_XLSX",
      });
    }, 30_000);
  });
});
