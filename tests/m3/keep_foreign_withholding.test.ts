import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import type { MoneyTx } from "../../packages/core/src/money.js";
import type { PriceProvider, Quote } from "../../packages/core/src/ports.js";
import {
  dividend,
  listPortfolioDividends,
  recordDividend,
  summarizeDividends,
  summarizePortfolioPnl,
  unrealized,
} from "../../packages/core/src/wealth/dividends.js";
import {
  fifo,
  getCurrentPortfolioLots,
  type PricedTrade,
  recomputePortfolioLots,
} from "../../packages/core/src/wealth/fifo.js";
import {
  createPortfolio,
  listPortfolioPositions,
  record,
  upsertInstrument,
} from "../../packages/core/src/wealth/trades.js";
import {
  NBP_TABLE_A_SOURCE,
  NbpTableAProvider,
} from "../../packages/country-packs/pl/fx.js";
import { priceForTax, priceTradesForTax } from "../../packages/country-packs/pl/taxFx.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import tableAFixture from "../fixtures/pl/table-a.json";
import { createTestDatabase, type TestDatabase } from "../pg.js";

const OFFICIAL_NBP_TABLES_JSON = JSON.stringify(tableAFixture.tables);

function createOfficialTableAMockProvider(options?: {
  readonly onRequest?: (url: string) => void;
  readonly overrideStatus?: () => number;
}): NbpTableAProvider {
  return new NbpTableAProvider({
    httpGet: async (url) => {
      options?.onRequest?.(url);
      const status = options?.overrideStatus?.() ?? 200;
      return {
        status,
        text: status === 200 ? OFFICIAL_NBP_TABLES_JSON : "Service Unavailable",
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

describe("M3-05 · Dividends, foreign withholding tax separation, DRIP reinvest, and 4-bucket P&L", () => {
  it("keep_foreign_withholding: computes exact dividend(10000n, 1500n, 100n).net === 8400n, unrealized(mark, basis), and leaves FIFO lot units & cost basis untouched", () => {
    const breakdown = dividend(10000n, 1500n, 100n);
    expect(breakdown).toEqual({
      net: 8400n,
      gross: 10000n,
      withheld: 1500n,
    });
    expect(breakdown.net).toBe(8400n);

    expect(dividend(5000n, 0n, 0n)).toEqual({
      net: 5000n,
      gross: 5000n,
      withheld: 0n,
    });
    expect(dividend(1000n, 1000n, 0n).net).toBe(0n);

    expect(() => dividend(-1n, 0n, 0n)).toThrow();
    expect(() => dividend(1000n, -1n, 0n)).toThrow();
    expect(() => dividend(1000n, 0n, -1n)).toThrow();
    expect(() => dividend(1000n, 800n, 300n)).toThrow();

    expect(unrealized(52000n, 41512n)).toBe(10488n);
    expect(unrealized(35000n, 41512n)).toBe(-6512n);
    expect(unrealized(41512n, 41512n)).toBe(0n);

    // FIFO invariance: recording a dividend between buys & sells NEVER alters remaining units or lot cost basis
    const portfolioId = "11111111-1111-4111-8111-111111111111";
    const instrumentId = "22222222-2222-4222-8222-222222222222";
    const eventsWithDividend: PricedTrade[] = [
      {
        id: "00000001-0000-4000-8000-000000000001",
        portfolioId,
        instrument: instrumentId,
        kind: "buy",
        occurredAt: "2025-01-02T10:00:00.000Z",
        taxDay: "2025-01-02",
        quantity: { atoms: 10n, scale: 0 },
        gross: { minor: 100000n, currency: "PLN" },
        fee: { minor: 1000n, currency: "PLN" },
        grossPln: 100000n,
        feePln: 1000n,
      },
      {
        id: "00000002-0000-4000-8000-000000000002",
        portfolioId,
        instrument: instrumentId,
        kind: "dividend",
        occurredAt: "2025-01-07T10:00:00.000Z",
        taxDay: "2025-01-07",
        gross: { minor: 10000n, currency: "PLN" },
        fee: { minor: 100n, currency: "PLN" },
        grossPln: 10000n,
        feePln: 100n,
      },
      {
        id: "00000003-0000-4000-8000-000000000003",
        portfolioId,
        instrument: instrumentId,
        kind: "sell",
        occurredAt: "2025-01-10T10:00:00.000Z",
        taxDay: "2025-01-10",
        quantity: { atoms: 4n, scale: 0 },
        gross: { minor: 50000n, currency: "PLN" },
        fee: { minor: 200n, currency: "PLN" },
        grossPln: 50000n,
        feePln: 200n,
      },
    ];

    const book = fifo(eventsWithDividend);
    expect(book.positions[0]!.remainingQty.atoms).toBe(6n);
    // Remaining 6/10 of (100000 + 1000) = 60600n, sold 4/10 = 40400n
    expect(book.matches[0]!.costBasisPln).toBe(40400n);
    expect(book.positions[0]!.remainingCostBasisPln).toBe(60600n);
    expect(book.totals.realizedGainPln).toBe(50000n - 200n - 40400n);
    // Dividend is completely excluded from FIFO realizedGainPln and standaloneFeesPln
    expect(book.totals.standaloneFeesPln).toBe(0n);
  });

  describe("PostgreSQL persistence, DRIP atomic reinvest, NBP Table A tax FX, and 4-bucket HTTP API", () => {
    let db: TestDatabase;
    let adminPool: ReturnType<TestDatabase["createPool"]>;
    let appPool: ReturnType<TestDatabase["createPool"]>;
    let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
    let authPool: ReturnType<TestDatabase["createPool"]>;
    let auditPool: ReturnType<TestDatabase["createPool"]>;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let openTxDuringHttpCalls = 0;
    let httpCallCount = 0;
    let nbpStatusOverride = 200;
    const origin = "http://localhost:3305";

    const liveRateProvider: PriceProvider = {
      spot: async (instrument, currency): Promise<Quote> => {
        const up = instrument.toUpperCase();
        if (up === "USD" && currency === "PLN") {
          return {
            instrument: "USD/PLN",
            currency: "PLN",
            // Intentionally distinct from D-1 tax FX 4.1512 -> 3.9500 (79/20)
            value: { n: 79n, d: 20n },
            at: "2025-01-15T14:00:00.000Z",
            source: "live:spot",
            basis: "raw",
          };
        }
        throw new Error(`Unexpected live FX lookup ${instrument}/${currency}`);
      },
      history: async () => [],
    };

    beforeAll(async () => {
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

      const dynamicNbpProvider = createOfficialTableAMockProvider({
        overrideStatus: () => nbpStatusOverride,
        onRequest: () => {
          httpCallCount += 1;
          void adminPool
            .query<{ cnt: string }>(
              `SELECT count(*)::text AS cnt
               FROM pg_catalog.pg_stat_activity
               WHERE datname = current_database()
                 AND state = 'idle in transaction'
                 AND usename LIKE 'tresorium_app%'`,
            )
            .then((res) => {
              if (Number(res.rows[0]?.cnt ?? "0") > 0) {
                openTxDuringHttpCalls += 1;
              }
            })
            .catch(() => undefined);
        },
      });

      // Poison cache db to verify tax FX strictly ignores stale DB cache
      const poisonedCacheDb: MoneyTx = {
        query: async () => ({
          rows: [
            {
              source: NBP_TABLE_A_SOURCE,
              table_number: "999/STALE/CACHE",
              instrument: "USD/PLN",
              currency: "PLN",
              effective_day: "2025-01-03",
              quoted_at: "2025-01-03T12:00:00.000Z",
              basis: "fixing",
              value_n: "999",
              value_d: "100",
            },
          ],
        }),
      };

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
        fxOptions: {
          nbpProvider: dynamicNbpProvider,
          liveProvider: liveRateProvider,
          db: poisonedCacheDb,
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
    }, 60_000);

    afterAll(async () => {
      await app?.close().catch(() => undefined);
      await db?.cleanup();
    }, 60_000);

    async function signUpWorkspace(name: string) {
      const email = `m3-05-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `DivPass!-${crypto.randomBytes(6).toString("hex")}`;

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

    it("persists cash & DRIP dividends with RLS, immutability, and strict FIFO non-interference at core/DB layer", async () => {
      const owner = await signUpWorkspace("Dividend Core Owner");
      const stranger = await signUpWorkspace("Dividend Core Stranger");

      const ctxOwner = {
        workspace_id: owner.workspaceId,
        user_id: owner.userId,
        role: "owner" as const,
      };
      const ctxStranger = {
        workspace_id: stranger.workspaceId,
        user_id: stranger.userId,
        role: "owner" as const,
      };

      const nbpProvider = createOfficialTableAMockProvider();

      // Seed portfolio, instrument, initial buy (10 shares @ $100 USD on 2025-01-07), and Gen 1 lots
      const setup = await withScope(
        ctxOwner,
        async (tx) => {
          const portfolio = await createPortfolio(tx, ctxOwner, {
            name: "US Dividend IBKR",
            taxWrapper: "taxable",
            assetClass: "equity",
            currency: "USD",
            brokerName: "Interactive Brokers",
            visibility: "private",
          });
          const inst = await upsertInstrument(tx, {
            isin: "US0378331005",
            mic: "XNAS",
            symbol: "AAPL",
            name: "Apple Inc.",
            kind: "equity",
            currency: "USD",
            scale: 8,
          });
          const buyId = await record(tx, {
            portfolioId: portfolio.id,
            instrument: inst.id,
            kind: "buy",
            occurredAt: "2025-01-07T14:30:00.000Z",
            taxDay: "2025-01-07",
            quantity: { atoms: 1000000000n, scale: 8 }, // 10.00000000 shares
            gross: { minor: 100000n, currency: "USD" }, // $1000.00 -> 2025-01-03 @ 4.1512 = 415120n PLN
            fee: { minor: 0n, currency: "USD" },
          });
          return { portfolioId: portfolio.id, instrumentId: inst.id, buyId };
        },
        { pool: appPool },
      );

      // Compute tax FX outside tx and persist Gen 1 lots
      const pricedBuy = await priceTradesForTax(
        [
          {
            id: setup.buyId,
            portfolioId: setup.portfolioId,
            instrument: setup.instrumentId,
            kind: "buy",
            occurredAt: "2025-01-07T14:30:00.000Z",
            taxDay: "2025-01-07",
            quantity: { atoms: 1000000000n, scale: 8 },
            gross: { minor: 100000n, currency: "USD" },
            fee: { minor: 0n, currency: "USD" },
          },
        ],
        { nbpProvider },
      );
      await withScope(
        ctxOwner,
        async (tx) => {
          await recomputePortfolioLots(tx, setup.portfolioId, pricedBuy.trades, {
            reason: "initial",
          });
        },
        { pool: appPool },
      );

      // Price US cash dividend OUTSIDE tx: gross $100.00 (2025-01-07), withheld $15.00 (2025-01-10), fee $1.00 (2025-01-08)
      const pricedCashDiv = await priceForTax(
        {
          portfolioId: setup.portfolioId,
          instrument: setup.instrumentId,
          kind: "dividend",
          occurredAt: "2025-01-07T16:00:00.000Z",
          taxDay: "2025-01-07",
          withholdingTaxDay: "2025-01-10",
          feeTaxDay: "2025-01-08",
          gross: { minor: 10000n, currency: "USD" }, // 2025-01-03 @ 4.1512 = 41512n
          withholdingTax: { minor: 1500n, currency: "USD" }, // 2025-01-09 @ 4.1523 = 6228n
          fee: { minor: 100n, currency: "USD" }, // 2025-01-07 @ 4.0770 = 408n (407.7 -> 408n)
        },
        { nbpProvider },
      );

      const cashDiv = await withScope(
        ctxOwner,
        async (tx) =>
          recordDividend(tx, {
            portfolioId: setup.portfolioId,
            instrument: setup.instrumentId,
            country: "US",
            exDay: "2025-01-02",
            payDay: "2025-01-07",
            withholdingTaxDay: "2025-01-10",
            feeTaxDay: "2025-01-08",
            gross: { minor: 10000n, currency: "USD" },
            withheld: { minor: 1500n, currency: "USD" },
            fee: { minor: 100n, currency: "USD" },
            grossPln: pricedCashDiv.grossPln,
            withheldPln: pricedCashDiv.withholdingTaxPln,
            feePln: pricedCashDiv.feePln,
            grossFx: {
              source: pricedCashDiv.legs.gross.source,
              tableNumber: pricedCashDiv.grossFxTableNumber,
              effectiveDay: pricedCashDiv.grossFxEffectiveDay,
              rate: pricedCashDiv.grossFxRate,
            },
            withheldFx: {
              source: pricedCashDiv.legs.withholdingTax.source,
              tableNumber: pricedCashDiv.withholdingFxTableNumber,
              effectiveDay: pricedCashDiv.withholdingFxEffectiveDay,
              rate: pricedCashDiv.withholdingFxRate,
            },
            feeFx: {
              source: pricedCashDiv.legs.fee.source,
              tableNumber: pricedCashDiv.feeFxTableNumber,
              effectiveDay: pricedCashDiv.feeFxEffectiveDay,
              rate: pricedCashDiv.feeFxRate,
            },
            calcVersion: pricedCashDiv.calcVersion,
            fxPending: pricedCashDiv.fxPending,
            externalId: "ibkr-div-1",
          }),
        { pool: appPool },
      );

      expect(cashDiv.country).toBe("US");
      expect(cashDiv.gross).toEqual({ minor: 10000n, currency: "USD" });
      expect(cashDiv.withheld).toEqual({ minor: 1500n, currency: "USD" });
      expect(cashDiv.fee).toEqual({ minor: 100n, currency: "USD" });
      expect(cashDiv.net).toEqual({ minor: 8400n, currency: "USD" });
      expect(cashDiv.grossPln).toBe(41512n);
      expect(cashDiv.withheldPln).toBe(6228n);
      expect(cashDiv.feePln).toBe(408n);
      expect(cashDiv.netPln).toBe(41512n - 6228n - 408n);
      expect(cashDiv.reinvestTradeId).toBeNull();

      // Cash dividend MUST NOT change unit positions or open lot cost basis!
      await withScope(
        ctxOwner,
        async (tx) => {
          const positions = await listPortfolioPositions(tx, setup.portfolioId);
          expect(positions).toHaveLength(1);
          expect(positions[0]!.quantity.atoms).toBe(1000000000n);
          const lots = await getCurrentPortfolioLots(tx, setup.portfolioId);
          expect(lots).toHaveLength(1);
          expect(lots[0]!.remainingQty.atoms).toBe(1000000000n);
          expect(lots[0]!.remainingCostBasisPln).toBe(415120n);
        },
        { pool: appPool },
      );

      // Reinvest (DRIP) dividend atomically creates linked buy trade WITHOUT altering original lot
      const dripDiv = await withScope(
        ctxOwner,
        async (tx) =>
          recordDividend(tx, {
            portfolioId: setup.portfolioId,
            instrument: setup.instrumentId,
            country: "US",
            payDay: "2025-01-07",
            gross: { minor: 10000n, currency: "USD" },
            withheld: { minor: 1500n, currency: "USD" },
            fee: { minor: 100n, currency: "USD" },
            grossPln: 41512n,
            withheldPln: 6228n,
            feePln: 408n,
            grossFx: {
              source: NBP_TABLE_A_SOURCE,
              tableNumber: "002/A/NBP/2025",
              effectiveDay: "2025-01-03",
              rate: { n: 5189n, d: 1250n },
            },
            withheldFx: {
              source: NBP_TABLE_A_SOURCE,
              tableNumber: "002/A/NBP/2025",
              effectiveDay: "2025-01-03",
              rate: { n: 5189n, d: 1250n },
            },
            feeFx: {
              source: NBP_TABLE_A_SOURCE,
              tableNumber: "002/A/NBP/2025",
              effectiveDay: "2025-01-03",
              rate: { n: 5189n, d: 1250n },
            },
            reinvest: {
              quantity: { atoms: 50000000n, scale: 8 }, // +0.50000000 shares
              occurredAt: "2025-01-07T17:00:00.000Z",
              taxDay: "2025-01-07",
            },
          }),
        { pool: appPool },
      );

      expect(dripDiv.reinvestTradeId).not.toBeNull();

      await withScope(
        ctxOwner,
        async (tx) => {
          const positions = await listPortfolioPositions(tx, setup.portfolioId);
          expect(positions[0]!.quantity.atoms).toBe(1050000000n); // 10.5 shares

          const rows = await listPortfolioDividends(tx, setup.portfolioId);
          expect(rows).toHaveLength(2);
          const divSummary = summarizeDividends(rows);
          expect(divSummary.count).toBe(2);
          expect(divSummary.reinvestedCount).toBe(1);
          expect(divSummary.grossPln).toBe(83024n);
          expect(divSummary.withheldPln).toBe(12456n);
          expect(divSummary.feePln).toBe(816n);
          expect(divSummary.netPln).toBe(83024n - 12456n - 816n);
        },
        { pool: appPool },
      );

      // Immutability trigger blocks modifying frozen dividend fields
      await expect(
        withScope(
          ctxOwner,
          async (tx) => {
            await tx.client.query(
              `UPDATE public.dividends SET gross_minor = 99999 WHERE id = $1::uuid`,
              [cashDiv.id],
            );
          },
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ code: "22023" });

      // DELETE is revoked on public.dividends
      await expect(
        withScope(
          ctxOwner,
          async (tx) => {
            await tx.client.query(
              `DELETE FROM public.dividends WHERE id = $1::uuid`,
              [cashDiv.id],
            );
          },
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ code: "42501" });

      // Foreign user sees zero rows under RLS
      await withScope(
        ctxStranger,
        async (tx) => {
          const res = await tx.client.query(
            `SELECT id FROM public.dividends WHERE id = $1::uuid`,
            [cashDiv.id],
          );
          expect(res.rows).toHaveLength(0);
        },
        { pool: appPool },
      );

      // Verify CHECK constraint rejects mismatched net_minor in SQL
      await expect(
        adminPool.query(
          `UPDATE public.dividends SET net_minor = 1 WHERE id = $1::uuid`,
          [cashDiv.id],
        ),
      ).rejects.toThrow();

      // Pure summarizePortfolioPnl separation check
      const pnl = summarizePortfolioPnl({
        realized: {
          status: "ready",
          finalTaxBlocked: false,
          pendingFxCount: 0,
          openCostBasisPln: 415120n,
          grossProceedsPln: 0n,
          sellFeesPln: 0n,
          netProceedsPln: 0n,
          costBasisPln: 0n,
          gainPln: 0n,
          estimatedPitTaxPln: 0n,
        },
        unrealized: {
          status: "ready",
          basisPln: 415120n,
          markPln: 450000n,
          valuedInstrumentCount: 1,
          totalOpenInstrumentCount: 1,
          missingMarkInstrumentIds: [],
          positions: [],
        },
        dividends: summarizeDividends([cashDiv]),
        fees: {
          finalTaxBlocked: false,
          standaloneFeesPln: 250n,
          buyFeesPln: 0n,
          sellFeesPln: 0n,
        },
      });
      expect(pnl.unrealized.deltaPln).toBe(34880n);
      expect(pnl.dividends.netPln).toBe(41512n - 6228n - 408n);
      expect(pnl.fees.standaloneFeesPln).toBe(250n);
      expect(pnl.fees.dividendFeesPln).toBe(408n);
      expect(pnl.realized.gainPln).toBe(0n);
    });

    it("enforces module gating, viewer 403, foreign 404, external NBP Tax FX outside tx, live FX separation on unrealized, DRIP buy creation, and fxPending blocking over HTTP", async () => {
      const owner = await signUpWorkspace("Dividend HTTP Owner");
      const member = await signUpWorkspace("Dividend HTTP Member");
      const viewer = await signUpWorkspace("Dividend HTTP Viewer");
      const stranger = await signUpWorkspace("Dividend HTTP Stranger");

      // Add member & viewer to owner's workspace
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, 'member', 'active'),
                ($1::uuid, $3::uuid, 'viewer', 'active')`,
        [owner.workspaceId, member.userId, viewer.userId],
      );
      await adminPool.query(
        `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
         VALUES ($1::uuid, $2::uuid, 'private'),
                ($1::uuid, $3::uuid, 'private')`,
        [owner.workspaceId, member.userId, viewer.userId],
      );

      // Create portfolio & instrument before disabling module test? No, module gate blocks before portfolio creation
      const gatedRes = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${crypto.randomUUID()}/dividends`,
        headers: {
          cookie: toCookieHeader(owner.jar),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(gatedRes.statusCode).toBe(403);
      expect(gatedRes.json().code).toBe("MODULE_DISABLED");

      // Enable investments_net_worth
      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-mod-enable",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["investments_net_worth"] },
      });
      expect(modRes.statusCode).toBe(200);

      // Create shared USD portfolio + AAPL instrument
      const portRes = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-port-1",
          "content-type": "application/json",
        },
        payload: {
          name: "IBKR Dividend Portfolio",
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
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-inst-1",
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

      // Record Buy 10 AAPL @ $1000.00 (2025-01-07), Standalone Fee 10.00 PLN (2025-01-07), Sell 4 AAPL @ $500.00 (2025-01-10)
      for (const [key, payload] of [
        [
          "m305-buy-1",
          {
            portfolioId,
            instrumentId,
            kind: "buy",
            occurredAt: "2025-01-07T10:00:00.000Z",
            taxDay: "2025-01-07",
            quantity: { atoms: "1000000000", scale: 8 },
            gross: { minor: "100000", currency: "USD" }, // 2025-01-03 @ 4.1512 = 415120 PLN
            fee: { minor: "1000", currency: "USD" }, // 2025-01-03 @ 4.1512 = 4151 PLN -> total basis 419271 PLN
          },
        ],
        [
          "m305-fee-1",
          {
            portfolioId,
            kind: "fee",
            occurredAt: "2025-01-08T10:00:00.000Z",
            taxDay: "2025-01-08",
            fee: { minor: "1500", currency: "PLN" }, // standalone custody fee 15.00 PLN
          },
        ],
        [
          "m305-sell-1",
          {
            portfolioId,
            instrumentId,
            kind: "sell",
            occurredAt: "2025-01-10T10:00:00.000Z",
            taxDay: "2025-01-10",
            quantity: { atoms: "400000000", scale: 8 },
            gross: { minor: "50000", currency: "USD" }, // 2025-01-09 @ 4.1523 = 207615 PLN
            fee: { minor: "500", currency: "USD" }, // 2025-01-09 @ 4.1523 = 2076 PLN
          },
        ],
      ] as const) {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/trades",
          headers: {
            origin,
            cookie: toCookieHeader(owner.jar),
            "x-csrf-token": owner.csrfToken,
            "x-workspace-id": owner.workspaceId,
            "idempotency-key": key,
            "content-type": "application/json",
          },
          payload,
        });
        expect(res.statusCode).toBe(201);
      }

      // Compute FIFO lots (Gen 1)
      const lotsRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/lots/recompute`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-lots-1",
          "content-type": "application/json",
        },
        payload: {},
      });
      expect(lotsRes.statusCode).toBe(200);
      const openBasisBeforeDiv = BigInt(lotsRes.json().summary.openCostBasisPln);
      const realizedGainBeforeDiv = BigInt(lotsRes.json().summary.realizedGainPln);

      // Viewer cannot POST dividend (403)
      const viewerPost = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          origin,
          cookie: toCookieHeader(viewer.jar),
          "x-csrf-token": viewer.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-viewer-deny",
          "content-type": "application/json",
        },
        payload: {
          instrumentId,
          country: "US",
          payDay: "2025-01-07",
          gross: { minor: "10000", currency: "USD" },
        },
      });
      expect(viewerPost.statusCode).toBe(403);

      // Enable module for stranger's own workspace so route reaches portfolio RLS isolation -> 404
      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin,
          cookie: toCookieHeader(stranger.jar),
          "x-csrf-token": stranger.csrfToken,
          "x-workspace-id": stranger.workspaceId,
          "idempotency-key": "m305-stranger-mod-enable",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["investments_net_worth"] },
      });

      // Foreign user gets 404 on GET dividends
      const strangerGet = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          cookie: toCookieHeader(stranger.jar),
          "x-workspace-id": stranger.workspaceId,
        },
      });
      expect(strangerGet.statusCode).toBe(404);

      // Owner records cash dividend: $100 gross (payDay 2025-01-07 -> 2025-01-03 @ 4.1512 = 41512n),
      // $15 withheld (withholdingTaxDay 2025-01-10 -> 2025-01-09 @ 4.1523 = 6228n),
      // $1 fee (feeTaxDay 2025-01-08 -> 2025-01-07 @ 4.0770 = 408n)
      const httpBeforeDiv = httpCallCount;
      const divRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-div-cash-1",
          "content-type": "application/json",
        },
        payload: {
          instrumentId,
          country: "us",
          exDay: "2025-01-02",
          payDay: "2025-01-07",
          withholdingTaxDay: "2025-01-10",
          feeTaxDay: "2025-01-08",
          gross: { minor: "10000", currency: "USD" },
          withheld: { minor: "1500", currency: "USD" },
          fee: { minor: "100", currency: "USD" },
        },
      });
      expect(divRes.statusCode).toBe(201);
      expect(httpCallCount).toBeGreaterThan(httpBeforeDiv);
      const divBody = divRes.json().dividend;
      expect(divBody.country).toBe("US");
      expect(divBody.net).toEqual({ minor: "8400", currency: "USD" });
      expect(divBody.grossPln).toBe("41512");
      expect(divBody.withheldPln).toBe("6228");
      expect(divBody.feePln).toBe("408");
      expect(divBody.netPln).toBe(String(41512n - 6228n - 408n));
      expect(divBody.grossFx.tableNumber).toBe("002/A/NBP/2025");
      expect(divBody.grossFx.effectiveDay).toBe("2025-01-03");
      expect(divBody.withheldFx.tableNumber).toBe("005/A/NBP/2025");
      expect(divBody.withheldFx.effectiveDay).toBe("2025-01-09");
      expect(divBody.feeFx.tableNumber).toBe("003/A/NBP/2025");
      expect(divBody.feeFx.effectiveDay).toBe("2025-01-07");
      expect(divBody.reinvestTradeId).toBeNull();

      // Idempotency replay returns cached response without hitting NBP HTTP
      const httpBeforeReplay = httpCallCount;
      const replayDiv = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-div-cash-1",
          "content-type": "application/json",
        },
        payload: {
          instrumentId,
          country: "us",
          exDay: "2025-01-02",
          payDay: "2025-01-07",
          withholdingTaxDay: "2025-01-10",
          feeTaxDay: "2025-01-08",
          gross: { minor: "10000", currency: "USD" },
          withheld: { minor: "1500", currency: "USD" },
          fee: { minor: "100", currency: "USD" },
        },
      });
      expect(replayDiv.statusCode).toBe(201);
      expect(replayDiv.headers["idempotency-replayed"]).toBe("true");
      expect(httpCallCount).toBe(httpBeforeReplay);

      // Verify FIFO lots & open cost basis are unchanged after cash dividend
      const lotsAfterDivRes = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${portfolioId}/lots`,
        headers: {
          cookie: toCookieHeader(owner.jar),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(lotsAfterDivRes.statusCode).toBe(200);
      expect(BigInt(lotsAfterDivRes.json().summary.openCostBasisPln)).toBe(
        openBasisBeforeDiv,
      );
      expect(BigInt(lotsAfterDivRes.json().summary.realizedGainPln)).toBe(
        realizedGainBeforeDiv,
      );

      // GET /dividends with live mark price ($125.00/share USD for 6 remaining shares = $750.00 USD)
      // Live FX = 3.9500 PLN/USD -> 750.00 * 3.95 = 2962.50 PLN (296250n grosze), NEVER tax FX 4.1512!
      const marksParam = encodeURIComponent(
        JSON.stringify({
          [instrumentId]: { unitPriceMinor: "12500", currency: "USD" },
        }),
      );
      const getDivsRes = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${portfolioId}/dividends?marks=${marksParam}`,
        headers: {
          cookie: toCookieHeader(owner.jar),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(getDivsRes.statusCode).toBe(200);
      const getDivsBody = getDivsRes.json();
      expect(getDivsBody.dividends).toHaveLength(1);
      expect(getDivsBody.pnl.realized.fxMode).toBe("tax");
      expect(getDivsBody.pnl.realized.gainPln).toBe(
        realizedGainBeforeDiv.toString(10),
      );
      expect(getDivsBody.pnl.unrealized.fxMode).toBe("live");
      expect(getDivsBody.pnl.unrealized.basisPln).toBe(
        openBasisBeforeDiv.toString(10),
      );
      expect(getDivsBody.pnl.unrealized.markPln).toBe("296250");
      expect(getDivsBody.pnl.unrealized.deltaPln).toBe(
        (296250n - openBasisBeforeDiv).toString(10),
      );
      expect(getDivsBody.pnl.unrealized.positions[0]).toMatchObject({
        instrumentId,
        symbol: "AAPL",
        markUnitPrice: { minor: "12500", currency: "USD" },
        markNative: { minor: "75000", currency: "USD" },
        markPln: "296250",
        liveFxSource: "live:spot",
        liveFxEffectiveDay: "2025-01-15",
        liveFxRate: { n: "79", d: "20" },
      });

      // Strictly reject legacy `unitPrice` mark shape (`PortfolioMarkPriceInputSchema` requires `unitPriceMinor` or `totalMarkMinor`)
      const badMarksParam = encodeURIComponent(
        JSON.stringify({
          [instrumentId]: { unitPrice: "12500", currency: "USD" },
        }),
      );
      const badMarksRes = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${portfolioId}/dividends?marks=${badMarksParam}`,
        headers: {
          cookie: toCookieHeader(owner.jar),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(badMarksRes.statusCode).toBe(422);
      expect(badMarksRes.json().code).toBe("INVALID_MARKS");
      expect(getDivsBody.pnl.dividends.netPln).toBe(
        String(41512n - 6228n - 408n),
      );
      expect(getDivsBody.pnl.fees.standaloneFeesPln).toBe("1500");
      expect(getDivsBody.pnl.fees.buyFeesPln).toBe("4151");
      expect(getDivsBody.pnl.fees.sellFeesPln).toBe("2076");
      expect(getDivsBody.pnl.fees.dividendFeesPln).toBe("408");

      // Record DRIP reinvest dividend via HTTP -> creates linked buy trade atomically
      const dripRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-div-drip-1",
          "content-type": "application/json",
        },
        payload: {
          instrumentId,
          country: "US",
          payDay: "2025-01-07",
          gross: { minor: "10000", currency: "USD" },
          withheld: { minor: "1500", currency: "USD" },
          fee: { minor: "100", currency: "USD" },
          reinvest: {
            quantity: { atoms: "60000000", scale: 8 }, // 0.6 shares
          },
        },
      });
      expect(dripRes.statusCode).toBe(201);
      const dripTradeId = dripRes.json().dividend.reinvestTradeId as string;
      expect(dripTradeId).toBeTruthy();

      const tradeCheck = await app.inject({
        method: "GET",
        url: `/api/v1/trades/${dripTradeId}`,
        headers: {
          cookie: toCookieHeader(owner.jar),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(tradeCheck.statusCode).toBe(200);
      expect(tradeCheck.json().trade.kind).toBe("buy");
      expect(tradeCheck.json().trade.quantity.atoms).toBe("60000000");
      expect(tradeCheck.json().trade.gross).toEqual({
        minor: "8400",
        currency: "USD",
      });

      // Foreign-currency dividend with withheld=0 and omitted fee when NBP tax FX resolves -> 201 (not 422 FX_REQUIRED!)
      const zeroWhtRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-div-zero-wht",
          "content-type": "application/json",
        },
        payload: {
          instrumentId,
          country: "IE",
          payDay: "2025-01-07",
          gross: { minor: "5000", currency: "USD" }, // 2025-01-03 @ 4.1512 = 20756 PLN
          withheld: { minor: "0", currency: "USD" },
          externalId: "m305-ext-cash-zero-wht",
        },
      });
      expect(zeroWhtRes.statusCode).toBe(201);
      expect(zeroWhtRes.json().dividend.fxPending).toBe(false);
      expect(zeroWhtRes.json().dividend.withheldPln).toBe("0");
      expect(zeroWhtRes.json().dividend.feePln).toBe("0");
      expect(zeroWhtRes.json().dividend.grossPln).toBe("20756");
      expect(zeroWhtRes.json().dividend.netPln).toBe("20756");

      // Reusing same externalId while adding `reinvest` must return 409 DUPLICATE_EXTERNAL_ID
      const conflictAddReinvestRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-div-zero-wht-conflict-reinvest",
          "content-type": "application/json",
        },
        payload: {
          instrumentId,
          country: "IE",
          payDay: "2025-01-07",
          gross: { minor: "5000", currency: "USD" },
          withheld: { minor: "0", currency: "USD" },
          externalId: "m305-ext-cash-zero-wht",
          reinvest: {
            quantity: { atoms: "10000000", scale: 8 },
          },
        },
      });
      expect(conflictAddReinvestRes.statusCode).toBe(409);
      expect(conflictAddReinvestRes.json().code).toBe("DUPLICATE_EXTERNAL_ID");

      // DRIP with externalId: identical retry (new idempotency-key) returns same record, altered reinvest rejects with 409
      const dripExtRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-div-drip-ext-1",
          "content-type": "application/json",
        },
        payload: {
          instrumentId,
          country: "US",
          payDay: "2025-01-07",
          gross: { minor: "2000", currency: "USD" },
          withheld: { minor: "300", currency: "USD" },
          externalId: "m305-ext-drip-1",
          reinvest: {
            quantity: { atoms: "10000000", scale: 8 },
          },
        },
      });
      expect(dripExtRes.statusCode).toBe(201);
      const dripExtId = dripExtRes.json().dividend.id as string;
      const dripExtTradeId = dripExtRes.json().dividend.reinvestTradeId as string;

      const dripExtRetrySame = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-div-drip-ext-retry-same",
          "content-type": "application/json",
        },
        payload: {
          instrumentId,
          country: "US",
          payDay: "2025-01-07",
          gross: { minor: "2000", currency: "USD" },
          withheld: { minor: "300", currency: "USD" },
          externalId: "m305-ext-drip-1",
          reinvest: {
            quantity: { atoms: "10000000", scale: 8 },
          },
        },
      });
      expect(dripExtRetrySame.statusCode).toBe(201);
      expect(dripExtRetrySame.json().dividend.id).toBe(dripExtId);
      expect(dripExtRetrySame.json().dividend.reinvestTradeId).toBe(
        dripExtTradeId,
      );

      const dripExtRetryAltered = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-div-drip-ext-retry-altered",
          "content-type": "application/json",
        },
        payload: {
          instrumentId,
          country: "US",
          payDay: "2025-01-07",
          gross: { minor: "2000", currency: "USD" },
          withheld: { minor: "300", currency: "USD" },
          externalId: "m305-ext-drip-1",
          reinvest: {
            quantity: { atoms: "20000000", scale: 8 },
          },
        },
      });
      expect(dripExtRetryAltered.statusCode).toBe(409);
      expect(dripExtRetryAltered.json().code).toBe("DUPLICATE_EXTERNAL_ID");

      // DRIP with postCashMovement=true across currencies (USD settlement account in PLN workspace)
      // resolves ledger FX strictly outside the write tx and posts the linked cash transaction atomically.
      const usdAccRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-usd-acc-1",
          "content-type": "application/json",
        },
        payload: {
          name: "IBKR Settlement USD",
          kind: "checking",
          currency: "USD",
          visibility: "shared",
          openingBalanceMinor: "100000",
          openingBalanceOn: "2025-01-01",
        },
      });
      expect(usdAccRes.statusCode).toBe(201);
      const usdAccId = usdAccRes.json().account.id as string;

      const dripCashRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-div-drip-cash-1",
          "content-type": "application/json",
        },
        payload: {
          instrumentId,
          country: "US",
          payDay: "2025-01-07",
          gross: { minor: "4000", currency: "USD" },
          withheld: { minor: "600", currency: "USD" },
          reinvest: {
            quantity: { atoms: "25000000", scale: 8 },
            settlementAccountId: usdAccId,
            postCashMovement: true,
          },
        },
      });
      expect(dripCashRes.statusCode).toBe(201);
      const dripCashTradeId = dripCashRes.json().dividend
        .reinvestTradeId as string;
      expect(dripCashTradeId).toBeTruthy();

      const dripCashTradeCheck = await app.inject({
        method: "GET",
        url: `/api/v1/trades/${dripCashTradeId}`,
        headers: {
          cookie: toCookieHeader(owner.jar),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(dripCashTradeCheck.statusCode).toBe(200);
      expect(dripCashTradeCheck.json().trade.cashPosted).toBe(true);
      expect(dripCashTradeCheck.json().trade.linkedTransactionId).toBeTruthy();
      expect(dripCashTradeCheck.json().trade.settlementAccountId).toBe(
        usdAccId,
      );

      // NBP 503 outage -> dividend recorded with fxPending=true and netPln=null (blocks dividend tax total!)
      nbpStatusOverride = 503;
      const outageDivRes = await app.inject({
        method: "POST",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "m305-div-outage-1",
          "content-type": "application/json",
        },
        payload: {
          instrumentId,
          country: "IE",
          payDay: "2025-01-12",
          gross: { minor: "5000", currency: "USD" },
          withheld: { minor: "0", currency: "USD" },
          fee: { minor: "0", currency: "USD" },
        },
      });
      nbpStatusOverride = 200;
      expect(outageDivRes.statusCode).toBe(201);
      expect(outageDivRes.json().dividend.fxPending).toBe(true);
      expect(outageDivRes.json().dividend.netPln).toBeNull();

      const blockedGetRes = await app.inject({
        method: "GET",
        url: `/api/v1/portfolios/${portfolioId}/dividends`,
        headers: {
          cookie: toCookieHeader(owner.jar),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(blockedGetRes.statusCode).toBe(200);
      expect(blockedGetRes.json().pnl.dividends.finalTaxBlocked).toBe(true);
      expect(blockedGetRes.json().pnl.dividends.fxPendingCount).toBe(1);
      expect(blockedGetRes.json().pnl.dividends.netPln).toBeNull();

      // Zero DB transactions were ever open during external NBP HTTP calls!
      expect(openTxDuringHttpCalls).toBe(0);
    });
  });
});
