import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDiskStorageBackend,
  put as putDocument,
} from "../../apps/api/src/documents/store.js";
import { exportAll } from "../../apps/api/src/export.js";
import {
  getPersonalInflation,
  getPersonalInflationResponse,
} from "../../apps/api/src/inflation.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  PersonalInflationBasketResponseSchema,
  PersonalInflationResponseSchema,
  RevokePersonalInflationConsentResponseSchema,
} from "../../packages/contracts/src/http.js";
import {
  areBasketLinesComparable,
  type BasketLine,
  canonicalizeBasketUnit,
  type Ctx,
  detectShrinkflation,
  normalizeLine,
  type PricePair,
  priceIndex,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { assertM3v2Namespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";
import { checkWave } from "./wave.js";

const ORIGIN = "http://localhost:3495";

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
      password: "TresoriumShrink!2026",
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

describe("M3v2-35 · Pure Core Receipt Basket Normalization & Shrinkflation Detection", () => {
  it("normalizes 500n for 500g -> 500n for 400g into exact [priceDelta, quantityDelta] = [125n, -125n] (+25% / kg, 0 spend delta)", () => {
    const baseLine: BasketLine = {
      sku: "butter-82",
      amount: { minor: 500n, currency: "PLN" },
      quantityMilli: 1000n,
      pack: { atoms: 500n, scale: 0 },
      unit: "g",
    };
    const curLine: BasketLine = {
      sku: "butter-82",
      amount: { minor: 500n, currency: "PLN" },
      quantityMilli: 1000n,
      pack: { atoms: 400n, scale: 0 },
      unit: "g",
    };

    const baseNorm = normalizeLine(baseLine);
    const curNorm = normalizeLine(curLine);

    expect(baseNorm.canonicalUnit).toBe("kg");
    expect(baseNorm.quantity).toEqual({ atoms: 5n, scale: 1 });
    expect(baseNorm.unitPrice).toEqual({ n: 1000n, d: 1n });

    expect(curNorm.canonicalUnit).toBe("kg");
    expect(curNorm.quantity).toEqual({ atoms: 4n, scale: 1 });
    expect(curNorm.unitPrice).toEqual({ n: 1250n, d: 1n });

    const pair: PricePair = {
      key: "butter-82",
      basePrice: baseNorm.unitPrice,
      currentPrice: curNorm.unitPrice,
      baseQty: { ...baseNorm.quantity, unit: baseNorm.canonicalUnit },
      currentQty: { ...curNorm.quantity, unit: curNorm.canonicalUnit },
    };

    const inflation = priceIndex([pair], 0n, 0);
    expect([inflation.priceDelta, inflation.quantityDelta]).toEqual([
      125n,
      -125n,
    ]);
    expect(inflation.rate).toEqual({ n: 1n, d: 4n });
    expect(inflation.mixDelta).toBe(0n);
    expect(inflation.priceDelta + inflation.quantityDelta).toBe(0n);

    const shrink = detectShrinkflation({
      basePack: baseNorm.packCanonical,
      currentPack: curNorm.packCanonical,
      baseUnitPrice: baseNorm.unitPrice,
      currentUnitPrice: curNorm.unitPrice,
      canonicalUnit: baseNorm.canonicalUnit,
    });
    expect(shrink.shrinkflation).toBe(true);
    expect(shrink.packSizeChangeRatio).toEqual({ n: -1n, d: 5n });
    expect(shrink.unitPriceChangeRatio).toEqual({ n: 1n, d: 4n });
  });

  it("treats 1 kg === 1000 g and 1 l === 1000 ml identically and supports multi-pack quantities", () => {
    const asKg = normalizeLine({
      sku: "sugar-white",
      amount: { minor: 400n, currency: "PLN" },
      quantityMilli: 1000n,
      pack: { atoms: 1n, scale: 0 },
      unit: "kg",
    });
    const asGrams = normalizeLine({
      sku: "sugar-white",
      amount: { minor: 400n, currency: "PLN" },
      quantityMilli: 1000n,
      pack: { atoms: 1000n, scale: 0 },
      unit: "g",
    });
    expect(asGrams).toEqual(asKg);
    expect(asKg.quantity).toEqual({ atoms: 1n, scale: 0 });
    expect(asKg.unitPrice).toEqual({ n: 400n, d: 1n });

    const asL = normalizeLine({
      sku: "milk-32",
      amount: { minor: 350n, currency: "PLN" },
      quantityMilli: 2000n,
      pack: { atoms: 1n, scale: 0 },
      unit: "l",
    });
    const asMl = normalizeLine({
      sku: "milk-32",
      amount: { minor: 350n, currency: "PLN" },
      quantityMilli: 2000n,
      pack: { atoms: 1000n, scale: 0 },
      unit: "ml",
    });
    expect(asMl).toEqual(asL);
    expect(asL.quantity).toEqual({ atoms: 2n, scale: 0 });
    expect(asL.unitPrice).toEqual({ n: 175n, d: 1n });
  });

  it("rejects mismatched SKUs, ml vs g unit mismatches, and invalid inputs", () => {
    expect(canonicalizeBasketUnit("g")).toEqual({
      canonicalUnit: "kg",
      scaleShift: 3,
    });
    expect(canonicalizeBasketUnit("ml")).toEqual({
      canonicalUnit: "l",
      scaleShift: 3,
    });

    const milkMl: BasketLine = {
      sku: "oat-drink",
      amount: { minor: 600n, currency: "PLN" },
      quantityMilli: 1000n,
      pack: { atoms: 1000n, scale: 0 },
      unit: "ml",
    };
    const milkG: BasketLine = {
      sku: "oat-drink",
      amount: { minor: 600n, currency: "PLN" },
      quantityMilli: 1000n,
      pack: { atoms: 1000n, scale: 0 },
      unit: "g",
    };
    const otherSku: BasketLine = {
      sku: "almond-drink",
      amount: { minor: 600n, currency: "PLN" },
      quantityMilli: 1000n,
      pack: { atoms: 1000n, scale: 0 },
      unit: "ml",
    };

    expect(areBasketLinesComparable(milkMl, milkG)).toEqual({
      comparable: false,
      reason: "different_unit",
    });
    expect(areBasketLinesComparable(milkMl, otherSku)).toEqual({
      comparable: false,
      reason: "different_assortment",
    });

    expect(() =>
      normalizeLine({
        sku: "bad",
        amount: { minor: 0n, currency: "PLN" },
        quantityMilli: 1000n,
        pack: { atoms: 500n, scale: 0 },
        unit: "g",
      }),
    ).toThrow();
    expect(() =>
      normalizeLine({
        sku: "bad",
        amount: { minor: 500n, currency: "PLN" },
        quantityMilli: 0n,
        pack: { atoms: 500n, scale: 0 },
        unit: "g",
      }),
    ).toThrow();
    expect(() =>
      normalizeLine({
        sku: "bad",
        amount: { minor: 500n, currency: "PLN" },
        quantityMilli: 1000n,
        pack: { atoms: 0n, scale: 0 },
        unit: "g",
      }),
    ).toThrow();
  });

  it("enforces strict EN/PL personalInflation locale parity", () => {
    expect(() => assertM3v2Namespaces()).not.toThrow();
  });
});

describe("M3v2-35 · Level 2 Consented Receipt Basket API, Shrinkflation, Dedup & Privacy", () => {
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
    expect(appliedVersions).toContain(52);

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

  async function insertReadyDocWithItemsAndTx(params: {
    workspaceId: string;
    scopeId: string;
    ownerUserId: string;
    visibility: "private" | "shared";
    accountId: string;
    docType: "receipt" | "invoice" | "bill";
    day: string;
    totalMinor: bigint;
    vendorName: string;
    linkTransaction?: boolean;
    items: Array<{
      label: string;
      quantityMilli: number;
      grossMinor: bigint;
      discountMinor?: bigint;
    }>;
  }): Promise<{
    documentId: string;
    transactionId: string | null;
    receiptItemIds: string[];
  }> {
    const storageKey = `test/${crypto.randomBytes(12).toString("hex")}.webp`;
    const docRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.documents (
         workspace_id, scope_id, owner_user_id, visibility,
         doc_type, original_filename, mime_type, plain_size_bytes,
         captured_on, currency, total_minor, vendor_name, uploaded_by_user_id,
         status, storage_backend, storage_key,
         cipher_size_bytes, plain_sha256, wrapped_file_key,
         wrap_nonce, wrap_tag, content_nonce, content_tag
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::text, 'receipt.webp', 'image/webp', 1024,
         $6::date, 'PLN', $7::bigint, $8::text, $3::uuid,
         'ready', 'disk', $9::text,
         1040, decode(repeat('aa', 32), 'hex'), decode(repeat('bb', 32), 'hex'),
         decode(repeat('cc', 12), 'hex'), decode(repeat('dd', 16), 'hex'),
         decode(repeat('ee', 12), 'hex'), decode(repeat('ff', 16), 'hex')
       )
       RETURNING id`,
      [
        params.workspaceId,
        params.scopeId,
        params.ownerUserId,
        params.visibility,
        params.docType,
        params.day,
        params.totalMinor.toString(10),
        params.vendorName,
        storageKey,
      ],
    );
    const documentId = docRes.rows[0]!.id;

    let transactionId: string | null = null;
    if (params.linkTransaction !== false) {
      const txRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.transactions (
           workspace_id, scope_id, owner_user_id, visibility,
           account_id, booked_on, occurred_on,
           amount_minor, currency, base_amount_minor, base_currency,
           payee, title, source, status, posting_kind
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, $6::date, $6::date,
           $7::bigint, 'PLN', $7::bigint, 'PLN',
           $8::text, $8::text, 'manual', 'posted', 'ordinary'
         )
         RETURNING id`,
        [
          params.workspaceId,
          params.scopeId,
          params.ownerUserId,
          params.visibility,
          params.accountId,
          params.day,
          (-params.totalMinor).toString(10),
          params.vendorName,
        ],
      );
      transactionId = txRes.rows[0]!.id;

      await adminPool.query(
        `INSERT INTO public.document_transaction_links (
           workspace_id, scope_id, owner_user_id, visibility,
           document_id, transaction_id, allocated_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid, $7::bigint)`,
        [
          params.workspaceId,
          params.scopeId,
          params.ownerUserId,
          params.visibility,
          documentId,
          transactionId,
          params.totalMinor.toString(10),
        ],
      );
    }

    const receiptItemIds: string[] = [];
    for (let i = 0; i < params.items.length; i += 1) {
      const it = params.items[i]!;
      const disc = it.discountMinor ?? 0n;
      const amt = it.grossMinor - disc;
      const riRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.receipt_items (
           workspace_id, scope_id, owner_user_id, visibility,
           document_id, line_no, label, quantity_milli,
           gross_minor, discount_minor, amount_minor
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, $6::integer, $7::text, $8::integer,
           $9::bigint, $10::bigint, $11::bigint
         )
         RETURNING id`,
        [
          params.workspaceId,
          params.scopeId,
          params.ownerUserId,
          params.visibility,
          documentId,
          i + 1,
          it.label,
          it.quantityMilli,
          it.grossMinor.toString(10),
          disc.toString(10),
          amt.toString(10),
        ],
      );
      receiptItemIds.push(riRes.rows[0]!.id);
    }

    return { documentId, transactionId, receiptItemIds };
  }

  it("enforces Level 2 consent gate (403 without consent while Level 1 works), computes exact shrinkflation [125n,-125n], excludes L1 duplicates/unit mismatches/assortment changes/unconfirmed/missing-data, protects receipt items, and prevents ours leaks", async () => {
    const app = await createApp();
    try {
      const user = await signUpUser(
        app,
        adminPool,
        `shrink-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
        "Shrinkflation Owner",
      );

      // Enable personal_inflation + receipts_invoices + asset_costs
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": `mod-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          enabledModules: [
            "investments_net_worth",
            "personal_inflation",
            "receipts_invoices",
            "asset_costs",
          ],
        },
      });
      expect(enableRes.statusCode).toBe(200);

      // 1. Level 2 without consent MUST return 403; Level 1 MUST return 200!
      const l2Denied = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?level=2&view=mine&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01",
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(l2Denied.statusCode).toBe(403);
      expect(l2Denied.json().code).toBe(
        "PERSONAL_INFLATION_LEVEL2_CONSENT_REQUIRED",
      );

      const l1Ok = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?level=1&view=mine&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01",
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(l1Ok.statusCode).toBe(200);
      expect(() => PersonalInflationResponseSchema.parse(l1Ok.json())).not.toThrow();

      // Create private checking account
      const accRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on, opening_state
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Private Groceries', 'checking', 'PLN', 100000, '2024-01-01', 'known')
         RETURNING id`,
        [user.workspaceId, user.privateScopeId, user.userId],
      );
      const privAccId = accRes.rows[0]!.id;

      // Seed base receipt (2025-01-10):
      // - Butter 500g: gross 600n, discount 100n -> post-discount amount 500n!
      // - Milk 1000 ml (for ml vs g mismatch test)
      // - Seasonal Tea (only in base -> different_assortment)
      // - Unconfirmed Coffee
      const baseDoc = await insertReadyDocWithItemsAndTx({
        workspaceId: user.workspaceId,
        scopeId: user.privateScopeId,
        ownerUserId: user.userId,
        visibility: "private",
        accountId: privAccId,
        docType: "receipt",
        day: "2025-01-10",
        totalMinor: 2100n,
        vendorName: "Biedronka Base",
        items: [
          { label: "Maslo 82% 500g", quantityMilli: 1000, grossMinor: 600n, discountMinor: 100n },
          { label: "Napoj owsiany 1000ml", quantityMilli: 1000, grossMinor: 600n },
          { label: "Herbata zimowa", quantityMilli: 1000, grossMinor: 500n },
          { label: "Kawa niepotwierdzona", quantityMilli: 1000, grossMinor: 500n },
        ],
      });

      // Seed current receipt (2026-01-10):
      // - Butter 400g: 500n (shrinkflation!)
      // - Milk 1000 g (unit mismatch vs ml!)
      const curDoc = await insertReadyDocWithItemsAndTx({
        workspaceId: user.workspaceId,
        scopeId: user.privateScopeId,
        ownerUserId: user.userId,
        visibility: "private",
        accountId: privAccId,
        docType: "invoice",
        day: "2026-01-10",
        totalMinor: 1100n,
        vendorName: "Biedronka Current",
        items: [
          { label: "Maslo 82% 400g", quantityMilli: 1000, grossMinor: 500n },
          { label: "Napoj owsiany 1000g", quantityMilli: 1000, grossMinor: 600n },
        ],
      });

      // Seed a 'bill' document -> MUST be rejected by PUT /basket!
      const billDoc = await insertReadyDocWithItemsAndTx({
        workspaceId: user.workspaceId,
        scopeId: user.privateScopeId,
        ownerUserId: user.userId,
        visibility: "private",
        accountId: privAccId,
        docType: "bill",
        day: "2026-01-12",
        totalMinor: 900n,
        vendorName: "Utility Bill",
        items: [{ label: "Prad", quantityMilli: 1000, grossMinor: 900n }],
      });

      // Seed an unlinked receipt -> excluded with missing_data
      const unlinkedDoc = await insertReadyDocWithItemsAndTx({
        workspaceId: user.workspaceId,
        scopeId: user.privateScopeId,
        ownerUserId: user.userId,
        visibility: "private",
        accountId: privAccId,
        docType: "receipt",
        day: "2026-01-15",
        totalMinor: 700n,
        vendorName: "Unlinked Shop",
        linkTransaction: false,
        items: [{ label: "Chleb bez transakcji", quantityMilli: 1000, grossMinor: 700n }],
      });

      // Seed a receipt whose linked transaction is ALREADY covered in Level 1 via an ACCEPTED
      // two-period vehicle_energy pair (2025-05-20 & 2026-05-20) -> already_in_level_1!
      const carRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'vehicle', 'Family Car', 'PLN', '2024-01-01', 5000000)
         RETURNING id`,
        [user.workspaceId, user.privateScopeId, user.userId],
      );
      const carId = carRes.rows[0]!.id;
      const fuelBaseReceipt = await insertReadyDocWithItemsAndTx({
        workspaceId: user.workspaceId,
        scopeId: user.privateScopeId,
        ownerUserId: user.userId,
        visibility: "private",
        accountId: privAccId,
        docType: "receipt",
        day: "2025-05-20",
        totalMinor: 28000n,
        vendorName: "Orlen Station",
        items: [{ label: "Benzyna PB95", quantityMilli: 50000, grossMinor: 28000n }],
      });
      await adminPool.query(
        `INSERT INTO public.asset_cost_parts (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, transaction_id, split_id, minor, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, NULL, 28000, 'fuel')`,
        [
          user.workspaceId,
          user.privateScopeId,
          user.userId,
          carId,
          fuelBaseReceipt.transactionId,
        ],
      );
      await adminPool.query(
        `INSERT INTO public.vehicle_energy (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
           full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::uuid, '2025-05-20', 9000, 'fuel', 50000, 3,
           true, false, $5::uuid, NULL, 28000, 'PLN'
         )`,
        [
          user.workspaceId,
          user.privateScopeId,
          user.userId,
          carId,
          fuelBaseReceipt.transactionId,
        ],
      );
      const fuelReceipt = await insertReadyDocWithItemsAndTx({
        workspaceId: user.workspaceId,
        scopeId: user.privateScopeId,
        ownerUserId: user.userId,
        visibility: "private",
        accountId: privAccId,
        docType: "receipt",
        day: "2026-05-20",
        totalMinor: 30000n,
        vendorName: "Orlen Station",
        items: [{ label: "Benzyna PB95", quantityMilli: 50000, grossMinor: 30000n }],
      });
      await adminPool.query(
        `INSERT INTO public.asset_cost_parts (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, transaction_id, split_id, minor, kind
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, NULL, 30000, 'fuel')`,
        [
          user.workspaceId,
          user.privateScopeId,
          user.userId,
          carId,
          fuelReceipt.transactionId,
        ],
      );
      await adminPool.query(
        `INSERT INTO public.vehicle_energy (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale,
           full_fill, meter_reset, transaction_id, split_id, cost_minor, currency
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::uuid, '2026-05-20', 10000, 'fuel', 50000, 3,
           true, false, $5::uuid, NULL, 30000, 'PLN'
         )`,
        [
          user.workspaceId,
          user.privateScopeId,
          user.userId,
          carId,
          fuelReceipt.transactionId,
        ],
      );

      // 2. Reject doc_type = 'bill' in PUT /basket
      const billReject = await app.inject({
        method: "PUT",
        url: "/api/v1/personal-inflation/basket",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": `basket-bill-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: "0",
          consentGranted: true,
          items: [
            {
              receiptItemId: billDoc.receiptItemIds[0]!,
              productKey: "electricity",
              packAtoms: "1",
              packScale: 0,
              unit: "piece",
              confirmed: true,
            },
          ],
        },
      });
      expect(billReject.statusCode).toBe(422);

      // 3. Grant consent and populate basket
      const putBasket = await app.inject({
        method: "PUT",
        url: "/api/v1/personal-inflation/basket",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": `basket-create-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: "0",
          consentGranted: true,
          sharedSummaryOptIn: false,
          items: [
            {
              receiptItemId: baseDoc.receiptItemIds[0]!,
              productKey: "SECRET_BUTTER_82",
              packAtoms: "500",
              packScale: 0,
              unit: "g",
              confirmed: true,
            },
            {
              receiptItemId: curDoc.receiptItemIds[0]!,
              productKey: "SECRET_BUTTER_82",
              packAtoms: "400",
              packScale: 0,
              unit: "g",
              confirmed: true,
            },
            {
              receiptItemId: baseDoc.receiptItemIds[1]!,
              productKey: "oat-drink",
              packAtoms: "1000",
              packScale: 0,
              unit: "ml",
              confirmed: true,
            },
            {
              receiptItemId: curDoc.receiptItemIds[1]!,
              productKey: "oat-drink",
              packAtoms: "1000",
              packScale: 0,
              unit: "g",
              confirmed: true,
            },
            {
              receiptItemId: baseDoc.receiptItemIds[2]!,
              productKey: "winter-tea",
              packAtoms: "100",
              packScale: 0,
              unit: "g",
              confirmed: true,
            },
            {
              receiptItemId: baseDoc.receiptItemIds[3]!,
              productKey: "unconfirmed-coffee",
              packAtoms: "250",
              packScale: 0,
              unit: "g",
              confirmed: false,
            },
            {
              receiptItemId: unlinkedDoc.receiptItemIds[0]!,
              productKey: "unlinked-bread",
              packAtoms: "500",
              packScale: 0,
              unit: "g",
              confirmed: true,
            },
            {
              receiptItemId: fuelReceipt.receiptItemIds[0]!,
              productKey: "pb95-fuel",
              packAtoms: "1",
              packScale: 0,
              unit: "l",
              confirmed: true,
            },
          ],
        },
      });
      expect(putBasket.statusCode).toBe(200);
      const basketBody = PersonalInflationBasketResponseSchema.parse(
        putBasket.json(),
      );
      expect(basketBody.exists).toBe(true);
      expect(basketBody.consentGranted).toBe(true);
      expect(basketBody.revision).toBe("1");
      expect(basketBody.basketVersion).toBe("1");
      expect(basketBody.items).toHaveLength(8);

      // Stale revision -> 409 REVISION_CONFLICT
      const stalePut = await app.inject({
        method: "PUT",
        url: "/api/v1/personal-inflation/basket",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": `basket-stale-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: "0",
          consentGranted: true,
        },
      });
      expect(stalePut.statusCode).toBe(409);
      expect(stalePut.json().code).toBe("REVISION_CONFLICT");

      // 4. Query Level 2 in mine view -> exact shrinkflation [125n, -125n] + explicit exclusions!
      const l2Res = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?level=2&view=mine&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01&includeTotalChange=false",
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(l2Res.statusCode, l2Res.body).toBe(200);
      const l2Body = PersonalInflationResponseSchema.parse(l2Res.json());
      expect(l2Body.level).toBe(2);
      expect(l2Body.report.value?.rate).toEqual({ n: "1", d: "4" });
      expect(l2Body.report.value?.priceDelta).toBe("125");
      expect(l2Body.report.value?.quantityDelta).toBe("-125");
      expect(l2Body.report.value?.matched).toBe(1);

      const butterContrib = l2Body.contributions.find(
        (c) => c.sourceKind === "receipt_basket",
      );
      expect(butterContrib).toBeDefined();
      expect(butterContrib?.shrinkflation).toBe(true);
      expect(butterContrib?.basePack).toEqual({ atoms: "5", scale: 1 });
      expect(butterContrib?.currentPack).toEqual({ atoms: "4", scale: 1 });
      expect(butterContrib?.packSizeChangeRatio).toEqual({ n: "-1", d: "5" });

      const exclusionReasons = new Set(l2Body.exclusions.map((e) => e.reason));
      expect(exclusionReasons.has("different_unit")).toBe(true);
      expect(exclusionReasons.has("different_assortment")).toBe(true);
      expect(exclusionReasons.has("unconfirmed")).toBe(true);
      expect(exclusionReasons.has("missing_data")).toBe(true);

      // Verify Level 1 accepted-coverage deduplication on May (2025-05 vs 2026-05 where fuel pair IS accepted in L1)
      const l2MayRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?level=2&view=mine&baseFrom=2025-05-01&baseTo=2025-06-01&currentFrom=2026-05-01&currentTo=2026-06-01&includeTotalChange=false",
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(l2MayRes.statusCode, l2MayRes.body).toBe(200);
      const l2MayBody = PersonalInflationResponseSchema.parse(l2MayRes.json());
      expect(
        l2MayBody.exclusions.some((e) => e.reason === "already_in_level_1"),
      ).toBe(true);

      // 5. Domain service contract check
      const l2DomainReport = await withScope(
        user.ctx,
        (tx) =>
          getPersonalInflation(
            tx,
            "mine",
            { from: "2025-01-01", to: "2025-02-01" },
            { from: "2026-01-01", to: "2026-02-01" },
            2,
          ),
        { pool: appPool },
      );
      expect(l2DomainReport.value?.rate).toEqual({ n: 1n, d: 4n });
      expect([
        l2DomainReport.value?.priceDelta,
        l2DomainReport.value?.quantityDelta,
      ]).toEqual([125n, -125n]);

      // 6. Receipt item referenced by basket_items cannot be silently deleted via PUT /documents/:id/items -> 409
      const delItemAttempt = await app.inject({
        method: "PUT",
        url: `/api/v1/documents/${curDoc.documentId}/items`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": `del-ri-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          items: [],
        },
      });
      expect(delItemAttempt.statusCode).toBe(409);
      expect(delItemAttempt.json().code).toBe("RECEIPT_ITEM_IN_INFLATION_BASKET");

      // 7. Shared view (view=ours) privacy: NEVER leaks private SKU!
      const oursNoOptIn = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?level=2&view=ours&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01",
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(oursNoOptIn.statusCode).toBe(200);
      const oursNoOptText = oursNoOptIn.body;
      expect(oursNoOptText).not.toContain("SECRET_BUTTER_82");
      const oursNoOptBody = PersonalInflationResponseSchema.parse(
        oursNoOptIn.json(),
      );
      expect(oursNoOptBody.basket).toBeNull();
      expect(oursNoOptBody.report.missing).toContain(
        "private_basket_hidden_in_shared_view",
      );

      // Opt into minimal shared summary copy -> still NEVER leaks private SKU, receipt_item_id, basket metadata, or private counts!
      const optInRes = await app.inject({
        method: "PUT",
        url: "/api/v1/personal-inflation/basket",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": `basket-optin-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: "1",
          consentGranted: true,
          sharedSummaryOptIn: true,
        },
      });
      expect(optInRes.statusCode).toBe(200);

      const oursOptIn = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?level=2&view=ours&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01",
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(oursOptIn.statusCode).toBe(200);
      expect(oursOptIn.body).not.toContain("SECRET_BUTTER_82");
      expect(oursOptIn.body).not.toContain(baseDoc.receiptItemIds[0]!);
      const oursOptBody = PersonalInflationResponseSchema.parse(oursOptIn.json());
      expect(oursOptBody.basket).toBeNull();
      expect(oursOptBody.report.value?.rate).toEqual({ n: "1", d: "4" });
      // Anonymized shared summary collapses private basket into 1 neutral summary row and 0 private exclusions
      expect(oursOptBody.contributions).toHaveLength(1);
      expect(oursOptBody.contributions[0]?.key).toBe("receipt_basket:shared_summary");
      expect(oursOptBody.coverage.matchedCount).toBe(1);
      expect(oursOptBody.coverage.excludedCount).toBe(0);
      expect(oursOptBody.report.value?.matched).toBe(1);
      expect(oursOptBody.report.value?.excluded).toBe(0);

      // 8. Revoke consent via dedicated DELETE /basket/consent -> Level 2 returns 403 while Level 1 keeps working!
      const revokeRes = await app.inject({
        method: "DELETE",
        url: "/api/v1/personal-inflation/basket/consent",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": `basket-revoke-del-${crypto.randomUUID()}`,
        },
      });
      expect(revokeRes.statusCode, revokeRes.body).toBe(200);
      const revokedBody = RevokePersonalInflationConsentResponseSchema.parse(
        revokeRes.json(),
      );
      expect(revokedBody.revoked).toBe(true);
      expect(revokedBody.consentGranted).toBe(false);
      expect(revokedBody.sharedSummaryOptIn).toBe(false);

      const l2AfterRevoke = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?level=2&view=mine&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01",
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(l2AfterRevoke.statusCode).toBe(403);

      // Verify getPersonalInflationResponse Level 1 still succeeds without consent
      const l1StillWorks = await withScope(
        user.ctx,
        (tx) =>
          getPersonalInflationResponse(tx, {
            view: "mine",
            level: "1",
            baseFrom: "2025-01-01",
            baseTo: "2025-02-01",
            currentFrom: "2026-01-01",
            currentTo: "2026-02-01",
          }),
        { pool: appPool },
      );
      expect(l1StillWorks.level).toBe(1);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("enforces receipts_invoices gating & consent revocation when disabled, strict receipt attribution + joint FX conservation, accepted-coverage dedup, material edit reconfirmation, shared partner maintenance without disclosure, and view=mine export/restore", async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-shrink-hardening-"),
    );
    const storage = createDiskStorageBackend(path.join(tmpDir, "docs"));
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(tmpDir, "buf"),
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

    try {
      const owner = await signUpUser(
        app,
        adminPool,
        `shrink-hard-owner-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
        "Hardening Owner",
      );
      const partner = await signUpUser(
        app,
        adminPool,
        `shrink-hard-partner-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
        "Hardening Partner",
      );

      // Create household workspace so owner + partner share a scope
      const hhRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          name: "Shrink Hardening Family",
          kind: "household",
          country: "PL",
          baseCurrency: "PLN",
        },
      });
      expect(hhRes.statusCode, hhRes.body).toBe(201);
      const wsId = (hhRes.json() as { workspace: { id: string } }).workspace.id;
      const ownerHhCtx: Ctx = {
        workspace_id: wsId,
        user_id: owner.userId,
        role: "owner",
      };

      const ownerHdrs = {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": wsId,
        "content-type": "application/json",
      };
      const partnerHdrs = {
        origin: ORIGIN,
        cookie: partner.jar.header(),
        "x-csrf-token": partner.csrfToken,
        "x-workspace-id": wsId,
        "content-type": "application/json",
      };

      const setMods = async (mods: string[]) => {
        const res = await app.inject({
          method: "PUT",
          url: "/api/v1/modules",
          headers: { ...ownerHdrs, "idempotency-key": `m-${crypto.randomUUID()}` },
          payload: { enabledModules: mods },
        });
        expect(res.statusCode, res.body).toBe(200);
      };

      // Enable household + personal_inflation WITHOUT receipts_invoices
      await setMods([
        "household",
        "investments_net_worth",
        "contracts",
        "asset_costs",
        "personal_inflation",
      ]);

      // Invite partner
      const invRes = await app.inject({
        method: "POST",
        url: "/api/v1/household/invites",
        headers: ownerHdrs,
        payload: {
          email: (
            await adminPool.query<{ email: string }>(
              `SELECT email FROM auth."user" WHERE id = $1::uuid`,
              [partner.userId],
            )
          ).rows[0]!.email,
          role: "member",
        },
      });
      expect(invRes.statusCode, invRes.body).toBe(201);
      const invToken = (invRes.json() as { token: string }).token;
      const accInvRes = await app.inject({
        method: "POST",
        url: "/api/v1/household/invites/accept",
        headers: {
          origin: ORIGIN,
          cookie: partner.jar.header(),
          "x-csrf-token": partner.csrfToken,
          "content-type": "application/json",
        },
        payload: { token: invToken },
      });
      expect(accInvRes.statusCode, accInvRes.body).toBe(200);

      // 1. receipts_invoices DISABLED -> L1 works (200), L2 & basket endpoints return 403 MODULE_DISABLED!
      const l1NoReceipts = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?level=1&view=mine&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header(), "x-workspace-id": wsId },
      });
      expect(l1NoReceipts.statusCode).toBe(200);

      for (const req of [
        {
          method: "GET" as const,
          url: "/api/v1/personal-inflation?level=2&view=mine&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01",
        },
        { method: "GET" as const, url: "/api/v1/personal-inflation/basket" },
        {
          method: "PUT" as const,
          url: "/api/v1/personal-inflation/basket",
          payload: { expectedRevision: "0", consentGranted: true },
        },
      ]) {
        const denied = await app.inject({
          method: req.method,
          url: req.url,
          headers: { ...ownerHdrs, "idempotency-key": `nr-${crypto.randomUUID()}` },
          ...(req.payload ? { payload: req.payload } : {}),
        });
        expect(denied.statusCode, `${req.method} ${req.url}: ${denied.body}`).toBe(403);
        expect((denied.json() as { code: string }).code).toBe("MODULE_DISABLED");
      }

      // Now enable receipts_invoices too
      await setMods([
        "household",
        "investments_net_worth",
        "contracts",
        "asset_costs",
        "receipts_invoices",
        "personal_inflation",
      ]);

      const scopesRes = await adminPool.query<{
        id: string;
        visibility: string;
        owner_user_id: string;
      }>(
        `SELECT id, visibility, owner_user_id FROM public.scopes WHERE workspace_id = $1::uuid`,
        [wsId],
      );
      const privScopeId = scopesRes.rows.find(
        (s) => s.visibility === "private" && s.owner_user_id === owner.userId,
      )!.id;
      const sharedScopeId = scopesRes.rows.find((s) => s.visibility === "shared")!.id;

      // Create private PLN, private EUR, and shared PLN checking accounts
      const mkAcc = async (
        scopeId: string,
        vis: "private" | "shared",
        name: string,
        currency: string,
      ) => {
        const res = await adminPool.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on, opening_state
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, 'checking', $6::text, 1000000, '2024-01-01', 'known')
           RETURNING id`,
          [wsId, scopeId, owner.userId, vis, name, currency],
        );
        return res.rows[0]!.id;
      };
      const privPlnAccId = await mkAcc(privScopeId, "private", "Priv PLN", "PLN");
      const privEurAccId = await mkAcc(privScopeId, "private", "Priv EUR", "EUR");
      const sharedPlnAccId = await mkAcc(sharedScopeId, "shared", "Shared PLN", "PLN");

      const insertCustomDoc = async (opts: {
        scopeId: string;
        visibility: "private" | "shared";
        day: string;
        docCurrency: string;
        docTotalMinor: bigint;
        vendor: string;
        items: Array<{ label: string; quantityMilli: number; grossMinor: bigint }>;
      }) => {
        const pdfBuf = Buffer.from(
          "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj\n%%EOF\n",
          "utf8",
        );
        const docId = await withScope(
          ownerHhCtx,
          (tx) =>
            putDocument(
              tx,
              {
                workspace_id: wsId,
                scope_id: opts.scopeId,
                owner_user_id: owner.userId,
                visibility: opts.visibility,
              },
              Readable.from(pdfBuf),
              {
                storage,
                keyring,
                docType: "receipt",
                declaredFilename: `${opts.vendor.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.pdf`,
                declaredMime: "application/pdf",
                capturedOn: opts.day,
                currency: opts.docCurrency,
                totalMinor: opts.docTotalMinor,
                vendorName: opts.vendor,
                uploadedByUserId: owner.userId,
              },
            ),
          { pool: appPool },
        );
        const itemIds: string[] = [];
        for (let i = 0; i < opts.items.length; i += 1) {
          const it = opts.items[i]!;
          const ri = await adminPool.query<{ id: string }>(
            `INSERT INTO public.receipt_items (
               workspace_id, scope_id, owner_user_id, visibility,
               document_id, line_no, label, quantity_milli,
               gross_minor, discount_minor, amount_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::int, $7::text, $8::int, $9::bigint, 0, $9::bigint)
             RETURNING id`,
            [
              wsId,
              opts.scopeId,
              owner.userId,
              opts.visibility,
              docId,
              i + 1,
              it.label,
              it.quantityMilli,
              it.grossMinor.toString(10),
            ],
          );
          itemIds.push(ri.rows[0]!.id);
        }
        return { docId, itemIds };
      };

      const insertCustomTxAndLink = async (opts: {
        scopeId: string;
        visibility: "private" | "shared";
        accountId: string;
        docId: string;
        bookedOn: string;
        amountMinor: bigint;
        currency: string;
        baseAmountMinor: bigint | null;
        baseCurrency: string;
        allocatedMinor: bigint;
      }) => {
        const txRes = await adminPool.query<{ id: string }>(
          `INSERT INTO public.transactions (
             workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, occurred_on,
             amount_minor, currency, base_amount_minor, base_currency,
             payee, title, source, status, posting_kind
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::date, $6::date, $7::bigint, $8::text, $9::bigint, $10::text, 'Shop', 'Shop', 'manual', 'posted', 'ordinary')
           RETURNING id`,
          [
            wsId,
            opts.scopeId,
            owner.userId,
            opts.visibility,
            opts.accountId,
            opts.bookedOn,
            opts.amountMinor.toString(10),
            opts.currency,
            opts.baseAmountMinor === null ? null : opts.baseAmountMinor.toString(10),
            opts.baseCurrency,
          ],
        );
        const txId = txRes.rows[0]!.id;
        await adminPool.query(
          `INSERT INTO public.document_transaction_links (
             workspace_id, scope_id, owner_user_id, visibility,
             document_id, transaction_id, allocated_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid, $7::bigint)`,
          [
            wsId,
            opts.scopeId,
            owner.userId,
            opts.visibility,
            opts.docId,
            txId,
            opts.allocatedMinor.toString(10),
          ],
        );
        return txId;
      };

      // 2. Attribution edge cases (Codex C2 + Gemini C3):
      // 2a. Joint FX conservation: EUR base & current receipts with TWO 1-minor items on -2 EUR / -3 PLN tx!
      //     Item 1 + Item 2 MUST convert jointly to 2 + 1 = 3 PLN (NEVER 2 + 2 = 4 PLN)!
      const fxBase = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2025-01-10",
        docCurrency: "EUR",
        docTotalMinor: 2n,
        vendor: "EU Shop Base",
        items: [
          { label: "FX Gum A", quantityMilli: 1000, grossMinor: 1n },
          { label: "FX Gum B", quantityMilli: 1000, grossMinor: 1n },
        ],
      });
      await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privEurAccId,
        docId: fxBase.docId,
        bookedOn: "2025-01-10",
        amountMinor: -2n,
        currency: "EUR",
        baseAmountMinor: -3n,
        baseCurrency: "PLN",
        allocatedMinor: 2n,
      });

      const fxCur = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2026-01-10",
        docCurrency: "EUR",
        docTotalMinor: 2n,
        vendor: "EU Shop Cur",
        items: [
          { label: "FX Gum A", quantityMilli: 1000, grossMinor: 1n },
          { label: "FX Gum B", quantityMilli: 1000, grossMinor: 1n },
        ],
      });
      await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privEurAccId,
        docId: fxCur.docId,
        bookedOn: "2026-01-10",
        amountMinor: -2n,
        currency: "EUR",
        baseAmountMinor: -3n,
        baseCurrency: "PLN",
        allocatedMinor: 2n,
      });

      // 2b. Cross-currency mismatch: doc_currency='EUR' linked to PLN tx -> document_transaction_currency_mismatch
      const ccyMismatch = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2026-01-11",
        docCurrency: "EUR",
        docTotalMinor: 1000n,
        vendor: "Mismatch Shop",
        items: [{ label: "Mismatch Item", quantityMilli: 1000, grossMinor: 1000n }],
      });
      await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privPlnAccId,
        docId: ccyMismatch.docId,
        bookedOn: "2026-01-11",
        amountMinor: -1000n,
        currency: "PLN",
        baseAmountMinor: -1000n,
        baseCurrency: "PLN",
        allocatedMinor: 1000n,
      });

      // 2c. Positive inflow/refund tx -> missing_posted_transaction
      const inflowDoc = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2026-01-12",
        docCurrency: "PLN",
        docTotalMinor: 1000n,
        vendor: "Refund Shop",
        items: [{ label: "Refunded Item", quantityMilli: 1000, grossMinor: 1000n }],
      });
      await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privPlnAccId,
        docId: inflowDoc.docId,
        bookedOn: "2026-01-12",
        amountMinor: 1000n,
        currency: "PLN",
        baseAmountMinor: 1000n,
        baseCurrency: "PLN",
        allocatedMinor: 1000n,
      });

      // 2d. Partial funding (10,000 receipt with only 1,000 allocated) -> partial_receipt_funding
      const partialDoc = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2026-01-13",
        docCurrency: "PLN",
        docTotalMinor: 10000n,
        vendor: "Partial Shop",
        items: [{ label: "Partial Item", quantityMilli: 1000, grossMinor: 10000n }],
      });
      await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privPlnAccId,
        docId: partialDoc.docId,
        bookedOn: "2026-01-13",
        amountMinor: -1000n,
        currency: "PLN",
        baseAmountMinor: -1000n,
        baseCurrency: "PLN",
        allocatedMinor: 1000n,
      });

      // 2e. Multi-period funding (one link in base, one link in current) -> multi_period_receipt_funding
      const multiPeriodDoc = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2026-01-14",
        docCurrency: "PLN",
        docTotalMinor: 2000n,
        vendor: "Split Period Shop",
        items: [{ label: "MultiPeriod Item", quantityMilli: 1000, grossMinor: 2000n }],
      });
      await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privPlnAccId,
        docId: multiPeriodDoc.docId,
        bookedOn: "2025-01-14",
        amountMinor: -1000n,
        currency: "PLN",
        baseAmountMinor: -1000n,
        baseCurrency: "PLN",
        allocatedMinor: 1000n,
      });
      await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privPlnAccId,
        docId: multiPeriodDoc.docId,
        bookedOn: "2026-01-14",
        amountMinor: -1000n,
        currency: "PLN",
        baseAmountMinor: -1000n,
        baseCurrency: "PLN",
        allocatedMinor: 1000n,
      });

      // 2f. Multi-FX funding (two EUR links with different FX ratios 4.0 vs 4.5) -> multi_fx_receipt_funding
      const multiFxDoc = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2026-01-15",
        docCurrency: "EUR",
        docTotalMinor: 200n,
        vendor: "Multi FX Shop",
        items: [{ label: "MultiFX Item", quantityMilli: 1000, grossMinor: 200n }],
      });
      await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privEurAccId,
        docId: multiFxDoc.docId,
        bookedOn: "2026-01-15",
        amountMinor: -100n,
        currency: "EUR",
        baseAmountMinor: -400n,
        baseCurrency: "PLN",
        allocatedMinor: 100n,
      });
      await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privEurAccId,
        docId: multiFxDoc.docId,
        bookedOn: "2026-01-16",
        amountMinor: -100n,
        currency: "EUR",
        baseAmountMinor: -450n,
        baseCurrency: "PLN",
        allocatedMinor: 100n,
      });

      // 3. Accepted-coverage dedup (Codex I1):
      // 3a. Mixed gas-station receipt: fuel (20000n covered by vehicle_energy) + chocolate bar (1000n groceries -> MUST stay eligible!)
      const carRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.properties (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_kind, name, currency, acquired_on, acquisition_cost_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'vehicle', 'Dedup Car', 'PLN', '2024-01-01', 5000000)
         RETURNING id`,
        [wsId, privScopeId, owner.userId],
      );
      const carId = carRes.rows[0]!.id;

      const gasBase = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2025-01-20",
        docCurrency: "PLN",
        docTotalMinor: 21000n,
        vendor: "Orlen Mixed Base",
        items: [
          { label: "PB95 Base", quantityMilli: 30000, grossMinor: 20000n },
          { label: "Gas Station Bar", quantityMilli: 1000, grossMinor: 1000n },
        ],
      });
      const gasBaseTxId = await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privPlnAccId,
        docId: gasBase.docId,
        bookedOn: "2025-01-20",
        amountMinor: -21000n,
        currency: "PLN",
        baseAmountMinor: -21000n,
        baseCurrency: "PLN",
        allocatedMinor: 21000n,
      });
      const gasCur = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2026-01-20",
        docCurrency: "PLN",
        docTotalMinor: 21200n,
        vendor: "Orlen Mixed Cur",
        items: [
          { label: "PB95 Cur", quantityMilli: 30000, grossMinor: 20000n },
          { label: "Gas Station Bar", quantityMilli: 1000, grossMinor: 1200n },
        ],
      });
      const gasCurTxId = await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privPlnAccId,
        docId: gasCur.docId,
        bookedOn: "2026-01-20",
        amountMinor: -21200n,
        currency: "PLN",
        baseAmountMinor: -21200n,
        baseCurrency: "PLN",
        allocatedMinor: 21200n,
      });
      for (const [day, txId] of [
        ["2025-01-20", gasBaseTxId],
        ["2026-01-20", gasCurTxId],
      ] as const) {
        await adminPool.query(
          `INSERT INTO public.asset_cost_parts (workspace_id, scope_id, owner_user_id, visibility, asset_id, transaction_id, split_id, minor, kind)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, NULL, 20000, 'fuel')`,
          [wsId, privScopeId, owner.userId, carId, txId],
        );
        await adminPool.query(
          `INSERT INTO public.vehicle_energy (workspace_id, scope_id, owner_user_id, visibility, asset_id, day, odometer_km, carrier, quantity_atoms, quantity_scale, full_fill, meter_reset, transaction_id, split_id, cost_minor, currency)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::date, 10000, 'fuel', 30000, 3, true, false, $6::uuid, NULL, 20000, 'PLN')`,
          [wsId, privScopeId, owner.userId, carId, day, txId],
        );
      }

      // 3b. Rejected variable utility bill (excluded from Level 1) MUST NOT suppress a receipt SKU on that tx!
      const utilContractRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: { ...ownerHdrs, "idempotency-key": `uc-${crypto.randomUUID()}` },
        payload: {
          visibility: "private",
          name: "Var Util Contract",
          provider: "UtilCo",
          kind: "utilities",
          startsOn: "2025-01-01",
          endsOn: "2027-01-01",
          autoRenew: true,
          noticeUnit: "months",
          noticeCount: 1,
          verified: true,
        },
      });
      expect(utilContractRes.statusCode, utilContractRes.body).toBe(201);
      const utilContractId = (utilContractRes.json() as { contract: { id: string } })
        .contract.id;
      const utilCpRes = await app.inject({
        method: "POST",
        url: `/api/v1/contracts/${utilContractId}/payments`,
        headers: { ...ownerHdrs, "idempotency-key": `ucp-${crypto.randomUUID()}` },
        payload: {
          label: "Util Monthly",
          amountMinor: "5000",
          currency: "PLN",
          cadence: "monthly",
          startsOn: "2025-01-22",
          nextDueOn: "2025-01-22",
        },
      });
      expect(utilCpRes.statusCode, utilCpRes.body).toBe(201);
      const utilCpId = (utilCpRes.json() as { payment: { id: string } }).payment.id;

      const utilBaseDoc = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2025-01-22",
        docCurrency: "PLN",
        docTotalMinor: 5000n,
        vendor: "UtilCo",
        items: [{ label: "Electricity kWh", quantityMilli: 50000, grossMinor: 5000n }],
      });
      const utilBaseTxId = await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privPlnAccId,
        docId: utilBaseDoc.docId,
        bookedOn: "2025-01-22",
        amountMinor: -5000n,
        currency: "PLN",
        baseAmountMinor: -5000n,
        baseCurrency: "PLN",
        allocatedMinor: 5000n,
      });
      const utilCurDoc = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2026-01-22",
        docCurrency: "PLN",
        docTotalMinor: 5500n,
        vendor: "UtilCo",
        items: [{ label: "Electricity kWh", quantityMilli: 50000, grossMinor: 5500n }],
      });
      const utilCurTxId = await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privPlnAccId,
        docId: utilCurDoc.docId,
        bookedOn: "2026-01-22",
        amountMinor: -5500n,
        currency: "PLN",
        baseAmountMinor: -5500n,
        baseCurrency: "PLN",
        allocatedMinor: 5500n,
      });
      await adminPool.query(
        `INSERT INTO public.flow_occurrences
           (workspace_id, scope_id, owner_user_id, visibility, occurrence_key, due_on, amount_minor, currency, state, contract_payment_id, transaction_id)
         VALUES
           ($1::uuid, $2::uuid, $3::uuid, 'private', $4, '2025-01-22'::date, -5000, 'PLN', 'paid', $5::uuid, $6::uuid),
           ($1::uuid, $2::uuid, $3::uuid, 'private', $7, '2026-01-22'::date, -5500, 'PLN', 'paid', $5::uuid, $8::uuid)`,
        [
          wsId,
          privScopeId,
          owner.userId,
          `contract:${utilCpId}:2025-01-22`,
          utilCpId,
          utilBaseTxId,
          `contract:${utilCpId}:2026-01-22`,
          utilCurTxId,
        ],
      );

      // 4. Shared receipt item for Codex I8 (partner maintenance without disclosure) & view=mine export/restore!
      const sharedDoc = await insertCustomDoc({
        scopeId: sharedScopeId,
        visibility: "shared",
        day: "2026-01-25",
        docCurrency: "PLN",
        docTotalMinor: 800n,
        vendor: "Shared Grocery",
        items: [
          { label: "Shared Milk", quantityMilli: 1000, grossMinor: 500n },
          { label: "Shared Bread", quantityMilli: 1000, grossMinor: 300n },
        ],
      });
      await insertCustomTxAndLink({
        scopeId: sharedScopeId,
        visibility: "shared",
        accountId: sharedPlnAccId,
        docId: sharedDoc.docId,
        bookedOn: "2026-01-25",
        amountMinor: -800n,
        currency: "PLN",
        baseAmountMinor: -800n,
        baseCurrency: "PLN",
        allocatedMinor: 800n,
      });

      // Save basket tagging all items
      const putBasketRes = await app.inject({
        method: "PUT",
        url: "/api/v1/personal-inflation/basket",
        headers: { ...ownerHdrs, "idempotency-key": `b-all-${crypto.randomUUID()}` },
        payload: {
          expectedRevision: "0",
          consentGranted: true,
          sharedSummaryOptIn: false,
          items: [
            { receiptItemId: fxBase.itemIds[0]!, productKey: "fx-gum-a", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: fxBase.itemIds[1]!, productKey: "fx-gum-b", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: fxCur.itemIds[0]!, productKey: "fx-gum-a", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: fxCur.itemIds[1]!, productKey: "fx-gum-b", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: ccyMismatch.itemIds[0]!, productKey: "ccy-mismatch-sku", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: inflowDoc.itemIds[0]!, productKey: "inflow-sku", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: partialDoc.itemIds[0]!, productKey: "partial-sku", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: multiPeriodDoc.itemIds[0]!, productKey: "multi-period-sku", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: multiFxDoc.itemIds[0]!, productKey: "multi-fx-sku", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: gasBase.itemIds[0]!, productKey: "gas-pb95", packAtoms: "1", packScale: 0, unit: "l", confirmed: true },
            { receiptItemId: gasCur.itemIds[0]!, productKey: "gas-pb95", packAtoms: "1", packScale: 0, unit: "l", confirmed: true },
            { receiptItemId: gasBase.itemIds[1]!, productKey: "gas-station-bar", packAtoms: "50", packScale: 0, unit: "g", confirmed: true },
            { receiptItemId: gasCur.itemIds[1]!, productKey: "gas-station-bar", packAtoms: "50", packScale: 0, unit: "g", confirmed: true },
            { receiptItemId: utilBaseDoc.itemIds[0]!, productKey: "util-kwh-sku", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: utilCurDoc.itemIds[0]!, productKey: "util-kwh-sku", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: sharedDoc.itemIds[0]!, productKey: "owner-secret-shared-milk", packAtoms: "1", packScale: 0, unit: "l", confirmed: true },
          ],
        },
      });
      expect(putBasketRes.statusCode, putBasketRes.body).toBe(200);

      // Evaluate Level 2 in mine view
      const l2HardRes = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?level=2&view=mine&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01&includeTotalChange=false",
        headers: { origin: ORIGIN, cookie: owner.jar.header(), "x-workspace-id": wsId },
      });
      expect(l2HardRes.statusCode, l2HardRes.body).toBe(200);
      const l2Hard = PersonalInflationResponseSchema.parse(l2HardRes.json());

      // Joint FX conservation: fx-gum-a + fx-gum-b MUST sum to 3 PLN (2 + 1 = 3, NEVER 2 + 2 = 4)!
      const fxA = l2Hard.contributions.find((c) => c.label === "fx-gum-a");
      const fxB = l2Hard.contributions.find((c) => c.label === "fx-gum-b");
      expect(fxA).toBeDefined();
      expect(fxB).toBeDefined();
      expect(BigInt(fxA!.baseSpendMinor) + BigInt(fxB!.baseSpendMinor)).toBe(3n);
      expect(BigInt(fxA!.currentSpendMinor) + BigInt(fxB!.currentSpendMinor)).toBe(3n);
      expect(fxA!.sourceCurrency).toBe("EUR");
      expect(fxA!.calculationCurrency).toBe("PLN");

      // Mixed gas-station receipt: gas-station-bar stays matched (1000 -> 1200), gas-pb95 excluded as already_in_level_1!
      const gasBar = l2Hard.contributions.find((c) => c.label === "gas-station-bar");
      expect(gasBar).toBeDefined();
      expect(gasBar!.baseSpendMinor).toBe("1000");
      expect(gasBar!.currentSpendMinor).toBe("1200");
      expect(
        l2Hard.exclusions.some(
          (e) => e.label === "gas-pb95" && e.reason === "already_in_level_1",
        ),
      ).toBe(true);

      // Rejected variable utility bill did NOT suppress util-kwh-sku!
      const utilKwh = l2Hard.contributions.find((c) => c.label === "util-kwh-sku");
      expect(utilKwh).toBeDefined();
      expect(utilKwh!.baseSpendMinor).toBe("5000");
      expect(utilKwh!.currentSpendMinor).toBe("5500");

      // All attribution edge-case exclusions present with exact details
      const exclByDetail = new Map(
        l2Hard.exclusions.map((e) => [`${e.label}:${e.detail ?? ""}`, e.reason]),
      );
      expect(exclByDetail.get("ccy-mismatch-sku:document_transaction_currency_mismatch")).toBe("missing_fx");
      expect(exclByDetail.get("inflow-sku:missing_posted_transaction")).toBe("missing_data");
      expect(exclByDetail.get("partial-sku:partial_receipt_funding")).toBe("missing_data");
      expect(exclByDetail.get("multi-period-sku:multi_period_receipt_funding")).toBe("missing_data");
      expect(exclByDetail.get("multi-fx-sku:multi_fx_receipt_funding")).toBe("missing_fx");

      // 5. view=mine export/restore with a shared receipt item tagged in Owner's private basket MUST succeed cleanly!
      const mineZipChunks: Buffer[] = [];
      for await (const chunk of exportAll(ownerHhCtx, {
        view: "mine",
        pool: appPool,
        bootstrapDb: bootstrapPool,
        keyring,
        documentStorage: storage,
        documentBufferDir: path.join(tmpDir, "buf"),
      })) {
        mineZipChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const mineZip = Buffer.concat(mineZipChunks);
      const mineRestorer = await signUpUser(
        app,
        adminPool,
        `mine-restorer-${crypto.randomBytes(4).toString("hex")}@tresorium.test`,
        "Mine Restorer",
      );
      const mineRestoreWsRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: mineRestorer.jar.header(),
          "x-csrf-token": mineRestorer.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          name: "Mine Restore Target HH",
          kind: "household",
          country: "PL",
          baseCurrency: "PLN",
        },
      });
      expect(mineRestoreWsRes.statusCode, mineRestoreWsRes.body).toBe(201);
      const mineRestoreWsId = (
        mineRestoreWsRes.json() as { workspace: { id: string } }
      ).workspace.id;
      const mineRestoreCtx: Ctx = {
        workspace_id: mineRestoreWsId,
        user_id: mineRestorer.userId,
        role: "owner",
      };
      const minePlan = await planRestore(mineRestoreCtx, mineZip, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        includePrivate: true,
        includeShared: false,
      });
      await withScope(
        mineRestoreCtx,
        (tx) =>
          restoreArchive(tx, mineRestoreCtx, mineZip, minePlan.digest, {
            pool: appPool,
            bootstrapDb: bootstrapPool,
            keyring,
            documentStorage: storage,
            includePrivate: true,
            includeShared: false,
          }),
        { pool: appPool },
      );

      // 6. Codex I7: Material receipt edit invalidates basket confirmation -> needsReconfirmation=true & excluded until reconfirmed!
      const editBarRes = await app.inject({
        method: "PUT",
        url: `/api/v1/documents/${gasCur.docId}/items`,
        headers: { ...ownerHdrs, "idempotency-key": `edit-bar-${crypto.randomUUID()}` },
        payload: {
          items: [
            { id: gasCur.itemIds[0]!, label: "PB95 Cur", quantityMilli: 30000, grossMinor: "20000", discountMinor: "0" },
            { id: gasCur.itemIds[1]!, label: "Gas Station Bar XL", quantityMilli: 2000, grossMinor: "1200", discountMinor: "0" },
          ],
        },
      });
      expect(editBarRes.statusCode, editBarRes.body).toBe(200);

      const basketAfterEdit = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation/basket",
        headers: { origin: ORIGIN, cookie: owner.jar.header(), "x-workspace-id": wsId },
      });
      expect(basketAfterEdit.statusCode).toBe(200);
      const basketEditBody = PersonalInflationBasketResponseSchema.parse(
        basketAfterEdit.json(),
      );
      const barBasketItem = basketEditBody.items.find(
        (i) => i.receiptItemId === gasCur.itemIds[1]!,
      );
      expect(barBasketItem?.needsReconfirmation).toBe(true);
      // Unchanged line 0 on the exact same receipt MUST keep its revision & stay confirmed!
      const untouchedFuelItem = basketEditBody.items.find(
        (i) => i.receiptItemId === gasCur.itemIds[0]!,
      );
      expect(untouchedFuelItem?.needsReconfirmation).toBe(false);

      // Legacy pre-snapshot confirmed row (NULL confirmed_* columns) MUST be flagged stale (needsReconfirmation=true)!
      await adminPool.query(
        `UPDATE public.basket_items
         SET confirmed_receipt_revision = NULL,
             confirmed_label = NULL,
             confirmed_quantity_milli = NULL,
             confirmed_amount_minor = NULL
         WHERE receipt_item_id = $1::uuid`,
        [gasCur.itemIds[0]!],
      );
      const basketAfterNullSnap = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation/basket",
        headers: { origin: ORIGIN, cookie: owner.jar.header(), "x-workspace-id": wsId },
      });
      expect(basketAfterNullSnap.statusCode).toBe(200);
      expect(
        PersonalInflationBasketResponseSchema.parse(
          basketAfterNullSnap.json(),
        ).items.find((i) => i.receiptItemId === gasCur.itemIds[0]!)
          ?.needsReconfirmation,
      ).toBe(true);

      const l2AfterEdit = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?level=2&view=mine&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01&includeTotalChange=false",
        headers: { origin: ORIGIN, cookie: owner.jar.header(), "x-workspace-id": wsId },
      });
      expect(l2AfterEdit.statusCode).toBe(200);
      const l2EditBody = PersonalInflationResponseSchema.parse(l2AfterEdit.json());
      expect(
        l2EditBody.contributions.some((c) => c.label === "gas-station-bar"),
      ).toBe(false);
      expect(
        l2EditBody.exclusions.some(
          (e) =>
            e.label === "gas-station-bar" &&
            e.reason === "unconfirmed" &&
            e.detail === "receipt_item_modified_reconfirm_required",
        ),
      ).toBe(true);

      // Reconfirming explicitly restores eligibility!
      const reconfirmRes = await app.inject({
        method: "PUT",
        url: "/api/v1/personal-inflation/basket",
        headers: { ...ownerHdrs, "idempotency-key": `reconf-${crypto.randomUUID()}` },
        payload: {
          expectedRevision: basketEditBody.revision,
          consentGranted: true,
          items: basketEditBody.items.map((it) => ({
            receiptItemId: it.receiptItemId,
            productKey: it.productKey,
            packAtoms: it.packAtoms,
            packScale: it.packScale,
            unit: it.unit,
            confirmed: it.confirmed,
            reconfirm: it.receiptItemId === gasCur.itemIds[1]!,
          })),
        },
      });
      expect(reconfirmRes.statusCode, reconfirmRes.body).toBe(200);
      const l2Reconfirmed = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?level=2&view=mine&baseFrom=2025-01-01&baseTo=2025-02-01&currentFrom=2026-01-01&currentTo=2026-02-01&includeTotalChange=false",
        headers: { origin: ORIGIN, cookie: owner.jar.header(), "x-workspace-id": wsId },
      });
      expect(l2Reconfirmed.statusCode).toBe(200);
      expect(
        PersonalInflationResponseSchema.parse(l2Reconfirmed.json()).contributions.find(
          (c) => c.label === "gas-station-bar",
        )?.currentSpendMinor,
      ).toBe("1200");

      // 7. Codex I8: Partner removing a shared receipt item tagged in Owner's private basket MUST succeed (200) without disclosing Owner's basket!
      const partnerEditShared = await app.inject({
        method: "PUT",
        url: `/api/v1/documents/${sharedDoc.docId}/items`,
        headers: { ...partnerHdrs, "idempotency-key": `partner-sh-${crypto.randomUUID()}` },
        payload: {
          items: [
            {
              id: sharedDoc.itemIds[1]!,
              label: "Shared Bread",
              quantityMilli: 1000,
              grossMinor: "300",
              discountMinor: "0",
            },
          ],
        },
      });
      expect(partnerEditShared.statusCode, partnerEditShared.body).toBe(200);
      expect(partnerEditShared.body).not.toContain("owner-secret-shared-milk");

      // 7b. Codex C2 (multi-receipt shared foreign tx): TWO separate 1-minor EUR receipts
      // funded by ONE 2-EUR / 3-PLN transaction MUST allocate to 2 + 1 = 3 PLN (NEVER 2 + 2 = 4)!
      const multiDocBaseA = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2025-02-10",
        docCurrency: "EUR",
        docTotalMinor: 1n,
        vendor: "EU Mini Shop A",
        items: [{ label: "Mini Sweet A", quantityMilli: 1000, grossMinor: 1n }],
      });
      const multiDocBaseB = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2025-02-10",
        docCurrency: "EUR",
        docTotalMinor: 1n,
        vendor: "EU Mini Shop B",
        items: [{ label: "Mini Sweet B", quantityMilli: 1000, grossMinor: 1n }],
      });
      const sharedEurTxBase = await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privEurAccId,
        docId: multiDocBaseA.docId,
        bookedOn: "2025-02-10",
        amountMinor: -2n,
        currency: "EUR",
        baseAmountMinor: -3n,
        baseCurrency: "PLN",
        allocatedMinor: 1n,
      });
      await adminPool.query(
        `INSERT INTO public.document_transaction_links
           (workspace_id, scope_id, owner_user_id, visibility, document_id, transaction_id, allocated_minor)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 1)`,
        [wsId, privScopeId, owner.userId, multiDocBaseB.docId, sharedEurTxBase],
      );

      const multiDocCurA = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2026-02-10",
        docCurrency: "EUR",
        docTotalMinor: 1n,
        vendor: "EU Mini Shop A",
        items: [{ label: "Mini Sweet A", quantityMilli: 1000, grossMinor: 1n }],
      });
      const multiDocCurB = await insertCustomDoc({
        scopeId: privScopeId,
        visibility: "private",
        day: "2026-02-10",
        docCurrency: "EUR",
        docTotalMinor: 1n,
        vendor: "EU Mini Shop B",
        items: [{ label: "Mini Sweet B", quantityMilli: 1000, grossMinor: 1n }],
      });
      const sharedEurTxCur = await insertCustomTxAndLink({
        scopeId: privScopeId,
        visibility: "private",
        accountId: privEurAccId,
        docId: multiDocCurA.docId,
        bookedOn: "2026-02-10",
        amountMinor: -2n,
        currency: "EUR",
        baseAmountMinor: -3n,
        baseCurrency: "PLN",
        allocatedMinor: 1n,
      });
      await adminPool.query(
        `INSERT INTO public.document_transaction_links
           (workspace_id, scope_id, owner_user_id, visibility, document_id, transaction_id, allocated_minor)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 1)`,
        [wsId, privScopeId, owner.userId, multiDocCurB.docId, sharedEurTxCur],
      );

      const latestBasketForC2 = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation/basket",
        headers: { origin: ORIGIN, cookie: owner.jar.header(), "x-workspace-id": wsId },
      });
      const latestBasketC2Body = PersonalInflationBasketResponseSchema.parse(
        latestBasketForC2.json(),
      );
      const putC2MultiRes = await app.inject({
        method: "PUT",
        url: "/api/v1/personal-inflation/basket",
        headers: { ...ownerHdrs, "idempotency-key": `b-c2-multi-${crypto.randomUUID()}` },
        payload: {
          expectedRevision: latestBasketC2Body.revision,
          consentGranted: true,
          items: [
            ...latestBasketC2Body.items.map((it) => ({
              receiptItemId: it.receiptItemId,
              productKey: it.productKey,
              packAtoms: it.packAtoms,
              packScale: it.packScale,
              unit: it.unit,
              confirmed: it.confirmed,
            })),
            { receiptItemId: multiDocBaseA.itemIds[0]!, productKey: "multi-doc-a", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: multiDocBaseB.itemIds[0]!, productKey: "multi-doc-b", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: multiDocCurA.itemIds[0]!, productKey: "multi-doc-a", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
            { receiptItemId: multiDocCurB.itemIds[0]!, productKey: "multi-doc-b", packAtoms: "1", packScale: 0, unit: "piece", confirmed: true },
          ],
        },
      });
      expect(putC2MultiRes.statusCode, putC2MultiRes.body).toBe(200);

      const c2MultiL2Res = await app.inject({
        method: "GET",
        url: "/api/v1/personal-inflation?level=2&view=mine&baseFrom=2025-02-01&baseTo=2025-03-01&currentFrom=2026-02-01&currentTo=2026-03-01&includeTotalChange=false",
        headers: { origin: ORIGIN, cookie: owner.jar.header(), "x-workspace-id": wsId },
      });
      expect(c2MultiL2Res.statusCode, c2MultiL2Res.body).toBe(200);
      const c2MultiL2Body = PersonalInflationResponseSchema.parse(c2MultiL2Res.json());
      const multiA = c2MultiL2Body.contributions.find((c) => c.label === "multi-doc-a");
      const multiB = c2MultiL2Body.contributions.find((c) => c.label === "multi-doc-b");
      expect(multiA).toBeDefined();
      expect(multiB).toBeDefined();
      expect(BigInt(multiA!.baseSpendMinor) + BigInt(multiB!.baseSpendMinor)).toBe(3n);
      expect(BigInt(multiA!.currentSpendMinor) + BigInt(multiB!.currentSpendMinor)).toBe(3n);

      // 8. DELETE /personal-inflation/basket/consent MUST still work even after BOTH personal_inflation & receipts_invoices are disabled!
      await setMods(["household", "investments_net_worth"]);
      const revokeWhileDisabled = await app.inject({
        method: "DELETE",
        url: "/api/v1/personal-inflation/basket/consent",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": wsId,
          "idempotency-key": `revoke-off-${crypto.randomUUID()}`,
        },
      });
      expect(revokeWhileDisabled.statusCode, revokeWhileDisabled.body).toBe(200);
      expect(
        RevokePersonalInflationConsentResponseSchema.parse(
          revokeWhileDisabled.json(),
        ).consentGranted,
      ).toBe(false);
    } finally {
      await app.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("M3v2-35 · Wave C Acceptance Harness (checkWave('C'))", () => {
  it("passes checkWave('C') end-to-end across upgrade 001..028 -> 052, all Wave C modules, epoch revocation, module off/on, and double export/restore round-trip", async () => {
    await checkWave("C");
  }, 180_000);
});
