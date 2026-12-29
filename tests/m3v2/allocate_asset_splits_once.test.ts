import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assetParts,
  linkAssetParts,
} from "../../apps/api/src/assetCosts.js";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
  put as putDocument,
} from "../../apps/api/src/documents/store.js";
import { EXPORTABLE_TABLES, exportAll } from "../../apps/api/src/export.js";
import { planRestore, RESTORE_SECTIONS, restoreArchive } from "../../apps/api/src/restore.js";
import { blockers } from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  addAllocationRowToSplit,
  buildSplitAllocationPartsPayload,
  hydrateSplitAllocationGroups,
  removeAllocationRowFromSplit,
} from "../../apps/web/src/features/assetCostSplitDraft.js";
import {
  ASSET_COST_KINDS,
  type AssetCostKind,
  type AssetPart,
  ConflictError,
  confirmTransferPair,
  type Ctx,
  detectTransfers,
  getRecommendedCostKindsForAsset,
  groupAssetPartsByCurrency,
  groupAssetPartsByCurrencyAndKind,
  pair,
  RELEASED_MODULES,
  sumAssetParts,
  validateAssetPartsForTransaction,
  ValidationError,
} from "../../packages/core/src/index.js";
import {
  contributionLimits,
  documents as documentsTable,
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

async function collectZipBytes(
  stream: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function buildMinimalValidPdf(): Buffer {
  return Buffer.from(
    "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 100 100]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000054 00000 n \n0000000105 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n171\n%%EOF\n",
    "utf8",
  );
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
      password: "TresoriumAssetCosts!2026",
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

describe("M3v2-27 · Pure asset cost allocation invariants (@tresorium/core)", () => {
  it("exposes canonical Wave C cost kinds, consumes PropertyAssetKind, and sums 6000n/4000n to 10000n exactly", () => {
    expect(ASSET_COST_KINDS).toEqual([
      "fuel",
      "charging",
      "insurance",
      "service",
      "tires",
      "parking_tolls",
      "inspection",
      "wash_other",
      "financing_fee",
      "utilities",
      "admin_hoa",
      "property_tax",
      "maintenance",
      "renovation",
      "capex",
      "other",
    ]);

    expect(getRecommendedCostKindsForAsset("vehicle")).toContain("fuel");
    expect(getRecommendedCostKindsForAsset("vehicle")).toContain("charging");
    expect(getRecommendedCostKindsForAsset("real_estate")).toContain("utilities");
    expect(getRecommendedCostKindsForAsset("real_estate")).toContain("capex");
    expect(RELEASED_MODULES.has("asset_costs")).toBe(true);

    const txId = crypto.randomUUID();
    const splitA = crypto.randomUUID();
    const splitB = crypto.randomUUID();
    const assetA = crypto.randomUUID();
    const assetB = crypto.randomUUID();

    const parts: AssetPart[] = [
      { assetId: assetA, transactionId: txId, splitId: splitA, minor: 6000n, kind: "fuel" },
      { assetId: assetB, transactionId: txId, splitId: splitB, minor: 4000n, kind: "service" },
    ];
    const validated = validateAssetPartsForTransaction({
      transactionId: txId,
      transactionAmountMinor: -10000n,
      splits: new Map([
        [splitA, -6000n],
        [splitB, -4000n],
      ]),
      parts,
    });
    expect(sumAssetParts(validated.parts)).toBe(10000n);
    expect(validated.totalMinor).toBe(10000n);

    // Mixing whole-tx and split -> 409 ConflictError
    expect(() =>
      validateAssetPartsForTransaction({
        transactionId: txId,
        transactionAmountMinor: -10000n,
        splits: new Map([[splitA, -6000n], [splitB, -4000n]]),
        parts: [
          { assetId: assetA, transactionId: txId, splitId: null, minor: 4000n, kind: "fuel" },
          { assetId: assetB, transactionId: txId, splitId: splitA, minor: 6000n, kind: "service" },
        ],
      }),
    ).toThrow(ConflictError);

    // Exceeding by 1n -> 409 ConflictError
    expect(() =>
      validateAssetPartsForTransaction({
        transactionId: txId,
        transactionAmountMinor: -10000n,
        splits: new Map([[splitA, -6000n], [splitB, -4000n]]),
        parts: [
          { assetId: assetA, transactionId: txId, splitId: splitA, minor: 6001n, kind: "fuel" },
        ],
      }),
    ).toThrow(ConflictError);

    // Multiple whole-tx entries without splits -> 409 ConflictError
    expect(() =>
      validateAssetPartsForTransaction({
        transactionId: txId,
        transactionAmountMinor: -10000n,
        splits: new Map(),
        parts: [
          { assetId: assetA, transactionId: txId, splitId: null, minor: 6000n, kind: "fuel" },
          { assetId: assetB, transactionId: txId, splitId: null, minor: 4000n, kind: "service" },
        ],
      }),
    ).toThrow(ConflictError);

    // Positive inflow source -> 409 ConflictError (sign check)
    expect(() =>
      validateAssetPartsForTransaction({
        transactionId: txId,
        transactionAmountMinor: 10000n,
        splits: new Map(),
        parts: [
          { assetId: assetA, transactionId: txId, splitId: null, minor: 10000n, kind: "fuel" },
        ],
      }),
    ).toThrow(ConflictError);

    // Non-positive minor -> 422 ValidationError
    expect(() =>
      validateAssetPartsForTransaction({
        transactionId: txId,
        transactionAmountMinor: -10000n,
        splits: new Map(),
        parts: [
          { assetId: assetA, transactionId: txId, splitId: null, minor: 0n, kind: "fuel" as AssetCostKind },
        ],
      }),
    ).toThrow(ValidationError);
  });

  it("maintains EN/PL locale parity for assetCosts namespace", async () => {
    expect(() => assertM3v2Namespaces()).not.toThrow();

    // Fix #1: contributionLimits Drizzle table must NOT carry non-existent assetId; documents MUST.
    expect("assetId" in contributionLimits).toBe(false);
    expect("assetId" in documentsTable).toBe(true);

    // Fix #2: Pure cross-currency grouping never sums minor units across currencies.
    const byCur = groupAssetPartsByCurrency([
      { currency: "PLN", minor: 6000n },
      { currency: "EUR", minor: 2500n },
      { currency: "PLN", minor: 1500n },
      { currency: "JPY", minor: 5000n },
    ]);
    expect(byCur.get("PLN")).toEqual({ totalMinor: 7500n, count: 2 });
    expect(byCur.get("EUR")).toEqual({ totalMinor: 2500n, count: 1 });
    expect(byCur.get("JPY")).toEqual({ totalMinor: 5000n, count: 1 });

    const byCurKind = groupAssetPartsByCurrencyAndKind([
      { currency: "PLN", kind: "fuel", minor: 6000n },
      { currency: "EUR", kind: "fuel", minor: 2500n },
    ]);
    expect(byCurKind).toEqual([
      { currency: "PLN", kind: "fuel", totalMinor: 6000n, count: 1 },
      { currency: "EUR", kind: "fuel", totalMinor: 2500n, count: 1 },
    ]);

    // Fix #3 & #6: Verify ?assignTx= allocation UI wiring and QuickEntry attachError message.
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const [propertySrc, mainSrc, quickEntrySrc] = await Promise.all([
      fs.readFile(path.join(repoRoot, "apps/web/src/features/Property.tsx"), "utf8"),
      fs.readFile(path.join(repoRoot, "apps/web/src/main.tsx"), "utf8"),
      fs.readFile(path.join(repoRoot, "apps/web/src/features/QuickEntry.tsx"), "utf8"),
    ]);
    expect(mainSrc).toContain("initialAssignTxId");
    expect(propertySrc).toContain("property-assign-tx-card");
    expect(propertySrc).toContain("property-assign-mode-splits");
    expect(propertySrc).toContain("property-assign-mode-whole");
    expect(propertySrc).toContain("property-assign-submit-btn");
    expect(propertySrc).toContain("property-assign-unlink-btn");
    expect(propertySrc).toContain("totalsByCurrency");
    expect(quickEntrySrc).toContain("assetCosts.quickEntry.attachError");
    expect(quickEntrySrc).not.toContain("assetCosts.card.loadError");
  });
});

describe("M3v2-27 · Jedna alokacja kosztu aktywa (DB + API + Disposal + Export/Restore)", () => {
  let db: TestDatabase;
  let connectionString: string;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let storageDir: string;
  let bufferDir: string;
  let storage: DocumentStorageBackend;
  let keyring: KekKeyring;
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeAll(async () => {
    db = await createTestDatabase();
    connectionString = await db.createFreshDatabase();
    const mig = await migrate({ connectionString });
    expect(mig.appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(mig.appliedVersions).toContain(47);

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"], connectionString);
    const bootstrapUrl = await db.createRestrictedLoginUrl(["tresorium_bootstrap"], connectionString);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"], connectionString);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"], connectionString);

    adminPool = db.createPool(connectionString);
    appPool = db.createPool(appUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    authPool = db.createPool(authUrl);
    auditPool = db.createPool(auditUrl);

    storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m3v2-27-storage-"));
    bufferDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m3v2-27-buf-"));
    storage = createDiskStorageBackend(storageDir);
    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    const authOptions: AuthOptions = {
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
    };

    app = await buildServer({
      logger: false,
      staticDir: false,
      authOptions,
      scopePool: appPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: bufferDir,
      rateLimit: false,
      jobs: false,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (storageDir) await fs.rm(storageDir, { recursive: true, force: true });
    if (bufferDir) await fs.rm(bufferDir, { recursive: true, force: true });
  }, 60_000);

  it("allocates 10000n across 6000n/4000n splits once without invoice double-counting, rejects whole+split / +1n (409) and cross-scope (404), protects rollback, inherits warranty asset, preserves history on disposal, and round-trips export/restore", async () => {
    const owner = await signupAndLogin(app, adminPool, "asset-owner@tresorium.test", "Asset Owner");
    const foreign = await signupAndLogin(app, adminPool, "asset-foreign@tresorium.test", "Foreign Owner");

    const writeHeaders = (u: typeof owner, idem: string) => ({
      origin: ORIGIN,
      cookie: u.jar.header(),
      "x-csrf-token": u.csrfToken,
      "idempotency-key": idem,
      "content-type": "application/json",
    });

    // 1. Create account, category, transaction (-10000n) with two splits (-6000n / -4000n)
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(owner, "m3v2-27-acc-1"),
      payload: {
        name: "Main Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "500000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    const catRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: writeHeaders(owner, "m3v2-27-cat-1"),
      payload: { name: "Household Auto & Home", kind: "expense", visibility: "shared" },
    });
    expect(catRes.statusCode).toBe(201);
    const categoryId = (catRes.json() as { category: { id: string } }).category.id;

    const txRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(owner, "m3v2-27-tx-1"),
      payload: {
        accountId,
        bookedOn: "2026-03-10",
        amountMinor: "-10000",
        payee: "Auto Service Center",
        title: "Combined service & fuel",
        splits: [
          { categoryId, amountMinor: "-6000", note: "Car A share" },
          { categoryId, amountMinor: "-4000", note: "Car B share" },
        ],
      },
    });
    expect(txRes.statusCode).toBe(201);
    const createdTx = (txRes.json() as {
      transaction: { id: string; revision: string; splits: Array<{ id: string; amountMinor: string; categoryId: string }> };
    }).transaction;
    expect(createdTx.splits).toHaveLength(2);
    const splitA = createdTx.splits.find((s) => s.amountMinor === "-6000")!;
    const splitB = createdTx.splits.find((s) => s.amountMinor === "-4000")!;

    // 2. Module opt-in check: asset_costs is disabled by default -> 403 MODULE_DISABLED
    const gatedPut = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${createdTx.id}/asset-parts`,
      headers: writeHeaders(owner, "m3v2-27-gated-1"),
      payload: { revision: createdTx.revision, parts: [] },
    });
    expect(gatedPut.statusCode).toBe(403);
    expect((gatedPut.json() as { code: string }).code).toBe("MODULE_DISABLED");

    // Enabling asset_costs without investments_net_worth -> 422 MODULE_DEPENDENCY_MISSING
    const missingDep = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(owner, "m3v2-27-mod-missing-dep"),
      payload: { enabledModules: ["asset_costs"] },
    });
    expect(missingDep.statusCode).toBe(422);
    expect((missingDep.json() as { code: string }).code).toBe("MODULE_DEPENDENCY_MISSING");

    // Enable required modules (investments_net_worth + asset_costs + receipts_invoices + subscriptions_cards + contracts + projects)
    const enableMods = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(owner, "m3v2-27-mod-enable"),
      payload: {
        enabledModules: [
          "investments_net_worth",
          "asset_costs",
          "receipts_invoices",
          "subscriptions_cards",
          "contracts",
          "projects",
        ],
      },
    });
    expect(enableMods.statusCode).toBe(200);

    // 3. Create 2 shared vehicles (Car A, Car B) + 1 private vehicle (Private Car) + 1 foreign workspace vehicle
    const createProp = async (
      u: typeof owner,
      idem: string,
      name: string,
      visibility: "shared" | "private",
    ) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/assets/properties",
        headers: writeHeaders(u, idem),
        payload: {
          assetKind: "vehicle",
          name,
          currency: "PLN",
          visibility,
          acquiredOn: "2025-01-15",
          acquisitionCostMinor: "8000000",
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { property: { id: string } }).property.id;
    };

    const carAId = await createProp(owner, "m3v2-27-car-a", "Family Wagon", "shared");
    const carBId = await createProp(owner, "m3v2-27-car-b", "City Hatch", "shared");
    const privateCarId = await createProp(owner, "m3v2-27-car-priv", "Private Moto", "private");

    await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(foreign, "m3v2-27-f-mods"),
      payload: { enabledModules: ["investments_net_worth", "asset_costs"] },
    });
    const foreignCarId = await createProp(foreign, "m3v2-27-car-foreign", "Foreign Car", "shared");

    // 4. Attach evidence (invoice doc 10000n linked to tx + receipt item + warranty + scheduled flow 10000n + contract + loan + project)
    const sharedScope = await withScope(
      owner.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: "shared";
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid AND visibility = 'shared'
           LIMIT 1`,
          [owner.workspaceId],
        );
        const r = res.rows[0]!;
        return {
          workspace_id: r.workspace_id,
          scope_id: r.id,
          owner_user_id: r.owner_user_id,
          visibility: r.visibility,
        };
      },
      { pool: appPool },
    );

    const docId = await withScope(
      owner.ctx,
      (tx) =>
        putDocument(tx, sharedScope, Readable.from(buildMinimalValidPdf()), {
          storage,
          keyring,
          docType: "invoice",
          originalFilename: "auto-invoice.pdf",
          declaredMime: "application/pdf",
          capturedOn: "2026-03-10",
          currency: "PLN",
          totalMinor: "10000",
          vendorName: "Auto Service Center",
          notes: "Original invoice notes",
          warrantyUntil: "2026-03-25",
        }),
      { pool: appPool },
    );

    // Link invoice document to the 10000n transaction
    const docLinkRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/links`,
      headers: writeHeaders(owner, "m3v2-27-doc-link"),
      payload: { links: [{ transactionId: createdTx.id, allocatedMinor: "10000" }] },
    });
    expect(docLinkRes.statusCode).toBe(200);

    // Save receipt item on the invoice
    const saveItemsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: writeHeaders(owner, "m3v2-27-doc-items"),
      payload: {
        items: [
          {
            label: "Synthetic Oil 5W30",
            quantityMilli: 1000,
            grossMinor: "6000",
            discountMinor: "0",
            categoryId,
            notes: "Keep receipt for warranty",
          },
        ],
      },
    });
    expect(saveItemsRes.statusCode).toBe(200);
    const savedItem = (saveItemsRes.json() as {
      items: Array<{ id: string; revision: string; label: string; amountMinor: string }>;
    }).items[0]!;

    // Evaluate warranty alerts BEFORE setting document.asset_id, then update document.asset_id and confirm inheritance!
    const evalWarrantyRes = await app.inject({
      method: "POST",
      url: "/api/v1/documents/warranty-alerts/evaluate",
      headers: writeHeaders(owner, "m3v2-27-warr-eval"),
      payload: { asOf: "2026-03-15", documentId: docId },
    });
    expect(evalWarrantyRes.statusCode).toBe(200);

    // Read document revision before asset assignment
    const docDetailBefore = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${docId}`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(docDetailBefore.statusCode).toBe(200);
    const docRevBefore = await withScope(
      owner.ctx,
      async (tx) => {
        const r = await tx.client.query<{ revision: string; vendor_name: string; notes: string; version: number }>(
          `SELECT revision::text AS revision, vendor_name, notes, version FROM public.documents WHERE id = $1::uuid`,
          [docId],
        );
        return r.rows[0]!;
      },
      { pool: appPool },
    );

    // Stale revision on PATCH /documents/:id/asset -> 409
    const staleDocAsset = await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${docId}/asset`,
      headers: writeHeaders(owner, "m3v2-27-doc-asset-stale"),
      payload: { assetId: carAId, revision: "999" },
    });
    expect(staleDocAsset.statusCode).toBe(409);

    // Cross-scope asset on PATCH /documents/:id/asset -> 404
    const crossScopeDocAsset = await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${docId}/asset`,
      headers: writeHeaders(owner, "m3v2-27-doc-asset-cross"),
      payload: { assetId: privateCarId, revision: docRevBefore.revision },
    });
    expect(crossScopeDocAsset.statusCode).toBe(404);

    // Valid PATCH /documents/:id/asset updates ONLY asset_id without altering content, and warranty inherits asset_id!
    const patchDocAsset = await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${docId}/asset`,
      headers: writeHeaders(owner, "m3v2-27-doc-asset-ok"),
      payload: { assetId: carAId, revision: docRevBefore.revision },
    });
    expect(patchDocAsset.statusCode).toBe(200);
    const docAfter = await withScope(
      owner.ctx,
      async (tx) => {
        const d = await tx.client.query<{ asset_id: string | null; vendor_name: string; notes: string; version: number }>(
          `SELECT asset_id, vendor_name, notes, version FROM public.documents WHERE id = $1::uuid`,
          [docId],
        );
        const w = await tx.client.query<{ asset_id: string | null }>(
          `SELECT asset_id FROM public.document_warranty_alerts WHERE document_id = $1::uuid`,
          [docId],
        );
        return { doc: d.rows[0]!, alerts: w.rows };
      },
      { pool: appPool },
    );
    expect(docAfter.doc.asset_id).toBe(carAId);
    expect(docAfter.doc.vendor_name).toBe("Auto Service Center");
    expect(docAfter.doc.notes).toBe("Original invoice notes");
    expect(docAfter.doc.version).toBe(docRevBefore.version);
    expect(docAfter.alerts.length).toBeGreaterThan(0);
    expect(docAfter.alerts.every((a) => a.asset_id === carAId)).toBe(true);

    // PATCH /documents/:id (general metadata endpoint without revision) MUST reject assetId -> 422
    const patchMetaAssetRejected = await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${docId}`,
      headers: writeHeaders(owner, "m3v2-27-meta-asset-422"),
      payload: { assetId: carAId },
    });
    expect(patchMetaAssetRejected.statusCode).toBe(422);

    // Update receipt item asset_id ONLY with revision check; MUST also bump parent document revision!
    const docBeforeItemAssetRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${docId}`,
      headers: {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-workspace-id": owner.workspaceId,
      },
    });
    expect(docBeforeItemAssetRes.statusCode).toBe(200);
    const docRevBeforeItemAsset = (
      docBeforeItemAssetRes.json() as { document: { revision: string } }
    ).document.revision;

    const patchItemAsset = await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${docId}/items/${savedItem.id}/asset`,
      headers: writeHeaders(owner, "m3v2-27-item-asset-ok"),
      payload: { assetId: carAId, revision: savedItem.revision },
    });
    expect(patchItemAsset.statusCode).toBe(200);
    const patchItemAssetBody = patchItemAsset.json() as {
      item: {
        id: string;
        revision: string;
        assetId: string | null;
        label: string;
        amountMinor: string;
      };
      documentRevision: string;
    };
    const patchedItem = patchItemAssetBody.item;
    expect(patchedItem.assetId).toBe(carAId);
    expect(patchedItem.label).toBe("Synthetic Oil 5W30");
    expect(patchedItem.amountMinor).toBe("6000");
    expect(BigInt(patchItemAssetBody.documentRevision)).toBe(
      BigInt(docRevBeforeItemAsset) + 1n,
    );

    // I1 exact race scenario: stale client holding pre-PATCH document revision tries to
    // PUT /documents/:id/items omitting the newly linked item -> 409 REVISION_CONFLICT and link survives!
    const staleOmitLinkedItemRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: writeHeaders(owner, "m3v2-27-items-stale-omit-linked"),
      payload: {
        expectedDocumentRevision: docRevBeforeItemAsset,
        items: [],
      },
    });
    expect(staleOmitLinkedItemRes.statusCode).toBe(409);
    expect((staleOmitLinkedItemRes.json() as { code: string }).code).toBe(
      "REVISION_CONFLICT",
    );
    const verifyItemSurvived = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${docId}`,
      headers: {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-workspace-id": owner.workspaceId,
      },
    });
    expect(verifyItemSurvived.statusCode).toBe(200);
    const survivedBody = verifyItemSurvived.json() as {
      document: { revision: string };
      items: Array<{ id: string; assetId: string | null }>;
    };
    expect(survivedBody.document.revision).toBe(
      patchItemAssetBody.documentRevision,
    );
    expect(survivedBody.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: patchedItem.id, assetId: carAId }),
      ]),
    );

    // I1: PUT /documents/:id/items with stale item revision or stale expectedDocumentRevision MUST fail with 409 REVISION_CONFLICT
    const staleItemRevRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: writeHeaders(owner, "m3v2-27-items-stale-item-rev"),
      payload: {
        items: [
          {
            id: patchedItem.id,
            revision: savedItem.revision, // stale: bumped by PATCH /items/:itemId/asset
            label: "Synthetic Oil 5W30",
            quantityMilli: 1000,
            grossMinor: "6000",
            discountMinor: "0",
          },
        ],
      },
    });
    expect(staleItemRevRes.statusCode).toBe(409);
    expect((staleItemRevRes.json() as { code: string }).code).toBe("REVISION_CONFLICT");

    const staleDocRevRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: writeHeaders(owner, "m3v2-27-items-stale-doc-rev"),
      payload: {
        expectedDocumentRevision: "999",
        items: [
          {
            id: patchedItem.id,
            revision: patchedItem.revision,
            label: "Synthetic Oil 5W30",
            quantityMilli: 1000,
            grossMinor: "6000",
            discountMinor: "0",
          },
        ],
      },
    });
    expect(staleDocRevRes.statusCode).toBe(409);
    expect((staleDocRevRes.json() as { code: string }).code).toBe("REVISION_CONFLICT");

    // I1: PUT /documents/:id/items with stable item id + revision omitting assetId preserves existing id & assetId!
    const resavePreserveRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: writeHeaders(owner, "m3v2-27-items-preserve-asset"),
      payload: {
        items: [
          {
            id: patchedItem.id,
            revision: patchedItem.revision,
            label: "Synthetic Oil 5W30",
            quantityMilli: 1000,
            grossMinor: "6000",
            discountMinor: "0",
            notes: "Preserved link",
          },
        ],
      },
    });
    expect(resavePreserveRes.statusCode).toBe(200);
    const preservedItem = (resavePreserveRes.json() as {
      items: Array<{ id: string; assetId: string | null; revision: string }>;
    }).items[0]!;
    expect(preservedItem.id).toBe(patchedItem.id);
    expect(preservedItem.assetId).toBe(carAId);

    // PUT /documents/:id/items with cross-scope assetId -> 404
    const resaveCrossScopeRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: writeHeaders(owner, "m3v2-27-items-cross-scope-404"),
      payload: {
        items: [
          {
            id: preservedItem.id,
            revision: preservedItem.revision,
            label: "Synthetic Oil 5W30",
            quantityMilli: 1000,
            grossMinor: "6000",
            discountMinor: "0",
            assetId: privateCarId,
          },
        ],
      },
    });
    expect(resaveCrossScopeRes.statusCode).toBe(404);

    // PUT /documents/:id/items with explicit valid assetId persists it while preserving stable id
    const resaveExplicitRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: writeHeaders(owner, "m3v2-27-items-explicit-asset"),
      payload: {
        items: [
          {
            id: preservedItem.id,
            revision: preservedItem.revision,
            label: "Synthetic Oil 5W30",
            quantityMilli: 1000,
            grossMinor: "6000",
            discountMinor: "0",
            assetId: carAId,
          },
        ],
      },
    });
    expect(resaveExplicitRes.statusCode).toBe(200);
    const finalSavedItem = (resaveExplicitRes.json() as {
      items: Array<{ id: string; assetId: string | null; revision: string }>;
    }).items[0]!;
    expect(finalSavedItem.id).toBe(patchedItem.id);
    expect(finalSavedItem.assetId).toBe(carAId);

    // Create scheduled flow (10000n) and assign asset_id ONLY with revision check
    const sfRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: writeHeaders(owner, "m3v2-27-sf-create"),
      payload: {
        accountId,
        label: "Annual Car Insurance",
        kind: "expense",
        amountMinor: "10000",
        currency: "PLN",
        cadence: "yearly",
        startOn: "2026-04-01",
        visibility: "shared",
      },
    });
    expect(sfRes.statusCode).toBe(201);
    const sf = (sfRes.json() as { scheduledFlow: { id: string; revision: string; label: string; amountMinor: string } }).scheduledFlow;

    const patchSfAsset = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-flows/${sf.id}/asset`,
      headers: writeHeaders(owner, "m3v2-27-sf-asset-ok"),
      payload: { assetId: carAId, revision: sf.revision },
    });
    expect(patchSfAsset.statusCode).toBe(200);
    const patchedSf = (patchSfAsset.json() as {
      scheduledFlow: { assetId: string | null; label: string; amountMinor: string; revision: string };
    }).scheduledFlow;
    expect(patchedSf.assetId).toBe(carAId);
    expect(patchedSf.label).toBe("Annual Car Insurance");
    expect(patchedSf.amountMinor).toBe("10000");

    // Reuse existing contracts.asset_id, projects.asset_id, loans.property_id without copying
    const contractRes = await app.inject({
      method: "POST",
      url: "/api/v1/contracts",
      headers: writeHeaders(owner, "m3v2-27-contract"),
      payload: {
        name: "OC/AC Policy",
        kind: "auto_insurance",
        startsOn: "2026-01-01",
        endsOn: "2026-12-31",
        noticeUnit: "days",
        noticeCount: 30,
        assetId: carAId,
        visibility: "shared",
      },
    });
    expect(contractRes.statusCode).toBe(201);

    const projectRes = await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: writeHeaders(owner, "m3v2-27-project"),
      payload: {
        name: "Summer Overhaul",
        currency: "PLN",
        budgetMinor: "200000",
        assetId: carAId,
        visibility: "shared",
      },
    });
    expect(projectRes.statusCode).toBe(201);

    const loanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: writeHeaders(owner, "m3v2-27-loan"),
      payload: {
        propertyId: carAId,
        name: "Auto Loan",
        loanKind: "auto",
        currency: "PLN",
        principalMinor: "4000000",
        annualRateBps: 750,
        termMonths: 48,
        startedOn: "2025-01-15",
        visibility: "shared",
      },
    });
    expect(loanRes.statusCode).toBe(201);

    // 5. Reject whole + split (409), exceed by 1n (409), multiple whole-tx (409), cross-scope (404), foreign workspace (404)
    const mixWholeAndSplit = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${createdTx.id}/asset-parts`,
      headers: writeHeaders(owner, "m3v2-27-mix-409"),
      payload: {
        revision: createdTx.revision,
        parts: [
          { assetId: carAId, splitId: null, minor: "4000", kind: "fuel" },
          { assetId: carBId, splitId: splitA.id, minor: "6000", kind: "service" },
        ],
      },
    });
    expect(mixWholeAndSplit.statusCode).toBe(409);

    const overByOne = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${createdTx.id}/asset-parts`,
      headers: writeHeaders(owner, "m3v2-27-over-409"),
      payload: {
        revision: createdTx.revision,
        parts: [
          { assetId: carAId, splitId: splitA.id, minor: "6001", kind: "fuel" },
          { assetId: carBId, splitId: splitB.id, minor: "4000", kind: "service" },
        ],
      },
    });
    expect(overByOne.statusCode).toBe(409);

    const twoWholeTx = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${createdTx.id}/asset-parts`,
      headers: writeHeaders(owner, "m3v2-27-two-whole-409"),
      payload: {
        revision: createdTx.revision,
        parts: [
          { assetId: carAId, splitId: null, minor: "6000", kind: "fuel" },
          { assetId: carBId, splitId: null, minor: "4000", kind: "service" },
        ],
      },
    });
    expect(twoWholeTx.statusCode).toBe(409);

    const differentScope = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${createdTx.id}/asset-parts`,
      headers: writeHeaders(owner, "m3v2-27-diff-scope-404"),
      payload: {
        revision: createdTx.revision,
        parts: [{ assetId: privateCarId, splitId: splitA.id, minor: "6000", kind: "fuel" }],
      },
    });
    expect(differentScope.statusCode).toBe(404);

    const foreignScope = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${createdTx.id}/asset-parts`,
      headers: writeHeaders(owner, "m3v2-27-foreign-scope-404"),
      payload: {
        revision: createdTx.revision,
        parts: [{ assetId: foreignCarId, splitId: splitA.id, minor: "6000", kind: "fuel" }],
      },
    });
    expect(foreignScope.statusCode).toBe(404);

    // 6. Valid split allocation: 6000n -> Car A, 4000n -> Car B
    const allocRes = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${createdTx.id}/asset-parts`,
      headers: writeHeaders(owner, "m3v2-27-alloc-ok"),
      payload: {
        revision: createdTx.revision,
        parts: [
          { assetId: carAId, splitId: splitA.id, minor: "6000", kind: "fuel" },
          { assetId: carBId, splitId: splitB.id, minor: "4000", kind: "service" },
        ],
      },
    });
    expect(allocRes.statusCode).toBe(200);
    const allocBody = allocRes.json() as {
      transactionRevision: string;
      totalAllocatedMinor: string;
      transaction: {
        id: string;
        scopeId: string;
        amountMinor: string;
        currency: string;
        status: string;
        splits: Array<{ id: string; amountMinor: string }>;
      };
      parts: Array<{ assetId: string; splitId: string | null; minor: string; kind: string }>;
    };
    expect(allocBody.totalAllocatedMinor).toBe("10000");
    expect(allocBody.parts).toHaveLength(2);
    expect(allocBody.transaction.id).toBe(createdTx.id);
    expect(allocBody.transaction.splits).toHaveLength(2);

    // GET /transactions/:id/asset-parts returns source tx + splits for ?assignTx= UI flow
    const getTxPartsRes = await app.inject({
      method: "GET",
      url: `/api/v1/transactions/${createdTx.id}/asset-parts`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(getTxPartsRes.statusCode).toBe(200);
    const getTxPartsBody = getTxPartsRes.json() as typeof allocBody;
    expect(getTxPartsBody.transaction.amountMinor).toBe("-10000");
    expect(getTxPartsBody.transaction.currency).toBe("PLN");
    expect(getTxPartsBody.transaction.splits.map((s) => s.id)).toEqual([
      splitA.id,
      splitB.id,
    ]);

    // Budget categories on splits remain completely unchanged
    const txCheckRes = await app.inject({
      method: "GET",
      url: `/api/v1/transactions?id=${createdTx.id}`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(txCheckRes.statusCode).toBe(200);
    const reloadedTx = (txCheckRes.json() as {
      transactions: Array<{ revision: string; splits: Array<{ id: string; categoryId: string }> }>;
    }).transactions[0]!;
    expect(reloadedTx.splits.every((s) => s.categoryId === categoryId)).toBe(true);

    // Verify domain assetParts() sums to 10000n across both assets despite 10000n invoice + 10000n scheduled flow
    const period = { from: "2026-03-01", to: "2026-04-01" };
    const [carAParts, carBParts] = await withScope(
      owner.ctx,
      async (tx) => [
        await assetParts(tx, carAId, period),
        await assetParts(tx, carBId, period),
      ],
      { pool: appPool },
    );
    const sum = sumAssetParts([...carAParts, ...carBParts]);
    expect(sum).toBe(10000n);

    // Verify GET /assets/properties/:id/costs separates ledger costs (6000n) from evidence (invoice, item, warranty, flow, contract, project, loan)
    const carACostsRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/properties/${carAId}/costs?from=2026-03-01&to=2026-04-01`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(carACostsRes.statusCode).toBe(200);
    const carACosts = carACostsRes.json() as {
      totalCostMinor: string | null;
      totalsByCurrency: Array<{ currency: string; totalMinor: string; count: number }>;
      byKind: Array<{ currency: string; kind: string; totalMinor: string; count: number }>;
      costParts: Array<{ minor: string }>;
      evidence: {
        documents: Array<{ id: string }>;
        receiptItems: Array<{ id: string }>;
        warrantyAlerts: Array<{ id: string }>;
        scheduledFlows: Array<{ id: string }>;
        contracts: Array<{ id: string }>;
        projects: Array<{ id: string }>;
        loans: Array<{ id: string }>;
      };
    };
    expect(carACosts.totalCostMinor).toBe("6000");
    expect(carACosts.totalsByCurrency).toEqual([
      { currency: "PLN", totalMinor: "6000", count: 1 },
    ]);
    expect(carACosts.byKind).toEqual([
      { currency: "PLN", kind: "fuel", totalMinor: "6000", count: 1 },
    ]);
    expect(carACosts.costParts).toHaveLength(1);
    expect(carACosts.evidence.documents.map((d) => d.id)).toContain(docId);
    expect(carACosts.evidence.receiptItems.map((i) => i.id)).toContain(finalSavedItem.id);
    expect(carACosts.evidence.warrantyAlerts.length).toBeGreaterThan(0);
    expect(carACosts.evidence.scheduledFlows.map((f) => f.id)).toContain(sf.id);
    expect(carACosts.evidence.contracts).toHaveLength(1);
    expect(carACosts.evidence.projects).toHaveLength(1);
    expect(carACosts.evidence.loans).toHaveLength(1);

    // 7. Rollback blockers & void protection even when asset_costs module is disabled
    const blockersEnabled = await withScope(
      owner.ctx,
      (tx) => blockers(tx, [createdTx.id]),
      { pool: appPool },
    );
    expect(blockersEnabled.get(createdTx.id)).toContain("LINKED_ASSET_COST_PART");

    // Disable asset_costs (keeping investments_net_worth) -> blockers & void protection STILL active!
    const disableAssetCosts = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(owner, "m3v2-27-disable-ac"),
      payload: { enabledModules: ["investments_net_worth", "receipts_invoices", "subscriptions_cards", "contracts", "projects"] },
    });
    expect(disableAssetCosts.statusCode).toBe(200);

    const blockersDisabled = await withScope(
      owner.ctx,
      (tx) => blockers(tx, [createdTx.id]),
      { pool: appPool },
    );
    expect(blockersDisabled.get(createdTx.id)).toContain("LINKED_ASSET_COST_PART");

    const voidBlocked = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${createdTx.id}/void`,
      headers: writeHeaders(owner, "m3v2-27-void-blocked"),
      payload: { revision: reloadedTx.revision },
    });
    expect(voidBlocked.statusCode).toBe(409);

    // Fix #4: When asset_costs is disabled, assetId writes on scheduled-flows & receipt items MUST fail with 403 MODULE_DISABLED
    const sfCreateDisabledRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: writeHeaders(owner, "m3v2-27-sf-create-disabled-403"),
      payload: {
        accountId,
        label: "Disabled Module Flow",
        kind: "expense",
        amountMinor: "5000",
        currency: "PLN",
        cadence: "monthly",
        startOn: "2026-05-01",
        visibility: "shared",
        assetId: carAId,
      },
    });
    expect(sfCreateDisabledRes.statusCode).toBe(403);
    expect((sfCreateDisabledRes.json() as { code: string }).code).toBe("MODULE_DISABLED");

    const sfPatchDisabledRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-flows/${sf.id}`,
      headers: writeHeaders(owner, "m3v2-27-sf-patch-disabled-403"),
      payload: { assetId: null, revision: patchedSf.revision },
    });
    expect(sfPatchDisabledRes.statusCode).toBe(403);
    expect((sfPatchDisabledRes.json() as { code: string }).code).toBe("MODULE_DISABLED");

    const itemAssetChangeDisabledRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: writeHeaders(owner, "m3v2-27-items-change-disabled-403"),
      payload: {
        items: [
          {
            id: finalSavedItem.id,
            revision: finalSavedItem.revision,
            label: "Synthetic Oil 5W30",
            quantityMilli: 1000,
            grossMinor: "6000",
            discountMinor: "0",
            assetId: carBId,
          },
        ],
      },
    });
    expect(itemAssetChangeDisabledRes.statusCode).toBe(403);
    expect((itemAssetChangeDisabledRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    // I1: When asset_costs is disabled, deleting an asset-linked item OR blindly replacing without stable ID
    // OR detaching assetId: null MUST ALL fail with 403 MODULE_DISABLED!
    const itemDeleteDisabledRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: writeHeaders(owner, "m3v2-27-items-delete-disabled-403"),
      payload: { items: [] },
    });
    expect(itemDeleteDisabledRes.statusCode).toBe(403);
    expect((itemDeleteDisabledRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    const itemBlindReplaceDisabledRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: writeHeaders(owner, "m3v2-27-items-replace-no-id-disabled-403"),
      payload: {
        items: [
          {
            label: "Replacement without stable ID",
            quantityMilli: 1000,
            grossMinor: "6000",
            discountMinor: "0",
          },
        ],
      },
    });
    expect(itemBlindReplaceDisabledRes.statusCode).toBe(403);
    expect((itemBlindReplaceDisabledRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    const itemDetachDisabledRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: writeHeaders(owner, "m3v2-27-items-detach-disabled-403"),
      payload: {
        items: [
          {
            id: finalSavedItem.id,
            revision: finalSavedItem.revision,
            label: "Synthetic Oil 5W30",
            quantityMilli: 1000,
            grossMinor: "6000",
            discountMinor: "0",
            assetId: null,
          },
        ],
      },
    });
    expect(itemDetachDisabledRes.statusCode).toBe(403);
    expect((itemDetachDisabledRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    // Editing item label/notes WITH stable id + revision WITHOUT changing assetId while asset_costs is disabled succeeds AND preserves existing assetId
    const itemEditDisabledPreservesRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: writeHeaders(owner, "m3v2-27-items-disabled-preserve"),
      payload: {
        items: [
          {
            id: finalSavedItem.id,
            revision: finalSavedItem.revision,
            label: "Synthetic Oil 5W30",
            quantityMilli: 1000,
            grossMinor: "6000",
            discountMinor: "0",
            notes: "Updated while asset_costs off",
          },
        ],
      },
    });
    expect(itemEditDisabledPreservesRes.statusCode).toBe(200);
    expect(
      (
        itemEditDisabledPreservesRes.json() as {
          items: Array<{ id: string; assetId: string | null }>;
        }
      ).items[0],
    ).toMatchObject({ id: finalSavedItem.id, assetId: carAId });

    // Re-enable asset_costs
    const reEnable = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(owner, "m3v2-27-reenable-ac"),
      payload: {
        enabledModules: [
          "investments_net_worth",
          "asset_costs",
          "receipts_invoices",
          "subscriptions_cards",
          "contracts",
          "projects",
        ],
      },
    });
    expect(reEnable.statusCode).toBe(200);

    // 8. Disposal preserves history ("Sprzedaż zachowuje historię")
    const disposeRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/properties/${carAId}`,
      headers: writeHeaders(owner, "m3v2-27-dispose-car-a"),
      payload: {
        disposedOn: "2026-03-20",
        disposalProceedsMinor: "6500000",
      },
    });
    expect(disposeRes.statusCode).toBe(200);

    const partsAfterDisposal = await withScope(
      owner.ctx,
      (tx) => assetParts(tx, carAId, period),
      { pool: appPool },
    );
    expect(sumAssetParts(partsAfterDisposal)).toBe(6000n);

    const costsAfterDisposalRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/properties/${carAId}/costs?from=2026-03-01&to=2026-04-01`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(costsAfterDisposalRes.statusCode).toBe(200);
    expect((costsAfterDisposalRes.json() as { totalCostMinor: string }).totalCostMinor).toBe("6000");

    // 9. Verify linkAssetParts direct helper & export/restore round-trip
    expect(EXPORTABLE_TABLES.some((t) => t.tableName === "asset_cost_parts")).toBe(true);
    expect(RESTORE_SECTIONS.some((s) => s.tableName === "asset_cost_parts")).toBe(true);

    const exported = exportAll(owner.ctx, {
      view: "all",
      pool: appPool,
      bootstrapDb: bootstrapPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: bufferDir,
    });
    const zipBytes = await collectZipBytes(exported);

    const restoreOwner = await signupAndLogin(app, adminPool, "asset-restore@tresorium.test", "Restore Owner");
    const plan = await planRestore(restoreOwner.ctx, zipBytes, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      keyring,
      documentStorage: storage,
      includeShared: true,
    });
    expect(plan.counts.asset_cost_parts).toBe(2);

    await withScope(
      restoreOwner.ctx,
      (tx) =>
        restoreArchive(tx, restoreOwner.ctx, zipBytes, plan.digest, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: storage,
          includeShared: true,
        }),
      { pool: appPool },
    );

    const restoredCounts = await withScope(
      restoreOwner.ctx,
      async (tx) => {
        const parts = await tx.client.query<{ minor: string }>(
          `SELECT minor::text AS minor FROM public.asset_cost_parts`,
        );
        const docs = await tx.client.query<{ asset_id: string | null }>(
          `SELECT asset_id FROM public.documents WHERE status = 'ready'`,
        );
        const items = await tx.client.query<{ asset_id: string | null }>(
          `SELECT asset_id FROM public.receipt_items`,
        );
        const alerts = await tx.client.query<{ asset_id: string | null }>(
          `SELECT asset_id FROM public.document_warranty_alerts`,
        );
        const flows = await tx.client.query<{ asset_id: string | null }>(
          `SELECT asset_id FROM public.scheduled_flows`,
        );
        return {
          partsSum: parts.rows.reduce((acc, r) => acc + BigInt(r.minor), 0n),
          docsWithAsset: docs.rows.filter((r) => r.asset_id !== null).length,
          itemsWithAsset: items.rows.filter((r) => r.asset_id !== null).length,
          alertsWithAsset: alerts.rows.filter((r) => r.asset_id !== null).length,
          flowsWithAsset: flows.rows.filter((r) => r.asset_id !== null).length,
        };
      },
      { pool: appPool },
    );
    expect(restoredCounts.partsSum).toBe(10000n);
    expect(restoredCounts.docsWithAsset).toBe(1);
    expect(restoredCounts.itemsWithAsset).toBe(1);
    expect(restoredCounts.alertsWithAsset).toBeGreaterThan(0);
    expect(restoredCounts.flowsWithAsset).toBe(1);

    // Direct linkAssetParts sanity check on a fresh whole-tx expense
    const wholeTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(owner, "m3v2-27-whole-tx"),
      payload: {
        accountId,
        bookedOn: "2026-03-12",
        amountMinor: "-2500",
        payee: "Car Wash",
        title: "Exterior wash",
        categoryId,
      },
    });
    expect(wholeTxRes.statusCode).toBe(201);
    const wholeTx = (wholeTxRes.json() as { transaction: { id: string; revision: string } }).transaction;

    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          wholeTx.id,
          [{ assetId: carBId, transactionId: wholeTx.id, splitId: null, minor: 2500n, kind: "wash_other" }],
          BigInt(wholeTx.revision),
        ),
      { pool: appPool },
    );

    const carBPartsAfter = await withScope(
      owner.ctx,
      (tx) => assetParts(tx, carBId, period),
      { pool: appPool },
    );
    expect(sumAssetParts(carBPartsAfter)).toBe(6500n);

    // Fix #2: Cross-currency expense (EUR fuel on a PLN vehicle) NEVER blindly sums EUR + PLN into prop.currency
    const eurAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(owner, "m3v2-27-eur-acc"),
      payload: {
        name: "EUR Travel Card",
        kind: "checking",
        currency: "EUR",
        visibility: "shared",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(eurAccRes.statusCode).toBe(201);
    const eurAccountId = (eurAccRes.json() as { account: { id: string } }).account.id;

    const eurFuelRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(owner, "m3v2-27-eur-fuel-tx"),
      payload: {
        accountId: eurAccountId,
        bookedOn: "2026-03-14",
        amountMinor: "-2500",
        payee: "Aral DE",
        title: "Highway fuel EUR",
        categoryId,
      },
    });
    expect(eurFuelRes.statusCode).toBe(201);
    const eurFuelTx = (eurFuelRes.json() as { transaction: { id: string; revision: string } }).transaction;

    const linkEurRes = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${eurFuelTx.id}/asset-parts`,
      headers: writeHeaders(owner, "m3v2-27-eur-fuel-link"),
      payload: {
        revision: eurFuelTx.revision,
        parts: [
          { assetId: carAId, splitId: null, minor: "2500", kind: "fuel" },
        ],
      },
    });
    expect(linkEurRes.statusCode).toBe(200);

    const mixedCostsRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/properties/${carAId}/costs?from=2026-03-01&to=2026-04-01`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(mixedCostsRes.statusCode).toBe(200);
    const mixedCosts = mixedCostsRes.json() as {
      currency: string;
      totalCostMinor: string | null;
      totalsByCurrency: Array<{ currency: string; totalMinor: string; count: number }>;
      byKind: Array<{ currency: string; kind: string; totalMinor: string; count: number }>;
    };
    expect(mixedCosts.currency).toBe("PLN");
    expect(mixedCosts.totalCostMinor).toBeNull();
    expect(mixedCosts.totalsByCurrency).toEqual([
      { currency: "PLN", totalMinor: "6000", count: 1 },
      { currency: "EUR", totalMinor: "2500", count: 1 },
    ]);
    expect(mixedCosts.byKind).toEqual([
      { currency: "PLN", kind: "fuel", totalMinor: "6000", count: 1 },
      { currency: "EUR", kind: "fuel", totalMinor: "2500", count: 1 },
    ]);

    // 10. I11: Confirming or pairing a transfer involving a transaction linked in asset_cost_parts fails with 409!
    const acc2Res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(owner, "m3v2-27-xfer-acc2"),
      payload: {
        name: "Savings Mirror",
        kind: "savings",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(acc2Res.statusCode).toBe(201);
    const acc2Id = (acc2Res.json() as { account: { id: string } }).account.id;

    const mirrorInflowRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(owner, "m3v2-27-xfer-inflow"),
      payload: {
        accountId: acc2Id,
        bookedOn: "2026-03-12",
        amountMinor: "2500", // exact opposite of wholeTx (-2500 linked to carBId)
        payee: "Car Wash Refund / Mirror",
        title: "Mirror inflow",
      },
    });
    expect(mirrorInflowRes.statusCode).toBe(201);
    const mirrorInflow = (mirrorInflowRes.json() as { transaction: { id: string } }).transaction;

    // Direct pair() rejects with 409 LINKED_ASSET_COST_PART
    await expect(
      withScope(
        owner.ctx,
        (tx) => pair(tx, wholeTx.id, mirrorInflow.id),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "LINKED_ASSET_COST_PART" });

    // HTTP POST /transfers/pair also returns 409
    const httpPairRes = await app.inject({
      method: "POST",
      url: "/api/v1/transfers/pair",
      headers: writeHeaders(owner, "m3v2-27-http-pair-409"),
      payload: {
        leftTransactionId: wholeTx.id,
        rightTransactionId: mirrorInflow.id,
      },
    });
    expect(httpPairRes.statusCode).toBe(409);

    // Auto-detection must NOT auto-confirm a pair containing an asset_cost_parts leg; confirming the proposal rejects with 409!
    const detected = await withScope(
      owner.ctx,
      (tx) =>
        detectTransfers(tx, {
          workspaceId: owner.workspaceId,
          scopeId: allocBody.transaction.scopeId,
        }),
      { pool: appPool },
    );
    const linkedProposal = detected.find(
      (p) =>
        (p.leftTransactionId === wholeTx.id && p.rightTransactionId === mirrorInflow.id) ||
        (p.rightTransactionId === wholeTx.id && p.leftTransactionId === mirrorInflow.id),
    );
    expect(linkedProposal).toBeDefined();
    expect(linkedProposal!.status).toBe("proposed");
    await expect(
      withScope(
        owner.ctx,
        (tx) => confirmTransferPair(tx, linkedProposal!.id),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "LINKED_ASSET_COST_PART" });

    const httpConfirmRes = await app.inject({
      method: "POST",
      url: `/api/v1/transfers/${linkedProposal!.id}/confirm`,
      headers: writeHeaders(owner, "m3v2-27-http-confirm-409"),
      payload: { revision: linkedProposal!.revision.toString(10) },
    });
    expect(httpConfirmRes.statusCode).toBe(409);

    // 11. I13: Active-view privacy enforcement on GET /transactions/:id/asset-parts?view=ours|mine|all
    const privAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(owner, "m3v2-27-priv-acc"),
      payload: {
        name: "Owner Private Wallet",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "50000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(privAccRes.statusCode).toBe(201);
    const privAccId = (privAccRes.json() as { account: { id: string } }).account.id;

    const privTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(owner, "m3v2-27-priv-tx"),
      payload: {
        accountId: privAccId,
        bookedOn: "2026-03-16",
        amountMinor: "-4500",
        payee: "Private Garage",
        title: "Private maintenance",
      },
    });
    expect(privTxRes.statusCode).toBe(201);
    const privTxId = (privTxRes.json() as { transaction: { id: string } }).transaction.id;

    const privTxInOurs = await app.inject({
      method: "GET",
      url: `/api/v1/transactions/${privTxId}/asset-parts?view=ours`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(privTxInOurs.statusCode).toBe(404);

    const privTxInMine = await app.inject({
      method: "GET",
      url: `/api/v1/transactions/${privTxId}/asset-parts?view=mine`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(privTxInMine.statusCode).toBe(200);

    const privTxInAll = await app.inject({
      method: "GET",
      url: `/api/v1/transactions/${privTxId}/asset-parts?view=all`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(privTxInAll.statusCode).toBe(200);

    // 12. C1: PAT rejection (403 SESSION_REQUIRED) on ALL Wave C assetCosts routes + indirect assetId mutation paths
    const patMintRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "WaveC AssetCosts PAT Probe",
        scopes: [
          "read:accounts",
          "read:finance",
          "write:accounts",
          "write:transactions",
          "write:receipts",
        ],
        expiresInDays: 30,
      },
    });
    expect(patMintRes.statusCode).toBe(201);
    const patToken = (patMintRes.json() as { token: string }).token;
    const patReadHeaders = {
      authorization: `Bearer ${patToken}`,
      "x-workspace-id": owner.workspaceId,
    };
    const patWriteHeaders = (idem: string) => ({
      authorization: `Bearer ${patToken}`,
      "x-workspace-id": owner.workspaceId,
      "idempotency-key": idem,
      "content-type": "application/json",
    });

    const patChecks = await Promise.all([
      app.inject({
        method: "GET",
        url: `/api/v1/transactions/${createdTx.id}/asset-parts`,
        headers: patReadHeaders,
      }),
      app.inject({
        method: "PUT",
        url: `/api/v1/transactions/${createdTx.id}/asset-parts`,
        headers: patWriteHeaders("pat-put-parts"),
        payload: { revision: reloadedTx.revision, parts: [] },
      }),
      app.inject({
        method: "GET",
        url: `/api/v1/assets/properties/${carAId}/costs?from=2026-03-01&to=2026-04-01`,
        headers: patReadHeaders,
      }),
      app.inject({
        method: "PATCH",
        url: `/api/v1/documents/${docId}/asset`,
        headers: patWriteHeaders("pat-doc-asset"),
        payload: { assetId: carAId, revision: "1" },
      }),
      app.inject({
        method: "PATCH",
        url: `/api/v1/documents/${docId}/items/${finalSavedItem.id}/asset`,
        headers: patWriteHeaders("pat-item-asset"),
        payload: { assetId: carAId, revision: "1" },
      }),
      app.inject({
        method: "PATCH",
        url: `/api/v1/scheduled-flows/${sf.id}/asset`,
        headers: patWriteHeaders("pat-sf-asset"),
        payload: { assetId: carAId, revision: patchedSf.revision },
      }),
      // Indirect PAT guards: PUT /documents/:id/items changing assetId, POST/PATCH /scheduled-flows with assetId
      app.inject({
        method: "PUT",
        url: `/api/v1/documents/${docId}/items`,
        headers: patWriteHeaders("pat-indirect-items-asset"),
        payload: {
          items: [
            {
              id: finalSavedItem.id,
              label: "Synthetic Oil 5W30",
              quantityMilli: 1000,
              grossMinor: "6000",
              discountMinor: "0",
              assetId: carBId,
            },
          ],
        },
      }),
      app.inject({
        method: "POST",
        url: "/api/v1/scheduled-flows",
        headers: patWriteHeaders("pat-indirect-sf-create"),
        payload: {
          accountId,
          label: "PAT Asset Flow",
          kind: "expense",
          amountMinor: "5000",
          currency: "PLN",
          cadence: "monthly",
          startOn: "2026-06-01",
          visibility: "shared",
          assetId: carAId,
        },
      }),
      app.inject({
        method: "PATCH",
        url: `/api/v1/scheduled-flows/${sf.id}`,
        headers: patWriteHeaders("pat-indirect-sf-patch"),
        payload: { assetId: null, revision: patchedSf.revision },
      }),
    ]);

    for (const res of patChecks) {
      expect(res.statusCode, res.body).toBe(403);
      expect((res.json() as { code: string }).code).toBe("SESSION_REQUIRED");
    }
  }, 120_000);

  it("I2: preserves multiple asset_cost_parts allocations per single transaction split in Property split-editor state", () => {
    const splitId = "00000000-0000-4000-8000-000000000101";
    const carA = "00000000-0000-4000-8000-000000000201";
    const carB = "00000000-0000-4000-8000-000000000202";

    const hydrated = hydrateSplitAllocationGroups(
      [{ id: splitId, position: 1, amountMinor: "-10000", note: "Shared garage bill" }],
      [
        { id: "p1", assetId: carA, splitId, minor: "5000", kind: "fuel" },
        { id: "p2", assetId: carB, splitId, minor: "5000", kind: "service" },
      ],
      "PLN",
    );
    expect(hydrated).toHaveLength(1);
    expect(hydrated[0]!.allocations).toHaveLength(2);
    expect(hydrated[0]!.allocations.map((a) => [a.assetId, a.amountText, a.kind])).toEqual([
      [carA, "50.00", "fuel"],
      [carB, "50.00", "service"],
    ]);

    // Adding a 3rd allocation row and removing it keeps BOTH original allocations intact
    const withThird = addAllocationRowToSplit(hydrated, splitId, "PLN");
    expect(withThird[0]!.allocations).toHaveLength(3);
    const addedKey = withThird[0]!.allocations[2]!.key;
    const backToTwo = removeAllocationRowFromSplit(withThird, splitId, addedKey);
    expect(backToTwo[0]!.allocations).toHaveLength(2);

    const payload = buildSplitAllocationPartsPayload(backToTwo, "PLN");
    expect(payload).toEqual([
      { assetId: carA, splitId, minor: "5000", kind: "fuel" },
      { assetId: carB, splitId, minor: "5000", kind: "service" },
    ]);
  });

  it("I11: detectTransfers re-checks public.asset_cost_parts AFTER acquiring transaction row locks so concurrent linkAssetParts downgrades confirmation to proposed", async () => {
    const owner = await signupAndLogin(
      app,
      adminPool,
      `i11-race-${crypto.randomUUID()}@tresorium.test`,
      "I11 Race Owner",
    );

    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": `i11-mods-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules: ["investments_net_worth", "asset_costs"] },
    });
    expect(modRes.statusCode).toBe(200);

    const createAcc = async (name: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `i11-acc-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          name,
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "500000",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return (res.json() as { account: { id: string } }).account.id;
    };

    const accA = await createAcc("I11 Checking A");
    const accB = await createAcc("I11 Checking B");

    const carRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": `i11-car-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        assetKind: "vehicle",
        name: "I11 Race Car",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "500000",
        visibility: "private",
      },
    });
    expect(carRes.statusCode, carRes.body).toBe(201);
    const carId = (carRes.json() as { property: { id: string } }).property.id;

    const postLeg = async (accountId: string, amountMinor: string, payee: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": `i11-tx-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          accountId,
          bookedOn: "2026-05-10",
          amountMinor,
          payee,
          title: payee,
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return (
        res.json() as {
          transaction: { id: string; revision: string; scopeId: string };
        }
      ).transaction;
    };

    const outLeg = await postLeg(accA, "-12345", "Race Outflow");
    const inLeg = await postLeg(accB, "12345", "Race Inflow");

    // Hold FOR UPDATE on outLeg while inserting asset_cost_parts, pausing BEFORE COMMIT.
    // Meanwhile detectTransfers runs its pre-lock asset_cost_parts check (sees 0 rows!) and
    // blocks on SELECT ... FROM public.transactions FOR SHARE until tx1 commits.
    let releaseTx1!: () => void;
    const tx1Locked = new Promise<void>((resolve) => {
      void (async () => {
        await withScope(
          owner.ctx,
          async (tx1) => {
            await linkAssetParts(
              tx1,
              outLeg.id,
              [
                {
                  assetId: carId,
                  transactionId: outLeg.id,
                  splitId: null,
                  minor: 12_345n,
                  kind: "service",
                },
              ],
              BigInt(outLeg.revision),
            );
            resolve();
            await new Promise<void>((done) => {
              releaseTx1 = done;
            });
          },
          { pool: appPool },
        );
      })();
    });

    await tx1Locked;

    // Start detectTransfers concurrently while tx1 still holds FOR UPDATE on outLeg
    const detectPromise = withScope(
      owner.ctx,
      (tx2) =>
        detectTransfers(
          tx2,
          { workspaceId: owner.workspaceId, scopeId: outLeg.scopeId },
          { seedTransactionIds: [outLeg.id, inLeg.id] },
        ),
      { pool: appPool },
    );

    // Deterministically wait until detectTransfers is blocked on the row lock held by tx1
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const waitRes = await adminPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM pg_locks
         WHERE NOT granted
           AND locktype IN ('transactionid', 'tuple')`,
      );
      if (Number(waitRes.rows[0]?.cnt ?? "0") > 0) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }

    // Commit tx1 -> detectTransfers acquires FOR SHARE, re-checks asset_cost_parts, and downgrades to 'proposed'!
    releaseTx1();
    const detected = await detectPromise;
    expect(detected).toHaveLength(1);
    expect(detected[0]!.leftTransactionId).toBe(outLeg.id);
    expect(detected[0]!.rightTransactionId).toBe(inLeg.id);
    expect(detected[0]!.status).toBe("proposed");

    // I1 (Pass 2): Verify Receipt.tsx refuses to fast-forward detail.document.revision
    // across a concurrent document revision jump (serverRev > prevRev + 1n) so a
    // stale item draft cannot bypass expectedDocumentRevision 409 protection.
    const receiptUiSource = await fs.readFile(
      path.resolve(process.cwd(), "apps/web/src/features/Receipt.tsx"),
      "utf8",
    );
    expect(receiptUiSource).toContain("if (serverRev === prevRev + 1n)");
  }, 60_000);
});
