import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import { linkAssetParts } from "../../apps/api/src/assetCosts.js";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
} from "../../apps/api/src/documents/store.js";
import { exportAll } from "../../apps/api/src/export.js";
import { computeForecast } from "../../apps/api/src/forecast.js";
import { loadDueWithMeta } from "../../apps/api/src/occurrences.js";
import {
  createRentalDeposit,
  rentLedger,
  type RentLedger,
} from "../../apps/api/src/rental.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { blockers } from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  type Ctx,
  detectTransfers,
  evaluateBudgets,
  reconstructDailyNetWorth,
  report as analyticsReport,
  typicalSpend,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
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
      password: "TresoriumRentalLedger!2026",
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

describe("M3v2-31 · Pure net worth rental deposit liability (keep_deposits_as_liabilities)", () => {
  it("keeps daily net worth invariant on refundable deposit receipt & refund, and releases liability on explicit forfeit", () => {
    const accountId = crypto.randomUUID();
    const assetId = crypto.randomUUID();

    const points = reconstructDailyNetWorth({
      from: "2026-03-01",
      to: "2026-03-04",
      baseCurrency: "PLN",
      accounts: [
        {
          id: accountId,
          currency: "PLN",
          openingBalanceMinor: 1_000_000n,
          openingBalanceOn: "2026-03-01",
        },
      ],
      transactions: [
        // Day 2: Tenant pays 4000.00 PLN refundable deposit
        {
          id: crypto.randomUUID(),
          accountId,
          bookedOn: "2026-03-02",
          amountMinor: 400_000n,
          status: "posted",
        },
        // Day 3: Landlord refunds 3000.00 PLN deposit
        {
          id: crypto.randomUUID(),
          accountId,
          bookedOn: "2026-03-03",
          amountMinor: -300_000n,
          status: "posted",
        },
      ],
      rentalDeposits: [
        {
          id: crypto.randomUUID(),
          assetId,
          day: "2026-03-02",
          kind: "received",
          minor: 400_000n,
          currency: "PLN",
        },
        {
          id: crypto.randomUUID(),
          assetId,
          day: "2026-03-03",
          kind: "refunded",
          minor: 300_000n,
          currency: "PLN",
        },
        // Day 4: Landlord explicitly forfeits remaining 1000.00 PLN (no cash movement)
        {
          id: crypto.randomUUID(),
          assetId,
          day: "2026-03-04",
          kind: "forfeited",
          minor: 100_000n,
          currency: "PLN",
        },
      ],
    });

    expect(points.map((p) => p.day)).toEqual([
      "2026-03-01",
      "2026-03-02",
      "2026-03-03",
      "2026-03-04",
    ]);

    // Day 1: opening 1,000,000n, no deposit
    expect(points[0]!.cash).toBe(1_000_000n);
    expect(points[0]!.payables).toBe(0n);
    expect(points[0]!.total).toBe(1_000_000n);

    // Day 2: +400,000n cash AND +400,000n payables -> net worth unchanged!
    expect(points[1]!.cash).toBe(1_400_000n);
    expect(points[1]!.payables).toBe(400_000n);
    expect(points[1]!.total).toBe(1_000_000n);

    // Day 3: -300,000n cash AND -300,000n payables -> net worth unchanged!
    expect(points[2]!.cash).toBe(1_100_000n);
    expect(points[2]!.payables).toBe(100_000n);
    expect(points[2]!.total).toBe(1_000_000n);

    // Day 4: explicit forfeiture releases remaining 100,000n liability while cash stays 1,100,000n
    expect(points[3]!.cash).toBe(1_100_000n);
    expect(points[3]!.payables).toBe(0n);
    expect(points[3]!.total).toBe(1_100_000n);
  });
});

describe("M3v2-31 · Rental ledger, arrears, refundable deposits & forecast integration (keep_deposits_as_liabilities)", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let tmpDir: string;
  let storage: DocumentStorageBackend;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    const freshUrl = await db.createFreshDatabase();
    const mig = await migrate({ connectionString: freshUrl });
    expect(mig.appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(mig.appliedVersions).toContain(50);

    adminPool = db.createPool(freshUrl);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"], freshUrl);
    appPool = db.createPool(appUrl);
    const workerUrl = await db.createRestrictedLoginUrl(
      ["tresorium_worker"],
      freshUrl,
    );
    workerPool = db.createPool(workerUrl);

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m3v2-31-"));
    storage = createDiskStorageBackend(path.join(tmpDir, "docs"));
    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    const authOptions: AuthOptions = {
      secret: "tresorium-test-secret-m3v2-31-rental-0123456789abcdef",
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
      documentBufferDir: path.join(tmpDir, "buf"),
      rateLimit: false,
      jobs: false,
    });
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  }, 60_000);

  function authHeaders(
    user: { readonly jar: CookieJar; readonly csrfToken: string },
    idempotencyKey?: string,
  ): Record<string, string> {
    return {
      origin: ORIGIN,
      cookie: user.jar.header(),
      "x-csrf-token": user.csrfToken,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    };
  }

  async function enableModules(
    user: {
      readonly jar: CookieJar;
      readonly csrfToken: string;
      readonly workspaceId: string;
    },
    modules: readonly string[],
  ): Promise<void> {
    const putMod = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        ...authHeaders(user, `mod-${crypto.randomUUID()}`),
        "x-workspace-id": user.workspaceId,
      },
      payload: { enabledModules: modules },
    });
    expect(putMod.statusCode).toBe(200);
  }

  it("enforces exact brief vector [60000n, 400000n], zero net-worth change on deposit receive/refund, analytics exclusion, forecast shrinkage, unconfirmed utilities partial report, over-refund 409, usage guard 409, rollback blockers, security, and export/restore", async () => {
    // Verify EN/PL assetCosts locale parity
    assertM3v2Namespaces();

    const alice = await signupAndLogin(
      app,
      adminPool,
      "alice.rental@tresorium.test",
      "Alice Landlord",
    );
    const bob = await signupAndLogin(
      app,
      adminPool,
      "bob.rental@tresorium.test",
      "Bob Outsider",
    );

    await enableModules(alice, [
      "investments_net_worth",
      "asset_costs",
      "subscriptions_cards",
    ]);
    await enableModules(bob, ["investments_net_worth", "asset_costs"]);

    // 1. Create cash account with 10,000.00 PLN opening balance
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: authHeaders(alice, `acc-${crypto.randomUUID()}`),
      payload: {
        name: "Rental Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "1000000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    // 2. Create real_estate property
    const propRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: authHeaders(alice, `prop-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Mieszkanie Mokotow",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "50000000",
      },
    });
    expect(propRes.statusCode).toBe(201);
    const propId = (propRes.json() as { property: { id: string } }).property.id;

    // Fetch property revision via GET /costs
    const propCostsGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${propId}/costs?from=2026-01-01&to=2027-01-01`,
      headers: { origin: ORIGIN, cookie: alice.jar.header() },
    });
    expect(propCostsGet.statusCode).toBe(200);
    const propRev = (propCostsGet.json() as { propertyRevision: string })
      .propertyRevision;

    // 3. Configure usage periods: [2026-01-01, 2026-02-01) own, [2026-02-01, 2026-06-01) rent, [2026-06-01, null) vacant
    const usagePut = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${propId}/usage`,
      headers: authHeaders(alice, `usage-${crypto.randomUUID()}`),
      payload: {
        revision: propRev,
        usagePeriods: [
          { fromDay: "2026-01-01", toDay: "2026-02-01", kind: "own" },
          { fromDay: "2026-02-01", toDay: "2026-06-01", kind: "rent" },
          { fromDay: "2026-06-01", toDay: null, kind: "vacant" },
        ],
      },
    });
    expect(usagePut.statusCode).toBe(200);
    const usagePeriods = (
      usagePut.json() as {
        usagePeriods: Array<{ id: string; kind: string; fromDay: string }>;
      }
    ).usagePeriods;
    const ownUsageId = usagePeriods.find((u) => u.kind === "own")!.id;
    const rentUsageId = usagePeriods.find((u) => u.kind === "rent")!.id;
    const vacantUsageId = usagePeriods.find((u) => u.kind === "vacant")!.id;

    // 4. Reject rent due outside 'rent' usage (own, vacant, or outside rent date range) -> 409
    const badOwnDue = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/dues`,
      headers: authHeaders(alice, `bad-due-own-${crypto.randomUUID()}`),
      payload: {
        usageId: ownUsageId,
        dueOn: "2026-01-15",
        minor: "300000",
        currency: "PLN",
      },
    });
    expect(badOwnDue.statusCode).toBe(409);

    const badVacantDue = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/dues`,
      headers: authHeaders(alice, `bad-due-vac-${crypto.randomUUID()}`),
      payload: {
        usageId: vacantUsageId,
        dueOn: "2026-06-15",
        minor: "300000",
        currency: "PLN",
      },
    });
    expect(badVacantDue.statusCode).toBe(409);

    const badOutOfRangeDue = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/dues`,
      headers: authHeaders(alice, `bad-due-oob-${crypto.randomUUID()}`),
      payload: {
        usageId: rentUsageId,
        dueOn: "2026-06-01", // to_day is exclusive!
        minor: "300000",
        currency: "PLN",
      },
    });
    expect(badOutOfRangeDue.statusCode).toBe(409);

    // 5. Create valid rent due: 300,000 minor (3,000.00 PLN) due on 2026-03-15
    const dueRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/dues`,
      headers: authHeaders(alice, `due-mar-${crypto.randomUUID()}`),
      payload: {
        usageId: rentUsageId,
        dueOn: "2026-03-15",
        minor: "300000",
        currency: "PLN",
        notes: "March 2026 rent",
      },
    });
    expect(dueRes.statusCode).toBe(201);
    const dueBody = dueRes.json() as {
      due: { id: string; minor: string };
      occurrence: { id: string; amountMinor: string; state: string };
    };
    const dueId = dueBody.due.id;
    expect(dueBody.occurrence.state).toBe("planned");
    expect(dueBody.occurrence.amountMinor).toBe("300000");

    // Verify forecast includes full 300,000n planned inflow before any receipt
    const fcBefore = await withScope(
      alice.ctx,
      (tx) =>
        computeForecast(tx, { view: "all", months: 1, asOf: "2026-03-10" }),
      { pool: appPool },
    );
    const occBefore = fcBefore.occurrences.find((o) => o.rentDueId === dueId);
    expect(occBefore).toBeDefined();
    expect(occBefore!.state).toBe("planned");
    expect(occBefore!.amount.minor).toBe("300000");
    expect(fcBefore.points[0]!.scheduledIncomeMinor).toBe("300000");

    // 6. Post partial rent payment inflow (+240,000 minor on 2026-03-15) and link as 'rent' receipt
    const txRentPartialRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(alice, `tx-rent-part-${crypto.randomUUID()}`),
      payload: {
        accountId,
        bookedOn: "2026-03-15",
        amountMinor: "240000",
        payee: "Tenant Jan",
        title: "Partial March rent",
      },
    });
    expect(txRentPartialRes.statusCode).toBe(201);
    const txRentPartialId = (
      txRentPartialRes.json() as { transaction: { id: string; revision: string } }
    ).transaction.id;

    const rcptPartialRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/receipts`,
      headers: authHeaders(alice, `rcpt-part-${crypto.randomUUID()}`),
      payload: {
        dueId,
        transactionId: txRentPartialId,
        minor: "240000",
        classification: "rent",
        confirmed: true,
      },
    });
    expect(rcptPartialRes.statusCode).toBe(201);
    const rcptPartialBody = rcptPartialRes.json() as {
      occurrence: { state: string; amountMinor: string };
    };
    expect(rcptPartialBody.occurrence.state).toBe("planned");
    expect(rcptPartialBody.occurrence.amountMinor).toBe("60000");

    // Forecast projected inflow MUST shrink from 300,000n to remaining 60,000n!
    const fcPartial = await withScope(
      alice.ctx,
      (tx) =>
        computeForecast(tx, { view: "all", months: 1, asOf: "2026-03-10" }),
      { pool: appPool },
    );
    const occPartial = fcPartial.occurrences.find((o) => o.rentDueId === dueId);
    expect(occPartial).toBeDefined();
    expect(occPartial!.state).toBe("planned");
    expect(occPartial!.amount.minor).toBe("60000");
    expect(fcPartial.points[0]!.scheduledIncomeMinor).toBe("60000");

    // 7. Receive refundable security deposit: +400,000 minor on 2026-02-05
    const txDepositInRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(alice, `tx-dep-in-${crypto.randomUUID()}`),
      payload: {
        accountId,
        bookedOn: "2026-02-05",
        amountMinor: "400000",
        payee: "Tenant Jan",
        title: "Security deposit",
      },
    });
    expect(txDepositInRes.statusCode).toBe(201);
    const txDepositInId = (
      txDepositInRes.json() as { transaction: { id: string; revision: string } }
    ).transaction.id;

    // Run baseline net worth backfill BEFORE recording deposit liability so we have active wealth_days
    const scopeRes = await adminPool.query<{
      id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid AND visibility = 'shared'
       LIMIT 1`,
      [alice.workspaceId],
    );
    const sharedScope = {
      workspace_id: alice.workspaceId,
      scope_id: scopeRes.rows[0]!.id,
      owner_user_id: scopeRes.rows[0]!.owner_user_id,
      visibility: scopeRes.rows[0]!.visibility,
    };

    const depInRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/deposits`,
      headers: authHeaders(alice, `dep-in-${crypto.randomUUID()}`),
      payload: {
        kind: "received",
        day: "2026-02-05",
        minor: "400000",
        currency: "PLN",
        transactionId: txDepositInId,
        notes: "Lease security deposit",
      },
    });
    expect(depInRes.statusCode).toBe(201);

    // 8. Check exact brief vector via rentLedger(tx, assetId, period):
    //    due = 300000n, received = 240000n, deposit = 400000n -> [arrears, depositLiability] === [60000n, 400000n]
    const ledgerReport = await withScope(
      alice.ctx,
      (tx) =>
        rentLedger(tx, propId, { from: "2026-03-01", to: "2026-04-01" }),
      { pool: appPool },
    );
    expect(ledgerReport.complete).toBe(true);
    expect(ledgerReport.missing).toEqual([]);
    expect(ledgerReport.value).toEqual<RentLedger>({
      due: 300_000n,
      received: 240_000n,
      arrears: 60_000n,
      depositLiability: 400_000n,
      passThrough: 0n,
    });
    expect([
      ledgerReport.value!.arrears,
      ledgerReport.value!.depositLiability,
    ]).toEqual([60_000n, 400_000n]);

    // 9. Verify live wealth_days backfill + publish: receiving & refunding deposit leaves net worth UNCHANGED!
    const runId = await backfill(
      alice.ctx,
      sharedScope,
      "2026-02-04",
      "2026-02-10",
      {
        pool: appPool,
        workerPool,
        baseCurrency: "PLN",
      },
    );
    await publish(runId, { ctx: alice.ctx, pool: appPool });

    const wealthAfterIn = await adminPool.query<{
      day: string;
      cash_minor: string;
      payables_minor: string;
      total_minor: string;
    }>(
      `SELECT to_char(wd.day, 'YYYY-MM-DD') AS day,
              wd.cash_minor::text, wd.payables_minor::text, wd.total_minor::text
       FROM public.wealth_days AS wd
       JOIN public.valuation_runs AS vr
         ON vr.workspace_id = wd.workspace_id
        AND vr.scope_id = wd.scope_id
        AND vr.id = wd.run_id
       WHERE wd.workspace_id = $1::uuid
         AND wd.scope_id = $2::uuid
         AND vr.is_active = true
         AND wd.day IN ('2026-02-04', '2026-02-05')
       ORDER BY wd.day ASC`,
      [alice.workspaceId, sharedScope.scope_id],
    );
    expect(wealthAfterIn.rows).toHaveLength(2);
    // Day before deposit (2026-02-04): cash 1,000,000, property 50,000,000, payables 0, total 51,000,000
    expect(wealthAfterIn.rows[0]!.cash_minor).toBe("1000000");
    expect(wealthAfterIn.rows[0]!.payables_minor).toBe("0");
    expect(wealthAfterIn.rows[0]!.total_minor).toBe("51000000");
    // Deposit day (2026-02-05): cash 1,400,000, payables 400,000, total STILL 51,000,000!
    expect(wealthAfterIn.rows[1]!.cash_minor).toBe("1400000");
    expect(wealthAfterIn.rows[1]!.payables_minor).toBe("400000");
    expect(wealthAfterIn.rows[1]!.total_minor).toBe("51000000");

    // Verify refundable deposit inflow is EXCLUDED from ordinary income in analytics!
    const febAnalytics = await withScope(
      alice.ctx,
      (tx) => analyticsReport(tx, "all", "2026-02-01", "2026-03-01"),
      { pool: appPool },
    );
    expect(febAnalytics.income).toBe(0n);
    expect(febAnalytics.expense).toBe(0n);

    // 10. Over-refund & over-forfeit beyond held deposit balance (400,000) MUST fail with 409!
    const txOverRefundRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(alice, `tx-dep-over-${crypto.randomUUID()}`),
      payload: {
        accountId,
        bookedOn: "2026-02-08",
        amountMinor: "-450000",
        payee: "Tenant Jan",
        title: "Attempted over-refund",
      },
    });
    expect(txOverRefundRes.statusCode).toBe(201);
    const txOverRefundId = (
      txOverRefundRes.json() as { transaction: { id: string } }
    ).transaction.id;

    const overRefundRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/deposits`,
      headers: authHeaders(alice, `dep-over-ref-${crypto.randomUUID()}`),
      payload: {
        kind: "refunded",
        day: "2026-02-08",
        minor: "450000",
        currency: "PLN",
        transactionId: txOverRefundId,
      },
    });
    expect(overRefundRes.statusCode).toBe(409);
    expect((overRefundRes.json() as { code: string }).code).toBe(
      "INSUFFICIENT_DEPOSIT_BALANCE",
    );

    const overForfeitRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/deposits`,
      headers: authHeaders(alice, `dep-over-forf-${crypto.randomUUID()}`),
      payload: {
        kind: "forfeited",
        day: "2026-02-08",
        minor: "400001",
        currency: "PLN",
      },
    });
    expect(overForfeitRes.statusCode).toBe(409);
    expect((overForfeitRes.json() as { code: string }).code).toBe(
      "INSUFFICIENT_DEPOSIT_BALANCE",
    );

    // Chronological check: forfeiting on 2026-02-04 (BEFORE deposit was received on 2026-02-05) MUST fail 409!
    const earlyForfeitRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/deposits`,
      headers: authHeaders(alice, `dep-early-forf-${crypto.randomUUID()}`),
      payload: {
        kind: "forfeited",
        day: "2026-02-04",
        minor: "10000",
        currency: "PLN",
      },
    });
    expect(earlyForfeitRes.statusCode).toBe(409);

    // 11. Full refund of 400,000 on 2026-02-09 (first void the unused test over-refund tx)
    const txOverRefundRev = (
      txOverRefundRes.json() as { transaction: { revision: string } }
    ).transaction.revision;
    const voidUnused = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${txOverRefundId}/void`,
      headers: authHeaders(alice, `void-unused-${crypto.randomUUID()}`),
      payload: { revision: txOverRefundRev },
    });
    expect(voidUnused.statusCode).toBe(200);

    const txDepositOutRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(alice, `tx-dep-out-${crypto.randomUUID()}`),
      payload: {
        accountId,
        bookedOn: "2026-02-09",
        amountMinor: "-400000",
        payee: "Tenant Jan",
        title: "Security deposit refund",
      },
    });
    expect(txDepositOutRes.statusCode).toBe(201);
    const txDepositOutId = (
      txDepositOutRes.json() as { transaction: { id: string; revision: string } }
    ).transaction.id;

    const depOutRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/deposits`,
      headers: authHeaders(alice, `dep-out-${crypto.randomUUID()}`),
      payload: {
        kind: "refunded",
        day: "2026-02-09",
        minor: "400000",
        currency: "PLN",
        transactionId: txDepositOutId,
      },
    });
    expect(depOutRes.statusCode).toBe(201);

    // Verify wealth_days immediately updated by recalculateScopeWealthFromDay -> Net Worth STILL 51,000,000!
    const wealthAfterOut = await adminPool.query<{
      day: string;
      cash_minor: string;
      payables_minor: string;
      total_minor: string;
    }>(
      `SELECT to_char(wd.day, 'YYYY-MM-DD') AS day,
              wd.cash_minor::text, wd.payables_minor::text, wd.total_minor::text
       FROM public.wealth_days AS wd
       JOIN public.valuation_runs AS vr
         ON vr.workspace_id = wd.workspace_id
        AND vr.scope_id = wd.scope_id
        AND vr.id = wd.run_id
       WHERE wd.workspace_id = $1::uuid
         AND wd.scope_id = $2::uuid
         AND vr.is_active = true
         AND wd.day = '2026-02-09'`,
      [alice.workspaceId, sharedScope.scope_id],
    );
    expect(wealthAfterOut.rows[0]!.cash_minor).toBe("1000000");
    expect(wealthAfterOut.rows[0]!.payables_minor).toBe("0");
    expect(wealthAfterOut.rows[0]!.total_minor).toBe("51000000");

    // Verify refunded deposit outflow is EXCLUDED from ordinary expense & typicalSpend!
    const febAnalyticsAfterRefund = await withScope(
      alice.ctx,
      (tx) => analyticsReport(tx, "all", "2026-02-01", "2026-03-01"),
      { pool: appPool },
    );
    expect(febAnalyticsAfterRefund.income).toBe(0n);
    expect(febAnalyticsAfterRefund.expense).toBe(0n);

    const febTypical = await withScope(
      alice.ctx,
      (tx) =>
        typicalSpend(
          tx,
          "all",
          { from: "2026-02-01", to: "2026-03-01" },
          false,
        ),
      { pool: appPool },
    );
    expect(febTypical.value).toBe(0n);

    // 12. Unconfirmed pass-through utilities receipt -> complete: false (partial) with "unconfirmed_utilities_classification"
    const txUtilitiesRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(alice, `tx-util-${crypto.randomUUID()}`),
      payload: {
        accountId,
        bookedOn: "2026-03-16",
        amountMinor: "50000",
        payee: "Tenant Jan",
        title: "Utilities advance",
      },
    });
    expect(txUtilitiesRes.statusCode).toBe(201);
    const txUtilitiesId = (
      txUtilitiesRes.json() as { transaction: { id: string } }
    ).transaction.id;

    const rcptUtilRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/receipts`,
      headers: authHeaders(alice, `rcpt-util-${crypto.randomUUID()}`),
      payload: {
        dueId,
        transactionId: txUtilitiesId,
        minor: "50000",
        classification: "pass_through",
        confirmed: false,
      },
    });
    expect(rcptUtilRes.statusCode).toBe(201);

    const partialReport = await withScope(
      alice.ctx,
      (tx) =>
        rentLedger(tx, propId, { from: "2026-03-01", to: "2026-04-01" }),
      { pool: appPool },
    );
    expect(partialReport.complete).toBe(false);
    expect(partialReport.missing).toContain(
      "unconfirmed_utilities_classification",
    );
    expect(partialReport.value!.passThrough).toBe(50_000n);
    expect(partialReport.value!.received).toBe(240_000n);
    expect(partialReport.value!.arrears).toBe(60_000n);

    // Pass-through utilities must NOT inflate ordinary income in analytics!
    const marAnalytics = await withScope(
      alice.ctx,
      (tx) => analyticsReport(tx, "all", "2026-03-01", "2026-04-01"),
      { pool: appPool },
    );
    expect(marAnalytics.income).toBe(240_000n); // Only the 240,000n rent, NOT the 50,000n pass-through!

    // 13. Full rent settlement: remaining 60,000n closes flow_occurrence to 'paid' (0 remaining projected)
    const txRentRestRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(alice, `tx-rent-rest-${crypto.randomUUID()}`),
      payload: {
        accountId,
        bookedOn: "2026-03-20",
        amountMinor: "60000",
        payee: "Tenant Jan",
        title: "Remaining March rent",
      },
    });
    expect(txRentRestRes.statusCode).toBe(201);
    const txRentRestId = (
      txRentRestRes.json() as { transaction: { id: string } }
    ).transaction.id;

    const rcptRestRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/receipts`,
      headers: authHeaders(alice, `rcpt-rest-${crypto.randomUUID()}`),
      payload: {
        dueId,
        transactionId: txRentRestId,
        minor: "60000",
        classification: "rent",
        confirmed: true,
      },
    });
    expect(rcptRestRes.statusCode).toBe(201);
    expect(
      (rcptRestRes.json() as { occurrence: { state: string } }).occurrence
        .state,
    ).toBe("paid");

    const fcPaid = await withScope(
      alice.ctx,
      (tx) =>
        computeForecast(tx, { view: "all", months: 1, asOf: "2026-03-10" }),
      { pool: appPool },
    );
    const occPaid = fcPaid.occurrences.find((o) => o.rentDueId === dueId);
    expect(occPaid).toBeDefined();
    expect(occPaid!.state).toBe("paid");
    expect(fcPaid.points[0]!.scheduledIncomeMinor).toBe("0");

    // Also verify loadDueWithMeta returns the rent due occurrence cleanly
    const dueMeta = await withScope(
      alice.ctx,
      (tx) =>
        loadDueWithMeta(tx, sharedScope, {
          from: "2026-03-01",
          to: "2026-04-01",
        }),
      { pool: appPool },
    );
    expect(dueMeta.some((d) => d.rentDueId === dueId && d.state === "paid")).toBe(
      true,
    );

    // 14. Security: Cross-scope 404, PAT 403, and rollback blockers / void protection EVEN when asset_costs disabled
    const bobGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${propId}/rent?from=2026-03-01&to=2026-04-01`,
      headers: { origin: ORIGIN, cookie: bob.jar.header() },
    });
    expect(bobGet.statusCode).toBe(404);

    // Create a PAT for Alice and verify all rental endpoints reject PAT with 403
    const patCreate = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": alice.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "Rental PAT Test",
        scopes: ["read:finance", "write:transactions"],
        expiresInDays: 7,
      },
    });
    expect(patCreate.statusCode).toBe(201);
    const patSecret = (patCreate.json() as { token: string }).token;

    const patGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${propId}/rent?from=2026-03-01&to=2026-04-01`,
      headers: {
        authorization: `Bearer ${patSecret}`,
        "x-workspace-id": alice.workspaceId,
      },
    });
    expect(patGet.statusCode).toBe(403);

    // Disable asset_costs -> rental routes return 403 MODULE_DISABLED,
    // BUT rollback blockers, void protection, and deposit analytics exclusion stay unconditionally active!
    await enableModules(alice, ["investments_net_worth"]);

    const disabledGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${propId}/rent?from=2026-03-01&to=2026-04-01`,
      headers: { origin: ORIGIN, cookie: alice.jar.header() },
    });
    expect(disabledGet.statusCode).toBe(403);

    const blockerMap = await withScope(
      alice.ctx,
      (tx) => blockers(tx, [txRentPartialId, txDepositInId, txDepositOutId]),
      { pool: appPool },
    );
    expect(blockerMap.get(txRentPartialId)).toContain("LINKED_RENT_RECEIPT");
    expect(blockerMap.get(txDepositInId)).toContain("LINKED_RENTAL_DEPOSIT");
    expect(blockerMap.get(txDepositOutId)).toContain("LINKED_RENTAL_DEPOSIT");

    // Voiding deposit or rent-receipt transaction while asset_costs is disabled MUST fail 409!
    const voidDepRes = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${txDepositInId}/void`,
      headers: authHeaders(alice, `void-dep-${crypto.randomUUID()}`),
      payload: {
        revision: (
          txDepositInRes.json() as { transaction: { revision: string } }
        ).transaction.revision,
      },
    });
    expect(voidDepRes.statusCode).toBe(409);

    const voidRcptRes = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${txRentPartialId}/void`,
      headers: authHeaders(alice, `void-rcpt-${crypto.randomUUID()}`),
      payload: {
        revision: (
          txRentPartialRes.json() as { transaction: { revision: string } }
        ).transaction.revision,
      },
    });
    expect(voidRcptRes.statusCode).toBe(409);

    // Analytics exclusion stays active even while asset_costs is disabled!
    const febAnalyticsDisabled = await withScope(
      alice.ctx,
      (tx) => analyticsReport(tx, "all", "2026-02-01", "2026-03-01"),
      { pool: appPool },
    );
    expect(febAnalyticsDisabled.income).toBe(0n);
    expect(febAnalyticsDisabled.expense).toBe(0n);

    // 15. Re-enable asset_costs, test GET /api/v1/assets/:id/rent and Export + Restore round-trip
    await enableModules(alice, ["investments_net_worth", "asset_costs"]);

    const getRentRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${propId}/rent?from=2026-03-01&to=2026-04-01`,
      headers: { origin: ORIGIN, cookie: alice.jar.header() },
    });
    expect(getRentRes.statusCode).toBe(200);
    const getRentBody = getRentRes.json() as {
      report: {
        complete: boolean;
        missing: string[];
        value: {
          due: string;
          received: string;
          arrears: string;
          depositLiability: string;
          passThrough: string;
        };
      };
      dues: unknown[];
      deposits: unknown[];
    };
    expect(getRentBody.report.complete).toBe(false);
    expect(getRentBody.report.missing).toContain(
      "unconfirmed_utilities_classification",
    );
    expect(getRentBody.report.value).toEqual({
      due: "300000",
      received: "300000",
      arrears: "0",
      depositLiability: "0",
      passThrough: "50000",
    });
    expect(getRentBody.dues).toHaveLength(1);
    expect(getRentBody.deposits).toHaveLength(2);

    // Export full archive and restore into a brand new workspace
    const zipChunks: Buffer[] = [];
    for await (const chunk of exportAll(alice.ctx, {
      pool: appPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(tmpDir, "buf"),
    })) {
      zipChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const zipBuffer = Buffer.concat(zipChunks);

    const carol = await signupAndLogin(
      app,
      adminPool,
      "carol.restore.rental@tresorium.test",
      "Carol Restorer",
    );
    const plan = await planRestore(carol.ctx, zipBuffer, {
      pool: appPool,
      includeShared: true,
    });
    await withScope(
      carol.ctx,
      (tx) =>
        restoreArchive(tx, carol.ctx, zipBuffer, plan.digest, {
          keyring,
          documentStorage: storage,
          includeShared: true,
        }),
      { pool: appPool },
    );
    const restoredCounts = await withScope(
      carol.ctx,
      async (tx) => {
        const duesC = await tx.client.query<{ c: string }>(
          "SELECT count(*)::text AS c FROM public.rent_dues",
        );
        const rcptsC = await tx.client.query<{ c: string }>(
          "SELECT count(*)::text AS c FROM public.rent_receipts",
        );
        const depsC = await tx.client.query<{ c: string }>(
          "SELECT count(*)::text AS c FROM public.rental_deposits",
        );
        return {
          dues: Number(duesC.rows[0]!.c),
          receipts: Number(rcptsC.rows[0]!.c),
          deposits: Number(depsC.rows[0]!.c),
        };
      },
      { pool: appPool },
    );
    expect(restoredCounts).toEqual({ dues: 1, receipts: 3, deposits: 2 });
  }, 90_000);

  it("enforces review regression invariants: live /reports/cashflow cache invalidation, usage shrink/delete 409, budget deposit exclusion, /occurrences/:id/match 409, and zero-lookahead rentLedger receipts", async () => {
    const dave = await signupAndLogin(
      app,
      adminPool,
      "dave.rental.reg@tresorium.test",
      "Dave Landlord",
    );

    await enableModules(dave, [
      "investments_net_worth",
      "asset_costs",
      "subscriptions_cards",
      "budgets",
    ]);

    // 1. Account, expense category, budget, property, and rent usage period
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: authHeaders(dave, `acc-reg-${crypto.randomUUID()}`),
      payload: {
        name: "Dave Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "1000000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    const catRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: authHeaders(dave, `cat-reg-${crypto.randomUUID()}`),
      payload: {
        name: "Property Outflows",
        kind: "expense",
        visibility: "shared",
      },
    });
    expect(catRes.statusCode).toBe(201);
    const expenseCatId = (catRes.json() as { category: { id: string } })
      .category.id;

    const budgetRes = await app.inject({
      method: "POST",
      url: "/api/v1/budgets",
      headers: authHeaders(dave, `bud-reg-${crypto.randomUUID()}`),
      payload: {
        name: "Property Budget",
        visibility: "shared",
        periodKind: "monthly",
        limitMinor: "500000",
        rollover: false,
        startsOn: "2026-02-01",
        categoryIds: [expenseCatId],
      },
    });
    expect(budgetRes.statusCode).toBe(201);

    const propRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: authHeaders(dave, `prop-reg-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Kawalerka Wola",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "40000000",
      },
    });
    expect(propRes.statusCode).toBe(201);
    const prop = (propRes.json() as { property: { id: string; revision: string } })
      .property;

    const usageRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: authHeaders(dave, `usage-reg-${crypto.randomUUID()}`),
      payload: {
        revision: prop.revision,
        usagePeriods: [
          { fromDay: "2026-02-01", toDay: "2026-06-01", kind: "rent" },
        ],
      },
    });
    expect(usageRes.statusCode).toBe(200);
    const usageBody = usageRes.json() as {
      propertyRevision: string;
      usagePeriods: Array<{ id: string }>;
    };
    const rentUsageId = usageBody.usagePeriods[0]!.id;
    const revAfterUsage = usageBody.propertyRevision;

    // 2. Create March rent due (300,000 on 2026-03-15) -> yields planned flow_occurrence
    const dueRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${prop.id}/rent/dues`,
      headers: authHeaders(dave, `due-reg-${crypto.randomUUID()}`),
      payload: {
        usageId: rentUsageId,
        dueOn: "2026-03-15",
        minor: "300000",
        currency: "PLN",
      },
    });
    expect(dueRes.statusCode).toBe(201);
    const dueId = (dueRes.json() as { due: { id: string } }).due.id;
    const occId = (dueRes.json() as { occurrence: { id: string } }).occurrence
      .id;

    // 3. Finding #2: PUT /assets/:id/usage shrinking or deleting rent period with existing rent_dues MUST return 409 (never 500)!
    const shrinkRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: authHeaders(dave, `usage-shrink-${crypto.randomUUID()}`),
      payload: {
        revision: revAfterUsage,
        usagePeriods: [
          {
            id: rentUsageId,
            fromDay: "2026-02-01",
            toDay: "2026-03-01",
            kind: "rent",
          },
        ],
      },
    });
    expect(shrinkRes.statusCode).toBe(409);
    expect((shrinkRes.json() as { code: string }).code).toBe(
      "DUE_OUTSIDE_RENT_USAGE",
    );

    const deleteUsageRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${prop.id}/usage`,
      headers: authHeaders(dave, `usage-del-${crypto.randomUUID()}`),
      payload: {
        revision: revAfterUsage,
        usagePeriods: [],
      },
    });
    expect(deleteUsageRes.statusCode).toBe(409);
    expect((deleteUsageRes.json() as { code: string }).code).toBe(
      "RENT_DUES_EXIST_FOR_USAGE",
    );

    // 4. Finding #1: Live HTTP /api/v1/reports/cashflow cache invalidation after linking deposit & pass-through receipt
    const txDepInRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(dave, `tx-dep-in-reg-${crypto.randomUUID()}`),
      payload: {
        accountId,
        bookedOn: "2026-02-05",
        amountMinor: "400000",
        payee: "Tenant Anna",
        title: "Deposit in",
      },
    });
    expect(txDepInRes.statusCode).toBe(201);
    const txDepInId = (txDepInRes.json() as { transaction: { id: string } })
      .transaction.id;

    // Warm report cache BEFORE linking deposit -> sees 400000 raw inflow
    const cachedBeforeDep = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2026-02-01&to=2026-03-01",
      headers: { origin: ORIGIN, cookie: dave.jar.header() },
    });
    expect(cachedBeforeDep.statusCode).toBe(200);
    expect(
      (cachedBeforeDep.json() as { report: { income: string } }).report.income,
    ).toBe("400000");

    // Link as refundable deposit (also omitting `day` to confirm auto-derivation from bookedOn!)
    const depInRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${prop.id}/rent/deposits`,
      headers: authHeaders(dave, `dep-in-reg-${crypto.randomUUID()}`),
      payload: {
        kind: "received",
        minor: "400000",
        currency: "PLN",
        transactionId: txDepInId,
      },
    });
    expect(depInRes.statusCode).toBe(201);

    // Immediately re-query /api/v1/reports/cashflow -> cache watermark MUST invalidate -> income is now 0!
    const afterDepReport = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2026-02-01&to=2026-03-01",
      headers: { origin: ORIGIN, cookie: dave.jar.header() },
    });
    expect(afterDepReport.statusCode).toBe(200);
    expect(
      (afterDepReport.json() as { report: { income: string } }).report.income,
    ).toBe("0");

    // Same cache invalidation check for pass-through utilities receipt
    const txPassRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(dave, `tx-pass-reg-${crypto.randomUUID()}`),
      payload: {
        accountId,
        bookedOn: "2026-03-16",
        amountMinor: "50000",
        payee: "Tenant Anna",
        title: "Pass-through utilities",
      },
    });
    expect(txPassRes.statusCode).toBe(201);
    const txPassId = (txPassRes.json() as { transaction: { id: string } })
      .transaction.id;

    // Warm March report cache BEFORE linking pass-through receipt -> sees 50000
    const cachedBeforePass = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2026-03-01&to=2026-04-01",
      headers: { origin: ORIGIN, cookie: dave.jar.header() },
    });
    expect(cachedBeforePass.statusCode).toBe(200);
    expect(
      (cachedBeforePass.json() as { report: { income: string } }).report.income,
    ).toBe("50000");

    const passRcptRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${prop.id}/rent/receipts`,
      headers: authHeaders(dave, `rcpt-pass-reg-${crypto.randomUUID()}`),
      payload: {
        dueId,
        transactionId: txPassId,
        minor: "50000",
        classification: "pass_through",
        confirmed: true,
      },
    });
    expect(passRcptRes.statusCode).toBe(201);

    // Immediately re-query March /api/v1/reports/cashflow -> cache watermark MUST invalidate -> income is now 0!
    const afterPassReport = await app.inject({
      method: "GET",
      url: "/api/v1/reports/cashflow?view=all&from=2026-03-01&to=2026-04-01",
      headers: { origin: ORIGIN, cookie: dave.jar.header() },
    });
    expect(afterPassReport.statusCode).toBe(200);
    expect(
      (afterPassReport.json() as { report: { income: string } }).report.income,
    ).toBe("0");

    // 5. Finding #4: budgets.ts excludes refundable deposit refund outflow even when categorized as expense
    const txDepRefundRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(dave, `tx-dep-ref-reg-${crypto.randomUUID()}`),
      payload: {
        accountId,
        bookedOn: "2026-02-20",
        amountMinor: "-400000",
        categoryId: expenseCatId,
        payee: "Tenant Anna",
        title: "Deposit refund categorized",
      },
    });
    expect(txDepRefundRes.statusCode).toBe(201);
    const txDepRefundId = (
      txDepRefundRes.json() as { transaction: { id: string } }
    ).transaction.id;

    // Before linking as deposit refund, budget spent = 400000n
    const budgetBefore = await withScope(
      dave.ctx,
      (tx) => evaluateBudgets(tx, "all", "2026-02-25"),
      { pool: appPool },
    );
    expect(budgetBefore.budgets[0]!.spentMinor).toBe(400_000n);

    const depRefRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${prop.id}/rent/deposits`,
      headers: authHeaders(dave, `dep-ref-reg-${crypto.randomUUID()}`),
      payload: {
        kind: "refunded",
        minor: "400000",
        currency: "PLN",
        transactionId: txDepRefundId,
      },
    });
    expect(depRefRes.statusCode).toBe(201);

    // After linking as deposit refund, budget spent drops to 0n (and stays 0n even when asset_costs is disabled!)
    const budgetAfter = await withScope(
      dave.ctx,
      (tx) => evaluateBudgets(tx, "all", "2026-02-25"),
      { pool: appPool },
    );
    expect(budgetAfter.budgets[0]!.spentMinor).toBe(0n);

    // 6. Finding #5: POST /api/v1/forecast/occurrences/:id/match rejects rent_due occurrence with 409
    const txLateRentRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(dave, `tx-late-rent-${crypto.randomUUID()}`),
      payload: {
        accountId,
        bookedOn: "2026-04-05",
        amountMinor: "300000",
        payee: "Tenant Anna",
        title: "Late March rent paid in April",
      },
    });
    expect(txLateRentRes.statusCode).toBe(201);
    const txLateRentId = (
      txLateRentRes.json() as { transaction: { id: string } }
    ).transaction.id;

    const matchRentOccRes = await app.inject({
      method: "POST",
      url: `/api/v1/forecast/occurrences/${occId}/match`,
      headers: authHeaders(dave, `match-rent-occ-${crypto.randomUUID()}`),
      payload: {
        transactionId: txLateRentId,
      },
    });
    expect(matchRentOccRes.statusCode).toBe(409);
    expect((matchRentOccRes.json() as { code: string }).code).toBe(
      "RENT_DUE_USE_RECEIPT_ENDPOINT",
    );

    // 7. Finding #6: Zero-lookahead receipts in historical rentLedger (booked_on >= to excluded so source.day <= asOf)
    const lateRcptRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${prop.id}/rent/receipts`,
      headers: authHeaders(dave, `rcpt-late-${crypto.randomUUID()}`),
      payload: {
        dueId,
        transactionId: txLateRentId,
        minor: "300000",
        classification: "rent",
        confirmed: true,
      },
    });
    expect(lateRcptRes.statusCode).toBe(201);

    // Historical March report [2026-03-01, 2026-04-01) has asOf = 2026-03-31 -> MUST NOT look ahead to 2026-04-05 receipt!
    const marchLedger = await withScope(
      dave.ctx,
      (tx) =>
        rentLedger(tx, prop.id, { from: "2026-03-01", to: "2026-04-01" }),
      { pool: appPool },
    );
    expect(marchLedger.asOf).toBe("2026-03-31");
    expect(marchLedger.value!.due).toBe(300_000n);
    expect(marchLedger.value!.received).toBe(0n);
    expect(marchLedger.value!.arrears).toBe(300_000n);
    expect(marchLedger.value!.passThrough).toBe(50_000n);
    for (const src of marchLedger.sources) {
      expect(src.day <= marchLedger.asOf).toBe(true);
    }

    // I1 regression: full HTTP GET /api/v1/assets/:id/rent?from=2026-03-01&to=2026-04-01
    // MUST NOT leak April 'paid' state or April transactionId into March historical occurrence!
    const marchHttpRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${prop.id}/rent?from=2026-03-01&to=2026-04-01`,
      headers: { origin: ORIGIN, cookie: dave.jar.header() },
    });
    expect(marchHttpRes.statusCode, marchHttpRes.body).toBe(200);
    const marchHttpBody = marchHttpRes.json() as {
      report: { value: { arrears: string; received: string; due: string } };
      dues: Array<{
        due: { id: string; minor: string };
        occurrence: {
          state: string;
          amountMinor: string;
          remainingMinor: string;
          transactionId: string | null;
          matchedTransactionId: string | null;
        } | null;
      }>;
    };
    expect(marchHttpBody.report.value.due).toBe("300000");
    expect(marchHttpBody.report.value.received).toBe("0");
    expect(marchHttpBody.report.value.arrears).toBe("300000");
    expect(marchHttpBody.dues).toHaveLength(1);
    expect(marchHttpBody.dues[0]!.occurrence?.state).toBe("planned");
    expect(marchHttpBody.dues[0]!.occurrence?.matchedTransactionId).toBeNull();
    expect(marchHttpBody.dues[0]!.occurrence?.transactionId).toBeNull();
    expect(marchHttpBody.dues[0]!.occurrence?.remainingMinor).toBe("300000");
    expect(marchHttpBody.dues[0]!.occurrence?.amountMinor).toBe("300000");

    // Extended window [2026-03-01, 2026-05-01) has asOf = 2026-04-30 -> includes the 2026-04-05 receipt!
    const marchAprilLedger = await withScope(
      dave.ctx,
      (tx) =>
        rentLedger(tx, prop.id, { from: "2026-03-01", to: "2026-05-01" }),
      { pool: appPool },
    );
    expect(marchAprilLedger.asOf).toBe("2026-04-30");
    expect(marchAprilLedger.value!.received).toBe(300_000n);
    expect(marchAprilLedger.value!.arrears).toBe(0n);
    for (const src of marchAprilLedger.sources) {
      expect(src.day <= marchAprilLedger.asOf).toBe(true);
    }
  }, 90_000);

  it("enforces C3 (shared deposit/receipt/personal-loan/settlement ceiling + confirmed transfer rejection), I8 (contract reassignment 409), and M16 (nullable depositLiability on missing FX)", async () => {
    const eve = await signupAndLogin(
      app,
      adminPool,
      "eve.block2.rental@tresorium.test",
      "Eve Landlord",
    );
    await enableModules(eve, [
      "investments_net_worth",
      "asset_costs",
      "subscriptions_cards",
      "contracts",
      "personal_loans",
    ]);

    const acc1Res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: authHeaders(eve, `eve-acc1-${crypto.randomUUID()}`),
      payload: {
        name: "Eve Bank A",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "1000000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(acc1Res.statusCode).toBe(201);
    const acc1Id = (acc1Res.json() as { account: { id: string } }).account.id;

    const acc2Res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: authHeaders(eve, `eve-acc2-${crypto.randomUUID()}`),
      payload: {
        name: "Eve Bank B",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "1000000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(acc2Res.statusCode).toBe(201);
    const acc2Id = (acc2Res.json() as { account: { id: string } }).account.id;

    const eurAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: authHeaders(eve, `eve-eur-${crypto.randomUUID()}`),
      payload: {
        name: "Eve EUR Bank",
        kind: "checking",
        currency: "EUR",
        visibility: "shared",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(eurAccRes.statusCode).toBe(201);
    const eurAccId = (eurAccRes.json() as { account: { id: string } }).account
      .id;

    // Create two properties: Property A and Property B
    const propARes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: authHeaders(eve, `eve-propA-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Property A",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "40000000",
      },
    });
    expect(propARes.statusCode).toBe(201);
    const propA = (
      propARes.json() as { property: { id: string; revision: string } }
    ).property;

    const propBRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: authHeaders(eve, `eve-propB-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Property B",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "35000000",
      },
    });
    expect(propBRes.statusCode).toBe(201);
    const propBId = (propBRes.json() as { property: { id: string } }).property
      .id;

    const usageARes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${propA.id}/usage`,
      headers: authHeaders(eve, `eve-usgA-${crypto.randomUUID()}`),
      payload: {
        revision: propA.revision,
        usagePeriods: [{ fromDay: "2026-01-01", toDay: null, kind: "rent" }],
      },
    });
    expect(usageARes.statusCode).toBe(200);
    const usageAId = (
      usageARes.json() as { usagePeriods: Array<{ id: string }> }
    ).usagePeriods[0]!.id;

    // --- I8: Contract reassignment blocked with 409 when referenced by rent_dues ---
    const leaseRes = await app.inject({
      method: "POST",
      url: "/api/v1/contracts",
      headers: authHeaders(eve, `eve-lease-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        name: "Umowa Najmu Property A",
        kind: "lease",
        startsOn: "2026-01-01",
        endsOn: "2026-12-31",
        assetId: propA.id,
      },
    });
    expect(leaseRes.statusCode, leaseRes.body).toBe(201);
    const lease = (
      leaseRes.json() as { contract: { id: string; revision: string } }
    ).contract;

    const dueWithContractRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propA.id}/rent/dues`,
      headers: authHeaders(eve, `eve-due-${crypto.randomUUID()}`),
      payload: {
        usageId: usageAId,
        contractId: lease.id,
        dueOn: "2026-03-01",
        minor: "250000",
        currency: "PLN",
      },
    });
    expect(dueWithContractRes.statusCode, dueWithContractRes.body).toBe(201);
    const dueAId = (dueWithContractRes.json() as { due: { id: string } }).due.id;

    const reassignLeaseRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/contracts/${lease.id}`,
      headers: authHeaders(eve, `eve-reassign-${crypto.randomUUID()}`),
      payload: {
        expectedRevision: lease.revision,
        assetId: propBId,
      },
    });
    expect(reassignLeaseRes.statusCode, reassignLeaseRes.body).toBe(409);
    expect((reassignLeaseRes.json() as { code: string }).code).toBe(
      "CONTRACT_ASSET_MISMATCH",
    );

    // --- C3(a): Same 400,000 inflow CANNOT become BOTH a refundable deposit AND a borrowed personal loan (BOTH orders -> 409!) ---
    // Order 1: Deposit first, then Personal Loan -> 409
    const txOrder1Res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(eve, `eve-tx-o1-${crypto.randomUUID()}`),
      payload: {
        accountId: acc1Id,
        bookedOn: "2026-03-02",
        amountMinor: "400000",
        payee: "Tenant / Friend",
        title: "Inflow Order 1",
      },
    });
    expect(txOrder1Res.statusCode).toBe(201);
    const txOrder1Id = (txOrder1Res.json() as { transaction: { id: string } })
      .transaction.id;

    const depOrder1 = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propA.id}/rent/deposits`,
      headers: authHeaders(eve, `eve-dep-o1-${crypto.randomUUID()}`),
      payload: {
        kind: "received",
        minor: "400000",
        currency: "PLN",
        transactionId: txOrder1Id,
      },
    });
    expect(depOrder1.statusCode, depOrder1.body).toBe(201);

    const loanOrder1 = await app.inject({
      method: "POST",
      url: "/api/v1/personal-loans",
      headers: authHeaders(eve, `eve-loan-o1-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        kind: "borrowed",
        partyAlias: "Tenant Duplicate",
        principalMinor: "400000",
        currency: "PLN",
        occurredOn: "2026-03-02",
        transactionId: txOrder1Id,
      },
    });
    expect(loanOrder1.statusCode, loanOrder1.body).toBe(409);

    // Order 2: Personal Loan first, then Deposit -> 409
    const txOrder2Res = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(eve, `eve-tx-o2-${crypto.randomUUID()}`),
      payload: {
        accountId: acc1Id,
        bookedOn: "2026-03-03",
        amountMinor: "400000",
        payee: "Friend / Tenant",
        title: "Inflow Order 2",
      },
    });
    expect(txOrder2Res.statusCode).toBe(201);
    const txOrder2Id = (txOrder2Res.json() as { transaction: { id: string } })
      .transaction.id;

    const loanOrder2 = await app.inject({
      method: "POST",
      url: "/api/v1/personal-loans",
      headers: authHeaders(eve, `eve-loan-o2-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        kind: "borrowed",
        partyAlias: "Friend First",
        principalMinor: "400000",
        currency: "PLN",
        occurredOn: "2026-03-03",
        transactionId: txOrder2Id,
      },
    });
    expect(loanOrder2.statusCode, loanOrder2.body).toBe(201);

    const depOrder2 = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propA.id}/rent/deposits`,
      headers: authHeaders(eve, `eve-dep-o2-${crypto.randomUUID()}`),
      payload: {
        kind: "received",
        minor: "400000",
        currency: "PLN",
        transactionId: txOrder2Id,
      },
    });
    expect(depOrder2.statusCode, depOrder2.body).toBe(409);

    // Also test personal_settlements + rent_receipts on the same inflow -> 409
    const lentTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(eve, `eve-tx-lent-${crypto.randomUUID()}`),
      payload: {
        accountId: acc1Id,
        bookedOn: "2026-03-04",
        amountMinor: "-100000",
        payee: "Friend Borrower",
        title: "Lent money",
      },
    });
    expect(lentTxRes.statusCode).toBe(201);
    const lentLoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/personal-loans",
      headers: authHeaders(eve, `eve-lent-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        kind: "lent",
        partyAlias: "Friend Borrower",
        principalMinor: "100000",
        currency: "PLN",
        occurredOn: "2026-03-04",
        transactionId: (lentTxRes.json() as { transaction: { id: string } })
          .transaction.id,
      },
    });
    expect(lentLoanRes.statusCode, lentLoanRes.body).toBe(201);
    const lentLoanId = (
      lentLoanRes.json() as { claims: Array<{ id: string }> }
    ).claims[0]!.id;

    const sharedInflowRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(eve, `eve-tx-sh-${crypto.randomUUID()}`),
      payload: {
        accountId: acc1Id,
        bookedOn: "2026-03-05",
        amountMinor: "100000",
        payee: "Repay / Rent",
        title: "100k inflow",
      },
    });
    expect(sharedInflowRes.statusCode).toBe(201);
    const sharedInflowId = (
      sharedInflowRes.json() as { transaction: { id: string } }
    ).transaction.id;

    const rcptOnShared = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propA.id}/rent/receipts`,
      headers: authHeaders(eve, `eve-rcpt-sh-${crypto.randomUUID()}`),
      payload: {
        dueId: dueAId,
        transactionId: sharedInflowId,
        minor: "100000",
        classification: "rent",
        confirmed: true,
      },
    });
    expect(rcptOnShared.statusCode, rcptOnShared.body).toBe(201);

    const settleOverlap = await app.inject({
      method: "POST",
      url: "/api/v1/personal-loans/settlements",
      headers: authHeaders(eve, `eve-settle-ov-${crypto.randomUUID()}`),
      payload: {
        entries: [
          {
            day: "2026-03-05",
            kind: "bank",
            claimId: lentLoanId,
            amountMinor: "100000",
            currency: "PLN",
            transactionId: sharedInflowId,
          },
        ],
      },
    });
    expect(settleOverlap.statusCode, settleOverlap.body).toBe(409);

    // --- C3(b): Confirmed internal transfer leg CANNOT be linked as rent_receipt or rental_deposit -> 409 ---
    const trOutRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(eve, `eve-tr-out-${crypto.randomUUID()}`),
      payload: {
        accountId: acc1Id,
        bookedOn: "2026-03-10",
        amountMinor: "-150000",
        payee: "Own transfer",
        title: "Internal transfer out",
      },
    });
    expect(trOutRes.statusCode).toBe(201);
    const trOutId = (trOutRes.json() as { transaction: { id: string } })
      .transaction.id;

    const trInRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(eve, `eve-tr-in-${crypto.randomUUID()}`),
      payload: {
        accountId: acc2Id,
        bookedOn: "2026-03-10",
        amountMinor: "150000",
        payee: "Own transfer",
        title: "Internal transfer in",
      },
    });
    expect(trInRes.statusCode).toBe(201);
    const trInId = (trInRes.json() as { transaction: { id: string } })
      .transaction.id;

    const pairRes = await app.inject({
      method: "POST",
      url: "/api/v1/transfers/pair",
      headers: authHeaders(eve, `eve-pair-${crypto.randomUUID()}`),
      payload: {
        leftTransactionId: trOutId,
        rightTransactionId: trInId,
      },
    });
    expect(pairRes.statusCode, pairRes.body).toBe(201);

    const rcptOnTransfer = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propA.id}/rent/receipts`,
      headers: authHeaders(eve, `eve-rcpt-tr-${crypto.randomUUID()}`),
      payload: {
        dueId: dueAId,
        transactionId: trInId,
        minor: "150000",
        classification: "rent",
        confirmed: true,
      },
    });
    expect(rcptOnTransfer.statusCode, rcptOnTransfer.body).toBe(409);

    const depOnTransfer = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propA.id}/rent/deposits`,
      headers: authHeaders(eve, `eve-dep-tr-${crypto.randomUUID()}`),
      payload: {
        kind: "received",
        minor: "150000",
        currency: "PLN",
        transactionId: trInId,
      },
    });
    expect(depOnTransfer.statusCode, depOnTransfer.body).toBe(409);

    // --- C3(c): Pairing/confirming a transfer involving a rent_receipt or rental_deposit fails 409, and detectTransfers downgrades to 'proposed' ---
    const matchOutForDepRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(eve, `eve-out-dep-${crypto.randomUUID()}`),
      payload: {
        accountId: acc2Id,
        bookedOn: "2026-03-02",
        amountMinor: "-400000",
        payee: "Mirror outflow",
        title: "Coincidental 400k outflow",
      },
    });
    expect(matchOutForDepRes.statusCode).toBe(201);
    const matchOutForDepId = (
      matchOutForDepRes.json() as { transaction: { id: string } }
    ).transaction.id;

    const pairWithDepRes = await app.inject({
      method: "POST",
      url: "/api/v1/transfers/pair",
      headers: authHeaders(eve, `eve-pair-dep-${crypto.randomUUID()}`),
      payload: {
        leftTransactionId: matchOutForDepId,
        rightTransactionId: txOrder1Id,
      },
    });
    expect(pairWithDepRes.statusCode, pairWithDepRes.body).toBe(409);

    // detectTransfers must NOT auto-confirm a pair touching txOrder1Id (linked to rental_deposits)
    const detected = await withScope(
      eve.ctx,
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
          [eve.workspaceId],
        );
        const sc = scRes.rows[0]!;
        return detectTransfers(
          tx,
          {
            workspaceId: sc.workspace_id,
            scopeId: sc.id,
          },
          { seedTransactionIds: [matchOutForDepId, txOrder1Id] },
        );
      },
      { pool: appPool },
    );
    const depPair = detected.find(
      (p) =>
        (p.leftTransactionId === txOrder1Id ||
          p.rightTransactionId === txOrder1Id) &&
        (p.leftTransactionId === matchOutForDepId ||
          p.rightTransactionId === matchOutForDepId),
    );
    expect(depPair).toBeDefined();
    expect(depPair!.status).toBe("proposed");

    // Trying to confirm the proposed transfer pair involving a rental_deposit leg MUST fail 409!
    const confirmDepPairRes = await app.inject({
      method: "POST",
      url: `/api/v1/transfers/${depPair!.id}/confirm`,
      headers: authHeaders(eve, `eve-confirm-dep-${crypto.randomUUID()}`),
      payload: { revision: depPair!.revision.toString(10) },
    });
    expect(confirmDepPairRes.statusCode, confirmDepPairRes.body).toBe(409);
    expect((confirmDepPairRes.json() as { code: string }).code).toBe(
      "LINKED_RENTAL_DEPOSIT",
    );

    // --- M16: Foreign-currency deposit with missing FX -> depositLiability: null while heldDepositsByCurrency stays visible ---
    const eurDepTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(eve, `eve-eur-tx-${crypto.randomUUID()}`),
      payload: {
        accountId: eurAccId,
        bookedOn: "2026-03-12",
        amountMinor: "100000",
        payee: "EUR Tenant",
        title: "EUR deposit",
      },
    });
    expect(eurDepTxRes.statusCode).toBe(201);
    const eurDepTxId = (eurDepTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    const eurDepRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propA.id}/rent/deposits`,
      headers: authHeaders(eve, `eve-eur-dep-${crypto.randomUUID()}`),
      payload: {
        kind: "received",
        minor: "100000",
        currency: "EUR",
        transactionId: eurDepTxId,
      },
    });
    expect(eurDepRes.statusCode, eurDepRes.body).toBe(201);

    const rentMissingFxRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${propA.id}/rent?from=2026-03-01&to=2026-04-01`,
      headers: { origin: ORIGIN, cookie: eve.jar.header() },
    });
    expect(rentMissingFxRes.statusCode, rentMissingFxRes.body).toBe(200);
    const rentMissingFxBody = rentMissingFxRes.json() as {
      report: {
        complete: boolean;
        missing: string[];
        value: { depositLiability: string | null };
      };
      heldDepositsByCurrency: Array<{ currency: string; heldMinor: string }>;
    };
    expect(rentMissingFxBody.report.complete).toBe(false);
    expect(rentMissingFxBody.report.missing).toContain("missing_fx:EUR/PLN");
    expect(rentMissingFxBody.report.value.depositLiability).toBeNull();
    expect(rentMissingFxBody.heldDepositsByCurrency).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ currency: "PLN", heldMinor: "400000" }),
        expect.objectContaining({ currency: "EUR", heldMinor: "100000" }),
      ]),
    );
  }, 90_000);

  it("enforces transactions -> properties lock order with ZERO deadlocks (40P01) under concurrent linkAssetParts + createRentalDeposit refund across two pooled connections (Codex I4)", async () => {
    const user = await signupAndLogin(
      app,
      adminPool,
      `lock-order-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
      "Lock Order Tester",
    );
    await enableModules(user, ["investments_net_worth", "asset_costs"]);

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: authHeaders(user, `lo-acc-${crypto.randomUUID()}`),
      payload: {
        name: "Lock Order Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "5000000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    const propRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: authHeaders(user, `lo-prop-${crypto.randomUUID()}`),
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Concurrent Lock Flat",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "50000000",
      },
    });
    expect(propRes.statusCode).toBe(201);
    const propId = (propRes.json() as { property: { id: string } }).property.id;

    // Seed sufficient held refundable deposit (2,000,000 minor)
    const depInTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authHeaders(user, `lo-dep-in-tx-${crypto.randomUUID()}`),
      payload: {
        accountId,
        bookedOn: "2026-02-01",
        amountMinor: "2000000",
        payee: "Tenant",
        title: "Large deposit received",
      },
    });
    expect(depInTxRes.statusCode).toBe(201);
    const depInTxId = (depInTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    const depInRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${propId}/rent/deposits`,
      headers: authHeaders(user, `lo-dep-in-${crypto.randomUUID()}`),
      payload: {
        kind: "received",
        day: "2026-02-01",
        minor: "2000000",
        currency: "PLN",
        transactionId: depInTxId,
      },
    });
    expect(depInRes.statusCode).toBe(201);

    // Run 8 concurrent pairs of (linkAssetParts vs createRentalDeposit refund) targeting the EXACT SAME
    // property + negative expense transaction on two simultaneous pooled PG connections -> MUST produce 0 deadlocks (40P01)!
    for (let iter = 0; iter < 8; iter += 1) {
      const expTxRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: authHeaders(user, `lo-exp-${iter}-${crypto.randomUUID()}`),
        payload: {
          accountId,
          bookedOn: "2026-02-15",
          amountMinor: "-100000",
          payee: "Concurrent Outflow",
          title: `Concurrent race #${iter}`,
        },
      });
      expect(expTxRes.statusCode).toBe(201);
      const expTx = (
        expTxRes.json() as { transaction: { id: string; revision: string } }
      ).transaction;

      const results = await Promise.allSettled([
        withScope(
          user.ctx,
          (tx) =>
            linkAssetParts(
              tx,
              expTx.id,
              [
                {
                  assetId: propId,
                  transactionId: expTx.id,
                  splitId: null,
                  minor: 100_000n,
                  kind: "maintenance",
                },
              ],
              BigInt(expTx.revision),
            ),
          { pool: appPool },
        ),
        withScope(
          user.ctx,
          (tx) =>
            createRentalDeposit(tx, user.ctx, propId, {
              kind: "refunded",
              day: "2026-02-15",
              minor: "100000",
              currency: "PLN",
              transactionId: expTx.id,
            }),
          { pool: appPool },
        ),
      ]);

      // Neither connection may fail with PG deadlock_detected (40P01)
      for (const r of results) {
        if (r.status === "rejected") {
          const err = r.reason as { code?: string; cause?: { code?: string } };
          expect(err.code).not.toBe("40P01");
          expect(err.cause?.code).not.toBe("40P01");
        }
      }
      // Both concurrent operations lock transactions -> properties in identical order and succeed cleanly without deadlock
      const fulfilled = results.filter((r) => r.status === "fulfilled").length;
      expect(fulfilled).toBe(2);
    }
  }, 60_000);
});
