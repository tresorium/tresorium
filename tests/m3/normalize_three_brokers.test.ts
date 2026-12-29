import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  detectBrokerParser,
  parseTrades,
  previewBrokerImport,
} from "../../packages/core/src/broker.js";
import type { BrokerParser } from "../../packages/core/src/ports.js";
import { ValidationError } from "../../packages/core/src/types.js";
import type { Trade } from "../../packages/core/src/wealth/trades.js";
import {
  bossaBrokerParser,
  mbankEmaklerBrokerParser,
  PL_BROKER_PARSERS,
  xtbBrokerParser,
} from "../../packages/country-packs/pl/brokers.js";
import {
  plCountryPack,
  registerPlCountryPack,
} from "../../packages/country-packs/pl/index.js";
import { getPack } from "../../packages/country-packs/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import { readGrid } from "../../packages/imports/src/grid.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BROKERS_FIXTURE_PATH = path.resolve(
  __dirname,
  "../fixtures/pl/brokers.json",
);

interface JsonSerializedTrade {
  readonly portfolioId: string;
  readonly instrument: {
    readonly isin: string | null;
    readonly mic: string | null;
    readonly symbol: string;
    readonly name: string;
    readonly kind:
      | "equity"
      | "etf"
      | "fund"
      | "bond"
      | "crypto"
      | "metal"
      | "other";
    readonly currency: string;
    readonly scale: number;
  } | null;
  readonly kind: Trade["kind"];
  readonly occurredAt: string;
  readonly sequence: number;
  readonly taxDay: string;
  readonly quantity: { readonly atoms: string; readonly scale: number } | null;
  readonly gross: { readonly minor: string; readonly currency: string } | null;
  readonly fee: { readonly minor: string; readonly currency: string } | null;
  readonly splitRatio: { readonly n: string; readonly d: string } | null;
  readonly externalId: string | null;
}

interface BrokerGoldenFixture {
  readonly brokerKey: string;
  readonly parserId: string;
  readonly brokerName: string;
  readonly exportVersion: string;
  readonly synthetic: boolean;
  readonly verifiedOnRealSample: boolean;
  readonly encoding: string;
  readonly delimiter: "," | ";" | "\t" | "|";
  readonly dateFormat: string;
  readonly decimalSeparator: string;
  readonly confirmedHeaders: readonly string[];
  readonly columnMap: Record<string, string>;
  readonly rawCsv: string;
  readonly expectedControlTotals: {
    readonly tradeCount: number;
    readonly grossByCurrency: Record<string, string>;
    readonly feeByCurrency: Record<string, string>;
    readonly netCashByCurrency: Record<string, string>;
  };
  readonly expectedTrades: readonly JsonSerializedTrade[];
}

interface BrokersFixturesFile {
  readonly synthetic: boolean;
  readonly verifiedOnRealSample: boolean;
  readonly notice: string;
  readonly brokers: readonly BrokerGoldenFixture[];
  readonly edgeCases: {
    readonly intradayConflictNoTime: {
      readonly brokerKey: string;
      readonly rawCsv: string;
    };
    readonly ambiguousTaxDay: {
      readonly brokerKey: string;
      readonly rawCsv: string;
    };
    readonly missingIsinAndErrors: {
      readonly brokerKey: string;
      readonly rawCsv: string;
    };
    readonly duplicateIntradayFillsWithoutId: {
      readonly brokerKey: string;
      readonly rawCsv: string;
    };
    readonly customFormattedCsv: {
      readonly brokerKey: string;
      readonly rawCsv: string;
    };
  };
}

const brokersFixtures = JSON.parse(
  readFileSync(BROKERS_FIXTURE_PATH, "utf8"),
) as BrokersFixturesFile;

function hydrateExpectedTrades(
  items: readonly JsonSerializedTrade[],
  portfolioIdOverride?: string,
): Trade[] {
  return items.map((t) => ({
    portfolioId: portfolioIdOverride ?? t.portfolioId,
    instrument: t.instrument ? { ...t.instrument } : null,
    kind: t.kind,
    occurredAt: t.occurredAt,
    sequence: t.sequence,
    taxDay: t.taxDay,
    quantity: t.quantity
      ? { atoms: BigInt(t.quantity.atoms), scale: t.quantity.scale }
      : null,
    gross: t.gross
      ? { minor: BigInt(t.gross.minor), currency: t.gross.currency }
      : null,
    fee: t.fee ? { minor: BigInt(t.fee.minor), currency: t.fee.currency } : null,
    splitRatio: t.splitRatio
      ? { n: BigInt(t.splitRatio.n), d: BigInt(t.splitRatio.d) }
      : null,
    externalId: t.externalId,
  }));
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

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
        throw new Error(`Unsupported CP1250 char in test: ${ch}`);
      }
      out[i] = code;
    }
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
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

describe("M3-02 · normalize_three_brokers (XTB, BOSSA, mBank eMakler, generic CSV)", () => {
  it("exposes three versioned PL BrokerParser extensions in plCountryPack with synthetic transparency", () => {
    expect(brokersFixtures.synthetic).toBe(true);
    expect(brokersFixtures.verifiedOnRealSample).toBe(false);
    expect(PL_BROKER_PARSERS).toHaveLength(3);

    for (const parser of [
      xtbBrokerParser,
      bossaBrokerParser,
      mbankEmaklerBrokerParser,
    ]) {
      const ext: BrokerParser = parser;
      expect(typeof ext.id).toBe("string");
      expect(typeof ext.version).toBe("string");
      expect(typeof ext.run).toBe("function");
      expect(parser.verifiedOnRealSample).toBe(false);
      expect(parser.confirmedHeaders.length).toBeGreaterThan(0);
    }

    registerPlCountryPack();
    const plPack = getPack("pl");
    expect(plPack).toBeDefined();
    expect(plPack?.brokerParsers.map((p) => p.id)).toEqual([
      "pl-xtb",
      "pl-bossa",
      "pl-mbank-emakler",
    ]);
    expect(plCountryPack.brokerParsers).toHaveLength(3);
  });

  for (const fixture of brokersFixtures.brokers) {
    it(`normalizes ${fixture.brokerName} (${fixture.brokerKey}) via readGrid -> parseTrades with exact fees, currencies, trade dates and settlement taxDay`, async () => {
      registerPlCountryPack();
      const grid = await readGrid(encodeUtf8(fixture.rawCsv), fixture.encoding, {
        delimiter: fixture.delimiter,
      });

      const events = parseTrades(grid, fixture.brokerKey);
      const expected = hydrateExpectedTrades(fixture.expectedTrades);
      expect(events).toEqual(expected);

      // Verify statement-level auto-detection for PL brokers as well
      if (fixture.brokerKey !== "generic") {
        const detected = detectBrokerParser(grid);
        expect(detected).not.toBeNull();
        expect(detected?.id).toBe(fixture.parserId);
        expect(detected?.run(grid)).toEqual(expected);
      }

      const preview = previewBrokerImport(grid, fixture.brokerKey);
      expect(preview.rejectedRows).toHaveLength(0);
      expect(preview.missingIsins).toHaveLength(0);
      expect(preview.intradayOrderConflicts).toHaveLength(0);
      expect(preview.ambiguousTaxDays).toHaveLength(0);
      expect(preview.controlCheck.matched).toBe(true);
      expect(preview.controlCheck.tradeCount).toBe(
        fixture.expectedControlTotals.tradeCount,
      );
      expect(preview.controlCheck.grossByCurrency).toEqual(
        fixture.expectedControlTotals.grossByCurrency,
      );
      expect(preview.controlCheck.feeByCurrency).toEqual(
        fixture.expectedControlTotals.feeByCurrency,
      );
      expect(preview.controlCheck.netCashByCurrency).toEqual(
        fixture.expectedControlTotals.netCashByCurrency,
      );
    });
  }

  it("handles genuine Windows-1250 bytes, custom CSV column mappings, and varied date/decimal/sign formats", async () => {
    registerPlCountryPack();
    const mbankFixture = brokersFixtures.brokers.find(
      (b) => b.brokerKey === "mbank_emakler",
    )!;
    const cp1250Grid = await readGrid(
      encodeWindows1250(mbankFixture.rawCsv),
      "windows-1250",
      { delimiter: ";" },
    );
    expect(parseTrades(cp1250Grid, "mbank_emakler")).toEqual(
      hydrateExpectedTrades(mbankFixture.expectedTrades),
    );

    const customGrid = await readGrid(
      encodeUtf8(brokersFixtures.edgeCases.customFormattedCsv.rawCsv),
      "utf-8",
      { delimiter: "|" },
    );
    const customEvents = parseTrades(customGrid, "generic", {
      mapping: {
        delimiter: "|",
        headerRowIndex: 0,
        dateFormat: "DD/MM/YYYY",
        decimalSeparator: ".",
        columns: {
          occurredAt: 0,
          taxDay: 1,
          kind: 2,
          symbol: 3,
          isin: 4,
          mic: 5,
          quantity: 6,
          unitPrice: 7,
          gross: 8,
          fee: 9,
          currency: 10,
        },
      },
    });

    expect(customEvents).toHaveLength(1);
    expect(customEvents[0]).toMatchObject({
      kind: "buy",
      occurredAt: "2026-05-04T00:00:00.000Z",
      taxDay: "2026-05-06",
      quantity: { atoms: 300000000n, scale: 8 },
      gross: { minor: 118650n, currency: "PLN" },
      fee: { minor: 450n, currency: "PLN" },
      instrument: {
        isin: "PLDINPL00011",
        mic: "XWAR",
        symbol: "DNP",
        currency: "PLN",
        scale: 8,
      },
    });
  });

  it("requires explicit confirmation when intraday conflict lacks time order or taxDay is ambiguous", async () => {
    registerPlCountryPack();

    // 1. Intraday conflict without time order
    const conflictGrid = await readGrid(
      encodeUtf8(brokersFixtures.edgeCases.intradayConflictNoTime.rawCsv),
      "utf-8",
      { delimiter: ";" },
    );
    const conflictPreview = previewBrokerImport(conflictGrid, "bossa");
    expect(conflictPreview.intradayOrderConflicts).toHaveLength(1);
    expect(conflictPreview.intradayOrderConflicts[0]!.hasMixedDirections).toBe(
      true,
    );
    expect(conflictPreview.requiresConfirmation.intradayOrder).toBe(true);

    expect(() => parseTrades(conflictGrid, "bossa")).toThrow(ValidationError);

    // Supplying distinct sequenceOverrides WITHOUT confirmations.intradayOrder MUST still flag conflict & throw 422 CONFIRMATION_REQUIRED
    const unconfirmedOverridePreview = previewBrokerImport(conflictGrid, "bossa", {
      sequenceOverrides: { "0": 2, "1": 1 },
    });
    expect(unconfirmedOverridePreview.intradayOrderConflicts).toHaveLength(1);
    expect(unconfirmedOverridePreview.requiresConfirmation.intradayOrder).toBe(
      true,
    );
    expect(() =>
      parseTrades(conflictGrid, "bossa", {
        sequenceOverrides: { "0": 2, "1": 1 },
      }),
    ).toThrow(ValidationError);

    // Colliding sequenceOverrides WITH confirmations.intradayOrder MUST fail 422 INVALID_SEQUENCE
    expect(() =>
      parseTrades(conflictGrid, "bossa", {
        confirmations: { intradayOrder: true },
        sequenceOverrides: { "0": 1, "1": 1 },
      }),
    ).toThrow(ValidationError);

    // Custom mapping with a fixed non-generic PL broker MUST reject with ValidationError (INVALID_MAPPING_BROKER)
    expect(() =>
      previewBrokerImport(conflictGrid, "xtb", {
        mapping: {
          headerRowIndex: 0,
          columns: { occurredDate: 0, kind: 7, symbol: 4, quantity: 8, gross: 10 },
          dateFormat: "DD.MM.YYYY",
          decimalSeparator: ",",
          defaultCurrency: "PLN",
        },
      }),
    ).toThrow(ValidationError);

    const confirmedConflict = parseTrades(conflictGrid, "bossa", {
      confirmations: { intradayOrder: true },
      sequenceOverrides: { "0": 2, "1": 1 },
    });
    expect(confirmedConflict).toHaveLength(2);
    expect(confirmedConflict[0]!.sequence).toBe(2);
    expect(confirmedConflict[1]!.sequence).toBe(1);

    // 2. Ambiguous taxDay (cross-year settlement + missing settlement date)
    const taxGrid = await readGrid(
      encodeUtf8(brokersFixtures.edgeCases.ambiguousTaxDay.rawCsv),
      "utf-8",
      { delimiter: ";" },
    );
    const taxPreview = previewBrokerImport(taxGrid, "xtb");
    expect(taxPreview.ambiguousTaxDays).toHaveLength(2);
    expect(taxPreview.ambiguousTaxDays.map((a) => a.reason)).toEqual([
      "CROSS_YEAR_SETTLEMENT",
      "MISSING_SETTLEMENT_DATE",
    ]);
    expect(taxPreview.requiresConfirmation.taxDay).toBe(true);

    expect(() => parseTrades(taxGrid, "xtb")).toThrow(ValidationError);

    const confirmedTax = parseTrades(taxGrid, "xtb", {
      confirmations: { taxDay: true },
      taxDayOverrides: { "1": "2026-02-12" },
    });
    expect(confirmedTax[0]!.taxDay).toBe("2026-01-02");
    expect(confirmedTax[1]!.taxDay).toBe("2026-02-12");
  });

  it("surfaces rejected rows, statement value mismatches, missing ISINs, and deterministic occurrence hashes for duplicate intraday fills", async () => {
    registerPlCountryPack();

    const edgeGrid = await readGrid(
      encodeUtf8(brokersFixtures.edgeCases.missingIsinAndErrors.rawCsv),
      "utf-8",
      { delimiter: ";" },
    );
    const edgePreview = previewBrokerImport(edgeGrid, "mbank_emakler");
    expect(edgePreview.events).toHaveLength(1);
    expect(edgePreview.missingIsins).toHaveLength(1);
    expect(edgePreview.missingIsins[0]!.symbol).toBe("PKN");
    expect(edgePreview.rejectedRows).toHaveLength(2);
    expect(edgePreview.rejectedRows.map((r) => r.code)).toEqual([
      "INVALID_DATE",
      "STATEMENT_VALUE_MISMATCH",
    ]);
    expect(edgePreview.controlCheck.matched).toBe(false);

    // ISIN override resolves missingIsins cleanly
    const resolvedIsinPreview = previewBrokerImport(edgeGrid, "mbank_emakler", {
      isinOverrides: { "0": "PLPKN0000018" },
    });
    expect(resolvedIsinPreview.missingIsins).toHaveLength(0);
    const resolvedInst = resolvedIsinPreview.events[0]!.instrument;
    expect(typeof resolvedInst === "object" && resolvedInst !== null ? resolvedInst.isin : null).toBe(
      "PLPKN0000018",
    );

    // Duplicate identical intraday fills without external ID get distinct occurrence keys
    const dupGrid = await readGrid(
      encodeUtf8(
        brokersFixtures.edgeCases.duplicateIntradayFillsWithoutId.rawCsv,
      ),
      "utf-8",
      { delimiter: "," },
    );
    const dupTrades = parseTrades(dupGrid, "generic");
    expect(dupTrades).toHaveLength(2);
    expect(dupTrades[0]!.externalId).not.toBe(dupTrades[1]!.externalId);
    expect(dupTrades[0]!.externalId).toMatch(/:1$/);
    expect(dupTrades[1]!.externalId).toMatch(/:2$/);
  });
});

describe("M3-02 · Broker Import API: preview, atomic commit, idempotent re-import, confirmation gates, RBAC & RLS", () => {
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;
  const origin = "http://localhost:3302";

  beforeAll(async () => {
    registerPlCountryPack();
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    adminPool = db.createPool(db.connectionString);

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

    appPool = db.createPool(appUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    authPool = db.createPool(authUrl);
    auditPool = db.createPool(auditUrl);

    const keyring = createKeyring({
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
  }, 60_000);

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await adminPool?.end().catch(() => undefined);
    await db?.cleanup();
  }, 60_000);

  async function signUpUser(name: string) {
    const email = `m3-02-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `BrokerTest!-${crypto.randomBytes(6).toString("hex")}`;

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

    const wsRes = await app.inject({
      method: "GET",
      url: "/api/v1/workspaces",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(wsRes.statusCode).toBe(200);
    const workspaceId = (wsRes.json() as { activeWorkspaceId: string })
      .activeWorkspaceId;

    return { userId, workspaceId, jar, csrfToken };
  }

  async function signUpAndEnableInvestments(name: string) {
    const user = await signUpUser(name);

    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": user.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { enabledModules: ["investments_net_worth", "household"] },
    });
    expect(modRes.statusCode).toBe(200);

    return user;
  }

  async function createPortfolioApi(
    user: { workspaceId: string; jar: Map<string, string>; csrfToken: string },
    input: { name: string; brokerName: string; currency: string },
  ): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": user.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        name: input.name,
        taxWrapper: "taxable",
        assetClass: "mixed",
        currency: input.currency,
        brokerName: input.brokerName,
        visibility: "shared",
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { portfolio: { id: string } }).portfolio.id;
  }

  it("previews and atomically commits XTB, BOSSA, mBank eMakler, and generic CSV, and re-importing inserts 0 new rows", async () => {
    const owner = await signUpAndEnableInvestments("BrokerImporter");
    const foreignUser = await signUpAndEnableInvestments("ForeignUser");

    for (const fixture of brokersFixtures.brokers) {
      const portfolioId = await createPortfolioApi(owner, {
        name: `${fixture.brokerName} Main`,
        brokerName: fixture.brokerName,
        currency: "PLN",
      });
      const fileBase64 = toBase64(encodeUtf8(fixture.rawCsv));

      // 1. Preview
      const previewRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/broker-import/preview`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          broker: fixture.brokerKey,
          fileBase64,
          encoding: fixture.encoding,
          delimiter: fixture.delimiter,
        },
      });
      expect(previewRes.statusCode).toBe(200);
      const previewBody = previewRes.json() as {
        portfolioId: string;
        brokerId: string;
        previewDigest: string;
        summary: {
          parsedCount: number;
          newCount: number;
          duplicateCount: number;
          rejectedCount: number;
        };
        controlCheck: { matched: boolean };
      };
      expect(previewBody.portfolioId).toBe(portfolioId);
      expect(previewBody.brokerId).toBe(fixture.parserId);
      expect(previewBody.summary.parsedCount).toBe(
        fixture.expectedTrades.length,
      );
      expect(previewBody.summary.newCount).toBe(fixture.expectedTrades.length);
      expect(previewBody.summary.duplicateCount).toBe(0);
      expect(previewBody.summary.rejectedCount).toBe(0);
      expect(previewBody.controlCheck.matched).toBe(true);

      // Foreign user receives 404 on foreign portfolio
      const foreignRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/broker-import/preview`,
        headers: {
          origin,
          cookie: toCookieHeader(foreignUser.jar),
          "x-csrf-token": foreignUser.csrfToken,
          "x-workspace-id": foreignUser.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          broker: fixture.brokerKey,
          fileBase64,
        },
      });
      expect(foreignRes.statusCode).toBe(404);

      // 2. First commit -> inserts all events atomically
      const commit1Res = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/broker-import/commit`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          broker: fixture.brokerKey,
          fileBase64,
          encoding: fixture.encoding,
          delimiter: fixture.delimiter,
          previewDigest: previewBody.previewDigest,
        },
      });
      expect(commit1Res.statusCode).toBe(200);
      const commit1 = commit1Res.json() as {
        insertedCount: number;
        duplicateCount: number;
        trades: unknown[];
      };
      expect(commit1.insertedCount).toBe(fixture.expectedTrades.length);
      expect(commit1.duplicateCount).toBe(0);
      expect(commit1.trades).toHaveLength(fixture.expectedTrades.length);

      // 3. Re-import same file with brand new Idempotency-Key -> 0 new rows!
      const commit2Res = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/broker-import/commit`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          broker: fixture.brokerKey,
          fileBase64,
          encoding: fixture.encoding,
          delimiter: fixture.delimiter,
          previewDigest: previewBody.previewDigest,
        },
      });
      expect(commit2Res.statusCode).toBe(200);
      const commit2 = commit2Res.json() as {
        insertedCount: number;
        duplicateCount: number;
      };
      expect(commit2.insertedCount).toBe(0);
      expect(commit2.duplicateCount).toBe(fixture.expectedTrades.length);
    }
  }, 60_000);

  it("enforces 422 CONFIRMATION_REQUIRED for unconfirmed intraday conflicts and ambiguous taxDay, and preserves atomic duplicate intraday fills", async () => {
    const owner = await signUpAndEnableInvestments("EdgeCaseImporter");
    const portfolioId = await createPortfolioApi(owner, {
      name: "BOSSA Edge",
      brokerName: "BOSSA",
      currency: "PLN",
    });

    // Seed an initial PKOBP buy so same-day sell (20) + buy (30) succeeds once buy is ordered before sell
    const conflictBytes = encodeUtf8(
      brokersFixtures.edgeCases.intradayConflictNoTime.rawCsv,
    );
    const conflictBase64 = toBase64(conflictBytes);

    const unconfirmedRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${portfolioId}/broker-import/commit`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        broker: "bossa",
        fileBase64: conflictBase64,
      },
    });
    expect(unconfirmedRes.statusCode).toBe(422);
    expect((unconfirmedRes.json() as { code: string }).code).toBe(
      "CONFIRMATION_REQUIRED",
    );

    // Preview with distinct sequenceOverrides MUST keep intraday conflict confirmation card active
    const previewWithSeqRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${portfolioId}/broker-import/preview`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        broker: "bossa",
        fileBase64: conflictBase64,
        sequenceOverrides: { "0": 2, "1": 1 },
      },
    });
    expect(previewWithSeqRes.statusCode).toBe(200);
    const previewWithSeqBody = previewWithSeqRes.json() as {
      intradayOrderConflicts: unknown[];
      requiresConfirmation: { intradayOrder: boolean };
    };
    expect(previewWithSeqBody.intradayOrderConflicts).toHaveLength(1);
    expect(previewWithSeqBody.requiresConfirmation.intradayOrder).toBe(true);

    // Commit with distinct sequenceOverrides WITHOUT confirmations.intradayOrder MUST fail 422 CONFIRMATION_REQUIRED
    const unconfirmedOverrideCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${portfolioId}/broker-import/commit`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        broker: "bossa",
        fileBase64: conflictBase64,
        sequenceOverrides: { "0": 2, "1": 1 },
      },
    });
    expect(unconfirmedOverrideCommitRes.statusCode).toBe(422);
    expect(
      (unconfirmedOverrideCommitRes.json() as { code: string }).code,
    ).toBe("CONFIRMATION_REQUIRED");

    // Commit with colliding sequenceOverrides WITH confirmations.intradayOrder MUST fail 422 INVALID_SEQUENCE
    const collidingSeqCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${portfolioId}/broker-import/commit`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        broker: "bossa",
        fileBase64: conflictBase64,
        confirmations: { intradayOrder: true },
        sequenceOverrides: { "0": 1, "1": 1 },
      },
    });
    expect(collidingSeqCommitRes.statusCode).toBe(422);
    expect((collidingSeqCommitRes.json() as { code: string }).code).toBe(
      "INVALID_SEQUENCE",
    );

    // Preview & commit sending custom mapping with fixed PL broker ("xtb") MUST reject 422 INVALID_MAPPING_BROKER
    const invalidMappingPreviewRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${portfolioId}/broker-import/preview`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        broker: "xtb",
        fileBase64: conflictBase64,
        mapping: {
          headerRowIndex: 0,
          columns: { occurredDate: 0, kind: 7, symbol: 4, quantity: 8, gross: 10 },
          dateFormat: "DD.MM.YYYY",
          decimalSeparator: ",",
          defaultCurrency: "PLN",
        },
      },
    });
    expect(invalidMappingPreviewRes.statusCode).toBe(422);
    expect((invalidMappingPreviewRes.json() as { code: string }).code).toBe(
      "INVALID_MAPPING_BROKER",
    );

    // Confirmed intraday conflict with explicit buy-before-sell sequence commits atomically
    const confirmedConflictRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${portfolioId}/broker-import/commit`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        broker: "bossa",
        fileBase64: conflictBase64,
        confirmations: { intradayOrder: true },
        sequenceOverrides: { "0": 2, "1": 1 },
      },
    });
    expect(confirmedConflictRes.statusCode).toBe(200);
    const confirmedConflictBody = confirmedConflictRes.json() as {
      insertedCount: number;
      trades: Array<{ sequence: number; kind: string }>;
    };
    expect(confirmedConflictBody.insertedCount).toBe(2);
    expect(confirmedConflictBody.trades.map((t) => [t.kind, t.sequence])).toEqual([
      ["buy", 1],
      ["sell", 2],
    ]);

    // Ambiguous taxDay without confirmation -> 422 CONFIRMATION_REQUIRED
    const taxBase64 = toBase64(
      encodeUtf8(brokersFixtures.edgeCases.ambiguousTaxDay.rawCsv),
    );
    const unconfirmedTaxRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${portfolioId}/broker-import/commit`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        broker: "xtb",
        fileBase64: taxBase64,
      },
    });
    expect(unconfirmedTaxRes.statusCode).toBe(422);
    expect((unconfirmedTaxRes.json() as { code: string }).code).toBe(
      "CONFIRMATION_REQUIRED",
    );

    // Confirmed taxDay with override commits cleanly, then re-commit yields 0 new
    const confirmedTaxRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${portfolioId}/broker-import/commit`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        broker: "xtb",
        fileBase64: taxBase64,
        confirmations: { taxDay: true },
        taxDayOverrides: { "1": "2026-02-12" },
      },
    });
    expect(confirmedTaxRes.statusCode).toBe(200);
    expect((confirmedTaxRes.json() as { insertedCount: number }).insertedCount).toBe(
      2,
    );

    // Duplicate intraday fills without ID: first commit inserts 2, second inserts 0
    const dupBase64 = toBase64(
      encodeUtf8(
        brokersFixtures.edgeCases.duplicateIntradayFillsWithoutId.rawCsv,
      ),
    );
    const dup1 = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${portfolioId}/broker-import/commit`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        broker: "generic",
        fileBase64: dupBase64,
      },
    });
    expect(dup1.statusCode).toBe(200);
    expect((dup1.json() as { insertedCount: number }).insertedCount).toBe(2);

    const dup2 = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${portfolioId}/broker-import/commit`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        broker: "generic",
        fileBase64: dupBase64,
      },
    });
    expect(dup2.statusCode).toBe(200);
    const dup2Body = dup2.json() as {
      insertedCount: number;
      duplicateCount: number;
    };
    expect(dup2Body.insertedCount).toBe(0);
    expect(dup2Body.duplicateCount).toBe(2);
  }, 60_000);

  it("gates /broker-import behind investments_net_worth module, rejects viewer writes with 403, and rolls back rejected/mismatched commits", async () => {
    const owner = await signUpUser("GatedOwner");
    const viewer = await signUpUser("GatedViewer");

    const hhRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        name: "Broker Import HH",
        kind: "household",
        baseCurrency: "PLN",
        country: "PL",
      },
    });
    expect(hhRes.statusCode).toBe(201);
    const hhId = (hhRes.json() as { workspace: { id: string } }).workspace.id;

    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'viewer', 'active')`,
      [hhId, viewer.userId],
    );
    await adminPool.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'private')
       ON CONFLICT DO NOTHING`,
      [hhId, viewer.userId],
    );

    const xtbFixture = brokersFixtures.brokers.find((b) => b.brokerKey === "xtb")!;
    const xtbBase64 = toBase64(encodeUtf8(xtbFixture.rawCsv));
    const dummyPortfolioId = "00000000-0000-4000-8000-000000000001";

    // 1. Module disabled -> 403 MODULE_DISABLED on parsers, preview, commit
    const disabledParsersRes = await app.inject({
      method: "GET",
      url: "/api/v1/broker-import/parsers",
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(disabledParsersRes.statusCode).toBe(403);
    expect((disabledParsersRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    const disabledPreviewRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${dummyPortfolioId}/broker-import/preview`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "content-type": "application/json",
      },
      payload: { broker: "xtb", fileBase64: xtbBase64 },
    });
    expect(disabledPreviewRes.statusCode).toBe(403);
    expect((disabledPreviewRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    const disabledCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${dummyPortfolioId}/broker-import/commit`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { broker: "xtb", fileBase64: xtbBase64 },
    });
    expect(disabledCommitRes.statusCode).toBe(403);
    expect((disabledCommitRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    // 2. Enable investments_net_worth -> list parsers works
    const enableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { enabledModules: ["investments_net_worth", "household"] },
    });
    expect(enableRes.statusCode).toBe(200);

    const parsersRes = await app.inject({
      method: "GET",
      url: "/api/v1/broker-import/parsers",
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(parsersRes.statusCode).toBe(200);
    const parserIds = (
      parsersRes.json() as { parsers: Array<{ id: string }> }
    ).parsers.map((p) => p.id);
    expect(parserIds).toEqual(
      expect.arrayContaining(["pl-xtb", "pl-bossa", "pl-mbank-emakler", "generic"]),
    );

    const hhPortfolioId = await createPortfolioApi(
      { workspaceId: hhId, jar: owner.jar, csrfToken: owner.csrfToken },
      { name: "HH Shared Portfolio", brokerName: "mBank eMakler", currency: "PLN" },
    );

    // 3. Viewer -> 403 Forbidden on both preview and commit
    const viewerPreviewRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${hhPortfolioId}/broker-import/preview`,
      headers: {
        origin,
        cookie: toCookieHeader(viewer.jar),
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": hhId,
        "content-type": "application/json",
      },
      payload: { broker: "xtb", fileBase64: xtbBase64 },
    });
    expect(viewerPreviewRes.statusCode).toBe(403);

    const viewerCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${hhPortfolioId}/broker-import/commit`,
      headers: {
        origin,
        cookie: toCookieHeader(viewer.jar),
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { broker: "xtb", fileBase64: xtbBase64 },
    });
    expect(viewerCommitRes.statusCode).toBe(403);

    // 4. Value-mismatch statement -> 422 STATEMENT_VALUE_MISMATCH and 0 trades persisted
    const mismatchBase64 = toBase64(
      encodeUtf8(brokersFixtures.edgeCases.missingIsinAndErrors.rawCsv),
    );
    const mismatchCommitRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${hhPortfolioId}/broker-import/commit`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        broker: "mbank_emakler",
        fileBase64: mismatchBase64,
        skipRejected: true,
      },
    });
    expect(mismatchCommitRes.statusCode).toBe(422);
    expect((mismatchCommitRes.json() as { code: string }).code).toBe(
      "STATEMENT_VALUE_MISMATCH",
    );

    const detailAfterRollback = await app.inject({
      method: "GET",
      url: `/api/v1/portfolios/${hhPortfolioId}`,
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(detailAfterRollback.statusCode).toBe(200);
    expect(
      (detailAfterRollback.json() as { trades: unknown[] }).trades,
    ).toHaveLength(0);
  }, 60_000);
});
