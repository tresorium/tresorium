import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUDIT_ACTIONS } from "../../apps/api/src/audit.js";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
} from "../../apps/api/src/documents/store.js";
import { exportAll } from "../../apps/api/src/export.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import type {
  Ctx,
  RentalRevenue,
  RentalTax,
} from "../../packages/core/src/index.js";
import {
  plCountryPack,
  rentalTax,
} from "../../packages/country-packs/pl/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import rentalTaxFixture from "../fixtures/m3v2/rental-tax.json";
import { assertM3v2Namespaces } from "../locales.js";
import {
  createTestDatabase,
  type TestDatabase,
  type TestPgPool,
} from "../pg.js";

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
      password: "TresoriumRentalTax!2026",
      name,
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

describe("M3v2-32 · Pure Polish rental ryczałt calculator (allocate_one_rental_threshold)", () => {
  it("computes single 100k threshold across two properties (60k + 60k -> tax 1100000n, 550000n each)", () => {
    const rows: RentalRevenue[] = [
      { propertyRef: "prop-b", day: "2026-06-15", minor: 6_000_000n, related: false },
      { propertyRef: "prop-a", day: "2026-03-10", minor: 6_000_000n, related: false },
    ];
    const report = rentalTax(2026, rows, false);

    expect(report.complete).toBe(true);
    expect(report.missing).toEqual([]);
    expect(report.currency).toBe("PLN");
    expect(report.version).toBe("pl-rental-ryczalt-2026.1");
    expect(report.value).not.toBeNull();
    expect(report.value!.tax).toBe(1_100_000n);
    expect(report.value!.byProperty).toEqual({
      "prop-a": 550_000n,
      "prop-b": 550_000n,
    });
    expect(Object.keys(report.value!.byProperty)).toEqual(["prop-a", "prop-b"]);
    expect(plCountryPack.rentalTaxCalculator?.calculate(2026, rows, false).value).toEqual(
      report.value,
    );
  });

  it("applies 200k spousal threshold when confirmed jointElection=true (120k -> 1020000n, 510000n each)", () => {
    const rows: RentalRevenue[] = [
      { propertyRef: "prop-a", day: "2026-02-01", minor: 6_000_000n, related: false },
      { propertyRef: "prop-b", day: "2026-08-01", minor: 6_000_000n, related: false },
    ];
    const report = rentalTax(2026, rows, true);

    expect(report.complete).toBe(true);
    expect(report.value?.tax).toBe(1_020_000n);
    expect(report.value?.byProperty).toEqual({
      "prop-a": 510_000n,
      "prop-b": 510_000n,
    });
  });

  it("applies 15% excess rate for related-party rental only in 2027 (120k -> 1150000n, 575000n each)", () => {
    const rows: RentalRevenue[] = [
      { propertyRef: "prop-a", day: "2027-04-01", minor: 6_000_000n, related: true },
      { propertyRef: "prop-b", day: "2027-09-01", minor: 6_000_000n, related: true },
    ];
    const report = rentalTax(2027, rows, false);

    expect(report.complete).toBe(true);
    expect(report.version).toBe("pl-rental-ryczalt-2027.1");
    expect(report.value?.tax).toBe(1_150_000n);
    expect(report.value?.byProperty).toEqual({
      "prop-a": 575_000n,
      "prop-b": 575_000n,
    });

    // 200k spousal threshold in 2027 applies to 15% related excess as confirmed by MF 2026-12-04
    const spousal2027 = rentalTax(
      2027,
      [
        { propertyRef: "prop-a", day: "2027-03-01", minor: 11_000_000n, related: true },
        { propertyRef: "prop-b", day: "2027-10-01", minor: 11_000_000n, related: true },
      ],
      true,
    );
    expect(spousal2027.complete).toBe(true);
    expect(spousal2027.value?.tax).toBe(2_000_000n);
    expect(spousal2027.value?.byProperty).toEqual({
      "prop-a": 1_000_000n,
      "prop-b": 1_000_000n,
    });
  });

  it("requires verified excess split for mixed related + unrelated rental exceeding threshold in 2027", () => {
    const mixedRows: RentalRevenue[] = [
      { propertyRef: "prop-a", day: "2027-02-10", minor: 8_000_000n, related: false },
      { propertyRef: "prop-b", day: "2027-07-10", minor: 4_000_000n, related: true },
    ];

    const unverified = rentalTax(2027, mixedRows, false);
    expect(unverified.complete).toBe(false);
    expect(unverified.value).toBeNull();
    expect(unverified.missing).toContain("unverified_mixed_related_excess_split");

    // Chronologically verified split: first 80k unrelated + 20k related fit in 100k @ 8.5% = 850_000n,
    // remaining 20k related excess @ 15% = 300_000n -> total 1_150_000n.
    const chronoVerified = rentalTax(2027, mixedRows, false, {
      verifiedMixedExcessSplit: true,
    });
    expect(chronoVerified.complete).toBe(true);
    expect(chronoVerified.value?.tax).toBe(1_150_000n);

    // Explicit verified related excess (e.g., 10k related excess @ 15% + 10k unrelated excess @ 12.5%):
    // 850_000 + 150_000 + 125_000 = 1_125_000n
    const explicitVerified = rentalTax(2027, mixedRows, false, {
      verifiedRelatedExcessMinor: 1_000_000n,
    });
    expect(explicitVerified.complete).toBe(true);
    expect(explicitVerified.value?.tax).toBe(1_125_000n);
    expect(
      explicitVerified.value!.byProperty["prop-a"]! +
        explicitVerified.value!.byProperty["prop-b"]!,
    ).toBe(1_125_000n);

    // Same-day tie straddling threshold cannot be resolved chronologically without explicit split
    const sameDayTie = rentalTax(
      2027,
      [
        { propertyRef: "prop-a", day: "2027-05-01", minor: 6_000_000n, related: false },
        { propertyRef: "prop-b", day: "2027-05-01", minor: 6_000_000n, related: true },
      ],
      false,
      { verifiedMixedExcessSplit: true },
    );
    expect(sameDayTie.complete).toBe(false);
    expect(sameDayTie.value).toBeNull();
    expect(sameDayTie.missing).toContain("unverified_mixed_related_excess_split");
  });

  it("marks unverified tax years (<2023 or >2027) as incomplete with explicit missing reason", () => {
    const future = rentalTax(
      2028,
      [{ propertyRef: "prop-a", day: "2028-03-01", minor: 5_000_000n, related: false }],
      false,
    );
    expect(future.complete).toBe(false);
    expect(future.value).toBeNull();
    expect(future.missing).toContain("unverified_tax_year_rules:2028");
  });

  it("rejects reserved JS prototype keys (__proto__, constructor, prototype) in propertyRef (M14)", () => {
    for (const badKey of ["__proto__", "constructor", "prototype"]) {
      try {
        rentalTax(
          2026,
          [{ propertyRef: badKey, day: "2026-03-01", minor: 100_000n, related: false }],
          false,
        );
        expect.unreachable(`Expected ValidationError for reserved key ${badKey}`);
      } catch (err) {
        expect(err).toMatchObject({ code: "INVALID_PROPERTY_REF" });
      }
    }
  });

  it("ignores rows outside the target calendar year and allocates deterministically across fixtures", () => {
    for (const tc of rentalTaxFixture.cases) {
      const rows: RentalRevenue[] = tc.rows.map((r) => ({
        propertyRef: r.propertyRef,
        day: r.day,
        minor: BigInt(r.minor),
        related: r.related,
      }));
      const res = rentalTax(tc.year, rows, tc.jointElection);
      expect(res.complete).toBe(tc.expectedComplete);
      if (tc.expectedTax === null) {
        expect(res.value).toBeNull();
      } else {
        expect(res.value?.tax).toBe(BigInt(tc.expectedTax));
        const expectedByProp: Record<string, bigint> = {};
        for (const [k, v] of Object.entries(tc.expectedByProperty ?? {})) {
          expectedByProp[k] = BigInt(v);
        }
        expect(res.value?.byProperty).toEqual(expectedByProp);
      }
      for (const m of tc.expectedMissing ?? []) {
        expect(res.missing).toContain(m);
      }
    }
  });
});

describe("M3v2-32 · Rental Tax API, Privacy Isolation, RLS, Audit & Archive Round-Trip", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let storageDir: string;
  let storage: DocumentStorageBackend;
  let keyring: KekKeyring;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let testNow = "2027-12-31T20:00:00.000Z";

  beforeAll(async () => {
    db = await createTestDatabase();
    const freshUrl = await db.createFreshDatabase();
    const res = await migrate({ connectionString: freshUrl });
    expect(res.appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(res.appliedVersions).toContain(51);

    adminPool = db.createPool(freshUrl);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], freshUrl),
    );

    storageDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-rental-tax-test-"),
    );
    storage = createDiskStorageBackend(path.join(storageDir, "docs"));
    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    const authOptions: AuthOptions = {
      secret: "test-auth-secret-tresorium-rental-tax-2026-32b",
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
      keyring,
    };

    app = await buildServer({
      logger: false,
      databaseUrl: freshUrl,
      scopePool: appPool,
      staticDir: false,
      authOptions,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(storageDir, "buf"),
      rateLimit: false,
      jobs: false,
      now: () => testNow,
    });
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (storageDir) {
      await fs.rm(storageDir, { recursive: true, force: true });
    }
  }, 60_000);

  async function enableModules(
    user: {
      jar: CookieJar;
      csrfToken: string;
      workspaceId: string;
    },
    modules: readonly string[],
  ): Promise<void> {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": user.workspaceId,
        "idempotency-key": `mod-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: [...modules] },
    });
    expect(res.statusCode).toBe(200);
  }

  async function createFamilyWithPartner(
    owner: Awaited<ReturnType<typeof signupAndLogin>>,
    partner: Awaited<ReturnType<typeof signupAndLogin>>,
    partnerEmail: string,
  ): Promise<string> {
    const famRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "Rodzina Podatki Najmu",
        kind: "household",
        country: "PL",
        baseCurrency: "PLN",
      },
    });
    expect(famRes.statusCode).toBe(201);
    const familyWsId = (famRes.json() as { workspace: { id: string } })
      .workspace.id;

    await enableModules(
      { jar: owner.jar, csrfToken: owner.csrfToken, workspaceId: familyWsId },
      ["household", "investments_net_worth", "asset_costs"],
    );

    const invRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": familyWsId,
        "content-type": "application/json",
      },
      payload: { email: partnerEmail, role: "member" },
    });
    expect(invRes.statusCode).toBe(201);
    const inviteToken = (invRes.json() as { token: string }).token;

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin: ORIGIN,
        cookie: partner.jar.header(),
        "x-csrf-token": partner.csrfToken,
        "content-type": "application/json",
      },
      payload: { token: inviteToken },
    });
    expect(accRes.statusCode).toBe(200);

    return familyWsId;
  }

  async function seedRentalPropertyWithCashflows(params: {
    user: Awaited<ReturnType<typeof signupAndLogin>>;
    workspaceId: string;
    visibility: "private" | "shared";
    name: string;
    rentMinor: string;
    bookedOn: string;
    depositMinor?: string;
    passThroughMinor?: string;
    passThroughConfirmed?: boolean;
    renovationMinor?: string;
    loanInstallmentMinor?: string;
  }): Promise<{
    readonly propertyId: string;
    readonly accountId: string;
    readonly dueId: string;
  }> {
    const hdrs = {
      origin: ORIGIN,
      cookie: params.user.jar.header(),
      "x-csrf-token": params.user.csrfToken,
      "x-workspace-id": params.workspaceId,
      "content-type": "application/json",
    };

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: { ...hdrs, "idempotency-key": `acc-${crypto.randomUUID()}` },
      payload: {
        name: `Bank ${params.name}`,
        kind: "checking",
        currency: "PLN",
        visibility: params.visibility,
        openingBalanceMinor: "10000000",
        openingBalanceOn: "2024-01-01",
      },
    });
    expect(accRes.statusCode, accRes.body).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    const propRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: { ...hdrs, "idempotency-key": `prop-${crypto.randomUUID()}` },
      payload: {
        name: params.name,
        assetKind: "real_estate",
        currency: "PLN",
        acquiredOn: "2024-01-01",
        acquisitionCostMinor: "50000000",
        visibility: params.visibility,
      },
    });
    expect(propRes.statusCode, propRes.body).toBe(201);
    const propertyId = (propRes.json() as { property: { id: string } }).property
      .id;

    const propCostsGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${propertyId}/costs?from=2024-01-01&to=2027-01-01`,
      headers: {
        origin: ORIGIN,
        cookie: params.user.jar.header(),
        "x-workspace-id": params.workspaceId,
      },
    });
    expect(propCostsGet.statusCode, propCostsGet.body).toBe(200);
    const propRev = (propCostsGet.json() as { propertyRevision: string })
      .propertyRevision;

    const usageRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${propertyId}/usage`,
      headers: { ...hdrs, "idempotency-key": `usg-${crypto.randomUUID()}` },
      payload: {
        revision: propRev,
        usagePeriods: [{ fromDay: "2024-01-01", toDay: null, kind: "rent" }],
        ownershipPeriods: [
          { fromDay: "2024-01-01", toDay: null, shareN: "1", shareD: "1" },
        ],
      },
    });
    expect(usageRes.statusCode, usageRes.body).toBe(200);
    const usageId = (
      usageRes.json() as { usagePeriods: Array<{ id: string }> }
    ).usagePeriods[0]!.id;

    const dueRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propertyId}/rent/dues`,
      headers: { ...hdrs, "idempotency-key": `due-${crypto.randomUUID()}` },
      payload: {
        usageId,
        dueOn: params.bookedOn,
        minor: params.rentMinor,
        currency: "PLN",
      },
    });
    expect(dueRes.statusCode, dueRes.body).toBe(201);
    const dueId = (dueRes.json() as { due: { id: string } }).due.id;

    const rentTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: { ...hdrs, "idempotency-key": `tx-${crypto.randomUUID()}` },
      payload: {
        accountId,
        bookedOn: params.bookedOn,
        amountMinor: params.rentMinor,
        payee: "Tenant",
        title: `Rent ${params.name}`,
      },
    });
    expect(rentTxRes.statusCode, rentTxRes.body).toBe(201);
    const rentTxId = (rentTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    const rcptRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propertyId}/rent/receipts`,
      headers: { ...hdrs, "idempotency-key": `rcpt-${crypto.randomUUID()}` },
      payload: {
        dueId,
        transactionId: rentTxId,
        minor: params.rentMinor,
        classification: "rent",
        confirmed: true,
      },
    });
    expect(rcptRes.statusCode, rcptRes.body).toBe(201);

    if (params.depositMinor) {
      const depTxRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: { ...hdrs, "idempotency-key": `dtx-${crypto.randomUUID()}` },
        payload: {
          accountId,
          bookedOn: params.bookedOn,
          amountMinor: params.depositMinor,
          payee: "Tenant",
          title: "Kaucja zwrotna",
        },
      });
      expect(depTxRes.statusCode, depTxRes.body).toBe(201);
      const depTxId = (depTxRes.json() as { transaction: { id: string } })
        .transaction.id;

      const depRes = await app.inject({
        method: "POST",
        url: `/api/v1/assets/${propertyId}/rent/deposits`,
        headers: { ...hdrs, "idempotency-key": `dep-${crypto.randomUUID()}` },
        payload: {
          kind: "received",
          minor: params.depositMinor,
          currency: "PLN",
          transactionId: depTxId,
        },
      });
      expect(depRes.statusCode, depRes.body).toBe(201);
    }

    if (params.passThroughMinor) {
      const ptTxRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: { ...hdrs, "idempotency-key": `ptx-${crypto.randomUUID()}` },
        payload: {
          accountId,
          bookedOn: params.bookedOn,
          amountMinor: params.passThroughMinor,
          payee: "Tenant",
          title: "Media refaktura",
        },
      });
      expect(ptTxRes.statusCode, ptTxRes.body).toBe(201);
      const ptTxId = (ptTxRes.json() as { transaction: { id: string } })
        .transaction.id;

      const ptRes = await app.inject({
        method: "POST",
        url: `/api/v1/assets/${propertyId}/rent/receipts`,
        headers: { ...hdrs, "idempotency-key": `pt-${crypto.randomUUID()}` },
        payload: {
          dueId,
          transactionId: ptTxId,
          minor: params.passThroughMinor,
          classification: "pass_through",
          confirmed: params.passThroughConfirmed ?? true,
        },
      });
      expect(ptRes.statusCode, ptRes.body).toBe(201);
    }

    if (params.renovationMinor) {
      const renTxRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: { ...hdrs, "idempotency-key": `rtx-${crypto.randomUUID()}` },
        payload: {
          accountId,
          bookedOn: params.bookedOn,
          amountMinor: `-${params.renovationMinor}`,
          payee: "Ekipa Remontowa",
          title: "Remont łazienki",
        },
      });
      expect(renTxRes.statusCode, renTxRes.body).toBe(201);
      const renTx = (
        renTxRes.json() as { transaction: { id: string; revision: string } }
      ).transaction;

      const partRes = await app.inject({
        method: "PUT",
        url: `/api/v1/transactions/${renTx.id}/asset-parts`,
        headers: { ...hdrs, "idempotency-key": `rpart-${crypto.randomUUID()}` },
        payload: {
          revision: renTx.revision,
          parts: [
            {
              assetId: propertyId,
              kind: "renovation",
              minor: params.renovationMinor,
            },
          ],
        },
      });
      expect(partRes.statusCode, partRes.body).toBe(200);
    }

    if (params.loanInstallmentMinor) {
      const loanRes = await app.inject({
        method: "POST",
        url: "/api/v1/assets/loans",
        headers: { ...hdrs, "idempotency-key": `loan-${crypto.randomUUID()}` },
        payload: {
          name: "Kredyt hipoteczny",
          loanKind: "mortgage",
          currency: "PLN",
          principalMinor: "30000000",
          annualRateBps: 700,
          termMonths: 240,
          prepaymentMode: "shorten",
          scheduledPaymentMinor: params.loanInstallmentMinor,
          startedOn: "2024-01-01",
          propertyId,
          visibility: params.visibility,
        },
      });
      expect(loanRes.statusCode, loanRes.body).toBe(201);
      const loanId = (loanRes.json() as { loan: { id: string } }).loan.id;

      const instRes = await app.inject({
        method: "POST",
        url: `/api/v1/assets/loans/${loanId}/installments`,
        headers: { ...hdrs, "idempotency-key": `inst-${crypto.randomUUID()}` },
        payload: {
          paidOn: params.bookedOn,
          paymentMinor: params.loanInstallmentMinor,
        },
      });
      expect(instRes.statusCode, instRes.body).toBe(201);
    }

    return { propertyId, accountId, dueId };
  }

  it("allocates one threshold per taxpayer/year, excludes deposits/pass-through/renovations/loans, enforces private RLS & shared ours zero-leakage, logs audit, and round-trips export/restore", async () => {
    const alice = await signupAndLogin(
      app,
      adminPool,
      "alice-rental-tax@example.com",
      "Alice Landlord",
    );
    const bob = await signupAndLogin(
      app,
      adminPool,
      "bob-rental-tax@example.com",
      "Bob Partner",
    );

    const familyWsId = await createFamilyWithPartner(
      alice,
      bob,
      "bob-rental-tax@example.com",
    );

    // 1. Seed two private properties for Alice (60k + 60k) + deposit + confirmed pass-through + renovation + mortgage installment
    const propA = await seedRentalPropertyWithCashflows({
      user: alice,
      workspaceId: familyWsId,
      visibility: "private",
      name: "Kawalerka A",
      rentMinor: "6000000",
      bookedOn: "2026-04-15",
      depositMinor: "400000",
      passThroughMinor: "150000",
      passThroughConfirmed: true,
      renovationMinor: "500000",
      loanInstallmentMinor: "300000",
    });
    const propB = await seedRentalPropertyWithCashflows({
      user: alice,
      workspaceId: familyWsId,
      visibility: "private",
      name: "Mieszkanie B",
      rentMinor: "6000000",
      bookedOn: "2026-09-15",
    });

    // Also seed a shared family property to prove `view=ours` NEVER leaks private tax data
    const sharedProp = await seedRentalPropertyWithCashflows({
      user: alice,
      workspaceId: familyWsId,
      visibility: "shared",
      name: "Wspólny Lokal",
      rentMinor: "2000000",
      bookedOn: "2026-05-10",
    });

    // 2. GET /api/v1/rental-tax/2026 as Alice -> 1100000n total, 550000n per property
    // Deposit (400k), confirmed pass-through (150k), renovation (500k), and loan (300k) MUST NOT change tax base!
    const get2026 = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-workspace-id": familyWsId,
      },
    });
    expect(get2026.statusCode).toBe(200);
    const body2026 = get2026.json() as {
      year: number;
      ruleVersion: string;
      thresholdMinor: string;
      totalQualifiedRevenueMinor: string;
      allocationMethod: string;
      legalSources: Array<{ url: string }>;
      report: {
        complete: boolean;
        missing: string[];
        value: { tax: string; byProperty: Record<string, string> } | null;
      };
    };
    expect(body2026.year).toBe(2026);
    expect(body2026.ruleVersion).toBe("pl-rental-ryczalt-2026.1");
    expect(body2026.thresholdMinor).toBe("10000000");
    expect(body2026.totalQualifiedRevenueMinor).toBe("12000000");
    expect(body2026.allocationMethod).toBe(
      "proportional_to_qualified_revenue_largest_remainder",
    );
    expect(
      body2026.legalSources.some((s) =>
        s.url.includes("podatki.gov.pl/podatki-osobiste/pit"),
      ),
    ).toBe(true);
    expect(body2026.report.complete).toBe(true);
    expect(body2026.report.value?.tax).toBe("1100000");
    expect(body2026.report.value?.byProperty[propA.propertyId]).toBe("550000");
    expect(body2026.report.value?.byProperty[propB.propertyId]).toBe("550000");

    // 3. Reject maritalElection=true without BOTH confirmations, and reject missing expectedRevision (I2)
    const missingRev = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": familyWsId,
        "idempotency-key": `rt-norev-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
      },
    });
    expect(missingRev.statusCode).toBe(422);

    const wrongInitialRev = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": familyWsId,
        "idempotency-key": `rt-wronginit-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: "1",
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
      },
    });
    expect(wrongInitialRev.statusCode).toBe(409);
    expect((wrongInitialRev.json() as { code: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    const badMarital = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": familyWsId,
        "idempotency-key": `rt-bad-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: "0",
        maritalElection: true,
        maritalCommunityConfirmed: true,
        statementFiledConfirmed: false,
      },
    });
    expect(badMarital.statusCode).toBe(422);

    // 4. PUT /api/v1/rental-tax/2026 with confirmed marital election -> 1020000n (510000n each) + audit event
    const putMarital = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": familyWsId,
        "idempotency-key": `rt-ok-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: "0",
        maritalElection: true,
        maritalCommunityConfirmed: true,
        statementFiledConfirmed: true,
        evidence: "Oświadczenie małżonków złożone w US 2026-01-15",
      },
    });
    expect(putMarital.statusCode, putMarital.body).toBe(200);
    const bodyMarital = putMarital.json() as {
      thresholdMinor: string;
      profile: { revision: string; maritalElection: boolean; evidence: string | null };
      report: {
        complete: boolean;
        value: { tax: string; byProperty: Record<string, string> } | null;
      };
    };
    expect(bodyMarital.thresholdMinor).toBe("20000000");
    expect(bodyMarital.profile.maritalElection).toBe(true);
    expect(bodyMarital.report.complete).toBe(true);
    expect(bodyMarital.report.value?.tax).toBe("1020000");
    expect(bodyMarital.report.value?.byProperty[propA.propertyId]).toBe("510000");
    expect(bodyMarital.report.value?.byProperty[propB.propertyId]).toBe("510000");

    // Verify audit event logged
    const auditRes = await adminPool.query<{ action: string; actor_user_id: string }>(
      `SELECT action, actor_user_id
       FROM public.audit_events
       WHERE action = $1::text AND actor_user_id = $2::uuid`,
      [AUDIT_ACTIONS.TAX_RENTAL_PROFILE_UPSERT, alice.userId],
    );
    expect(auditRes.rows.length).toBeGreaterThanOrEqual(1);

    // Stale expectedRevision & "0" against existing profile both rejected with 409 REVISION_CONFLICT (I2)
    const zeroOnExisting = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": familyWsId,
        "idempotency-key": `rt-zero-exist-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: "0",
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
      },
    });
    expect(zeroOnExisting.statusCode).toBe(409);
    expect((zeroOnExisting.json() as { code: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    const staleRev = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": familyWsId,
        "idempotency-key": `rt-stale-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        expectedRevision: "999",
      },
    });
    expect(staleRev.statusCode).toBe(409);

    // Card secret in evidence rejected (422)
    const cardSecretRes = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": familyWsId,
        "idempotency-key": `rt-pan-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: bodyMarital.profile.revision,
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        evidence: "Card 4532-0151-1283-0366 CVV 123",
      },
    });
    expect(cardSecretRes.statusCode).toBe(422);

    // 5. 2027 related-party rental via external private rental_tax_inputs -> 1150000n (575000n each)
    const put2027 = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2027",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": familyWsId,
        "idempotency-key": `rt-2027-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: "0",
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        inputs: [
          {
            propertyRef: "ext-rel-1",
            day: "2027-03-01",
            eligibleMinor: "6000000",
            related: true,
            confirmed: true,
            notes: "Najem spółce powiązanej 1",
          },
          {
            propertyRef: "ext-rel-2",
            day: "2027-08-01",
            eligibleMinor: "6000000",
            related: true,
            confirmed: true,
            notes: "Najem spółce powiązanej 2",
          },
        ],
      },
    });
    expect(put2027.statusCode, put2027.body).toBe(200);
    const body2027 = put2027.json() as {
      ruleVersion: string;
      profile: { revision: string };
      report: {
        complete: boolean;
        value: { tax: string; byProperty: Record<string, string> } | null;
      };
    };
    expect(body2027.ruleVersion).toBe("pl-rental-ryczalt-2027.1");
    expect(body2027.report.complete).toBe(true);
    expect(body2027.report.value?.tax).toBe("1150000");
    expect(body2027.report.value?.byProperty).toEqual({
      "ext-rel-1": "575000",
      "ext-rel-2": "575000",
    });

    // 6. Unconfirmed rental_tax_input -> complete: false with explicit missing reason
    const putUnconfirmedInput = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2027",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": familyWsId,
        "idempotency-key": `rt-2027-unconf-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: body2027.profile.revision,
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        inputs: [
          {
            propertyRef: "ext-rel-1",
            day: "2027-03-01",
            eligibleMinor: "6000000",
            related: true,
            confirmed: false,
          },
        ],
      },
    });
    expect(putUnconfirmedInput.statusCode, putUnconfirmedInput.body).toBe(200);
    const bodyUnconf = putUnconfirmedInput.json() as {
      unconfirmedInputsCount: number;
      report: { complete: boolean; missing: string[] };
    };
    expect(bodyUnconf.unconfirmedInputsCount).toBe(1);
    expect(bodyUnconf.report.complete).toBe(false);
    expect(bodyUnconf.report.missing).toContain("unconfirmed_rental_tax_input");

    // 7. Partner RLS isolation: Bob records his own private profile & input;
    // Alice (even as workspace owner!) sees ZERO of Bob's rows and Bob sees ZERO of Alice's rows!
    const bobPut = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: bob.jar.header(),
        "x-csrf-token": bob.csrfToken,
        "x-workspace-id": familyWsId,
        "idempotency-key": `bob-rt-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: "0",
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        evidence: "Bob private note",
        inputs: [
          {
            propertyRef: "bob-secret-flat",
            day: "2026-06-01",
            eligibleMinor: "1000000",
            related: false,
            confirmed: true,
          },
        ],
      },
    });
    expect(bobPut.statusCode).toBe(200);
    const bobBody = bobPut.json() as {
      totalQualifiedRevenueMinor: string;
      report: { value: { tax: string; byProperty: Record<string, string> } | null };
    };
    expect(bobBody.totalQualifiedRevenueMinor).toBe("1000000");
    expect(bobBody.report.value?.tax).toBe("85000");
    expect(bobBody.report.value?.byProperty).toEqual({
      "bob-secret-flat": "85000",
    });

    // Direct RLS check: Alice (workspace owner) queries rental_tax_profiles & rental_tax_inputs -> ZERO Bob rows
    await withScope(
      { workspace_id: familyWsId, user_id: alice.userId, role: "owner" },
      async (tx) => {
        const profRows = await tx.client.query<{ owner_user_id: string }>(
          "SELECT owner_user_id FROM public.rental_tax_profiles",
        );
        expect(profRows.rows.every((r) => r.owner_user_id === alice.userId)).toBe(
          true,
        );
        const inpRows = await tx.client.query<{
          owner_user_id: string;
          property_ref: string;
        }>("SELECT owner_user_id, property_ref FROM public.rental_tax_inputs");
        expect(inpRows.rows.every((r) => r.owner_user_id === alice.userId)).toBe(
          true,
        );
        expect(inpRows.rows.some((r) => r.property_ref === "bob-secret-flat")).toBe(
          false,
        );
      },
      { pool: appPool },
    );

    // 8. Shared report (`view=ours`) contains ZERO private taxpayer tax data
    const oursSharedRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${sharedProp.propertyId}/rent?from=2026-01-01&to=2027-01-01&view=ours`,
      headers: {
        origin: ORIGIN,
        cookie: bob.jar.header(),
        "x-workspace-id": familyWsId,
      },
    });
    expect(oursSharedRes.statusCode).toBe(200);
    const oursJsonStr = oursSharedRes.body;
    expect(oursJsonStr).not.toContain("maritalElection");
    expect(oursJsonStr).not.toContain("thresholdMinor");
    expect(oursJsonStr).not.toContain("byProperty");
    expect(oursJsonStr).not.toContain("Oświadczenie małżonków");
    expect(oursJsonStr).not.toContain("ext-rel-1");
    expect(oursJsonStr).not.toContain("bob-secret-flat");
    expect(oursJsonStr).not.toContain(propA.propertyId);

    // Querying a private property with view=ours returns 404
    const oursPrivRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${propA.propertyId}/rent?from=2026-01-01&to=2027-01-01&view=ours`,
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-workspace-id": familyWsId,
      },
    });
    expect(oursPrivRes.statusCode).toBe(404);

    // 9. Unconfirmed pass-through utilities receipt on Alice's property -> GET /rental-tax/2026 marks partial
    await seedRentalPropertyWithCashflows({
      user: alice,
      workspaceId: familyWsId,
      visibility: "private",
      name: "Lokal C z niepotwierdzonymi mediami",
      rentMinor: "100000",
      bookedOn: "2026-11-01",
      passThroughMinor: "50000",
      passThroughConfirmed: false,
    });
    const get2026Partial = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-workspace-id": familyWsId,
      },
    });
    expect(get2026Partial.statusCode).toBe(200);
    const bodyPartial = get2026Partial.json() as {
      unconfirmedReceiptsCount: number;
      report: { complete: boolean; missing: string[] };
    };
    expect(bodyPartial.unconfirmedReceiptsCount).toBe(1);
    expect(bodyPartial.report.complete).toBe(false);
    expect(bodyPartial.report.missing).toContain(
      "unconfirmed_utilities_classification",
    );

    // 10. PAT -> 403 on GET & PUT /rental-tax/:year
    const patCreate = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": familyWsId,
        "content-type": "application/json",
      },
      payload: {
        name: "Rental Tax PAT",
        scopes: ["read:finance", "write:transactions"],
        expiresInDays: 7,
      },
    });
    expect(patCreate.statusCode).toBe(201);
    const patSecret = (patCreate.json() as { token: string }).token;

    const patGet = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        authorization: `Bearer ${patSecret}`,
        "x-workspace-id": familyWsId,
      },
    });
    expect(patGet.statusCode).toBe(403);

    const patPut = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: {
        authorization: `Bearer ${patSecret}`,
        "x-workspace-id": familyWsId,
        "idempotency-key": `pat-rt-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: "0",
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
      },
    });
    expect(patPut.statusCode).toBe(403);

    // 11. Export & restore round-trip preserves Alice's private rental tax profiles & inputs (zero Bob rows)
    const exportedChunks: Buffer[] = [];
    const aliceFamilyCtx: Ctx = {
      workspace_id: familyWsId,
      user_id: alice.userId,
      role: "owner",
    };
    for await (const chunk of exportAll(aliceFamilyCtx, {
      pool: appPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(storageDir, "buf"),
    })) {
      exportedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const zipBuffer = Buffer.concat(exportedChunks);

    const restoreUser = await signupAndLogin(
      app,
      adminPool,
      "restore-rental-tax@example.com",
      "Restore User",
    );
    const restoreHouseholdRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: restoreUser.jar.header(),
        "x-csrf-token": restoreUser.csrfToken,
        "x-workspace-id": restoreUser.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "Restored Household",
        kind: "household",
        country: "PL",
        baseCurrency: "PLN",
      },
    });
    expect(restoreHouseholdRes.statusCode).toBe(201);
    const restoreHouseholdWsId = (
      restoreHouseholdRes.json() as { workspace: { id: string } }
    ).workspace.id;
    await enableModules(
      {
        jar: restoreUser.jar,
        csrfToken: restoreUser.csrfToken,
        workspaceId: restoreHouseholdWsId,
      },
      ["household", "investments_net_worth", "asset_costs"],
    );
    const restoreCtx: Ctx = {
      workspace_id: restoreHouseholdWsId,
      user_id: restoreUser.userId,
      role: "owner",
    };

    const plan = await planRestore(restoreCtx, zipBuffer, {
      pool: appPool,
      includeShared: true,
    });
    await withScope(
      restoreCtx,
      (tx) =>
        restoreArchive(tx, restoreCtx, zipBuffer, plan.digest, {
          keyring,
          documentStorage: storage,
          includeShared: true,
        }),
      { pool: appPool },
    );

    const restored2026 = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: restoreUser.jar.header(),
        "x-workspace-id": restoreHouseholdWsId,
      },
    });
    expect(restored2026.statusCode).toBe(200);
    const restoredBody = restored2026.json() as {
      profile: { maritalElection: boolean; evidence: string | null };
      inputs: Array<{ propertyRef: string }>;
    };
    expect(restoredBody.profile.maritalElection).toBe(true);
    expect(restoredBody.profile.evidence).toBe(
      "Oświadczenie małżonków złożone w US 2026-01-15",
    );
    expect(
      restoredBody.inputs.some((i) => i.propertyRef === "bob-secret-flat"),
    ).toBe(false);

    // Also verify restored 2027 inputs contain Alice's ext-rel-1 (and zero Bob rows)
    const restored2027 = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2027",
      headers: {
        origin: ORIGIN,
        cookie: restoreUser.jar.header(),
        "x-workspace-id": restoreHouseholdWsId,
      },
    });
    expect(restored2027.statusCode).toBe(200);
    const restored2027Body = restored2027.json() as {
      inputs: Array<{ propertyRef: string }>;
    };
    expect(
      restored2027Body.inputs.some((i) => i.propertyRef === "ext-rel-1"),
    ).toBe(true);
    expect(
      restored2027Body.inputs.some((i) => i.propertyRef === "bob-secret-flat"),
    ).toBe(false);

    // 12. Disabled asset_costs -> 403 MODULE_DISABLED on GET & PUT /rental-tax/:year
    await enableModules(
      { jar: alice.jar, csrfToken: alice.csrfToken, workspaceId: familyWsId },
      ["investments_net_worth"],
    );
    const disabledGet = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-workspace-id": familyWsId,
      },
    });
    expect(disabledGet.statusCode).toBe(403);

    const disabledPut = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": familyWsId,
        "idempotency-key": `dis-rt-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: bodyMarital.profile.revision,
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
      },
    });
    expect(disabledPut.statusCode).toBe(403);

    // 13. EN/PL assetCosts locale parity
    assertM3v2Namespaces();
  }, 120_000);

  it("converts foreign-currency rent receipts strictly via preceding-business-day NBP Table A (art. 11a) without same-day or ECB fallback", async () => {
    const fxUser = await signupAndLogin(
      app,
      adminPool,
      "fx-art11a-rental@example.com",
      "FX Landlord",
    );
    await enableModules(fxUser, ["investments_net_worth", "asset_costs"]);

    const hdrs = {
      origin: ORIGIN,
      cookie: fxUser.jar.header(),
      "x-csrf-token": fxUser.csrfToken,
      "x-workspace-id": fxUser.workspaceId,
      "content-type": "application/json",
    };

    // Create EUR checking account & EUR real-estate property
    const eurAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: { ...hdrs, "idempotency-key": `eur-acc-${crypto.randomUUID()}` },
      payload: {
        name: "EUR Rental Bank",
        kind: "checking",
        currency: "EUR",
        visibility: "private",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(eurAccRes.statusCode, eurAccRes.body).toBe(201);
    const eurAccountId = (eurAccRes.json() as { account: { id: string } })
      .account.id;

    const eurPropRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: { ...hdrs, "idempotency-key": `eur-prop-${crypto.randomUUID()}` },
      payload: {
        name: "Apartament EUR",
        assetKind: "real_estate",
        currency: "EUR",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "20000000",
        visibility: "private",
      },
    });
    expect(eurPropRes.statusCode, eurPropRes.body).toBe(201);
    const eurPropId = (eurPropRes.json() as { property: { id: string } })
      .property.id;

    const costsGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${eurPropId}/costs?from=2026-01-01&to=2027-01-01`,
      headers: {
        origin: ORIGIN,
        cookie: fxUser.jar.header(),
        "x-workspace-id": fxUser.workspaceId,
      },
    });
    expect(costsGet.statusCode, costsGet.body).toBe(200);
    const propRev = (costsGet.json() as { propertyRevision: string })
      .propertyRevision;

    const usageRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${eurPropId}/usage`,
      headers: { ...hdrs, "idempotency-key": `eur-usg-${crypto.randomUUID()}` },
      payload: {
        revision: propRev,
        usagePeriods: [{ fromDay: "2026-01-01", toDay: null, kind: "rent" }],
      },
    });
    expect(usageRes.statusCode, usageRes.body).toBe(200);
    const usageId = (
      usageRes.json() as { usagePeriods: Array<{ id: string }> }
    ).usagePeriods[0]!.id;

    // Book €1,000.00 rent receipt on Monday 2026-05-11
    const dueRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${eurPropId}/rent/dues`,
      headers: { ...hdrs, "idempotency-key": `eur-due-${crypto.randomUUID()}` },
      payload: {
        usageId,
        dueOn: "2026-05-11",
        minor: "100000",
        currency: "EUR",
      },
    });
    expect(dueRes.statusCode, dueRes.body).toBe(201);
    const dueId = (dueRes.json() as { due: { id: string } }).due.id;

    const txRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: { ...hdrs, "idempotency-key": `eur-tx-${crypto.randomUUID()}` },
      payload: {
        accountId: eurAccountId,
        bookedOn: "2026-05-11",
        amountMinor: "100000",
        payee: "Tenant EU",
        title: "May EUR rent",
      },
    });
    expect(txRes.statusCode, txRes.body).toBe(201);
    const txId = (txRes.json() as { transaction: { id: string } }).transaction
      .id;

    const rcptRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${eurPropId}/rent/receipts`,
      headers: { ...hdrs, "idempotency-key": `eur-rcpt-${crypto.randomUUID()}` },
      payload: {
        dueId,
        transactionId: txId,
        minor: "100000",
        classification: "rent",
        confirmed: true,
      },
    });
    expect(rcptRes.statusCode, rcptRes.body).toBe(201);

    // Seed ONLY same-day nbp:a (2026-05-11 @ 4.50) AND preceding-day ecb:exr (2026-05-08 @ 4.30)
    await adminPool.query(
      `INSERT INTO public.market_quotes (
         instrument, currency, source, basis, interval, effective_day,
         quoted_at, value_n, value_d, is_current, revision
       )
       VALUES
         ('EUR', 'PLN', 'nbp:a', 'fixing', '1day', '2026-05-11', '2026-05-11T12:00:00Z', 450, 100, true, 1),
         ('EUR', 'PLN', 'ecb:exr', 'fixing', '1day', '2026-05-08', '2026-05-08T16:00:00Z', 430, 100, true, 1)`,
    );

    // Must block with missing_fx_rate (same-day nbp:a & ecb:exr fallback are forbidden under art. 11a)
    const missingFxRes = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: fxUser.jar.header(),
        "x-workspace-id": fxUser.workspaceId,
      },
    });
    expect(missingFxRes.statusCode, missingFxRes.body).toBe(200);
    const missingFxBody = missingFxRes.json() as {
      appliedFxRates: Array<{ effectiveDay: string; source: string }>;
      report: {
        complete: boolean;
        value: { tax: string; byProperty: Record<string, string> } | null;
        missing: string[];
      };
    };
    expect(missingFxBody.report.complete).toBe(false);
    expect(missingFxBody.report.value).toBeNull();
    expect(missingFxBody.report.missing).toContain("missing_fx_rate");
    expect(missingFxBody.report.missing).toContain("missing_fx:EUR/PLN");
    expect(missingFxBody.appliedFxRates).toEqual([]);

    // Now seed preceding business day nbp:a (Friday 2026-05-08 @ 4.25 PLN/EUR)
    await adminPool.query(
      `INSERT INTO public.market_quotes (
         instrument, currency, source, basis, interval, effective_day,
         quoted_at, value_n, value_d, is_current, revision
       )
       VALUES (
         'EUR', 'PLN', 'nbp:a', 'fixing', '1day', '2026-05-08',
         '2026-05-08T12:00:00Z', 425, 100, true, 1
       )`,
    );

    // Must resolve strictly 2026-05-08 nbp:a (4.25): 1000.00 EUR -> 4250.00 PLN -> 8.5% = 361.25 PLN (36125 gr)
    const okFxRes = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: fxUser.jar.header(),
        "x-workspace-id": fxUser.workspaceId,
      },
    });
    expect(okFxRes.statusCode, okFxRes.body).toBe(200);
    const okFxBody = okFxRes.json() as {
      totalQualifiedRevenueMinor: string;
      appliedFxRates: Array<{
        fromCurrency: string;
        toCurrency: string;
        day: string;
        source: string;
      }>;
      report: {
        complete: boolean;
        value: { tax: string; byProperty: Record<string, string> } | null;
        missing: string[];
      };
    };
    expect(okFxBody.report.complete).toBe(true);
    expect(okFxBody.report.missing).toEqual([]);
    expect(okFxBody.totalQualifiedRevenueMinor).toBe("425000");
    expect(okFxBody.report.value?.tax).toBe("36125");
    expect(okFxBody.report.value?.byProperty[eurPropId]).toBe("36125");
    expect(okFxBody.appliedFxRates).toHaveLength(1);
    expect(okFxBody.appliedFxRates[0]).toMatchObject({
      fromCurrency: "EUR",
      toCurrency: "PLN",
      day: "2026-05-08",
      source: "nbp:a",
    });

    // --- C2 regression (Codex exact scenario): Wednesday 2026-05-13 receipt,
    //     Monday 2026-05-11 nbp:a present, Tuesday 2026-05-12 nbp:a MISSING -> MUST fail closed! ---
    const wedDueRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${eurPropId}/rent/dues`,
      headers: { ...hdrs, "idempotency-key": `eur-wed-due-${crypto.randomUUID()}` },
      payload: {
        usageId,
        dueOn: "2026-05-13",
        minor: "100000",
        currency: "EUR",
      },
    });
    expect(wedDueRes.statusCode, wedDueRes.body).toBe(201);
    const wedDueId = (wedDueRes.json() as { due: { id: string } }).due.id;

    const wedTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: { ...hdrs, "idempotency-key": `eur-wed-tx-${crypto.randomUUID()}` },
      payload: {
        accountId: eurAccountId,
        bookedOn: "2026-05-13",
        amountMinor: "100000",
        payee: "Tenant EU",
        title: "Wed May 13 EUR rent",
      },
    });
    expect(wedTxRes.statusCode, wedTxRes.body).toBe(201);
    const wedTxId = (wedTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    const wedRcptRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${eurPropId}/rent/receipts`,
      headers: { ...hdrs, "idempotency-key": `eur-wed-rcpt-${crypto.randomUUID()}` },
      payload: {
        dueId: wedDueId,
        transactionId: wedTxId,
        minor: "100000",
        classification: "rent",
        confirmed: true,
      },
    });
    expect(wedRcptRes.statusCode, wedRcptRes.body).toBe(201);

    // Note: 2026-05-11 nbp:a @ 4.50 IS present in DB, while 2026-05-12 nbp:a is MISSING!
    const missingTueRes = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: fxUser.jar.header(),
        "x-workspace-id": fxUser.workspaceId,
      },
    });
    expect(missingTueRes.statusCode, missingTueRes.body).toBe(200);
    const missingTueBody = missingTueRes.json() as {
      report: { complete: boolean; value: unknown; missing: string[] };
    };
    expect(missingTueBody.report.complete).toBe(false);
    expect(missingTueBody.report.value).toBeNull();
    expect(missingTueBody.report.missing).toContain("missing_fx_rate");
    expect(missingTueBody.report.missing).toContain("missing_fx:EUR/PLN:2026-05-12");

    // Seed exact Tuesday 2026-05-12 nbp:a @ 4.20 PLN/EUR -> now complete: true!
    // Total revenue = 425,000 + 420,000 = 845,000 -> 8.5% = 71,825 gr
    await adminPool.query(
      `INSERT INTO public.market_quotes (
         instrument, currency, source, basis, interval, effective_day,
         quoted_at, value_n, value_d, is_current, revision
       )
       VALUES (
         'EUR', 'PLN', 'nbp:a', 'fixing', '1day', '2026-05-12',
         '2026-05-12T12:00:00Z', 420, 100, true, 1
       )`,
    );

    const okTueRes = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: fxUser.jar.header(),
        "x-workspace-id": fxUser.workspaceId,
      },
    });
    expect(okTueRes.statusCode, okTueRes.body).toBe(200);
    const okTueBody = okTueRes.json() as {
      totalQualifiedRevenueMinor: string;
      report: { complete: boolean; value: { tax: string } | null; missing: string[] };
    };
    expect(okTueBody.report.complete).toBe(true);
    expect(okTueBody.totalQualifiedRevenueMinor).toBe("845000");
    expect(okTueBody.report.value?.tax).toBe("71825");

    // Open (pending) market_gaps outage on 2026-05-12 MUST fail closed even if quote row exists!
    const gapIns = await adminPool.query<{ id: string }>(
      `INSERT INTO public.market_gaps (
         gap_kind, source, from_currency, to_currency, requested_day, mode, status
       )
       VALUES ('fx', 'nbp:a', 'EUR', 'PLN', '2026-05-12', 'tax', 'pending')
       RETURNING id`,
    );
    const gapId = gapIns.rows[0]!.id;

    const gapBlockedRes = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: fxUser.jar.header(),
        "x-workspace-id": fxUser.workspaceId,
      },
    });
    expect(gapBlockedRes.statusCode).toBe(200);
    const gapBlockedBody = gapBlockedRes.json() as {
      report: { complete: boolean; value: unknown; missing: string[] };
    };
    expect(gapBlockedBody.report.complete).toBe(false);
    expect(gapBlockedBody.report.value).toBeNull();
    expect(gapBlockedBody.report.missing).toContain("missing_fx:EUR/PLN:2026-05-12");

    // Resolve gap and verify Polish holiday (Jan 6 Epiphany): receipt on Wed 2026-01-07 -> requires exact 2026-01-05 fixing!
    await adminPool.query(
      "UPDATE public.market_gaps SET status = 'resolved' WHERE id = $1::uuid",
      [gapId],
    );
    const holDueRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${eurPropId}/rent/dues`,
      headers: { ...hdrs, "idempotency-key": `eur-hol-due-${crypto.randomUUID()}` },
      payload: {
        usageId,
        dueOn: "2026-01-07",
        minor: "100000",
        currency: "EUR",
      },
    });
    expect(holDueRes.statusCode, holDueRes.body).toBe(201);
    const holDueId = (holDueRes.json() as { due: { id: string } }).due.id;
    const holTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: { ...hdrs, "idempotency-key": `eur-hol-tx-${crypto.randomUUID()}` },
      payload: {
        accountId: eurAccountId,
        bookedOn: "2026-01-07",
        amountMinor: "100000",
        payee: "Tenant EU",
        title: "Post-Epiphany EUR rent",
      },
    });
    expect(holTxRes.statusCode, holTxRes.body).toBe(201);
    const holRcptRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${eurPropId}/rent/receipts`,
      headers: { ...hdrs, "idempotency-key": `eur-hol-rcpt-${crypto.randomUUID()}` },
      payload: {
        dueId: holDueId,
        transactionId: (holTxRes.json() as { transaction: { id: string } })
          .transaction.id,
        minor: "100000",
        classification: "rent",
        confirmed: true,
      },
    });
    expect(holRcptRes.statusCode, holRcptRes.body).toBe(201);

    const missingHolRes = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: fxUser.jar.header(),
        "x-workspace-id": fxUser.workspaceId,
      },
    });
    expect(missingHolRes.statusCode).toBe(200);
    expect(
      (missingHolRes.json() as { report: { missing: string[] } }).report.missing,
    ).toContain("missing_fx:EUR/PLN:2026-01-05");

    await adminPool.query(
      `INSERT INTO public.market_quotes (
         instrument, currency, source, basis, interval, effective_day,
         quoted_at, value_n, value_d, is_current, revision
       )
       VALUES (
         'EUR', 'PLN', 'nbp:a', 'fixing', '1day', '2026-01-05',
         '2026-01-05T12:00:00Z', 430, 100, true, 1
       )`,
    );
    const okHolRes = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: fxUser.jar.header(),
        "x-workspace-id": fxUser.workspaceId,
      },
    });
    expect(okHolRes.statusCode).toBe(200);
    const okHolBody = okHolRes.json() as {
      totalQualifiedRevenueMinor: string;
      report: { complete: boolean };
    };
    expect(okHolBody.report.complete).toBe(true);
    expect(okHolBody.totalQualifiedRevenueMinor).toBe("1275000");
  }, 60_000);

  it("enforces C1 (2027+ ledger receipts require confirmed related-party classification without duplicating revenue, round-trips export/restore) and I4 (excludes future-dated receipts & inputs past asOf)", async () => {
    const c1User = await signupAndLogin(
      app,
      adminPool,
      "c1-i4-rental-tax@example.com",
      "C1 I4 Landlord",
    );
    await enableModules(c1User, ["investments_net_worth", "asset_costs"]);

    // --- C1: 2027 120,000 PLN ledger rent without classification -> blocked; confirmed related: true -> 1150000n ---
    const prop2027 = await seedRentalPropertyWithCashflows({
      user: c1User,
      workspaceId: c1User.workspaceId,
      visibility: "private",
      name: "Lokal 2027 Powiazany",
      rentMinor: "12000000",
      bookedOn: "2027-04-15",
    });

    const unclassRes = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2027",
      headers: {
        origin: ORIGIN,
        cookie: c1User.jar.header(),
        "x-workspace-id": c1User.workspaceId,
      },
    });
    expect(unclassRes.statusCode, unclassRes.body).toBe(200);
    const unclassBody = unclassRes.json() as {
      report: { complete: boolean; value: unknown; missing: string[] };
    };
    expect(unclassBody.report.complete).toBe(false);
    expect(unclassBody.report.value).toBeNull();
    expect(unclassBody.report.missing).toContain(
      "unconfirmed_related_party_classification",
    );
    expect(unclassBody.report.missing).toContain(
      `unconfirmed_related_party_classification:${prop2027.propertyId}`,
    );

    // Unconfirmed classification still blocks
    const unconfClsPut = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2027",
      headers: {
        origin: ORIGIN,
        cookie: c1User.jar.header(),
        "x-csrf-token": c1User.csrfToken,
        "x-workspace-id": c1User.workspaceId,
        "idempotency-key": `c1-unconf-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: "0",
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        classifications: [
          { propertyRef: prop2027.propertyId, related: true, confirmed: false },
        ],
      },
    });
    expect(unconfClsPut.statusCode, unconfClsPut.body).toBe(200);
    const unconfClsBody = unconfClsPut.json() as {
      profile: { revision: string };
      report: { complete: boolean; value: unknown };
    };
    expect(unconfClsBody.report.complete).toBe(false);
    expect(unconfClsBody.report.value).toBeNull();

    // Confirm related: true WITHOUT duplicating revenue in inputs -> exact 1150000n (100k*8.5% + 20k*15%)!
    const confClsPut = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2027",
      headers: {
        origin: ORIGIN,
        cookie: c1User.jar.header(),
        "x-csrf-token": c1User.csrfToken,
        "x-workspace-id": c1User.workspaceId,
        "idempotency-key": `c1-conf-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: unconfClsBody.profile.revision,
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        classifications: [
          { propertyRef: prop2027.propertyId, related: true, confirmed: true },
        ],
      },
    });
    expect(confClsPut.statusCode, confClsPut.body).toBe(200);
    const confClsBody = confClsPut.json() as {
      totalQualifiedRevenueMinor: string;
      relatedRevenueMinor: string;
      classifications: Array<{ propertyRef: string; related: boolean; confirmed: boolean }>;
      report: {
        complete: boolean;
        value: { tax: string; byProperty: Record<string, string> } | null;
      };
    };
    expect(confClsBody.report.complete).toBe(true);
    expect(confClsBody.totalQualifiedRevenueMinor).toBe("12000000");
    expect(confClsBody.relatedRevenueMinor).toBe("12000000");
    expect(confClsBody.report.value?.tax).toBe("1150000");
    expect(confClsBody.report.value?.byProperty[prop2027.propertyId]).toBe(
      "1150000",
    );

    // Export + Restore round-trip remaps classification propertyRef UUID to restored property ID!
    const zipChunks: Buffer[] = [];
    for await (const chunk of exportAll(c1User.ctx, {
      pool: appPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(storageDir, "buf"),
    })) {
      zipChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const zipBuffer = Buffer.concat(zipChunks);

    const restorer = await signupAndLogin(
      app,
      adminPool,
      "c1-restorer@example.com",
      "C1 Restorer",
    );
    await enableModules(restorer, ["investments_net_worth", "asset_costs"]);
    const plan = await planRestore(restorer.ctx, zipBuffer, {
      pool: appPool,
      includeShared: true,
    });
    await withScope(
      restorer.ctx,
      (tx) =>
        restoreArchive(tx, restorer.ctx, zipBuffer, plan.digest, {
          keyring,
          documentStorage: storage,
          includeShared: true,
        }),
      { pool: appPool },
    );

    const restored2027 = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2027",
      headers: {
        origin: ORIGIN,
        cookie: restorer.jar.header(),
        "x-workspace-id": restorer.workspaceId,
      },
    });
    expect(restored2027.statusCode, restored2027.body).toBe(200);
    const restored2027Body = restored2027.json() as {
      classifications: Array<{ propertyRef: string; related: boolean; confirmed: boolean }>;
      report: { complete: boolean; value: { tax: string } | null };
    };
    expect(restored2027Body.classifications).toHaveLength(1);
    expect(restored2027Body.classifications[0]!.related).toBe(true);
    expect(restored2027Body.classifications[0]!.confirmed).toBe(true);
    expect(restored2027Body.classifications[0]!.propertyRef).not.toBe(
      prop2027.propertyId,
    );
    expect(restored2027Body.report.complete).toBe(true);
    expect(restored2027Body.report.value?.tax).toBe("1150000");

    // --- I4: Future-dated receipts & rental_tax_inputs past todayPl are excluded until that date ---
    const propI4 = await seedRentalPropertyWithCashflows({
      user: c1User,
      workspaceId: c1User.workspaceId,
      visibility: "private",
      name: "Lokal I4 Lookahead",
      rentMinor: "1000000",
      bookedOn: "2026-05-10",
    });

    // Book a second receipt on 2026-07-10 (future relative to 2026-06-15)
    const hdrs = {
      origin: ORIGIN,
      cookie: c1User.jar.header(),
      "x-csrf-token": c1User.csrfToken,
      "x-workspace-id": c1User.workspaceId,
      "content-type": "application/json",
    };
    const futTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: { ...hdrs, "idempotency-key": `i4-tx-${crypto.randomUUID()}` },
      payload: {
        accountId: propI4.accountId,
        bookedOn: "2026-07-10",
        amountMinor: "2000000",
        payee: "Tenant",
        title: "July rent",
      },
    });
    expect(futTxRes.statusCode).toBe(201);
    const futRcptRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propI4.propertyId}/rent/receipts`,
      headers: { ...hdrs, "idempotency-key": `i4-rcpt-${crypto.randomUUID()}` },
      payload: {
        dueId: propI4.dueId,
        transactionId: (futTxRes.json() as { transaction: { id: string } })
          .transaction.id,
        minor: "2000000",
        classification: "rent",
        confirmed: true,
      },
    });
    expect(futRcptRes.statusCode).toBe(201);

    // Save 2026 inputs: one on 2026-05-15 (500,000) and one on 2026-07-20 (3,000,000)
    const i4Put = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: { ...hdrs, "idempotency-key": `i4-put-${crypto.randomUUID()}` },
      payload: {
        expectedRevision: "0",
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        inputs: [
          {
            propertyRef: "ext-may",
            day: "2026-05-15",
            eligibleMinor: "500000",
            related: false,
            confirmed: true,
          },
          {
            propertyRef: "ext-jul",
            day: "2026-07-20",
            eligibleMinor: "3000000",
            related: false,
            confirmed: true,
          },
        ],
      },
    });
    expect(i4Put.statusCode, i4Put.body).toBe(200);

    try {
      testNow = "2026-06-15T12:00:00.000Z";
      const midYearRes = await app.inject({
        method: "GET",
        url: "/api/v1/rental-tax/2026",
        headers: {
          origin: ORIGIN,
          cookie: c1User.jar.header(),
          "x-workspace-id": c1User.workspaceId,
        },
      });
      expect(midYearRes.statusCode).toBe(200);
      const midYearBody = midYearRes.json() as {
        totalQualifiedRevenueMinor: string;
        report: { asOf: string; value: { tax: string } | null };
      };
      expect(midYearBody.report.asOf).toBe("2026-06-15");
      // Only May receipt (1,000,000) + May input (500,000) = 1,500,000; BOTH July items excluded!
      expect(midYearBody.totalQualifiedRevenueMinor).toBe("1500000");
      expect(midYearBody.report.value?.tax).toBe("127500");

      testNow = "2026-08-01T12:00:00.000Z";
      const augRes = await app.inject({
        method: "GET",
        url: "/api/v1/rental-tax/2026",
        headers: {
          origin: ORIGIN,
          cookie: c1User.jar.header(),
          "x-workspace-id": c1User.workspaceId,
        },
      });
      expect(augRes.statusCode).toBe(200);
      const augBody = augRes.json() as {
        totalQualifiedRevenueMinor: string;
        report: { asOf: string; value: { tax: string } | null };
      };
      expect(augBody.report.asOf).toBe("2026-08-01");
      // Now includes May + July receipt (3,000,000) + May + July inputs (3,500,000) = 6,500,000!
      expect(augBody.totalQualifiedRevenueMinor).toBe("6500000");
      expect(augBody.report.value?.tax).toBe("552500");
    } finally {
      testNow = "2027-12-31T20:00:00.000Z";
    }
  }, 90_000);

  it("rejects non-PL workspaces with 422 UNSUPPORTED_TAX_COUNTRY on GET and PUT /rental-tax/:year", async () => {
    const deUser = await signupAndLogin(
      app,
      adminPool,
      "de-rental-tax@example.com",
      "DE Owner",
    );

    const deWsRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: deUser.jar.header(),
        "x-csrf-token": deUser.csrfToken,
        "x-workspace-id": deUser.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "DE Household",
        kind: "household",
        country: "DE",
        baseCurrency: "EUR",
      },
    });
    expect(deWsRes.statusCode, deWsRes.body).toBe(201);
    const deWsId = (deWsRes.json() as { workspace: { id: string } }).workspace
      .id;

    await enableModules(
      { jar: deUser.jar, csrfToken: deUser.csrfToken, workspaceId: deWsId },
      ["investments_net_worth", "asset_costs"],
    );

    const getDe = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: deUser.jar.header(),
        "x-workspace-id": deWsId,
      },
    });
    expect(getDe.statusCode, getDe.body).toBe(422);
    expect((getDe.json() as { code: string }).code).toBe(
      "UNSUPPORTED_TAX_COUNTRY",
    );

    const putDe = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: {
        origin: ORIGIN,
        cookie: deUser.jar.header(),
        "x-csrf-token": deUser.csrfToken,
        "x-workspace-id": deWsId,
        "idempotency-key": `de-rt-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        expectedRevision: "0",
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
      },
    });
    expect(putDe.statusCode, putDe.body).toBe(422);
    expect((putDe.json() as { code: string }).code).toBe(
      "UNSUPPORTED_TAX_COUNTRY",
    );
  }, 60_000);

  it("preserves future-dated inputs in editable GET /rental-tax/:year while excluding them from as-of calculation", async () => {
    const owner = await signupAndLogin(
      app,
      adminPool,
      `rt-future-keep-${crypto.randomUUID()}@example.com`,
      "Future Input Owner",
    );
    await enableModules(owner, ["investments_net_worth", "asset_costs"]);

    // Save a mid-year profile with a June input (<= 2026-06-15) and a July input (> 2026-06-15)
    // Pin server clock to 2026-06-15 via shared testNow
    const prevNow = testNow;
    testNow = "2026-06-15T12:00:00.000Z";
    try {
      const putRes = await app.inject({
        method: "PUT",
        url: "/api/v1/rental-tax/2026",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `rt-fk-put-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: "0",
          maritalElection: false,
          maritalCommunityConfirmed: false,
          statementFiledConfirmed: false,
          inputs: [
            {
              propertyRef: "ext-june",
              day: "2026-06-05",
              eligibleMinor: "500000",
              related: false,
              confirmed: true,
            },
            {
              propertyRef: "ext-july",
              day: "2026-07-05",
              eligibleMinor: "700000",
              related: false,
              confirmed: true,
            },
          ],
        },
      });
      expect(putRes.statusCode, putRes.body).toBe(200);
      const body = putRes.json() as {
        totalQualifiedRevenueMinor: string;
        inputs: Array<{ propertyRef: string; day: string }>;
        report: { asOf: string; value: { tax: string } | null };
      };
      // Calculation excludes July (> 2026-06-15), counting ONLY June's 500,000 gr
      expect(body.report.asOf).toBe("2026-06-15");
      expect(body.totalQualifiedRevenueMinor).toBe("500000");
      expect(body.report.value?.tax).toBe("42500");
      // Editable `inputs` still includes BOTH June and July so subsequent UI saves do not delete July!
      expect(body.inputs.map((i) => i.propertyRef)).toEqual([
        "ext-june",
        "ext-july",
      ]);
    } finally {
      testNow = prevNow;
    }
  }, 60_000);

  it("enforces reviewed verifiedRevenueFingerprint binding (409 RENTAL_TAX_REVENUE_CHANGED) and preserves valid vs genuinely stale mixed verification across export/restore (Codex C3 & I3)", async () => {
    const owner = await signupAndLogin(
      app,
      adminPool,
      `rt-c3-i3-${crypto.randomUUID()}@example.com`,
      "Mixed Split Landlord",
    );
    await enableModules(owner, ["investments_net_worth", "asset_costs"]);

    // Seed private 2027 property with 80,000 PLN unrelated rent
    const prop = await seedRentalPropertyWithCashflows({
      user: owner,
      workspaceId: owner.workspaceId,
      visibility: "private",
      name: "Mieszkanie Mixed 2027",
      rentMinor: "8000000",
      bookedOn: "2027-02-10",
    });

    const hdrs = {
      origin: ORIGIN,
      cookie: owner.jar.header(),
      "x-csrf-token": owner.csrfToken,
      "x-workspace-id": owner.workspaceId,
      "content-type": "application/json",
    };

    // Classify prop as unrelated + add 40,000 PLN related manual input (total 120,000 > 100,000 threshold -> mixed!)
    const initialPut = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2027",
      headers: { ...hdrs, "idempotency-key": `rt-c3-init-${crypto.randomUUID()}` },
      payload: {
        expectedRevision: "0",
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        verifiedMixedExcessSplit: false,
        classifications: [
          { propertyRef: prop.propertyId, related: false, confirmed: true },
        ],
        inputs: [
          {
            propertyRef: "ext-related-2027",
            day: "2027-07-10",
            eligibleMinor: "4000000",
            related: true,
            confirmed: true,
          },
        ],
      },
    });
    expect(initialPut.statusCode, initialPut.body).toBe(200);
    const initialBody = initialPut.json() as {
      profile: { revision: string };
      currentRevenueFingerprint: string;
      report: { complete: boolean; missing: string[]; value: { tax: string } | null };
    };
    expect(initialBody.report.complete).toBe(false);
    expect(initialBody.report.value).toBeNull();
    expect(initialBody.currentRevenueFingerprint).toMatch(/^[0-9a-f]{64}$/);

    // Codex C3: omitting verifiedRevenueFingerprint when verifiedMixedExcessSplit=true MUST fail with 422!
    const missingFpVerify = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2027",
      headers: { ...hdrs, "idempotency-key": `rt-c3-nofp-${crypto.randomUUID()}` },
      payload: {
        expectedRevision: initialBody.profile.revision,
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        verifiedMixedExcessSplit: true,
      },
    });
    expect(missingFpVerify.statusCode, missingFpVerify.body).toBe(422);

    // Codex C3: submitting a stale verifiedRevenueFingerprint MUST fail with 409 RENTAL_TAX_REVENUE_CHANGED
    // even when the changed revenue would otherwise be ambiguous (e.g. same-day mixed tie)!
    const staleVerify = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2027",
      headers: { ...hdrs, "idempotency-key": `rt-c3-stale-${crypto.randomUUID()}` },
      payload: {
        expectedRevision: initialBody.profile.revision,
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        verifiedMixedExcessSplit: true,
        verifiedRevenueFingerprint: "0".repeat(64),
        inputs: [
          {
            propertyRef: "ext-rel-tie",
            day: "2027-02-10",
            eligibleMinor: "6000000",
            related: true,
            confirmed: true,
          },
        ],
      },
    });
    expect(staleVerify.statusCode, staleVerify.body).toBe(409);
    expect((staleVerify.json() as { code: string }).code).toBe(
      "RENTAL_TAX_REVENUE_CHANGED",
    );

    // Submitting the exact reviewed currentRevenueFingerprint succeeds and produces complete tax 1,150,000!
    const validVerify = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2027",
      headers: { ...hdrs, "idempotency-key": `rt-c3-valid-${crypto.randomUUID()}` },
      payload: {
        expectedRevision: initialBody.profile.revision,
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        verifiedMixedExcessSplit: true,
        verifiedRevenueFingerprint: initialBody.currentRevenueFingerprint,
      },
    });
    expect(validVerify.statusCode, validVerify.body).toBe(200);
    const validBody = validVerify.json() as {
      report: { complete: boolean; value: { tax: string } | null };
    };
    expect(validBody.report.complete).toBe(true);
    expect(validBody.report.value?.tax).toBe("1150000");

    // Verify rental performance CF is non-null before restore (half-open full year [2027-01-01, 2028-01-01))
    const perfBefore = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${prop.propertyId}/rental-performance?from=2027-01-01&to=2028-01-01&view=all`,
      headers: {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-workspace-id": owner.workspaceId,
      },
    });
    expect(perfBefore.statusCode, perfBefore.body).toBe(200);
    expect(
      (perfBefore.json() as { report: { value: { cf: string | null } } }).report
        .value.cf,
    ).not.toBeNull();

    // Codex I3(a): Export + Restore of validly verified mixed profile MUST stay verified & non-null CF!
    const zipValidChunks: Buffer[] = [];
    for await (const chunk of exportAll(owner.ctx, {
      pool: appPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(storageDir, "buf"),
    })) {
      zipValidChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const zipValid = Buffer.concat(zipValidChunks);

    const restorerValid = await signupAndLogin(
      app,
      adminPool,
      `rt-i3-valid-${crypto.randomUUID()}@example.com`,
      "Restorer Valid",
    );
    await enableModules(restorerValid, ["investments_net_worth", "asset_costs"]);
    const planValid = await planRestore(restorerValid.ctx, zipValid, {
      pool: appPool,
      includePrivate: true,
      includeShared: true,
    });
    await withScope(
      restorerValid.ctx,
      (tx) =>
        restoreArchive(tx, restorerValid.ctx, zipValid, planValid.digest, {
          keyring,
          documentStorage: storage,
          includePrivate: true,
          includeShared: true,
        }),
      { pool: appPool },
    );

    const restoredValidTax = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2027",
      headers: {
        origin: ORIGIN,
        cookie: restorerValid.jar.header(),
        "x-workspace-id": restorerValid.workspaceId,
      },
    });
    expect(restoredValidTax.statusCode, restoredValidTax.body).toBe(200);
    const restoredValidBody = restoredValidTax.json() as {
      classifications: Array<{ propertyRef: string }>;
      report: { complete: boolean; missing: string[]; value: { tax: string } | null };
    };
    expect(restoredValidBody.report.complete).toBe(true);
    expect(restoredValidBody.report.missing).not.toContain(
      "mixed_excess_verification_stale",
    );
    expect(restoredValidBody.report.value?.tax).toBe("1150000");

    const restoredPropId = restoredValidBody.classifications[0]!.propertyRef;
    expect(restoredPropId).not.toBe(prop.propertyId);
    const perfAfter = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${restoredPropId}/rental-performance?from=2027-01-01&to=2028-01-01&view=all`,
      headers: {
        origin: ORIGIN,
        cookie: restorerValid.jar.header(),
        "x-workspace-id": restorerValid.workspaceId,
      },
    });
    expect(perfAfter.statusCode, perfAfter.body).toBe(200);
    expect(
      (perfAfter.json() as { report: { value: { cf: string | null } } }).report
        .value.cf,
    ).not.toBeNull();

    // Codex I3(b): Add a new rent receipt on prop (making owner's verification GENUINELY STALE),
    // then Export + Restore -> restored profile MUST STAY stale!
    const extraTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: { ...hdrs, "idempotency-key": `rt-i3-extra-tx-${crypto.randomUUID()}` },
      payload: {
        accountId: prop.accountId,
        bookedOn: "2027-10-10",
        amountMinor: "500000",
        payee: "Tenant",
        title: "Extra Oct Rent",
      },
    });
    expect(extraTxRes.statusCode).toBe(201);
    const extraRcptRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${prop.propertyId}/rent/receipts`,
      headers: { ...hdrs, "idempotency-key": `rt-i3-extra-rcpt-${crypto.randomUUID()}` },
      payload: {
        dueId: prop.dueId,
        transactionId: (extraTxRes.json() as { transaction: { id: string } })
          .transaction.id,
        minor: "500000",
        classification: "rent",
        confirmed: true,
      },
    });
    expect(extraRcptRes.statusCode).toBe(201);

    const staleBeforeRestore = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2027",
      headers: {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-workspace-id": owner.workspaceId,
      },
    });
    expect(staleBeforeRestore.statusCode).toBe(200);
    expect(
      (staleBeforeRestore.json() as { report: { missing: string[]; value: unknown } })
        .report.missing,
    ).toContain("mixed_excess_verification_stale");

    const zipStaleChunks: Buffer[] = [];
    for await (const chunk of exportAll(owner.ctx, {
      pool: appPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(storageDir, "buf"),
    })) {
      zipStaleChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const zipStale = Buffer.concat(zipStaleChunks);

    const restorerStale = await signupAndLogin(
      app,
      adminPool,
      `rt-i3-stale-${crypto.randomUUID()}@example.com`,
      "Restorer Stale",
    );
    await enableModules(restorerStale, ["investments_net_worth", "asset_costs"]);
    const planStale = await planRestore(restorerStale.ctx, zipStale, {
      pool: appPool,
      includePrivate: true,
      includeShared: true,
    });
    await withScope(
      restorerStale.ctx,
      (tx) =>
        restoreArchive(tx, restorerStale.ctx, zipStale, planStale.digest, {
          keyring,
          documentStorage: storage,
          includePrivate: true,
          includeShared: true,
        }),
      { pool: appPool },
    );

    const restoredStaleTax = await app.inject({
      method: "GET",
      url: "/api/v1/rental-tax/2027",
      headers: {
        origin: ORIGIN,
        cookie: restorerStale.jar.header(),
        "x-workspace-id": restorerStale.workspaceId,
      },
    });
    expect(restoredStaleTax.statusCode, restoredStaleTax.body).toBe(200);
    const restoredStaleBody = restoredStaleTax.json() as {
      report: { complete: boolean; missing: string[]; value: unknown };
    };
    expect(restoredStaleBody.report.complete).toBe(false);
    expect(restoredStaleBody.report.value).toBeNull();
    expect(restoredStaleBody.report.missing).toContain(
      "mixed_excess_verification_stale",
    );
  }, 90_000);
});
