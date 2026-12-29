import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { enabled, setEnabledModules } from "../../packages/core/src/modules.js";
import type { PriceProvider } from "../../packages/core/src/ports.js";
import type { MoneyTx } from "../../packages/core/src/money.js";
import type { Trade } from "../../packages/core/src/wealth/trades.js";
import { voidTrade } from "../../packages/core/src/wealth/trades.js";
import {
  fifo,
  getPortfolioLotMatches,
  listPortfolioLotRuns,
} from "../../packages/core/src/wealth/fifo.js";
import {
  NBP_TABLE_A_SOURCE,
  NbpTableAProvider,
} from "../../packages/country-packs/pl/fx.js";
import {
  detectTaxFxCorrections,
  PL_TAX_FX_CALC_VERSION,
  priceForTax,
  priceTradesForTax,
  summarizeTaxBook,
  type TaxMarketGapInput,
} from "../../packages/country-packs/pl/taxFx.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  EcbExrProvider,
  fix,
} from "../../packages/providers/src/fx.js";
import tableAFixture from "../fixtures/pl/table-a.json";
import { createTestDatabase, type TestDatabase } from "../pg.js";

const OFFICIAL_NBP_TABLES_JSON = JSON.stringify(tableAFixture.tables);

function createOfficialTableAMockProvider(options?: {
  readonly onRequest?: (url: string) => void;
  readonly overrideJson?: () => string;
}): NbpTableAProvider {
  return new NbpTableAProvider({
    httpGet: async (url) => {
      options?.onRequest?.(url);
      return {
        status: 200,
        text: options?.overrideJson ? options.overrideJson() : OFFICIAL_NBP_TABLES_JSON,
      };
    },
  });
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
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

describe("M3-04 · Polish tax FX D-1 freezing, art. 11a leg dates, pending gap blocking, and provider correction revisions", () => {
  it("freeze_previous_table: resolves 2025-01-07 USD 100.00 strictly to 2025-01-03 (41512n), passes PLN 1:1, and separates art. 11a leg dates", async () => {
    const portfolioId = "11111111-1111-4111-8111-111111111111";
    const instrumentId = "22222222-2222-4222-8222-222222222222";
    const nbpProvider = createOfficialTableAMockProvider();

    const trade20250107: Trade = {
      id: "00000001-0000-4000-8000-000000000001",
      portfolioId,
      instrument: instrumentId,
      kind: "buy",
      occurredAt: "2025-01-07T14:30:00.000Z",
      taxDay: "2025-01-07",
      quantity: { atoms: 1n, scale: 0 },
      gross: { minor: 10000n, currency: "USD" },
      fee: { minor: 1500n, currency: "PLN" },
    };

    const pricedStandalone = await priceForTax(trade20250107, { nbpProvider });
    const fixDay = pricedStandalone.grossFxEffectiveDay;
    const grossPln = pricedStandalone.grossPln;

    // Exact assertion required by M3-04 brief (2025-01-04/05 weekend + 2025-01-06 Epiphany holiday -> 2025-01-03 @ 4.1512, NEVER 2025-01-07 @ 4.0770)
    expect([fixDay, grossPln]).toEqual(["2025-01-03", 41512n]);
    expect(pricedStandalone.grossFxTableNumber).toBe("002/A/NBP/2025");
    expect(pricedStandalone.grossFxRate).toEqual({ n: 5189n, d: 1250n });
    expect(pricedStandalone.fxPending).toBe(false);
    expect(pricedStandalone.pendingReasons).toEqual([]);
    expect(pricedStandalone.calcVersion).toBe(PL_TAX_FX_CALC_VERSION);

    // PLN fee passed through 1:1 with no FX table or effectiveDay
    expect(pricedStandalone.feePln).toBe(1500n);
    expect(pricedStandalone.feeFxTableNumber).toBeNull();
    expect(pricedStandalone.feeFxEffectiveDay).toBeNull();
    expect(pricedStandalone.feeFxRate).toEqual({ n: 1n, d: 1n });
    expect(pricedStandalone.legs.gross.role).toBe("cost");
    expect(pricedStandalone.legs.fee.status).toBe("pln_passthrough");

    // Also works identically when wired through M1-10 fix(day, from, to, "tax")
    const pricedViaM1Fix = await priceForTax(trade20250107, {
      fix: (day, from, to, mode, opts) =>
        fix(day, from, to, mode, {
          ...opts,
          nbpProvider,
          ecbProvider: new EcbExrProvider({
            httpGet: async () => {
              throw new Error("ECB must never be consulted for Polish tax FX");
            },
          }),
        }),
    });
    expect([pricedViaM1Fix.grossFxEffectiveDay, pricedViaM1Fix.grossPln]).toEqual([
      "2025-01-03",
      41512n,
    ]);
    expect(pricedViaM1Fix.grossFxTableNumber).toBe("002/A/NBP/2025");

    // Cross-year holiday boundary: 2025-01-02 (day after 2025-01-01 New Year) -> 2024-12-31 (252/A/NBP/2024, USD = 4.1012)
    const crossYearTrade: Trade = {
      id: "00000002-0000-4000-8000-000000000002",
      portfolioId,
      instrument: instrumentId,
      kind: "buy",
      occurredAt: "2025-01-02T10:00:00.000Z",
      taxDay: "2025-01-02",
      quantity: { atoms: 1n, scale: 0 },
      gross: { minor: 10000n, currency: "USD" },
      fee: null,
    };
    const crossYearPriced = await priceForTax(crossYearTrade, { nbpProvider });
    expect(crossYearPriced.grossFxEffectiveDay).toBe("2024-12-31");
    expect(crossYearPriced.grossFxTableNumber).toBe("252/A/NBP/2024");
    expect(crossYearPriced.grossPln).toBe(41012n);

    // Pure PLN trade NEVER hits NBP HTTP at all
    let httpCalls = 0;
    const forbiddenNbp = createOfficialTableAMockProvider({
      onRequest: () => {
        httpCalls += 1;
      },
    });
    const plnOnlyTrade: Trade = {
      id: "00000003-0000-4000-8000-000000000003",
      portfolioId,
      instrument: instrumentId,
      kind: "sell",
      occurredAt: "2025-01-07T12:00:00.000Z",
      taxDay: "2025-01-07",
      quantity: { atoms: 1n, scale: 0 },
      gross: { minor: 50000n, currency: "PLN" },
      fee: { minor: 500n, currency: "PLN" },
    };
    const plnPriced = await priceForTax(plnOnlyTrade, { nbpProvider: forbiddenNbp });
    expect(httpCalls).toBe(0);
    expect(plnPriced.grossPln).toBe(50000n);
    expect(plnPriced.feePln).toBe(500n);
    expect(plnPriced.grossFxTableNumber).toBeNull();
    expect(plnPriced.grossFxEffectiveDay).toBeNull();
    expect(plnPriced.grossFxRate).toEqual({ n: 1n, d: 1n });
    expect(plnPriced.feeFxTableNumber).toBeNull();
    expect(plnPriced.feeFxEffectiveDay).toBeNull();
    expect(plnPriced.feeFxRate).toEqual({ n: 1n, d: 1n });
    expect(plnPriced.fxPending).toBe(false);

    // Art. 11a separated leg dates: revenue/dividend (taxDay 2025-01-07), fee (feeTaxDay 2025-01-08), withholding tax (withholdingTaxDay 2025-01-10)
    const separatedLegsPriced = await priceForTax(
      {
        id: "00000004-0000-4000-8000-000000000004",
        portfolioId,
        instrument: instrumentId,
        kind: "dividend",
        occurredAt: "2025-01-07T16:00:00.000Z",
        taxDay: "2025-01-07",
        feeTaxDay: "2025-01-08",
        withholdingTaxDay: "2025-01-10",
        gross: { minor: 10000n, currency: "USD" }, // 2025-01-03 @ 4.1512 -> 41512n
        fee: { minor: 1000n, currency: "EUR" }, // 2025-01-07 @ 4.2515 -> 4252n (4251.5 -> half away from zero = 4252n)
        withholdingTax: { minor: 1500n, currency: "USD" }, // 2025-01-09 @ 4.1523 -> 6228n (6228.45 -> 6228n)
      },
      { nbpProvider },
    );
    expect(separatedLegsPriced.grossFxEffectiveDay).toBe("2025-01-03");
    expect(separatedLegsPriced.grossFxTableNumber).toBe("002/A/NBP/2025");
    expect(separatedLegsPriced.grossPln).toBe(41512n);
    expect(separatedLegsPriced.feeTaxDay).toBe("2025-01-08");
    expect(separatedLegsPriced.feeFxEffectiveDay).toBe("2025-01-07");
    expect(separatedLegsPriced.feeFxTableNumber).toBe("003/A/NBP/2025");
    expect(separatedLegsPriced.feePln).toBe(4252n);
    expect(separatedLegsPriced.withholdingTaxDay).toBe("2025-01-10");
    expect(separatedLegsPriced.withholdingFxEffectiveDay).toBe("2025-01-09");
    expect(separatedLegsPriced.withholdingFxTableNumber).toBe("005/A/NBP/2025");
    expect(separatedLegsPriced.withholdingTaxPln).toBe(6228n);
    expect(separatedLegsPriced.legs.gross.role).toBe("revenue");
    expect(separatedLegsPriced.legs.fee.role).toBe("commission");
    expect(separatedLegsPriced.legs.withholdingTax.role).toBe("withholding_tax");

    // Cross-scale JPY (scale 0) -> PLN (scale 2): 10000 JPY on 2025-01-07 -> 2025-01-03 mid 0.026398 -> 26398n (263.98 PLN)
    const jpyTrade = await priceForTax(
      {
        id: "00000005-0000-4000-8000-000000000005",
        portfolioId,
        instrument: instrumentId,
        kind: "buy",
        occurredAt: "2025-01-07T11:00:00.000Z",
        taxDay: "2025-01-07",
        quantity: { atoms: 10n, scale: 0 },
        gross: { minor: 10000n, currency: "JPY" },
        fee: { minor: 0n, currency: "JPY" },
      },
      { nbpProvider },
    );
    expect(jpyTrade.grossFxEffectiveDay).toBe("2025-01-03");
    expect(jpyTrade.grossPln).toBe(26398n);
    expect(jpyTrade.feePln).toBe(0n);
    expect(jpyTrade.fxPending).toBe(false);
  });

  it("marks trades fxPending on provider outage, same-day-only table, or ECB fallback, records market gaps, and blocks final tax summary", async () => {
    const portfolioId = "11111111-1111-4111-8111-111111111111";
    const instrumentId = "22222222-2222-4222-8222-222222222222";
    const recordedGaps: TaxMarketGapInput[] = [];

    // 1. Outage (503) instead of confirmed 404 empty table -> MUST NOT guess older rate -> fxPending: true
    const outageProvider = new NbpTableAProvider({
      httpGet: async () => ({ status: 503, text: "Service Unavailable" }),
    });
    const buyTrade: Trade = {
      id: "10000001-0000-4000-8000-000000000001",
      portfolioId,
      instrument: instrumentId,
      kind: "buy",
      occurredAt: "2025-01-07T10:00:00.000Z",
      taxDay: "2025-01-07",
      quantity: { atoms: 1n, scale: 0 },
      gross: { minor: 10000n, currency: "USD" },
      fee: { minor: 500n, currency: "PLN" },
    };

    const pendingOutage = await priceForTax(buyTrade, {
      nbpProvider: outageProvider,
      gapRecorder: async (gap) => {
        recordedGaps.push(gap);
      },
    });
    expect(pendingOutage.fxPending).toBe(true);
    expect(pendingOutage.grossPln).toBe(0n);
    expect(pendingOutage.feePln).toBe(500n);
    expect(pendingOutage.grossFxRate).toBeNull();
    expect(pendingOutage.grossFxEffectiveDay).toBeNull();
    expect(pendingOutage.pendingReasons).toHaveLength(1);
    expect(pendingOutage.pendingReasons[0]!.code).toBe("PROVIDER_ERROR");
    expect(recordedGaps).toHaveLength(1);
    expect(recordedGaps[0]).toMatchObject({
      source: "nbp:a",
      fromCurrency: "USD",
      toCurrency: "PLN",
      requestedDay: "2025-01-07",
      mode: "tax",
    });

    // 2. Same-day table ONLY (effectiveDate === taxDay) must NEVER be accepted
    const sameDayOnlyProvider = new NbpTableAProvider({
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify([
          {
            table: "A",
            no: "003/A/NBP/2025",
            effectiveDate: "2025-01-07",
            rates: [{ currency: "dolar amerykański", code: "USD", mid: 4.077 }],
          },
        ]),
      }),
    });
    const pendingSameDay = await priceForTax(buyTrade, {
      nbpProvider: sameDayOnlyProvider,
    });
    expect(pendingSameDay.fxPending).toBe(true);
    expect(pendingSameDay.grossPln).toBe(0n);
    expect(pendingSameDay.pendingReasons[0]!.code).toBe("MISSING_FIX");

    // 3. Buggy custom provider returning ECB quote -> rejected for Polish tax -> fxPending: true
    const rogueEcbProvider: PriceProvider = {
      spot: async () => {
        throw new Error("unused");
      },
      history: async () => [
        {
          instrument: "USD/PLN",
          currency: "PLN",
          value: { n: 420n, d: 100n },
          at: "2025-01-03T12:00:00.000Z",
          source: "ecb:exr",
          basis: "fixing",
        },
      ],
    };
    const pendingEcbRejected = await priceForTax(buyTrade, {
      nbpProvider: rogueEcbProvider,
    });
    expect(pendingEcbRejected.fxPending).toBe(true);
    expect(pendingEcbRejected.grossPln).toBe(0n);
    expect(pendingEcbRejected.pendingReasons[0]!.code).toBe("INVALID_PROVIDER_RESPONSE");

    // 4. Multi-chunk (>93-day) range outage on chunk 2 throws rather than returning incomplete chunk 1
    let chunkCall = 0;
    const partialChunkProvider = new NbpTableAProvider({
      httpGet: async () => {
        chunkCall += 1;
        if (chunkCall === 1) {
          return {
            status: 200,
            text: JSON.stringify([tableAFixture.tables[0]]),
          };
        }
        return { status: 502, text: "Bad Gateway on chunk 2" };
      },
    });
    await expect(
      partialChunkProvider.history("USD", "PLN", "2024-09-01", "2025-01-06"),
    ).rejects.toMatchObject({ code: "NBP_HTTP_ERROR" });

    // And when fix() throws due to incomplete Table A range or outage even with a stale cached day in DB,
    // priceForTax NEVER falls back to stale cache -> fxPending: true
    const incompleteRangePriced = await priceForTax(buyTrade, {
      fix: async () => {
        throw new Error("Incomplete Table A range: chunk 2 failed with HTTP 503");
      },
    });
    expect(incompleteRangePriced.fxPending).toBe(true);
    expect(incompleteRangePriced.pendingReasons[0]!.code).toBe("PROVIDER_ERROR");

    // Split with foreign-currency cashInLieu (distinct taxDay & feeTaxDay) + standalone pending foreign fee
    const splitWithForeignCil = await priceForTax(
      {
        id: "10000099-0000-4000-8000-000000000099",
        portfolioId,
        instrument: instrumentId,
        kind: "split",
        occurredAt: "2025-01-09T09:00:00.000Z",
        taxDay: "2025-01-09",
        splitRatio: { n: 1n, d: 2n },
        cashInLieu: {
          proceeds: { minor: 2500n, currency: "USD" }, // 2025-01-08 @ 4.1335 -> 10334n
          fee: { minor: 100n, currency: "EUR" }, // 2025-01-09 -> 2025-01-08 @ 4.2656 -> 427n
          taxDay: "2025-01-09",
          feeTaxDay: "2025-01-09",
        },
      },
      { nbpProvider: createOfficialTableAMockProvider() },
    );
    expect(splitWithForeignCil.fxPending).toBe(false);
    expect(splitWithForeignCil.cashInLieu).toMatchObject({
      proceedsPln: 10334n,
      feePln: 427n,
      grossFxEffectiveDay: "2025-01-08",
      grossFxTableNumber: "004/A/NBP/2025",
      feeFxEffectiveDay: "2025-01-08",
      feeFxTableNumber: "004/A/NBP/2025",
      fxPending: false,
    });

    const pendingFeeTrade = await priceForTax(
      {
        id: "10000098-0000-4000-8000-000000000098",
        portfolioId,
        instrument: null,
        kind: "fee",
        occurredAt: "2025-01-07T09:00:00.000Z",
        taxDay: "2025-01-07",
        fee: { minor: 500n, currency: "USD" },
      },
      { nbpProvider: outageProvider },
    );
    expect(pendingFeeTrade.fxPending).toBe(true);
    const pendingFeeBook = fifo([pendingFeeTrade]);
    expect(pendingFeeBook.totals.fxPendingCount).toBe(1);
    expect(summarizeTaxBook(pendingFeeBook).finalTaxBlocked).toBe(true);

    // 5. FIFO + tax summary blocks final tax totals whenever any trade is fxPending
    const sellTrade: Trade = {
      id: "10000002-0000-4000-8000-000000000002",
      portfolioId,
      instrument: instrumentId,
      kind: "sell",
      occurredAt: "2025-01-10T10:00:00.000Z",
      taxDay: "2025-01-10",
      quantity: { atoms: 1n, scale: 0 },
      gross: { minor: 12000n, currency: "USD" },
      fee: { minor: 200n, currency: "PLN" },
    };
    const batchPending = await priceTradesForTax([buyTrade, sellTrade], {
      nbpProvider: outageProvider,
    });
    expect(batchPending.fxPendingCount).toBe(2);
    expect(batchPending.finalTaxBlocked).toBe(true);
    expect(batchPending.taxSummaryStatus).toBe("pending_fx");

    const pendingBook = fifo(batchPending.trades);
    expect(pendingBook.totals.fxPendingCount).toBe(2);
    const blockedSummary = summarizeTaxBook(pendingBook, { taxWrapper: "taxable" });
    expect(blockedSummary).toEqual({
      finalTaxBlocked: true,
      taxSummaryStatus: "pending_fx",
      fxPendingCount: 2,
      openCostBasisPln: null,
      realizedGrossProceedsPln: null,
      realizedSellFeesPln: null,
      realizedNetProceedsPln: null,
      realizedCostBasisPln: null,
      realizedGainPln: null,
      estimatedPitTaxPln: null,
    });

    // 6. Provider correction detection diff
    const goodBatch = await priceTradesForTax([buyTrade, sellTrade], {
      nbpProvider: createOfficialTableAMockProvider(),
    });
    const correctedTables = structuredClone(tableAFixture.tables);
    const jan03 = correctedTables.find((t) => t.effectiveDate === "2025-01-03")!;
    jan03.no = "002/A/NBP/2025-KOR";
    jan03.rates.find((r) => r.code === "USD")!.mid = 4.16;
    const correctedBatch = await priceTradesForTax([buyTrade, sellTrade], {
      nbpProvider: createOfficialTableAMockProvider({
        overrideJson: () => JSON.stringify(correctedTables),
      }),
    });
    const diffs = detectTaxFxCorrections(
      [
        {
          tradeId: buyTrade.id!,
          leg: "gross",
          tableNumber: goodBatch.trades[0]!.grossFxTableNumber,
          effectiveDay: goodBatch.trades[0]!.grossFxEffectiveDay,
          rate: goodBatch.trades[0]!.grossFxRate,
          fxPending: false,
          calcVersion: goodBatch.calcVersion,
          recalcGeneration: 1,
        },
      ],
      correctedBatch.trades,
    );
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({
      tradeId: buyTrade.id,
      leg: "gross",
      previousTableNumber: "002/A/NBP/2025",
      nextTableNumber: "002/A/NBP/2025-KOR",
      previousRate: { n: 5189n, d: 1250n },
      nextRate: { n: 104n, d: 25n },
    });
  });

  describe("PostgreSQL + Fastify API integration: external HTTP outside lock, market_gaps, blocked tax totals, and confirmed FX revisioning", () => {
    let db: TestDatabase;
    let adminPool: ReturnType<TestDatabase["createPool"]>;
    let appPool: ReturnType<TestDatabase["createPool"]>;
    let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
    let authPool: ReturnType<TestDatabase["createPool"]>;
    let auditPool: ReturnType<TestDatabase["createPool"]>;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let testKeyring: ReturnType<typeof createKeyring>;
    const origin = "http://localhost:3304";

    let providerMode: "outage" | "official" | "corrected" = "outage";
    let httpCallCount = 0;
    let openTxDuringHttpCalls = 0;
    const dynamicNbpProvider = new NbpTableAProvider({
      httpGet: async () => {
        httpCallCount += 1;
        const activeTxCheck = await adminPool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt
           FROM pg_catalog.pg_stat_activity
           WHERE application_name = 'tresorium_m304_app'
             AND state = 'idle in transaction'`,
        );
        openTxDuringHttpCalls += Number(activeTxCheck.rows[0]?.cnt ?? "0");

        if (providerMode === "outage") {
          return { status: 503, text: "NBP outage" };
        }
        if (providerMode === "corrected") {
          const cloned = structuredClone(tableAFixture.tables);
          const jan03 = cloned.find((t) => t.effectiveDate === "2025-01-03")!;
          jan03.no = "002/A/NBP/2025-KOR";
          jan03.rates.find((r) => r.code === "USD")!.mid = 4.16;
          return { status: 200, text: JSON.stringify(cloned) };
        }
        return { status: 200, text: OFFICIAL_NBP_TABLES_JSON };
      },
    });

    beforeAll(async () => {
      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      adminPool = db.createPool(db.connectionString);
      appPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_app"]),
        { application_name: "tresorium_m304_app" },
      );
      bootstrapPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
      );
      authPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_auth"]));
      auditPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_audit"]),
      );

      testKeyring = createKeyring({
        activeVersion: 1,
        keys: { 1: crypto.randomBytes(32) },
        authKey: crypto.randomBytes(32),
      });

      app = await buildServer({
        logger: false,
        staticDir: false,
        pool: appPool,
        verifyMigrations: false,
        rateLimit: false,
        fxOptions: {
          nbpProvider: dynamicNbpProvider,
        },
        authOptions: {
          baseURL: origin,
          trustedOrigins: [origin],
          rpID: "localhost",
          rpName: "Tresorium",
          authPool,
          bootstrapDb: bootstrapPool,
          auditDb: auditPool,
          keyring: testKeyring,
          freshAgeSeconds: 300,
          rateLimitEnabled: false,
        },
      });
    }, 60_000);

    afterAll(async () => {
      await app?.close().catch(() => undefined);
      await db?.cleanup();
    }, 60_000);

    async function signUpWorkspace(name: string) {
      const email = `m3-04-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `TaxFxPass!-${crypto.randomBytes(6).toString("hex")}`;

      const signUpRes = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin, "content-type": "application/json" },
        payload: { name, email, password },
      });
      expect(signUpRes.statusCode).toBe(200);
      const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
      const userId = (signUpRes.json() as { user: { id: string } }).user.id;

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
      const workspaceId = prefsRes.json().workspaceId as string;

      return {
        userId,
        workspaceId,
        cookie: toCookieHeader(jar),
        csrfToken,
      };
    }

    it("gates lot endpoints, blocks final tax totals during FX outage, and creates immutable generation on confirmed provider correction", async () => {
      const owner = await signUpWorkspace("Owner Tax FX");
      const foreign = await signUpWorkspace("Foreign Tax FX");

      for (const actor of [owner, foreign]) {
        const modRes = await app.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: {
            origin,
            cookie: actor.cookie,
            "x-csrf-token": actor.csrfToken,
            "x-workspace-id": actor.workspaceId,
            "idempotency-key": `m304-enable-${actor.userId}`,
            "content-type": "application/json",
          },
          payload: { enabledModules: ["investments_net_worth", "budgets"] },
        });
        expect(modRes.statusCode).toBe(200);
      }

      // Create portfolio + instrument + buy (2025-01-07 USD 100.00) + sell (2025-01-10 USD 120.00)
      const portRes = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m304-port-1",
          "content-type": "application/json",
        },
        payload: {
          name: "IBKR US Equities",
          taxWrapper: "taxable",
          assetClass: "equity",
          currency: "USD",
          brokerName: "Interactive Brokers",
          visibility: "shared",
        },
      });
      expect(portRes.statusCode).toBe(201);
      const portfolioId = portRes.json().portfolio.id as string;

      const instRes = await app.inject({
        method: "POST",
        url: "/api/v1/instruments",
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m304-inst-1",
          "content-type": "application/json",
        },
        payload: {
          isin: "US0378331005",
          mic: "XNAS",
          symbol: "AAPL",
          name: "Apple Inc.",
          kind: "equity",
          currency: "USD",
          scale: 8,
        },
      });
      expect(instRes.statusCode).toBe(201);
      const instrumentId = instRes.json().instrument.id as string;

      const buyRes = await app.inject({
        method: "POST",
        url: "/api/v1/trades",
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m304-buy-1",
          "content-type": "application/json",
        },
        payload: {
          portfolioId,
          instrumentId,
          kind: "buy",
          occurredAt: "2025-01-07T15:00:00.000Z",
          taxDay: "2025-01-07",
          quantity: { atoms: "100000000", scale: 8 },
          gross: { minor: "10000", currency: "USD" },
          fee: { minor: "1000", currency: "PLN" },
        },
      });
      expect(buyRes.statusCode).toBe(201);
      const buyTradeId = buyRes.json().trade.id as string;

      const sellRes = await app.inject({
        method: "POST",
        url: "/api/v1/trades",
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m304-sell-1",
          "content-type": "application/json",
        },
        payload: {
          portfolioId,
          instrumentId,
          kind: "sell",
          occurredAt: "2025-01-10T15:00:00.000Z",
          taxDay: "2025-01-10",
          quantity: { atoms: "100000000", scale: 8 },
          gross: { minor: "12000", currency: "USD" },
          fee: { minor: "500", currency: "PLN" },
        },
      });
      expect(sellRes.statusCode).toBe(201);
      const sellTradeId = sellRes.json().trade.id as string;

      // Foreign workspace -> 404
      const foreignGet = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${portfolioId}/lots`,
        headers: {
          cookie: foreign.cookie,
          "x-workspace-id": foreign.workspaceId,
        },
      });
      expect(foreignGet.statusCode).toBe(404);

      // Viewer role session -> GET allowed (200), POST recompute -> 403 FORBIDDEN (0 FX HTTP calls!)
      const viewer = await signUpWorkspace("Viewer Tax FX");
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, 'viewer', 'active')`,
        [owner.workspaceId, viewer.userId],
      );
      const httpBeforeViewer = httpCallCount;
      const viewerGetLots = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${portfolioId}/lots`,
        headers: {
          cookie: viewer.cookie,
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(viewerGetLots.statusCode).toBe(200);
      expect(viewerGetLots.json().finalTaxBlocked).toBe(true);
      expect(viewerGetLots.json().taxSummaryStatus).toBe("not_computed");
      expect(viewerGetLots.json().summary.realizedGainPln).toBeNull();

      const viewerGetRuns = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${portfolioId}/lot-runs`,
        headers: {
          cookie: viewer.cookie,
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(viewerGetRuns.statusCode).toBe(200);
      expect(viewerGetRuns.json().runs).toEqual([]);

      const viewerRecompute = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/lots/recompute`,
        headers: {
          origin,
          cookie: viewer.cookie,
          "x-csrf-token": viewer.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m304-viewer-denied",
          "content-type": "application/json",
        },
        payload: {},
      });
      expect(viewerRecompute.statusCode).toBe(403);
      expect(httpCallCount).toBe(httpBeforeViewer);

      // Module gate: disable investments_net_worth -> 403 MODULE_DISABLED
      await withScope(
        { workspace_id: owner.workspaceId, user_id: owner.userId, role: "owner" },
        async (tx) => {
          const cur = await enabled(tx, "investments_net_worth");
          expect(cur).toBe(true);
          await setEnabledModules(tx, ["budgets"]);
        },
        { pool: appPool },
      );
      const disabledLots = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${portfolioId}/lots`,
        headers: {
          cookie: owner.cookie,
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(disabledLots.statusCode).toBe(403);
      expect(disabledLots.json().code).toBe("MODULE_DISABLED");

      await withScope(
        { workspace_id: owner.workspaceId, user_id: owner.userId, role: "owner" },
        async (tx) => {
          await setEnabledModules(tx, ["investments_net_worth", "budgets"]);
        },
        { pool: appPool },
      );

      // 1. Outage recompute -> Gen 1 saved with fxPendingCount=2, market_gaps populated, finalTaxBlocked=true
      providerMode = "outage";
      const gen1Res = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/lots/recompute`,
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m304-recompute-1",
          "content-type": "application/json",
        },
        payload: {},
      });
      expect(gen1Res.statusCode).toBe(200);
      const gen1Body = gen1Res.json();
      expect(gen1Body.generation).toBe(1);
      expect(gen1Body.finalTaxBlocked).toBe(true);
      expect(gen1Body.taxSummaryStatus).toBe("pending_fx");
      expect(gen1Body.pendingFxCount).toBe(2);
      expect(gen1Body.pendingFxTradeIds.sort()).toEqual([buyTradeId, sellTradeId].sort());
      expect(gen1Body.summary.realizedGainPln).toBeNull();
      expect(gen1Body.summary.estimatedPitTaxPln).toBeNull();

      const gapsRes = await appPool.query<{ requested_day: string; status: string }>(
        `SELECT requested_day::text AS requested_day, status
         FROM public.market_gaps
         WHERE source = 'nbp:a' AND from_currency = 'USD' AND to_currency = 'PLN' AND mode = 'tax'
         ORDER BY requested_day ASC`,
      );
      expect(gapsRes.rows.map((r) => r.requested_day)).toEqual([
        "2025-01-07",
        "2025-01-10",
      ]);

      // GET /lots also enforces blocked final tax totals
      const getGen1Lots = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${portfolioId}/lots`,
        headers: {
          cookie: owner.cookie,
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(getGen1Lots.statusCode).toBe(200);
      expect(getGen1Lots.json().finalTaxBlocked).toBe(true);
      expect(getGen1Lots.json().summary.realizedGainPln).toBeNull();
      expect(getGen1Lots.json().summary.estimatedPitTaxPln).toBeNull();

      // 2. Provider recovers -> Gen 2 succeeds without confirmation conflict (since Gen 1 was pending)
      providerMode = "official";
      const gen2Res = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/lots/recompute`,
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m304-recompute-2",
          "content-type": "application/json",
        },
        payload: {},
      });
      expect(gen2Res.statusCode).toBe(200);
      const gen2Body = gen2Res.json();
      expect(gen2Body.generation).toBe(2);
      expect(gen2Body.finalTaxBlocked).toBe(false);
      expect(gen2Body.taxSummaryStatus).toBe("ready");
      expect(gen2Body.pendingFxCount).toBe(0);
      // Buy: 100.00 USD @ 4.1512 (2025-01-03) = 41512n + fee 1000n PLN = 42512n costBasisPln
      expect(gen2Body.lots[0].buyGrossPln).toBe("41512");
      expect(gen2Body.lots[0].buyFeePln).toBe("1000");
      expect(gen2Body.lots[0].costBasisPln).toBe("42512");
      expect(gen2Body.lots[0].grossFxEffectiveDay).toBe("2025-01-03");
      expect(gen2Body.lots[0].grossFxTableNumber).toBe("002/A/NBP/2025");
      expect(gen2Body.lots[0].grossFxRate).toEqual({ n: "5189", d: "1250" });
      expect(gen2Body.lots[0].originalGross).toEqual({ minor: "10000", currency: "USD" });
      expect(gen2Body.lots[0].originalFee).toEqual({ minor: "1000", currency: "PLN" });
      // Sell: 120.00 USD @ 4.1523 (2025-01-09, 005/A/NBP/2025) = 49828n (49827.6 -> 49828n) - fee 500n = 49328n net -> gain 49328 - 42512 = 6816n
      expect(gen2Body.matches[0].grossProceedsPln).toBe("49828");
      expect(gen2Body.matches[0].grossFxEffectiveDay).toBe("2025-01-09");
      expect(gen2Body.matches[0].grossFxTableNumber).toBe("005/A/NBP/2025");
      expect(gen2Body.matches[0].realizedGainPln).toBe("6816");
      expect(gen2Body.summary.realizedGainPln).toBe("6816");
      expect(gen2Body.summary.estimatedPitTaxPln).toBe("1295"); // round(6816 * 19 / 100) = round(1295.04) = 1295n

      // 3. Provider issues rate correction -> unconfirmed recompute MUST return 409 FX_CORRECTION_CONFIRMATION_REQUIRED without mutating Gen 2
      providerMode = "corrected";
      const conflictRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/lots/recompute`,
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m304-recompute-3-conflict",
          "content-type": "application/json",
        },
        payload: {},
      });
      expect(conflictRes.statusCode).toBe(409);
      expect(conflictRes.json().code).toBe("FX_CORRECTION_CONFIRMATION_REQUIRED");
      expect(conflictRes.json().details.corrections).toHaveLength(1);
      expect(conflictRes.json().details.corrections[0]).toMatchObject({
        tradeId: buyTradeId,
        leg: "gross",
        previousTableNumber: "002/A/NBP/2025",
        nextTableNumber: "002/A/NBP/2025-KOR",
      });

      // Gen 2 remains untouched
      const afterConflictLots = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${portfolioId}/lots`,
        headers: {
          cookie: owner.cookie,
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(afterConflictLots.statusCode).toBe(200);
      expect(afterConflictLots.json().generation).toBe(2);
      expect(afterConflictLots.json().lots[0].buyGrossPln).toBe("41512");

      // 4. Confirm provider correction -> creates Gen 3 while retaining Gen 2 intact in immutable history!
      const gen3Res = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/lots/recompute`,
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m304-recompute-3-confirm",
          "content-type": "application/json",
        },
        payload: { confirmProviderCorrection: true },
      });
      expect(gen3Res.statusCode).toBe(200);
      const gen3Body = gen3Res.json();
      expect(gen3Body.generation).toBe(3);
      expect(gen3Body.run.reason).toBe("fx_revision");
      expect(gen3Body.appliedCorrectionCount).toBe(1);
      expect(gen3Body.lots[0].buyGrossPln).toBe("41600");
      expect(gen3Body.lots[0].grossFxTableNumber).toBe("002/A/NBP/2025-KOR");

      // Verify immutable generation history via GET /lot-runs & DB
      const runsRes = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${portfolioId}/lot-runs?includeEntries=true`,
        headers: {
          cookie: owner.cookie,
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(runsRes.statusCode).toBe(200);
      const runsBody = runsRes.json();
      expect(runsBody.currentGeneration).toBe(3);
      expect(runsBody.runs.map((r: { generation: number; isCurrent: boolean }) => ({
        generation: r.generation,
        isCurrent: r.isCurrent,
      }))).toEqual([
        { generation: 1, isCurrent: false },
        { generation: 2, isCurrent: false },
        { generation: 3, isCurrent: true },
      ]);
      // Generation 2 retained original frozen 41512n and 002/A/NBP/2025!
      expect(runsBody.runs[1].lots[0].buyGrossPln).toBe("41512");
      expect(runsBody.runs[1].lots[0].grossFxTableNumber).toBe("002/A/NBP/2025");
      // Generation 3 holds corrected 41600n and 002/A/NBP/2025-KOR!
      expect(runsBody.runs[2].lots[0].buyGrossPln).toBe("41600");
      expect(runsBody.runs[2].lots[0].grossFxTableNumber).toBe("002/A/NBP/2025-KOR");

      await withScope(
        { workspace_id: owner.workspaceId, user_id: owner.userId, role: "owner" },
        async (tx) => {
          const dbRuns = await listPortfolioLotRuns(tx, portfolioId);
          const dbMatches = await getPortfolioLotMatches(tx, portfolioId, {
            includeHistory: true,
          });
          expect(dbRuns).toHaveLength(3);
          expect(dbMatches).toHaveLength(3);
          expect(dbMatches.map((m) => m.recalcGeneration)).toEqual([1, 2, 3]);
        },
        { pool: appPool },
      );

      // Idempotency-Key replay returns exact cached response without calling NBP HTTP again
      const httpBeforeReplay = httpCallCount;
      const replayRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/lots/recompute`,
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m304-recompute-3-confirm",
          "content-type": "application/json",
        },
        payload: { confirmProviderCorrection: true },
      });
      expect(replayRes.statusCode).toBe(200);
      expect(replayRes.headers["idempotency-replayed"]).toBe("true");
      expect(replayRes.json()).toEqual(gen3Body);
      expect(httpCallCount).toBe(httpBeforeReplay);

      // Audit log contains portfolio.lots_recompute events
      const auditRes = await adminPool.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
         FROM public.audit_events
         WHERE workspace_id = $1::uuid
           AND action = 'portfolio.lots_recompute'
           AND result = 'success'`,
        [owner.workspaceId],
      );
      expect(Number(auditRes.rows[0]?.cnt ?? "0")).toBeGreaterThanOrEqual(3);

      // Zero DB transactions were ever open during external NBP HTTP calls!
      expect(openTxDuringHttpCalls).toBe(0);
    });

    it("recomputes >1000 active trades (exercising multi-page keyset cursor) plus inactive trades without cap truncation or spurious REVISION_CONFLICT", async () => {
      providerMode = "official";
      const actor = await signUpWorkspace("Bulk Owner Tax FX");

      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin,
          cookie: actor.cookie,
          "x-csrf-token": actor.csrfToken,
          "x-workspace-id": actor.workspaceId,
          "idempotency-key": `m304-bulk-enable-${actor.userId}`,
          "content-type": "application/json",
        },
        payload: { enabledModules: ["investments_net_worth", "budgets"] },
      });
      expect(modRes.statusCode).toBe(200);

      const portRes = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: {
          origin,
          cookie: actor.cookie,
          "x-csrf-token": actor.csrfToken,
          "x-workspace-id": actor.workspaceId,
          "idempotency-key": "m304-bulk-port-1",
          "content-type": "application/json",
        },
        payload: {
          name: "Large Active Portfolio",
          taxWrapper: "taxable",
          assetClass: "equity",
          currency: "USD",
          brokerName: "Interactive Brokers",
          visibility: "shared",
        },
      });
      expect(portRes.statusCode).toBe(201);
      const largePortfolioId = portRes.json().portfolio.id as string;

      const instRes = await app.inject({
        method: "POST",
        url: "/api/v1/instruments",
        headers: {
          origin,
          cookie: actor.cookie,
          "x-csrf-token": actor.csrfToken,
          "x-workspace-id": actor.workspaceId,
          "idempotency-key": "m304-bulk-inst-1",
          "content-type": "application/json",
        },
        payload: {
          isin: "US5949181045",
          mic: "XNAS",
          symbol: "MSFT",
          name: "Microsoft Corp.",
          kind: "equity",
          currency: "USD",
          scale: 8,
        },
      });
      expect(instRes.statusCode).toBe(201);
      const instrumentId = instRes.json().instrument.id as string;

      // Insert 505 early voided trades + 1005 active buys (1510 total) so both >500 caps and 1000-row keyset batch boundaries are exercised end-to-end.
      const voidedCount = 505;
      const activeCount = 1005;
      const ids: string[] = [];
      const occurredAts: string[] = [];
      const sequences: number[] = [];
      const grossMinors: string[] = [];
      const feeMinors: string[] = [];
      const feeCurrencies: (string | null)[] = [];
      const statuses: string[] = [];

      const baseVoidMs = Date.parse("2025-01-07T08:00:00.000Z");
      for (let i = 0; i < voidedCount; i++) {
        ids.push(crypto.randomUUID());
        occurredAts.push(new Date(baseVoidMs + i * 1000).toISOString());
        sequences.push(i);
        grossMinors.push("10000");
        feeMinors.push("0");
        feeCurrencies.push(null);
        statuses.push("voided");
      }

      const baseActiveMs = Date.parse("2025-01-07T10:00:00.000Z");
      const activeIds: string[] = [];
      for (let i = 0; i < activeCount; i++) {
        const tradeId = crypto.randomUUID();
        activeIds.push(tradeId);
        ids.push(tradeId);
        // Repeat identical timestamp + different sequence for pairs to exercise tie-breaking on (occurred_at, sequence, id)
        occurredAts.push(new Date(baseActiveMs + Math.floor(i / 2) * 1000).toISOString());
        sequences.push(i);
        const isLastTrade = i === activeCount - 1;
        grossMinors.push(isLastTrade ? "20000" : "10000");
        feeMinors.push(isLastTrade ? "250" : "0");
        feeCurrencies.push(isLastTrade ? "PLN" : null);
        statuses.push("active");
      }

      const voidedTrade0Id = ids[0]!;
      const lastTradeId = activeIds[activeCount - 1]!;

      await withScope(
        {
          workspace_id: actor.workspaceId,
          user_id: actor.userId,
          role: "owner",
        },
        async (tx) => {
          await tx.client.query(
            `WITH p AS (
               SELECT workspace_id, scope_id, owner_user_id, visibility, id AS portfolio_id
               FROM public.portfolios
               WHERE id = $1::uuid
               LIMIT 1
             ),
             rows_to_insert AS (
               SELECT *
               FROM UNNEST(
                 $3::uuid[],
                 $4::timestamptz[],
                 $5::integer[],
                 $6::bigint[],
                 $7::bigint[],
                 $8::text[],
                 $9::text[]
               ) AS u(id, occurred_at, sequence, gross_minor, fee_minor, fee_currency, status)
             )
             INSERT INTO public.trades (
               id, workspace_id, scope_id, owner_user_id, visibility,
               portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
               qty_atoms, qty_scale, gross_minor, gross_currency,
               fee_minor, fee_currency, status
             )
             SELECT
               r.id, p.workspace_id, p.scope_id, p.owner_user_id, p.visibility,
               p.portfolio_id, $2::uuid, 'buy', r.occurred_at, r.sequence, DATE '2025-01-07',
               100000000::numeric(78,0), 8::smallint, r.gross_minor, 'USD',
               r.fee_minor, r.fee_currency, r.status
             FROM p
             CROSS JOIN rows_to_insert AS r`,
            [
              largePortfolioId,
              instrumentId,
              ids,
              occurredAts,
              sequences,
              grossMinors,
              feeMinors,
              feeCurrencies,
              statuses,
            ],
          );
        },
        { pool: appPool },
      );

      // Before recompute: >500 voided trades ahead of active trades must still detect activeTradeCount = 1005 -> not_computed
      const preLotsRes = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${largePortfolioId}/lots`,
        headers: {
          cookie: actor.cookie,
          "x-workspace-id": actor.workspaceId,
        },
      });
      expect(preLotsRes.statusCode).toBe(200);
      expect(preLotsRes.json().finalTaxBlocked).toBe(true);
      expect(preLotsRes.json().taxSummaryStatus).toBe("not_computed");

      // Recompute with an inactive triggerTradeId (verified via targeted SQL check) and all 1005 active buys
      const recomputeRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${largePortfolioId}/lots/recompute`,
        headers: {
          origin,
          cookie: actor.cookie,
          "x-csrf-token": actor.csrfToken,
          "x-workspace-id": actor.workspaceId,
          "idempotency-key": "m304-bulk-recompute-1",
          "content-type": "application/json",
        },
        payload: { triggerTradeId: voidedTrade0Id },
      });
      expect(recomputeRes.statusCode).toBe(200);
      const expectedCostBasis1005 = (1004n * 41512n + 83024n + 250n).toString(10);
      const recomputeBody = recomputeRes.json();
      expect(recomputeBody.generation).toBe(1);
      expect(recomputeBody.run.eventCount).toBe(1005);
      expect(recomputeBody.run.lotCount).toBe(1005);
      expect(recomputeBody.lots).toHaveLength(1005);
      expect(recomputeBody.summary.openCostBasisPln).toBe(expectedCostBasis1005);
      expect(recomputeBody.lots[1004]).toMatchObject({
        buyTradeId: lastTradeId,
        originalGross: { minor: "20000", currency: "USD" },
        originalFee: { minor: "250", currency: "PLN" },
        buyGrossPln: "83024",
        buyFeePln: "250",
        costBasisPln: "83274",
      });

      // GET /lots returns all 1005 lots with originalGross/originalFee populated even for trade #1005
      const getLotsRes = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${largePortfolioId}/lots`,
        headers: {
          cookie: actor.cookie,
          "x-workspace-id": actor.workspaceId,
        },
      });
      expect(getLotsRes.statusCode).toBe(200);
      const getLotsBody = getLotsRes.json();
      expect(getLotsBody.lots).toHaveLength(1005);
      expect(getLotsBody.summary.openCostBasisPln).toBe(expectedCostBasis1005);
      expect(getLotsBody.lots[1004]).toMatchObject({
        buyTradeId: lastTradeId,
        originalGross: { minor: "20000", currency: "USD" },
        originalFee: { minor: "250", currency: "PLN" },
      });

      // Void trade #1005 and recompute Gen 2 -> Gen 1 in GET /lot-runs?includeEntries=true must still preserve originalGross/originalFee for trade #1005!
      await withScope(
        {
          workspace_id: actor.workspaceId,
          user_id: actor.userId,
          role: "owner",
        },
        async (tx) => {
          await voidTrade(tx, lastTradeId);
        },
        { pool: appPool },
      );

      const recomputeGen2Res = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${largePortfolioId}/lots/recompute`,
        headers: {
          origin,
          cookie: actor.cookie,
          "x-csrf-token": actor.csrfToken,
          "x-workspace-id": actor.workspaceId,
          "idempotency-key": "m304-bulk-recompute-2",
          "content-type": "application/json",
        },
        payload: { triggerTradeId: lastTradeId },
      });
      expect(recomputeGen2Res.statusCode).toBe(200);
      expect(recomputeGen2Res.json().generation).toBe(2);
      expect(recomputeGen2Res.json().lots).toHaveLength(1004);

      const runsRes = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${largePortfolioId}/lot-runs?includeEntries=true`,
        headers: {
          cookie: actor.cookie,
          "x-workspace-id": actor.workspaceId,
        },
      });
      expect(runsRes.statusCode).toBe(200);
      const runsBody = runsRes.json();
      expect(runsBody.currentGeneration).toBe(2);
      expect(runsBody.runs[0].lots).toHaveLength(1005);
      expect(runsBody.runs[0].lots[1004]).toMatchObject({
        buyTradeId: lastTradeId,
        originalGross: { minor: "20000", currency: "USD" },
        originalFee: { minor: "250", currency: "PLN" },
      });
      expect(runsBody.runs[1].lots).toHaveLength(1004);
    });

    it("structurally strips fxOptions.db so a pre-seeded prevDay market_quotes cache never suppresses -KOR provider corrections", async () => {
      let cacheLookupAttempts = 0;
      const preseededCacheDb: MoneyTx = {
        query: async () => {
          cacheLookupAttempts += 1;
          return {
            rows: [
              {
                source: NBP_TABLE_A_SOURCE,
                table_number: "002/A/NBP/2025",
                instrument: "USD/PLN",
                currency: "PLN",
                effective_day: "2025-01-03",
                quoted_at: "2025-01-03T12:00:00.000Z",
                basis: "fixing",
                value_n: "5189",
                value_d: "1250",
              },
            ],
          };
        },
      };

      const cachedApp = await buildServer({
        logger: false,
        staticDir: false,
        pool: appPool,
        verifyMigrations: false,
        rateLimit: false,
        fxOptions: {
          nbpProvider: dynamicNbpProvider,
          db: preseededCacheDb,
        },
        authOptions: {
          baseURL: origin,
          trustedOrigins: [origin],
          rpID: "localhost",
          rpName: "Tresorium",
          authPool,
          bootstrapDb: bootstrapPool,
          auditDb: auditPool,
          keyring: testKeyring,
          freshAgeSeconds: 300,
          rateLimitEnabled: false,
        },
      });

      try {
        providerMode = "official";
        const signUpRes = await cachedApp.inject({
          method: "POST",
          url: "/api/auth/sign-up/email",
          headers: { origin, "content-type": "application/json" },
          payload: {
            name: "Cache Strip Owner",
            email: `m3-04-strip-${crypto.randomBytes(5).toString("hex")}@tresorium.test`,
            password: `StripPass!-${crypto.randomBytes(6).toString("hex")}`,
          },
        });
        expect(signUpRes.statusCode).toBe(200);
        const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
        const csrfRes = await cachedApp.inject({
          method: "GET",
          url: "/api/security/csrf",
          headers: { cookie: toCookieHeader(jar) },
        });
        expect(csrfRes.statusCode).toBe(200);
        for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
          jar.set(k, v);
        }
        const { csrfToken } = csrfRes.json() as { csrfToken: string };
        const cookie = toCookieHeader(jar);
        const prefsRes = await cachedApp.inject({
          method: "GET",
          url: "/api/v1/preferences",
          headers: { cookie },
        });
        expect(prefsRes.statusCode).toBe(200);
        const workspaceId = prefsRes.json().workspaceId as string;

        const modRes = await cachedApp.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: {
            origin,
            cookie,
            "x-csrf-token": csrfToken,
            "x-workspace-id": workspaceId,
            "idempotency-key": `m304-strip-mod-${workspaceId}`,
            "content-type": "application/json",
          },
          payload: { enabledModules: ["investments_net_worth"] },
        });
        expect(modRes.statusCode).toBe(200);

        const portRes = await cachedApp.inject({
          method: "POST",
          url: "/api/v1/portfolios",
          headers: {
            origin,
            cookie,
            "x-csrf-token": csrfToken,
            "x-workspace-id": workspaceId,
            "idempotency-key": "m304-strip-port-1",
            "content-type": "application/json",
          },
          payload: {
            name: "Strip Cache Portfolio",
            taxWrapper: "taxable",
            assetClass: "equity",
            currency: "USD",
            visibility: "shared",
          },
        });
        expect(portRes.statusCode).toBe(201);
        const portfolioId = portRes.json().portfolio.id as string;

        const instRes = await cachedApp.inject({
          method: "POST",
          url: "/api/v1/instruments",
          headers: {
            origin,
            cookie,
            "x-csrf-token": csrfToken,
            "x-workspace-id": workspaceId,
            "idempotency-key": "m304-strip-inst-1",
            "content-type": "application/json",
          },
          payload: {
            isin: "US67066G1040",
            mic: "XNAS",
            symbol: "NVDA",
            name: "NVIDIA Corp.",
            kind: "equity",
            currency: "USD",
            scale: 8,
          },
        });
        expect(instRes.statusCode).toBe(201);
        const instrumentId = instRes.json().instrument.id as string;

        // taxDay 2025-01-04 has prevDay = 2025-01-03 (exact cached prevDay match in preseededCacheDb!)
        const buyRes = await cachedApp.inject({
          method: "POST",
          url: "/api/v1/trades",
          headers: {
            origin,
            cookie,
            "x-csrf-token": csrfToken,
            "x-workspace-id": workspaceId,
            "idempotency-key": "m304-strip-buy-1",
            "content-type": "application/json",
          },
          payload: {
            portfolioId,
            instrumentId,
            kind: "buy",
            occurredAt: "2025-01-04T10:00:00.000Z",
            taxDay: "2025-01-04",
            quantity: { atoms: "100000000", scale: 8 },
            gross: { minor: "10000", currency: "USD" },
            fee: { minor: "0", currency: "PLN" },
          },
        });
        expect(buyRes.statusCode).toBe(201);
        const buyTradeId = buyRes.json().trade.id as string;

        // Gen 1 freezes 002/A/NBP/2025 (4.1512 -> 41512)
        const gen1Res = await cachedApp.inject({
          method: "POST",
          url: `/api/v1/portfolios/${portfolioId}/lots/recompute`,
          headers: {
            origin,
            cookie,
            "x-csrf-token": csrfToken,
            "x-workspace-id": workspaceId,
            "idempotency-key": "m304-strip-recompute-1",
            "content-type": "application/json",
          },
          payload: {},
        });
        expect(gen1Res.statusCode).toBe(200);
        expect(gen1Res.json().lots[0].grossFxTableNumber).toBe("002/A/NBP/2025");
        expect(gen1Res.json().lots[0].buyGrossPln).toBe("41512");

        // Switch NBP mock to publish -KOR correction while preseededCacheDb still serves stale 002/A/NBP/2025 on prevDay!
        providerMode = "corrected";
        const conflictRes = await cachedApp.inject({
          method: "POST",
          url: `/api/v1/portfolios/${portfolioId}/lots/recompute`,
          headers: {
            origin,
            cookie,
            "x-csrf-token": csrfToken,
            "x-workspace-id": workspaceId,
            "idempotency-key": "m304-strip-recompute-2-conflict",
            "content-type": "application/json",
          },
          payload: {},
        });
        expect(conflictRes.statusCode).toBe(409);
        expect(conflictRes.json().code).toBe("FX_CORRECTION_CONFIRMATION_REQUIRED");
        expect(conflictRes.json().details.corrections[0]).toMatchObject({
          tradeId: buyTradeId,
          leg: "gross",
          previousTableNumber: "002/A/NBP/2025",
          nextTableNumber: "002/A/NBP/2025-KOR",
        });
        expect(cacheLookupAttempts).toBe(0);
      } finally {
        await cachedApp.close().catch(() => undefined);
      }
    });
  });
});
