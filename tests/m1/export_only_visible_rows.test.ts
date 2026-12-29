import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import {
  TextWriter,
  Uint8ArrayReader,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { parse as parseCsv } from "../../packages/imports/node_modules/csv-parse/lib/sync.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeAuditPool,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import { closeBootstrapPool } from "../../apps/api/src/bootstrap.js";
import {
  EXPORT_EXCLUDED_TABLES,
  EXPORTABLE_TABLES,
  exportAll,
  neutralizeCsvCell,
} from "../../apps/api/src/export.js";
import {
  buildServer,
  getRegisteredHttpRoutes,
} from "../../apps/api/src/server.js";
import { createKeyring, rotateScopeDek } from "../../apps/api/src/vault.js";
import {
  buildOpenApiDocument,
  serializeOpenApiDocument,
} from "../../packages/contracts/src/openapi.js";
import { UnauthorizedError } from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import exportFixture from "../fixtures/export.json";
import { createTestDatabase, type TestDatabase } from "../pg.js";

function extractSetCookies(
  raw: string | string[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
    const first = entry.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    map.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return map;
}

function toCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function collectAsyncIterable(
  iterable: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function unzipAllEntries(
  zipBytes: Uint8Array,
): Promise<Map<string, { readonly bytes: Uint8Array; readonly text: string }>> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    const out = new Map<
      string,
      { readonly bytes: Uint8Array; readonly text: string }
    >();
    for (const entry of entries) {
      if (entry.directory) continue;
      if (!entry.getData) continue;
      const text = await entry.getData(new TextWriter());
      const bytes = new Uint8Array(Buffer.from(text, "utf8"));
      out.set(entry.filename, { bytes, text });
    }
    return out;
  } finally {
    await reader.close();
  }
}

function collectAllIdsFromEntries(
  entries: Map<string, { readonly bytes: Uint8Array; readonly text: string }>,
): Set<string> {
  const ids = new Set<string>();
  for (const [filename, content] of entries.entries()) {
    if (filename.endsWith(".json") && filename !== "manifest.json") {
      const rows = JSON.parse(content.text) as Array<Record<string, unknown>>;
      for (const row of rows) {
        if (typeof row.id === "string") {
          ids.add(row.id);
        }
      }
    } else if (filename.endsWith(".csv")) {
      const records = parseCsv(content.text, {
        columns: true,
        skip_empty_lines: true,
      }) as Array<Record<string, string>>;
      for (const rec of records) {
        if (typeof rec.id === "string" && rec.id.length > 0) {
          ids.add(rec.id);
        }
      }
    }
  }
  return ids;
}

function assertStrictOpenApi30Compliance(
  node: unknown,
  currentPath = "$",
): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      assertStrictOpenApi30Compliance(node[i], `${currentPath}[${i}]`);
    }
    return;
  }

  const obj = node as Record<string, unknown>;
  const forbidden31Keys = [
    "$schema",
    "$defs",
    "const",
    "propertyNames",
    "prefixItems",
    "contentEncoding",
    "contentMediaType",
  ];
  for (const forbidden of forbidden31Keys) {
    expect(
      Object.prototype.hasOwnProperty.call(obj, forbidden),
      `Forbidden OpenAPI 3.1 / JSON Schema 2020-12 keyword '${forbidden}' found at ${currentPath}`,
    ).toBe(false);
  }
  if (Object.prototype.hasOwnProperty.call(obj, "type")) {
    expect(
      Array.isArray(obj.type),
      `OpenAPI 3.0.3 forbids array 'type' at ${currentPath}`,
    ).toBe(false);
  }
  if (Object.prototype.hasOwnProperty.call(obj, "exclusiveMinimum")) {
    expect(
      typeof obj.exclusiveMinimum,
      `OpenAPI 3.0.3 requires boolean exclusiveMinimum at ${currentPath}`,
    ).toBe("boolean");
  }
  if (Object.prototype.hasOwnProperty.call(obj, "exclusiveMaximum")) {
    expect(
      typeof obj.exclusiveMaximum,
      `OpenAPI 3.0.3 requires boolean exclusiveMaximum at ${currentPath}`,
    ).toBe("boolean");
  }
  if (obj.nullable === true && Array.isArray(obj.enum)) {
    expect(
      obj.enum.includes(null),
      `OpenAPI 3.0.3 nullable enum must include null at ${currentPath}`,
    ).toBe(true);
  }

  for (const [key, value] of Object.entries(obj)) {
    assertStrictOpenApi30Compliance(value, `${currentPath}.${key}`);
  }
}

describe("M1-20 · CSV formula neutralization unit guarantees", () => {
  it("neutralizes formulas directly and after leading whitespace/NBSP/tabs while preserving pure signed integers in integer columns", () => {
    for (const sample of exportFixture.formulaPayloads) {
      expect(neutralizeCsvCell(sample.raw, false)).toBe(sample.expectedCsv);
    }

    // Pure negative integer in strict integer column stays unprefixed
    expect(neutralizeCsvCell("-1234", true)).toBe("-1234");
    expect(neutralizeCsvCell("0", true)).toBe("0");
    expect(neutralizeCsvCell("9007199254740993", true)).toBe(
      "9007199254740993",
    );

    // Non-numeric formula even in integer column is still neutralized
    expect(neutralizeCsvCell("=SUM(1)", true)).toBe("'=SUM(1)");

    // Safe text including Polish diacritics stays untouched
    expect(neutralizeCsvCell(exportFixture.polishUnicodeRow.payee, false)).toBe(
      exportFixture.polishUnicodeRow.payee,
    );
  });
});

describe("M1-20 · OpenAPI 3.0.3 & Streaming Portable Export (REPEATABLE READ + FORCE RLS)", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let appUrl: string;
  let authUrl: string;
  let bootstrapUrl: string;
  let auditUrl: string;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let keyring: ReturnType<typeof createKeyring>;
  const registeredFastifyV1Routes: Array<{ method: string; url: string }> = [];
  const origin = "http://localhost:3120";

  async function signUpSession(
    name: string,
    explicitPassword?: string,
  ): Promise<{
    userId: string;
    email: string;
    password: string;
    cookie: string;
    csrfToken: string;
  }> {
    const email = `export-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password =
      explicitPassword ?? `ExportPass!-${crypto.randomBytes(6).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin,
        "content-type": "application/json",
      },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const body = signUpRes.json() as { user: { id: string } };

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    return {
      userId: body.user.id,
      email,
      password,
      cookie: toCookieHeader(jar),
      csrfToken,
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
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

    // Capture every registered /api/v1/* route via Fastify's native onRoute hook
    await app.ready();
    for (const route of getRegisteredHttpRoutes(app)) {
      if (route.url === "/api/v1" || route.url.startsWith("/api/v1/")) {
        registeredFastifyV1Routes.push(route);
      }
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  });

  it("accounts for EVERY table in public and auth schemas in either EXPORTABLE_TABLES or EXPORT_EXCLUDED_TABLES", async () => {
    const res = await adminPool.query<{ full_name: string }>(
      `SELECT schemaname || '.' || tablename AS full_name
       FROM pg_catalog.pg_tables
       WHERE schemaname IN ('public', 'auth')
       ORDER BY 1 ASC`,
    );
    const dbTables = new Set(res.rows.map((r) => r.full_name));

    const exportableSet = new Set(
      EXPORTABLE_TABLES.map((t) => `public.${t.tableName}`),
    );
    const excludedSet = new Set(Object.keys(EXPORT_EXCLUDED_TABLES));

    // Must be strictly disjoint
    for (const t of exportableSet) {
      expect(
        excludedSet.has(t),
        `Table ${t} must not appear in both EXPORTABLE_TABLES and EXPORT_EXCLUDED_TABLES`,
      ).toBe(false);
    }

    // Every real DB table must be explicitly registered
    const unregistered: string[] = [];
    for (const t of dbTables) {
      if (!exportableSet.has(t) && !excludedSet.has(t)) {
        unregistered.push(t);
      }
    }
    expect(unregistered).toEqual([]);

    // Every registered table must actually exist in DB
    const stale: string[] = [];
    for (const t of [...exportableSet, ...excludedSet]) {
      if (!dbTables.has(t)) {
        stale.push(t);
      }
    }
    expect(stale).toEqual([]);

    // Every excluded table must have a non-empty documented rationale
    for (const [table, rationale] of Object.entries(EXPORT_EXCLUDED_TABLES)) {
      expect(
        rationale.trim().length,
        `Missing exclusion rationale for ${table}`,
      ).toBeGreaterThan(10);
    }
  });

  it("export_only_visible_rows: exports disabled budgets, excludes member private rows, leaks zero secrets, neutralizes CSV formulas while preserving JSON, and verifies SHA-256 manifest", async () => {
    const owner = await signUpSession(
      "Owner Export",
      exportFixture.secretCanaries.ownerPasswordMarker,
    );
    const member = await signUpSession(
      "Member Export",
      exportFixture.secretCanaries.memberPasswordMarker,
    );
    const viewer = await signUpSession("Viewer Export");

    // Create a dedicated household workspace with owner, member, and viewer memberships & scopes
    const wsInsert = await adminPool.query<{ id: string }>(
      `INSERT INTO public.workspaces (kind, base_currency, timezone, country, enabled_modules)
       VALUES ('household', 'PLN', 'Europe/Warsaw', 'PL', '[]'::jsonb)
       RETURNING id`,
    );
    const workspaceId = wsInsert.rows[0]!.id;

    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'owner', 'active'),
              ($1::uuid, $3::uuid, 'member', 'active'),
              ($1::uuid, $4::uuid, 'viewer', 'active')`,
      [workspaceId, owner.userId, member.userId, viewer.userId],
    );
    await adminPool.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'shared'),
              ($1::uuid, $2::uuid, 'private'),
              ($1::uuid, $3::uuid, 'private'),
              ($1::uuid, $4::uuid, 'private')`,
      [workspaceId, owner.userId, member.userId, viewer.userId],
    );

    // Seed real secrets in auth.* and public.key_versions to verify ZERO leakage!
    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: exportFixture.secretCanaries.patName,
        scopes: ["read:transactions", "read:export"],
        expiresInDays: 7,
      },
    });
    expect(patRes.statusCode).toBe(201);
    const mintedPat = patRes.json().token as string;

    // Enable TOTP on owner so auth.twoFactor holds encrypted secret + recovery codes
    const totpRes = await app.inject({
      method: "POST",
      url: "/api/auth/two-factor/enable",
      headers: {
        origin,
        cookie: owner.cookie,
        "content-type": "application/json",
      },
      payload: {
        password: owner.password,
        issuer: "Tresorium",
      },
    });
    expect(totpRes.statusCode).toBe(200);
    const totpJson = totpRes.json() as {
      totpURI?: string;
      backupCodes?: string[];
    };

    // Provision an envelope encryption DEK in public.key_versions
    const scopeRes = await adminPool.query<{
      id: string;
      owner_user_id: string;
      visibility: "shared" | "private";
    }>(
      `SELECT id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid AND visibility = 'shared'
       LIMIT 1`,
      [workspaceId],
    );
    const sharedScope = scopeRes.rows[0]!;
    await withScope(
      { workspace_id: workspaceId, user_id: owner.userId, role: "owner" },
      async (tx) => {
        await rotateScopeDek(
          tx,
          {
            workspace_id: workspaceId,
            scope_id: sharedScope.id,
            owner_user_id: sharedScope.owner_user_id,
            visibility: sharedScope.visibility,
          },
          { keyring },
        );
      },
      { pool: appPool },
    );

    // Enable budgets temporarily so owner can create a real budget + alert
    const enableBudgetsRes = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "export-enable-budgets",
        "content-type": "application/json",
      },
      payload: {
        preset: "custom",
        enabledModules: ["budgets"],
      },
    });
    expect(enableBudgetsRes.statusCode).toBe(200);

    // Owner creates shared account + shared category + owner private account
    const sharedAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "export-acc-shared",
        "content-type": "application/json",
      },
      payload: {
        name: "Household Main Account",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(sharedAccRes.statusCode).toBe(201);
    const sharedAccId = sharedAccRes.json().account.id as string;

    const ownerPrivAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "export-acc-owner-priv",
        "content-type": "application/json",
      },
      payload: {
        name: exportFixture.ownerPrivateRow.accountName,
        kind: "savings",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "50000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(ownerPrivAccRes.statusCode).toBe(201);
    const ownerPrivAccId = ownerPrivAccRes.json().account.id as string;

    const sharedCatRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "export-cat-shared",
        "content-type": "application/json",
      },
      payload: {
        name: "Groceries",
        kind: "expense",
        visibility: "shared",
      },
    });
    expect(sharedCatRes.statusCode).toBe(201);
    const sharedCatId = sharedCatRes.json().category.id as string;

    // Owner creates shared budget (will later disable budgets module!)
    const sharedBudgetRes = await app.inject({
      method: "POST",
      url: "/api/v1/budgets",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "export-budget-shared",
        "content-type": "application/json",
      },
      payload: {
        name: "Monthly Groceries Cap",
        visibility: "shared",
        periodKind: "monthly",
        limitMinor: "100000",
        startsOn: "2026-01-01",
        categoryIds: [sharedCatId],
      },
    });
    expect(sharedBudgetRes.statusCode).toBe(201);
    const sharedBudgetId = sharedBudgetRes.json().budget.id as string;

    // Owner posts formula-injection transactions + Polish unicode transaction in shared account
    const formulaTxIds = new Map<string, string>();
    for (const sample of exportFixture.formulaPayloads) {
      const txRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": workspaceId,
          "idempotency-key": `export-tx-${sample.label}`,
          "content-type": "application/json",
        },
        payload: {
          accountId: sharedAccId,
          bookedOn: "2026-03-10",
          amountMinor: sample.amountMinor,
          payee: sample.raw,
          title: sample.raw,
          categoryId: sharedCatId,
        },
      });
      // Note: .trim() in CreateTransactionBodySchema strips outer spaces; store exact raw payload in DB for leading-space/tab/NBSP formulas!
      expect(txRes.statusCode).toBe(201);
      const txId = txRes.json().transaction.id as string;
      formulaTxIds.set(sample.label, txId);
      // Force exact untrimmed payload (e.g. "  =SUM(1)", "\t+1+1", "\u00a0=2+2") directly in DB to simulate legacy/imported whitespace-prefixed formulas
      await adminPool.query(
        `UPDATE public.transactions SET payee = $1::text, title = $1::text WHERE id = $2::uuid`,
        [sample.raw, txId],
      );
    }

    const polishTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "export-tx-polish",
        "content-type": "application/json",
      },
      payload: {
        accountId: sharedAccId,
        bookedOn: "2026-03-11",
        amountMinor: exportFixture.polishUnicodeRow.amountMinor,
        payee: exportFixture.polishUnicodeRow.payee,
        title: exportFixture.polishUnicodeRow.title,
        categoryId: sharedCatId,
      },
    });
    expect(polishTxRes.statusCode).toBe(201);

    // Owner posts own private transaction (must appear in Owner's export, NOT in Viewer's export!)
    const ownerPrivTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "export-tx-owner-priv",
        "content-type": "application/json",
      },
      payload: {
        accountId: ownerPrivAccId,
        bookedOn: "2026-03-12",
        amountMinor: exportFixture.ownerPrivateRow.amountMinor,
        payee: exportFixture.ownerPrivateRow.payee,
        title: exportFixture.ownerPrivateRow.title,
      },
    });
    expect(ownerPrivTxRes.statusCode).toBe(201);
    const ownerPrivateTxId = ownerPrivTxRes.json().transaction.id as string;

    // Member creates PRIVATE account, category, budget, tag, rule, and transaction (`privateId`)
    const memberPrivAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: member.cookie,
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "export-member-priv-acc",
        "content-type": "application/json",
      },
      payload: {
        name: exportFixture.privateMemberRow.accountName,
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "99999",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(memberPrivAccRes.statusCode).toBe(201);
    const memberPrivAccId = memberPrivAccRes.json().account.id as string;

    const memberPrivCatRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: {
        origin,
        cookie: member.cookie,
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "export-member-priv-cat",
        "content-type": "application/json",
      },
      payload: {
        name: exportFixture.privateMemberRow.categoryName,
        kind: "expense",
        visibility: "private",
      },
    });
    expect(memberPrivCatRes.statusCode).toBe(201);
    const memberPrivCatId = memberPrivCatRes.json().category.id as string;

    const memberPrivBudgetRes = await app.inject({
      method: "POST",
      url: "/api/v1/budgets",
      headers: {
        origin,
        cookie: member.cookie,
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "export-member-priv-budget",
        "content-type": "application/json",
      },
      payload: {
        name: exportFixture.privateMemberRow.budgetName,
        visibility: "private",
        periodKind: "monthly",
        limitMinor: "50000",
        startsOn: "2026-01-01",
        categoryIds: [memberPrivCatId],
      },
    });
    expect(memberPrivBudgetRes.statusCode).toBe(201);
    const memberPrivBudgetId = memberPrivBudgetRes.json().budget.id as string;

    const memberPrivTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: member.cookie,
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "export-member-priv-tx",
        "content-type": "application/json",
      },
      payload: {
        accountId: memberPrivAccId,
        bookedOn: "2026-03-13",
        amountMinor: exportFixture.privateMemberRow.amountMinor,
        payee: exportFixture.privateMemberRow.payee,
        title: exportFixture.privateMemberRow.title,
        categoryId: memberPrivCatId,
      },
    });
    expect(memberPrivTxRes.statusCode).toBe(201);
    const privateId = memberPrivTxRes.json().transaction.id as string;

    // Owner NOW DISABLES the budgets module completely!
    const disableBudgetsRes = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "export-disable-budgets",
        "content-type": "application/json",
      },
      payload: {
        preset: "custom",
        enabledModules: [],
      },
    });
    expect(disableBudgetsRes.statusCode).toBe(200);
    expect(disableBudgetsRes.json().enabledModules).toEqual([]);

    // Confirm /api/v1/budgets is gated when disabled
    const gatedBudgetsRes = await app.inject({
      method: "GET",
      url: "/api/v1/budgets",
      headers: {
        cookie: owner.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(gatedBudgetsRes.statusCode).toBe(403);
    expect(gatedBudgetsRes.json().code).toBe("MODULE_DISABLED");

    // Collect real secret strings from DB to verify ZERO leakage across the entire ZIP!
    const secretRows = await adminPool.query<{ val: string }>(
      `SELECT password AS val FROM auth."account" WHERE password IS NOT NULL
       UNION ALL
       SELECT token AS val FROM auth."session" WHERE token IS NOT NULL
       UNION ALL
       SELECT secret AS val FROM auth."twoFactor" WHERE secret IS NOT NULL
       UNION ALL
       SELECT "backupCodes" AS val FROM auth."twoFactor" WHERE "backupCodes" IS NOT NULL
       UNION ALL
       SELECT token_hash AS val FROM auth.personal_access_tokens WHERE token_hash IS NOT NULL
       UNION ALL
       SELECT token_hash AS val FROM auth.refresh_tokens WHERE token_hash IS NOT NULL
       UNION ALL
       SELECT encode(wrapped_dek, 'hex') AS val FROM public.key_versions
       UNION ALL
       SELECT encode(wrapped_dek, 'base64') AS val FROM public.key_versions`,
    );
    const secretNeedleList = [
      owner.password,
      member.password,
      mintedPat,
      ...(totpJson.totpURI ? [totpJson.totpURI] : []),
      ...(totpJson.backupCodes ?? []),
      ...secretRows.rows.map((r) => r.val).filter((v) => v && v.length >= 8),
    ];
    expect(secretNeedleList.length).toBeGreaterThanOrEqual(5);

    // Owner downloads full ZIP via GET /api/v1/export (ALWAYS available even with all optional modules off!)
    const exportRes = await app.inject({
      method: "GET",
      url: "/api/v1/export",
      headers: {
        cookie: owner.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(exportRes.statusCode).toBe(200);
    expect(exportRes.headers["content-type"]).toBe("application/zip");
    expect(exportRes.headers["cache-control"]).toBe("no-store");
    expect(exportRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(exportRes.headers["content-disposition"])).toMatch(
      new RegExp(
        `^attachment; filename="tresorium-export-${workspaceId}-\\d{8}T\\d{6}Z\\.zip"$`,
      ),
    );

    const zipBytes = new Uint8Array(exportRes.rawPayload);
    const entries = await unzipAllEntries(zipBytes);
    const files = [...entries.keys()];

    // Required brief assertions!
    expect(files).toContain("budgets.csv");
    expect(files).toContain("budgets.json");
    expect(files).toContain("manifest.json");
    for (const table of EXPORTABLE_TABLES) {
      expect(files).toContain(`${table.tableName}.csv`);
      expect(files).toContain(`${table.tableName}.json`);
    }

    const ids = [...collectAllIdsFromEntries(entries)];
    expect(ids).toContain(sharedBudgetId);
    expect(ids).toContain(ownerPrivateTxId);
    expect(ids).not.toContain(privateId);
    expect(ids).not.toContain(memberPrivAccId);
    expect(ids).not.toContain(memberPrivCatId);
    expect(ids).not.toContain(memberPrivBudgetId);

    // Full-archive substring scan for member private data & every secret canary
    const fullArchiveText = [...entries.values()]
      .map((e) => e.text)
      .join("\n");
    expect(fullArchiveText).not.toContain(
      exportFixture.privateMemberRow.payee,
    );
    expect(fullArchiveText).not.toContain(
      exportFixture.privateMemberRow.accountName,
    );
    expect(fullArchiveText).not.toContain(
      exportFixture.privateMemberRow.budgetName,
    );

    const secrets: string[] = [];
    for (const needle of secretNeedleList) {
      if (fullArchiveText.includes(needle)) {
        secrets.push(needle);
      }
    }
    expect(secrets).toEqual([]);

    // Verify formula neutralization in transactions.csv vs UNCHANGED in transactions.json
    const txCsvRecords = parseCsv(entries.get("transactions.csv")!.text, {
      columns: true,
      skip_empty_lines: true,
    }) as Array<Record<string, string>>;
    const txJsonRecords = JSON.parse(
      entries.get("transactions.json")!.text,
    ) as Array<Record<string, unknown>>;

    for (const sample of exportFixture.formulaPayloads) {
      const txId = formulaTxIds.get(sample.label)!;
      const csvRow = txCsvRecords.find((r) => r.id === txId);
      const jsonRow = txJsonRecords.find((r) => r.id === txId);
      expect(csvRow, `Missing CSV row for ${sample.label}`).toBeDefined();
      expect(jsonRow, `Missing JSON row for ${sample.label}`).toBeDefined();

      expect(csvRow!.payee).toBe(sample.expectedCsv);
      expect(csvRow!.title).toBe(sample.expectedCsv);
      // Normal negative minor-unit integer stays clean integer string in CSV
      expect(csvRow!.amount_minor).toBe(sample.amountMinor);

      // JSON preserves exact raw string unchanged!
      expect(jsonRow!.payee).toBe(sample.expectedJson);
      expect(jsonRow!.title).toBe(sample.expectedJson);
      expect(jsonRow!.amount_minor).toBe(sample.amountMinor);
    }

    // Polish diacritics preserved cleanly in UTF-8 CSV and JSON
    const polishCsvRow = txCsvRecords.find(
      (r) => r.payee === exportFixture.polishUnicodeRow.payee,
    );
    expect(polishCsvRow?.title).toBe(exportFixture.polishUnicodeRow.title);

    // Verify manifest.json SHA-256 hashes, exact byte lengths, row counts, and M2 note
    const manifest = JSON.parse(entries.get("manifest.json")!.text) as {
      schemaVersion: string;
      format: string;
      workspaceId: string;
      baseCurrency: string;
      country: string;
      documentsIncluded: boolean;
      documentsNote: string;
      files: Array<{
        path: string;
        sha256: string;
        bytes: number;
        rows: number;
      }>;
    };
    expect(manifest.schemaVersion).toBe("1.0.0");
    expect(manifest.format).toBe("tresorium-export-v1");
    expect(manifest.workspaceId).toBe(workspaceId);
    expect(manifest.documentsIncluded).toBe(false);
    expect(manifest.documentsNote).toContain("M2");
    expect(manifest.files.length).toBe(EXPORTABLE_TABLES.length * 2);

    for (const fileMeta of manifest.files) {
      const entry = entries.get(fileMeta.path);
      expect(entry, `Manifest references missing entry ${fileMeta.path}`).toBeDefined();
      const actualSha256 = crypto
        .createHash("sha256")
        .update(entry!.bytes)
        .digest("hex");
      expect(fileMeta.sha256).toBe(actualSha256);
      expect(fileMeta.bytes).toBe(entry!.bytes.byteLength);
    }

    // Viewer can ALSO export — sees shared rows, NEVER sees Owner's private OR Member's private rows!
    const viewerExportRes = await app.inject({
      method: "GET",
      url: "/api/v1/export",
      headers: {
        cookie: viewer.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(viewerExportRes.statusCode).toBe(200);
    const viewerEntries = await unzipAllEntries(
      new Uint8Array(viewerExportRes.rawPayload),
    );
    const viewerIds = [...collectAllIdsFromEntries(viewerEntries)];
    expect(viewerIds).toContain(sharedBudgetId);
    expect(viewerIds).not.toContain(ownerPrivateTxId);
    expect(viewerIds).not.toContain(privateId);

    // PAT with `read:export` scope works cleanly too
    const patExportRes = await app.inject({
      method: "GET",
      url: "/api/v1/export",
      headers: {
        authorization: `Bearer ${mintedPat}`,
      },
    });
    expect(patExportRes.statusCode).toBe(200);
    const patEntries = await unzipAllEntries(
      new Uint8Array(patExportRes.rawPayload),
    );
    expect([...patEntries.keys()]).toContain("manifest.json");

    // Verify audit log recorded export.download and audit hash chain remains valid
    const auditRows = await adminPool.query<{
      actor_user_id: string;
      action: string;
      result: string;
    }>(
      `SELECT actor_user_id, action, result
       FROM public.audit_events
       WHERE action = 'export.download' AND result = 'success'`,
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(3);
    const chainCheck = await verifyAuditChain({ db: auditPool, keyring });
    expect(chainCheck.ok).toBe(true);
  });

  it("aborts exportAll(ctx) immediately mid-stream when memberships.epoch bumps or membership is revoked", async () => {
    const owner = await signUpSession("Epoch Abort User");
    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: owner.cookie },
    });
    const workspaceId = prefsRes.json().workspaceId as string;

    // 1. Mid-stream epoch bump after first table -> must reject with MEMBERSHIP_EPOCH_CHANGED and emit NO valid ZIP!
    let bumped = false;
    const partialChunks: Buffer[] = [];
    let caughtEpochErr: unknown = null;
    try {
      for await (const chunk of exportAll(
        { workspace_id: workspaceId, user_id: owner.userId, role: "owner" },
        {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          auditDb: auditPool,
          onBeforeTable: async (tableName) => {
            if (tableName === "categories" && !bumped) {
              bumped = true;
              await adminPool.query(
                `UPDATE public.memberships
                 SET epoch = epoch + 1, updated_at = now()
                 WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
                [workspaceId, owner.userId],
              );
            }
          },
        },
      )) {
        partialChunks.push(Buffer.from(chunk));
      }
    } catch (err) {
      caughtEpochErr = err;
    }

    expect(caughtEpochErr).toBeInstanceOf(UnauthorizedError);
    expect((caughtEpochErr as UnauthorizedError).code).toBe(
      "MEMBERSHIP_EPOCH_CHANGED",
    );

    // Partial bytes MUST NOT form a valid readable ZIP archive with manifest.json
    const partialBytes = new Uint8Array(Buffer.concat(partialChunks));
    if (partialBytes.byteLength > 0) {
      await expect(unzipAllEntries(partialBytes)).rejects.toThrow();
    }

    // Audit log must record export.aborted (denied)
    const abortAudit = await adminPool.query<{ action: string; result: string }>(
      `SELECT action, result
       FROM public.audit_events
       WHERE actor_user_id = $1::uuid
         AND action = 'export.aborted'
         AND result = 'denied'`,
      [owner.userId],
    );
    expect(abortAudit.rows.length).toBeGreaterThanOrEqual(1);

    // 2. Mid-stream membership revocation (`status = 'revoked'`) -> must also abort cleanly
    let revoked = false;
    let caughtRevokeErr: unknown = null;
    try {
      await collectAsyncIterable(
        exportAll(
          { workspace_id: workspaceId, user_id: owner.userId, role: "owner" },
          {
            pool: appPool,
            bootstrapDb: bootstrapPool,
            auditDb: auditPool,
            onBeforeTable: async (tableName) => {
              if (tableName === "transactions" && !revoked) {
                revoked = true;
                await adminPool.query(
                  `UPDATE public.memberships
                   SET status = 'revoked', epoch = epoch + 1, updated_at = now()
                   WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
                  [workspaceId, owner.userId],
                );
              }
            },
          },
        ),
      );
    } catch (err) {
      caughtRevokeErr = err;
    }
    expect(caughtRevokeErr).toBeInstanceOf(UnauthorizedError);
    expect((caughtRevokeErr as UnauthorizedError).code).toBe(
      "MEMBERSHIP_EPOCH_CHANGED",
    );

    // Confirm pool remains healthy (no leaked transactions/clients)
    const healthPing = await appPool.query("SELECT 1 AS ok");
    expect(healthPing.rows[0]?.ok).toBe(1);
  });

  it("enforces REPEATABLE READ snapshot consistency across multi-batch keyset pagination and rejects unauthenticated or unscoped PAT export requests", async () => {
    // 1. Unauthenticated GET /api/v1/export -> 401
    const unauthRes = await app.inject({
      method: "GET",
      url: "/api/v1/export",
    });
    expect(unauthRes.statusCode).toBe(401);

    const owner = await signUpSession("Snapshot Owner");
    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: owner.cookie },
    });
    expect(prefsRes.statusCode).toBe(200);
    const workspaceId = prefsRes.json().workspaceId as string;

    // 2. PAT without `read:export` scope -> 403 INSUFFICIENT_SCOPE
    const narrowPatRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "Transactions Only PAT",
        scopes: ["read:transactions"],
        expiresInDays: 7,
      },
    });
    expect(narrowPatRes.statusCode).toBe(201);
    const narrowPat = narrowPatRes.json().token as string;

    const deniedPatExport = await app.inject({
      method: "GET",
      url: "/api/v1/export",
      headers: { authorization: `Bearer ${narrowPat}` },
    });
    expect(deniedPatExport.statusCode).toBe(403);
    expect(deniedPatExport.json().code).toBe("INSUFFICIENT_SCOPE");

    // 3. Seed 5 transactions so batchSize=2 exercises multi-batch keyset pagination
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "snap-acc-1",
        "content-type": "application/json",
      },
      payload: {
        name: "Snapshot Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "10000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accId = accRes.json().account.id as string;
    const accScopeId = accRes.json().account.scopeId as string;

    const preSnapshotTxIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const txRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": workspaceId,
          "idempotency-key": `snap-tx-${i}`,
          "content-type": "application/json",
        },
        payload: {
          accountId: accId,
          bookedOn: `2026-03-0${i}`,
          amountMinor: String(-100 * i),
          payee: `Batch Payee ${i}`,
          title: `Batch Title ${i}`,
        },
      });
      expect(txRes.statusCode).toBe(201);
      preSnapshotTxIds.push(txRes.json().transaction.id as string);
    }

    // 4. Commit a 6th concurrent transaction AFTER the REPEATABLE READ snapshot opens
    let concurrentTxId: string | null = null;
    const zipBytes = await collectAsyncIterable(
      exportAll(
        { workspace_id: workspaceId, user_id: owner.userId, role: "owner" },
        {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          batchSize: 2,
          onBeforeTable: async (tableName) => {
            if (tableName === "transactions" && concurrentTxId === null) {
              const ins = await adminPool.query<{ id: string }>(
                `INSERT INTO public.transactions (
                   workspace_id, scope_id, owner_user_id, visibility,
                   account_id, booked_on, amount_minor, currency,
                   base_amount_minor, base_currency, payee, title
                 )
                 VALUES (
                   $1::uuid, $2::uuid, $3::uuid, 'shared',
                   $4::uuid, '2026-03-20', -9999, 'PLN',
                   -9999, 'PLN', 'CONCURRENT_POST_SNAPSHOT_PAYEE', 'Should not appear'
                 )
                 RETURNING id`,
                [workspaceId, accScopeId, owner.userId, accId],
              );
              concurrentTxId = ins.rows[0]!.id;
            }
          },
        },
      ),
    );

    expect(concurrentTxId).not.toBeNull();
    const entries = await unzipAllEntries(zipBytes);
    const txCsv = parseCsv(entries.get("transactions.csv")!.text, {
      columns: true,
      skip_empty_lines: true,
    }) as Array<Record<string, string>>;
    const txJson = JSON.parse(entries.get("transactions.json")!.text) as Array<
      Record<string, unknown>
    >;

    const csvIds = txCsv.map((r) => r.id).sort();
    const jsonIds = txJson.map((r) => String(r.id)).sort();
    expect(csvIds).toEqual([...preSnapshotTxIds].sort());
    expect(jsonIds).toEqual([...preSnapshotTxIds].sort());
    expect(csvIds).not.toContain(concurrentTxId);
    expect(jsonIds).not.toContain(concurrentTxId);
  });

  it("serves strict OpenAPI 3.0.3 matching committed openapi.json and 100% live Fastify /api/v1/* route parity", async () => {
    const user = await signUpSession("OpenAPI Inspector");

    const openApiRes = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
      headers: { cookie: user.cookie },
    });
    expect(openApiRes.statusCode).toBe(200);
    expect(openApiRes.headers["content-type"]).toContain("application/json");
    expect(openApiRes.headers["cache-control"]).toBe("no-store");

    const liveDoc = openApiRes.json() as Record<string, unknown>;
    expect(liveDoc.openapi).toBe("3.0.3");

    // 1. Strict OpenAPI 3.0.3 schema compliance (zero 3.1 / 2020-12 keywords)
    assertStrictOpenApi30Compliance(liveDoc);

    // 2. Zero drift: live /api/v1/openapi.json == buildOpenApiDocument() == committed packages/contracts/openapi.json
    const generatedDoc = buildOpenApiDocument();
    expect(liveDoc).toEqual(generatedDoc);

    const committedPath = path.resolve(
      process.cwd(),
      "packages/contracts/openapi.json",
    );
    const committedRaw = await fs.readFile(committedPath, "utf8");
    expect(committedRaw).toBe(serializeOpenApiDocument(generatedDoc));

    // 3. 100% two-way CI route parity between live Fastify /api/v1/* routes and OpenAPI paths/methods
    const normalizeFastifyToOpenApiPath = (fastifyPath: string): string =>
      fastifyPath.replace(/:([A-Za-z0-9_]+)/g, "{$1}");

    const liveRouteSet = new Set(
      registeredFastifyV1Routes.map(
        (r) => `${r.method.toUpperCase()} ${normalizeFastifyToOpenApiPath(r.url)}`,
      ),
    );

    const paths = (liveDoc.paths ?? {}) as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const openApiRouteSet = new Set<string>();
    const httpMethods = new Set(["get", "post", "put", "patch", "delete"]);
    for (const [p, pathItem] of Object.entries(paths)) {
      for (const method of Object.keys(pathItem)) {
        if (httpMethods.has(method.toLowerCase())) {
          openApiRouteSet.add(`${method.toUpperCase()} ${p}`);
        }
      }
    }

    expect([...openApiRouteSet].sort()).toEqual([...liveRouteSet].sort());
    expect(openApiRouteSet.size).toBeGreaterThanOrEqual(50);

    // 4. Verify money minor-unit amounts are strictly string, cursor pagination documented, securitySchemes, Idempotency-Key, and error schemas
    const components = liveDoc.components as {
      securitySchemes: Record<string, unknown>;
      schemas: Record<string, Record<string, unknown>>;
      responses: Record<string, unknown>;
    };
    expect(components.securitySchemes.cookieSession).toBeDefined();
    expect(components.securitySchemes.bearerPat).toBeDefined();
    expect(components.schemas.ApiError).toBeDefined();

    // Check cursor pagination on GET /api/v1/transactions
    const listTxOp = paths["/api/v1/transactions"]?.get as {
      parameters?: Array<{ name?: string; in?: string }>;
    };
    expect(
      listTxOp.parameters?.some(
        (p) => p.name === "cursor" && p.in === "query",
      ),
    ).toBe(true);

    // Check Idempotency-Key required header on mutating idempotent operations (e.g. POST /api/v1/transactions)
    const createTxOp = paths["/api/v1/transactions"]?.post as {
      parameters?: Array<{
        $ref?: string;
        name?: string;
        in?: string;
        required?: boolean;
      }>;
      responses?: Record<string, unknown>;
    };
    expect(
      createTxOp.parameters?.some(
        (p) =>
          p.$ref === "#/components/parameters/IdempotencyKey" ||
          (p.name === "Idempotency-Key" && p.in === "header" && p.required),
      ),
    ).toBe(true);

    // Check error responses documented
    for (const errCode of ["401", "403", "409", "422", "429", "500"]) {
      expect(createTxOp.responses?.[errCode]).toBeDefined();
    }

    // Check monetary minor-unit fields across Transaction & Account schemas are strictly type: "string"
    const txSchema = components.schemas.Transaction as {
      properties?: Record<string, { type?: string }>;
    };
    expect(txSchema.properties?.amountMinor?.type).toBe("string");
    expect(txSchema.properties?.baseAmountMinor?.type).toBe("string");

    const accountSchema = components.schemas.Account as {
      properties?: Record<string, { type?: string }>;
    };
    expect(accountSchema.properties?.openingBalanceMinor?.type).toBe("string");
    expect(accountSchema.properties?.balanceMinor?.type).toBe("string");

    // Check GET /api/v1/export documents application/zip binary stream
    const exportOp = paths["/api/v1/export"]?.get as {
      responses?: Record<
        string,
        { content?: Record<string, { schema?: { type?: string; format?: string } }> }
      >;
    };
    expect(
      exportOp.responses?.["200"]?.content?.["application/zip"]?.schema,
    ).toEqual({ type: "string", format: "binary" });
  });

  it("releases PoolClient and REPEATABLE READ transaction cleanly on early HTTP disconnect and mid-stream epoch abort over live HTTP sockets", async () => {
    const owner = await signUpSession("Live HTTP Disconnect Owner");
    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: owner.cookie },
    });
    expect(prefsRes.statusCode).toBe(200);
    const workspaceId = prefsRes.json().workspaceId as string;

    // Seed an account and transactions so streaming yields multiple chunks
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "http-disc-acc",
        "content-type": "application/json",
      },
      payload: {
        name: "Live Socket Account",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "25000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accId = accRes.json().account.id as string;

    for (let i = 1; i <= 4; i++) {
      const txRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": workspaceId,
          "idempotency-key": `http-disc-tx-${i}`,
          "content-type": "application/json",
        },
        payload: {
          accountId: accId,
          bookedOn: `2026-04-0${i}`,
          amountMinor: String(-500 * i),
          payee: `Socket Payee ${i}`,
          title: `Socket Title ${i}`,
        },
      });
      expect(txRes.statusCode).toBe(201);
    }

    // Track unhandled rejections during abrupt socket destruction & mid-stream abort
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    // Use a strict max=1 scope pool: ANY leaked PoolClient immediately deadlocks the next export!
    const singleConnAppPool = db.createPool(appUrl, {
      max: 1,
      application_name: "tresorium_http_disconnect_test",
    });

    let hookMode:
      | "none"
      | "pause-on-accounts"
      | "pause-on-categories"
      | "bump-epoch-on-categories" = "none";
    const pauseState: {
      release: (() => void) | null;
      onReached: (() => void) | null;
    } = { release: null, onReached: null };
    const releaseCurrentPause = (): void => {
      const fn = pauseState.release;
      pauseState.release = null;
      fn?.();
    };

    const liveApp = await buildServer({
      logger: false,
      staticDir: false,
      pool: singleConnAppPool,
      verifyMigrations: false,
      rateLimit: false,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
      exportOptions: {
        batchSize: 1,
        onBeforeTable: async (tableName) => {
          if (tableName === "accounts" && hookMode === "pause-on-accounts") {
            pauseState.onReached?.();
            await new Promise<void>((resolve) => {
              pauseState.release = resolve;
              setTimeout(resolve, 2000);
            });
          } else if (tableName === "categories") {
            if (hookMode === "pause-on-categories") {
              pauseState.onReached?.();
              await new Promise<void>((resolve) => {
                pauseState.release = resolve;
                setTimeout(resolve, 2000);
              });
            } else if (hookMode === "bump-epoch-on-categories") {
              await adminPool.query(
                `UPDATE public.memberships
                 SET epoch = epoch + 1, updated_at = now()
                 WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
                [workspaceId, owner.userId],
              );
            }
          }
        },
      },
    });

    const waitForZeroLeakedConnections = async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const idleInTx = await adminPool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt
           FROM pg_catalog.pg_stat_activity
           WHERE application_name = 'tresorium_http_disconnect_test'
             AND state = 'idle in transaction'`,
        );
        if (
          Number(idleInTx.rows[0]?.cnt ?? "1") === 0 &&
          singleConnAppPool.waitingCount === 0 &&
          singleConnAppPool.totalCount === singleConnAppPool.idleCount
        ) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const snapshot = await adminPool.query<{ state: string; query: string }>(
        `SELECT state, query
         FROM pg_catalog.pg_stat_activity
         WHERE application_name = 'tresorium_http_disconnect_test'`,
      );
      throw new Error(
        `Leaked PoolClient detected (total=${singleConnAppPool.totalCount}, idle=${singleConnAppPool.idleCount}, waiting=${singleConnAppPool.waitingCount}): ${JSON.stringify(snapshot.rows)}`,
      );
    };

    try {
      const address = await liveApp.listen({ host: "127.0.0.1", port: 0 });
      const baseUrl = new URL(address);

      // (a0) Pre-header disconnect: client destroys socket while server is still awaiting first chunk
      hookMode = "pause-on-accounts";
      const accountsPauseReached = new Promise<void>((resolve) => {
        pauseState.onReached = resolve;
      });
      const preHeaderReq = http.request({
        hostname: baseUrl.hostname,
        port: Number(baseUrl.port),
        path: "/api/v1/export",
        method: "GET",
        headers: {
          cookie: owner.cookie,
          "x-workspace-id": workspaceId,
        },
      });
      preHeaderReq.on("error", () => undefined);
      preHeaderReq.end();

      await accountsPauseReached;
      preHeaderReq.destroy();
      // Give the TCP FIN/RST a brief moment to reach Fastify before unblocking the first chunk
      await new Promise((resolve) => setTimeout(resolve, 50));
      releaseCurrentPause();
      await waitForZeroLeakedConnections();

      // (a1) Early client disconnect right on 'response' headers before reading body
      hookMode = "pause-on-categories";
      const pauseReached = new Promise<void>((resolve) => {
        pauseState.onReached = resolve;
      });
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            hostname: baseUrl.hostname,
            port: Number(baseUrl.port),
            path: "/api/v1/export",
            method: "GET",
            headers: {
              cookie: owner.cookie,
              "x-workspace-id": workspaceId,
            },
          },
          (res) => {
            expect(res.statusCode).toBe(200);
            res.destroy();
            req.destroy();
            resolve();
          },
        );
        req.on("error", (err: NodeJS.ErrnoException) => {
          if (err.code === "ECONNRESET") {
            resolve();
          } else {
            reject(err);
          }
        });
        req.end();
      });

      await Promise.race([
        pauseReached,
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);
      releaseCurrentPause();
      await waitForZeroLeakedConnections();

      // (b) Mid-stream epoch revocation over a live HTTP socket
      hookMode = "bump-epoch-on-categories";
      const midStreamResult = await new Promise<{
        readonly statusCode?: number;
        readonly bytes: Uint8Array;
        readonly errored: boolean;
      }>((resolve) => {
        const chunks: Buffer[] = [];
        let settled = false;
        let statusCode: number | undefined;
        const finish = (errored: boolean) => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode,
            bytes: new Uint8Array(Buffer.concat(chunks)),
            errored,
          });
        };

        const req = http.request(
          {
            hostname: baseUrl.hostname,
            port: Number(baseUrl.port),
            path: "/api/v1/export",
            method: "GET",
            headers: {
              cookie: owner.cookie,
              "x-workspace-id": workspaceId,
            },
          },
          (res) => {
            statusCode = res.statusCode;
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("aborted", () => finish(true));
            res.on("error", () => finish(true));
            res.on("end", () => finish(false));
          },
        );
        req.on("error", () => finish(true));
        req.end();
      });

      // Aborted mid-stream HTTP response MUST NOT yield a readable complete ZIP archive
      if (midStreamResult.bytes.byteLength > 0) {
        await expect(unzipAllEntries(midStreamResult.bytes)).rejects.toThrow();
      } else {
        expect(midStreamResult.errored || midStreamResult.statusCode === 401).toBe(
          true,
        );
      }

      await waitForZeroLeakedConnections();

      // Audit log must contain export.aborted (denied) for the mid-stream revocation
      const abortedRes = await adminPool.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
         FROM public.audit_events
         WHERE actor_user_id = $1::uuid
           AND action = 'export.aborted'
           AND result = 'denied'`,
        [owner.userId],
      );
      expect(Number(abortedRes.rows[0]?.cnt ?? "0")).toBeGreaterThanOrEqual(1);

      // (c) Follow-up full export over the SAME max=1 pool must succeed cleanly (proves zero leak!)
      hookMode = "none";
      const followUpBytes = await new Promise<Uint8Array>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const req = http.request(
          {
            hostname: baseUrl.hostname,
            port: Number(baseUrl.port),
            path: "/api/v1/export",
            method: "GET",
            headers: {
              cookie: owner.cookie,
              "x-workspace-id": workspaceId,
            },
          },
          (res) => {
            if (res.statusCode !== 200) {
              reject(new Error(`Expected 200, got ${res.statusCode}`));
              return;
            }
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("error", reject);
            res.on("end", () =>
              resolve(new Uint8Array(Buffer.concat(chunks))),
            );
          },
        );
        req.on("error", reject);
        req.end();
      });

      const followUpEntries = await unzipAllEntries(followUpBytes);
      expect([...followUpEntries.keys()]).toContain("manifest.json");
      await waitForZeroLeakedConnections();
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
      await liveApp.close();
    }
  }, 30_000);

  it("writes export.download audit events and uses dedicated env bootstrap pool without scopePool self-deadlock when buildServer() runs from env vars", async () => {
    const envOrigin = "http://localhost:3121";
    const envKeys = [
      "DATABASE_URL",
      "AUTH_DATABASE_URL",
      "BOOTSTRAP_DATABASE_URL",
      "AUDIT_DATABASE_URL",
      "TRESORIUM_AUTH_KEY",
      "BETTER_AUTH_SECRET",
      "BETTER_AUTH_URL",
      "TRESORIUM_TRUSTED_ORIGINS",
    ] as const;

    const savedEnv: Record<string, string | undefined> = {};
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }

    process.env.DATABASE_URL = appUrl;
    process.env.AUTH_DATABASE_URL = authUrl;
    process.env.BOOTSTRAP_DATABASE_URL = bootstrapUrl;
    process.env.AUDIT_DATABASE_URL = auditUrl;
    process.env.TRESORIUM_AUTH_KEY = crypto.randomBytes(32).toString("base64");
    process.env.BETTER_AUTH_SECRET = crypto.randomBytes(32).toString("hex");
    process.env.BETTER_AUTH_URL = envOrigin;
    process.env.TRESORIUM_TRUSTED_ORIGINS = envOrigin;

    let envApp: Awaited<ReturnType<typeof buildServer>> | undefined;
    try {
      // Omit options.databaseUrl and options.authOptions (exact production start() mode)
      // AND cap owned appPool to max=1 to prove epoch checks use dedicated tresorium_bootstrap pool!
      envApp = await buildServer({
        logger: false,
        staticDir: false,
        verifyMigrations: false,
        rateLimit: false,
        poolFactory: (cfg) =>
          db.createPool(cfg.connectionString, { ...cfg, max: 1 }),
      });

      const email = `env-export-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const password = `EnvExport!-${crypto.randomBytes(6).toString("hex")}`;
      const signUpRes = await envApp.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: {
          origin: envOrigin,
          "content-type": "application/json",
        },
        payload: { name: "Env Mode Owner", email, password },
      });
      expect(signUpRes.statusCode).toBe(200);
      const envUserId = (signUpRes.json() as { user: { id: string } }).user.id;
      const cookie = toCookieHeader(
        extractSetCookies(signUpRes.headers["set-cookie"]),
      );

      const exportRes = await envApp.inject({
        method: "GET",
        url: "/api/v1/export",
        headers: { cookie },
      });
      expect(exportRes.statusCode).toBe(200);
      const entries = await unzipAllEntries(
        new Uint8Array(exportRes.rawPayload),
      );
      expect([...entries.keys()]).toContain("manifest.json");
      expect([...entries.keys()]).toContain("budgets.csv");

      // Verify export.download audit event WAS persisted via env-configured tresorium_audit pool!
      const auditRes = await adminPool.query<{ action: string; result: string }>(
        `SELECT action, result
         FROM public.audit_events
         WHERE actor_user_id = $1::uuid
           AND action = 'export.download'
           AND result = 'success'`,
        [envUserId],
      );
      expect(auditRes.rows.length).toBeGreaterThanOrEqual(1);
    } finally {
      await envApp?.close();
      await closeBootstrapPool();
      await closeAuditPool();
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = savedEnv[key];
        }
      }
    }
  }, 30_000);
});
