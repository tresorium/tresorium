import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadWebLocaleBundle } from "../locales.js";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import type {
  BackfillNetWorthResponseDto,
  ListNetWorthRunsResponseDto,
  NetWorthHistoryResponseDto,
  NetWorthRunResponseDto,
} from "../../packages/contracts/src/http.js";
import { buildOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import {
  type Ctx,
  type Day,
  type Id,
  type PriceProvider,
  type Scope,
} from "../../packages/core/src/index.js";
import {
  aggregateWealthDaysAcrossScopes,
  countCalendarDays,
  type DailyWealthPoint,
  enumerateCalendarDays,
  reconstructDailyNetWorth,
  splitIntoMonthChunks,
} from "../../packages/core/src/wealth/netWorth.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  CoinGeckoProvider,
  clearInFlightQuoteState,
  type FixOptions,
  MetalpriceApiProvider,
  NbpGoldProvider,
} from "../../packages/providers/src/index.js";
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

function collectLeafKeys(obj: Record<string, unknown>, prefix = ""): string[] {
  const keys: string[] = [];
  for (const k of Object.keys(obj).sort()) {
    const nextPath = prefix ? `${prefix}.${k}` : k;
    const v = obj[k];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, nextPath));
    } else {
      keys.push(nextPath);
    }
  }
  return keys;
}

describe("M3-11 · never_backdate_wallet (pure multi-year daily net-worth engine)", () => {
  it("reconstructs 3+ years including 2024-02-29, disposes property on disposal date, never backdates wallet, and computes exact 95000n net worth", () => {
    const from: Day = "2023-01-01";
    const to: Day = "2026-01-01"; // 3 full years: 2023 (365) + 2024 leap (366) + 2025 (365) + 2026-01-01 (1) = 1097 days
    const allDays = enumerateCalendarDays(from, to);
    expect(allDays).toHaveLength(1097);
    expect(countCalendarDays(from, to)).toBe(1097);
    expect(allDays).toContain("2024-02-29");
    expect(splitIntoMonthChunks(from, to)).toHaveLength(37);

    const accId = crypto.randomUUID();
    const portId = crypto.randomUUID();
    const instId = crypto.randomUUID();
    const walletId = crypto.randomUUID();
    const propId = crypto.randomUUID();
    const loanId = crypto.randomUUID();

    // Closed-market calendar: mark every day in [from..to] without a quote as closed EXCEPT an open trading test if needed,
    // or seed daily raw equity/crypto quotes for the boundary test while marking non-quoted days closed for this pure test:
    const closedDays = new Set<Day>(allDays);
    // Keep "2026-01-01" open with explicit quote, and all prior days carry-forward from initial EOD quote on "2023-01-02":
    closedDays.delete("2023-01-02");
    closedDays.delete("2026-01-01");

    // Target "today" = "2026-01-01", "yesterday" = "2025-12-31"
    // Setup for today ("2026-01-01"):
    // - cash: 40_000n (opened 2023-01-01 with 40_000n, zero tx; property sold 2024-06-15 dropped property to 0n)
    // - broker: 10 shares @ 3_000n = 30_000n (bought 2023-01-02, raw EOD quote 3000n)
    // - wallet (observed ONLY on 2026-01-01!): 1 BTC @ 20_000n = 20_000n -> yesterday.wallet MUST be null!
    // - manualCrypto: 1 ETH acquired 2025-01-01 @ 10_000n = 10_000n (kept cleanly separate from wallet!)
    // - metals: 10g XAU 999.9‰ acquired 2025-06-01 @ 1_000n/g (0 bps spread) -> roundRatio(9.999 * 1000) = 9_999n -> wait: use 1000‰ fine bar 10g @ 1000n/g = 10_000n!
    // - bonds: 10_000n on 2026-01-01 via pluggable bondsByDay hook
    // - property: acquired 2023-03-01 for 50_000n, appraised 2024-01-01 at 65_000n, DISPOSED 2024-06-15 -> 0n from 2024-06-15 onward!
    // Total assets on today ("2026-01-01"): 40_000 + 30_000 + 20_000 + 10_000 + 10_000 + 0 + 10_000 = 120_000n
    // Loan: started 2023-02-01, principal 30_000n, installment paid 2025-05-01 leaving 25_000n outstanding
    // Total on today: 120_000n - 25_000n = 95_000n!
    const series = reconstructDailyNetWorth({
      from,
      to,
      baseCurrency: "PLN",
      accounts: [
        {
          id: accId,
          currency: "PLN",
          openingBalanceMinor: 40_000n,
          openingBalanceOn: "2023-01-01",
        },
      ],
      transactions: [],
      instruments: [
        {
          id: instId,
          symbol: "ETFPL",
          mic: "XWAR",
          kind: "etf",
          currency: "PLN",
          scale: 0,
        },
      ],
      brokerTrades: [
        {
          id: crypto.randomUUID(),
          portfolioId: portId,
          instrumentId: instId,
          kind: "buy",
          occurredAt: "2023-01-02T10:00:00.000Z",
          sequence: 0,
          quantity: { atoms: 10n, scale: 0 },
        },
      ],
      observedWallets: [
        {
          id: walletId,
          chain: "bitcoin",
          coingeckoId: "bitcoin",
          observations: [
            {
              observedAt: "2026-01-01T08:00:00.000Z",
              observedOn: "2026-01-01",
              quantity: { atoms: 100_000_000n, scale: 8 },
            },
          ],
        },
      ],
      manualCryptoPositions: [
        {
          id: crypto.randomUUID(),
          chain: "ethereum",
          coingeckoId: "ethereum",
          tradeKind: "buy",
          acquiredOn: "2025-01-01",
          quantity: { atoms: 1_000_000_000_000_000_000n, scale: 18 },
        },
      ],
      metalLots: [
        {
          id: crypto.randomUUID(),
          metalCode: "XAU",
          units: 1,
          grossGramsPerUnit: { n: 10n, d: 1n },
          purityPerMille: { n: 1000n, d: 1n },
          acquiredOn: "2025-06-01",
          spreadBps: 0n,
        },
      ],
      properties: [
        {
          id: propId,
          currency: "PLN",
          acquiredOn: "2023-03-01",
          acquisitionCostMinor: 50_000n,
          disposedOn: "2024-06-15",
          appraisals: [
            {
              id: crypto.randomUUID(),
              valuedOn: "2024-01-01",
              valueMinor: 65_000n,
              currency: "PLN",
              createdAt: "2024-01-01T12:00:00.000Z",
            },
          ],
        },
      ],
      loans: [
        {
          id: loanId,
          currency: "PLN",
          principalMinor: 30_000n,
          currentBalanceMinor: 25_000n,
          startedOn: "2023-02-01",
          installments: [
            {
              id: crypto.randomUUID(),
              paidOn: "2025-05-01",
              openingBalanceMinor: 30_000n,
              outstandingMinor: 25_000n,
              createdAt: "2025-05-01T09:00:00.000Z",
            },
          ],
        },
      ],
      bondsByDay: new Map<Day, bigint>([["2026-01-01", 10_000n]]),
      quotes: [
        {
          instrument: "equity:XWAR:ETFPL",
          currency: "PLN",
          effectiveDay: "2023-01-02",
          value: { n: 30n, d: 1n }, // 30.00 PLN * 10 = 300.00 PLN -> 30_000n minor
          basis: "raw",
          mic: "XWAR",
        },
        {
          instrument: "equity:XWAR:ETFPL",
          currency: "PLN",
          effectiveDay: "2026-01-01",
          value: { n: 30n, d: 1n },
          basis: "raw",
          mic: "XWAR",
        },
        {
          instrument: "crypto:bitcoin",
          currency: "PLN",
          effectiveDay: "2026-01-01",
          value: { n: 200n, d: 1n }, // 200.00 PLN/BTC = 20_000n minor
          basis: "raw",
          mic: "CRYPTO",
        },
        {
          instrument: "crypto:ethereum",
          currency: "PLN",
          effectiveDay: "2025-01-01",
          value: { n: 100n, d: 1n }, // 100.00 PLN/ETH = 10_000n minor
          basis: "raw",
          mic: "CRYPTO",
        },
        {
          instrument: "crypto:ethereum",
          currency: "PLN",
          effectiveDay: "2026-01-01",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "CRYPTO",
        },
        {
          instrument: "metal:XAU",
          currency: "PLN",
          effectiveDay: "2025-06-01",
          value: { n: 10n, d: 1n }, // 10.00 PLN/g = 1_000n/g
          basis: "raw",
          unit: "g",
        },
        {
          instrument: "metal:XAU",
          currency: "PLN",
          effectiveDay: "2026-01-01",
          value: { n: 10n, d: 1n },
          basis: "raw",
          unit: "g",
        },
      ],
      closedDays,
    });

    expect(series).toHaveLength(1097);
    const byDay = new Map(series.map((p) => [p.day, p]));

    // Before property acquired & before loan started:
    const early = byDay.get("2023-01-15")!;
    expect(early.property).toBe(0n);
    expect(early.loans).toBe(0n);
    expect(early.wallet).toBeNull();

    // After property acquired (purchase price 50_000n) and loan started (30_000n):
    const mid2023 = byDay.get("2023-06-01")!;
    expect(mid2023.property).toBe(50_000n);
    expect(mid2023.loans).toBe(30_000n);
    expect(mid2023.wallet).toBeNull();

    // Leap day 2024-02-29 reflects 2024-01-01 appraisal (65_000n) and zero wallet backdating:
    const leapDay = byDay.get("2024-02-29")!;
    expect(leapDay.property).toBe(65_000n);
    expect(leapDay.wallet).toBeNull();
    expect(leapDay.loans).toBe(30_000n);

    // Day before disposal vs disposal date ("2024-06-15"):
    expect(byDay.get("2024-06-14")!.property).toBe(65_000n);
    expect(byDay.get("2024-06-15")!.property).toBe(0n);

    // Yesterday vs Today assertions from brief:
    const yesterday = byDay.get("2025-12-31")!;
    const today = byDay.get("2026-01-01")!;

    expect(yesterday.wallet).toBeNull();
    expect(yesterday.manualCrypto).toBe(10_000n);
    expect(yesterday.bonds).toBe(0n);

    expect(today.wallet).toBe(20_000n);
    expect(today.manualCrypto).toBe(10_000n);
    expect(today.assets).toBe(120_000n);
    expect(today.liabilities).toBe(25_000n);
    expect(today.total).toBe(95_000n);
    expect(today.isComplete).toBe(true);
    expect(today.missing).toEqual([]);
  });

  it("carries forward last prior raw EOD price with pricedAsOf on closed market days, and marks isComplete=false with gap on missing open trading session", () => {
    const portId = crypto.randomUUID();
    const instId = crypto.randomUUID();

    // 2024-03-01 (Fri): quote 100.00 PLN
    // 2024-03-02 (Sat): weekend -> closed market, carry forward 2024-03-01 with pricedAsOf
    // 2024-03-03 (Sun): weekend -> closed market, carry forward 2024-03-01 with pricedAsOf
    // 2024-03-04 (Mon): open trading session, MISSING quote -> isComplete=false, missing gap, NOT fabricated 0!
    // 2024-03-05 (Tue): holiday in closedDays -> carry forward 2024-03-01 with pricedAsOf, isComplete=true
    const series = reconstructDailyNetWorth({
      from: "2024-03-01",
      to: "2024-03-05",
      baseCurrency: "PLN",
      instruments: [
        {
          id: instId,
          symbol: "KGH",
          mic: "XWAR",
          kind: "equity",
          currency: "PLN",
          scale: 0,
        },
      ],
      brokerTrades: [
        {
          id: crypto.randomUUID(),
          portfolioId: portId,
          instrumentId: instId,
          kind: "buy",
          occurredAt: "2024-03-01T09:00:00.000Z",
          sequence: 0,
          quantity: { atoms: 2n, scale: 0 },
        },
      ],
      quotes: [
        {
          instrument: "equity:XWAR:KGH",
          currency: "PLN",
          effectiveDay: "2024-03-01",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XWAR",
        },
        // Adjusted quote on 2024-03-04 must NEVER be used for raw valuation!
        {
          instrument: "equity:XWAR:KGH",
          currency: "PLN",
          effectiveDay: "2024-03-04",
          value: { n: 999n, d: 1n },
          basis: "adjusted",
          mic: "XWAR",
        },
      ],
      closedDays: new Set<Day>(["2024-03-05"]),
    });

    const fri = series[0]!;
    const sat = series[1]!;
    const sun = series[2]!;
    const mon = series[3]!;
    const tue = series[4]!;

    expect(fri.broker).toBe(20_000n);
    expect(fri.isComplete).toBe(true);
    expect(fri.pricedAsOf["equity:XWAR:KGH"]).toBe("2024-03-01");

    expect(sat.broker).toBe(20_000n);
    expect(sat.isComplete).toBe(true);
    expect(sat.pricedAsOf["equity:XWAR:KGH"]).toBe("2024-03-01");

    expect(sun.broker).toBe(20_000n);
    expect(sun.isComplete).toBe(true);
    expect(sun.pricedAsOf["equity:XWAR:KGH"]).toBe("2024-03-01");

    expect(mon.isComplete).toBe(false);
    expect(mon.missing.length).toBe(1);
    expect(mon.missing[0]!.day).toBe("2024-03-04");
    expect(mon.missing[0]!.instrument).toBe("equity:XWAR:KGH");
    expect(mon.broker).toBe(0n); // partial sum excludes missing open-session position; never uses adjusted 999n!

    expect(tue.broker).toBe(20_000n);
    expect(tue.isComplete).toBe(true);
    expect(tue.pricedAsOf["equity:XWAR:KGH"]).toBe("2024-03-01");
  });

  it("preserves wallet=null in aggregateWealthDaysAcrossScopes when every visible scope has wallet=null, and sums once any scope observes a wallet", () => {
    const scopeA: DailyWealthPoint[] = [
      {
        day: "2025-12-31",
        baseCurrency: "PLN",
        cash: 1000n,
        broker: 0n,
        wallet: null,
        manualCrypto: 0n,
        metals: 0n,
        property: 0n,
        bonds: 0n,
        loans: 0n,
        assets: 1000n,
        liabilities: 0n,
        total: 1000n,
        isComplete: true,
        missing: [],
        pricedAsOf: {},
      },
      {
        day: "2026-01-01",
        baseCurrency: "PLN",
        cash: 1000n,
        broker: 0n,
        wallet: 500n,
        manualCrypto: 0n,
        metals: 0n,
        property: 0n,
        bonds: 0n,
        loans: 0n,
        assets: 1500n,
        liabilities: 0n,
        total: 1500n,
        isComplete: true,
        missing: [],
        pricedAsOf: {},
      },
    ];
    const scopeB: DailyWealthPoint[] = [
      {
        day: "2025-12-31",
        baseCurrency: "PLN",
        cash: 2000n,
        broker: 0n,
        wallet: null,
        manualCrypto: 0n,
        metals: 0n,
        property: 0n,
        bonds: 0n,
        loans: 500n,
        assets: 2000n,
        liabilities: 500n,
        total: 1500n,
        isComplete: true,
        missing: [],
        pricedAsOf: {},
      },
      {
        day: "2026-01-01",
        baseCurrency: "PLN",
        cash: 2000n,
        broker: 0n,
        wallet: null,
        manualCrypto: 0n,
        metals: 0n,
        property: 0n,
        bonds: 0n,
        loans: 500n,
        assets: 2000n,
        liabilities: 500n,
        total: 1500n,
        isComplete: true,
        missing: [],
        pricedAsOf: {},
      },
    ];

    const agg = aggregateWealthDaysAcrossScopes([scopeA, scopeB]);
    expect(agg).toHaveLength(2);
    expect(agg[0]!.wallet).toBeNull();
    expect(agg[0]!.total).toBe(2500n);
    expect(agg[1]!.wallet).toBe(500n);
    expect(agg[1]!.assets).toBe(3500n);
    expect(agg[1]!.liabilities).toBe(500n);
    expect(agg[1]!.total).toBe(3000n);
  });

  it("verifies UI bundle hygiene, lazy NetWorth route, EN/PL parity, and Drizzle schema index parity", () => {
    const rootDir = path.resolve(import.meta.dirname, "../..");
    const nwTsx = fs.readFileSync(
      path.join(rootDir, "apps/web/src/features/NetWorth.tsx"),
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
    const enJson = loadWebLocaleBundle("en") as {
      nav: Record<string, string>;
      netWorth: Record<string, unknown>;
    };
    const plJson = loadWebLocaleBundle("pl") as {
      nav: Record<string, string>;
      netWorth: Record<string, unknown>;
    };

    expect(mainTsx).toMatch(/lazy\(\(\)\s*=>[\s\S]*NetWorth\.js/);
    expect(nwTsx).toContain("lightweight-charts");
    expect(nwTsx).toContain("tradingview.com");
    expect(nwTsx).toContain("extractApiErrorCode");
    expect(nwTsx).toContain("x-csrf-token");
    expect(nwTsx).not.toMatch(/\bstyle=/);
    expect(nwTsx).not.toMatch(
      /text-muted-foreground|destructive|text-primary|text-foreground/,
    );
    expect(nwTsx).not.toMatch(/\b(localStorage|sessionStorage|indexedDB)\b/);
    expect(enJson.nav.netWorth).toBeTruthy();
    expect(plJson.nav.netWorth).toBeTruthy();
    expect(collectLeafKeys(enJson.netWorth)).toEqual(
      collectLeafKeys(plJson.netWorth),
    );

    expect(dbSchemaTs).toContain("valuationRuns");
    expect(dbSchemaTs).toContain("wealthDays");
    expect(dbSchemaTs).toContain('uniqueIndex("valuation_runs_ws_scope_ccy_active_uidx")');
    expect(dbSchemaTs).toContain('index("valuation_runs_ws_scope_ccy_gen_idx")');
    expect(dbSchemaTs).not.toContain('uniqueIndex("valuation_runs_ws_scope_ccy_gen_idx")');
    expect(dbSchemaTs).toContain('index("wealth_days_ws_scope_run_day_idx")');
    expect(dbSchemaTs).not.toContain('uniqueIndex("wealth_days_ws_scope_run_day_idx")');
  });
});

describe("M3-11 · Backfill, atomic publish, crash-safe restart, RLS views & OpenAPI integration", () => {
  const origin = "http://localhost:3000";
  let db: TestDatabase;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  const capturedLogs: string[] = [];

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
    const email = `m311-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `M311Pass!-${crypto.randomBytes(6).toString("hex")}`;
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
    const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;
    return {
      userId,
      email,
      cookie: toCookieHeader(jar),
      csrfToken,
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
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

    const logStream = new Writable({
      write(chunk, _enc, cb) {
        capturedLogs.push(chunk.toString("utf8"));
        cb();
      },
    });
    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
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

    ownerA = await signUpSession("Owner A");
    memberB = await signUpSession("Member B");
    viewerC = await signUpSession("Viewer C");
    otherOwner = await signUpSession("Other Owner");

    const hhA = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Wealth Household A",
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
        name: "Wealth Household B",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsB = hhB.workspace.id;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("gates /net-worth endpoints behind investments_net_worth (403 MODULE_DISABLED), rejects viewer POST (403), enforces OpenAPI parity, and respects RLS views", async () => {
    // 1. Disabled module -> 403 MODULE_DISABLED
    const disabledGet = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history",
      headers: {
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
      },
    });
    expect(disabledGet.statusCode).toBe(403);
    expect((disabledGet.json() as { code: string }).code).toBe("MODULE_DISABLED");

    // Enable investments_net_worth
    const enableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `nw-mod-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: ["investments_net_worth", "household"] },
    });
    expect(enableRes.statusCode).toBe(200);

    // 2. Viewer cannot POST /net-worth/backfill -> 403
    const viewerPost = await app.inject({
      method: "POST",
      url: "/api/v1/net-worth/backfill",
      headers: {
        origin,
        cookie: viewerC.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": viewerC.csrfToken,
        "idempotency-key": `nw-vw-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { from: "2026-01-01", to: "2026-01-02" },
    });
    expect(viewerPost.statusCode).toBe(403);

    // 3. OpenAPI parity
    const oapiRes = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
      headers: {
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
      },
    });
    expect(oapiRes.statusCode).toBe(200);
    const liveDoc = oapiRes.json() as { paths: Record<string, Record<string, unknown>> };
    const staticDoc = buildOpenApiDocument();
    expect(Object.keys(liveDoc.paths).sort()).toEqual(
      Object.keys(staticDoc.paths).sort(),
    );
    expect(liveDoc.paths["/api/v1/net-worth/history"]).toBeDefined();
    expect(liveDoc.paths["/api/v1/net-worth/backfill"]).toBeDefined();
    expect(liveDoc.paths["/api/v1/net-worth/runs"]).toBeDefined();
    expect(liveDoc.paths["/api/v1/net-worth/runs/{id}"]).toBeDefined();
    const docSchemas = (staticDoc as { components?: { schemas?: Record<string, { properties?: Record<string, unknown> }> } }).components?.schemas;
    expect(docSchemas?.BackfillNetWorthBody?.properties?.scopeId).toBeUndefined();

    // 4. Seed memberB PRIVATE wealth and ownerA SHARED wealth -> ownerA NEVER sees memberB private wealth!
    const accOwnerShared = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `nw-acc-sh-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Shared Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2024-02-28",
      },
    });
    expect(accOwnerShared.statusCode).toBe(201);

    const accMemberPrivate = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: memberB.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": memberB.csrfToken,
        "idempotency-key": `nw-acc-mp-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Member Secret Stash",
        kind: "savings",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "999999",
        openingBalanceOn: "2024-02-28",
      },
    });
    expect(accMemberPrivate.statusCode).toBe(201);

    // Member backfills their own private scope ("mine")
    const memberBackfill = await app.inject({
      method: "POST",
      url: "/api/v1/net-worth/backfill",
      headers: {
        origin,
        cookie: memberB.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": memberB.csrfToken,
        "idempotency-key": `nw-bf-mp-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "mine", from: "2024-02-28", to: "2024-03-01", publish: true },
    });
    expect(memberBackfill.statusCode).toBe(200);

    // Owner backfills shared + own private ("all")
    const ownerBackfill = await app.inject({
      method: "POST",
      url: "/api/v1/net-worth/backfill",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": `nw-bf-all-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { view: "all", from: "2024-02-28", to: "2024-03-01", publish: true },
    });
    expect(ownerBackfill.statusCode).toBe(200);
    const ownerBfBody = ownerBackfill.json() as BackfillNetWorthResponseDto;
    expect(ownerBfBody.runs.length).toBeGreaterThanOrEqual(1);

    // Owner queries history ("all") -> sees ONLY 100000n, NEVER memberB's 999999n!
    const ownerHistRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history?view=all&from=2024-02-28&to=2024-03-01",
      headers: {
        cookie: ownerA.cookie,
        "x-workspace-id": wsA,
      },
    });
    expect(ownerHistRes.statusCode).toBe(200);
    const ownerHist = ownerHistRes.json() as NetWorthHistoryResponseDto;
    expect(ownerHist.days).toHaveLength(3);
    expect(ownerHist.days.map((d) => d.day)).toEqual([
      "2024-02-28",
      "2024-02-29",
      "2024-03-01",
    ]);
    for (const dayRow of ownerHist.days) {
      expect(dayRow.totalMinor).toBe("100000");
      expect(dayRow.walletMinor).toBeNull();
    }

    // Member queries "mine" -> sees 999999n; queries "all" -> sees 100000 + 999999 = 1099999n!
    const memberMineRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history?view=mine&from=2024-02-28&to=2024-03-01",
      headers: { cookie: memberB.cookie, "x-workspace-id": wsA },
    });
    expect(memberMineRes.statusCode).toBe(200);
    expect((memberMineRes.json() as NetWorthHistoryResponseDto).days[0]!.totalMinor).toBe(
      "999999",
    );

    const memberAllRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history?view=all&from=2024-02-28&to=2024-03-01",
      headers: { cookie: memberB.cookie, "x-workspace-id": wsA },
    });
    expect(memberAllRes.statusCode).toBe(200);
    expect((memberAllRes.json() as NetWorthHistoryResponseDto).days[0]!.totalMinor).toBe(
      "1099999",
    );

    // Owner lists runs -> sees only owner's visible scopes
    const runsRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/runs?view=all",
      headers: { cookie: ownerA.cookie, "x-workspace-id": wsA },
    });
    expect(runsRes.statusCode).toBe(200);
    const runsBody = runsRes.json() as ListNetWorthRunsResponseDto;
    expect(runsBody.runs.every((r) => r.ownerUserId !== memberB.userId || r.visibility === "shared")).toBe(true);

    // Cross-scope & cross-workspace 404 on GET /api/v1/net-worth/runs/:id
    const memberPrivateRunId = (
      memberBackfill.json() as BackfillNetWorthResponseDto
    ).runs[0]!.run.id;
    const ownerSharedRunId = ownerBfBody.runs[0]!.run.id;

    const ownerHitsMemberPrivateRun = await app.inject({
      method: "GET",
      url: `/api/v1/net-worth/runs/${memberPrivateRunId}`,
      headers: { cookie: ownerA.cookie, "x-workspace-id": wsA },
    });
    expect(ownerHitsMemberPrivateRun.statusCode).toBe(404);

    // wsB has investments_net_worth disabled right now -> 403 MODULE_DISABLED; cross-workspace 404 (module enabled) verified below too
    const ownerHitsOwnRun = await app.inject({
      method: "GET",
      url: `/api/v1/net-worth/runs/${ownerSharedRunId}`,
      headers: { cookie: ownerA.cookie, "x-workspace-id": wsA },
    });
    expect(ownerHitsOwnRun.statusCode).toBe(200);
    expect((ownerHitsOwnRun.json() as NetWorthRunResponseDto).run.id).toBe(
      ownerSharedRunId,
    );
  });

  it("executes monthly idempotent backfill & atomic publish, survives simulated crash without altering active generation, and blocks stale epoch or source_revision on publish()", async () => {
    // Enable investments_net_worth on wsB for isolated backfill/publish lifecycle test
    const modB = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: otherOwner.cookie,
        "x-workspace-id": wsB,
        "x-csrf-token": otherOwner.csrfToken,
        "idempotency-key": `nw-mod-b-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: ["investments_net_worth", "household"] },
    });
    expect(modB.statusCode).toBe(200);

    const ctxB: Ctx = {
      workspace_id: wsB,
      user_id: otherOwner.userId,
      role: "owner",
    };

    const sharedScopeB = await withScope(
      ctxB,
      async (tx): Promise<Scope> => {
        const res = await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'shared'
           LIMIT 1`,
        );
        const r = res.rows[0]!;
        return {
          workspace_id: r.workspace_id,
          scope_id: r.id,
          owner_user_id: r.owner_user_id,
          visibility: r.visibility,
        };
      },
      { pool: appPool },
    );

    // Seed account + cash + property sold mid-period + loan + wallet observed ONLY on 2026-01-01
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: otherOwner.cookie,
        "x-workspace-id": wsB,
        "x-csrf-token": otherOwner.csrfToken,
        "idempotency-key": `nw-b-acc-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Primary PLN",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "70000",
        openingBalanceOn: "2023-01-01",
      },
    });
    expect(accRes.statusCode).toBe(201);

    const propRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: {
        origin,
        cookie: otherOwner.cookie,
        "x-workspace-id": wsB,
        "x-csrf-token": otherOwner.csrfToken,
        "idempotency-key": `nw-b-prop-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Sold Flat",
        currency: "PLN",
        acquiredOn: "2023-06-01",
        acquisitionCostMinor: "50000",
        disposedOn: "2024-06-15",
        disposalProceedsMinor: "60000",
      },
    });
    expect(propRes.statusCode).toBe(201);

    const loanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: {
        origin,
        cookie: otherOwner.cookie,
        "x-workspace-id": wsB,
        "x-csrf-token": otherOwner.csrfToken,
        "idempotency-key": `nw-b-loan-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        name: "Mortgage",
        loanKind: "mortgage",
        currency: "PLN",
        principalMinor: "25000",
        annualRateBps: 0,
        termMonths: 10,
        startedOn: "2023-06-01",
      },
    });
    expect(loanRes.statusCode).toBe(201);

    // Register watch-only wallet and insert an observation strictly on 2026-01-01
    const addrRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: {
        origin,
        cookie: otherOwner.cookie,
        "x-workspace-id": wsB,
        "x-csrf-token": otherOwner.csrfToken,
        "idempotency-key": `nw-b-addr-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        address: "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
        label: "Cold BTC",
        acknowledgeProviderDisclosure: true,
      },
    });
    expect(addrRes.statusCode).toBe(201);
    const addrId = (addrRes.json() as { address: { id: string } }).address.id;

    await withScope(
      ctxB,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.crypto_balance_observations (
             workspace_id, scope_id, owner_user_id, visibility,
             address_id, chain, coingecko_id, observed_at, atoms, scale, provider
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'bitcoin', 'bitcoin', '2026-01-01T10:00:00.000Z', 100000000, 8, 'esplora')`,
          [
            sharedScopeB.workspace_id,
            sharedScopeB.scope_id,
            sharedScopeB.owner_user_id,
            addrId,
          ],
        );
      },
      { pool: appPool },
    );

    // Seed crypto raw EOD quote on 2026-01-01 (500.00 PLN/BTC -> 50000n minor so 70000 + 50000 = 120000n!)
    await workerPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, effective_day, quoted_at,
         basis, interval, value_n, value_d, revision, is_current
       )
       VALUES ('coingecko', 'public', 'crypto:bitcoin', 'CRYPTO', 'PLN', '2026-01-01', '2026-01-01T23:59:59.000Z', 'raw', '1day', 500, 1, 1, true)
       ON CONFLICT DO NOTHING`,
    );

    // 1. Run 3-year backfill + publish (generation 1)
    const run1Id = await backfill(ctxB, sharedScopeB, "2023-01-01", "2026-01-01", {
      pool: appPool,
      workerPool,
    });
    await publish(run1Id, { ctx: ctxB, pool: appPool });

    // Verify exact DB assertions: leap day 2024-02-29, disposal on 2024-06-15, yesterday.wallet === null, today.total === 95000n!
    const gen1Days = await withScope(
      ctxB,
      async (tx) => {
        const res = await tx.client.query<{
          day: string;
          wallet_minor: string | null;
          property_minor: string;
          assets_minor: string;
          liabilities_minor: string;
          total_minor: string;
        }>(
          `SELECT day::text AS day,
                  wallet_minor::text AS wallet_minor,
                  property_minor::text AS property_minor,
                  assets_minor::text AS assets_minor,
                  liabilities_minor::text AS liabilities_minor,
                  total_minor::text AS total_minor
           FROM public.wealth_days
           WHERE run_id = $1::uuid
           ORDER BY day ASC`,
          [run1Id],
        );
        return res.rows;
      },
      { pool: appPool },
    );
    expect(gen1Days).toHaveLength(1097);
    const g1Map = new Map(gen1Days.map((r) => [r.day, r]));
    expect(g1Map.get("2024-02-29")!.property_minor).toBe("50000");
    expect(g1Map.get("2024-02-29")!.wallet_minor).toBeNull();
    expect(g1Map.get("2024-06-14")!.property_minor).toBe("50000");
    expect(g1Map.get("2024-06-15")!.property_minor).toBe("0");

    const dbYesterday = g1Map.get("2025-12-31")!;
    const dbToday = g1Map.get("2026-01-01")!;
    expect(dbYesterday.wallet_minor).toBeNull();
    expect(dbToday.wallet_minor).toBe("50000");
    expect(dbToday.assets_minor).toBe("120000");
    expect(dbToday.liabilities_minor).toBe("25000");
    expect(dbToday.total_minor).toBe("95000");

    // 2. Simulate interruption/crash mid-backfill after 2 months committed
    await expect(
      backfill(ctxB, sharedScopeB, "2023-01-01", "2026-01-01", {
        pool: appPool,
        workerPool,
        keepRunningOnError: true,
        onAfterMonthChunk: async (_ym, _runId, idx) => {
          if (idx === 1) {
            throw new Error("SIMULATED_PROCESS_CRASH");
          }
        },
      }),
    ).rejects.toThrow("SIMULATED_PROCESS_CRASH");

    // Verify run1 is STILL active & published untouched!
    const runsAfterCrash = await withScope(
      ctxB,
      async (tx) => {
        const res = await tx.client.query<{
          id: string;
          generation: string;
          state: string;
          is_active: boolean;
        }>(
          `SELECT id, generation::text AS generation, state, is_active
           FROM public.valuation_runs
           WHERE scope_id = $1::uuid
           ORDER BY generation ASC`,
          [sharedScopeB.scope_id],
        );
        return res.rows;
      },
      { pool: appPool },
    );
    expect(runsAfterCrash).toHaveLength(2);
    expect(runsAfterCrash[0]!.id).toBe(run1Id);
    expect(runsAfterCrash[0]!.state).toBe("published");
    expect(runsAfterCrash[0]!.is_active).toBe(true);
    expect(runsAfterCrash[1]!.state).toBe("running");
    expect(runsAfterCrash[1]!.is_active).toBe(false);

    // Attempting to publish the interrupted run MUST fail
    await expect(
      publish(runsAfterCrash[1]!.id, { ctx: ctxB, pool: appPool }),
    ).rejects.toMatchObject({ code: "RUN_NOT_READY" });

    // 3. Re-run after simulated restart -> resumes interrupted run idempotently & produces byte-identical wealth_days!
    const resumedRunId = await backfill(
      ctxB,
      sharedScopeB,
      "2023-01-01",
      "2026-01-01",
      {
        pool: appPool,
        workerPool,
      },
    );
    expect(resumedRunId).toBe(runsAfterCrash[1]!.id);
    await publish(resumedRunId, { ctx: ctxB, pool: appPool });

    const gen2Days = await withScope(
      ctxB,
      async (tx) => {
        const res = await tx.client.query<{
          day: string;
          cash_minor: string;
          broker_minor: string;
          wallet_minor: string | null;
          manual_crypto_minor: string;
          metals_minor: string;
          property_minor: string;
          bonds_minor: string;
          loans_minor: string;
          assets_minor: string;
          liabilities_minor: string;
          total_minor: string;
          is_complete: boolean;
          missing: unknown;
        }>(
          `SELECT day::text AS day,
                  cash_minor::text AS cash_minor,
                  broker_minor::text AS broker_minor,
                  wallet_minor::text AS wallet_minor,
                  manual_crypto_minor::text AS manual_crypto_minor,
                  metals_minor::text AS metals_minor,
                  property_minor::text AS property_minor,
                  bonds_minor::text AS bonds_minor,
                  loans_minor::text AS loans_minor,
                  assets_minor::text AS assets_minor,
                  liabilities_minor::text AS liabilities_minor,
                  total_minor::text AS total_minor,
                  is_complete, missing
           FROM public.wealth_days
           WHERE run_id = $1::uuid
           ORDER BY day ASC`,
          [resumedRunId],
        );
        return res.rows;
      },
      { pool: appPool },
    );

    const gen1Full = await withScope(
      ctxB,
      async (tx) => {
        const res = await tx.client.query(
          `SELECT day::text AS day,
                  cash_minor::text AS cash_minor,
                  broker_minor::text AS broker_minor,
                  wallet_minor::text AS wallet_minor,
                  manual_crypto_minor::text AS manual_crypto_minor,
                  metals_minor::text AS metals_minor,
                  property_minor::text AS property_minor,
                  bonds_minor::text AS bonds_minor,
                  loans_minor::text AS loans_minor,
                  assets_minor::text AS assets_minor,
                  liabilities_minor::text AS liabilities_minor,
                  total_minor::text AS total_minor,
                  is_complete, missing
           FROM public.wealth_days
           WHERE run_id = $1::uuid
           ORDER BY day ASC`,
          [run1Id],
        );
        return res.rows;
      },
      { pool: appPool },
    );
    expect(gen2Days).toEqual(gen1Full);

    // 4. Stale source_revision blocks publish()
    const stagedRunId = await backfill(
      ctxB,
      sharedScopeB,
      "2025-12-01",
      "2026-01-01",
      { pool: appPool, workerPool },
    );
    // Modify an appraisal mid-backfill before publish()
    await app.inject({
      method: "POST",
      url: `/api/v1/assets/properties/${(propRes.json() as { property: { id: string } }).property.id}/appraisals`,
      headers: {
        origin,
        cookie: otherOwner.cookie,
        "x-workspace-id": wsB,
        "x-csrf-token": otherOwner.csrfToken,
        "idempotency-key": `nw-b-appr-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        valuedOn: "2024-03-01",
        valueMinor: "72000",
        method: "appraisal",
      },
    });
    await expect(
      publish(stagedRunId, { ctx: ctxB, pool: appPool }),
    ).rejects.toMatchObject({ code: "STALE_SOURCE_REVISION" });

    // 5. Stale membership epoch blocks publish()
    const freshStagedId = await backfill(
      ctxB,
      sharedScopeB,
      "2025-12-01",
      "2026-01-01",
      { pool: appPool, workerPool },
    );
    await withScope(
      ctxB,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.memberships
           SET epoch = epoch + 1
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND user_id = app_rls.ctx_user_id()`,
        );
      },
      { pool: appPool },
    );
    await expect(
      publish(freshStagedId, { ctx: ctxB, pool: appPool }),
    ).rejects.toMatchObject({ code: "STALE_MEMBERSHIP_EPOCH" });
  });

  it("handles XWAR weekend carry-forward & weekday gaps, MetalpriceAPI + NbpGoldProvider + multi-currency quote isolation, full-window historical prefetch, archived accounts, and future loan repayments without lookahead", async () => {
    const ownerC = await signUpSession("Fix Verification Owner C");
    const hhC = await createHouseholdWorkspace(
      ownerC.userId,
      {
        name: "Wealth Review Fixes C",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsC = hhC.workspace.id;
    const ctxC: Ctx = hhC.ctx;

    const modC = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: ownerC.cookie,
        "x-workspace-id": wsC,
        "x-csrf-token": ownerC.csrfToken,
        "idempotency-key": `nw-mod-c-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: ["investments_net_worth", "household"] },
    });
    expect(modC.statusCode).toBe(200);

    const sharedScopeC = await withScope(
      ctxC,
      async (tx): Promise<Scope> => {
        const res = await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'shared'
           LIMIT 1`,
        );
        const r = res.rows[0]!;
        return {
          workspace_id: r.workspace_id,
          scope_id: r.id,
          owner_user_id: r.owner_user_id,
          visibility: r.visibility,
        };
      },
      { pool: appPool },
    );

    // 1. Archived cash account (15000 PLN) still preserves historical contribution
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: ownerC.cookie,
        "x-workspace-id": wsC,
        "x-csrf-token": ownerC.csrfToken,
        "idempotency-key": `nw-c-acc-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Closed Term Account",
        kind: "savings",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "15000",
        openingBalanceOn: "2025-12-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accCId = (accRes.json() as { account: { id: string } }).account.id;
    await withScope(
      ctxC,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.accounts
           SET archived_at = '2025-12-20T00:00:00.000Z'
           WHERE id = $1::uuid`,
          [accCId],
        );
      },
      { pool: appPool },
    );

    // 2. XWAR equity position: 1 share CDR bought 2025-12-10, quoted ONLY Friday 2025-12-12 (100 PLN),
    // unquoted Sat/Sun (carried forward!) and unquoted Mon 2025-12-15 (open trading session gap!)
    const portRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: ownerC.cookie,
        "x-workspace-id": wsC,
        "x-csrf-token": ownerC.csrfToken,
        "idempotency-key": `nw-c-port-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "GPW Broker",
        taxWrapper: "taxable",
        assetClass: "equity",
        currency: "PLN",
        visibility: "shared",
      },
    });
    expect(portRes.statusCode).toBe(201);
    const portCId = (portRes.json() as { portfolio: { id: string } }).portfolio.id;

    const tradeRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: {
        origin,
        cookie: ownerC.cookie,
        "x-workspace-id": wsC,
        "x-csrf-token": ownerC.csrfToken,
        "idempotency-key": `nw-c-tr-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        portfolioId: portCId,
        instrument: {
          symbol: "CDR",
          mic: "XWAR",
          name: "CD Projekt S.A.",
          kind: "equity",
          currency: "PLN",
          scale: 8,
        },
        kind: "buy",
        occurredAt: "2025-12-10T11:00:00.000Z",
        taxDay: "2025-12-10",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "10000", currency: "PLN" },
      },
    });
    expect(tradeRes.statusCode).toBe(201);

    await workerPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, effective_day, quoted_at,
         basis, interval, value_n, value_d, revision, is_current
       )
       VALUES ('twelve_data', 'public', 'equity:XWAR:CDR', 'XWAR', 'PLN', '2025-12-12', '2025-12-12T17:05:00.000Z', 'raw', '1day', 100, 1, 1, true)
       ON CONFLICT DO NOTHING`,
    );

    // 3. Multi-currency quote isolation on crypto:bitcoin: PLN rev 1 vs USD rev 99 on 2025-12-15!
    const addrRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: {
        origin,
        cookie: ownerC.cookie,
        "x-workspace-id": wsC,
        "x-csrf-token": ownerC.csrfToken,
        "idempotency-key": `nw-c-addr-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        address: "1CounterpartyXXXXXXXXXXXXXXXUWLpVr",
        label: "Isolation Check BTC",
        acknowledgeProviderDisclosure: true,
      },
    });
    expect(addrRes.statusCode).toBe(201);
    const addrCId = (addrRes.json() as { address: { id: string } }).address.id;

    await withScope(
      ctxC,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.crypto_balance_observations (
             workspace_id, scope_id, owner_user_id, visibility,
             address_id, chain, coingecko_id, observed_at, atoms, scale, provider
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'bitcoin', 'bitcoin', '2025-12-15T10:00:00.000Z', 100000000, 8, 'esplora')`,
          [
            sharedScopeC.workspace_id,
            sharedScopeC.scope_id,
            sharedScopeC.owner_user_id,
            addrCId,
          ],
        );
      },
      { pool: appPool },
    );

    await workerPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, effective_day, quoted_at,
         basis, interval, value_n, value_d, revision, is_current
       )
       VALUES
         ('coingecko', 'public', 'crypto:bitcoin', 'CRYPTO', 'PLN', '2025-12-15', '2025-12-15T23:59:59.000Z', 'raw', '1day', 200, 1, 1, true),
         ('coingecko', 'public', 'crypto:bitcoin', 'CRYPTO', 'USD', '2025-12-15', '2025-12-15T23:59:59.000Z', 'raw', '1day', 50, 1, 99, true)
       ON CONFLICT DO NOTHING`,
    );

    // 4. Loan started 2025-12-01 (40000 PLN) + staged run BEFORE a post-window 2026-02-01 repayment!
    const loanCRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: {
        origin,
        cookie: ownerC.cookie,
        "x-workspace-id": wsC,
        "x-csrf-token": ownerC.csrfToken,
        "idempotency-key": `nw-c-loan-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        name: "Car Loan C",
        loanKind: "auto",
        currency: "PLN",
        principalMinor: "40000",
        annualRateBps: 0,
        termMonths: 10,
        startedOn: "2025-12-01",
      },
    });
    expect(loanCRes.statusCode).toBe(201);
    const loanCId = (loanCRes.json() as { loan: { id: string } }).loan.id;

    const preRepayRunId = await backfill(
      ctxC,
      sharedScopeC,
      "2025-12-12",
      "2025-12-15",
      { pool: appPool, workerPool },
    );

    // Post repayment AFTER `to = "2025-12-15"` (paidOn: "2026-02-01")
    const postPayRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${loanCId}/installments`,
      headers: {
        origin,
        cookie: ownerC.cookie,
        "x-workspace-id": wsC,
        "x-csrf-token": ownerC.csrfToken,
        "idempotency-key": `nw-c-pay-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { paidOn: "2026-02-01", extraMinor: "0" },
    });
    expect(postPayRes.statusCode).toBe(201);

    // Future repayment > to MUST NOT block publish() of [2025-12-12..2025-12-15] nor alter past loans_minor!
    await expect(
      publish(preRepayRunId, { ctx: ctxC, pool: appPool }),
    ).resolves.toBeUndefined();

    // Fresh HTTP backfill via `view` (zero 403 FORBIDDEN_SCOPE_OVERRIDE!) + inspect resulting rows
    const httpBfRes = await app.inject({
      method: "POST",
      url: "/api/v1/net-worth/backfill",
      headers: {
        origin,
        cookie: ownerC.cookie,
        "x-workspace-id": wsC,
        "x-csrf-token": ownerC.csrfToken,
        "idempotency-key": `nw-c-bf-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        view: "ours",
        from: "2025-12-12",
        to: "2025-12-15",
        publish: true,
      },
    });
    expect(httpBfRes.statusCode).toBe(200);
    const runCId = (httpBfRes.json() as BackfillNetWorthResponseDto).runs[0]!.run.id;

    // Cross-workspace 404 (wsA has investments_net_worth enabled, requests run from wsC)
    const crossWsRunRes = await app.inject({
      method: "GET",
      url: `/api/v1/net-worth/runs/${runCId}`,
      headers: { cookie: ownerA.cookie, "x-workspace-id": wsA },
    });
    expect(crossWsRunRes.statusCode).toBe(404);

    const histCRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history?view=ours&from=2025-12-12&to=2025-12-15",
      headers: { cookie: ownerC.cookie, "x-workspace-id": wsC },
    });
    expect(histCRes.statusCode).toBe(200);
    const histC = histCRes.json() as NetWorthHistoryResponseDto;
    expect(histC.days).toHaveLength(4);
    const cMap = new Map(histC.days.map((d) => [d.day, d]));

    // Archived cash (15000) & immutable pre-repayment loan (40000) across ALL days [2025-12-12..2025-12-15]
    for (const d of histC.days) {
      expect(d.cashMinor).toBe("15000");
      expect(d.loansMinor).toBe("40000");
    }
    // Friday quoted (10000), Sat & Sun closed carry-forward (10000), Monday missing trading session gap!
    expect(cMap.get("2025-12-12")!.brokerMinor).toBe("10000");
    expect(cMap.get("2025-12-12")!.isComplete).toBe(true);
    expect(cMap.get("2025-12-13")!.brokerMinor).toBe("10000");
    expect(cMap.get("2025-12-13")!.isComplete).toBe(true);
    expect(cMap.get("2025-12-14")!.brokerMinor).toBe("10000");
    expect(cMap.get("2025-12-14")!.isComplete).toBe(true);
    expect(cMap.get("2025-12-14")!.walletMinor).toBeNull();
    expect(cMap.get("2025-12-15")!.brokerMinor).toBe("0");
    expect(cMap.get("2025-12-15")!.isComplete).toBe(false);
    expect(cMap.get("2025-12-15")!.missing[0]).toMatchObject({
      kind: "broker_quote",
      instrument: "equity:XWAR:CDR",
      reason: "MISSING_TRADING_SESSION_QUOTE",
      lastKnownDay: "2025-12-12",
    });
    // PLN crypto:bitcoin (20000) selected cleanly over higher-revision USD (50 USD)
    expect(cMap.get("2025-12-15")!.walletMinor).toBe("20000");

    // 5. Physical Metals + NbpGoldProvider (basis='fixing', unit='g') + MetalpriceApiProvider (mic='')
    //    + full [from..to] historical FX & quote prefetch when `to` is ALREADY cached in DB!
    const ownerD = await signUpSession("Metal Prefetch Owner D");
    const hhD = await createHouseholdWorkspace(
      ownerD.userId,
      {
        name: "Metals & Prefetch D",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsD = hhD.workspace.id;
    const ctxD: Ctx = hhD.ctx;

    const modD = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: ownerD.cookie,
        "x-workspace-id": wsD,
        "x-csrf-token": ownerD.csrfToken,
        "idempotency-key": `nw-mod-d-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: ["investments_net_worth", "household"] },
    });
    expect(modD.statusCode).toBe(200);

    const sharedScopeD = await withScope(
      ctxD,
      async (tx): Promise<Scope> => {
        const res = await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'shared'
           LIMIT 1`,
        );
        const r = res.rows[0]!;
        return {
          workspace_id: r.workspace_id,
          scope_id: r.id,
          owner_user_id: r.owner_user_id,
          visibility: r.visibility,
        };
      },
      { pool: appPool },
    );

    // USD checking account ($10.00 = 1000 minor USD -> 4000 minor PLN at 4.00 PLN/USD)
    const usdAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: ownerD.cookie,
        "x-workspace-id": wsD,
        "x-csrf-token": ownerD.csrfToken,
        "idempotency-key": `nw-d-acc-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "USD Stash",
        kind: "checking",
        currency: "USD",
        visibility: "shared",
        openingBalanceMinor: "1000",
        openingBalanceOn: "2025-12-01",
      },
    });
    expect(usdAccRes.statusCode).toBe(201);

    // 10g pure XAU bar acquired 2025-12-10
    const metalLotRes = await app.inject({
      method: "POST",
      url: "/api/v1/metals/lots",
      headers: {
        origin,
        cookie: ownerD.cookie,
        "x-workspace-id": wsD,
        "x-csrf-token": ownerD.csrfToken,
        "idempotency-key": `nw-d-metal-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        metalCode: "XAU",
        name: "10g Fine Bar",
        form: "bar",
        units: 1,
        grossWeight: "10",
        grossUnit: "g",
        purityPerMille: "1000",
        acquiredOn: "2025-12-10",
        cost: { minor: "250000", currency: "PLN" },
        spreadBps: 0,
      },
    });
    expect(metalLotRes.statusCode).toBe(201);

    // Seed ONLY `to = 2025-12-15` in DB for USD/PLN FX and goldPL:XAU so prefetcher MUST still fetch [2025-12-12..2025-12-14]!
    await workerPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, effective_day, quoted_at,
         basis, interval, value_n, value_d, revision, is_current
       )
       VALUES
         ('nbp_table_a', 'public', 'USD', '', 'PLN', '2025-12-15', '2025-12-15T12:00:00.000Z', 'fixing', '1day', 4, 1, 1, true),
         ('nbp:gold', 'public', 'goldPL:XAU', '', 'PLN', '2025-12-15', '2025-12-15T12:00:00.000Z', 'fixing', '1day', 310, 1, 1, true)
       ON CONFLICT DO NOTHING`,
    );

    let fxHistoryCalls = 0;
    let nbpGoldFetchCount = 0;
    const nbpGoldProv = new NbpGoldProvider({
      httpGet: async () => {
        nbpGoldFetchCount += 1;
        return {
          status: 200,
          headers: {},
          text: JSON.stringify([
            { data: "2025-12-12", cena: 300 },
            { data: "2025-12-15", cena: 310 },
          ]),
        };
      },
    });
    const metalProv = new MetalpriceApiProvider({
      apiKey: "test-metal-key",
      httpGet: async (url) => {
        const dayMatch = /\/v1\/(\d{4}-\d{2}-\d{2})/.exec(url);
        const day = dayMatch?.[1] ?? "2025-12-15";
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            success: true,
            base: "USD",
            date: day,
            unit: "troy_oz",
            rates: { USDXAU: 2000 },
          }),
        };
      },
    });
    const mockNbpFxProvider: PriceProvider = {
      async spot(instrument, currency) {
        return {
          instrument,
          currency,
          value: { n: 4n, d: 1n },
          at: "2025-12-15T12:00:00.000Z",
          source: "nbp_table_a",
          basis: "fixing",
        };
      },
      async history(instrument, currency, fromArg, toArg) {
        fxHistoryCalls += 1;
        const allRange = enumerateCalendarDays(fromArg, toArg);
        return allRange.map((d) => ({
          instrument,
          currency,
          value: { n: 4n, d: 1n },
          at: `${d}T12:00:00.000Z`,
          source: "nbp_table_a",
          basis: "fixing" as const,
        }));
      },
    };
    const fxOpts: FixOptions = { nbpProvider: mockNbpFxProvider };

    const metalRunId = await backfill(
      ctxD,
      sharedScopeD,
      "2025-12-12",
      "2025-12-15",
      {
        pool: appPool,
        workerPool,
        quoteProviders: { goldPL: nbpGoldProv, metal: metalProv },
        fxOptions: fxOpts,
      },
    );
    await publish(metalRunId, { ctx: ctxD, pool: appPool });

    expect(fxHistoryCalls).toBeGreaterThanOrEqual(1);
    expect(nbpGoldFetchCount).toBeGreaterThanOrEqual(1);

    const histDRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/history?view=ours&from=2025-12-12&to=2025-12-15",
      headers: { cookie: ownerD.cookie, "x-workspace-id": wsD },
    });
    expect(histDRes.statusCode).toBe(200);
    const histD = histDRes.json() as NetWorthHistoryResponseDto;
    expect(histD.days).toHaveLength(4);
    const dMap = new Map(histD.days.map((d) => [d.day, d]));

    // 2025-12-12: $10 * 4 = 4000 minor PLN + 10g * 300 PLN/g = 300000 minor PLN (NBP Gold g pricing, NOT troy oz!)
    expect(dMap.get("2025-12-12")!.cashMinor).toBe("4000");
    expect(dMap.get("2025-12-12")!.metalsMinor).toBe("300000");
    expect(dMap.get("2025-12-12")!.isComplete).toBe(true);
    // Sat 13 & Sun 14 carry forward 300000n cleanly
    expect(dMap.get("2025-12-13")!.metalsMinor).toBe("300000");
    expect(dMap.get("2025-12-14")!.metalsMinor).toBe("300000");
    // Mon 2025-12-15 uses 310 PLN/g -> 310000n
    expect(dMap.get("2025-12-15")!.metalsMinor).toBe("310000");
    expect(dMap.get("2025-12-15")!.isComplete).toBe(true);
  }, 60_000);

  it("matches USD/PLN slash-pair FX rows while ignoring non-current/1min distractors and preserves CoinGecko 00:00Z effectiveDay so live backfill matches DB-cached replay", async () => {
    clearInFlightQuoteState();

    const ownerE = await signUpSession("Slash FX & 00Z Owner E");
    const hhE = await createHouseholdWorkspace(
      ownerE.userId,
      {
        name: "Slash FX & 00Z Workspace E",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsE = hhE.workspace.id;
    const ctxE: Ctx = hhE.ctx;

    const modE = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: ownerE.cookie,
        "x-workspace-id": wsE,
        "x-csrf-token": ownerE.csrfToken,
        "idempotency-key": `nw-mod-e-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: ["investments_net_worth", "household"] },
    });
    expect(modE.statusCode).toBe(200);

    const sharedScopeE = await withScope(
      ctxE,
      async (tx): Promise<Scope> => {
        const res = await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'shared'
           LIMIT 1`,
        );
        const r = res.rows[0]!;
        return {
          workspace_id: r.workspace_id,
          scope_id: r.id,
          owner_user_id: r.owner_user_id,
          visibility: r.visibility,
        };
      },
      { pool: appPool },
    );

    // USD checking account ($10.00 = 1000 minor USD)
    const usdAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: ownerE.cookie,
        "x-workspace-id": wsE,
        "x-csrf-token": ownerE.csrfToken,
        "idempotency-key": `nw-e-acc-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "USD Account E",
        kind: "checking",
        currency: "USD",
        visibility: "shared",
        openingBalanceMinor: "1000",
        openingBalanceOn: "2025-12-01",
      },
    });
    expect(usdAccRes.statusCode).toBe(201);

    // Observed ETH wallet (1 ETH @ scale 18) observed on 2025-12-16
    const ethAddrRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: {
        origin,
        cookie: ownerE.cookie,
        "x-workspace-id": wsE,
        "x-csrf-token": ownerE.csrfToken,
        "idempotency-key": `nw-e-addr-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        chain: "ethereum",
        address: "0x00000000219ab540356cBB839Cbe05303d7705Fa",
        label: "ETH Vault E",
        acknowledgeProviderDisclosure: true,
      },
    });
    expect(ethAddrRes.statusCode).toBe(201);
    const ethAddrId = (ethAddrRes.json() as { address: { id: string } }).address.id;

    await withScope(
      ctxE,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.crypto_balance_observations (
             workspace_id, scope_id, owner_user_id, visibility,
             address_id, chain, coingecko_id, observed_at, atoms, scale, provider
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'ethereum', 'ethereum', '2025-12-16T08:00:00.000Z', 1000000000000000000, 18, 'evm_rpc')`,
          [
            sharedScopeE.workspace_id,
            sharedScopeE.scope_id,
            sharedScopeE.owner_user_id,
            ethAddrId,
          ],
        );
      },
      { pool: appPool },
    );

    // Seed public.market_quotes with:
    // - is_current = false distractor (999/1)
    // - interval = '1min' distractor (888/1)
    // - authoritative 'USD/PLN' slash-pair row (5/1) on 2025-12-16 (distinct from 2025-12-15 bare 'USD' 4/1!)
    await workerPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, effective_day, quoted_at,
         basis, interval, value_n, value_d, revision, is_current
       )
       VALUES
         ('nbp:a', 'public', 'USD/PLN', '', 'PLN', '2025-12-16', '2025-12-16T11:00:00.000Z', 'fixing', '1day', 999, 1, 1, false),
         ('nbp:a', 'public', 'USD/PLN', '', 'PLN', '2025-12-16', '2025-12-16T12:00:00.000Z', 'fixing', '1min', 888, 1, 1, true),
         ('nbp:a', 'public', 'USD/PLN', '', 'PLN', '2025-12-16', '2025-12-16T13:00:00.000Z', 'fixing', '1day', 5, 1, 2, true)
       ON CONFLICT DO NOTHING`,
    );

    let cgHistoryCalls = 0;
    const cgProv = new CoinGeckoProvider({
      apiKey: "cg-e-test-key",
      tier: "demo",
      now: () => "2025-12-20T10:00:00.000Z",
      httpGet: async (url) => {
        if (url.includes("/simple/price")) {
          return {
            status: 200,
            text: JSON.stringify({
              ethereum: {
                usd: 200,
                last_updated_at: Date.parse("2025-12-17T00:00:00.000Z") / 1000,
              },
            }),
          };
        }
        cgHistoryCalls += 1;
        return {
          status: 200,
          text: JSON.stringify({
            prices: [
              [Date.parse("2025-12-17T00:00:00.000Z"), 200],
              [Date.parse("2025-12-18T00:00:00.000Z"), 220],
            ],
          }),
        };
      },
    });

    // CoinGeckoProvider.spot() on 00:00:00.000Z last_updated_at maps effectiveDay to prevDay ("2025-12-16")
    const spotMidnight = await cgProv.spot("crypto:ethereum", "USD");
    expect(spotMidnight.at).toBe("2025-12-17T00:00:00.000Z");
    expect(spotMidnight.effectiveDay).toBe("2025-12-16");
    expect(spotMidnight.midnightBoundaryShifted).toBe(true);

    // 1. Live backfill (fetches CoinGecko 00:00Z EOD snapshots + reads DB USD/PLN FX)
    const liveRunId = await backfill(
      ctxE,
      sharedScopeE,
      "2025-12-16",
      "2025-12-17",
      {
        pool: appPool,
        workerPool,
        quoteProviders: { crypto: cgProv },
      },
    );
    expect(cgHistoryCalls).toBe(1);
    await publish(liveRunId, { ctx: ctxE, pool: appPool });

    // 2. DB-cached replay (zero external providers / zero fxOptions)
    const cachedRunId = await backfill(
      ctxE,
      sharedScopeE,
      "2025-12-16",
      "2025-12-17",
      {
        pool: appPool,
        workerPool,
      },
    );
    await publish(cachedRunId, { ctx: ctxE, pool: appPool });

    const readRunDays = async (runId: Id) =>
      withScope(
        ctxE,
        async (tx) => {
          const res = await tx.client.query<{
            day: string;
            cash_minor: string;
            wallet_minor: string | null;
            total_minor: string;
            is_complete: boolean;
            missing: unknown;
          }>(
            `SELECT day::text AS day,
                    cash_minor::text AS cash_minor,
                    wallet_minor::text AS wallet_minor,
                    total_minor::text AS total_minor,
                    is_complete, missing
             FROM public.wealth_days
             WHERE run_id = $1::uuid
             ORDER BY day ASC`,
            [runId],
          );
          return res.rows;
        },
        { pool: appPool },
      );

    const liveDays = await readRunDays(liveRunId);
    const cachedDays = await readRunDays(cachedRunId);
    expect(liveDays).toHaveLength(2);
    expect(cachedDays).toEqual(liveDays);
    expect(liveDays[0]).toMatchObject({
      day: "2025-12-16",
      cash_minor: "5000", // $10 * 5 PLN/USD (matched USD/PLN, ignored 999 & 888!)
      wallet_minor: "20000", // 1 ETH * 200 PLN from 2025-12-17T00:00:00.000Z!
      total_minor: "25000",
      is_complete: true,
    });
    expect(liveDays[1]).toMatchObject({
      day: "2025-12-17",
      cash_minor: "5000",
      wallet_minor: "22000", // 1 ETH * 220 PLN from 2025-12-18T00:00:00.000Z!
      total_minor: "27000",
      is_complete: true,
    });
  }, 60_000);
});
