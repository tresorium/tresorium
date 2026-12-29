import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadWebLocaleBundle } from "../locales.js";
import { executeReadonlyAiTool, queryAssistant } from "../../apps/api/src/assistant.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import type {
  Pit38ReportResponseDto,
  Pit38WorkingPaperExportResponseDto,
} from "../../packages/contracts/src/http.js";
import { buildOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import {
  AI_TOOL_DEFINITIONS,
  PROPOSAL_AI_TOOL_NAMES,
  READONLY_AI_TOOL_NAMES,
} from "../../packages/core/src/aiTools.js";
import { setEnabledModules } from "../../packages/core/src/modules.js";
import type {
  TaxAccountInput,
  TaxEstimator,
  TaxSummary,
  TaxYear,
} from "../../packages/core/src/ports.js";
import {
  assertIsoDay,
  type Ctx,
  type Day,
  type Id,
  type PriceProvider,
  type Quote,
} from "../../packages/core/src/index.js";
import { dividend } from "../../packages/core/src/wealth/dividends.js";
import { fifo, type PricedTrade } from "../../packages/core/src/wealth/fifo.js";
import { plCountryPack } from "../../packages/country-packs/pl/index.js";
import {
  evaluatePlPit38,
  formatPlPit38WorkingPaper,
  PL_PIT38_REGULATIONS_VERSION,
  PL_PIT38_SOURCES,
  plPit38TaxEstimator,
} from "../../packages/country-packs/pl/pit38.js";
import { NBP_TABLE_A_SOURCE } from "../../packages/country-packs/pl/fx.js";
import { priceForTax } from "../../packages/country-packs/pl/taxFx.js";
import { plIkeWrapper } from "../../packages/country-packs/pl/wrappers.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  getSkill,
  listSkills,
  SKILL_NAMES,
  verifySkillSafety,
} from "../../packages/skills/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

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

function collectLeafKeys(obj: unknown, prefix = ""): string[] {
  if (obj === null || typeof obj !== "object") {
    return prefix ? [prefix] : [];
  }
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

function listenServer(server: net.Server | http.Server, host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected numeric port"));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: net.Server | http.Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function buildPlnBook(params: {
  readonly portfolioId: Id;
  readonly instrumentId: Id;
  readonly buyTradeId: Id;
  readonly sellTradeId: Id;
  readonly buyPlnMinor: bigint;
  readonly sellPlnMinor: bigint;
  readonly buyDay?: Day;
  readonly sellDay?: Day;
  readonly buyFxPending?: boolean;
  readonly sellFxPending?: boolean;
}) {
  const buyTrade: PricedTrade = {
    id: params.buyTradeId,
    portfolioId: params.portfolioId,
    instrumentId: params.instrumentId,
    kind: "buy",
    occurredAt: `${params.buyDay ?? "2025-02-10"}T10:00:00.000Z`,
    sequence: 1,
    taxDay: params.buyDay ?? "2025-02-10",
    quantity: { atoms: 1000000000n, scale: 8 },
    gross: { minor: params.buyPlnMinor, currency: "PLN" },
    fee: { minor: 0n, currency: "PLN" },
    grossPln: params.buyPlnMinor,
    feePln: 0n,
    fxPending: Boolean(params.buyFxPending),
  };
  const sellTrade: PricedTrade = {
    id: params.sellTradeId,
    portfolioId: params.portfolioId,
    instrumentId: params.instrumentId,
    kind: "sell",
    occurredAt: `${params.sellDay ?? "2025-06-12"}T14:00:00.000Z`,
    sequence: 2,
    taxDay: params.sellDay ?? "2025-06-12",
    quantity: { atoms: 1000000000n, scale: 8 },
    gross: { minor: params.sellPlnMinor, currency: "PLN" },
    fee: { minor: 0n, currency: "PLN" },
    grossPln: params.sellPlnMinor,
    feePln: 0n,
    fxPending: Boolean(params.sellFxPending),
  };
  return fifo([buyTrade, sellTrade]);
}

describe("M3-15 · isolate_taxpayer_and_wrapper (PIT-38 pure math, isolation, dividends, AI tools & PL skills)", () => {
  const ownerId = "00000000-0000-4000-8000-000000000001";
  const otherOwnerId = "00000000-0000-4000-8000-000000000002";
  const instId = "10000000-0000-4000-8000-000000000001";
  const metalInstId = "10000000-0000-4000-8000-000000000002";

  it("computes 100000n taxable gain -> estimate === 19000n and isolates IKE/IKZE/OIPE, other taxpayer, and unassigned shared positions", () => {
    const estimator: TaxEstimator = plPit38TaxEstimator;
    expect(plCountryPack.taxEstimators).toHaveLength(1);
    expect(plCountryPack.taxEstimators[0]).toBe(plPit38TaxEstimator);

    const taxableBook = buildPlnBook({
      portfolioId: "20000000-0000-4000-8000-000000000001",
      instrumentId: instId,
      buyTradeId: "30000000-0000-4000-8000-000000000001",
      sellTradeId: "30000000-0000-4000-8000-000000000002",
      buyPlnMinor: 200000n,
      sellPlnMinor: 300000n, // gain = 100000n
    });

    const ikeBook = buildPlnBook({
      portfolioId: "20000000-0000-4000-8000-000000000002",
      instrumentId: instId,
      buyTradeId: "30000000-0000-4000-8000-000000000003",
      sellTradeId: "30000000-0000-4000-8000-000000000004",
      buyPlnMinor: 200000n,
      sellPlnMinor: 300000n, // identical 100000n gain inside IKE
    });

    const ikzeBook = buildPlnBook({
      portfolioId: "20000000-0000-4000-8000-000000000003",
      instrumentId: instId,
      buyTradeId: "30000000-0000-4000-8000-000000000005",
      sellTradeId: "30000000-0000-4000-8000-000000000006",
      buyPlnMinor: 200000n,
      sellPlnMinor: 300000n, // identical 100000n gain inside IKZE
    });

    const oipeBook = buildPlnBook({
      portfolioId: "20000000-0000-4000-8000-000000000004",
      instrumentId: instId,
      buyTradeId: "30000000-0000-4000-8000-000000000007",
      sellTradeId: "30000000-0000-4000-8000-000000000008",
      buyPlnMinor: 200000n,
      sellPlnMinor: 300000n, // identical 100000n gain inside OIPE
    });

    const otherPersonBook = buildPlnBook({
      portfolioId: "20000000-0000-4000-8000-000000000005",
      instrumentId: instId,
      buyTradeId: "30000000-0000-4000-8000-000000000009",
      sellTradeId: "30000000-0000-4000-8000-000000000010",
      buyPlnMinor: 200000n,
      sellPlnMinor: 300000n, // identical 100000n gain on another taxpayer's account
    });

    const unassignedSharedBook = buildPlnBook({
      portfolioId: "20000000-0000-4000-8000-000000000006",
      instrumentId: instId,
      buyTradeId: "30000000-0000-4000-8000-000000000011",
      sellTradeId: "30000000-0000-4000-8000-000000000012",
      buyPlnMinor: 200000n,
      sellPlnMinor: 300000n, // shared account without taxpayer attribution
    });

    const ikeLimit = plIkeWrapper.run({
      year: 2025,
      kind: "ike",
      employment: "employee",
      paid: { minor: 100000n, currency: "PLN" },
    });

    const input: TaxYear = {
      year: 2025,
      ownerId,
      accounts: [
        {
          accountId: "20000000-0000-4000-8000-000000000001",
          name: "XTB Ordinary",
          ownerUserId: ownerId,
          visibility: "private",
          taxWrapper: "taxable",
          assetClass: "equity",
          book: taxableBook,
          instrumentMeta: { [instId]: { symbol: "PKO", isin: "PLPKO0000016", kind: "equity" } },
        },
        {
          accountId: "20000000-0000-4000-8000-000000000002",
          name: "BOSSA IKE",
          ownerUserId: ownerId,
          visibility: "private",
          taxWrapper: "ike",
          assetClass: "etf",
          book: ikeBook,
          wrapperLimit: ikeLimit,
        },
        {
          accountId: "20000000-0000-4000-8000-000000000003",
          name: "mBank IKZE",
          ownerUserId: ownerId,
          visibility: "private",
          taxWrapper: "ikze",
          assetClass: "etf",
          book: ikzeBook,
        },
        {
          accountId: "20000000-0000-4000-8000-000000000004",
          name: "Finax OIPE",
          ownerUserId: ownerId,
          visibility: "private",
          taxWrapper: "oipe",
          assetClass: "etf",
          book: oipeBook,
        },
        {
          accountId: "20000000-0000-4000-8000-000000000005",
          name: "Spouse Private Taxable",
          ownerUserId: otherOwnerId,
          visibility: "private",
          taxWrapper: "taxable",
          assetClass: "equity",
          book: otherPersonBook,
        },
        {
          accountId: "20000000-0000-4000-8000-000000000006",
          name: "Household Shared Brokerage",
          ownerUserId: ownerId,
          visibility: "shared",
          taxWrapper: "taxable",
          assetClass: "equity",
          book: unassignedSharedBook,
        },
      ],
    };

    const summary: TaxSummary = estimator.run(input);
    expect(summary.year).toBe(2025);
    expect(summary.ownerId).toBe(ownerId);
    expect(summary.currency).toBe("PLN");
    expect(summary.complete).toBe(true);
    expect(summary.draftOnly).toBe(true);
    expect(summary.filingSupported).toBe(false);
    expect(summary.regulationsVersion).toBe(PL_PIT38_REGULATIONS_VERSION);
    expect(summary.sources).toEqual(PL_PIT38_SOURCES);

    expect(summary.proceeds).toBe(300000n);
    expect(summary.costs).toBe(200000n);
    expect(summary.gain).toBe(100000n);
    expect(summary.taxableBase).toBe(100000n);
    expect(summary.estimate).toBe(19000n);

    expect(summary.matches).toHaveLength(1);
    expect(summary.matches[0]!.sellTradeId).toBe("30000000-0000-4000-8000-000000000002");
    expect(summary.matches[0]!.instrumentSymbol).toBe("PKO");
    expect(summary.matches[0]!.gainPln).toBe(100000n);

    // Exclusions strictly record IKE, IKZE, OIPE, OTHER_TAXPAYER, and UNASSIGNED_SHARED_POSITION
    expect(summary.exclusions.map((e) => e.reason)).toEqual(
      expect.arrayContaining([
        "PREFERENTIAL_WRAPPER",
        "OTHER_TAXPAYER",
        "UNASSIGNED_SHARED_POSITION",
      ]),
    );
    const wrapperExclusions = summary.exclusions.filter(
      (e) => e.reason === "PREFERENTIAL_WRAPPER",
    );
    expect(wrapperExclusions).toHaveLength(3);
    expect(summary.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(["DRAFT_NOT_FOR_FILING", "UNASSIGNED_SHARED_POSITION"]),
    );

    // Without the ordinary taxable account, IKE/IKZE/OIPE + other person yield 0n
    const zeroTaxSummary = evaluatePlPit38({
      year: 2025,
      ownerId,
      accounts: input.accounts.slice(1),
    });
    expect(zeroTaxSummary.proceeds).toBe(0n);
    expect(zeroTaxSummary.costs).toBe(0n);
    expect(zeroTaxSummary.gain).toBe(0n);
    expect(zeroTaxSummary.estimate).toBe(0n);

    // When shared account IS explicitly assigned to ownerId, it IS included cleanly
    const withAssignedShared = evaluatePlPit38({
      year: 2025,
      ownerId,
      accounts: [
        {
          ...input.accounts[5]!,
          assignedTaxpayerId: ownerId,
        },
      ],
    });
    expect(withAssignedShared.gain).toBe(100000n);
    expect(withAssignedShared.estimate).toBe(19000n);
    expect(
      withAssignedShared.warnings.some((w) => w.code === "UNASSIGNED_SHARED_POSITION"),
    ).toBe(false);
  });

  it("computes loss -> 0n, detects missing FX across sell/matched-buy/dividend without substituting 0n, and separates foreign dividends + treaty cap rules", async () => {
    // 1. Net loss -> estimate === 0n
    const lossBook = buildPlnBook({
      portfolioId: "20000000-0000-4000-8000-000000000010",
      instrumentId: instId,
      buyTradeId: "30000000-0000-4000-8000-000000000021",
      sellTradeId: "30000000-0000-4000-8000-000000000022",
      buyPlnMinor: 250000n,
      sellPlnMinor: 150000n,
    });
    const lossSummary = evaluatePlPit38({
      year: 2025,
      ownerId,
      accounts: [
        {
          accountId: "20000000-0000-4000-8000-000000000010",
          ownerUserId: ownerId,
          visibility: "private",
          taxWrapper: "taxable",
          book: lossBook,
        },
      ],
    });
    expect(lossSummary.gain).toBe(-100000n);
    expect(lossSummary.taxableBase).toBe(0n);
    expect(lossSummary.estimate).toBe(0n);

    // 2. Missing FX on matched buy lot (while sell is PLN!) -> incomplete, estimate === null, MISSING_TAX_FX
    const missingBuyFxBook = buildPlnBook({
      portfolioId: "20000000-0000-4000-8000-000000000011",
      instrumentId: instId,
      buyTradeId: "30000000-0000-4000-8000-000000000023",
      sellTradeId: "30000000-0000-4000-8000-000000000024",
      buyPlnMinor: 0n,
      sellPlnMinor: 100000n,
      buyDay: "2024-11-10",
      sellDay: "2025-04-15",
      buyFxPending: true,
    });
    const pendingFxSummary = evaluatePlPit38({
      year: 2025,
      ownerId,
      accounts: [
        {
          accountId: "20000000-0000-4000-8000-000000000011",
          ownerUserId: ownerId,
          visibility: "private",
          taxWrapper: "taxable",
          book: missingBuyFxBook,
        },
      ],
    });
    expect(pendingFxSummary.complete).toBe(false);
    expect(pendingFxSummary.estimate).toBeNull();
    expect(pendingFxSummary.proceeds).toBeNull();
    expect(pendingFxSummary.costs).toBeNull();
    expect(pendingFxSummary.warnings.some((w) => w.code === "MISSING_TAX_FX")).toBe(true);
    expect(pendingFxSummary.missingFxItemIds).toContain(
      "30000000-0000-4000-8000-000000000023",
    );

    // 3. Real priceForTax + dividend() + foreign dividend treaty credit rules (separate from securities loss!)
    const mockNbp: PriceProvider = {
      async spot() {
        throw new Error("unused");
      },
      async history(_instr, _ccy, _from, _to): Promise<Quote[]> {
        return [
          {
            instrument: "USD/PLN",
            currency: "PLN",
            value: { n: 40000n, d: 10000n }, // 4.0000 PLN/USD
            at: "2025-05-09T12:00:00.000Z",
            source: NBP_TABLE_A_SOURCE,
            basis: "fixing",
            effectiveDay: "2025-05-09",
            tableNumber: "089/A/NBP/2025",
          } as Quote & { effectiveDay: string; tableNumber: string },
        ];
      },
    };
    const pricedDiv = await priceForTax(
      {
        portfolioId: "20000000-0000-4000-8000-000000000010",
        instrument: instId,
        kind: "dividend",
        occurredAt: "2025-05-12T12:00:00.000Z",
        taxDay: "2025-05-12",
        gross: { minor: 2500n, currency: "USD" }, // 25.00 USD * 4.0000 = 100.00 PLN = 10000n
        withholdingTax: { minor: 375n, currency: "USD" }, // 3.75 USD * 4.0000 = 15.00 PLN = 1500n
        fee: { minor: 25n, currency: "USD" }, // 0.25 USD * 4.0000 = 1.00 PLN = 100n
      },
      { nbpProvider: mockNbp },
    );
    const divCalc = dividend(
      pricedDiv.grossPln,
      pricedDiv.withholdingTaxPln!,
      pricedDiv.feePln,
    );
    expect(divCalc.gross).toBe(10000n);
    expect(divCalc.withheld).toBe(1500n);
    expect(divCalc.net).toBe(8400n);

    // Without treaty documentation: NO automatic deduction! creditedTaxPln === 0n, taxDuePln === 1900n
    const divId = "40000000-0000-4000-8000-000000000001";
    const overWithheldDivId = "40000000-0000-4000-8000-000000000002";
    const plDivId = "40000000-0000-4000-8000-000000000003";

    const undocumentedDivSummary = evaluatePlPit38({
      year: 2025,
      ownerId,
      accounts: [
        {
          accountId: "20000000-0000-4000-8000-000000000010",
          ownerUserId: ownerId,
          visibility: "private",
          taxWrapper: "taxable",
          book: lossBook, // -100000n securities loss MUST NOT net against foreign dividend tax!
          dividends: [
            {
              id: divId,
              country: "US",
              payDay: "2025-05-12",
              grossBaseMinor: divCalc.gross,
              withheldBaseMinor: divCalc.withheld,
              feeBaseMinor: pricedDiv.feePln,
              treatyDocumented: false,
            },
            {
              id: plDivId,
              country: "PL",
              payDay: "2025-06-12",
              grossBaseMinor: 10000n,
              withheldBaseMinor: 1900n,
              feeBaseMinor: 0n,
            },
          ],
        },
      ],
    });
    expect(undocumentedDivSummary.estimate).toBe(0n); // securities loss -> 0n
    expect(undocumentedDivSummary.foreign.complete).toBe(true);
    expect(undocumentedDivSummary.foreign.items).toHaveLength(1); // PL domestic excluded
    expect(undocumentedDivSummary.foreign.grossPln).toBe(10000n);
    expect(undocumentedDivSummary.foreign.domesticTaxPln).toBe(1900n);
    expect(undocumentedDivSummary.foreign.creditedTaxPln).toBe(0n);
    expect(undocumentedDivSummary.foreign.taxDuePln).toBe(1900n);
    expect(undocumentedDivSummary.totalEstimate).toBe(1900n);
    expect(
      undocumentedDivSummary.warnings.some(
        (w) => w.code === "UNDOCUMENTED_FOREIGN_TAX_CREDIT",
      ),
    ).toBe(true);
    expect(
      undocumentedDivSummary.exclusions.some(
        (e) => e.reason === "DOMESTIC_TAX_WITHHELD_AT_SOURCE",
      ),
    ).toBe(true);

    // With treaty documentation confirmed: US 15% cap caps 30% over-withholding at 1500n (not 3000n!)
    const documentedDivSummary = evaluatePlPit38({
      year: 2025,
      ownerId,
      documentedDividendIds: [divId, overWithheldDivId],
      accounts: [
        {
          accountId: "20000000-0000-4000-8000-000000000010",
          ownerUserId: ownerId,
          visibility: "private",
          taxWrapper: "taxable",
          dividends: [
            {
              id: divId,
              country: "US",
              payDay: "2025-05-12",
              grossBaseMinor: 10000n,
              withheldBaseMinor: 1500n,
            },
            {
              id: overWithheldDivId,
              country: "US",
              payDay: "2025-05-20",
              grossBaseMinor: 10000n,
              withheldBaseMinor: 3000n, // 30% withheld abroad -> treaty credit strictly capped at 15% = 1500n
            },
          ],
        },
      ],
    });
    expect(documentedDivSummary.foreign.grossPln).toBe(20000n);
    expect(documentedDivSummary.foreign.withheldPln).toBe(4500n);
    expect(documentedDivSummary.foreign.domesticTaxPln).toBe(3800n);
    expect(documentedDivSummary.foreign.creditedTaxPln).toBe(3000n);
    expect(documentedDivSummary.foreign.taxDuePln).toBe(800n);

    // 4. Crypto RPC wallet & physical metals NEVER enter securities FIFO + working paper export neutralizes CSV formulas
    const metalMixedBook = buildPlnBook({
      portfolioId: "20000000-0000-4000-8000-000000000020",
      instrumentId: metalInstId,
      buyTradeId: "30000000-0000-4000-8000-000000000091",
      sellTradeId: "30000000-0000-4000-8000-000000000092",
      buyPlnMinor: 100000n,
      sellPlnMinor: 500000n,
    });
    const nonSecSummary = evaluatePlPit38({
      year: 2025,
      ownerId,
      accounts: [
        {
          accountId: "20000000-0000-4000-8000-000000000021",
          name: "=HYPERLINK(\"http://evil\")",
          ownerUserId: ownerId,
          visibility: "private",
          taxWrapper: "taxable",
          assetClass: "crypto_wallet",
          isCryptoRpcWallet: true,
          book: metalMixedBook,
        },
        {
          accountId: "20000000-0000-4000-8000-000000000022",
          name: "Physical Gold Vault",
          ownerUserId: ownerId,
          visibility: "private",
          taxWrapper: "taxable",
          assetClass: "metal",
          isPhysicalMetal: true,
          book: metalMixedBook,
        },
        {
          accountId: "20000000-0000-4000-8000-000000000020",
          name: "Mixed Bucket",
          ownerUserId: ownerId,
          visibility: "private",
          taxWrapper: "taxable",
          assetClass: "mixed",
          book: metalMixedBook,
          instrumentMeta: { [metalInstId]: { symbol: "XAU", kind: "metal" } },
        },
      ],
      nonSecurities: [
        {
          id: "50000000-0000-4000-8000-000000000001",
          name: "BTC Cold Wallet",
          kind: "crypto_wallet",
          ownerUserId: ownerId,
          visibility: "private",
        },
        {
          id: "50000000-0000-4000-8000-000000000002",
          name: "1oz Krugerrand",
          kind: "physical_metal",
          ownerUserId: ownerId,
          visibility: "private",
        },
      ],
    });
    expect(nonSecSummary.proceeds).toBe(0n);
    expect(nonSecSummary.costs).toBe(0n);
    expect(nonSecSummary.gain).toBe(0n);
    expect(nonSecSummary.estimate).toBe(0n);
    expect(nonSecSummary.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(["CRYPTO_WALLET_EXCLUDED", "PHYSICAL_METALS_EXCLUDED"]),
    );

    const workingPaper = formatPlPit38WorkingPaper(nonSecSummary);
    expect(workingPaper.workingPaper.draftOnly).toBe(true);
    expect(workingPaper.workingPaper.filingSupported).toBe(false);
    expect(workingPaper.csv).toContain("DRAFT");
    expect(workingPaper.csv).toContain("'=HYPERLINK");

    // 5. Shared non-securities (crypto_wallet / physical_metal) must NOT emit UNASSIGNED_SHARED_POSITION warning
    const sharedNonSecSummary = evaluatePlPit38({
      year: 2025,
      ownerId,
      accounts: [],
      nonSecurities: [
        {
          id: "50000000-0000-4000-8000-000000000010",
          name: "Household Cold Wallet",
          kind: "crypto_wallet",
          ownerUserId: ownerId,
          visibility: "shared",
          assignedTaxpayerId: null,
        },
        {
          id: "50000000-0000-4000-8000-000000000011",
          name: "Shared Vault Bar",
          kind: "physical_metal",
          ownerUserId: ownerId,
          visibility: "shared",
          assignedTaxpayerId: null,
        },
      ],
    });
    expect(sharedNonSecSummary.warnings.map((w) => w.code)).not.toContain(
      "UNASSIGNED_SHARED_POSITION",
    );
    expect(sharedNonSecSummary.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(["CRYPTO_WALLET_EXCLUDED", "PHYSICAL_METALS_EXCLUDED"]),
    );

    // 6. Negative dividend grossBaseMinor or withheldBaseMinor is rejected (never yields negative credit)
    expect(() =>
      evaluatePlPit38({
        year: 2025,
        ownerId,
        documentedDividendIds: ["40000000-0000-4000-8000-000000000099"],
        accounts: [
          {
            accountId: "20000000-0000-4000-8000-000000000099",
            ownerUserId: ownerId,
            visibility: "private",
            taxWrapper: "taxable",
            dividends: [
              {
                id: "40000000-0000-4000-8000-000000000099",
                country: "US",
                payDay: "2025-05-12",
                grossBaseMinor: 10000n,
                withheldBaseMinor: -500n,
              },
            ],
          },
        ],
      }),
    ).toThrow(/non-negative/i);
  });

  it("preserves @tresorium/core purity, UI bundle hygiene, EN/PL parity, and PL skill safety", () => {
    const rootDir = path.resolve(import.meta.dirname, "../..");
    const portsTs = fs.readFileSync(
      path.join(rootDir, "packages/core/src/ports.ts"),
      "utf8",
    );
    const corePkg = JSON.parse(
      fs.readFileSync(path.join(rootDir, "packages/core/package.json"), "utf8"),
    ) as { sideEffects: boolean; dependencies?: Record<string, string> };

    expect(corePkg.sideEffects).toBe(false);
    expect(Object.keys(corePkg.dependencies ?? {})).not.toContain("@tresorium/country-packs");
    expect(Object.keys(corePkg.dependencies ?? {})).not.toContain("pg");
    expect(portsTs).not.toMatch(/PIT-38|podatki\.gov\.pl|IKZE|OIPE|NBP/);

    // 3 new read-only tools registered cleanly
    expect(READONLY_AI_TOOL_NAMES).toEqual(
      expect.arrayContaining([
        "get_retirement_limits",
        "simulate_treasury_bonds",
        "estimate_pit38",
      ]),
    );
    for (const toolName of [
      "get_retirement_limits",
      "simulate_treasury_bonds",
      "estimate_pit38",
    ] as const) {
      expect(AI_TOOL_DEFINITIONS[toolName].readOnly).toBe(true);
    }

    // 2 PL skills exist, pass verifySkillSafety, and remain strictly read-only
    expect(SKILL_NAMES).toEqual(
      expect.arrayContaining(["pl-ike-ikze-year-end", "pl-mortgage-vs-edo"]),
    );
    for (const skillName of ["pl-ike-ikze-year-end", "pl-mortgage-vs-edo"]) {
      const skill = getSkill(skillName);
      expect(skill).not.toBeNull();
      expect(skill!.readOnly).toBe(true);
      const safety = verifySkillSafety(skill!.rawMarkdown);
      expect(safety.safe, safety.violations.join(", ")).toBe(true);
      expect(listSkills().some((s) => s.name === skillName)).toBe(true);
    }

    // Web UI hygiene & EN/PL parity
    const mainTsx = fs.readFileSync(
      path.join(rootDir, "apps/web/src/main.tsx"),
      "utf8",
    );
    const taxReportTsx = fs.readFileSync(
      path.join(rootDir, "apps/web/src/features/TaxReport.tsx"),
      "utf8",
    );
    const enJson = loadWebLocaleBundle("en") as {
      nav: Record<string, string>;
      taxReport: Record<string, unknown>;
    };
    const plJson = loadWebLocaleBundle("pl") as {
      nav: Record<string, string>;
      taxReport: Record<string, unknown>;
    };

    expect(mainTsx).toMatch(/lazy\(\(\)\s*=>[\s\S]*TaxReport\.js/);
    expect(taxReportTsx).toContain("extractApiErrorCode");
    expect(taxReportTsx).not.toMatch(/\bstyle=/);
    expect(taxReportTsx).not.toMatch(/\b(localStorage|sessionStorage|indexedDB)\b/);
    expect(enJson.nav.taxReport).toBeTruthy();
    expect(plJson.nav.taxReport).toBeTruthy();
    expect(collectLeafKeys(enJson.taxReport)).toEqual(
      collectLeafKeys(plJson.taxReport),
    );
  });
});

describe("M3-15 · HTTP, DB/RLS, Module Gate, MCP & Assistant integration", () => {
  const origin = "http://localhost:3215";
  const keyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
    authKey: crypto.randomBytes(32),
  });

  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let localAiServer: http.Server;
  let localAiOrigin: string;

  interface TestUser {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;
  let wsId: Id;
  let ctxA: Ctx;
  let ctxB: Ctx;
  let ctxC: Ctx;

  let ownerPrivTaxableId: Id;
  let ownerPrivIkeId: Id;
  let sharedTaxableId: Id;
  let memberPrivTaxableId: Id;
  let usDivId: Id;

  let localAiResponder: (body: Record<string, unknown>, callIndex: number) => unknown =
    () => ({
      id: "resp_default",
      object: "response",
      status: "completed",
      error: null,
      output: [
        {
          id: "msg_default",
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: "Done.", annotations: [] }],
        },
      ],
    });

  async function signUp(name: string): Promise<TestUser> {
    const email = `m315-${name.toLowerCase().replace(/\s+/g, "-")}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `M315Pass!-${crypto.randomBytes(6).toString("hex")}`;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { name, email, password },
    });
    expect(res.statusCode).toBe(200);
    const jar = extractSetCookies(res.headers["set-cookie"]);
    const userId = (res.json() as { user: { id: string } }).user.id;
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [userId],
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
    const { csrfToken } = csrfRes.json() as { csrfToken: string };
    return { userId, email, cookie: toCookieHeader(jar), csrfToken };
  }

  function readHeaders(user: TestUser) {
    return {
      cookie: user.cookie,
      "x-workspace-id": wsId,
    };
  }

  function writeHeaders(user: TestUser) {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": wsId,
      "idempotency-key": crypto.randomUUID(),
      "content-type": "application/json",
    };
  }

  beforeAll(async () => {
    let aiCallCount = 0;
    localAiServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        aiCallCount += 1;
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
          string,
          unknown
        >;
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(localAiResponder(parsed, aiCallCount)));
      });
    });
    const localPort = await listenServer(localAiServer, "127.0.0.1");
    localAiOrigin = `http://127.0.0.1:${localPort}`;

    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_app"]));
    workerPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_worker"]));
    authPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_auth"]));
    bootstrapPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_bootstrap"]));
    auditPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_audit"]));

    const testNbpProvider: PriceProvider = {
      async spot() {
        throw new Error("unused");
      },
      async history(_from, _to, windowStart, windowEnd): Promise<Quote[]> {
        const quotes: Array<Quote & { effectiveDay: string; tableNumber: string }> = [
          {
            instrument: "USD/PLN",
            currency: "PLN",
            value: { n: 40000n, d: 10000n },
            at: "2025-02-07T12:00:00.000Z",
            source: NBP_TABLE_A_SOURCE,
            basis: "fixing",
            effectiveDay: "2025-02-07",
            tableNumber: "026/A/NBP/2025",
          },
          {
            instrument: "USD/PLN",
            currency: "PLN",
            value: { n: 40000n, d: 10000n },
            at: "2025-08-13T12:00:00.000Z",
            source: NBP_TABLE_A_SOURCE,
            basis: "fixing",
            effectiveDay: "2025-08-13",
            tableNumber: "156/A/NBP/2025",
          },
        ];
        return quotes.filter(
          (q) => q.effectiveDay >= windowStart && q.effectiveDay <= windowEnd,
        );
      },
    };

    app = await buildServer({
      logger: false,
      staticDir: false,
      rateLimit: false,
      pool: appPool,
      scopePool: appPool,
      workerPool,
      verifyMigrations: false,
      keyring,
      localAiOrigin,
      fxOptions: {
        nbpProvider: testNbpProvider,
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

    ownerA = await signUp("PIT Owner A");
    memberB = await signUp("PIT Member B");
    viewerC = await signUp("PIT Viewer C");

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "M3-15 Household",
        country: "PL",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsId = hh.workspace.id;
    ctxA = hh.ctx;

    const invB = await invite(ctxA, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accB = await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxB = { workspace_id: accB.workspaceId, user_id: memberB.userId, role: accB.role };

    const invC = await invite(ctxA, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accC = await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxC = { workspace_id: accC.workspaceId, user_id: viewerC.userId, role: accC.role };
  });

  afterAll(async () => {
    await app?.close();
    await closeServer(localAiServer);
    await db?.cleanup();
  });

  it("enforces module gating, taxpayer/wrapper/shared isolation, foreign dividends, non-securities exclusion, OpenAPI, MCP tools, and PL skills", async () => {
    // 1. Module disabled -> 403 MODULE_DISABLED on HTTP & read-only investment AI tools
    const gatedRes = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38?year=2025",
      headers: readHeaders(ownerA),
    });
    expect(gatedRes.statusCode).toBe(403);
    expect(gatedRes.json()).toMatchObject({ code: "MODULE_DISABLED" });

    const gatedExportRes = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38/export?year=2025&format=json",
      headers: readHeaders(ownerA),
    });
    expect(gatedExportRes.statusCode).toBe(403);
    expect(gatedExportRes.json()).toMatchObject({ code: "MODULE_DISABLED" });

    await expect(
      executeReadonlyAiTool(appPool, ctxA, "estimate_pit38", { year: 2025 }),
    ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });

    // 2. Enable investments_net_worth + ai_assistant
    await withScope(
      ctxA,
      async (tx) => {
        await setEnabledModules(tx, [
          "investments_net_worth",
          "ai_assistant",
          "household",
        ]);
      },
      { pool: appPool },
    );

    // 3. Create instrument & portfolios for Owner A (private taxable, private IKE, shared taxable) and Member B (private taxable)
    const instRes = await app.inject({
      method: "POST",
      url: "/api/v1/instruments",
      headers: writeHeaders(ownerA),
      payload: {
        isin: "PLPKO0000016",
        mic: "XWAR",
        symbol: "PKO",
        name: "PKO BP",
        kind: "equity",
        currency: "PLN",
        scale: 8,
      },
    });
    expect(instRes.statusCode).toBe(201);
    const pkoId = (instRes.json() as { instrument: { id: string } }).instrument.id;

    const usInstRes = await app.inject({
      method: "POST",
      url: "/api/v1/instruments",
      headers: writeHeaders(ownerA),
      payload: {
        isin: "US0378331005",
        mic: "XNAS",
        symbol: "AAPL",
        name: "Apple Inc.",
        kind: "equity",
        currency: "PLN",
        scale: 8,
      },
    });
    expect(usInstRes.statusCode).toBe(201);
    const aaplId = (usInstRes.json() as { instrument: { id: string } }).instrument.id;

    const createPf = async (
      user: TestUser,
      payload: Record<string, unknown>,
    ): Promise<string> => {
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: writeHeaders(user),
        payload,
      });
      expect(r.statusCode).toBe(201);
      return (r.json() as { portfolio: { id: string } }).portfolio.id;
    };

    ownerPrivTaxableId = await createPf(ownerA, {
      name: "Owner A Ordinary",
      taxWrapper: "taxable",
      assetClass: "equity",
      currency: "PLN",
      visibility: "private",
    });
    ownerPrivIkeId = await createPf(ownerA, {
      name: "Owner A IKE",
      taxWrapper: "ike",
      assetClass: "etf",
      currency: "PLN",
      visibility: "private",
    });
    sharedTaxableId = await createPf(ownerA, {
      name: "Shared Household Account",
      taxWrapper: "taxable",
      assetClass: "equity",
      currency: "PLN",
      visibility: "shared",
    });
    memberPrivTaxableId = await createPf(memberB, {
      name: "Member B Private",
      taxWrapper: "taxable",
      assetClass: "equity",
      currency: "PLN",
      visibility: "private",
    });

    const recordBuySellAndRecompute = async (
      user: TestUser,
      pfId: string,
      buyMinor: string,
      sellMinor: string,
    ) => {
      const bRes = await app.inject({
        method: "POST",
        url: "/api/v1/trades",
        headers: writeHeaders(user),
        payload: {
          portfolioId: pfId,
          instrumentId: pkoId,
          kind: "buy",
          occurredAt: "2025-02-10T10:00:00.000Z",
          taxDay: "2025-02-10",
          quantity: { atoms: "100000000", scale: 8 },
          gross: { minor: buyMinor, currency: "PLN" },
          fee: { minor: "0", currency: "PLN" },
        },
      });
      expect(bRes.statusCode).toBe(201);

      const sRes = await app.inject({
        method: "POST",
        url: "/api/v1/trades",
        headers: writeHeaders(user),
        payload: {
          portfolioId: pfId,
          instrumentId: pkoId,
          kind: "sell",
          occurredAt: "2025-08-14T12:00:00.000Z",
          taxDay: "2025-08-14",
          quantity: { atoms: "100000000", scale: 8 },
          gross: { minor: sellMinor, currency: "PLN" },
          fee: { minor: "0", currency: "PLN" },
        },
      });
      expect(sRes.statusCode).toBe(201);

      const recRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${pfId}/lots/recompute`,
        headers: writeHeaders(user),
        payload: {},
      });
      expect(recRes.statusCode).toBe(200);
    };

    // Owner A taxable gain = 100000n -> 19000n
    await recordBuySellAndRecompute(ownerA, ownerPrivTaxableId, "200000", "300000");
    // Owner A IKE gain = 100000n -> excluded
    await recordBuySellAndRecompute(ownerA, ownerPrivIkeId, "200000", "300000");
    // Shared household gain = 50000n -> excluded until explicitly assigned
    await recordBuySellAndRecompute(ownerA, sharedTaxableId, "100000", "150000");
    // Member B private gain = 300000n -> 57000n (never visible to Owner A)
    await recordBuySellAndRecompute(memberB, memberPrivTaxableId, "100000", "400000");

    // Foreign US dividend in Owner A private taxable portfolio (10000n gross, 1500n withheld, PLN passthrough)
    const divRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${ownerPrivTaxableId}/dividends`,
      headers: writeHeaders(ownerA),
      payload: {
        instrumentId: aaplId,
        country: "US",
        payDay: "2025-05-12",
        gross: { minor: "10000", currency: "PLN" },
        withheld: { minor: "1500", currency: "PLN" },
        fee: { minor: "100", currency: "PLN" },
      },
    });
    expect(divRes.statusCode).toBe(201);
    usDivId = (divRes.json() as { dividend: { id: string } }).dividend.id;

    // Register watch-only crypto RPC wallet & physical gold metal lot for Owner A
    // -> MUST NEVER enter securities FIFO!
    const walletRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: writeHeaders(ownerA),
      payload: {
        chain: "bitcoin",
        address: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
        label: "Owner Cold BTC",
        visibility: "private",
        acknowledgeProviderDisclosure: true,
        fetchInitialBalance: false,
      },
    });
    expect(walletRes.statusCode).toBe(201);

    const metalRes = await app.inject({
      method: "POST",
      url: "/api/v1/metals/lots",
      headers: writeHeaders(ownerA),
      payload: {
        metalCode: "XAU",
        name: "10g Gold Bar",
        form: "bar",
        units: 1,
        grossWeight: "10",
        grossUnit: "g",
        purityPerMille: "999.9",
        acquiredOn: "2025-03-01",
        cost: { minor: "350000", currency: "PLN" },
        spreadBps: 200,
        visibility: "private",
      },
    });
    expect(metalRes.statusCode).toBe(201);

    // 4. GET /api/v1/tax/pit38 as Owner A (default: treaty undocumented, shared unassigned)
    const pitA = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38?year=2025",
      headers: readHeaders(ownerA),
    });
    expect(pitA.statusCode).toBe(200);
    const bodyA = pitA.json() as Pit38ReportResponseDto;
    expect(bodyA.report.year).toBe(2025);
    expect(bodyA.report.ownerId).toBe(ownerA.userId);
    expect(bodyA.report.complete).toBe(true);
    expect(bodyA.report.draftOnly).toBe(true);
    expect(bodyA.report.filingSupported).toBe(false);
    expect(bodyA.report.proceedsMinor).toBe("300000");
    expect(bodyA.report.costsMinor).toBe("200000");
    expect(bodyA.report.gainMinor).toBe("100000");
    expect(bodyA.report.estimateMinor).toBe("19000");
    expect(bodyA.report.foreign.grossPlnMinor).toBe("10000");
    expect(bodyA.report.foreign.domesticTaxPlnMinor).toBe("1900");
    expect(bodyA.report.foreign.creditedTaxPlnMinor).toBe("0");
    expect(bodyA.report.foreign.taxDuePlnMinor).toBe("1900");
    expect(bodyA.report.totalEstimateMinor).toBe("20900");
    expect(bodyA.report.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining([
        "DRAFT_NOT_FOR_FILING",
        "UNASSIGNED_SHARED_POSITION",
        "UNDOCUMENTED_FOREIGN_TAX_CREDIT",
        "CRYPTO_WALLET_EXCLUDED",
        "PHYSICAL_METALS_EXCLUDED",
      ]),
    );
    expect(JSON.stringify(bodyA)).not.toContain(memberPrivTaxableId);

    // With explicit documentedDividendIds -> treaty credit applied (1500n)
    const pitADoc = await app.inject({
      method: "GET",
      url: `/api/v1/tax/pit38?year=2025&documentedDividendIds=${usDivId}`,
      headers: readHeaders(ownerA),
    });
    expect(pitADoc.statusCode).toBe(200);
    const bodyADoc = pitADoc.json() as Pit38ReportResponseDto;
    expect(bodyADoc.report.foreign.creditedTaxPlnMinor).toBe("1500");
    expect(bodyADoc.report.foreign.taxDuePlnMinor).toBe("400");
    expect(bodyADoc.report.totalEstimateMinor).toBe("19400");

    // With explicit assignedSharedPortfolioIds -> includes shared household gain (50000n -> 150000n total gain, 28500n tax)
    const pitAShared = await app.inject({
      method: "GET",
      url: `/api/v1/tax/pit38?year=2025&assignedSharedPortfolioIds=${sharedTaxableId}`,
      headers: readHeaders(ownerA),
    });
    expect(pitAShared.statusCode).toBe(200);
    const bodyAShared = pitAShared.json() as Pit38ReportResponseDto;
    expect(bodyAShared.report.gainMinor).toBe("150000");
    expect(bodyAShared.report.estimateMinor).toBe("28500");

    // JSON working paper export for Owner A
    const exportJsonRes = await app.inject({
      method: "GET",
      url: `/api/v1/tax/pit38/export?year=2025&format=json&documentedDividendIds=${usDivId}`,
      headers: readHeaders(ownerA),
    });
    expect(exportJsonRes.statusCode).toBe(200);
    const exportJsonBody = exportJsonRes.json() as Pit38WorkingPaperExportResponseDto;
    expect(exportJsonBody.format).toBe("json");
    expect(exportJsonBody.workingPaper.status).toBe("DRAFT_WORKING_PAPER_NOT_FOR_FILING");
    expect(exportJsonBody.workingPaper.totalEstimatedTaxMinor).toBe("19400");

    // 5. GET /api/v1/tax/pit38 as Member B -> isolated to Member B's own 300000n gain (57000n tax)
    const pitB = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38?year=2025",
      headers: readHeaders(memberB),
    });
    expect(pitB.statusCode).toBe(200);
    const bodyB = pitB.json() as Pit38ReportResponseDto;
    expect(bodyB.report.ownerId).toBe(memberB.userId);
    expect(bodyB.report.gainMinor).toBe("300000");
    expect(bodyB.report.estimateMinor).toBe("57000");
    expect(JSON.stringify(bodyB)).not.toContain(ownerPrivTaxableId);
    expect(JSON.stringify(bodyB)).not.toContain(ownerPrivIkeId);

    // 6. Viewer C can read/export their own visible scope report (200), sees 0 private data
    const pitC = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38?year=2025",
      headers: readHeaders(viewerC),
    });
    expect(pitC.statusCode).toBe(200);
    const bodyC = pitC.json() as Pit38ReportResponseDto;
    expect(bodyC.report.gainMinor).toBe("0");
    expect(bodyC.report.estimateMinor).toBe("0");

    const exportCsvRes = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38/export?year=2025&format=csv",
      headers: readHeaders(viewerC),
    });
    expect(exportCsvRes.statusCode).toBe(200);
    const exportCsvBody = exportCsvRes.json() as Pit38WorkingPaperExportResponseDto;
    expect(exportCsvBody.format).toBe("csv");
    expect(exportCsvBody.workingPaper.draftOnly).toBe(true);
    expect(exportCsvBody.workingPaper.filingSupported).toBe(false);
    expect(exportCsvBody.csv).toContain("DRAFT");

    // 7. OpenAPI parity
    const openapi = buildOpenApiDocument();
    expect(openapi.paths["/api/v1/tax/pit38"]?.get).toBeDefined();
    expect(openapi.paths["/api/v1/tax/pit38/export"]?.get).toBeDefined();

    // 8. Skills + MCP read-only tools (get_retirement_limits, simulate_treasury_bonds, estimate_pit38)
    const skillsRes = await app.inject({
      method: "GET",
      url: "/api/v1/assistant/skills",
      headers: readHeaders(ownerA),
    });
    expect(skillsRes.statusCode).toBe(200);
    const skillsJson = skillsRes.json() as { skills: Array<{ name: string }> };
    expect(skillsJson.skills.map((s) => s.name)).toEqual(
      expect.arrayContaining(["pl-ike-ikze-year-end", "pl-mortgage-vs-edo"]),
    );

    // Record a 2025 IKE contribution and an EDO bond position for deterministic AI tool tests
    const contribRes = await app.inject({
      method: "POST",
      url: "/api/v1/retirement/contributions",
      headers: writeHeaders(ownerA),
      payload: {
        year: 2025,
        kind: "ike",
        employmentProfile: "employee",
        party: "self",
        paidMinor: "1000000",
        occurredOn: "2025-11-15",
        visibility: "private",
      },
    });
    expect(contribRes.statusCode).toBe(201);

    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": wsId,
        "content-type": "application/json",
      },
      payload: {
        name: "M3-15 MCP PAT",
        scopes: ["read:finance"],
        expiresInDays: 30,
      },
    });
    expect(patRes.statusCode).toBe(201);
    const patToken = (patRes.json() as { token: string }).token;

    const mcpList = await app.inject({
      method: "POST",
      url: "/api/v1/mcp",
      headers: {
        authorization: `Bearer ${patToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(mcpList.statusCode).toBe(200);
    const mcpToolNames = (
      mcpList.json() as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((t) => t.name);
    expect(mcpToolNames).toEqual(
      expect.arrayContaining([
        "get_retirement_limits",
        "simulate_treasury_bonds",
        "estimate_pit38",
      ]),
    );

    const mcpPitRes = await app.inject({
      method: "POST",
      url: "/api/v1/mcp",
      headers: {
        authorization: `Bearer ${patToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      payload: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "estimate_pit38", arguments: { year: 2025 } },
      },
    });
    expect(mcpPitRes.statusCode).toBe(200);
    const pitToolPayload = JSON.parse(
      (mcpPitRes.json() as { result: { content: Array<{ text: string }> } })
        .result.content[0]!.text,
    ) as { estimateMinor: string; draftOnly: boolean };
    expect(pitToolPayload.estimateMinor).toBe("19000");
    expect(pitToolPayload.draftOnly).toBe(true);

    const mcpRetRes = await app.inject({
      method: "POST",
      url: "/api/v1/mcp",
      headers: {
        authorization: `Bearer ${patToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      payload: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_retirement_limits", arguments: { year: 2025, view: "mine" } },
      },
    });
    expect(mcpRetRes.statusCode).toBe(200);
    const mcpRetPayload = JSON.parse(
      (mcpRetRes.json() as { result: { content: Array<{ text: string }> } })
        .result.content[0]!.text,
    ) as { year: number; persons: Array<{ wrappers: Array<{ kind: string; paidMinor: string }> }> };
    expect(mcpRetPayload.year).toBe(2025);
    expect(
      mcpRetPayload.persons[0]!.wrappers.find((w) => w.kind === "ike")?.paidMinor,
    ).toBe("1000000");

    const mcpBondRes = await app.inject({
      method: "POST",
      url: "/api/v1/mcp",
      headers: {
        authorization: `Bearer ${patToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      payload: {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "simulate_treasury_bonds",
          arguments: {
            series: "OTS0426",
            units: 10,
            boughtOn: "2026-01-10",
            asOf: "2026-03-10",
          },
        },
      },
    });
    expect(mcpBondRes.statusCode).toBe(200);
    const mcpBondPayload = JSON.parse(
      (mcpBondRes.json() as { result: { content: Array<{ text: string }> } })
        .result.content[0]!.text,
    ) as { simulation: { series: string; principalMinor: string } | null };
    expect(mcpBondPayload.simulation?.series).toBe("OTS0426");
    expect(mcpBondPayload.simulation?.principalMinor).toBe("100000");

    const retToolRes = await executeReadonlyAiTool(
      appPool,
      ctxA,
      "get_retirement_limits",
      { year: 2025, view: "mine" },
    );
    expect(retToolRes.year).toBe(2025);
    const ikeWrapper = retToolRes.persons[0]!.wrappers.find((w) => w.kind === "ike");
    expect(ikeWrapper?.paidMinor).toBe("1000000");

    const bondToolRes = await executeReadonlyAiTool(
      appPool,
      ctxA,
      "simulate_treasury_bonds",
      {
        series: "OTS0426",
        units: 10,
        boughtOn: "2026-01-10",
        asOf: "2026-03-10",
      },
    );
    expect(bondToolRes.simulation?.series).toBe("OTS0426");
    expect(BigInt(bondToolRes.simulation!.principalMinor)).toBe(100000n);

    // 9. Assistant skill execution with local_operator mock
    const putAiRes = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: writeHeaders(ownerA),
      payload: {
        providerMode: "local_operator",
        localModelName: "local-test-v1",
        consents: { assistant: true },
      },
    });
    expect(putAiRes.statusCode).toBe(200);

    const hasToolOutput = (req: Record<string, unknown>) =>
      Array.isArray(req.input) &&
      req.input.some(
        (item) =>
          item &&
          typeof item === "object" &&
          (item as { type?: unknown }).type === "function_call_output",
      );

    localAiResponder = (req) =>
      !hasToolOutput(req)
        ? {
            id: "resp_1",
            object: "response",
            status: "completed",
            error: null,
            output: [
              {
                id: "fc_1",
                type: "function_call",
                status: "completed",
                call_id: "call_ike",
                name: "get_retirement_limits",
                arguments: JSON.stringify({ year: 2025, view: "mine" }),
              },
            ],
          }
        : {
            id: "resp_2",
            object: "response",
            status: "completed",
            error: null,
            output: [
              {
                id: "msg_2",
                type: "message",
                status: "completed",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: "Remaining IKE headroom computed deterministically.",
                    annotations: [],
                  },
                ],
              },
            ],
          };

    const assistantResult = await queryAssistant(
      ctxA,
      {
        prompt: "Check my 2025 IKE remaining headroom",
        skillId: "pl-ike-ikze-year-end",
        view: "mine",
      },
      { pool: appPool, localAiOrigin },
    );
    expect(assistantResult.skillId).toBe("pl-ike-ikze-year-end");
    expect(assistantResult.toolCallsUsed).toContain("get_retirement_limits");
    expect(assistantResult.proposalsCreated).toHaveLength(0);

    localAiResponder = (req) =>
      !hasToolOutput(req)
        ? {
            id: "resp_3",
            object: "response",
            status: "completed",
            error: null,
            output: [
              {
                id: "fc_2",
                type: "function_call",
                status: "completed",
                call_id: "call_bonds",
                name: "simulate_treasury_bonds",
                arguments: JSON.stringify({
                  series: "OTS0426",
                  units: 10,
                  boughtOn: "2026-01-10",
                  asOf: "2026-03-10",
                }),
              },
            ],
          }
        : {
            id: "resp_4",
            object: "response",
            status: "completed",
            error: null,
            output: [
              {
                id: "msg_4",
                type: "message",
                status: "completed",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: "Bond vs mortgage comparison computed deterministically.",
                    annotations: [],
                  },
                ],
              },
            ],
          };

    const mortgageSkillResult = await queryAssistant(
      ctxA,
      {
        prompt: "Compare mortgage prepayment vs OTS0426 bonds",
        skillId: "pl-mortgage-vs-edo",
        view: "mine",
      },
      { pool: appPool, localAiOrigin },
    );
    expect(mortgageSkillResult.skillId).toBe("pl-mortgage-vs-edo");
    expect(mortgageSkillResult.toolCallsUsed).toContain("simulate_treasury_bonds");
    expect(mortgageSkillResult.proposalsCreated).toHaveLength(0);

    // 10. Regression: stale lot run (PLN auto-recompute vs non-PLN STALE_LOT_RUN) and standalone non-PLN fee MISSING_TAX_FX
    // 10a. PLN stale lot run -> recording new PLN buy+sell after /lots/recompute auto-recomputes cleanly
    await recordBuySellAndRecompute(memberB, memberPrivTaxableId, "100000", "200000");
    // Wait: recordBuySellAndRecompute runs recompute; verify fresh first (400000n gain -> 76000n tax)
    const pitBFresh = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38?year=2025",
      headers: readHeaders(memberB),
    });
    expect(pitBFresh.statusCode).toBe(200);
    expect((pitBFresh.json() as Pit38ReportResponseDto).report.gainMinor).toBe("400000");

    // Now record a new PLN buy+sell on memberPrivTaxableId WITHOUT calling /lots/recompute
    const stalePlnBuy = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(memberB),
      payload: {
        portfolioId: memberPrivTaxableId,
        instrumentId: pkoId,
        kind: "buy",
        occurredAt: "2025-09-01T10:00:00.000Z",
        taxDay: "2025-09-01",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "100000", currency: "PLN" },
        fee: { minor: "0", currency: "PLN" },
      },
    });
    expect(stalePlnBuy.statusCode).toBe(201);
    const stalePlnSell = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(memberB),
      payload: {
        portfolioId: memberPrivTaxableId,
        instrumentId: pkoId,
        kind: "sell",
        occurredAt: "2025-09-02T10:00:00.000Z",
        taxDay: "2025-09-02",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "150000", currency: "PLN" },
        fee: { minor: "0", currency: "PLN" },
      },
    });
    expect(stalePlnSell.statusCode).toBe(201);

    const pitBAutoRecomputed = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38?year=2025",
      headers: readHeaders(memberB),
    });
    expect(pitBAutoRecomputed.statusCode).toBe(200);
    const autoReport = (pitBAutoRecomputed.json() as Pit38ReportResponseDto).report;
    expect(autoReport.complete).toBe(true);
    expect(autoReport.gainMinor).toBe("450000");
    expect(autoReport.estimateMinor).toBe("85500");

    // 10b. Non-PLN stale lot run -> recording a trade after /lots/recompute marks report incomplete (STALE_LOT_RUN) with null totals
    const memberUsdPfId = await createPf(memberB, {
      name: "Member B USD Portfolio",
      taxWrapper: "taxable",
      assetClass: "equity",
      currency: "USD",
      visibility: "private",
    });
    const usdBuyRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(memberB),
      payload: {
        portfolioId: memberUsdPfId,
        instrumentId: aaplId,
        kind: "buy",
        occurredAt: "2025-02-10T10:00:00.000Z",
        taxDay: "2025-02-10",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "10000", currency: "USD" }, // 400.00 PLN @ 4.0000
        fee: { minor: "0", currency: "USD" },
      },
    });
    expect(usdBuyRes.statusCode).toBe(201);
    const usdSellRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(memberB),
      payload: {
        portfolioId: memberUsdPfId,
        instrumentId: aaplId,
        kind: "sell",
        occurredAt: "2025-08-14T12:00:00.000Z",
        taxDay: "2025-08-14",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "15000", currency: "USD" }, // 600.00 PLN @ 4.0000 -> +200.00 PLN gain
        fee: { minor: "0", currency: "USD" },
      },
    });
    expect(usdSellRes.statusCode).toBe(201);
    const usdRecomputeRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${memberUsdPfId}/lots/recompute`,
      headers: writeHeaders(memberB),
      payload: {},
    });
    expect(usdRecomputeRes.statusCode).toBe(200);

    const pitBUsdFresh = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38?year=2025",
      headers: readHeaders(memberB),
    });
    expect(pitBUsdFresh.statusCode).toBe(200);
    const usdFreshReport = (pitBUsdFresh.json() as Pit38ReportResponseDto).report;
    expect(usdFreshReport.complete).toBe(true);
    expect(usdFreshReport.gainMinor).toBe("470000"); // 450000 + 20000

    // Record another USD buy WITHOUT recomputing lots -> report MUST become incomplete with STALE_LOT_RUN & null totals
    const staleUsdBuy = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(memberB),
      payload: {
        portfolioId: memberUsdPfId,
        instrumentId: aaplId,
        kind: "buy",
        occurredAt: "2025-08-20T10:00:00.000Z",
        taxDay: "2025-08-20",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "10000", currency: "USD" },
        fee: { minor: "0", currency: "USD" },
      },
    });
    expect(staleUsdBuy.statusCode).toBe(201);

    const pitBUsdStale = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38?year=2025",
      headers: readHeaders(memberB),
    });
    expect(pitBUsdStale.statusCode).toBe(200);
    const usdStaleReport = (pitBUsdStale.json() as Pit38ReportResponseDto).report;
    expect(usdStaleReport.complete).toBe(false);
    expect(usdStaleReport.proceedsMinor).toBeNull();
    expect(usdStaleReport.costsMinor).toBeNull();
    expect(usdStaleReport.gainMinor).toBeNull();
    expect(usdStaleReport.estimateMinor).toBeNull();
    expect(usdStaleReport.totalEstimateMinor).toBeNull();
    expect(usdStaleReport.warnings.map((w) => w.code)).toContain("STALE_LOT_RUN");

    // 10c. Standalone non-PLN fee trade on a portfolio with a fresh currentRun -> MISSING_TAX_FX & missingFxItemIds
    const ownerFeePfId = await createPf(ownerA, {
      name: "Owner A Fee FX Portfolio",
      taxWrapper: "taxable",
      assetClass: "equity",
      currency: "PLN",
      visibility: "private",
    });
    const feePfBuy = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerA),
      payload: {
        portfolioId: ownerFeePfId,
        instrumentId: pkoId,
        kind: "buy",
        occurredAt: "2025-02-10T10:00:00.000Z",
        taxDay: "2025-02-10",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "100000", currency: "PLN" },
        fee: { minor: "0", currency: "PLN" },
      },
    });
    expect(feePfBuy.statusCode).toBe(201);
    const feePfSell = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerA),
      payload: {
        portfolioId: ownerFeePfId,
        instrumentId: pkoId,
        kind: "sell",
        occurredAt: "2025-08-14T10:00:00.000Z",
        taxDay: "2025-08-14",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "120000", currency: "PLN" },
        fee: { minor: "0", currency: "PLN" },
      },
    });
    expect(feePfSell.statusCode).toBe(201);
    const standaloneUsdFeeRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerA),
      payload: {
        portfolioId: ownerFeePfId,
        kind: "fee",
        occurredAt: "2025-09-15T10:00:00.000Z",
        taxDay: "2025-09-15",
        fee: { minor: "500", currency: "USD" }, // 2025-09-15 has no NBP quote in testNbpProvider
      },
    });
    expect(standaloneUsdFeeRes.statusCode).toBe(201);
    const standaloneUsdFeeId = (
      standaloneUsdFeeRes.json() as { trade: { id: string } }
    ).trade.id;

    const feePfRecompute = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${ownerFeePfId}/lots/recompute`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(feePfRecompute.statusCode).toBe(200);

    const pitAFeeMissingFx = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38?year=2025",
      headers: readHeaders(ownerA),
    });
    expect(pitAFeeMissingFx.statusCode).toBe(200);
    const feeMissingReport = (pitAFeeMissingFx.json() as Pit38ReportResponseDto)
      .report;
    expect(feeMissingReport.complete).toBe(false);
    expect(feeMissingReport.estimateMinor).toBeNull();
    expect(feeMissingReport.warnings.map((w) => w.code)).toContain(
      "MISSING_TAX_FX",
    );
    expect(feeMissingReport.missingFxItemIds).toContain(standaloneUsdFeeId);
  });
});
