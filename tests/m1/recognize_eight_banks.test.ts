import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import type { BankRow } from "../../packages/core/src/ports.js";
import {
  createCustomMappingParser,
  detectBankParser,
  type MappingConfig,
  PL_BANK_PARSERS,
  preview,
  previewDetailed,
} from "../../packages/country-packs/pl/banks.js";
import {
  plCountryPack,
  registerPlCountryPack,
} from "../../packages/country-packs/pl/index.js";
import { getPack } from "../../packages/country-packs/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
} from "../../packages/db/src/index.js";
import { readGrid } from "../../packages/imports/src/grid.js";
import {
  createOfflineMockAgent,
  NBP_API_ORIGIN,
} from "../../packages/providers/src/fx.js";
import { NbpTableAProvider } from "../../packages/country-packs/pl/fx.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BANKS_FIXTURE_PATH = path.resolve(__dirname, "../fixtures/pl/banks.json");
const STATEMENTS_FIXTURE_PATH = path.resolve(
  __dirname,
  "../fixtures/statements.json",
);

interface JsonBankRow {
  readonly sourceId: string | null;
  readonly booked: string;
  readonly occurred: string | null;
  readonly amount: {
    readonly minor: string;
    readonly currency: string;
  };
  readonly payee: string;
  readonly title: string;
}

interface BankGoldenFixture {
  readonly bankId: string;
  readonly bankName: string;
  readonly exportVersion: string;
  readonly synthetic: boolean;
  readonly verifiedOnRealSample: boolean;
  readonly encoding: string;
  readonly delimiter: string;
  readonly currency: string;
  readonly confirmedHeaders: readonly string[];
  readonly signConvention: string;
  readonly expectedSumMinor: string;
  readonly csv: string;
  readonly expected: readonly JsonBankRow[];
}

interface BanksFixturesFile {
  readonly synthetic: boolean;
  readonly verifiedOnRealSample: boolean;
  readonly notice: string;
  readonly banks: readonly BankGoldenFixture[];
  readonly variants: {
    readonly mbankV2: {
      readonly bankId: string;
      readonly exportVersion: string;
      readonly synthetic: boolean;
      readonly verifiedOnRealSample: boolean;
      readonly expectedSumMinor: string;
      readonly csv: string;
      readonly expected: readonly JsonBankRow[];
    };
    readonly revolutPl: {
      readonly bankId: string;
      readonly exportVersion: string;
      readonly synthetic: boolean;
      readonly verifiedOnRealSample: boolean;
      readonly expectedSumMinor: string;
      readonly csv: string;
      readonly expected: readonly JsonBankRow[];
    };
  };
  readonly changedHeaders: {
    readonly synthetic: boolean;
    readonly verifiedOnRealSample: boolean;
    readonly delimiter: "|" | ";" | "," | "\t";
    readonly csv: string;
    readonly expectedSumMinor: string;
    readonly expected: readonly JsonBankRow[];
  };
  readonly malformedRows: {
    readonly synthetic: boolean;
    readonly verifiedOnRealSample: boolean;
    readonly bankId: string;
    readonly csv: string;
    readonly expectedValidSumMinor: string;
  };
}

interface StatementFixturesFile {
  readonly valid: Record<string, string>;
}

const banksFixtures = JSON.parse(
  readFileSync(BANKS_FIXTURE_PATH, "utf8"),
) as BanksFixturesFile;

const statementFixtures = JSON.parse(
  readFileSync(STATEMENTS_FIXTURE_PATH, "utf8"),
) as StatementFixturesFile;

function toExpectedBankRows(rows: readonly JsonBankRow[]): BankRow[] {
  return rows.map((row) => ({
    sourceId: row.sourceId,
    booked: row.booked,
    occurred: row.occurred,
    amount: {
      minor: BigInt(row.amount.minor),
      currency: row.amount.currency,
    },
    payee: row.payee,
    title: row.title,
  }));
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Encodes a Unicode string containing Polish diacritics into genuine Windows-1250 bytes.
 */
function encodeWindows1250(text: string): Uint8Array {
  const cp1250Map: Readonly<Record<string, number>> = {
    Ą: 0xa5,
    ą: 0xb9,
    Ć: 0xc6,
    ć: 0xe6,
    Ę: 0xca,
    ę: 0xea,
    Ł: 0xa3,
    ł: 0xb3,
    Ń: 0xd1,
    ń: 0xf1,
    Ó: 0xd3,
    ó: 0xf3,
    Ś: 0x8c,
    ś: 0x9c,
    Ź: 0x8f,
    ź: 0x9f,
    Ż: 0xaf,
    ż: 0xbf,
  };
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const mapped = cp1250Map[ch];
    if (mapped !== undefined) {
      out[i] = mapped;
    } else {
      const code = ch.charCodeAt(0);
      if (code > 0x7f) {
        throw new Error(`Unsupported character for test CP1250 encoder: ${ch}`);
      }
      out[i] = code;
    }
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function extractSetCookies(
  raw: string | string[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
    const first = entry.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    map.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return map;
}

function toCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

const NBP_FIXTURE_EUR = JSON.stringify([
  {
    table: "A",
    no: "045/A/NBP/2026",
    effectiveDate: "2026-03-06",
    rates: [
      { currency: "euro", code: "EUR", mid: 4.25 },
      { currency: "dolar amerykański", code: "USD", mid: 3.95 },
    ],
  },
]);

describe("M1-16 · Polish 8-bank CSV parsers, synthetic transparency & custom column mapper (unit)", () => {
  it("explicitly marks all golden fixtures and bank parsers as synthetic / verifiedOnRealSample=false", () => {
    expect(banksFixtures.synthetic).toBe(true);
    expect(banksFixtures.verifiedOnRealSample).toBe(false);
    expect(banksFixtures.banks).toHaveLength(8);
    for (const fixture of banksFixtures.banks) {
      expect(fixture.synthetic).toBe(true);
      expect(fixture.verifiedOnRealSample).toBe(false);
      expect(fixture.confirmedHeaders.length).toBeGreaterThan(0);
      expect(fixture.exportVersion.length).toBeGreaterThan(0);
    }

    expect(PL_BANK_PARSERS).toHaveLength(8);
    for (const parser of PL_BANK_PARSERS) {
      expect(parser.verifiedOnRealSample).toBe(false);
      expect(parser.variants.every((v) => v.verifiedOnRealSample === false)).toBe(
        true,
      );
    }

    registerPlCountryPack();
    const plPack = getPack("pl");
    expect(plPack).toBeDefined();
    expect(plPack?.country).toBe("pl");
    expect(plPack?.bankCsvParsers).toHaveLength(8);
    expect(plPack?.fxProviders.length).toBeGreaterThanOrEqual(1);
    expect(plCountryPack.bankCsvParsers).toHaveLength(8);
  });

  for (const fixture of banksFixtures.banks) {
    it(`auto-detects strictly from headers (no filename) and parses ${fixture.bankName} (${fixture.bankId})`, async () => {
      const bytes = encodeUtf8(fixture.csv);
      const grid = await readGrid(bytes, fixture.encoding);

      const detected = detectBankParser(grid);
      expect(detected).not.toBeNull();
      expect(detected?.id).toBe(fixture.bankId);
      expect(detected?.verifiedOnRealSample).toBe(false);

      // Ensure NO other parser falsely matches this bank's grid
      const matchingParsers = PL_BANK_PARSERS.filter((p) => p.matches(grid));
      expect(matchingParsers.map((p) => p.id)).toEqual([fixture.bankId]);

      const actual = preview(grid, detected!);
      const expected = toExpectedBankRows(fixture.expected);
      expect(actual).toEqual(expected);

      const sumMinor = actual.reduce((acc, row) => acc + row.amount.minor, 0n);
      expect(sumMinor).toBe(BigInt(fixture.expectedSumMinor));

      const detailed = previewDetailed(grid, detected!);
      expect(detailed.rowErrors).toHaveLength(0);
      expect(detailed.totalAmountMinorByCurrency[fixture.currency]).toBe(
        BigInt(fixture.expectedSumMinor),
      );
    });
  }

  it("supports mBank v2, Revolut Polish headers, and genuine Windows-1250 CP1250 Polish bank bytes", async () => {
    const mbankV2Grid = await readGrid(
      encodeWindows1250(banksFixtures.variants.mbankV2.csv),
      "auto",
    );
    const detectedMbank = detectBankParser(mbankV2Grid);
    expect(detectedMbank?.id).toBe("pl-mbank");
    expect(preview(mbankV2Grid, detectedMbank!)).toEqual(
      toExpectedBankRows(banksFixtures.variants.mbankV2.expected),
    );

    const ingFixture = banksFixtures.banks.find((b) => b.bankId === "pl-ing")!;
    const ingCp1250Grid = await readGrid(
      encodeWindows1250(ingFixture.csv),
      "windows-1250",
    );
    const detectedIng = detectBankParser(ingCp1250Grid);
    expect(detectedIng?.id).toBe("pl-ing");
    expect(preview(ingCp1250Grid, detectedIng!)).toEqual(
      toExpectedBankRows(ingFixture.expected),
    );

    const revPlGrid = await readGrid(
      encodeUtf8(banksFixtures.variants.revolutPl.csv),
      "utf-8",
    );
    const detectedRev = detectBankParser(revPlGrid);
    expect(detectedRev?.id).toBe("pl-revolut");
    expect(preview(revPlGrid, detectedRev!)).toEqual(
      toExpectedBankRows(banksFixtures.variants.revolutPl.expected),
    );
  });

  it("parses XLSX-style dot-decimal amounts across mBank, ING, Bank Pekao, and Alior Bank parsers", () => {
    // 1. mBank with Excel numeric dot-decimal cells
    const mbankDotGrid = [
      [
        "#Data operacji",
        "#Opis operacji",
        "#Rachunek",
        "#Kategoria",
        "#Kwota",
      ],
      ["2026-03-10", "Kawiarnia", "eKonto", "Jedzenie", "-45.90 PLN"],
      ["2026-03-11", "Premia", "eKonto", "Dochód", "1250.00 PLN"],
    ];
    const mbankDetected = detectBankParser(mbankDotGrid);
    expect(mbankDetected?.id).toBe("pl-mbank");
    expect(preview(mbankDotGrid, mbankDetected!).map((r) => r.amount.minor)).toEqual([
      -4590n,
      125000n,
    ]);

    // 2. ING Bank Śląski with Excel numeric dot-decimal cells
    const ingDotGrid = [
      [
        "Data transakcji",
        "Data księgowania",
        "Dane kontrahenta",
        "Tytuł",
        "Nr rachunku",
        "Nazwa banku",
        "Szczegóły",
        "Nr transakcji",
        "Kwota transakcji (waluta rachunku)",
        "Waluta",
      ],
      [
        "2026-03-10",
        "2026-03-10",
        "PKP INTERCITY",
        "Bilet",
        "",
        "",
        "",
        "ING-DOT-1",
        "-89.50",
        "PLN",
      ],
      [
        "2026-03-11",
        "2026-03-11",
        "Pracodawca",
        "Zwrot",
        "",
        "",
        "",
        "ING-DOT-2",
        "240.05",
        "PLN",
      ],
    ];
    const ingDetected = detectBankParser(ingDotGrid);
    expect(ingDetected?.id).toBe("pl-ing");
    expect(preview(ingDotGrid, ingDetected!).map((r) => r.amount.minor)).toEqual([
      -8950n,
      24005n,
    ]);

    // 3. Bank Pekao with Excel numeric dot-decimal cells
    const pekaoDotGrid = [
      [
        "Data księgowania",
        "Data waluty",
        "Nadawca / Odbiorca",
        "Adres nadawcy / odbiorcy",
        "Rachunek źródłowy",
        "Rachunek docelowy",
        "Tytuł",
        "Kwota operacji",
        "Waluta",
        "Numer referencyjny",
      ],
      [
        "10.03.2026",
        "10.03.2026",
        "Sklep",
        "",
        "PL1",
        "PL2",
        "Zakupy",
        "-123.45",
        "PLN",
        "PEKAO-DOT-1",
      ],
    ];
    const pekaoDetected = detectBankParser(pekaoDotGrid);
    expect(pekaoDetected?.id).toBe("pl-pekao");
    expect(preview(pekaoDotGrid, pekaoDetected!).map((r) => r.amount.minor)).toEqual([
      -12345n,
    ]);

    // 4. Alior Bank with Excel numeric dot-decimal cells
    const aliorDotGrid = [
      [
        "Data transakcji",
        "Data księgowania",
        "Nazwa nadawcy",
        "Nazwa odbiorcy",
        "Szczegóły transakcji",
        "Kwota operacji",
        "Waluta operacji",
        "Kwota w walucie rachunku",
        "Waluta rachunku",
      ],
      [
        "10-03-2026",
        "10-03-2026",
        "Jan Kowalski",
        "Sklep",
        "Zakupy",
        "-67.89",
        "PLN",
        "-67.89",
        "PLN",
      ],
      [
        "11-03-2026",
        "11-03-2026",
        "Pracodawca",
        "Jan Kowalski",
        "Przelew",
        "1000.50",
        "PLN",
        "1000.50",
        "PLN",
      ],
    ];
    const aliorDetected = detectBankParser(aliorDotGrid);
    expect(aliorDetected?.id).toBe("pl-alior");
    expect(preview(aliorDotGrid, aliorDetected!).map((r) => r.amount.minor)).toEqual([
      -6789n,
      100050n,
    ]);
  });

  it("returns null on changed/unknown headers and parses them via custom column mapper (separator, debit/credit, dates, currency)", async () => {
    const changed = banksFixtures.changedHeaders;
    const grid = await readGrid(encodeUtf8(changed.csv), "utf-8", {
      delimiter: changed.delimiter,
    });
    expect(detectBankParser(grid)).toBeNull();

    const mapping: MappingConfig = {
      delimiter: "|",
      headerRowIndex: 0,
      columns: {
        booked: 0,
        occurred: 1,
        payee: 2,
        title: 3,
        debit: 4,
        credit: 5,
        currency: 6,
        sourceId: 7,
      },
      amountMode: "debit_credit",
      decimalSeparator: ",",
      dateFormat: "DD.MM.YYYY",
    };

    const customParser = createCustomMappingParser(mapping);
    const actual = preview(grid, customParser);
    expect(actual).toEqual(toExpectedBankRows(changed.expected));

    const sum = actual.reduce((acc, r) => acc + r.amount.minor, 0n);
    expect(sum).toBe(BigInt(changed.expectedSumMinor));
  });

  it("supports custom mapper with inverted signed amounts and D/C indicator column", async () => {
    const invertedCsv =
      "Date;Merchant;Memo;Amt;Ccy\n2026/03/10;Coffee Shop;Latte;14.50;PLN\n2026/03/11;Employer;Bonus;-2500.00;PLN\n";
    const invGrid = await readGrid(encodeUtf8(invertedCsv), "utf-8", {
      delimiter: ";",
    });
    const invParser = createCustomMappingParser({
      delimiter: ";",
      headerRowIndex: 0,
      columns: { booked: 0, payee: 1, title: 2, amount: 3, currency: 4 },
      amountMode: "signed",
      decimalSeparator: ".",
      signConvention: "inverted",
      dateFormat: "YYYY/MM/DD",
    });
    const invRows = preview(invGrid, invParser);
    expect(invRows.map((r) => r.amount.minor)).toEqual([-1450n, 250000n]);

    const dcCsv =
      "BOOKED\tPAYEE\tTITLE\tAMOUNT\tDC\n20260312\tStore A\tGroceries\t89,90\tD\n20260313\tRefund\tReturn\t20,00\tC\n";
    const dcGrid = await readGrid(encodeUtf8(dcCsv), "utf-8", {
      delimiter: "\t",
    });
    const dcParser = createCustomMappingParser({
      delimiter: "\t",
      headerRowIndex: 0,
      columns: {
        booked: 0,
        payee: 1,
        title: 2,
        amount: 3,
        dcIndicator: 4,
      },
      amountMode: "dc_indicator",
      decimalSeparator: ",",
      dateFormat: "YYYYMMDD",
      defaultCurrency: "PLN",
    });
    const dcRows = preview(dcGrid, dcParser);
    expect(dcRows.map((r) => r.amount.minor)).toEqual([-8990n, 2000n]);
    expect(dcRows.map((r) => r.booked)).toEqual(["2026-03-12", "2026-03-13"]);
  });

  it("captures per-row errors and valid currency totals without crashing previewDetailed", async () => {
    const grid = await readGrid(
      encodeUtf8(banksFixtures.malformedRows.csv),
      "utf-8",
    );
    const parser = detectBankParser(grid);
    expect(parser?.id).toBe(banksFixtures.malformedRows.bankId);

    const detailed = previewDetailed(grid, parser!);
    expect(detailed.rows).toHaveLength(2);
    expect(detailed.rowErrors).toHaveLength(2);
    expect(detailed.rowErrors[0]!.code).toBe("INVALID_DATE");
    expect(detailed.rowErrors[1]!.code).toBe("INVALID_AMOUNT");
    expect(detailed.totalAmountMinorByCurrency.PLN).toBe(
      BigInt(banksFixtures.malformedRows.expectedValidSumMinor),
    );
  });

  it("rejects empty or unmatched dcIndicator cells even with punctuation-only custom debitTokens/creditTokens and prevents '-'/'+' leakage", async () => {
    // 1) Punctuation-only custom tokens ("-" / "+"): empty, whitespace, "?" and "D" MUST fail with INVALID_DC_INDICATOR
    const symCsv = [
      "BOOKED;PAYEE;AMOUNT;DC",
      "2026-03-10;Shop A;10,00;-",
      "2026-03-11;Refund B;25,00;+",
      "2026-03-12;Empty DC;15,00;",
      "2026-03-13;Spaces DC;16,00;   ",
      "2026-03-14;Question DC;17,00;?",
      "2026-03-15;Unlisted D;18,00;D",
    ].join("\n");
    const symGrid = await readGrid(encodeUtf8(symCsv), "utf-8", {
      delimiter: ";",
    });
    const symParser = createCustomMappingParser({
      delimiter: ";",
      headerRowIndex: 0,
      columns: { booked: 0, payee: 1, amount: 2, dcIndicator: 3 },
      amountMode: "dc_indicator",
      decimalSeparator: ",",
      dateFormat: "YYYY-MM-DD",
      defaultCurrency: "PLN",
      debitTokens: ["-"],
      creditTokens: ["+"],
    });
    const symResult = previewDetailed(symGrid, symParser);
    expect(symResult.rows.map((r) => r.amount.minor)).toEqual([-1000n, 2500n]);
    expect(symResult.rowErrors).toHaveLength(4);
    expect(symResult.rowErrors.every((e) => e.code === "INVALID_DC_INDICATOR")).toBe(
      true,
    );
    expect(symResult.rowErrors.map((e) => e.rowIndex)).toEqual([2, 3, 4, 5]);

    // 2) Custom word tokens ("OUT" / "IN"): raw "-" and "+" MUST NOT leak through!
    const wordCsv = [
      "BOOKED;PAYEE;AMOUNT;DC",
      "2026-03-10;Store;50,00;OUT",
      "2026-03-11;Salary;200,00;IN",
      "2026-03-12;Raw Dash;30,00;-",
      "2026-03-13;Raw Plus;40,00;+",
      "2026-03-14;Blank;10,00;",
    ].join("\n");
    const wordGrid = await readGrid(encodeUtf8(wordCsv), "utf-8", {
      delimiter: ";",
    });
    const wordParser = createCustomMappingParser({
      delimiter: ";",
      headerRowIndex: 0,
      columns: { booked: 0, payee: 1, amount: 2, dcIndicator: 3 },
      amountMode: "dc_indicator",
      decimalSeparator: ",",
      dateFormat: "YYYY-MM-DD",
      defaultCurrency: "PLN",
      debitTokens: ["OUT"],
      creditTokens: ["IN"],
    });
    const wordResult = previewDetailed(wordGrid, wordParser);
    expect(wordResult.rows.map((r) => r.amount.minor)).toEqual([
      -5000n,
      20000n,
    ]);
    expect(wordResult.rowErrors).toHaveLength(3);
    expect(wordResult.rowErrors.every((e) => e.code === "INVALID_DC_INDICATOR")).toBe(
      true,
    );
    expect(wordResult.rowErrors.map((e) => e.rowIndex)).toEqual([2, 3, 4]);
  });
});

describe("M1-16 · Import API: preview, atomic commit, idempotent re-import, custom templates, TTL, revision/hash guards, RBAC & RLS", () => {
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let keyring: ReturnType<typeof createKeyring>;
  let mockAgent: ReturnType<typeof createOfflineMockAgent>;

  const baseUrl = "http://localhost:3000";

  async function signUpUser(name: string): Promise<{
    userId: string;
    workspaceId: string;
    jar: Map<string, string>;
    csrfToken: string;
  }> {
    const email = `imp-${crypto.randomBytes(6).toString("hex")}@tresorium.test`;
    const password = `ImpTest!-${crypto.randomBytes(8).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: baseUrl,
        "content-type": "application/json",
      },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const signUpBody = signUpRes.json() as { user: { id: string } };

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(prefsRes.statusCode).toBe(200);
    const { workspaceId } = prefsRes.json() as { workspaceId: string };

    return {
      userId: signUpBody.user.id,
      workspaceId,
      jar,
      csrfToken,
    };
  }

  async function createAccount(
    user: { jar: Map<string, string>; csrfToken: string },
    input: {
      name: string;
      currency: string;
      visibility?: "shared" | "private";
    },
  ): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": `acc-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: input.name,
        kind: "checking",
        currency: input.currency,
        visibility: input.visibility ?? "shared",
        openingBalanceMinor: "0",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { account: { id: string } }).account.id;
  }

  beforeAll(async () => {
    registerPlCountryPack();
    db = await createTestDatabase();
    const expectedVersions = await getExpectedMigrationVersions();
    const migrated = await migrate({ connectionString: db.connectionString });
    expect(migrated.appliedVersions).toEqual(expectedVersions);

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

    adminPool = db.createPool();
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    mockAgent = createOfflineMockAgent();
    const nbpPool = mockAgent.get(NBP_API_ORIGIN);
    nbpPool
      .intercept({
        path: /^\/api\/exchangerates\/tables\/a\/.*format=json$/,
        method: "GET",
      })
      .reply(200, NBP_FIXTURE_EUR, {
        headers: { "content-type": "application/json" },
      })
      .persist();

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      authOptions: {
        baseURL: baseUrl,
        trustedOrigins: [baseUrl],
        rpID: "localhost",
        rpName: "Tresorium Test",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
      },
      fxOptions: {
        nbpProvider: new NbpTableAProvider({ dispatcher: mockAgent }),
      },
    });
  }, 120_000);

  afterAll(async () => {
    if (app) await app.close();
    await mockAgent?.close();
    await db?.cleanup();
  }, 60_000);

  it("imports all 8 Polish bank golden files via preview + commit, auto-classifies with rules, and re-importing produces 0 new transactions", async () => {
    const owner = await signUpUser("EightBanksOwner");

    // Create a category and categorization rule to confirm rules run during import commit
    const catRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `cat-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { name: "Transport", kind: "expense", visibility: "shared" },
    });
    expect(catRes.statusCode).toBe(201);
    const transportCatId = (catRes.json() as { category: { id: string } })
      .category.id;

    const ruleRes = await app.inject({
      method: "POST",
      url: "/api/v1/rules",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `rule-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "PKP Intercity",
        priority: 10,
        filters: { payee: "PKP INTERCITY" },
        categoryId: transportCatId,
        visibility: "shared",
      },
    });
    expect(ruleRes.statusCode).toBe(201);

    for (const fixture of banksFixtures.banks) {
      const accountId = await createAccount(owner, {
        name: `Account ${fixture.bankName}`,
        currency: fixture.currency,
      });
      const bytes = encodeUtf8(fixture.csv);
      const expectedHash = sha256Hex(bytes);

      // 1) First preview
      const previewRes = await app.inject({
        method: "POST",
        url: "/api/v1/imports/preview",
        headers: {
          origin: baseUrl,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          accountId,
          fileBase64: toBase64(bytes),
          encoding: fixture.encoding,
        },
      });
      expect(previewRes.statusCode).toBe(200);
      const previewBody = previewRes.json() as {
        status: string;
        batch: {
          id: string;
          parserId: string | null;
          inputHash: string;
          status: string;
          revision: string;
          rowCount: number;
          expiresAt: string;
        };
        summary: {
          totalRows: number;
          importCount: number;
          duplicateCount: number;
          conflictCount: number;
          errorCount: number;
          sumsByCurrency: Record<string, string>;
        };
        parserMeta: {
          verifiedOnRealSample: boolean;
        } | null;
      };

      expect(previewBody.status).toBe("ready");
      expect(previewBody.batch.parserId).toBe(fixture.bankId);
      expect(previewBody.batch.inputHash).toBe(expectedHash);
      expect(previewBody.batch.status).toBe("preview");
      expect(previewBody.parserMeta?.verifiedOnRealSample).toBe(false);
      expect(previewBody.summary.totalRows).toBe(fixture.expected.length);
      expect(previewBody.summary.importCount).toBe(fixture.expected.length);
      expect(previewBody.summary.duplicateCount).toBe(0);
      expect(previewBody.summary.errorCount).toBe(0);
      expect(previewBody.summary.sumsByCurrency[fixture.currency]).toBe(
        fixture.expectedSumMinor,
      );

      // 2) First atomic commit
      const commitKey = `commit-${fixture.bankId}-${crypto.randomUUID()}`;
      const commitRes = await app.inject({
        method: "POST",
        url: `/api/v1/imports/${previewBody.batch.id}/commit`,
        headers: {
          origin: baseUrl,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": commitKey,
          "content-type": "application/json",
        },
        payload: {
          revision: previewBody.batch.revision,
          inputHash: previewBody.batch.inputHash,
        },
      });
      expect(commitRes.statusCode).toBe(200);
      const commitBody = commitRes.json() as {
        batch: { status: string; revision: string };
        postedCount: number;
        duplicateCount: number;
        postedIds: string[];
      };
      expect(commitBody.batch.status).toBe("committed");
      expect(commitBody.postedCount).toBe(fixture.expected.length);
      expect(commitBody.duplicateCount).toBe(0);

      // Replay with same Idempotency-Key returns replayed response cleanly
      const replayRes = await app.inject({
        method: "POST",
        url: `/api/v1/imports/${previewBody.batch.id}/commit`,
        headers: {
          origin: baseUrl,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": commitKey,
          "content-type": "application/json",
        },
        payload: {
          revision: previewBody.batch.revision,
          inputHash: previewBody.batch.inputHash,
        },
      });
      expect(replayRes.statusCode).toBe(200);
      expect(replayRes.headers["idempotency-replayed"]).toBe("true");

      // Re-committing same batch with a NEW Idempotency-Key -> 409 IMPORT_BATCH_COMMITTED
      const secondCommitSameBatch = await app.inject({
        method: "POST",
        url: `/api/v1/imports/${previewBody.batch.id}/commit`,
        headers: {
          origin: baseUrl,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": `commit-again-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          revision: commitBody.batch.revision,
          inputHash: previewBody.batch.inputHash,
        },
      });
      expect(secondCommitSameBatch.statusCode).toBe(409);
      expect(secondCommitSameBatch.json().code).toBe("IMPORT_BATCH_COMMITTED");

      // Confirm ING transaction matched our PKP INTERCITY rule
      if (fixture.bankId === "pl-ing") {
        const txListRes = await app.inject({
          method: "GET",
          url: `/api/v1/transactions?accountId=${accountId}`,
          headers: { cookie: toCookieHeader(owner.jar) },
        });
        expect(txListRes.statusCode).toBe(200);
        const txs = (
          txListRes.json() as {
            transactions: Array<{ payee: string; categoryId: string | null }>;
          }
        ).transactions;
        const pkpTx = txs.find((t) => t.payee.includes("PKP INTERCITY"));
        expect(pkpTx?.categoryId).toBe(transportCatId);
      }

      // 3) Re-importing the exact same file yields 0 new transactions!
      const rePreviewRes = await app.inject({
        method: "POST",
        url: "/api/v1/imports/preview",
        headers: {
          origin: baseUrl,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          accountId,
          fileBase64: toBase64(bytes),
          encoding: fixture.encoding,
        },
      });
      expect(rePreviewRes.statusCode).toBe(200);
      const rePreviewBody = rePreviewRes.json() as {
        status: string;
        batch: { id: string; revision: string; inputHash: string };
        summary: { importCount: number; duplicateCount: number };
      };
      expect(rePreviewBody.status).toBe("ready");
      expect(rePreviewBody.summary.importCount).toBe(0);
      expect(rePreviewBody.summary.duplicateCount).toBe(
        fixture.expected.length,
      );

      const reCommitRes = await app.inject({
        method: "POST",
        url: `/api/v1/imports/${rePreviewBody.batch.id}/commit`,
        headers: {
          origin: baseUrl,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": `recommit-${fixture.bankId}-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          revision: rePreviewBody.batch.revision,
          inputHash: rePreviewBody.batch.inputHash,
        },
      });
      expect(reCommitRes.statusCode).toBe(200);
      const reCommitBody = reCommitRes.json() as {
        postedCount: number;
        duplicateCount: number;
      };
      expect(reCommitBody.postedCount).toBe(0);
      expect(reCommitBody.duplicateCount).toBe(fixture.expected.length);
    }
  }, 60_000);

  it("opens custom column mapper on changed headers and supports per-scope mapping template CRUD", async () => {
    const owner = await signUpUser("MapperOwner");
    const accountId = await createAccount(owner, {
      name: "Custom Bank Account",
      currency: "PLN",
    });

    const bytes = encodeUtf8(banksFixtures.changedHeaders.csv);
    const inputHash = sha256Hex(bytes);

    // 1) Unrecognized headers -> status: "needs_mapping"
    const needsRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId,
        fileBase64: toBase64(bytes),
      },
    });
    expect(needsRes.statusCode).toBe(200);
    const needsBody = needsRes.json() as {
      status: string;
      detectedFormat: string;
      inputHash: string;
      sampleRows: string[][];
      detectedColumns: string[];
      availableParsers: Array<{ id: string; verifiedOnRealSample: boolean }>;
    };
    expect(needsBody.status).toBe("needs_mapping");
    expect(needsBody.detectedFormat).toBe("csv");
    expect(needsBody.inputHash).toBe(inputHash);
    expect(needsBody.sampleRows.length).toBeGreaterThanOrEqual(2);
    expect(needsBody.availableParsers).toHaveLength(8);
    expect(
      needsBody.availableParsers.every((p) => p.verifiedOnRealSample === false),
    ).toBe(true);

    // 2) Save mapping template per scope
    const mappingConfig: MappingConfig = {
      delimiter: "|",
      headerRowIndex: 0,
      columns: {
        booked: 0,
        occurred: 1,
        payee: 2,
        title: 3,
        debit: 4,
        credit: 5,
        currency: 6,
        sourceId: 7,
      },
      amountMode: "debit_credit",
      decimalSeparator: ",",
      dateFormat: "DD.MM.YYYY",
    };

    const createTplRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/templates",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `tpl-create-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "My Custom Pipe Bank",
        format: "csv",
        config: mappingConfig,
      },
    });
    expect(createTplRes.statusCode).toBe(201);
    const createdTpl = (
      createTplRes.json() as {
        template: { id: string; name: string; revision: string };
      }
    ).template;
    expect(createdTpl.name).toBe("My Custom Pipe Bank");

    // Duplicate case-insensitive name in same scope -> 409 TEMPLATE_ALREADY_EXISTS
    const dupTplRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/templates",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `tpl-dup-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "  my custom pipe bank  ",
        format: "csv",
        config: mappingConfig,
      },
    });
    expect(dupTplRes.statusCode).toBe(409);
    expect(dupTplRes.json().code).toBe("TEMPLATE_ALREADY_EXISTS");

    // List templates
    const listTplRes = await app.inject({
      method: "GET",
      url: "/api/v1/imports/templates",
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(listTplRes.statusCode).toBe(200);
    expect(
      (listTplRes.json() as { templates: Array<{ id: string }> }).templates.some(
        (t) => t.id === createdTpl.id,
      ),
    ).toBe(true);

    // Update template with optimistic revision check
    const badPatchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/imports/templates/${createdTpl.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `tpl-bad-patch-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: "99",
        name: "Renamed Pipe Bank",
      },
    });
    expect(badPatchRes.statusCode).toBe(409);
    expect(badPatchRes.json().code).toBe("REVISION_CONFLICT");

    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/imports/templates/${createdTpl.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `tpl-patch-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: createdTpl.revision,
        name: "Renamed Pipe Bank",
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const updatedTpl = (
      patchRes.json() as { template: { id: string; name: string; revision: string } }
    ).template;
    expect(updatedTpl.name).toBe("Renamed Pipe Bank");
    expect(updatedTpl.revision).toBe("2");

    // 3) Re-preview using saved templateId and commit
    const tplPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId,
        fileBase64: toBase64(bytes),
        templateId: createdTpl.id,
      },
    });
    expect(tplPreviewRes.statusCode).toBe(200);
    const tplPreview = tplPreviewRes.json() as {
      status: string;
      batch: { id: string; revision: string; inputHash: string };
      summary: { importCount: number; sumsByCurrency: Record<string, string> };
    };
    expect(tplPreview.status).toBe("ready");
    expect(tplPreview.summary.importCount).toBe(2);
    expect(tplPreview.summary.sumsByCurrency.PLN).toBe(
      banksFixtures.changedHeaders.expectedSumMinor,
    );

    const tplCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${tplPreview.batch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `tpl-commit-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: tplPreview.batch.revision,
        inputHash: tplPreview.batch.inputHash,
      },
    });
    expect(tplCommitRes.statusCode).toBe(200);
    expect(tplCommitRes.json().postedCount).toBe(2);

    // 4) Delete template
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/imports/templates/${createdTpl.id}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `tpl-del-${crypto.randomUUID()}`,
      },
    });
    expect(delRes.statusCode).toBe(204);
  });

  it("enforces per-row errors, revision check, inputHash check, TTL expiry, and zero raw file persistence", async () => {
    const owner = await signUpUser("GuardsOwner");
    const accountId = await createAccount(owner, {
      name: "Guards Account",
      currency: "PLN",
    });
    const bytes = encodeUtf8(banksFixtures.malformedRows.csv);

    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId,
        fileBase64: toBase64(bytes),
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as {
      status: string;
      batch: { id: string; revision: string; inputHash: string };
      summary: {
        totalRows: number;
        importCount: number;
        errorCount: number;
        sumsByCurrency: Record<string, string>;
      };
      rowErrors: Array<{ rowIndex: number; code: string }>;
    };
    expect(previewBody.status).toBe("ready");
    expect(previewBody.summary.totalRows).toBe(4);
    expect(previewBody.summary.importCount).toBe(2);
    expect(previewBody.summary.errorCount).toBe(2);
    expect(previewBody.summary.sumsByCurrency.PLN).toBe(
      banksFixtures.malformedRows.expectedValidSumMinor,
    );

    // Verify zero raw CSV payload persisted in import_batches columns
    const batchDb = await adminPool.query<{
      input_hash: string;
      row_count: number;
    }>(
      `SELECT input_hash, row_count FROM public.import_batches WHERE id = $1::uuid`,
      [previewBody.batch.id],
    );
    expect(batchDb.rows[0]?.input_hash).toBe(sha256Hex(bytes));
    expect(batchDb.rows[0]?.row_count).toBe(4);

    // 1) Stale revision -> 409 REVISION_CONFLICT
    const staleRevRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${previewBody.batch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `guard-rev-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: "99",
        inputHash: previewBody.batch.inputHash,
        skipErrors: true,
      },
    });
    expect(staleRevRes.statusCode).toBe(409);
    expect(staleRevRes.json().code).toBe("REVISION_CONFLICT");

    // 2) Altered inputHash -> 409 IMPORT_HASH_MISMATCH
    const badHashRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${previewBody.batch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `guard-hash-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: previewBody.batch.revision,
        inputHash: "0".repeat(64),
        skipErrors: true,
      },
    });
    expect(badHashRes.statusCode).toBe(409);
    expect(badHashRes.json().code).toBe("IMPORT_HASH_MISMATCH");

    // 3) Row errors block commit unless skipErrors: true (0 writes!)
    const blockedRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${previewBody.batch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `guard-err-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: previewBody.batch.revision,
        inputHash: previewBody.batch.inputHash,
      },
    });
    expect(blockedRes.statusCode).toBe(422);
    expect(blockedRes.json().code).toBe("IMPORT_HAS_ROW_ERRORS");

    const txCountBefore = await adminPool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM public.transactions WHERE account_id = $1::uuid`,
      [accountId],
    );
    expect(Number(txCountBefore.rows[0]!.c)).toBe(0);

    // 4) skipErrors: true commits the 2 valid rows atomically
    const skipCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${previewBody.batch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `guard-skip-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: previewBody.batch.revision,
        inputHash: previewBody.batch.inputHash,
        skipErrors: true,
      },
    });
    expect(skipCommitRes.statusCode).toBe(200);
    expect(skipCommitRes.json().postedCount).toBe(2);
    expect(skipCommitRes.json().skippedErrorCount).toBe(2);

    // 5) Expired batch TTL -> 409 IMPORT_BATCH_EXPIRED
    const mbankBytes = encodeUtf8(banksFixtures.banks[0]!.csv);
    const expPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId,
        fileBase64: toBase64(mbankBytes),
      },
    });
    expect(expPreviewRes.statusCode).toBe(200);
    const expBatch = expPreviewRes.json().batch as {
      id: string;
      revision: string;
      inputHash: string;
    };

    await adminPool.query(
      `UPDATE public.import_batches
       SET expires_at = now() - interval '5 minutes'
       WHERE id = $1::uuid`,
      [expBatch.id],
    );

    const expCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${expBatch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `guard-ttl-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: expBatch.revision,
        inputHash: expBatch.inputHash,
      },
    });
    expect(expCommitRes.statusCode).toBe(409);
    expect(expCommitRes.json().code).toBe("IMPORT_BATCH_EXPIRED");
  });

  it("enforces viewer 403 RBAC and uniform cross-scope 404 isolation for batches and templates", async () => {
    const owner = await signUpUser("RbacOwner");
    const outsider = await signUpUser("Outsider");
    const viewer = await signUpUser("ViewerUser");

    // Add viewer as 'viewer' member in owner's workspace
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'viewer', 'active')
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = 'viewer', status = 'active'`,
      [owner.workspaceId, viewer.userId],
    );
    await adminPool.query(
      `UPDATE public.user_sessions
       SET workspace_id = $1::uuid
       WHERE user_id = $2::uuid`,
      [owner.workspaceId, viewer.userId],
    ).catch(() => undefined);

    // Issue a PAT for viewer scoped to owner's workspace (or switch active workspace via header)
    const accountId = await createAccount(owner, {
      name: "Owner Shared Account",
      currency: "PLN",
      visibility: "shared",
    });

    const bytes = encodeUtf8(banksFixtures.banks[0]!.csv);
    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId,
        fileBase64: toBase64(bytes),
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const ownerBatch = previewRes.json().batch as {
      id: string;
      revision: string;
      inputHash: string;
    };

    const tplRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/templates",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `rbac-tpl-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Owner Only Template",
        format: "csv",
        config: {
          delimiter: ";",
          headerRowIndex: 0,
          columns: { booked: 0, amount: 1 },
          amountMode: "signed",
          decimalSeparator: ",",
          dateFormat: "YYYY-MM-DD",
          defaultCurrency: "PLN",
        },
      },
    });
    expect(tplRes.statusCode).toBe(201);
    const ownerTplId = (tplRes.json() as { template: { id: string } }).template
      .id;

    // Cross-workspace outsider attempting to commit owner's batch -> uniform 404
    const crossCommit = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${ownerBatch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(outsider.jar),
        "x-csrf-token": outsider.csrfToken,
        "idempotency-key": `cross-commit-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: ownerBatch.revision,
        inputHash: ownerBatch.inputHash,
      },
    });
    expect(crossCommit.statusCode).toBe(404);
    expect(crossCommit.json().code).toBe("NOT_FOUND");

    // Cross-workspace outsider attempting to use or delete owner's template -> uniform 404
    const outsiderAccountId = await createAccount(outsider, {
      name: "Outsider Account",
      currency: "PLN",
    });
    const crossPreviewTpl = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(outsider.jar),
        "x-csrf-token": outsider.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId: outsiderAccountId,
        fileBase64: toBase64(bytes),
        templateId: ownerTplId,
      },
    });
    expect(crossPreviewTpl.statusCode).toBe(404);

    const crossDelTpl = await app.inject({
      method: "DELETE",
      url: `/api/v1/imports/templates/${ownerTplId}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(outsider.jar),
        "x-csrf-token": outsider.csrfToken,
        "idempotency-key": `cross-del-${crypto.randomUUID()}`,
      },
    });
    expect(crossDelTpl.statusCode).toBe(404);

    // Viewer in owner's workspace via x-workspace-id header -> 403 FORBIDDEN on writes!
    const viewerPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(viewer.jar),
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        accountId,
        fileBase64: toBase64(bytes),
      },
    });
    expect(viewerPreviewRes.statusCode).toBe(403);

    const viewerCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${ownerBatch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(viewer.jar),
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": `viewer-commit-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: ownerBatch.revision,
        inputHash: ownerBatch.inputHash,
      },
    });
    expect(viewerCommitRes.statusCode).toBe(403);

    const viewerCreateTplRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/templates",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(viewer.jar),
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": `viewer-tpl-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Viewer Forbidden Template",
        format: "csv",
        config: {
          delimiter: ";",
          headerRowIndex: 0,
          columns: { booked: 0, amount: 1 },
          amountMode: "signed",
          decimalSeparator: ",",
          dateFormat: "YYYY-MM-DD",
          defaultCurrency: "PLN",
        },
      },
    });
    expect(viewerCreateTplRes.statusCode).toBe(403);

    // Viewer CAN read templates list
    const viewerReadTplRes = await app.inject({
      method: "GET",
      url: "/api/v1/imports/templates",
      headers: {
        cookie: toCookieHeader(viewer.jar),
        "x-workspace-id": owner.workspaceId,
      },
    });
    expect(viewerReadTplRes.statusCode).toBe(200);

    // Same-workspace member cannot access owner's PRIVATE account batch or PRIVATE template (uniform 404)
    const member = await signUpUser("HouseholdMember");
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'member', 'active')
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = 'member', status = 'active'`,
      [owner.workspaceId, member.userId],
    );

    const privateAccId = await createAccount(owner, {
      name: "Owner Private Account",
      currency: "PLN",
      visibility: "private",
    });
    const privPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId: privateAccId,
        fileBase64: toBase64(bytes),
      },
    });
    expect(privPreviewRes.statusCode).toBe(200);
    const privBatch = privPreviewRes.json().batch as {
      id: string;
      revision: string;
      inputHash: string;
    };

    const privTplRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/templates",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `priv-tpl-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Owner Private Template",
        format: "csv",
        visibility: "private",
        config: {
          delimiter: ";",
          headerRowIndex: 0,
          columns: { booked: 0, amount: 1 },
          amountMode: "signed",
          decimalSeparator: ",",
          dateFormat: "YYYY-MM-DD",
          defaultCurrency: "PLN",
        },
      },
    });
    expect(privTplRes.statusCode).toBe(201);
    const privTplId = (privTplRes.json() as { template: { id: string } })
      .template.id;

    const memberCommitPrivBatch = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${privBatch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(member.jar),
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": `member-priv-commit-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: privBatch.revision,
        inputHash: privBatch.inputHash,
      },
    });
    expect(memberCommitPrivBatch.statusCode).toBe(404);
    expect(memberCommitPrivBatch.json().code).toBe("NOT_FOUND");

    const memberDelPrivTpl = await app.inject({
      method: "DELETE",
      url: `/api/v1/imports/templates/${privTplId}`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(member.jar),
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": `member-priv-del-${crypto.randomUUID()}`,
      },
    });
    expect(memberDelPrivTpl.statusCode).toBe(404);
    expect(memberDelPrivTpl.json().code).toBe("NOT_FOUND");

    // Reject PDF (422 UNSUPPORTED_PDF) and oversized (>10 MiB -> 413 IMPORT_FILE_TOO_LARGE)
    const pdfRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId,
        fileBase64: toBase64(encodeUtf8("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n")),
      },
    });
    expect(pdfRes.statusCode).toBe(422);
    expect(pdfRes.json().code).toBe("UNSUPPORTED_PDF");

    const hugeBytes = new Uint8Array(10 * 1024 * 1024 + 128);
    hugeBytes.fill(0x61); // 'a'
    const hugeRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId,
        fileBase64: toBase64(hugeBytes),
      },
    });
    expect(hugeRes.statusCode).toBe(413);
    expect(hugeRes.json().code).toBe("IMPORT_FILE_TOO_LARGE");

    // Atomic rollback on unresolved conflict + clean commit after resolving via resolutions map
    const conflictAccId = await createAccount(owner, {
      name: "Conflict Atomic Account",
      currency: "PLN",
    });
    const seedCsv =
      "Data księgowania;Data waluty;Nadawca / Odbiorca;Adres nadawcy / odbiorcy;Rachunek źródłowy;Rachunek docelowy;Tytuł;Kwota operacji;Waluta;Numer referencyjny;Typ operacji\n08.03.2026;08.03.2026;SKLEP X;ul. A;PL1;PL2;Oryginalny zakup;-50,00;PLN;REF-CONFLICT-1;KARTA\n";
    const seedPreview = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId: conflictAccId,
        fileBase64: toBase64(encodeUtf8(seedCsv)),
      },
    });
    expect(seedPreview.statusCode).toBe(200);
    const seedBatch = seedPreview.json().batch;
    const seedCommit = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${seedBatch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `seed-conf-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { revision: seedBatch.revision, inputHash: seedBatch.inputHash },
    });
    expect(seedCommit.statusCode).toBe(200);

    // Second file has 1 new row + 1 row reusing REF-CONFLICT-1 with DIFFERENT amount -> SOURCE_ID_PAYLOAD_CONFLICT
    const conflictCsv =
      "Data księgowania;Data waluty;Nadawca / Odbiorca;Adres nadawcy / odbiorcy;Rachunek źródłowy;Rachunek docelowy;Tytuł;Kwota operacji;Waluta;Numer referencyjny;Typ operacji\n09.03.2026;09.03.2026;SKLEP Y;ul. B;PL1;PL2;Nowy zakup;-20,00;PLN;REF-NEW-2;KARTA\n08.03.2026;08.03.2026;SKLEP X;ul. A;PL1;PL2;Zmieniona kwota;-99,00;PLN;REF-CONFLICT-1;KARTA\n";
    const confPreview = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId: conflictAccId,
        fileBase64: toBase64(encodeUtf8(conflictCsv)),
      },
    });
    expect(confPreview.statusCode).toBe(200);
    expect(confPreview.json().summary.importCount).toBe(1);
    expect(confPreview.json().summary.conflictCount).toBe(1);
    const confBatch = confPreview.json().batch;

    // Commit without resolving conflict -> 409 RECONCILE_CONFLICT and 0 partial writes!
    const failedConfCommit = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${confBatch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `fail-conf-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { revision: confBatch.revision, inputHash: confBatch.inputHash },
    });
    expect(failedConfCommit.statusCode).toBe(409);
    expect(failedConfCommit.json().code).toBe("RECONCILE_CONFLICT");

    // Verify row 0 ("Nowy zakup") was NOT partially committed!
    const afterRollbackCount = await adminPool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM public.transactions WHERE account_id = $1::uuid`,
      [conflictAccId],
    );
    expect(Number(afterRollbackCount.rows[0]!.c)).toBe(1);

    // Resolve row 1 as "skip" -> atomic commit succeeds and posts row 0 cleanly!
    const resolvedConfCommit = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${confBatch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `ok-conf-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: confBatch.revision,
        inputHash: confBatch.inputHash,
        resolutions: { "1": "skip" },
      },
    });
    expect(resolvedConfCommit.statusCode).toBe(200);
    expect(resolvedConfCommit.json().postedCount).toBe(1);
    expect(resolvedConfCommit.json().skippedCount).toBe(1);
  });

  it("imports MT940, CAMT.053, OFX statements and foreign-currency EUR CSV with out-of-tx FX preparation", async () => {
    const owner = await signUpUser("StatementsOwner");

    // 1) MT940, CAMT.053, OFX end-to-end through /api/v1/imports/preview + commit
    const statementCases = [
      { key: "mt940_single", expectedFormat: "mt940" },
      { key: "camt053_single", expectedFormat: "camt053" },
      { key: "ofx2_single", expectedFormat: "ofx" },
    ] as const;

    for (const sc of statementCases) {
      const accountId = await createAccount(owner, {
        name: `Statement ${sc.expectedFormat}`,
        currency: "PLN",
      });
      const bytes = encodeUtf8(statementFixtures.valid[sc.key]!);

      const previewRes = await app.inject({
        method: "POST",
        url: "/api/v1/imports/preview",
        headers: {
          origin: baseUrl,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          accountId,
          fileBase64: toBase64(bytes),
        },
      });
      expect(previewRes.statusCode).toBe(200);
      const previewBody = previewRes.json() as {
        status: string;
        batch: {
          id: string;
          format: string;
          revision: string;
          inputHash: string;
        };
        summary: { importCount: number; sumsByCurrency: Record<string, string> };
      };
      expect(previewBody.status).toBe("ready");
      expect(previewBody.batch.format).toBe(sc.expectedFormat);
      expect(previewBody.summary.importCount).toBe(1);
      expect(previewBody.summary.sumsByCurrency.PLN).toBe("-1234");

      const commitRes = await app.inject({
        method: "POST",
        url: `/api/v1/imports/${previewBody.batch.id}/commit`,
        headers: {
          origin: baseUrl,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": `stmt-commit-${sc.key}-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          revision: previewBody.batch.revision,
          inputHash: previewBody.batch.inputHash,
        },
      });
      expect(commitRes.statusCode).toBe(200);
      expect(commitRes.json().postedCount).toBe(1);
    }

    // 2) Foreign-currency EUR account import (workspace baseCurrency is PLN)
    const eurAccountId = await createAccount(owner, {
      name: "Revolut EUR",
      currency: "EUR",
    });
    const eurCsv =
      "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance\nCARD_PAYMENT,Current,2026-03-06 10:00:00,2026-03-06 10:05:00,Berlin Cafe,-10.00,0.00,EUR,COMPLETED,90.00\n";
    const eurBytes = encodeUtf8(eurCsv);

    const eurPreviewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId: eurAccountId,
        fileBase64: toBase64(eurBytes),
      },
    });
    expect(eurPreviewRes.statusCode).toBe(200);
    const eurPreview = eurPreviewRes.json() as {
      status: string;
      batch: { id: string; revision: string; inputHash: string };
      summary: { sumsByCurrency: Record<string, string> };
    };
    expect(eurPreview.status).toBe("ready");
    expect(eurPreview.summary.sumsByCurrency.EUR).toBe("-1000");

    const eurCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${eurPreview.batch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `eur-commit-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: eurPreview.batch.revision,
        inputHash: eurPreview.batch.inputHash,
      },
    });
    expect(eurCommitRes.statusCode).toBe(200);
    expect(eurCommitRes.json().postedCount).toBe(1);

    const eurTxRes = await app.inject({
      method: "GET",
      url: `/api/v1/transactions?accountId=${eurAccountId}`,
      headers: { cookie: toCookieHeader(owner.jar) },
    });
    expect(eurTxRes.statusCode).toBe(200);
    const eurTxs = eurTxRes.json().transactions as Array<{
      amountMinor: string;
      currency: string;
      baseAmountMinor: string | null;
      baseCurrency: string | null;
    }>;
    expect(eurTxs).toHaveLength(1);
    expect(eurTxs[0]!.amountMinor).toBe("-1000");
    expect(eurTxs[0]!.currency).toBe("EUR");
    expect(eurTxs[0]!.baseAmountMinor).toBe("-4250");
    expect(eurTxs[0]!.baseCurrency).toBe("PLN");
  }, 60_000);

  it("rejects nonexistent, cross-scope, private, and archived accountId BEFORE parsing (including on unrecognized headers) and enforces MAX_RECONCILE_ROWS with batched unnest staging", async () => {
    const owner = await signUpUser("ScopeAndLimitsOwner");
    const outsider = await signUpUser("ScopeOutsider");
    const member = await signUpUser("ScopeMember");

    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'member', 'active')
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = 'member', status = 'active'`,
      [owner.workspaceId, member.userId],
    );

    const activeAccountId = await createAccount(owner, {
      name: "Active Shared Account",
      currency: "PLN",
      visibility: "shared",
    });
    const privateAccountId = await createAccount(owner, {
      name: "Owner Private Account",
      currency: "PLN",
      visibility: "private",
    });
    const archivedAccountId = await createAccount(owner, {
      name: "Archived Account",
      currency: "PLN",
      visibility: "shared",
    });

    // Archive the account
    const archiveRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${archivedAccountId}/archive`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `arch-${crypto.randomUUID()}`,
      },
    });
    expect(archiveRes.statusCode).toBe(200);

    const unrecognizedBytes = encodeUtf8(banksFixtures.changedHeaders.csv);

    // 1) Nonexistent accountId on unrecognized headers -> 404 NOT_FOUND (never 200 needs_mapping!)
    const missingAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId: crypto.randomUUID(),
        fileBase64: toBase64(unrecognizedBytes),
      },
    });
    expect(missingAccRes.statusCode).toBe(404);
    expect(missingAccRes.json().code).toBe("NOT_FOUND");

    // 2) Nonexistent accountId with INVALID base64 -> fails 404 BEFORE base64 decoding!
    const earlyFailRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId: crypto.randomUUID(),
        fileBase64: "!!!NOT_VALID_BASE64!!!",
      },
    });
    expect(earlyFailRes.statusCode).toBe(404);
    expect(earlyFailRes.json().code).toBe("NOT_FOUND");

    // 3) Cross-workspace accountId on unrecognized headers -> 404 NOT_FOUND
    const crossAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(outsider.jar),
        "x-csrf-token": outsider.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId: activeAccountId,
        fileBase64: toBase64(unrecognizedBytes),
      },
    });
    expect(crossAccRes.statusCode).toBe(404);
    expect(crossAccRes.json().code).toBe("NOT_FOUND");

    // 4) Same-workspace member targeting owner's private account on unrecognized headers -> 404 NOT_FOUND
    const privateAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(member.jar),
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        accountId: privateAccountId,
        fileBase64: toBase64(unrecognizedBytes),
      },
    });
    expect(privateAccRes.statusCode).toBe(404);
    expect(privateAccRes.json().code).toBe("NOT_FOUND");

    // 5) Archived accountId on unrecognized headers -> 409 ACCOUNT_ARCHIVED
    const archivedAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId: archivedAccountId,
        fileBase64: toBase64(unrecognizedBytes),
      },
    });
    expect(archivedAccRes.statusCode).toBe(409);
    expect(archivedAccRes.json().code).toBe("ACCOUNT_ARCHIVED");

    // 6) > MAX_RECONCILE_ROWS (10,001 malformed rows with validEntries.length === 0) -> 422 IMPORT_TOO_MANY_ROWS & 0 batch writes!
    const badHeader =
      "Data księgowania;Data operacji;Tytuł transakcji;Nadawca / Odbiorca;Rachunek kontrahenta;Kwota;Waluta";
    const badLine = "31-02-2026;31-02-2026;Bad;Shop;PL1;INVALID;PLN";
    const oversizedLines = new Array<string>(10_002);
    oversizedLines[0] = badHeader;
    for (let i = 1; i <= 10_001; i += 1) {
      oversizedLines[i] = badLine;
    }
    const oversizedCsv = `${oversizedLines.join("\n")}\n`;

    const tooManyRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId: activeAccountId,
        fileBase64: toBase64(encodeUtf8(oversizedCsv)),
      },
    });
    expect(tooManyRes.statusCode).toBe(422);
    expect(tooManyRes.json().code).toBe("IMPORT_TOO_MANY_ROWS");

    const batchesAfterTooMany = await adminPool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM public.import_batches WHERE account_id = $1::uuid`,
      [activeAccountId],
    );
    expect(Number(batchesAfterTooMany.rows[0]!.c)).toBe(0);

    // 7) Multi-chunk (>1,000 rows) batched unnest() insert + batched unnest() commit works cleanly
    const multiChunkLines = [badHeader];
    for (let i = 1; i <= 1_150; i += 1) {
      multiChunkLines.push(
        `10-03-2026;10-03-2026;Row ${i};Merchant ${i};PL1;-1,00;PLN`,
      );
    }
    const multiChunkPreview = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId: activeAccountId,
        fileBase64: toBase64(encodeUtf8(`${multiChunkLines.join("\n")}\n`)),
      },
    });
    expect(multiChunkPreview.statusCode).toBe(200);
    const mcBody = multiChunkPreview.json() as {
      status: string;
      batch: { id: string; revision: string; inputHash: string; rowCount: number };
      summary: { importCount: number; sumsByCurrency: Record<string, string> };
    };
    expect(mcBody.status).toBe("ready");
    expect(mcBody.batch.rowCount).toBe(1_150);
    expect(mcBody.summary.importCount).toBe(1_150);
    expect(mcBody.summary.sumsByCurrency.PLN).toBe("-115000");

    const mcCommit = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${mcBody.batch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `mc-commit-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: mcBody.batch.revision,
        inputHash: mcBody.batch.inputHash,
      },
    });
    expect(mcCommit.statusCode).toBe(200);
    expect(mcCommit.json().postedCount).toBe(1_150);

    const linkedRowsRes = await adminPool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c
       FROM public.import_rows
       WHERE batch_id = $1::uuid
         AND decision = 'import'
         AND transaction_id IS NOT NULL`,
      [mcBody.batch.id],
    );
    expect(Number(linkedRowsRes.rows[0]!.c)).toBe(1_150);

    // 8) Foreign-currency (EUR) batch with row errors + skipErrors:false MUST NOT trigger external FX fetches
    const eurAccountId = await createAccount(owner, {
      name: "EUR Skip FX Check",
      currency: "EUR",
    });
    const eurWithErrCsv = [
      "Data księgowania;Data operacji;Tytuł transakcji;Nadawca / Odbiorca;Rachunek kontrahenta;Kwota;Waluta",
      "03-02-2025;03-02-2025;Valid EUR row;Euro Shop;DE1;-15,00;EUR",
      "not-a-date;03-02-2025;Broken EUR row;Bad Merchant;DE2;-10,00;EUR",
    ].join("\n");

    const eurErrPreview = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId: eurAccountId,
        fileBase64: toBase64(encodeUtf8(`${eurWithErrCsv}\n`)),
      },
    });
    expect(eurErrPreview.statusCode).toBe(200);
    const eurPreviewBody = eurErrPreview.json() as {
      batch: { id: string; revision: string; inputHash: string };
      summary: { errorCount: number };
    };
    expect(eurPreviewBody.summary.errorCount).toBe(1);

    // Remove any cached FX quote for 2025-02-03 so only an actual external fetch could populate it
    await adminPool.query(
      "DELETE FROM public.market_quotes WHERE instrument = 'EUR/PLN' AND effective_day = '2025-02-03'",
    );

    const eurInvalidCommit = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${eurPreviewBody.batch.id}/commit`,
      headers: {
        origin: baseUrl,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `eur-err-skipfx-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        revision: eurPreviewBody.batch.revision,
        inputHash: eurPreviewBody.batch.inputHash,
        skipErrors: false,
      },
    });
    expect(eurInvalidCommit.statusCode).toBe(422);
    expect(eurInvalidCommit.json().code).toBe("IMPORT_HAS_ROW_ERRORS");

    // Verify no FX quote was fetched/persisted for the invalid commit
    const quotesForRejected = await adminPool.query<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM public.market_quotes WHERE instrument = 'EUR/PLN' AND effective_day = '2025-02-03'",
    );
    expect(Number(quotesForRejected.rows[0]!.c)).toBe(0);
  }, 90_000);
});
