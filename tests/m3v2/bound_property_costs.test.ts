import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { linkAssetParts } from "../../apps/api/src/assetCosts.js";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
  put as putDocument,
} from "../../apps/api/src/documents/store.js";
import { exportAll } from "../../apps/api/src/export.js";
import { typicalSpend } from "../../apps/api/src/projects.js";
import { getPropertyCosts } from "../../apps/api/src/propertyCosts.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  computePropertyCosts,
  type Ctx,
  findPeriodCoverageGaps,
  NotFoundError,
  type PropertyCosts,
  type Usage,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { assertM3v2Namespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ORIGIN = "http://localhost:3000";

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
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

async function signupAndLogin(
  app: Awaited<ReturnType<typeof buildServer>>,
  adminPool: TestPgPool,
  email: string,
  name: string,
): Promise<{
  readonly jar: CookieJar;
  readonly csrfToken: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly ctx: Ctx;
}> {
  const jar = new CookieJar();
  const signup = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
    },
    payload: {
      email,
      password: "TresoriumPropertyCosts!2026",
      name,
    },
  });
  expect(signup.statusCode).toBe(200);
  jar.absorb(extractSetCookies(signup.headers));
  const userId = (signup.json() as { user: { id: string } }).user.id;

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
    workspaceId,
    userId,
    ctx: {
      workspace_id: workspaceId,
      user_id: userId,
      role: "owner",
    },
  };
}

describe("M3v2-30 · Pure property costs math (bound_property_costs)", () => {
  it("matches exact brief vector: 50000n operating at 50 m² -> perM2 { n: 1000n, d: 1n }, renovation 120000n in capex only", () => {
    const analysis = computePropertyCosts({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      disposedOn: null,
      areaMilliM2: 50_000n,
      usagePeriods: [
        {
          id: crypto.randomUUID(),
          fromDay: "2026-01-01",
          toDay: "2026-09-01",
          kind: "own",
        },
        {
          id: crypto.randomUUID(),
          fromDay: "2026-09-01",
          toDay: null,
          kind: "vacant",
        },
      ],
      ownershipPeriods: [
        {
          id: crypto.randomUUID(),
          fromDay: "2026-01-01",
          toDay: null,
          shareN: 1n,
          shareD: 2n,
        },
      ],
      parts: [
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-02-10",
          minor: 30_000n,
          sourceMinor: 30_000n,
          sourceCurrency: "PLN",
          kind: "utilities",
          fxMissing: false,
        },
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-10-10",
          minor: 20_000n,
          sourceMinor: 20_000n,
          sourceCurrency: "PLN",
          kind: "admin_hoa",
          fxMissing: false,
        },
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-04-15",
          minor: 120_000n,
          sourceMinor: 120_000n,
          sourceCurrency: "PLN",
          kind: "renovation",
          fxMissing: false,
        },
      ],
      installments: [
        {
          id: crypto.randomUUID(),
          loanId: crypto.randomUUID(),
          paidOn: "2026-03-01",
          principalMinor: 150_000n,
          interestMinor: 50_000n,
          extraMinor: 0n,
          totalMinor: 200_000n,
          sourceCurrency: "PLN",
          linkedTransactionId: null,
          fxMissing: false,
        },
      ],
      outstandingLoans: [
        {
          loanId: crypto.randomUUID(),
          currentBalanceMinor: 30_000_000n,
          sourceCurrency: "PLN",
          fxMissing: false,
        },
      ],
    });

    expect(analysis.complete).toBe(true);
    expect(analysis.missing).toEqual([]);
    expect(analysis.costs).toEqual<PropertyCosts>({
      operating: 50_000n,
      capex: 120_000n,
      perM2: { n: 1000n, d: 1n },
      debtService: 200_000n,
      outstanding: 30_000_000n,
    });
    // Vacant-period operating cost (20000n on 2026-10-10) is preserved
    expect(analysis.usageSummary.operatingByUsage.own).toBe(30_000n);
    expect(analysis.usageSummary.operatingByUsage.vacant).toBe(20_000n);
    // Ownership share (1/2) must NOT re-multiply recorded ledger costs
    expect(analysis.costs?.operating).toBe(50_000n);
    expect(analysis.costs?.capex).toBe(120_000n);
  });

  it("returns perM2 = null and marks missing_area when area is absent", () => {
    const analysis = computePropertyCosts({
      period: { from: "2026-01-01", to: "2026-07-01" },
      asOf: "2026-07-01",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      disposedOn: null,
      areaMilliM2: null,
      usagePeriods: [
        {
          id: crypto.randomUUID(),
          fromDay: "2026-01-01",
          toDay: null,
          kind: "own",
        },
      ],
      ownershipPeriods: [
        {
          id: crypto.randomUUID(),
          fromDay: "2026-01-01",
          toDay: null,
          shareN: 1n,
          shareD: 1n,
        },
      ],
      parts: [
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-02-01",
          minor: 50_000n,
          sourceMinor: 50_000n,
          sourceCurrency: "PLN",
          kind: "utilities",
          fxMissing: false,
        },
      ],
      installments: [],
      outstandingLoans: [],
    });

    expect(analysis.costs).not.toBeNull();
    expect(analysis.costs?.operating).toBe(50_000n);
    expect(analysis.costs?.perM2).toBeNull();
    expect(analysis.complete).toBe(false);
    expect(analysis.missing).toContain("missing_area");
  });

  it("detects usage and ownership coverage gaps and marks complete = false", () => {
    const gaps = findPeriodCoverageGaps(
      { from: "2026-01-01", to: "2026-07-01" },
      [
        { fromDay: "2026-01-01", toDay: "2026-03-01" },
        { fromDay: "2026-04-01", toDay: "2026-06-01" },
      ],
    );
    expect(gaps).toEqual([
      { from: "2026-03-01", to: "2026-04-01" },
      { from: "2026-06-01", to: "2026-07-01" },
    ]);

    const analysis = computePropertyCosts({
      period: { from: "2026-01-01", to: "2026-07-01" },
      asOf: "2026-07-01",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      disposedOn: null,
      areaMilliM2: 50_000n,
      usagePeriods: [
        {
          id: crypto.randomUUID(),
          fromDay: "2026-01-01",
          toDay: "2026-03-01",
          kind: "own",
        },
      ],
      ownershipPeriods: [],
      parts: [],
      installments: [],
      outstandingLoans: [],
    });

    expect(analysis.complete).toBe(false);
    expect(analysis.missing).toContain("usage_gap");
    expect(analysis.missing).toContain("ownership_gap");
    expect(analysis.usageGaps).toEqual([{ from: "2026-03-01", to: "2026-07-01" }]);
    expect(analysis.ownershipGaps).toEqual([{ from: "2026-01-01", to: "2026-07-01" }]);
  });

  it("marks incomplete and nulls affected totals when FX is missing for foreign parts or loans", () => {
    const analysis = computePropertyCosts({
      period: { from: "2026-01-01", to: "2026-07-01" },
      asOf: "2026-07-01",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      disposedOn: null,
      areaMilliM2: 50_000n,
      usagePeriods: [
        {
          id: crypto.randomUUID(),
          fromDay: "2026-01-01",
          toDay: null,
          kind: "own",
        },
      ],
      ownershipPeriods: [
        {
          id: crypto.randomUUID(),
          fromDay: "2026-01-01",
          toDay: null,
          shareN: 1n,
          shareD: 1n,
        },
      ],
      parts: [
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-02-01",
          minor: null,
          sourceMinor: 10_000n,
          sourceCurrency: "EUR",
          kind: "utilities",
          fxMissing: true,
        },
      ],
      installments: [],
      outstandingLoans: [],
    });

    expect(analysis.complete).toBe(false);
    expect(analysis.costs).toBeNull();
    expect(analysis.nullableCosts.operating).toBeNull();
    expect(analysis.nullableCosts.perM2).toBeNull();
    expect(analysis.nullableCosts.capex).toBe(0n);
    expect(analysis.missing).toContain("missing_fx_rate:EUR->PLN");
  });
});

describe("M3v2-30 · Property costs & usage API, domain, security & export/restore", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let tmpDir: string;
  let storage: DocumentStorageBackend;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    const freshUrl = await db.createFreshDatabase();
    const { appliedVersions } = await migrate({ connectionString: freshUrl });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(49);

    adminPool = db.createPool(freshUrl);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"], freshUrl);
    appPool = db.createPool(appUrl);

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-prop-costs-"));
    storage = createDiskStorageBackend(path.join(tmpDir, "docs"));
    keyring = createKeyring({
      activeVersion: 1,
      keys: {
        1: crypto.randomBytes(32),
      },
    });

    const authOptions: AuthOptions = {
      secret: "tresorium-test-secret-property-costs-0123456789abcdef",
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
      keyring,
    };

    const offlineRejectingFx = {
      source: "offline:test",
      spot: async (instrument: string, currency: string) => {
        if (
          (instrument === "EUR" || instrument === "EUR/PLN") &&
          currency === "PLN"
        ) {
          return {
            instrument: "EUR/PLN",
            currency: "PLN",
            value: { n: 420n, d: 100n },
            at: "2026-02-10T12:00:00.000Z",
            source: "nbp:a",
            basis: "fixing" as const,
          };
        }
        throw new NotFoundError("FX quote unavailable offline", {
          code: "FX_UNAVAILABLE",
        });
      },
      history: async (instrument: string, currency: string) => {
        if (
          (instrument === "EUR" || instrument === "EUR/PLN") &&
          currency === "PLN"
        ) {
          return [
            {
              instrument: "EUR/PLN",
              currency: "PLN",
              value: { n: 420n, d: 100n },
              at: "2026-02-10T12:00:00.000Z",
              source: "nbp:a",
              basis: "fixing" as const,
            },
          ];
        }
        throw new NotFoundError("FX quote unavailable offline", {
          code: "FX_UNAVAILABLE",
        });
      },
    };

    app = await buildServer({
      logger: false,
      databaseUrl: freshUrl,
      scopePool: appPool,
      staticDir: false,
      authOptions,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(tmpDir, "buf"),
      fxOptions: {
        country: "PL",
        nbpProvider: offlineRejectingFx,
        ecbProvider: offlineRejectingFx,
        liveProvider: offlineRejectingFx,
      },
      rateLimit: false,
      jobs: false,
    });
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("enforces complete end-to-end property costs, typical-spend exclusion, usage/ownership conflicts, disposal 409, multi-currency FX, security & export/restore", async () => {
    assertM3v2Namespaces();

    const ownerA = await signupAndLogin(
      app,
      adminPool,
      "prop-owner-a@tresorium.test",
      "Owner A",
    );
    const ownerB = await signupAndLogin(
      app,
      adminPool,
      "prop-owner-b@tresorium.test",
      "Owner B",
    );

    const enableModules = async (
      user: Awaited<ReturnType<typeof signupAndLogin>>,
      modules: string[],
    ) => {
      const putRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "x-workspace-id": user.workspaceId,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          enabledModules: modules,
        },
      });
      expect(putRes.statusCode).toBe(200);
    };

    await enableModules(ownerA, [
      "investments_net_worth",
      "asset_costs",
      "projects",
      "receipts_invoices",
    ]);
    await enableModules(ownerB, ["investments_net_worth", "asset_costs"]);

    // 1. Create a real_estate property, a vehicle property, and an account
    const propRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Mieszkanie Mokotow",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "75000000",
      },
    });
    expect(propRes.statusCode).toBe(201);
    const prop = (
      propRes.json() as { property: { id: string; revision: string; scopeId: string } }
    ).property;

    const carRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        assetKind: "vehicle",
        name: "Auto Sluzbowe",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "10000000",
      },
    });
    expect(carRes.statusCode).toBe(201);
    const car = (carRes.json() as { property: { id: string; revision: string } })
      .property;

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        name: "Konto Glowne",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "5000000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    // 2. Non-real_estate rejected with 422 REAL_ESTATE_ONLY
    const carUsageRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${car.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: car.revision,
        profile: { areaMilliM2: "50000" },
      },
    });
    expect(carUsageRes.statusCode).toBe(422);
    expect((carUsageRes.json() as { code: string }).code).toBe("REAL_ESTATE_ONLY");

    const carCostsRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${car.id}/costs?from=2026-01-01&to=2027-01-01`,
      headers: { origin: ORIGIN, cookie: ownerA.jar.header() },
    });
    expect(carCostsRes.statusCode).toBe(422);
    expect((carCostsRes.json() as { code: string }).code).toBe("REAL_ESTATE_ONLY");

    // 3. Before setting area, GET /assets/:id/costs reports perM2 = null + missing_area + usage_gap + ownership_gap
    const initialCostsRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${prop.id}/costs?from=2026-01-01&to=2027-01-01`,
      headers: { origin: ORIGIN, cookie: ownerA.jar.header() },
    });
    expect(initialCostsRes.statusCode).toBe(200);
    const initialCosts = initialCostsRes.json() as {
      report: {
        complete: boolean;
        missing: string[];
        value: { perM2: unknown } | null;
      };
    };
    expect(initialCosts.report.complete).toBe(false);
    expect(initialCosts.report.value?.perM2).toBeNull();
    expect(initialCosts.report.missing).toContain("missing_area");
    expect(initialCosts.report.missing).toContain("usage_gap");
    expect(initialCosts.report.missing).toContain("ownership_gap");

    // 4. Overlapping usage periods -> 409 CONFLICT
    const overlapUsageRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: prop.revision,
        usagePeriods: [
          { fromDay: "2026-01-01", toDay: "2026-06-01", kind: "own" },
          { fromDay: "2026-05-15", toDay: null, kind: "vacant" },
        ],
      },
    });
    expect(overlapUsageRes.statusCode).toBe(409);

    // 5. Overlapping ownership periods -> 409 CONFLICT
    const overlapOwnRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: prop.revision,
        ownershipPeriods: [
          { fromDay: "2026-01-01", toDay: "2026-06-01", shareN: "1", shareD: "2" },
          { fromDay: "2026-05-01", toDay: null, shareN: "1", shareD: "1" },
        ],
      },
    });
    expect(overlapOwnRes.statusCode).toBe(409);

    // 6. Invalid ownership share (> 1) -> 422
    const badShareRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: prop.revision,
        ownershipPeriods: [
          { fromDay: "2026-01-01", toDay: null, shareN: "3", shareD: "2" },
        ],
      },
    });
    expect(badShareRes.statusCode).toBe(422);

    // 7. Save valid profile (50 m² = 50000 milli-m²), usage periods (own + vacant), ownership (1/2 share)
    const putUsageRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: prop.revision,
        profile: {
          areaMilliM2: "50000",
          purchaseFeesMinor: "1500000",
          equityMinor: "15000000",
        },
        usagePeriods: [
          { fromDay: "2026-01-01", toDay: "2026-09-01", kind: "own" as Usage },
          { fromDay: "2026-09-01", toDay: null, kind: "vacant" as Usage },
        ],
        ownershipPeriods: [
          { fromDay: "2026-01-01", toDay: null, shareN: "1", shareD: "2" },
        ],
      },
    });
    expect(putUsageRes.statusCode).toBe(200);
    const putUsageBody = putUsageRes.json() as {
      propertyRevision: string;
      profile: { areaMilliM2: string | null; purchaseFeesMinor: string; equityMinor: string | null };
      usagePeriods: Array<{ id: string; fromDay: string; toDay: string | null; kind: Usage; revision: string }>;
      ownershipPeriods: Array<{ id: string; fromDay: string; toDay: string | null; shareN: string; shareD: string; revision: string }>;
    };
    expect(putUsageBody.profile.areaMilliM2).toBe("50000");
    expect(putUsageBody.usagePeriods).toHaveLength(2);
    expect(putUsageBody.ownershipPeriods).toHaveLength(1);
    const usage0Initial = putUsageBody.usagePeriods[0]!;
    const usage1Initial = putUsageBody.usagePeriods[1]!;
    const own0Initial = putUsageBody.ownershipPeriods[0]!;
    let nextPropRevision = putUsageBody.propertyRevision;
    expect(BigInt(nextPropRevision)).toBe(BigInt(prop.revision) + 1n);

    // 7b. Profile-only PUT preserves exact property_usage.id/revision and property_ownership.id/revision
    const profileOnlyRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: nextPropRevision,
        profile: { equityMinor: "16000000" },
      },
    });
    expect(profileOnlyRes.statusCode).toBe(200);
    const profileOnlyBody = profileOnlyRes.json() as typeof putUsageBody;
    expect(profileOnlyBody.profile.areaMilliM2).toBe("50000");
    expect(profileOnlyBody.profile.equityMinor).toBe("16000000");
    expect(profileOnlyBody.usagePeriods[0]?.id).toBe(usage0Initial.id);
    expect(profileOnlyBody.usagePeriods[0]?.revision).toBe(usage0Initial.revision);
    expect(profileOnlyBody.usagePeriods[1]?.id).toBe(usage1Initial.id);
    expect(profileOnlyBody.usagePeriods[1]?.revision).toBe(usage1Initial.revision);
    expect(profileOnlyBody.ownershipPeriods[0]?.id).toBe(own0Initial.id);
    expect(profileOnlyBody.ownershipPeriods[0]?.revision).toBe(own0Initial.revision);
    nextPropRevision = profileOnlyBody.propertyRevision;

    // 7c. Updating one usage period in place & adding a third preserves existing IDs and bumps revision only on modified row;
    //     omitting id on an identical ownership row also preserves its exact id & revision.
    const patchPeriodRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: nextPropRevision,
        usagePeriods: [
          {
            id: usage0Initial.id,
            fromDay: "2026-01-01",
            toDay: "2026-09-01",
            kind: "own",
          },
          {
            id: usage1Initial.id,
            fromDay: "2026-09-01",
            toDay: "2026-12-01",
            kind: "vacant",
          },
          {
            fromDay: "2026-12-01",
            toDay: null,
            kind: "vacant",
          },
        ],
        ownershipPeriods: [
          { fromDay: "2026-01-01", toDay: null, shareN: "1", shareD: "2" },
        ],
      },
    });
    expect(patchPeriodRes.statusCode).toBe(200);
    const patchPeriodBody = patchPeriodRes.json() as typeof putUsageBody;
    expect(patchPeriodBody.usagePeriods).toHaveLength(3);
    expect(patchPeriodBody.usagePeriods[0]?.id).toBe(usage0Initial.id);
    expect(patchPeriodBody.usagePeriods[0]?.revision).toBe(usage0Initial.revision);
    expect(patchPeriodBody.usagePeriods[1]?.id).toBe(usage1Initial.id);
    expect(BigInt(patchPeriodBody.usagePeriods[1]!.revision)).toBe(
      BigInt(usage1Initial.revision) + 1n,
    );
    expect(patchPeriodBody.usagePeriods[2]?.id).not.toBe(usage0Initial.id);
    expect(patchPeriodBody.usagePeriods[2]?.id).not.toBe(usage1Initial.id);
    expect(patchPeriodBody.ownershipPeriods[0]?.id).toBe(own0Initial.id);
    expect(patchPeriodBody.ownershipPeriods[0]?.revision).toBe(own0Initial.revision);
    nextPropRevision = patchPeriodBody.propertyRevision;

    // Unknown usage period id -> 404 NOT_FOUND
    const unknownPeriodIdRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: nextPropRevision,
        usagePeriods: [
          {
            id: crypto.randomUUID(),
            fromDay: "2026-01-01",
            toDay: null,
            kind: "own",
          },
        ],
      },
    });
    expect(unknownPeriodIdRes.statusCode).toBe(404);

    // Restore back to 2 usage periods (removing the 3rd, extending the 2nd back to open) while preserving usage0 & usage1 IDs
    const restoreTwoPeriodsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: nextPropRevision,
        usagePeriods: [
          {
            id: usage0Initial.id,
            fromDay: "2026-01-01",
            toDay: "2026-09-01",
            kind: "own",
          },
          {
            id: usage1Initial.id,
            fromDay: "2026-09-01",
            toDay: null,
            kind: "vacant",
          },
        ],
      },
    });
    expect(restoreTwoPeriodsRes.statusCode).toBe(200);
    const restoredTwoBody = restoreTwoPeriodsRes.json() as typeof putUsageBody;
    expect(restoredTwoBody.usagePeriods).toHaveLength(2);
    expect(restoredTwoBody.usagePeriods[0]?.id).toBe(usage0Initial.id);
    expect(restoredTwoBody.usagePeriods[1]?.id).toBe(usage1Initial.id);
    nextPropRevision = restoredTwoBody.propertyRevision;

    // Stale revision rejected with 409 REVISION_CONFLICT
    const staleRevRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: prop.revision,
        profile: { areaMilliM2: "60000" },
      },
    });
    expect(staleRevRes.statusCode).toBe(409);

    // 8. Record operating costs (30000n utilities during own + 20000n admin_hoa during vacant = 50000n)
    //    and renovation cost (120000n) linked to BOTH a renovation project (excludeTypical=true) AND asset_cost_parts!
    const createTx = async (bookedOn: string, amountMinor: string, payee: string, title: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          accountId,
          bookedOn,
          amountMinor,
          payee,
          title,
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { transaction: { id: string; revision: string } }).transaction;
    };

    const txUtil = await createTx("2026-02-10", "-30000", "PGE", "Prad");
    const txHoa = await createTx("2026-10-10", "-20000", "Wspolnota", "Czynsz pustostan");
    const txReno = await createTx("2026-04-15", "-120000", "Ekipa Remontowa", "Remont lazienki");

    await withScope(ownerA.ctx, async (tx) => {
      await linkAssetParts(
        tx,
        txUtil.id,
        [
          {
            assetId: prop.id,
            transactionId: txUtil.id,
            splitId: null,
            minor: 30_000n,
            kind: "utilities",
          },
        ],
        BigInt(txUtil.revision),
      );
      await linkAssetParts(
        tx,
        txHoa.id,
        [
          {
            assetId: prop.id,
            transactionId: txHoa.id,
            splitId: null,
            minor: 20_000n,
            kind: "admin_hoa",
          },
        ],
        BigInt(txHoa.revision),
      );
      await linkAssetParts(
        tx,
        txReno.id,
        [
          {
            assetId: prop.id,
            transactionId: txReno.id,
            splitId: null,
            minor: 120_000n,
            kind: "renovation",
          },
        ],
        BigInt(txReno.revision),
      );
    }, { pool: appPool });

    // Create renovation project with excludeTypical = true linked to this property & txReno
    const projRes = await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        name: "Remont lazienki 2026",
        currency: "PLN",
        budgetMinor: "200000",
        status: "active",
        assetId: prop.id,
        excludeTypical: true,
      },
    });
    expect(projRes.statusCode).toBe(201);
    const projectId = (projRes.json() as { project: { id: string } }).project.id;

    const projPartRes = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${projectId}/parts`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        partKind: "expense",
        transactionId: txReno.id,
        minor: "120000",
      },
    });
    expect(projPartRes.statusCode).toBe(201);

    // Create linked mortgage loan + 1 actual installment
    const loanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        propertyId: prop.id,
        name: "Kredyt hipoteczny",
        loanKind: "mortgage",
        currency: "PLN",
        principalMinor: "50000000",
        annualRateBps: 600,
        termMonths: 360,
        prepaymentMode: "shorten",
        scheduledPaymentMinor: "300000",
        startedOn: "2026-01-01",
      },
    });
    expect(loanRes.statusCode, loanRes.body).toBe(201);
    const loan = (loanRes.json() as { loan: { id: string } }).loan;

    const instRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${loan.id}/installments`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        paidOn: "2026-03-01",
        paymentMinor: "300000",
      },
    });
    expect(instRes.statusCode, instRes.body).toBe(201);

    // Store a real encrypted ready invoice document, evaluate warranty alert, and link via Task 27 PATCH /documents/:id/asset
    const docId = await withScope(
      ownerA.ctx,
      async (tx) => {
        const scRes = await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid AND visibility = 'shared'
           LIMIT 1`,
          [ownerA.workspaceId],
        );
        const sc = scRes.rows[0]!;
        return putDocument(
          tx,
          {
            workspace_id: sc.workspace_id,
            scope_id: sc.id,
            owner_user_id: sc.owner_user_id,
            visibility: sc.visibility,
          },
          Readable.from(
            Buffer.from(
              "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 100 100]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000054 00000 n \n0000000105 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n171\n%%EOF\n",
              "utf8",
            ),
          ),
          {
            storage,
            keyring,
            docType: "invoice",
            originalFilename: "faktura-remont.pdf",
            declaredMime: "application/pdf",
            capturedOn: "2026-04-15",
            currency: "PLN",
            totalMinor: "120000",
            vendorName: "Ekipa Remontowa",
            warrantyUntil: "2026-05-05",
          },
        );
      },
      { pool: appPool },
    );

    const evalWarrantyRes = await app.inject({
      method: "POST",
      url: "/api/v1/documents/warranty-alerts/evaluate",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { asOf: "2026-04-20", documentId: docId },
    });
    expect(evalWarrantyRes.statusCode, evalWarrantyRes.body).toBe(200);

    const docRevRes = await adminPool.query<{ revision: string }>(
      "SELECT revision::text AS revision FROM public.documents WHERE id = $1::uuid",
      [docId],
    );
    const assignDocRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${docId}/asset`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        assetId: prop.id,
        revision: docRevRes.rows[0]!.revision,
      },
    });
    expect(assignDocRes.statusCode, assignDocRes.body).toBe(200);

    const warrAlertRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.document_warranty_alerts WHERE document_id = $1::uuid AND status = 'active' LIMIT 1",
      [docId],
    );
    const warrantyAlertId = warrAlertRes.rows[0]!.id;

    // 9. Verify typicalSpend excludes the 120000n renovation from typical month,
    //    while getPropertyCosts & GET /assets/:id/costs keep 120000n in capex and compute perM2 = 1000n/1n!
    const [typicalWithoutProjects, typicalWithProjects, domainReport] =
      await withScope(
        ownerA.ctx,
        async (tx) => {
          const withoutExcl = await typicalSpend(
            tx,
            "all",
            { from: "2026-01-01", to: "2027-01-01" },
            false,
          );
          const withIncl = await typicalSpend(
            tx,
            "all",
            { from: "2026-01-01", to: "2027-01-01" },
            true,
          );
          const propReport = await getPropertyCosts(tx, prop.id, {
            from: "2026-01-01",
            to: "2027-01-01",
          });
          return [withoutExcl, withIncl, propReport] as const;
        },
        { pool: appPool },
      );

    expect(typicalWithoutProjects.value).toBe(50_000n);
    expect(typicalWithProjects.value).toBe(170_000n);

    expect(domainReport.complete).toBe(true);
    expect(domainReport.missing).toEqual([]);
    expect(domainReport.value).toEqual<PropertyCosts>({
      operating: 50_000n,
      capex: 120_000n,
      perM2: { n: 1000n, d: 1n },
      debtService: 300_000n,
      outstanding: 49_950_000n,
    });

    const httpCostsRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${prop.id}/costs?from=2026-01-01&to=2027-01-01`,
      headers: { origin: ORIGIN, cookie: ownerA.jar.header() },
    });
    expect(httpCostsRes.statusCode).toBe(200);
    const httpCosts = httpCostsRes.json() as {
      report: {
        complete: boolean;
        value: {
          operating: string;
          capex: string;
          perM2: { n: string; d: string } | null;
          debtService: string;
          outstanding: string;
        };
      };
      usageSummary: {
        operatingByUsage: { own: string | null; vacant: string | null };
      };
      links: {
        projects: Array<{ id: string; excludeTypical: boolean; spentMinor: string }>;
        documents: Array<{ id: string }>;
        warranties: Array<{ id: string; documentId: string }>;
      };
      monthly: Array<{ month: string; operatingMinor: string | null; capexMinor: string | null }>;
      annual: Array<{ year: string; operatingMinor: string | null; capexMinor: string | null }>;
    };

    expect(httpCosts.report.complete).toBe(true);
    expect(httpCosts.report.value).toEqual({
      operating: "50000",
      capex: "120000",
      perM2: { n: "1000", d: "1" },
      debtService: "300000",
      outstanding: "49950000",
    });
    expect(httpCosts.usageSummary.operatingByUsage.own).toBe("30000");
    expect(httpCosts.usageSummary.operatingByUsage.vacant).toBe("20000");
    expect(httpCosts.links.projects).toHaveLength(1);
    expect(httpCosts.links.projects[0]?.id).toBe(projectId);
    expect(httpCosts.links.projects[0]?.excludeTypical).toBe(true);
    expect(httpCosts.links.projects[0]?.spentMinor).toBe("120000");
    expect(httpCosts.links.documents.map((d) => d.id)).toEqual([docId]);
    expect(httpCosts.links.warranties.map((w) => w.id)).toEqual([warrantyAlertId]);
    expect(httpCosts.annual).toHaveLength(1);
    expect(httpCosts.annual[0]?.operatingMinor).toBe("50000");
    expect(httpCosts.annual[0]?.capexMinor).toBe("120000");

    // 10. Cross-scope / foreign workspace access -> 404
    const foreignGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${prop.id}/costs?from=2026-01-01&to=2027-01-01`,
      headers: { origin: ORIGIN, cookie: ownerB.jar.header() },
    });
    expect(foreignGet.statusCode).toBe(404);

    const foreignPut = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerB.jar.header(),
        "x-csrf-token": ownerB.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: nextPropRevision,
        profile: { areaMilliM2: "60000" },
      },
    });
    expect(foreignPut.statusCode).toBe(404);

    // 11. PAT rejected with 403 on both endpoints
    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": ownerA.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "Test PAT",
        scopes: ["read:finance", "write:transactions"],
        expiresInDays: 7,
      },
    });
    expect(patRes.statusCode).toBe(201);
    const patToken = (patRes.json() as { token: string }).token;

    const patGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${prop.id}/costs?from=2026-01-01&to=2027-01-01`,
      headers: {
        authorization: `Bearer ${patToken}`,
        "x-workspace-id": ownerA.workspaceId,
      },
    });
    expect(patGet.statusCode).toBe(403);

    const patPut = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        authorization: `Bearer ${patToken}`,
        "x-workspace-id": ownerA.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: nextPropRevision,
        profile: { areaMilliM2: "55000" },
      },
    });
    expect(patPut.statusCode).toBe(403);

    // 12. Disabled asset_costs module -> 403
    await enableModules(ownerA, ["investments_net_worth", "projects"]);
    const disabledGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${prop.id}/costs?from=2026-01-01&to=2027-01-01`,
      headers: { origin: ORIGIN, cookie: ownerA.jar.header() },
    });
    expect(disabledGet.statusCode).toBe(403);

    const disabledPut = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: nextPropRevision,
        profile: { areaMilliM2: "55000" },
      },
    });
    expect(disabledPut.statusCode).toBe(403);

    // Re-enable asset_costs
    await enableModules(ownerA, [
      "investments_net_worth",
      "asset_costs",
      "projects",
      "receipts_invoices",
    ]);

    // 13. Export & restore round-trip preserves property_profiles, property_usage, property_ownership
    const zipChunks: Buffer[] = [];
    for await (const chunk of exportAll(ownerA.ctx, {
      pool: appPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(tmpDir, "buf"),
    })) {
      zipChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const zipBuffer = Buffer.concat(zipChunks);

    const restorePlan = await planRestore(ownerB.ctx, zipBuffer, {
      pool: appPool,
      includeShared: true,
    });
    await withScope(
      ownerB.ctx,
      (tx) =>
        restoreArchive(tx, ownerB.ctx, zipBuffer, restorePlan.digest, {
          keyring,
          documentStorage: storage,
          includeShared: true,
        }),
      { pool: appPool },
    );

    const restoredCounts = await withScope(
      ownerB.ctx,
      async (tx) => {
        const prof = await tx.client.query<{ c: string }>(
          "SELECT count(*)::text AS c FROM public.property_profiles",
        );
        const usage = await tx.client.query<{ c: string }>(
          "SELECT count(*)::text AS c FROM public.property_usage",
        );
        const own = await tx.client.query<{ c: string }>(
          "SELECT count(*)::text AS c FROM public.property_ownership",
        );
        return {
          profiles: Number(prof.rows[0]!.c),
          usage: Number(usage.rows[0]!.c),
          ownership: Number(own.rows[0]!.c),
        };
      },
      { pool: appPool },
    );
    expect(restoredCounts).toEqual({
      profiles: 1,
      usage: 2,
      ownership: 1,
    });

    // 14. Dispose property -> auto-closes open usage/ownership, then PUT /assets/:id/usage -> 409 CONFLICT!
    const disposeRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/properties/${prop.id}`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        disposedOn: "2026-11-30",
        disposalProceedsMinor: "82000000",
      },
    });
    expect(disposeRes.statusCode).toBe(200);
    const disposedPropRev = (
      disposeRes.json() as { property: { revision: string } }
    ).property.revision;

    const postDisposePut = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: disposedPropRev,
        usagePeriods: [
          { fromDay: "2026-01-01", toDay: "2026-12-01", kind: "own" },
        ],
      },
    });
    expect(postDisposePut.statusCode).toBe(409);

    // Historical costs remain readable after disposal
    const afterDisposeCosts = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${prop.id}/costs?from=2026-01-01&to=2027-01-01`,
      headers: { origin: ORIGIN, cookie: ownerA.jar.header() },
    });
    expect(afterDisposeCosts.statusCode).toBe(200);
    expect(
      (afterDisposeCosts.json() as { report: { value: { operating: string } } })
        .report.value.operating,
    ).toBe("50000");

    // 15. Multi-currency FX conversion via historical fixing AND missing FX handling
    const propFxRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Apartament FX",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "50000000",
      },
    });
    expect(propFxRes.statusCode).toBe(201);
    const propFx = (
      propFxRes.json() as { property: { id: string; revision: string } }
    ).property;

    const putFxUsage = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${propFx.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: propFx.revision,
        profile: { areaMilliM2: "40000" },
        usagePeriods: [{ fromDay: "2026-01-01", toDay: null, kind: "own" }],
        ownershipPeriods: [
          { fromDay: "2026-01-01", toDay: null, shareN: "1", shareD: "1" },
        ],
      },
    });
    expect(putFxUsage.statusCode).toBe(200);

    const eurAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        name: "Konto EUR",
        kind: "checking",
        currency: "EUR",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(eurAccRes.statusCode).toBe(201);
    const eurAccId = (eurAccRes.json() as { account: { id: string } }).account.id;

    // Seed official NBP EUR/PLN fixing = 4.20 (420/100) on 2026-02-10
    await adminPool.query(
      `INSERT INTO public.market_quotes (
         instrument, currency, source, basis, interval, effective_day,
         quoted_at, value_n, value_d, is_current, revision
       )
       VALUES (
         'EUR', 'PLN', 'nbp:a', 'fixing', '1day', '2026-02-10',
         '2026-02-10T12:00:00Z', 420, 100, true, 1
       )`,
    );

    const eurTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        accountId: eurAccId,
        bookedOn: "2026-02-10",
        amountMinor: "-10000",
        payee: "EU Utility",
        title: "EUR insurance",
      },
    });
    expect(eurTxRes.statusCode).toBe(201);
    const eurTx = (
      eurTxRes.json() as { transaction: { id: string; revision: string } }
    ).transaction;

    await withScope(
      ownerA.ctx,
      async (tx) => {
        await linkAssetParts(
          tx,
          eurTx.id,
          [
            {
              assetId: propFx.id,
              transactionId: eurTx.id,
              splitId: null,
              minor: 10_000n,
              kind: "insurance",
            },
          ],
          BigInt(eurTx.revision),
        );
      },
      { pool: appPool },
    );

    const fxConvertedCostsRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${propFx.id}/costs?from=2026-01-01&to=2026-07-01`,
      headers: { origin: ORIGIN, cookie: ownerA.jar.header() },
    });
    expect(fxConvertedCostsRes.statusCode).toBe(200);
    const fxConverted = fxConvertedCostsRes.json() as {
      report: {
        complete: boolean;
        value: { operating: string; perM2: { n: string; d: string } | null } | null;
      };
      appliedFxRates: Array<{ fromCurrency: string; toCurrency: string }>;
    };
    expect(fxConverted.report.complete).toBe(true);
    expect(fxConverted.report.value?.operating).toBe("42000");
    // 42000 / 40 m² = 1050 gr/m²
    expect(fxConverted.report.value?.perM2).toEqual({ n: "1050", d: "1" });
    expect(fxConverted.appliedFxRates.length).toBeGreaterThanOrEqual(1);

    // Now create a CHF-denominated property and link a PLN expense with NO PLN->CHF fixing -> complete = false, report.value = null
    const chfPropRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Chalet CHF",
        currency: "CHF",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "50000000",
      },
    });
    expect(chfPropRes.statusCode).toBe(201);
    const chfProp = (
      chfPropRes.json() as { property: { id: string; revision: string } }
    ).property;

    const putChfUsage = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${chfProp.id}/usage`,
      headers: {
        origin: ORIGIN,
        cookie: ownerA.jar.header(),
        "x-csrf-token": ownerA.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: chfProp.revision,
        profile: { areaMilliM2: "60000" },
        usagePeriods: [{ fromDay: "2026-01-01", toDay: null, kind: "own" }],
        ownershipPeriods: [
          { fromDay: "2026-01-01", toDay: null, shareN: "1", shareD: "1" },
        ],
      },
    });
    expect(putChfUsage.statusCode).toBe(200);

    const plnForChfTx = await createTx(
      "2026-03-10",
      "-5000",
      "CH Maint",
      "PLN maintenance for CHF property",
    );

    await withScope(
      ownerA.ctx,
      async (tx) => {
        await linkAssetParts(
          tx,
          plnForChfTx.id,
          [
            {
              assetId: chfProp.id,
              transactionId: plnForChfTx.id,
              splitId: null,
              minor: 5_000n,
              kind: "maintenance",
            },
          ],
          BigInt(plnForChfTx.revision),
        );
      },
      { pool: appPool },
    );

    const missingFxCostsRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${chfProp.id}/costs?from=2026-01-01&to=2026-07-01`,
      headers: { origin: ORIGIN, cookie: ownerA.jar.header() },
    });
    expect(missingFxCostsRes.statusCode).toBe(200);
    const missingFx = missingFxCostsRes.json() as {
      report: { complete: boolean; missing: string[]; value: unknown };
      nullableCosts: { operating: string | null; capex: string | null };
    };
    expect(missingFx.report.complete).toBe(false);
    expect(missingFx.report.value).toBeNull();
    expect(missingFx.nullableCosts.operating).toBeNull();
    expect(missingFx.nullableCosts.capex).toBe("0");
    expect(missingFx.report.missing).toContain("missing_fx_rate:PLN->CHF");
  }, 60_000);

  it("I9 regression: excludes standalone renovation/capex asset_cost_parts from typicalSpend without a project, deduplicates overlapping projects cleanly, and invalidates report cache", async () => {
    const owner = await signupAndLogin(
      app,
      adminPool,
      "owner.i9.capex@tresorium.test",
      "Owner I9",
    );
    const hdrs = () => ({
      origin: ORIGIN,
      cookie: owner.jar.header(),
      "x-csrf-token": owner.csrfToken,
      "idempotency-key": crypto.randomUUID(),
      "content-type": "application/json",
    });

    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: hdrs(),
      payload: {
        enabledModules: ["investments_net_worth", "asset_costs", "projects"],
      },
    });
    expect(modRes.statusCode).toBe(200);

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: hdrs(),
      payload: {
        visibility: "shared",
        name: "Checking I9",
        kind: "checking",
        currency: "PLN",
        openingBalanceMinor: "5000000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    const propRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: hdrs(),
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Mieszkanie I9",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "40000000",
      },
    });
    expect(propRes.statusCode).toBe(201);
    const propId = (propRes.json() as { property: { id: string } }).property.id;

    const createTx = async (bookedOn: string, amountMinor: string, title: string) => {
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: hdrs(),
        payload: { accountId, bookedOn, amountMinor, payee: "Vendor", title },
      });
      expect(r.statusCode).toBe(201);
      return (r.json() as { transaction: { id: string; revision: string } })
        .transaction;
    };

    // 1. Ordinary operating expense: 30,000 + Standalone renovation (NO project!): 150,000
    const txUtil = await createTx("2026-02-05", "-30000", "Utilities");
    const txStandaloneReno = await createTx(
      "2026-02-12",
      "-150000",
      "Standalone kitchen renovation",
    );

    // Warm /api/v1/reports/cashflow cache BEFORE linking standalone renovation -> sees 180,000 typical spend
    const cashflowBefore = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2026-02-01&to=2026-03-01",
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(cashflowBefore.statusCode).toBe(200);
    expect(
      (cashflowBefore.json() as { report: { expense: string } }).report.expense,
    ).toBe("180000");

    // Link standalone renovation strictly via asset_cost_parts (NO projects row!)
    const allocStandalone = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${txStandaloneReno.id}/asset-parts`,
      headers: hdrs(),
      payload: {
        revision: txStandaloneReno.revision,
        parts: [
          { assetId: propId, splitId: null, kind: "renovation", minor: "150000" },
        ],
      },
    });
    expect(allocStandalone.statusCode, allocStandalone.body).toBe(200);

    await withScope(
      owner.ctx,
      async (tx) => {
        await linkAssetParts(
          tx,
          txUtil.id,
          [
            {
              assetId: propId,
              transactionId: txUtil.id,
              splitId: null,
              minor: 30_000n,
              kind: "utilities",
            },
          ],
          BigInt(txUtil.revision),
        );
      },
      { pool: appPool },
    );

    // Standalone renovation MUST be excluded from typicalSpend(..., false), kept in typicalSpend(..., true) & PropertyCosts.capex!
    const [typWithoutStandalone, typWithStandalone, costsStandalone] =
      await withScope(
        owner.ctx,
        async (tx) => {
          const period = { from: "2026-02-01", to: "2026-03-01" };
          return [
            await typicalSpend(tx, "all", period, false),
            await typicalSpend(tx, "all", period, true),
            await getPropertyCosts(tx, propId, period),
          ] as const;
        },
        { pool: appPool },
      );
    expect(typWithoutStandalone.value).toBe(30_000n);
    expect(typWithStandalone.value).toBe(180_000n);
    expect(costsStandalone.value?.operating).toBe(30_000n);
    expect(costsStandalone.value?.capex).toBe(150_000n);

    // 2. Overlapping project (excludeTypical=true) + renovation asset_cost_part on SAME tx (partial: 80k of 100k tx!)
    //    Remaining 20k is ordinary spend -> MUST NOT double-subtract 80k + 80k!
    const txOverlap = await createTx(
      "2026-02-20",
      "-100000",
      "Hardware store (80k capex + 20k ordinary)",
    );
    const allocOverlap = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${txOverlap.id}/asset-parts`,
      headers: hdrs(),
      payload: {
        revision: txOverlap.revision,
        parts: [
          { assetId: propId, splitId: null, kind: "capex", minor: "80000" },
        ],
      },
    });
    expect(allocOverlap.statusCode, allocOverlap.body).toBe(200);

    const projRes = await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: hdrs(),
      payload: {
        visibility: "shared",
        name: "Overlapping Project I9",
        currency: "PLN",
        budgetMinor: "200000",
        status: "active",
        assetId: propId,
        excludeTypical: true,
      },
    });
    expect(projRes.statusCode).toBe(201);
    const projectId = (projRes.json() as { project: { id: string } }).project.id;

    const projPartRes = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${projectId}/parts`,
      headers: hdrs(),
      payload: {
        partKind: "expense",
        transactionId: txOverlap.id,
        minor: "80000",
      },
    });
    expect(projPartRes.statusCode).toBe(201);

    const [typDeduped, typTotal] = await withScope(
      owner.ctx,
      async (tx) => {
        const period = { from: "2026-02-01", to: "2026-03-01" };
        return [
          await typicalSpend(tx, "all", period, false),
          await typicalSpend(tx, "all", period, true),
        ] as const;
      },
      { pool: appPool },
    );
    // 30,000 utilities + 20,000 non-CAPEX remainder of txOverlap = 50,000n (NOT 30,000 - 60,000!)
    expect(typDeduped.value).toBe(50_000n);
    expect(typTotal.value).toBe(280_000n);

    // Verify /api/v1/reports/cashflow watermark reflects asset_cost_parts mutation cleanly
    const cashflowAfter = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2026-02-01&to=2026-03-01",
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(cashflowAfter.statusCode).toBe(200);
    expect(
      (cashflowAfter.json() as { report: { expense: string } }).report.expense,
    ).toBe("280000");

    // I9 (joint rounding): Three foreign-currency CAPEX parts of 100 EUR minor each on a
    // single 300 EUR / 1300 PLN split must exclude ALL 1300 PLN jointly (0 ordinary residual,
    // NOT 1 PLN residual from 3 x round(1300/3) = 3 x 433 = 1299).
    const eurAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: hdrs(),
      payload: {
        name: "EUR CAPEX Checking",
        kind: "checking",
        currency: "EUR",
        visibility: "shared",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(eurAccRes.statusCode, eurAccRes.body).toBe(201);
    const eurAccId = (eurAccRes.json() as { account: { id: string } }).account
      .id;

    const fxFlatA = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: hdrs(),
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "CAPEX Flat A",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "10000000",
      },
    });
    expect(fxFlatA.statusCode, fxFlatA.body).toBe(201);
    const fxFlatB = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: hdrs(),
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "CAPEX Flat B",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "10000000",
      },
    });
    expect(fxFlatB.statusCode, fxFlatB.body).toBe(201);
    const fxFlatC = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: hdrs(),
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "CAPEX Flat C",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "10000000",
      },
    });
    expect(fxFlatC.statusCode, fxFlatC.body).toBe(201);
    const idA = (fxFlatA.json() as { property: { id: string } }).property.id;
    const idB = (fxFlatB.json() as { property: { id: string } }).property.id;
    const idC = (fxFlatC.json() as { property: { id: string } }).property.id;

    const eurCatRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: hdrs(),
      payload: { name: "EUR Materials", kind: "expense", visibility: "shared" },
    });
    expect(eurCatRes.statusCode, eurCatRes.body).toBe(201);
    const eurCatId = (eurCatRes.json() as { category: { id: string } }).category
      .id;

    // Seed exact 13/3 EUR->PLN fixing so -300 EUR converts cleanly to -1300 PLN
    await adminPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, basis, interval,
         effective_day, quoted_at, value_n, value_d, revision, is_current,
         delayed_seconds, fetched_at
       ) VALUES (
         'nbp:a', 'public', 'EUR/PLN', '', 'PLN', 'fixing', '1day',
         '2026-03-01'::date, '2026-03-01T10:00:00.000Z'::timestamptz,
         13, 3, 1, true, 0, '2026-03-01T10:00:00.000Z'::timestamptz
       )
       ON CONFLICT DO NOTHING`,
    );

    const eurSplitTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: hdrs(),
      payload: {
        accountId: eurAccId,
        bookedOn: "2026-03-02",
        amountMinor: "-300",
        payee: "EU Hardware",
        title: "Joint CAPEX Split",
        splits: [{ categoryId: eurCatId, amountMinor: "-300", note: "CAPEX" }],
      },
    });
    expect(eurSplitTxRes.statusCode, eurSplitTxRes.body).toBe(201);
    const eurSplitTx = (
      eurSplitTxRes.json() as {
        transaction: {
          id: string;
          revision: string;
          splits: Array<{ id: string }>;
        };
      }
    ).transaction;
    const theSplitId = eurSplitTx.splits[0]!.id;

    // Force exact base = -1300 on both tx and split to reproduce the 3 x 100 vs 1300 probe
    await adminPool.query(
      `UPDATE public.transactions SET base_amount_minor = -1300, base_currency = 'PLN' WHERE id = $1::uuid`,
      [eurSplitTx.id],
    );
    await adminPool.query(
      `UPDATE public.splits SET base_amount_minor = -1300 WHERE id = $1::uuid`,
      [theSplitId],
    );

    const linkThreeRes = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${eurSplitTx.id}/asset-parts`,
      headers: hdrs(),
      payload: {
        revision: eurSplitTx.revision,
        parts: [
          { assetId: idA, splitId: theSplitId, minor: "100", kind: "capex" },
          { assetId: idB, splitId: theSplitId, minor: "100", kind: "capex" },
          { assetId: idC, splitId: theSplitId, minor: "100", kind: "capex" },
        ],
      },
    });
    expect(linkThreeRes.statusCode, linkThreeRes.body).toBe(200);

    const typJoint = await withScope(
      owner.ctx,
      (tx) =>
        typicalSpend(
          tx,
          "all",
          { from: "2026-03-01", to: "2026-04-01" },
          false,
        ),
      { pool: appPool },
    );
    expect(typJoint.value).toBe(0n);
  }, 60_000);
});
