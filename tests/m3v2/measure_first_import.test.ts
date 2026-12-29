import crypto from "node:crypto";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportAll } from "../../apps/api/src/export.js";
import { createHouseholdWorkspace } from "../../apps/api/src/household.js";
import { getOkiSummary } from "../../apps/api/src/oki.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  buildDryRunImportSummary,
  type DryRunPreviewRowInput,
  matchDryRunMerchantRule,
} from "../../apps/web/src/features/day0PreviewModel.js";
import {
  type BankRow,
  type Ctx,
  type Day,
  enumerateCalendarDays,
  type Id,
  type ModuleKey,
  type PriceProvider,
  setEnabledModules,
} from "../../packages/core/src/index.js";
import { trialPack } from "../../packages/core/src/rules.js";
import { previewDetailed } from "../../packages/country-packs/src/index.js";
import {
  PL_BANK_PARSERS,
  PL_MERCHANTS_RULES,
  plMerchantsRulePack,
  registerPlCountryPack,
} from "../../packages/country-packs/pl/index.js";
import { readGrid } from "../../packages/imports/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  createOfflineMockAgent,
  fix,
  NBP_TABLE_A_SOURCE,
} from "../../packages/providers/src/index.js";
import { assertM3v2Namespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";
import { checkWave } from "./wave.js";

interface UndiciDispatcherLike {
  dispatch(
    options: { origin?: string | URL; path?: string },
    handler: unknown,
  ): boolean;
  close(): Promise<void>;
  destroy(err?: Error | null): Promise<void>;
}

interface UndiciRuntimeModule {
  readonly Dispatcher: new () => UndiciDispatcherLike;
  getGlobalDispatcher(): UndiciDispatcherLike;
  setGlobalDispatcher(dispatcher: UndiciDispatcherLike): void;
}

const providersRequire = createRequire(
  new URL("../../packages/providers/package.json", import.meta.url),
);
const undiciRuntime = providersRequire("undici") as UndiciRuntimeModule;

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
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function collectAsyncIterable(
  iterable: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function formatPlnCsvAmount(minor: bigint): string {
  const sign = minor < 0n ? "-" : "";
  const abs = minor < 0n ? -minor : minor;
  const whole = abs / 100n;
  const cents = (abs % 100n).toString().padStart(2, "0");
  return `${sign}${whole.toString()},${cents}`;
}

function percentile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return sortedValues[idx]!;
}

function median(sortedValues: readonly number[]): number {
  if (sortedValues.length === 0) return 0;
  const mid = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2 === 1) {
    return sortedValues[mid]!;
  }
  return (sortedValues[mid - 1]! + sortedValues[mid]!) / 2;
}

const KNOWN_POLISH_MERCHANTS: readonly string[] = [
  "ZAKUP KARTA BIEDRONKA 1234 WARSZAWA",
  "PLATNOSC KARTA LIDL SP Z OO KRAKOW",
  "SKLEP ZABKA NANO POZNAN",
  "DINO POLSKA MARKET 812",
  "AUCHAN POLSKA PIASECZNO",
  "ALDI SP Z OO WROCLAW",
  "KAUFLAND POLSKA KATOWICE",
  "PKN ORLEN STACJA 104",
  "BP STACJA PALIW 0312",
  "SHELL POLSKA V-POWER",
  "CIRCLE K POLSKA 041",
  "ROSSMANN SDP DROGERIA",
  "DROGERIA HEBE WARSZAWA",
  "NETFLIX.COM SUBSKRYPCJA",
  "SPOTIFY AB STOCKHOLM",
  "GOOGLE *YOUTUBE PREMIUM",
  "PKP INTERCITY S.A. BILET",
  "UBER *TRIP WARSZAWA",
  "BOLT PRZEJAZD KRAKOW",
  "CITY-NAV JAKDOJADE",
  "PRZELEWY24*PYSZNE.PL",
  "GLOVOAPP WARSZAWA",
  "UBER *EATS WARSZAWA",
  "PAYU *ALLEGRO.PL",
  "AMAZON.PL ZAKUPY",
  "INPOST PACZKOMAT WAW123",
  "DPD POLSKA KURIER",
  "ORANGE POLSKA ABONAMENT",
  "P4 SP Z OO PLAY",
  "T-MOBILE POLSKA ABONAMENT",
  "POLKOMTEL PLUS GSM",
  "DOZ APTEKA WARSZAWA",
  "APTEKA DR.MAX WROCLAW",
];

const UNMATCHED_QUALIFIED_MERCHANTS: readonly string[] = [
  "PIEKARNIA RZEMIESLNICZA",
  "KWIACIARNIA LILIA",
  "PAYU S.A.",
  "BP",
  "PLUS",
  "WARSZTAT SAMOCHODOWY KOWALSKI",
  "SALON FRYZJERSKI STYL",
  "KSIEGARNIA KAMERALNA",
  "PRALNIA CHEMICZNA CENTRUM",
  "STOLARZ MEBLE NA WYMIAR",
];

interface YearlyCsvFixture {
  readonly csvText: string;
  readonly csvBase64: string;
  readonly totalRows: number;
  readonly qualifiedCount: number;
  readonly matchedCount: number;
  readonly unmatchedCount: number;
}

/**
 * Generates a realistic full-year 2025 mBank CSV containing exactly 3,000 rows:
 * - 1,126 qualified expenses (842 matching `pl-merchants`, 284 unmatched)
 * - 24 salary inflows (2 per month)
 * - 1,650 internal own transfers (excluded as `own_transfer`)
 * - 100 merchant refunds (50 positive inflows + 50 negative adjustments with "Zwrot")
 * - 100 technical bank entries ("Blokada karty" — excluded as `technical`)
 */
function buildYearly3000RowCsv(): YearlyCsvFixture {
  const days2025 = enumerateCalendarDays("2025-01-01", "2025-12-31");
  const lines: string[] = [
    "mBank S.A. Bankowość Detaliczna;",
    "#Klient;JAN KOWALSKI;",
    "#Za okres;2025-01-01;2025-12-31;",
    "#Waluta;PLN;",
    "",
    "#Data operacji;#Opis operacji;#Rachunek;#Kategoria;#Kwota;",
  ];

  let seq = 0;
  const pushRow = (day: Day, desc: string, minor: bigint) => {
    seq += 1;
    lines.push(
      `${day};${desc} REF${String(seq).padStart(4, "0")};eKonto 1140...;Inne;${formatPlnCsvAmount(minor)} PLN;`,
    );
  };

  // 1) 24 salary inflows (+9,500.00 PLN each)
  for (let m = 1; m <= 12; m += 1) {
    const mm = String(m).padStart(2, "0");
    pushRow(`2025-${mm}-01`, "WYNAGRODZENIE PRACODAWCA SP Z OO", 950_000n);
    pushRow(`2025-${mm}-15`, "PREMIA PROJEKTOWA PRACODAWCA", 150_000n);
  }

  // 2) 842 known Polish merchant expenses
  for (let i = 0; i < 842; i += 1) {
    const day = days2025[i % days2025.length]!;
    const merchant = KNOWN_POLISH_MERCHANTS[i % KNOWN_POLISH_MERCHANTS.length]!;
    const minor = -BigInt(1_500 + ((i * 137) % 18_500));
    pushRow(day, merchant, minor);
  }

  // 3) 284 unmatched qualified expenses (must NOT match pl-merchants, must remain eligible)
  for (let i = 0; i < 284; i += 1) {
    const day = days2025[(i * 3) % days2025.length]!;
    const merchant =
      UNMATCHED_QUALIFIED_MERCHANTS[i % UNMATCHED_QUALIFIED_MERCHANTS.length]!;
    const minor = -BigInt(2_200 + ((i * 97) % 14_000));
    pushRow(day, merchant, minor);
  }

  // 4) 1,650 internal own transfers (excluded from starter-pack eligible expenses)
  for (let i = 0; i < 1_650; i += 1) {
    const day = days2025[(i * 7) % days2025.length]!;
    const minor = -BigInt(5_000 + (i % 50) * 100);
    pushRow(day, "PRZELEW WLASNY NA KONTO OSZCZEDNOSCIOWE", minor);
  }

  // 5) 100 refunds (50 positive refund inflows, 50 negative refund reversals)
  for (let i = 0; i < 50; i += 1) {
    const day = days2025[(i * 5) % days2025.length]!;
    pushRow(day, "ZWROT ZAKUPU ALLEGRO", BigInt(3_500 + i * 50));
  }
  for (let i = 0; i < 50; i += 1) {
    const day = days2025[(i * 5 + 2) % days2025.length]!;
    pushRow(day, "ZWROT SPOTIFY KOREKTA", -BigInt(1_999 + i * 10));
  }

  // 6) 100 technical bank operations (must be excluded even when merchant brand appears)
  for (let i = 0; i < 100; i += 1) {
    const day = days2025[(i * 3 + 1) % days2025.length]!;
    pushRow(day, "BLOKADA KARTY BIEDRONKA", -BigInt(1_000 + i * 25));
  }

  const csvText = lines.join("\n");
  return {
    csvText,
    csvBase64: Buffer.from(csvText, "utf8").toString("base64"),
    totalRows: seq,
    qualifiedCount: 1_126,
    matchedCount: 842,
    unmatchedCount: 284,
  };
}

describe("M3v2-17 · Day-0 3,000-row dry-run analytics & locale parity (unit)", () => {
  it("matches exactly 842 of 1,126 qualified expenses (unmatched = 284) in both server trialPack and browser dry-run Sankey summary with exact bigint conservation", async () => {
    registerPlCountryPack();
    assertM3v2Namespaces();

    const fixture = buildYearly3000RowCsv();
    expect(fixture.totalRows).toBe(3_000);

    const mbankParser = PL_BANK_PARSERS.find((p) => p.id === "pl-mbank");
    expect(mbankParser).toBeDefined();

    const parsed = previewDetailed(
      await readGrid(Buffer.from(fixture.csvText, "utf8"), "utf-8"),
      mbankParser!,
    );
    expect(parsed.entries).toHaveLength(3_000);
    const bankRows = parsed.entries
      .filter((e) => e.kind === "row")
      .map((e) => e.row);
    expect(bankRows).toHaveLength(3_000);

    const trial = trialPack(bankRows, plMerchantsRulePack);
    const unmatched = trial.eligible - trial.matched;
    expect(trial.eligible).toBe(1_126);
    expect(trial.matched).toBe(842);
    expect(unmatched).toBe(284);

    // Build dry-run Sankey & Annual Summary directly from preview rows (no DB writes)
    const previewRows: DryRunPreviewRowInput[] = bankRows.map((row, idx) => ({
      rowIndex: idx,
      decision: "import",
      bookedOn: row.booked,
      amountMinor: row.amount.minor.toString(10),
      currency: row.amount.currency,
      payee: row.payee,
      title: row.title,
    }));

    const dryRun = buildDryRunImportSummary(previewRows, {
      currency: "PLN",
      includeStarterPackCategories: true,
    });

    expect(dryRun.activeRowCount).toBe(3_000);
    expect(dryRun.inflowRowCount).toBe(24);
    expect(dryRun.refundRowCount).toBe(100);
    expect(dryRun.technicalExcludedCount).toBe(100);
    expect(dryRun.excludedOtherCurrencyCount).toBe(0);
    expect(dryRun.otherCurrencies).toEqual([]);
    expect(dryRun.eligibleExpenseCount).toBe(1_126);
    expect(dryRun.matchedMerchantCount).toBe(842);
    expect(dryRun.unmatchedMerchantCount).toBe(284);
    expect(dryRun.fromDay).toBe("2025-01-01");
    expect(dryRun.toDay).toBe("2025-12-31");
    expect(dryRun.totalInflowsMinor).toBeGreaterThan(0n);
    expect(dryRun.totalOutflowsMinor).toBeGreaterThan(0n);
    expect(dryRun.ownTransferCount).toBe(1_650);

    // Strict minor-unit conservation on dry-run Sankey: inflows + deficit === outflows + savings
    expect(dryRun.totalInflowsMinor + dryRun.deficitMinor).toBe(
      dryRun.totalOutflowsMinor + dryRun.savingsMinor,
    );
    expect(dryRun.poolMinor).toBe(
      dryRun.totalInflowsMinor + dryRun.deficitMinor,
    );

    const categoryOutflowSum = dryRun.categories.reduce(
      (acc, c) => acc + c.amountMinor,
      0n,
    );
    expect(categoryOutflowSum).toBe(dryRun.totalOutflowsMinor);

    // Single consistent poolMinor denominator across categories + net savings (sum <= 100.00%, never > 100%)
    const totalShareBps =
      dryRun.categories.reduce((acc, c) => acc + c.shareBps, 0) +
      dryRun.savingsShareBps;
    expect(totalShareBps).toBeLessThanOrEqual(10_000);
    expect(totalShareBps).toBeGreaterThanOrEqual(
      10_000 - (dryRun.categories.length + 1),
    );

    expect(
      dryRun.categories.some((c) => c.categoryKey === "groceries"),
    ).toBe(true);
    expect(
      dryRun.categories.some((c) => c.categoryKey === "uncategorized"),
    ).toBe(true);
  });

  it("maintains exact (priority ASC, id ASC) rule parity with server trialPack across compound tie-breaks and all 41 starter rules, with linear O(n) anti-ReDoS performance", () => {
    const ruleById = new Map(PL_MERCHANTS_RULES.map((r) => [r.id, r]));

    // Explicit compound precedence cases matching server compileRuleEntries (priority ASC, id ASC)
    const precedenceCases: ReadonlyArray<{
      readonly text: string;
      readonly expectedCategory: string;
    }> = [
      { text: "GLOVO BIEDRONKA", expectedCategory: "dining" },
      { text: "PYSZNE PL ZABKA", expectedCategory: "dining" },
      { text: "CIRCLE K ORLEN PACZKA", expectedCategory: "fuel" },
    ];

    for (const tc of precedenceCases) {
      const bankRow: BankRow = {
        sourceId: null,
        booked: "2025-05-01",
        occurred: "2025-05-01",
        amount: { minor: -5_000n, currency: "PLN" },
        payee: tc.text,
        title: "",
      };
      const serverTrial = trialPack([bankRow], plMerchantsRulePack);
      const serverRuleId = serverTrial.ruleIds[0] ?? null;
      expect(serverRuleId).not.toBeNull();
      const serverCategory = ruleById.get(serverRuleId!)?.categoryKey ?? null;
      expect(serverCategory).toBe(tc.expectedCategory);

      const clientMatch = matchDryRunMerchantRule(tc.text, "");
      expect(clientMatch?.id).toBe(serverRuleId);
      expect(clientMatch?.categoryKey).toBe(tc.expectedCategory);
    }

    // Verify 100% parity across EVERY example and reject sample of ALL 41 starter rules
    expect(PL_MERCHANTS_RULES).toHaveLength(41);
    for (const rule of PL_MERCHANTS_RULES) {
      const samples = [...(rule.examples ?? []), ...(rule.reject ?? [])];
      for (const sample of samples) {
        const bankRow: BankRow = {
          sourceId: null,
          booked: "2025-05-02",
          occurred: "2025-05-02",
          amount: { minor: -4_200n, currency: "PLN" },
          payee: sample,
          title: "",
        };
        const serverTrial = trialPack([bankRow], plMerchantsRulePack);
        const serverRuleId = serverTrial.ruleIds[0] ?? null;
        const serverCategory = serverRuleId
          ? (ruleById.get(serverRuleId)?.categoryKey ?? null)
          : null;

        const drySummary = buildDryRunImportSummary(
          [
            {
              rowIndex: 0,
              decision: "import",
              bookedOn: "2025-05-02",
              amountMinor: "-4200",
              currency: "PLN",
              payee: sample,
              title: "",
            },
          ],
          { currency: "PLN", includeStarterPackCategories: true },
        );

        expect(drySummary.eligibleExpenseCount).toBe(serverTrial.eligible);
        expect(drySummary.matchedMerchantCount).toBe(serverTrial.matched);
        if (serverTrial.eligible === 1) {
          const clientMatch = matchDryRunMerchantRule(sample, "");
          expect(clientMatch?.id ?? null).toBe(serverRuleId);
          expect(clientMatch?.categoryKey ?? null).toBe(serverCategory);
        }
      }
    }

    // Anti-ReDoS linear execution guarantee (< 20 ms each on 2,000-char adversarial strings)
    const adversarialInputs = [
      "a bp ".repeat(400) + "xyz",
      "pko bp ".repeat(400) + "xyz",
      "a play ".repeat(400) + "xyz",
      "google play ".repeat(400) + "xyz",
      "plus ".repeat(400) + "xyz",
    ];
    for (const input of adversarialInputs) {
      const t0 = performance.now();
      matchDryRunMerchantRule(input, "");
      const elapsed = performance.now() - t0;
      expect(elapsed).toBeLessThan(20);
    }
  });

  it("handles empty, duplicate, skip, malformed amount, conflict resolution, and mixed-currency rows without silently mixing currencies", () => {
    // 1) Empty input
    const empty = buildDryRunImportSummary([]);
    expect(empty.currency).toBe("PLN");
    expect(empty.activeRowCount).toBe(0);
    expect(empty.poolMinor).toBe(0n);
    expect(empty.savingsShareBps).toBe(0);
    expect(empty.excludedOtherCurrencyCount).toBe(0);
    expect(empty.otherCurrencies).toEqual([]);
    expect(empty.categories).toEqual([]);

    // 2) Mixed decisions, malformed amounts, conflicts, and mixed currencies (PLN + EUR + USD)
    const rows: DryRunPreviewRowInput[] = [
      // Duplicate, skip, error, and unresolved conflict must be ignored
      {
        rowIndex: 0,
        decision: "duplicate",
        bookedOn: "2025-01-02",
        amountMinor: "-5000",
        currency: "EUR",
        payee: "LIDL",
        title: "Dup",
      },
      {
        rowIndex: 1,
        decision: "skip",
        bookedOn: "2025-01-03",
        amountMinor: "-4000",
        currency: "USD",
        payee: "BIEDRONKA",
        title: "Skip",
      },
      {
        rowIndex: 2,
        decision: "error",
        bookedOn: "2025-01-04",
        amountMinor: "-3000",
        currency: "EUR",
        payee: "ORLEN",
        title: "Err",
      },
      {
        rowIndex: 3,
        decision: "conflict",
        bookedOn: "2025-01-05",
        amountMinor: "-2000",
        currency: "PLN",
        payee: "ZABKA",
        title: "Unresolved conflict",
      },
      // Malformed amounts must NOT throw
      {
        rowIndex: 4,
        decision: "import",
        bookedOn: "2025-01-06",
        amountMinor: "12.34",
        currency: "EUR",
        payee: "BAD DECIMAL",
        title: "",
      },
      {
        rowIndex: 5,
        decision: "import",
        bookedOn: "2025-01-07",
        amountMinor: "not-a-number",
        currency: "USD",
        payee: "BAD TEXT",
        title: "",
      },
      {
        rowIndex: 6,
        decision: "import",
        bookedOn: "2025-01-08",
        amountMinor: null,
        currency: "EUR",
        payee: "NULL AMOUNT",
        title: "",
      },
      // First valid included row locks currency to PLN when options.currency is omitted
      {
        rowIndex: 7,
        decision: "import",
        bookedOn: "2025-01-10",
        amountMinor: "100000",
        currency: "pln",
        payee: "EMPLOYER",
        title: "Salary",
      },
      {
        rowIndex: 8,
        decision: "import",
        bookedOn: "2025-01-11",
        amountMinor: "-25000",
        currency: "PLN",
        payee: "BIEDRONKA",
        title: "Groceries",
      },
      // Resolved conflict included in PLN
      {
        rowIndex: 9,
        decision: "conflict",
        bookedOn: "2025-01-12",
        amountMinor: "-15000",
        currency: "PLN",
        payee: "LOCAL BAKERY",
        title: "Bread",
      },
      // Foreign currency rows MUST be excluded rather than mixed into PLN totals!
      {
        rowIndex: 10,
        decision: "import",
        bookedOn: "2025-01-13",
        amountMinor: "-99999",
        currency: "EUR",
        payee: "AMAZON.DE",
        title: "Euro purchase",
      },
      {
        rowIndex: 11,
        decision: "import",
        bookedOn: "2025-01-14",
        amountMinor: "50000",
        currency: "usd",
        payee: "US CLIENT",
        title: "USD inflow",
      },
    ];

    const summary = buildDryRunImportSummary(rows, {
      includeStarterPackCategories: true,
      resolutions: { "9": "import" },
    });

    expect(summary.currency).toBe("PLN");
    expect(summary.activeRowCount).toBe(3);
    expect(summary.excludedOtherCurrencyCount).toBe(2);
    expect(summary.otherCurrencies).toEqual(["EUR", "USD"]);
    expect(summary.totalInflowsMinor).toBe(100_000n);
    expect(summary.totalOutflowsMinor).toBe(40_000n);
    expect(summary.savingsMinor).toBe(60_000n);
    expect(summary.poolMinor).toBe(100_000n);
    expect(summary.matchedMerchantCount).toBe(1);
    expect(summary.unmatchedMerchantCount).toBe(1);
    expect(summary.savingsShareBps).toBe(6_000);
    expect(summary.categories.find((c) => c.categoryKey === "groceries")?.shareBps).toBe(2_500);
    expect(summary.categories.find((c) => c.categoryKey === "uncategorized")?.shareBps).toBe(1_500);
    expect(
      summary.categories.reduce((acc, c) => acc + c.shareBps, 0) +
        summary.savingsShareBps,
    ).toBe(10_000);

    // When starter pack is inactive (includeStarterPackCategories: false), 0 merchants are auto-matched
    const noPack = buildDryRunImportSummary(rows, {
      currency: "PLN",
      includeStarterPackCategories: false,
      resolutions: { "9": "import" },
    });
    expect(noPack.matchedMerchantCount).toBe(0);
    expect(noPack.unmatchedMerchantCount).toBe(2);
    expect(noPack.categories).toHaveLength(1);
    expect(noPack.categories[0]!.categoryKey).toBe("uncategorized");
    expect(noPack.categories[0]!.shareBps).toBe(4_000);
  });
});

describe("M3v2-17 · Wave A acceptance, 3,000-row 10-trial benchmark, local FX, export/restore/off-on parity & checkWave('A')", () => {
  let db: TestDatabase;
  let dbUrl: string;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let workerPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;

  let originalFetch: typeof globalThis.fetch;
  let originalDispatcher: UndiciDispatcherLike;
  let offlineMockAgent: ReturnType<typeof createOfflineMockAgent>;
  let externalHttpCalls = 0;

  const throwingProvider: PriceProvider = {
    async spot() {
      externalHttpCalls += 1;
      throw new Error("EXTERNAL_FX_PROVIDER_FORBIDDEN");
    },
    async history() {
      externalHttpCalls += 1;
      throw new Error("EXTERNAL_FX_PROVIDER_FORBIDDEN");
    },
  };

  const origin = "http://localhost:3000";
  const keyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
    authKey: crypto.randomBytes(32),
  });

  async function signupAndSignIn(email: string, name: string): Promise<{
    userId: Id;
    cookies: string;
    csrfToken: string;
  }> {
    const signup = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { email, password: "CorrectHorseBatteryStaple123!", name },
    });
    expect(signup.statusCode).toBe(200);
    const jar = extractSetCookies(signup.headers["set-cookie"]);
    const body = signup.json() as { user: { id: Id } };
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [body.user.id],
    );

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    return {
      userId: body.user.id,
      cookies: toCookieHeader(jar),
      csrfToken: (csrfRes.json() as { csrfToken: string }).csrfToken,
    };
  }

  beforeAll(async () => {
    registerPlCountryPack();

    // Block ALL outbound HTTP network requests (both globalThis.fetch AND undici global dispatcher!)
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      externalHttpCalls += 1;
      throw new Error(
        `EXTERNAL_HTTP_FORBIDDEN: unexpected fetch(${String(args[0])})`,
      );
    }) as typeof fetch;

    offlineMockAgent = createOfflineMockAgent();
    originalDispatcher = undiciRuntime.getGlobalDispatcher();
    class BlockingUndiciDispatcher extends undiciRuntime.Dispatcher {
      override dispatch(options: { origin?: string | URL; path?: string }): boolean {
        externalHttpCalls += 1;
        throw new Error(
          `EXTERNAL_HTTP_FORBIDDEN: unexpected undici dispatch(${String(options.origin ?? "")}${String(options.path ?? "")})`,
        );
      }

      override async close(): Promise<void> {}

      override async destroy(): Promise<void> {}
    }
    const blockingDispatcher = new BlockingUndiciDispatcher();
    undiciRuntime.setGlobalDispatcher(blockingDispatcher);
    expect(undiciRuntime.getGlobalDispatcher()).toBe(blockingDispatcher);

    db = await createTestDatabase();
    dbUrl = await db.createFreshDatabase();
    await migrate({ connectionString: dbUrl });

    adminPool = db.createPool(dbUrl);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"], dbUrl),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      scopePool: appPool,
      workerPool,
      verifyMigrations: true,
      rateLimit: false,
      keyring,
      fxOptions: {
        nbpProvider: throwingProvider,
        ecbProvider: throwingProvider,
      },
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    if (originalDispatcher) {
      undiciRuntime.setGlobalDispatcher(originalDispatcher);
    }
    await offlineMockAgent?.close().catch(() => undefined);
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it(
    "measures 10 dry-run trials on 3,000-row yearly CSV (842 matched / 284 unmatched) with zero external HTTP and bulk SQL, separately benchmarks commit & local FX, and proves export -> restore -> off/on parity for balances, categories, and OKI tax bases",
    async () => {
      const owner = await signupAndSignIn(
        "bench-owner@example.test",
        "Benchmark Owner",
      );

      const hh = await createHouseholdWorkspace(
        owner.userId,
        {
          name: "Wave A Benchmark Household",
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const workspaceId = hh.workspace.id;
      const ownerCtx: Ctx = {
        workspace_id: workspaceId,
        user_id: owner.userId,
        role: "owner",
      };

      // Enable Wave A modules explicitly
      const waveAModules: ModuleKey[] = [
        "household",
        "country_packs",
        "investments_net_worth",
        "data_health",
      ];
      await withScope(
        ownerCtx,
        (tx) => setEnabledModules(tx, waveAModules),
        { pool: appPool },
      );

      const headers = (idem?: string) => ({
        origin,
        cookie: owner.cookies,
        "x-workspace-id": workspaceId,
        "x-csrf-token": owner.csrfToken,
        ...(idem ? { "idempotency-key": idem } : {}),
      });

      // Create PLN checking account with known opening balance
      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: headers("m3v2-17-create-pln-acc"),
        payload: {
          name: "mBank eKonto 2025",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "2500000",
          openingBalanceOn: "2024-12-31",
        },
      });
      expect(accRes.statusCode).toBe(201);
      const accountId = (accRes.json() as { account: { id: Id } }).account.id;

      // Build 3,000-row yearly Polish CSV
      const fixture = buildYearly3000RowCsv();
      expect(fixture.totalRows).toBe(3_000);

      // Count exact SQL queries executed during a 3,000-row preview to prove bulk reads (NO per-row SQL!)
      let previewSqlStatements = 0;
      let countSqlActive = false;
      const wrappedClients = new WeakSet<object>();
      const origConnect = appPool.connect.bind(appPool);
      const countingConnect = async () => {
        const client = await origConnect();
        if (!wrappedClients.has(client)) {
          wrappedClients.add(client);
          const origQuery = client.query.bind(client);
          client.query = ((...args: Parameters<typeof origQuery>) => {
            if (countSqlActive) {
              previewSqlStatements += 1;
            }
            return origQuery(...args);
          }) as typeof client.query;
        }
        return client;
      };
      (appPool as { connect: typeof appPool.connect }).connect =
        countingConnect as typeof appPool.connect;

      // Run 10 dry-run trials: CSV preview + starter-pack dry-run trial + Sankey/annual summary without DB commit!
      const dryRunTrialDurationsMs: number[] = [];
      let lastPreviewBatch: {
        id: Id;
        revision: string;
        inputHash: string;
        accountRevision: string;
        proposedOpening: {
          state: "known" | "unknown";
          on: Day;
          minor: string | null;
        };
      } | null = null;

      try {
        for (let trialIdx = 0; trialIdx < 10; trialIdx += 1) {
          if (trialIdx === 0) {
            previewSqlStatements = 0;
            countSqlActive = true;
          }

          const t0 = performance.now();

          const previewRes = await app.inject({
            method: "POST",
            url: "/api/v1/imports/preview",
            headers: headers(),
            payload: {
              accountId,
              fileBase64: fixture.csvBase64,
            },
          });
          expect(previewRes.statusCode).toBe(200);
          const previewBody = previewRes.json() as {
            status: "ready";
            batch: { id: Id; revision: string; inputHash: string };
            summary: {
              totalRows: number;
              importCount: number;
              errorCount: number;
            };
            rows: DryRunPreviewRowInput[];
            opening: {
              accountRevision: string;
              proposed: {
                state: "known" | "unknown";
                on: Day;
                minor: string | null;
              };
            };
          };
          expect(previewBody.status).toBe("ready");
          expect(previewBody.summary.totalRows).toBe(3_000);
          expect(previewBody.summary.importCount).toBe(3_000);
          expect(previewBody.summary.errorCount).toBe(0);

          // Starter-pack dry-run trial over the preview batch (read-only, zero transaction writes)
          const rpPreviewRes = await app.inject({
            method: "POST",
            url: "/api/v1/rule-packs/pl-merchants/preview",
            headers: headers(),
            payload: {
              visibility: "shared",
              batchId: previewBody.batch.id,
              locale: "pl",
            },
          });
          expect(rpPreviewRes.statusCode).toBe(200);
          const rpPreviewBody = rpPreviewRes.json() as {
            trial: { eligible: number; matched: number; remaining: number };
          };
          const unmatched = rpPreviewBody.trial.remaining;
          expect(rpPreviewBody.trial.eligible).toBe(1_126);
          expect(rpPreviewBody.trial.matched).toBe(842);
          expect(unmatched).toBe(284);

          // Pure in-memory First Sankey & Annual Summary computed directly from preview rows
          const sankeySummary = buildDryRunImportSummary(previewBody.rows, {
            currency: "PLN",
            includeStarterPackCategories: true,
          });
          expect(sankeySummary.eligibleExpenseCount).toBe(1_126);
          expect(sankeySummary.matchedMerchantCount).toBe(842);
          expect(sankeySummary.unmatchedMerchantCount).toBe(284);
          expect(
            sankeySummary.totalInflowsMinor + sankeySummary.deficitMinor,
          ).toBe(
            sankeySummary.totalOutflowsMinor + sankeySummary.savingsMinor,
          );

          const elapsedMs = performance.now() - t0;
          dryRunTrialDurationsMs.push(elapsedMs);

          if (trialIdx === 0) {
            countSqlActive = false;
            (appPool as { connect: typeof appPool.connect }).connect =
              origConnect;
            // Bulk SQL verification: 3,000 rows MUST use bulk reads + chunked unnest, NEVER per-row SQL!
            expect(previewSqlStatements).toBeGreaterThan(0);
            expect(previewSqlStatements).toBeLessThan(60);
          }

          lastPreviewBatch = {
            id: previewBody.batch.id,
            revision: previewBody.batch.revision,
            inputHash: previewBody.batch.inputHash,
            accountRevision: previewBody.opening.accountRevision,
            proposedOpening: previewBody.opening.proposed,
          };
        }
      } finally {
        countSqlActive = false;
        (appPool as { connect: typeof appPool.connect }).connect = origConnect;
      }

      // After ALL 10 dry-run trials: ZERO rows written to transactions and ZERO external HTTP calls!
      expect(externalHttpCalls).toBe(0);
      const txCountAfterDryRun = await adminPool.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM public.transactions WHERE workspace_id = $1::uuid`,
        [workspaceId],
      );
      expect(txCountAfterDryRun.rows[0]!.c).toBe(0);

      const sortedDryRun = [...dryRunTrialDurationsMs].sort((a, b) => a - b);
      const dryRunMedianMs = median(sortedDryRun);
      const dryRunP95Ms = percentile(sortedDryRun, 95);
      expect(dryRunMedianMs).toBeLessThan(3_000);

      // Separately measure local FX lookup across 261 business days in 2025 with ZERO external HTTP!
      const fxDays2025 = enumerateCalendarDays("2025-01-01", "2025-12-31").filter(
        (d) => {
          const wd = Temporal.PlainDate.from(d).dayOfWeek;
          return wd >= 1 && wd <= 5;
        },
      );
      await adminPool.query(
        `INSERT INTO public.market_quotes (
           source, table_number, instrument, currency,
           effective_day, basis, value_n, value_d, quoted_at
         )
         SELECT
           $1::text,
           '001/A/NBP/2025',
           'EUR/PLN',
           'PLN',
           d::date,
           'fixing',
           42500::numeric(78,0),
           10000::numeric(78,0),
           (d || 'T12:00:00Z')::timestamptz
         FROM unnest($2::text[]) AS t(d)
         ON CONFLICT DO NOTHING`,
        [NBP_TABLE_A_SOURCE, fxDays2025],
      );

      const fxT0 = performance.now();
      for (const day of fxDays2025) {
        const quote = await fix(day, "EUR", "PLN", "ledger", {
          country: "PL",
          db: adminPool,
          nbpProvider: throwingProvider,
          ecbProvider: throwingProvider,
        });
        expect(quote.value).toEqual({ n: 17n, d: 4n });
      }
      const localFxMs = performance.now() - fxT0;
      expect(externalHttpCalls).toBe(0);

      // Install pl-merchants starter pack so commit categorizes the 842 known expenses
      const installPackRes = await app.inject({
        method: "POST",
        url: "/api/v1/rule-packs/pl-merchants/apply",
        headers: headers("m3v2-17-install-pl-merchants"),
        payload: {
          mode: "install",
          visibility: "shared",
          createMissingCategories: true,
          locale: "pl",
        },
      });
      expect(installPackRes.statusCode).toBe(200);
      const installPackBody = installPackRes.json() as { added: number };
      expect(installPackBody.added).toBeGreaterThan(0);

      // Separately measure full transactional COMMIT of the 3,000-row batch
      const commitT0 = performance.now();
      const commitRes = await app.inject({
        method: "POST",
        url: `/api/v1/imports/${lastPreviewBatch!.id}/commit`,
        headers: headers("m3v2-17-commit-3000"),
        payload: {
          revision: lastPreviewBatch!.revision,
          inputHash: lastPreviewBatch!.inputHash,
          skipErrors: false,
          expectedAccountRevision: lastPreviewBatch!.accountRevision,
          expectedOpening: lastPreviewBatch!.proposedOpening,
        },
      });
      const commitMs = performance.now() - commitT0;
      expect(commitRes.statusCode).toBe(200);
      const commitBody = commitRes.json() as { postedCount: number };
      expect(commitBody.postedCount).toBe(3_000);
      expect(externalHttpCalls).toBe(0);

      console.info(
        `[M3v2-17 BENCHMARK] trials=10 rows=3000 qualified=1126 matched=842 unmatched=284 ` +
          `previewSql=${previewSqlStatements} dryRunMedianMs=${dryRunMedianMs.toFixed(1)} ` +
          `dryRunP95Ms=${dryRunP95Ms.toFixed(1)} dryRunMinMs=${sortedDryRun[0]!.toFixed(1)} ` +
          `dryRunMaxMs=${sortedDryRun[sortedDryRun.length - 1]!.toFixed(1)} ` +
          `commitMs=${commitMs.toFixed(1)} localFxDays=${fxDays2025.length} localFxMs=${localFxMs.toFixed(1)}`,
      );

      // Seed private OKI portfolio + authoritative 2027 OKI-IN statement
      // (using stable portfolio name as accountRef so export -> restore -> off/on keeps
      // identical OKI tax bases, status, and reconciliation differences!)
      const createOkiRes = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: headers("m3v2-17-create-oki"),
        payload: {
          name: "XTB OKI Benchmark",
          visibility: "private",
          taxWrapper: "oki",
          assetClass: "etf",
          currency: "PLN",
          brokerName: "XTB",
          oki: {
            taxpayerId: owner.userId,
            taxpayerConfirmed: true,
            institutionName: "XTB",
            accountForm: "brokerage",
            openedOn: "2027-01-01",
          },
        },
      });
      expect(createOkiRes.statusCode).toBe(201);

      const stmtRes = await app.inject({
        method: "POST",
        url: "/api/v1/oki/2027/statements",
        headers: headers("m3v2-17-oki-stmt"),
        payload: {
          institutionRef: "XTB",
          accountRef: "XTB OKI Benchmark",
          statementKind: "oki_in",
          meanSMinor: "2500000",
          meanIMinor: "7700000",
          meanNMinor: "0",
          source: "OKI-IN 2027 v1 (XTB)",
          confirmed: true,
        },
      });
      expect(stmtRes.statusCode).toBe(201);

      // Snapshot helper for account balances, category assignments, and OKI tax bases
      const snapshotWorkspaceState = async (ctx: Ctx) =>
        withScope(
          ctx,
          async (tx) => {
            const balRes = await tx.client.query<{
              name: string;
              currency: string;
              balance_minor: string;
            }>(
              `SELECT
                 a.name,
                 a.currency,
                 (a.opening_balance_minor + COALESCE(SUM(t.amount_minor) FILTER (WHERE t.status = 'posted'), 0))::text AS balance_minor
               FROM public.accounts AS a
               LEFT JOIN public.transactions AS t
                 ON t.workspace_id = a.workspace_id
                AND t.scope_id = a.scope_id
                AND t.account_id = a.id
               WHERE a.workspace_id = app_rls.ctx_workspace_id()
               GROUP BY a.id, a.name, a.currency, a.opening_balance_minor
               ORDER BY a.name ASC`,
            );

            const catRes = await tx.client.query<{
              category_name: string;
              tx_count: number;
              sum_minor: string;
            }>(
              `SELECT
                 COALESCE(c.name, '__uncategorized__') AS category_name,
                 COUNT(*)::int AS tx_count,
                 SUM(t.amount_minor)::text AS sum_minor
               FROM public.transactions AS t
               LEFT JOIN public.categories AS c
                 ON c.workspace_id = t.workspace_id
                AND c.scope_id = t.scope_id
                AND c.id = t.category_id
               WHERE t.workspace_id = app_rls.ctx_workspace_id()
                 AND t.status = 'posted'
               GROUP BY COALESCE(c.name, '__uncategorized__')
               ORDER BY category_name ASC`,
            );

            const okiReport = await getOkiSummary(tx, ctx, 2027, {
              asOf: "2027-12-31",
            });

            return {
              balances: balRes.rows,
              categories: catRes.rows,
              oki: {
                complete: okiReport.complete,
                annual: okiReport.value!.annual,
                foreignWithheld: okiReport.value!.foreignWithheld,
                warning: okiReport.value!.warning,
                differences: okiReport.value!.differences,
              },
            };
          },
          { pool: appPool },
        );

      const originalSnap = await snapshotWorkspaceState(ownerCtx);
      const categorizedCount = originalSnap.categories
        .filter((c) => c.category_name !== "__uncategorized__")
        .reduce((acc, c) => acc + c.tx_count, 0);
      expect(categorizedCount).toBe(842);
      expect(originalSnap.oki.annual).toEqual({
        usedSavings: 2_500_000n,
        usedInvestment: 7_500_000n,
        base: 200_000n,
        tax: 1_700n,
      });

      // Export full portable archive
      const exportedZip = await collectAsyncIterable(
        exportAll(ownerCtx, {
          view: "all",
          pool: appPool,
          bootstrapDb: bootstrapPool,
        }),
      );
      expect(exportedZip.byteLength).toBeGreaterThan(0);

      // Restore into a brand-new empty workspace of the same kind
      const restoredWs = await createHouseholdWorkspace(
        owner.userId,
        {
          name: "Wave A Restored Household",
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const restoredCtx: Ctx = {
        workspace_id: restoredWs.workspace.id,
        user_id: owner.userId,
        role: "owner",
      };

      const plan = await planRestore(restoredCtx, exportedZip, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        includePrivate: true,
        includeShared: true,
      });
      expect(plan.counts.transactions).toBe(3_000);
      expect(plan.counts.oki_statements).toBe(1);

      await withScope(
        restoredCtx,
        (tx) =>
          restoreArchive(tx, restoredCtx, exportedZip, plan.digest, {
            pool: appPool,
            bootstrapDb: bootstrapPool,
            includePrivate: true,
            includeShared: true,
          }),
        { pool: appPool },
      );

      // Toggle Wave A optional modules OFF, confirm module gate blocks without erasing data, then toggle ON!
      await withScope(
        restoredCtx,
        (tx) => setEnabledModules(tx, ["household"]),
        { pool: appPool },
      );

      const disabledHealthRes = await app.inject({
        method: "GET",
        url: "/api/v1/data-health?view=all&from=2025-01-01&to=2026-01-01",
        headers: {
          cookie: owner.cookies,
          "x-workspace-id": restoredWs.workspace.id,
        },
      });
      expect(disabledHealthRes.statusCode).toBe(403);

      const disabledOkiRes = await app.inject({
        method: "GET",
        url: "/api/v1/oki/2027?asOf=2027-12-31",
        headers: {
          cookie: owner.cookies,
          "x-workspace-id": restoredWs.workspace.id,
        },
      });
      expect(disabledOkiRes.statusCode).toBe(403);

      // Toggle modules back ON
      await withScope(
        restoredCtx,
        (tx) => setEnabledModules(tx, waveAModules),
        { pool: appPool },
      );

      const restoredAfterOffOnSnap = await snapshotWorkspaceState(restoredCtx);

      // Assert IDENTICAL account balances, category assignments, and OKI tax bases!
      expect(restoredAfterOffOnSnap.balances).toEqual(originalSnap.balances);
      expect(restoredAfterOffOnSnap.categories).toEqual(originalSnap.categories);
      expect(restoredAfterOffOnSnap.oki).toEqual(originalSnap.oki);

      // Zero external HTTP requests during the entire benchmark & restore cycle
      expect(externalHttpCalls).toBe(0);
    },
    300_000,
  );

  it(
    "passes full Wave A acceptance gate via checkWave('A')",
    async () => {
      await checkWave("A");
      expect(externalHttpCalls).toBe(0);
    },
    180_000,
  );
});
