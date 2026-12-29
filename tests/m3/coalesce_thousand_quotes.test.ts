import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provision } from "../../apps/api/src/bootstrap.js";
import {
  enqueueJob,
  runJobWithResult,
  unregisterJobHandler,
  registerJobHandler,
} from "../../apps/api/src/jobs.js";
import {
  collectAnonymousRefreshTargets,
  createMarketRefreshJobHandler,
  enqueueMarketRefresh,
  MARKET_REFRESH_QUOTES_JOB_KIND,
} from "../../apps/api/src/marketJobs.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { setEnabledModules } from "../../packages/core/src/modules.js";
import {
  type Ctx,
  type Currency,
  type Day,
  type Instant,
  type PriceProvider,
  type Quote,
  type Scope,
  ValidationError,
} from "../../packages/core/src/ports.js";
import { upsertInstrument, record } from "../../packages/core/src/wealth/trades.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  type ByokPoolLike,
  clearInFlightQuoteState,
  listQuoteRevisions,
  quotes,
  quotesWithMeta,
  spotQuote,
} from "../../packages/providers/src/quotes.js";
import { upsertMarketQuote } from "../../packages/providers/src/fx.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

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
    throw new Error(`Missing scope for ${workspaceId} (${visibility})`);
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

function enumerateDays(from: Day, to: Day): Day[] {
  const result: Day[] = [];
  let cursor = Temporal.PlainDate.from(from);
  const end = Temporal.PlainDate.from(to);
  while (Temporal.PlainDate.compare(cursor, end) <= 0) {
    result.push(cursor.toString());
    cursor = cursor.add({ days: 1 });
  }
  return result;
}

describe("M3-06 · Shared coalesced quote cache, fencing leases, BYOK isolation, spot TTL & macro catalog", () => {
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

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const workerUrl = await db.createRestrictedLoginUrl(["tresorium_worker"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl(["tresorium_bootstrap"]);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl, { max: 20 });
    workerPool = db.createPool(workerUrl, { max: 20 });
    bootstrapPool = db.createPool(bootstrapUrl);
    authPool = db.createPool(authUrl);
    auditPool = db.createPool(auditUrl);
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  it("coalesce_thousand_quotes: 1000 concurrent callers with one shared entitlement perform 1 fetch, 0 extra after restart, different BYOK fetches separately, and leader timeout does not block next caller", async () => {
    clearInFlightQuoteState();

    // 1. 1,000 concurrent callers with one shared entitlement -> expect(fetches).toBe(1)
    let fetches = 0;
    let openTransactionsDuringFetch = -1;
    const provider: PriceProvider = {
      async spot(instrument, currency) {
        return {
          instrument,
          currency,
          value: { n: 12550n, d: 100n },
          at: "2026-01-09T16:30:00.000Z",
          source: "twelvedata",
          basis: "raw",
        };
      },
      async history(instrument, currency, from, to) {
        fetches += 1;
        // Verify provider HTTP executes strictly outside DB transactions / locks
        const txCheck = await adminPool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM pg_catalog.pg_stat_activity
           WHERE datname = current_database()
             AND pid <> pg_backend_pid()
             AND state = 'idle in transaction'`,
        );
        openTransactionsDuringFetch = Number(txCheck.rows[0]?.cnt ?? "0");
        await new Promise((r) => setTimeout(r, 15));
        return enumerateDays(from, to).map((day, idx) => ({
          instrument,
          currency,
          value: { n: BigInt(12000 + idx * 100), d: 100n },
          at: `${day}T16:30:00.000Z`,
          source: "twelvedata",
          basis: "raw",
        }));
      },
    };

    const thousandResults = await Promise.all(
      Array.from({ length: 1000 }, () =>
        quotes(provider, "VWCE", "EUR", "2026-01-05", "2026-01-09", {
          db: appPool,
          writerDb: workerPool,
          source: "twelvedata",
          licenseTier: "free",
          mic: "XETR",
          basis: "raw",
          delayedSeconds: 900,
          now: () => "2026-01-10T10:00:00.000Z",
        }),
      ),
    );

    expect(fetches).toBe(1);
    expect(openTransactionsDuringFetch).toBe(0);
    expect(thousandResults).toHaveLength(1000);
    for (const series of thousandResults) {
      expect(series).toHaveLength(5);
      expect(series[0]!.value).toEqual({ n: 120n, d: 1n });
      expect(series[4]!.value).toEqual({ n: 124n, d: 1n });
    }

    // 2. Second read after simulated restart -> 0 new provider fetches
    clearInFlightQuoteState();
    const afterRestart = await quotes(
      provider,
      "VWCE",
      "EUR",
      "2026-01-05",
      "2026-01-09",
      {
        db: appPool,
        writerDb: workerPool,
        source: "twelvedata",
        licenseTier: "free",
        mic: "XETR",
        basis: "raw",
        now: () => "2026-01-10T11:00:00.000Z",
      },
    );
    expect(fetches).toBe(1);
    expect(afterRestart).toHaveLength(5);

    // 3. Different BYOK key and different tenant scope -> separate reads and strict isolation
    const ownerAId = crypto.randomUUID();
    const ownerBId = crypto.randomUUID();
    const ownerACtx = await provision(ownerAId, { db: bootstrapPool });
    const ownerBCtx = await provision(ownerBId, { db: bootstrapPool });
    const scopeA = await loadScope(adminPool, ownerACtx.workspace_id, "shared");
    const scopeB = await loadScope(adminPool, ownerBCtx.workspace_id, "shared");

    let byokFetches = 0;
    const byokProvider: PriceProvider = {
      async spot(instrument, currency) {
        byokFetches += 1;
        return {
          instrument,
          currency,
          value: { n: 13000n, d: 100n },
          at: "2026-01-09T16:30:00.000Z",
          source: "twelvedata",
          basis: "raw",
        };
      },
      async history(instrument, currency, from, to) {
        byokFetches += 1;
        return enumerateDays(from, to).map((day) => ({
          instrument,
          currency,
          value: { n: 12999n, d: 100n },
          at: `${day}T16:30:00.000Z`,
          source: "twelvedata",
          basis: "raw",
        }));
      },
    };

    const byokKey1Hash = crypto.createHash("sha256").update("byok-secret-key-1").digest("hex");
    const byokKey2Hash = crypto.createHash("sha256").update("byok-secret-key-2").digest("hex");

    const byokRes1 = await quotes(byokProvider, "VWCE", "EUR", "2026-01-05", "2026-01-09", {
      source: "twelvedata",
      mic: "XETR",
      basis: "raw",
      now: () => "2026-01-10T12:00:00.000Z",
      byok: {
        scope: scopeA,
        ctx: ownerACtx,
        pool: appPool,
        keyFingerprint: byokKey1Hash,
      },
    });
    expect(byokFetches).toBe(1);
    expect(byokRes1[0]!.value).toEqual({ n: 12999n, d: 100n });

    // Different BYOK key in same scope -> MUST execute separate fetch!
    const byokRes2 = await quotes(byokProvider, "VWCE", "EUR", "2026-01-05", "2026-01-09", {
      source: "twelvedata",
      mic: "XETR",
      basis: "raw",
      now: () => "2026-01-10T12:01:00.000Z",
      byok: {
        scope: scopeA,
        ctx: ownerACtx,
        pool: appPool,
        keyFingerprint: byokKey2Hash,
      },
    });
    expect(byokFetches).toBe(2);
    expect(byokRes2).toHaveLength(5);

    // Same BYOK key in Workspace B -> MUST NOT read Workspace A cache (isolated per scope)!
    await quotes(byokProvider, "VWCE", "EUR", "2026-01-05", "2026-01-09", {
      source: "twelvedata",
      mic: "XETR",
      basis: "raw",
      now: () => "2026-01-10T12:02:00.000Z",
      byok: {
        scope: scopeB,
        ctx: ownerBCtx,
        pool: appPool,
        keyFingerprint: byokKey1Hash,
      },
    });
    expect(byokFetches).toBe(3);

    // Re-read Workspace A key 1 after simulated restart -> 0 new fetches!
    clearInFlightQuoteState();
    await quotes(byokProvider, "VWCE", "EUR", "2026-01-05", "2026-01-09", {
      source: "twelvedata",
      mic: "XETR",
      basis: "raw",
      now: () => "2026-01-10T12:03:00.000Z",
      byok: {
        scope: scopeA,
        ctx: ownerACtx,
        pool: appPool,
        keyFingerprint: byokKey1Hash,
      },
    });
    expect(byokFetches).toBe(3);

    // 4. Leader timeout / stall does NOT block next caller, and stale leader write is fenced by generation!
    clearInFlightQuoteState();
    let releaseStalledLeader!: () => void;
    const stalledGate = new Promise<void>((resolve) => {
      releaseStalledLeader = resolve;
    });
    let leaderEntered = false;
    let markLeaderEntered!: () => void;
    const leaderEnteredPromise = new Promise<void>((resolve) => {
      markLeaderEntered = resolve;
    });

    const slowStaleProvider: PriceProvider = {
      async spot() {
        throw new Error("unused");
      },
      async history(instrument, currency, from) {
        leaderEntered = true;
        markLeaderEntered();
        await stalledGate;
        return [
          {
            instrument,
            currency,
            value: { n: 11100n, d: 100n },
            at: `${from}T16:30:00.000Z`,
            source: "twelvedata",
            basis: "raw",
          },
        ];
      },
    };

    const fastFreshProvider: PriceProvider = {
      async spot() {
        throw new Error("unused");
      },
      async history(instrument, currency, from) {
        return [
          {
            instrument,
            currency,
            value: { n: 99900n, d: 100n },
            at: `${from}T16:30:00.000Z`,
            source: "twelvedata",
            basis: "raw",
          },
        ];
      },
    };

    let currentClockMs = Date.parse("2026-01-12T10:00:00.000Z");
    const leaderPromise = quotes(
      slowStaleProvider,
      "TIMEOUT_SYM",
      "USD",
      "2026-01-08",
      "2026-01-08",
      {
        db: appPool,
        writerDb: workerPool,
        source: "twelvedata",
        mic: "XNAS",
        basis: "raw",
        leaseTtlMs: 50,
        now: () => new Date(currentClockMs).toISOString(),
      },
    );

    await leaderEnteredPromise;
    expect(leaderEntered).toBe(true);

    // Advance clock past leaseTtlMs (50ms) -> next caller takes over with generation + 1 immediately!
    currentClockMs += 100;
    const takeoverResult = await quotes(
      fastFreshProvider,
      "TIMEOUT_SYM",
      "USD",
      "2026-01-08",
      "2026-01-08",
      {
        db: appPool,
        writerDb: workerPool,
        source: "twelvedata",
        mic: "XNAS",
        basis: "raw",
        leaseTtlMs: 5000,
        coalesceInProcess: false,
        now: () => new Date(currentClockMs).toISOString(),
      },
    );
    expect(takeoverResult).toHaveLength(1);
    expect(takeoverResult[0]!.value).toEqual({ n: 999n, d: 1n });

    // Now unblock the stalled old leader -> its stale 111.00 write MUST be fenced out!
    releaseStalledLeader();
    await leaderPromise;

    const storedRow = await appPool.query<{ value_n: string; value_d: string }>(
      `SELECT value_n::text AS value_n, value_d::text AS value_d
       FROM public.market_quotes
       WHERE instrument = 'TIMEOUT_SYM'
         AND mic = 'XNAS'
         AND effective_day = '2026-01-08'
         AND is_current = true`,
    );
    expect(storedRow.rows).toHaveLength(1);
    expect(BigInt(storedRow.rows[0]!.value_n) / BigInt(storedRow.rows[0]!.value_d)).toBe(999n);
  }, 60_000);

  it("fetches ONLY uncovered EOD gaps, preserves previous EOD quote revisions, and never refetches confirmed holiday gaps", async () => {
    clearInFlightQuoteState();

    const fetchedRanges: Array<{ from: Day; to: Day }> = [];
    let priceMultiplier = 100n;
    const provider: PriceProvider = {
      async spot(instrument, currency) {
        return {
          instrument,
          currency,
          value: { n: 5000n, d: 100n },
          at: "2026-01-12T16:30:00.000Z",
          source: "stooq",
          basis: "raw",
        };
      },
      async history(instrument, currency, from, to) {
        fetchedRanges.push({ from, to });
        return enumerateDays(from, to)
          // Simulate market holiday on 2026-01-06 & weekend 2026-01-03..04 and 2026-01-10..11
          .filter((d) => d !== "2026-01-03" && d !== "2026-01-04" && d !== "2026-01-06" && d !== "2026-01-10" && d !== "2026-01-11")
          .map((day) => ({
            instrument,
            currency,
            value: { n: priceMultiplier, d: 1n },
            at: `${day}T17:00:00.000Z`,
            source: "stooq",
            basis: "raw",
          }));
      },
    };

    // Initial range 2026-01-05 .. 2026-01-09 (Jan 06 is holiday -> 4 trading bars)
    const first = await quotes(provider, "CDR", "PLN", "2026-01-05", "2026-01-09", {
      db: appPool,
      writerDb: workerPool,
      source: "stooq",
      mic: "XWAR",
      basis: "raw",
      now: () => "2026-01-20T12:00:00.000Z",
    });
    expect(first).toHaveLength(4);
    expect(fetchedRanges).toEqual([{ from: "2026-01-05", to: "2026-01-09" }]);

    // Restart and expand range to 2026-01-02 .. 2026-01-13 -> MUST fetch ONLY the uncovered edges!
    clearInFlightQuoteState();
    const expanded = await quotes(provider, "CDR", "PLN", "2026-01-02", "2026-01-13", {
      db: appPool,
      writerDb: workerPool,
      source: "stooq",
      mic: "XWAR",
      basis: "raw",
      now: () => "2026-01-20T12:05:00.000Z",
    });
    expect(fetchedRanges).toEqual([
      { from: "2026-01-05", to: "2026-01-09" },
      { from: "2026-01-02", to: "2026-01-04" },
      { from: "2026-01-10", to: "2026-01-13" },
    ]);
    expect(expanded.map((q) => q.effectiveDay)).toEqual([
      "2026-01-02",
      "2026-01-05",
      "2026-01-07",
      "2026-01-08",
      "2026-01-09",
      "2026-01-12",
      "2026-01-13",
    ]);

    // Third read over full range after restart -> 0 fetches (holiday/weekend already known)
    clearInFlightQuoteState();
    await quotes(provider, "CDR", "PLN", "2026-01-02", "2026-01-13", {
      db: appPool,
      writerDb: workerPool,
      source: "stooq",
      mic: "XWAR",
      basis: "raw",
      now: () => "2026-01-20T12:10:00.000Z",
    });
    expect(fetchedRanges).toHaveLength(3);

    // EOD revision preservation: forceRefresh with updated price (105n) preserves rev 1 and writes rev 2
    priceMultiplier = 105n;
    const revised = await quotes(provider, "CDR", "PLN", "2026-01-05", "2026-01-05", {
      db: appPool,
      writerDb: workerPool,
      source: "stooq",
      mic: "XWAR",
      basis: "raw",
      forceRefresh: true,
      now: () => "2026-01-20T13:00:00.000Z",
    });
    expect(revised).toHaveLength(1);
    expect(revised[0]!.value).toEqual({ n: 105n, d: 1n });
    expect(revised[0]!.revision).toBe(2);

    const revisions = await listQuoteRevisions(appPool, {
      source: "stooq",
      licenseTier: "public",
      instrument: "CDR",
      mic: "XWAR",
      currency: "PLN",
      basis: "raw",
      interval: "1day",
      effectiveDay: "2026-01-05",
    });
    expect(revisions).toHaveLength(2);
    expect(revisions.map((r) => ({ rev: r.revision, current: r.isCurrent, n: r.value.n }))).toEqual([
      { rev: 1, current: false, n: 100n },
      { rev: 2, current: true, n: 105n },
    ]);
  });

  it("computes spot TTL from entitlement tier and market session, exposes delay/quotedAt/403 entitlementMissing without zero fabrication", async () => {
    clearInFlightQuoteState();

    let spotCalls = 0;
    let spotPrice = 200n;
    let denyEntitlement = false;

    const spotProvider: PriceProvider = {
      async spot(instrument, currency) {
        spotCalls += 1;
        if (denyEntitlement) {
          const err = new Error("403 Forbidden: XWAR requires paid plan") as Error & {
            statusCode: number;
          };
          err.statusCode = 403;
          throw err;
        }
        return {
          instrument,
          currency,
          value: { n: spotPrice, d: 1n },
          at: new Date(spotClockMs - 900_000).toISOString(),
          source: "twelvedata",
          basis: "raw",
        };
      },
      async history() {
        return [];
      },
    };

    // Monday 11:00 Europe/Warsaw (10:00Z in winter) -> XWAR open
    let spotClockMs = Date.parse("2026-01-12T10:00:00.000Z");

    const open1 = await spotQuote(spotProvider, "PKN", "PLN", {
      db: appPool,
      writerDb: workerPool,
      source: "twelvedata",
      mic: "XWAR",
      licenseTier: "free",
      entitlementTier: "free",
      now: () => new Date(spotClockMs).toISOString(),
    });
    expect(spotCalls).toBe(1);
    expect(open1.marketOpen).toBe(true);
    expect(open1.ttlSeconds).toBe(900);
    expect(open1.delayedSeconds).toBe(900);
    expect(open1.entitlementMissing).toBe(false);
    expect(open1.stale).toBe(false);
    expect(open1.quote?.value).toEqual({ n: 200n, d: 1n });

    // +10 minutes (600s <= 900s TTL) -> cached hit
    spotClockMs += 600_000;
    const open2 = await spotQuote(spotProvider, "PKN", "PLN", {
      db: appPool,
      writerDb: workerPool,
      source: "twelvedata",
      mic: "XWAR",
      licenseTier: "free",
      entitlementTier: "free",
      now: () => new Date(spotClockMs).toISOString(),
    });
    expect(spotCalls).toBe(1);
    expect(open2.fromCache).toBe(true);

    // +16 minutes total (960s > 900s TTL) -> refreshes
    spotClockMs += 360_000;
    spotPrice = 202n;
    const open3 = await spotQuote(spotProvider, "PKN", "PLN", {
      db: appPool,
      writerDb: workerPool,
      source: "twelvedata",
      mic: "XWAR",
      licenseTier: "free",
      entitlementTier: "free",
      now: () => new Date(spotClockMs).toISOString(),
    });
    expect(spotCalls).toBe(2);
    expect(open3.quote?.value).toEqual({ n: 202n, d: 1n });

    // Closed session (20:00Z = 21:00 Warsaw) -> longer TTL (3600s)
    spotClockMs = Date.parse("2026-01-12T20:00:00.000Z");
    spotPrice = 203n;
    const closed1 = await spotQuote(spotProvider, "PKN_CLOSED", "PLN", {
      db: appPool,
      writerDb: workerPool,
      source: "twelvedata",
      mic: "XWAR",
      licenseTier: "free",
      entitlementTier: "free",
      now: () => new Date(spotClockMs).toISOString(),
    });
    expect(closed1.marketOpen).toBe(false);
    expect(closed1.ttlSeconds).toBe(3600);
    expect(spotCalls).toBe(3);

    spotClockMs += 1800_000; // +30m <= 3600s -> still cached!
    const closed2 = await spotQuote(spotProvider, "PKN_CLOSED", "PLN", {
      db: appPool,
      writerDb: workerPool,
      source: "twelvedata",
      mic: "XWAR",
      licenseTier: "free",
      entitlementTier: "free",
      now: () => new Date(spotClockMs).toISOString(),
    });
    expect(spotCalls).toBe(3);
    expect(closed2.fromCache).toBe(true);

    // 403 entitlement denied -> entitlementMissing = true, quote = null (NEVER 0n!), gap recorded
    denyEntitlement = true;
    const deniedRes = await spotQuote(spotProvider, "XWAR_PRO_ONLY", "PLN", {
      db: appPool,
      writerDb: workerPool,
      source: "twelvedata",
      mic: "XWAR",
      licenseTier: "free",
      entitlementTier: "free",
      now: () => new Date(spotClockMs).toISOString(),
    });
    expect(deniedRes.entitlementMissing).toBe(true);
    expect(deniedRes.entitlementError).toContain("403");
    expect(deniedRes.quote).toBeNull();

    const metaDenied = await quotesWithMeta(
      {
        async spot() {
          throw new Error("unused");
        },
        async history() {
          const err = new Error("403 Forbidden: upgrade tier") as Error & { status: number };
          err.status = 403;
          throw err;
        },
      },
      "XWAR_PRO_ONLY",
      "PLN",
      "2026-01-05",
      "2026-01-06",
      {
        db: appPool,
        writerDb: workerPool,
        source: "twelvedata",
        mic: "XWAR",
        licenseTier: "free",
        now: () => "2026-01-12T20:30:00.000Z",
      },
    );
    expect(metaDenied.entitlementMissing).toBe(true);
    expect(metaDenied.quotes).toEqual([]);
    expect(metaDenied.missingDays).toEqual(["2026-01-05", "2026-01-06"]);

    const gapCheck = await appPool.query<{ status: string; http_status: number | null }>(
      `SELECT status, http_status
       FROM public.market_gaps
       WHERE gap_kind = 'market' AND instrument = 'XWAR_PRO_ONLY'`,
    );
    expect(gapCheck.rows.length).toBeGreaterThanOrEqual(1);
    expect(gapCheck.rows[0]?.status).toBe("entitlement_denied");
    expect(gapCheck.rows[0]?.http_status).toBe(403);
  });

  it("refreshes market.refresh_quotes ONLY when investments_net_worth is enabled, deduplicates across workspaces, and never exposes holders", async () => {
    clearInFlightQuoteState();

    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    const ctxA = await provision(userA, { db: bootstrapPool });
    const ctxB = await provision(userB, { db: bootstrapPool });
    const scopeA = await loadScope(adminPool, ctxA.workspace_id, "shared");
    const scopeB = await loadScope(adminPool, ctxB.workspace_id, "shared");

    // Seed an identical ETF instrument and portfolio/trade in both workspaces
    const etf = await withScope(
      ctxA,
      async (tx) => {
        const inst = await upsertInstrument(tx, {
          isin: "IE00BK5BQT80",
          mic: "XETR",
          symbol: "VWCE_JOB",
          name: "Vanguard FTSE All-World",
          kind: "etf",
          currency: "EUR",
          scale: 8,
        });
        const portRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, tax_wrapper, asset_class, currency
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'Broker A', 'taxable', 'etf', 'EUR')
           RETURNING id`,
          [scopeA.workspace_id, scopeA.scope_id, scopeA.owner_user_id, scopeA.visibility],
        );
        await record(tx, {
          portfolioId: portRes.rows[0]!.id,
          instrument: inst.id,
          kind: "buy",
          occurredAt: "2026-01-05T10:00:00.000Z",
          sequence: 0,
          taxDay: "2026-01-05",
          quantity: { atoms: 100000000n, scale: 8 },
          gross: { minor: 12000n, currency: "EUR" },
          fee: { minor: 0n, currency: "EUR" },
        });
        return inst;
      },
      { pool: appPool },
    );

    await withScope(
      ctxB,
      async (tx) => {
        const portRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, tax_wrapper, asset_class, currency
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'Broker B', 'taxable', 'etf', 'EUR')
           RETURNING id`,
          [scopeB.workspace_id, scopeB.scope_id, scopeB.owner_user_id, scopeB.visibility],
        );
        await record(tx, {
          portfolioId: portRes.rows[0]!.id,
          instrument: etf.id,
          kind: "buy",
          occurredAt: "2026-01-05T11:00:00.000Z",
          sequence: 0,
          taxDay: "2026-01-05",
          quantity: { atoms: 200000000n, scale: 8 },
          gross: { minor: 24000n, currency: "EUR" },
          fee: { minor: 0n, currency: "EUR" },
        });
      },
      { pool: appPool },
    );

    // 1. Both workspaces start with investments_net_worth disabled -> enqueue skipped, 0 provider calls!
    const disabledEnqueue = await enqueueMarketRefresh(
      ctxA,
      { from: "2026-01-05", to: "2026-01-06" },
      { pool: appPool, scope: scopeA },
    );
    expect(disabledEnqueue.enqueued).toBe(false);
    expect(disabledEnqueue.reason).toBe("module_disabled");

    // 2. Collect anonymous targets across A (disabled) and B (enabled) -> only B contributes, ZERO tenant IDs!
    await withScope(
      ctxB,
      async (tx) => {
        await setEnabledModules(tx, ["investments_net_worth"]);
      },
      { pool: appPool },
    );

    const targetsWithOneEnabled = await collectAnonymousRefreshTargets(
      [
        { ctx: ctxA, pool: appPool },
        { ctx: ctxB, pool: appPool },
      ],
    );
    expect(targetsWithOneEnabled).toEqual([
      { instrument: "VWCE_JOB", mic: "XETR", currency: "EUR" },
    ]);
    const serializedTargets = JSON.stringify(targetsWithOneEnabled);
    expect(serializedTargets).not.toContain(ctxA.workspace_id);
    expect(serializedTargets).not.toContain(ctxB.workspace_id);
    expect(serializedTargets).not.toContain(userA);
    expect(serializedTargets).not.toContain(userB);

    // Enable for A as well -> still deduplicates to 1 anonymous target!
    await withScope(
      ctxA,
      async (tx) => {
        await setEnabledModules(tx, ["investments_net_worth"]);
      },
      { pool: appPool },
    );
    const targetsWithBothEnabled = await collectAnonymousRefreshTargets([
      { ctx: ctxA, pool: appPool },
      { ctx: ctxB, pool: appPool },
    ]);
    expect(targetsWithBothEnabled).toEqual([
      { instrument: "VWCE_JOB", mic: "XETR", currency: "EUR" },
    ]);

    // 3. Execute market.refresh_quotes background job via M2-04 outbox (and verify zero holder leakage in logs)
    let jobProviderCalls = 0;
    const providerPayloads: string[] = [];
    const loggedEntries: string[] = [];
    const jobProvider: PriceProvider = {
      async spot(instrument, currency) {
        jobProviderCalls += 1;
        providerPayloads.push(`spot:${instrument}:${currency}`);
        return {
          instrument,
          currency,
          value: { n: 12500n, d: 100n },
          at: "2026-01-06T16:30:00.000Z",
          source: "twelvedata",
          basis: "raw",
        };
      },
      async history(instrument, currency, from, to) {
        jobProviderCalls += 1;
        providerPayloads.push(`history:${instrument}:${currency}:${from}:${to}`);
        return enumerateDays(from, to).map((day) => ({
          instrument,
          currency,
          value: { n: 12500n, d: 100n },
          at: `${day}T16:30:00.000Z`,
          source: "twelvedata",
          basis: "raw",
        }));
      },
    };

    const unreg = registerJobHandler(
      MARKET_REFRESH_QUOTES_JOB_KIND,
      createMarketRefreshJobHandler({
        provider: jobProvider,
        source: "twelvedata",
        from: "2026-01-05",
        to: "2026-01-06",
        now: () => "2026-01-10T10:00:00.000Z",
        logger: {
          info: (obj, msg) => loggedEntries.push(`${msg}:${JSON.stringify(obj)}`),
        },
      }),
    );

    try {
      const enqA = await enqueueMarketRefresh(
        ctxA,
        { from: "2026-01-05", to: "2026-01-06", effectWindow: "2026-01-05:2026-01-06" },
        { pool: appPool, scope: scopeA },
      );
      const enqB = await enqueueMarketRefresh(
        ctxB,
        { from: "2026-01-05", to: "2026-01-06", effectWindow: "2026-01-05:2026-01-06" },
        { pool: appPool, scope: scopeB },
      );
      expect(enqA.enqueued).toBe(true);
      expect(enqB.enqueued).toBe(true);

      const [resA, resB] = await Promise.all([
        runJobWithResult(enqA.jobId!, { pool: workerPool, bootstrapDb: bootstrapPool }),
        runJobWithResult(enqB.jobId!, { pool: workerPool, bootstrapDb: bootstrapPool }),
      ]);
      expect(resA.outcome).toBe("completed");
      expect(resB.outcome).toBe("completed");
      // Coalesced across both workspaces -> ONLY 1 fetch!
      expect(jobProviderCalls).toBe(1);

      const allLogText = loggedEntries.join("\n");
      expect(allLogText).not.toContain(ctxA.workspace_id);
      expect(allLogText).not.toContain(ctxB.workspace_id);
      expect(allLogText).not.toContain(userA);
      expect(allLogText).not.toContain(userB);
      expect(providerPayloads.join("\n")).not.toContain(ctxA.workspace_id);
      expect(providerPayloads.join("\n")).not.toContain(userA);

      // Verify disabled module cancels job via M2-04 gate with 0 provider calls
      await withScope(
        ctxA,
        async (tx) => {
          await setEnabledModules(tx, []);
        },
        { pool: appPool },
      );
      const disabledDirectJob = await enqueueJob(
        MARKET_REFRESH_QUOTES_JOB_KIND,
        scopeA.scope_id,
        "2026-01-07:2026-01-08",
        { ctx: ctxA, pool: appPool, scope: scopeA, moduleKey: "investments_net_worth" },
      );
      const disabledRun = await runJobWithResult(disabledDirectJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(disabledRun.outcome).toBe("cancelled");
      expect(disabledRun.cancelReason).toBe("module_disabled");
      expect(jobProviderCalls).toBe(1);
    } finally {
      unreg();
      unregisterJobHandler(MARKET_REFRESH_QUOTES_JOB_KIND);
    }
  }, 60_000);

  it("enforces role boundaries and versioning/immutability on macro_series, market_leases, and byok_market_quotes", async () => {
    // Worker inserts macro_series v1, supersedes with v2, immutability blocks value edits
    const ins1 = await workerPool.query<{ id: string }>(
      `INSERT INTO public.macro_series (
         country, series_kind, period, published_at, effective_from,
         value_n, value_d, value_bps, source, source_url, source_sha256, revision, is_current
       )
       VALUES (
         'PL', 'cpi_yoy', '2026-01', '2026-02-14T13:00:00Z', '2026-02-01',
         1032, 10, 320, 'gus:cpi', 'https://stat.gov.pl/cpi.csv', $1, 1, true
       )
       RETURNING id`,
      ["a".repeat(64)],
    );
    const v1Id = ins1.rows[0]!.id;

    // Immutable value_bps cannot be tampered
    await expect(
      workerPool.query(
        "UPDATE public.macro_series SET value_bps = 999 WHERE id = $1::uuid",
        [v1Id],
      ),
    ).rejects.toMatchObject({ code: "22023" });

    // Retire v1 -> v2
    await workerPool.query(
      "UPDATE public.macro_series SET is_current = false, superseded_at = now() WHERE id = $1::uuid",
      [v1Id],
    );
    await workerPool.query(
      `INSERT INTO public.macro_series (
         country, series_kind, period, published_at, effective_from,
         value_n, value_d, value_bps, source, source_url, source_sha256, revision, is_current
       )
       VALUES (
         'PL', 'cpi_yoy', '2026-01', '2026-03-15T13:00:00Z', '2026-02-01',
         1034, 10, 340, 'gus:cpi', 'https://stat.gov.pl/cpi.csv', $1, 2, true
       )`,
      ["b".repeat(64)],
    );

    // App role can SELECT macro_series but CANNOT write
    const appSel = await appPool.query<{ value_bps: string }>(
      "SELECT value_bps::text FROM public.macro_series WHERE period = '2026-01' AND is_current = true",
    );
    expect(appSel.rows[0]?.value_bps).toBe("340");
    await expect(
      appPool.query(
        `INSERT INTO public.macro_series (
           country, series_kind, period, published_at, effective_from,
           value_n, value_d, value_bps, source
         ) VALUES ('PL', 'cpi_yoy', '2026-02', '2026-03-15T13:00:00Z', '2026-03-01', 1020, 10, 200, 'gus:cpi')`,
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Unscoped queries on byok_market_quotes return 0 rows; restricted roles denied on all new tables
    for (const p of [appPool, workerPool]) {
      const unscopedByok = await p.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM public.byok_market_quotes",
      );
      expect(Number(unscopedByok.rows[0]!.cnt)).toBe(0);
    }
    for (const deniedPool of [bootstrapPool, authPool, auditPool]) {
      for (const tbl of [
        "public.market_leases",
        "public.macro_series",
        "public.byok_market_quotes",
        "public.byok_market_gaps",
      ]) {
        await expect(
          deniedPool.query(`SELECT 1 FROM ${tbl} LIMIT 1`),
        ).rejects.toMatchObject({ code: "42501" });
      }
    }

    // M1-10 upsertMarketQuote compatibility check
    await upsertMarketQuote(workerPool, {
      instrument: "EUR/PLN",
      currency: "PLN",
      value: { n: 425n, d: 100n },
      at: "2026-01-05T12:00:00.000Z",
      source: "nbp:a",
      basis: "fixing",
      effectiveDay: "2026-01-05",
      tableNumber: "002/A/NBP/2026",
    });
  });

  it("executes BYOK PG lease acquisition, verification, and persistence atomically in one runInByokScope transaction across runScoped and db+writerDb+pool", async () => {
    clearInFlightQuoteState();

    const ownerEmail = `byok-owner-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const viewerEmail = `byok-viewer-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const ownerId = crypto.randomUUID();
    const viewerId = crypto.randomUUID();

    await authPool.query(
      `INSERT INTO auth."user" (id, name, email, "emailVerified")
       VALUES ($1::uuid, 'BYOK Owner', $2::text, true),
              ($3::uuid, 'BYOK Viewer', $4::text, true)`,
      [ownerId, ownerEmail, viewerId, viewerEmail],
    );

    const household = await createHouseholdWorkspace(
      ownerId,
      {
        name: "BYOK Lease Household",
        baseCurrency: "EUR",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const ownerCtx: Ctx = household.ctx;
    const inv = await invite(ownerCtx, viewerEmail, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accepted = await acceptInvite(viewerId, inv, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    const viewerCtx: Ctx = {
      workspace_id: accepted.workspaceId,
      user_id: viewerId,
      role: accepted.role,
    };
    const sharedScope = await loadScope(adminPool, ownerCtx.workspace_id, "shared");

    const spyPool = (target: TestPgPool, log: string[]): ByokPoolLike => ({
      async connect() {
        const c = await target.connect();
        const origQuery = c.query.bind(c);
        return {
          query: async (text: string, values?: unknown[]) => {
            log.push(text);
            return await origQuery(text, values);
          },
          release: (err?: Error | boolean) => c.release(err),
        };
      },
    });

    type ScopedTxLog = {
      readonly xid: string;
      readonly queries: string[];
      committed: boolean;
    };

    const createTrackedRunScoped = (
      ctx: Ctx,
      onBeforeByokInsert?: (leaseKey: string | null) => Promise<void>,
    ) => {
      const txLogs: ScopedTxLog[] = [];
      let lastAcquiredLeaseKey: string | null = null;
      const runScoped = async <T>(
        fn: Parameters<typeof withScope<T>>[1],
      ): Promise<T> => {
        return await withScope(
          ctx,
          async (tx) => {
            const xidRes = await tx.client.query<{ xid: string }>(
              "SELECT pg_current_xact_id()::text AS xid",
            );
            const entry: ScopedTxLog = {
              xid: xidRes.rows[0]!.xid,
              queries: [],
              committed: false,
            };
            txLogs.push(entry);
            const origQuery = tx.client.query.bind(tx.client);
            const wrappedClient = new Proxy(tx.client, {
              get(target, prop) {
                if (prop === "query") {
                  return (async (text: string, values?: unknown[]) => {
                    entry.queries.push(text);
                    if (
                      text.includes("INSERT INTO public.market_leases") &&
                      typeof values?.[0] === "string"
                    ) {
                      lastAcquiredLeaseKey = values[0];
                    }
                    if (
                      onBeforeByokInsert &&
                      text.includes("INSERT INTO public.byok_market_quotes")
                    ) {
                      await onBeforeByokInsert(lastAcquiredLeaseKey);
                    }
                    return await origQuery(text as never, values as never);
                  }) as typeof tx.client.query;
                }
                const val = Reflect.get(target, prop, target);
                return typeof val === "function" ? val.bind(target) : val;
              },
            });
            const wrappedTx = new Proxy(tx, {
              get(target, prop) {
                if (prop === "client") return wrappedClient;
                const val = Reflect.get(target, prop, target);
                return typeof val === "function" ? val.bind(target) : val;
              },
            });
            const res = await fn(wrappedTx);
            entry.committed = true;
            return res;
          },
          { pool: appPool },
        );
      };
      return { runScoped, txLogs };
    };

    // 1. Both db + writerDb passed alongside byok: { scope, ctx, pool: appPool }
    //    -> ZERO queries may hit db or writerDb directly (EOD & Spot), everything goes atomically via runInByokScope!
    const directDbLog: string[] = [];
    const directWriterLog: string[] = [];
    const spyDb = spyPool(appPool, directDbLog);
    const spyWriter = spyPool(workerPool, directWriterLog);
    const fpCombined = crypto.createHash("sha256").update("byok-combined-pools").digest("hex");

    const providerCombined: PriceProvider = {
      async spot(instrument, currency) {
        return {
          instrument,
          currency,
          value: { n: 4550n, d: 100n },
          at: "2026-01-10T10:00:00.000Z",
          source: "twelvedata",
          basis: "raw",
        };
      },
      async history(instrument, currency, from, to) {
        return enumerateDays(from, to).map((day) => ({
          instrument,
          currency,
          value: { n: 4500n, d: 100n },
          at: `${day}T16:30:00.000Z`,
          source: "twelvedata",
          basis: "raw",
        }));
      },
    };

    const eodCombined = await quotes(providerCombined, "BYOK_COMBO", "EUR", "2026-01-05", "2026-01-06", {
      db: spyDb,
      writerDb: spyWriter,
      source: "twelvedata",
      mic: "XETR",
      basis: "raw",
      now: () => "2026-01-10T10:05:00.000Z",
      byok: {
        scope: sharedScope,
        ctx: ownerCtx,
        pool: appPool,
        keyFingerprint: fpCombined,
      },
    });
    expect(eodCombined).toHaveLength(2);
    const spotCombined = await spotQuote(providerCombined, "BYOK_COMBO_SPOT", "EUR", {
      db: spyDb,
      writerDb: spyWriter,
      source: "twelvedata",
      mic: "XETR",
      basis: "raw",
      now: () => "2026-01-10T10:05:00.000Z",
      byok: {
        scope: sharedScope,
        ctx: ownerCtx,
        pool: appPool,
        keyFingerprint: fpCombined,
      },
    });
    expect(spotCombined.quote?.value).toEqual({ n: 91n, d: 2n });
    expect(directDbLog).toEqual([]);
    expect(directWriterLog).toEqual([]);

    // 2. ONLY byok: { scope, runScoped } (without db, writerDb, or byok.pool):
    //    - PG market_leases MUST be active across concurrent coalesceInProcess: false callers (1 fetch!)
    //    - verifyAndConsumeLeaseInTx + byok_market_quotes write MUST run in ONE atomic tx (lease remains active externally until commit!)
    clearInFlightQuoteState();
    const fpRunScoped = crypto.createHash("sha256").update("byok-runscoped-only").digest("hex");
    let runScopedFetches = 0;
    let leaseActiveInsideCommitTx: boolean | null = null;
    let leaseCount = 0;

    const trackedOwner = createTrackedRunScoped(ownerCtx, async (leaseKey) => {
      expect(leaseKey).toMatch(/^byok:/);
      const leaseCheck = await adminPool.query<{ active: boolean }>(
        `SELECT lease_until > '2026-01-10T10:10:00.000Z'::timestamptz AS active
         FROM public.market_leases
         WHERE lease_key = $1::text`,
        [leaseKey],
      );
      leaseActiveInsideCommitTx = leaseCheck.rows[0]?.active ?? null;
    });

    const slowByokProvider: PriceProvider = {
      async spot(instrument, currency) {
        return {
          instrument,
          currency,
          value: { n: 5100n, d: 100n },
          at: "2026-01-10T10:10:00.000Z",
          source: "twelvedata",
          basis: "raw",
        };
      },
      async history(instrument, currency, from, to) {
        runScopedFetches += 1;
        await new Promise((r) => setTimeout(r, 40));
        return enumerateDays(from, to).map((day) => ({
          instrument,
          currency,
          value: { n: 5000n, d: 100n },
          at: `${day}T16:30:00.000Z`,
          source: "twelvedata",
          basis: "raw",
        }));
      },
    };

    const [rsA, rsB] = await Promise.all([
      quotes(slowByokProvider, "BYOK_RS_ONLY", "EUR", "2026-01-05", "2026-01-06", {
        source: "twelvedata",
        mic: "XETR",
        basis: "raw",
        coalesceInProcess: false,
        pollIntervalMs: 10,
        leaseTtlMs: 2000,
        now: () => "2026-01-10T10:10:00.000Z",
        byok: {
          scope: sharedScope,
          runScoped: trackedOwner.runScoped,
          keyFingerprint: fpRunScoped,
        },
      }),
      quotes(slowByokProvider, "BYOK_RS_ONLY", "EUR", "2026-01-05", "2026-01-06", {
        source: "twelvedata",
        mic: "XETR",
        basis: "raw",
        coalesceInProcess: false,
        pollIntervalMs: 10,
        leaseTtlMs: 2000,
        now: () => "2026-01-10T10:10:00.000Z",
        byok: {
          scope: sharedScope,
          runScoped: trackedOwner.runScoped,
          keyFingerprint: fpRunScoped,
        },
      }),
    ]);

    expect(runScopedFetches).toBe(1);
    expect(rsA).toHaveLength(2);
    expect(rsB).toHaveLength(2);
    expect(leaseActiveInsideCommitTx).toBe(true);

    const atomicCommitTxs = trackedOwner.txLogs.filter(
      (entry) =>
        entry.committed &&
        entry.queries.some((q) => q.includes("UPDATE public.market_leases")) &&
        entry.queries.some((q) => q.includes("INSERT INTO public.byok_market_quotes")),
    );
    expect(atomicCommitTxs).toHaveLength(1);
    const acquireTxs = trackedOwner.txLogs.filter((entry) =>
      entry.queries.some((q) => q.includes("INSERT INTO public.market_leases")),
    );
    leaseCount = acquireTxs.length;
    expect(leaseCount).toBeGreaterThanOrEqual(2);

    // 3. Viewer RLS denial on BYOK EOD & Spot rolls back verifyAndConsumeLeaseInTx atomically
    //    with ZERO split lease commits on writerDb, and never deadlocks subsequent owner!
    clearInFlightQuoteState();
    const fpViewer = crypto.createHash("sha256").update("byok-viewer-rls").digest("hex");
    const viewerDirectDbLog: string[] = [];
    const viewerDirectWriterLog: string[] = [];

    await expect(
      quotes(providerCombined, "BYOK_VIEWER_DENY", "EUR", "2026-01-05", "2026-01-05", {
        db: spyPool(appPool, viewerDirectDbLog),
        writerDb: spyPool(workerPool, viewerDirectWriterLog),
        source: "twelvedata",
        mic: "XETR",
        basis: "raw",
        now: () => "2026-01-10T10:15:00.000Z",
        byok: {
          scope: sharedScope,
          ctx: viewerCtx,
          pool: appPool,
          keyFingerprint: fpViewer,
        },
      }),
    ).rejects.toMatchObject({ code: "42501" });
    expect(viewerDirectDbLog).toEqual([]);
    expect(viewerDirectWriterLog).toEqual([]);

    const trackedViewer = createTrackedRunScoped(viewerCtx);
    await expect(
      spotQuote(providerCombined, "BYOK_VIEWER_DENY_SPOT", "EUR", {
        source: "twelvedata",
        mic: "XETR",
        basis: "raw",
        now: () => "2026-01-10T10:16:00.000Z",
        byok: {
          scope: sharedScope,
          runScoped: trackedViewer.runScoped,
          keyFingerprint: fpViewer,
        },
      }),
    ).rejects.toMatchObject({ code: "42501" });

    // Confirm the commit TX containing BOTH verifyAndConsumeLeaseInTx + INSERT INTO byok_market_quotes
    // rolled back atomically in the exact same transaction (committed === false)!
    const rolledBackAtomicTx = trackedViewer.txLogs.find(
      (entry) =>
        !entry.committed &&
        entry.queries.some((q) => q.includes("UPDATE public.market_leases")) &&
        entry.queries.some((q) => q.includes("INSERT INTO public.byok_market_quotes")),
    );
    expect(rolledBackAtomicTx).toBeDefined();

    const byokRowsAfterDeny = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.byok_market_quotes
       WHERE workspace_id = $1::uuid
         AND byok_key_fingerprint = $2::text`,
      [ownerCtx.workspace_id, fpViewer],
    );
    expect(Number(byokRowsAfterDeny.rows[0]!.cnt)).toBe(0);

    // Owner immediately fetches & commits cleanly (viewer failure did NOT wedge lease),
    // and then viewer can SELECT the cached BYOK quotes with 0 provider fetches!
    const ownerFollowup = await quotes(
      providerCombined,
      "BYOK_VIEWER_DENY",
      "EUR",
      "2026-01-05",
      "2026-01-05",
      {
        source: "twelvedata",
        mic: "XETR",
        basis: "raw",
        leaseTtlMs: 30_000,
        now: () => "2026-01-10T10:17:00.000Z",
        byok: {
          scope: sharedScope,
          ctx: ownerCtx,
          pool: appPool,
          keyFingerprint: fpViewer,
        },
      },
    );
    expect(ownerFollowup).toHaveLength(1);

    let viewerCacheMissFetches = 0;
    const countingProvider: PriceProvider = {
      async spot(i, c) {
        viewerCacheMissFetches += 1;
        return providerCombined.spot(i, c);
      },
      async history(i, c, f, t) {
        viewerCacheMissFetches += 1;
        return providerCombined.history(i, c, f, t);
      },
    };
    clearInFlightQuoteState();
    const viewerRead = await quotes(
      countingProvider,
      "BYOK_VIEWER_DENY",
      "EUR",
      "2026-01-05",
      "2026-01-05",
      {
        source: "twelvedata",
        mic: "XETR",
        basis: "raw",
        now: () => "2026-01-10T10:18:00.000Z",
        byok: {
          scope: sharedScope,
          ctx: viewerCtx,
          pool: appPool,
          keyFingerprint: fpViewer,
        },
      },
    );
    expect(viewerRead).toHaveLength(1);
    expect(viewerCacheMissFetches).toBe(0);
  }, 60_000);

  it("rejects provider quotes whose source or basis mismatches explicit options.source / options.basis without polluting cache or leaving stale leases", async () => {
    clearInFlightQuoteState();

    const wrongSourceProvider: PriceProvider = {
      async spot(instrument, currency) {
        return {
          instrument,
          currency,
          value: { n: 100n, d: 1n },
          at: "2026-01-10T10:00:00.000Z",
          source: "yahoo",
          basis: "raw",
        };
      },
      async history(instrument, currency, from, to) {
        return enumerateDays(from, to).map((day) => ({
          instrument,
          currency,
          value: { n: 100n, d: 1n },
          at: `${day}T16:30:00.000Z`,
          source: "yahoo",
          basis: "raw",
        }));
      },
    };

    const wrongBasisProvider: PriceProvider = {
      async spot(instrument, currency) {
        return {
          instrument,
          currency,
          value: { n: 100n, d: 1n },
          at: "2026-01-10T10:00:00.000Z",
          source: "twelvedata",
          basis: "raw",
        };
      },
      async history(instrument, currency, from, to) {
        return enumerateDays(from, to).map((day) => ({
          instrument,
          currency,
          value: { n: 100n, d: 1n },
          at: `${day}T16:30:00.000Z`,
          source: "twelvedata",
          basis: "raw",
        }));
      },
    };

    await expect(
      quotes(wrongSourceProvider, "MISMATCH_SRC", "EUR", "2026-01-05", "2026-01-06", {
        db: appPool,
        writerDb: workerPool,
        source: "twelvedata",
        mic: "XETR",
        basis: "raw",
        leaseTtlMs: 30_000,
        now: () => "2026-01-10T10:00:00.000Z",
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ValidationError && err.code === "SOURCE_MISMATCH",
    );

    await expect(
      quotes(wrongBasisProvider, "MISMATCH_BASIS", "EUR", "2026-01-05", "2026-01-06", {
        db: appPool,
        writerDb: workerPool,
        source: "twelvedata",
        mic: "XETR",
        basis: "adjusted",
        leaseTtlMs: 30_000,
        now: () => "2026-01-10T10:00:00.000Z",
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ValidationError && err.code === "BASIS_MISMATCH",
    );

    await expect(
      spotQuote(wrongSourceProvider, "MISMATCH_SPOT_SRC", "EUR", {
        db: appPool,
        writerDb: workerPool,
        source: "twelvedata",
        mic: "XETR",
        basis: "raw",
        now: () => "2026-01-10T10:00:00.000Z",
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ValidationError && err.code === "SOURCE_MISMATCH",
    );

    await expect(
      spotQuote(wrongBasisProvider, "MISMATCH_SPOT_BASIS", "EUR", {
        db: appPool,
        writerDb: workerPool,
        source: "twelvedata",
        mic: "XETR",
        basis: "adjusted",
        now: () => "2026-01-10T10:00:00.000Z",
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ValidationError && err.code === "BASIS_MISMATCH",
    );

    // Zero corrupted quotes or resolved gap rows persisted
    const pollutedQuotes = await appPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.market_quotes
       WHERE instrument IN ('MISMATCH_SRC', 'MISMATCH_BASIS', 'MISMATCH_SPOT_SRC', 'MISMATCH_SPOT_BASIS')`,
    );
    expect(Number(pollutedQuotes.rows[0]!.cnt)).toBe(0);

    const pollutedGaps = await appPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.market_gaps
       WHERE instrument IN ('MISMATCH_SRC', 'MISMATCH_BASIS', 'MISMATCH_SPOT_SRC', 'MISMATCH_SPOT_BASIS')`,
    );
    expect(Number(pollutedGaps.rows[0]!.cnt)).toBe(0);

    // Lease was released on ValidationError -> matching provider succeeds immediately without waiting 30s
    const validProvider: PriceProvider = {
      async spot(instrument, currency) {
        return {
          instrument,
          currency,
          value: { n: 222n, d: 1n },
          at: "2026-01-10T10:00:00.000Z",
          source: "twelvedata",
          basis: "adjusted",
        };
      },
      async history(instrument, currency, from, to) {
        return enumerateDays(from, to).map((day) => ({
          instrument,
          currency,
          value: { n: 111n, d: 1n },
          at: `${day}T16:30:00.000Z`,
          source: "twelvedata",
          basis: "adjusted",
        }));
      },
    };
    const recovered = await quotes(
      validProvider,
      "MISMATCH_BASIS",
      "EUR",
      "2026-01-05",
      "2026-01-06",
      {
        db: appPool,
        writerDb: workerPool,
        source: "twelvedata",
        mic: "XETR",
        basis: "adjusted",
        leaseTtlMs: 30_000,
        now: () => "2026-01-10T10:00:00.000Z",
      },
    );
    expect(recovered).toHaveLength(2);
    expect(recovered[0]!.basis).toBe("adjusted");
  }, 60_000);
});
