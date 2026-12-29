import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  type Ctx,
  type Currency,
  type Day,
  DomainError,
  ForbiddenError,
  type PriceProvider,
  type Quote,
  ValidationError,
} from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import {
  clearInFlightQuoteState,
  quotes,
  quotesWithMeta,
  spotQuote,
} from "../../packages/providers/src/quotes.js";
import { createOfflineMockAgent } from "../../packages/providers/src/fx.js";
import {
  canonicalMarketInstrumentKey,
  market,
} from "../../packages/providers/src/index.js";
import {
  analyzeSplitAdjustments,
  RawPriceGapError,
  selectQuotesForRealQuantities,
  TwelveDataProvider,
} from "../../packages/providers/src/twelve.js";
import {
  CoinGeckoProvider,
  CryptoHistoryRangeError,
} from "../../packages/providers/src/coingecko.js";
import {
  MetalpriceApiProvider,
  NbpGoldProvider,
} from "../../packages/providers/src/metals.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const MARKET_FIXTURE_PATH = path.resolve(TEST_DIR, "../fixtures/market.json");
const MARKET_FIXTURES = JSON.parse(
  fs.readFileSync(MARKET_FIXTURE_PATH, "utf8"),
) as Record<string, any>;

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

describe("M3-07 · keep_raw_price_basis: market adapters, canonical keys, 00:00 UTC boundary, split raw-basis protection & controlled CSV import", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_app"]));
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    authPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_auth"]));
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  it("produces 5 distinct canonical keys across GPW & USA same symbol, two cryptos with identical display name, and XAU without collisions or zero-on-403/empty", async () => {
    clearInFlightQuoteState();

    const gpwKey = canonicalMarketInstrumentKey({
      kind: "equity",
      mic: "XWAR",
      symbol: "CDR",
    });
    const usKey = canonicalMarketInstrumentKey({
      kind: "equity",
      mic: "XNYS",
      symbol: "CDR",
    });
    const cryptoPepeAKey = canonicalMarketInstrumentKey({
      kind: "crypto",
      id: MARKET_FIXTURES.coinGecko.coins[0].id, // "pepe" (name: "Pepe", symbol: "pepe")
    });
    const cryptoPepeBKey = canonicalMarketInstrumentKey({
      kind: "crypto",
      id: MARKET_FIXTURES.coinGecko.coins[1].id, // "pepe-2" (name: "Pepe", symbol: "pepe")
    });
    const metalXauKey = canonicalMarketInstrumentKey({
      kind: "metal",
      metal: "XAU",
    });

    const uniqueKeys = new Set([
      gpwKey,
      usKey,
      cryptoPepeAKey,
      cryptoPepeBKey,
      metalXauKey,
    ]);
    expect(uniqueKeys.size).toBe(5);
    expect(gpwKey).not.toBe(usKey);
    expect(cryptoPepeAKey).not.toBe(cryptoPepeBKey);

    // Gold PL (PLN/gram via NBP) also resolves cleanly to a distinct 6th canonical key
    const goldPlKey = canonicalMarketInstrumentKey({ kind: "goldPL" });
    expect(uniqueKeys.has(goldPlKey)).toBe(false);

    // Wire MockAgents / httpGet mocks for market(kind, opts)
    const tdUrls: string[] = [];
    const tdHeaders: Array<Record<string, string> | undefined> = [];
    const tdSecret = "synthetic-td-secret-token";
    const equityProvider = market("equity", {
      apiKey: tdSecret,
      now: () => "2026-01-10T10:00:00.000Z",
      httpGet: async (url, opts) => {
        tdUrls.push(url);
        tdHeaders.push(opts?.headers);
        if (url.includes("/quote") && url.includes("mic_code=XWAR")) {
          return { status: 200, text: JSON.stringify(MARKET_FIXTURES.twelveData.gpwSpot) };
        }
        if (url.includes("/quote") && url.includes("mic_code=XNYS")) {
          return { status: 200, text: JSON.stringify(MARKET_FIXTURES.twelveData.usSpot) };
        }
        if (url.includes("/time_series") && url.includes("mic_code=XWAR")) {
          return { status: 200, text: JSON.stringify(MARKET_FIXTURES.twelveData.gpwHistoryRaw) };
        }
        if (url.includes("/time_series") && url.includes("mic_code=XNYS")) {
          return { status: 200, text: JSON.stringify(MARKET_FIXTURES.twelveData.usHistoryRaw) };
        }
        return { status: 404, text: "{}" };
      },
    });

    const cgUrls: string[] = [];
    const cgSecret = "synthetic-cg-demo-token";
    const cryptoProvider = market("crypto", {
      apiKey: cgSecret,
      tier: "demo",
      now: () => "2026-01-10T10:00:00.000Z",
      httpGet: async (url, opts) => {
        cgUrls.push(url);
        expect(opts?.headers?.["x-cg-demo-api-key"]).toBe(cgSecret);
        expect(url).not.toContain(cgSecret);
        if (url.includes("/simple/price")) {
          return { status: 200, text: MARKET_FIXTURES.coinGecko.simplePriceText };
        }
        if (url.includes("/coins/pepe-2/market_chart/range")) {
          return { status: 200, text: MARKET_FIXTURES.coinGecko.marketChartRangePepe2Text };
        }
        if (url.includes("/coins/pepe/market_chart/range")) {
          return { status: 200, text: MARKET_FIXTURES.coinGecko.marketChartRangePepeText };
        }
        return { status: 404, text: "{}" };
      },
    });

    const mpSecret = "synthetic-mp-secret-token";
    const metalProvider = market("metal", {
      apiKey: mpSecret,
      now: () => "2026-01-10T10:00:00.000Z",
      httpGet: async (url, opts) => {
        expect(opts?.headers?.["X-API-KEY"]).toBe(mpSecret);
        expect(url).not.toContain(mpSecret);
        if (url.includes("/v1/latest")) {
          return { status: 200, text: MARKET_FIXTURES.metalpriceApi.latestDirectAndInvertedText };
        }
        return { status: 200, text: MARKET_FIXTURES.metalpriceApi.historicalDayText };
      },
    });

    const goldPlProvider = market("goldPL", {
      now: () => "2026-01-10T10:00:00.000Z",
      httpGet: async (url) => {
        if (url.endsWith("/api/cenyzlota/?format=json")) {
          return { status: 200, text: JSON.stringify(MARKET_FIXTURES.nbpGold.latest) };
        }
        return { status: 200, text: JSON.stringify(MARKET_FIXTURES.nbpGold.range) };
      },
    });

    // Fetch spot for all 5 instruments and persist in shared PG cache without key collisions
    const gpwSpot = await spotQuote(equityProvider, gpwKey, "PLN", {
      db: appPool,
      writerDb: workerPool,
      mic: "XWAR",
      now: () => "2026-01-10T10:00:00.000Z",
    });
    const usSpot = await spotQuote(equityProvider, usKey, "USD", {
      db: appPool,
      writerDb: workerPool,
      mic: "XNYS",
      now: () => "2026-01-10T10:00:00.000Z",
    });
    const pepeSpot = await spotQuote(cryptoProvider, cryptoPepeAKey, "USD", {
      db: appPool,
      writerDb: workerPool,
      mic: "CRYPTO",
      now: () => "2026-01-10T10:00:00.000Z",
    });
    const pepe2Spot = await spotQuote(cryptoProvider, cryptoPepeBKey, "USD", {
      db: appPool,
      writerDb: workerPool,
      mic: "CRYPTO",
      now: () => "2026-01-10T10:00:00.000Z",
    });
    const xauSpot = await spotQuote(metalProvider, metalXauKey, "USD", {
      db: appPool,
      writerDb: workerPool,
      now: () => "2026-01-10T10:00:00.000Z",
    });
    const goldPlSpot = await spotQuote(goldPlProvider, goldPlKey, "PLN", {
      db: appPool,
      writerDb: workerPool,
      now: () => "2026-01-10T10:00:00.000Z",
    });

    // Verify zero key leakage in Twelve Data URLs & exact header usage
    for (const u of tdUrls) {
      expect(u).not.toContain(tdSecret);
      expect(u).not.toContain("apikey=");
    }
    expect(tdHeaders[0]?.Authorization).toBe(`apikey ${tdSecret}`);

    // Verify lossless rational values & distinct quotes
    expect(gpwSpot.quote?.instrument).toBe(gpwKey);
    expect(gpwSpot.quote?.currency).toBe("PLN");
    // 184.551234567890123456 (21 significant digits -> impossible in IEEE-754 Number!)
    // gcd(184551234567890123456, 10^18) = 64 -> exact reduced ratio:
    expect(gpwSpot.quote?.value).toEqual({
      n: 184551234567890123456n / 64n,
      d: 10n ** 18n / 64n,
    });
    expect(usSpot.quote?.instrument).toBe(usKey);
    expect(usSpot.quote?.currency).toBe("USD");
    expect(usSpot.quote?.value).toEqual({ n: 337n, d: 8n }); // 42.125

    // Two cryptos with same display name "Pepe" keep completely separate prices
    expect(pepeSpot.quote?.instrument).toBe("crypto:pepe");
    expect(pepe2Spot.quote?.instrument).toBe("crypto:pepe-2");
    expect(pepeSpot.quote?.value).not.toEqual(pepe2Spot.quote?.value);

    expect(xauSpot.quote?.instrument).toBe("metal:XAU");
    expect(xauSpot.quote?.currency).toBe("USD");
    expect(goldPlSpot.quote?.instrument).toBe("goldPL:XAU");
    expect(goldPlSpot.quote?.basis).toBe("fixing");
    expect(goldPlSpot.quote?.value).toEqual({ n: 17571n, d: 50n }); // 351.42 PLN/g

    // Verify 403 -> unavailable / entitlementMissing = true, ZERO fabricated zero!
    const deniedEquity = new TwelveDataProvider({
      apiKey: tdSecret,
      httpGet: async () => ({
        status: 403,
        text: JSON.stringify(MARKET_FIXTURES.twelveData.error403Entitlement),
      }),
    });
    const deniedSpot = await spotQuote(deniedEquity, "equity:XWAR:PKN", "PLN", {
      db: appPool,
      writerDb: workerPool,
      mic: "XWAR",
      now: () => "2026-01-10T10:00:00.000Z",
    });
    expect(deniedSpot.entitlementMissing).toBe(true);
    expect(deniedSpot.quote).toBeNull();

    const deniedHistory = await quotesWithMeta(
      deniedEquity,
      "equity:XWAR:PKN",
      "PLN",
      "2026-01-08",
      "2026-01-09",
      {
        db: appPool,
        writerDb: workerPool,
        mic: "XWAR",
        now: () => "2026-01-10T10:00:00.000Z",
      },
    );
    expect(deniedHistory.entitlementMissing).toBe(true);
    expect(deniedHistory.quotes).toEqual([]);
    expect(deniedHistory.missingDays).toEqual(["2026-01-08", "2026-01-09"]);

    // Verify empty series != zero (returns [] cleanly, never value 0)
    const emptyEquity = new TwelveDataProvider({
      apiKey: tdSecret,
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify(MARKET_FIXTURES.twelveData.emptySeries),
      }),
    });
    const emptyHistory = await quotes(
      emptyEquity,
      "equity:XWAR:EMPTY",
      "PLN",
      "2026-01-08",
      "2026-01-09",
      {
        db: appPool,
        writerDb: workerPool,
        mic: "XWAR",
        now: () => "2026-01-10T10:00:00.000Z",
      },
    );
    expect(emptyHistory).toEqual([]);
  }, 60_000);

  it("maps exchanges and DST-aware closing timezones accurately, enforces adjust=none, detects split adjustments & flags raw-price gaps without passing adjusted prices as raw", async () => {
    const capturedUrls: string[] = [];
    const tdWinterAndSummer = new TwelveDataProvider({
      apiKey: "td-test-key",
      httpGet: async (url) => {
        capturedUrls.push(url);
        if (url.includes("mic_code=XWAR")) {
          return {
            status: 200,
            text: JSON.stringify({
              meta: {
                symbol: "CDR",
                interval: "1day",
                currency: "PLN",
                exchange_timezone: "Europe/Warsaw",
                exchange: "GPW",
                mic_code: "XWAR",
              },
              values: [
                { datetime: "2026-01-08", close: "182.00" }, // winter CET (+1) -> 17:05 Warsaw = 16:05Z
                { datetime: "2026-07-08", close: "190.00" }, // summer CEST (+2) -> 17:05 Warsaw = 15:05Z
              ],
              status: "ok",
            }),
          };
        }
        return {
          status: 200,
          text: JSON.stringify({
            meta: {
              symbol: "CDR",
              interval: "1day",
              currency: "USD",
              exchange_timezone: "America/New_York",
              exchange: "NYSE",
              mic_code: "XNYS",
            },
            values: [
              { datetime: "2026-01-08", close: "41.90" }, // winter EST (-5) -> 16:00 NY = 21:00Z
              { datetime: "2026-07-08", close: "45.00" }, // summer EDT (-4) -> 16:00 NY = 20:00Z
            ],
            status: "ok",
          }),
        };
      },
    });

    const xwarHist = await tdWinterAndSummer.history(
      "equity:XWAR:CDR",
      "PLN",
      "2026-01-08",
      "2026-07-08",
    );
    expect(capturedUrls[0]).toContain("adjust=none");
    expect(xwarHist.map((q) => q.at)).toEqual([
      "2026-01-08T16:05:00Z",
      "2026-07-08T15:05:00Z",
    ].map((s) => new Date(s).toISOString()));

    const xnysHist = await tdWinterAndSummer.history(
      "equity:XNYS:CDR",
      "USD",
      "2026-01-08",
      "2026-07-08",
    );
    expect(xnysHist.map((q) => q.at)).toEqual([
      "2026-01-08T21:00:00Z",
      "2026-07-08T20:00:00Z",
    ].map((s) => new Date(s).toISOString()));

    // Pre-check exchange entitlement -> 403 when XWAR is outside entitledMics
    const freePlanTd = new TwelveDataProvider({
      apiKey: "td-free-key",
      entitledMics: ["XNAS", "XNYS"],
      httpGet: async () => {
        throw new Error("Should not hit HTTP when exchange entitlement missing");
      },
    });
    await expect(
      freePlanTd.spot("equity:XWAR:CDR", "PLN"),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ForbiddenError && err.statusCode === 403,
    );

    // Split detection 1: Raw series with real 10:1 split keeps basis="raw" while reporting detected split
    const rawSplitTd = new TwelveDataProvider({
      apiKey: "td-test-key",
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify(MARKET_FIXTURES.twelveData.usHistoryRawWithSplit),
      }),
    });
    const diagRawSplit = await rawSplitTd.historyWithDiagnostics(
      "equity:XNAS:NVDA",
      "USD",
      "2026-01-07",
      "2026-01-08",
    );
    expect(diagRawSplit.splitAdjustmentDetected).toBe(true);
    expect(diagRawSplit.rawPriceGap).toBe(false);
    expect(diagRawSplit.quotes).toHaveLength(2);
    expect(diagRawSplit.quotes.every((q) => q.basis === "raw")).toBe(true);

    // Split detection 2: Adjusted series returned when raw requested -> MUST NOT pass adjusted prices as raw; flags gap!
    const adjustedTd = new TwelveDataProvider({
      apiKey: "td-test-key",
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify(MARKET_FIXTURES.twelveData.usHistorySplitAdjusted),
      }),
    });
    const diagAdjusted = await adjustedTd.historyWithDiagnostics(
      "equity:XNAS:NVDA",
      "USD",
      "2026-01-07",
      "2026-01-08",
    );
    expect(diagAdjusted.splitAdjustmentDetected).toBe(true);
    expect(diagAdjusted.rawPriceGap).toBe(true);
    expect(diagAdjusted.rawQuotes).toEqual([]);
    expect(diagAdjusted.gapDays).toEqual(["2026-01-07", "2026-01-08"]);

    await expect(
      adjustedTd.history("equity:XNAS:NVDA", "USD", "2026-01-07", "2026-01-08"),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RawPriceGapError &&
        err.code === "RAW_PRICE_GAP" &&
        err.splitAdjustmentDetected === true &&
        err.gapDays.includes("2026-01-07"),
    );

    // Mixed series with adjusted bar on 2026-01-07 -> flags gap for adjusted bar without passing it as raw
    const mixedTd = new TwelveDataProvider({
      apiKey: "td-test-key",
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify(MARKET_FIXTURES.twelveData.usHistoryMixedAdjustedClose),
      }),
    });
    const diagMixed = await mixedTd.historyWithDiagnostics(
      "equity:XNAS:NVDA",
      "USD",
      "2026-01-07",
      "2026-01-08",
    );
    expect(diagMixed.rawPriceGap).toBe(true);
    expect(diagMixed.gapDays).toContain("2026-01-07");

    // Standalone analyzer + real-quantity selector never allow adjusted prices through
    const realQtySelection = selectQuotesForRealQuantities(
      [
        {
          instrument: "equity:XNAS:NVDA",
          currency: "USD",
          value: { n: 120n, d: 1n },
          at: "2026-01-07T21:00:00.000Z",
          source: "twelvedata",
          basis: "adjusted",
          effectiveDay: "2026-01-07",
        },
      ],
      ["2026-01-07", "2026-01-08"],
    );
    expect(realQtySelection.ok).toBe(false);
    expect(realQtySelection.rawPriceGap).toBe(true);
    expect(realQtySelection.rejectedAdjustedDays).toEqual(["2026-01-07"]);
    expect(realQtySelection.missingRawDays).toEqual(["2026-01-07", "2026-01-08"]);
    expect(realQtySelection.quotes).toEqual([]);

    const splitAnalysis = analyzeSplitAdjustments({
      rawQuotes: [
        {
          instrument: "equity:XNAS:NVDA",
          currency: "USD",
          value: { n: 1200n, d: 1n },
          at: "2026-01-07T21:00:00.000Z",
          source: "twelvedata",
          basis: "raw",
          effectiveDay: "2026-01-07",
        },
        {
          instrument: "equity:XNAS:NVDA",
          currency: "USD",
          value: { n: 121n, d: 1n },
          at: "2026-01-08T21:00:00.000Z",
          source: "twelvedata",
          basis: "raw",
          effectiveDay: "2026-01-08",
        },
      ],
      adjustedQuotes: [
        {
          instrument: "equity:XNAS:NVDA",
          currency: "USD",
          value: { n: 120n, d: 1n },
          at: "2026-01-07T21:00:00.000Z",
          source: "twelvedata",
          basis: "adjusted",
          effectiveDay: "2026-01-07",
        },
        {
          instrument: "equity:XNAS:NVDA",
          currency: "USD",
          value: { n: 121n, d: 1n },
          at: "2026-01-08T21:00:00.000Z",
          source: "twelvedata",
          basis: "adjusted",
          effectiveDay: "2026-01-08",
        },
      ],
    });
    expect(splitAnalysis.splitAdjustmentDetected).toBe(true);
    expect(splitAnalysis.events[0]?.day).toBe("2026-01-07");
  });

  it("assigns CoinGecko 00:00 UTC boundary samples to previous calendar day while preserving exact sample Instant, enforces 365-day Demo limit, and keys strictly by coin ID", async () => {
    clearInFlightQuoteState();

    const cgProvider = new CoinGeckoProvider({
      apiKey: "cg-demo-secret",
      tier: "demo",
      now: () => "2026-01-10T10:00:00.000Z",
      httpGet: async () => ({
        status: 200,
        text: MARKET_FIXTURES.coinGecko.marketChartRangePepeText,
      }),
    });

    // Rejects ambiguous display name / ticker instead of canonical coin ID
    await expect(cgProvider.spot("PEPE", "USD")).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ValidationError &&
        err.code === "CRYPTO_CANONICAL_ID_REQUIRED",
    );
    await expect(cgProvider.spot("Pepe", "USD")).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ValidationError &&
        err.code === "CRYPTO_CANONICAL_ID_REQUIRED",
    );

    // Enforces Demo 365-day lookback window
    await expect(
      cgProvider.history("crypto:pepe", "USD", "2024-12-31", "2025-01-05"),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof CryptoHistoryRangeError &&
        err.code === "HISTORY_RANGE_EXCEEDED" &&
        err.statusCode === 403,
    );

    // Exact 00:00:00.000Z boundary rule:
    // 2026-01-05T00:00:00.000Z -> effectiveDay = 2026-01-04, at = 2026-01-05T00:00:00.000Z
    // 2026-01-06T00:00:00.000Z -> effectiveDay = 2026-01-05, at = 2026-01-06T00:00:00.000Z
    // 2026-01-06T12:00:00.000Z -> effectiveDay = 2026-01-06, at = 2026-01-06T12:00:00.000Z
    const persisted = await quotes(
      cgProvider,
      "crypto:pepe",
      "USD",
      "2026-01-04",
      "2026-01-06",
      {
        db: appPool,
        writerDb: workerPool,
        mic: "CRYPTO",
        now: () => "2026-01-10T10:00:00.000Z",
      },
    );
    expect(persisted).toHaveLength(3);
    expect(persisted[0]!.effectiveDay).toBe("2026-01-04");
    expect(persisted[0]!.at).toBe("2026-01-05T00:00:00.000Z");
    expect(persisted[1]!.effectiveDay).toBe("2026-01-05");
    expect(persisted[1]!.at).toBe("2026-01-06T00:00:00.000Z");
    expect(persisted[2]!.effectiveDay).toBe("2026-01-06");
    expect(persisted[2]!.at).toBe("2026-01-06T12:00:00.000Z");

    // CoinGeckoProvider.spot() with 00:00:00.000Z last_updated_at also assigns prevDay while preserving exact `at`
    const midnightSpotCg = new CoinGeckoProvider({
      apiKey: "cg-demo-secret",
      tier: "demo",
      now: () => "2026-01-10T10:00:00.000Z",
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify({
          pepe: {
            usd: 0.0000185,
            last_updated_at: Date.parse("2026-01-05T00:00:00.000Z") / 1000,
          },
        }),
      }),
    });
    const midnightSpotQuote = await midnightSpotCg.spot("crypto:pepe", "USD");
    expect(midnightSpotQuote.at).toBe("2026-01-05T00:00:00.000Z");
    expect(midnightSpotQuote.effectiveDay).toBe("2026-01-04");
    expect(midnightSpotQuote.midnightBoundaryShifted).toBe(true);

    // Empty CoinGecko series returns [] cleanly (never 0)
    const emptyCg = new CoinGeckoProvider({
      apiKey: "cg-demo-secret",
      now: () => "2026-01-10T10:00:00.000Z",
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify(MARKET_FIXTURES.coinGecko.emptySeries),
      }),
    });
    expect(
      await emptyCg.history("crypto:pepe", "USD", "2026-01-04", "2026-01-06"),
    ).toEqual([]);
  });

  it("normalizes MetalpriceAPI direct & inverted quoting directions, rejects unit/direction changes, handles NBP Gold PLN/g, and handles 429/timeout/invalid DTO without key or query-string leaks", async () => {
    // 1. MetalpriceAPI: inverted XAU (0.0004 oz/$ -> exact 2500 $/oz)
    const invertedMetal = new MetalpriceApiProvider({
      apiKey: "mp-secret-999",
      now: () => "2026-01-10T10:00:00.000Z",
      httpGet: async () => ({
        status: 200,
        text: MARKET_FIXTURES.metalpriceApi.latestInvertedOnlyText,
      }),
    });
    const invSpot = await invertedMetal.spot("metal:XAU", "USD");
    expect(invSpot.value).toEqual({ n: 2500n, d: 1n });
    expect(invSpot.quotingDirection).toBe("inverted_from_base");
    expect(invSpot.unit).toBe("troy_oz");

    // Rejects conflicting quoting direction (XAU=2650 and USDXAU=2650)
    const conflictMetal = new MetalpriceApiProvider({
      apiKey: "mp-secret-999",
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify(MARKET_FIXTURES.metalpriceApi.conflictingQuotingDirection),
      }),
    });
    await expect(conflictMetal.spot("metal:XAU", "USD")).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError && err.code === "QUOTING_DIRECTION_AMBIGUOUS",
    );

    // Rejects unexpected unit change ("gram" instead of "troy_oz")
    const unitChangeMetal = new MetalpriceApiProvider({
      apiKey: "mp-secret-999",
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify(MARKET_FIXTURES.metalpriceApi.unexpectedUnit),
      }),
    });
    await expect(unitChangeMetal.spot("metal:XAU", "USD")).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError && err.code === "UNSUPPORTED_METAL_UNIT",
    );

    // 2. NBP Gold (/api/cenyzlota): handles 404 -> [], rejects non-PLN, chunks >93 days
    const nbpUrls: string[] = [];
    const nbpGold = new NbpGoldProvider({
      httpGet: async (url) => {
        nbpUrls.push(url);
        if (url.includes("2026-01-01/2026-04-03")) {
          return { status: 200, text: JSON.stringify(MARKET_FIXTURES.nbpGold.range) };
        }
        return { status: 404, text: "404 NotFound - Brak danych" };
      },
    });
    const chunkedGold = await nbpGold.history(
      "goldPL:XAU",
      "PLN",
      "2026-01-01",
      "2026-04-15",
    );
    expect(nbpUrls).toHaveLength(2);
    expect(chunkedGold).toHaveLength(2);
    expect(chunkedGold[0]!.basis).toBe("fixing");
    expect(chunkedGold[0]!.source).toBe("nbp:gold");
    expect(chunkedGold[0]!.unit).toBe("g");

    await expect(nbpGold.spot("goldPL:XAU", "USD")).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ValidationError && err.code === "CURRENCY_MISMATCH",
    );

    // 3. 429 Retry-After, Timeout, Invalid DTO, and ZERO secret/query-string leaks
    const leakedTrap = "TOP_SECRET_LEAK_TOKEN_XYZ";
    const rateLimitedTd = new TwelveDataProvider({
      apiKey: leakedTrap,
      httpGet: async () => ({
        status: 429,
        headers: { "retry-after": "42" },
        text: `${JSON.stringify(MARKET_FIXTURES.twelveData.error429RateLimit)} https://api.twelvedata.com/quote?symbol=CDR&apikey=${leakedTrap}`,
      }),
    });
    try {
      await rateLimitedTd.spot("equity:XWAR:CDR", "PLN");
      expect.fail("Expected 429 error");
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      const dErr = err as DomainError & { retryAfterSeconds?: number };
      expect(dErr.statusCode).toBe(429);
      expect(dErr.retryAfterSeconds).toBe(42);
      const serialized = `${dErr.message} ${JSON.stringify(dErr.details ?? {})}`;
      expect(serialized).not.toContain(leakedTrap);
      expect(serialized).not.toContain("apikey=");
    }

    // Timeout via Undici MockAgent (real AbortSignal timeout)
    const mockAgent = createOfflineMockAgent();
    mockAgent
      .get("https://api.twelvedata.com")
      .intercept({ path: /^\/quote/, method: "GET" })
      .reply(200, JSON.stringify(MARKET_FIXTURES.twelveData.gpwSpot))
      .delay(150);

    const timeoutTd = new TwelveDataProvider({
      apiKey: leakedTrap,
      timeoutMs: 25,
      dispatcher: mockAgent,
    });
    try {
      await timeoutTd.spot("equity:XWAR:CDR", "PLN");
      expect.fail("Expected timeout error");
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      const dErr = err as DomainError;
      expect(dErr.statusCode).toBe(504);
      expect(dErr.code).toBe("MARKET_PROVIDER_TIMEOUT");
      expect(dErr.message).not.toContain(leakedTrap);
    } finally {
      await mockAgent.close();
    }

    // Invalid DTO (negative close price)
    const badDtoTd = new TwelveDataProvider({
      apiKey: "td-key",
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify(MARKET_FIXTURES.twelveData.invalidDto),
      }),
    });
    await expect(
      badDtoTd.history("equity:XWAR:CDR", "PLN", "2026-01-08", "2026-01-09"),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DomainError && err.statusCode === 502,
    );
  });

  it("gates HTTP quote routes behind investments_net_worth, skips provider refresh on viewActive=false, enforces viewer RBAC & RLS isolation on CSV EOD import, and matches OpenAPI", async () => {
    clearInFlightQuoteState();

    const origin = "http://localhost:3307";
    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    let spotFetchCount = 0;
    let historyFetchCount = 0;
    const mockEquityProvider: PriceProvider = {
      async spot(instrument, currency) {
        spotFetchCount += 1;
        return {
          instrument,
          currency,
          value: { n: 18455n, d: 100n },
          at: "2026-01-09T16:05:00.000Z",
          source: "twelvedata",
          basis: "raw",
        };
      },
      async history(instrument, currency, from, to) {
        historyFetchCount += 1;
        return [
          {
            instrument,
            currency,
            value: { n: 18200n, d: 100n },
            at: `${from}T16:05:00.000Z`,
            source: "twelvedata",
            basis: "raw",
          },
        ];
      },
    };

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      scopePool: appPool,
      workerPool,
      verifyMigrations: false,
      rateLimit: false,
      quoteProviders: {
        equity: mockEquityProvider,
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

    try {
      const signUpUser = async (name: string) => {
        const email = `m3-07-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
        const password = `QuotePass!-${crypto.randomBytes(6).toString("hex")}`;
        const su = await app.inject({
          method: "POST",
          url: "/api/auth/sign-up/email",
          headers: { origin, "content-type": "application/json" },
          payload: { name, email, password },
        });
        expect(su.statusCode).toBe(200);
        const jar = extractSetCookies(su.headers["set-cookie"]);
        const userId = (su.json() as { user: { id: string } }).user.id;
        const csrfRes = await app.inject({
          method: "GET",
          url: "/api/security/csrf",
          headers: { cookie: toCookieHeader(jar) },
        });
        for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
          jar.set(k, v);
        }
        const { csrfToken } = csrfRes.json() as { csrfToken: string };
        const wsRes = await app.inject({
          method: "GET",
          url: "/api/v1/workspaces",
          headers: { cookie: toCookieHeader(jar) },
        });
        const workspaceId = (wsRes.json() as { activeWorkspaceId: string })
          .activeWorkspaceId;
        return {
          userId,
          email,
          workspaceId,
          cookie: toCookieHeader(jar),
          csrfToken,
        };
      };

      const ownerA = await signUpUser("Owner A");
      const ownerB = await signUpUser("Owner B");

      // 1. Disabled investments_net_worth module -> 403 MODULE_DISABLED on all quote routes, 0 provider calls
      const disabledSpot = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XWAR:CDR&currency=PLN",
        headers: { cookie: ownerA.cookie },
      });
      expect(disabledSpot.statusCode).toBe(403);
      expect((disabledSpot.json() as { code: string }).code).toBe("MODULE_DISABLED");

      const disabledCsv = await app.inject({
        method: "POST",
        url: "/api/v1/quotes/import-csv",
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { csvText: MARKET_FIXTURES.csvEodSample },
      });
      expect(disabledCsv.statusCode).toBe(403);
      expect((disabledCsv.json() as { code: string }).code).toBe("MODULE_DISABLED");
      expect(spotFetchCount).toBe(0);

      // Enable investments_net_worth for Owner A & Owner B
      for (const u of [ownerA, ownerB]) {
        const modRes = await app.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: {
            origin,
            cookie: u.cookie,
            "x-csrf-token": u.csrfToken,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: { enabledModules: ["investments_net_worth"] },
        });
        expect(modRes.statusCode).toBe(200);
      }

      // 2. Active-view gating: viewActive=false skips external fetch even on cache miss
      const inactiveSpot = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XWAR:VIEW_TEST&currency=PLN&mic=XWAR&viewActive=false",
        headers: { cookie: ownerA.cookie },
      });
      expect(inactiveSpot.statusCode).toBe(200);
      expect(inactiveSpot.json()).toMatchObject({
        refreshSkipped: true,
        fromCache: true,
        quote: null,
      });
      expect(spotFetchCount).toBe(0);

      // Active view triggers fetch & caches in shared market_quotes
      const activeSpot = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XWAR:VIEW_TEST&currency=PLN&mic=XWAR&viewActive=true",
        headers: { cookie: ownerA.cookie },
      });
      expect(activeSpot.statusCode).toBe(200);
      expect(activeSpot.json()).toMatchObject({
        refreshSkipped: false,
        quote: {
          instrument: "equity:XWAR:VIEW_TEST",
          currency: "PLN",
          value: { n: "3691", d: "20" },
          decimalPrice: "184.55",
        },
      });
      expect(spotFetchCount).toBe(1);

      // Subsequent inactive view reads cached quote with 0 extra fetches
      const inactiveAfter = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XWAR:VIEW_TEST&currency=PLN&mic=XWAR&viewActive=false",
        headers: { cookie: ownerA.cookie },
      });
      expect(inactiveAfter.statusCode).toBe(200);
      expect(inactiveAfter.json()).toMatchObject({
        refreshSkipped: true,
        fromCache: true,
        quote: {
          value: { n: "3691", d: "20" },
          decimalPrice: "184.55",
        },
      });
      expect(spotFetchCount).toBe(1);

      // History inactive view skips refresh too
      const inactiveHist = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/history?kind=equity&instrument=equity:XWAR:HIST_GATE&currency=PLN&mic=XWAR&from=2026-01-05&to=2026-01-06&viewActive=false",
        headers: { cookie: ownerA.cookie },
      });
      expect(inactiveHist.statusCode).toBe(200);
      expect(inactiveHist.json()).toMatchObject({
        refreshSkipped: true,
        quotes: [],
      });
      expect(historyFetchCount).toBe(0);

      // 3. Controlled CSV EOD import: Owner A uploads CSV -> persisted ONLY in A's byok_market_quotes
      const importRes = await app.inject({
        method: "POST",
        url: "/api/v1/quotes/import-csv",
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { csvText: MARKET_FIXTURES.csvEodSample },
      });
      expect(importRes.statusCode).toBe(201);
      const imported = importRes.json() as {
        source: string;
        importedCount: number;
        quotes: Array<{ instrument: string; decimalPrice: string }>;
      };
      expect(imported.source).toBe("manual_csv");
      expect(imported.importedCount).toBe(4);
      expect(imported.quotes[0]!.decimalPrice).toBe("184.551234567890123456");

      // Owner A reads their manual_csv history
      const ownerARead = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/history?kind=equity&instrument=equity:XWAR:CDR&currency=PLN&mic=XWAR&from=2026-01-05&to=2026-01-06&source=manual_csv",
        headers: { cookie: ownerA.cookie },
      });
      expect(ownerARead.statusCode).toBe(200);
      expect((ownerARead.json() as { quotes: unknown[] }).quotes).toHaveLength(2);

      // Owner B MUST NOT see Owner A's uploaded CSV quotes (RLS isolation) and shared market_quotes MUST NOT contain manual_csv
      const ownerBRead = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/history?kind=equity&instrument=equity:XWAR:CDR&currency=PLN&mic=XWAR&from=2026-01-05&to=2026-01-06&source=manual_csv",
        headers: { cookie: ownerB.cookie },
      });
      expect(ownerBRead.statusCode).toBe(200);
      expect((ownerBRead.json() as { quotes: unknown[] }).quotes).toEqual([]);

      const sharedCsvRows = await adminPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.market_quotes WHERE source = 'manual_csv'`,
      );
      expect(Number(sharedCsvRows.rows[0]!.cnt)).toBe(0);

      // Re-importing updated CSV via fileBase64 creates revision 2 cleanly for Owner A
      const csvUpdateB64 = Buffer.from(
        "day,instrument,currency,price,basis\n2026-01-05,equity:XWAR:CDR,PLN,186.2500,raw\n",
        "utf8",
      ).toString("base64");
      const reimportRes = await app.inject({
        method: "POST",
        url: "/api/v1/quotes/import-csv",
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { fileBase64: csvUpdateB64 },
      });
      expect(reimportRes.statusCode).toBe(201);
      expect(reimportRes.json()).toMatchObject({
        supersededCount: 1,
        importedCount: 1,
        quotes: [
          {
            instrument: "equity:XWAR:CDR",
            revision: 2,
            decimalPrice: "186.25",
          },
        ],
      });

      // Route surfaces rawPriceGap + splitAdjustmentDetected cleanly on adjusted-only equity history,
      // and falls back to caller's scoped manual_csv (isolated from other tenants) on 403 XWAR entitlement denial
      const splitAnd403Provider = new TwelveDataProvider({
        apiKey: "td-test",
        httpGet: async (url) => {
          if (url.includes("mic_code=XWAR")) {
            return {
              status: 403,
              text: JSON.stringify(MARKET_FIXTURES.twelveData.error403Entitlement),
            };
          }
          return {
            status: 200,
            text: JSON.stringify(MARKET_FIXTURES.twelveData.usHistorySplitAdjusted),
          };
        },
      });
      const splitGapApp = await buildServer({
        logger: false,
        staticDir: false,
        pool: appPool,
        scopePool: appPool,
        workerPool,
        verifyMigrations: false,
        rateLimit: false,
        quoteProviders: { equity: splitAnd403Provider },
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
      try {
        const splitHistRes = await splitGapApp.inject({
          method: "GET",
          url: "/api/v1/quotes/history?kind=equity&instrument=equity:XNAS:NVDA&currency=USD&mic=XNAS&from=2026-01-07&to=2026-01-08",
          headers: { cookie: ownerA.cookie },
        });
        expect(splitHistRes.statusCode).toBe(200);
        expect(splitHistRes.json()).toMatchObject({
          rawPriceGap: true,
          splitAdjustmentDetected: true,
          quotes: [],
          missingDays: ["2026-01-07", "2026-01-08"],
        });

        // Owner A hits 403 on XWAR -> falls back strictly to A's own manual_csv quotes
        const aFallbackRes = await splitGapApp.inject({
          method: "GET",
          url: "/api/v1/quotes/history?kind=equity&instrument=equity:XWAR:CDR&currency=PLN&mic=XWAR&from=2026-01-05&to=2026-01-06",
          headers: { cookie: ownerA.cookie },
        });
        expect(aFallbackRes.statusCode).toBe(200);
        expect(aFallbackRes.json()).toMatchObject({
          entitlementMissing: true,
          cacheScope: "manual_csv",
          quotes: [
            { effectiveDay: "2026-01-05", decimalPrice: "186.25" },
            { effectiveDay: "2026-01-06", decimalPrice: "185.125" },
          ],
        });

        // Owner B hits 403 on XWAR -> gets entitlementMissing: true and ZERO quotes (never sees A's CSV!)
        const bDeniedRes = await splitGapApp.inject({
          method: "GET",
          url: "/api/v1/quotes/history?kind=equity&instrument=equity:XWAR:CDR&currency=PLN&mic=XWAR&from=2026-01-05&to=2026-01-06",
          headers: { cookie: ownerB.cookie },
        });
        expect(bDeniedRes.statusCode).toBe(200);
        expect(bDeniedRes.json()).toMatchObject({
          entitlementMissing: true,
          quotes: [],
          missingDays: ["2026-01-05", "2026-01-06"],
        });
      } finally {
        await splitGapApp.close().catch(() => undefined);
      }

      // Reject invalid CSV basis / non-positive price with 422
      const badCsvRes = await app.inject({
        method: "POST",
        url: "/api/v1/quotes/import-csv",
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          csvText:
            "day,instrument,currency,price,basis\n2026-01-05,equity:XWAR:CDR,PLN,100,bogus\n",
        },
      });
      expect(badCsvRes.statusCode).toBe(422);

      // 4. Viewer role can read spot/history (200) but CANNOT import CSV (403)
      const viewer = await signUpUser("Household Viewer");
      await authPool.query(
        `UPDATE auth."user" SET "emailVerified" = true WHERE id = ANY($1::uuid[])`,
        [[ownerA.userId, viewer.userId]],
      );
      const hh = await createHouseholdWorkspace(
        ownerA.userId,
        {
          name: "Quote Viewer Household",
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
          country: "PL",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const inv = await invite(hh.ctx, viewer.email, "viewer", {
        pool: appPool,
        auditDb: auditPool,
      });
      await acceptInvite(viewer.userId, inv, {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
      });
      await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/switch",
        headers: {
          origin,
          cookie: viewer.cookie,
          "x-csrf-token": viewer.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { workspaceId: hh.ctx.workspace_id },
      });

      // Enable module in household workspace via ownerA switched to household
      await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/switch",
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { workspaceId: hh.ctx.workspace_id },
      });
      const modHhRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "x-workspace-id": hh.ctx.workspace_id,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { enabledModules: ["investments_net_worth"] },
      });
      expect(modHhRes.statusCode).toBe(200);

      const viewerSpot = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XWAR:VIEW_TEST&currency=PLN&mic=XWAR&viewActive=false",
        headers: {
          cookie: viewer.cookie,
          "x-workspace-id": hh.ctx.workspace_id,
        },
      });
      expect(viewerSpot.statusCode).toBe(200);

      const viewerCsvImport = await app.inject({
        method: "POST",
        url: "/api/v1/quotes/import-csv",
        headers: {
          origin,
          cookie: viewer.cookie,
          "x-csrf-token": viewer.csrfToken,
          "x-workspace-id": hh.ctx.workspace_id,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { csvText: MARKET_FIXTURES.csvEodSample },
      });
      expect(viewerCsvImport.statusCode).toBe(403);
    } finally {
      await app.close().catch(() => undefined);
    }
  }, 60_000);

  it("supports CRYPTO MIC, canonicalizes and validates CSV EOD instruments, rejects conflicting MICs, preserves splitAdjustmentDetected on raw series, and filters inactive cache reads by license_tier/interval/visibility", async () => {
    clearInFlightQuoteState();

    const origin = "http://localhost:3308";
    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    const cgProvider = new CoinGeckoProvider({
      apiKey: "cg-route-secret",
      tier: "demo",
      now: () => "2026-01-10T10:00:00.000Z",
      httpGet: async (url) => {
        if (url.includes("/simple/price")) {
          return {
            status: 200,
            text: MARKET_FIXTURES.coinGecko.simplePriceText,
          };
        }
        return {
          status: 200,
          text: MARKET_FIXTURES.coinGecko.marketChartRangePepeText,
        };
      },
    });

    const rawSplitTd = new TwelveDataProvider({
      apiKey: "td-route-split-secret",
      now: () => "2026-01-10T10:00:00.000Z",
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify(MARKET_FIXTURES.twelveData.usHistoryRawWithSplit),
      }),
    });

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      scopePool: appPool,
      workerPool,
      verifyMigrations: false,
      rateLimit: false,
      quoteProviders: {
        crypto: cgProvider,
        equity: rawSplitTd,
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

    try {
      const email = `m3-07-fix-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `QuoteFix!-${crypto.randomBytes(6).toString("hex")}`;
      const su = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin, "content-type": "application/json" },
        payload: { name: "Fix Verifier", email, password },
      });
      expect(su.statusCode).toBe(200);
      const jar = extractSetCookies(su.headers["set-cookie"]);
      const csrfRes = await app.inject({
        method: "GET",
        url: "/api/security/csrf",
        headers: { cookie: toCookieHeader(jar) },
      });
      for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
        jar.set(k, v);
      }
      const cookie = toCookieHeader(jar);
      const { csrfToken } = csrfRes.json() as { csrfToken: string };

      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin,
          cookie,
          "x-csrf-token": csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { enabledModules: ["investments_net_worth"] },
      });
      expect(modRes.statusCode).toBe(200);

      // 1. CRYPTO MIC accepted on GET /quotes/spot & /history and CSV import (mic column & defaultMic)
      const cryptoSpot = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/spot?kind=crypto&instrument=crypto:pepe&currency=USD&mic=CRYPTO",
        headers: { cookie },
      });
      expect(cryptoSpot.statusCode).toBe(200);
      expect(cryptoSpot.json()).toMatchObject({
        kind: "crypto",
        canonicalInstrument: "crypto:pepe",
        quote: {
          instrument: "crypto:pepe",
          mic: "CRYPTO",
          currency: "USD",
          decimalPrice: "0.0000184321987654321",
        },
      });

      const cryptoHist = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/history?kind=crypto&instrument=crypto:pepe&currency=USD&mic=CRYPTO&from=2026-01-04&to=2026-01-06",
        headers: { cookie },
      });
      expect(cryptoHist.statusCode).toBe(200);
      expect(cryptoHist.json()).toMatchObject({
        kind: "crypto",
        canonicalInstrument: "crypto:pepe",
        quotes: [
          { effectiveDay: "2026-01-04", mic: "CRYPTO" },
          { effectiveDay: "2026-01-05", mic: "CRYPTO" },
          { effectiveDay: "2026-01-06", mic: "CRYPTO" },
        ],
      });

      const csvWithCryptoMic = await app.inject({
        method: "POST",
        url: "/api/v1/quotes/import-csv",
        headers: {
          origin,
          cookie,
          "x-csrf-token": csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          csvText:
            "day,instrument,currency,price,basis,mic\n2026-01-05,solana,USD,188.50,raw,CRYPTO\n",
        },
      });
      expect(csvWithCryptoMic.statusCode).toBe(201);
      expect(csvWithCryptoMic.json()).toMatchObject({
        importedCount: 1,
        quotes: [{ instrument: "crypto:solana", mic: "CRYPTO" }],
      });

      const csvWithDefaultCryptoMic = await app.inject({
        method: "POST",
        url: "/api/v1/quotes/import-csv",
        headers: {
          origin,
          cookie,
          "x-csrf-token": csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          defaultMic: "CRYPTO",
          csvText:
            "day,instrument,currency,price,basis\n2026-01-06,cardano,USD,1.12,raw\n",
        },
      });
      expect(csvWithDefaultCryptoMic.statusCode).toBe(201);
      expect(csvWithDefaultCryptoMic.json()).toMatchObject({
        importedCount: 1,
        quotes: [{ instrument: "crypto:cardano", mic: "CRYPTO" }],
      });

      // Equity MUST reject CRYPTO MIC
      const equityCryptoMic = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/spot?kind=equity&instrument=CDR&currency=PLN&mic=CRYPTO",
        headers: { cookie },
      });
      expect(equityCryptoMic.statusCode).toBe(422);

      // 2. CSV EOD canonicalization & validation across all asset kinds
      const canonicalCsvImport = await app.inject({
        method: "POST",
        url: "/api/v1/quotes/import-csv",
        headers: {
          origin,
          cookie,
          "x-csrf-token": csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          csvText: [
            "day,instrument,currency,price,basis,mic",
            "2026-01-05,equity:GPW:ale,PLN,31.25,raw,",
            "2026-01-06,equity:xwar:ale,PLN,32.10,raw,",
            "2026-01-05,pko,PLN,64.50,raw,GPW",
            "2026-01-05,metal:xau,USD,2650.5,raw,",
            "2026-01-05,goldPL:xau,PLN,348.19,fixing,",
          ].join("\n"),
        },
      });
      expect(canonicalCsvImport.statusCode).toBe(201);
      expect(canonicalCsvImport.json()).toMatchObject({
        importedCount: 5,
        quotes: [
          { instrument: "equity:XWAR:ALE", mic: "XWAR" },
          { instrument: "equity:XWAR:ALE", mic: "XWAR" },
          { instrument: "equity:XWAR:PKO", mic: "XWAR" },
          { instrument: "metal:XAU", mic: "" },
          { instrument: "goldPL:XAU", mic: "" },
        ],
      });

      const readCanonicalEquityCsv = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/history?kind=equity&instrument=equity:XWAR:ALE&currency=PLN&from=2026-01-05&to=2026-01-06&source=manual_csv",
        headers: { cookie },
      });
      expect(readCanonicalEquityCsv.statusCode).toBe(200);
      expect(readCanonicalEquityCsv.json()).toMatchObject({
        canonicalInstrument: "equity:XWAR:ALE",
        quotes: [
          { effectiveDay: "2026-01-05", decimalPrice: "31.25" },
          { effectiveDay: "2026-01-06", decimalPrice: "32.1" },
        ],
      });

      const readCanonicalMetalCsv = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/history?kind=metal&instrument=metal:XAU&currency=USD&from=2026-01-05&to=2026-01-05&source=manual_csv",
        headers: { cookie },
      });
      expect(readCanonicalMetalCsv.statusCode).toBe(200);
      expect((readCanonicalMetalCsv.json() as { quotes: unknown[] }).quotes).toHaveLength(1);

      // Invalid crypto ticker / uppercase display name / conflicting CSV mic -> 422
      for (const badCsv of [
        "day,instrument,currency,price,basis\n2026-01-05,crypto:PEPE,USD,0.000018,raw\n",
        "day,instrument,currency,price,basis\n2026-01-05,crypto:Pepe Coin,USD,0.000018,raw\n",
        "day,instrument,currency,price,basis,mic\n2026-01-05,Pepe,USD,0.000018,raw,CRYPTO\n",
        "day,instrument,currency,price,basis,mic\n2026-01-05,equity:XWAR:CDR,PLN,180,raw,XNYS\n",
        "day,instrument,currency,price,basis,mic\n2026-01-05,metal:XAU,USD,2650,raw,XWAR\n",
      ]) {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/quotes/import-csv",
          headers: {
            origin,
            cookie,
            "x-csrf-token": csrfToken,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: { csvText: badCsv },
        });
        expect(res.statusCode).toBe(422);
      }

      // 3. GET /quotes/history surfaces splitAdjustmentDetected: true on raw split series
      const rawSplitLive = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/history?kind=equity&instrument=equity:XNAS:NVDA&currency=USD&mic=XNAS&from=2026-01-07&to=2026-01-08",
        headers: { cookie },
      });
      expect(rawSplitLive.statusCode).toBe(200);
      expect(rawSplitLive.json()).toMatchObject({
        canonicalInstrument: "equity:XNAS:NVDA",
        rawPriceGap: false,
        splitAdjustmentDetected: true,
        fromCache: false,
        quotes: [
          { effectiveDay: "2026-01-07", basis: "raw", decimalPrice: "1200" },
          { effectiveDay: "2026-01-08", basis: "raw", decimalPrice: "121" },
        ],
      });

      const rawSplitCachedInactive = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/history?kind=equity&instrument=equity:XNAS:NVDA&currency=USD&mic=XNAS&from=2026-01-07&to=2026-01-08&viewActive=false",
        headers: { cookie },
      });
      expect(rawSplitCachedInactive.statusCode).toBe(200);
      expect(rawSplitCachedInactive.json()).toMatchObject({
        canonicalInstrument: "equity:XNAS:NVDA",
        rawPriceGap: false,
        splitAdjustmentDetected: true,
        fromCache: true,
        refreshSkipped: true,
        quotes: [
          { effectiveDay: "2026-01-07", basis: "raw", decimalPrice: "1200" },
          { effectiveDay: "2026-01-08", basis: "raw", decimalPrice: "121" },
        ],
      });

      // 4. Conflicting query MIC rejected with 422
      for (const badUrl of [
        "/api/v1/quotes/spot?kind=equity&instrument=equity:XWAR:CDR&currency=PLN&mic=XNYS",
        "/api/v1/quotes/history?kind=equity&instrument=equity:XWAR:CDR&currency=PLN&mic=XNYS&from=2026-01-05&to=2026-01-06",
        "/api/v1/quotes/spot?kind=crypto&instrument=crypto:bitcoin&currency=USD&mic=XWAR",
        "/api/v1/quotes/spot?kind=metal&instrument=metal:XAU&currency=USD&mic=XWAR",
      ]) {
        const res = await app.inject({
          method: "GET",
          url: badUrl,
          headers: { cookie },
        });
        expect(res.statusCode).toBe(422);
      }

      // 5. viewActive=false cache isolation: never mix 1day into spot or duplicate days across license_tier
      const testTierSrc = "tier_isolation_src";
      await workerPool.query(
        `INSERT INTO public.market_quotes
           (source, license_tier, instrument, mic, currency, basis, interval, effective_day, quoted_at, value_n, value_d, revision, is_current, delayed_seconds, fetched_at)
         VALUES
           ($1, 'public', 'equity:XWAR:TIER_ISO', 'XWAR', 'PLN', 'raw', '1day', '2026-01-05', '2026-01-05T16:05:00Z', 190, 1, 1, true, 0, '2026-01-05T16:05:00Z'),
           ($1, 'paid',   'equity:XWAR:TIER_ISO', 'XWAR', 'PLN', 'raw', '1day', '2026-01-05', '2026-01-05T16:05:00Z', 195, 1, 1, true, 0, '2026-01-05T16:05:00Z'),
           ($1, 'paid',   'equity:XWAR:TIER_ISO', 'XWAR', 'PLN', 'raw', 'spot', '2026-01-05', '2026-01-05T16:10:00Z', 205, 1, 1, true, 0, '2026-01-05T16:10:00Z')`,
        [testTierSrc],
      );

      // Using default-tier provider (rawSplitTd has licenseTier="byok") -> seed 'byok' vs 'paid' too,
      // AND test default mock ('public') in a tiny server or check 'byok' isolation directly!
      // Insert 'byok' 1day row ONLY (no 'byok' spot row yet) -> viewActive=false spot MUST return null!
      await workerPool.query(
        `INSERT INTO public.market_quotes
           (source, license_tier, instrument, mic, currency, basis, interval, effective_day, quoted_at, value_n, value_d, revision, is_current, delayed_seconds, fetched_at)
         VALUES
           ($1, 'byok', 'equity:XWAR:TIER_ISO', 'XWAR', 'PLN', 'raw', '1day', '2026-01-05', '2026-01-05T16:05:00Z', 191, 1, 1, true, 0, '2026-01-05T16:05:00Z')`,
        [testTierSrc],
      );

      const spotMustNotSee1day = await app.inject({
        method: "GET",
        url: `/api/v1/quotes/spot?kind=equity&instrument=equity:XWAR:TIER_ISO&currency=PLN&mic=XWAR&source=${testTierSrc}&viewActive=false`,
        headers: { cookie },
      });
      expect(spotMustNotSee1day.statusCode).toBe(200);
      expect(spotMustNotSee1day.json()).toMatchObject({
        refreshSkipped: true,
        quote: null,
      });

      const histSingleTierOnly = await app.inject({
        method: "GET",
        url: `/api/v1/quotes/history?kind=equity&instrument=equity:XWAR:TIER_ISO&currency=PLN&mic=XWAR&source=${testTierSrc}&from=2026-01-05&to=2026-01-05&viewActive=false`,
        headers: { cookie },
      });
      expect(histSingleTierOnly.statusCode).toBe(200);
      expect(histSingleTierOnly.json()).toMatchObject({
        refreshSkipped: true,
        quotes: [{ effectiveDay: "2026-01-05", decimalPrice: "191", interval: "1day" }],
      });

      await workerPool.query(
        `INSERT INTO public.market_quotes
           (source, license_tier, instrument, mic, currency, basis, interval, effective_day, quoted_at, value_n, value_d, revision, is_current, delayed_seconds, fetched_at)
         VALUES
           ($1, 'byok', 'equity:XWAR:TIER_ISO', 'XWAR', 'PLN', 'raw', 'spot', '2026-01-05', '2026-01-05T16:15:00Z', 200, 1, 1, true, 0, '2026-01-05T16:15:00Z')`,
        [testTierSrc],
      );
      const spotMatchesTierAndInterval = await app.inject({
        method: "GET",
        url: `/api/v1/quotes/spot?kind=equity&instrument=equity:XWAR:TIER_ISO&currency=PLN&mic=XWAR&source=${testTierSrc}&viewActive=false`,
        headers: { cookie },
      });
      expect(spotMatchesTierAndInterval.statusCode).toBe(200);
      expect(spotMatchesTierAndInterval.json()).toMatchObject({
        refreshSkipped: true,
        quote: { decimalPrice: "200", interval: "spot" },
      });

      // 6. Manual CSV history deduplicates deterministically across private & shared when visibility omitted
      for (const entry of [
        { visibility: "shared", price: "100.00" },
        { visibility: "private", price: "123.45" },
      ] as const) {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/quotes/import-csv",
          headers: {
            origin,
            cookie,
            "x-csrf-token": csrfToken,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: {
            visibility: entry.visibility,
            csvText: `day,instrument,currency,price,basis\n2026-01-05,equity:XWAR:DUP_VIS,PLN,${entry.price},raw\n`,
          },
        });
        expect(res.statusCode).toBe(201);
      }

      const dedupedCsvHist = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/history?kind=equity&instrument=equity:XWAR:DUP_VIS&currency=PLN&from=2026-01-05&to=2026-01-05&source=manual_csv",
        headers: { cookie },
      });
      expect(dedupedCsvHist.statusCode).toBe(200);
      expect(dedupedCsvHist.json()).toMatchObject({
        quotes: [{ effectiveDay: "2026-01-05", decimalPrice: "123.45" }],
      });
    } finally {
      await app.close().catch(() => undefined);
    }
  }, 60_000);
});
