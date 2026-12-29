import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBusinessWorkspaceDetailed } from "../../apps/api/src/business.js";
import {
  getBusinessReserves,
  recordReservePayment,
  upsertBusinessReservesForPeriod,
} from "../../apps/api/src/reserves.js";
import { blockers } from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  computeBusinessReserves,
  type ReserveKind,
  type Reserves,
} from "../../packages/core/src/index.js";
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

const ORIGIN = "http://localhost:3496";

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

async function signUpUser(
  app: Awaited<ReturnType<typeof buildServer>>,
  adminPool: TestPgPool,
  email: string,
  name: string,
): Promise<{
  userId: string;
  workspaceId: string;
  jar: CookieJar;
  csrfToken: string;
}> {
  const jar = new CookieJar();
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    payload: {
      email,
      password: "Reserves-Password-1234!",
      name,
    },
  });
  expect(res.statusCode).toBe(200);
  jar.absorb(res.headers["set-cookie"]);
  const userId = (res.json() as { user: { id: string } }).user.id;

  const csrfRes = await app.inject({
    method: "GET",
    url: "/api/security/csrf",
    headers: { origin: ORIGIN, cookie: jar.header() },
  });
  expect(csrfRes.statusCode).toBe(200);
  jar.absorb(csrfRes.headers["set-cookie"]);
  const { csrfToken } = csrfRes.json() as { csrfToken: string };

  const wsRes = await adminPool.query<{ id: string }>(
    `SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid`,
    [userId],
  );
  return {
    userId,
    workspaceId: wsRes.rows[0]!.id,
    jar,
    csrfToken,
  };
}

describe("M3v2-56 · Manual business reserves, atomic payment release & business invoices (059)", () => {
  let db: TestDatabase;
  let dbUrl: string;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    dbUrl = await db.createFreshDatabase();
    const migrated = await migrate({ connectionString: dbUrl });
    expect(migrated.appliedVersions).toEqual(
      await getExpectedMigrationVersions(),
    );
    expect(migrated.appliedVersions).toContain(59);

    adminPool = db.createPool(dbUrl);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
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
    await db.cleanup();
  }, 60_000);

  it("computes exact available funds, keeps available invariant when VAT is paid, and allows negative available balances", () => {
    const before: Reserves = computeBusinessReserves({
      balance: 1_000_000n,
      reserves: [
        { kind: "zus", amountMinor: 100_000n, paidMinor: 0n },
        { kind: "pit", amountMinor: 200_000n, paidMinor: 0n },
        { kind: "vat", amountMinor: 50_000n, paidMinor: 0n },
      ],
      known: 150_000n,
      pendingDocuments: 2,
    });
    expect(before.available).toBe(500_000n);
    expect(before.unpaid).toEqual({
      zus: 100_000n,
      pit: 200_000n,
      vat: 50_000n,
    } satisfies Record<ReserveKind, bigint>);

    // Paying 50000n VAT lowers balance and unpaid.vat, leaving available = 500000n
    const afterVatPaid = computeBusinessReserves({
      balance: 950_000n,
      reserves: [
        { kind: "zus", amountMinor: 100_000n, paidMinor: 0n },
        { kind: "pit", amountMinor: 200_000n, paidMinor: 0n },
        { kind: "vat", amountMinor: 50_000n, paidMinor: 50_000n },
      ],
      known: 150_000n,
      pendingDocuments: 2,
    });
    expect(afterVatPaid.unpaid.vat).toBe(0n);
    expect(afterVatPaid.available).toBe(500_000n);

    // Negative available balance shown cleanly when obligations exceed balance
    const deficit = computeBusinessReserves({
      balance: 100_000n,
      reserves: [
        { kind: "zus", amountMinor: 100_000n, paidMinor: 0n },
        { kind: "pit", amountMinor: 200_000n, paidMinor: 0n },
        { kind: "vat", amountMinor: 50_000n, paidMinor: 0n },
      ],
      known: 150_000n,
      pendingDocuments: 0,
    });
    expect(deficit.available).toBe(-400_000n);
  });

  it("releases paid VAT reserve atomically keeping available at 500000n, rejects double allocation with 409, protects linked payments from void/rollback, and confirms sale/purchase/correction invoices without overwriting originals", async () => {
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
      const owner = await signUpUser(
        app,
        adminPool,
        "reserves@example.test",
        "Reserve Owner",
      );

      // Create dedicated business workspace and switch explicitly
      const biz = await createBusinessWorkspaceDetailed(
        owner.userId,
        "Reserves Studio JDG",
        "PL",
        "PL5261040828",
        { bootstrapDb: bootstrapPool, scopePool: appPool, keyring },
      );

      const switchRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/switch",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { workspaceId: biz.workspace.id },
      });
      expect(switchRes.statusCode).toBe(200);
      owner.jar.absorb(switchRes.headers["set-cookie"]);

      // Enable business + receipts_invoices + subscriptions_cards
      const modsRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-mods",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: [
            "business",
            "receipts_invoices",
            "subscriptions_cards",
          ],
        },
      });
      expect(modsRes.statusCode).toBe(200);

      // Create business account with balance 1_000_000n (10 000.00 PLN)
      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-acc",
          "content-type": "application/json",
        },
        payload: {
          name: "Firmowy mBank",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "1000000",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(accRes.statusCode).toBe(201);
      const bizAccountId = (accRes.json() as { account: { id: string } })
        .account.id;

      // Seed a separate known obligation of 150_000n in 2026-03 via scheduled_flows + flow_occurrences (Task 11)
      const schedRes = await app.inject({
        method: "POST",
        url: "/api/v1/scheduled-flows",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-known-flow",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          accountId: bizAccountId,
          label: "Office Lease & Accountant",
          kind: "expense",
          amountMinor: "150000",
          currency: "PLN",
          cadence: "once",
          startOn: "2026-03-25",
        },
      });
      expect(schedRes.statusCode).toBe(201);

      // Seed 3 ready invoice documents in business shared scope (1 unconfirmed stays pending until confirmed)
      const saleDocId = crypto.randomUUID();
      const purchaseDocId = crypto.randomUUID();
      const correctionDocId = crypto.randomUUID();
      const unconfirmedDocId = crypto.randomUUID();
      for (const [idx, docId] of [
        saleDocId,
        purchaseDocId,
        correctionDocId,
        unconfirmedDocId,
      ].entries()) {
        await adminPool.query(
          `INSERT INTO public.documents (
             id, workspace_id, scope_id, owner_user_id, visibility,
             doc_type, status, mime_type, original_filename,
             captured_on, currency, total_minor, net_minor, vat_minor, vat_rate_bps,
             plain_size_bytes, cipher_size_bytes, plain_sha256,
             uploaded_by_user_id, storage_backend, storage_key,
             wrapped_file_key, wrap_nonce, wrap_tag,
             key_version, content_nonce, content_tag
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
             'invoice', 'ready', 'application/pdf', $5::text,
             '2026-03-10', 'PLN', 12300, 10000, 2300, 2300,
             256, 256, $6::bytea,
             $4::uuid, 'disk', $7::text,
             $8::bytea, $9::bytea, $10::bytea,
             1, $11::bytea, $12::bytea
           )`,
          [
            docId,
            biz.workspace.id,
            biz.sharedScopeId,
            owner.userId,
            `inv-${idx + 1}.pdf`,
            Buffer.alloc(32, idx + 10),
            `biz/inv-00000000000${idx + 1}.enc`,
            Buffer.alloc(32, 1),
            Buffer.alloc(12, 2),
            Buffer.alloc(16, 3),
            Buffer.alloc(12, 4),
            Buffer.alloc(16, 5),
          ],
        );
      }

      // PUT /api/v1/business/reserves/2026-03: manual reserves ZUS 100000, PIT 200000, VAT 50000
      const putReserves = await app.inject({
        method: "PUT",
        url: "/api/v1/business/reserves/2026-03",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-put-reserves",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          mode: "manual",
          currency: "PLN",
          reserves: [
            { kind: "zus", dueOn: "2026-03-20", amountMinor: "100000" },
            { kind: "pit", dueOn: "2026-03-20", amountMinor: "200000" },
            { kind: "vat", dueOn: "2026-03-25", amountMinor: "50000" },
          ],
        },
      });
      expect(putReserves.statusCode).toBe(200);
      const putBody = putReserves.json() as {
        reserves: Array<{ id: string; kind: ReserveKind; amountMinor: string }>;
        report: {
          value: {
            balance: string;
            unpaid: Record<ReserveKind, string>;
            known: string;
            available: string;
            pendingDocuments: number;
          };
        };
      };
      expect(putBody.report.value.balance).toBe("1000000");
      expect(putBody.report.value.unpaid).toEqual({
        zus: "100000",
        pit: "200000",
        vat: "50000",
      });
      expect(putBody.report.value.known).toBe("150000");
      expect(putBody.report.value.available).toBe("500000");
      expect(putBody.report.value.pendingDocuments).toBe(4);

      const vatReserveId = putBody.reserves.find((r) => r.kind === "vat")!.id;
      const zusReserveId = putBody.reserves.find((r) => r.kind === "zus")!.id;

      // Direct service call getBusinessReserves(tx, period) matches exact CalculationReport<Reserves>
      const directReport = await withScope(
        biz.ctx,
        (tx) =>
          getBusinessReserves(tx, { from: "2026-03-01", to: "2026-04-01" }),
        { pool: appPool },
      );
      expect(directReport.value?.available).toBe(500_000n);
      expect(directReport.value?.balance).toBe(1_000_000n);
      expect(directReport.value?.known).toBe(150_000n);
      expect(directReport.value?.unpaid).toEqual({
        zus: 100_000n,
        pit: 200_000n,
        vat: 50_000n,
      });

      // Pay 50000n VAT in ONE transaction (books outflow + releases VAT reserve atomically)
      const payVatRes = await app.inject({
        method: "POST",
        url: `/api/v1/business/reserves/${vatReserveId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-pay-vat",
          "content-type": "application/json",
        },
        payload: {
          allocatedMinor: "50000",
          bookTransaction: {
            accountId: bizAccountId,
            bookedOn: "2026-03-24",
            payee: "Urząd Skarbowy VAT-7",
            title: "VAT 2026-03",
          },
        },
      });
      expect(payVatRes.statusCode).toBe(201);
      const payVatBody = payVatRes.json() as {
        payment: { id: string; transactionId: string; allocatedMinor: string };
        report: {
          value: {
            balance: string;
            unpaid: Record<ReserveKind, string>;
            known: string;
            available: string;
          };
        };
      };
      expect(payVatBody.report.value.balance).toBe("950000");
      expect(payVatBody.report.value.unpaid.vat).toBe("0");
      expect(payVatBody.report.value.available).toBe("500000");

      const vatPaymentTxId = payVatBody.payment.transactionId;

      // Attempting to allocate the SAME payment transaction twice (to VAT or ZUS) -> 409!
      const doubleAllocSame = await app.inject({
        method: "POST",
        url: `/api/v1/business/reserves/${vatReserveId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-double-same",
          "content-type": "application/json",
        },
        payload: {
          transactionId: vatPaymentTxId,
          allocatedMinor: "50000",
        },
      });
      expect(doubleAllocSame.statusCode).toBe(409);

      const doubleAllocOther = await app.inject({
        method: "POST",
        url: `/api/v1/business/reserves/${zusReserveId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-double-other",
          "content-type": "application/json",
        },
        payload: {
          transactionId: vatPaymentTxId,
          allocatedMinor: "10000",
        },
      });
      expect(doubleAllocOther.statusCode).toBe(409);

      // Partial payment of ZUS (40000n of 100000n) lowers balance to 910000n and unpaid.zus to 60000n, available still 500000n
      const partialZus = await app.inject({
        method: "POST",
        url: `/api/v1/business/reserves/${zusReserveId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-partial-zus",
          "content-type": "application/json",
        },
        payload: {
          allocatedMinor: "40000",
          bookTransaction: {
            accountId: bizAccountId,
            bookedOn: "2026-03-19",
            payee: "ZUS",
            title: "ZUS partial",
          },
        },
      });
      expect(partialZus.statusCode).toBe(201);
      const partialBody = partialZus.json() as {
        report: {
          value: {
            balance: string;
            unpaid: Record<ReserveKind, string>;
            available: string;
          };
        };
      };
      expect(partialBody.report.value.balance).toBe("910000");
      expect(partialBody.report.value.unpaid.zus).toBe("60000");
      expect(partialBody.report.value.available).toBe("500000");

      // Rollback blocker & void guard protect reserve payment transaction
      const txBlockers = await withScope(
        biz.ctx,
        (tx) => blockers(tx, [vatPaymentTxId]),
        { pool: appPool },
      );
      expect(txBlockers.get(vatPaymentTxId)).toContain("LINKED_RESERVE_PAYMENT");

      const voidLinkedRes = await app.inject({
        method: "POST",
        url: `/api/v1/transactions/${vatPaymentTxId}/void`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-void-linked",
          "content-type": "application/json",
        },
        payload: { revision: "1" },
      });
      expect(voidLinkedRes.statusCode).toBe(409);

      // Confirm sale, purchase, and correction invoices via PUT /api/v1/business/invoices/:id (leaving 1 unconfirmed)
      const confirmSale = await app.inject({
        method: "PUT",
        url: `/api/v1/business/invoices/${saleDocId}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-inv-sale",
          "content-type": "application/json",
        },
        payload: {
          direction: "sale",
          invoiceNumber: "FV/2026/03/01",
          issuedOn: "2026-03-05",
          confirmed: true,
        },
      });
      expect(confirmSale.statusCode).toBe(200);

      const confirmPurchase = await app.inject({
        method: "PUT",
        url: `/api/v1/business/invoices/${purchaseDocId}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-inv-purchase",
          "content-type": "application/json",
        },
        payload: {
          direction: "purchase",
          invoiceNumber: "FZ/2026/03/10",
          issuedOn: "2026-03-08",
          confirmed: true,
        },
      });
      expect(confirmPurchase.statusCode).toBe(200);
      const purchaseInvoiceId = (
        confirmPurchase.json() as { invoice: { id: string; invoiceNumber: string } }
      ).invoice.id;

      // Correction invoice references original purchase invoice WITHOUT overwriting original
      const confirmCorrection = await app.inject({
        method: "PUT",
        url: `/api/v1/business/invoices/${correctionDocId}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-inv-corr",
          "content-type": "application/json",
        },
        payload: {
          direction: "purchase",
          invoiceNumber: "FK/2026/03/10-K1",
          issuedOn: "2026-03-12",
          correctsId: purchaseInvoiceId,
          confirmed: true,
        },
      });
      expect(confirmCorrection.statusCode).toBe(200);

      // Attempting to overwrite original purchase invoice once corrected -> 409!
      const overwriteOriginal = await app.inject({
        method: "PUT",
        url: `/api/v1/business/invoices/${purchaseDocId}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-inv-overwrite",
          "content-type": "application/json",
        },
        payload: {
          direction: "purchase",
          invoiceNumber: "FZ/MODIFIED",
          issuedOn: "2026-03-09",
          confirmed: true,
        },
      });
      expect(overwriteOriginal.statusCode).toBe(409);

      // Finding 7: Mutating monetary/tax fields of a corrected original invoice via PATCH /documents/:id MUST fail with 409!
      const patchCorrectedOrigDoc = await app.inject({
        method: "PATCH",
        url: `/api/v1/documents/${purchaseDocId}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-patch-corrected-doc",
          "content-type": "application/json",
        },
        payload: {
          totalMinor: "999999",
        },
      });
      expect(patchCorrectedOrigDoc.statusCode).toBe(409);
      expect((patchCorrectedOrigDoc.json() as { code?: string }).code).toBe(
        "INVOICE_LOCKED_BY_CORRECTION",
      );

      // GET /api/v1/business/reserves now reports pendingDocuments = 1 (the single unconfirmed invoice)
      const getAfterInvoices = await app.inject({
        method: "GET",
        url: "/api/v1/business/reserves?from=2026-03-01&to=2026-04-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(getAfterInvoices.statusCode).toBe(200);
      const getAfterBody = getAfterInvoices.json() as {
        report: {
          value: {
            pendingDocuments: number;
            available: string;
          };
        };
      };
      expect(getAfterBody.report.value.pendingDocuments).toBe(1);
      expect(getAfterBody.report.value.available).toBe("500000");

      // Finding 4: Updating manual reserves with a shifted due date for unpaid PIT updates in place (no duplicate!),
      // while preserving paid history for VAT/ZUS.
      const shiftManualRes = await app.inject({
        method: "PUT",
        url: "/api/v1/business/reserves/2026-03",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-shift-manual",
          "content-type": "application/json",
        },
        payload: {
          mode: "manual",
          currency: "PLN",
          reserves: [
            { kind: "zus", dueOn: "2026-03-20", amountMinor: "100000" },
            { kind: "pit", dueOn: "2026-03-27", amountMinor: "150000" }, // shifted from 2026-03-20
            { kind: "vat", dueOn: "2026-03-25", amountMinor: "50000" },
          ],
        },
      });
      expect(shiftManualRes.statusCode).toBe(200);
      const shiftManualBody = shiftManualRes.json() as {
        reserves: Array<{ kind: string; dueOn: string; amountMinor: string }>;
      };
      expect(shiftManualBody.reserves.filter((r) => r.kind === "pit")).toHaveLength(1);
      expect(shiftManualBody.reserves.find((r) => r.kind === "pit")?.dueOn).toBe(
        "2026-03-27",
      );

      // Finding 5: January reserve due in February (2026-02-20) MUST be counted in GET /business/reserves?period=2026-02
      // AND payment cutoff MUST align with asOf date!
      const janReservesPut = await app.inject({
        method: "PUT",
        url: "/api/v1/business/reserves/2026-01",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-jan-due-feb",
          "content-type": "application/json",
        },
        payload: {
          mode: "manual",
          currency: "PLN",
          reserves: [
            { kind: "zus", dueOn: "2026-02-20", amountMinor: "70000" },
          ],
        },
      });
      expect(janReservesPut.statusCode).toBe(200);
      const janZusId = (
        janReservesPut.json() as { reserves: Array<{ id: string; kind: string }> }
      ).reserves.find((r) => r.kind === "zus")!.id;

      const febReservesGet = await app.inject({
        method: "GET",
        url: "/api/v1/business/reserves?period=2026-02",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(febReservesGet.statusCode).toBe(200);
      const febBody = febReservesGet.json() as {
        reserves: Array<{ id: string }>;
        report: { value: { unpaid: { zus: string } } };
      };
      expect(febBody.reserves.some((r) => r.id === janZusId)).toBe(true);
      expect(febBody.report.value.unpaid.zus).toBe("70000");

      // Future-dated payment (2026-04-20) MUST NOT reduce unpaid reserve as of 2026-03-31
      const futurePayRes = await app.inject({
        method: "POST",
        url: `/api/v1/business/reserves/${janZusId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-future-pay",
          "content-type": "application/json",
        },
        payload: {
          allocatedMinor: "70000",
          bookTransaction: {
            accountId: bizAccountId,
            bookedOn: "2026-04-20",
            payee: "ZUS Late",
          },
        },
      });
      expect(futurePayRes.statusCode).toBe(201);
      const asOfMarchReport = await withScope(
        biz.ctx,
        (tx) =>
          getBusinessReserves(
            tx,
            { from: "2026-02-01", to: "2026-03-01" },
            { asOf: "2026-03-31" },
          ),
        { pool: appPool },
      );
      expect(asOfMarchReport.value?.unpaid.zus).toBe(70_000n);

      // Finding 11: PAT with ONLY read:finance MUST be blocked (403) from reading document metadata on GET /business/reserves,
      // while a PAT with read:finance + read:receipts receives 200.
      const createPat = async (name: string, scopes: string[], key: string) => {
        const res = await app.inject({
          method: "POST",
          url: "/api/security/tokens",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": key,
            "content-type": "application/json",
          },
          payload: { name, scopes, expiresInDays: 7 },
        });
        expect(res.statusCode).toBe(201);
        return (res.json() as { token: string }).token;
      };
      const financeOnlyPat = await createPat(
        "Finance Only PAT",
        ["read:finance"],
        "res-t56-pat-fin",
      );
      const financeReceiptsPat = await createPat(
        "Finance + Receipts PAT",
        ["read:finance", "read:receipts"],
        "res-t56-pat-fin-rec",
      );
      const patBlockedRes = await app.inject({
        method: "GET",
        url: "/api/v1/business/reserves?period=2026-03",
        headers: { authorization: `Bearer ${financeOnlyPat}` },
      });
      expect(patBlockedRes.statusCode).toBe(403);
      const patAllowedRes = await app.inject({
        method: "GET",
        url: "/api/v1/business/reserves?period=2026-03",
        headers: { authorization: `Bearer ${financeReceiptsPat}` },
      });
      expect(patAllowedRes.statusCode).toBe(200);

      // Finding I4 (re-check): two-connection contention — concurrent payment holding reserve FOR UPDATE
      // MUST NOT allow reconcileProfileReserves() to read stale paid_minor and reopen the paid occurrence!
      const junePut = await app.inject({
        method: "PUT",
        url: "/api/v1/business/reserves/2026-06",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-june-setup",
          "content-type": "application/json",
        },
        payload: {
          mode: "manual",
          currency: "PLN",
          reserves: [{ kind: "zus", dueOn: "2026-06-20", amountMinor: "50000" }],
        },
      });
      expect(junePut.statusCode).toBe(200);
      const juneZusId = (
        junePut.json() as { reserves: Array<{ id: string; kind: string }> }
      ).reserves.find((r) => r.kind === "zus")!.id;

      let signalPayLocked!: () => void;
      const payLockedReady = new Promise<void>((resolve) => {
        signalPayLocked = resolve;
      });
      let releasePayCommit!: () => void;
      const waitReleasePayCommit = new Promise<void>((resolve) => {
        releasePayCommit = resolve;
      });

      const conn1Payment = withScope(
        biz.ctx,
        async (tx) => {
          await recordReservePayment(tx, juneZusId, {
            allocatedMinor: "50000",
            bookTransaction: {
              accountId: bizAccountId,
              bookedOn: "2026-06-15",
              payee: "ZUS June Race",
            },
          });
          signalPayLocked();
          await waitReleasePayCommit;
        },
        { pool: appPool },
      );

      await payLockedReady;

      // Conn 2 reconciles the same profile while Conn 1 holds FOR UPDATE on business_reserves
      const conn2Reconcile = withScope(
        biz.ctx,
        (tx) =>
          upsertBusinessReservesForPeriod(
            tx,
            { from: "2026-06-01", to: "2026-07-01" },
            {
              mode: "manual",
              currency: "PLN",
              reserves: [{ kind: "zus", dueOn: "2026-06-20", amountMinor: "50000" }],
            },
          ),
        { pool: appPool },
      );

      // Give Conn 2 time to enter business_reserves FOR UPDATE wait before Conn 1 commits
      await new Promise((r) => setTimeout(r, 100));
      releasePayCommit();
      await Promise.all([conn1Payment, conn2Reconcile]);

      const juneOccCheck = await adminPool.query<{ state: string }>(
        `SELECT state
         FROM public.flow_occurrences
         WHERE business_reserve_id = $1::uuid`,
        [juneZusId],
      );
      expect(juneOccCheck.rows).toHaveLength(1);
      expect(juneOccCheck.rows[0]!.state).toBe("paid");

      const juneAfter = await app.inject({
        method: "GET",
        url: "/api/v1/business/reserves?period=2026-06",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(juneAfter.statusCode).toBe(200);
      const juneAfterBody = juneAfter.json() as {
        reserves: Array<{ id: string; paidMinor: string; unpaidMinor: string }>;
      };
      const juneZusRow = juneAfterBody.reserves.find((r) => r.id === juneZusId);
      expect(juneZusRow?.paidMinor).toBe("50000");
      expect(juneZusRow?.unpaidMinor).toBe("0");

      // Finding I5 (re-check): REPEATABLE READ snapshot consistency — concurrent payment booking
      // MUST NEVER produce a torn snapshot where balance is pre-payment and unpaid is post-payment!
      const isoLevel = await withScope(
        biz.ctx,
        async (tx) => {
          const r = await tx.client.query<{ transaction_isolation: string }>(
            "SHOW transaction_isolation",
          );
          return r.rows[0]?.transaction_isolation;
        },
        { pool: appPool, isolationLevel: "repeatable read" },
      );
      expect(isoLevel).toBe("repeatable read");

      const julyPut = await app.inject({
        method: "PUT",
        url: "/api/v1/business/reserves/2026-07",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-july-setup",
          "content-type": "application/json",
        },
        payload: {
          mode: "manual",
          currency: "PLN",
          reserves: [{ kind: "zus", dueOn: "2026-07-20", amountMinor: "40000" }],
        },
      });
      expect(julyPut.statusCode).toBe(200);
      const julyZusId = (
        julyPut.json() as { reserves: Array<{ id: string; kind: string }> }
      ).reserves.find((r) => r.kind === "zus")!.id;

      const julyBeforeRes = await app.inject({
        method: "GET",
        url: "/api/v1/business/reserves?period=2026-07",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(julyBeforeRes.statusCode).toBe(200);
      const expectedInvariantAvailable = (
        julyBeforeRes.json() as { report: { value: { available: string } } }
      ).report.value.available;

      const payPromise = app.inject({
        method: "POST",
        url: `/api/v1/business/reserves/${julyZusId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "res-t56-july-pay-race",
          "content-type": "application/json",
        },
        payload: {
          allocatedMinor: "40000",
          bookTransaction: {
            accountId: bizAccountId,
            bookedOn: "2026-07-15",
            payee: "ZUS July Snapshot",
          },
        },
      });
      const concurrentReads = Promise.all(
        Array.from({ length: 8 }, () =>
          app.inject({
            method: "GET",
            url: "/api/v1/business/reserves?period=2026-07",
            headers: { origin: ORIGIN, cookie: owner.jar.header() },
          }),
        ),
      );
      const [julyPayOutcome, readOutcomes] = await Promise.all([
        payPromise,
        concurrentReads,
      ]);
      expect(julyPayOutcome.statusCode).toBe(201);
      for (const readRes of readOutcomes) {
        expect(readRes.statusCode).toBe(200);
        const avail = (
          readRes.json() as { report: { value: { available: string } } }
        ).report.value.available;
        // Available funds MUST remain strictly constant before and after payment (never overstated by +40000!)
        expect(avail).toBe(expectedInvariantAvailable);
      }

      // Restrictive RLS policy rejects inserting business_profiles inside a personal workspace
      const personalCtx = {
        workspace_id: owner.workspaceId,
        user_id: owner.userId,
        role: "owner" as const,
      };
      const personalScopeRes = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid`,
        [owner.workspaceId, owner.userId],
      );
      await expect(
        withScope(
          personalCtx,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.business_profiles (
                 workspace_id, scope_id, owner_user_id, visibility,
                 period_start, period_end, mode, version
               ) VALUES (
                 $1::uuid, $2::uuid, $3::uuid, 'private',
                 '2026-03-01', '2026-04-01', 'manual', 'manual-v1'
               )`,
              [owner.workspaceId, personalScopeRes.rows[0]!.id, owner.userId],
            );
          },
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await app.close();
    }
  }, 60_000);
});
