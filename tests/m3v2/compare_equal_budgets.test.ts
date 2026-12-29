import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { CompareScenariosResponseSchema } from "../../packages/contracts/src/http.js";
import {
  type BudgetPath,
  breakEven,
  compareScenarios,
  evaluateDefaultScenario,
  SCENARIO_STRATEGIES,
  type Strategy,
} from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ORIGIN = "http://localhost:3498";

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
      if (value === "" || raw.toLowerCase().includes("max-age=0")) {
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

describe("M3v2-38 · Instrument simulator & break-even (pure core)", () => {
  it("enforces equal paid = 2200000n across all 9 strategies for 1000000n + 12 x 100000n and identical net under zero rates/fees/taxes", () => {
    const path: BudgetPath = {
      initial: 1_000_000n,
      monthly: Array.from({ length: 12 }, () => 100_000n),
      release: "cash",
      coupons: true,
      benefits: false,
    };
    const zeroRate = { n: 0n, d: 10000n } as const;
    const scenarios = compareScenarios(
      path,
      (kind: Strategy, p: BudgetPath, r) =>
        evaluateDefaultScenario({
          kind,
          path: p,
          start: "2027-01-01",
          rate: r,
          inflation: { n: 0n, d: 10000n },
          feeBps: 0n,
          loanPrincipal: 5_000_000n,
          loanRate: { n: 0n, d: 10000n },
          loanTermMonths: 60,
          okiQualified: true,
          applyTaxes: false,
        }),
      zeroRate,
    );

    expect(scenarios).toHaveLength(9);
    expect(scenarios.map((s) => s.kind)).toEqual([...SCENARIO_STRATEGIES]);
    for (const s of scenarios) {
      expect(s.paid).toBe(2_200_000n);
      expect(s.net).toBe(2_200_000n);
      expect(s.real).toBe(2_200_000n);
    }
  });

  it("finds exact breakEven = 500n for delta = bps - 500n, null for no crossing, flat zero, and multiple crossings (audit I6)", () => {
    expect(breakEven((bps) => bps - 500n)).toBe(500n);
    expect(breakEven(() => 100n)).toBeNull();
    expect(breakEven(() => -100n)).toBeNull();
    expect(breakEven(() => 0n)).toBeNull();
    expect(breakEven((bps) => (bps - 100n) * (bps - 500n))).toBeNull();
    expect(
      breakEven((bps) => (bps - 100n) * (bps - 200n) * (bps - 700n)),
    ).toBeNull();
  });

  it("evaluates loan overpayment strictly within comparison horizon without adding post-horizon interest (audit C3)", () => {
    const res = evaluateDefaultScenario({
      kind: "shorten",
      path: {
        initial: 10_000n,
        monthly: [0n],
        release: "cash",
        coupons: false,
        benefits: false,
      },
      start: "2027-01-01",
      rate: { n: 0n, d: 10000n },
      inflation: { n: 0n, d: 10000n },
      feeBps: 0n,
      loanPrincipal: 100_000n,
      loanRate: { n: 1200n, d: 10000n },
      loanTermMonths: 12,
      applyTaxes: false,
    });
    expect(res.paid).toBe(10_000n);
    // In month 1, overpayment reduces remaining balance by 10,000n with 0 post-horizon interest leaked into net
    expect(res.net).toBe(10_000n);
    expect(res.savedInterest).toBe(0n);
  });

  it("marks oki_etf as partial and applies conservative provisional tax when OKI qualification is unknown (audit I9)", () => {
    const path: BudgetPath = {
      initial: 1_000_000n,
      monthly: Array.from({ length: 12 }, () => 100_000n),
      release: "cash",
      coupons: true,
      benefits: false,
    };
    const unknownOki = evaluateDefaultScenario({
      kind: "oki_etf",
      path,
      start: "2027-01-01",
      rate: { n: 600n, d: 10000n },
      inflation: { n: 250n, d: 10000n },
      feeBps: 20n,
      okiQualified: null,
      applyTaxes: true,
    });
    const verifiedOki = evaluateDefaultScenario({
      kind: "oki_etf",
      path,
      start: "2027-01-01",
      rate: { n: 600n, d: 10000n },
      inflation: { n: 250n, d: 10000n },
      feeBps: 20n,
      okiQualified: true,
      applyTaxes: true,
    });
    expect(unknownOki.status).toBe("partial");
    expect(unknownOki.gaps?.length).toBeGreaterThan(0);
    expect(unknownOki.taxes.length).toBeGreaterThan(0);
    expect(unknownOki.net).toBeLessThan(verifiedOki.net);
  });
});

describe("M3v2-38 · POST /api/v1/portfolio-plans/compare API", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let ownerHdrs: Record<string, string>;

  beforeAll(async () => {
    db = await createTestDatabase();
    adminPool = db.createPool();
    await migrate({ connectionString: db.connectionString });
    const authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    const bootstrapPool = db.createPool(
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

    const jar = new CookieJar();
    const signup = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      payload: {
        email: "owner38@example.test",
        password: "CorrectHorseBatteryStaple38!",
        name: "Owner 38",
      },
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
    jar.absorb(extractSetCookies(csrfRes.headers));
    const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;
    const wsRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
      [userId],
    );
    ownerHdrs = {
      origin: ORIGIN,
      cookie: jar.header(),
      "x-csrf-token": csrfToken,
      "x-workspace-id": wsRes.rows[0]!.id,
      "content-type": "application/json",
    };

    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-38-mods" },
      payload: { enabledModules: ["investments_net_worth", "portfolio_planning"] },
    });
    expect(modRes.statusCode).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("compares all 9 equal-budget scenarios via POST /api/v1/portfolio-plans/compare and flags partial OKI qualification", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/portfolio-plans/compare",
      headers: ownerHdrs,
      payload: {
        startDay: "2027-01-01",
        currency: "PLN",
        path: {
          initialMinor: "1000000",
          monthlyMinor: Array.from({ length: 12 }, () => "100000"),
          release: "cash",
          coupons: true,
          benefits: false,
        },
        rate: { n: "600", d: "10000" },
        inflation: { n: "250", d: "10000" },
        feeBps: 20,
        reference: "EDO",
        okiQualified: null,
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const parsed = CompareScenariosResponseSchema.parse(res.json());
    expect(parsed.status).toBe("partial");
    expect(parsed.scenarios).toHaveLength(9);
    for (const s of parsed.scenarios) {
      expect(s.paidMinor).toBe("2200000");
    }
    const oki = parsed.scenarios.find((s) => s.kind === "oki_etf");
    expect(oki?.status).toBe("partial");
  });
});
