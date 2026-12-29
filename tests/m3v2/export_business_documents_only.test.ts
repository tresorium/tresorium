import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  configure as configureZipJs,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AccountantManifest,
  accountantPack,
  readStreamToBuffer,
} from "../../apps/api/src/accountantPack.js";
import { createBusinessWorkspaceDetailed } from "../../apps/api/src/business.js";
import {
  createDiskStorageBackend,
  put as putDocument,
} from "../../apps/api/src/documents/store.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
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

configureZipJs({ useWebWorkers: false });

const ORIGIN = "http://localhost:3499";
const PASSWORD = "AccountantPack-Password-2026!";

function minimalPdfBytes(label: string): Buffer {
  // Valid PDF magic header + deterministic payload
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n% ${label}\n%%EOF\n`,
    "utf8",
  );
}

async function readZipEntries(
  zipBytes: Uint8Array,
): Promise<Map<string, Uint8Array>> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    const out = new Map<string, Uint8Array>();
    for (const entry of entries) {
      if (!entry.directory && entry.getData) {
        const data = await entry.getData(new Uint8ArrayWriter());
        out.set(entry.filename, data);
      }
    }
    return out;
  } finally {
    await reader.close();
  }
}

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

describe("M3v2-59 · Accountant Pack ZIP export (isolated business docs, duplicates, completeness, epoch & GCM abort)", () => {
  let db: TestDatabase;
  let dbUrl: string;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: KekKeyring;
  let storageDir: string;

  beforeAll(async () => {
    storageDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-m59-docs-"),
    );
    db = await createTestDatabase();
    dbUrl = await db.createFreshDatabase();
    const migrated = await migrate({ connectionString: dbUrl });
    expect(migrated.appliedVersions).toEqual(
      await getExpectedMigrationVersions(),
    );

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
    if (storageDir) {
      await fs.rm(storageDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("exports sale, purchase, and correction invoices only ([3, 1, 0]), flags SHA-256 & vendor+day+gross duplicates without deleting, stays available when business module is off, and aborts on epoch change or tampered GCM tag", async () => {
    const storage = createDiskStorageBackend(storageDir);
    const app = await buildServer({
      databaseUrl: dbUrl,
      scopePool: appPool,
      keyring,
      documentStorage: storage,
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
          email: "accountant-owner@example.test",
          password: PASSWORD,
          name: "Accountant Owner",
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

      // Personal workspace private document with the EXACT SAME filename as business sale invoice!
      const personalWsRow = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid`,
          [userId],
        )
      ).rows[0]!;
      const personalPrivScopeRow = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid`,
          [personalWsRow.id, userId],
        )
      ).rows[0]!;
      const privatePdf = minimalPdfBytes("PRIVATE_PERSONAL_SECRET_DOC");
      const privateDocId = await withScope(
        { workspace_id: personalWsRow.id, user_id: userId, role: "owner" },
        async (tx) =>
          putDocument(
            tx,
            {
              workspace_id: personalWsRow.id,
              scope_id: personalPrivScopeRow.id,
              owner_user_id: userId,
              visibility: "private",
            },
            Readable.from([privatePdf]),
            {
              storage,
              keyring,
              docType: "invoice",
              originalFilename: "FV-2026-03-001.pdf",
              capturedOn: "2026-03-05",
              currency: "PLN",
              totalMinor: 999900n,
              vendorName: "Private Clinic",
            },
          ),
        { pool: appPool },
      );

      // Create dedicated business workspace and switch
      const biz = await createBusinessWorkspaceDetailed(
        userId,
        "Accountant Studio JDG",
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
          "idempotency-key": "m59-mods-on",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: ["business", "receipts_invoices"],
        },
      });
      expect(modRes.statusCode).toBe(200);

      // Upload 4 ready business documents in 2026-03:
      // 1. Sale invoice (same filename as private personal doc!)
      // 2. Purchase invoice (with CSV-formula vendor name to test neutralization!)
      // 3. Correction invoice referencing sale invoice
      // 4. Unconfirmed invoice (missing business_invoices confirmation)
      const bizSharedScope = {
        workspace_id: biz.workspace.id,
        scope_id: biz.sharedScopeId,
        owner_user_id: userId,
        visibility: "shared" as const,
      };
      const salePdf = minimalPdfBytes("BIZ_SALE_INVOICE_1");
      const purchasePdf = minimalPdfBytes("BIZ_PURCHASE_INVOICE_1");
      const correctionPdf = minimalPdfBytes("BIZ_CORRECTION_INVOICE_1");
      const unconfirmedPdf = minimalPdfBytes("BIZ_UNCONFIRMED_DOC");

      const [saleDocId, purchaseDocId, correctionDocId, unconfirmedDocId] =
        await withScope(
          biz.ctx,
          async (tx) => {
            const sId = await putDocument(
              tx,
              bizSharedScope,
              Readable.from([salePdf]),
              {
                storage,
                keyring,
                docType: "invoice",
                originalFilename: "FV-2026-03-001.pdf",
                capturedOn: "2026-03-05",
                currency: "PLN",
                netMinor: 100_000n,
                vatMinor: 23_000n,
                vatRateBps: 2300,
                totalMinor: 123_000n,
                vendorName: "Klient Alfa Sp. z o.o.",
                counterpartyTaxId: "PL1112223334",
              },
            );
            const pId = await putDocument(
              tx,
              bizSharedScope,
              Readable.from([purchasePdf]),
              {
                storage,
                keyring,
                docType: "invoice",
                originalFilename: "FZ-2026-03-001.pdf",
                capturedOn: "2026-03-10",
                currency: "PLN",
                netMinor: 20_000n,
                vatMinor: 4_600n,
                vatRateBps: 2300,
                totalMinor: 24_600n,
                vendorName: "=SUM(A1:A2) Orlen",
                counterpartyTaxId: "PL7740001454",
              },
            );
            const cId = await putDocument(
              tx,
              bizSharedScope,
              Readable.from([correctionPdf]),
              {
                storage,
                keyring,
                docType: "invoice",
                originalFilename: "FK-2026-03-001.pdf",
                capturedOn: "2026-03-15",
                currency: "PLN",
                netMinor: -10_000n,
                vatMinor: -2_300n,
                vatRateBps: 2300,
                totalMinor: -12_300n,
                vendorName: "Klient Alfa Sp. z o.o.",
                counterpartyTaxId: "PL1112223334",
              },
            );
            const uId = await putDocument(
              tx,
              bizSharedScope,
              Readable.from([unconfirmedPdf]),
              {
                storage,
                keyring,
                docType: "invoice",
                originalFilename: "UNCONFIRMED-2026-03.pdf",
                capturedOn: "2026-03-20",
                currency: "PLN",
                totalMinor: 50_000n,
                vendorName: "Pending Vendor",
              },
            );
            return [sId, pId, cId, uId] as const;
          },
          { pool: appPool },
        );

      // Confirm sale, purchase, and correction via PUT /business/invoices/:id (leave uId unconfirmed!)
      const confirmSale = await app.inject({
        method: "PUT",
        url: `/api/v1/business/invoices/${saleDocId}`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m59-inv-sale",
          "content-type": "application/json",
        },
        payload: {
          direction: "sale",
          invoiceNumber: "FV/2026/03/001",
          issuedOn: "2026-03-05",
          confirmed: true,
        },
      });
      expect(confirmSale.statusCode).toBe(200);
      const saleInvoiceId = (confirmSale.json() as { invoice: { id: string } })
        .invoice.id;

      const confirmPurchase = await app.inject({
        method: "PUT",
        url: `/api/v1/business/invoices/${purchaseDocId}`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m59-inv-purch",
          "content-type": "application/json",
        },
        payload: {
          direction: "purchase",
          invoiceNumber: "FZ/2026/03/001",
          issuedOn: "2026-03-10",
          confirmed: true,
        },
      });
      expect(confirmPurchase.statusCode).toBe(200);

      const confirmCorrection = await app.inject({
        method: "PUT",
        url: `/api/v1/business/invoices/${correctionDocId}`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m59-inv-corr",
          "content-type": "application/json",
        },
        payload: {
          direction: "sale",
          invoiceNumber: "FK/2026/03/001",
          issuedOn: "2026-03-15",
          correctsId: saleInvoiceId,
          confirmed: true,
        },
      });
      expect(confirmCorrection.statusCode).toBe(200);

      // Helper to reauthenticate & obtain a single-use grant for accountant_pack
      async function getAccountantGrant(params: Record<string, unknown>) {
        const res = await app.inject({
          method: "POST",
          url: "/api/security/reauthenticate",
          headers: {
            origin: ORIGIN,
            cookie: jar.header(),
            "x-csrf-token": csrfToken,
            "x-workspace-id": biz.workspace.id,
            "content-type": "application/json",
          },
          payload: {
            password: PASSWORD,
            exportGrant: {
              purpose: "accountant_pack",
              params,
            },
          },
        });
        expect(res.statusCode).toBe(200);
        jar.absorb(res.headers["set-cookie"]);
        return (res.json() as { exportGrant: { nonce: string } }).exportGrant
          .nonce;
      }

      // 1. Export pack: 3 confirmed invoices, 1 missing confirmation, 0 private personal docs!
      const grant1 = await getAccountantGrant({ period: "2026-03" });
      const packRes1 = await app.inject({
        method: "POST",
        url: "/api/v1/business/accountant-pack",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "x-workspace-id": biz.workspace.id,
          "content-type": "application/json",
        },
        payload: {
          period: "2026-03",
          exportGrantNonce: grant1,
        },
      });
      expect(packRes1.statusCode).toBe(200);
      expect(packRes1.headers["cache-control"]).toContain("no-store");

      const entries1 = await readZipEntries(new Uint8Array(packRes1.rawPayload));
      expect(entries1.has("manifest.json")).toBe(true);
      expect(entries1.has("summary.csv")).toBe(true);
      expect(entries1.has("allocations.csv")).toBe(true);
      expect(entries1.has("missing.csv")).toBe(true);
      expect(entries1.has("duplicates.csv")).toBe(true);

      const manifest1 = JSON.parse(
        Buffer.from(entries1.get("manifest.json")!).toString("utf8"),
      ) as AccountantManifest;
      const invoiceFiles1 = [...entries1.keys()].filter((k) =>
        k.startsWith("invoices/"),
      );
      let privateCount = 0;
      for (const [name, content] of entries1.entries()) {
        const asText = Buffer.from(content).toString("utf8");
        if (
          asText.includes("PRIVATE_PERSONAL_SECRET_DOC") ||
          asText.includes(privateDocId)
        ) {
          privateCount += 1;
        }
        // Verify ZERO storage_key or wrapped key leaks
        expect(asText, name).not.toContain("wrapped_file_key");
        expect(asText, name).not.toContain("storage_key");
      }

      const included = invoiceFiles1.length;
      const missing = manifest1.missing.length;
      expect([included, missing, privateCount]).toEqual([3, 1, 0]);
      expect(manifest1.missing).toContain(unconfirmedDocId);
      expect(manifest1.complete).toBe(false);

      // Verify formula cell neutralization and resolvable invoice_id -> corrects_invoice_id in summary.csv
      const summaryCsv1 = Buffer.from(entries1.get("summary.csv")!).toString(
        "utf8",
      );
      expect(summaryCsv1.split("\n")[0]).toContain("invoice_id,document_id");
      expect(summaryCsv1).toContain(saleInvoiceId);
      expect(summaryCsv1).toContain("'=SUM(A1:A2) Orlen");

      // Replaying the consumed single-use grant MUST fail with 409
      const replayRes = await app.inject({
        method: "POST",
        url: "/api/v1/business/accountant-pack",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "x-workspace-id": biz.workspace.id,
          "content-type": "application/json",
        },
        payload: {
          period: "2026-03",
          exportGrantNonce: grant1,
        },
      });
      expect(replayRes.statusCode).toBe(409);

      // 2. Duplicate detection (identical SHA-256) without deleting + confirm missing doc -> complete=true
      const dupDocId = await withScope(
        biz.ctx,
        async (tx) =>
          putDocument(
            tx,
            bizSharedScope,
            Readable.from([salePdf]), // exact same bytes & SHA-256 as saleDocId!
            {
              storage,
              keyring,
              docType: "invoice",
              originalFilename: "FV-2026-03-001-copy.pdf",
              capturedOn: "2026-03-05",
              currency: "PLN",
              netMinor: 100_000n,
              vatMinor: 23_000n,
              vatRateBps: 2300,
              totalMinor: 123_000n,
              vendorName: "Klient Alfa Sp. z o.o.",
              counterpartyTaxId: "PL1112223334",
            },
          ),
        { pool: appPool },
      );

      for (const [docId, invNo, key] of [
        [dupDocId, "FV/2026/03/001-DUP", "m59-inv-dup"],
        [unconfirmedDocId, "FZ/2026/03/002", "m59-inv-unconf"],
      ] as const) {
        const cRes = await app.inject({
          method: "PUT",
          url: `/api/v1/business/invoices/${docId}`,
          headers: {
            origin: ORIGIN,
            cookie: jar.header(),
            "x-csrf-token": csrfToken,
            "idempotency-key": key,
            "content-type": "application/json",
          },
          payload: {
            direction: docId === dupDocId ? "sale" : "purchase",
            invoiceNumber: invNo,
            issuedOn: docId === dupDocId ? "2026-03-05" : "2026-03-20",
            confirmed: true,
          },
        });
        expect(cRes.statusCode).toBe(200);
      }

      // 3. Turn OFF business module -> Accountant Pack export MUST STILL WORK (capability: "export")!
      const modOffRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m59-mods-off",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["receipts_invoices"] },
      });
      expect(modOffRes.statusCode).toBe(200);

      const grant2 = await getAccountantGrant({ period: "2026-03" });
      const packRes2 = await app.inject({
        method: "POST",
        url: "/api/v1/business/accountant-pack",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "x-workspace-id": biz.workspace.id,
          "content-type": "application/json",
        },
        payload: {
          period: "2026-03",
          exportGrantNonce: grant2,
        },
      });
      expect(packRes2.statusCode).toBe(200);
      const entries2 = await readZipEntries(new Uint8Array(packRes2.rawPayload));
      const manifest2 = JSON.parse(
        Buffer.from(entries2.get("manifest.json")!).toString("utf8"),
      ) as AccountantManifest;
      expect(manifest2.complete).toBe(true);
      expect(manifest2.missing).toEqual([]);
      expect(
        manifest2.duplicates.some(
          (cluster) =>
            cluster.includes(saleDocId) && cluster.includes(dupDocId),
        ),
      ).toBe(true);
      // Both duplicate files are preserved in invoices/ (never deleted!)
      expect(
        [...entries2.keys()].filter((k) => k.startsWith("invoices/")),
      ).toHaveLength(5);

      // 3b. Confirmed invoice missing BOTH issued_on and captured_on MUST be flagged in missing (never silently dropped!)
      const datelessDocId = await withScope(
        biz.ctx,
        async (tx) =>
          putDocument(
            tx,
            bizSharedScope,
            Readable.from([minimalPdfBytes("BIZ_DATELESS_CONFIRMED_INV")]),
            {
              storage,
              keyring,
              docType: "invoice",
              originalFilename: "DATELESS-INV.pdf",
              currency: "PLN",
              totalMinor: 12_300n,
              vendorName: "Dateless Vendor",
            },
          ),
        { pool: appPool },
      );
      // Re-enable business module briefly to confirm invoice without issuedOn
      const modBackOn = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m59-mods-on-dateless",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["business", "receipts_invoices"] },
      });
      expect(modBackOn.statusCode).toBe(200);
      const confirmDateless = await app.inject({
        method: "PUT",
        url: `/api/v1/business/invoices/${datelessDocId}`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m59-inv-dateless",
          "content-type": "application/json",
        },
        payload: {
          direction: "purchase",
          invoiceNumber: "FZ/NO-DATE/001",
          confirmed: true,
        },
      });
      expect(confirmDateless.statusCode).toBe(200);

      const grantDateless = await getAccountantGrant({ period: "2026-03" });
      const packDatelessRes = await app.inject({
        method: "POST",
        url: "/api/v1/business/accountant-pack",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "x-workspace-id": biz.workspace.id,
          "content-type": "application/json",
        },
        payload: {
          period: "2026-03",
          exportGrantNonce: grantDateless,
        },
      });
      expect(packDatelessRes.statusCode).toBe(200);
      const entriesDateless = await readZipEntries(
        new Uint8Array(packDatelessRes.rawPayload),
      );
      const manifestDateless = JSON.parse(
        Buffer.from(entriesDateless.get("manifest.json")!).toString("utf8"),
      ) as AccountantManifest;
      expect(manifestDateless.complete).toBe(false);
      expect(manifestDateless.missing).toContain(datelessDocId);
      const missingCsvDateless = Buffer.from(
        entriesDateless.get("missing.csv")!,
      ).toString("utf8");
      expect(missingCsvDateless).toContain("missing_invoice_date");

      // 4. Invalid age recipient MUST fail with 422 before spawning external binary
      const badAgeRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "x-workspace-id": biz.workspace.id,
          "content-type": "application/json",
        },
        payload: {
          password: PASSWORD,
          exportGrant: {
            purpose: "accountant_pack",
            params: {
              period: "2026-03",
              recipient: "age1plugin1malicious",
            },
          },
        },
      });
      expect(badAgeRes.statusCode).toBe(422);

      // 5. Epoch change aborts accountantPack() without yielding a complete ZIP!
      const chunksEpoch: Uint8Array[] = [];
      await expect(
        (async () => {
          for await (const chunk of accountantPack(
            biz.ctx,
            { from: "2026-03-01", to: "2026-04-01" },
            biz.epoch + 99n,
            undefined,
            { pool: appPool, bootstrapDb: bootstrapPool, keyring, storage },
          )) {
            chunksEpoch.push(chunk);
          }
        })(),
      ).rejects.toThrow();
      expect(Buffer.concat(chunksEpoch).byteLength).toBe(0);

      // 6. Tampered GCM tag on disk ciphertext aborts accountantPack() with ZERO complete ZIP!
      await adminPool.query(
        `UPDATE public.documents
         SET content_tag = decode(repeat('ff', 16), 'hex')
         WHERE id = $1::uuid`,
        [purchaseDocId],
      );
      const chunksTampered: Uint8Array[] = [];
      await expect(
        (async () => {
          for await (const chunk of accountantPack(
            biz.ctx,
            { from: "2026-03-01", to: "2026-04-01" },
            biz.epoch,
            undefined,
            { pool: appPool, bootstrapDb: bootstrapPool, keyring, storage },
          )) {
            chunksTampered.push(chunk);
          }
        })(),
      ).rejects.toThrow();
      expect(Buffer.concat(chunksTampered).byteLength).toBe(0);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("wipes original emitted plaintext chunk buffers in readStreamToBuffer for both single-chunk and multi-chunk streams (M3)", async () => {
    const singleChunk = Buffer.from("SINGLE_SECRET_PDF_PAYLOAD");
    const singleOut = await readStreamToBuffer(Readable.from([singleChunk]));
    expect(singleOut.toString("utf8")).toBe("SINGLE_SECRET_PDF_PAYLOAD");
    expect(singleChunk.every((b) => b === 0)).toBe(true);
    singleOut.fill(0);

    const c1 = Buffer.from("PART_ONE_SECRET_");
    const c2 = Buffer.from("PART_TWO_SECRET");
    const multiOut = await readStreamToBuffer(Readable.from([c1, c2]));
    expect(multiOut.toString("utf8")).toBe("PART_ONE_SECRET_PART_TWO_SECRET");
    expect(c1.every((b) => b === 0)).toBe(true);
    expect(c2.every((b) => b === 0)).toBe(true);
    multiOut.fill(0);
  });

  it("aborts Accountant Pack HTTP release with 409 ACCOUNTANT_PACK_SNAPSHOT_CHANGED if a contributing allocation transaction or missing document changes during onAfterAudit, and blocks concurrent out-of-period -> in-period invoice transitions during locked HTTP handoff (I10)", async () => {
    const storage = createDiskStorageBackend(storageDir);
    let onAfterAuditHook: (() => Promise<void>) | null = null;
    let onLockedHandoffHook: (() => Promise<void>) | null = null;
    const app = await buildServer({
      databaseUrl: dbUrl,
      scopePool: appPool,
      keyring,
      documentStorage: storage,
      staticDir: false,
      verifyMigrations: false,
      accountantPackOnAfterAudit: async () => {
        if (onAfterAuditHook) {
          await onAfterAuditHook();
        }
      },
      accountantPackOnLockedHandoff: async () => {
        if (onLockedHandoffHook) {
          await onLockedHandoffHook();
        }
      },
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
          email: "accountant-concurrency@example.test",
          password: PASSWORD,
          name: "Accountant Concurrency",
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

      const biz = await createBusinessWorkspaceDetailed(
        userId,
        "Concurrent Studio",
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
          "idempotency-key": "m59-conc-mods",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["business", "receipts_invoices"] },
      });
      expect(modRes.statusCode).toBe(200);

      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m59-conc-acc",
          "content-type": "application/json",
        },
        payload: {
          name: "Biz Acc",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "100000",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(accRes.statusCode).toBe(201);
      const accountId = (accRes.json() as { account: { id: string } }).account.id;

      const txRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m59-conc-tx",
          "content-type": "application/json",
        },
        payload: {
          accountId,
          bookedOn: "2026-03-10",
          amountMinor: "-12300",
          payee: "Vendor",
        },
      });
      expect(txRes.statusCode).toBe(201);
      const txId = (txRes.json() as { transaction: { id: string } }).transaction.id;

      const allocRes = await app.inject({
        method: "POST",
        url: "/api/v1/business/costs",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m59-conc-alloc",
          "content-type": "application/json",
        },
        payload: {
          transactionId: txId,
          profileMode: "manual",
          confirmed: true,
          netMinor: "10000",
          vatMinor: "2300",
          deductibleVatMinor: "2300",
          kupMinor: "10000",
          costCenter: "ops",
        },
      });
      expect(allocRes.statusCode).toBe(201);

      const reauthRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "x-workspace-id": biz.workspace.id,
          "content-type": "application/json",
        },
        payload: {
          password: PASSWORD,
          exportGrant: { purpose: "accountant_pack", params: { period: "2026-03" } },
        },
      });
      expect(reauthRes.statusCode).toBe(200);
      jar.absorb(reauthRes.headers["set-cookie"]);
      const grant = (reauthRes.json() as { exportGrant: { nonce: string } })
        .exportGrant.nonce;

      // Mutate contributing transaction cost_center right after audit & before locked handoff!
      onAfterAuditHook = async () => {
        await adminPool.query(
          `UPDATE public.transactions
           SET cost_center = 'drifted', revision = revision + 1
           WHERE id = $1::uuid`,
          [txId],
        );
      };

      const packDriftRes = await app.inject({
        method: "POST",
        url: "/api/v1/business/accountant-pack",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "x-workspace-id": biz.workspace.id,
          "content-type": "application/json",
        },
        payload: { period: "2026-03", exportGrantNonce: grant },
      });
      expect(packDriftRes.statusCode).toBe(409);
      expect((packDriftRes.json() as { code?: string }).code).toBe(
        "ACCOUNTANT_PACK_SNAPSHOT_CHANGED",
      );

      // Seed an initially out-of-period (2026-04-05) confirmed purchase invoice
      const bizSharedScope = {
        workspace_id: biz.workspace.id,
        scope_id: biz.sharedScopeId,
        owner_user_id: userId,
        visibility: "shared" as const,
      };
      const aprilDocId = await withScope(
        biz.ctx,
        async (tx) =>
          putDocument(
            tx,
            bizSharedScope,
            Readable.from([minimalPdfBytes("APRIL_OUT_OF_PERIOD_INV")]),
            {
              storage,
              keyring,
              docType: "invoice",
              originalFilename: "FZ-APRIL-2026.pdf",
              capturedOn: "2026-04-05",
              currency: "PLN",
              totalMinor: 24_600n,
              vendorName: "April Vendor",
            },
          ),
        { pool: appPool },
      );
      const confirmAprilRes = await app.inject({
        method: "PUT",
        url: `/api/v1/business/invoices/${aprilDocId}`,
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "idempotency-key": "m59-conc-april-inv",
          "content-type": "application/json",
        },
        payload: {
          direction: "purchase",
          invoiceNumber: "FZ/2026/04/001",
          issuedOn: "2026-04-05",
          confirmed: true,
        },
      });
      expect(confirmAprilRes.statusCode).toBe(200);
      const aprilInvId = (confirmAprilRes.json() as { invoice: { id: string } })
        .invoice.id;

      const getGrant = async (): Promise<string> => {
        const r = await app.inject({
          method: "POST",
          url: "/api/security/reauthenticate",
          headers: {
            origin: ORIGIN,
            cookie: jar.header(),
            "x-csrf-token": csrfToken,
            "x-workspace-id": biz.workspace.id,
            "content-type": "application/json",
          },
          payload: {
            password: PASSWORD,
            exportGrant: {
              purpose: "accountant_pack",
              params: { period: "2026-03" },
            },
          },
        });
        expect(r.statusCode).toBe(200);
        jar.absorb(r.headers["set-cookie"]);
        return (r.json() as { exportGrant: { nonce: string } }).exportGrant
          .nonce;
      };

      // Case A: Out-of-period invoice moves INTO 2026-03 during onAfterAudit -> MUST abort with 409!
      onAfterAuditHook = async () => {
        await withScope(
          biz.ctx,
          async (tx) => {
            await tx.client.query(
              `UPDATE public.business_invoices
               SET issued_on = '2026-03-20', revision = revision + 1
               WHERE id = $1::uuid`,
              [aprilInvId],
            );
          },
          { pool: appPool },
        );
      };
      const grantA = await getGrant();
      const packTransitionAbort = await app.inject({
        method: "POST",
        url: "/api/v1/business/accountant-pack",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "x-workspace-id": biz.workspace.id,
          "content-type": "application/json",
        },
        payload: { period: "2026-03", exportGrantNonce: grantA },
      });
      expect(packTransitionAbort.statusCode).toBe(409);
      expect((packTransitionAbort.json() as { code?: string }).code).toBe(
        "ACCOUNTANT_PACK_SNAPSHOT_CHANGED",
      );

      // Move invoice back to 2026-04-05 for Case B
      await withScope(
        biz.ctx,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.business_invoices
             SET issued_on = '2026-04-05', revision = revision + 1
             WHERE id = $1::uuid`,
            [aprilInvId],
          );
        },
        { pool: appPool },
      );

      // Case B: While exclusive workspace release barrier is held in onLockedHandoff, a concurrent writer
      // attempting to move the out-of-period invoice INTO 2026-03 MUST BLOCK until handoff finishes!
      onAfterAuditHook = null;
      let writerFinishedBeforeHandoffEnd = false;
      let concurrentWriterPromise: Promise<void> | null = null;
      onLockedHandoffHook = async () => {
        concurrentWriterPromise = withScope(
          biz.ctx,
          async (tx) => {
            await tx.client.query(
              `UPDATE public.business_invoices
               SET issued_on = '2026-03-22', revision = revision + 1
               WHERE id = $1::uuid`,
              [aprilInvId],
            );
          },
          { pool: appPool },
        ).then(() => {
          writerFinishedBeforeHandoffEnd = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(writerFinishedBeforeHandoffEnd).toBe(false);
      };

      const grantB = await getGrant();
      const packBarrierRes = await app.inject({
        method: "POST",
        url: "/api/v1/business/accountant-pack",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "x-workspace-id": biz.workspace.id,
          "content-type": "application/json",
        },
        payload: { period: "2026-03", exportGrantNonce: grantB },
      });
      expect(packBarrierRes.statusCode).toBe(200);
      expect(concurrentWriterPromise).not.toBeNull();
      await concurrentWriterPromise!;
      expect(writerFinishedBeforeHandoffEnd).toBe(true);

      // Verify delivered archive reflects exact pre-mutation snapshot (April invoice NOT included)
      const barrierEntries = await readZipEntries(
        new Uint8Array(packBarrierRes.rawPayload),
      );
      const barrierSummary = Buffer.from(
        barrierEntries.get("summary.csv")!,
      ).toString("utf8");
      expect(barrierSummary).not.toContain("FZ/2026/04/001");

      // And the unblocked writer cleanly committed its transition after release finished
      const afterInvRes = await adminPool.query<{ issued_on: string }>(
        `SELECT issued_on::text AS issued_on FROM public.business_invoices WHERE id = $1::uuid`,
        [aprilInvId],
      );
      expect(afterInvRes.rows[0]?.issued_on).toBe("2026-03-22");

      // Case C (I10 sign-off): Unclassified invoice document receives a newly inserted unconfirmed
      // business_invoices row during onAfterAudit (changing effective date & reason in missing.csv
      // without bumping documents.revision or changing missingIds) -> MUST abort with 409!
      onLockedHandoffHook = null;
      const unclassifiedDocId = await withScope(
        biz.ctx,
        async (tx) =>
          putDocument(
            tx,
            bizSharedScope,
            Readable.from([minimalPdfBytes("UNCLASSIFIED_MARCH_INV")]),
            {
              storage,
              keyring,
              docType: "invoice",
              originalFilename: "UNCLASSIFIED-2026-03.pdf",
              capturedOn: "2026-03-11",
              currency: "PLN",
              totalMinor: 12_300n,
              vendorName: "Pending Vendor",
            },
          ),
        { pool: appPool },
      );

      onAfterAuditHook = async () => {
        await withScope(
          biz.ctx,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.business_invoices (
                 workspace_id, scope_id, owner_user_id, visibility,
                 document_id, direction, invoice_number, issued_on, confirmed_at
               ) VALUES (
                 $1::uuid, $2::uuid, $3::uuid, 'shared',
                 $4::uuid, 'purchase', 'FZ-UNCONF-NEW', '2026-03-19', NULL
               )`,
              [biz.workspace.id, biz.sharedScopeId, userId, unclassifiedDocId],
            );
          },
          { pool: appPool },
        );
      };

      const grantC = await getGrant();
      const packUnconfInsertAbort = await app.inject({
        method: "POST",
        url: "/api/v1/business/accountant-pack",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": csrfToken,
          "x-workspace-id": biz.workspace.id,
          "content-type": "application/json",
        },
        payload: { period: "2026-03", exportGrantNonce: grantC },
      });
      expect(packUnconfInsertAbort.statusCode).toBe(409);
      expect((packUnconfInsertAbort.json() as { code?: string }).code).toBe(
        "ACCOUNTANT_PACK_SNAPSHOT_CHANGED",
      );
    } finally {
      await app.close();
    }
  }, 60_000);
});
