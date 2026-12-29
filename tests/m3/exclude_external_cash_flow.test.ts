import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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
import type { NetWorthPerformanceResponseDto } from "../../packages/contracts/src/http.js";
import { buildOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import {
  type Ctx,
  type Day,
  type Id,
  type Scope,
} from "../../packages/core/src/index.js";
import {
  buildTwrPeriodsFromWealthDays,
  buildXirrCashFlows,
  evaluateTwr,
  evaluateXirr,
  ratioToBps,
  twr,
  xirr,
} from "../../packages/core/src/wealth/performance.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import returnsFixture from "../fixtures/returns.json";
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

describe("M3-16 · exclude_external_cash_flow (pure fixed-point TWR & 10^24 XIRR)", () => {
  it("computes exact TWR 2100n bps for 100->110, deposit 90, 200->220 and exact XIRR 1000n bps for -10000 / +11000 over 365 days", () => {
    const twrRatio = twr([
      { start: 100n, end: 110n },
      { start: 200n, end: 220n },
    ]);
    expect(twrRatio).toEqual({ n: 21n, d: 100n });
    const twrBps = ratioToBps(twrRatio!);
    expect(twrBps).toBe(2100n);

    const xirrRatio = xirr([
      { day: "2025-01-01", minor: -10000n },
      { day: "2026-01-01", minor: 11000n },
    ]);
    expect(xirrRatio).not.toBeNull();
    const xirrBps = ratioToBps(xirrRatio!);
    expect(xirrBps).toBe(1000n);
  });

  it("matches all independently verified TWR and XIRR cases in tests/fixtures/returns.json", () => {
    for (const tc of returnsFixture.twrCases) {
      if ("periods" in tc && tc.periods) {
        const res = evaluateTwr(
          tc.periods.map((p) => ({
            start: BigInt(p.start),
            end: p.end !== null ? BigInt(p.end) : null,
          })),
        );
        if (tc.expectedBps === null) {
          expect(res.ratio, tc.id).toBeNull();
          expect(res.bps, tc.id).toBeNull();
          expect(res.warning, tc.id).toBe(tc.expectedWarning);
        } else {
          expect(res.warning, tc.id).toBeNull();
          expect(res.bps, tc.id).toBe(BigInt(tc.expectedBps));
          expect(res.ratio, tc.id).toEqual({
            n: BigInt(tc.expectedRatio!.n),
            d: BigInt(tc.expectedRatio!.d),
          });
        }
      } else if ("wealthDays" in tc && tc.wealthDays) {
        const built = buildTwrPeriodsFromWealthDays({
          days: tc.wealthDays.map((d) => ({
            day: d.day as Day,
            totalMinor: BigInt(d.totalMinor),
            isComplete: d.isComplete,
          })),
          cashFlows: tc.externalFlows.map((f) => ({
            day: f.day as Day,
            minor: BigInt(f.minor),
            isTransfer: f.isTransfer,
          })),
        });
        expect(built.warning, tc.id).toBeNull();
        const res = evaluateTwr(built.periods);
        expect(res.bps, tc.id).toBe(BigInt(tc.expectedBps!));
        expect(res.ratio, tc.id).toEqual({
          n: BigInt(tc.expectedRatio!.n),
          d: BigInt(tc.expectedRatio!.d),
        });
      }
    }

    for (const xc of returnsFixture.xirrCases) {
      const flows = xc.flows.map((f) => ({
        day: f.day as Day,
        minor: BigInt(f.minor),
      }));
      const evalRes = evaluateXirr(flows);
      const rawRatio = xirr(flows);
      if (xc.expectedBps === null) {
        expect(rawRatio, xc.id).toBeNull();
        expect(evalRes.ratio, xc.id).toBeNull();
        expect(evalRes.bps, xc.id).toBeNull();
        expect(evalRes.warning, xc.id).toBe(xc.expectedWarning);
      } else {
        expect(evalRes.warning, xc.id).toBeNull();
        expect(rawRatio, xc.id).not.toBeNull();
        expect(evalRes.bps, xc.id).toBe(BigInt(xc.expectedBps));
        expect(ratioToBps(rawRatio!), xc.id).toBe(BigInt(xc.expectedBps));
      }
    }
  });

  it("handles TWR edge cases: empty periods, incomplete/missing boundaries, zero/negative starts, full final-day withdrawal, and internal transfer neutrality", () => {
    expect(twr([])).toBeNull();
    expect(evaluateTwr([])).toMatchObject({
      ratio: null,
      bps: null,
      warning: "EMPTY_PERIODS",
      periodsCount: 0,
    });

    expect(evaluateTwr([{ start: -50n, end: 100n }])).toMatchObject({
      ratio: null,
      warning: "NON_POSITIVE_START",
    });

    // Full withdrawal on final day: 100 -> 110, withdraw 110 -> ending V=0
    const fullWithdraw = buildTwrPeriodsFromWealthDays({
      days: [
        { day: "2025-01-01", totalMinor: 100n, isComplete: true },
        { day: "2025-01-02", totalMinor: 0n, isComplete: true },
      ],
      cashFlows: [{ day: "2025-01-02", minor: -110n, isTransfer: false }],
    });
    expect(fullWithdraw.warning).toBeNull();
    expect(fullWithdraw.periods).toEqual([{ start: 100n, end: 110n }]);
    expect(ratioToBps(twr(fullWithdraw.periods)!)).toBe(1000n);

    // Incomplete boundary day -> MISSING_BOUNDARY_VALUATION
    const missingBoundary = buildTwrPeriodsFromWealthDays({
      days: [
        { day: "2025-01-01", totalMinor: 100n, isComplete: true },
        { day: "2025-01-02", totalMinor: 120n, isComplete: false },
      ],
      cashFlows: [],
    });
    expect(missingBoundary.warning).toBe("MISSING_BOUNDARY_VALUATION");
    expect(evaluateTwr(missingBoundary.periods).warning).toBe(
      "EMPTY_PERIODS",
    );

    // Same-day offsetting flows (+500, -500) do not split or fail even if day has 0 flow
    const canceledDay = buildTwrPeriodsFromWealthDays({
      days: [
        { day: "2025-01-01", totalMinor: 1000n, isComplete: true },
        { day: "2025-01-02", totalMinor: 1050n, isComplete: true },
        { day: "2025-01-03", totalMinor: 1100n, isComplete: true },
      ],
      cashFlows: [
        { day: "2025-01-02", minor: 500n },
        { day: "2025-01-02", minor: -500n },
      ],
    });
    expect(canceledDay.periods).toEqual([{ start: 1000n, end: 1100n }]);
    expect(ratioToBps(twr(canceledDay.periods)!)).toBe(1000n);

    // buildXirrCashFlows excludes internal transfers and aligns portfolio vs investor cash flow signs
    const xirrBuilt = buildXirrCashFlows({
      days: [
        { day: "2025-01-01", totalMinor: 10000n, isComplete: true },
        { day: "2025-07-01", totalMinor: 19500n, isComplete: true },
        { day: "2026-01-01", totalMinor: 21500n, isComplete: true },
      ],
      cashFlows: [
        { day: "2025-07-01", minor: 9000n, isTransfer: false },
        { day: "2025-08-01", minor: 5000n, isTransfer: true },
      ],
    });
    expect(xirrBuilt.warning).toBeNull();
    expect(xirrBuilt.flows).toEqual([
      { day: "2025-01-01", minor: -10000n },
      { day: "2025-07-01", minor: -9000n },
      { day: "2026-01-01", minor: 21500n },
    ]);
    const xirrBuiltEval = evaluateXirr(xirrBuilt.flows);
    expect(xirrBuiltEval.warning).toBeNull();
    expect(xirrBuiltEval.bps).toBeGreaterThan(1500n);
  });

  it("enforces pure BigInt 10^24 solver hygiene with zero floating-point Math.pow/Number math in performance.ts", () => {
    const rootDir = path.resolve(import.meta.dirname, "../..");
    const perfTs = fs.readFileSync(
      path.join(rootDir, "packages/core/src/wealth/performance.ts"),
      "utf8",
    );
    expect(perfTs).toContain("10n ** 24n");
    expect(perfTs).not.toMatch(/\bMath\.(pow|exp|log|sqrt|abs|round)\b/);
    expect(perfTs).not.toMatch(/\bNumber\s*\(/);
  });

  it("verifies NetWorth.tsx UI hygiene, performance testids, and EN/PL i18n parity", () => {
    const rootDir = path.resolve(import.meta.dirname, "../..");
    const nwTsx = fs.readFileSync(
      path.join(rootDir, "apps/web/src/features/NetWorth.tsx"),
      "utf8",
    );
    const enJson = loadWebLocaleBundle("en") as {
      netWorth: Record<string, unknown>;
    };
    const plJson = loadWebLocaleBundle("pl") as {
      netWorth: Record<string, unknown>;
    };

    expect(nwTsx).toContain("/api/v1/net-worth/performance");
    expect(nwTsx).toContain("net-worth-kpi-twr");
    expect(nwTsx).toContain("net-worth-kpi-xirr");
    expect(nwTsx).not.toMatch(/\bstyle=/);
    expect(nwTsx).not.toMatch(
      /text-muted-foreground|destructive|text-primary|text-foreground/,
    );
    expect(nwTsx).not.toMatch(/\b(localStorage|sessionStorage|indexedDB)\b/);
    expect(collectLeafKeys(enJson.netWorth)).toEqual(
      collectLeafKeys(plJson.netWorth),
    );
  });
});

describe("M3-16 · Net Worth Performance HTTP API, RLS isolation & internal transfer neutrality", () => {
  const origin = "http://localhost:3000";
  let db: TestDatabase;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;

  interface UserSession {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let owner: UserSession;
  let member: UserSession;
  let wsId: Id;
  let ownerCtx: Ctx;

  async function signUpSession(name: string): Promise<UserSession> {
    const email = `m316-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `M316Pass!-${crypto.randomBytes(6).toString("hex")}`;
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

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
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

    owner = await signUpSession("Perf Owner");
    member = await signUpSession("Perf Member");

    const hh = await createHouseholdWorkspace(
      owner.userId,
      {
        name: "Performance Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsId = hh.workspace.id;
    ownerCtx = hh.ctx;

    const inv = await invite(hh.ctx, member.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(member.userId, inv, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("gates /net-worth/performance behind investments_net_worth, enforces OpenAPI parity, isolates RLS views, excludes internal transfers, and flags incomplete boundaries", async () => {
    // 1. Module disabled -> 403 MODULE_DISABLED
    const disabledRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(disabledRes.statusCode).toBe(403);
    expect((disabledRes.json() as { code: string }).code).toBe("MODULE_DISABLED");

    // Enable module
    const enableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-workspace-id": wsId,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `perf-mod-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: ["investments_net_worth", "household"] },
    });
    expect(enableRes.statusCode).toBe(200);

    // 2. OpenAPI parity check
    const oapiRes = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(oapiRes.statusCode).toBe(200);
    const liveDoc = oapiRes.json() as { paths: Record<string, unknown> };
    const staticDoc = buildOpenApiDocument();
    expect(Object.keys(liveDoc.paths).sort()).toEqual(
      Object.keys(staticDoc.paths).sort(),
    );
    expect(liveDoc.paths["/api/v1/net-worth/performance"]).toBeDefined();

    // 3. Create shared Checking (opening 100_00 on 2025-01-01) and shared Savings (opening 0 on 2025-01-01)
    //    plus broker portfolio for 10% gain -> deposit 90_00 -> 10% gain => 2100 bps TWR!
    const chkRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-workspace-id": wsId,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `perf-chk-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "10000",
        openingBalanceOn: "2025-01-01",
      },
    });
    expect(chkRes.statusCode).toBe(201);
    const chkId = (chkRes.json() as { account: { id: string } }).account.id;

    const savRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-workspace-id": wsId,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `perf-sav-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Savings",
        kind: "savings",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "0",
        openingBalanceOn: "2025-01-01",
      },
    });
    expect(savRes.statusCode).toBe(201);
    const savId = (savRes.json() as { account: { id: string } }).account.id;

    // Broker portfolio linked to Checking, buy 10 shares @ 10.00 PLN on 2025-01-01 (total net worth stays 100.00 = 10000n!)
    const pfRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-workspace-id": wsId,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `perf-pf-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Broker",
        taxWrapper: "taxable",
        assetClass: "equity",
        currency: "PLN",
        visibility: "shared",
        settlementAccountId: chkId,
      },
    });
    expect(pfRes.statusCode).toBe(201);
    const pfId = (pfRes.json() as { portfolio: { id: string } }).portfolio.id;

    const buy1 = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-workspace-id": wsId,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `perf-b1-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        portfolioId: pfId,
        instrument: {
          symbol: "PERF",
          mic: "XWAR",
          name: "Perf Test Corp",
          kind: "equity",
          currency: "PLN",
          scale: 0,
        },
        kind: "buy",
        occurredAt: "2025-01-01T10:00:00.000Z",
        taxDay: "2025-01-01",
        quantity: { atoms: "10", scale: 0 },
        gross: { minor: "10000", currency: "PLN" },
        settlementAccountId: chkId,
        postCashMovement: true,
      },
    });
    expect(buy1.statusCode).toBe(201);

    // Day 2025-06-02 (Mon): quote goes to 11.00 PLN (+10% -> 11000n), external deposit +9000n into Checking,
    // buy 9 more shares @ 10.00 PLN? Actually deposit stays in Checking (+9000n), or buy 9 shares @ 10.00 PLN?
    // Keeping +9000n in Checking + 10 shares @ 11.00 = 20000n!
    // Then on 2025-06-03 (Tue): quote goes to 13.00 PLN? Wait: 10 shares * 13 + 9000 = 22000n (+10% on 20000n)!
    await workerPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, effective_day, quoted_at,
         basis, interval, value_n, value_d, revision, is_current
       )
       VALUES
         ('twelve_data', 'public', 'equity:XWAR:PERF', 'XWAR', 'PLN', '2025-01-01', '2025-01-01T17:00:00.000Z', 'raw', '1day', 10, 1, 1, true),
         ('twelve_data', 'public', 'equity:XWAR:PERF', 'XWAR', 'PLN', '2025-01-02', '2025-01-02T17:00:00.000Z', 'raw', '1day', 11, 1, 1, true),
         ('twelve_data', 'public', 'equity:XWAR:PERF', 'XWAR', 'PLN', '2025-01-03', '2025-01-03T17:00:00.000Z', 'raw', '1day', 13, 1, 1, true)
       ON CONFLICT DO NOTHING`,
    );

    // External deposit +9000n on 2025-01-02 (Checking)
    const depRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-workspace-id": wsId,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `perf-dep-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: chkId,
        bookedOn: "2025-01-02",
        amountMinor: "9000",
        payee: "Salary",
        title: "External contribution",
      },
    });
    expect(depRes.statusCode).toBe(201);

    // Internal transfer on 2025-01-02 between Checking (-5000) and Savings (+5000), paired via /transfers/pair!
    const tOutRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-workspace-id": wsId,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `perf-tout-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: chkId,
        bookedOn: "2025-01-02",
        amountMinor: "-5000",
        payee: "Own Savings",
        title: "Internal transfer out",
      },
    });
    expect(tOutRes.statusCode).toBe(201);
    const tOutId = (tOutRes.json() as { transaction: { id: string } }).transaction.id;

    const tInRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-workspace-id": wsId,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `perf-tin-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: savId,
        bookedOn: "2025-01-02",
        amountMinor: "5000",
        payee: "Own Checking",
        title: "Internal transfer in",
      },
    });
    expect(tInRes.statusCode).toBe(201);
    const tInId = (tInRes.json() as { transaction: { id: string } }).transaction.id;

    const pairRes = await app.inject({
      method: "POST",
      url: "/api/v1/transfers/pair",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-workspace-id": wsId,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `perf-pair-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        leftTransactionId: tOutId,
        rightTransactionId: tInId,
      },
    });
    expect(pairRes.statusCode).toBe(201);

    // Member private account with huge negative/positive cash flows (MUST be invisible to owner!)
    const memAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: member.cookie,
        "x-workspace-id": wsId,
        "x-csrf-token": member.csrfToken,
        "idempotency-key": `perf-mem-acc-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Member Secret",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "500000",
        openingBalanceOn: "2025-01-01",
      },
    });
    expect(memAccRes.statusCode).toBe(201);

    // Backfill & publish shared scope for [2025-01-01 .. 2025-01-03]
    const sharedScope = await withScope(
      ownerCtx,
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
    const runId = await backfill(ownerCtx, sharedScope, "2025-01-01", "2025-01-03", {
      pool: appPool,
      workerPool,
    });
    await publish(runId, { ctx: ownerCtx, pool: appPool });

    // Query GET /api/v1/net-worth/performance
    const perfRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?view=all&from=2025-01-01&to=2025-01-03",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(perfRes.statusCode).toBe(200);
    const perfBody = perfRes.json() as NetWorthPerformanceResponseDto;

    // 10000 -> 11000, +9000, 20000 -> 22000, internal transfer -5000/+5000 ignored => exact 2100 bps TWR!
    expect(perfBody.twr.bps).toBe("2100");
    expect(perfBody.twr.ratio).toEqual({ n: "21", d: "100" });
    expect(perfBody.twr.warning).toBeNull();
    expect(perfBody.twr.periodsCount).toBe(2);
    expect(perfBody.excludedTransfersCount).toBeGreaterThanOrEqual(2);
    expect(perfBody.externalFlowsCount).toBe(1);

    // Owner view=mine has no private wealth -> EMPTY_PERIODS
    const minePerfRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?view=mine",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(minePerfRes.statusCode).toBe(200);
    const minePerf = minePerfRes.json() as NetWorthPerformanceResponseDto;
    expect(minePerf.twr.bps).toBeNull();
    expect(minePerf.twr.warning).toBe("EMPTY_PERIODS");

    // Missing boundary date (asking up to 2025-01-04 when published ends 2025-01-03) -> null + MISSING_BOUNDARY_VALUATION
    const gapRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?view=all&from=2025-01-01&to=2025-01-04",
      headers: { cookie: owner.cookie, "x-workspace-id": wsId },
    });
    expect(gapRes.statusCode).toBe(200);
    const gapBody = gapRes.json() as NetWorthPerformanceResponseDto;
    expect(gapBody.twr.bps).toBeNull();
    expect(gapBody.twr.warning).toBe("MISSING_BOUNDARY_VALUATION");
    expect(gapBody.xirr.bps).toBeNull();
    expect(gapBody.xirr.warning).toBe("MISSING_BOUNDARY_VALUATION");
  }, 60_000);

  it("computes exact 365-day XIRR (1000 bps) excluding category-transfer cash flows, flags MULTIPLE_SIGN_CHANGES, and rejects incomplete boundary valuations", async () => {
    const owner2 = await signUpSession("Perf Owner 2");
    const hh2 = await createHouseholdWorkspace(
      owner2.userId,
      {
        name: "XIRR 365d Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const ws2 = hh2.workspace.id;
    const ctx2 = hh2.ctx;

    const enableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: owner2.cookie,
        "x-workspace-id": ws2,
        "x-csrf-token": owner2.csrfToken,
        "idempotency-key": `perf2-mod-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: ["investments_net_worth", "household"] },
    });
    expect(enableRes.statusCode).toBe(200);

    // Property acquired 2025-01-01 for 10000, appraised 2026-01-01 at 11000 (365 days -> exact 1000 bps!)
    const propRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: {
        origin,
        cookie: owner2.cookie,
        "x-workspace-id": ws2,
        "x-csrf-token": owner2.csrfToken,
        "idempotency-key": `perf2-prop-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "365d Asset",
        currency: "PLN",
        acquiredOn: "2025-01-01",
        acquisitionCostMinor: "10000",
      },
    });
    expect(propRes.statusCode).toBe(201);
    const propId = (propRes.json() as { property: { id: string } }).property.id;

    const apprRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/properties/${propId}/appraisals`,
      headers: {
        origin,
        cookie: owner2.cookie,
        "x-workspace-id": ws2,
        "x-csrf-token": owner2.csrfToken,
        "idempotency-key": `perf2-appr-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        valuedOn: "2026-01-01",
        valueMinor: "11000",
        method: "appraisal",
      },
    });
    expect(apprRes.statusCode).toBe(201);

    // Add a transfer-categorized transaction mid-year (zero net across 2 accounts) to verify categories.kind='transfer' neutrality
    const acc1Res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner2.cookie,
        "x-workspace-id": ws2,
        "x-csrf-token": owner2.csrfToken,
        "idempotency-key": `perf2-acc1-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Cash A",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "0",
        openingBalanceOn: "2025-01-01",
      },
    });
    expect(acc1Res.statusCode).toBe(201);
    const acc1Id = (acc1Res.json() as { account: { id: string } }).account.id;

    const catRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: {
        origin,
        cookie: owner2.cookie,
        "x-workspace-id": ws2,
        "x-csrf-token": owner2.csrfToken,
        "idempotency-key": `perf2-cat-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Internal Move",
        kind: "transfer",
        visibility: "shared",
      },
    });
    expect(catRes.statusCode).toBe(201);
    const transferCatId = (catRes.json() as { category: { id: string } }).category.id;

    // Two offsetting transfer-categorized tx on different days so balance cancels by end while testing category exclusion
    const trTx1 = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: owner2.cookie,
        "x-workspace-id": ws2,
        "x-csrf-token": owner2.csrfToken,
        "idempotency-key": `perf2-tx1-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: acc1Id,
        bookedOn: "2025-06-01",
        amountMinor: "5000",
        categoryId: transferCatId,
        payee: "Transfer",
        title: "Transfer in",
      },
    });
    expect(trTx1.statusCode).toBe(201);

    const trTx2 = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: owner2.cookie,
        "x-workspace-id": ws2,
        "x-csrf-token": owner2.csrfToken,
        "idempotency-key": `perf2-tx2-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: acc1Id,
        bookedOn: "2025-06-02",
        amountMinor: "-5000",
        categoryId: transferCatId,
        payee: "Transfer",
        title: "Transfer out",
      },
    });
    expect(trTx2.statusCode).toBe(201);

    const sharedScope2 = await withScope(
      ctx2,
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
    const run2Id = await backfill(ctx2, sharedScope2, "2025-01-01", "2026-01-01", {
      pool: appPool,
      workerPool,
    });
    await publish(run2Id, { ctx: ctx2, pool: appPool });

    const perf2Res = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?view=all&from=2025-01-01&to=2026-01-01",
      headers: { cookie: owner2.cookie, "x-workspace-id": ws2 },
    });
    expect(perf2Res.statusCode).toBe(200);
    const perf2 = perf2Res.json() as NetWorthPerformanceResponseDto;
    expect(perf2.twr.bps).toBe("1000");
    expect(perf2.xirr.bps).toBe("1000");
    expect(perf2.xirr.warning).toBeNull();
    expect(perf2.excludedTransfersCount).toBe(2);

    // Now add external deposit +20000 on 2025-06-01 AND external withdrawal -25000 on 2025-09-01 to trigger MULTIPLE_SIGN_CHANGES in XIRR:
    // Investor flows: [-10000 (2025-01-01), -20000 (2025-06-01), +25000 (2025-09-01)] ... wait:
    // To flip sign twice (-, +, -): start -10000, withdraw 23000 -> +23000, then deposit 15000 -> -15000, end +... -> Wait:
    // Use start -10000 (2025-01-01), withdrawal -23000 (investor +23000 on 2025-06-01), deposit +15000 (investor -15000 on 2025-09-01), end +11000+... (investor +)
    // Signs: -, +, -, + => 3 sign changes!
    const acc2Res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner2.cookie,
        "x-workspace-id": ws2,
        "x-csrf-token": owner2.csrfToken,
        "idempotency-key": `perf2-acc2-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Cash B",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "50000",
        openingBalanceOn: "2025-01-01",
      },
    });
    expect(acc2Res.statusCode).toBe(201);
    const acc2Id = (acc2Res.json() as { account: { id: string } }).account.id;

    await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: owner2.cookie,
        "x-workspace-id": ws2,
        "x-csrf-token": owner2.csrfToken,
        "idempotency-key": `perf2-w-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: acc2Id,
        bookedOn: "2025-06-01",
        amountMinor: "-23000",
        payee: "Withdrawal",
        title: "Outflow",
      },
    });
    await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: owner2.cookie,
        "x-workspace-id": ws2,
        "x-csrf-token": owner2.csrfToken,
        "idempotency-key": `perf2-d-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: acc2Id,
        bookedOn: "2025-09-01",
        amountMinor: "15000",
        payee: "Deposit",
        title: "Inflow",
      },
    });

    const run2bId = await backfill(ctx2, sharedScope2, "2025-01-01", "2026-01-01", {
      pool: appPool,
      workerPool,
    });
    await publish(run2bId, { ctx: ctx2, pool: appPool });

    const multiSignRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?view=all&from=2025-01-01&to=2026-01-01",
      headers: { cookie: owner2.cookie, "x-workspace-id": ws2 },
    });
    expect(multiSignRes.statusCode).toBe(200);
    const multiSignBody = multiSignRes.json() as NetWorthPerformanceResponseDto;
    expect(multiSignBody.xirr.bps).toBeNull();
    expect(multiSignBody.xirr.warning).toBe("MULTIPLE_SIGN_CHANGES");
    expect(multiSignBody.xirr.signChanges).toBeGreaterThan(1);

    // Incomplete boundary test: buy an unquoted GPW equity on 2026-01-01 (Thu, open trading day) -> isComplete=false on 2026-01-01!
    const pf2Res = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: owner2.cookie,
        "x-workspace-id": ws2,
        "x-csrf-token": owner2.csrfToken,
        "idempotency-key": `perf2-pf-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Unquoted Broker",
        taxWrapper: "taxable",
        assetClass: "equity",
        currency: "PLN",
        visibility: "shared",
      },
    });
    expect(pf2Res.statusCode).toBe(201);
    const pf2Id = (pf2Res.json() as { portfolio: { id: string } }).portfolio.id;

    await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: {
        origin,
        cookie: owner2.cookie,
        "x-workspace-id": ws2,
        "x-csrf-token": owner2.csrfToken,
        "idempotency-key": `perf2-tr-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        portfolioId: pf2Id,
        instrument: {
          symbol: "NOQUOTE",
          mic: "XWAR",
          name: "Missing Quote Corp",
          kind: "equity",
          currency: "PLN",
          scale: 0,
        },
        kind: "buy",
        occurredAt: "2026-01-01T10:00:00.000Z",
        taxDay: "2026-01-01",
        quantity: { atoms: "1", scale: 0 },
        gross: { minor: "1000", currency: "PLN" },
      },
    });

    const run2cId = await backfill(ctx2, sharedScope2, "2025-01-01", "2026-01-01", {
      pool: appPool,
      workerPool,
    });
    await publish(run2cId, { ctx: ctx2, pool: appPool });

    const incompleteRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?view=all&from=2025-01-01&to=2026-01-01",
      headers: { cookie: owner2.cookie, "x-workspace-id": ws2 },
    });
    expect(incompleteRes.statusCode).toBe(200);
    const incompleteBody = incompleteRes.json() as NetWorthPerformanceResponseDto;
    expect(incompleteBody.twr.bps).toBeNull();
    expect(incompleteBody.twr.warning).toBe("MISSING_BOUNDARY_VALUATION");
    expect(incompleteBody.xirr.bps).toBeNull();
    expect(incompleteBody.xirr.warning).toBe("MISSING_BOUNDARY_VALUATION");
    expect(incompleteBody.incompleteDaysCount).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("fails closed with MISSING_BOUNDARY_VALUATION on view=all when contributing scopes cover asymmetric date ranges, and resolves once all scopes cover the full window", async () => {
    const owner3 = await signUpSession("Perf MultiScope Owner");
    const hh3 = await createHouseholdWorkspace(
      owner3.userId,
      {
        name: "MultiScope Performance Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const ws3 = hh3.workspace.id;
    const ctx3 = hh3.ctx;

    const enableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: owner3.cookie,
        "x-workspace-id": ws3,
        "x-csrf-token": owner3.csrfToken,
        "idempotency-key": `perf3-mod-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: ["investments_net_worth", "household"] },
    });
    expect(enableRes.statusCode).toBe(200);

    // Shared property: 10000 on 2025-01-01 -> appraised 11000 on 2026-01-01 (+10% / 1000 bps)
    const propRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: {
        origin,
        cookie: owner3.cookie,
        "x-workspace-id": ws3,
        "x-csrf-token": owner3.csrfToken,
        "idempotency-key": `perf3-prop-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Shared Asset",
        currency: "PLN",
        acquiredOn: "2025-01-01",
        acquisitionCostMinor: "10000",
      },
    });
    expect(propRes.statusCode).toBe(201);
    const prop3Id = (propRes.json() as { property: { id: string } }).property.id;

    const apprRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/properties/${prop3Id}/appraisals`,
      headers: {
        origin,
        cookie: owner3.cookie,
        "x-workspace-id": ws3,
        "x-csrf-token": owner3.csrfToken,
        "idempotency-key": `perf3-appr-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        valuedOn: "2026-01-01",
        valueMinor: "11000",
        method: "appraisal",
      },
    });
    expect(apprRes.statusCode).toBe(201);

    // Private cash account: 10000 opening on 2025-01-01
    const privAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner3.cookie,
        "x-workspace-id": ws3,
        "x-csrf-token": owner3.csrfToken,
        "idempotency-key": `perf3-priv-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        name: "Private Cash",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "10000",
        openingBalanceOn: "2025-01-01",
      },
    });
    expect(privAccRes.statusCode).toBe(201);

    const scopes = await withScope(
      ctx3,
      async (tx): Promise<{ readonly shared: Scope; readonly private: Scope }> => {
        const res = await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared" | "private";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()`,
        );
        const sharedRow = res.rows.find((r) => r.visibility === "shared")!;
        const privRow = res.rows.find((r) => r.visibility === "private")!;
        return {
          shared: {
            workspace_id: sharedRow.workspace_id,
            scope_id: sharedRow.id,
            owner_user_id: sharedRow.owner_user_id,
            visibility: "shared",
          },
          private: {
            workspace_id: privRow.workspace_id,
            scope_id: privRow.id,
            owner_user_id: privRow.owner_user_id,
            visibility: "private",
          },
        };
      },
      { pool: appPool },
    );

    // Publish shared over full [2025-01-01..2026-01-01], but private ONLY over [2025-06-01..2026-01-01]
    const sharedRunId = await backfill(ctx3, scopes.shared, "2025-01-01", "2026-01-01", {
      pool: appPool,
      workerPool,
    });
    await publish(sharedRunId, { ctx: ctx3, pool: appPool });

    const partialPrivRunId = await backfill(ctx3, scopes.private, "2025-06-01", "2026-01-01", {
      pool: appPool,
      workerPool,
    });
    await publish(partialPrivRunId, { ctx: ctx3, pool: appPool });

    // view=all MUST fail closed with MISSING_BOUNDARY_VALUATION (not emit a fake jump on 2025-06-01!)
    const partialRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?view=all",
      headers: { cookie: owner3.cookie, "x-workspace-id": ws3 },
    });
    expect(partialRes.statusCode).toBe(200);
    const partialBody = partialRes.json() as NetWorthPerformanceResponseDto;
    expect(partialBody.twr.ratio).toBeNull();
    expect(partialBody.twr.bps).toBeNull();
    expect(partialBody.twr.warning).toBe("MISSING_BOUNDARY_VALUATION");
    expect(partialBody.xirr.ratio).toBeNull();
    expect(partialBody.xirr.bps).toBeNull();
    expect(partialBody.xirr.warning).toBe("MISSING_BOUNDARY_VALUATION");

    // view=ours (only shared, which covers full window) succeeds cleanly with 1000 bps
    const oursRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?view=ours&from=2025-01-01&to=2026-01-01",
      headers: { cookie: owner3.cookie, "x-workspace-id": ws3 },
    });
    expect(oursRes.statusCode).toBe(200);
    const oursBody = oursRes.json() as NetWorthPerformanceResponseDto;
    expect(oursBody.twr.bps).toBe("1000");
    expect(oursBody.xirr.bps).toBe("1000");

    // Once private scope also covers full [2025-01-01..2026-01-01], view=all computes 20000 -> 21000 => 500 bps!
    const fullPrivRunId = await backfill(ctx3, scopes.private, "2025-01-01", "2026-01-01", {
      pool: appPool,
      workerPool,
    });
    await publish(fullPrivRunId, { ctx: ctx3, pool: appPool });

    const resolvedRes = await app.inject({
      method: "GET",
      url: "/api/v1/net-worth/performance?view=all&from=2025-01-01&to=2026-01-01",
      headers: { cookie: owner3.cookie, "x-workspace-id": ws3 },
    });
    expect(resolvedRes.statusCode).toBe(200);
    const resolvedBody = resolvedRes.json() as NetWorthPerformanceResponseDto;
    expect(resolvedBody.twr.warning).toBeNull();
    expect(resolvedBody.twr.bps).toBe("500");
    expect(resolvedBody.xirr.warning).toBeNull();
    expect(resolvedBody.xirr.bps).toBe("500");
  }, 60_000);
});
