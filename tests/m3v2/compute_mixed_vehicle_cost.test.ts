import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBusinessWorkspaceDetailed } from "../../apps/api/src/business.js";
import { blockers } from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  detectTransfers,
  type VehicleTax,
} from "../../packages/core/src/index.js";
import {
  evaluateMixedVehicleProfile,
  mixedVehicleCost,
  PL_VEHICLE_TAX_LEGAL_SOURCES,
  registerPlCountryPack,
} from "../../packages/country-packs/pl/index.js";
import { getPack } from "../../packages/country-packs/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import {
  createTestDatabase,
  type TestDatabase,
  type TestPgPool,
} from "../pg.js";

const ORIGIN = "http://localhost:3498";

class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(rawHeaders: string | string[] | number | undefined): void {
    if (!rawHeaders) return;
    const list = Array.isArray(rawHeaders) ? rawHeaders : [String(rawHeaders)];
    for (const raw of list) {
      const first = raw.split(";")[0]?.trim();
      if (!first) continue;
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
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

describe("M3v2-58 · Conditional mixed-use business vehicle deduction (060)", () => {
  let db: TestDatabase;
  let dbUrl: string;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
    registerPlCountryPack();
    db = await createTestDatabase();
    dbUrl = await db.createFreshDatabase();
    const migrated = await migrate({ connectionString: dbUrl });
    expect(migrated.appliedVersions).toEqual(
      await getExpectedMigrationVersions(),
    );
    expect(migrated.appliedVersions).toContain(60);

    adminPool = db.createPool(dbUrl);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );
    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });
  }, 120_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  it("computes exact 50% VAT and 75% KUP on net + non-deductible VAT, keeps cashflow -24600n and economic 22300n, and blocks automatic profiles for private/leasing/purchase/ryczalt", () => {
    const result: VehicleTax | null = mixedVehicleCost(20_000n, 4_600n, true);
    expect(result).toEqual({
      gross: 24_600n,
      deductibleVat: 2_300n,
      costBase: 22_300n,
      kup: 16_725n,
    });
    expect(-result!.gross).toBe(-24_600n);
    expect(result!.gross - result!.deductibleVat).toBe(22_300n);

    // Non-eligible returns null
    expect(mixedVehicleCost(20_000n, 4_600n, false)).toBeNull();

    // Verified legal sources cited for 2026 art. 86a VAT & art. 23 PIT
    expect(PL_VEHICLE_TAX_LEGAL_SOURCES.length).toBeGreaterThanOrEqual(2);
    expect(
      PL_VEHICLE_TAX_LEGAL_SOURCES.some((s) => s.url.includes("eli.gov.pl")),
    ).toBe(true);

    // Extension registered on PL pack
    const pack = getPack("pl");
    expect(
      pack?.businessExtensions?.some((e) => e.id === "pl-vehicle-mixed-cost"),
    ).toBe(true);

    // Eligible operating expense on mixed business car (skala/liniowy + active VAT + confirmed)
    const ok = evaluateMixedVehicleProfile({
      year: 2026,
      netMinor: 20_000n,
      vatMinor: 4_600n,
      vehicleOwnership: "business_asset_mixed",
      expenseKind: "operating",
      vatPayerStatus: "active_vat",
      pitForm: "liniowy",
      confirmed: true,
    });
    expect(ok.eligible).toBe(true);
    expect(ok.tax).toEqual({
      gross: 24_600n,
      deductibleVat: 2_300n,
      costBase: 22_300n,
      kup: 16_725n,
    });
    expect(ok.perspectives).toEqual({
      cashflowMinor: -24_600n,
      deductibleVatMinor: 2_300n,
      costBaseMinor: 22_300n,
      kupMinor: 16_725n,
      economicAfterRecoveredVatMinor: 22_300n,
    });

    // Private car, leasing, purchase, ryczałt (no KUP), VAT exempt, unconfirmed, or unknown year -> no automatic profile!
    const rejectedCases = [
      {
        label: "private car",
        overrides: { vehicleOwnership: "private_vehicle" as const },
      },
      {
        label: "leasing",
        overrides: { expenseKind: "leasing" as const },
      },
      {
        label: "vehicle purchase",
        overrides: { expenseKind: "purchase" as const },
      },
      {
        label: "ryczalt without KUP",
        overrides: { pitForm: "ryczalt" as const },
      },
      {
        label: "vat exempt",
        overrides: { vatPayerStatus: "exempt" as const },
      },
      {
        label: "unconfirmed",
        overrides: { confirmed: false },
      },
      {
        label: "unverified year",
        overrides: { year: 2027 },
      },
    ];
    for (const tc of rejectedCases) {
      const evaluated = evaluateMixedVehicleProfile({
        year: 2026,
        netMinor: 20_000n,
        vatMinor: 4_600n,
        vehicleOwnership: "business_asset_mixed",
        expenseKind: "operating",
        vatPayerStatus: "active_vat",
        pitForm: "skala",
        confirmed: true,
        ...tc.overrides,
      });
      expect(evaluated.eligible, tc.label).toBe(false);
      expect(evaluated.tax, tc.label).toBeNull();
      expect(evaluated.reasons.length, tc.label).toBeGreaterThan(0);
    }
  });

  it("persists business_cost_allocations via POST /business/costs, enforces document/tx sum limits, protects linked tx from void/rollback, and displays side-by-side cash/tax/economic summary in Vehicle TCO", async () => {
    const app = await buildServer({
      databaseUrl: dbUrl,
      scopePool: appPool,
      keyring,
      staticDir: false,
      verifyMigrations: false,
      authOptions: {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        trustedOrigins: [ORIGIN],
        baseURL: ORIGIN,
      },
    });
    await app.ready();

    try {
      const jar = new CookieJar();
      const signUpRes = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: "fleet-jdg@example.test",
          password: "Fleet-Password-2026!",
          name: "Fleet Owner",
        },
      });
      expect(signUpRes.statusCode).toBe(200);
      jar.absorb(signUpRes.headers["set-cookie"]);
      const userId = (signUpRes.json() as { user: { id: string } }).user.id;

      const csrfRes = await app.inject({
        method: "GET",
        url: "/api/security/csrf",
        headers: { origin: ORIGIN, cookie: jar.header() },
      });
      expect(csrfRes.statusCode).toBe(200);
      jar.absorb(csrfRes.headers["set-cookie"]);
      const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;

      // Create dedicated business workspace & switch
      const biz = await createBusinessWorkspaceDetailed(
        userId,
        "Fleet JDG",
        "PL",
        "PL5261040828",
        { bootstrapDb: bootstrapPool, scopePool: appPool, keyring },
      );

      const switchRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/switch",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "content-type": "application/json",
        },
        payload: { workspaceId: biz.workspace.id },
      });
      expect(switchRes.statusCode).toBe(200);
      jar.absorb(switchRes.headers["set-cookie"]);

      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-mods",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: [
            "business",
            "investments_net_worth",
            "asset_costs",
            "receipts_invoices",
          ],
        },
      });
      expect(modRes.statusCode).toBe(200);

      // Create business account, vehicle asset, and fuel expense (-24600n)
      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-acc",
          "content-type": "application/json",
        },
        payload: {
          name: "Firmowe konto",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "500000",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(accRes.statusCode).toBe(201);
      const accountId = (accRes.json() as { account: { id: string } }).account
        .id;

      const vehRes = await app.inject({
        method: "POST",
        url: "/api/v1/assets/properties",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-veh",
          "content-type": "application/json",
        },
        payload: {
          assetKind: "vehicle",
          name: "Skoda Octavia Firmowa",
          currency: "PLN",
          acquiredOn: "2026-01-05",
          acquisitionCostMinor: "12000000",
          visibility: "shared",
        },
      });
      expect(vehRes.statusCode).toBe(201);
      const vehicleId = (vehRes.json() as { property: { id: string } }).property
        .id;

      const txRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-tx-fuel",
          "content-type": "application/json",
        },
        payload: {
          accountId,
          bookedOn: "2026-03-10",
          amountMinor: "-24600",
          payee: "Orlen Stacja",
          title: "Paliwo FV/2026/03/10",
        },
      });
      expect(txRes.statusCode).toBe(201);
      const txBody = txRes.json() as {
        transaction: { id: string; revision: string };
      };
      const txId = txBody.transaction.id;

      // Link asset cost part so Vehicle TCO includes this fuel expense
      const partRes = await app.inject({
        method: "PUT",
        url: `/api/v1/transactions/${txId}/asset-parts`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-part",
          "content-type": "application/json",
        },
        payload: {
          revision: txBody.transaction.revision,
          parts: [
            {
              assetId: vehicleId,
              minor: "24600",
              kind: "fuel",
            },
          ],
        },
      });
      expect(partRes.statusCode).toBe(200);

      // Insert a ready purchase invoice document with net 20000, vat 4600, total 24600
      const docId = await withScope(
        { workspace_id: biz.workspace.id, user_id: userId, role: "owner" },
        async (tx) => {
          const ins = await tx.client.query<{ id: string }>(
            `INSERT INTO public.documents (
               workspace_id, scope_id, owner_user_id, visibility,
               doc_type, counterparty_tax_id, net_minor, vat_minor, vat_rate_bps,
               original_filename, mime_type, plain_size_bytes, captured_on,
               currency, total_minor, uploaded_by_user_id, status,
               storage_backend, storage_key, cipher_size_bytes, plain_sha256,
               wrapped_file_key, wrap_nonce, wrap_tag, content_nonce, content_tag
             ) VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               'invoice', 'PL7740001454', 20000, 4600, 2300,
               'orlen-2026-03.pdf', 'application/pdf', 1024, '2026-03-10',
               'PLN', 24600, $3::uuid, 'ready',
               'disk', 'docs/test/orlen-2026-03.enc', 1024, decode(repeat('ab', 32), 'hex'),
               decode(repeat('11', 32), 'hex'), decode(repeat('22', 12), 'hex'),
               decode(repeat('33', 16), 'hex'), decode(repeat('44', 12), 'hex'),
               decode(repeat('55', 16), 'hex')
             ) RETURNING id`,
            [biz.workspace.id, biz.sharedScopeId, userId],
          );
          return ins.rows[0]!.id;
        },
        { pool: appPool },
      );

      // 1a. Finding 6: Unconfirmed invoice document MUST be rejected (422 UNCONFIRMED_PURCHASE_INVOICE)
      const unconfInvReject = await app.inject({
        method: "POST",
        url: "/api/v1/business/costs",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-reject-unconf-inv",
          "content-type": "application/json",
        },
        payload: {
          documentId: docId,
          transactionId: txId,
          assetId: vehicleId,
          profileMode: "pl_vehicle_mixed_50_75",
          vehicleOwnership: "business_asset_mixed",
          expenseKind: "operating",
          vatPayerStatus: "active_vat",
          pitForm: "liniowy",
          confirmed: true,
          netMinor: "20000",
          vatMinor: "4600",
        },
      });
      expect(unconfInvReject.statusCode).toBe(422);
      expect((unconfInvReject.json() as { code?: string }).code).toBe(
        "UNCONFIRMED_PURCHASE_INVOICE",
      );

      // Confirm docId as a purchase invoice before linking to business cost allocation
      const confirmPurchaseInv = await app.inject({
        method: "PUT",
        url: `/api/v1/business/invoices/${docId}`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-confirm-doc-purchase",
          "content-type": "application/json",
        },
        payload: {
          direction: "purchase",
          invoiceNumber: "FV/2026/03/10",
          issuedOn: "2026-03-10",
          confirmed: true,
        },
      });
      expect(confirmPurchaseInv.statusCode).toBe(200);

      // 1b. Finding 6: Caller-supplied year differing from transaction booking year MUST fail with 422 YEAR_MISMATCH
      const yearOverrideReject = await app.inject({
        method: "POST",
        url: "/api/v1/business/costs",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-reject-year-mismatch",
          "content-type": "application/json",
        },
        payload: {
          documentId: docId,
          transactionId: txId,
          assetId: vehicleId,
          profileMode: "pl_vehicle_mixed_50_75",
          year: 2025,
          vehicleOwnership: "business_asset_mixed",
          expenseKind: "operating",
          vatPayerStatus: "active_vat",
          pitForm: "liniowy",
          confirmed: true,
          netMinor: "20000",
          vatMinor: "4600",
        },
      });
      expect(yearOverrideReject.statusCode).toBe(422);
      expect((yearOverrideReject.json() as { code?: string }).code).toBe(
        "YEAR_MISMATCH",
      );

      // 1c. Non-eligible ryczałt profile MUST be rejected (422)
      const ryczaltReject = await app.inject({
        method: "POST",
        url: "/api/v1/business/costs",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-reject-ryczalt",
          "content-type": "application/json",
        },
        payload: {
          documentId: docId,
          transactionId: txId,
          assetId: vehicleId,
          profileMode: "pl_vehicle_mixed_50_75",
          year: 2026,
          vehicleOwnership: "business_asset_mixed",
          expenseKind: "operating",
          vatPayerStatus: "active_vat",
          pitForm: "ryczalt",
          confirmed: true,
          netMinor: "20000",
          vatMinor: "4600",
          costCenter: "fleet",
        },
      });
      expect(ryczaltReject.statusCode).toBe(422);

      // 2. Confirmed mixed-use business vehicle operating cost succeeds
      const createCostRes = await app.inject({
        method: "POST",
        url: "/api/v1/business/costs",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-cost-ok",
          "content-type": "application/json",
        },
        payload: {
          documentId: docId,
          transactionId: txId,
          assetId: vehicleId,
          profileMode: "pl_vehicle_mixed_50_75",
          year: 2026,
          vehicleOwnership: "business_asset_mixed",
          expenseKind: "operating",
          vatPayerStatus: "active_vat",
          pitForm: "liniowy",
          confirmed: true,
          netMinor: "20000",
          vatMinor: "4600",
          costCenter: "fleet",
        },
      });
      expect(createCostRes.statusCode).toBe(201);
      const costBody = createCostRes.json() as {
        allocation: {
          id: string;
          profileVersion: string;
          netMinor: string;
          vatMinor: string;
          deductibleVatMinor: string;
          kupMinor: string;
        };
        perspectives: {
          cashflowMinor: string;
          deductibleVatMinor: string;
          costBaseMinor: string;
          kupMinor: string;
          economicAfterRecoveredVatMinor: string;
        };
      };
      expect(costBody.allocation.netMinor).toBe("20000");
      expect(costBody.allocation.vatMinor).toBe("4600");
      expect(costBody.allocation.deductibleVatMinor).toBe("2300");
      expect(costBody.allocation.kupMinor).toBe("16725");
      expect(costBody.perspectives).toEqual({
        cashflowMinor: "-24600",
        deductibleVatMinor: "2300",
        costBaseMinor: "22300",
        kupMinor: "16725",
        economicAfterRecoveredVatMinor: "22300",
      });

      // Verify transactions.tax_deductible_pct_bps and cost_center were recorded
      const txCols = await adminPool.query<{
        tax_deductible_pct_bps: number | null;
        cost_center: string | null;
        revision: string;
      }>(
        `SELECT tax_deductible_pct_bps, cost_center, revision::text AS revision FROM public.transactions WHERE id = $1::uuid`,
        [txId],
      );
      expect(txCols.rows[0]?.tax_deductible_pct_bps).toBe(7500);
      expect(txCols.rows[0]?.cost_center).toBe("fleet");
      const currentTxRevision = txCols.rows[0]!.revision;

      // 3. Over-allocating same document/transaction MUST fail with 409
      const overAllocRes = await app.inject({
        method: "POST",
        url: "/api/v1/business/costs",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-over-alloc",
          "content-type": "application/json",
        },
        payload: {
          documentId: docId,
          transactionId: txId,
          assetId: vehicleId,
          profileMode: "pl_vehicle_mixed_50_75",
          year: 2026,
          vehicleOwnership: "business_asset_mixed",
          expenseKind: "operating",
          vatPayerStatus: "active_vat",
          pitForm: "liniowy",
          confirmed: true,
          netMinor: "100",
          vatMinor: "23",
        },
      });
      expect(overAllocRes.statusCode).toBe(409);

      // 4. Voiding or marking owner-transfer on linked transaction MUST be rejected with 409
      const voidRes = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${txId}/void`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-void-block",
          "content-type": "application/json",
        },
        payload: { revision: currentTxRevision },
      });
      expect(voidRes.statusCode).toBe(409);

      const ownerTransferRes = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${txId}/owner-transfer`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-ot-block",
          "content-type": "application/json",
        },
        payload: {
          revision: currentTxRevision,
          confirmed: true,
          ownerTransfer: true,
        },
      });
      expect(ownerTransferRes.statusCode).toBe(409);
      expect((ownerTransferRes.json() as { code?: string }).code).toBe(
        "LINKED_BUSINESS_COST_ALLOCATION",
      );

      // 5. Rollback blockers detect LINKED_BUSINESS_COST_ALLOCATION
      const txBlockers = await withScope(
        { workspace_id: biz.workspace.id, user_id: userId, role: "owner" },
        (tx) => blockers(tx, [txId]),
        { pool: appPool },
      );
      expect(txBlockers.get(txId)).toContain("LINKED_BUSINESS_COST_ALLOCATION");

      // 6. Vehicle TCO surfaces cash, tax (deductible VAT & KUP), and economic after recovered VAT side by side
      const tcoRes = await app.inject({
        method: "GET",
        url: `/api/v1/assets/${vehicleId}/tco?from=2026-01-01&to=2026-04-01`,
        headers: { origin: ORIGIN, cookie: jar.header() },
      });
      expect(tcoRes.statusCode).toBe(200);
      const tcoBody = tcoRes.json() as {
        businessTaxSummary: {
          allocationCount: number;
          cashflowMinor: string;
          deductibleVatMinor: string;
          costBaseMinor: string;
          kupMinor: string;
          economicAfterRecoveredVatMinor: string;
        } | null;
      };
      expect(tcoBody.businessTaxSummary).toEqual({
        allocationCount: 1,
        cashflowMinor: "-24600",
        grossMinor: "24600",
        netMinor: "20000",
        vatMinor: "4600",
        deductibleVatMinor: "2300",
        costBaseMinor: "22300",
        kupMinor: "16725",
        economicAfterRecoveredVatMinor: "22300",
        currency: "PLN",
      });

      // 7. Bidirectional mutual exclusivity: the same outflow CANNOT be counted toward both a reserve payment and a business cost
      const putReservesRes = await app.inject({
        method: "PUT",
        url: "/api/v1/business/reserves/2026-03",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-reserves-setup",
          "content-type": "application/json",
        },
        payload: {
          mode: "manual",
          currency: "PLN",
          reserves: [
            { kind: "vat", dueOn: "2026-04-25", amountMinor: "100000" },
          ],
        },
      });
      expect(putReservesRes.statusCode).toBe(200);
      const vatReserveId = (
        putReservesRes.json() as { reserves: Array<{ id: string; kind: string }> }
      ).reserves.find((r) => r.kind === "vat")!.id;

      // Order 1: txId already allocated to business_cost_allocations -> allocating to reserve_payments MUST fail (409)
      const costThenReserveRes = await app.inject({
        method: "POST",
        url: `/api/v1/business/reserves/${vatReserveId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-cost-then-reserve",
          "content-type": "application/json",
        },
        payload: {
          transactionId: txId,
          allocatedMinor: "24600",
        },
      });
      expect(costThenReserveRes.statusCode).toBe(409);
      expect((costThenReserveRes.json() as { code?: string }).code).toBe(
        "LINKED_BUSINESS_COST_ALLOCATION",
      );

      // Order 2: new outflow allocated to reserve_payments -> allocating to business_cost_allocations MUST fail (409)
      const reserveTxRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-tx-reserve",
          "content-type": "application/json",
        },
        payload: {
          accountId,
          bookedOn: "2026-03-20",
          amountMinor: "-30000",
          payee: "Urzad Skarbowy",
          title: "VAT 2026-03",
        },
      });
      expect(reserveTxRes.statusCode).toBe(201);
      const reserveTxId = (reserveTxRes.json() as { transaction: { id: string } })
        .transaction.id;

      const reservePayRes = await app.inject({
        method: "POST",
        url: `/api/v1/business/reserves/${vatReserveId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-reserve-pay-ok",
          "content-type": "application/json",
        },
        payload: {
          transactionId: reserveTxId,
          allocatedMinor: "30000",
        },
      });
      expect(reservePayRes.statusCode).toBe(201);

      const reserveThenCostRes = await app.inject({
        method: "POST",
        url: "/api/v1/business/costs",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-reserve-then-cost",
          "content-type": "application/json",
        },
        payload: {
          transactionId: reserveTxId,
          profileMode: "manual",
          confirmed: true,
          netMinor: "24390",
          vatMinor: "5610",
          deductibleVatMinor: "0",
          kupMinor: "24390",
        },
      });
      expect(reserveThenCostRes.statusCode).toBe(409);
      expect((reserveThenCostRes.json() as { code?: string }).code).toBe(
        "LINKED_RESERVE_PAYMENT",
      );

      // 8. Currency checks: non-PLN transaction rejected under pl_vehicle_mixed_50_75, and doc/tx currency mismatch rejected
      const eurAccRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-eur-acc",
          "content-type": "application/json",
        },
        payload: {
          name: "Firmowe EUR",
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

      const eurTxRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-eur-tx",
          "content-type": "application/json",
        },
        payload: {
          accountId: eurAccId,
          bookedOn: "2026-03-22",
          amountMinor: "-12300",
          payee: "Tankstelle DE",
          title: "Fuel EUR",
        },
      });
      expect(eurTxRes.statusCode).toBe(201);
      const eurTxId = (eurTxRes.json() as { transaction: { id: string } })
        .transaction.id;

      const eurVehicleReject = await app.inject({
        method: "POST",
        url: "/api/v1/business/costs",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-eur-veh-reject",
          "content-type": "application/json",
        },
        payload: {
          transactionId: eurTxId,
          assetId: vehicleId,
          profileMode: "pl_vehicle_mixed_50_75",
          year: 2026,
          vehicleOwnership: "business_asset_mixed",
          expenseKind: "operating",
          vatPayerStatus: "active_vat",
          pitForm: "liniowy",
          confirmed: true,
          netMinor: "10000",
          vatMinor: "2300",
        },
      });
      expect(eurVehicleReject.statusCode).toBe(422);
      expect((eurVehicleReject.json() as { code?: string }).code).toBe(
        "FOREIGN_CURRENCY_VEHICLE_PROFILE_UNSUPPORTED",
      );

      const eurDocMismatchReject = await app.inject({
        method: "POST",
        url: "/api/v1/business/costs",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-doc-ccy-mismatch",
          "content-type": "application/json",
        },
        payload: {
          documentId: docId, // PLN document vs EUR transaction
          transactionId: eurTxId,
          profileMode: "manual",
          confirmed: true,
          netMinor: "10000",
          vatMinor: "2300",
          deductibleVatMinor: "0",
          kupMinor: "10000",
        },
      });
      expect(eurDocMismatchReject.statusCode).toBe(422);
      expect((eurDocMismatchReject.json() as { code?: string }).code).toBe(
        "CURRENCY_MISMATCH",
      );

      // 9. Finding 6: Changing booking year of a transaction linked to a year-verified cost profile -> 409
      const patchYearRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/transactions/${txId}`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-patch-year-block",
          "content-type": "application/json",
        },
        payload: {
          revision: currentTxRevision,
          bookedOn: "2027-03-10",
        },
      });
      expect(patchYearRes.statusCode).toBe(409);
      expect((patchYearRes.json() as { code?: string }).code).toBe(
        "LINKED_BUSINESS_COST_ALLOCATION",
      );

      // 10. Finding 7: Clearing totalMinor or currency on a cost-allocated document -> 409
      const clearDocTotalRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/documents/${docId}`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-clear-doc-total",
          "content-type": "application/json",
        },
        payload: {
          totalMinor: null,
        },
      });
      expect(clearDocTotalRes.statusCode).toBe(409);
      expect((clearDocTotalRes.json() as { code?: string }).code).toBe(
        "LINKED_BUSINESS_COST_ALLOCATION",
      );

      // 11. Finding 1 (Critical): Automatic transfer reconciliation MUST NOT auto-confirm owner transfers,
      // reserve payments, or business cost allocations even when exact opposite-sign matching legs exist!
      const secondAccRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-acc2",
          "content-type": "application/json",
        },
        payload: {
          name: "Firmowe konto 2",
          kind: "savings",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "0",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(secondAccRes.statusCode).toBe(201);
      const secondAccId = (secondAccRes.json() as { account: { id: string } })
        .account.id;

      // Create an owner_transfer outflow on account 1 + exact opposite inflows on account 2 for all 3 protected outflows
      const otOutRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-ot-out",
          "content-type": "application/json",
        },
        payload: {
          accountId,
          bookedOn: "2026-03-15",
          amountMinor: "-45000",
          payee: "Owner Out",
        },
      });
      expect(otOutRes.statusCode).toBe(201);
      const otOutTx = (
        otOutRes.json() as { transaction: { id: string; revision: string } }
      ).transaction;
      const markOtRes = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${otOutTx.id}/owner-transfer`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-mark-ot",
          "content-type": "application/json",
        },
        payload: { revision: otOutTx.revision, confirmed: true, ownerTransfer: true },
      });
      expect(markOtRes.statusCode).toBe(200);

      for (const [day, amount, key] of [
        ["2026-03-10", "24600", "m58-in-cost"],
        ["2026-03-20", "30000", "m58-in-res"],
        ["2026-03-15", "45000", "m58-in-ot"],
      ] as const) {
        const inRes = await app.inject({
          method: "POST",
          url: "/api/v1/transactions",
          headers: {
            origin: ORIGIN,
            cookie: jar.header(),
            "x-csrf-token": csrfToken,
            "idempotency-key": key,
            "content-type": "application/json",
          },
          payload: {
            accountId: secondAccId,
            bookedOn: day,
            amountMinor: amount,
            payee: "Mirror Inflow",
          },
        });
        expect(inRes.statusCode).toBe(201);
      }

      const reconciled = await withScope(
        biz.ctx,
        (tx) =>
          detectTransfers(
            tx,
            { workspaceId: biz.workspace.id, scopeId: biz.sharedScopeId },
          ),
        { pool: appPool },
      );
      expect(reconciled).toHaveLength(0);

      // 12. Finding I6 (re-check): Allocated receipt CANNOT be reclassified to invoice via PATCH /documents/:id,
      // and allocated confirmed purchase invoice CANNOT be flipped to sale or unconfirmed via PUT /business/invoices/:id!
      const receiptDocId = await withScope(
        biz.ctx,
        async (tx) => {
          const ins = await tx.client.query<{ id: string }>(
            `INSERT INTO public.documents (
               workspace_id, scope_id, owner_user_id, visibility,
               doc_type, original_filename, mime_type, plain_size_bytes, captured_on,
               currency, net_minor, vat_minor, total_minor, uploaded_by_user_id, status,
               storage_backend, storage_key, cipher_size_bytes, plain_sha256,
               wrapped_file_key, wrap_nonce, wrap_tag, content_nonce, content_tag
             ) VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared',
               'receipt', 'parking-receipt.pdf', 'application/pdf', 512, '2026-03-18',
               'PLN', 10000, 2300, 12300, $3::uuid, 'ready',
               'disk', 'docs/test/parking-receipt.enc', 512, decode(repeat('de', 32), 'hex'),
               decode(repeat('11', 32), 'hex'), decode(repeat('22', 12), 'hex'),
               decode(repeat('33', 16), 'hex'), decode(repeat('44', 12), 'hex'),
               decode(repeat('55', 16), 'hex')
             ) RETURNING id`,
            [biz.workspace.id, biz.sharedScopeId, userId],
          );
          return ins.rows[0]!.id;
        },
        { pool: appPool },
      );
      const receiptTxRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-receipt-tx",
          "content-type": "application/json",
        },
        payload: {
          accountId,
          bookedOn: "2026-03-18",
          amountMinor: "-12300",
          payee: "Parking City",
        },
      });
      expect(receiptTxRes.statusCode).toBe(201);
      const receiptTxId = (receiptTxRes.json() as { transaction: { id: string } })
        .transaction.id;

      const receiptAllocRes = await app.inject({
        method: "POST",
        url: "/api/v1/business/costs",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-receipt-alloc",
          "content-type": "application/json",
        },
        payload: {
          documentId: receiptDocId,
          transactionId: receiptTxId,
          profileMode: "manual",
          confirmed: true,
          netMinor: "10000",
          vatMinor: "2300",
          deductibleVatMinor: "0",
          kupMinor: "10000",
        },
      });
      expect(receiptAllocRes.statusCode).toBe(201);

      const reclassifyReceiptRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/documents/${receiptDocId}`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-reclassify-receipt-inv",
          "content-type": "application/json",
        },
        payload: { docType: "invoice" },
      });
      expect(reclassifyReceiptRes.statusCode).toBe(409);
      expect((reclassifyReceiptRes.json() as { code?: string }).code).toBe(
        "LINKED_BUSINESS_COST_ALLOCATION",
      );

      const flipInvSaleRes = await app.inject({
        method: "PUT",
        url: `/api/v1/business/invoices/${docId}`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-flip-inv-sale",
          "content-type": "application/json",
        },
        payload: {
          direction: "sale",
          invoiceNumber: "FV/FLIP/001",
          issuedOn: "2026-03-10",
          confirmed: true,
        },
      });
      expect(flipInvSaleRes.statusCode).toBe(409);
      expect((flipInvSaleRes.json() as { code?: string }).code).toBe(
        "LINKED_BUSINESS_COST_ALLOCATION",
      );

      const unconfirmInvRes = await app.inject({
        method: "PUT",
        url: `/api/v1/business/invoices/${docId}`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m58-unconfirm-inv",
          "content-type": "application/json",
        },
        payload: {
          direction: "purchase",
          invoiceNumber: "FZ/UNCONF/001",
          issuedOn: "2026-03-10",
          confirmed: false,
        },
      });
      expect(unconfirmInvRes.statusCode).toBe(409);
      expect((unconfirmInvRes.json() as { code?: string }).code).toBe(
        "LINKED_BUSINESS_COST_ALLOCATION",
      );
    } finally {
      await app.close();
    }
  }, 60_000);
});
