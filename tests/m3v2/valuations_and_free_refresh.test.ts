import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { syncIssueTermsCatalog } from "../../apps/api/src/bonds.js";
import { recordWalletBalanceObservationInTx } from "../../apps/api/src/crypto.js";
import { createDiskStorageBackend } from "../../apps/api/src/documents/store.js";
import { exportAll } from "../../apps/api/src/export.js";
import {
  clearMarketProviderTestState,
  resolveWorkspaceMarketProvider,
} from "../../apps/api/src/marketProviders.js";
import { clearValuationRefreshState } from "../../apps/api/src/valuations.js";
import {
  GetValuationItemsResponseSchema,
  PostRefreshByokValuationsResponseSchema,
  PostRefreshFreeValuationsResponseSchema,
  PostValuationsBatchResponseSchema,
} from "../../packages/contracts/src/http.js";
import {
  MANUAL_ENTRY_KEY_FINGERPRINT,
  MANUAL_ENTRY_QUOTE_SOURCE,
} from "../../apps/api/src/quotes.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import {
  type Ctx,
  type Day,
  type Id,
  reconstructOkiDays,
  type Scope,
} from "../../packages/core/src/index.js";
import {
  migrate,
  type ScopeDb,
  withScope,
} from "../../packages/db/src/index.js";
import {
  TextWriter,
  Uint8ArrayReader,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import {
  createOfflineMockAgent,
  NBP_API_ORIGIN,
  upsertMarketQuote,
} from "../../packages/providers/src/fx.js";
import { clearInFlightQuoteState } from "../../packages/providers/src/quotes.js";
import { MarketTimeoutError } from "../../packages/providers/src/marketShared.js";
import { TWELVEDATA_API_ORIGIN } from "../../packages/providers/src/twelve.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

interface LoggedInUser {
  readonly userId: Id;
  readonly email: string;
  readonly cookieHeader: string;
  readonly csrfToken: string;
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

function createTxTrackingPool(inner: TestPgPool): {
  readonly pool: ScopeDb;
  readonly getActiveTransactions: () => number;
  readonly getRecordedQueries: () => readonly string[];
  readonly clearRecordedQueries: () => void;
} {
  let activeTransactions = 0;
  const recordedQueries: string[] = [];
  const pool: ScopeDb = {
    async connect() {
      const client = await inner.connect();
      let clientInTx = false;
      const origQuery = client.query.bind(client);
      const origRelease = client.release.bind(client);
      const wrappedClient = Object.create(client) as typeof client;
      wrappedClient.query = ((...args: Parameters<typeof origQuery>) => {
        const sql =
          typeof args[0] === "string"
            ? args[0]
            : typeof (args[0] as { text?: unknown } | undefined)?.text ===
                "string"
              ? String((args[0] as { text: string }).text)
              : "";
        if (sql.length > 0) {
          recordedQueries.push(sql);
        }
        const normalized = sql.trim().toUpperCase();
        if (normalized.startsWith("BEGIN")) {
          if (!clientInTx) {
            clientInTx = true;
            activeTransactions += 1;
          }
        } else if (
          normalized.startsWith("COMMIT") ||
          normalized.startsWith("ROLLBACK")
        ) {
          if (clientInTx) {
            clientInTx = false;
            activeTransactions = Math.max(0, activeTransactions - 1);
          }
        }
        return origQuery(...args);
      }) as typeof origQuery;
      wrappedClient.release = ((err?: Error | boolean) => {
        if (clientInTx) {
          clientInTx = false;
          activeTransactions = Math.max(0, activeTransactions - 1);
        }
        return origRelease(err);
      }) as typeof origRelease;
      return wrappedClient;
    },
  };
  return {
    pool,
    getActiveTransactions: () => activeTransactions,
    getRecordedQueries: () => [...recordedQueries],
    clearRecordedQueries: () => {
      recordedQueries.length = 0;
    },
  };
}

async function loadScope(
  adminPool: TestPgPool,
  workspaceId: Id,
  visibility: "shared" | "private",
  ownerUserId?: Id,
): Promise<Scope> {
  const res = ownerUserId
    ? await adminPool.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: "shared" | "private";
      }>(
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid
           AND visibility = $2::text
           AND owner_user_id = $3::uuid`,
        [workspaceId, visibility, ownerUserId],
      )
    : await adminPool.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: "shared" | "private";
      }>(
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid
           AND visibility = $2::text
         ORDER BY id ASC
         LIMIT 1`,
        [workspaceId, visibility],
      );
  const row = res.rows[0];
  if (!row) {
    throw new Error(`Scope not found (${workspaceId}, ${visibility})`);
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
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

async function unzipAllTextEntries(
  zipBytes: Uint8Array,
): Promise<Map<string, string>> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    const out = new Map<string, string>();
    for (const entry of entries) {
      if (entry.directory || !entry.getData) continue;
      out.set(entry.filename, await entry.getData(new TextWriter()));
    }
    return out;
  } finally {
    await reader.close();
  }
}

describe("Wave 5 Task 3 · Scope-Isolated Batch Valuations, Wealth Recompute, Free Refresh & BYOK Refresh", () => {
  const origin = "http://localhost:3000";
  const fixedToday: Day = "2026-06-15"; // Monday
  const fixedNowIso = "2026-06-15T12:00:00.000Z";

  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let trackedAppPool: ReturnType<typeof createTxTrackingPool>;
  let mockAgent: ReturnType<typeof createOfflineMockAgent>;
  let tmpRoot: string;

  let keyring: ReturnType<typeof createKeyring>;
  let app: Awaited<ReturnType<typeof buildServer>>;

  let ownerA: LoggedInUser;
  let viewerC: LoggedInUser;
  let ownerRestoreTarget: LoggedInUser;

  let wsA: Id;
  let ctxA: Ctx;
  let wsASharedScope: Scope;
  let wsAOwnerPrivateScope: Scope;

  let privatePortfolioId: Id;
  let sharedPortfolioId: Id;
  let aaplInstrumentId: Id;
  let vwceInstrumentId: Id;

  const readHeaders = (user: LoggedInUser, workspaceId: Id) => ({
    cookie: user.cookieHeader,
    "x-workspace-id": workspaceId,
  });

  const writeHeaders = (
    user: LoggedInUser,
    workspaceId: Id,
    idempKey: string = crypto.randomUUID(),
  ) => ({
    cookie: user.cookieHeader,
    origin,
    "x-csrf-token": user.csrfToken,
    "x-workspace-id": workspaceId,
    "idempotency-key": idempKey,
  });

  async function signUpVerifiedUser(name: string): Promise<LoggedInUser> {
    const email = `${name.toLowerCase().replace(/\s+/g, ".")}.${crypto.randomBytes(4).toString("hex")}@example.com`;
    const password = "Tresorium-Strong-Pass-2026!";

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin },
      payload: { email, password, name },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const body = signUpRes.json() as { user: { id: string } };
    const userId = body.user.id;

    await adminPool.query(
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
    expect(csrfToken.length).toBeGreaterThan(10);

    return {
      userId,
      email,
      cookieHeader: toCookieHeader(jar),
      csrfToken,
    };
  }

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-task3-"));
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
      { max: 20 },
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
      { max: 20 },
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );

    await syncIssueTermsCatalog(workerPool);

    trackedAppPool = createTxTrackingPool(appPool);
    mockAgent = createOfflineMockAgent();

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      pool: appPool,
      scopePool: trackedAppPool.pool,
      workerPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      documentStorage: createDiskStorageBackend(path.join(tmpRoot, "docs")),
      documentBufferDir: path.join(tmpRoot, "buf"),
      marketDispatcher: mockAgent,
      fxOptions: {
        db: workerPool,
      },
      walletOptions: {
        dispatcher: mockAgent,
        now: () => fixedNowIso,
      },
      now: () => fixedNowIso,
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

    ownerA = await signUpVerifiedUser("Owner Alpha");
    viewerC = await signUpVerifiedUser("Viewer Gamma");
    ownerRestoreTarget = await signUpVerifiedUser("Owner Restore Target");

    const hhA = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Household Valuations",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsA = hhA.workspace.id;
    ctxA = hhA.ctx;

    const invC = await invite(ctxA, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(ownerA, wsA, "enable-inv-task3"),
      payload: { enabledModules: ["investments_net_worth", "data_health"] },
    });
    expect(modRes.statusCode).toBe(200);

    wsASharedScope = await loadScope(adminPool, wsA, "shared");
    wsAOwnerPrivateScope = await loadScope(
      adminPool,
      wsA,
      "private",
      ownerA.userId,
    );

    // Seed exact deterministic USD/PLN (4/1) and EUR/PLN (43/10) FX rates in public.market_quotes via workerPool
    const wClient = await workerPool.connect();
    try {
      for (const day of [
        "2026-06-10",
        "2026-06-11",
        "2026-06-12",
        "2026-06-15",
      ] as Day[]) {
        await upsertMarketQuote(wClient, {
          instrument: "USD/PLN",
          currency: "PLN",
          value: { n: 4n, d: 1n },
          at: `${day}T12:00:00.000Z`,
          source: "nbp:a",
          basis: "fixing",
          effectiveDay: day,
          tableNumber: `100/A/NBP/2026`,
        });
        await upsertMarketQuote(wClient, {
          instrument: "EUR/PLN",
          currency: "PLN",
          value: { n: 43n, d: 10n },
          at: `${day}T12:00:00.000Z`,
          source: "nbp:a",
          basis: "fixing",
          effectiveDay: day,
          tableNumber: `100/A/NBP/2026`,
        });
      }
    } finally {
      wClient.release();
    }

    // Create private and shared broker portfolios
    const privPortRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA, wsA, "create-priv-portfolio"),
      payload: {
        name: "Private Brokerage",
        currency: "USD",
        visibility: "private",
      },
    });
    expect(privPortRes.statusCode).toBe(201);
    privatePortfolioId = privPortRes.json().portfolio.id as Id;

    const sharedPortRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA, wsA, "create-shared-portfolio"),
      payload: {
        name: "Shared Family Brokerage",
        currency: "USD",
        visibility: "shared",
      },
    });
    expect(sharedPortRes.statusCode).toBe(201);
    sharedPortfolioId = sharedPortRes.json().portfolio.id as Id;

    // Seed AAPL (XNAS, USD) held in BOTH private (10 shares) and shared (10 shares)
    const buyPrivAapl = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerA, wsA, "buy-priv-aapl"),
      payload: {
        portfolioId: privatePortfolioId,
        instrument: {
          symbol: "AAPL",
          mic: "XNAS",
          name: "Apple Inc.",
          kind: "equity",
          currency: "USD",
          scale: 4,
        },
        kind: "buy",
        occurredAt: "2026-06-10T14:00:00.000Z",
        taxDay: "2026-06-10",
        quantity: { atoms: "100000", scale: 4 }, // 10 shares
        gross: { minor: "150000", currency: "USD" },
      },
    });
    expect(buyPrivAapl.statusCode).toBe(201);
    aaplInstrumentId = buyPrivAapl.json().trade.instrumentId as Id;

    const buySharedAapl = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerA, wsA, "buy-shared-aapl"),
      payload: {
        portfolioId: sharedPortfolioId,
        instrumentId: aaplInstrumentId,
        kind: "buy",
        occurredAt: "2026-06-10T14:05:00.000Z",
        taxDay: "2026-06-10",
        quantity: { atoms: "100000", scale: 4 }, // 10 shares
        gross: { minor: "150000", currency: "USD" },
      },
    });
    expect(buySharedAapl.statusCode).toBe(201);

    // Seed ETF without MIC (missingMic: true) + unsupported "other" instrument (skippedItemsCount >= 1)
    const buyNoMicEtf = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerA, wsA, "buy-nomic-etf"),
      payload: {
        portfolioId: privatePortfolioId,
        instrument: {
          symbol: "EUNL",
          name: "iShares Core MSCI World UCITS ETF",
          kind: "etf",
          currency: "EUR",
          scale: 4,
        },
        kind: "buy",
        occurredAt: "2026-06-10T14:10:00.000Z",
        taxDay: "2026-06-10",
        quantity: { atoms: "50000", scale: 4 }, // 5 shares
        gross: { minor: "45000", currency: "EUR" },
      },
    });
    expect(buyNoMicEtf.statusCode).toBe(201);

    const buyOtherInst = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerA, wsA, "buy-other-inst"),
      payload: {
        portfolioId: privatePortfolioId,
        instrument: {
          symbol: "PRIVFUND1",
          name: "Unlisted Private Cooperative Share",
          kind: "other",
          currency: "PLN",
          scale: 2,
        },
        kind: "buy",
        occurredAt: "2026-06-10T14:15:00.000Z",
        taxDay: "2026-06-10",
        quantity: { atoms: "100", scale: 2 },
        gross: { minor: "100000", currency: "PLN" },
      },
    });
    expect(buyOtherInst.statusCode).toBe(201);

    // Seed physical gold (XAU -> gram in PL workspace) and silver (XAG -> troy_oz)
    const goldLotRes = await app.inject({
      method: "POST",
      url: "/api/v1/metals/lots",
      headers: writeHeaders(ownerA, wsA, "create-gold-lot"),
      payload: {
        visibility: "shared",
        metalCode: "XAU",
        name: "1 oz Krugerrand",
        form: "coin",
        units: 1,
        grossWeight: "31.1034768",
        grossUnit: "g",
        purityPerMille: "999.9",
        acquiredOn: "2026-06-10",
        cost: { minor: "1100000", currency: "PLN" },
      },
    });
    expect(goldLotRes.statusCode).toBe(201);

    const silverLotRes = await app.inject({
      method: "POST",
      url: "/api/v1/metals/lots",
      headers: writeHeaders(ownerA, wsA, "create-silver-lot"),
      payload: {
        visibility: "private",
        metalCode: "XAG",
        name: "10 oz Silver Bar",
        form: "bar",
        units: 1,
        grossWeight: "10",
        grossUnit: "oz",
        purityPerMille: "999",
        acquiredOn: "2026-06-10",
        cost: { minor: "150000", currency: "PLN" },
      },
    });
    expect(silverLotRes.statusCode).toBe(201);

    // Seed crypto manual position (bitcoin)
    const manualBtcRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/manual-positions",
      headers: writeHeaders(ownerA, wsA, "create-manual-btc"),
      payload: {
        visibility: "private",
        chain: "bitcoin",
        coingeckoId: "bitcoin",
        symbol: "BTC",
        tradeKind: "buy",
        quantity: { atoms: "50000000", scale: 8 }, // 0.5 BTC
        acquiredAt: "2026-06-10T10:00:00.000Z",
        taxDay: "2026-06-10",
      },
    });
    expect(manualBtcRes.statusCode).toBe(201);
  }, 60_000);

  beforeEach(() => {
    clearInFlightQuoteState();
    clearMarketProviderTestState();
    clearValuationRefreshState();
  });

  afterAll(async () => {
    await app?.close();
    await mockAgent?.close();
    await db?.cleanup();
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it("1. Private vs shared holding separation: same ticker returns TWO rows, mixed batch isolates scopes, and /net-worth/history reflects exact prices immediately", async () => {
    const itemsRes = await app.inject({
      method: "GET",
      url: "/api/v1/valuations/items?view=all",
      headers: readHeaders(ownerA, wsA),
    });
    expect(itemsRes.statusCode).toBe(200);
    const itemsBody = GetValuationItemsResponseSchema.parse(itemsRes.json());

    expect(itemsBody.canWrite).toBe(true);
    expect(itemsBody.skippedItemsCount).toBeGreaterThanOrEqual(1);

    const aaplRows = itemsBody.items.filter(
      (i) => i.instrument === "equity:XNAS:AAPL",
    );
    expect(aaplRows).toHaveLength(2);
    expect(aaplRows.map((r) => r.visibility).sort()).toEqual([
      "private",
      "shared",
    ]);

    const noMicEtf = itemsBody.items.find((i) => i.symbol === "EUNL");
    expect(noMicEtf).toBeDefined();
    expect(noMicEtf!.missingMic).toBe(true);
    expect(noMicEtf!.mic).toBe("");

    const goldItem = itemsBody.items.find((i) => i.symbol === "XAU");
    expect(goldItem).toBeDefined();
    expect(goldItem!.unit).toBe("gram");
    expect(goldItem!.instrument).toBe("goldPL:XAU");

    const silverItem = itemsBody.items.find((i) => i.symbol === "XAG");
    expect(silverItem).toBeDefined();
    expect(silverItem!.unit).toBe("troy_oz");
    expect(silverItem!.instrument).toBe("metal:XAG");

    const btcItem = itemsBody.items.find(
      (i) => i.instrument === "crypto:bitcoin",
    );
    expect(btcItem).toBeDefined();
    expect(btcItem!.mic).toBe("CRYPTO");
    expect(btcItem!.unit).toBe("unit");

    // Submit ONE mixed batch saving $200.00 for private AAPL and $250.00 for shared AAPL
    const batchRes = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/batch",
      headers: writeHeaders(ownerA, wsA, "batch-mixed-aapl-1"),
      payload: {
        valuationDay: fixedToday,
        entries: [
          {
            visibility: "private",
            kind: "equity",
            instrument: "equity:XNAS:AAPL",
            currency: "USD",
            priceDecimal: "200.00",
          },
          {
            visibility: "shared",
            kind: "equity",
            instrument: "equity:XNAS:AAPL",
            currency: "USD",
            priceDecimal: "250.00",
          },
        ],
      },
    });
    expect(batchRes.statusCode).toBe(200);
    const batchBody = PostValuationsBatchResponseSchema.parse(batchRes.json());
    expect(batchBody.savedCount).toBe(2);
    expect(batchBody.unchangedCount).toBe(0);
    expect(batchBody.supersededCount).toBe(0);
    expect(batchBody.quotes).toHaveLength(2);
    expect(
      batchBody.quotes.every((q) => q.source === MANUAL_ENTRY_QUOTE_SOURCE),
    ).toBe(true);

    // Assert strict DB scope isolation in public.byok_market_quotes
    const dbQuotes = await adminPool.query<{
      scope_id: string;
      visibility: string;
      value_n: string;
      value_d: string;
      source: string;
      interval: string;
      byok_key_fingerprint: string;
    }>(
      `SELECT scope_id, visibility, value_n::text AS value_n, value_d::text AS value_d,
              source, interval, byok_key_fingerprint
       FROM public.byok_market_quotes
       WHERE workspace_id = $1::uuid
         AND instrument = 'equity:XNAS:AAPL'
         AND effective_day = $2::date
         AND is_current = true
       ORDER BY visibility ASC`,
      [wsA, fixedToday],
    );
    expect(dbQuotes.rows).toHaveLength(2);
    expect(dbQuotes.rows[0]).toMatchObject({
      scope_id: wsAOwnerPrivateScope.scope_id,
      visibility: "private",
      value_n: "200",
      value_d: "1",
      source: MANUAL_ENTRY_QUOTE_SOURCE,
      interval: "1day",
      byok_key_fingerprint: MANUAL_ENTRY_KEY_FINGERPRINT,
    });
    expect(dbQuotes.rows[1]).toMatchObject({
      scope_id: wsASharedScope.scope_id,
      visibility: "shared",
      value_n: "250",
      value_d: "1",
      source: MANUAL_ENTRY_QUOTE_SOURCE,
      interval: "1day",
      byok_key_fingerprint: MANUAL_ENTRY_KEY_FINGERPRINT,
    });

    // Assert /net-worth/history?view=mine vs ?view=ours reflects exact respective prices immediately!
    // Private: 10 shares * $200 * 4 PLN/USD = 8000 PLN = 800000 minor
    const mineNwRes = await app.inject({
      method: "GET",
      url: `/api/v1/net-worth/history?view=mine&from=${fixedToday}&to=${fixedToday}`,
      headers: readHeaders(ownerA, wsA),
    });
    expect(mineNwRes.statusCode).toBe(200);
    const mineDay = mineNwRes.json().days.find(
      (d: { day: string }) => d.day === fixedToday,
    );
    expect(mineDay).toBeDefined();
    expect(mineDay.brokerMinor).toBe("800000");

    // Shared: 10 shares * $250 * 4 PLN/USD = 10000 PLN = 1000000 minor
    const oursNwRes = await app.inject({
      method: "GET",
      url: `/api/v1/net-worth/history?view=ours&from=${fixedToday}&to=${fixedToday}`,
      headers: readHeaders(ownerA, wsA),
    });
    expect(oursNwRes.statusCode).toBe(200);
    const oursDay = oursNwRes.json().days.find(
      (d: { day: string }) => d.day === fixedToday,
    );
    expect(oursDay).toBeDefined();
    expect(oursDay.brokerMinor).toBe("1000000");

    // Verify GET /valuations/items reflects exact per-scope latest prices
    const itemsAfterRes = await app.inject({
      method: "GET",
      url: "/api/v1/valuations/items?view=all",
      headers: readHeaders(ownerA, wsA),
    });
    expect(itemsAfterRes.statusCode).toBe(200);
    const afterItems = itemsAfterRes.json().items as Array<{
      visibility: string;
      instrument: string;
      latestPriceDecimal: string | null;
      latestSource: string | null;
    }>;
    const privAaplAfter = afterItems.find(
      (i) => i.instrument === "equity:XNAS:AAPL" && i.visibility === "private",
    );
    const sharedAaplAfter = afterItems.find(
      (i) => i.instrument === "equity:XNAS:AAPL" && i.visibility === "shared",
    );
    expect(privAaplAfter?.latestPriceDecimal).toBe("200");
    expect(privAaplAfter?.latestSource).toBe(MANUAL_ENTRY_QUOTE_SOURCE);
    expect(sharedAaplAfter?.latestPriceDecimal).toBe("250");
    expect(sharedAaplAfter?.latestSource).toBe(MANUAL_ENTRY_QUOTE_SOURCE);
  });

  it("2. Manual override beats older higher-revision provider quote even on HTTP 200 provider responses, initializes/extends valuation_runs, wins in okiDays, and round-trips through ZIP export -> restore", async () => {
    // Use a dedicated fresh household workspace so private scope has ZERO prior valuation_runs (Case A)
    // and shared scope has an outdated published run ending 2026-06-12 < 2026-06-15 (Case B) without mutating append-only wealth_days!
    const hh2 = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Household Override & Export",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const ws2 = hh2.workspace.id;
    const ctx2 = hh2.ctx;
    const ws2SharedScope = await loadScope(adminPool, ws2, "shared");
    const ws2PrivScope = await loadScope(
      adminPool,
      ws2,
      "private",
      ownerA.userId,
    );

    const mod2Res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(ownerA, ws2, "enable-inv-ws2"),
      payload: { enabledModules: ["investments_net_worth", "data_health"] },
    });
    expect(mod2Res.statusCode).toBe(200);

    const p2Priv = (
      await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: writeHeaders(ownerA, ws2, "ws2-priv-port"),
        payload: {
          name: "WS2 Private",
          currency: "USD",
          visibility: "private",
        },
      })
    ).json().portfolio.id as Id;
    const p2Shared = (
      await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: writeHeaders(ownerA, ws2, "ws2-shared-port"),
        payload: {
          name: "WS2 Shared",
          currency: "USD",
          visibility: "shared",
        },
      })
    ).json().portfolio.id as Id;

    for (const [portId, key] of [
      [p2Priv, "ws2-buy-priv-aapl"],
      [p2Shared, "ws2-buy-shared-aapl"],
    ] as const) {
      const buyRes = await app.inject({
        method: "POST",
        url: "/api/v1/trades",
        headers: writeHeaders(ownerA, ws2, key),
        payload: {
          portfolioId: portId,
          instrumentId: aaplInstrumentId,
          kind: "buy",
          occurredAt: "2026-06-10T14:00:00.000Z",
          taxDay: "2026-06-10",
          quantity: { atoms: "100000", scale: 4 },
          gross: { minor: "150000", currency: "USD" },
        },
      });
      expect(buyRes.statusCode).toBe(201);
    }

    // Create an outdated published run for shared scope ending strictly BEFORE valuationDay (2026-06-12 < 2026-06-15)
    // Meanwhile private scope has ZERO prior valuation_runs!
    const oldSharedRunId = await backfill(
      ctx2,
      ws2SharedScope,
      "2026-06-10",
      "2026-06-12",
      { pool: appPool, keyring, now: () => fixedNowIso },
    );
    await publish(oldSharedRunId, {
      ctx: ctx2,
      pool: appPool,
      now: () => fixedNowIso,
    });

    // Configure Twelve Data BYOK key in ws2
    const tdKey = "TD-SECRET-KEY-OVERRIDE-TEST-123456";
    const putTd = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/twelvedata",
      headers: writeHeaders(ownerA, ws2, "put-td-test2"),
      payload: { apiKey: tdKey, tier: "free" },
    });
    expect(putTd.statusCode).toBe(200);

    // Seed automated twelvedata quote with quote_revision = 3 on 2026-06-15 ($150.00) in ws2 private scope
    const tdFpRes = await adminPool.query<{ key_fingerprint: string }>(
      `SELECT key_fingerprint FROM public.market_provider_credentials
       WHERE workspace_id = $1::uuid AND provider = 'twelvedata'`,
      [ws2],
    );
    const tdFp = tdFpRes.rows[0]!.key_fingerprint;

    await adminPool.query(
      `INSERT INTO public.byok_market_quotes (
         workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
         source, table_number, license_tier, instrument, mic, currency, basis, interval,
         effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
         delayed_seconds, fetched_at
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private', $4::text,
         'twelvedata', NULL, 'byok', 'equity:XNAS:AAPL', 'XNAS', 'USD', 'raw', '1day',
         $5::date, '2026-06-15T20:00:00.000Z'::timestamptz, 150, 1, 3, true,
         0, '2026-06-15T20:00:00.000Z'::timestamptz
       )`,
      [
        ws2PrivScope.workspace_id,
        ws2PrivScope.scope_id,
        ws2PrivScope.owner_user_id,
        tdFp,
        fixedToday,
      ],
    );

    // Submit POST /valuations/batch (manual:entry, revision = 1) for BOTH private ($215.50) and shared ($260.25) on 2026-06-15
    const batchRes = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/batch",
      headers: writeHeaders(ownerA, ws2, "batch-override-rev3"),
      payload: {
        valuationDay: fixedToday,
        entries: [
          {
            visibility: "private",
            kind: "equity",
            instrument: "equity:XNAS:AAPL",
            currency: "USD",
            priceDecimal: "215.50",
          },
          {
            visibility: "shared",
            kind: "equity",
            instrument: "equity:XNAS:AAPL",
            currency: "USD",
            priceDecimal: "260.25",
          },
        ],
      },
    });
    expect(batchRes.statusCode).toBe(200);

    // Mock Twelve Data returning HTTP 200 with $155.00 on BOTH /quote and /time_series!
    const tdPool = mockAgent.get(TWELVEDATA_API_ORIGIN);
    tdPool
      .intercept({
        path: /\/quote\?/,
        method: "GET",
      })
      .reply(200, {
        symbol: "AAPL",
        mic_code: "XNAS",
        currency: "USD",
        close: "155.00",
        datetime: fixedToday,
      })
      .times(1);
    tdPool
      .intercept({
        path: /\/time_series\?/,
        method: "GET",
      })
      .reply(200, {
        status: "ok",
        meta: {
          symbol: "AAPL",
          mic_code: "XNAS",
          currency: "USD",
          exchange_timezone: "America/New_York",
        },
        values: [{ datetime: fixedToday, close: "155.00" }],
      })
      .times(1);

    // Even when Twelve Data returns HTTP 200 ($155.00), GET /quotes/spot selects manual:entry ($215.50)!
    const spotRes = await app.inject({
      method: "GET",
      url: `/api/v1/quotes/spot?kind=equity&instrument=equity:XNAS:AAPL&currency=USD&visibility=private&viewActive=true&forceRefresh=true`,
      headers: readHeaders(ownerA, ws2),
    });
    expect(spotRes.statusCode).toBe(200);
    expect(spotRes.json().quote.source).toBe(MANUAL_ENTRY_QUOTE_SOURCE);
    expect(spotRes.json().quote.decimalPrice).toBe("215.5");
    expect(spotRes.json().cacheScope).toBe("manual_entry");

    // Even when Twelve Data returns HTTP 200 ($155.00), GET /quotes/history selects manual:entry ($215.50)!
    const histRes = await app.inject({
      method: "GET",
      url: `/api/v1/quotes/history?kind=equity&instrument=equity:XNAS:AAPL&currency=USD&from=${fixedToday}&to=${fixedToday}&visibility=private&viewActive=true&forceRefresh=true`,
      headers: readHeaders(ownerA, ws2),
    });
    expect(histRes.statusCode).toBe(200);
    expect(histRes.json().quotes).toHaveLength(1);
    expect(histRes.json().quotes[0].source).toBe(MANUAL_ENTRY_QUOTE_SOURCE);
    expect(histRes.json().quotes[0].decimalPrice).toBe("215.5");

    // Case A (no prior valuation_runs existed on private scope): /net-worth/history?view=mine reflects $215.50 * 10 * 4 = 8620 PLN = 862000 minor!
    const mineNw = await app.inject({
      method: "GET",
      url: `/api/v1/net-worth/history?view=mine&from=${fixedToday}&to=${fixedToday}`,
      headers: readHeaders(ownerA, ws2),
    });
    expect(mineNw.statusCode).toBe(200);
    const minePt = mineNw.json().days.find(
      (d: { day: string }) => d.day === fixedToday,
    );
    expect(minePt).toBeDefined();
    expect(minePt.brokerMinor).toBe("862000");

    // Case B (prior valuation_runs ended at 2026-06-12 < 2026-06-15 on shared scope): extended & published -> $260.25 * 10 * 4 = 10410 PLN = 1041000 minor!
    const oursNw = await app.inject({
      method: "GET",
      url: `/api/v1/net-worth/history?view=ours&from=${fixedToday}&to=${fixedToday}`,
      headers: readHeaders(ownerA, ws2),
    });
    expect(oursNw.statusCode).toBe(200);
    const oursPt = oursNw.json().days.find(
      (d: { day: string }) => d.day === fixedToday,
    );
    expect(oursPt).toBeDefined();
    expect(oursPt.brokerMinor).toBe("1041000");

    // Verify packages/core/src/wealth/okiDays.ts selects manual:entry (revision = 1) over twelvedata (revision = 3)
    const okiAccountId = crypto.randomUUID();
    const okiResult = reconstructOkiDays({
      from: fixedToday,
      to: fixedToday,
      accounts: [
        {
          okiAccountId,
          portfolioId: p2Priv,
          taxpayerId: ownerA.userId,
          opened: "2026-01-01",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      classifications: [
        {
          okiAccountId,
          instrumentId: aaplInstrumentId,
          bondPositionId: null,
          cashKind: null,
          evidence: [
            {
              article: "art. 26 ust. 1",
              valid: { from: "2026-01-01", to: "2027-01-01" },
              source: "manual",
              confirmed: true,
              group: "investment",
            },
          ],
        },
      ],
      instruments: [
        {
          id: aaplInstrumentId,
          symbol: "AAPL",
          mic: "XNAS",
          kind: "equity",
          currency: "USD",
          scale: 4,
        },
      ],
      brokerTrades: [
        {
          id: crypto.randomUUID(),
          portfolioId: p2Priv,
          instrumentId: aaplInstrumentId,
          kind: "buy",
          occurredAt: "2026-06-10T14:00:00.000Z",
          quantity: { atoms: 100000n, scale: 4 },
        },
      ],
      quotes: [
        {
          instrument: "equity:XNAS:AAPL",
          currency: "USD",
          effectiveDay: fixedToday,
          value: { n: 150n, d: 1n },
          basis: "raw",
          mic: "XNAS",
          quotedAt: "2026-06-15T20:00:00.000Z",
          revision: 3,
          source: "twelvedata",
        },
        {
          instrument: "equity:XNAS:AAPL",
          currency: "USD",
          effectiveDay: fixedToday,
          value: { n: 431n, d: 2n }, // 215.50
          basis: "raw",
          mic: "XNAS",
          quotedAt: "2026-06-15T17:00:00.000Z",
          revision: 1,
          source: MANUAL_ENTRY_QUOTE_SOURCE,
        },
      ],
      taxFxQuotes: [
        {
          from: "USD",
          to: "PLN",
          effectiveDay: "2026-06-12",
          value: { n: 4n, d: 1n },
          basis: "fixing",
          source: "nbp:table_a",
          at: "2026-06-12T12:00:00.000Z",
        },
      ],
    });
    const okiInvestmentRow = okiResult.days.find(
      (d) => d.day === fixedToday && d.group === "investment",
    );
    expect(okiInvestmentRow).toBeDefined();
    expect(okiInvestmentRow!.minor).toBe(862000n); // $215.50 * 10 * 4 = 8620.00 PLN

    // Full ZIP export -> restore round-trip preserves private & shared manual:entry exact ratios
    // while excluding commercial twelvedata BYOK quotes and market_provider_credentials!
    const zipBytes = await collectAsyncIterable(
      exportAll(ctx2, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        documentStorage: createDiskStorageBackend(path.join(tmpRoot, "docs")),
        documentBufferDir: path.join(tmpRoot, "buf"),
      }),
    );
    const zipTextEntries = await unzipAllTextEntries(zipBytes);
    expect(zipTextEntries.has("market_provider_credentials.json")).toBe(false);
    const exportedByokQuotes = JSON.parse(
      zipTextEntries.get("byok_market_quotes.json") ?? "[]",
    ) as Array<{
      visibility: string;
      source: string;
      instrument: string;
      value_n: string;
      value_d: string;
    }>;
    expect(
      exportedByokQuotes.some((q) => q.source === "twelvedata"),
    ).toBe(false);
    const exportedPrivManual = exportedByokQuotes.find(
      (q) =>
        q.source === MANUAL_ENTRY_QUOTE_SOURCE &&
        q.visibility === "private" &&
        q.instrument === "equity:XNAS:AAPL",
    );
    const exportedSharedManual = exportedByokQuotes.find(
      (q) =>
        q.source === MANUAL_ENTRY_QUOTE_SOURCE &&
        q.visibility === "shared" &&
        q.instrument === "equity:XNAS:AAPL",
    );
    expect(exportedPrivManual).toMatchObject({ value_n: "431", value_d: "2" });
    expect(exportedSharedManual).toMatchObject({
      value_n: "1041",
      value_d: "4",
    });

    // Restore into a fresh empty workspace and verify preserved manual:entry exact ratios & 0 commercial/credential rows
    const dstHh = await createHouseholdWorkspace(
      ownerRestoreTarget.userId,
      {
        name: "Restore Target",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const restorePlan = await planRestore(dstHh.ctx, zipBytes, {
      pool: appPool,
      includePrivate: true,
      includeShared: true,
    });
    await withScope(
      dstHh.ctx,
      (tx) =>
        restoreArchive(tx, dstHh.ctx, zipBytes, restorePlan.digest, {
          includePrivate: true,
          includeShared: true,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: createDiskStorageBackend(
            path.join(tmpRoot, "dst-docs"),
          ),
        }),
      { pool: appPool },
    );

    const restoredQuotes = await adminPool.query<{
      visibility: string;
      source: string;
      instrument: string;
      value_n: string;
      value_d: string;
    }>(
      `SELECT visibility, source, instrument, value_n::text AS value_n, value_d::text AS value_d
       FROM public.byok_market_quotes
       WHERE workspace_id = $1::uuid
       ORDER BY visibility ASC`,
      [dstHh.workspace.id],
    );
    expect(restoredQuotes.rows).toHaveLength(2);
    expect(restoredQuotes.rows[0]).toMatchObject({
      visibility: "private",
      source: MANUAL_ENTRY_QUOTE_SOURCE,
      instrument: "equity:XNAS:AAPL",
      value_n: "431",
      value_d: "2",
    });
    expect(restoredQuotes.rows[1]).toMatchObject({
      visibility: "shared",
      source: MANUAL_ENTRY_QUOTE_SOURCE,
      instrument: "equity:XNAS:AAPL",
      value_n: "1041",
      value_d: "4",
    });

    const restoredCreds = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.market_provider_credentials WHERE workspace_id = $1::uuid`,
      [dstHh.workspace.id],
    );
    expect(Number(restoredCreds.rows[0]!.cnt)).toBe(0);
  });

  it("3. Validation edge cases (future date, duplicates, <=0/malformed decimals, >200 entries), exact BigInt ratios, and Idempotency-Key replay", async () => {
    // 3a. Future valuationDay -> 400
    const futureRes = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/batch",
      headers: writeHeaders(ownerA, wsA, "val-future"),
      payload: {
        valuationDay: "2026-06-16",
        entries: [
          {
            visibility: "private",
            kind: "equity",
            instrument: "equity:XNAS:AAPL",
            currency: "USD",
            priceDecimal: "200.00",
          },
        ],
      },
    });
    expect(futureRes.statusCode).toBe(400);

    // 3b. Duplicate canonical (visibility, instrument, mic, currency) in same batch -> 400
    const dupRes = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/batch",
      headers: writeHeaders(ownerA, wsA, "val-dup"),
      payload: {
        valuationDay: fixedToday,
        entries: [
          {
            visibility: "private",
            kind: "equity",
            instrument: "equity:XNAS:AAPL",
            currency: "USD",
            priceDecimal: "200.00",
          },
          {
            visibility: "private",
            kind: "equity",
            instrument: "AAPL",
            mic: "XNAS",
            currency: "USD",
            priceDecimal: "205.00",
          },
        ],
      },
    });
    expect(dupRes.statusCode).toBe(400);

    // 3c. <= 0 and malformed priceDecimal strings -> 400
    for (const badPrice of ["0", "0.00", "-5", "abc", "12,3,4", "1.2.3", "1e5"]) {
      const badRes = await app.inject({
        method: "POST",
        url: "/api/v1/valuations/batch",
        headers: writeHeaders(ownerA, wsA, `val-bad-${badPrice}`),
        payload: {
          valuationDay: fixedToday,
          entries: [
            {
              visibility: "private",
              kind: "equity",
              instrument: "equity:XNAS:AAPL",
              currency: "USD",
              priceDecimal: badPrice,
            },
          ],
        },
      });
      expect(badRes.statusCode, `Expected 400 for price "${badPrice}"`).toBe(
        400,
      );
    }

    // 3d. > 200 entries -> 400
    const tooManyEntries = Array.from({ length: 201 }, (_, idx) => ({
      visibility: "private" as const,
      kind: "equity" as const,
      instrument: `equity:XNAS:SYM${idx}`,
      currency: "USD",
      priceDecimal: "10.00",
    }));
    const tooManyRes = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/batch",
      headers: writeHeaders(ownerA, wsA, "val-too-many"),
      payload: {
        valuationDay: fixedToday,
        entries: tooManyEntries,
      },
    });
    expect(tooManyRes.statusCode).toBe(400);

    // 3e. Exact BigInt ratios ("412.50" -> 825/2, "0.00001234" -> 617/50000000, locale "1 234,56" -> 30864/25) + Idempotency-Key replay
    const idempKey = "val-exact-ratios-replay";
    const exactPayload = {
      valuationDay: "2026-06-12",
      entries: [
        {
          visibility: "private",
          kind: "equity",
          instrument: "equity:XNAS:MSFT",
          currency: "USD",
          priceDecimal: "412.50",
        },
        {
          visibility: "private",
          kind: "crypto",
          instrument: "crypto:shiba-inu",
          currency: "USD",
          priceDecimal: "0.00001234",
        },
        {
          visibility: "shared",
          kind: "metal",
          instrument: "metal:XAG",
          currency: "PLN",
          priceDecimal: "1 234,56",
        },
      ],
    };

    const exactRes1 = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/batch",
      headers: writeHeaders(ownerA, wsA, idempKey),
      payload: exactPayload,
    });
    expect(exactRes1.statusCode).toBe(200);
    expect(exactRes1.json().savedCount).toBe(3);

    const storedRatios = await adminPool.query<{
      instrument: string;
      value_n: string;
      value_d: string;
    }>(
      `SELECT instrument, value_n::text AS value_n, value_d::text AS value_d
       FROM public.byok_market_quotes
       WHERE workspace_id = $1::uuid
         AND source = $2::text
         AND effective_day = '2026-06-12'::date
         AND is_current = true
       ORDER BY instrument ASC`,
      [wsA, MANUAL_ENTRY_QUOTE_SOURCE],
    );
    expect(storedRatios.rows).toEqual([
      { instrument: "crypto:shiba-inu", value_n: "617", value_d: "50000000" },
      { instrument: "equity:XNAS:MSFT", value_n: "825", value_d: "2" },
      { instrument: "metal:XAG", value_n: "30864", value_d: "25" },
    ]);

    // Replay same Idempotency-Key
    const exactRes2 = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/batch",
      headers: writeHeaders(ownerA, wsA, idempKey),
      payload: exactPayload,
    });
    expect(exactRes2.statusCode).toBe(200);
    expect(exactRes2.headers["idempotency-replayed"]).toBe("true");
    expect(exactRes2.json()).toEqual(exactRes1.json());
  });

  it("4. POST /valuations/refresh-free refreshes NBP/ECB FX via workerPool, NBP Gold, BTC/ETH wallets with zero HTTP inside DB tx, partial failure tolerance, and coalescing", async () => {
    // Seed a foreign-currency account (EUR), active BTC + ETH watch-only wallets, and an active PL bond (EDO)
    const eurAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(ownerA, wsA, "create-eur-acc"),
      payload: {
        name: "EUR Savings",
        kind: "savings",
        currency: "EUR",
        visibility: "shared",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-06-10",
      },
    });
    expect(eurAccRes.statusCode).toBe(201);

    const btcAddr = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
    const ethAddr = "0x742d35Cc6634C0532925a3b844Bc454e4438f44e";

    const regBtc = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: writeHeaders(ownerA, wsA, "reg-btc-free"),
      payload: {
        chain: "bitcoin",
        address: btcAddr,
        label: "Ledger BTC",
        visibility: "private",
        acknowledgeProviderDisclosure: true,
        fetchInitialBalance: false,
      },
    });
    expect(regBtc.statusCode).toBe(201);

    const regEth = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: writeHeaders(ownerA, wsA, "reg-eth-free"),
      payload: {
        chain: "ethereum",
        address: ethAddr,
        label: "Ledger ETH",
        visibility: "shared",
        acknowledgeProviderDisclosure: true,
        fetchInitialBalance: false,
      },
    });
    expect(regEth.statusCode).toBe(201);

    const bondRes = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/positions",
      headers: writeHeaders(ownerA, wsA, "create-tos-bond"),
      payload: {
        visibility: "shared",
        series: "TOS0429",
        units: 10,
        boughtOn: "2026-04-15",
      },
    });
    expect(bondRes.statusCode).toBe(201);

    let activeTxDuringHttp = 0;
    let nbpFxCalls = 0;
    let nbpGoldCalls = 0;
    let btcCalls = 0;
    let ethBalanceCalls = 0;

    const nbpPool = mockAgent.get(NBP_API_ORIGIN);
    nbpPool
      .intercept({
        path: /\/api\/exchangerates\/tables\/a\//,
        method: "GET",
      })
      .reply(() => {
        nbpFxCalls += 1;
        activeTxDuringHttp += trackedAppPool.getActiveTransactions();
        return {
          statusCode: 200,
          data: JSON.stringify([
            {
              table: "A",
              no: "114/A/NBP/2026",
              effectiveDate: fixedToday,
              rates: [
                { currency: "euro", code: "EUR", mid: 4.3215 },
                { currency: "dolar amerykański", code: "USD", mid: 4.0125 },
              ],
            },
          ]),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      })
      .persist();

    nbpPool
      .intercept({
        path: /\/api\/cenyzlota\//,
        method: "GET",
      })
      .reply(() => {
        nbpGoldCalls += 1;
        activeTxDuringHttp += trackedAppPool.getActiveTransactions();
        return {
          statusCode: 200,
          data: JSON.stringify([{ data: fixedToday, cena: 375.4 }]),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      })
      .times(1);

    // BTC Esplora fails with HTTP 500 (partial failure)
    const btcPool = mockAgent.get("https://blockstream.info");
    btcPool
      .intercept({
        path: `/api/address/${btcAddr}`,
        method: "GET",
      })
      .reply(() => {
        btcCalls += 1;
        activeTxDuringHttp += trackedAppPool.getActiveTransactions();
        return { statusCode: 500, data: "Esplora upstream error" };
      })
      .times(1);

    // ETH JSON-RPC succeeds: eth_chainId + eth_getBalance (1.0 ETH = 0xde0b6b3a7640000)
    const ethPool = mockAgent.get("https://ethereum-rpc.publicnode.com");
    ethPool
      .intercept({
        path: "/",
        method: "POST",
      })
      .reply((opts) => {
        activeTxDuringHttp += trackedAppPool.getActiveTransactions();
        const reqBody = JSON.parse(String(opts.body ?? "{}")) as {
          method?: string;
        };
        if (reqBody.method === "eth_chainId") {
          return {
            statusCode: 200,
            data: JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }),
            responseOptions: { headers: { "content-type": "application/json" } },
          };
        }
        ethBalanceCalls += 1;
        return {
          statusCode: 200,
          data: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            result: "0xde0b6b3a7640000",
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      })
      .times(2);

    // Trigger TWO concurrent identical POST /valuations/refresh-free calls -> MUST coalesce!
    const [res1, res2] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/v1/valuations/refresh-free",
        headers: writeHeaders(ownerA, wsA, "free-refresh-1"),
        payload: {},
      }),
      app.inject({
        method: "POST",
        url: "/api/v1/valuations/refresh-free",
        headers: writeHeaders(ownerA, wsA, "free-refresh-2"),
        payload: {},
      }),
    ]);

    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);
    expect(res1.json()).toEqual(res2.json());

    // Zero DB transactions held during ANY outbound HTTP!
    expect(activeTxDuringHttp).toBe(0);
    // Coalescing verified: NBP Gold, BTC, ETH each called ONCE across 2 concurrent requests!
    expect(nbpFxCalls).toBeGreaterThanOrEqual(1);
    expect(nbpGoldCalls).toBe(1);
    expect(btcCalls).toBe(1);
    expect(ethBalanceCalls).toBe(1);

    const body = PostRefreshFreeValuationsResponseSchema.parse(res1.json());
    expect(body.overallStatus).toBe("partial");
    expect(body.fx.status).toBe("ok");
    expect(body.fx.currenciesRefreshed).toContain("EUR");
    expect(body.fx.currenciesRefreshed).toContain("USD");
    expect(body.fx.quotesSaved).toBeGreaterThanOrEqual(2);
    expect(body.goldPl.status).toBe("ok");
    expect(body.goldPl.priceDecimal).toBe("375.4");
    expect(body.wallets).toMatchObject({
      status: "partial",
      attemptedCount: 2,
      refreshedCount: 1,
      failedCount: 1,
    });
    expect(body.bonds).toEqual({ status: "local_computed", activeCount: 1 });

    // Verify NBP FX + NBP Gold persisted in public.market_quotes via workerPool
    const fxRow = await adminPool.query<{ value_n: string; value_d: string }>(
      `SELECT value_n::text AS value_n, value_d::text AS value_d
       FROM public.market_quotes
       WHERE source = 'nbp:a' AND instrument = 'EUR/PLN' AND effective_day = $1::date AND is_current = true`,
      [fixedToday],
    );
    expect(fxRow.rows[0]).toEqual({ value_n: "8643", value_d: "2000" }); // 4.3215

    const goldRow = await adminPool.query<{ value_n: string; value_d: string }>(
      `SELECT value_n::text AS value_n, value_d::text AS value_d
       FROM public.market_quotes
       WHERE source = 'nbp:gold' AND instrument = 'goldPL:XAU' AND effective_day = $1::date AND is_current = true`,
      [fixedToday],
    );
    expect(goldRow.rows[0]).toEqual({ value_n: "1877", value_d: "5" }); // 375.4

    // Verify append-only wallet balance observation persisted for ETH
    const ethObs = await adminPool.query<{ atoms: string; scale: number }>(
      `SELECT atoms::text AS atoms, scale
       FROM public.crypto_balance_observations
       WHERE workspace_id = $1::uuid AND chain = 'ethereum'`,
      [wsA],
    );
    expect(ethObs.rows).toHaveLength(1);
    expect(ethObs.rows[0]).toEqual({ atoms: "1000000000000000000", scale: 18 });

    // Verify 1/30s cooldown on immediate sequential repeat
    const repeatRes = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/refresh-free",
      headers: writeHeaders(ownerA, wsA, "free-refresh-cooldown"),
      payload: {},
    });
    expect(repeatRes.statusCode).toBe(429);

    // Verify sanitized audit events recorded WITH workspace_id AND injected now() for both success & cooldown denied
    const auditRes = await adminPool.query<{
      action: string;
      result: string;
      workspace_id: string | null;
      occurred_at: Date | string;
    }>(
      `SELECT action, result, workspace_id, occurred_at FROM public.audit_events
       WHERE workspace_id = $1::uuid AND action = 'valuations.refresh_run'
       ORDER BY seq DESC LIMIT 2`,
      [wsA],
    );
    expect(auditRes.rows).toHaveLength(2);
    expect(auditRes.rows[0]?.action).toBe("valuations.refresh_run");
    expect(auditRes.rows[0]?.result).toBe("denied");
    expect(auditRes.rows[0]?.workspace_id).toBe(wsA);
    expect(new Date(auditRes.rows[0]!.occurred_at).toISOString()).toBe(
      fixedNowIso,
    );
    expect(auditRes.rows[1]?.action).toBe("valuations.refresh_run");
    expect(auditRes.rows[1]?.result).toBe("success");
    expect(new Date(auditRes.rows[1]!.occurred_at).toISOString()).toBe(
      fixedNowIso,
    );
  });

  it("5. POST /valuations/refresh-byok handles mixed US + EU under Twelve Data Basic (persists US '1day' & recomputes wealth_days, returns entitlement_not_in_plan for EU), enforces allowlist, and blocks viewer with 403", async () => {
    // Configure Twelve Data BYOK key in Workspace A (self-contained)
    const putTdWsA = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/twelvedata",
      headers: writeHeaders(ownerA, wsA, "put-td-test5"),
      payload: { apiKey: "TD-SECRET-KEY-BYOK-TEST5-999999", tier: "free" },
    });
    expect(putTdWsA.statusCode).toBe(200);

    // Seed EU ETF VWCE on XETR in private portfolio
    const buyVwce = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerA, wsA, "buy-priv-vwce"),
      payload: {
        portfolioId: privatePortfolioId,
        instrument: {
          symbol: "VWCE",
          mic: "XETR",
          name: "Vanguard FTSE All-World UCITS ETF",
          kind: "etf",
          currency: "EUR",
          scale: 4,
        },
        kind: "buy",
        occurredAt: "2026-06-10T15:00:00.000Z",
        taxDay: "2026-06-10",
        quantity: { atoms: "100000", scale: 4 },
        gross: { minor: "120000", currency: "EUR" },
      },
    });
    expect(buyVwce.statusCode).toBe(201);
    vwceInstrumentId = buyVwce.json().trade.instrumentId as Id;
    expect(vwceInstrumentId).toBeTruthy();

    // Clear previous AAPL/VWCE BYOK quotes in Workspace A so BYOK refresh drives fresh wealth_days
    await adminPool.query(
      `DELETE FROM public.byok_market_quotes
       WHERE workspace_id = $1::uuid
         AND instrument IN ('equity:XNAS:AAPL', 'equity:XETR:VWCE')`,
      [wsA],
    );
    await adminPool.query(
      `DELETE FROM public.byok_market_gaps WHERE workspace_id = $1::uuid`,
      [wsA],
    );

    // Ensure USD/PLN is exact 4/1 for deterministic wealth check
    const wClient = await workerPool.connect();
    try {
      await upsertMarketQuote(wClient, {
        instrument: "USD/PLN",
        currency: "PLN",
        value: { n: 4n, d: 1n },
        at: `${fixedToday}T12:00:00.000Z`,
        source: "nbp:a",
        basis: "fixing",
        effectiveDay: fixedToday,
        tableNumber: "115/A/NBP/2026",
      });
    } finally {
      wClient.release();
    }

    let activeTxDuringByokHttp = 0;
    const tdPool = mockAgent.get(TWELVEDATA_API_ORIGIN);
    tdPool
      .intercept({
        path: (p) =>
          p.startsWith("/time_series") &&
          p.includes("symbol=AAPL") &&
          p.includes("mic_code=XNAS"),
        method: "GET",
      })
      .reply(() => {
        activeTxDuringByokHttp += trackedAppPool.getActiveTransactions();
        return {
          statusCode: 200,
          data: JSON.stringify({
            status: "ok",
            meta: {
              symbol: "AAPL",
              mic_code: "XNAS",
              currency: "USD",
              exchange_timezone: "America/New_York",
              adjust: "none",
            },
            values: [{ datetime: fixedToday, close: "234.50", basis: "raw" }],
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      })
      .times(1);

    tdPool
      .intercept({
        path: (p) =>
          p.startsWith("/time_series") &&
          p.includes("symbol=VWCE") &&
          p.includes("mic_code=XETR"),
        method: "GET",
      })
      .reply(() => {
        activeTxDuringByokHttp += trackedAppPool.getActiveTransactions();
        return {
          statusCode: 403,
          data: JSON.stringify({
            code: 403,
            status: "error",
            message: "Upgrade your Twelve Data plan to access XETR",
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      })
      .times(1);

    // 5a. Refresh mixed US (AAPL) + EU (VWCE) in private scope
    const refreshByokRes = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/refresh-byok",
      headers: writeHeaders(ownerA, wsA, "byok-refresh-mixed"),
      payload: {
        view: "mine",
        items: [
          { visibility: "private", instrument: "equity:XNAS:AAPL" },
          { visibility: "private", instrument: "equity:XETR:VWCE" },
        ],
      },
    });
    expect(refreshByokRes.statusCode).toBe(200);
    expect(activeTxDuringByokHttp).toBe(0);

    const byokBody = PostRefreshByokValuationsResponseSchema.parse(
      refreshByokRes.json(),
    );
    expect(byokBody.refreshedCount).toBe(1);
    expect(byokBody.entitlementLimitedCount).toBe(1);
    expect(byokBody.failedCount).toBe(0);

    const aaplRes = byokBody.results.find(
      (r) => r.instrument === "equity:XNAS:AAPL",
    );
    const vwceRes = byokBody.results.find(
      (r) => r.instrument === "equity:XETR:VWCE",
    );
    expect(aaplRes).toMatchObject({
      visibility: "private",
      status: "refreshed",
      latestPriceDecimal: "234.5",
    });
    expect(vwceRes).toMatchObject({
      visibility: "private",
      status: "entitlement_not_in_plan",
    });

    // Verify AAPL '1day' quote persisted strictly in private scope (0 rows in public.market_quotes)
    const privByokQuote = await adminPool.query<{
      scope_id: string;
      interval: string;
      value_n: string;
      value_d: string;
    }>(
      `SELECT scope_id, interval, value_n::text AS value_n, value_d::text AS value_d
       FROM public.byok_market_quotes
       WHERE workspace_id = $1::uuid
         AND instrument = 'equity:XNAS:AAPL'
         AND effective_day = $2::date
         AND is_current = true`,
      [wsA, fixedToday],
    );
    expect(privByokQuote.rows).toHaveLength(1);
    expect(privByokQuote.rows[0]).toEqual({
      scope_id: wsAOwnerPrivateScope.scope_id,
      interval: "1day",
      value_n: "469",
      value_d: "2",
    });

    const publicAaplRows = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.market_quotes WHERE instrument = 'equity:XNAS:AAPL'`,
    );
    expect(Number(publicAaplRows.rows[0]!.cnt)).toBe(0);

    // Assert /net-worth/history?view=mine reflects the refreshed US valuation immediately!
    // 10 shares * $234.50 * 4 PLN/USD = 9380 PLN = 938000 minor
    const mineNwAfterByok = await app.inject({
      method: "GET",
      url: `/api/v1/net-worth/history?view=mine&from=${fixedToday}&to=${fixedToday}`,
      headers: readHeaders(ownerA, wsA),
    });
    expect(mineNwAfterByok.statusCode).toBe(200);
    const minePt = mineNwAfterByok.json().days.find(
      (d: { day: string }) => d.day === fixedToday,
    );
    expect(minePt).toBeDefined();
    expect(minePt.brokerMinor).toBe("938000");

    // 5b. Allowlist enforcement: rejects arbitrary unheld instrument with 400 (zero upstream HTTP)
    const unheldRes = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/refresh-byok",
      headers: writeHeaders(ownerA, wsA, "byok-unheld-probe"),
      payload: {
        view: "mine",
        items: [{ visibility: "private", instrument: "equity:XNAS:TSLA" }],
      },
    });
    expect(unheldRes.statusCode).toBe(400);

    // 5c. Viewer RBAC: GET /valuations/items -> canWrite: false (shared only); POST mutations -> 403!
    const viewerItemsRes = await app.inject({
      method: "GET",
      url: "/api/v1/valuations/items?view=all",
      headers: readHeaders(viewerC, wsA),
    });
    expect(viewerItemsRes.statusCode).toBe(200);
    expect(viewerItemsRes.json().canWrite).toBe(false);
    expect(
      viewerItemsRes
        .json()
        .items.every((i: { visibility: string }) => i.visibility === "shared"),
    ).toBe(true);

    const viewerBatchRes = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/batch",
      headers: writeHeaders(viewerC, wsA, "viewer-batch-403"),
      payload: {
        valuationDay: fixedToday,
        entries: [
          {
            visibility: "shared",
            kind: "equity",
            instrument: "equity:XNAS:AAPL",
            currency: "USD",
            priceDecimal: "250.00",
          },
        ],
      },
    });
    expect(viewerBatchRes.statusCode).toBe(403);

    const viewerFreeRes = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/refresh-free",
      headers: writeHeaders(viewerC, wsA, "viewer-free-403"),
      payload: {},
    });
    expect(viewerFreeRes.statusCode).toBe(403);

    const viewerByokRes = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/refresh-byok",
      headers: writeHeaders(viewerC, wsA, "viewer-byok-403"),
      payload: { view: "ours" },
    });
    expect(viewerByokRes.statusCode).toBe(403);
  });

  it("6. Fix Round 1 regressions: mic: '' accepted on batch, reconciled crypto + fee quantities (zero double-counting), and bounded DISTINCT ON / refresh pre-read query skipping", async () => {
    // 6a. Finding #5: mic: "" from GET /valuations/items (goldPL:XAU & metal:XAG) accepted by POST /valuations/batch (200, NOT 422), while invalid 1-char MIC returns 400
    const addXag = await app.inject({
      method: "POST",
      url: "/api/v1/metals/lots",
      headers: writeHeaders(ownerA, wsA, "add-priv-xag-lot"),
      payload: {
        visibility: "private",
        metalCode: "XAG",
        name: "Silver Bar 1oz",
        form: "bar",
        units: 1,
        grossWeight: "31.1034768",
        grossUnit: "g",
        purityPerMille: "999",
        acquiredOn: "2026-06-10",
        cost: { minor: "13000", currency: "PLN" },
      },
    });
    expect(addXag.statusCode, addXag.body).toBe(201);

    const itemsWithMetals = await app.inject({
      method: "GET",
      url: "/api/v1/valuations/items?view=mine",
      headers: readHeaders(ownerA, wsA),
    });
    expect(itemsWithMetals.statusCode).toBe(200);
    const itemsBody = GetValuationItemsResponseSchema.parse(
      itemsWithMetals.json(),
    );
    const xagItem = itemsBody.items.find(
      (i) => i.visibility === "private" && i.instrument === "metal:XAG",
    );
    expect(xagItem).toBeDefined();
    expect(xagItem!.mic).toBe("");
    expect(xagItem!.unit).toBe("troy_oz");

    // Pass item.mic === "" directly for both goldPL:XAU and metal:XAG
    const emptyMicBatch = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/batch",
      headers: writeHeaders(ownerA, wsA, "batch-empty-mic-metals"),
      payload: {
        valuationDay: fixedToday,
        entries: [
          {
            visibility: "private",
            kind: "metal",
            instrument: "goldPL:XAU",
            mic: "",
            currency: "PLN",
            priceDecimal: "380.25",
          },
          {
            visibility: "private",
            kind: "metal",
            instrument: xagItem!.instrument,
            mic: xagItem!.mic,
            currency: xagItem!.currency,
            priceDecimal: "135.50",
          },
        ],
      },
    });
    expect(emptyMicBatch.statusCode, emptyMicBatch.body).toBe(200);
    const emptyMicBody = PostValuationsBatchResponseSchema.parse(
      emptyMicBatch.json(),
    );
    expect(emptyMicBody.savedCount).toBe(2);

    // Invalid 1-char non-empty MIC still rejected with 400 (NOT 422)
    const badShortMic = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/batch",
      headers: writeHeaders(ownerA, wsA, "batch-short-invalid-mic"),
      payload: {
        valuationDay: fixedToday,
        entries: [
          {
            visibility: "private",
            kind: "equity",
            instrument: "AAPL",
            mic: "X",
            currency: "USD",
            priceDecimal: "200.00",
          },
        ],
      },
    });
    expect(badShortMic.statusCode).toBe(400);

    // 6b. Finding #4: Reconciled crypto holdings avoid double-counting & deduct trade_kind='fee'
    const reconHh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Crypto Reconciliation Valuations",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsRecon = reconHh.workspace.id;
    const reconSharedScope = await loadScope(adminPool, wsRecon, "shared");
    const modReconRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(ownerA, wsRecon, "enable-inv-ws-recon"),
      payload: { enabledModules: ["investments_net_worth"] },
    });
    expect(modReconRes.statusCode).toBe(200);

    // Seed observed ETH wallet (1.0 ETH) + manual ETH (buy 1.5 ETH, fee 0.1 ETH -> net manual 1.4 ETH)
    const addReconEth = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: writeHeaders(ownerA, wsRecon, "recon-add-eth"),
      payload: {
        visibility: "shared",
        chain: "ethereum",
        address: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
        label: "Shared ETH Vault",
        acknowledgeProviderDisclosure: true,
      },
    });
    expect(addReconEth.statusCode, addReconEth.body).toBe(201);
    const reconEthAddrId = addReconEth.json().address.id as Id;
    await withScope(
      reconHh.ctx,
      (tx) =>
        recordWalletBalanceObservationInTx(tx, {
          addressId: reconEthAddrId,
          balance: {
            quantity: { atoms: 1_000_000_000_000_000_000n, scale: 18 },
            observedAt: fixedNowIso,
          },
          nowIso: fixedNowIso,
          includeAllObservations: false,
        }),
      { pool: appPool },
    );

    const buyManualEth = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/manual-positions",
      headers: writeHeaders(ownerA, wsRecon, "recon-manual-eth-buy"),
      payload: {
        visibility: "shared",
        chain: "ethereum",
        coingeckoId: "ethereum",
        symbol: "ETH",
        tradeKind: "buy",
        quantity: { atoms: "1500000000000000000", scale: 18 },
        acquiredAt: "2026-06-10T10:00:00.000Z",
        taxDay: "2026-06-10",
      },
    });
    expect(buyManualEth.statusCode, buyManualEth.body).toBe(201);

    const feeManualEth = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/manual-positions",
      headers: writeHeaders(ownerA, wsRecon, "recon-manual-eth-fee"),
      payload: {
        visibility: "shared",
        chain: "ethereum",
        coingeckoId: "ethereum",
        symbol: "ETH",
        tradeKind: "fee",
        quantity: { atoms: "100000000000000000", scale: 18 },
        acquiredAt: "2026-06-11T10:00:00.000Z",
        taxDay: "2026-06-11",
      },
    });
    expect(feeManualEth.statusCode, feeManualEth.body).toBe(201);

    // Seed manual-only SOL (buy 10, sell 2, fee 0.5 -> net 7.5 SOL)
    for (const [key, tradeKind, atoms] of [
      ["sol-buy", "buy", "10000000000"],
      ["sol-sell", "sell", "2000000000"],
      ["sol-fee", "fee", "500000000"],
    ] as const) {
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/crypto/manual-positions",
        headers: writeHeaders(ownerA, wsRecon, key),
        payload: {
          visibility: "shared",
          chain: "solana",
          coingeckoId: "solana",
          symbol: "SOL",
          tradeKind,
          quantity: { atoms, scale: 9 },
          acquiredAt: "2026-06-10T10:00:00.000Z",
          taxDay: "2026-06-10",
        },
      });
      expect(r.statusCode, r.body).toBe(201);
    }

    // Seed aligned BTC (1.0 BTC observed + 1.0 BTC manual on bitcoin chain -> MUST be 1, NOT 2!)
    const addReconBtc = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: writeHeaders(ownerA, wsRecon, "recon-add-btc"),
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        address: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
        label: "Shared BTC Aligned",
        acknowledgeProviderDisclosure: true,
      },
    });
    expect(addReconBtc.statusCode, addReconBtc.body).toBe(201);
    const reconBtcAddrId = addReconBtc.json().address.id as Id;
    await withScope(
      reconHh.ctx,
      (tx) =>
        recordWalletBalanceObservationInTx(tx, {
          addressId: reconBtcAddrId,
          balance: {
            quantity: { atoms: 100_000_000n, scale: 8 },
            observedAt: fixedNowIso,
          },
          nowIso: fixedNowIso,
          includeAllObservations: false,
        }),
      { pool: appPool },
    );
    const buyAlignedBtc = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/manual-positions",
      headers: writeHeaders(ownerA, wsRecon, "recon-manual-btc-buy"),
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        coingeckoId: "bitcoin",
        symbol: "BTC",
        tradeKind: "buy",
        quantity: { atoms: "100000000", scale: 8 },
        acquiredAt: "2026-06-10T10:00:00.000Z",
        taxDay: "2026-06-10",
      },
    });
    expect(buyAlignedBtc.statusCode, buyAlignedBtc.body).toBe(201);

    // Reconcile ETH -> prefer_observed: ETH = 1 (not 2.5), BTC = 1 (not 2), SOL = 7.5 (deducting fee!)
    const recObsRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/reconcile",
      headers: writeHeaders(ownerA, wsRecon, "recon-eth-prefer-observed"),
      payload: {
        visibility: "shared",
        chain: "ethereum",
        coingeckoId: "ethereum",
        choice: "prefer_observed",
      },
    });
    expect(recObsRes.statusCode, recObsRes.body).toBe(200);

    const reconItemsObs = await app.inject({
      method: "GET",
      url: "/api/v1/valuations/items?view=ours",
      headers: readHeaders(ownerA, wsRecon),
    });
    expect(reconItemsObs.statusCode).toBe(200);
    const reconBodyObs = GetValuationItemsResponseSchema.parse(
      reconItemsObs.json(),
    );
    expect(
      reconBodyObs.items.find((i) => i.instrument === "crypto:ethereum")
        ?.openQtyDecimal,
    ).toBe("1");
    expect(
      reconBodyObs.items.find((i) => i.instrument === "crypto:bitcoin")
        ?.openQtyDecimal,
    ).toBe("1");
    expect(
      reconBodyObs.items.find((i) => i.instrument === "crypto:solana")
        ?.openQtyDecimal,
    ).toBe("7.5");

    // Reconcile ETH -> prefer_manual: ETH = 1.4 (1.5 buy - 0.1 fee; NOT 2.4 or 2.5!)
    const recManualRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/reconcile",
      headers: writeHeaders(ownerA, wsRecon, "recon-eth-prefer-manual"),
      payload: {
        visibility: "shared",
        chain: "ethereum",
        coingeckoId: "ethereum",
        choice: "prefer_manual",
      },
    });
    expect(recManualRes.statusCode, recManualRes.body).toBe(200);

    const reconItemsManual = await app.inject({
      method: "GET",
      url: "/api/v1/valuations/items?view=ours",
      headers: readHeaders(ownerA, wsRecon),
    });
    expect(reconItemsManual.statusCode).toBe(200);
    const reconBodyManual = GetValuationItemsResponseSchema.parse(
      reconItemsManual.json(),
    );
    expect(
      reconBodyManual.items.find((i) => i.instrument === "crypto:ethereum")
        ?.openQtyDecimal,
    ).toBe("1.4");
    expect(reconSharedScope.scope_id).toBeTruthy();

    // 6c. Finding #1: GET /valuations/items uses DISTINCT ON; refresh-byok / refresh-free skip quote & FX summary queries
    // Seed 25 historical days of byok_market_quotes in wsA private scope
    for (let dayNum = 1; dayNum <= 25; dayNum += 1) {
      const d = `2026-05-${String(dayNum).padStart(2, "0")}`;
      await adminPool.query(
        `INSERT INTO public.byok_market_quotes (
           workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
           source, table_number, license_tier, instrument, mic, currency, basis, interval,
           effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
           delayed_seconds, fetched_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private', $4::text,
           'manual:entry', NULL, 'byok', 'equity:XNAS:AAPL', 'XNAS', 'USD', 'raw', '1day',
           $5::date, ($5::text || 'T17:00:00.000Z')::timestamptz, $6::numeric, 1, 1, true,
           0, ($5::text || 'T17:00:00.000Z')::timestamptz
         )
         ON CONFLICT DO NOTHING`,
        [
          wsA,
          wsAOwnerPrivateScope.scope_id,
          ownerA.userId,
          MANUAL_ENTRY_KEY_FINGERPRINT,
          d,
          String(100 + dayNum),
        ],
      );
    }

    trackedAppPool.clearRecordedQueries();
    const boundedItemsRes = await app.inject({
      method: "GET",
      url: "/api/v1/valuations/items?view=mine",
      headers: readHeaders(ownerA, wsA),
    });
    expect(boundedItemsRes.statusCode).toBe(200);
    const itemsQueries = trackedAppPool.getRecordedQueries();
    const byokQuoteSql = itemsQueries.find((q) =>
      q.includes("FROM public.byok_market_quotes"),
    );
    const publicQuoteSql = itemsQueries.find(
      (q) =>
        q.includes("FROM public.market_quotes") && !q.includes("MAX(effective_day)"),
    );
    expect(byokQuoteSql).toBeDefined();
    expect(byokQuoteSql!.toUpperCase()).toContain(
      "SELECT DISTINCT ON (SCOPE_ID, INSTRUMENT, MIC, CURRENCY, BASIS, SOURCE)",
    );
    expect(publicQuoteSql).toBeDefined();
    expect(publicQuoteSql!.toUpperCase()).toContain(
      "SELECT DISTINCT ON (INSTRUMENT, MIC, CURRENCY, BASIS, SOURCE)",
    );

    // Phase 1 pre-read of POST /valuations/refresh-byok MUST skip quote/FX-latest-day queries
    trackedAppPool.clearRecordedQueries();
    const skipCheckRes = await app.inject({
      method: "POST",
      url: "/api/v1/valuations/refresh-byok",
      headers: writeHeaders(ownerA, wsA, "byok-skip-quotes-check"),
      payload: {
        view: "mine",
        items: [{ visibility: "private", instrument: "equity:XNAS:UNHELD_SKIP" }],
      },
    });
    expect(skipCheckRes.statusCode).toBe(400);
    const refreshPreReadQueries = trackedAppPool.getRecordedQueries();
    expect(
      refreshPreReadQueries.some((q) =>
        q.includes("FROM public.byok_market_quotes"),
      ),
    ).toBe(false);
    expect(
      refreshPreReadQueries.some((q) =>
        q.includes("FROM public.market_quotes"),
      ),
    ).toBe(false);
  });

  it("7. Fix Round 1 regressions: missing workerPool reports explicit errors on refresh-free, and BYOK refresh enforces timeoutMs/maxWaitMs deadline caps", async () => {
    // 7a. Finding #3: POST /valuations/refresh-free MUST fail FX & goldPL explicitly when workerPool is missing
    const appNoWorker = await buildServer({
      logger: false,
      pool: appPool,
      scopePool: trackedAppPool.pool,
      // workerPool intentionally omitted!
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      documentStorage: createDiskStorageBackend(path.join(tmpRoot, "docs-nw")),
      documentBufferDir: path.join(tmpRoot, "buf-nw"),
      marketDispatcher: mockAgent,
      walletOptions: {
        dispatcher: mockAgent,
        now: () => fixedNowIso,
      },
      now: () => fixedNowIso,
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
      clearValuationRefreshState();
      // Only wallet mocks needed; FX & goldPL must NOT even succeed silently without workerPool
      mockAgent
        .get("https://blockstream.info")
        .intercept({ path: /\/api\/address\/.*/, method: "GET" })
        .reply(500, "btc down")
        .times(1);
      mockAgent
        .get("https://ethereum-rpc.publicnode.com")
        .intercept({ path: "/", method: "POST" })
        .reply(500, "eth down")
        .times(1);

      const noWorkerRes = await appNoWorker.inject({
        method: "POST",
        url: "/api/v1/valuations/refresh-free",
        headers: writeHeaders(ownerA, wsA, "refresh-free-no-worker"),
        payload: {},
      });
      expect(noWorkerRes.statusCode, noWorkerRes.body).toBe(200);
      const noWorkerBody = PostRefreshFreeValuationsResponseSchema.parse(
        noWorkerRes.json(),
      );
      expect(noWorkerBody.fx.status).toBe("error");
      expect(noWorkerBody.fx.quotesSaved).toBe(0);
      expect(noWorkerBody.fx.currenciesRefreshed).toEqual([]);
      expect(noWorkerBody.fx.errorMessage).toMatch(/writer pool|cannot be persisted/i);
      expect(noWorkerBody.goldPl.status).toBe("error");
      expect(noWorkerBody.goldPl.priceDecimal).toBeNull();
      expect(noWorkerBody.goldPl.errorMessage).toMatch(
        /writer pool|cannot be persisted/i,
      );
      expect(noWorkerBody.wallets.status).toBe("error");
      // Finding #3: Even with active local-computed PL bonds, total network/writer outage MUST report overallStatus === "error" & audit "error"!
      expect(noWorkerBody.bonds.activeCount).toBeGreaterThan(0);
      expect(noWorkerBody.overallStatus).toBe("error");
      const outageAuditRes = await adminPool.query<{
        result: string;
        occurred_at: Date | string;
      }>(
        `SELECT result, occurred_at FROM public.audit_events
         WHERE workspace_id = $1::uuid AND action = 'valuations.refresh_run'
         ORDER BY seq DESC LIMIT 1`,
        [wsA],
      );
      expect(outageAuditRes.rows[0]?.result).toBe("error");
      expect(new Date(outageAuditRes.rows[0]!.occurred_at).toISOString()).toBe(
        fixedNowIso,
      );
    } finally {
      await appNoWorker.close();
    }

    // 7b. Finding #2 (direct): resolveWorkspaceMarketProvider forwards timeoutMs to provider
    const tdPool = mockAgent.get(TWELVEDATA_API_ORIGIN);
    tdPool
      .intercept({
        path: (p) => p.startsWith("/time_series") && p.includes("symbol=AAPL"),
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify({ status: "ok", meta: { symbol: "AAPL", mic_code: "XNAS", currency: "USD" }, values: [] }),
        { headers: { "content-type": "application/json" } },
      )
      .delay(1_500);

    const directResolved = await resolveWorkspaceMarketProvider({
      kind: "equity",
      runScoped: (fn) => withScope(ctxA, fn, { pool: appPool }),
      ctx: ctxA,
      quoteScope: wsAOwnerPrivateScope,
      keyring,
      dispatcher: mockAgent,
      timeoutMs: 120,
      now: () => fixedNowIso,
    });
    const t0Direct = Date.now();
    await expect(
      directResolved.provider.history(
        "equity:XNAS:AAPL",
        "USD",
        "2026-06-08",
        fixedToday,
      ),
    ).rejects.toBeInstanceOf(MarketTimeoutError);
    expect(Date.now() - t0Direct).toBeLessThan(1_000);

    // 7c. Finding #2 (endpoint deadline < 500ms abort): remainingMs() < 500 skips next holding without HTTP
    const realDateNow = Date.now;
    let clockOffsetMs = 0;
    try {
      clearValuationRefreshState();
      clearInFlightQuoteState();
      vi.spyOn(Date, "now").mockImplementation(
        () => realDateNow() + clockOffsetMs,
      );

      // Do NOT register a VWCE interceptor here: if VWCE were called, MockAgent would fail with MARKET_HTTP_ERROR
      tdPool
        .intercept({
          path: (p) =>
            p.startsWith("/time_series") &&
            p.includes("symbol=AAPL") &&
            p.includes("mic_code=XNAS"),
          method: "GET",
        })
        .reply(() => {
          // Advance wall clock by 24_700ms so only 300ms (< 500ms) remain before VWCE!
          clockOffsetMs += 24_700;
          return {
            statusCode: 200,
            data: JSON.stringify({
              status: "ok",
              meta: {
                symbol: "AAPL",
                mic_code: "XNAS",
                currency: "USD",
                exchange_timezone: "America/New_York",
                adjust: "none",
              },
              values: [{ datetime: fixedToday, close: "235.00", basis: "raw" }],
            }),
            responseOptions: { headers: { "content-type": "application/json" } },
          };
        })
        .times(1);

      const deadlineRes = await app.inject({
        method: "POST",
        url: "/api/v1/valuations/refresh-byok",
        headers: writeHeaders(ownerA, wsA, "byok-deadline-abort"),
        payload: {
          view: "mine",
          items: [
            { visibility: "private", instrument: "equity:XNAS:AAPL" },
            { visibility: "private", instrument: "equity:XETR:VWCE" },
          ],
        },
      });
      expect(deadlineRes.statusCode).toBe(200);
      const deadlineBody = PostRefreshByokValuationsResponseSchema.parse(
        deadlineRes.json(),
      );
      expect(deadlineBody.refreshedCount).toBe(1);
      expect(
        deadlineBody.results.find((r) => r.instrument === "equity:XETR:VWCE"),
      ).toMatchObject({
        status: "deadline_exceeded",
        errorCode: "DEADLINE_EXCEEDED",
      });

      // 7d. Finding #2 (in-flight timeoutMs + maxWaitMs cap when 600ms remains): aborts in <1.5s instead of waiting 10s!
      clearValuationRefreshState();
      clearInFlightQuoteState();
      clockOffsetMs = 0;

      tdPool
        .intercept({
          path: (p) =>
            p.startsWith("/time_series") &&
            p.includes("symbol=AAPL") &&
            p.includes("mic_code=XNAS"),
          method: "GET",
        })
        .reply(() => {
          // Leave ~600ms remaining for VWCE (>= 500ms threshold, << 10_000ms default timeout!)
          clockOffsetMs += 24_400;
          return {
            statusCode: 200,
            data: JSON.stringify({
              status: "ok",
              meta: {
                symbol: "AAPL",
                mic_code: "XNAS",
                currency: "USD",
                exchange_timezone: "America/New_York",
                adjust: "none",
              },
              values: [{ datetime: fixedToday, close: "236.00", basis: "raw" }],
            }),
            responseOptions: { headers: { "content-type": "application/json" } },
          };
        })
        .times(1);
      tdPool
        .intercept({
          path: (p) =>
            p.startsWith("/time_series") &&
            p.includes("symbol=VWCE") &&
            p.includes("mic_code=XETR"),
          method: "GET",
        })
        .reply(
          200,
          JSON.stringify({ status: "ok", meta: { symbol: "VWCE", mic_code: "XETR", currency: "EUR" }, values: [] }),
          { headers: { "content-type": "application/json" } },
        )
        .delay(3_000);

      const wallStart = realDateNow();
      const capRes = await app.inject({
        method: "POST",
        url: "/api/v1/valuations/refresh-byok",
        headers: writeHeaders(ownerA, wsA, "byok-timeout-cap"),
        payload: {
          view: "mine",
          items: [
            { visibility: "private", instrument: "equity:XNAS:AAPL" },
            { visibility: "private", instrument: "equity:XETR:VWCE" },
          ],
        },
      });
      const wallElapsed = realDateNow() - wallStart;
      expect(capRes.statusCode).toBe(200);
      expect(wallElapsed).toBeLessThan(2_000);
      const capBody = PostRefreshByokValuationsResponseSchema.parse(
        capRes.json(),
      );
      expect(capBody.refreshedCount).toBe(1);
      expect(capBody.failedCount).toBe(1);
      expect(
        capBody.results.find((r) => r.instrument === "equity:XETR:VWCE"),
      ).toMatchObject({
        status: "failed",
        errorCode: "TIMEOUT",
      });
    } finally {
      vi.restoreAllMocks();
    }
  });
});
