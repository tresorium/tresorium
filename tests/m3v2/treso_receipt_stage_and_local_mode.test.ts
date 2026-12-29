import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import sharp from "../../apps/api/node_modules/sharp/dist/index.mjs";
import { createAccount } from "../../apps/api/src/accounts.js";
import { syncIssueTermsCatalog } from "../../apps/api/src/bonds.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
  put,
} from "../../apps/api/src/documents/store.js";
import { replaceDocumentLinks } from "../../apps/api/src/documents/match.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { clearMarketProviderTestState } from "../../apps/api/src/marketProviders.js";
import { createCategoryApi, createRuleApi } from "../../apps/api/src/rules.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createTransaction } from "../../apps/api/src/transactions.js";
import {
  resetTresoRateLimitState,
  setTresoRateLimitOverridesForTest,
} from "../../apps/api/src/treso/localRoutes.js";
import { clearValuationRefreshState } from "../../apps/api/src/valuations.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  AiProposalResponseSchema,
  ApproveAiProposalResponseSchema,
  PostTresoCommandResponseSchema,
  PostTresoReceiptStageResponseSchema,
  PostTresoReportResponseSchema,
} from "../../packages/contracts/src/http.js";
import { setEnabledModules } from "../../packages/core/src/modules.js";
import type { Ctx, Day, Id, Scope } from "../../packages/core/src/types.js";
import { migrate, type ScopeDb, withScope } from "../../packages/db/src/index.js";
import {
  createOfflineMockAgent,
  NBP_API_ORIGIN,
} from "../../packages/providers/src/fx.js";
import { clearInFlightQuoteState } from "../../packages/providers/src/quotes.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

interface TestUser {
  readonly userId: Id;
  readonly email: string;
  readonly cookie: string;
  readonly csrfToken: string;
}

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

function listenServer(server: http.Server, host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected numeric TCP port"));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function createTxTrackingPool(inner: TestPgPool): {
  readonly pool: ScopeDb;
  readonly getActiveTransactions: () => number;
} {
  let activeTransactions = 0;
  const pool: ScopeDb = {
    async connect() {
      const client = await inner.connect();
      let clientInTx = false;
      const origQuery = client.query.bind(client);
      const origRelease = client.release.bind(client);
      const wrappedClient = Object.create(client) as typeof client;
      wrappedClient.query = ((...args: Parameters<typeof origQuery>) => {
        const sql =
          typeof args[0] === "string"
            ? args[0]
            : typeof (args[0] as { text?: unknown } | undefined)?.text ===
                "string"
              ? String((args[0] as { text: string }).text)
              : "";
        const normalized = sql.trim().toUpperCase();
        if (normalized.startsWith("BEGIN")) {
          if (!clientInTx) {
            clientInTx = true;
            activeTransactions += 1;
          }
        } else if (
          normalized.startsWith("COMMIT") ||
          normalized.startsWith("ROLLBACK")
        ) {
          if (clientInTx) {
            clientInTx = false;
            activeTransactions = Math.max(0, activeTransactions - 1);
          }
        }
        return origQuery(...args);
      }) as typeof origQuery;
      wrappedClient.release = ((err?: Error | boolean) => {
        if (clientInTx) {
          clientInTx = false;
          activeTransactions = Math.max(0, activeTransactions - 1);
        }
        return origRelease(err);
      }) as typeof origRelease;
      return wrappedClient;
    },
  };
  return {
    pool,
    getActiveTransactions: () => activeTransactions,
  };
}

function makeOpenAiResponsesEnvelope(payloadObj: unknown): Record<string, unknown> {
  const jsonText =
    typeof payloadObj === "string" ? payloadObj : JSON.stringify(payloadObj);
  return {
    id: `resp_${crypto.randomBytes(6).toString("hex")}`,
    object: "response",
    status: "completed",
    output_text: jsonText,
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: jsonText }],
      },
    ],
  };
}

function buildMultipartPayload(params: {
  readonly fields?: Record<string, string>;
  readonly file: {
    readonly fieldName?: string;
    readonly filename: string;
    readonly contentType: string;
    readonly data: Buffer;
  };
}): { readonly boundary: string; readonly payload: Buffer } {
  const boundary = `----TresoriumTresoStage${crypto.randomBytes(8).toString("hex")}`;
  const chunks: Buffer[] = [];
  for (const [key, value] of Object.entries(params.fields ?? {})) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  }
  const fieldName = params.file.fieldName ?? "file";
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${params.file.filename}"\r\nContent-Type: ${params.file.contentType}\r\n\r\n`,
      "utf8",
    ),
  );
  chunks.push(params.file.data);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));
  return {
    boundary,
    payload: Buffer.concat(chunks),
  };
}

async function createExifJpeg(): Promise<Buffer> {
  return await sharp({
    create: {
      width: 48,
      height: 36,
      channels: 3,
      background: { r: 245, g: 240, b: 230 },
    },
  })
    .withExif({
      IFD0: {
        Make: "TresoriumTestCam",
        Model: "ReceiptPhone-GPS-Secret",
      },
    })
    .jpeg({ quality: 85 })
    .toBuffer();
}

function createMinimalPdf(label: string): Buffer {
  const safeLabel = label.replace(/[()\\]/g, "");
  const body = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >> endobj\n4 0 obj << /Length ${safeLabel.length + 12} >> stream\nBT (${safeLabel}) Tj ET\nendstream endobj\nxref\n0 5\n0000000000 65535 f \ntrailer << /Size 5 /Root 1 0 R >>\nstartxref\n260\n%%EOF\n`;
  return Buffer.from(body, "ascii");
}

describe("Wave 1 Task 4 · Receipt-in-Chat Staging Endpoint & Mode A Zero-LLM Endpoints", () => {
  const origin = "http://localhost:3294";
  const fixedToday: Day = "2026-06-15";
  const fixedNowIso = "2026-06-15T12:00:00.000Z";
  const keyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
    authKey: crypto.randomBytes(32),
  });

  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let txTracker: ReturnType<typeof createTxTrackingPool>;
  let tempDir: string;
  let storage: DocumentStorageBackend;
  let bufferDir: string;

  let app: Awaited<ReturnType<typeof buildServer>>;
  let localServer: http.Server;
  let localPort: number;
  let localOrigin: string;

  let aiCalls = 0;
  let activeTxDuringAiCall = -1;
  let nextAiResponder: () => {
    readonly status: number;
    readonly rawBody?: string;
    readonly body?: unknown;
  } = () => ({
    status: 200,
    body: makeOpenAiResponsesEnvelope({
      vendor: "Biedronka",
      day: "2026-06-14",
      currency: "PLN",
      minor: 4820,
      docType: "receipt",
      vatMinor: 375,
      warrantyMonths: 12,
      items: [
        { label: "Mleko", minor: 1820, categoryId: null },
        { label: "Chleb", minor: 3000, categoryId: null },
      ],
    }),
  });

  let nbpCalls = 0;
  let activeTxDuringNbpCall = -1;
  let mockMarketAgent: ReturnType<typeof createOfflineMockAgent>;

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;
  let ownerPatToken: string;

  let workspaceId: Id;
  let ctxA: Ctx;
  let ctxB: Ctx;
  let ctxC: Ctx;

  let sharedScope: Scope;
  let ownerPrivateScope: Scope;
  let memberPrivateScope: Scope;

  let sharedMbankPlnAccId: Id;
  let sharedPkoPlnAccId: Id;
  let sharedEurAccId: Id;
  let ownerPrivatePlnAccId: Id;

  let sharedGroceriesCatId: Id;
  let sharedDiningCatId: Id;
  let ownerPrivateGroceriesCatId: Id;

  let matchingBiedronkaTxId: Id;
  let recentSharedUnlinkedTxIds: Id[] = [];
  let oldSharedTxId: Id;
  let linkedSharedTxId: Id;
  let ownerPrivateTxId: Id;

  async function signUpSession(name: string): Promise<TestUser> {
    const email = `treso-t4-${name.toLowerCase().replace(/\s+/g, "-")}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `TresoT4!-${crypto.randomBytes(6).toString("hex")}`;
    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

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
    return { userId, email, cookie: toCookieHeader(jar), csrfToken };
  }

  function writeHeaders(
    user: TestUser,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": `treso-t4-${crypto.randomUUID()}`,
      ...extra,
    };
  }

  function sessionPostHeaders(
    user: TestUser,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      ...extra,
    };
  }

  async function setOwnerAiSettings(payload: Record<string, unknown>): Promise<void> {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: writeHeaders(ownerA),
      payload,
    });
    expect(res.statusCode, res.body).toBe(200);
  }

  async function countProposals(): Promise<number> {
    const res = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.ai_proposals WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    return Number(res.rows[0]!.cnt);
  }

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-treso-t4-"));
    storage = createDiskStorageBackend(path.join(tempDir, "docs"));
    bufferDir = path.join(tempDir, "buf");
    await fs.mkdir(bufferDir, { recursive: true, mode: 0o700 });

    localServer = http.createServer((req, res) => {
      aiCalls += 1;
      activeTxDuringAiCall = txTracker.getActiveTransactions();
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const reply = nextAiResponder();
        res.statusCode = reply.status;
        res.setHeader("content-type", "application/json");
        if (reply.rawBody !== undefined) {
          res.end(reply.rawBody);
        } else {
          res.end(JSON.stringify(reply.body ?? {}));
        }
      });
    });
    localPort = await listenServer(localServer, "127.0.0.1");
    localOrigin = `http://127.0.0.1:${localPort}`;

    mockMarketAgent = createOfflineMockAgent();
    const nbpPool = mockMarketAgent.get(NBP_API_ORIGIN);
    nbpPool
      .intercept({
        path: /\/api\/exchangerates\/tables\/a\//i,
        method: "GET",
      })
      .reply(() => {
        nbpCalls += 1;
        activeTxDuringNbpCall = txTracker.getActiveTransactions();
        return {
          statusCode: 200,
          responseOptions: { headers: { "content-type": "application/json" } },
          data: JSON.stringify([
            {
              table: "A",
              no: "114/A/NBP/2026",
              effectiveDate: fixedToday,
              rates: [
                { currency: "euro", code: "EUR", mid: 4.3125 },
                { currency: "dolar amerykański", code: "USD", mid: 3.981 },
              ],
            },
          ]),
        };
      })
      .persist();

    nbpPool
      .intercept({
        path: (p) => p.startsWith("/api/cenyzlota/"),
        method: "GET",
      })
      .reply(() => {
        nbpCalls += 1;
        activeTxDuringNbpCall = txTracker.getActiveTransactions();
        return {
          statusCode: 200,
          responseOptions: { headers: { "content-type": "application/json" } },
          data: JSON.stringify([{ data: fixedToday, cena: 482.5 }]),
        };
      })
      .persist();

    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
      { max: 20 },
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
      { max: 10 },
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );
    await syncIssueTermsCatalog(workerPool);
    txTracker = createTxTrackingPool(appPool);

    app = await buildServer({
      staticDir: false,
      logger: false,
      verifyMigrations: false,
      pool: appPool,
      scopePool: txTracker.pool,
      workerPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: bufferDir,
      localAiOrigin: localOrigin,
      localAiProfile: "openai_responses_strict",
      rateLimit: false,
      fxOptions: {
        db: workerPool,
        now: () => fixedNowIso,
      },
      marketDispatcher: mockMarketAgent,
      now: () => fixedNowIso,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        secureCookies: false,
      },
    });
    await app.ready();

    ownerA = await signUpSession("Owner A");
    memberB = await signUpSession("Member B");
    viewerC = await signUpSession("Viewer C");

    await adminPool.query(
      `UPDATE auth."user" SET "emailVerified" = true WHERE id = ANY($1::uuid[])`,
      [[ownerA.userId, memberB.userId, viewerC.userId]],
    );

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Treso Task 4 Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = hh.workspace.id;
    ctxA = hh.ctx;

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

    // Mint a PAT for Owner A to verify strict requireSessionOnly: true rejection
    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: sessionPostHeaders(ownerA),
      payload: {
        name: "Treso T4 Session Guard PAT",
        scopes: ["read:finance", "write:accounts", "write:transactions", "write:receipts"],
        expiresInDays: 7,
      },
    });
    expect(patRes.statusCode, patRes.body).toBe(201);
    ownerPatToken = (patRes.json() as { token: string }).token;

    // Enable budgets, goals, receipts_invoices — keep ai_assistant DISABLED!
    await withScope(
      ctxA,
      async (tx) => {
        await setEnabledModules(tx, ["budgets", "goals", "receipts_invoices"]);
      },
      { pool: appPool },
    );

    // Ensure private scopes exist and inspect scope IDs
    const scopesRes = await adminPool.query<{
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
    for (const row of scopesRes.rows) {
      const desc: Scope = {
        workspace_id: row.workspace_id,
        scope_id: row.id,
        owner_user_id: row.owner_user_id,
        visibility: row.visibility,
      };
      if (row.visibility === "shared") sharedScope = desc;
      else if (row.owner_user_id === ownerA.userId) ownerPrivateScope = desc;
      else if (row.owner_user_id === memberB.userId) memberPrivateScope = desc;
    }
    expect(sharedScope).toBeTruthy();
    expect(ownerPrivateScope).toBeTruthy();
    expect(memberPrivateScope).toBeTruthy();

    // Seed accounts, categories, rules, and transactions for Mode A & Receipt matching
    await withScope(
      ctxA,
      async (tx) => {
        const mbank = await createAccount(tx, ctxA, {
          name: "mBank",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "1000000",
          openingBalanceOn: "2026-01-01",
        });
        sharedMbankPlnAccId = mbank.id;

        const pko = await createAccount(tx, ctxA, {
          name: "PKO",
          kind: "savings",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "500000",
          openingBalanceOn: "2026-01-01",
        });
        sharedPkoPlnAccId = pko.id;

        const eurAcc = await createAccount(tx, ctxA, {
          name: "Revolut EUR",
          kind: "checking",
          currency: "EUR",
          visibility: "shared",
          openingBalanceMinor: "100000",
          openingBalanceOn: "2026-01-01",
        });
        sharedEurAccId = eurAcc.id;

        const privAcc = await createAccount(tx, ctxA, {
          name: "Moje Konto",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "200000",
          openingBalanceOn: "2026-01-01",
        });
        ownerPrivatePlnAccId = privAcc.id;

        const groceries = await createCategoryApi(tx, ctxA, {
          name: "Jedzenie",
          kind: "expense",
          visibility: "shared",
        });
        sharedGroceriesCatId = groceries.id;

        const dining = await createCategoryApi(tx, ctxA, {
          name: "Restauracje",
          kind: "expense",
          visibility: "shared",
        });
        sharedDiningCatId = dining.id;

        const privGroceries = await createCategoryApi(tx, ctxA, {
          name: "Jedzenie prywatne",
          kind: "expense",
          visibility: "private",
        });
        ownerPrivateGroceriesCatId = privGroceries.id;

        // Deterministic rule: "Biedronka" -> Jedzenie (in shared scope)
        await createRuleApi(tx, ctxA, {
          name: "Reguła Biedronka",
          priority: 10,
          filters: { payee: "Biedronka" },
          categoryId: sharedGroceriesCatId,
          visibility: "shared",
          enabled: true,
        });

        // Deterministic rule in private scope
        await createRuleApi(tx, ctxA, {
          name: "Reguła Biedronka Prywatna",
          priority: 10,
          filters: { payee: "Biedronka" },
          categoryId: ownerPrivateGroceriesCatId,
          visibility: "private",
          enabled: true,
        });

        // Seed 6 recent unlinked shared PLN outflow transactions within last 14 days (2026-06-05 .. 2026-06-15)
        const recentPayees: Array<{ day: Day; minor: string; payee: string }> = [
          { day: "2026-06-05", minor: "-1500", payee: "Żabka 1" },
          { day: "2026-06-08", minor: "-2200", payee: "Rossmann" },
          { day: "2026-06-10", minor: "-3300", payee: "Apteka" },
          { day: "2026-06-12", minor: "-4100", payee: "Orlen" },
          { day: "2026-06-14", minor: "-4820", payee: "Biedronka Sklep 42" },
          { day: "2026-06-15", minor: "-5500", payee: "Lidl" },
        ];
        recentSharedUnlinkedTxIds = [];
        for (const item of recentPayees) {
          const created = await createTransaction(tx, ctxA, {
            accountId: sharedMbankPlnAccId,
            bookedOn: item.day,
            amountMinor: item.minor,
            payee: item.payee,
            title: item.payee,
            categoryId: sharedGroceriesCatId,
          });
          recentSharedUnlinkedTxIds.push(created.id);
          if (item.minor === "-4820") {
            matchingBiedronkaTxId = created.id;
          }
        }

        // Old (>14 days ago) transaction — must NOT appear in Mode A 14d recent candidates
        const oldTx = await createTransaction(tx, ctxA, {
          accountId: sharedMbankPlnAccId,
          bookedOn: "2026-05-01",
          amountMinor: "-9900",
          payee: "Stary Sklep",
          title: "Stary wydatek",
          categoryId: sharedGroceriesCatId,
        });
        oldSharedTxId = oldTx.id;

        // Already fully linked recent transaction — must NOT appear in unlinked candidates
        const linkedTx = await createTransaction(tx, ctxA, {
          accountId: sharedMbankPlnAccId,
          bookedOn: "2026-06-15",
          amountMinor: "-6400",
          payee: "Już Podpięty",
          title: "Linked expense",
          categoryId: sharedGroceriesCatId,
        });
        linkedSharedTxId = linkedTx.id;

        const existingDocBuf = await createExifJpeg();
        const existingDocId = await put(
          tx,
          sharedScope,
          Readable.from([existingDocBuf]),
          {
            storage,
            keyring,
            docType: "receipt",
            capturedOn: "2026-06-15",
            currency: "PLN",
            totalMinor: "6400",
            vendorName: "Już Podpięty",
            uploadedByUserId: ownerA.userId,
          },
        );
        await replaceDocumentLinks(tx, ctxA, existingDocId, [
          { transactionId: linkedSharedTxId, allocatedMinor: "6400" },
        ]);

        // Recent private-scope transaction — must NOT leak into shared staging candidates!
        const privTx = await createTransaction(tx, ctxA, {
          accountId: ownerPrivatePlnAccId,
          bookedOn: "2026-06-15",
          amountMinor: "-4820",
          payee: "Prywatna Biedronka",
          title: "Private tx",
          categoryId: ownerPrivateGroceriesCatId,
        });
        ownerPrivateTxId = privTx.id;
      },
      { pool: appPool },
    );
  }, 60_000);

  beforeEach(() => {
    aiCalls = 0;
    activeTxDuringAiCall = -1;
    nbpCalls = 0;
    activeTxDuringNbpCall = -1;
    clearValuationRefreshState();
    clearInFlightQuoteState();
    clearMarketProviderTestState();
    resetTresoRateLimitState();
    setTresoRateLimitOverridesForTest(null);
  });

  afterAll(async () => {
    setTresoRateLimitOverridesForTest(null);
    resetTresoRateLimitState();
    await app?.close();
    await closeServer(localServer);
    await mockMarketAgent?.close();
    await db?.cleanup();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }, 60_000);

  it("1. POST /api/v1/treso/command works with ai_assistant disabled (0 outbound calls): auto-categorizes expenses, runs instant reports, handles ambiguity, and enforces viewer/session/CSRF/card-secret guards", async () => {
    // 1a. Expense command "48,20 Biedronka" -> propose_transaction (local_command) with rule-matched category
    const expRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(ownerA),
      payload: { text: "48,20 Biedronka", view: "ours" },
    });
    expect(expRes.statusCode, expRes.body).toBe(200);
    const expBody = PostTresoCommandResponseSchema.parse(expRes.json());
    expect(expBody.kind).toBe("proposal");
    if (expBody.kind === "proposal") {
      expect(expBody.proposal.proposalKind).toBe("propose_transaction");
      expect(expBody.proposal.sourceMode).toBe("local_command");
      expect(expBody.proposal.status).toBe("pending");
      expect(expBody.proposal.actionPayload?.amountMinor).toBe("4820");
      expect(expBody.proposal.actionPayload?.currency).toBe("PLN");
      expect(expBody.proposal.actionPayload?.payee).toBe("Biedronka");
      expect(expBody.proposal.actionPayload?.categoryId).toBe(sharedGroceriesCatId);
      expect(expBody.proposal.actionPayload?.accountId).toBe(sharedMbankPlnAccId);
    }
    expect(aiCalls).toBe(0);
    expect(nbpCalls).toBe(0);

    // 1b. Budget, Goal, Transfer, and Refresh commands
    const budgetRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(ownerA),
      payload: { text: "budżet Jedzenie 1500", view: "ours" },
    });
    expect(budgetRes.statusCode, budgetRes.body).toBe(200);
    const budgetBody = PostTresoCommandResponseSchema.parse(budgetRes.json());
    expect(budgetBody.kind).toBe("proposal");
    if (budgetBody.kind === "proposal") {
      expect(budgetBody.proposal.proposalKind).toBe("propose_budget");
      expect(budgetBody.proposal.sourceMode).toBe("local_command");
      expect(budgetBody.proposal.budgetProposal?.categoryId).toBe(sharedGroceriesCatId);
      expect(budgetBody.proposal.budgetProposal?.limitMinor).toBe("150000");
    }

    const transferRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(ownerA),
      payload: { text: "przelew 500 mBank -> PKO", view: "ours" },
    });
    expect(transferRes.statusCode, transferRes.body).toBe(200);
    const transferBody = PostTresoCommandResponseSchema.parse(transferRes.json());
    expect(transferBody.kind).toBe("proposal");
    if (transferBody.kind === "proposal") {
      expect(transferBody.proposal.proposalKind).toBe("propose_transaction");
      expect(transferBody.proposal.actionPayload?.kind).toBe("transfer");
      expect(transferBody.proposal.actionPayload?.accountId).toBe(sharedMbankPlnAccId);
      expect(transferBody.proposal.actionPayload?.counterAccountId).toBe(sharedPkoPlnAccId);
      expect(transferBody.proposal.actionPayload?.amountMinor).toBe("50000");
    }

    const goalRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(ownerA),
      payload: { text: "cel Wakacje 8000", view: "all" },
    });
    expect(goalRes.statusCode, goalRes.body).toBe(200);
    const goalBody = PostTresoCommandResponseSchema.parse(goalRes.json());
    expect(goalBody.kind).toBe("proposal");
    if (goalBody.kind === "proposal") {
      expect(goalBody.proposal.proposalKind).toBe("propose_goal");
      expect(goalBody.proposal.goalProposal?.name).toBe("Wakacje");
      expect(goalBody.proposal.goalProposal?.targetMinor).toBe("800000");
    }

    // 1c. Instant report "wydatki" -> 0 proposals created, 0 outbound HTTP calls
    const countBeforeReport = await countProposals();
    const reportRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(ownerA),
      payload: { text: "wydatki", view: "ours" },
    });
    expect(reportRes.statusCode, reportRes.body).toBe(200);
    const reportBody = PostTresoCommandResponseSchema.parse(reportRes.json());
    expect(reportBody.kind).toBe("report");
    if (reportBody.kind === "report") {
      expect(reportBody.toolName).toBe("get_spending_breakdown");
      expect(reportBody.view).toBe("ours");
      expect(typeof reportBody.result.expenseMinor).toBe("string");
    }
    expect(await countProposals()).toBe(countBeforeReport);
    expect(aiCalls).toBe(0);

    // 1d. Ambiguous multi-step prose -> kind: "ambiguous" + 3 closest Quick Actions, 0 proposals created
    const ambigRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(ownerA),
      payload: { text: "podziel kolację i porównaj hipotekę", view: "all" },
    });
    expect(ambigRes.statusCode, ambigRes.body).toBe(200);
    const ambigBody = PostTresoCommandResponseSchema.parse(ambigRes.json());
    expect(ambigBody.kind).toBe("ambiguous");
    if (ambigBody.kind === "ambiguous") {
      expect(ambigBody.suggestedQuickActions).toHaveLength(3);
    }
    expect(await countProposals()).toBe(countBeforeReport);

    // 1e. Viewer RBAC: blocked (403 FORBIDDEN) on expense command, allowed (200) on "wydatki"
    const viewerExpRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(viewerC),
      payload: { text: "48,20 Biedronka", view: "ours" },
    });
    expect(viewerExpRes.statusCode).toBe(403);
    expect((viewerExpRes.json() as { code: string }).code).toBe("FORBIDDEN");
    expect(await countProposals()).toBe(countBeforeReport);

    const viewerReportRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(viewerC),
      payload: { text: "wydatki", view: "ours" },
    });
    expect(viewerReportRes.statusCode, viewerReportRes.body).toBe(200);
    const viewerReportBody = PostTresoCommandResponseSchema.parse(
      viewerReportRes.json(),
    );
    expect(viewerReportBody.kind).toBe("report");

    // 1f. Session-only enforcement (PAT rejected), CSRF guard, & Card secret rejected
    const patCmdRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: {
        authorization: `Bearer ${ownerPatToken}`,
        "x-workspace-id": workspaceId,
      },
      payload: { text: "wydatki" },
    });
    expect(patCmdRes.statusCode).toBe(403);
    expect((patCmdRes.json() as { code: string }).code).toBe("SESSION_REQUIRED");

    const missingCsrfRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": workspaceId,
      },
      payload: { text: "wydatki" },
    });
    expect(missingCsrfRes.statusCode).toBe(403);

    const cardSecretRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(ownerA),
      payload: { text: "48,20 karta 4532 1488 0343 6467" },
    });
    expect(cardSecretRes.statusCode).toBe(422);
    expect(aiCalls).toBe(0);
  });

  it("2. POST /api/v1/treso/proposals creates local_quick_action proposals and POST /api/v1/treso/proposals/:id/apply-refresh runs 3-phase refresh with 0 active DB tx during HTTP", async () => {
    // 2a. Quick-action proposal creation with ai_assistant disabled
    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/proposals",
      headers: writeHeaders(ownerA),
      payload: {
        proposalKind: "propose_refresh_free_quotes",
        args: {
          title: "Odśwież darmowe kursy",
          rationale: "Quick Action refresh NBP FX & Gold",
        },
        view: "ours",
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const created = AiProposalResponseSchema.parse(createRes.json());
    expect(created.proposal.proposalKind).toBe("propose_refresh_free_quotes");
    expect(created.proposal.sourceMode).toBe("local_quick_action");

    // Viewer cannot create quick-action proposals
    const viewerCreate = await app.inject({
      method: "POST",
      url: "/api/v1/treso/proposals",
      headers: writeHeaders(viewerC),
      payload: {
        proposalKind: "propose_refresh_free_quotes",
        args: { title: "Denied", rationale: "Viewer test" },
      },
    });
    expect(viewerCreate.statusCode).toBe(403);

    // 2b. Apply refresh via dedicated non-transactional route -> 0 active DB tx during NBP HTTP!
    const applyRes = await app.inject({
      method: "POST",
      url: `/api/v1/treso/proposals/${created.proposal.id}/apply-refresh`,
      headers: sessionPostHeaders(ownerA),
      payload: {},
    });
    expect(applyRes.statusCode, applyRes.body).toBe(200);
    const applied = ApproveAiProposalResponseSchema.parse(applyRes.json());
    expect(applied.proposal.status).toBe("approved");
    expect(applied.appliedResourceId).toBeNull();
    expect(applied.appliedResourceKind).toBe("market_refresh");
    expect(nbpCalls).toBeGreaterThanOrEqual(2);
    expect(activeTxDuringNbpCall).toBe(0);
    expect(aiCalls).toBe(0);

    // Viewer cannot apply refresh
    const viewerApply = await app.inject({
      method: "POST",
      url: `/api/v1/treso/proposals/${created.proposal.id}/apply-refresh`,
      headers: sessionPostHeaders(viewerC),
      payload: {},
    });
    expect(viewerApply.statusCode).toBe(403);
  });

  it("3. POST /api/v1/treso/report/:toolName runs deterministic report tools with ai_assistant disabled (0 outbound calls), rejects unknown/non-report tools with 400/404, and respects module gating", async () => {
    const budgetReportRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/report/get_budget_status",
      headers: sessionPostHeaders(ownerA),
      payload: { view: "ours" },
    });
    expect(budgetReportRes.statusCode, budgetReportRes.body).toBe(200);
    const budgetReport = PostTresoReportResponseSchema.parse(
      budgetReportRes.json(),
    );
    expect(budgetReport.toolName).toBe("get_budget_status");
    expect(budgetReport.view).toBe("ours");
    expect(Array.isArray(budgetReport.result.budgets)).toBe(true);
    expect(aiCalls).toBe(0);

    // Viewer can run read-only report tools
    const viewerBudgetRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/report/get_budget_status",
      headers: sessionPostHeaders(viewerC),
      payload: { view: "ours" },
    });
    expect(viewerBudgetRes.statusCode, viewerBudgetRes.body).toBe(200);

    // Unknown tool rejected with 400/404
    const unknownRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/report/drop_all_tables",
      headers: sessionPostHeaders(ownerA),
      payload: {},
    });
    expect([400, 404]).toContain(unknownRes.statusCode);

    // Non-report session context tool rejected with 400/404
    const contextToolRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/report/list_accounts",
      headers: sessionPostHeaders(ownerA),
      payload: {},
    });
    expect([400, 404]).toContain(contextToolRes.statusCode);

    // Module-gated report tool fails closed when required module is disabled
    const disabledModRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/report/get_data_health",
      headers: sessionPostHeaders(ownerA),
      payload: { view: "all" },
    });
    expect(disabledModRes.statusCode).toBe(403);
    expect((disabledModRes.json() as { code: string }).code).toBe("MODULE_DISABLED");
    expect(aiCalls).toBe(0);
  });

  it("4. POST /api/v1/treso/receipt-stage Mode A (consent_receipt_ocr=false / provider disabled): stages EXIF-stripped WebP with 0 outbound HTTP calls, returns top 5 recent unlinked same-scope candidates, and supports pre-upload scope selection", async () => {
    await setOwnerAiSettings({
      providerMode: "disabled",
      consents: {
        receiptOcr: false,
        categorySuggestions: false,
        bankPdfPreview: false,
        assistant: false,
      },
    });

    const exifJpeg = await createExifJpeg();
    expect(exifJpeg.includes(Buffer.from("ReceiptPhone-GPS-Secret"))).toBe(true);

    // Stage into shared scope (pre-upload scope selection in view=all)
    const upload = buildMultipartPayload({
      fields: { visibility: "shared" },
      file: {
        filename: "paragon-exif.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage?view=all",
      headers: sessionPostHeaders(ownerA, {
        "content-type": `multipart/form-data; boundary=${upload.boundary}`,
      }),
      payload: upload.payload,
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = PostTresoReceiptStageResponseSchema.parse(res.json());
    expect(aiCalls).toBe(0);
    expect(body.ocrUsed).toBe(false);
    expect(body.ocrWarningCode).toBeNull();
    expect(body.proposal.proposalKind).toBe("propose_receipt_commit");
    expect(body.proposal.sourceMode).toBe("chat_receipt");
    expect(body.proposal.stagedDocumentId).toBe(body.stagedDocumentId);
    expect(body.proposal.visibility).toBe("shared");
    expect(body.document?.mimeType).toBe("image/webp");
    expect(body.proposal.actionPayload?.commitMode).toBe("create_transaction");
    expect(body.proposal.actionPayload?.accountId).toBe(sharedMbankPlnAccId);

    // Verify DB staging_state = 'staged' and EXIF stripped
    const docRow = await adminPool.query<{
      staging_state: string;
      mime_type: string;
      scope_id: string;
      status: string;
    }>(
      `SELECT staging_state, mime_type, scope_id, status
       FROM public.documents
       WHERE id = $1::uuid`,
      [body.stagedDocumentId],
    );
    expect(docRow.rows[0]).toEqual({
      staging_state: "staged",
      mime_type: "image/webp",
      scope_id: sharedScope.scope_id,
      status: "ready",
    });

    // Must NOT leak into GET /api/v1/documents while staged
    const listDocsRes = await app.inject({
      method: "GET",
      url: "/api/v1/documents?view=all",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(listDocsRes.statusCode).toBe(200);
    const docs = (listDocsRes.json() as { documents: Array<{ id: string }> }).documents;
    expect(docs.some((d) => d.id === body.stagedDocumentId)).toBe(false);

    // Top 5 recent unlinked same-scope & same-currency transactions (last 14 days only!)
    expect(body.candidates).toBeDefined();
    expect(body.candidates).toHaveLength(5);
    expect(body.suggestedMatchCount).toBe(5);
    const candidateIds = body.candidates!.map((c) => c.transactionId);
    // Must exclude >14d old tx, already-linked tx, and private-scope tx
    expect(candidateIds).not.toContain(oldSharedTxId);
    expect(candidateIds).not.toContain(linkedSharedTxId);
    expect(candidateIds).not.toContain(ownerPrivateTxId);
    // Must contain the 5 most recent unlinked shared transactions (excluding the 6th oldest 2026-06-05)
    expect(candidateIds).toContain(matchingBiedronkaTxId);
    expect(candidateIds).not.toContain(recentSharedUnlinkedTxIds[0]);

    // Pre-upload scope selection: visibility=private stages into owner's private scope!
    const privUpload = buildMultipartPayload({
      fields: { visibility: "private" },
      file: {
        filename: "private-receipt.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const privRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage?view=all",
      headers: sessionPostHeaders(ownerA, {
        "content-type": `multipart/form-data; boundary=${privUpload.boundary}`,
      }),
      payload: privUpload.payload,
    });
    expect(privRes.statusCode, privRes.body).toBe(201);
    const privBody = PostTresoReceiptStageResponseSchema.parse(privRes.json());
    expect(privBody.proposal.visibility).toBe("private");
    expect(privBody.proposal.scopeId).toBe(ownerPrivateScope.scope_id);
    expect(privBody.candidates?.map((c) => c.transactionId)).toEqual([
      ownerPrivateTxId,
    ]);

    // Member B has NO active accounts in their private scope -> defaults commitMode: "archive_only"
    const memberPrivUpload = buildMultipartPayload({
      fields: { visibility: "private" },
      file: {
        filename: "member-archive-only.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const memberPrivRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage?view=mine",
      headers: sessionPostHeaders(memberB, {
        "content-type": `multipart/form-data; boundary=${memberPrivUpload.boundary}`,
      }),
      payload: memberPrivUpload.payload,
    });
    expect(memberPrivRes.statusCode, memberPrivRes.body).toBe(201);
    const memberPrivBody = PostTresoReceiptStageResponseSchema.parse(
      memberPrivRes.json(),
    );
    expect(memberPrivBody.proposal.actionPayload?.commitMode).toBe("archive_only");
    expect(memberPrivBody.proposal.actionPayload?.accountId).toBeNull();

    // Viewer gets 403 on receipt-stage
    const viewerUpload = buildMultipartPayload({
      fields: { visibility: "shared" },
      file: {
        filename: "viewer-denied.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const viewerRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage",
      headers: sessionPostHeaders(viewerC, {
        "content-type": `multipart/form-data; boundary=${viewerUpload.boundary}`,
      }),
      payload: viewerUpload.payload,
    });
    expect(viewerRes.statusCode).toBe(403);
  });

  it("5. POST /api/v1/treso/receipt-stage Mode B Vision OCR (consent_receipt_ocr=true even with ai_assistant disabled): runs outside DB tx, auto-matches link_existing vs create_transaction, and respects skipOcr", async () => {
    await setOwnerAiSettings({
      providerMode: "local_operator",
      localModelName: "local-responses-vision",
      consents: {
        receiptOcr: true,
        categorySuggestions: false,
        bankPdfPreview: false,
        assistant: false,
      },
    });

    const exifJpeg = await createExifJpeg();

    // 5a-0 (Wave T5a P0-4): Omitting aiPolicy defaults FAIL-CLOSED to "local_only"
    // even when consent_receipt_ocr=true and an active AI provider is configured (0 outbound calls).
    const defaultFailClosedUpload = buildMultipartPayload({
      fields: { visibility: "shared" },
      file: {
        filename: "default-local-only.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const defaultFailClosedRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage?view=ours",
      headers: sessionPostHeaders(ownerA, {
        "content-type": `multipart/form-data; boundary=${defaultFailClosedUpload.boundary}`,
      }),
      payload: defaultFailClosedUpload.payload,
    });
    expect(defaultFailClosedRes.statusCode, defaultFailClosedRes.body).toBe(201);
    const defaultFailClosedBody = PostTresoReceiptStageResponseSchema.parse(
      defaultFailClosedRes.json(),
    );
    expect(aiCalls).toBe(0);
    expect(defaultFailClosedBody.ocrUsed).toBe(false);
    expect(defaultFailClosedBody.ocrWarningCode).toBeNull();
    expect(defaultFailClosedBody.proposal.sourceMode).toBe("chat_receipt");

    // 5a. Explicit aiPolicy=allow_ocr: Vision OCR matches existing Biedronka -4820 PLN transaction on 2026-06-14 -> link_existing!
    nextAiResponder = () => ({
      status: 200,
      body: makeOpenAiResponsesEnvelope({
        vendor: "Biedronka",
        day: "2026-06-14",
        currency: "PLN",
        minor: 4820,
        docType: "receipt",
        vatMinor: 375,
        warrantyMonths: 12,
        items: [
          { label: "Mleko", minor: 1820, categoryId: sharedGroceriesCatId },
          { label: "Chleb", minor: 3000, categoryId: sharedGroceriesCatId },
        ],
      }),
    });

    const matchedUpload = buildMultipartPayload({
      fields: { visibility: "shared", aiPolicy: "allow_ocr" },
      file: {
        filename: "biedronka-match.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const matchedRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage?view=ours",
      headers: sessionPostHeaders(ownerA, {
        "content-type": `multipart/form-data; boundary=${matchedUpload.boundary}`,
      }),
      payload: matchedUpload.payload,
    });
    expect(matchedRes.statusCode, matchedRes.body).toBe(201);
    const matchedBody = PostTresoReceiptStageResponseSchema.parse(
      matchedRes.json(),
    );
    expect(aiCalls).toBe(1);
    expect(activeTxDuringAiCall).toBe(0);
    expect(matchedBody.ocrUsed).toBe(true);
    expect(matchedBody.ocrWarningCode).toBeNull();
    expect(matchedBody.proposal.sourceMode).toBe("chat_receipt");
    expect(matchedBody.proposal.actionPayload?.commitMode).toBe("link_existing");
    expect(matchedBody.proposal.actionPayload?.linkTransactionId).toBe(
      matchingBiedronkaTxId,
    );
    expect(matchedBody.proposal.actionPayload?.categoryId).toBe(
      sharedGroceriesCatId,
    );
    expect(matchedBody.proposal.actionPayload?.vendor).toBe("Biedronka");
    expect(matchedBody.proposal.actionPayload?.totalMinor).toBe("4820");
    expect(matchedBody.proposal.actionPayload?.vatMinor).toBe("375");
    expect(matchedBody.proposal.actionPayload?.warrantyMonths).toBe(12);
    expect(matchedBody.suggestedMatchCount).toBeGreaterThanOrEqual(1);
    expect(matchedBody.candidates?.[0]?.transactionId).toBe(
      matchingBiedronkaTxId,
    );

    // 5b. Vision OCR finds NO matching bank transaction -> defaults commitMode: "create_transaction"
    nextAiResponder = () => ({
      status: 200,
      body: makeOpenAiResponsesEnvelope({
        vendor: "Biedronka Nowa",
        day: "2026-06-15",
        currency: "PLN",
        minor: 7345,
        docType: "invoice",
        vatMinor: 1373,
        warrantyMonths: 24,
        items: [{ label: "Zakupy", minor: 7345, categoryId: null }],
      }),
    });

    const createUpload = buildMultipartPayload({
      fields: { visibility: "shared", aiPolicy: "allow_ocr" },
      file: {
        filename: "biedronka-new.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage?view=ours",
      headers: sessionPostHeaders(ownerA, {
        "content-type": `multipart/form-data; boundary=${createUpload.boundary}`,
      }),
      payload: createUpload.payload,
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const createBody = PostTresoReceiptStageResponseSchema.parse(
      createRes.json(),
    );
    expect(aiCalls).toBe(2);
    expect(activeTxDuringAiCall).toBe(0);
    expect(createBody.ocrUsed).toBe(true);
    expect(createBody.ocrWarningCode).toBeNull();
    expect(createBody.proposal.actionPayload?.commitMode).toBe(
      "create_transaction",
    );
    expect(createBody.proposal.actionPayload?.accountId).toBe(sharedMbankPlnAccId);
    expect(createBody.proposal.actionPayload?.categoryId).toBe(
      sharedGroceriesCatId,
    );
    expect(createBody.proposal.actionPayload?.docType).toBe("invoice");
    expect(createBody.proposal.actionPayload?.vatMinor).toBe("1373");
    expect(createBody.proposal.actionPayload?.warrantyMonths).toBe(24);

    // 5c. Explicit skipOcr=true skips Vision OCR cleanly (0 additional outbound HTTP calls)
    const skipUpload = buildMultipartPayload({
      fields: { visibility: "shared", skipOcr: "true" },
      file: {
        filename: "skip-ocr.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const skipRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage",
      headers: sessionPostHeaders(ownerA, {
        "content-type": `multipart/form-data; boundary=${skipUpload.boundary}`,
      }),
      payload: skipUpload.payload,
    });
    expect(skipRes.statusCode, skipRes.body).toBe(201);
    const skipBody = PostTresoReceiptStageResponseSchema.parse(skipRes.json());
    expect(aiCalls).toBe(2);
    expect(skipBody.ocrUsed).toBe(false);
    expect(skipBody.ocrWarningCode).toBeNull();
  });

  it("6. POST /api/v1/treso/receipt-stage degrades cleanly on Vision HTTP 502, malformed JSON, and unsupported PDF codec without discarding staged documents", async () => {
    await setOwnerAiSettings({
      providerMode: "local_operator",
      localModelName: "local-responses-vision",
      consents: {
        receiptOcr: true,
        categorySuggestions: false,
        bankPdfPreview: false,
        assistant: false,
      },
    });

    const exifJpeg = await createExifJpeg();

    // 6a. Upstream HTTP 502 -> OCR_PROVIDER_ERROR, photo stays staged!
    nextAiResponder = () => ({
      status: 502,
      body: { error: "bad_gateway" },
    });
    const err502Upload = buildMultipartPayload({
      fields: { visibility: "shared", aiPolicy: "allow_ocr" },
      file: {
        filename: "upstream-502.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const err502Res = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage",
      headers: sessionPostHeaders(ownerA, {
        "content-type": `multipart/form-data; boundary=${err502Upload.boundary}`,
      }),
      payload: err502Upload.payload,
    });
    expect(err502Res.statusCode, err502Res.body).toBe(201);
    const err502Body = PostTresoReceiptStageResponseSchema.parse(
      err502Res.json(),
    );
    expect(err502Body.ocrUsed).toBe(false);
    expect(err502Body.ocrWarningCode).toBe("OCR_PROVIDER_ERROR");
    expect(err502Body.proposal.actionPayload?.ocrWarningCode).toBe(
      "OCR_PROVIDER_ERROR",
    );
    const doc502 = await adminPool.query<{ staging_state: string; status: string }>(
      `SELECT staging_state, status FROM public.documents WHERE id = $1::uuid`,
      [err502Body.stagedDocumentId],
    );
    expect(doc502.rows[0]).toEqual({ staging_state: "staged", status: "ready" });

    // 6b. Malformed JSON response -> OCR_PARSE_FAILED, photo stays staged!
    nextAiResponder = () => ({
      status: 200,
      body: makeOpenAiResponsesEnvelope("{not-valid-json"),
    });
    const badJsonUpload = buildMultipartPayload({
      fields: { visibility: "shared", aiPolicy: "allow_ocr" },
      file: {
        filename: "bad-json.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const badJsonRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage",
      headers: sessionPostHeaders(ownerA, {
        "content-type": `multipart/form-data; boundary=${badJsonUpload.boundary}`,
      }),
      payload: badJsonUpload.payload,
    });
    expect(badJsonRes.statusCode, badJsonRes.body).toBe(201);
    const badJsonBody = PostTresoReceiptStageResponseSchema.parse(
      badJsonRes.json(),
    );
    expect(badJsonBody.ocrUsed).toBe(false);
    expect(badJsonBody.ocrWarningCode).toBe("OCR_PARSE_FAILED");
    const docBadJson = await adminPool.query<{
      staging_state: string;
      status: string;
    }>(
      `SELECT staging_state, status FROM public.documents WHERE id = $1::uuid`,
      [badJsonBody.stagedDocumentId],
    );
    expect(docBadJson.rows[0]).toEqual({
      staging_state: "staged",
      status: "ready",
    });

    // 6c. PDF upload on non-PDF codec (openai_chat_completions) -> OCR_PDF_UNSUPPORTED, 0 outbound calls, PDF stays staged!
    const chatApp = await buildServer({
      staticDir: false,
      logger: false,
      verifyMigrations: false,
      pool: adminPool,
      scopePool: txTracker.pool,
      workerPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: bufferDir,
      localAiOrigin: localOrigin,
      localAiProfile: "openai_chat_completions",
      rateLimit: false,
      now: () => fixedNowIso,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        secureCookies: false,
      },
    });
    await chatApp.ready();
    try {
      const callsBeforePdf = aiCalls;
      const pdfUpload = buildMultipartPayload({
        fields: { visibility: "shared", aiPolicy: "allow_ocr" },
        file: {
          filename: "faktura.pdf",
          contentType: "application/pdf",
          data: createMinimalPdf("Faktura VAT 123"),
        },
      });
      const pdfRes = await chatApp.inject({
        method: "POST",
        url: "/api/v1/treso/receipt-stage",
        headers: sessionPostHeaders(ownerA, {
          "content-type": `multipart/form-data; boundary=${pdfUpload.boundary}`,
        }),
        payload: pdfUpload.payload,
      });
      expect(pdfRes.statusCode, pdfRes.body).toBe(201);
      const pdfBody = PostTresoReceiptStageResponseSchema.parse(pdfRes.json());
      expect(aiCalls).toBe(callsBeforePdf); // 0 outbound HTTP calls on unsupported codec!
      expect(pdfBody.ocrUsed).toBe(false);
      expect(pdfBody.ocrWarningCode).toBe("OCR_PDF_UNSUPPORTED");
      expect(pdfBody.document?.mimeType).toBe("application/pdf");
      const docPdf = await adminPool.query<{
        staging_state: string;
        status: string;
      }>(
        `SELECT staging_state, status FROM public.documents WHERE id = $1::uuid`,
        [pdfBody.stagedDocumentId],
      );
      expect(docPdf.rows[0]).toEqual({ staging_state: "staged", status: "ready" });
    } finally {
      await chatApp.close();
    }
  });

  it("7. Per-user sliding-window rate limits on /treso/command and /treso/receipt-stage return 429 with Retry-After without blocking other users", async () => {
    await setOwnerAiSettings({
      providerMode: "disabled",
      consents: {
        receiptOcr: false,
        categorySuggestions: false,
        bankPdfPreview: false,
        assistant: false,
      },
    });

    setTresoRateLimitOverridesForTest({
      command: { max: 3, windowMs: 60_000 },
      receiptStage: { max: 2, windowMs: 60_000 },
    });
    resetTresoRateLimitState();

    // 7a. /treso/command: 3 allowed, 4th returns 429 for Owner A
    for (let i = 0; i < 3; i += 1) {
      const okRes = await app.inject({
        method: "POST",
        url: "/api/v1/treso/command",
        headers: sessionPostHeaders(ownerA),
        payload: { text: "wydatki", view: "ours" },
      });
      expect(okRes.statusCode).toBe(200);
    }

    const limitedCmdRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(ownerA),
      payload: { text: "wydatki", view: "ours" },
    });
    expect(limitedCmdRes.statusCode).toBe(429);
    expect((limitedCmdRes.json() as { code: string }).code).toBe(
      "TOO_MANY_REQUESTS",
    );
    expect(Number(limitedCmdRes.headers["retry-after"])).toBeGreaterThanOrEqual(
      1,
    );

    // Member B is NOT blocked by Owner A's bucket
    const memberCmdRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(memberB),
      payload: { text: "wydatki", view: "ours" },
    });
    expect(memberCmdRes.statusCode).toBe(200);

    // 7b. /treso/receipt-stage: 2 allowed, 3rd returns 429 for Owner A
    const exifJpeg = await createExifJpeg();
    for (let i = 0; i < 2; i += 1) {
      const up = buildMultipartPayload({
        fields: { visibility: "shared" },
        file: {
          filename: `rate-${i}.jpg`,
          contentType: "image/jpeg",
          data: exifJpeg,
        },
      });
      const okRes = await app.inject({
        method: "POST",
        url: "/api/v1/treso/receipt-stage",
        headers: sessionPostHeaders(ownerA, {
          "content-type": `multipart/form-data; boundary=${up.boundary}`,
        }),
        payload: up.payload,
      });
      expect(okRes.statusCode).toBe(201);
    }

    const limitedUpload = buildMultipartPayload({
      fields: { visibility: "shared" },
      file: {
        filename: "rate-exceeded.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const limitedStageRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage",
      headers: sessionPostHeaders(ownerA, {
        "content-type": `multipart/form-data; boundary=${limitedUpload.boundary}`,
      }),
      payload: limitedUpload.payload,
    });
    expect(limitedStageRes.statusCode).toBe(429);
    expect((limitedStageRes.json() as { code: string }).code).toBe(
      "TOO_MANY_REQUESTS",
    );
    expect(
      Number(limitedStageRes.headers["retry-after"]),
    ).toBeGreaterThanOrEqual(1);

    // Member B is NOT blocked by Owner A's receipt-stage bucket
    const memberUpload = buildMultipartPayload({
      fields: { visibility: "shared" },
      file: {
        filename: "member-ok.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const memberStageRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage",
      headers: sessionPostHeaders(memberB, {
        "content-type": `multipart/form-data; boundary=${memberUpload.boundary}`,
      }),
      payload: memberUpload.payload,
    });
    expect(memberStageRes.statusCode).toBe(201);
  });

  it("8. get_spending_breakdown supports inclusive single-day from === to on the 1st of a month (non-422 and includes same-day transaction)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/treso/report/get_spending_breakdown",
      headers: sessionPostHeaders(ownerA, {
        "content-type": "application/json",
      }),
      payload: {
        view: "ours",
        args: {
          from: "2026-05-01",
          to: "2026-05-01",
        },
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      toolName: string;
      view: string;
      result: {
        from: string;
        to: string;
        expenseMinor: string;
      };
    };
    expect(body.toolName).toBe("get_spending_breakdown");
    expect(body.result.from).toBe("2026-05-01");
    expect(body.result.to).toBe("2026-05-01");
    expect(BigInt(body.result.expenseMinor)).toBeGreaterThanOrEqual(9900n);
  });

  it("9. Wave T1: enforces Mode A aiPolicy='local_only' (0 AI OCR calls with consent=true), isolates shared refresh from private bonds/FX, executes prognoza & kondycja reports, and returns AMBIGUOUS_ACCOUNT on tied account hints", async () => {
    resetTresoRateLimitState();
    clearValuationRefreshState();

    // Ensure subscriptions_cards, data_health, investments_net_worth & receipts_invoices are enabled
    await withScope(ctxA, async (tx) => {
      await setEnabledModules(tx, [
        "budgets",
        "goals",
        "investments_net_worth",
        "receipts_invoices",
        "subscriptions_cards",
        "data_health",
        "household",
      ]);
    }, { pool: appPool });

    // Enable Vision OCR consent + active local AI provider
    await setOwnerAiSettings({
      providerMode: "local_operator",
      localModelName: "llava:latest",
      consents: {
        receiptOcr: true,
        categorySuggestions: false,
        bankPdfPreview: false,
        assistant: false,
      },
    });

    const aiCallsBefore = aiCalls;
    const exifJpeg = await createExifJpeg();

    // P0-3: Mode A aiPolicy="local_only" MUST execute 0 outbound AI calls even when consent_receipt_ocr=true
    const localOnlyUpload = buildMultipartPayload({
      fields: {
        view: "mine",
        visibility: "private",
        aiPolicy: "local_only",
      },
      file: {
        filename: "mode-a-strict-local.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const localOnlyRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage",
      headers: sessionPostHeaders(ownerA, {
        "content-type": `multipart/form-data; boundary=${localOnlyUpload.boundary}`,
      }),
      payload: localOnlyUpload.payload,
    });
    expect(localOnlyRes.statusCode, localOnlyRes.body).toBe(201);
    const localOnlyJson = localOnlyRes.json() as { ocrUsed: boolean };
    expect(localOnlyJson.ocrUsed).toBe(false);
    expect(aiCalls).toBe(aiCallsBefore);

    // Conflicting aiPolicy="allow_ocr" + noAi="true" fails closed with 400 and 0 AI calls
    const conflictUpload = buildMultipartPayload({
      fields: {
        view: "mine",
        visibility: "private",
        aiPolicy: "allow_ocr",
        noAi: "true",
      },
      file: {
        filename: "mode-a-conflict.jpg",
        contentType: "image/jpeg",
        data: exifJpeg,
      },
    });
    const conflictRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage",
      headers: sessionPostHeaders(ownerA, {
        "content-type": `multipart/form-data; boundary=${conflictUpload.boundary}`,
      }),
      payload: conflictUpload.payload,
    });
    expect(conflictRes.statusCode).toBe(422);
    expect(aiCalls).toBe(aiCallsBefore);

    // P0-6: Seed private-only USD account + private-only Polish retail bond
    await withScope(ctxA, async (tx) => {
      await createAccount(tx, ctxA, {
        name: "Private USD Vault",
        kind: "checking",
        currency: "USD",
        visibility: "private",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-01-01",
      });
      await createAccount(tx, ctxA, {
        name: "TieBank Alpha",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "50000",
        openingBalanceOn: "2026-01-01",
      });
      await createAccount(tx, ctxA, {
        name: "TieBank Beta",
        kind: "savings",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "50000",
        openingBalanceOn: "2026-01-01",
      });
      const termsRes = await tx.client.query<{ series: string }>(
        `SELECT series FROM public.issue_terms ORDER BY series ASC LIMIT 1`,
      );
      const bondSeries = termsRes.rows[0]?.series ?? "EDO0636";
      await tx.client.query(
        `INSERT INTO public.bond_positions (
           workspace_id, scope_id, owner_user_id, visibility,
           series, units, bought_on
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           $4::text, 10, '2026-06-01'::date
         )`,
        [workspaceId, ownerPrivateScope.scope_id, ownerA.userId, bondSeries],
      );
    }, { pool: appPool });

    // Create & apply a SHARED refresh proposal (view="ours"):
    // MUST NOT include ownerA's private USD currency or private bond count!
    const sharedPropRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/proposals",
      headers: writeHeaders(ownerA, { "content-type": "application/json" }),
      payload: {
        proposalKind: "propose_refresh_free_quotes",
        view: "ours",
        args: {
          title: "Odśwież wspólne kursy",
          rationale: "Izolacja zakresu wspólnego",
        },
      },
    });
    expect(sharedPropRes.statusCode, sharedPropRes.body).toBe(201);
    const sharedProp = (
      sharedPropRes.json() as { proposal: { id: string; visibility: string } }
    ).proposal;
    expect(sharedProp.visibility).toBe("shared");

    const applySharedRes = await app.inject({
      method: "POST",
      url: `/api/v1/treso/proposals/${sharedProp.id}/apply-refresh`,
      headers: writeHeaders(ownerA, { "content-type": "application/json" }),
      payload: {},
    });
    expect(applySharedRes.statusCode, applySharedRes.body).toBe(200);
    const sharedSummary = (
      applySharedRes.json() as {
        appliedSummary: {
          bondsComputed: number;
          fxCurrenciesRefreshed: readonly string[];
        };
      }
    ).appliedSummary;
    expect(sharedSummary.bondsComputed).toBe(0);
    expect(sharedSummary.fxCurrenciesRefreshed).not.toContain("USD");

    // Contrast with PRIVATE refresh proposal (view="mine"): sees private USD & private bond
    clearValuationRefreshState();
    const privatePropRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/proposals",
      headers: writeHeaders(ownerA, { "content-type": "application/json" }),
      payload: {
        proposalKind: "propose_refresh_free_quotes",
        view: "mine",
        args: {
          title: "Odśwież prywatne kursy",
          rationale: "Izolacja zakresu prywatnego",
        },
      },
    });
    expect(privatePropRes.statusCode, privatePropRes.body).toBe(201);
    const privatePropId = (
      privatePropRes.json() as { proposal: { id: string } }
    ).proposal.id;

    const applyPrivateRes = await app.inject({
      method: "POST",
      url: `/api/v1/treso/proposals/${privatePropId}/apply-refresh`,
      headers: writeHeaders(ownerA, { "content-type": "application/json" }),
      payload: {},
    });
    expect(applyPrivateRes.statusCode, applyPrivateRes.body).toBe(200);
    const privateSummary = (
      applyPrivateRes.json() as {
        appliedSummary: {
          bondsComputed: number;
          fxCurrenciesRefreshed: readonly string[];
        };
      }
    ).appliedSummary;
    expect(privateSummary.bondsComputed).toBe(1);
    expect(privateSummary.fxCurrenciesRefreshed).toContain("USD");

    // T1 Fixed instant reports: "prognoza" (run_cashflow_forecast) & "kondycja" (get_data_health)
    const prognozaRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(ownerA, { "content-type": "application/json" }),
      payload: { text: "prognoza", view: "all" },
    });
    expect(prognozaRes.statusCode, prognozaRes.body).toBe(200);
    expect(prognozaRes.json()).toMatchObject({
      kind: "report",
      toolName: "run_cashflow_forecast",
    });

    const kondycjaRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(ownerA, { "content-type": "application/json" }),
      payload: { text: "kondycja", view: "all" },
    });
    expect(kondycjaRes.statusCode, kondycjaRes.body).toBe(200);
    expect(kondycjaRes.json()).toMatchObject({
      kind: "report",
      toolName: "get_data_health",
    });

    // Direct /treso/report/:toolName with omitted months / period also succeeds with safe defaults
    const directForecastRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/report/run_cashflow_forecast",
      headers: sessionPostHeaders(ownerA, { "content-type": "application/json" }),
      payload: { view: "all" },
    });
    expect(directForecastRes.statusCode, directForecastRes.body).toBe(200);

    const directHealthRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/report/get_data_health",
      headers: sessionPostHeaders(ownerA, { "content-type": "application/json" }),
      payload: { view: "all" },
    });
    expect(directHealthRes.statusCode, directHealthRes.body).toBe(200);

    // Tie ambiguity: "50 kawa z TieBank" matches BOTH TieBank Alpha & TieBank Beta -> AMBIGUOUS_ACCOUNT (0 proposals)
    const tieRes = await app.inject({
      method: "POST",
      url: "/api/v1/treso/command",
      headers: sessionPostHeaders(ownerA, { "content-type": "application/json" }),
      payload: { text: "50 kawa z TieBank", view: "mine", scopeVisibility: "private" },
    });
    expect(tieRes.statusCode, tieRes.body).toBe(200);
    expect(tieRes.json()).toMatchObject({
      kind: "ambiguous",
      messageCode: "AMBIGUOUS_ACCOUNT",
    });
  });
});
