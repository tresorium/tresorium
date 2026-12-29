import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildChartSeriesPoints,
  buildMetalsErrorKey,
  buildMetalsOverviewQueryParams,
  extractApiErrorCode,
  formatDecimalText,
  hexOrRgbWithAlpha,
  resolveMetalsOverviewViewActive,
  resolveMetalsPollIntervalMs,
} from "../../apps/web/src/features/metalsChartUtils.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import type { MetalsOverviewResponseDto } from "../../packages/contracts/src/http.js";
import { buildOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import type {
  Currency,
  Day,
  Id,
  Instant,
  PriceProvider,
  Quote,
  Ratio,
} from "../../packages/core/src/index.js";
import { ValidationError } from "../../packages/core/src/index.js";
import {
  formatRatioDecimalText,
  gramsToTroyOunces,
  METAL_DISPLAY_UNITS,
  METAL_FORMS,
  metalValue,
  parsePositiveDecimalToRatio,
  percentTextToSpreadBps,
  PRECIOUS_METAL_CODES,
  priceMetalLot,
  pureGrams,
  quotePricePerGramMinor,
  TROY_OUNCE_GRAMS,
  troyOuncesToGrams,
} from "../../packages/core/src/wealth/metals.js";
import { migrate } from "../../packages/db/src/index.js";
import {
  computeSpotTtlSeconds,
  isMarketSessionOpen,
  spotQuote,
} from "../../packages/providers/src/quotes.js";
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

describe("M3-09 · price_pure_weight_once (exact rational pure weight & single final rounding)", () => {
  it("prices 10 g at 999.9‰, 1000n/g with 2% buyback spread to exact 9799n (single rounding at the end)", () => {
    const grossGrams: Ratio = { n: 10n, d: 1n };
    const purityPerMille: Ratio = { n: 9999n, d: 10n };
    const minorPerGram: Ratio = { n: 1000n, d: 1n };
    const spreadBps = 200n; // 2.00%

    const value = metalValue(grossGrams, purityPerMille, minorPerGram, spreadBps);
    expect(value).toBe(9799n);

    // Pure mass is computed ONCE as an exact reduced rational: 10 * 999.9 / 1000 = 9999 / 1000 g (9.999 g)
    const pure = pureGrams(grossGrams, purityPerMille);
    expect(pure).toEqual({ n: 9999n, d: 1000n });
    expect(formatRatioDecimalText(pure, 12)).toBe("9.999");

    // Verify zero intermediate rounding vs double-rounding divergence:
    // 10 g * 999.9‰ = 9.999 g, at 105n/g, 49% spread (4900 bps):
    // Exact = 9.999 * 105 * 0.51 = 535.44645 -> 535n (if spot rounded first: 1050 * 0.51 = 535.5 -> 536n)
    const singleRounded = metalValue(
      { n: 10n, d: 1n },
      { n: 9999n, d: 10n },
      { n: 105n, d: 1n },
      4900n,
    );
    expect(singleRounded).toBe(535n);
  });

  it("uses exact NIST Handbook 133 constant 1 t oz = 31.1034768 g for lossless g <-> oz conversion", () => {
    expect(PRECIOUS_METAL_CODES).toEqual(["XAU", "XAG", "XPT", "XPD"]);
    expect(METAL_FORMS).toEqual(["coin", "bar", "other"]);
    expect(METAL_DISPLAY_UNITS).toEqual(["g", "oz"]);
    expect(TROY_OUNCE_GRAMS).toEqual({ n: 311034768n, d: 10000000n });

    const oneOzInGrams = troyOuncesToGrams({ n: 1n, d: 1n });
    expect(oneOzInGrams).toEqual({ n: 19439673n, d: 625000n });
    expect(oneOzInGrams.n * TROY_OUNCE_GRAMS.d).toBe(
      TROY_OUNCE_GRAMS.n * oneOzInGrams.d,
    );
    expect(formatRatioDecimalText(oneOzInGrams, 10)).toBe("31.1034768");

    const backToOz = gramsToTroyOunces(oneOzInGrams);
    expect(backToOz).toEqual({ n: 1n, d: 1n });

    // 1 oz Krugerrand: 33.93 g gross at 916.7‰ -> pure mass computed once without float drift
    const krugGross = parsePositiveDecimalToRatio("33.93");
    const krugPurity = parsePositiveDecimalToRatio("916.7");
    const krugPure = pureGrams(krugGross, krugPurity);
    expect(krugPure).toEqual({ n: 31103631n, d: 1000000n });
    expect(percentTextToSpreadBps("2.5")).toBe(250n);
  });

  it("preserves exact stored gross & pure mass identically across g/oz unit and PLN/USD currency toggles", () => {
    const lot = {
      id: "00000000-0000-4000-8000-000000000001",
      metalCode: "XAU" as const,
      name: "1 oz Austrian Philharmonic",
      form: "coin" as const,
      units: 2,
      grossGramsPerUnit: troyOuncesToGrams({ n: 1n, d: 1n }),
      purityPerMille: { n: 9999n, d: 10n },
      acquiredOn: "2026-01-10",
      costMinor: 2000000n,
      costCurrency: "PLN",
      spreadBps: 200n,
    };

    const usdPerOzQuote: Quote = {
      instrument: "metal:XAU",
      currency: "USD",
      value: { n: 265050n, d: 100n },
      at: "2026-02-01T12:00:00.000Z",
      source: "metalpriceapi",
      basis: "raw",
    };

    const usdToPlnFx: Quote = {
      instrument: "USD/PLN",
      currency: "PLN",
      value: { n: 400n, d: 100n },
      at: "2026-02-01T12:00:00.000Z",
      source: "ecb:exr",
      basis: "fixing",
    };

    const plnToUsdFx: Quote = {
      instrument: "PLN/USD",
      currency: "USD",
      value: { n: 25n, d: 100n },
      at: "2026-02-01T12:00:00.000Z",
      source: "ecb:exr",
      basis: "fixing",
    };

    const minorPerGramPln = quotePricePerGramMinor({
      quoteValue: usdPerOzQuote.value,
      quoteCurrency: usdPerOzQuote.currency,
      quoteUnit: "oz",
      targetCurrency: "PLN",
      fxQuote: usdToPlnFx,
    });
    const minorPerGramUsd = quotePricePerGramMinor({
      quoteValue: usdPerOzQuote.value,
      quoteCurrency: usdPerOzQuote.currency,
      quoteUnit: "oz",
      targetCurrency: "USD",
    });

    const valPlnG = priceMetalLot(lot, {
      targetCurrency: "PLN",
      displayUnit: "g",
      minorPerGram: minorPerGramPln,
    });
    const valPlnOz = priceMetalLot(lot, {
      targetCurrency: "PLN",
      displayUnit: "oz",
      minorPerGram: minorPerGramPln,
    });
    const valUsdOz = priceMetalLot(lot, {
      targetCurrency: "USD",
      displayUnit: "oz",
      minorPerGram: minorPerGramUsd,
      costFxQuote: plnToUsdFx,
    });
    const valUsdG = priceMetalLot(lot, {
      targetCurrency: "USD",
      displayUnit: "g",
      minorPerGram: minorPerGramUsd,
      costFxQuote: plnToUsdFx,
    });

    expect(valPlnG.totalGrossGrams).toEqual(valPlnOz.totalGrossGrams);
    expect(valPlnG.totalGrossGrams).toEqual(valUsdOz.totalGrossGrams);
    expect(valPlnG.totalGrossGrams).toEqual(valUsdG.totalGrossGrams);

    expect(valPlnG.pureGrams).toEqual(valPlnOz.pureGrams);
    expect(valPlnG.pureGrams).toEqual(valUsdOz.pureGrams);
    expect(valPlnG.pureGrams).toEqual(valUsdG.pureGrams);

    expect(valPlnG.pureTroyOunces).toEqual(valPlnOz.pureTroyOunces);
    expect(valPlnG.pureTroyOunces).toEqual(valUsdOz.pureTroyOunces);
    expect(valPlnG.pureTroyOunces).toEqual(valUsdG.pureTroyOunces);

    expect(valPlnG.spotMinor).toBe(valPlnOz.spotMinor);
    expect(valPlnG.buybackMinor).toBe(valPlnOz.buybackMinor);
    expect(valUsdG.spotMinor).toBe(valUsdOz.spotMinor);
    expect(valUsdG.buybackMinor).toBe(valUsdOz.buybackMinor);

    expect(valUsdOz.spotMinor).toBe(530047n);
    expect(valUsdOz.buybackMinor).toBe(519446n);
    expect(valPlnG.spotMinor).toBe(2120188n);
    expect(valPlnG.buybackMinor).toBe(2077784n);
    expect(valUsdOz.costInTargetMinor).toBe(500000n);
  });

  it("handles license-aware polling, hidden-tab pause, chart series sorting, and theme color normalization in metalsChartUtils", () => {
    expect(resolveMetalsOverviewViewActive("visible")).toBe("true");
    expect(resolveMetalsOverviewViewActive("hidden")).toBe("false");

    const qs = buildMetalsOverviewQueryParams({
      view: "all",
      unit: "oz",
      currency: "PLN",
      metal: "XAU",
      includeArchived: true,
      visibilityState: "hidden",
    });
    expect(qs.get("unit")).toBe("oz");
    expect(qs.get("currency")).toBe("PLN");
    expect(qs.get("metal")).toBe("XAU");
    expect(qs.get("viewActive")).toBe("false");
    expect(qs.get("includeArchived")).toBe("true");

    expect(resolveMetalsPollIntervalMs(3600, "visible")).toBe(3_600_000);
    expect(resolveMetalsPollIntervalMs(5, "visible")).toBe(15_000);
    expect(resolveMetalsPollIntervalMs(3600, "hidden")).toBeNull();
    expect(resolveMetalsPollIntervalMs(0, "visible")).toBeNull();

    const sorted = buildChartSeriesPoints([
      {
        day: "2026-03-15",
        quotedAt: "2026-03-15T10:00:00.000Z",
        unitPriceDecimal: "340.10",
        unitPriceMinor: "34010",
        source: "metalpriceapi",
        delayedSeconds: 60,
      },
      {
        day: "2026-03-14",
        quotedAt: "2026-03-14T23:59:59.000Z",
        unitPriceDecimal: "338.50",
        unitPriceMinor: "33850",
        source: "metalpriceapi",
        delayedSeconds: 60,
      },
      {
        day: "2026-03-15",
        quotedAt: "2026-03-15T12:00:00.000Z",
        unitPriceDecimal: "341.25",
        unitPriceMinor: "34125",
        source: "metalpriceapi",
        delayedSeconds: 60,
      },
    ]);
    expect(sorted).toEqual([
      { time: "2026-03-14", value: 338.5 },
      { time: "2026-03-15", value: 341.25 },
    ]);

    expect(hexOrRgbWithAlpha("#047857", 0.3, "fallback")).toBe(
      "rgba(4, 120, 87, 0.3)",
    );
    expect(hexOrRgbWithAlpha("#fff", 0.5, "fallback")).toBe(
      "rgba(255, 255, 255, 0.5)",
    );
    expect(formatDecimalText("31.103476800", "en-US", 2)).toBe("31.1034768");
    expect(
      extractApiErrorCode({
        code: "MODULE_DISABLED",
        message: "Disabled",
        requestId: "req-1",
      }),
    ).toBe("MODULE_DISABLED");
    expect(
      extractApiErrorCode({ error: { code: "CARD_SECRET_FORBIDDEN" } }),
    ).toBe("CARD_SECRET_FORBIDDEN");
    expect(extractApiErrorCode(null)).toBeUndefined();
    expect(
      buildMetalsErrorKey(
        extractApiErrorCode({ code: "MODULE_DISABLED" }),
        403,
      ),
    ).toBe("metals.errors.moduleDisabled");
    expect(
      buildMetalsErrorKey(
        extractApiErrorCode({ code: "CARD_SECRET_FORBIDDEN" }),
        422,
      ),
    ).toBe("metals.errors.cardSecretForbidden");
    expect(buildMetalsErrorKey(undefined, 404)).toBe("metals.errors.notFound");
  });

  it("keeps lightweight-charts strictly lazy-loaded inside Metals.tsx with zero inline style= or browser storage", () => {
    const rootDir = path.resolve(import.meta.dirname, "../..");
    const metalsTsx = fs.readFileSync(
      path.join(rootDir, "apps/web/src/features/Metals.tsx"),
      "utf8",
    );
    const metalsUtilsTs = fs.readFileSync(
      path.join(rootDir, "apps/web/src/features/metalsChartUtils.ts"),
      "utf8",
    );
    const mainTsx = fs.readFileSync(
      path.join(rootDir, "apps/web/src/main.tsx"),
      "utf8",
    );
    const dbSchemaTs = fs.readFileSync(
      path.join(rootDir, "packages/db/src/schema.ts"),
      "utf8",
    );

    expect(mainTsx).not.toMatch(/from\s+["']lightweight-charts["']/);
    expect(metalsUtilsTs).not.toMatch(/from\s+["']lightweight-charts["']/);
    expect(mainTsx).toMatch(/lazy\(\(\)\s*=>[\s\S]*Metals\.js/);

    expect(metalsTsx).toMatch(/from\s+["']lightweight-charts["']/);
    expect(metalsTsx).toContain("https://www.tradingview.com/");
    expect(metalsTsx).toContain("metals.chart.tradingViewNotice");
    expect(metalsTsx).toContain("metals.nbp.title");
    expect(metalsTsx).toContain("metal:${selectedMetal}");
    expect(metalsTsx).not.toContain("global:${selectedMetal}");
    expect(metalsTsx).toContain("extractApiErrorCode");
    expect(metalsTsx).toContain("<table");
    expect(metalsTsx).toContain('scope="col"');

    // Non-unique active index parity between Drizzle schema mirror and 025_metals.sql
    expect(dbSchemaTs).toContain('index("metal_lots_ws_scope_active_idx")');
    expect(dbSchemaTs).not.toContain('uniqueIndex("metal_lots_ws_scope_active_idx")');

    // CSP & zero-browser-storage hygiene guards
    expect(metalsTsx).not.toMatch(/\bstyle=/);
    expect(metalsTsx).not.toMatch(/\b(localStorage|sessionStorage|indexedDB)\b/);
    expect(metalsUtilsTs).not.toMatch(
      /\b(localStorage|sessionStorage|indexedDB)\b/,
    );
  });
});

describe("M3-09 · HTTP API, NBP Gold separation, g/oz & PLN/USD immutability, RLS isolation & OpenAPI parity", () => {
  let db: TestDatabase;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: ReturnType<typeof createKeyring>;
  let app: Awaited<ReturnType<typeof buildServer>>;

  const origin = "http://localhost:3309";
  const fixedNow = "2026-03-16T12:00:00.000Z" as Instant;
  const capturedLogs: string[] = [];
  const logStream = new Writable({
    write(chunk, _encoding, callback) {
      capturedLogs.push(chunk.toString("utf8"));
      callback();
    },
  });

  let metalSpotCalls = 0;
  let nbpGoldCalls = 0;

  const mockMetalProvider: PriceProvider & {
    source: string;
    licenseTier: string;
    delayedSeconds: number;
    commercialUseAllowed: boolean;
    attribution: string;
    unit: string;
  } = {
    source: "metalpriceapi",
    licenseTier: "free",
    delayedSeconds: 3600,
    commercialUseAllowed: false,
    attribution: "MetalpriceAPI (free tier non-commercial evaluation; attribution required)",
    unit: "oz",
    async spot(instrument: string, currency: Currency): Promise<Quote> {
      metalSpotCalls += 1;
      if (currency !== "USD") {
        throw new ValidationError(
          `Free MetalpriceAPI quotes strictly in USD, not ${currency}`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
      const code = instrument.replace(/^metal:/, "");
      const valueByMetal: Record<string, Ratio> = {
        XAU: { n: 265050n, d: 100n }, // $2,650.50 / t oz -> 10,602.00 PLN / t oz at 4.00 PLN/USD
        XAG: { n: 3200n, d: 100n },
        XPT: { n: 98000n, d: 100n },
        XPD: { n: 95000n, d: 100n },
      };
      return {
        instrument,
        currency,
        value: valueByMetal[code] ?? { n: 10000n, d: 100n },
        at: fixedNow,
        source: "metalpriceapi",
        basis: "raw",
      };
    },
    async history(
      instrument: string,
      currency: Currency,
      from: Day,
      to: Day,
    ): Promise<Quote[]> {
      if (currency !== "USD") {
        throw new ValidationError(
          `Free MetalpriceAPI history quotes strictly in USD, not ${currency}`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
      return [
        {
          instrument,
          currency,
          value: { n: 264000n, d: 100n },
          at: `${from}T23:59:59.000Z`,
          source: "metalpriceapi",
          basis: "raw",
        },
        {
          instrument,
          currency,
          value: { n: 265050n, d: 100n },
          at: `${to}T23:59:59.000Z`,
          source: "metalpriceapi",
          basis: "raw",
        },
      ];
    },
  };

  const mockNbpGoldProvider: PriceProvider & {
    source: string;
    licenseTier: string;
  } = {
    source: "nbp:gold",
    licenseTier: "public",
    async spot(instrument: string): Promise<Quote> {
      nbpGoldCalls += 1;
      // Deliberately distinct from XAU international spot (~340.86 PLN/g) to prove zero mixing!
      return {
        instrument,
        currency: "PLN",
        value: { n: 45025n, d: 100n }, // 450.25 PLN/g official NBP fixing
        at: fixedNow,
        source: "nbp:gold",
        basis: "fixing",
      };
    },
    async history(instrument: string, _currency: Currency, from: Day, to: Day): Promise<Quote[]> {
      return [
        {
          instrument,
          currency: "PLN",
          value: { n: 44810n, d: 100n },
          at: `${from}T12:00:00.000Z`,
          source: "nbp:gold",
          basis: "fixing",
        },
        {
          instrument,
          currency: "PLN",
          value: { n: 45025n, d: 100n },
          at: `${to}T12:00:00.000Z`,
          source: "nbp:gold",
          basis: "fixing",
        },
      ];
    },
  };

  const mockFxLiveProvider: PriceProvider = {
    async spot(instrumentOrFrom: string, toCurrency: Currency): Promise<Quote> {
      const from = instrumentOrFrom.includes("/")
        ? instrumentOrFrom.split("/")[0]!
        : instrumentOrFrom;
      const pair = `${from}/${toCurrency}`;
      const value: Ratio =
        pair === "USD/PLN"
          ? { n: 400n, d: 100n }
          : pair === "PLN/USD"
            ? { n: 25n, d: 100n }
            : { n: 1n, d: 1n };
      return {
        instrument: pair,
        currency: toCurrency,
        value,
        at: fixedNow,
        source: "ecb:exr",
        basis: "fixing",
      };
    },
    async history(): Promise<Quote[]> {
      return [];
    },
  };

  interface UserSession {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let ownerA: UserSession;
  let memberB: UserSession;
  let viewerC: UserSession;
  let otherOwner: UserSession;
  let wsA: Id;
  let wsB: Id;

  async function signUpSession(name: string): Promise<UserSession> {
    const email = `m309-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `M309Pass!-${crypto.randomBytes(6).toString("hex")}`;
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

  function writeHeaders(
    user: UserSession,
    workspaceId: Id,
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": `m309-${crypto.randomUUID()}`,
      "content-type": "application/json",
    };
  }

  function deleteHeaders(
    user: UserSession,
    workspaceId: Id,
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": `m309-${crypto.randomUUID()}`,
    };
  }

  function readHeaders(
    user: UserSession,
    workspaceId: Id,
  ): Record<string, string> {
    return {
      cookie: user.cookie,
      "x-workspace-id": workspaceId,
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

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

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    app = await buildServer({
      logger: {
        level: "trace",
        stream: logStream,
      },
      staticDir: false,
      pool: appPool,
      workerPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      quoteProviders: {
        metal: mockMetalProvider,
        goldPL: mockNbpGoldProvider,
      },
      fxOptions: {
        liveProvider: mockFxLiveProvider,
        ecbProvider: mockFxLiveProvider,
        nbpProvider: mockFxLiveProvider,
        now: () => fixedNow,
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

    ownerA = await signUpSession("Metals Owner A");
    memberB = await signUpSession("Metals Member B");
    viewerC = await signUpSession("Metals Viewer C");
    otherOwner = await signUpSession("Metals Other Owner");

    const hhA = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Metals Household A",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsA = hhA.workspace.id;

    const invB = await invite(hhA.ctx, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    const invC = await invite(hhA.ctx, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    const hhB = await createHouseholdWorkspace(
      otherOwner.userId,
      {
        name: "Metals Household B",
        baseCurrency: "USD",
        timezone: "America/New_York",
        country: "US",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsB = hhB.workspace.id;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("enforces module gate, lot CRUD, immutable mass across g/oz & PLN/USD, separate NBP Gold, RLS & OpenAPI parity", async () => {
    // 1. Module disabled -> 403 MODULE_DISABLED with 0 provider calls
    const disabledRes = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview",
      headers: readHeaders(ownerA, wsA),
    });
    expect(disabledRes.statusCode).toBe(403);
    expect(disabledRes.json().code).toBe("MODULE_DISABLED");
    expect(metalSpotCalls).toBe(0);
    expect(nbpGoldCalls).toBe(0);

    // Enable investments_net_worth on both workspaces
    for (const [u, ws] of [
      [ownerA, wsA],
      [otherOwner, wsB],
    ] as const) {
      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: writeHeaders(u, ws),
        payload: { enabledModules: ["investments_net_worth"] },
      });
      expect(modRes.statusCode).toBe(200);
    }

    // 2. Reject card secrets cleanly with 422
    const secretRejectRes = await app.inject({
      method: "POST",
      url: "/api/v1/metals/lots",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        metalCode: "XAU",
        name: "Card 4532015112830366",
        form: "bar",
        units: 1,
        grossWeight: "10",
        grossUnit: "g",
        purityPerMille: "999.9",
        acquiredOn: "2026-02-01",
        cost: { minor: "350000", currency: "PLN" },
        spreadBps: 200,
      },
    });
    expect(secretRejectRes.statusCode).toBe(422);

    // 3. Create 2 shared lots:
    //    Lot 1: 2 units of 1 t oz 999.9‰ gold coin (entered in oz -> stored exact NIST grams)
    //    Lot 2: 1 unit of 10 g 999.9‰ gold bar (private visibility!)
    const createCoinRes = await app.inject({
      method: "POST",
      url: "/api/v1/metals/lots",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "shared",
        metalCode: "XAU",
        name: "Austrian Philharmonic 1 oz",
        form: "coin",
        units: 2,
        grossWeight: "1",
        grossUnit: "oz",
        purityPerMille: "999.9",
        acquiredOn: "2026-01-10",
        cost: { minor: "2000000", currency: "PLN" },
        spreadBps: 200,
        notes: "Vault box 1",
      },
    });
    expect(createCoinRes.statusCode).toBe(201);
    const coinId = (createCoinRes.json() as { lot: { id: string } }).lot.id;

    const createPrivateBarRes = await app.inject({
      method: "POST",
      url: "/api/v1/metals/lots",
      headers: writeHeaders(ownerA, wsA),
      payload: {
        visibility: "private",
        metalCode: "XAU",
        name: "Private Gold Bar 10 g",
        form: "bar",
        units: 1,
        grossWeight: "10",
        grossUnit: "g",
        purityPerMille: "999.9",
        acquiredOn: "2026-02-15",
        cost: { minor: "320000", currency: "PLN" },
        spreadBps: 250,
      },
    });
    expect(createPrivateBarRes.statusCode).toBe(201);
    const privateBarId = (
      createPrivateBarRes.json() as { lot: { id: string } }
    ).lot.id;

    // 4. Fetch overview as ownerA across (g, PLN), (oz, PLN), (oz, USD), (g, USD)
    const ovPlnGRes = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview?view=all&unit=g&currency=PLN&metal=XAU&viewActive=true",
      headers: readHeaders(ownerA, wsA),
    });
    expect(ovPlnGRes.statusCode).toBe(200);
    const ovPlnG = ovPlnGRes.json() as MetalsOverviewResponseDto;

    const ovPlnOzRes = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview?view=all&unit=oz&currency=PLN&metal=XAU&viewActive=false",
      headers: readHeaders(ownerA, wsA),
    });
    expect(ovPlnOzRes.statusCode).toBe(200);
    const ovPlnOz = ovPlnOzRes.json() as MetalsOverviewResponseDto;

    const ovUsdOzRes = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview?view=all&unit=oz&currency=USD&metal=XAU&viewActive=true",
      headers: readHeaders(ownerA, wsA),
    });
    expect(ovUsdOzRes.statusCode).toBe(200);
    const ovUsdOz = ovUsdOzRes.json() as MetalsOverviewResponseDto;

    const coinPlnG = ovPlnG.lots.find((l) => l.id === coinId)!;
    const coinPlnOz = ovPlnOz.lots.find((l) => l.id === coinId)!;
    const coinUsdOz = ovUsdOz.lots.find((l) => l.id === coinId)!;

    // Stored pure mass & gross mass stay IDENTICAL regardless of display unit/currency!
    expect(coinPlnG.unitGrossGramsDecimal).toBe("31.1034768");
    expect(coinPlnG.pureGrams).toEqual(coinPlnOz.pureGrams);
    expect(coinPlnG.pureGrams).toEqual(coinUsdOz.pureGrams);
    expect(coinPlnG.pureTroyOunces).toEqual(coinPlnOz.pureTroyOunces);
    expect(coinPlnG.pureTroyOuncesDecimal).toBe("1.9998");
    expect(coinPlnG.pureTroyOuncesDecimal).toBe(coinUsdOz.pureTroyOuncesDecimal);

    // Exact international spot valuation in PLN and USD matches single-final-rounding math!
    expect(coinPlnG.valuation.spotValue?.minor).toBe("2120188");
    expect(coinPlnG.valuation.buybackValue?.minor).toBe("2077784");
    expect(coinPlnG.valuation.spotValue?.minor).toBe(
      coinPlnOz.valuation.spotValue?.minor,
    );
    expect(coinUsdOz.valuation.spotValue?.minor).toBe("530047");
    expect(coinUsdOz.valuation.buybackValue?.minor).toBe("519446");

    // Official NBP Gold fixing (450.25 PLN/g) stays cleanly separated from international XAU spot!
    expect(ovPlnG.nbpGold.instrument).toBe("goldPL:XAU");
    expect(ovPlnG.nbpGold.unit).toBe("g");
    expect(ovPlnG.nbpGold.currency).toBe("PLN");
    expect(ovPlnG.nbpGold.basis).toBe("fixing");
    expect(ovPlnG.nbpGold.latestQuote?.decimalPrice).toBe("450.25");

    // License-tier poll interval & paused refresh on viewActive=false
    const xauSeries = ovPlnG.series.find((s) => s.metalCode === "XAU")!;
    expect(xauSeries.delayedSeconds).toBe(3600);
    expect(xauSeries.licenseTier).toBe("free");
    expect(ovPlnG.recommendedPollIntervalSeconds).toBeGreaterThanOrEqual(
      computeSpotTtlSeconds({
        entitlementTier: "free",
        marketOpen: isMarketSessionOpen(fixedNow),
      }),
    );

    const callsBeforeInactive = metalSpotCalls;
    const inactiveRes = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview?view=all&unit=g&currency=PLN&metal=XAU&viewActive=false",
      headers: readHeaders(ownerA, wsA),
    });
    expect(inactiveRes.statusCode).toBe(200);
    expect(metalSpotCalls).toBe(callsBeforeInactive);
    expect(
      (inactiveRes.json() as MetalsOverviewResponseDto).series.find(
        (s) => s.metalCode === "XAU",
      )?.refreshSkipped,
    ).toBe(true);

    // 5. Viewer RBAC (403 on write, canWrite: false on read)
    const viewerGet = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview",
      headers: readHeaders(viewerC, wsA),
    });
    expect(viewerGet.statusCode).toBe(200);
    const viewerOv = viewerGet.json() as MetalsOverviewResponseDto;
    expect(viewerOv.canWrite).toBe(false);
    // Private lot owned by ownerA is invisible to viewerC!
    expect(viewerOv.lots.some((l) => l.id === coinId)).toBe(true);
    expect(viewerOv.lots.some((l) => l.id === privateBarId)).toBe(false);

    const viewerPost = await app.inject({
      method: "POST",
      url: "/api/v1/metals/lots",
      headers: writeHeaders(viewerC, wsA),
      payload: {
        metalCode: "XAG",
        name: "Viewer Forbidden Bar",
        form: "bar",
        units: 1,
        grossWeight: "100",
        grossUnit: "g",
        purityPerMille: "999",
        acquiredOn: "2026-03-01",
        cost: { minor: "50000", currency: "PLN" },
      },
    });
    expect(viewerPost.statusCode).toBe(403);

    // Member cannot mutate ownerA's private lot -> 404
    const memberPatchPrivate = await app.inject({
      method: "PATCH",
      url: `/api/v1/metals/lots/${privateBarId}`,
      headers: writeHeaders(memberB, wsA),
      payload: { spreadBps: 500 },
    });
    expect(memberPatchPrivate.statusCode).toBe(404);

    // Cross-workspace isolation -> 404
    const crossPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/metals/lots/${coinId}`,
      headers: writeHeaders(otherOwner, wsB),
      payload: { spreadBps: 500 },
    });
    expect(crossPatch.statusCode).toBe(404);

    // 6. PATCH shared lot + DELETE (archive) lot
    const patchCoin = await app.inject({
      method: "PATCH",
      url: `/api/v1/metals/lots/${coinId}`,
      headers: writeHeaders(ownerA, wsA),
      payload: { spreadBps: 100 },
    });
    expect(patchCoin.statusCode).toBe(200);
    expect(
      (patchCoin.json() as { lot: { spreadBps: string } }).lot.spreadBps,
    ).toBe("100");

    const archiveRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/metals/lots/${coinId}`,
      headers: deleteHeaders(ownerA, wsA),
    });
    expect(archiveRes.statusCode).toBe(200);
    expect(
      (archiveRes.json() as { lot: { archivedAt: string | null } }).lot
        .archivedAt,
    ).not.toBeNull();

    const afterArchiveRes = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview?view=all&unit=g&currency=PLN&metal=XAU&viewActive=false",
      headers: readHeaders(ownerA, wsA),
    });
    expect(afterArchiveRes.statusCode).toBe(200);
    const afterArchive = afterArchiveRes.json() as MetalsOverviewResponseDto;
    expect(afterArchive.lots.some((l) => l.id === coinId)).toBe(false);

    const withArchivedRes = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview?view=all&unit=g&currency=PLN&metal=XAU&viewActive=false&includeArchived=true",
      headers: readHeaders(ownerA, wsA),
    });
    expect(withArchivedRes.statusCode).toBe(200);
    expect(
      (withArchivedRes.json() as MetalsOverviewResponseDto).lots.some(
        (l) => l.id === coinId && l.archivedAt !== null,
      ),
    ).toBe(true);
    expect(capturedLogs.join("\n")).not.toContain("4532015112830366");

    // 7. OpenAPI parity against committed packages/contracts/openapi.json
    const liveSpecRes = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
      headers: readHeaders(ownerA, wsA),
    });
    expect(liveSpecRes.statusCode).toBe(200);
    const committedSpec = JSON.parse(
      fs.readFileSync(
        path.resolve(import.meta.dirname, "../../packages/contracts/openapi.json"),
        "utf8",
      ),
    ) as unknown;
    expect(liveSpecRes.json()).toEqual(buildOpenApiDocument());
    expect(liveSpecRes.json()).toEqual(committedSpec);
  }, 60_000);

  it("forwards paid/realtime entitlementTier to spotQuote TTL instead of falling back to public TTL", async () => {
    const nowMs = Date.now();
    const currentNowIso = new Date(nowMs).toISOString();
    const marketOpenNow = isMarketSessionOpen(currentNowIso);
    const paidTtl = computeSpotTtlSeconds({
      entitlementTier: "paid",
      marketOpen: marketOpenNow,
    });
    const publicTtl = computeSpotTtlSeconds({
      entitlementTier: "public",
      marketOpen: marketOpenNow,
    });
    expect(paidTtl).toBeLessThan(publicTtl);

    // Age strictly between paid TTL (300/1800s) and public TTL (900/3600s)
    const agedSeconds = Math.floor((paidTtl + publicTtl) / 2);
    const agedIso = new Date(nowMs - agedSeconds * 1000).toISOString();

    let seedCalls = 0;
    const paidSeedProvider: PriceProvider & {
      source: string;
      licenseTier: string;
      delayedSeconds: number;
      unit: string;
    } = {
      source: "metalpriceapi-paid",
      licenseTier: "paid",
      delayedSeconds: 0,
      unit: "oz",
      async spot(instrument: string, currency: Currency): Promise<Quote> {
        seedCalls += 1;
        return {
          instrument,
          currency,
          value: { n: 250000n, d: 100n },
          at: agedIso,
          source: "metalpriceapi-paid",
          basis: "raw",
        };
      },
      async history(): Promise<Quote[]> {
        return [];
      },
    };

    const seeded = await spotQuote(paidSeedProvider, "metal:XAU", "USD", {
      db: workerPool,
      writerDb: workerPool,
      mic: "",
      basis: "raw",
      source: "metalpriceapi-paid",
      licenseTier: "paid",
      entitlementTier: "paid",
      now: () => agedIso,
    });
    expect(seedCalls).toBe(1);
    expect(seeded.quote?.value).toEqual({ n: 2500n, d: 1n });

    // Confirm public entitlementTier treats the aged quote as still fresh (fromCache: true)
    let unusedCalls = 0;
    const checkProvider = {
      ...paidSeedProvider,
      async spot(instrument: string, currency: Currency): Promise<Quote> {
        unusedCalls += 1;
        return {
          instrument,
          currency,
          value: { n: 260000n, d: 100n },
          at: currentNowIso,
          source: "metalpriceapi-paid",
          basis: "raw",
        };
      },
    };
    const publicRes = await spotQuote(checkProvider, "metal:XAU", "USD", {
      db: appPool,
      writerDb: workerPool,
      mic: "",
      basis: "raw",
      source: "metalpriceapi-paid",
      licenseTier: "paid",
      entitlementTier: "public",
      now: () => currentNowIso,
    });
    expect(publicRes.fromCache).toBe(true);
    expect(unusedCalls).toBe(0);

    // Now hit /api/v1/metals/overview with paid provider: must forward entitlementTier="paid" and refresh!
    let paidXauSpotCalls = 0;
    const livePaidProvider: PriceProvider & {
      source: string;
      licenseTier: string;
      delayedSeconds: number;
      unit: string;
    } = {
      source: "metalpriceapi-paid",
      licenseTier: "paid",
      delayedSeconds: 0,
      unit: "oz",
      async spot(instrument: string, currency: Currency): Promise<Quote> {
        if (instrument === "metal:XAU") paidXauSpotCalls += 1;
        return {
          instrument,
          currency,
          value: { n: 270000n, d: 100n },
          at: new Date().toISOString(),
          source: "metalpriceapi-paid",
          basis: "raw",
        };
      },
      async history(): Promise<Quote[]> {
        return [];
      },
    };

    const paidApp = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      workerPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      quoteProviders: {
        metal: livePaidProvider,
        goldPL: mockNbpGoldProvider,
      },
      fxOptions: {
        liveProvider: mockFxLiveProvider,
        ecbProvider: mockFxLiveProvider,
        nbpProvider: mockFxLiveProvider,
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
      await paidApp.ready();
      const res = await paidApp.inject({
        method: "GET",
        url: "/api/v1/metals/overview?view=all&unit=g&currency=USD&metal=XAU&viewActive=true",
        headers: readHeaders(ownerA, wsA),
      });
      expect(res.statusCode).toBe(200);
      const overview = res.json() as MetalsOverviewResponseDto;
      const xauSeries = overview.series.find((s) => s.metalCode === "XAU")!;
      expect(paidXauSpotCalls).toBe(1);
      expect(xauSeries.fromCache).toBe(false);
      expect(xauSeries.spotQuote?.decimalPrice).toBe("2700");
      expect(xauSeries.recommendedPollIntervalSeconds).toBe(
        Math.max(15, paidTtl),
      );
    } finally {
      await paidApp.close();
    }
  }, 60_000);
});
