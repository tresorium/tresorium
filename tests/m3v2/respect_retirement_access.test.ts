import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { FireSimulationResponseSchema } from "../../packages/contracts/src/http.js";
import {
  type FireInput,
  type FireMonth,
  type FireResult,
  simulateFire,
  ValidationError,
} from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ORIGIN = "http://localhost:3497";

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

const ZERO_RATIO = { n: 0n, d: 1n } as const;

describe("M3v2-37 · FIRE, retirement access & liquidity bridge (pure core)", () => {
  it("computes FIRE target = 150000000n for 6000000n annual gap at 4/100 withdrawal rate", () => {
    const input: FireInput = {
      preset: "base",
      start: "2027-01-01",
      annualGap: 6_000_000n,
      withdrawal: { n: 4n, d: 100n },
      accounts: [{ id: "acc-1", kind: "taxable", value: 75_000_000n, available: "2027-01-01" }],
      months: [
        {
          income: 0n,
          expense: 0n,
          debt: 0n,
          contribution: 0n,
          pension: 0n,
          growth: ZERO_RATIO,
          inflation: ZERO_RATIO,
          tax: 0n,
          fees: 0n,
        },
      ],
    };
    const res: FireResult = simulateFire(input);
    expect(res.target).toBe(150_000_000n);
    expect(res.coverage).toEqual({ n: 1n, d: 2n });
  });

  it("reports bridge = 1000000n when 2 months of 500000n expenses occur before IKE unlocks with no liquid cash", () => {
    const month: FireMonth = {
      income: 0n,
      expense: 500_000n,
      debt: 0n,
      contribution: 0n,
      pension: 0n,
      growth: ZERO_RATIO,
      inflation: ZERO_RATIO,
      tax: 0n,
      fees: 0n,
    };
    const res = simulateFire({
      preset: "base",
      start: "2027-01-01",
      annualGap: 6_000_000n,
      withdrawal: { n: 4n, d: 100n },
      accounts: [
        { id: "ike-1", kind: "ike", value: 50_000_000n, available: "2027-03-01" },
      ],
      months: [month, month, month],
    });
    // Jan & Feb cannot touch ike-1 (available 2027-03-01) -> bridge = 2 * 500000n = 1000000n
    // Mar unlocks ike-1 -> withdraws 500000n cleanly, leaving 49500000n
    expect(res.bridge).toBe(1_000_000n);
    expect(res.nominal[2]).toBe(49_500_000n);
    expect(res.depletion).toBe("2027-01-01");
  });

  it("deflates nominal 11000n after 10% inflation to real 10000n", () => {
    const res = simulateFire({
      preset: "base",
      start: "2027-01-01",
      annualGap: 1_000n,
      withdrawal: { n: 4n, d: 100n },
      accounts: [{ id: "cash", kind: "taxable", value: 11_000n, available: "2027-01-01" }],
      months: [
        {
          income: 0n,
          expense: 0n,
          debt: 0n,
          contribution: 0n,
          pension: 0n,
          growth: ZERO_RATIO,
          inflation: { n: 1n, d: 10n },
          tax: 0n,
          fees: 0n,
        },
      ],
    });
    expect(res.nominal).toEqual([11_000n]);
    expect(res.real).toEqual([10_000n]);
  });

  it("is strictly deterministic across repeated identical runs and computes extraMonthly by bisection", () => {
    const months: FireMonth[] = Array.from({ length: 12 }, () => ({
      income: 0n,
      expense: 0n,
      debt: 0n,
      contribution: 0n,
      pension: 0n,
      growth: ZERO_RATIO,
      inflation: ZERO_RATIO,
      tax: 0n,
      fees: 0n,
    }));
    const input: FireInput = {
      preset: "base",
      start: "2027-01-01",
      annualGap: 48_000n,
      withdrawal: { n: 4n, d: 100n }, // target = 1,200,000n
      accounts: [{ id: "t1", kind: "taxable", value: 0n, available: "2027-01-01" }],
      months,
    };
    const run1 = simulateFire(input);
    const run2 = simulateFire(input);
    expect(run1).toEqual(run2);
    expect(run1.target).toBe(1_200_000n);
    // 1,200,000n / 12 months = 100,000n/month
    expect(run1.extraMonthly).toBe(100_000n);
  });

  it("rejects stress preset without explicit stressMonth and stressDrop (no hidden defaults)", () => {
    expect(() =>
      simulateFire({
        preset: "stress",
        start: "2027-01-01",
        annualGap: 100_000n,
        withdrawal: { n: 4n, d: 100n },
        accounts: [{ id: "t1", kind: "taxable", value: 1_000_000n, available: "2027-01-01" }],
        months: [
          {
            income: 0n,
            expense: 0n,
            debt: 0n,
            contribution: 0n,
            pension: 0n,
            growth: ZERO_RATIO,
            inflation: ZERO_RATIO,
            tax: 0n,
            fees: 0n,
          },
        ],
      }),
    ).toThrow(ValidationError);
  });
});

describe("M3v2-37 · POST /api/v1/portfolio-plans/fire API", () => {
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
        email: "owner37@example.test",
        password: "CorrectHorseBatteryStaple37!",
        name: "Owner 37",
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
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-37-mods" },
      payload: { enabledModules: ["investments_net_worth", "portfolio_planning"] },
    });
    expect(modRes.statusCode).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("simulates FIRE projection via POST /api/v1/portfolio-plans/fire and returns strict validated schema", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/portfolio-plans/fire",
      headers: ownerHdrs,
      payload: {
        preset: "base",
        startDay: "2027-01-01",
        horizonMonths: 3,
        currency: "PLN",
        annualGapMinor: "6000000",
        withdrawalRate: { n: "4", d: "100" },
        accounts: [
          { id: "ike-1", kind: "ike", valueMinor: "50000000", availableDay: "2027-03-01" },
        ],
        months: [
          { incomeMinor: "0", expenseMinor: "500000", debtMinor: "0", contributionMinor: "0", pensionMinor: "0", growth: { n: "0", d: "1" }, inflation: { n: "0", d: "1" }, taxMinor: "0", feesMinor: "0" },
          { incomeMinor: "0", expenseMinor: "500000", debtMinor: "0", contributionMinor: "0", pensionMinor: "0", growth: { n: "0", d: "1" }, inflation: { n: "0", d: "1" }, taxMinor: "0", feesMinor: "0" },
          { incomeMinor: "0", expenseMinor: "500000", debtMinor: "0", contributionMinor: "0", pensionMinor: "0", growth: { n: "0", d: "1" }, inflation: { n: "0", d: "1" }, taxMinor: "0", feesMinor: "0" },
        ],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const parsed = FireSimulationResponseSchema.parse(res.json());
    expect(parsed.targetMinor).toBe("150000000");
    expect(parsed.bridgeMinor).toBe("1000000");
    expect(parsed.nominalMinor[2]).toBe("49500000");
    expect(parsed.ownerOccupiedHomeExcluded).toBe(true);
  });
});
