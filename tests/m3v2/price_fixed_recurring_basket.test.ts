import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { linkAssetParts } from "../../apps/api/src/assetCosts.js";
import { getPersonalInflation } from "../../apps/api/src/inflation.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  ForecastResponseSchema,
  PersonalInflationResponseSchema,
} from "../../packages/contracts/src/http.js";
import {
  analyzePriceIndex,
  type Ctx,
  type Inflation,
  type PricePair,
  priceIndex,
  RELEASED_MODULES,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { assertM3v2Namespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ORIGIN = "http://localhost:3494";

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
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
    },
    payload: {
      email,
      password: "TresoriumInflation!2026",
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

  const scopesRes = await adminPool.query<{ id: string; visibility: string }>(
    "SELECT id, visibility FROM public.scopes WHERE workspace_id = $1::uuid AND owner_user_id = $2::uuid",
    [workspaceId, userId],
  );
  const sharedScopeId = scopesRes.rows.find((s) => s.visibility === "shared")!.id;
  const privateScopeId = scopesRes.rows.find((s) => s.visibility === "private")!.id;

  return {
    jar,
    csrfToken,
    userId,
    workspaceId,
    sharedScopeId,
    privateScopeId,
    ctx: {
      workspace_id: workspaceId,
      user_id: userId,
      role: "owner" as const,
    } satisfies Ctx,
  };
}

describe("M3v2-34 · Pure core priceIndex & analyzePriceIndex", () => {
  it("computes exact Laspeyres rate 9/125 and decomposition for fixed basket 100000n -> 107200n", () => {
    const rows: PricePair[] = [
      {
        key: "fiber-internet",
        basePrice: { n: 100000n, d: 1n },
        currentPrice: { n: 107200n, d: 1n },
        baseQty: { atoms: 1n, scale: 0 },
        currentQty: { atoms: 1n, scale: 0 },
      },
    ];

    const result: Inflation = priceIndex(rows, 7200n, 0);
    expect(result.rate).toEqual({ n: 9n, d: 125n });
    expect(result.priceDelta).toBe(7200n);
    expect(result.quantityDelta).toBe(0n);
    expect(result.mixDelta).toBe(0n);
    expect(result.matched).toBe(1);
    expect(result.excluded).toBe(0);

    // Without totalChange -> mixDelta is null
    const withoutTotal = priceIndex(rows);
    expect(withoutTotal.rate).toEqual({ n: 9n, d: 125n });
    expect(withoutTotal.priceDelta).toBe(7200n);
    expect(withoutTotal.quantityDelta).toBe(0n);
    expect(withoutTotal.mixDelta).toBeNull();
  });

  it("reports 0% inflation when quantity doubles at the same unit price", () => {
    const rows: PricePair[] = [
      {
        key: "streaming-plan",
        basePrice: { n: 5000n, d: 1n },
        currentPrice: { n: 5000n, d: 1n },
        baseQty: { atoms: 1n, scale: 0 },
        currentQty: { atoms: 2n, scale: 0 },
      },
    ];

    const result = priceIndex(rows, 8500n, 1);
    expect(result.rate).toEqual({ n: 0n, d: 1n });
    expect(result.priceDelta).toBe(0n);
    expect(result.quantityDelta).toBe(5000n);
    expect(result.mixDelta).toBe(3500n);
    expect(result.matched).toBe(1);
    expect(result.excluded).toBe(1);
  });

  it("returns rate: null when no comparable pairs exist and skips unit-mismatched or invalid pairs", () => {
    expect(priceIndex([])).toEqual({
      rate: null,
      priceDelta: 0n,
      quantityDelta: 0n,
      mixDelta: null,
      matched: 0,
      excluded: 0,
    });

    const invalidPairs: PricePair[] = [
      {
        key: "unit-mismatch",
        basePrice: { n: 1000n, d: 1n },
        currentPrice: { n: 1100n, d: 1n },
        baseQty: { atoms: 500n, scale: 3, unit: "ml" },
        currentQty: { atoms: 500n, scale: 3, unit: "g" },
      },
      {
        key: "zero-qty",
        basePrice: { n: 1000n, d: 1n },
        currentPrice: { n: 1100n, d: 1n },
        baseQty: { atoms: 0n, scale: 0 },
        currentQty: { atoms: 1n, scale: 0 },
      },
    ];
    expect(priceIndex(invalidPairs, 500n, 2)).toEqual({
      rate: null,
      priceDelta: 0n,
      quantityDelta: 0n,
      mixDelta: null,
      matched: 0,
      excluded: 4,
    });
  });

  it("handles deflation (negative rate) and Task 35 shrinkflation decomposition exactly", () => {
    // Deflation: 20000n -> 18000n (-10% = -1/10)
    const deflation = priceIndex([
      {
        key: "mobile-plan",
        basePrice: { n: 20000n, d: 1n },
        currentPrice: { n: 18000n, d: 1n },
        baseQty: { atoms: 1n, scale: 0 },
        currentQty: { atoms: 1n, scale: 0 },
      },
    ]);
    expect(deflation.rate).toEqual({ n: -1n, d: 10n });
    expect(deflation.priceDelta).toBe(-2000n);
    expect(deflation.quantityDelta).toBe(0n);

    // Shrinkflation: 500n for 500g (0.5 kg -> 1000n/kg), then 500n for 400g (0.4 kg -> 1250n/kg)
    const shrink = analyzePriceIndex([
      {
        key: "butter-block",
        basePrice: { n: 1000n, d: 1n },
        currentPrice: { n: 1250n, d: 1n },
        baseQty: { atoms: 500n, scale: 3, unit: "kg" },
        currentQty: { atoms: 400n, scale: 3, unit: "kg" },
      },
    ]);
    expect(shrink.inflation.rate).toEqual({ n: 1n, d: 4n });
    expect([shrink.inflation.priceDelta, shrink.inflation.quantityDelta]).toEqual([
      125n,
      -125n,
    ]);
    expect(
      shrink.inflation.priceDelta + shrink.inflation.quantityDelta,
    ).toBe(0n);
    expect(shrink.items[0]?.baseSpendMinor).toBe(500n);
    expect(shrink.items[0]?.currentSpendMinor).toBe(500n);
  });

  it("reconciles item priceDeltaMinor and quantityDeltaMinor sums exactly with headline effects on half-minor splits (Codex I2)", () => {
    const res = analyzePriceIndex([
      {
        key: "item-a",
        basePrice: { n: 100n, d: 1n },
        currentPrice: { n: 201n, d: 2n },
        baseQty: { atoms: 1n, scale: 0 },
        currentQty: { atoms: 2n, scale: 0 },
      },
      {
        key: "item-b",
        basePrice: { n: 100n, d: 1n },
        currentPrice: { n: 201n, d: 2n },
        baseQty: { atoms: 1n, scale: 0 },
        currentQty: { atoms: 2n, scale: 0 },
      },
    ]);

    expect(res.inflation.priceDelta).toBe(1n);
    expect(res.inflation.quantityDelta).toBe(201n);
    const sumPrice = res.items.reduce((acc, it) => acc + it.priceDeltaMinor, 0n);
    const sumQty = res.items.reduce((acc, it) => acc + it.quantityDeltaMinor, 0n);
    expect(sumPrice).toBe(res.inflation.priceDelta);
    expect(sumQty).toBe(res.inflation.quantityDelta);
    for (const item of res.items) {
      expect(item.priceDeltaMinor + item.quantityDeltaMinor).toBe(
        item.currentSpendMinor - item.baseSpendMinor,
      );
    }
  });

  it("releases personal_inflation in RELEASED_MODULES and enforces EN/PL locale parity", () => {
    expect(RELEASED_MODULES.has("personal_inflation")).toBe(true);
    expect(() => assertM3v2Namespaces()).not.toThrow();
  });
});

describe("M3v2-34 · Level 1 Personal Inflation API, Deduplication, Energy Weighting, Scope & Forecast", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());

    adminPool = db.createPool(db.connectionString);
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
    );
    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  async function createApp() {
    return buildServer({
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
  }

  it("enforces opt-in 403, level 2 403, PAT 403, Task 11 dedupe, variable bill exclusion, quantity-weighted fuel/kWh, zero AI/OCR calls, and off->on preservation", async () => {
    const app = await createApp();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      const owner = await signUpUser(
        app,
        adminPool,
        `infl-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
        "Inflation Owner",
      );

      // 1. Default OFF -> 403 MODULE_DISABLED
      const disabledRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?baseFrom=2025-01-01&baseTo=2025-04-01&currentFrom=2026-01-01&currentTo=2026-04-01&level=1",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(disabledRes.statusCode).toBe(403);
      expect((disabledRes.json() as { code: string }).code).toBe("MODULE_DISABLED");

      // 2. Enable needed modules (NO ai_assistant, NO receipts_invoices!)
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-enable-1",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: [
            "subscriptions_cards",
            "contracts",
            "investments_net_worth",
            "asset_costs",
            "personal_inflation",
          ],
        },
      });
      expect(enableRes.statusCode).toBe(200);

      // 3. Level 2 returns 403 (until Task 35)
      const level2Res = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?baseFrom=2025-01-01&baseTo=2025-04-01&currentFrom=2026-01-01&currentTo=2026-04-01&level=2",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(level2Res.statusCode).toBe(403);

      // Direct service call with level 2 also throws 403 ForbiddenError
      await expect(
        withScope(
          owner.ctx,
          (tx) =>
            getPersonalInflation(
              tx,
              "all",
              { from: "2025-01-01", to: "2025-04-01" },
              { from: "2026-01-01", to: "2026-04-01" },
              2,
            ),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ statusCode: 403 });

      // 4. PAT is rejected with 403 (requireSessionOnly: true)
      const patRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          name: "Inflation Probe PAT",
          scopes: ["read:finance", "read:reports"],
        },
      });
      expect(patRes.statusCode).toBe(201);
      const patToken = (patRes.json() as { token: string }).token;

      const patGetRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?baseFrom=2025-01-01&baseTo=2025-04-01&currentFrom=2026-01-01&currentTo=2026-04-01",
        headers: { authorization: `Bearer ${patToken}` },
      });
      expect(patGetRes.statusCode).toBe(403);

      // 5. Seed account, payment method, linked contract + subscription (Task 11 dedupe),
      //    variable unmetered utility contract, variable fluctuating scheduled flow,
      //    and vehicle fuel + EV kWh fills!
      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-acc-1",
          "content-type": "application/json",
        },
        payload: {
          name: "Main Checking",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "5000000",
          openingBalanceOn: "2025-01-01",
        },
      });
      expect(accRes.statusCode).toBe(201);
      const accountId = (accRes.json() as { account: { id: string } }).account.id;

      const pmRes = await app.inject({
        method: "POST",
        url: "/api/v1/payment-methods",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-pm-1",
          "content-type": "application/json",
        },
        payload: {
          accountId,
          ownerId: owner.userId,
          label: "Main Card",
          kind: "standing_order",
        },
      });
      expect(pmRes.statusCode).toBe(201);
      const pmId = (pmRes.json() as { paymentMethod: { id: string } }).paymentMethod
        .id;

      // 5a. Subscription + linked Contract + ContractPayment (must deduplicate to ONE item!)
      const subRes = await app.inject({
        method: "POST",
        url: "/api/v1/subscriptions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-sub-1",
          "content-type": "application/json",
        },
        payload: {
          paymentMethodId: pmId,
          payee: "FiberNet ISP",
          label: "Fiber Internet 1Gbps",
          amountMinor: "100000",
          currency: "PLN",
          cadence: "monthly",
          anchorDay: 10,
          nextDueOn: "2025-01-10",
        },
      });
      expect(subRes.statusCode).toBe(201);
      const subId = (subRes.json() as { subscription: { id: string } })
        .subscription.id;

      const contractRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-contract-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          name: "FiberNet Contract",
          provider: "FiberNet ISP",
          kind: "telecom",
          startsOn: "2025-01-01",
          endsOn: "2027-01-01",
          autoRenew: true,
          noticeUnit: "months",
          noticeCount: 1,
          subscriptionId: subId,
          verified: true,
        },
      });
      expect(contractRes.statusCode).toBe(201);
      const contractId = (contractRes.json() as { contract: { id: string } })
        .contract.id;

      const cpRes = await app.inject({
        method: "POST",
        url: `/api/v1/contracts/${contractId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-cp-1",
          "content-type": "application/json",
        },
        payload: {
          label: "Fiber Monthly Tariff",
          amountMinor: "100000",
          currency: "PLN",
          cadence: "monthly",
          startsOn: "2025-01-10",
          nextDueOn: "2025-01-10",
          subscriptionId: subId,
        },
      });
      expect(cpRes.statusCode).toBe(201);
      const cpId = (cpRes.json() as { payment: { id: string } }).payment.id;

      // Helper to post an expense transaction
      const postTx = async (day: string, amountMinor: string, payee: string) => {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/transactions",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `infl-tx-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: {
            accountId,
            bookedOn: day,
            amountMinor,
            payee,
            title: payee,
          },
        });
        expect(res.statusCode).toBe(201);
        return (res.json() as { transaction: { id: string } }).transaction.id;
      };

      // Helper to create & match a flow occurrence
      const createPaidOcc = async (opts: {
        occurrenceKey: string;
        dueOn: string;
        amountMinor: string;
        txId: string;
        subscriptionId?: string;
        contractPaymentId?: string;
        scheduledFlowId?: string;
      }) => {
        const createRes = await app.inject({
          method: "POST",
          url: "/api/v1/forecast/occurrences",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `infl-occ-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: {
            occurrenceKey: opts.occurrenceKey,
            dueOn: opts.dueOn,
            amountMinor: opts.amountMinor,
            currency: "PLN",
            ...(opts.subscriptionId ? { subscriptionId: opts.subscriptionId } : {}),
            ...(opts.contractPaymentId
              ? { contractPaymentId: opts.contractPaymentId }
              : {}),
            ...(opts.scheduledFlowId
              ? { scheduledFlowId: opts.scheduledFlowId }
              : {}),
          },
        });
        expect(createRes.statusCode).toBe(201);
        const occ = (createRes.json() as { occurrence: { id: string; revision: string } })
          .occurrence;
        const matchRes = await app.inject({
          method: "POST",
          url: `/api/v1/forecast/occurrences/${occ.id}/match`,
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `infl-match-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: {
            transactionId: opts.txId,
            revision: occ.revision,
          },
        });
        expect(matchRes.statusCode).toBe(200);
        return occ.id;
      };

      // Base period 2025-01-01..2025-02-01: FiberNet paid 100000n (linked to BOTH subId and cpId!)
      const fiberBaseTx = await postTx("2025-01-10", "-100000", "FiberNet ISP");
      await createPaidOcc({
        occurrenceKey: `subscription:${subId}:2025-01-10`,
        dueOn: "2025-01-10",
        amountMinor: "-100000",
        txId: fiberBaseTx,
        subscriptionId: subId,
        contractPaymentId: cpId,
      });

      // Current period 2026-01-01..2026-02-01: FiberNet paid 107200n (linked via cpId -> same series as subId!)
      const fiberCurTx = await postTx("2026-01-10", "-107200", "FiberNet ISP");
      await createPaidOcc({
        occurrenceKey: `contract:${cpId}:2026-01-10`,
        dueOn: "2026-01-10",
        amountMinor: "-107200",
        txId: fiberCurTx,
        contractPaymentId: cpId,
      });

      // 5b. Variable unmetered utility contract (`kind: "utilities"`) -> MUST be excluded!
      const utilContractRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-util-contract",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          name: "PGE Electricity",
          provider: "PGE",
          kind: "utilities",
          startsOn: "2025-01-01",
          endsOn: "2027-01-01",
          autoRenew: true,
          noticeUnit: "months",
          noticeCount: 1,
          verified: true,
        },
      });
      expect(utilContractRes.statusCode).toBe(201);
      const utilContractId = (utilContractRes.json() as { contract: { id: string } })
        .contract.id;

      const utilCpRes = await app.inject({
        method: "POST",
        url: `/api/v1/contracts/${utilContractId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-util-cp",
          "content-type": "application/json",
        },
        payload: {
          label: "PGE Monthly Bill",
          amountMinor: "25000",
          currency: "PLN",
          cadence: "monthly",
          startsOn: "2025-01-15",
          nextDueOn: "2025-01-15",
        },
      });
      expect(utilCpRes.statusCode).toBe(201);
      const utilCpId = (utilCpRes.json() as { payment: { id: string } }).payment.id;

      const utilBaseTx = await postTx("2025-01-15", "-24000", "PGE");
      await createPaidOcc({
        occurrenceKey: `contract:${utilCpId}:2025-01-15`,
        dueOn: "2025-01-15",
        amountMinor: "-24000",
        txId: utilBaseTx,
        contractPaymentId: utilCpId,
      });
      const utilCurTx = await postTx("2026-01-15", "-31000", "PGE");
      await createPaidOcc({
        occurrenceKey: `contract:${utilCpId}:2026-01-15`,
        dueOn: "2026-01-15",
        amountMinor: "-31000",
        txId: utilCurTx,
        contractPaymentId: utilCpId,
      });

      // Verify recurring-only basket in Jan 2025 vs Jan 2026:
      // Matched: ONLY FiberNet (100000 -> 107200 => rate 9/125, priceDelta 7200, quantityDelta 0)
      // Excluded: PGE utilities (variable_bill_no_quantity) -> goes into mixDelta (31000 - 24000 = 7000)!
      const janRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01&level=1",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(janRes.statusCode).toBe(200);
      const janBody = PersonalInflationResponseSchema.parse(janRes.json());
      expect(janBody.level).toBe(1);
      expect(janBody.report.value).toEqual({
        rate: { n: "9", d: "125" },
        priceDelta: "7200",
        quantityDelta: "0",
        mixDelta: "7000",
        matched: 1,
        excluded: 1,
      });
      expect(janBody.contributions).toHaveLength(1);
      expect(janBody.exclusions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            reason: "variable_bill_no_quantity",
          }),
        ]),
      );

      // When includeTotalChange=false -> mixDelta is null
      const noMixRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01&includeTotalChange=false",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(noMixRes.statusCode).toBe(200);
      const noMixBody = PersonalInflationResponseSchema.parse(noMixRes.json());
      expect(noMixBody.report.value?.mixDelta).toBeNull();
      expect(noMixBody.report.value?.rate).toEqual({ n: "9", d: "125" });

      // 5c. Fluctuating scheduled flow (without utility contract kind) in Feb-Mar window
      const varFlowRes = await app.inject({
        method: "POST",
        url: "/api/v1/scheduled-flows",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-var-sf",
          "content-type": "application/json",
        },
        payload: {
          label: "Water & Sewage",
          kind: "expense",
          amountMinor: "20000",
          currency: "PLN",
          cadence: "monthly",
          startOn: "2025-02-01",
          visibility: "shared",
        },
      });
      expect(varFlowRes.statusCode).toBe(201);
      const varFlowId = (varFlowRes.json() as { scheduledFlow: { id: string } })
        .scheduledFlow.id;

      const waterTx1 = await postTx("2025-02-05", "-21000", "Water Co");
      const waterTx2 = await postTx("2025-03-05", "-26000", "Water Co");
      const waterTx3 = await postTx("2026-02-05", "-22500", "Water Co");
      const waterTx4 = await postTx("2026-03-05", "-29000", "Water Co");
      await createPaidOcc({
        occurrenceKey: `scheduled_flow:${varFlowId}:2025-02-05`,
        dueOn: "2025-02-05",
        amountMinor: "-21000",
        txId: waterTx1,
        scheduledFlowId: varFlowId,
      });
      await createPaidOcc({
        occurrenceKey: `scheduled_flow:${varFlowId}:2025-03-05`,
        dueOn: "2025-03-05",
        amountMinor: "-26000",
        txId: waterTx2,
        scheduledFlowId: varFlowId,
      });
      await createPaidOcc({
        occurrenceKey: `scheduled_flow:${varFlowId}:2026-02-05`,
        dueOn: "2026-02-05",
        amountMinor: "-22500",
        txId: waterTx3,
        scheduledFlowId: varFlowId,
      });
      await createPaidOcc({
        occurrenceKey: `scheduled_flow:${varFlowId}:2026-03-05`,
        dueOn: "2026-03-05",
        amountMinor: "-29000",
        txId: waterTx4,
        scheduledFlowId: varFlowId,
      });

      // 5d. Vehicle fuel & EV charging in Feb-Mar window (quantity-weighted unit price!)
      const vehRes = await app.inject({
        method: "POST",
        url: "/api/v1/assets/properties",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-veh-1",
          "content-type": "application/json",
        },
        payload: {
          name: "PHEV Wagon",
          assetKind: "vehicle",
          currency: "PLN",
          acquiredOn: "2024-01-01",
          acquisitionCostMinor: "12000000",
          visibility: "shared",
        },
      });
      expect(vehRes.statusCode).toBe(201);
      const vehicleId = (vehRes.json() as { property: { id: string } }).property
        .id;

      const addEnergyFill = async (opts: {
        day: string;
        km: string;
        carrier: "fuel" | "electric";
        atoms: string;
        scale: number;
        costMinor: string;
      }) => {
        const txId = await postTx(
          opts.day,
          `-${opts.costMinor}`,
          opts.carrier === "fuel" ? "Orlen Station" : "GreenWay EV",
        );
        await withScope(
          owner.ctx,
          (tx) =>
            linkAssetParts(
              tx,
              txId,
              [
                {
                  assetId: vehicleId,
                  transactionId: txId,
                  splitId: null,
                  minor: BigInt(opts.costMinor),
                  kind: opts.carrier === "fuel" ? "fuel" : "charging",
                },
              ],
              1n,
            ),
          { pool: appPool },
        );
        const enRes = await app.inject({
          method: "POST",
          url: `/api/v1/assets/${vehicleId}/energy`,
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `infl-en-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: {
            day: opts.day,
            odometerKm: opts.km,
            carrier: opts.carrier,
            quantityAtoms: opts.atoms,
            quantityScale: opts.scale,
            fullFill: true,
            transactionId: txId,
            costMinor: opts.costMinor,
            currency: "PLN",
          },
        });
        expect(enRes.statusCode).toBe(201);
      };

      // Base fuel: 20L @ 6.00 PLN/L (12000n) -> weighted 600/1
      await addEnergyFill({
        day: "2025-02-10",
        km: "10000",
        carrier: "fuel",
        atoms: "20000",
        scale: 3,
        costMinor: "12000",
      });
      // Current fuel: 10L @ 6.00 PLN/L (6000n) + 50L @ 7.20 PLN/L (36000n)
      // Total 60L for 42000n -> weighted unit price = 700/1 (NOT unweighted mean 660/1!)
      await addEnergyFill({
        day: "2026-02-10",
        km: "20000",
        carrier: "fuel",
        atoms: "10000",
        scale: 3,
        costMinor: "6000",
      });
      await addEnergyFill({
        day: "2026-03-10",
        km: "20600",
        carrier: "fuel",
        atoms: "50000",
        scale: 3,
        costMinor: "36000",
      });

      // Electric kWh kept completely separate from fuel:
      // Base: 100 kWh @ 1.00 PLN/kWh (10000n)
      // Current: 200 kWh @ 1.00 PLN/kWh (20000n) -> 0% price inflation, +10000n qty delta!
      await addEnergyFill({
        day: "2025-02-15",
        km: "10100",
        carrier: "electric",
        atoms: "100000",
        scale: 3,
        costMinor: "10000",
      });
      await addEnergyFill({
        day: "2026-02-15",
        km: "20100",
        carrier: "electric",
        atoms: "200000",
        scale: 3,
        costMinor: "20000",
      });

      // Evaluate Feb-Mar 2025 vs Feb-Mar 2026:
      // Fuel: p0=600, q0=20 => p0q0=12000; p1=700, q1=60 => p1q0=14000, p1q1=42000
      //   fuel priceDelta = +2000, fuel qtyDelta = +28000
      // Electric: p0=100, q0=100 => p0q0=10000; p1=100, q1=200 => p1q0=10000, p1q1=20000
      //   electric priceDelta = 0, electric qtyDelta = +10000
      // Combined Laspeyres:
      //   sumP0Q0 = 22000, sumP1Q0 = 24000 => rate = 2000/22000 = 1/11!
      //   priceDelta = 2000n, quantityDelta = 38000n
      // Water & Sewage fluctuating scheduled_flow excluded as variable_bill_no_quantity!
      //   water spend change = (22500 + 29000) - (21000 + 26000) = 51500 - 47000 = 4500n -> mixDelta = 4500n!
      const energyRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?baseFrom=2025-02-01&baseTo=2025-04-01&currentFrom=2026-02-01&currentTo=2026-04-01&level=1",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(energyRes.statusCode).toBe(200);
      const energyBody = PersonalInflationResponseSchema.parse(energyRes.json());
      expect(energyBody.report.value).toEqual({
        rate: { n: "1", d: "11" },
        priceDelta: "2000",
        quantityDelta: "38000",
        mixDelta: "4500",
        matched: 2,
        excluded: 1,
      });

      const fuelContrib = energyBody.contributions.find(
        (c) => c.sourceKind === "energy" && c.unit === "l",
      );
      expect(fuelContrib).toBeDefined();
      expect(fuelContrib!.basePrice).toEqual({ n: "600", d: "1" });
      expect(fuelContrib!.currentPrice).toEqual({ n: "700", d: "1" }); // quantity-weighted, NOT 660!
      expect(fuelContrib!.priceDeltaMinor).toBe("2000");
      expect(fuelContrib!.quantityDeltaMinor).toBe("28000");

      const evContrib = energyBody.contributions.find(
        (c) => c.sourceKind === "energy" && c.unit === "kWh",
      );
      expect(evContrib).toBeDefined();
      expect(evContrib!.rate).toEqual({ n: "0", d: "1" });
      expect(evContrib!.priceDeltaMinor).toBe("0");
      expect(evContrib!.quantityDeltaMinor).toBe("10000");

      expect(energyBody.exclusions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            reason: "variable_bill_no_quantity",
          }),
        ]),
      );

      // 6. Toggle personal_inflation OFF -> 403, then back ON -> identical results preserved!
      const offRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-off-1",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: [
            "subscriptions_cards",
            "contracts",
            "investments_net_worth",
            "asset_costs",
          ],
        },
      });
      expect(offRes.statusCode).toBe(200);

      const blockedAgain = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(blockedAgain.statusCode).toBe(403);

      const onAgainRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-on-2",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: [
            "subscriptions_cards",
            "contracts",
            "investments_net_worth",
            "asset_costs",
            "personal_inflation",
          ],
        },
      });
      expect(onAgainRes.statusCode).toBe(200);

      const afterToggleRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(afterToggleRes.statusCode).toBe(200);
      expect(
        PersonalInflationResponseSchema.parse(afterToggleRes.json()).report.value,
      ).toEqual(janBody.report.value);

      // Zero external fetch calls (no OCR, no AI, no network)
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      await app.close();
    }
  }, 60_000);

  it("isolates mine vs ours vs all scopes and applies explicit scenario-only Forecast inflation to variable baseline without touching fixed flows or history", async () => {
    const app = await createApp();
    try {
      const owner = await signUpUser(
        app,
        adminPool,
        `infl-scope-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
        "Scope Owner",
      );

      // Enable modules
      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-scope-mods",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: ["subscriptions_cards", "personal_inflation"],
        },
      });
      expect(modRes.statusCode).toBe(200);

      // Create shared account and private account
      const createAccount = async (name: string, visibility: "shared" | "private") => {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/accounts",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `acc-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: {
            name,
            kind: "checking",
            currency: "PLN",
            visibility,
            openingBalanceMinor: "1000000",
            openingBalanceOn: "2025-01-01",
          },
        });
        expect(res.statusCode).toBe(201);
        return (res.json() as { account: { id: string } }).account.id;
      };

      const sharedAccId = await createAccount("Shared Acc", "shared");
      const privateAccId = await createAccount("Private Acc", "private");

      const postTx = async (accountId: string, day: string, amountMinor: string, payee: string) => {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/transactions",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `tx-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: {
            accountId,
            bookedOn: day,
            amountMinor,
            payee,
            title: payee,
          },
        });
        expect(res.statusCode).toBe(201);
        return (res.json() as { transaction: { id: string } }).transaction.id;
      };

      // Shared fixed flow: 100000 -> 110000 (+10% = 1/10)
      const sharedSfRes = await app.inject({
        method: "POST",
        url: "/api/v1/scheduled-flows",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "sf-shared-1",
          "content-type": "application/json",
        },
        payload: {
          accountId: sharedAccId,
          label: "Shared Rent",
          kind: "expense",
          amountMinor: "100000",
          currency: "PLN",
          cadence: "monthly",
          startOn: "2025-01-05",
          visibility: "shared",
        },
      });
      expect(sharedSfRes.statusCode).toBe(201);
      const sharedSfId = (sharedSfRes.json() as { scheduledFlow: { id: string } })
        .scheduledFlow.id;

      // Private fixed flow: 100000 -> 120000 (+20% = 1/5)
      const privSfRes = await app.inject({
        method: "POST",
        url: "/api/v1/scheduled-flows",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "sf-priv-1",
          "content-type": "application/json",
        },
        payload: {
          accountId: privateAccId,
          label: "Private Gym",
          kind: "expense",
          amountMinor: "100000",
          currency: "PLN",
          cadence: "monthly",
          startOn: "2025-01-05",
          visibility: "private",
        },
      });
      expect(privSfRes.statusCode).toBe(201);
      const privSfId = (privSfRes.json() as { scheduledFlow: { id: string } })
        .scheduledFlow.id;

      const matchOcc = async (sfId: string, dueOn: string, minorStr: string, txId: string) => {
        const cRes = await app.inject({
          method: "POST",
          url: "/api/v1/forecast/occurrences",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `occ-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: {
            occurrenceKey: `scheduled_flow:${sfId}:${dueOn}`,
            dueOn,
            amountMinor: minorStr,
            currency: "PLN",
            scheduledFlowId: sfId,
          },
        });
        expect(cRes.statusCode).toBe(201);
        const occ = (cRes.json() as { occurrence: { id: string; revision: string } })
          .occurrence;
        const mRes = await app.inject({
          method: "POST",
          url: `/api/v1/forecast/occurrences/${occ.id}/match`,
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": `match-${crypto.randomUUID()}`,
            "content-type": "application/json",
          },
          payload: { transactionId: txId, revision: occ.revision },
        });
        expect(mRes.statusCode).toBe(200);
      };

      const shBaseTx = await postTx(sharedAccId, "2025-01-05", "-100000", "Landlord");
      const shCurTx = await postTx(sharedAccId, "2026-01-05", "-110000", "Landlord");
      await matchOcc(sharedSfId, "2025-01-05", "-100000", shBaseTx);
      await matchOcc(sharedSfId, "2026-01-05", "-110000", shCurTx);

      const prBaseTx = await postTx(privateAccId, "2025-01-05", "-100000", "Gym");
      const prCurTx = await postTx(privateAccId, "2026-01-05", "-120000", "Gym");
      await matchOcc(privSfId, "2025-01-05", "-100000", prBaseTx);
      await matchOcc(privSfId, "2026-01-05", "-120000", prCurTx);

      // View = mine -> ONLY Private Gym (+20% = 1/5)
      const mineRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?view=mine&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(mineRes.statusCode).toBe(200);
      expect(
        PersonalInflationResponseSchema.parse(mineRes.json()).report.value?.rate,
      ).toEqual({ n: "1", d: "5" });

      // View = ours -> ONLY Shared Rent (+10% = 1/10)
      const oursRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?view=ours&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(oursRes.statusCode).toBe(200);
      expect(
        PersonalInflationResponseSchema.parse(oursRes.json()).report.value?.rate,
      ).toEqual({ n: "1", d: "10" });

      // View = all -> Combined (200000 -> 230000 => +15% = 3/20)
      const allRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?view=all&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(allRes.statusCode).toBe(200);
      expect(
        PersonalInflationResponseSchema.parse(allRes.json()).report.value?.rate,
      ).toEqual({ n: "3", d: "20" });

      // Forecast explicit scenario-only inflation integration:
      // Seed 3 full completed trailing months (2026-01, 2026-02, 2026-03) of variable groceries = 120000n/month
      await postTx(sharedAccId, "2026-01-20", "-120000", "Local Grocer");
      await postTx(sharedAccId, "2026-02-20", "-120000", "Local Grocer");
      await postTx(sharedAccId, "2026-03-20", "-120000", "Local Grocer");

      // Default GET /api/v1/forecast is untouched (no inflation applied)
      const baseFcRes = await app.inject({
        method: "GET",
        url: "/api/v1/forecast?months=3&view=ours&asOf=2026-04-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(baseFcRes.statusCode).toBe(200);
      const baseFc = ForecastResponseSchema.parse(baseFcRes.json());
      expect(baseFc.historyBasis.monthlyVariableExpenseMinor).toBe("120000");
      expect(baseFc.base).toEqual(baseFc.whatIf);
      expect(baseFc.deltaFinalMinor).toBe("0");

      // Explicit POST /api/v1/forecast/simulate with 12% annual inflation (12/100 = 3/25 -> 1%/month compounding!)
      // Monthly variable baseline = 120000n:
      //   M1: 120000 * 101/100 = 121200 -> delta = -1200
      //   M2: 120000 * (101/100)^2 = 122412 -> delta = -2412
      //   M3: 120000 * (101/100)^3 = 123636.12 -> rounded 123636 -> delta = -3636
      // Total delta = -1200 - 2412 - 3636 = -7248n
      // Fixed scheduled flow (-100000n/month) is NOT double-indexed!
      const simRes = await app.inject({
        method: "POST",
        url: "/api/v1/forecast/simulate",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          months: 3,
          view: "ours",
          asOf: "2026-04-01",
          variableExpenseInflationRate: { n: "3", d: "25" },
        },
      });
      expect(simRes.statusCode).toBe(200);
      const simFc = ForecastResponseSchema.parse(simRes.json());
      // Base series and fixed scheduled expense remain 100% identical to GET /forecast!
      expect(simFc.base).toEqual(baseFc.base);
      expect(simFc.points.map((p) => p.scheduledExpenseMinor)).toEqual(
        baseFc.points.map((p) => p.scheduledExpenseMinor),
      );
      expect(simFc.points.map((p) => p.scenarioDeltaMinor)).toEqual([
        "-1200",
        "-2412",
        "-3636",
      ]);
      expect(simFc.deltaFinalMinor).toBe("-7248");
      expect(simFc.scenarioInflation).toEqual({
        applied: true,
        annualRate: { n: "3", d: "25" },
        target: "variable_expense_only",
        fixedFlowsIndexed: false,
        monthlyDeltasMinor: ["-1200", "-2412", "-3636"],
      });

      // Verify historical transactions were NEVER mutated by simulation
      const txCountAfter = await adminPool.query<{ cnt: string; sum: string }>(
        `SELECT COUNT(*)::text AS cnt, SUM(amount_minor)::text AS sum
         FROM public.transactions
         WHERE workspace_id = $1::uuid`,
        [owner.workspaceId],
      );
      expect(Number(txCountAfter.rows[0]!.cnt)).toBe(7);
      expect(txCountAfter.rows[0]!.sum).toBe("-790000");

      // Review regressions (C1, I2, I3, I5, M6):
      // I3: Boundary-straddling occurrence (due_on 2025-03-31, booked_on 2025-04-02)
      const boundarySfRes = await app.inject({
        method: "POST",
        url: "/api/v1/scheduled-flows",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "sf-boundary-i3",
          "content-type": "application/json",
        },
        payload: {
          accountId: sharedAccId,
          label: "Boundary Internet",
          kind: "expense",
          amountMinor: "8000",
          currency: "PLN",
          cadence: "monthly",
          startOn: "2025-03-31",
          visibility: "shared",
        },
      });
      expect(boundarySfRes.statusCode).toBe(201);
      const boundarySfId = (
        boundarySfRes.json() as { scheduledFlow: { id: string } }
      ).scheduledFlow.id;

      const bTxBase = await postTx(sharedAccId, "2025-04-02", "-8000", "ISP");
      const bTxCur = await postTx(sharedAccId, "2026-04-02", "-8800", "ISP");
      await matchOcc(boundarySfId, "2025-03-31", "-8000", bTxBase);
      await matchOcc(boundarySfId, "2026-03-31", "-8800", bTxCur);

      const boundaryRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?view=ours&baseFrom=2025-03-01&baseTo=2025-04-01&currentFrom=2026-03-01&currentTo=2026-04-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(boundaryRes.statusCode, boundaryRes.body).toBe(200);
      const boundaryBody = PersonalInflationResponseSchema.parse(boundaryRes.json());
      expect(boundaryBody.report.value?.rate).toEqual({ n: "1", d: "10" });
      expect(boundaryBody.coverage.baseMatchedSpendMinor).toBe("8000");
      expect(boundaryBody.coverage.baseTotalSpendMinor).toBe("8000");
      expect(boundaryBody.coverage.currentMatchedSpendMinor).toBe("8800");
      // March 2026 also has the 120,000 grocery tx seeded above for Forecast + 8,800 boundary occurrence
      expect(boundaryBody.coverage.currentTotalSpendMinor).toBe("128800");
      expect(boundaryBody.coverage.coverageRatio).toEqual({ n: "1", d: "1" });
      expect(boundaryBody.report.value?.mixDelta).toBe("120000");

      // And April 2025/2026 MUST NOT count the March-due transactions settled on April 2!
      const aprilRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?view=ours&baseFrom=2025-04-01&baseTo=2025-05-01&currentFrom=2026-04-01&currentTo=2026-05-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(aprilRes.statusCode, aprilRes.body).toBe(200);
      const aprilBody = PersonalInflationResponseSchema.parse(aprilRes.json());
      expect(aprilBody.coverage.baseTotalSpendMinor).toBe("0");
      expect(aprilBody.coverage.currentTotalSpendMinor).toBe("0");

      // I2 + I5 + M6: Contract (long 150-char name + 150-char label) linked to subscription:
      // unlinked paid `contract:` occurrence MUST yield to ledger-matched `subscription:` occurrence
      // without double-counting in totalSpend; flat-rate utility note ("ryczałt") remains comparable;
      // unverified draft foreign contract MUST NOT poison totalSpend/mixDelta!
      const enableContracts = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "infl-enable-contracts-i2",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: [
            "subscriptions_cards",
            "contracts",
            "personal_inflation",
          ],
        },
      });
      expect(enableContracts.statusCode).toBe(200);

      const pmI2Res = await app.inject({
        method: "POST",
        url: "/api/v1/payment-methods",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "pm-flat-util-i2",
          "content-type": "application/json",
        },
        payload: {
          accountId: sharedAccId,
          ownerId: owner.userId,
          label: "Shared Water Order",
          kind: "standing_order",
        },
      });
      expect(pmI2Res.statusCode, pmI2Res.body).toBe(201);
      const pmI2Id = (pmI2Res.json() as { paymentMethod: { id: string } })
        .paymentMethod.id;

      const flatSubRes = await app.inject({
        method: "POST",
        url: "/api/v1/subscriptions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "sub-flat-util-i2",
          "content-type": "application/json",
        },
        payload: {
          paymentMethodId: pmI2Id,
          payee: "City Water",
          label: "Water Sub",
          amountMinor: "10000",
          currency: "PLN",
          cadence: "monthly",
          anchorDay: 10,
          nextDueOn: "2025-05-10",
        },
      });
      expect(flatSubRes.statusCode, flatSubRes.body).toBe(201);
      const flatSubId = (flatSubRes.json() as { subscription: { id: string } })
        .subscription.id;

      const longContractName = `Flat Utility ${"A".repeat(135)}`;
      const longPaymentLabel = `Monthly Ryczałt ${"B".repeat(130)}`;
      const flatUtilRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "contract-flat-util-i5",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          kind: "utilities",
          name: longContractName,
          provider: "City Water",
          startsOn: "2025-05-01",
          endsOn: "2027-05-01",
          autoRenew: true,
          noticeUnit: "months",
          noticeCount: 1,
          subscriptionId: flatSubId,
          verified: true,
          notes: "Stały ryczałt miesięczny",
        },
      });
      expect(flatUtilRes.statusCode, flatUtilRes.body).toBe(201);
      const flatContractId = (
        flatUtilRes.json() as { contract: { id: string } }
      ).contract.id;

      const flatCpRes = await app.inject({
        method: "POST",
        url: `/api/v1/contracts/${flatContractId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "cp-flat-util-i5",
          "content-type": "application/json",
        },
        payload: {
          label: longPaymentLabel,
          amountMinor: "10000",
          currency: "PLN",
          cadence: "monthly",
          startsOn: "2025-05-10",
          nextDueOn: "2025-05-10",
          subscriptionId: flatSubId,
        },
      });
      expect(flatCpRes.statusCode, flatCpRes.body).toBe(201);
      const flatCpId = (flatCpRes.json() as { payment: { id: string } })
        .payment.id;

      // Create an unverified OCR draft contract (also with >240-char combined label) in USD
      const unverifiedDraftRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "contract-unverified-usd-i2",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          kind: "telecom",
          name: `Draft OCR Foreign ${"X".repeat(130)}`,
          provider: "Draft ISP",
          startsOn: "2025-05-01",
          endsOn: "2027-05-01",
          autoRenew: true,
          noticeUnit: "months",
          noticeCount: 1,
          verified: false,
        },
      });
      expect(unverifiedDraftRes.statusCode, unverifiedDraftRes.body).toBe(201);
      const draftContractId = (
        unverifiedDraftRes.json() as { contract: { id: string } }
      ).contract.id;

      const draftCpRes = await app.inject({
        method: "POST",
        url: `/api/v1/contracts/${draftContractId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "cp-unverified-usd-i2",
          "content-type": "application/json",
        },
        payload: {
          label: `Draft USD fee ${"Y".repeat(130)}`,
          amountMinor: "5000",
          currency: "USD",
          cadence: "monthly",
          startsOn: "2025-05-10",
          nextDueOn: "2025-05-10",
        },
      });
      expect(draftCpRes.statusCode, draftCpRes.body).toBe(201);
      const draftCpId = (draftCpRes.json() as { payment: { id: string } })
        .payment.id;

      const sharedScopeRow = await adminPool.query<{ scope_id: string }>(
        `SELECT scope_id FROM public.accounts WHERE id = $1::uuid`,
        [sharedAccId],
      );
      const sharedScopeId = sharedScopeRow.rows[0]!.scope_id;

      const txMay25 = await postTx(sharedAccId, "2025-05-10", "-10500", "City Water");
      const txMay26 = await postTx(sharedAccId, "2026-05-10", "-11550", "City Water");

      // Unlinked paid `contract:` occurrence sorts lexically BEFORE `subscription:`,
      // but ledger-matched `subscription:` MUST win!
      await adminPool.query(
        `INSERT INTO public.flow_occurrences
           (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, contract_payment_id, transaction_id)
         VALUES
           ($1::uuid, $2::uuid, $3::uuid, 'shared', $4, '2025-05-10'::date, -10000, 'PLN', 'paid', $5::uuid, NULL),
           ($1::uuid, $2::uuid, $3::uuid, 'shared', $6, '2025-05-10'::date, -5000, 'USD', 'paid', $7::uuid, NULL)`,
        [
          owner.workspaceId,
          sharedScopeId,
          owner.userId,
          `contract:${flatCpId}:2025-05-10`,
          flatCpId,
          `contract:${draftCpId}:2025-05-10`,
          draftCpId,
        ],
      );
      await adminPool.query(
        `INSERT INTO public.flow_occurrences
           (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, subscription_id, transaction_id)
         VALUES
           ($1::uuid, $2::uuid, $3::uuid, 'shared', $4, '2025-05-10'::date, -10500, 'PLN', 'paid', $5::uuid, $6::uuid),
           ($1::uuid, $2::uuid, $3::uuid, 'shared', $7, '2026-05-10'::date, -11550, 'PLN', 'paid', $5::uuid, $8::uuid)`,
        [
          owner.workspaceId,
          sharedScopeId,
          owner.userId,
          `subscription:${flatSubId}:2025-05-10`,
          flatSubId,
          txMay25,
          `subscription:${flatSubId}:2026-05-10`,
          txMay26,
        ],
      );

      const i2Res = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?view=ours&baseFrom=2025-05-01&baseTo=2025-06-01&currentFrom=2026-05-01&currentTo=2026-06-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(i2Res.statusCode, i2Res.body).toBe(200);
      const i2Body = PersonalInflationResponseSchema.parse(i2Res.json());
      // Ledger-matched 10500 -> 11550 (+10% = 1/10), NOT unlinked 10000!
      expect(i2Body.report.value?.rate).toEqual({ n: "1", d: "10" });
      expect(i2Body.coverage.baseMatchedSpendMinor).toBe("10500");
      // ZERO double-counting (10500, NOT 20500), and unverified USD draft did NOT wipe out mixDelta!
      expect(i2Body.coverage.baseTotalSpendMinor).toBe("10500");
      expect(i2Body.coverage.currentTotalSpendMinor).toBe("11550");
      expect(i2Body.report.value?.mixDelta).toBe("0");
      // Long labels clamped cleanly <= 240 on both contributions and exclusions
      expect(
        i2Body.contributions.every((c) => c.label.length <= 240),
      ).toBe(true);
      expect(
        i2Body.exclusions.every((e) => e.label.length <= 240),
      ).toBe(true);
      expect(
        i2Body.exclusions.some(
          (e) =>
            e.reason === "unconfirmed" &&
            e.detail === "contract_unverified" &&
            e.label.length === 240,
        ),
      ).toBe(true);

      // C1: Transaction with mismatched base_currency ('USD' in 'PLN' workspace) MUST NOT silently mix USD minor into PLN totalSpend!
      const eurAccRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "acc-eur-c1",
          "content-type": "application/json",
        },
        payload: {
          name: "EUR C1 Acc",
          kind: "checking",
          currency: "EUR",
          visibility: "shared",
          openingBalanceMinor: "100000",
          openingBalanceOn: "2025-01-01",
        },
      });
      expect(eurAccRes.statusCode).toBe(201);
      const eurAccId = (eurAccRes.json() as { account: { id: string } }).account.id;
      const eurTxId = await postTx(eurAccId, "2025-05-15", "-5000", "Foreign Cafe");
      // Simulate stale base_currency = 'USD' instead of active workspace 'PLN'
      await adminPool.query(
        `UPDATE public.transactions
         SET base_currency = 'USD', base_amount_minor = -5500
         WHERE id = $1::uuid`,
        [eurTxId],
      );

      const c1Res = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?view=ours&baseFrom=2025-05-01&baseTo=2025-06-01&currentFrom=2026-05-01&currentTo=2026-06-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(c1Res.statusCode, c1Res.body).toBe(200);
      const c1Body = PersonalInflationResponseSchema.parse(c1Res.json());
      expect(c1Body.report.value?.mixDelta).toBeNull();
      expect(c1Body.report.missing).toContain("total_spend_fx_incomplete");
      expect(c1Body.coverage.baseTotalSpendMinor).toBeNull();

      // Codex I9: POST /api/v1/forecast/simulate with variableExpenseInflationRate MUST fail 403 MODULE_DISABLED
      // when personal_inflation is disabled, while plain forecast simulation without it keeps returning 200!
      const disableInflRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "disable-infl-i9",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: [
            "subscriptions_cards",
            "contracts",
            "investments_net_worth",
            "asset_costs",
          ],
        },
      });
      expect(disableInflRes.statusCode).toBe(200);

      const fcDenied = await app.inject({
        method: "POST",
        url: "/api/v1/forecast/simulate",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "fc-i9-denied",
          "content-type": "application/json",
        },
        payload: {
          view: "all",
          months: 6,
          variableExpenseInflationRate: { n: "1", d: "10" },
        },
      });
      expect(fcDenied.statusCode, fcDenied.body).toBe(403);
      expect((fcDenied.json() as { code: string }).code).toBe("MODULE_DISABLED");

      const fcAllowed = await app.inject({
        method: "POST",
        url: "/api/v1/forecast/simulate",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "fc-i9-allowed",
          "content-type": "application/json",
        },
        payload: {
          view: "all",
          months: 6,
        },
      });
      expect(fcAllowed.statusCode, fcAllowed.body).toBe(200);
      expect(() => ForecastResponseSchema.parse(fcAllowed.json())).not.toThrow();
    } finally {
      await app.close();
    }
  }, 60_000);
});
