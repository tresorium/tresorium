import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  TextWriter,
  Uint8ArrayReader,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import {
  applyItems,
  createTransactionForDocument,
  replaceDocumentLinks,
  saveReceiptItems,
  suggest,
  suggestDetailed,
  updateDocumentMetadata,
} from "../../apps/api/src/documents/match.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
  put,
} from "../../apps/api/src/documents/store.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { balance, post } from "../../packages/core/src/index.js";
import {
  type Ctx,
  type Id,
  type Scope,
  ValidationError,
} from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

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
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function createMinimalPdf(label: string): Buffer {
  return Buffer.from(
    [
      "%PDF-1.4",
      `% ${label}`,
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj",
      "xref",
      "0 4",
      "0000000000 65535 f ",
      "trailer << /Size 4 /Root 1 0 R >>",
      "startxref",
      "140",
      "%%EOF",
      "",
    ].join("\n"),
    "utf8",
  );
}

function buildMultipartPayload(params: {
  readonly fields: Record<string, string>;
  readonly file: {
    readonly filename: string;
    readonly contentType: string;
    readonly data: Buffer;
  };
}): { readonly boundary: string; readonly payload: Buffer } {
  const boundary = `----TresoriumM213Boundary${crypto.randomBytes(6).toString("hex")}`;
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(params.fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${params.file.filename}"\r\nContent-Type: ${params.file.contentType}\r\n\r\n`,
      "utf8",
    ),
  );
  chunks.push(params.file.data);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));
  return { boundary, payload: Buffer.concat(chunks) };
}

async function unzipJsonEntries(
  zipBytes: Uint8Array,
): Promise<Map<string, string>> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    const out = new Map<string, string>();
    for (const entry of entries) {
      if (entry.directory || !entry.getData) continue;
      if (entry.filename.endsWith(".json")) {
        out.set(entry.filename, await entry.getData(new TextWriter()));
      }
    }
    return out;
  } finally {
    await reader.close();
  }
}

function identityPlnQuote(day: string) {
  return {
    instrument: "PLN/PLN",
    currency: "PLN" as const,
    value: { n: 1n, d: 1n },
    at: `${day}T00:00:00.000Z`,
    source: "identity",
    basis: "fixing" as const,
    effectiveDay: day,
    tableNumber: null,
  };
}

describe("M2-13 · Dokumenty i pozycje (require_unambiguous_match)", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let tempRoot: string;
  let storage: DocumentStorageBackend;
  let bufferDir: string;
  let app: Awaited<ReturnType<typeof buildServer>>;

  const origin = "http://localhost:3213";
  const keyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
    authKey: crypto.randomBytes(32),
  });

  interface TestUser {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;
  let workspaceId: Id;
  let ctxA: Ctx;
  let ctxB: Ctx;
  let ctxC: Ctx;
  let scopeShared: Scope;
  let scopeAPriv: Scope;
  let scopeBPriv: Scope;

  let sharedAccId: Id;
  let sharedSecondAccId: Id;
  let sharedEurAccId: Id;
  let ownerPrivAccId: Id;
  let memberBPrivAccId: Id;

  let sharedCatGroceriesId: Id;
  let sharedCatHomeId: Id;
  let ownerPrivCatId: Id;

  async function signUpVerifiedUser(name: string): Promise<TestUser> {
    const email = `m213-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `MatchPass!-${crypto.randomBytes(6).toString("hex")}`;
    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [userId],
    );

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
      userId,
      email,
      cookie: toCookieHeader(jar),
      csrfToken,
    };
  }

  function authedWriteHeaders(user: TestUser, key?: string) {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": key ?? `m213-${crypto.randomUUID()}`,
      "content-type": "application/json",
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m213-"));
    storage = createDiskStorageBackend(path.join(tempRoot, "store"));
    bufferDir = path.join(tempRoot, "buf");
    await fs.mkdir(bufferDir, { recursive: true, mode: 0o700 });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      documentStorage: storage,
      documentBufferDir: bufferDir,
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

    ownerA = await signUpVerifiedUser("Owner A");
    memberB = await signUpVerifiedUser("Member B");
    viewerC = await signUpVerifiedUser("Viewer C");

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "M2-13 Receipts Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = hh.workspace.id;
    ctxA = hh.ctx;

    // Enable household + receipts_invoices modules
    await withScope(
      ctxA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.workspaces
           SET enabled_modules = '["household","receipts_invoices"]'::jsonb,
               revision = revision + 1
           WHERE id = $1::uuid`,
          [workspaceId],
        );
      },
      { pool: appPool },
    );

    const invB = await invite(ctxA, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accB = await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxB = { workspace_id: accB.workspaceId, user_id: memberB.userId, role: accB.role };

    const invC = await invite(ctxA, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accC = await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxC = { workspace_id: accC.workspaceId, user_id: viewerC.userId, role: accC.role };

    const scopeRows = await adminPool.query<{
      id: string;
      workspace_id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, workspace_id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    const toScope = (r: {
      id: string;
      workspace_id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }): Scope => ({
      workspace_id: r.workspace_id,
      scope_id: r.id,
      owner_user_id: r.owner_user_id,
      visibility: r.visibility,
    });

    scopeShared = toScope(scopeRows.rows.find((r) => r.visibility === "shared")!);
    scopeAPriv = toScope(
      scopeRows.rows.find(
        (r) => r.visibility === "private" && r.owner_user_id === ownerA.userId,
      )!,
    );
    scopeBPriv = toScope(
      scopeRows.rows.find(
        (r) => r.visibility === "private" && r.owner_user_id === memberB.userId,
      )!,
    );

    // Seed accounts and categories across shared, A-private, and B-private scopes
    await withScope(
      ctxA,
      async (tx) => {
        const sAcc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
           VALUES ($1, $2, $3, 'shared', 'Shared Main PLN', 'checking', 'PLN', 100000, '2026-01-01')
           RETURNING id`,
          [workspaceId, scopeShared.scope_id, scopeShared.owner_user_id],
        );
        sharedAccId = sAcc.rows[0]!.id;

        const sAcc2 = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
           VALUES ($1, $2, $3, 'shared', 'Shared Cash PLN', 'cash', 'PLN', 50000, '2026-01-01')
           RETURNING id`,
          [workspaceId, scopeShared.scope_id, scopeShared.owner_user_id],
        );
        sharedSecondAccId = sAcc2.rows[0]!.id;

        const sEurAcc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
           VALUES ($1, $2, $3, 'shared', 'Shared EUR', 'checking', 'EUR', 50000, '2026-01-01')
           RETURNING id`,
          [workspaceId, scopeShared.scope_id, scopeShared.owner_user_id],
        );
        sharedEurAccId = sEurAcc.rows[0]!.id;

        const aPrivAcc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
           VALUES ($1, $2, $3, 'private', 'Owner A Private', 'checking', 'PLN', 50000, '2026-01-01')
           RETURNING id`,
          [workspaceId, scopeAPriv.scope_id, scopeAPriv.owner_user_id],
        );
        ownerPrivAccId = aPrivAcc.rows[0]!.id;

        const cGroc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.categories (workspace_id, scope_id, owner_user_id, visibility, name, kind)
           VALUES ($1, $2, $3, 'shared', 'Groceries', 'expense')
           RETURNING id`,
          [workspaceId, scopeShared.scope_id, scopeShared.owner_user_id],
        );
        sharedCatGroceriesId = cGroc.rows[0]!.id;

        const cHome = await tx.client.query<{ id: string }>(
          `INSERT INTO public.categories (workspace_id, scope_id, owner_user_id, visibility, name, kind)
           VALUES ($1, $2, $3, 'shared', 'Household Supplies', 'expense')
           RETURNING id`,
          [workspaceId, scopeShared.scope_id, scopeShared.owner_user_id],
        );
        sharedCatHomeId = cHome.rows[0]!.id;

        const cPriv = await tx.client.query<{ id: string }>(
          `INSERT INTO public.categories (workspace_id, scope_id, owner_user_id, visibility, name, kind)
           VALUES ($1, $2, $3, 'private', 'Owner Private Hobby', 'expense')
           RETURNING id`,
          [workspaceId, scopeAPriv.scope_id, scopeAPriv.owner_user_id],
        );
        ownerPrivCatId = cPriv.rows[0]!.id;
      },
      { pool: appPool },
    );

    await withScope(
      ctxB,
      async (tx) => {
        const bAcc = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (workspace_id, scope_id, owner_user_id, visibility, name, kind, currency, opening_balance_minor, opening_balance_on)
           VALUES ($1, $2, $3, 'private', 'Member B Private', 'checking', 'PLN', 50000, '2026-01-01')
           RETURNING id`,
          [workspaceId, scopeBPriv.scope_id, scopeBPriv.owner_user_id],
        );
        memberBPrivAccId = bAcc.rows[0]!.id;
      },
      { pool: appPool },
    );
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("ranks two same-amount transactions within ±2 days by date distance and creates ZERO auto-links", async () => {
    // Seed 2 matching transactions at -2d and +1d, plus non-matching decoys (far date, EUR, voided, transfer, B-private)
    const { docId, txNearId, txFartherId, bPrivTxId } = await withScope(
      ctxA,
      async (tx) => {
        // +1 day from 2026-04-10 (distance = 1 -> MUST rank first)
        const nearId = await post(
          tx,
          sharedAccId,
          {
            sourceId: null,
            booked: "2026-04-11",
            occurred: "2026-04-10",
            amount: { minor: -1000n, currency: "PLN" },
            payee: "Biedronka #1",
            title: "Card payment near",
          },
          identityPlnQuote("2026-04-11"),
        );

        // -2 days from 2026-04-10 (distance = 2 -> MUST rank second)
        const fartherId = await post(
          tx,
          sharedAccId,
          {
            sourceId: null,
            booked: "2026-04-08",
            occurred: "2026-04-08",
            amount: { minor: -1000n, currency: "PLN" },
            payee: "Biedronka #2",
            title: "Card payment -2d",
          },
          identityPlnQuote("2026-04-08"),
        );

        // Decoy 1: outside ±7d window
        await post(
          tx,
          sharedAccId,
          {
            sourceId: null,
            booked: "2026-04-25",
            occurred: null,
            amount: { minor: -1000n, currency: "PLN" },
            payee: "Far Away Store",
            title: "Outside window",
          },
          identityPlnQuote("2026-04-25"),
        );

        // Decoy 2: different currency (EUR -1000)
        await post(
          tx,
          sharedEurAccId,
          {
            sourceId: null,
            booked: "2026-04-10",
            occurred: null,
            amount: { minor: -1000n, currency: "EUR" },
            payee: "Euro Cafe",
            title: "EUR expense",
          },
          {
            instrument: "EUR/PLN",
            currency: "PLN",
            value: { n: 430n, d: 100n },
            at: "2026-04-10T00:00:00.000Z",
            source: "nbp",
            basis: "fixing",
          },
        );

        // Decoy 3: voided transaction of same amount/day
        const voidedId = await post(
          tx,
          sharedAccId,
          {
            sourceId: null,
            booked: "2026-04-10",
            occurred: null,
            amount: { minor: -1000n, currency: "PLN" },
            payee: "Voided Store",
            title: "Voided entry",
          },
          identityPlnQuote("2026-04-10"),
        );
        await tx.client.query(
          `UPDATE public.transactions
           SET status = 'voided', voided_at = now(), revision = revision + 1
           WHERE id = $1::uuid`,
          [voidedId],
        );

        // Decoy 4: confirmed internal transfer pair of -1000 / +1000 on exact day
        const trLeftId = await post(
          tx,
          sharedAccId,
          {
            sourceId: null,
            booked: "2026-04-10",
            occurred: null,
            amount: { minor: -1000n, currency: "PLN" },
            payee: "Own Transfer Out",
            title: "Internal transfer",
          },
          identityPlnQuote("2026-04-10"),
        );
        const trRightId = await post(
          tx,
          sharedSecondAccId,
          {
            sourceId: null,
            booked: "2026-04-10",
            occurred: null,
            amount: { minor: 1000n, currency: "PLN" },
            payee: "Own Transfer In",
            title: "Internal transfer",
          },
          identityPlnQuote("2026-04-10"),
        );
        await tx.client.query(
          `INSERT INTO public.transfer_pairs (
             workspace_id, scope_id, owner_user_id, visibility,
             left_transaction_id, right_transaction_id, status
           )
           VALUES ($1, $2, $3, 'shared', $4, $5, 'confirmed')`,
          [
            workspaceId,
            scopeShared.scope_id,
            scopeShared.owner_user_id,
            trLeftId,
            trRightId,
          ],
        );

        // Upload shared receipt for 1000 PLN on 2026-04-10
        const uploadedId = await put(
          tx,
          scopeShared,
          Readable.from(createMinimalPdf("ambiguous-1000")),
          {
            storage,
            keyring,
            declaredFilename: "biedronka-10pln.pdf",
            declaredMime: "application/pdf",
            capturedOn: "2026-04-10",
            currency: "PLN",
            totalMinor: 1000n,
          },
        );

        return {
          docId: uploadedId,
          txNearId: nearId,
          txFartherId: fartherId,
          bPrivTxId: "",
        };
      },
      { pool: appPool },
    );

    // Seed Member B private transaction of exact same amount & day — MUST stay invisible to Owner A
    const createdBPrivTxId = await withScope(
      ctxB,
      async (tx) =>
        post(
          tx,
          memberBPrivAccId,
          {
            sourceId: null,
            booked: "2026-04-10",
            occurred: null,
            amount: { minor: -1000n, currency: "PLN" },
            payee: "Member B Private Secret",
            title: "Secret expense",
          },
          identityPlnQuote("2026-04-10"),
        ),
      { pool: appPool },
    );
    expect(createdBPrivTxId).toBeTruthy();
    void bPrivTxId;

    // Brief vector 1: suggest(tx, day, amount) returns BOTH ranked candidates and ZERO auto-links!
    const { candidates, detailed, autoLinks } = await withScope(
      ctxA,
      async (tx) => {
        const ids = await suggest(tx, "2026-04-10", {
          minor: 1000n,
          currency: "PLN",
        });
        const det = await suggestDetailed(
          tx,
          "2026-04-10",
          { minor: -1000n, currency: "PLN" },
          { scopeId: scopeShared.scope_id },
        );
        const linkRes = await tx.client.query<{ id: string }>(
          `SELECT id FROM public.document_transaction_links WHERE document_id = $1::uuid`,
          [docId],
        );
        return { candidates: ids, detailed: det, autoLinks: linkRes.rows };
      },
      { pool: appPool },
    );

    expect(candidates).toHaveLength(2);
    expect(candidates).toEqual([txNearId, txFartherId]);
    expect(candidates).not.toContain(createdBPrivTxId);
    expect(detailed[0]!.dayDistance).toBe(1);
    expect(detailed[1]!.dayDistance).toBe(2);
    expect(autoLinks).toHaveLength(0);

    // HTTP endpoint GET /api/v1/documents/:id/suggestions mirrors the exact ranking and 0 auto-links
    const suggRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${docId}/suggestions`,
      headers: {
        cookie: ownerA.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(suggRes.statusCode).toBe(200);
    const suggBody = suggRes.json() as {
      autoLinkedCount: number;
      candidates: Array<{ transactionId: string; dayDistance: number }>;
    };
    expect(suggBody.autoLinkedCount).toBe(0);
    expect(suggBody.candidates).toHaveLength(2);
    expect(suggBody.candidates.map((c) => c.transactionId)).toEqual([
      txNearId,
      txFartherId,
    ]);
  });

  it("rejects mismatched receipt items (600 + 401 vs 1000 -> 422) and applies valid discounted items via split() without re-debiting account balance", async () => {
    const { docId, txId, balanceBefore } = await withScope(
      ctxA,
      async (tx) => {
        const createdTxId = await post(
          tx,
          sharedAccId,
          {
            sourceId: null,
            booked: "2026-05-05",
            occurred: "2026-05-05",
            amount: { minor: -1000n, currency: "PLN" },
            payee: "Lidl",
            title: "Grocery + soap receipt",
          },
          identityPlnQuote("2026-05-05"),
        );

        const uploadedDocId = await put(
          tx,
          scopeShared,
          Readable.from(createMinimalPdf("lidl-1000")),
          {
            storage,
            keyring,
            declaredFilename: "lidl.pdf",
            declaredMime: "application/pdf",
            capturedOn: "2026-05-05",
            currency: "PLN",
            totalMinor: 1000n,
          },
        );

        // User explicitly confirms 1:1 link
        await replaceDocumentLinks(tx, ctxA, uploadedDocId, [
          { transactionId: createdTxId, allocatedMinor: 1000n },
        ]);

        const bal = await balance(tx, sharedAccId, "2026-05-31");
        return { docId: uploadedDocId, txId: createdTxId, balanceBefore: bal };
      },
      { pool: appPool },
    );

    // 1. Brief vector 2: Save items 600 + 401 = 1001 against 1000 -> applyItems MUST reject with 422!
    const saveBadRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        items: [
          {
            label: "Chleb żytni",
            quantityMilli: 1000,
            grossMinor: "600",
            discountMinor: "0",
            categoryId: sharedCatGroceriesId,
          },
          {
            label: "Mydło w płynie",
            quantityMilli: 1000,
            grossMinor: "401",
            discountMinor: "0",
            categoryId: sharedCatHomeId,
          },
        ],
      },
    });
    expect(saveBadRes.statusCode).toBe(200);

    // Domain applyItems -> 422 RECEIPT_ITEMS_SUM_MISMATCH
    await expect(
      withScope(ctxA, (tx) => applyItems(tx, docId), { pool: appPool }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ValidationError &&
        err.statusCode === 422 &&
        err.code === "RECEIPT_ITEMS_SUM_MISMATCH",
    );

    // HTTP POST /api/v1/documents/:id/apply-items -> 422 RECEIPT_ITEMS_SUM_MISMATCH & zero splits written
    const applyBadRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${docId}/apply-items`,
      headers: authedWriteHeaders(ownerA),
      payload: {},
    });
    expect(applyBadRes.statusCode).toBe(422);
    expect((applyBadRes.json() as { code: string }).code).toBe(
      "RECEIPT_ITEMS_SUM_MISMATCH",
    );

    const splitsAfterBad = await withScope(
      ctxA,
      async (tx) => {
        const res = await tx.client.query<{ id: string }>(
          `SELECT id FROM public.splits WHERE transaction_id = $1::uuid`,
          [txId],
        );
        return res.rows;
      },
      { pool: appPool },
    );
    expect(splitsAfterBad).toHaveLength(0);

    // 2. Replace with valid discounted items: (700 - 100 = 600) + 400 = 1000 -> PASS & zero re-debit!
    const saveGoodRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${docId}/items`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        validateTotal: true,
        items: [
          {
            label: "Chleb żytni (rabat -1 zł)",
            quantityMilli: 2000,
            grossMinor: "700",
            discountMinor: "100",
            categoryId: sharedCatGroceriesId,
            notes: "Promocja weekendowa",
          },
          {
            label: "Mydło w płynie",
            quantityMilli: 1000,
            grossMinor: "400",
            discountMinor: "0",
            categoryId: sharedCatHomeId,
          },
        ],
      },
    });
    expect(saveGoodRes.statusCode).toBe(200);
    const savedDetail = saveGoodRes.json() as {
      items: Array<{ amountMinor: string; discountMinor: string }>;
      totals: { itemsGrossMinor: string; itemsDiscountMinor: string; itemsNetMinor: string };
    };
    expect(savedDetail.items).toHaveLength(2);
    expect(savedDetail.totals).toMatchObject({
      itemsGrossMinor: "1100",
      itemsDiscountMinor: "100",
      itemsNetMinor: "1000",
    });

    const applyGoodRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${docId}/apply-items`,
      headers: authedWriteHeaders(ownerA),
      payload: {},
    });
    expect(applyGoodRes.statusCode).toBe(200);
    const applyBody = applyGoodRes.json() as {
      appliedSplitsCount: number;
      transaction: {
        id: string;
        amountMinor: string;
        splits: Array<{ categoryId: string; amountMinor: string; note: string | null }>;
      };
    };
    expect(applyBody.appliedSplitsCount).toBe(2);
    expect(applyBody.transaction.id).toBe(txId);
    expect(applyBody.transaction.amountMinor).toBe("-1000");
    expect(applyBody.transaction.splits).toHaveLength(2);
    expect(applyBody.transaction.splits.map((s) => s.amountMinor)).toEqual([
      "-600",
      "-400",
    ]);
    expect(applyBody.transaction.splits.map((s) => s.categoryId)).toEqual([
      sharedCatGroceriesId,
      sharedCatHomeId,
    ]);

    // Account balance MUST NOT change (zero re-debit!)
    const balanceAfter = await withScope(
      ctxA,
      (tx) => balance(tx, sharedAccId, "2026-05-31"),
      { pool: appPool },
    );
    expect(balanceAfter).toEqual(balanceBefore);

    // 3. Also test basket-wide uncategorized coupon discount line (gross 0, discount 100 -> net -100)
    await withScope(
      ctxA,
      async (tx) => {
        await saveReceiptItems(tx, ctxA, docId, [
          {
            label: "Zakupy spożywcze",
            quantityMilli: 1000,
            grossMinor: 700n,
            discountMinor: 0n,
            categoryId: sharedCatGroceriesId,
          },
          {
            label: "Chemia domowa",
            quantityMilli: 1000,
            grossMinor: 400n,
            discountMinor: 0n,
            categoryId: sharedCatHomeId,
          },
          {
            label: "Kupon rabatowy",
            quantityMilli: 1000,
            grossMinor: 0n,
            discountMinor: 100n,
            categoryId: null,
          },
        ]);
        const res = await applyItems(tx, docId);
        expect(res.appliedSplitsCount).toBe(2);
        const splitSum = res.transaction.splits.reduce(
          (acc, s) => acc + BigInt(s.amountMinor),
          0n,
        );
        expect(splitSum).toBe(-1000n);
      },
      { pool: appPool },
    );

    const balanceAfterCoupon = await withScope(
      ctxA,
      (tx) => balance(tx, sharedAccId, "2026-05-31"),
      { pool: appPool },
    );
    expect(balanceAfterCoupon).toEqual(balanceBefore);
  });

  it("supports N:M allocated links (1-doc -> 2-payments and 2-docs -> 1-payment), atomic multi-link edits, over-allocation rejection, and delete link release without changing account balances", async () => {
    const setup = await withScope(
      ctxA,
      async (tx) => {
        // Two payments for split-payment receipt: -600 (card) + -400 (cash)
        const pay1 = await post(
          tx,
          sharedAccId,
          {
            sourceId: null,
            booked: "2026-06-01",
            occurred: null,
            amount: { minor: -600n, currency: "PLN" },
            payee: "RTV Euro AGD",
            title: "Part 1 card",
          },
          identityPlnQuote("2026-06-01"),
        );
        const pay2 = await post(
          tx,
          sharedSecondAccId,
          {
            sourceId: null,
            booked: "2026-06-01",
            occurred: null,
            amount: { minor: -400n, currency: "PLN" },
            payee: "RTV Euro AGD",
            title: "Part 2 cash",
          },
          identityPlnQuote("2026-06-01"),
        );

        // One combined payment of -1000 covered by two receipts (600 + 400)
        const combinedPay = await post(
          tx,
          sharedAccId,
          {
            sourceId: null,
            booked: "2026-06-02",
            occurred: null,
            amount: { minor: -1000n, currency: "PLN" },
            payee: "Castorama",
            title: "Combined checkout",
          },
          identityPlnQuote("2026-06-02"),
        );

        const docSplitPay = await put(
          tx,
          scopeShared,
          Readable.from(createMinimalPdf("split-pay-1000")),
          {
            storage,
            keyring,
            declaredFilename: "rtv-1000.pdf",
            declaredMime: "application/pdf",
            capturedOn: "2026-06-01",
            currency: "PLN",
            totalMinor: 1000n,
          },
        );
        const docMultiA = await put(
          tx,
          scopeShared,
          Readable.from(createMinimalPdf("multi-a-600")),
          {
            storage,
            keyring,
            declaredFilename: "castorama-a.pdf",
            declaredMime: "application/pdf",
            capturedOn: "2026-06-02",
            currency: "PLN",
            totalMinor: 600n,
          },
        );
        const docMultiB = await put(
          tx,
          scopeShared,
          Readable.from(createMinimalPdf("multi-b-400")),
          {
            storage,
            keyring,
            declaredFilename: "castorama-b.pdf",
            declaredMime: "application/pdf",
            capturedOn: "2026-06-02",
            currency: "PLN",
            totalMinor: 400n,
          },
        );
        const docOverflow = await put(
          tx,
          scopeShared,
          Readable.from(createMinimalPdf("multi-overflow-100")),
          {
            storage,
            keyring,
            declaredFilename: "overflow.pdf",
            declaredMime: "application/pdf",
            capturedOn: "2026-06-02",
            currency: "PLN",
            totalMinor: 100n,
          },
        );

        const balMainBefore = await balance(tx, sharedAccId, "2026-06-30");
        const balCashBefore = await balance(tx, sharedSecondAccId, "2026-06-30");
        return {
          pay1,
          pay2,
          combinedPay,
          docSplitPay,
          docMultiA,
          docMultiB,
          docOverflow,
          balMainBefore,
          balCashBefore,
        };
      },
      { pool: appPool },
    );

    // 1. 1-doc -> 2-payments atomically in one PUT /documents/:id/links call
    const linkSplitRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${setup.docSplitPay}/links`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        links: [
          { transactionId: setup.pay1, allocatedMinor: "600" },
          { transactionId: setup.pay2, allocatedMinor: "400" },
        ],
      },
    });
    expect(linkSplitRes.statusCode).toBe(200);
    const splitBody = linkSplitRes.json() as {
      links: Array<{ transactionId: string; allocatedMinor: string }>;
      totals: { allocatedTotalMinor: string };
    };
    expect(splitBody.links).toHaveLength(2);
    expect(splitBody.totals.allocatedTotalMinor).toBe("1000");

    // Atomic rebalance edit (500 + 300) in ONE transaction -> succeeds and leaves untouched balance
    const rebalanceRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${setup.docSplitPay}/links`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        links: [
          { transactionId: setup.pay1, allocatedMinor: "500" },
          { transactionId: setup.pay2, allocatedMinor: "300" },
        ],
      },
    });
    expect(rebalanceRes.statusCode).toBe(200);
    expect(
      (rebalanceRes.json() as { totals: { allocatedTotalMinor: string } }).totals
        .allocatedTotalMinor,
    ).toBe("800");

    // Over-allocating beyond document total (600 + 500 = 1100 > 1000) -> 422 LINK_ALLOCATION_EXCEEDS_DOCUMENT
    const exceedDocRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${setup.docSplitPay}/links`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        links: [
          { transactionId: setup.pay1, allocatedMinor: "600" },
          { transactionId: setup.pay2, allocatedMinor: "500" },
        ],
      },
    });
    expect(exceedDocRes.statusCode).toBe(422);
    expect((exceedDocRes.json() as { code: string }).code).toBe(
      "LINK_ALLOCATION_EXCEEDS_DOCUMENT",
    );

    // 2. 2-docs -> 1-payment (600 + 400 = 1000)
    const linkARes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${setup.docMultiA}/links`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        links: [{ transactionId: setup.combinedPay, allocatedMinor: "600" }],
      },
    });
    expect(linkARes.statusCode).toBe(200);

    const linkBRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${setup.docMultiB}/links`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        links: [{ transactionId: setup.combinedPay, allocatedMinor: "400" }],
      },
    });
    expect(linkBRes.statusCode).toBe(200);

    // 3rd doc trying to allocate 100 onto already-100%-allocated transaction -> 422 LINK_ALLOCATION_EXCEEDS_TRANSACTION
    const linkOverflowRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${setup.docOverflow}/links`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        links: [{ transactionId: setup.combinedPay, allocatedMinor: "100" }],
      },
    });
    expect(linkOverflowRes.statusCode).toBe(422);
    expect((linkOverflowRes.json() as { code: string }).code).toBe(
      "LINK_ALLOCATION_EXCEEDS_TRANSACTION",
    );

    // Deleting docMultiB cleanly deletes its link and frees 400 minor on combinedPay!
    const delBRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/documents/${setup.docMultiB}`,
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `m213-del-${crypto.randomUUID()}`,
      },
    });
    expect(delBRes.statusCode).toBe(204);

    // Now docOverflow (100) CAN link to combinedPay (600 + 100 <= 1000)!
    const linkAfterDelRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${setup.docOverflow}/links`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        links: [{ transactionId: setup.combinedPay, allocatedMinor: "100" }],
      },
    });
    expect(linkAfterDelRes.statusCode).toBe(200);

    // Verify account balances were NEVER modified by linking, rebalancing, or deleting documents
    const { balMainAfter, balCashAfter } = await withScope(
      ctxA,
      async (tx) => ({
        balMainAfter: await balance(tx, sharedAccId, "2026-06-30"),
        balCashAfter: await balance(tx, sharedSecondAccId, "2026-06-30"),
      }),
      { pool: appPool },
    );
    expect(balMainAfter).toEqual(setup.balMainBefore);
    expect(balCashAfter).toEqual(setup.balCashBefore);
  });

  it("creates a new posted transaction from a receipt via M1-11 post() + links atomically, debits once, and blocks over-posting", async () => {
    const { docId, balBefore } = await withScope(
      ctxA,
      async (tx) => {
        const uploadedId = await put(
          tx,
          scopeShared,
          Readable.from(createMinimalPdf("new-tx-2500")),
          {
            storage,
            keyring,
            declaredFilename: "aptekaria.pdf",
            declaredMime: "application/pdf",
            capturedOn: "2026-07-10",
            currency: "PLN",
            totalMinor: 2500n,
          },
        );
        const bal = await balance(tx, sharedAccId, "2026-07-31");
        return { docId: uploadedId, balBefore: bal };
      },
      { pool: appPool },
    );

    const idemKey = `m213-create-tx-${crypto.randomUUID()}`;
    const createRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${docId}/create-transaction`,
      headers: authedWriteHeaders(ownerA, idemKey),
      payload: {
        accountId: sharedAccId,
        bookedOn: "2026-07-10",
        amountMinor: "-2500",
        payee: "Apteka Gemini",
        title: "Zakup leków",
        categoryId: sharedCatHomeId,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdBody = createRes.json() as {
      transaction: { id: string; amountMinor: string; payee: string };
      links: Array<{ transactionId: string; allocatedMinor: string }>;
    };
    expect(createdBody.transaction.amountMinor).toBe("-2500");
    expect(createdBody.links).toHaveLength(1);
    expect(createdBody.links[0]).toMatchObject({
      transactionId: createdBody.transaction.id,
      allocatedMinor: "2500",
    });

    // Idempotent replay MUST NOT debit again
    const replayRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${docId}/create-transaction`,
      headers: authedWriteHeaders(ownerA, idemKey),
      payload: {
        accountId: sharedAccId,
        bookedOn: "2026-07-10",
        amountMinor: "-2500",
        payee: "Apteka Gemini",
        title: "Zakup leków",
        categoryId: sharedCatHomeId,
      },
    });
    expect(replayRes.statusCode).toBe(201);
    expect(replayRes.headers["idempotency-replayed"]).toBe("true");

    // Balance debited EXACTLY once (-2500n)
    const balAfter = await withScope(
      ctxA,
      (tx) => balance(tx, sharedAccId, "2026-07-31"),
      { pool: appPool },
    );
    expect(balAfter.minor).toBe(balBefore.minor - 2500n);

    // Calling create-transaction a second time with a NEW key -> rejected 422 LINK_ALLOCATION_EXCEEDS_DOCUMENT
    const dupCreateRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${docId}/create-transaction`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        accountId: sharedAccId,
        bookedOn: "2026-07-10",
        amountMinor: "-2500",
        payee: "Apteka Gemini",
      },
    });
    expect(dupCreateRes.statusCode).toBe(422);
    expect((dupCreateRes.json() as { code: string }).code).toBe(
      "LINK_ALLOCATION_EXCEEDS_DOCUMENT",
    );

    // Verify direct domain createTransactionForDocument rejects cross-scope account
    await expect(
      withScope(
        ctxA,
        (tx) =>
          createTransactionForDocument(tx, ctxA, docId, {
            accountId: ownerPrivAccId,
            bookedOn: "2026-07-10",
            amountMinor: "-100",
          }),
        { pool: appPool },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ValidationError && err.code === "SCOPE_MISMATCH",
    );
  });

  it("enforces metadata updates, search_tsv FTS refresh, card-secret blocking, cross-scope/RLS isolation, viewer 403, module gate, and intact audit chain", async () => {
    const { sharedDocId, ownerPrivTxId, bPrivDocId } = await withScope(
      ctxA,
      async (tx) => {
        const sDoc = await put(
          tx,
          scopeShared,
          Readable.from(createMinimalPdf("warranty-laptop")),
          {
            storage,
            keyring,
            declaredFilename: "xkom-faktura.pdf",
            declaredMime: "application/pdf",
            capturedOn: "2026-08-01",
            currency: "PLN",
            totalMinor: 499900n,
          },
        );
        const privTx = await post(
          tx,
          ownerPrivAccId,
          {
            sourceId: null,
            booked: "2026-08-01",
            occurred: null,
            amount: { minor: -499900n, currency: "PLN" },
            payee: "Private Vendor",
            title: "Private tx",
          },
          identityPlnQuote("2026-08-01"),
        );
        return { sharedDocId: sDoc, ownerPrivTxId: privTx, bPrivDocId: "" };
      },
      { pool: appPool },
    );

    const actualBPrivDocId = await withScope(
      ctxB,
      (tx) =>
        put(tx, scopeBPriv, Readable.from(createMinimalPdf("member-b-doc")), {
          storage,
          keyring,
          declaredFilename: "b-secret.pdf",
          declaredMime: "application/pdf",
          capturedOn: "2026-08-01",
          currency: "PLN",
          totalMinor: 5000n,
        }),
      { pool: appPool },
    );
    void bPrivDocId;

    // 1. PATCH /documents/:id updates metadata + warranties + refreshes search_tsv
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${sharedDocId}`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        vendorName: "x-kom Sp. z o.o.",
        warrantyUntil: "2028-08-01",
        statutoryWarrantyUntil: "2028-08-01",
        notes: "Laptop roboczy z rozszerzoną gwarancją",
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const patched = patchRes.json() as {
      canWrite: boolean;
      document: {
        vendorName: string | null;
        warrantyUntil: string | null;
        statutoryWarrantyUntil: string | null;
        notes: string | null;
      };
    };
    expect(patched.canWrite).toBe(true);
    expect(patched.document.vendorName).toBe("x-kom Sp. z o.o.");
    expect(patched.document.warrantyUntil).toBe("2028-08-01");
    expect(patched.document.statutoryWarrantyUntil).toBe("2028-08-01");
    expect(patched.document.notes).toBe("Laptop roboczy z rozszerzoną gwarancją");
    // Must never leak crypto/storage fields
    expect(patchRes.body).not.toContain("storage_key");
    expect(patchRes.body).not.toContain("wrapped_file_key");
    expect(patchRes.body).not.toContain("search_tsv");

    // Add receipt item & verify search_tsv matches both vendorName AND receipt item label
    const putItemsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${sharedDocId}/items`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        items: [
          {
            label: "ThinkPad T14s Gen6",
            quantityMilli: 1000,
            grossMinor: "499900",
            discountMinor: "0",
            categoryId: sharedCatHomeId,
          },
        ],
      },
    });
    expect(putItemsRes.statusCode).toBe(200);

    const ftsMatch = await withScope(
      ctxA,
      async (tx) => {
        const res = await tx.client.query<{ id: string }>(
          `SELECT id
           FROM public.documents
           WHERE id = $1::uuid
             AND search_tsv @@ plainto_tsquery('simple', 'ThinkPad gwarancją')`,
          [sharedDocId],
        );
        return res.rows;
      },
      { pool: appPool },
    );
    expect(ftsMatch).toHaveLength(1);

    // 2. PAN / CVV in vendorName, notes, or item.label -> 422 CARD_SECRET_FORBIDDEN
    const panPatchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/documents/${sharedDocId}`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        vendorName: "Shop 4111 1111 1111 1111",
      },
    });
    expect(panPatchRes.statusCode).toBe(422);
    expect((panPatchRes.json() as { code: string }).code).toBe(
      "CARD_SECRET_FORBIDDEN",
    );

    const cvvItemRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${sharedDocId}/items`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        items: [
          {
            label: "Item CVV 987",
            quantityMilli: 1000,
            grossMinor: "499900",
            discountMinor: "0",
          },
        ],
      },
    });
    expect(cvvItemRes.statusCode).toBe(422);
    expect((cvvItemRes.json() as { code: string }).code).toBe(
      "CARD_SECRET_FORBIDDEN",
    );

    // 3. Cross-scope link (shared doc -> Owner A private tx) & cross-scope category rejected!
    const crossScopeLinkRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${sharedDocId}/links`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        links: [{ transactionId: ownerPrivTxId, allocatedMinor: "499900" }],
      },
    });
    expect(crossScopeLinkRes.statusCode).toBe(422);
    expect((crossScopeLinkRes.json() as { code: string }).code).toBe(
      "SCOPE_MISMATCH",
    );

    const crossScopeCatRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${sharedDocId}/items`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        items: [
          {
            label: "Wrong scope cat",
            quantityMilli: 1000,
            grossMinor: "499900",
            discountMinor: "0",
            categoryId: ownerPrivCatId,
          },
        ],
      },
    });
    expect(crossScopeCatRes.statusCode).toBe(422);
    expect((crossScopeCatRes.json() as { code: string }).code).toBe(
      "INVALID_CATEGORY",
    );

    // 4. Household RLS: Owner A cannot see Member B's private doc (404)
    const privProbeRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${actualBPrivDocId}`,
      headers: {
        cookie: ownerA.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(privProbeRes.statusCode).toBe(404);

    // 5. Viewer C can GET shared doc (canWrite: false) and gets 403 on ALL mutations
    const viewerGetRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sharedDocId}`,
      headers: {
        cookie: viewerC.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(viewerGetRes.statusCode).toBe(200);
    expect((viewerGetRes.json() as { canWrite: boolean }).canWrite).toBe(false);

    for (const req of [
      {
        method: "PATCH" as const,
        url: `/api/v1/documents/${sharedDocId}`,
        payload: { vendorName: "Tamper" },
      },
      {
        method: "PUT" as const,
        url: `/api/v1/documents/${sharedDocId}/links`,
        payload: { links: [] },
      },
      {
        method: "PUT" as const,
        url: `/api/v1/documents/${sharedDocId}/items`,
        payload: { items: [] },
      },
      {
        method: "POST" as const,
        url: `/api/v1/documents/${sharedDocId}/apply-items`,
        payload: {},
      },
      {
        method: "POST" as const,
        url: `/api/v1/documents/${sharedDocId}/create-transaction`,
        payload: { accountId: sharedAccId, bookedOn: "2026-08-01", amountMinor: "-100" },
      },
    ]) {
      const res = await app.inject({
        method: req.method,
        url: req.url,
        headers: authedWriteHeaders(viewerC),
        payload: req.payload,
      });
      expect(res.statusCode, `viewer must get 403 on ${req.method} ${req.url}`).toBe(403);
    }

    // 6. Module gate: disabling receipts_invoices blocks writes (403 MODULE_DISABLED), keeps GET readable
    await withScope(
      ctxA,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.workspaces
           SET enabled_modules = '["household"]'::jsonb,
               revision = revision + 1
           WHERE id = $1::uuid`,
          [workspaceId],
        );
      },
      { pool: appPool },
    );
    try {
      const readWhenDisabled = await app.inject({
        method: "GET",
        url: `/api/v1/documents/${sharedDocId}`,
        headers: {
          cookie: ownerA.cookie,
          "x-workspace-id": workspaceId,
        },
      });
      expect(readWhenDisabled.statusCode).toBe(200);

      const writeWhenDisabled = await app.inject({
        method: "PATCH",
        url: `/api/v1/documents/${sharedDocId}`,
        headers: authedWriteHeaders(ownerA),
        payload: { notes: "blocked" },
      });
      expect(writeWhenDisabled.statusCode).toBe(403);
      expect((writeWhenDisabled.json() as { code: string }).code).toBe(
        "MODULE_DISABLED",
      );
    } finally {
      await withScope(
        ctxA,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.workspaces
             SET enabled_modules = '["household","receipts_invoices"]'::jsonb,
                 revision = revision + 1
             WHERE id = $1::uuid`,
            [workspaceId],
          );
        },
        { pool: appPool },
      );
    }

    // Also verify updateDocumentMetadata domain helper
    await withScope(
      ctxA,
      async (tx) => {
        const updated = await updateDocumentMetadata(tx, ctxA, sharedDocId, {
          notes: "Updated via domain helper",
        });
        expect(updated.document.notes).toBe("Updated via domain helper");
      },
      { pool: appPool },
    );

    // 7. Audit chain intact and records M2-13 actions
    const chain = await verifyAuditChain({ db: auditPool, keyring });
    expect(chain.ok).toBe(true);
    const auditActionsRes = await auditPool.query<{ action: string }>(
      `SELECT DISTINCT action FROM public.audit_events`,
    );
    const actions = new Set(auditActionsRes.rows.map((r) => r.action));
    expect(actions.has(AUDIT_ACTIONS.DOCUMENT_UPDATE)).toBe(true);
    expect(actions.has(AUDIT_ACTIONS.DOCUMENT_LINKS_UPDATE)).toBe(true);
    expect(actions.has(AUDIT_ACTIONS.DOCUMENT_ITEMS_UPDATE)).toBe(true);
    expect(actions.has(AUDIT_ACTIONS.DOCUMENT_ITEMS_APPLY)).toBe(true);
    expect(actions.has(AUDIT_ACTIONS.DOCUMENT_TRANSACTION_CREATE)).toBe(true);
  });

  it("blocks settlement-managed shared copy tampering (409), enforces multi-scope PAT auth before replay & single rate-limit count", async () => {
    // --- Finding 1: Settlement-managed shared receipt copies (source_settlement_id IS NOT NULL) ---
    // Owner A uploads a private receipt, posts a private transaction, and shares it via POST /api/v1/settlements
    const privDocId = await withScope(
      ctxA,
      (tx) =>
        put(tx, scopeAPriv, Readable.from(createMinimalPdf("settlement-orig")), {
          storage,
          keyring,
          declaredFilename: "shared-dinner.pdf",
          declaredMime: "application/pdf",
          capturedOn: "2026-08-10",
          currency: "PLN",
          totalMinor: 12000n,
          vendorName: "Bistro Domowe",
        }),
      { pool: appPool },
    );

    const privTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        accountId: ownerPrivAccId,
        bookedOn: "2026-08-10",
        amountMinor: "-12000",
        payee: "Bistro Domowe",
        title: "Kolacja do rozliczenia",
      },
    });
    expect(privTxRes.statusCode).toBe(201);
    const privTxId = (privTxRes.json() as { transaction: { id: Id } }).transaction.id;

    const shareRes = await app.inject({
      method: "POST",
      url: "/api/v1/settlements",
      headers: authedWriteHeaders(ownerA),
      payload: {
        transactionId: privTxId,
        includeReceipt: true,
        sourceDocumentId: privDocId,
      },
    });
    expect(shareRes.statusCode).toBe(201);
    const sharedCopyId = (
      shareRes.json() as { link: { sharedDocumentId: Id | null } }
    ).link.sharedDocumentId;
    expect(sharedCopyId).toBeTruthy();

    // Member B (write role on shared scope) can read the shared copy, and canWrite MUST be false
    const copyDetailRes = await app.inject({
      method: "GET",
      url: `/api/v1/documents/${sharedCopyId}`,
      headers: {
        cookie: memberB.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(copyDetailRes.statusCode).toBe(200);
    expect((copyDetailRes.json() as { canWrite: boolean }).canWrite).toBe(false);

    // Every single M2-13 mutation path MUST reject settlement-managed copies with 409 SETTLEMENT_MANAGED_DOCUMENT
    for (const req of [
      {
        method: "PATCH" as const,
        url: `/api/v1/documents/${sharedCopyId}`,
        payload: { vendorName: "Tampered by Member B" },
      },
      {
        method: "PUT" as const,
        url: `/api/v1/documents/${sharedCopyId}/links`,
        payload: { links: [] },
      },
      {
        method: "PUT" as const,
        url: `/api/v1/documents/${sharedCopyId}/items`,
        payload: {
          items: [
            {
              label: "Tampered item",
              quantityMilli: 1000,
              grossMinor: "12000",
              discountMinor: "0",
              categoryId: sharedCatGroceriesId,
            },
          ],
        },
      },
      {
        method: "POST" as const,
        url: `/api/v1/documents/${sharedCopyId}/apply-items`,
        payload: {},
      },
      {
        method: "POST" as const,
        url: `/api/v1/documents/${sharedCopyId}/create-transaction`,
        payload: {
          accountId: sharedAccId,
          bookedOn: "2026-08-10",
          amountMinor: "-12000",
          payee: "Tamper Tx",
        },
      },
    ]) {
      const res = await app.inject({
        method: req.method,
        url: req.url,
        headers: authedWriteHeaders(memberB),
        payload: req.payload,
      });
      expect(
        res.statusCode,
        `expected 409 on ${req.method} ${req.url} for settlement-managed copy`,
      ).toBe(409);
      expect((res.json() as { code: string }).code).toBe(
        "SETTLEMENT_MANAGED_DOCUMENT",
      );
    }

    // --- Finding 2: Multi-scope PAT auth enforced BEFORE idempotency replay & single rate-limit count ---
    const mintPat = async (name: string, scopes: string[]): Promise<string> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin,
          cookie: ownerA.cookie,
          "x-csrf-token": ownerA.csrfToken,
          "x-workspace-id": workspaceId,
          "content-type": "application/json",
        },
        payload: { name, scopes, expiresInDays: 7 },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { token: string }).token;
    };

    const receiptOnlyPat = await mintPat("Receipt-Only PAT", ["write:receipts"]);
    const bothScopesPat = await mintPat("Receipt+Tx PAT", [
      "write:receipts",
      "write:transactions",
    ]);

    const patDocId = await withScope(
      ctxA,
      (tx) =>
        put(tx, scopeShared, Readable.from(createMinimalPdf("pat-scope-doc")), {
          storage,
          keyring,
          declaredFilename: "pat-test.pdf",
          declaredMime: "application/pdf",
          capturedOn: "2026-08-12",
          currency: "PLN",
          totalMinor: 5000n,
          vendorName: "Kiosk PAT",
        }),
      { pool: appPool },
    );

    // 2a. Fresh call to create-transaction with receipt-only PAT -> 403 INSUFFICIENT_SCOPE
    const createDeniedFresh = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${patDocId}/create-transaction`,
      headers: {
        authorization: `Bearer ${receiptOnlyPat}`,
        "x-workspace-id": workspaceId,
        "idempotency-key": "pat-create-fresh-denied",
        "content-type": "application/json",
      },
      payload: {
        accountId: sharedAccId,
        bookedOn: "2026-08-12",
        amountMinor: "-5000",
        payee: "Kiosk PAT",
      },
    });
    expect(createDeniedFresh.statusCode).toBe(403);
    expect((createDeniedFresh.json() as { code: string }).code).toBe(
      "INSUFFICIENT_SCOPE",
    );

    // 2b. Succeed with both-scopes PAT (caches idempotency response), then replay SAME key with receipt-only PAT -> 403!
    const createIdempKey = `pat-create-replay-${crypto.randomUUID()}`;
    const createPayload = {
      accountId: sharedAccId,
      bookedOn: "2026-08-12",
      amountMinor: "-5000",
      payee: "Kiosk PAT",
      title: "Zakup PAT",
    };
    const createOkRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${patDocId}/create-transaction`,
      headers: {
        authorization: `Bearer ${bothScopesPat}`,
        "x-workspace-id": workspaceId,
        "idempotency-key": createIdempKey,
        "content-type": "application/json",
      },
      payload: createPayload,
    });
    expect(createOkRes.statusCode).toBe(201);
    const createdTxId = (createOkRes.json() as { transaction: { id: Id } })
      .transaction.id;

    // Replay same idempotency key with receipt-only PAT MUST NOT leak cached 201 -> 403 INSUFFICIENT_SCOPE
    const createReplayDenied = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${patDocId}/create-transaction`,
      headers: {
        authorization: `Bearer ${receiptOnlyPat}`,
        "x-workspace-id": workspaceId,
        "idempotency-key": createIdempKey,
        "content-type": "application/json",
      },
      payload: createPayload,
    });
    expect(createReplayDenied.statusCode).toBe(403);
    expect((createReplayDenied.json() as { code: string }).code).toBe(
      "INSUFFICIENT_SCOPE",
    );

    // Replay with both-scopes PAT returns cached 201
    const createReplayOk = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${patDocId}/create-transaction`,
      headers: {
        authorization: `Bearer ${bothScopesPat}`,
        "x-workspace-id": workspaceId,
        "idempotency-key": createIdempKey,
        "content-type": "application/json",
      },
      payload: createPayload,
    });
    expect(createReplayOk.statusCode).toBe(201);
    expect(createReplayOk.headers["idempotency-replayed"]).toBe("true");

    // 2c. Save receipt items (write:receipts alone is allowed for receipt items), then test apply-items
    const putItemsPatRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${patDocId}/items`,
      headers: {
        authorization: `Bearer ${receiptOnlyPat}`,
        "x-workspace-id": workspaceId,
        "idempotency-key": `pat-items-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        items: [
          {
            label: "Prasa",
            quantityMilli: 1000,
            grossMinor: "2000",
            discountMinor: "0",
            categoryId: sharedCatGroceriesId,
          },
          {
            label: "Kawa",
            quantityMilli: 1000,
            grossMinor: "3000",
            discountMinor: "0",
            categoryId: sharedCatHomeId,
          },
        ],
      },
    });
    expect(putItemsPatRes.statusCode).toBe(200);

    // apply-items mutates ledger splits -> receipt-only PAT MUST get 403 INSUFFICIENT_SCOPE
    const applyDeniedFresh = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${patDocId}/apply-items`,
      headers: {
        authorization: `Bearer ${receiptOnlyPat}`,
        "x-workspace-id": workspaceId,
        "idempotency-key": `pat-apply-denied-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: { transactionId: createdTxId },
    });
    expect(applyDeniedFresh.statusCode).toBe(403);
    expect((applyDeniedFresh.json() as { code: string }).code).toBe(
      "INSUFFICIENT_SCOPE",
    );

    // Both-scopes PAT succeeds and caches replay; receipt-only PAT replay STILL gets 403
    const applyIdempKey = `pat-apply-replay-${crypto.randomUUID()}`;
    const applyOkRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${patDocId}/apply-items`,
      headers: {
        authorization: `Bearer ${bothScopesPat}`,
        "x-workspace-id": workspaceId,
        "idempotency-key": applyIdempKey,
        "content-type": "application/json",
      },
      payload: { transactionId: createdTxId },
    });
    expect(applyOkRes.statusCode).toBe(200);

    const applyReplayDenied = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${patDocId}/apply-items`,
      headers: {
        authorization: `Bearer ${receiptOnlyPat}`,
        "x-workspace-id": workspaceId,
        "idempotency-key": applyIdempKey,
        "content-type": "application/json",
      },
      payload: { transactionId: createdTxId },
    });
    expect(applyReplayDenied.statusCode).toBe(403);
    expect((applyReplayDenied.json() as { code: string }).code).toBe(
      "INSUFFICIENT_SCOPE",
    );

    // 2d. Verify single rate-limit consumption per request on create-transaction (accountMax: 2 allows 2 calls, never double-counted)
    const rateLimitedApp = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: {
        enabled: true,
        ipMax: 100,
        ipTimeWindowMs: 60_000,
        accountMax: 2,
        accountTimeWindowMs: 60_000,
      },
      keyring,
      documentStorage: storage,
      documentBufferDir: bufferDir,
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
    try {
      const rlDoc1Id = await withScope(
        ctxA,
        (tx) =>
          put(tx, scopeShared, Readable.from(createMinimalPdf("rl-doc-1")), {
            storage,
            keyring,
            declaredFilename: "rl1.pdf",
            declaredMime: "application/pdf",
            capturedOn: "2026-08-13",
            currency: "PLN",
            totalMinor: 1100n,
          }),
        { pool: appPool },
      );
      const rlDoc2Id = await withScope(
        ctxA,
        (tx) =>
          put(tx, scopeShared, Readable.from(createMinimalPdf("rl-doc-2")), {
            storage,
            keyring,
            declaredFilename: "rl2.pdf",
            declaredMime: "application/pdf",
            capturedOn: "2026-08-13",
            currency: "PLN",
            totalMinor: 1200n,
          }),
        { pool: appPool },
      );

      // Call #1 consumes 1 of 2 quota
      const rlRes1 = await rateLimitedApp.inject({
        method: "POST",
        url: `/api/v1/documents/${rlDoc1Id}/create-transaction`,
        headers: {
          authorization: `Bearer ${bothScopesPat}`,
          "x-workspace-id": workspaceId,
          "idempotency-key": `rl-1-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          accountId: sharedAccId,
          bookedOn: "2026-08-13",
          amountMinor: "-1100",
          payee: "RL 1",
        },
      });
      expect(rlRes1.statusCode).toBe(201);

      // Call #2 consumes 2 of 2 quota (would 429 if authorize() ran twice per request!)
      const rlRes2 = await rateLimitedApp.inject({
        method: "POST",
        url: `/api/v1/documents/${rlDoc2Id}/create-transaction`,
        headers: {
          authorization: `Bearer ${bothScopesPat}`,
          "x-workspace-id": workspaceId,
          "idempotency-key": `rl-2-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          accountId: sharedAccId,
          bookedOn: "2026-08-13",
          amountMinor: "-1200",
          payee: "RL 2",
        },
      });
      expect(rlRes2.statusCode).toBe(201);

      // Call #3 exceeds quota -> 429
      const rlRes3 = await rateLimitedApp.inject({
        method: "POST",
        url: `/api/v1/documents/${rlDoc2Id}/create-transaction`,
        headers: {
          authorization: `Bearer ${bothScopesPat}`,
          "x-workspace-id": workspaceId,
          "idempotency-key": `rl-3-${crypto.randomUUID()}`,
          "content-type": "application/json",
        },
        payload: {
          accountId: sharedAccId,
          bookedOn: "2026-08-13",
          amountMinor: "-1200",
          payee: "RL 3",
        },
      });
      expect(rlRes3.statusCode).toBe(429);
    } finally {
      await rateLimitedApp.close();
    }
  });

  it("wipes receipt_items and search_tsv on soft-delete (absent from ZIP export), blocks mixed-currency null-doc links, and accepts all 14 multipart metadata fields", async () => {
    // --- Finding 5: Multipart upload with ALL 14 valid metadata fields + 1 file part (15 parts) ---
    const fullFieldsUpload = buildMultipartPayload({
      fields: {
        docType: "invoice",
        visibility: "shared",
        originalFilename: "faktura-pelna-14-pol.pdf",
        counterpartyTaxId: "PL5261040828",
        netMinor: "10000",
        vatMinor: "2300",
        vatRateBps: "2300",
        capturedOn: "2026-08-15",
        currency: "PLN",
        totalMinor: "12300",
        vendorName: "Sklep Kompletny Sp. z o.o.",
        warrantyUntil: "2028-08-15",
        statutoryWarrantyUntil: "2028-08-15",
        notes: "Pełny zestaw 14 pól formularza multipart z rękojmią.",
      },
      file: {
        filename: "faktura-pelna-14-pol.pdf",
        contentType: "application/pdf",
        data: createMinimalPdf("all-14-fields"),
      },
    });
    const fullUploadRes = await app.inject({
      method: "POST",
      url: "/api/v1/documents",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "content-type": `multipart/form-data; boundary=${fullFieldsUpload.boundary}`,
      },
      payload: fullFieldsUpload.payload,
    });
    expect(fullUploadRes.statusCode).toBe(201);
    const fullUploadedDoc = (
      fullUploadRes.json() as {
        document: {
          id: Id;
          vendorName: string | null;
          notes: string | null;
          warrantyUntil: string | null;
          statutoryWarrantyUntil: string | null;
          counterpartyTaxId: string | null;
          totalMinor: string | null;
        };
      }
    ).document;
    expect(fullUploadedDoc.vendorName).toBe("Sklep Kompletny Sp. z o.o.");
    expect(fullUploadedDoc.warrantyUntil).toBe("2028-08-15");
    expect(fullUploadedDoc.statutoryWarrantyUntil).toBe("2028-08-15");
    expect(fullUploadedDoc.counterpartyTaxId).toBe("PL5261040828");
    expect(fullUploadedDoc.totalMinor).toBe("12300");

    // --- Finding 3: Soft-deleting a document wipes receipt_items & search_tsv and omits child rows from ZIP export ---
    const saveDelItemsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${fullUploadedDoc.id}/items`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        items: [
          {
            label: "TajnaPozycjaDoUsunieciaXYZ",
            quantityMilli: 1000,
            grossMinor: "12300",
            discountMinor: "0",
            categoryId: sharedCatGroceriesId,
            notes: "Notatka poufna",
          },
        ],
      },
    });
    expect(saveDelItemsRes.statusCode).toBe(200);

    // Insert an active warranty alert for this document (M2-14 slot) so we verify cancellation & export exclusion
    await withScope(
      ctxA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.document_warranty_alerts (
             workspace_id, scope_id, owner_user_id, visibility,
             document_id, warranty_kind, due_on, window_days, status
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared',
             $4::uuid, 'warranty', '2028-08-15'::date, 30, 'active'
           )`,
          [workspaceId, scopeShared.scope_id, scopeShared.owner_user_id, fullUploadedDoc.id],
        );
      },
      { pool: appPool },
    );

    // Pre-delete: search_tsv is populated with the item label
    const preTsv = await adminPool.query<{ tsv: string }>(
      `SELECT search_tsv::text AS tsv FROM public.documents WHERE id = $1::uuid`,
      [fullUploadedDoc.id],
    );
    expect(preTsv.rows[0]?.tsv.toLowerCase()).toContain("tajnapozycjadousunieciaxyz");

    // Delete document via DELETE /api/v1/documents/:id
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/documents/${fullUploadedDoc.id}`,
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `m213-del-${crypto.randomUUID()}`,
      },
    });
    expect(delRes.statusCode).toBe(204);

    // Verify DB state after soft-delete: search_tsv cleared, receipt_items deleted, warranty alert cancelled
    const postDocRow = await adminPool.query<{ status: string; tsv: string }>(
      `SELECT status, search_tsv::text AS tsv FROM public.documents WHERE id = $1::uuid`,
      [fullUploadedDoc.id],
    );
    expect(postDocRow.rows[0]?.status).toBe("deleted");
    expect(postDocRow.rows[0]?.tsv).toBe("");

    const postItemsCount = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.receipt_items WHERE document_id = $1::uuid`,
      [fullUploadedDoc.id],
    );
    expect(Number(postItemsCount.rows[0]?.cnt)).toBe(0);

    const postAlertStatus = await adminPool.query<{ status: string }>(
      `SELECT status FROM public.document_warranty_alerts WHERE document_id = $1::uuid`,
      [fullUploadedDoc.id],
    );
    expect(postAlertStatus.rows[0]?.status).toBe("cancelled");

    // Verify ZIP export contains ZERO rows for the deleted document across receipt_items, links, alerts, and documents.json
    const exportRes = await app.inject({
      method: "GET",
      url: "/api/v1/export?view=all",
      headers: {
        cookie: ownerA.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(exportRes.statusCode).toBe(200);
    const zipEntries = await unzipJsonEntries(new Uint8Array(exportRes.rawPayload));
    const exportedItems = JSON.parse(zipEntries.get("receipt_items.json") ?? "[]") as Array<{
      document_id: string;
      label: string;
    }>;
    const exportedLinks = JSON.parse(
      zipEntries.get("document_transaction_links.json") ?? "[]",
    ) as Array<{ document_id: string }>;
    const exportedAlerts = JSON.parse(
      zipEntries.get("document_warranty_alerts.json") ?? "[]",
    ) as Array<{ document_id: string }>;
    const exportedDocs = JSON.parse(zipEntries.get("documents.json") ?? "[]") as Array<{
      id: string;
    }>;

    expect(exportedItems.some((r) => r.document_id === fullUploadedDoc.id)).toBe(false);
    expect(exportedItems.some((r) => r.label === "TajnaPozycjaDoUsunieciaXYZ")).toBe(false);
    expect(exportedLinks.some((r) => r.document_id === fullUploadedDoc.id)).toBe(false);
    expect(exportedAlerts.some((r) => r.document_id === fullUploadedDoc.id)).toBe(false);
    expect(exportedDocs.some((d) => d.id === fullUploadedDoc.id)).toBe(false);

    // --- Finding 4: Mixed-currency transaction links rejected when documents.currency IS NULL ---
    const plnTxId = await withScope(
      ctxA,
      (tx) =>
        post(
          tx,
          sharedAccId,
          {
            sourceId: null,
            booked: "2026-08-16",
            occurred: "2026-08-16",
            amount: { minor: -2000n, currency: "PLN" },
            payee: "PLN Merchant",
            title: "PLN tx",
          },
          identityPlnQuote("2026-08-16"),
        ),
      { pool: appPool },
    );

    const eurTxId = await withScope(
      ctxA,
      (tx) =>
        post(
          tx,
          sharedEurAccId,
          {
            sourceId: null,
            booked: "2026-08-16",
            occurred: "2026-08-16",
            amount: { minor: -2000n, currency: "EUR" },
            payee: "EUR Merchant",
            title: "EUR tx",
          },
          {
            instrument: "EUR/PLN",
            currency: "PLN",
            value: { n: 430n, d: 100n },
            at: "2026-08-16T00:00:00.000Z",
            source: "nbp",
            basis: "fixing",
          },
        ),
      { pool: appPool },
    );

    // Upload a document with currency: null and totalMinor: null
    const nullCurDocId = await withScope(
      ctxA,
      (tx) =>
        put(tx, scopeShared, Readable.from(createMinimalPdf("null-currency-doc")), {
          storage,
          keyring,
          declaredFilename: "no-currency.pdf",
          declaredMime: "application/pdf",
          capturedOn: "2026-08-16",
          currency: null,
          totalMinor: null,
        }),
      { pool: appPool },
    );

    // Attempt to link both PLN and EUR transactions in one PUT /links call -> 422 CURRENCY_MISMATCH
    const mixedLinksRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${nullCurDocId}/links`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        links: [
          { transactionId: plnTxId, allocatedMinor: "2000" },
          { transactionId: eurTxId, allocatedMinor: "2000" },
        ],
      },
    });
    expect(mixedLinksRes.statusCode).toBe(422);
    expect((mixedLinksRes.json() as { code: string }).code).toBe(
      "CURRENCY_MISMATCH",
    );

    // Link single PLN transaction succeeds (200)
    const singlePlnLinkRes = await app.inject({
      method: "PUT",
      url: `/api/v1/documents/${nullCurDocId}/links`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        links: [{ transactionId: plnTxId, allocatedMinor: "2000" }],
      },
    });
    expect(singlePlnLinkRes.statusCode).toBe(200);

    // Then attempting POST /create-transaction against the EUR account while PLN link exists -> 422 CURRENCY_MISMATCH
    const mixedCreateTxRes = await app.inject({
      method: "POST",
      url: `/api/v1/documents/${nullCurDocId}/create-transaction`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        accountId: sharedEurAccId,
        bookedOn: "2026-08-16",
        amountMinor: "-1500",
        payee: "EUR conflict",
      },
    });
    expect(mixedCreateTxRes.statusCode).toBe(422);
    expect((mixedCreateTxRes.json() as { code: string }).code).toBe(
      "CURRENCY_MISMATCH",
    );
  });
});
