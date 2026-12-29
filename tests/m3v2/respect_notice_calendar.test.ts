import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import {
  createContract,
  getContractDeadlines,
  updateContract,
} from "../../apps/api/src/contracts.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
  put as putDocument,
} from "../../apps/api/src/documents/store.js";
import { EXPORTABLE_TABLES, exportAll } from "../../apps/api/src/export.js";
import { loadDueWithMeta } from "../../apps/api/src/occurrences.js";
import {
  planRestore,
  RESTORE_SECTIONS,
  restoreArchive,
} from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  buildOpenApiDocument,
  ContractDtoSchema,
  serializeOpenApiDocument,
} from "../../packages/contracts/src/index.js";
import {
  CONTRACT_KINDS,
  type Ctx,
  type Deadline,
  deadline,
  MODULE_CATALOG,
  type Notice,
  RELEASED_MODULES,
  ValidationError,
  validateNoticeWindow,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import {
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { assertM3v2Namespaces, loadWebLocaleNamespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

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

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function flattenStrings(
  obj: Record<string, unknown>,
  prefix = "",
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [ck, cv] of flattenStrings(v as Record<string, unknown>, full)) {
        out.set(ck, cv);
      }
    } else if (typeof v === "string") {
      out.set(full, v);
    } else {
      throw new Error(`Unexpected non-string value at ${full}`);
    }
  }
  return out;
}

function extractPlaceholders(text: string): string[] {
  const matches = text.match(/\{\{[^}]+\}\}/g) ?? [];
  return [...new Set(matches)].sort();
}

describe("M3v2-25 · Pure calendar notice deadline math (deadline & validateNoticeWindow)", () => {
  it("computes leap-year and non-leap-year calendar month clamping, exact days, override precedence, and manual null", () => {
    const leapMonth: Notice = {
      opens: "2028-02-01",
      ends: "2028-03-31",
      count: 1,
      unit: "months",
      override: null,
    };
    expect(deadline(leapMonth)).toBe("2028-02-29");

    const nonLeapMonth: Notice = {
      opens: "2027-02-01",
      ends: "2027-03-31",
      count: 1,
      unit: "months",
      override: null,
    };
    expect(deadline(nonLeapMonth)).toBe("2027-02-28");

    const thirtyDayMonthClamp: Notice = {
      opens: "2028-04-01",
      ends: "2028-05-31",
      count: 1,
      unit: "months",
      override: null,
    };
    expect(deadline(thirtyDayMonthClamp)).toBe("2028-04-30");

    const yearRollover: Notice = {
      opens: "2027-12-01",
      ends: "2028-01-31",
      count: 1,
      unit: "months",
      override: null,
    };
    expect(deadline(yearRollover)).toBe("2027-12-31");

    const thirtyDays: Notice = {
      opens: "2028-02-01",
      ends: "2028-03-31",
      count: 30,
      unit: "days",
      override: null,
    };
    expect(deadline(thirtyDays)).toBe("2028-03-01");

    // Override ALWAYS takes precedence over months, days, and manual
    expect(
      deadline({
        opens: "2028-02-01",
        ends: "2028-03-31",
        count: 1,
        unit: "months",
        override: "2028-02-20",
      }),
    ).toBe("2028-02-20");
    expect(
      deadline({
        opens: "2028-02-01",
        ends: "2028-03-31",
        count: 30,
        unit: "days",
        override: "2028-02-20",
      }),
    ).toBe("2028-02-20");
    expect(
      deadline({
        opens: "2028-02-01",
        ends: "2028-03-31",
        count: 0,
        unit: "manual",
        override: "2028-02-20",
      }),
    ).toBe("2028-02-20");

    // Manual without override returns null
    expect(
      deadline({
        opens: "2028-02-01",
        ends: "2028-03-31",
        count: 0,
        unit: "manual",
        override: null,
      }),
    ).toBeNull();
  });

  it("rejects invalid window ordering and malformed counts cleanly with ValidationError", () => {
    // opens > computed last (2028-03-01 > 2028-02-29)
    expect(() =>
      deadline({
        opens: "2028-03-01",
        ends: "2028-03-31",
        count: 1,
        unit: "months",
        override: null,
      }),
    ).toThrow(ValidationError);

    // override < opens
    expect(() =>
      deadline({
        opens: "2028-02-15",
        ends: "2028-03-31",
        count: 1,
        unit: "months",
        override: "2028-02-10",
      }),
    ).toThrow(ValidationError);

    // override > ends
    expect(() =>
      deadline({
        opens: "2028-02-01",
        ends: "2028-03-31",
        count: 1,
        unit: "months",
        override: "2028-04-01",
      }),
    ).toThrow(ValidationError);

    // opens > ends
    expect(() =>
      deadline({
        opens: "2028-04-01",
        ends: "2028-03-31",
        count: 0,
        unit: "manual",
        override: null,
      }),
    ).toThrow(ValidationError);

    // ends < starts in validateNoticeWindow
    expect(() =>
      validateNoticeWindow({
        startsOn: "2028-04-01",
        endsOn: "2028-03-31",
        noticeOpens: null,
        noticeCount: null,
        noticeUnit: "manual",
        noticeOverride: null,
      }),
    ).toThrow(ValidationError);

    // days/months require endsOn and count >= 1
    expect(() =>
      validateNoticeWindow({
        startsOn: "2028-01-01",
        endsOn: null,
        noticeOpens: "2028-02-01",
        noticeCount: 1,
        noticeUnit: "months",
        noticeOverride: null,
      }),
    ).toThrow(ValidationError);
  });

  it("covers all §13.2 contract kinds plus other", () => {
    expect(CONTRACT_KINDS).toEqual([
      "life_insurance",
      "home_insurance",
      "auto_insurance",
      "telecom",
      "utilities",
      "lease",
      "loyalty",
      "other",
    ]);
  });
});

describe("M3v2-25 · Contracts opt-in release, notice calendar API, links, OCR confirmation, payments, export/restore, OpenAPI & i18n", () => {
  const ORIGIN = "http://localhost:3525";
  const RP_ID = "localhost";

  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let keyring: KekKeyring;
  let docStorageDir: string;
  let docStorage: DocumentStorageBackend;

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(46);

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
    docStorageDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-contracts-test-docs-"),
    );
    docStorage = createDiskStorageBackend(docStorageDir);
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
    if (docStorageDir) {
      await fs.rm(docStorageDir, { recursive: true, force: true });
    }
  }, 60_000);

  function buildAuthOptions(): AuthOptions {
    return {
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
      rpID: RP_ID,
      rpName: "Tresorium",
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      keyring,
      freshAgeSeconds: 300,
      rateLimitEnabled: false,
    };
  }

  async function createApp() {
    return buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      authOptions: buildAuthOptions(),
      keyring,
    });
  }

  async function signUpOwner(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
  ) {
    const email = `${label}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Tr3s0rium!M3v225-${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
      },
      payload: { name: `Owner ${label}`, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(signUpRes.headers));
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { origin: ORIGIN, cookie: jar.header() },
    });
    expect(csrfRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(csrfRes.headers));
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    const wsRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
      [userId],
    );
    const workspaceId = wsRes.rows[0]!.id;

    const scopesRes = await adminPool.query<{
      id: string;
      visibility: "private" | "shared";
      owner_user_id: string;
    }>(
      "SELECT id, visibility, owner_user_id FROM public.scopes WHERE workspace_id = $1::uuid",
      [workspaceId],
    );
    const privateScope = scopesRes.rows.find((s) => s.visibility === "private")!;
    const sharedScope = scopesRes.rows.find((s) => s.visibility === "shared")!;

    return {
      userId,
      email,
      password,
      workspaceId,
      privateScopeId: privateScope.id,
      sharedScopeId: sharedScope.id,
      jar,
      csrfToken,
      ctx: {
        workspace_id: workspaceId,
        user_id: userId,
        role: "owner" as const,
      } satisfies Ctx,
    };
  }

  async function seedReadyDocument(params: {
    workspaceId: string;
    scopeId: string;
    ownerUserId: string;
    visibility: "private" | "shared";
    vendorName: string;
    originalFilename: string;
  }): Promise<string> {
    const minimalPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n",
      "utf8",
    );
    const docId = await withScope(
      {
        workspace_id: params.workspaceId,
        user_id: params.ownerUserId,
        role: "owner",
      },
      async (tx) => {
        const id = await putDocument(
          tx,
          {
            workspace_id: params.workspaceId,
            scope_id: params.scopeId,
            owner_user_id: params.ownerUserId,
            visibility: params.visibility,
          },
          Readable.from(minimalPdf),
          {
            storage: docStorage,
            keyring,
            declaredFilename: params.originalFilename,
            declaredMime: "application/pdf",
            docType: "invoice",
          },
        );
        await tx.client.query(
          `UPDATE public.documents
           SET vendor_name = $2::text
           WHERE id = $1::uuid`,
          [id, params.vendorName],
        );
        return id;
      },
      { pool: appPool },
    );
    return docId;
  }

  it("releases contracts strictly as opt-in in RELEASED_MODULES and enforces 403 MODULE_DISABLED until enabled", async () => {
    expect(RELEASED_MODULES.has("contracts")).toBe(true);
    expect(MODULE_CATALOG.contracts.optIn).toBe(true);
    expect(MODULE_CATALOG.contracts.defaultEnabled).toBe(false);
    expect(MODULE_CATALOG.contracts.requires).toEqual([]);

    const app = await createApp();
    try {
      const owner = await signUpOwner(app, "contracts-optin");

      // Disabled by default -> 403 MODULE_DISABLED
      const listBlocked = await app.inject({
        method: "GET",
        url: "/api/v1/contracts",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(listBlocked.statusCode).toBe(403);
      expect(listBlocked.json()).toMatchObject({ code: "MODULE_DISABLED" });

      const deadlinesBlocked = await app.inject({
        method: "GET",
        url: "/api/v1/contracts/deadlines?from=2028-02-01&to=2028-04-01",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(deadlinesBlocked.statusCode).toBe(403);
      expect(deadlinesBlocked.json()).toMatchObject({ code: "MODULE_DISABLED" });

      const postBlocked = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "contract-blocked-1",
          "content-type": "application/json",
        },
        payload: {
          name: "OC Auto",
          kind: "auto_insurance",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          noticeOpens: "2028-02-01",
          noticeUnit: "months",
          noticeCount: 1,
        },
      });
      expect(postBlocked.statusCode).toBe(403);
      expect(postBlocked.json()).toMatchObject({ code: "MODULE_DISABLED" });

      // Enable ONLY contracts (documents and subscriptions remain disabled!)
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "enable-contracts-only-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["contracts"] },
      });
      expect(enableRes.statusCode).toBe(200);

      // Now contracts works standalone even without documents or subscriptions modules enabled
      const createRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "create-standalone-1",
          "content-type": "application/json",
        },
        payload: {
          name: "Standalone Lease",
          kind: "lease",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          autoRenew: true,
          renewalMinor: "350000",
          renewalCurrency: "PLN",
          noticeOpens: "2028-02-01",
          noticeUnit: "months",
          noticeCount: 1,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json() as {
        contract: { id: string; noticeDeadline: string | null; verified: boolean };
      };
      expect(created.contract.noticeDeadline).toBe("2028-02-29");
      expect(created.contract.verified).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("enforces calendar deadlines, override precedence, manual null, OCR confirmation, decisions, optimistic revision, foreign-scope 404, and contract_payments + flow_occurrences", async () => {
    const app = await createApp();
    try {
      const ownerA = await signUpOwner(app, "contracts-a");
      const ownerB = await signUpOwner(app, "contracts-b");

      // Enable contracts + subscriptions_cards + receipts_invoices + investments_net_worth on A
      const enableA = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "enable-a-1",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: [
            "contracts",
            "subscriptions_cards",
            "receipts_invoices",
            "investments_net_worth",
          ],
        },
      });
      expect(enableA.statusCode).toBe(200);

      // Seed same-scope resources in ownerA private scope & foreign resources in ownerA shared + ownerB private
      const sameScopeDocId = await seedReadyDocument({
        workspaceId: ownerA.workspaceId,
        scopeId: ownerA.privateScopeId,
        ownerUserId: ownerA.userId,
        visibility: "private",
        vendorName: "PZU",
        originalFilename: "polisa-oc-2028.pdf",
      });
      const sharedScopeDocId = await seedReadyDocument({
        workspaceId: ownerA.workspaceId,
        scopeId: ownerA.sharedScopeId,
        ownerUserId: ownerA.userId,
        visibility: "shared",
        vendorName: "Shared Insurer",
        originalFilename: "shared.pdf",
      });
      const foreignWsDocId = await seedReadyDocument({
        workspaceId: ownerB.workspaceId,
        scopeId: ownerB.privateScopeId,
        ownerUserId: ownerB.userId,
        visibility: "private",
        vendorName: "Foreign Insurer",
        originalFilename: "foreign.pdf",
      });

      // Seed same-scope account, property (asset), scheduled_flow, payment_method, subscription
      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "acc-priv-1",
          "content-type": "application/json",
        },
        payload: {
          name: "Private Checking",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "500000",
          openingBalanceOn: "2027-01-01",
        },
      });
      expect(accRes.statusCode).toBe(201);
      const privAccountId = (accRes.json() as { account: { id: string } }).account
        .id;

      const propRes = await app.inject({
        method: "POST",
        url: "/api/v1/assets/properties",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "prop-priv-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          assetKind: "vehicle",
          name: "Family Car",
          currency: "PLN",
          acquiredOn: "2026-01-10",
          acquisitionCostMinor: "8000000",
        },
      });
      expect(propRes.statusCode).toBe(201);
      const privAssetId = (propRes.json() as { property: { id: string } }).property
        .id;

      const pmRes = await app.inject({
        method: "POST",
        url: "/api/v1/payment-methods",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "pm-priv-1",
          "content-type": "application/json",
        },
        payload: {
          accountId: privAccountId,
          label: "Debit Card",
          kind: "physical",
          last4: "4242",
          expiryMonth: "2029-12",
        },
      });
      expect(pmRes.statusCode).toBe(201);
      const pmId = (pmRes.json() as { paymentMethod: { id: string } })
        .paymentMethod.id;

      const subRes = await app.inject({
        method: "POST",
        url: "/api/v1/subscriptions",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "sub-priv-1",
          "content-type": "application/json",
        },
        payload: {
          paymentMethodId: pmId,
          payee: "Orange Fiber",
          label: "Fiber 1Gbps",
          amountMinor: "9900",
          currency: "PLN",
          cadence: "monthly",
          anchorDay: 15,
          nextDueOn: "2028-02-15",
        },
      });
      expect(subRes.statusCode).toBe(201);
      const privSubId = (subRes.json() as { subscription: { id: string } })
        .subscription.id;

      const sfRes = await app.inject({
        method: "POST",
        url: "/api/v1/scheduled-flows",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "sf-priv-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          accountId: privAccountId,
          label: "Auto Insurance Premium",
          kind: "expense",
          amountMinor: "120000",
          currency: "PLN",
          cadence: "yearly",
          startOn: "2027-04-01",
        },
      });
      expect(sfRes.statusCode).toBe(201);
      const privScheduledFlowId = (
        sfRes.json() as { scheduledFlow: { id: string } }
      ).scheduledFlow.id;

      // Foreign-workspace documentId -> 404
      const foreignDocRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "foreign-ws-doc-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "Bad Foreign Doc",
          kind: "auto_insurance",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          noticeOpens: "2028-02-01",
          noticeUnit: "months",
          noticeCount: 1,
          documentId: foreignWsDocId,
        },
      });
      expect(foreignDocRes.statusCode).toBe(404);

      // Cross-scope (shared doc linked to private contract) -> 404
      const crossScopeDocRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "cross-scope-doc-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "Cross Scope Doc",
          kind: "home_insurance",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          noticeOpens: "2028-02-01",
          noticeUnit: "months",
          noticeCount: 1,
          documentId: sharedScopeDocId,
        },
      });
      expect(crossScopeDocRes.statusCode).toBe(404);

      // Invalid window ordering -> 422
      const invalidOrderRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "invalid-order-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "Bad Order",
          kind: "telecom",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          noticeOpens: "2028-03-05",
          noticeUnit: "months",
          noticeCount: 1,
        },
      });
      expect(invalidOrderRes.statusCode).toBe(422);

      // 1. Month clamping contract (2028-03-31 - 1 month -> 2028-02-29) with all 4 same-scope links
      const c1Res = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "c1-months-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "OC/AC PZU 2028",
          provider: "PZU",
          policyNumber: "POL-2028-001",
          kind: "auto_insurance",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          autoRenew: true,
          renewalMinor: "120000",
          renewalCurrency: "PLN",
          noticeOpens: "2028-02-01",
          noticeUnit: "months",
          noticeCount: 1,
          documentId: sameScopeDocId,
          assetId: privAssetId,
          accountId: privAccountId,
          subscriptionId: privSubId,
        },
      });
      expect(c1Res.statusCode).toBe(201);
      const c1 = (
        c1Res.json() as {
          contract: {
            id: string;
            noticeDeadline: string | null;
            calculationMethod: string;
            revision: string;
            document: { id: string; originalFilename: string | null } | null;
          };
        }
      ).contract;
      expect(c1.noticeDeadline).toBe("2028-02-29");
      expect(c1.calculationMethod).toBe("months");
      expect(c1.document?.id).toBe(sameScopeDocId);

      // 2. Days contract (2028-03-31 - 30 days -> 2028-03-01)
      const c2Res = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "c2-days-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "Fiber Contract 30d",
          provider: "Orange",
          kind: "telecom",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          autoRenew: true,
          renewalMinor: "9900",
          renewalCurrency: "PLN",
          noticeOpens: "2028-02-01",
          noticeUnit: "days",
          noticeCount: 30,
        },
      });
      expect(c2Res.statusCode).toBe(201);
      const c2 = (c2Res.json() as { contract: { id: string; noticeDeadline: string | null } }).contract;
      expect(c2.noticeDeadline).toBe("2028-03-01");

      // 3. Override contract (override '2028-02-20' takes precedence over months) + OCR suggestion -> forced verified: false
      const c3Res = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "c3-override-ocr-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "Home Policy OCR",
          kind: "home_insurance",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          autoRenew: true,
          renewalMinor: "65000",
          renewalCurrency: "PLN",
          noticeOpens: "2028-02-01",
          noticeUnit: "months",
          noticeCount: 1,
          noticeOverride: "2028-02-20",
          suggestionSource: "ocr",
          verified: true, // MUST be forced to false for OCR suggestions until human confirmation
        },
      });
      expect(c3Res.statusCode).toBe(201);
      const c3 = (
        c3Res.json() as {
          contract: {
            id: string;
            noticeDeadline: string | null;
            calculationMethod: string;
            verified: boolean;
            suggestionSource: string | null;
            revision: string;
          };
        }
      ).contract;
      expect(c3.noticeDeadline).toBe("2028-02-20");
      expect(c3.calculationMethod).toBe("override");
      expect(c3.verified).toBe(false);
      expect(c3.suggestionSource).toBe("ocr");

      // 4. Manual contract without override -> last: null
      const c4Res = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "c4-manual-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "Complex Energy Tariff",
          kind: "utilities",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          noticeOpens: "2028-02-01",
          noticeUnit: "manual",
        },
      });
      expect(c4Res.statusCode).toBe(201);
      const c4 = (
        c4Res.json() as { contract: { id: string; noticeDeadline: string | null } }
      ).contract;
      expect(c4.noticeDeadline).toBeNull();

      // Verify direct service `getContractDeadlines(tx, view, period)` returns exact CalculationReport<Deadline[]>
      const directReport = await withScope(
        ownerA.ctx,
        (tx) =>
          getContractDeadlines(tx, "all", {
            from: "2028-02-01",
            to: "2028-04-01",
          }),
        { pool: appPool },
      );
      expect(directReport.complete).toBe(false);
      expect(directReport.missing).toContain(`contract:${c3.id}:unverified_suggestion`);
      expect(directReport.missing).toContain(`contract:${c4.id}:manual_deadline_missing`);
      const byId = new Map<string, Deadline>(
        (directReport.value ?? []).map((d) => [d.id, d]),
      );
      expect(byId.get(c1.id)).toEqual({
        id: c1.id,
        opens: "2028-02-01",
        last: "2028-02-29",
        renewal: { minor: 120000n, currency: "PLN" },
      });
      expect(byId.get(c2.id)).toEqual({
        id: c2.id,
        opens: "2028-02-01",
        last: "2028-03-01",
        renewal: { minor: 9900n, currency: "PLN" },
      });
      expect(byId.get(c3.id)).toEqual({
        id: c3.id,
        opens: "2028-02-01",
        last: "2028-02-20",
        renewal: { minor: 65000n, currency: "PLN" },
      });
      expect(byId.get(c4.id)).toEqual({
        id: c4.id,
        opens: "2028-02-01",
        last: null,
        renewal: null,
      });

      // Verify HTTP GET /api/v1/contracts/deadlines
      const httpDeadlines = await app.inject({
        method: "GET",
        url: "/api/v1/contracts/deadlines?view=all&from=2028-02-01&to=2028-04-01",
        headers: { origin: ORIGIN, cookie: ownerA.jar.header() },
      });
      expect(httpDeadlines.statusCode).toBe(200);
      const dlBody = httpDeadlines.json() as {
        report: { value: Array<{ id: string; last: string | null }>; complete: boolean };
        items: Array<{
          contractId: string;
          calculationMethod: string;
          verified: boolean;
          document: { id: string } | null;
        }>;
      };
      expect(dlBody.report.value).toHaveLength(4);
      expect(dlBody.items.find((i) => i.contractId === c1.id)?.document?.id).toBe(
        sameScopeDocId,
      );

      // Confirm OCR suggestion via PATCH + record notice sent & confirmed, verify stale revision -> 409
      const confirmRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/contracts/${c3.id}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "confirm-c3-1",
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: c3.revision,
          verified: true,
          decision: "cancel",
          noticeSentOn: "2028-02-10",
          noticeConfirmedOn: "2028-02-12",
        },
      });
      expect(confirmRes.statusCode).toBe(200);
      const confirmed = confirmRes.json() as {
        contract: {
          verified: boolean;
          decision: string;
          noticeSentOn: string | null;
          noticeConfirmedOn: string | null;
          revision: string;
        };
      };
      expect(confirmed.contract.verified).toBe(true);
      expect(confirmed.contract.decision).toBe("cancel");
      expect(confirmed.contract.noticeSentOn).toBe("2028-02-10");
      expect(confirmed.contract.noticeConfirmedOn).toBe("2028-02-12");
      expect(BigInt(confirmed.contract.revision)).toBe(BigInt(c3.revision) + 1n);

      // Stale revision -> 409 REVISION_CONFLICT
      const stalePatch = await app.inject({
        method: "PATCH",
        url: `/api/v1/contracts/${c3.id}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "stale-c3-1",
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: c3.revision,
          decision: "keep",
        },
      });
      expect(stalePatch.statusCode).toBe(409);
      expect(stalePatch.json()).toMatchObject({ code: "REVISION_CONFLICT" });

      // Create contract_payment linked to scheduled_flow + flow_occurrence referencing contract_payment_id
      const payRes = await app.inject({
        method: "POST",
        url: `/api/v1/contracts/${c1.id}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "pay-c1-1",
          "content-type": "application/json",
        },
        payload: {
          label: "Annual OC/AC installment",
          amountMinor: "120000",
          currency: "PLN",
          cadence: "annual",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          nextDueOn: "2028-03-15",
          scheduledFlowId: privScheduledFlowId,
        },
      });
      expect(payRes.statusCode).toBe(201);
      const paymentId = (payRes.json() as { payment: { id: string } }).payment.id;

      const occRes = await app.inject({
        method: "POST",
        url: "/api/v1/forecast/occurrences",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "occ-cp-1",
          "content-type": "application/json",
        },
        payload: {
          occurrenceKey: `contract:${paymentId}:2028-03-15`,
          dueOn: "2028-03-15",
          amountMinor: "-120000",
          currency: "PLN",
          contractPaymentId: paymentId,
          scheduledFlowId: privScheduledFlowId,
        },
      });
      expect(occRes.statusCode).toBe(201);
      expect(
        (occRes.json() as { occurrence: { contractPaymentId: string | null } })
          .occurrence.contractPaymentId,
      ).toBe(paymentId);

      // Verify loadDueWithMeta returns contractPaymentId
      const resolvedDue = await withScope(
        ownerA.ctx,
        (tx) =>
          loadDueWithMeta(
            tx,
            { workspace_id: ownerA.workspaceId, scope_id: ownerA.privateScopeId },
            { from: "2028-03-01", to: "2028-04-01" },
          ),
        { pool: appPool },
      );
      expect(
        resolvedDue.some((d) => d.contractPaymentId === paymentId),
      ).toBe(true);

      // Export & Restore round-trip + legacy archive backward compatibility
      expect(EXPORTABLE_TABLES.map((t) => t.tableName)).toEqual(
        expect.arrayContaining([
          "contracts",
          "contract_payments",
          "contract_reminders",
        ]),
      );
      const restoreNames = RESTORE_SECTIONS.map((s) => s.tableName);
      expect(restoreNames.indexOf("contracts")).toBeLessThan(
        restoreNames.indexOf("contract_payments"),
      );
      expect(restoreNames.indexOf("contract_payments")).toBeLessThan(
        restoreNames.indexOf("flow_occurrences"),
      );

      // Remove ready document link test obstacle: exportAll needs real document files for ready docs,
      // so test export/restore on a clean workspace with contracts + payments + reminders + flow_occurrences!
      const ownerExp = await signUpOwner(app, "contracts-exp");
      const ownerTarget = await signUpOwner(app, "contracts-target");
      const ownerLegacyTarget = await signUpOwner(app, "contracts-legacy");

      await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: ownerExp.jar.header(),
          "x-csrf-token": ownerExp.csrfToken,
          "idempotency-key": "enable-exp-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["contracts", "subscriptions_cards"] },
      });

      const expCRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: ownerExp.jar.header(),
          "x-csrf-token": ownerExp.csrfToken,
          "idempotency-key": "exp-c-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "Portable Policy",
          provider: "Warta",
          kind: "life_insurance",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          autoRenew: true,
          renewalMinor: "45000",
          renewalCurrency: "PLN",
          noticeOpens: "2028-02-01",
          noticeUnit: "months",
          noticeCount: 1,
        },
      });
      expect(expCRes.statusCode).toBe(201);
      const expContractId = (expCRes.json() as { contract: { id: string } })
        .contract.id;

      const expPayRes = await app.inject({
        method: "POST",
        url: `/api/v1/contracts/${expContractId}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: ownerExp.jar.header(),
          "x-csrf-token": ownerExp.csrfToken,
          "idempotency-key": "exp-pay-1",
          "content-type": "application/json",
        },
        payload: {
          label: "Life premium",
          amountMinor: "45000",
          currency: "PLN",
          cadence: "annual",
          startsOn: "2027-04-01",
          nextDueOn: "2028-03-10",
        },
      });
      expect(expPayRes.statusCode).toBe(201);
      const expPayId = (expPayRes.json() as { payment: { id: string } }).payment
        .id;

      // Also add a scheduled flow + occurrence for legacy test compatibility
      const expSfRes = await app.inject({
        method: "POST",
        url: "/api/v1/scheduled-flows",
        headers: {
          origin: ORIGIN,
          cookie: ownerExp.jar.header(),
          "x-csrf-token": ownerExp.csrfToken,
          "idempotency-key": "exp-sf-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          label: "Legacy Rent Flow",
          kind: "expense",
          amountMinor: "200000",
          currency: "PLN",
          cadence: "monthly",
          startOn: "2028-01-01",
        },
      });
      expect(expSfRes.statusCode).toBe(201);
      const expSfId = (expSfRes.json() as { scheduledFlow: { id: string } })
        .scheduledFlow.id;

      const expOcc1 = await app.inject({
        method: "POST",
        url: "/api/v1/forecast/occurrences",
        headers: {
          origin: ORIGIN,
          cookie: ownerExp.jar.header(),
          "x-csrf-token": ownerExp.csrfToken,
          "idempotency-key": "exp-occ-1",
          "content-type": "application/json",
        },
        payload: {
          occurrenceKey: `contract:${expPayId}:2028-03-10`,
          dueOn: "2028-03-10",
          amountMinor: "-45000",
          currency: "PLN",
          contractPaymentId: expPayId,
        },
      });
      expect(expOcc1.statusCode).toBe(201);

      const expOcc2 = await app.inject({
        method: "POST",
        url: "/api/v1/forecast/occurrences",
        headers: {
          origin: ORIGIN,
          cookie: ownerExp.jar.header(),
          "x-csrf-token": ownerExp.csrfToken,
          "idempotency-key": "exp-occ-2",
          "content-type": "application/json",
        },
        payload: {
          occurrenceKey: `sf:${expSfId}:2028-03-01`,
          dueOn: "2028-03-01",
          amountMinor: "-200000",
          currency: "PLN",
          scheduledFlowId: expSfId,
        },
      });
      expect(expOcc2.statusCode).toBe(201);

      // Seed a contract_reminder row so round-trip verifies contract_reminders too
      await withScope(
        ownerExp.ctx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.contract_reminders (
               workspace_id, scope_id, owner_user_id, visibility,
               contract_id, contract_revision, window_key, kind,
               offset_days, target_day, remind_on, status
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 1, 'last:2028-02-29', 'last',
               30, '2028-02-29', '2028-01-30', 'scheduled'
             )`,
            [
              ownerExp.workspaceId,
              ownerExp.privateScopeId,
              ownerExp.userId,
              expContractId,
            ],
          );
        },
        { pool: appPool },
      );

      const exportedZip = await collectZipBytes(
        exportAll(ownerExp.ctx, {
          view: "all",
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: docStorage,
        }),
      );

      const plan = await planRestore(ownerTarget.ctx, exportedZip, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        keyring,
        documentStorage: docStorage,
      });
      expect(plan.counts.contracts).toBe(1);
      expect(plan.counts.contract_payments).toBe(1);
      expect(plan.counts.contract_reminders).toBe(1);
      expect(plan.counts.flow_occurrences).toBe(2);

      await withScope(
        ownerTarget.ctx,
        (tx) =>
          restoreArchive(tx, ownerTarget.ctx, exportedZip, plan.digest, {
            pool: appPool,
            bootstrapDb: bootstrapPool,
            keyring,
            documentStorage: docStorage,
          }),
        { pool: appPool },
      );

      const restoredDeadlines = await withScope(
        ownerTarget.ctx,
        (tx) =>
          getContractDeadlines(tx, "all", {
            from: "2028-02-01",
            to: "2028-04-01",
          }),
        { pool: appPool },
      );
      expect(restoredDeadlines.value).toHaveLength(1);
      expect(restoredDeadlines.value![0]!.last).toBe("2028-02-29");
      expect(restoredDeadlines.value![0]!.renewal).toEqual({
        minor: 45000n,
        currency: "PLN",
      });

      // Legacy backward compatibility: remove contracts*, keep only scheduled_flow occurrence without contract_payment_id column
      const zipReader = new ZipReader(new Uint8ArrayReader(exportedZip));
      const entries = await zipReader.getEntries();
      const entryBytes = new Map<string, Uint8Array>();
      for (const entry of entries) {
        if (entry.directory) continue;
        const w = new Uint8ArrayWriter();
        const data = await entry.getData!(w);
        entryBytes.set(entry.filename, data);
      }
      await zipReader.close();

      const legacyManifest = JSON.parse(
        Buffer.from(entryBytes.get("manifest.json")!).toString("utf8"),
      ) as {
        files: Array<{ path: string; sha256: string; bytes: number; rows: number }>;
        wealth?: { extensions?: { m3v2?: { sections?: string[] } } };
      };
      const droppedTables = new Set([
        "contracts",
        "contract_payments",
        "contract_reminders",
      ]);
      const occRows = JSON.parse(
        Buffer.from(entryBytes.get("flow_occurrences.json")!).toString("utf8"),
      ) as Array<Record<string, unknown>>;
      const legacyOccRows = occRows
        .filter((r) => r.scheduled_flow_id !== null)
        .map((r) => {
          const clone = { ...r };
          delete clone.contract_payment_id;
          return clone;
        });
      const legacyOccBytes = new Uint8Array(
        Buffer.from(`${JSON.stringify(legacyOccRows, null, 2)}\n`, "utf8"),
      );
      entryBytes.set("flow_occurrences.json", legacyOccBytes);

      legacyManifest.files = legacyManifest.files
        .filter((f) => {
          const base = f.path.replace(/\.(?:json|csv)$/, "");
          return !droppedTables.has(base);
        })
        .map((f) => {
          if (f.path === "flow_occurrences.json") {
            return {
              ...f,
              sha256: sha256Hex(legacyOccBytes),
              bytes: legacyOccBytes.byteLength,
              rows: legacyOccRows.length,
            };
          }
          return f;
        });
      if (legacyManifest.wealth?.extensions?.m3v2?.sections) {
        legacyManifest.wealth.extensions.m3v2.sections =
          legacyManifest.wealth.extensions.m3v2.sections.filter(
            (s) => !droppedTables.has(s),
          );
      }

      const legacyWriter = new ZipWriter(new Uint8ArrayWriter());
      for (const [name, bytes] of entryBytes.entries()) {
        const base = name.replace(/\.(?:json|csv)$/, "");
        if (droppedTables.has(base)) continue;
        if (name === "manifest.json") continue;
        await legacyWriter.add(name, new Uint8ArrayReader(bytes));
      }
      const legacyManifestBytes = new Uint8Array(
        Buffer.from(`${JSON.stringify(legacyManifest, null, 2)}\n`, "utf8"),
      );
      await legacyWriter.add(
        "manifest.json",
        new Uint8ArrayReader(legacyManifestBytes),
      );
      const legacyZip = await legacyWriter.close();

      const legacyPlan = await planRestore(ownerLegacyTarget.ctx, legacyZip, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        keyring,
        documentStorage: docStorage,
      });
      expect(legacyPlan.counts.flow_occurrences).toBe(1);
      await withScope(
        ownerLegacyTarget.ctx,
        (tx) =>
          restoreArchive(tx, ownerLegacyTarget.ctx, legacyZip, legacyPlan.digest, {
            pool: appPool,
            bootstrapDb: bootstrapPool,
            keyring,
            documentStorage: docStorage,
          }),
        { pool: appPool },
      );

      const legacyOccCheck = await withScope(
        ownerLegacyTarget.ctx,
        (tx) =>
          tx.client.query<{ contract_payment_id: string | null }>(
            "SELECT contract_payment_id FROM public.flow_occurrences",
          ),
        { pool: appPool },
      );
      expect(legacyOccCheck.rows).toEqual([{ contract_payment_id: null }]);
    } finally {
      await app.close();
    }
  }, 60_000);

  async function enableModules(
    app: Awaited<ReturnType<typeof buildServer>>,
    owner: Awaited<ReturnType<typeof signUpOwner>>,
    enabledModules: readonly string[],
  ): Promise<void> {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": `enable-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { enabledModules },
    });
    expect(res.statusCode).toBe(200);
  }

  it("enforces review regressions: I1 OCR re-verification, I2 scheduled_flow delete detachment, I3 standalone contract occurrence create/match, I5 restore validation, and M4 whitespace normalization", async () => {
    const app = await createApp();
    try {
      // 1. I1 + M4: OCR re-suggestion resets verified=false even with same suggestionSource or verified:true in same PATCH
      const ownerI1 = await signUpOwner(app, "contracts-reg-i1");
      await enableModules(app, ownerI1, ["contracts"]);

      // M4: service-level createContract & updateContract normalize whitespace-only provider/policyNumber to null
      const normalizedCreated = await withScope(
        ownerI1.ctx,
        (tx) =>
          createContract(tx, ownerI1.ctx, {
            visibility: "private",
            name: "OCR Re-check Policy",
            provider: "   ",
            policyNumber: "\t  ",
            kind: "auto_insurance",
            startsOn: "2027-04-01",
            endsOn: "2028-03-31",
            noticeUnit: "months",
            noticeCount: 1,
            suggestionSource: "ocr",
            verified: true,
          }),
        { pool: appPool },
      );
      expect(normalizedCreated.provider).toBeNull();
      expect(normalizedCreated.policyNumber).toBeNull();
      expect(normalizedCreated.verified).toBe(false);
      expect(normalizedCreated.suggestionSource).toBe("ocr");

      // Repro 2: PATCH sending { suggestionSource: "ocr", verified: true } MUST stay verified=false
      const bypassAttempt = await app.inject({
        method: "PATCH",
        url: `/api/v1/contracts/${normalizedCreated.id}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerI1.jar.header(),
          "x-csrf-token": ownerI1.csrfToken,
          "idempotency-key": "reg-i1-repro2",
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: normalizedCreated.revision,
          suggestionSource: "ocr",
          verified: true,
        },
      });
      expect(bypassAttempt.statusCode).toBe(200);
      const afterBypass = (
        bypassAttempt.json() as {
          contract: { verified: boolean; revision: string };
        }
      ).contract;
      expect(afterBypass.verified).toBe(false);

      // Human confirms separately (without suggestionSource) -> verified=true
      const humanConfirm = await app.inject({
        method: "PATCH",
        url: `/api/v1/contracts/${normalizedCreated.id}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerI1.jar.header(),
          "x-csrf-token": ownerI1.csrfToken,
          "idempotency-key": "reg-i1-confirm",
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: afterBypass.revision,
          verified: true,
        },
      });
      expect(humanConfirm.statusCode).toBe(200);
      const afterConfirm = (
        humanConfirm.json() as {
          contract: { verified: boolean; revision: string };
        }
      ).contract;
      expect(afterConfirm.verified).toBe(true);

      // Repro 1: Fresh OCR pass with SAME suggestionSource ("ocr") resets verified=false
      const secondOcrPass = await app.inject({
        method: "PATCH",
        url: `/api/v1/contracts/${normalizedCreated.id}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerI1.jar.header(),
          "x-csrf-token": ownerI1.csrfToken,
          "idempotency-key": "reg-i1-repro1",
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: afterConfirm.revision,
          endsOn: "2028-04-30",
          suggestionSource: "ocr",
        },
      });
      expect(secondOcrPass.statusCode).toBe(200);
      const afterSecondOcr = (
        secondOcrPass.json() as {
          contract: { verified: boolean; revision: string };
        }
      ).contract;
      expect(afterSecondOcr.verified).toBe(false);

      // M4: service-level updateContract normalizes whitespace-only provider/policyNumber to null
      const afterWsUpdate = await withScope(
        ownerI1.ctx,
        (tx) =>
          updateContract(tx, normalizedCreated.id, {
            expectedRevision: afterSecondOcr.revision,
            provider: "  ",
            policyNumber: " ",
          }),
        { pool: appPool },
      );
      expect(afterWsUpdate.provider).toBeNull();
      expect(afterWsUpdate.policyNumber).toBeNull();

      // 2. I3: Standalone contracts (subscriptions_cards DISABLED) can create + match contract-payment-only occurrences via HTTP
      const accI3Res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: ownerI1.jar.header(),
          "x-csrf-token": ownerI1.csrfToken,
          "idempotency-key": "reg-i3-acc",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "Standalone Contracts Checking",
          kind: "checking",
          currency: "PLN",
          openingBalanceMinor: "500000",
          openingBalanceOn: "2027-01-01",
        },
      });
      expect(accI3Res.statusCode).toBe(201);
      const accI3Id = (accI3Res.json() as { account: { id: string } }).account.id;

      const txI3Res = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin: ORIGIN,
          cookie: ownerI1.jar.header(),
          "x-csrf-token": ownerI1.csrfToken,
          "idempotency-key": "reg-i3-tx",
          "content-type": "application/json",
        },
        payload: {
          accountId: accI3Id,
          bookedOn: "2028-04-01",
          amountMinor: "-45000",
          payee: "Insurer",
          title: "Annual Premium",
        },
      });
      expect(txI3Res.statusCode).toBe(201);
      const txI3Id = (txI3Res.json() as { transaction: { id: string } })
        .transaction.id;

      const payI3Res = await app.inject({
        method: "POST",
        url: `/api/v1/contracts/${normalizedCreated.id}/payments`,
        headers: {
          origin: ORIGIN,
          cookie: ownerI1.jar.header(),
          "x-csrf-token": ownerI1.csrfToken,
          "idempotency-key": "reg-i3-pay",
          "content-type": "application/json",
        },
        payload: {
          label: "Standalone Premium",
          amountMinor: "45000",
          currency: "PLN",
          cadence: "annual",
          startsOn: "2027-04-01",
          nextDueOn: "2028-04-01",
        },
      });
      expect(payI3Res.statusCode).toBe(201);
      const payI3Id = (payI3Res.json() as { payment: { id: string } }).payment.id;

      // Creating contract-payment-only flow_occurrence succeeds while subscriptions_cards is DISABLED
      const occI3Res = await app.inject({
        method: "POST",
        url: "/api/v1/forecast/occurrences",
        headers: {
          origin: ORIGIN,
          cookie: ownerI1.jar.header(),
          "x-csrf-token": ownerI1.csrfToken,
          "idempotency-key": "reg-i3-occ",
          "content-type": "application/json",
        },
        payload: {
          occurrenceKey: "contract:standalone:2028-04-01",
          dueOn: "2028-04-01",
          amountMinor: "-45000",
          currency: "PLN",
          contractPaymentId: payI3Id,
        },
      });
      expect(occI3Res.statusCode).toBe(201);
      const occI3 = (
        occI3Res.json() as {
          occurrence: {
            id: string;
            contractPaymentId: string | null;
            revision: string;
          };
        }
      ).occurrence;
      expect(occI3.contractPaymentId).toBe(payI3Id);

      // Matching contract-payment-only flow_occurrence succeeds while subscriptions_cards is DISABLED
      const matchI3Res = await app.inject({
        method: "POST",
        url: `/api/v1/forecast/occurrences/${occI3.id}/match`,
        headers: {
          origin: ORIGIN,
          cookie: ownerI1.jar.header(),
          "x-csrf-token": ownerI1.csrfToken,
          "idempotency-key": "reg-i3-match",
          "content-type": "application/json",
        },
        payload: {
          transactionId: txI3Id,
          revision: occI3.revision,
        },
      });
      expect(matchI3Res.statusCode).toBe(200);
      expect(
        (matchI3Res.json() as { occurrence: { state: string; contractPaymentId: string | null } })
          .occurrence,
      ).toMatchObject({
        state: "paid",
        contractPaymentId: payI3Id,
      });

      // Non-contract occurrence creation STILL blocked with 403 MODULE_DISABLED when subscriptions_cards is disabled
      const blockedOccRes = await app.inject({
        method: "POST",
        url: "/api/v1/forecast/occurrences",
        headers: {
          origin: ORIGIN,
          cookie: ownerI1.jar.header(),
          "x-csrf-token": ownerI1.csrfToken,
          "idempotency-key": "reg-i3-blocked",
          "content-type": "application/json",
        },
        payload: {
          occurrenceKey: "sf:blocked:2028-04-01",
          dueOn: "2028-04-01",
          amountMinor: "-1000",
          currency: "PLN",
          scheduledFlowId: crypto.randomUUID(),
        },
      });
      expect(blockedOccRes.statusCode).toBe(403);
      expect((blockedOccRes.json() as { code: string }).code).toBe(
        "MODULE_DISABLED",
      );

      // 3. I2: DELETE /api/v1/scheduled-flows/:id detaches linked contract_payments & preserves shared flow_occurrence
      const ownerI2 = await signUpOwner(app, "contracts-reg-i2");
      await enableModules(app, ownerI2, ["contracts", "subscriptions_cards"]);

      const accI2Res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: {
          origin: ORIGIN,
          cookie: ownerI2.jar.header(),
          "x-csrf-token": ownerI2.csrfToken,
          "idempotency-key": "reg-i2-acc",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "Shared Flow Checking",
          kind: "checking",
          currency: "PLN",
          openingBalanceMinor: "200000",
          openingBalanceOn: "2027-01-01",
        },
      });
      expect(accI2Res.statusCode).toBe(201);
      const accI2Id = (accI2Res.json() as { account: { id: string } }).account.id;

      const sfI2Res = await app.inject({
        method: "POST",
        url: "/api/v1/scheduled-flows",
        headers: {
          origin: ORIGIN,
          cookie: ownerI2.jar.header(),
          "x-csrf-token": ownerI2.csrfToken,
          "idempotency-key": "reg-i2-sf",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          accountId: accI2Id,
          kind: "expense",
          label: "Linked Insurance Flow",
          amountMinor: "36000",
          currency: "PLN",
          cadence: "yearly",
          anchorDay: 1,
          startOn: "2028-01-01",
        },
      });
      expect(sfI2Res.statusCode).toBe(201);
      const sfI2Id = (
        sfI2Res.json() as { scheduledFlow: { id: string } }
      ).scheduledFlow.id;

      const contractI2Res = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: ownerI2.jar.header(),
          "x-csrf-token": ownerI2.csrfToken,
          "idempotency-key": "reg-i2-contract",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "Detached SF Policy",
          kind: "home_insurance",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          noticeUnit: "months",
          noticeCount: 1,
          payments: [
            {
              label: "Linked Premium",
              amountMinor: "36000",
              currency: "PLN",
              cadence: "annual",
              startsOn: "2027-04-01",
              nextDueOn: "2028-04-01",
              scheduledFlowId: sfI2Id,
            },
          ],
        },
      });
      expect(contractI2Res.statusCode).toBe(201);
      const payI2Id = (
        contractI2Res.json() as {
          contract: { payments: Array<{ id: string }> };
        }
      ).contract.payments[0]!.id;

      // Create shared flow_occurrence linking BOTH scheduledFlowId AND contractPaymentId
      const sharedOccRes = await app.inject({
        method: "POST",
        url: "/api/v1/forecast/occurrences",
        headers: {
          origin: ORIGIN,
          cookie: ownerI2.jar.header(),
          "x-csrf-token": ownerI2.csrfToken,
          "idempotency-key": "reg-i2-occ",
          "content-type": "application/json",
        },
        payload: {
          occurrenceKey: "shared:sf-cp:2028-04-01",
          dueOn: "2028-04-01",
          amountMinor: "-36000",
          currency: "PLN",
          scheduledFlowId: sfI2Id,
          contractPaymentId: payI2Id,
        },
      });
      expect(sharedOccRes.statusCode).toBe(201);
      const sharedOccId = (
        sharedOccRes.json() as { occurrence: { id: string } }
      ).occurrence.id;

      // DELETE scheduled_flow -> 204, detaches contract_payment & preserves shared flow_occurrence
      const delSfRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/scheduled-flows/${sfI2Id}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerI2.jar.header(),
          "x-csrf-token": ownerI2.csrfToken,
          "idempotency-key": "reg-i2-del-sf",
        },
      });
      expect(delSfRes.statusCode).toBe(204);

      const postDeleteState = await withScope(
        ownerI2.ctx,
        async (tx) => {
          const cp = await tx.client.query<{
            scheduled_flow_id: string | null;
          }>(
            "SELECT scheduled_flow_id FROM public.contract_payments WHERE id = $1::uuid",
            [payI2Id],
          );
          const occ = await tx.client.query<{
            scheduled_flow_id: string | null;
            contract_payment_id: string | null;
          }>(
            "SELECT scheduled_flow_id, contract_payment_id FROM public.flow_occurrences WHERE id = $1::uuid",
            [sharedOccId],
          );
          return { cp: cp.rows[0], occ: occ.rows[0] };
        },
        { pool: appPool },
      );
      expect(postDeleteState.cp).toEqual({ scheduled_flow_id: null });
      expect(postDeleteState.occ).toEqual({
        scheduled_flow_id: null,
        contract_payment_id: payI2Id,
      });

      // 4. I5: planRestore rejects malformed contract & contract_reminder archives before commit
      const ownerI5Src = await signUpOwner(app, "contracts-reg-i5-src");
      const ownerI5Target = await signUpOwner(app, "contracts-reg-i5-dst");
      await enableModules(app, ownerI5Src, ["contracts"]);

      const i5ContractRes = await app.inject({
        method: "POST",
        url: "/api/v1/contracts",
        headers: {
          origin: ORIGIN,
          cookie: ownerI5Src.jar.header(),
          "x-csrf-token": ownerI5Src.csrfToken,
          "idempotency-key": "reg-i5-contract",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          name: "Restore Invariant Policy",
          kind: "lease",
          startsOn: "2027-04-01",
          endsOn: "2028-03-31",
          noticeUnit: "manual",
        },
      });
      expect(i5ContractRes.statusCode).toBe(201);
      const i5ContractId = (
        i5ContractRes.json() as { contract: { id: string } }
      ).contract.id;

      await withScope(
        ownerI5Src.ctx,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.contract_reminders (
               workspace_id, scope_id, owner_user_id, visibility,
               contract_id, contract_revision, window_key, kind, offset_days,
               target_day, remind_on, status
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               $4::uuid, 1, '2028-02-01..2028-02-29', 'last', 30,
               '2028-02-29', '2028-01-30', 'scheduled'
             )`,
            [
              ownerI5Src.workspaceId,
              ownerI5Src.privateScopeId,
              ownerI5Src.userId,
              i5ContractId,
            ],
          );
        },
        { pool: appPool },
      );

      const baseZip = await collectZipBytes(
        exportAll(ownerI5Src.ctx, {
          view: "all",
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: docStorage,
        }),
      );

      const mutateTableInZip = async (
        tableFile: string,
        mutateRows: (
          rows: Array<Record<string, unknown>>,
        ) => Array<Record<string, unknown>>,
      ): Promise<Uint8Array> => {
        const reader = new ZipReader(new Uint8ArrayReader(baseZip));
        const entries = await reader.getEntries();
        const map = new Map<string, Uint8Array>();
        for (const entry of entries) {
          if (entry.directory) continue;
          const bytes = await entry.getData!(new Uint8ArrayWriter());
          map.set(entry.filename, bytes);
        }
        await reader.close();

        const rows = JSON.parse(
          Buffer.from(map.get(tableFile)!).toString("utf8"),
        ) as Array<Record<string, unknown>>;
        const mutated = mutateRows(rows);
        const mutatedBytes = new Uint8Array(
          Buffer.from(`${JSON.stringify(mutated, null, 2)}\n`, "utf8"),
        );
        map.set(tableFile, mutatedBytes);

        const manifest = JSON.parse(
          Buffer.from(map.get("manifest.json")!).toString("utf8"),
        ) as {
          files: Array<{
            path: string;
            sha256: string;
            bytes: number;
            rows: number;
          }>;
        };
        manifest.files = manifest.files.map((f) =>
          f.path === tableFile
            ? {
                ...f,
                sha256: sha256Hex(mutatedBytes),
                bytes: mutatedBytes.byteLength,
                rows: mutated.length,
              }
            : f,
        );

        const writer = new ZipWriter(new Uint8ArrayWriter());
        for (const [fname, fbytes] of map.entries()) {
          if (fname === "manifest.json") continue;
          await writer.add(fname, new Uint8ArrayReader(fbytes));
        }
        await writer.add(
          "manifest.json",
          new Uint8ArrayReader(
            new Uint8Array(
              Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
            ),
          ),
        );
        return writer.close();
      };

      // Case A: manual notice_unit with notice_count: 0 rejected
      const badManualZip = await mutateTableInZip("contracts.json", (rows) =>
        rows.map((r) => ({ ...r, notice_unit: "manual", notice_count: 0 })),
      );
      await expect(
        planRestore(ownerI5Target.ctx, badManualZip, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: docStorage,
        }),
      ).rejects.toMatchObject({ code: "ARCHIVE_INVALID_CONTRACT" });

      // Case B: invalid suggestion_source rejected
      const badSuggestionZip = await mutateTableInZip("contracts.json", (rows) =>
        rows.map((r) => ({ ...r, suggestion_source: "magic" })),
      );
      await expect(
        planRestore(ownerI5Target.ctx, badSuggestionZip, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: docStorage,
        }),
      ).rejects.toMatchObject({ code: "ARCHIVE_INVALID_CONTRACT" });

      // Case C: contract_reminders status='sent' with sent_at=null rejected
      const badReminderTsZip = await mutateTableInZip(
        "contract_reminders.json",
        (rows) => rows.map((r) => ({ ...r, status: "sent", sent_at: null })),
      );
      await expect(
        planRestore(ownerI5Target.ctx, badReminderTsZip, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: docStorage,
        }),
      ).rejects.toMatchObject({ code: "ARCHIVE_INVALID_CONTRACT_REMINDER" });

      // Case D: duplicate active (non-cancelled) alert key across revisions rejected
      const dupActiveReminderZip = await mutateTableInZip(
        "contract_reminders.json",
        (rows) => [
          ...rows,
          {
            ...rows[0]!,
            id: crypto.randomUUID(),
            contract_revision: "2",
          },
        ],
      );
      await expect(
        planRestore(ownerI5Target.ctx, dupActiveReminderZip, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: docStorage,
        }),
      ).rejects.toMatchObject({ code: "ARCHIVE_INVALID_CONTRACT_REMINDER" });

      // I6: Complete planRestore validation parity (blank contract name, revision 0,
      // lowercase renewal_currency, null reminder offset, sourceless flow_occurrence)
      const blankNameZip = await mutateTableInZip("contracts.json", (rows) =>
        rows.map((r) => ({ ...r, name: "   " })),
      );
      await expect(
        planRestore(ownerI5Target.ctx, blankNameZip, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: docStorage,
        }),
      ).rejects.toMatchObject({ code: "ARCHIVE_INVALID_CONTRACT" });

      const zeroRevContractZip = await mutateTableInZip(
        "contracts.json",
        (rows) => rows.map((r) => ({ ...r, revision: "0" })),
      );
      await expect(
        planRestore(ownerI5Target.ctx, zeroRevContractZip, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: docStorage,
        }),
      ).rejects.toMatchObject({ code: "ARCHIVE_INVALID_CONTRACT" });

      const lowerCcyZip = await mutateTableInZip("contracts.json", (rows) =>
        rows.map((r) => ({
          ...r,
          renewal_minor: "5000",
          renewal_currency: "pln",
        })),
      );
      await expect(
        planRestore(ownerI5Target.ctx, lowerCcyZip, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: docStorage,
        }),
      ).rejects.toMatchObject({ code: "ARCHIVE_INVALID_CONTRACT" });

      const nullOffsetZip = await mutateTableInZip("contracts.json", (rows) =>
        rows.map((r) => ({ ...r, reminder_open_offsets: [null] })),
      );
      await expect(
        planRestore(ownerI5Target.ctx, nullOffsetZip, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: docStorage,
        }),
      ).rejects.toBeInstanceOf(ValidationError);

      const zeroRevRemZip = await mutateTableInZip(
        "contract_reminders.json",
        (rows) => rows.map((r) => ({ ...r, revision: "0" })),
      );
      await expect(
        planRestore(ownerI5Target.ctx, zeroRevRemZip, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: docStorage,
        }),
      ).rejects.toMatchObject({ code: "ARCHIVE_INVALID_CONTRACT_REMINDER" });

      const sourcelessFlowOccZip = await mutateTableInZip(
        "flow_occurrences.json",
        () => [
          {
            id: crypto.randomUUID(),
            workspace_id: ownerI5Src.workspaceId,
            scope_id: ownerI5Src.privateScopeId,
            owner_user_id: ownerI5Src.userId,
            visibility: "private",
            occurrence_key: "sourceless:2028-04-01",
            due_on: "2028-04-01",
            amount_minor: "-1000",
            currency: "PLN",
            state: "planned",
            scheduled_flow_id: null,
            subscription_id: null,
            loan_id: null,
            oki_statement_id: null,
            oki_tax_year: null,
            contract_payment_id: null,
            transaction_id: null,
            created_at: "2027-04-01T00:00:00.000Z",
            updated_at: "2027-04-01T00:00:00.000Z",
            revision: "1",
          },
        ],
      );
      await expect(
        planRestore(ownerI5Target.ctx, sourcelessFlowOccZip, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: docStorage,
        }),
      ).rejects.toMatchObject({ code: "ARCHIVE_INVALID_FLOW_OCCURRENCE" });

      // I7: 240-char subscription payee passes ContractDtoSchema cleanly
      const payee240 = "P".repeat(240);
      const parsedContractWithLongPayee = ContractDtoSchema.parse({
        id: crypto.randomUUID(),
        workspaceId: ownerI5Src.workspaceId,
        scopeId: ownerI5Src.privateScopeId,
        ownerUserId: ownerI5Src.userId,
        visibility: "private",
        name: "Long Payee Telecom",
        provider: "Carrier",
        policyNumber: null,
        kind: "telecom",
        startsOn: "2027-01-01",
        endsOn: "2028-01-01",
        autoRenew: true,
        renewalMinor: null,
        renewalCurrency: null,
        noticeOpens: null,
        noticeCount: 1,
        noticeUnit: "months",
        noticeOverride: null,
        noticeDeadline: "2027-12-01",
        calculationMethod: "months",
        noticeSentOn: null,
        noticeConfirmedOn: null,
        decision: "undecided",
        verified: true,
        suggestionSource: null,
        reminderOpenOffsets: [45],
        reminderLastOffsets: [30, 7, 0],
        documentId: null,
        assetId: null,
        accountId: null,
        subscriptionId: crypto.randomUUID(),
        notes: null,
        archivedAt: null,
        createdAt: "2027-01-01T00:00:00.000Z",
        updatedAt: "2027-01-01T00:00:00.000Z",
        revision: "1",
        document: null,
        asset: null,
        account: null,
        subscription: {
          id: crypto.randomUUID(),
          label: "Fiber Plan",
          payee: payee240,
          status: "active",
        },
        payments: [],
        reminders: [],
      });
      expect(parsedContractWithLongPayee.subscription?.payee).toHaveLength(240);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("maintains OpenAPI parity and EN/PL i18n parity for contracts namespace", async () => {
    // 1. i18n parity
    expect(() => assertM3v2Namespaces()).not.toThrow();
    const enNs = loadWebLocaleNamespaces("en");
    const plNs = loadWebLocaleNamespaces("pl");
    const enFlat = flattenStrings(enNs.contracts);
    const plFlat = flattenStrings(plNs.contracts);
    expect([...plFlat.keys()].sort()).toEqual([...enFlat.keys()].sort());
    for (const [key, enVal] of enFlat.entries()) {
      expect(extractPlaceholders(plFlat.get(key)!)).toEqual(
        extractPlaceholders(enVal),
      );
    }

    // 2. OpenAPI static vs committed openapi.json parity
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const committedSpec = await fs.readFile(
      path.join(repoRoot, "packages/contracts/openapi.json"),
      "utf8",
    );
    const generatedSpec = serializeOpenApiDocument(buildOpenApiDocument());
    expect(generatedSpec).toBe(committedSpec);

    const parsedDoc = JSON.parse(generatedSpec) as {
      paths: Record<string, Record<string, unknown>>;
    };
    expect(parsedDoc.paths["/api/v1/contracts"]?.get).toBeDefined();
    expect(parsedDoc.paths["/api/v1/contracts"]?.post).toBeDefined();
    expect(parsedDoc.paths["/api/v1/contracts/{id}"]?.patch).toBeDefined();
    expect(parsedDoc.paths["/api/v1/contracts/deadlines"]?.get).toBeDefined();
    expect(parsedDoc.paths["/api/v1/contracts/{id}/payments"]?.post).toBeDefined();
    expect(
      parsedDoc.paths["/api/v1/contracts/{id}/payments/{paymentId}"]?.delete,
    ).toBeDefined();
  });
});
