import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provision, resolveContext } from "../../apps/api/src/bootstrap.js";
import {
  MoneyOverflowError,
  PG_BIGINT_MAX,
} from "../../packages/core/src/money.js";
import type { Quote } from "../../packages/core/src/ports.js";
import {
  type Ctx,
  DomainError,
  NotFoundError,
  type Scope,
  ValidationError,
} from "../../packages/core/src/types.js";
import {
  NbpTableAProvider,
  splitNbpDateRange,
} from "../../packages/country-packs/pl/fx.js";
import {
  getExpectedMigrationVersions,
  loadMigrationFiles,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import {
  convert,
  createOfflineMockAgent,
  decimalToRatio,
  EcbExrProvider,
  fix,
  getFxSnapshot,
  MissingFixError,
  recordFxSnapshot,
  upsertMarketQuote,
} from "../../packages/providers/src/fx.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

// Authentic NBP Table A JSON fixture payloads (no live network)
const NBP_TABLE_A_JAN_02_AND_03 = JSON.stringify([
  {
    table: "A",
    no: "001/A/NBP/2025",
    effectiveDate: "2025-01-02",
    rates: [
      { currency: "dolar amerykański", code: "USD", mid: 4.1325 },
      { currency: "euro", code: "EUR", mid: 4.2695 },
      { currency: "frank szwajcarski", code: "CHF", mid: 4.5500 },
      { currency: "funt szterling", code: "GBP", mid: 5.1500 },
      { currency: "jen (Japonia)", code: "JPY", mid: 0.0265 },
      { currency: "dinar kuwejcki", code: "KWD", mid: 13.25 },
    ],
  },
  {
    table: "A",
    no: "002/A/NBP/2025",
    effectiveDate: "2025-01-03",
    rates: [
      { currency: "dolar amerykański", code: "USD", mid: 4.1512 },
      { currency: "euro", code: "EUR", mid: 4.2730 },
      { currency: "funt szterling", code: "GBP", mid: 5.1640 },
      { currency: "jen (Japonia)", code: "JPY", mid: 0.0265 },
      { currency: "dinar kuwejcki", code: "KWD", mid: 13.25 },
      { currency: "bat (Tajlandia)", code: "THB", mid: 0.1195 },
      { currency: "SDR (MFW)", code: "XDR", mid: 5.3910 },
      // Notice CHF intentionally omitted on 2025-01-03 to test same-date cross-rate rule!
    ],
  },
]);

const NBP_TABLE_A_JAN_07 = JSON.stringify([
  {
    table: "A",
    no: "003/A/NBP/2025",
    effectiveDate: "2025-01-07",
    rates: [
      { currency: "dolar amerykański", code: "USD", mid: 4.1800 },
      { currency: "euro", code: "EUR", mid: 4.2800 },
    ],
  },
]);

const NBP_TABLE_A_LIVE_4_30 = JSON.stringify([
  {
    table: "A",
    no: "006/A/NBP/2025",
    effectiveDate: "2025-01-10",
    rates: [
      { currency: "dolar amerykański", code: "USD", mid: 4.30 },
      { currency: "euro", code: "EUR", mid: 4.35 },
    ],
  },
]);

// High-precision JSON payload (>15 significant digits) to prove lossless-json preserves raw digits without IEEE-754 float loss
const NBP_TABLE_A_HIGH_PRECISION = `[
  {
    "table": "A",
    "no": "132/A/NBP/2025",
    "effectiveDate": "2025-07-10",
    "rates": [
      { "currency": "dolar amerykański", "code": "USD", "mid": 4.15123456789012345678 }
    ]
  }
]`;

// Authentic ECB EXR CSV fixture (units of foreign currency per 1 EUR)
// Includes a date where GBP has blank OBS_VALUE to verify same-date cross-rate enforcement
const ECB_EXR_CSV_FIXTURE = [
  "KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS,TITLE",
  'EXR.D.PLN.EUR.SP00.A,D,PLN,EUR,SP00,A,2025-01-02,4.2700,A,"Polish zloty/Euro"',
  'EXR.D.PLN.EUR.SP00.A,D,PLN,EUR,SP00,A,2025-01-03,4.2750,A,"Polish zloty/Euro"',
  'EXR.D.USD.EUR.SP00.A,D,USD,EUR,SP00,A,2025-01-02,1.0350,A,"US dollar/Euro"',
  'EXR.D.USD.EUR.SP00.A,D,USD,EUR,SP00,A,2025-01-03,1.0300,A,"US dollar/Euro"',
  'EXR.D.GBP.EUR.SP00.A,D,GBP,EUR,SP00,A,2025-01-02,0.8280,A,"UK pound sterling/Euro"',
  'EXR.D.GBP.EUR.SP00.A,D,GBP,EUR,SP00,A,2025-01-03,,M,"UK pound sterling/Euro"',
  'EXR.D.TRY.EUR.SP00.A,D,TRY,EUR,SP00,A,2025-01-03,36.5000,A,"Turkish lira/Euro"',
].join("\r\n");

async function loadScope(
  adminPool: TestPgPool,
  workspaceId: string,
  visibility: "shared" | "private",
  ownerUserId?: string,
): Promise<Scope> {
  const res = ownerUserId
    ? await adminPool.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: "shared" | "private";
      }>(
        "SELECT workspace_id, id, owner_user_id, visibility FROM public.scopes WHERE workspace_id = $1 AND visibility = $2 AND owner_user_id = $3",
        [workspaceId, visibility, ownerUserId],
      )
    : await adminPool.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: "shared" | "private";
      }>(
        "SELECT workspace_id, id, owner_user_id, visibility FROM public.scopes WHERE workspace_id = $1 AND visibility = $2",
        [workspaceId, visibility],
      );
  const row = res.rows[0];
  if (!row) {
    throw new Error(`Scope missing for workspace=${workspaceId}`);
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

describe("M1-10 · Frozen booked FX & live FX (pure math, NBP Table A, ECB EXR)", () => {
  it("converts exact rational rates across matching and mixed ISO-4217 scales without floats", () => {
    expect(decimalToRatio("4.1512")).toEqual({ n: 5189n, d: 1250n });
    expect(decimalToRatio("4.15123456789012345678")).toEqual({
      n: 207561728394506172839n,
      d: 50000000000000000000n,
    });
    expect(decimalToRatio("0.0265")).toEqual({ n: 53n, d: 2000n });

    expect(() => decimalToRatio("0")).toThrow(ValidationError);
    expect(() => decimalToRatio("-4.15")).toThrow(ValidationError);
    expect(() => decimalToRatio("4,15")).toThrow(ValidationError);
    expect(() => decimalToRatio("1e9999")).toThrow(ValidationError);

    const usdToPlnQuote: Quote = {
      instrument: "USD/PLN",
      currency: "PLN",
      value: { n: 41512n, d: 10000n },
      at: "2025-01-03T12:00:00.000Z",
      source: "nbp:a",
      basis: "fixing",
    };
    expect(convert({ minor: 10000n, currency: "USD" }, usdToPlnQuote)).toEqual({
      minor: 41512n,
      currency: "PLN",
    });

    // Cross-scale: JPY (scale 0) -> PLN (scale 2) at 0.0265 (265/10000)
    const jpyToPlnQuote: Quote = {
      instrument: "FX:JPY/PLN",
      currency: "PLN",
      value: { n: 265n, d: 10000n },
      at: "2025-01-03T12:00:00.000Z",
      source: "nbp:a",
      basis: "fixing",
    };
    expect(convert({ minor: 1000n, currency: "JPY" }, jpyToPlnQuote)).toEqual({
      minor: 2650n,
      currency: "PLN",
    });

    // Inverse cross-scale: PLN (scale 2) -> JPY (scale 0)
    const plnToJpyQuote: Quote = {
      instrument: "PLN",
      currency: "JPY",
      value: { n: 10000n, d: 265n },
      at: "2025-01-03T12:00:00.000Z",
      source: "nbp:a",
      basis: "fixing",
    };
    expect(convert({ minor: 2650n, currency: "PLN" }, plnToJpyQuote)).toEqual({
      minor: 1000n,
      currency: "JPY",
    });

    // Cross-scale: KWD (scale 3) -> PLN (scale 2) and back
    const kwdToPlnQuote: Quote = {
      instrument: "KWD/PLN",
      currency: "PLN",
      value: decimalToRatio("13.25"),
      at: "2025-01-03T12:00:00.000Z",
      source: "nbp:a",
      basis: "fixing",
    };
    expect(convert({ minor: 1000n, currency: "KWD" }, kwdToPlnQuote)).toEqual({
      minor: 1325n,
      currency: "PLN",
    });

    // Halves away from zero for positive and negative amounts
    const halfQuote: Quote = {
      instrument: "USD/PLN",
      currency: "PLN",
      value: { n: 1n, d: 2n },
      at: "2025-01-03T12:00:00.000Z",
      source: "nbp:a",
      basis: "fixing",
    };
    expect(convert({ minor: 5n, currency: "USD" }, halfQuote)).toEqual({
      minor: 3n,
      currency: "PLN",
    });
    expect(convert({ minor: -5n, currency: "USD" }, halfQuote)).toEqual({
      minor: -3n,
      currency: "PLN",
    });

    // Currency mismatch rejected
    expect(() =>
      convert({ minor: 10000n, currency: "EUR" }, usdToPlnQuote),
    ).toThrow(ValidationError);

    // Non-positive ratio rejected
    expect(() =>
      convert(
        { minor: 10000n, currency: "USD" },
        { ...usdToPlnQuote, value: { n: 0n, d: 1n } },
      ),
    ).toThrow(RangeError);

    // PG bigint overflow rejected explicitly
    expect(() =>
      convert(
        { minor: PG_BIGINT_MAX, currency: "USD" },
        { ...usdToPlnQuote, value: { n: 2n, d: 1n } },
      ),
    ).toThrow(MoneyOverflowError);
  });

  it("splits NBP Table A ranges strictly into <=93-day chunks, parses lossless-json with >15 digits, computes same-date cross-rates, and handles 404 vs 5xx", async () => {
    const chunks = splitNbpDateRange("2025-01-01", "2025-07-19");
    expect(chunks).toEqual([
      { from: "2025-01-01", to: "2025-04-03" },
      { from: "2025-04-04", to: "2025-07-05" },
      { from: "2025-07-06", to: "2025-07-19" },
    ]);

    const requestedUrls: string[] = [];
    const nbp = new NbpTableAProvider({
      httpGet: async (url) => {
        requestedUrls.push(url);
        if (
          url.includes("/2025-01-01/2025-04-03/") ||
          url.includes("/2025-01-02/2025-01-03/")
        ) {
          return { status: 200, text: NBP_TABLE_A_JAN_02_AND_03 };
        }
        if (url.includes("/2025-04-04/2025-07-05/")) {
          return { status: 404, text: "404 NotFound - Brak danych" };
        }
        return { status: 200, text: NBP_TABLE_A_HIGH_PRECISION };
      },
    });

    const history = await nbp.history("USD", "PLN", "2025-01-01", "2025-07-19");
    expect(requestedUrls).toEqual([
      "https://api.nbp.pl/api/exchangerates/tables/a/2025-01-01/2025-04-03/?format=json",
      "https://api.nbp.pl/api/exchangerates/tables/a/2025-04-04/2025-07-05/?format=json",
      "https://api.nbp.pl/api/exchangerates/tables/a/2025-07-06/2025-07-19/?format=json",
    ]);
    expect(history).toHaveLength(3);
    expect(history[1]).toMatchObject({
      instrument: "USD/PLN",
      currency: "PLN",
      effectiveDay: "2025-01-03",
      tableNumber: "002/A/NBP/2025",
      source: "nbp:a",
      basis: "fixing",
      value: { n: 5189n, d: 1250n },
    });
    // High-precision >15 digits preserved losslessly!
    expect(history[2]?.value).toEqual({
      n: 207561728394506172839n,
      d: 50000000000000000000n,
    });

    // Cross-rate USD -> CHF strictly from same effectiveDate (2025-01-03 lacks CHF, so only 2025-01-02 returned!)
    const crossHistory = await nbp.history(
      "USD",
      "CHF",
      "2025-01-02",
      "2025-01-03",
    );
    expect(crossHistory).toHaveLength(1);
    expect(crossHistory[0]?.effectiveDay).toBe("2025-01-02");
    // 4.1325 / 4.5500 = 41325 / 45500 = 1653 / 1820
    expect(crossHistory[0]?.value).toEqual({ n: 1653n, d: 1820n });

    // Cross-rate USD -> GBP has both dates
    const usdGbp = await nbp.history("USD", "GBP", "2025-01-02", "2025-01-03");
    expect(usdGbp).toHaveLength(2);
    expect(usdGbp[1]?.effectiveDay).toBe("2025-01-03");
    // 4.1512 / 5.1640 = 41512 / 51640 = 5189 / 6455
    expect(usdGbp[1]?.value).toEqual({ n: 5189n, d: 6455n });

    // 5xx transport failure surfaces cleanly
    const brokenNbp = new NbpTableAProvider({
      httpGet: async () => ({ status: 503, text: "Service Unavailable" }),
    });
    await expect(
      brokenNbp.history("USD", "PLN", "2025-01-02", "2025-01-03"),
    ).rejects.toThrow(/503/);

    // Disallowed host, protocol, and non-default port rejected by SSRF allowlist; default :443 allowed
    expect(
      () => new NbpTableAProvider({ baseUrl: "https://evil.example.com" }),
    ).toThrow(ValidationError);
    expect(
      () => new NbpTableAProvider({ baseUrl: "http://api.nbp.pl" }),
    ).toThrow(ValidationError);
    expect(
      () => new NbpTableAProvider({ baseUrl: "https://api.nbp.pl:8443" }),
    ).toThrow(ValidationError);
    expect(
      () => new NbpTableAProvider({ baseUrl: "https://api.nbp.pl:443" }),
    ).not.toThrow();

    // Out-of-range NBP tables (before from or after to) are strictly filtered out
    const noisyNbp = new NbpTableAProvider({
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify([
          {
            table: "A",
            no: "250/A/NBP/2024",
            effectiveDate: "2024-12-31",
            rates: [{ currency: "dolar amerykański", code: "USD", mid: 4.10 }],
          },
          ...JSON.parse(NBP_TABLE_A_JAN_02_AND_03),
          ...JSON.parse(NBP_TABLE_A_JAN_07),
        ]),
      }),
    });
    const bounded = await noisyNbp.history(
      "USD",
      "PLN",
      "2025-01-02",
      "2025-01-03",
    );
    expect(bounded.map((q) => q.effectiveDay)).toEqual([
      "2025-01-02",
      "2025-01-03",
    ]);

    // Malformed upstream NBP date/rate classify as 502 DomainError (INVALID_NBP_PAYLOAD), never 422 ValidationError
    const badDateNbp = new NbpTableAProvider({
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify([
          {
            table: "A",
            no: "001/A/NBP/2025",
            effectiveDate: "2025-02-30",
            rates: [{ currency: "dolar amerykański", code: "USD", mid: 4.15 }],
          },
        ]),
      }),
    });
    await expect(
      badDateNbp.history("USD", "PLN", "2025-01-02", "2025-01-03"),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: "INVALID_NBP_PAYLOAD",
    });
    await expect(
      badDateNbp.history("USD", "PLN", "2025-01-02", "2025-01-03"),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError && !(err instanceof ValidationError),
    );

    const badRateNbp = new NbpTableAProvider({
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify([
          {
            table: "A",
            no: "001/A/NBP/2025",
            effectiveDate: "2025-01-02",
            rates: [{ currency: "dolar amerykański", code: "USD", mid: -4.15 }],
          },
        ]),
      }),
    });
    await expect(
      badRateNbp.history("USD", "PLN", "2025-01-02", "2025-01-03"),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: "INVALID_NBP_PAYLOAD",
    });

    const nonNumericMidNbp = new NbpTableAProvider({
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify([
          {
            table: "A",
            no: "001/A/NBP/2025",
            effectiveDate: "2025-01-02",
            rates: [{ currency: "dolar amerykański", code: "USD", mid: null }],
          },
        ]),
      }),
    });
    await expect(
      nonNumericMidNbp.history("USD", "PLN", "2025-01-02", "2025-01-03"),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: "INVALID_NBP_PAYLOAD",
    });
  });

  it("parses ECB EXR CSV as foreign units per EUR, enforces same-date cross-rates, and handles ledger fallback vs identity", async () => {
    const requestedEcbUrls: string[] = [];
    const ecb = new EcbExrProvider({
      httpGet: async (url) => {
        requestedEcbUrls.push(url);
        return { status: 200, text: ECB_EXR_CSV_FIXTURE };
      },
    });

    // EUR -> USD directly = OBS_VALUE(USD)
    const eurUsd = await ecb.history("EUR", "USD", "2025-01-02", "2025-01-03");
    expect(eurUsd).toHaveLength(2);
    expect(eurUsd[1]?.effectiveDay).toBe("2025-01-03");
    expect(eurUsd[1]?.value).toEqual({ n: 103n, d: 100n });
    expect(requestedEcbUrls[0]).toContain(
      "https://data-api.ecb.europa.eu/service/data/EXR/D.USD.EUR.SP00.A?",
    );

    // USD -> EUR inverse = 1 / OBS_VALUE(USD)
    const usdEur = await ecb.history("USD", "EUR", "2025-01-02", "2025-01-03");
    expect(usdEur[1]?.value).toEqual({ n: 100n, d: 103n });

    // Cross-rate USD -> GBP: 2025-01-03 has blank GBP OBS_VALUE -> only 2025-01-02 emitted!
    // Rate = obs(GBP) / obs(USD) = 0.8280 / 1.0350 = 8280 / 10350 = 4 / 5
    const usdGbp = await ecb.history("USD", "GBP", "2025-01-02", "2025-01-03");
    expect(usdGbp).toHaveLength(1);
    expect(usdGbp[0]?.effectiveDay).toBe("2025-01-02");
    expect(usdGbp[0]?.value).toEqual({ n: 4n, d: 5n });

    // Cross-rate USD -> PLN on 2025-01-03: obs(PLN)/obs(USD) = 4.2750 / 1.0300 = 855 / 206
    const usdPln = await ecb.history("USD", "PLN", "2025-01-02", "2025-01-03");
    expect(usdPln).toHaveLength(2);
    expect(usdPln[1]?.value).toEqual({ n: 855n, d: 206n });

    // Disallowed ECB host and non-default port rejected; default :443 allowed
    expect(
      () => new EcbExrProvider({ baseUrl: "https://evil.example.com" }),
    ).toThrow(ValidationError);
    expect(
      () =>
        new EcbExrProvider({ baseUrl: "https://data-api.ecb.europa.eu:8443" }),
    ).toThrow(ValidationError);
    expect(
      () =>
        new EcbExrProvider({ baseUrl: "https://data-api.ecb.europa.eu:443" }),
    ).not.toThrow();

    // Malformed upstream ECB date/rate classify as 502 DomainError (INVALID_ECB_PAYLOAD), never 422 ValidationError
    const badDateEcb = new EcbExrProvider({
      httpGet: async () => ({
        status: 200,
        text: [
          "CURRENCY,CURRENCY_DENOM,EXR_TYPE,TIME_PERIOD,OBS_VALUE",
          "USD,EUR,SP00,2025-13-45,1.0300",
        ].join("\n"),
      }),
    });
    await expect(
      badDateEcb.history("EUR", "USD", "2025-01-02", "2025-01-03"),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: "INVALID_ECB_PAYLOAD",
    });
    await expect(
      badDateEcb.history("EUR", "USD", "2025-01-02", "2025-01-03"),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError && !(err instanceof ValidationError),
    );

    const badRateEcb = new EcbExrProvider({
      httpGet: async () => ({
        status: 200,
        text: [
          "CURRENCY,CURRENCY_DENOM,EXR_TYPE,TIME_PERIOD,OBS_VALUE",
          "USD,EUR,SP00,2025-01-03,0",
        ].join("\n"),
      }),
    });
    await expect(
      badRateEcb.history("EUR", "USD", "2025-01-02", "2025-01-03"),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: "INVALID_ECB_PAYLOAD",
    });

    // Stale quotes older than windowStart are ignored by pickLatestQuote() -> MISSING_FIX
    const staleProvider = {
      spot: async () => {
        throw new Error("spot unused");
      },
      history: async () => [
        {
          instrument: "USD/PLN",
          currency: "PLN",
          value: { n: 4n, d: 1n },
          at: "2024-06-01T12:00:00.000Z",
          source: "nbp:a",
          basis: "fixing" as const,
        },
      ],
    };
    await expect(
      fix("2025-01-03", "USD", "PLN", "tax", {
        nbpProvider: staleProvider,
        lookbackDays: 14,
      }),
    ).rejects.toBeInstanceOf(MissingFixError);
    await expect(
      fix("2025-01-03", "USD", "PLN", "ledger", {
        nbpProvider: staleProvider,
        ecbProvider: staleProvider,
        lookbackDays: 14,
      }),
    ).rejects.toBeInstanceOf(MissingFixError);

    // Identity PLN -> PLN returns exact 1/1 without hitting providers
    let networkCalled = false;
    const forbiddenHttp = async () => {
      networkCalled = true;
      throw new Error("Should not hit network for identity pair");
    };
    const identityQuote = await fix("2025-01-03", "PLN", "PLN", "ledger", {
      nbpProvider: new NbpTableAProvider({ httpGet: forbiddenHttp }),
      ecbProvider: new EcbExrProvider({ httpGet: forbiddenHttp }),
    });
    expect(networkCalled).toBe(false);
    expect(identityQuote.value).toEqual({ n: 1n, d: 1n });
    expect(identityQuote.source).toBe("identity");

    // Ledger mode: PL tries NBP first, then explicitly tagged "ecb:fallback"
    const emptyNbp = new NbpTableAProvider({
      httpGet: async () => ({ status: 404, text: "404 NotFound" }),
    });
    const fallbackQuote = await fix("2025-01-03", "USD", "PLN", "ledger", {
      country: "PL",
      nbpProvider: emptyNbp,
      ecbProvider: ecb,
    });
    expect(fallbackQuote.source).toBe("ecb:fallback");
    expect(fallbackQuote.effectiveDay).toBe("2025-01-03");
    expect(fallbackQuote.value).toEqual({ n: 855n, d: 206n });

    // Non-identical currencies with no data NEVER return rate 1 -> throw MISSING_FIX
    const emptyEcb = new EcbExrProvider({
      httpGet: async () => ({ status: 404, text: "" }),
    });
    await expect(
      fix("2025-01-03", "USD", "PLN", "ledger", {
        nbpProvider: emptyNbp,
        ecbProvider: emptyEcb,
      }),
    ).rejects.toMatchObject({
      name: "MissingFixError",
      code: "MISSING_FIX",
    });
  });

  it("exercises controlled Undici dispatcher transport for both NBP and ECB with network disabled", async () => {
    const mockAgent = createOfflineMockAgent();

    try {
      const nbpPool = mockAgent.get("https://api.nbp.pl");
      nbpPool
        .intercept({
          path: "/api/exchangerates/tables/a/2025-01-02/2025-01-03/?format=json",
          method: "GET",
        })
        .reply(200, NBP_TABLE_A_JAN_02_AND_03, {
          headers: { "content-type": "application/json" },
        });

      const ecbPool = mockAgent.get("https://data-api.ecb.europa.eu");
      ecbPool
        .intercept({
          path: "/service/data/EXR/D.USD.EUR.SP00.A?startPeriod=2025-01-02&endPeriod=2025-01-03&format=csvdata",
          method: "GET",
        })
        .reply(200, ECB_EXR_CSV_FIXTURE, {
          headers: { "content-type": "text/csv" },
        });

      const nbp = new NbpTableAProvider({ dispatcher: mockAgent });
      const ecb = new EcbExrProvider({ dispatcher: mockAgent });

      const nbpQuotes = await nbp.history(
        "USD",
        "PLN",
        "2025-01-02",
        "2025-01-03",
      );
      expect(nbpQuotes).toHaveLength(2);
      expect(nbpQuotes[1]?.value).toEqual({ n: 5189n, d: 1250n });

      const ecbQuotes = await ecb.history(
        "EUR",
        "USD",
        "2025-01-02",
        "2025-01-03",
      );
      expect(ecbQuotes).toHaveLength(2);
      expect(ecbQuotes[1]?.value).toEqual({ n: 103n, d: 100n });

      mockAgent.assertNoPendingInterceptors();
    } finally {
      await mockAgent.close();
    }
  });
});

describe("M1-10 · Frozen FX snapshots, tax D-1 rule, market_gaps queue, RLS & 007->008 upgrade", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;

  let ownerACtx: Ctx;
  let memberACtx: Ctx;
  let viewerACtx: Ctx;
  let ownerBCtx: Ctx;

  let aShared: Scope;
  let aOwnerPrivate: Scope;
  let bShared: Scope;

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(8);

    adminPool = db.createPool(db.connectionString);
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );

    const ownerAId = crypto.randomUUID();
    const memberAId = crypto.randomUUID();
    const viewerAId = crypto.randomUUID();
    const ownerBId = crypto.randomUUID();

    const provA = await provision(ownerAId, { db: bootstrapPool });
    const provB = await provision(ownerBId, { db: bootstrapPool });

    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1, $2, 'member', 'active'),
              ($1, $3, 'viewer', 'active')`,
      [provA.workspace_id, memberAId, viewerAId],
    );

    ownerACtx = await resolveContext(ownerAId, provA.workspace_id, bootstrapPool);
    memberACtx = await resolveContext(memberAId, provA.workspace_id, bootstrapPool);
    viewerACtx = await resolveContext(viewerAId, provA.workspace_id, bootstrapPool);
    ownerBCtx = await resolveContext(ownerBId, provB.workspace_id, bootstrapPool);

    aShared = await loadScope(adminPool, provA.workspace_id, "shared");
    aOwnerPrivate = await loadScope(
      adminPool,
      provA.workspace_id,
      "private",
      ownerAId,
    );
    bShared = await loadScope(adminPool, provB.workspace_id, "shared");
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  it("freezes booked FX snapshot at 4.1512 (41512n), computes live spot at 4.30 (43000n) without altering snapshot, and enforces immutability & composite FK", async () => {
    let spotPayload = NBP_TABLE_A_JAN_02_AND_03;
    const nbp = new NbpTableAProvider({
      now: () => "2025-01-10T14:25:00.000Z",
      httpGet: async (url) => {
        if (url.endsWith("/tables/a/?format=json")) {
          return { status: 200, text: spotPayload };
        }
        return { status: 200, text: NBP_TABLE_A_JAN_02_AND_03 };
      },
    });
    const ecb = new EcbExrProvider({
      httpGet: async () => ({ status: 200, text: ECB_EXR_CSV_FIXTURE }),
    });

    // Resolve ledger fixing outside the DB transaction (external HTTP before tx!)
    const bookedQuote = await fix("2025-01-03", "USD", "PLN", "ledger", {
      nbpProvider: nbp,
      ecbProvider: ecb,
    });
    expect(bookedQuote.source).toBe("nbp:a");
    expect(bookedQuote.tableNumber).toBe("002/A/NBP/2025");
    expect(bookedQuote.effectiveDay).toBe("2025-01-03");

    const sourceMoney = { minor: 10000n, currency: "USD" } as const;

    const { snapshot, accountId } = await withScope(
      ownerACtx,
      async (tx) => {
        const snap = await recordFxSnapshot(tx, aShared, {
          sourceMoney,
          quote: bookedQuote,
          requestedDay: "2025-01-03",
          mode: "ledger",
        });

        const accRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           )
           VALUES ($1, $2, $3, $4, 'USD Account', 'checking', 'USD', 0, '2025-01-01')
           RETURNING id`,
          [
            aShared.workspace_id,
            aShared.scope_id,
            aShared.owner_user_id,
            aShared.visibility,
          ],
        );
        const accId = accRes.rows[0]!.id;

        // Wire transaction to fx_snapshot_id via composite FK (workspace_id, scope_id, fx_snapshot_id)
        await tx.client.query(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency,
             base_amount_minor, base_currency, fx_snapshot_id, payee, title
           )
           VALUES ($1, $2, $3, $4, $5, '2025-01-03', $6, 'USD', $7, 'PLN', $8, 'Acme', 'Booked FX')`,
          [
            aShared.workspace_id,
            aShared.scope_id,
            aShared.owner_user_id,
            aShared.visibility,
            accId,
            sourceMoney.minor.toString(),
            snap.baseMinor.toString(),
            snap.id,
          ],
        );

        return { snapshot: snap, accountId: accId };
      },
      { pool: appPool },
    );

    expect(snapshot.minor).toBe(41512n);
    expect(snapshot.baseMinor).toBe(41512n);
    expect(snapshot.sourceMinor).toBe(10000n);
    expect(snapshot.fromCurrency).toBe("USD");
    expect(snapshot.toCurrency).toBe("PLN");
    expect(snapshot.rate).toEqual({ n: 5189n, d: 1250n });
    expect(snapshot.tableNumber).toBe("002/A/NBP/2025");
    expect(snapshot.effectiveDay).toBe("2025-01-03");
    expect(snapshot.requestedDay).toBe("2025-01-03");

    // Live spot changes to 4.30
    spotPayload = NBP_TABLE_A_LIVE_4_30;
    const liveQuote = await fix("2025-01-10", "USD", "PLN", "live", {
      nbpProvider: nbp,
      ecbProvider: ecb,
      now: () => "2025-01-10T14:25:00.000Z",
    });
    const live = convert(sourceMoney, liveQuote);
    expect(live.minor).toBe(43000n);
    expect(live.currency).toBe("PLN");
    expect(liveQuote.at).toBe("2025-01-10T14:25:00.000Z");

    // Stored frozen snapshot remains completely unchanged (41512n)
    const reloaded = await withScope(
      ownerACtx,
      async (tx) => getFxSnapshot(tx, snapshot.id),
      { pool: appPool },
    );
    expect(reloaded.minor).toBe(41512n);
    expect(reloaded.rate).toEqual({ n: 5189n, d: 1250n });
    expect(reloaded.tableNumber).toBe("002/A/NBP/2025");
    expect(reloaded.effectiveDay).toBe("2025-01-03");

    // Immutability trigger rejects UPDATE on frozen snapshot columns with SQLSTATE 22023
    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.fx_snapshots SET base_minor = 43000 WHERE id = $1::uuid",
            [snapshot.id],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "UPDATE public.fx_snapshots SET rate_n = 43, rate_d = 10 WHERE id = $1::uuid",
            [snapshot.id],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // Cross-scope FK check: cannot link a private-scope transaction to a shared-scope fx_snapshot_id
    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          const privAcc = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1, $2, $3, $4, 'Private USD', 'checking', 'USD', 0, '2025-01-01')
             RETURNING id`,
            [
              aOwnerPrivate.workspace_id,
              aOwnerPrivate.scope_id,
              aOwnerPrivate.owner_user_id,
              aOwnerPrivate.visibility,
            ],
          );
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency, fx_snapshot_id
             )
             VALUES ($1, $2, $3, $4, $5, '2025-01-03', 1000, 'USD', $6)`,
            [
              aOwnerPrivate.workspace_id,
              aOwnerPrivate.scope_id,
              aOwnerPrivate.owner_user_id,
              aOwnerPrivate.visibility,
              privAcc.rows[0]!.id,
              snapshot.id,
            ],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // ON DELETE RESTRICT prevents deleting a referenced fx_snapshot (SQLSTATE 23001 restrict_violation)
    await expect(
      withScope(
        ownerACtx,
        async (tx) => {
          await tx.client.query(
            "DELETE FROM public.fx_snapshots WHERE id = $1::uuid",
            [snapshot.id],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "23001" });

    // RLS isolation: workspace B cannot read snapshot; viewer in A can read shared but cannot insert
    await expect(
      withScope(
        ownerBCtx,
        async (tx) => getFxSnapshot(tx, snapshot.id),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(NotFoundError);

    const viewerRead = await withScope(
      viewerACtx,
      async (tx) => getFxSnapshot(tx, snapshot.id),
      { pool: appPool },
    );
    expect(viewerRead.minor).toBe(41512n);

    await expect(
      withScope(
        viewerACtx,
        async (tx) =>
          recordFxSnapshot(tx, aShared, {
            sourceMoney,
            quote: bookedQuote,
            requestedDay: "2025-01-03",
            mode: "ledger",
          }),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Keep accountId referenced cleanly
    expect(accountId).toBeTruthy();
  });

  it("enforces strict D-1 NBP Table A rule for tax mode, rejects missing NBP with MISSING_FIX even when ECB has data, and records pending market_gaps", async () => {
    const nbpWithJan03And07 = new NbpTableAProvider({
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify([
          ...JSON.parse(NBP_TABLE_A_JAN_02_AND_03),
          ...JSON.parse(NBP_TABLE_A_JAN_07),
        ]),
      }),
    });
    const ecb = new EcbExrProvider({
      httpGet: async () => ({ status: 200, text: ECB_EXR_CSV_FIXTURE }),
    });

    // Tuesday 2025-01-07 (after Monday Epiphany holiday 2025-01-06 + weekend Jan 4-5)
    // MUST pick 2025-01-03 (effectiveDay < 2025-01-07), NOT 2025-01-07!
    const taxQuote = await fix("2025-01-07", "USD", "PLN", "tax", {
      nbpProvider: nbpWithJan03And07,
      ecbProvider: ecb,
    });
    expect(taxQuote.source).toBe("nbp:a");
    expect(taxQuote.effectiveDay).toBe("2025-01-03");
    expect(taxQuote.tableNumber).toBe("002/A/NBP/2025");
    expect(taxQuote.value).toEqual({ n: 5189n, d: 1250n });

    // Same-day table only (2025-01-03 for requested 2025-01-03) -> MUST fail tax mode (strictly < day!)
    const nbpOnlyJan03 = new NbpTableAProvider({
      httpGet: async () => ({
        status: 200,
        text: JSON.stringify([JSON.parse(NBP_TABLE_A_JAN_02_AND_03)[1]]),
      }),
    });
    await expect(
      fix("2025-01-03", "USD", "PLN", "tax", {
        nbpProvider: nbpOnlyJan03,
        ecbProvider: ecb,
        db: appPool,
      }),
    ).rejects.toThrow(/MISSING_FIX/);

    // Missing NBP completely while ECB HAS data -> MUST still throw MissingFixError and record pending market_gaps!
    const emptyNbp = new NbpTableAProvider({
      httpGet: async () => ({ status: 404, text: "404 NotFound" }),
    });
    await expect(
      fix("2025-01-03", "TRY", "PLN", "tax", {
        nbpProvider: emptyNbp,
        ecbProvider: ecb,
        db: appPool,
      }),
    ).rejects.toBeInstanceOf(MissingFixError);

    // Second miss increments attempts idempotently instead of duplicating row
    await expect(
      fix("2025-01-03", "TRY", "PLN", "tax", {
        nbpProvider: emptyNbp,
        ecbProvider: ecb,
        db: appPool,
      }),
    ).rejects.toThrow(/MISSING_FIX/);

    const gapsRes = await appPool.query<{
      source: string;
      from_currency: string;
      to_currency: string;
      requested_day: string;
      mode: string;
      status: string;
      attempts: number;
      last_error: string | null;
    }>(
      `SELECT source, from_currency, to_currency, requested_day::text, mode, status, attempts, last_error
       FROM public.market_gaps
       WHERE from_currency = 'TRY' AND to_currency = 'PLN' AND requested_day = '2025-01-03' AND mode = 'tax'`,
    );
    expect(gapsRes.rows).toHaveLength(1);
    expect(gapsRes.rows[0]).toMatchObject({
      source: "nbp:a",
      from_currency: "TRY",
      to_currency: "PLN",
      requested_day: "2025-01-03",
      mode: "tax",
      status: "pending",
      attempts: 2,
    });
    expect(gapsRes.rows[0]?.last_error).toContain("MISSING_FIX");
  });

  it("enforces role boundaries on market_quotes & market_gaps and serves cached market_quotes to app role", async () => {
    // Worker inserts public market quote into shared cache
    await upsertMarketQuote(workerPool, {
      instrument: "USD/PLN",
      currency: "PLN",
      value: { n: 5189n, d: 1250n },
      at: "2025-01-03T12:00:00.000Z",
      source: "nbp:a",
      basis: "fixing",
      effectiveDay: "2025-01-03",
      tableNumber: "002/A/NBP/2025",
    });

    // App role serves exact-day cached quote via fix() with ZERO external HTTP calls
    let httpCalls = 0;
    const countingOfflineNbp = new NbpTableAProvider({
      httpGet: async () => {
        httpCalls++;
        return { status: 404, text: "404 NotFound" };
      },
    });
    const countingOfflineEcb = new EcbExrProvider({
      httpGet: async () => {
        httpCalls++;
        return { status: 404, text: "" };
      },
    });
    const cachedQuote = await fix("2025-01-03", "USD", "PLN", "ledger", {
      nbpProvider: countingOfflineNbp,
      ecbProvider: countingOfflineEcb,
      db: appPool,
    });
    expect(httpCalls).toBe(0);
    expect(cachedQuote.source).toBe("nbp:a");
    expect(cachedQuote.value).toEqual({ n: 5189n, d: 1250n });
    expect(cachedQuote.tableNumber).toBe("002/A/NBP/2025");

    // Weekend day (2025-01-05) falls back to cached 2025-01-03 after provider returns 404
    const weekendCached = await fix("2025-01-05", "USD", "PLN", "ledger", {
      nbpProvider: countingOfflineNbp,
      ecbProvider: countingOfflineEcb,
      db: appPool,
    });
    expect(weekendCached.effectiveDay).toBe("2025-01-03");
    expect(weekendCached.value).toEqual({ n: 5189n, d: 1250n });

    // App role CANNOT write or delete market_quotes (42501)
    await expect(
      upsertMarketQuote(appPool, {
        instrument: "EUR/PLN",
        currency: "PLN",
        value: { n: 427n, d: 100n },
        at: "2025-01-03T12:00:00.000Z",
        source: "nbp:a",
        basis: "fixing",
        effectiveDay: "2025-01-03",
        tableNumber: "002/A/NBP/2025",
      }),
    ).rejects.toMatchObject({ code: "42501" });

    // App & worker CANNOT delete market_gaps (42501)
    await expect(appPool.query("DELETE FROM public.market_gaps")).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      workerPool.query("DELETE FROM public.market_gaps"),
    ).rejects.toMatchObject({ code: "42501" });

    // bootstrap, auth, audit roles have ZERO access to fx_snapshots, market_quotes, market_gaps
    for (const restrictedPool of [bootstrapPool, authPool, auditPool]) {
      for (const table of [
        "public.fx_snapshots",
        "public.market_quotes",
        "public.market_gaps",
      ]) {
        await expect(
          restrictedPool.query(`SELECT 1 FROM ${table} LIMIT 1`),
        ).rejects.toMatchObject({ code: "42501" });
      }
    }

    // Also verify memberA can insert a snapshot in shared scope
    const memberSnap = await withScope(
      memberACtx,
      async (tx) =>
        recordFxSnapshot(tx, aShared, {
          sourceMoney: { minor: 10000n, currency: "USD" },
          quote: cachedQuote,
          requestedDay: "2025-01-03",
          mode: "ledger",
        }),
      { pool: appPool },
    );
    expect(memberSnap.minor).toBe(41512n);
    expect(bShared.workspace_id).not.toBe(aShared.workspace_id);
  });

  it("upgrades cleanly from migrations 001..007 to 008_fx.sql while preserving existing ledger rows", async () => {
    const upgradeUrl = await db.createFreshDatabase();
    const allMigrations = await loadMigrationFiles();
    const preDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-fx-upgrade-"),
    );

    try {
      for (const m of allMigrations) {
        if (m.version <= 7) {
          await fs.writeFile(path.join(preDir, m.name), m.sql, "utf8");
        }
      }

      const preMig = await migrate({
        connectionString: upgradeUrl,
        migrationsDir: preDir,
      });
      expect(preMig.appliedVersions).toEqual([1, 2, 3, 4, 5, 6, 7]);

      // Seed a pre-upgrade ledger account & transaction (with fx_snapshot_id = NULL)
      const upgAdmin = db.createPool(upgradeUrl);
      const upgBoot = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_bootstrap"], upgradeUrl),
      );
      const upgApp = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_app"], upgradeUrl),
      );

      const uId = crypto.randomUUID();
      const uCtx = await provision(uId, { db: upgBoot });
      const uShared = await loadScope(upgAdmin, uCtx.workspace_id, "shared");

      const txId = await withScope(
        uCtx,
        async (tx) => {
          const acc = await tx.client.query<{ id: string }>(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_balance_minor, opening_balance_on
             )
             VALUES ($1, $2, $3, $4, 'Pre-upgrade', 'checking', 'PLN', 1000, '2025-01-01')
             RETURNING id`,
            [
              uShared.workspace_id,
              uShared.scope_id,
              uShared.owner_user_id,
              uShared.visibility,
            ],
          );
          const t = await tx.client.query<{ id: string }>(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, amount_minor, currency
             )
             VALUES ($1, $2, $3, $4, $5, '2025-01-02', 500, 'PLN')
             RETURNING id`,
            [
              uShared.workspace_id,
              uShared.scope_id,
              uShared.owner_user_id,
              uShared.visibility,
              acc.rows[0]!.id,
            ],
          );
          return t.rows[0]!.id;
        },
        { pool: upgApp },
      );

      // Upgrade in place to 008_fx.sql
      const upgraded = await migrate({ connectionString: upgradeUrl });
      expect(upgraded.appliedVersions).toEqual(
        await getExpectedMigrationVersions(),
      );
      expect(upgraded.appliedVersions).toContain(8);

      // Verify pre-upgrade transaction survived and transactions_fx_snapshot_fk is active
      const checkRes = await withScope(
        uCtx,
        async (tx) => {
          const r = await tx.client.query<{ id: string; amount_minor: string }>(
            "SELECT id, amount_minor::text FROM public.transactions WHERE id = $1::uuid",
            [txId],
          );
          return r.rows[0];
        },
        { pool: upgApp },
      );
      expect(checkRes).toEqual({ id: txId, amount_minor: "500" });

      // Attempting to point existing transaction to a nonexistent fx_snapshot_id fails with 23503
      await expect(
        withScope(
          uCtx,
          async (tx) => {
            await tx.client.query(
              "UPDATE public.transactions SET fx_snapshot_id = $1::uuid WHERE id = $2::uuid",
              [crypto.randomUUID(), txId],
            );
          },
          { pool: upgApp },
        ),
      ).rejects.toMatchObject({ code: "23503" });
    } finally {
      await fs.rm(preDir, { recursive: true, force: true });
    }
  }, 60_000);
});
