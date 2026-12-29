import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXPORTABLE_TABLES, exportAll } from "../../apps/api/src/export.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  PortfolioPlanResponseSchema,
  RebalanceResponseSchema,
} from "../../packages/contracts/src/http.js";
import {
  type Allocation,
  type RebalanceInput,
  rebalance,
  RELEASED_MODULES,
  type Target,
  ValidationError,
} from "../../packages/core/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ORIGIN = "http://localhost:3496";

function extractSetCookies(
  headers: Record<string, string | string[] | number | undefined>,
): string[] {
  const raw = headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(setCookies: readonly string[]): void {
    for (const raw of setCookies) {
      const firstPart = raw.split(";")[0]?.trim();
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      const lower = raw.toLowerCase();
      if (
        value === "" ||
        lower.includes("max-age=0") ||
        lower.includes("expires=thu, 01 jan 1970")
      ) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

async function signUpUser(
  app: Awaited<ReturnType<typeof buildServer>>,
  adminPool: TestPgPool,
  email: string,
  name: string,
) {
  const jar = new CookieJar();
  const signup = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    payload: { email, password: "CorrectHorseBatteryStaple36!", name },
  });
  expect(signup.statusCode).toBe(200);
  jar.absorb(extractSetCookies(signup.headers));
  const userId = (signup.json() as { user: { id: string } }).user.id;
  await adminPool.query(
    'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
    [userId],
  );
  const csrfRes = await app.inject({
    method: "GET",
    url: "/api/security/csrf",
    headers: { origin: ORIGIN, cookie: jar.header() },
  });
  expect(csrfRes.statusCode).toBe(200);
  jar.absorb(extractSetCookies(csrfRes.headers));
  const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;
  const wsRes = await adminPool.query<{ id: string }>(
    "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
    [userId],
  );
  const workspaceId = wsRes.rows[0]!.id;
  return {
    jar,
    csrfToken,
    userId,
    workspaceId,
    ctx: { workspace_id: workspaceId, user_id: userId, role: "owner" as const },
  };
}

describe("M3v2-36 · Rebalance without sales (pure core)", () => {
  it("minimizes squared deviation by putting full 10,000 PLN into bonds and computes unconstrained extra = 666667n", () => {
    const targets: Target[] = [
      { id: "etf", current: 7000000n, bps: 6000n, lotCost: 1n, fee: 0n, feeBps: 0n },
      { id: "bonds", current: 2000000n, bps: 3000n, lotCost: 1n, fee: 0n, feeBps: 0n },
      { id: "gold", current: 1000000n, bps: 1000n, lotCost: 1n, fee: 0n, feeBps: 0n },
    ];
    const input: RebalanceInput = {
      targets,
      cash: 1000000n,
      objective: "squared",
    };
    const res: Allocation = rebalance(input);
    expect(res.buys).toEqual([0n, 1000000n, 0n]);
    expect(res.fees).toBe(0n);
    expect(res.unused).toBe(0n);
    expect(res.extra).toBe(666667n);
    expect(res.drift).toEqual([400000n, -300000n, -100000n]);
  });

  it("allocates proportionally to 13:1 underweights -> [0n, 928571n, 71429n]", () => {
    const targets: Target[] = [
      { id: "etf", current: 7000000n, bps: 6000n, lotCost: 1n, fee: 0n, feeBps: 0n },
      { id: "bonds", current: 2000000n, bps: 3000n, lotCost: 1n, fee: 0n, feeBps: 0n },
      { id: "gold", current: 1000000n, bps: 1000n, lotCost: 1n, fee: 0n, feeBps: 0n },
    ];
    const res = rebalance({
      targets,
      cash: 1000000n,
      objective: "proportional",
    });
    expect(res.buys).toEqual([0n, 928571n, 71429n]);
    expect(res.fees).toBe(0n);
    expect(res.unused).toBe(0n);
    expect(res.extra).toBe(666667n);
  });

  it("rejects target weights summing to 9999 bp with ValidationError (422)", () => {
    expect(() =>
      rebalance({
        targets: [
          { id: "a", current: 1000n, bps: 6000n, lotCost: 1n, fee: 0n, feeBps: 0n },
          { id: "b", current: 1000n, bps: 3999n, lotCost: 1n, fee: 0n, feeBps: 0n },
        ],
        cash: 1000n,
        objective: "squared",
      }),
    ).toThrow(ValidationError);
  });

  it("blocks lot purchase when fixed fee puts cost 1 grosz over budget", () => {
    const res = rebalance({
      targets: [
        { id: "a", current: 100000n, bps: 5000n, lotCost: 10000n, fee: 1n, feeBps: 0n },
        { id: "b", current: 0n, bps: 5000n, lotCost: 10000n, fee: 1n, feeBps: 0n },
      ],
      cash: 10000n,
      objective: "squared",
    });
    expect(res.buys).toEqual([0n, 0n]);
    expect(res.fees).toBe(0n);
    expect(res.unused).toBe(10000n);
  });

  it("breaks ties deterministically by ascending target id", () => {
    const res = rebalance({
      targets: [
        { id: "z-target", current: 0n, bps: 5000n, lotCost: 1000n, fee: 0n, feeBps: 0n },
        { id: "a-target", current: 0n, bps: 5000n, lotCost: 1000n, fee: 0n, feeBps: 0n },
      ],
      cash: 1000n,
      objective: "squared",
    });
    expect(res.buys).toEqual([0n, 1000n]);
    expect(res.unused).toBe(0n);
  });

  it("returns extra = null when a 0-bps target has positive current balance", () => {
    const res = rebalance({
      targets: [
        { id: "legacy", current: 5000n, bps: 0n, lotCost: 1n, fee: 0n, feeBps: 0n },
        { id: "core", current: 5000n, bps: 10000n, lotCost: 1n, fee: 0n, feeBps: 0n },
      ],
      cash: 1000n,
      objective: "squared",
    });
    expect(res.buys).toEqual([0n, 1000n]);
    expect(res.extra).toBeNull();
  });

  it("exposes portfolio_planning in RELEASED_MODULES", () => {
    expect(RELEASED_MODULES.has("portfolio_planning")).toBe(true);
  });

  it("finds exact optimal [2n, 2n] under percentage fees (audit I1 regression)", () => {
    const res = rebalance({
      targets: [
        { id: "a", current: 0n, bps: 5000n, lotCost: 1n, fee: 0n, feeBps: 5000n },
        { id: "b", current: 0n, bps: 5000n, lotCost: 1n, fee: 0n, feeBps: 0n },
      ],
      cash: 5n,
      objective: "squared",
    });
    expect(res.buys).toEqual([2n, 2n]);
    expect(res.fees).toBe(1n);
    expect(res.unused).toBe(0n);
    expect(res.approximate).toBe(false);
  });

  it("searches upward for discrete extra contribution = 3n on 50/50 [1n,0n] with lots [1n,2n] (audit I2 regression)", () => {
    const res = rebalance({
      targets: [
        { id: "a", current: 1n, bps: 5000n, lotCost: 1n, fee: 0n, feeBps: 0n },
        { id: "b", current: 0n, bps: 5000n, lotCost: 2n, fee: 0n, feeBps: 0n },
      ],
      cash: 0n,
      objective: "squared",
    });
    expect(res.extra).toBe(3n);
  });

  it("bounds discrete branch-and-bound lazily within 100,000 states without memory blowup (audit C2 regression)", () => {
    const res = rebalance({
      targets: [
        { id: "t1", current: 0n, bps: 2500n, lotCost: 3n, fee: 1n, feeBps: 0n },
        { id: "t2", current: 0n, bps: 2500n, lotCost: 5n, fee: 1n, feeBps: 0n },
        { id: "t3", current: 0n, bps: 2500n, lotCost: 7n, fee: 1n, feeBps: 0n },
        { id: "t4", current: 0n, bps: 2500n, lotCost: 11n, fee: 1n, feeBps: 0n },
      ],
      cash: 10_000_000n,
      objective: "squared",
    });
    expect(res.statesExplored).toBeLessThanOrEqual(100_000);
    expect(res.unused).toBeGreaterThanOrEqual(0n);
  });
});

describe("M3v2-36 · Portfolio plans API, RLS, opt-in gating & export/restore", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let appPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;

  let ownerAuth: Awaited<ReturnType<typeof signUpUser>>;
  let memberAuth: Awaited<ReturnType<typeof signUpUser>>;
  let wsId: string;
  let ownerHdrs: Record<string, string>;
  let memberHdrs: Record<string, string>;
  let ownerPortfolioId: string;
  let memberPortfolioId: string;
  let planId: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    adminPool = db.createPool();
    await migrate({ connectionString: db.connectionString });
    const authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    const auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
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
      verifyMigrations: false,
      rateLimit: false,
      authOptions: {
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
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

    // Sign up owner and member
    ownerAuth = await signUpUser(app, adminPool, "owner36@example.test", "Owner 36");
    memberAuth = await signUpUser(app, adminPool, "member36@example.test", "Member 36");

    // Create household workspace so owner + member share it
    const hhRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: ownerAuth.jar.header(),
        "x-csrf-token": ownerAuth.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        name: "Rebalance Household",
        kind: "household",
        country: "PL",
        baseCurrency: "PLN",
      },
    });
    expect(hhRes.statusCode, hhRes.body).toBe(201);
    wsId = (hhRes.json() as { workspace: { id: string } }).workspace.id;
    ownerHdrs = {
      origin: ORIGIN,
      cookie: ownerAuth.jar.header(),
      "x-csrf-token": ownerAuth.csrfToken,
      "x-workspace-id": wsId,
      "content-type": "application/json",
    };
    memberHdrs = {
      origin: ORIGIN,
      cookie: memberAuth.jar.header(),
      "x-csrf-token": memberAuth.csrfToken,
      "x-workspace-id": wsId,
      "content-type": "application/json",
    };

    // Enable investments_net_worth + household, keep portfolio_planning disabled initially
    const modRes1 = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-36-mods-1" },
      payload: { enabledModules: ["investments_net_worth", "household"] },
    });
    expect(modRes1.statusCode, modRes1.body).toBe(200);

    // Invite member and accept
    const invRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: ownerHdrs,
      payload: { email: "member36@example.test", role: "member" },
    });
    expect(invRes.statusCode, invRes.body).toBe(201);
    const invBody = invRes.json() as { token: string };

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin: ORIGIN,
        cookie: memberAuth.jar.header(),
        "x-csrf-token": memberAuth.csrfToken,
        "content-type": "application/json",
      },
      payload: { token: invBody.token },
    });
    expect(accRes.statusCode, accRes.body).toBe(200);

    // Create owner private portfolio
    const p1 = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-36-p1" },
      payload: {
        name: "Owner Main",
        currency: "PLN",
        visibility: "private",
        taxWrapper: "taxable",
        assetClass: "mixed",
      },
    });
    expect(p1.statusCode, p1.body).toBe(201);
    ownerPortfolioId = (p1.json() as { portfolio: { id: string } }).portfolio.id;

    // Create member private portfolio
    const p2 = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: { ...memberHdrs, "idempotency-key": "m3v2-36-p2" },
      payload: {
        name: "Member Private",
        currency: "PLN",
        visibility: "private",
        taxWrapper: "taxable",
        assetClass: "mixed",
      },
    });
    expect(p2.statusCode, p2.body).toBe(201);
    memberPortfolioId = (p2.json() as { portfolio: { id: string } }).portfolio.id;

    planId = crypto.randomUUID();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("blocks /portfolio-plans endpoints with 403 while portfolio_planning module is disabled (opt-in)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/portfolio-plans/rebalance",
      headers: ownerHdrs,
      payload: {
        cashMinor: "1000000",
        objective: "squared",
        targets: [
          { id: "etf", label: "ETF", currentMinor: "7000000", bps: 6000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
          { id: "bonds", label: "Bonds", currentMinor: "2000000", bps: 3000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
          { id: "gold", label: "Gold", currentMinor: "1000000", bps: 1000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
        ],
      },
    });
    expect(res.statusCode).toBe(403);
  });

  it("enables portfolio_planning, saves plan via PUT /portfolio-plans/:id, rejects 9999 bp with 422, and computes rebalance", async () => {
    const enableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-36-mods-2" },
      payload: {
        enabledModules: ["investments_net_worth", "household", "portfolio_planning"],
      },
    });
    expect(enableRes.statusCode).toBe(200);

    // Reject 9999 bp with 422
    const badPut = await app.inject({
      method: "PUT",
      url: `/api/v1/portfolio-plans/${planId}`,
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-36-plan-bad" },
      payload: {
        name: "Invalid Sum",
        currency: "PLN",
        visibility: "private",
        objective: "squared",
        axis: "asset_class",
        portfolioIds: [ownerPortfolioId],
        targets: [
          { targetKey: "etf", label: "ETF", targetBps: 6000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
          { targetKey: "bonds", label: "Bonds", targetBps: 3999, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
        ],
      },
    });
    expect(badPut.statusCode).toBe(422);

    // Reject linking member's private portfolio
    const foreignPut = await app.inject({
      method: "PUT",
      url: `/api/v1/portfolio-plans/${planId}`,
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-36-plan-foreign" },
      payload: {
        name: "Cross Scope",
        currency: "PLN",
        visibility: "private",
        objective: "squared",
        axis: "asset_class",
        portfolioIds: [ownerPortfolioId, memberPortfolioId],
        targets: [
          { targetKey: "etf", label: "ETF", targetBps: 6000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
          { targetKey: "bonds", label: "Bonds", targetBps: 4000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
        ],
      },
    });
    expect([403, 404, 422]).toContain(foreignPut.statusCode);

    // Valid PUT
    const putRes = await app.inject({
      method: "PUT",
      url: `/api/v1/portfolio-plans/${planId}`,
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-36-plan-ok" },
      payload: {
        name: "Core 60/30/10",
        currency: "PLN",
        visibility: "private",
        objective: "squared",
        axis: "asset_class",
        portfolioIds: [ownerPortfolioId],
        targets: [
          { targetKey: "etf", label: "ETF akcyjne", targetBps: 6000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
          { targetKey: "bonds", label: "Obligacje", targetBps: 3000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
          { targetKey: "gold", label: "Złoto", targetBps: 1000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
        ],
      },
    });
    expect(putRes.statusCode, putRes.body).toBe(200);
    const parsedPlan = PortfolioPlanResponseSchema.parse(putRes.json());
    expect(parsedPlan.plan.id).toBe(planId);
    expect(parsedPlan.plan.targets).toHaveLength(3);

    // Rebalance via POST /portfolio-plans/rebalance (squared & proportional)
    const rebSq = await app.inject({
      method: "POST",
      url: "/api/v1/portfolio-plans/rebalance",
      headers: ownerHdrs,
      payload: {
        planId,
        cashMinor: "1000000",
        objective: "squared",
        targets: [
          { id: "etf", label: "ETF akcyjne", currentMinor: "7000000", bps: 6000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
          { id: "bonds", label: "Obligacje", currentMinor: "2000000", bps: 3000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
          { id: "gold", label: "Złoto", currentMinor: "1000000", bps: 1000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
        ],
      },
    });
    expect(rebSq.statusCode, rebSq.body).toBe(200);
    const sqBody = RebalanceResponseSchema.parse(rebSq.json());
    expect(sqBody.allocation.buys).toEqual(["0", "1000000", "0"]);
    expect(sqBody.allocation.extraMinor).toBe("666667");
    expect(sqBody.noSalesOnly).toBe(true);

    const rebProp = await app.inject({
      method: "POST",
      url: "/api/v1/portfolio-plans/rebalance",
      headers: ownerHdrs,
      payload: {
        cashMinor: "1000000",
        objective: "proportional",
        targets: [
          { id: "etf", label: "ETF akcyjne", currentMinor: "7000000", bps: 6000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
          { id: "bonds", label: "Obligacje", currentMinor: "2000000", bps: 3000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
          { id: "gold", label: "Złoto", currentMinor: "1000000", bps: 1000, lotCostMinor: "1", feeMinor: "0", feeBps: 0 },
        ],
      },
    });
    expect(rebProp.statusCode, rebProp.body).toBe(200);
    const propBody = RebalanceResponseSchema.parse(rebProp.json());
    expect(propBody.allocation.buys).toEqual(["0", "928571", "71429"]);

    // Verify 0 trades were created (no orders placed)
    const tradesCount = await adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.trades`,
    );
    expect(tradesCount.rows[0]?.cnt).toBe("0");

    // Member cannot read owner's private plan
    const memberList = await app.inject({
      method: "GET",
      url: "/api/v1/portfolio-plans",
      headers: memberHdrs,
    });
    expect(memberList.statusCode, memberList.body).toBe(200);
    const memberPlans = (memberList.json() as { plans: Array<{ id: string }> }).plans;
    expect(memberPlans.find((p) => p.id === planId)).toBeUndefined();

    // Export / restore includes portfolio_plans, plan_portfolios, plan_targets
    const exportNames = EXPORTABLE_TABLES.map((t) => t.tableName);
    expect(exportNames).toContain("portfolio_plans");
    expect(exportNames).toContain("plan_portfolios");
    expect(exportNames).toContain("plan_targets");

    const hhCtx = {
      workspace_id: wsId,
      user_id: ownerAuth.userId,
      role: "owner" as const,
    };
    const zipChunks: Buffer[] = [];
    for await (const chunk of exportAll(hhCtx, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      view: "all",
    })) {
      zipChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const archiveZip = Buffer.concat(zipChunks);
    // Restore into a fresh empty workspace and verify portfolio_plans + plan_targets restored
    const freshWsRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: ownerAuth.jar.header(),
        "x-csrf-token": ownerAuth.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        name: "Restore Target WS",
        kind: "household",
        country: "PL",
        baseCurrency: "PLN",
      },
    });
    expect(freshWsRes.statusCode, freshWsRes.body).toBe(201);
    const freshWsId = (freshWsRes.json() as { workspace: { id: string } }).workspace.id;
    const freshCtx = {
      workspace_id: freshWsId,
      user_id: ownerAuth.userId,
      role: "owner" as const,
    };

    const restorePlan = await planRestore(freshCtx, archiveZip, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
    });
    expect(restorePlan.digest).toBeTruthy();
    await withScope(
      freshCtx,
      (tx) =>
        restoreArchive(tx, freshCtx, archiveZip, restorePlan.digest, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
        }),
      { pool: appPool },
    );
    const restoredCount = await adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.portfolio_plans WHERE workspace_id = $1::uuid`,
      [freshWsId],
    );
    expect(restoredCount.rows[0]?.cnt).toBe("1");
  });
});
