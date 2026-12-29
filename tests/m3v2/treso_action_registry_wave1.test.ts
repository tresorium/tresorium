import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import sharp from "../../apps/api/node_modules/sharp/dist/index.mjs";
import { createAccount } from "../../apps/api/src/accounts.js";
import { verifyAuditChain } from "../../apps/api/src/audit.js";
import { syncIssueTermsCatalog } from "../../apps/api/src/bonds.js";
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
import { clearMarketProviderTestState } from "../../apps/api/src/marketProviders.js";
import { createCategoryApi, createTagApi } from "../../apps/api/src/rules.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createTransaction } from "../../apps/api/src/transactions.js";
import {
  applyThreePhaseRefreshProposal,
  createPendingActionProposal,
  MAX_ACTIVE_PENDING_PROPOSALS_PER_SCOPE,
} from "../../apps/api/src/treso/actionRegistry.js";
import { clearValuationRefreshState } from "../../apps/api/src/valuations.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  AiProposalDtoSchema,
  ApproveAiProposalResponseSchema,
  ListAiProposalsResponseSchema,
} from "../../packages/contracts/src/http.js";
import { setEnabledModules } from "../../packages/core/src/modules.js";
import type { Ctx, Day, Id, Scope } from "../../packages/core/src/types.js";
import { migrate, type ScopeDb, withScope } from "../../packages/db/src/index.js";
import {
  createOfflineMockAgent,
  NBP_API_ORIGIN,
  upsertMarketQuote,
} from "../../packages/providers/src/fx.js";
import { clearInFlightQuoteState } from "../../packages/providers/src/quotes.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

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

async function createSampleWebp(): Promise<Buffer> {
  return await sharp({
    create: {
      width: 32,
      height: 32,
      channels: 3,
      background: { r: 235, g: 242, b: 238 },
    },
  })
    .webp({ quality: 80 })
    .toBuffer();
}

describe("Wave 1 Task 3 · Server Action Registry, Inline-Editable Atomic Approval & Three-Phase Free Refresh", () => {
  const origin = "http://localhost:3293";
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
  let trackedAppPool: ReturnType<typeof createTxTrackingPool>;
  let mockAgent: ReturnType<typeof createOfflineMockAgent>;
  let tmpRoot: string;
  let storageDir: string;
  let storage: DocumentStorageBackend;
  let app: Awaited<ReturnType<typeof buildServer>>;

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;
  let workspaceId: Id;
  let ctxA: Ctx;
  let ctxB: Ctx;
  let ctxC: Ctx;

  let sharedScope: Scope;
  let ownerPrivateScope: Scope;

  let sharedPlnAccId: Id;
  let sharedPlnSavingsAccId: Id;
  let sharedEurAccId: Id;
  let ownerPrivatePlnAccId: Id;
  let ownerPrivateSavingsAccId: Id;

  let sharedGroceriesCatId: Id;
  let sharedDiningCatId: Id;
  let ownerPrivateCatId: Id;

  let sharedTagId: Id;
  let sharedTag2Id: Id;
  let ownerPrivateTagId: Id;

  let sampleWebp: Buffer;

  const readHeaders = (user: TestUser) => ({
    cookie: user.cookie,
    "x-workspace-id": workspaceId,
  });

  const writeHeaders = (
    user: TestUser,
    idempKey: string = crypto.randomUUID(),
  ) => ({
    origin,
    cookie: user.cookie,
    "x-csrf-token": user.csrfToken,
    "x-workspace-id": workspaceId,
    "idempotency-key": idempKey,
  });

  async function signUpSession(name: string): Promise<TestUser> {
    const email = `treso-w1-${name.toLowerCase().replace(/\s+/g, "-")}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `TresoW1Pass!-${crypto.randomBytes(6).toString("hex")}`;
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

  async function setWorkspaceModules(keys: readonly string[]): Promise<void> {
    await withScope(
      ctxA,
      async (tx) => {
        await setEnabledModules(tx, keys);
      },
      { pool: appPool },
    );
  }

  async function stageReceiptDocument(
    scope: Scope,
    options: {
      readonly stagingState: "staged" | "committed";
      readonly vendorName?: string;
      readonly totalMinor?: string;
      readonly currency?: string;
      readonly capturedOn?: string;
    },
  ): Promise<{ readonly docId: Id; readonly storageKey: string }> {
    const docId = await withScope(
      ctxA,
      async (tx) =>
        put(tx, scope, Readable.from([sampleWebp]), {
          storage,
          keyring,
          docType: "receipt",
          originalFilename: "chat-receipt.webp",
          declaredMime: "image/webp",
          vendorName: options.vendorName ?? "Biedronka",
          capturedOn: options.capturedOn ?? fixedToday,
          currency: options.currency ?? "PLN",
          totalMinor: options.totalMinor ?? "5500",
          stagingState: options.stagingState,
        }),
      { pool: appPool },
    );
    const row = await adminPool.query<{ storage_key: string }>(
      "SELECT storage_key FROM public.documents WHERE id = $1::uuid",
      [docId],
    );
    return { docId, storageKey: row.rows[0]!.storage_key };
  }

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-w1-reg-"));
    storageDir = path.join(tmpRoot, "docs");
    storage = createDiskStorageBackend(storageDir);
    sampleWebp = await createSampleWebp();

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

    trackedAppPool = createTxTrackingPool(appPool);
    mockAgent = createOfflineMockAgent();

    app = await buildServer({
      logger: false,
      staticDir: false,
      rateLimit: false,
      pool: appPool,
      scopePool: trackedAppPool.pool,
      workerPool,
      verifyMigrations: false,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(tmpRoot, "buf"),
      marketDispatcher: mockAgent,
      fxOptions: { db: workerPool },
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
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });

    ownerA = await signUpSession("Owner Alice");
    memberB = await signUpSession("Member Bob");
    viewerC = await signUpSession("Viewer Clara");

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Treso Wave1 Household",
        country: "PL",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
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
    ctxB = {
      workspace_id: accB.workspaceId,
      user_id: memberB.userId,
      role: accB.role,
    };

    const invC = await invite(ctxA, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accC = await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    ctxC = {
      workspace_id: accC.workspaceId,
      user_id: viewerC.userId,
      role: accC.role,
    };

    await setWorkspaceModules([
      "budgets",
      "goals",
      "receipts_invoices",
      "household",
      "investments_net_worth",
    ]);

    // Seed EUR/PLN 4.30 FX quote via workerPool for cross-currency transfer tests
    const wClient = await workerPool.connect();
    try {
      await upsertMarketQuote(wClient, {
        instrument: "EUR/PLN",
        currency: "PLN",
        value: { n: 43n, d: 10n },
        at: `${fixedToday}T12:00:00.000Z`,
        source: "nbp:a",
        basis: "fixing",
        effectiveDay: fixedToday,
        tableNumber: "100/A/NBP/2026",
      });
    } finally {
      wClient.release();
    }

    const scopesRes = await adminPool.query<{
      id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    const sRow = scopesRes.rows.find((r) => r.visibility === "shared")!;
    const pRow = scopesRes.rows.find(
      (r) => r.visibility === "private" && r.owner_user_id === ownerA.userId,
    )!;
    sharedScope = {
      workspace_id: workspaceId,
      scope_id: sRow.id,
      owner_user_id: sRow.owner_user_id,
      visibility: "shared",
    };
    ownerPrivateScope = {
      workspace_id: workspaceId,
      scope_id: pRow.id,
      owner_user_id: pRow.owner_user_id,
      visibility: "private",
    };

    await withScope(
      ctxA,
      async (tx) => {
        sharedPlnAccId = (
          await createAccount(tx, ctxA, {
            name: "Shared Checking PLN",
            kind: "checking",
            currency: "PLN",
            visibility: "shared",
            openingBalanceMinor: "1000000",
            openingBalanceOn: "2026-01-01",
          })
        ).id;
        sharedPlnSavingsAccId = (
          await createAccount(tx, ctxA, {
            name: "Shared Savings PLN",
            kind: "savings",
            currency: "PLN",
            visibility: "shared",
            openingBalanceMinor: "500000",
            openingBalanceOn: "2026-01-01",
          })
        ).id;
        sharedEurAccId = (
          await createAccount(tx, ctxA, {
            name: "Shared Euro Account",
            kind: "checking",
            currency: "EUR",
            visibility: "shared",
            openingBalanceMinor: "200000",
            openingBalanceOn: "2026-01-01",
          })
        ).id;
        ownerPrivatePlnAccId = (
          await createAccount(tx, ctxA, {
            name: "Alice Private Wallet",
            kind: "checking",
            currency: "PLN",
            visibility: "private",
            openingBalanceMinor: "400000",
            openingBalanceOn: "2026-01-01",
          })
        ).id;
        ownerPrivateSavingsAccId = (
          await createAccount(tx, ctxA, {
            name: "Alice Private Savings",
            kind: "savings",
            currency: "PLN",
            visibility: "private",
            openingBalanceMinor: "300000",
            openingBalanceOn: "2026-01-01",
          })
        ).id;

        sharedGroceriesCatId = (
          await createCategoryApi(tx, ctxA, {
            name: "Groceries",
            kind: "expense",
            visibility: "shared",
          })
        ).id;
        sharedDiningCatId = (
          await createCategoryApi(tx, ctxA, {
            name: "Dining Out",
            kind: "expense",
            visibility: "shared",
          })
        ).id;
        ownerPrivateCatId = (
          await createCategoryApi(tx, ctxA, {
            name: "Alice Personal Hobbies",
            kind: "expense",
            visibility: "private",
          })
        ).id;

        sharedTagId = (
          await createTagApi(tx, ctxA, {
            name: "Weekly",
            visibility: "shared",
          })
        ).id;
        sharedTag2Id = (
          await createTagApi(tx, ctxA, {
            name: "Family",
            visibility: "shared",
          })
        ).id;
        ownerPrivateTagId = (
          await createTagApi(tx, ctxA, {
            name: "SecretHobby",
            visibility: "private",
          })
        ).id;
      },
      { pool: appPool },
    );
  }, 60_000);

  beforeEach(async () => {
    clearInFlightQuoteState();
    clearMarketProviderTestState();
    clearValuationRefreshState();
    await setWorkspaceModules([
      "budgets",
      "goals",
      "receipts_invoices",
      "household",
      "investments_net_worth",
    ]);
  });

  afterAll(async () => {
    await app?.close();
    await mockAgent?.close();
    await db?.cleanup();
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it("1. propose_transaction: creates & approves expense, income, same-currency transfer, and cross-currency transfer, while rejecting cross-scope transfers with SCOPE_MISMATCH", async () => {
    // 1a. Expense with category + tag (Mode A local_command works with ai_assistant OFF!)
    const expenseProposal = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_transaction",
      sourceMode: "local_command",
      rawArgs: {
        title: "Zakupy Biedronka",
        rationale: "Lokalna komenda wydatku",
        kind: "expense",
        accountId: sharedPlnAccId,
        amountMinor: "4820",
        currency: "PLN",
        bookedOn: fixedToday,
        payee: "Biedronka",
        transactionTitle: "Zakupy spożywcze",
        categoryId: sharedGroceriesCatId,
        tagIds: [sharedTagId],
        scopeVisibility: "shared",
      },
    });
    AiProposalDtoSchema.parse(expenseProposal);
    expect(expenseProposal.sourceMode).toBe("local_command");
    // Stored in caller's private scope when view=all + allowVisibilityOverride
    expect(expenseProposal.visibility).toBe("private");
    expect(expenseProposal.allowVisibilityOverride).toBe(true);
    expect(expenseProposal.deterministicSummary?.headline).toContain("48,20 PLN");
    expect(expenseProposal.deterministicSummary?.chips).toContain(
      "Shared Checking PLN",
    );
    expect(expenseProposal.deterministicSummary?.chips).toContain("Groceries");
    // Zero raw UUIDs in deterministicSummary!
    expect(
      UUID_RE.test(JSON.stringify(expenseProposal.deterministicSummary)),
    ).toBe(false);

    const approveExpRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${expenseProposal.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(approveExpRes.statusCode, approveExpRes.body).toBe(200);
    const approveExpBody = ApproveAiProposalResponseSchema.parse(
      approveExpRes.json(),
    );
    expect(approveExpBody.appliedResourceKind).toBe("transaction");
    expect(approveExpBody.appliedResourceId).toBeTruthy();
    expect(approveExpBody.proposal.appliedScopeId).toBe(sharedScope.scope_id);

    const txRow = await adminPool.query<{
      amount_minor: string;
      payee: string;
      title: string;
      category_id: string;
      scope_id: string;
    }>(
      `SELECT amount_minor::text, payee, title, category_id, scope_id
       FROM public.transactions
       WHERE id = $1::uuid`,
      [approveExpBody.appliedResourceId],
    );
    expect(txRow.rows[0]).toEqual({
      amount_minor: "-4820",
      payee: "Biedronka",
      title: "Zakupy spożywcze",
      category_id: sharedGroceriesCatId,
      scope_id: sharedScope.scope_id,
    });

    const tagLinkRow = await adminPool.query<{ tag_id: string }>(
      "SELECT tag_id FROM public.transaction_tags WHERE transaction_id = $1::uuid",
      [approveExpBody.appliedResourceId],
    );
    expect(tagLinkRow.rows.map((r) => r.tag_id)).toEqual([sharedTagId]);

    // 1b. Income
    const incomeProposal = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "ours",
      proposalKind: "propose_transaction",
      sourceMode: "local_command",
      rawArgs: {
        title: "Wypłata",
        rationale: "Przychód miesięczny",
        kind: "income",
        accountId: sharedPlnAccId,
        amountMinor: "500000",
        currency: "PLN",
        bookedOn: fixedToday,
        payee: "Pracodawca",
        transactionTitle: "Wynagrodzenie czerwiec",
      },
    });
    expect(incomeProposal.visibility).toBe("shared");
    expect(incomeProposal.allowVisibilityOverride).toBe(false);

    const approveIncRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${incomeProposal.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(approveIncRes.statusCode, approveIncRes.body).toBe(200);
    const approveIncBody = ApproveAiProposalResponseSchema.parse(
      approveIncRes.json(),
    );
    expect(approveIncBody.appliedResourceKind).toBe("transaction");
    const incRow = await adminPool.query<{ amount_minor: string }>(
      "SELECT amount_minor::text FROM public.transactions WHERE id = $1::uuid",
      [approveIncBody.appliedResourceId],
    );
    expect(incRow.rows[0]!.amount_minor).toBe("500000");

    // 1c. Same-scope same-currency transfer paired via pairDetailed
    const sameCcyTransfer = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_transaction",
      sourceMode: "local_command",
      rawArgs: {
        title: "Przelew na oszczędności",
        rationale: "Przelew wewnętrzny",
        kind: "transfer",
        accountId: sharedPlnAccId,
        counterAccountId: sharedPlnSavingsAccId,
        amountMinor: "100000",
        currency: "PLN",
        bookedOn: fixedToday,
        transactionTitle: "Oszczędności czerwiec",
        scopeVisibility: "shared",
      },
    });
    expect(sameCcyTransfer.deterministicSummary?.headline).toContain(
      "Shared Checking PLN → Shared Savings PLN",
    );
    expect(
      UUID_RE.test(JSON.stringify(sameCcyTransfer.deterministicSummary)),
    ).toBe(false);

    const approveSameTransferRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${sameCcyTransfer.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(approveSameTransferRes.statusCode, approveSameTransferRes.body).toBe(
      200,
    );
    const sameTransferBody = ApproveAiProposalResponseSchema.parse(
      approveSameTransferRes.json(),
    );
    expect(sameTransferBody.appliedResourceKind).toBe("transfer");
    expect(sameTransferBody.appliedResourceId).toBeTruthy();
    expect(sameTransferBody.appliedSummary?.outTransactionId).toBeTruthy();
    expect(sameTransferBody.appliedSummary?.inTransactionId).toBeTruthy();

    const pairRow = await adminPool.query<{
      id: string;
      status: string;
      scope_id: string;
      left_transaction_id: string;
      right_transaction_id: string;
    }>(
      `SELECT id, status, scope_id, left_transaction_id, right_transaction_id
       FROM public.transfer_pairs
       WHERE id = $1::uuid`,
      [sameTransferBody.appliedResourceId],
    );
    expect(pairRow.rows[0]).toMatchObject({
      id: sameTransferBody.appliedResourceId,
      status: "confirmed",
      scope_id: sharedScope.scope_id,
      left_transaction_id: sameTransferBody.appliedSummary!.outTransactionId,
      right_transaction_id: sameTransferBody.appliedSummary!.inTransactionId,
    });

    // 1d. Same-scope cross-currency transfer (PLN -> EUR with feeMinor)
    const crossCcyTransfer = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_transaction",
      sourceMode: "local_command",
      rawArgs: {
        title: "Wymiana PLN -> EUR",
        rationale: "Przelew walutowy",
        kind: "transfer",
        accountId: sharedPlnAccId,
        counterAccountId: sharedEurAccId,
        amountMinor: "43500", // 435.00 PLN out
        currency: "PLN",
        counterAmountMinor: "10000", // 100.00 EUR in (= 430.00 PLN @ 4.30)
        feeMinor: "500", // 5.00 PLN fee in base currency
        bookedOn: fixedToday,
        scopeVisibility: "shared",
      },
    });
    const approveCrossCcyRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${crossCcyTransfer.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(approveCrossCcyRes.statusCode, approveCrossCcyRes.body).toBe(200);
    const crossCcyBody = ApproveAiProposalResponseSchema.parse(
      approveCrossCcyRes.json(),
    );
    expect(crossCcyBody.appliedResourceKind).toBe("transfer");
    const fxPairRow = await adminPool.query<{
      status: string;
      fee_minor: string | null;
    }>(
      "SELECT status, fee_minor::text FROM public.transfer_pairs WHERE id = $1::uuid",
      [crossCcyBody.appliedResourceId],
    );
    expect(fxPairRow.rows[0]).toEqual({ status: "confirmed", fee_minor: "500" });

    // 1e. Cross-scope transfer (private account -> shared account) rejected with SCOPE_MISMATCH!
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_transaction",
        sourceMode: "local_command",
        rawArgs: {
          title: "Illegal cross-scope transfer",
          rationale: "Should fail closed",
          kind: "transfer",
          accountId: ownerPrivatePlnAccId,
          counterAccountId: sharedPlnAccId,
          amountMinor: "10000",
          currency: "PLN",
          bookedOn: fixedToday,
          scopeVisibility: "private",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "SCOPE_MISMATCH" });

    // 1f. Fix Round 1: Same-currency transfer inline amountMinor override updates BOTH legs,
    //     cross-currency counterAccountId override without counterAmountMinor fails with COUNTER_AMOUNT_REQUIRED,
    //     and same-currency counterAmountMinor > amountMinor fails closed!
    const sameCcyForOverride = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_transaction",
      sourceMode: "local_command",
      rawArgs: {
        title: "Transfer with override",
        rationale: "Testing inline amountMinor sync",
        kind: "transfer",
        accountId: sharedPlnAccId,
        counterAccountId: sharedPlnSavingsAccId,
        amountMinor: "100000",
        currency: "PLN",
        bookedOn: fixedToday,
        scopeVisibility: "shared",
      },
    });
    expect(sameCcyForOverride.actionPayload?.counterAmountMinor).toBeNull();

    // Switching destination to EUR without counterAmountMinor MUST fail closed with COUNTER_AMOUNT_REQUIRED
    const switchCrossCcyNoCounter = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${sameCcyForOverride.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          counterAccountId: sharedEurAccId,
        },
      },
    });
    expect(switchCrossCcyNoCounter.statusCode).toBe(422);
    expect((switchCrossCcyNoCounter.json() as { code: string }).code).toBe(
      "COUNTER_AMOUNT_REQUIRED",
    );

    // Same-currency transfer with counterAmountMinor > amountMinor MUST fail closed (cannot manufacture money)
    const manufactureMoneyRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${sameCcyForOverride.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          amountMinor: "100000",
          counterAmountMinor: "150000",
        },
      },
    });
    expect(manufactureMoneyRes.statusCode).toBe(422);
    expect((manufactureMoneyRes.json() as { code: string }).code).toBe(
      "INVALID_TRANSFER_AMOUNT",
    );

    // Inline amountMinor override on same-currency transfer updates BOTH out-leg and in-leg!
    const overrideSameCcyRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${sameCcyForOverride.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          amountMinor: "250000",
        },
      },
    });
    expect(overrideSameCcyRes.statusCode, overrideSameCcyRes.body).toBe(200);
    const overrideSameCcyBody = ApproveAiProposalResponseSchema.parse(
      overrideSameCcyRes.json(),
    );
    expect(overrideSameCcyBody.appliedResourceKind).toBe("transfer");
    expect(overrideSameCcyBody.appliedSummary?.amountMinor).toBe("250000");
    expect(overrideSameCcyBody.appliedSummary?.counterAmountMinor).toBe("250000");
    const overrideLegs = await adminPool.query<{
      id: string;
      amount_minor: string;
    }>(
      `SELECT id, amount_minor::text
       FROM public.transactions
       WHERE id = ANY($1::uuid[])`,
      [
        [
          overrideSameCcyBody.appliedSummary!.outTransactionId,
          overrideSameCcyBody.appliedSummary!.inTransactionId,
        ],
      ],
    );
    const legMap = new Map(overrideLegs.rows.map((r) => [r.id, r.amount_minor]));
    expect(legMap.get(String(overrideSameCcyBody.appliedSummary!.outTransactionId))).toBe(
      "-250000",
    );
    expect(legMap.get(String(overrideSameCcyBody.appliedSummary!.inTransactionId))).toBe(
      "250000",
    );

    // Explicit same-currency proposal with counterAmountMinor === amountMinor also resyncs both legs on amountMinor override
    const explicitEqualSameCcy = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_transaction",
      sourceMode: "local_command",
      rawArgs: {
        title: "Explicit equal same-ccy transfer",
        rationale: "Resync on amountMinor override",
        kind: "transfer",
        accountId: sharedPlnAccId,
        counterAccountId: sharedPlnSavingsAccId,
        amountMinor: "100000",
        counterAmountMinor: "100000",
        currency: "PLN",
        bookedOn: fixedToday,
        scopeVisibility: "shared",
      },
    });
    const resyncRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${explicitEqualSameCcy.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          amountMinor: "180000",
        },
      },
    });
    expect(resyncRes.statusCode, resyncRes.body).toBe(200);
    const resyncBody = ApproveAiProposalResponseSchema.parse(resyncRes.json());
    expect(resyncBody.appliedSummary?.amountMinor).toBe("180000");
    expect(resyncBody.appliedSummary?.counterAmountMinor).toBe("180000");
  });

  it("2. Inline overrides & cross-scope privacy: private -> shared succeeds keeping overrides private; shared -> private & stale private FKs fail closed; card secrets & invalid merged transfer fail closed", async () => {
    // 2a. Proposal created in view=all (private storage, targetVisibility = 'private')
    const privProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_transaction",
      sourceMode: "local_command",
      rawArgs: {
        title: "Lunch draft",
        rationale: "Drafted privately",
        kind: "expense",
        accountId: ownerPrivatePlnAccId,
        amountMinor: "3500",
        currency: "PLN",
        bookedOn: fixedToday,
        payee: "Bistro",
        categoryId: ownerPrivateCatId,
        tagIds: [ownerPrivateTagId],
        scopeVisibility: "private",
      },
    });
    expect(privProp.visibility).toBe("private");

    // Switching kind to 'transfer' without counterAccountId fails closed
    const badTransferOverride = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${privProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: { overrides: { kind: "transfer" } },
    });
    expect(badTransferOverride.statusCode).toBe(422);
    expect((badTransferOverride.json() as { code: string }).code).toBe(
      "INVALID_TRANSFER",
    );

    // Card secret or forbidden key in overrides fails closed
    const cardKeyOverride = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${privProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: { overrides: { cvv: "123" } },
    });
    expect(cardKeyOverride.statusCode).toBe(422);
    expect((cardKeyOverride.json() as { code: string }).code).toBe(
      "CARD_SECRET_FORBIDDEN",
    );

    const cardTextOverride = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${privProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: { overrides: { payee: "Card 4532 1488 0343 6467" } },
    });
    expect(cardTextOverride.statusCode).toBe(422);
    expect((cardTextOverride.json() as { code: string }).code).toBe(
      "CARD_SECRET_FORBIDDEN",
    );

    // Toggling targetVisibility -> 'shared' with stale private accountId fails closed with SCOPE_MISMATCH
    const staleAccRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${privProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          targetVisibility: "shared",
          categoryId: sharedDiningCatId,
          tagIds: [sharedTagId],
        },
      },
    });
    expect(staleAccRes.statusCode).toBe(422);
    expect((staleAccRes.json() as { code: string }).code).toBe(
      "SCOPE_MISMATCH",
    );

    // Toggling targetVisibility -> 'shared' with shared accountId but stale private categoryId fails closed
    const staleCatRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${privProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          targetVisibility: "shared",
          accountId: sharedPlnAccId,
          tagIds: [sharedTagId],
        },
      },
    });
    expect(staleCatRes.statusCode).toBe(422);
    expect((staleCatRes.json() as { code: string }).code).toBe(
      "SCOPE_MISMATCH",
    );

    // Toggling targetVisibility -> 'shared' with shared account+category but stale private tagIds fails closed
    const staleTagRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${privProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          targetVisibility: "shared",
          accountId: sharedPlnAccId,
          categoryId: sharedDiningCatId,
        },
      },
    });
    expect(staleTagRes.statusCode).toBe(422);
    expect((staleTagRes.json() as { code: string }).code).toBe(
      "SCOPE_MISMATCH",
    );

    // Valid private -> shared override with matching shared account, category, tags, and updated amountMinor!
    const validOverrideRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${privProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          targetVisibility: "shared",
          accountId: sharedPlnAccId,
          categoryId: sharedDiningCatId,
          tagIds: [sharedTagId],
          amountMinor: "7200",
        },
      },
    });
    expect(validOverrideRes.statusCode, validOverrideRes.body).toBe(200);
    const validOverrideBody = ApproveAiProposalResponseSchema.parse(
      validOverrideRes.json(),
    );
    expect(validOverrideBody.proposal.visibility).toBe("private");
    expect(validOverrideBody.proposal.scopeId).toBe(ownerPrivateScope.scope_id);
    expect(validOverrideBody.proposal.appliedScopeId).toBe(sharedScope.scope_id);
    expect(validOverrideBody.proposal.approvedOverrides).toBeTruthy();

    // Verify created transaction lives in shared scope with overridden values
    const createdSharedTx = await adminPool.query<{
      scope_id: string;
      account_id: string;
      category_id: string;
      amount_minor: string;
    }>(
      `SELECT scope_id, account_id, category_id, amount_minor::text
       FROM public.transactions
       WHERE id = $1::uuid`,
      [validOverrideBody.appliedResourceId],
    );
    expect(createdSharedTx.rows[0]).toEqual({
      scope_id: sharedScope.scope_id,
      account_id: sharedPlnAccId,
      category_id: sharedDiningCatId,
      amount_minor: "-7200",
    });

    // Cross-scope privacy check: Member B listing proposals MUST NOT see Owner A's private proposal or its approved_overrides_json!
    const memberListRes = await app.inject({
      method: "GET",
      url: "/api/v1/assistant/proposals?view=all",
      headers: readHeaders(memberB),
    });
    expect(memberListRes.statusCode).toBe(200);
    const memberList = ListAiProposalsResponseSchema.parse(memberListRes.json());
    expect(memberList.proposals.some((p) => p.id === privProp.id)).toBe(false);

    // 2b. Proposal created in view=ours (stored in shared scope, allowVisibilityOverride locked off)
    const oursProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "ours",
      proposalKind: "propose_transaction",
      sourceMode: "local_command",
      rawArgs: {
        title: "Shared utility",
        rationale: "Shared expense in view=ours",
        kind: "expense",
        accountId: sharedPlnAccId,
        amountMinor: "12000",
        currency: "PLN",
        bookedOn: fixedToday,
      },
    });
    expect(oursProp.visibility).toBe("shared");
    expect(oursProp.allowVisibilityOverride).toBe(false);

    // Attempting shared -> private MUST fail closed with 403/400!
    const sharedToPrivRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${oursProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          targetVisibility: "private",
          accountId: ownerPrivatePlnAccId,
        },
      },
    });
    expect([400, 403]).toContain(sharedToPrivRes.statusCode);
  });

  it("3. propose_transaction_update: captures before + expectedRevision, applies when unchanged, and fails closed with 409 REVISION_CONFLICT on concurrent edit", async () => {
    const seededTx = await withScope(
      ctxA,
      (tx) =>
        createTransaction(tx, ctxA, {
          accountId: sharedPlnAccId,
          bookedOn: fixedToday,
          amountMinor: "-8900",
          payee: "Old Payee",
          title: "Old Title",
          categoryId: sharedGroceriesCatId,
        }),
      { pool: appPool },
    );

    // 3a. Create update proposal & approve when unchanged (with inline overrides)
    const updProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_transaction_update",
      sourceMode: "local_command",
      rawArgs: {
        title: "Popraw kategorię",
        rationale: "To była restauracja",
        transactionId: seededTx.id,
        categoryId: sharedDiningCatId,
        tagIds: [sharedTagId],
      },
    });
    expect(updProp.actionPayload?.expectedRevision).toBe(seededTx.revision);
    expect(updProp.actionPayload?.before).toMatchObject({
      payee: "Old Payee",
      transactionTitle: "Old Title",
      categoryId: sharedGroceriesCatId,
    });
    expect(updProp.deterministicSummary?.diffRows?.length).toBeGreaterThanOrEqual(
      2,
    );
    // Human category & tag names in diffRows, zero raw UUIDs!
    const summaryStr = JSON.stringify(updProp.deterministicSummary);
    expect(summaryStr).toContain("Groceries");
    expect(summaryStr).toContain("Dining Out");
    expect(summaryStr).toContain("Weekly");
    expect(UUID_RE.test(summaryStr)).toBe(false);

    const approveUpdRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${updProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          payee: "Restauracja Nowa",
          tagIds: [sharedTagId, sharedTag2Id],
        },
      },
    });
    expect(approveUpdRes.statusCode, approveUpdRes.body).toBe(200);
    const updBody = ApproveAiProposalResponseSchema.parse(approveUpdRes.json());
    expect(updBody.appliedResourceKind).toBe("transaction");
    expect(updBody.appliedResourceId).toBe(seededTx.id);

    const afterTxRow = await adminPool.query<{
      payee: string;
      category_id: string;
      revision: string;
    }>(
      "SELECT payee, category_id, revision::text FROM public.transactions WHERE id = $1::uuid",
      [seededTx.id],
    );
    expect(afterTxRow.rows[0]!.payee).toBe("Restauracja Nowa");
    expect(afterTxRow.rows[0]!.category_id).toBe(sharedDiningCatId);

    // 3b. Stale expectedRevision after concurrent PATCH /api/v1/transactions/:id -> 409 REVISION_CONFLICT
    const staleProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_transaction_update",
      sourceMode: "local_command",
      rawArgs: {
        title: "Stale update",
        rationale: "Will conflict",
        transactionId: seededTx.id,
        payee: "Stale Proposal Payee",
      },
    });

    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${seededTx.id}`,
      headers: writeHeaders(ownerA),
      payload: {
        revision: afterTxRow.rows[0]!.revision,
        payee: "Concurrent UI Edit",
      },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);

    const conflictRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${staleProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(conflictRes.statusCode).toBe(409);
    expect((conflictRes.json() as { code: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    // Transaction keeps concurrent edit, proposal remains pending
    const checkTx = await adminPool.query<{ payee: string; revision: string }>(
      "SELECT payee, revision::text FROM public.transactions WHERE id = $1::uuid",
      [seededTx.id],
    );
    expect(checkTx.rows[0]!.payee).toBe("Concurrent UI Edit");

    // 3c. Tag-only update proposal also enforces expectedRevision and fails closed with 409 REVISION_CONFLICT
    const staleTagOnlyProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_transaction_update",
      sourceMode: "local_command",
      rawArgs: {
        title: "Stale tag-only update",
        rationale: "Will conflict on tag-only edit",
        transactionId: seededTx.id,
        tagIds: [sharedTagId],
      },
    });
    const patchRes2 = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${seededTx.id}`,
      headers: writeHeaders(ownerA),
      payload: {
        revision: checkTx.rows[0]!.revision,
        payee: "Concurrent UI Edit #2",
      },
    });
    expect(patchRes2.statusCode, patchRes2.body).toBe(200);
    const tagOnlyConflictRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${staleTagOnlyProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(tagOnlyConflictRes.statusCode).toBe(409);
    expect((tagOnlyConflictRes.json() as { code: string }).code).toBe(
      "REVISION_CONFLICT",
    );
  });

  it("4. propose_receipt_commit: commits staged docs in create_transaction, link_existing, and archive_only modes; rejecting deletes unlinked staged doc while preserving pre-existing committed archive doc", async () => {
    // 4a. create_transaction mode (with inline overrides & warrantyMonths)
    const staged1 = await stageReceiptDocument(sharedScope, {
      stagingState: "staged",
      vendorName: "Initial Vendor",
      totalMinor: "6500",
    });

    // Staged doc is hidden from GET /api/v1/documents before approval
    const docsBefore = await app.inject({
      method: "GET",
      url: "/api/v1/documents?view=all",
      headers: readHeaders(ownerA),
    });
    expect(docsBefore.statusCode).toBe(200);
    expect(
      (docsBefore.json() as { documents: Array<{ id: string }> }).documents.some(
        (d) => d.id === staged1.docId,
      ),
    ).toBe(false);

    const commitCreateProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: staged1.docId,
      rawArgs: {
        title: "Paragon RTV",
        rationale: "Dodano w czacie",
        stagedDocumentId: staged1.docId,
        commitMode: "create_transaction",
        vendor: "Initial Vendor",
        totalMinor: "6500",
        currency: "PLN",
        bookedOn: fixedToday,
        accountId: sharedPlnAccId,
        categoryId: sharedGroceriesCatId,
        docType: "receipt",
        items: [
          { label: "Mleko", totalMinor: "2500", categoryId: sharedGroceriesCatId },
          { label: "Chleb", totalMinor: "4000", categoryId: sharedGroceriesCatId },
        ],
      },
    });
    expect(commitCreateProp.stagedDocumentId).toBe(staged1.docId);

    const approveCreateDocRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${commitCreateProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          vendor: "Media Markt",
          warrantyMonths: 24,
        },
      },
    });
    expect(approveCreateDocRes.statusCode, approveCreateDocRes.body).toBe(200);
    const createDocBody = ApproveAiProposalResponseSchema.parse(
      approveCreateDocRes.json(),
    );
    expect(createDocBody.appliedResourceKind).toBe("receipt");
    expect(createDocBody.appliedResourceId).toBe(staged1.docId);
    expect(createDocBody.appliedSummary?.transactionId).toBeTruthy();

    const doc1State = await adminPool.query<{
      staging_state: string;
      vendor_name: string;
      warranty_until: string | null;
    }>(
      `SELECT staging_state, vendor_name, to_char(warranty_until, 'YYYY-MM-DD') AS warranty_until
       FROM public.documents
       WHERE id = $1::uuid`,
      [staged1.docId],
    );
    expect(doc1State.rows[0]).toEqual({
      staging_state: "committed",
      vendor_name: "Media Markt",
      warranty_until: "2028-06-15",
    });

    // 4b. link_existing mode
    const existingBankTx = await withScope(
      ctxA,
      (tx) =>
        createTransaction(tx, ctxA, {
          accountId: sharedPlnAccId,
          bookedOn: fixedToday,
          amountMinor: "-9200",
          payee: "Orlen",
          title: "Paliwo",
        }),
      { pool: appPool },
    );
    const staged2 = await stageReceiptDocument(sharedScope, {
      stagingState: "staged",
      vendorName: "Orlen",
      totalMinor: "9200",
    });
    const commitLinkProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: staged2.docId,
      rawArgs: {
        title: "Dopnij paragon Orlen",
        rationale: "Dopasowano do transakcji z banku",
        stagedDocumentId: staged2.docId,
        commitMode: "link_existing",
        vendor: "Orlen",
        totalMinor: "9200",
        currency: "PLN",
        bookedOn: fixedToday,
        linkTransactionId: existingBankTx.id,
      },
    });
    const approveLinkRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${commitLinkProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(approveLinkRes.statusCode, approveLinkRes.body).toBe(200);
    const doc2State = await adminPool.query<{ staging_state: string }>(
      "SELECT staging_state FROM public.documents WHERE id = $1::uuid",
      [staged2.docId],
    );
    expect(doc2State.rows[0]!.staging_state).toBe("committed");
    const linkRow = await adminPool.query<{
      transaction_id: string;
      allocated_minor: string;
    }>(
      `SELECT transaction_id, allocated_minor::text
       FROM public.document_transaction_links
       WHERE document_id = $1::uuid`,
      [staged2.docId],
    );
    expect(linkRow.rows[0]).toEqual({
      transaction_id: existingBankTx.id,
      allocated_minor: "9200",
    });

    // 4c. archive_only mode
    const staged3 = await stageReceiptDocument(sharedScope, {
      stagingState: "staged",
      vendorName: "Apteka",
      totalMinor: "3100",
    });
    const commitArchiveProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: staged3.docId,
      rawArgs: {
        title: "Archiwizuj paragon",
        rationale: "Tylko archiwum",
        stagedDocumentId: staged3.docId,
        commitMode: "archive_only",
        vendor: "Apteka",
        totalMinor: "3100",
        currency: "PLN",
        bookedOn: fixedToday,
      },
    });
    const approveArchRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${commitArchiveProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(approveArchRes.statusCode, approveArchRes.body).toBe(200);
    const doc3State = await adminPool.query<{ staging_state: string }>(
      "SELECT staging_state FROM public.documents WHERE id = $1::uuid",
      [staged3.docId],
    );
    expect(doc3State.rows[0]!.staging_state).toBe("committed");
    const doc3Links = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.document_transaction_links WHERE document_id = $1::uuid",
      [staged3.docId],
    );
    expect(Number(doc3Links.rows[0]!.cnt)).toBe(0);

    // 4d. Rejecting a staged unlinked doc deletes both DB doc status & encrypted storage file
    const staged4 = await stageReceiptDocument(sharedScope, {
      stagingState: "staged",
      vendorName: "DiscardMe",
      totalMinor: "1200",
    });
    const fullDiskPath4 = path.join(storageDir, staged4.storageKey);
    await expect(fs.stat(fullDiskPath4)).resolves.toBeDefined();

    const rejectStagedProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: staged4.docId,
      rawArgs: {
        title: "Odrzuć paragon",
        rationale: "Pomyłkowe zdjęcie",
        stagedDocumentId: staged4.docId,
        commitMode: "archive_only",
      },
    });
    const rejectRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${rejectStagedProp.id}/reject`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(rejectRes.statusCode, rejectRes.body).toBe(200);

    const doc4State = await adminPool.query<{
      status: string;
      deleted_at: Date | null;
    }>(
      "SELECT status, deleted_at FROM public.documents WHERE id = $1::uuid",
      [staged4.docId],
    );
    expect(doc4State.rows[0]!.status).toBe("deleted");
    expect(doc4State.rows[0]!.deleted_at).not.toBeNull();
    // Wait briefly for post-commit file unlink callback
    await new Promise((r) => setTimeout(r, 50));
    await expect(fs.stat(fullDiskPath4)).rejects.toThrow();

    // 4e. Rejecting a proposal referencing a pre-existing committed archive doc MUST NOT delete the archive doc!
    const committedDoc = await stageReceiptDocument(sharedScope, {
      stagingState: "committed",
      vendorName: "KeepForever",
      totalMinor: "4400",
    });
    const committedFullPath = path.join(storageDir, committedDoc.storageKey);

    const preExistingProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: committedDoc.docId,
      rawArgs: {
        title: "Update committed doc",
        rationale: "Pre-existing archive doc",
        stagedDocumentId: committedDoc.docId,
        commitMode: "archive_only",
      },
    });
    const rejectCommittedRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${preExistingProp.id}/reject`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(rejectCommittedRes.statusCode, rejectCommittedRes.body).toBe(200);

    const committedCheck = await adminPool.query<{
      status: string;
      staging_state: string;
      deleted_at: Date | null;
    }>(
      "SELECT status, staging_state, deleted_at FROM public.documents WHERE id = $1::uuid",
      [committedDoc.docId],
    );
    expect(committedCheck.rows[0]).toEqual({
      status: "ready",
      staging_state: "committed",
      deleted_at: null,
    });
    await expect(fs.stat(committedFullPath)).resolves.toBeDefined();

    // 4f. Fix Round 1: Partially categorized multi-category receipt commits cleanly WITHOUT throwing RECEIPT_ITEM_CATEGORY_REQUIRED
    const stagedPartial = await stageReceiptDocument(sharedScope, {
      stagingState: "staged",
      vendorName: "Supermarket Partial",
      totalMinor: "10000",
    });
    const partialItemsProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: stagedPartial.docId,
      rawArgs: {
        title: "Paragon z częściowo skategoryzowanymi pozycjami",
        rationale: "Część pozycji bez kategorii",
        stagedDocumentId: stagedPartial.docId,
        commitMode: "create_transaction",
        vendor: "Supermarket Partial",
        totalMinor: "10000",
        currency: "PLN",
        bookedOn: fixedToday,
        accountId: sharedPlnAccId,
        items: [
          { label: "Warzywa", totalMinor: "4000", categoryId: sharedGroceriesCatId },
          { label: "Kawa na wynos", totalMinor: "3000", categoryId: sharedDiningCatId },
          { label: "Inny produkt", totalMinor: "3000", categoryId: null },
        ],
      },
    });
    const approvePartialRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${partialItemsProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(approvePartialRes.statusCode, approvePartialRes.body).toBe(200);
    const partialBody = ApproveAiProposalResponseSchema.parse(
      approvePartialRes.json(),
    );
    expect(partialBody.appliedSummary?.splitsAppliedCount).toBe(0);
    const savedPartialItems = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.receipt_items WHERE document_id = $1::uuid",
      [stagedPartial.docId],
    );
    expect(Number(savedPartialItems.rows[0]!.cnt)).toBe(3);

    // 4g. Fix Round 1: Fully categorized multi-category receipt auto-calls applyItems and persists splits
    const stagedFullSplit = await stageReceiptDocument(sharedScope, {
      stagingState: "staged",
      vendorName: "Supermarket Full Splits",
      totalMinor: "7000",
    });
    const fullSplitProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: stagedFullSplit.docId,
      rawArgs: {
        title: "Paragon wielokategoriowy pełny",
        rationale: "Wszystkie pozycje skategoryzowane",
        stagedDocumentId: stagedFullSplit.docId,
        commitMode: "create_transaction",
        vendor: "Supermarket Full Splits",
        totalMinor: "7000",
        currency: "PLN",
        bookedOn: fixedToday,
        accountId: sharedPlnAccId,
        items: [
          { label: "Zakupy spożywcze", totalMinor: "4000", categoryId: sharedGroceriesCatId },
          { label: "Obiad", totalMinor: "3000", categoryId: sharedDiningCatId },
        ],
      },
    });
    const approveFullSplitRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${fullSplitProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(approveFullSplitRes.statusCode, approveFullSplitRes.body).toBe(200);
    const fullSplitBody = ApproveAiProposalResponseSchema.parse(
      approveFullSplitRes.json(),
    );
    expect(fullSplitBody.appliedSummary?.splitsAppliedCount).toBe(2);
    const splitsRows = await adminPool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM public.splits WHERE transaction_id = $1::uuid",
      [fullSplitBody.appliedSummary!.transactionId],
    );
    expect(Number(splitsRows.rows[0]!.cnt)).toBe(2);

    // 4h. Fix Round 1: Inline overrides.warrantyMonths works even when proposal has warrantyUntil: null or an older warrantyUntil;
    //     and inline overrides.warrantyUntil overrides an existing warrantyMonths!
    const stagedWarrantyNull = await stageReceiptDocument(sharedScope, {
      stagingState: "staged",
      vendorName: "Elektronika Warranty Null",
      totalMinor: "15000",
    });
    const warrantyNullProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: stagedWarrantyNull.docId,
      rawArgs: {
        title: "Paragon bez gwarancji początkowo",
        rationale: "warrantyUntil null w propozycji",
        stagedDocumentId: stagedWarrantyNull.docId,
        commitMode: "archive_only",
        vendor: "Elektronika Warranty Null",
        totalMinor: "15000",
        currency: "PLN",
        bookedOn: fixedToday,
        warrantyUntil: null,
      },
    });
    const approveWarrantyNullRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${warrantyNullProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          warrantyMonths: 24,
        },
      },
    });
    expect(approveWarrantyNullRes.statusCode, approveWarrantyNullRes.body).toBe(
      200,
    );
    const warrantyNullRow = await adminPool.query<{
      warranty_until: string | null;
    }>(
      "SELECT to_char(warranty_until, 'YYYY-MM-DD') AS warranty_until FROM public.documents WHERE id = $1::uuid",
      [stagedWarrantyNull.docId],
    );
    expect(warrantyNullRow.rows[0]!.warranty_until).toBe("2028-06-15");

    const stagedWarrantyOld = await stageReceiptDocument(sharedScope, {
      stagingState: "staged",
      vendorName: "Elektronika Old Warranty",
      totalMinor: "15000",
    });
    const warrantyOldProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: stagedWarrantyOld.docId,
      rawArgs: {
        title: "Paragon ze starą datą gwarancji",
        rationale: "Nadpisanie warrantyMonths",
        stagedDocumentId: stagedWarrantyOld.docId,
        commitMode: "archive_only",
        vendor: "Elektronika Old Warranty",
        totalMinor: "15000",
        currency: "PLN",
        bookedOn: fixedToday,
        warrantyUntil: "2027-01-01",
      },
    });
    const approveWarrantyOldRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${warrantyOldProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          warrantyMonths: 24,
        },
      },
    });
    expect(approveWarrantyOldRes.statusCode, approveWarrantyOldRes.body).toBe(
      200,
    );
    const warrantyOldRow = await adminPool.query<{
      warranty_until: string | null;
    }>(
      "SELECT to_char(warranty_until, 'YYYY-MM-DD') AS warranty_until FROM public.documents WHERE id = $1::uuid",
      [stagedWarrantyOld.docId],
    );
    expect(warrantyOldRow.rows[0]!.warranty_until).toBe("2028-06-15");

    // Symmetrically: overrides.warrantyUntil: null clears an existing warrantyMonths on the proposal
    const stagedWarrantyClear = await stageReceiptDocument(sharedScope, {
      stagingState: "staged",
      vendorName: "Elektronika Clear Warranty",
      totalMinor: "15000",
    });
    const warrantyClearProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: stagedWarrantyClear.docId,
      rawArgs: {
        title: "Paragon z usuniętą gwarancją",
        rationale: "Nadpisanie warrantyUntil=null",
        stagedDocumentId: stagedWarrantyClear.docId,
        commitMode: "archive_only",
        vendor: "Elektronika Clear Warranty",
        totalMinor: "15000",
        currency: "PLN",
        bookedOn: fixedToday,
        warrantyMonths: 12,
      },
    });
    const approveWarrantyClearRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${warrantyClearProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {
        overrides: {
          warrantyUntil: null,
        },
      },
    });
    expect(approveWarrantyClearRes.statusCode, approveWarrantyClearRes.body).toBe(
      200,
    );
    const warrantyClearRow = await adminPool.query<{
      warranty_until: string | null;
    }>(
      "SELECT to_char(warranty_until, 'YYYY-MM-DD') AS warranty_until FROM public.documents WHERE id = $1::uuid",
      [stagedWarrantyClear.docId],
    );
    expect(warrantyClearRow.rows[0]!.warranty_until).toBeNull();
  });

  it("5. propose_refresh_free_quotes: rejects /approve with 409 USE_DEDICATED_APPLY_ENDPOINT; runs 3-phase apply (includeCryptoWallets: false); reverts on NBP error or 429 cooldown; rejects concurrent approve/reject while applying; recovers stale applying > 60s", async () => {
    // Register a watch-only BTC wallet so we prove includeCryptoWallets: false SKIPS wallet RPCs!
    const addWalletRes = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/addresses",
      headers: writeHeaders(ownerA),
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        address: "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
        label: "Satoshi Watch-Only",
        acknowledgeProviderDisclosure: true,
      },
    });
    expect(addWalletRes.statusCode, addWalletRes.body).toBe(201);

    const refreshProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_refresh_free_quotes",
      sourceMode: "local_quick_action",
      rawArgs: {
        title: "Odśwież darmowe kursy",
        rationale: "Szybka akcja Treso",
      },
    });

    // 5a. Direct /assistant/proposals/:id/approve MUST fail closed with 409 USE_DEDICATED_APPLY_ENDPOINT
    const directApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${refreshProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(directApproveRes.statusCode).toBe(409);
    expect((directApproveRes.json() as { code: string }).code).toBe(
      "USE_DEDICATED_APPLY_ENDPOINT",
    );

    // 5b. Concurrent race while status === 'applying' + successful 3-phase apply with mocked NBP FX & Gold
    let activeTxDuringHttp = 0;
    let releaseNbpGold!: () => void;
    let nbpGoldEntered!: () => void;
    const nbpGoldEnteredPromise = new Promise<void>((r) => {
      nbpGoldEntered = r;
    });
    const nbpGoldGate = new Promise<void>((r) => {
      releaseNbpGold = r;
    });

    const nbpPool = mockAgent.get(NBP_API_ORIGIN);
    nbpPool
      .intercept({
        path: /\/api\/exchangerates\/tables\/a\//,
        method: "GET",
      })
      .reply(() => {
        activeTxDuringHttp += trackedAppPool.getActiveTransactions();
        return {
          statusCode: 200,
          data: JSON.stringify([
            {
              table: "A",
              no: "110/A/NBP/2026",
              effectiveDate: fixedToday,
              rates: [
                { currency: "euro", code: "EUR", mid: 4.35 },
              ],
            },
          ]),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      })
      .times(1);

    nbpPool
      .intercept({
        path: (p) => p.startsWith("/api/cenyzlota/"),
        method: "GET",
      })
      .reply(async () => {
        activeTxDuringHttp += trackedAppPool.getActiveTransactions();
        nbpGoldEntered();
        await nbpGoldGate;
        return {
          statusCode: 200,
          data: JSON.stringify([{ data: fixedToday, cena: 382.5 }]),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      })
      .times(1);

    // NOTE: We intentionally do NOT mock blockstream.info — if includeCryptoWallets were true,
    // offline MockAgent would fail / attempt wallet RPC!

    const runScopedA = <T>(fn: (tx: Parameters<Parameters<typeof withScope>[1]>[0]) => Promise<T>) =>
      withScope(ctxA, fn, { pool: trackedAppPool.pool });

    const inFlightApply = applyThreePhaseRefreshProposal({
      ctx: ctxA,
      runScoped: runScopedA,
      proposalId: refreshProp.id,
      scopePool: trackedAppPool.pool,
      workerPool,
      fxOptions: { db: workerPool },
      marketDispatcher: mockAgent,
      auditDb: auditPool,
      auditEnabled: true,
      now: () => fixedNowIso,
    });

    await nbpGoldEnteredPromise;

    // While Phase 2 is in flight, proposal row MUST be status='applying' with non-null applying_started_at
    const midState = await adminPool.query<{
      status: string;
      applying_started_at: Date | null;
    }>(
      "SELECT status, applying_started_at FROM public.ai_proposals WHERE id = $1::uuid",
      [refreshProp.id],
    );
    expect(midState.rows[0]!.status).toBe("applying");
    expect(midState.rows[0]!.applying_started_at).not.toBeNull();

    // Concurrent 3-phase apply MUST fail closed with 409 AI_PROPOSAL_APPLYING
    await expect(
      applyThreePhaseRefreshProposal({
        ctx: ctxA,
        runScoped: runScopedA,
        proposalId: refreshProp.id,
        scopePool: trackedAppPool.pool,
        workerPool,
        fxOptions: { db: workerPool },
        marketDispatcher: mockAgent,
        now: () => fixedNowIso,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "AI_PROPOSAL_APPLYING" });

    // Concurrent reject while applying MUST fail closed with 409 AI_PROPOSAL_APPLYING
    const raceRejectRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${refreshProp.id}/reject`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(raceRejectRes.statusCode).toBe(409);
    expect((raceRejectRes.json() as { code: string }).code).toBe(
      "AI_PROPOSAL_APPLYING",
    );

    // Release Phase 2 and assert successful finalize
    releaseNbpGold();
    const applyResult = ApproveAiProposalResponseSchema.parse(
      await inFlightApply,
    );
    expect(activeTxDuringHttp).toBe(0);
    expect(applyResult.appliedResourceId).toBeNull();
    expect(applyResult.appliedResourceKind).toBe("market_refresh");
    expect(applyResult.proposal.status).toBe("approved");
    expect(applyResult.appliedSummary?.goldPrice).toBe("382.5");
    expect(applyResult.appliedSummary?.fxQuotesSaved).toBeGreaterThanOrEqual(1);

    // 5c. Cooldown 429: immediate second refresh proposal reverts applying -> pending!
    const cooldownProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_refresh_free_quotes",
      sourceMode: "local_quick_action",
      rawArgs: {
        title: "Cooldown test refresh",
        rationale: "Hits 30s cooldown",
      },
    });
    await expect(
      applyThreePhaseRefreshProposal({
        ctx: ctxA,
        runScoped: runScopedA,
        proposalId: cooldownProp.id,
        scopePool: trackedAppPool.pool,
        workerPool,
        fxOptions: { db: workerPool },
        marketDispatcher: mockAgent,
        now: () => fixedNowIso,
      }),
    ).rejects.toMatchObject({ statusCode: 429 });

    const afterCooldownRow = await adminPool.query<{
      status: string;
      applying_started_at: Date | null;
    }>(
      "SELECT status, applying_started_at FROM public.ai_proposals WHERE id = $1::uuid",
      [cooldownProp.id],
    );
    expect(afterCooldownRow.rows[0]).toEqual({
      status: "pending",
      applying_started_at: null,
    });

    // 5d. Mocked NBP error (overallStatus === 'error') reverts applying -> pending!
    clearValuationRefreshState();
    clearInFlightQuoteState();
    nbpPool
      .intercept({
        path: /\/api\/exchangerates\/tables\/a\//,
        method: "GET",
      })
      .reply(500, "NBP error")
      .times(1);
    nbpPool
      .intercept({
        path: (p) => p.startsWith("/api/cenyzlota/"),
        method: "GET",
      })
      .reply(500, "NBP Gold error")
      .times(1);

    await expect(
      applyThreePhaseRefreshProposal({
        ctx: ctxA,
        runScoped: runScopedA,
        proposalId: cooldownProp.id,
        scopePool: trackedAppPool.pool,
        workerPool,
        fxOptions: { db: workerPool },
        marketDispatcher: mockAgent,
        now: () => fixedNowIso,
      }),
    ).rejects.toMatchObject({ statusCode: 502, code: "MARKET_REFRESH_FAILED" });

    const afterErrRow = await adminPool.query<{
      status: string;
      applying_started_at: Date | null;
    }>(
      "SELECT status, applying_started_at FROM public.ai_proposals WHERE id = $1::uuid",
      [cooldownProp.id],
    );
    expect(afterErrRow.rows[0]).toEqual({
      status: "pending",
      applying_started_at: null,
    });

    // 5e. Crash recovery: stale applying (> 60s) is safely recovered and approved
    clearValuationRefreshState();
    clearInFlightQuoteState();
    await adminPool.query(
      `UPDATE public.ai_proposals
       SET status = 'applying',
           applying_started_at = now() - interval '90 seconds'
       WHERE id = $1::uuid`,
      [cooldownProp.id],
    );
    nbpPool
      .intercept({
        path: /\/api\/exchangerates\/tables\/a\//,
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify([
          {
            table: "A",
            no: "111/A/NBP/2026",
            effectiveDate: fixedToday,
            rates: [{ currency: "euro", code: "EUR", mid: 4.36 }],
          },
        ]),
        { headers: { "content-type": "application/json" } },
      )
      .times(1);
    nbpPool
      .intercept({
        path: (p) => p.startsWith("/api/cenyzlota/"),
        method: "GET",
      })
      .reply(200, JSON.stringify([{ data: fixedToday, cena: 384.0 }]), {
        headers: { "content-type": "application/json" },
      })
      .times(1);

    const recovered = ApproveAiProposalResponseSchema.parse(
      await applyThreePhaseRefreshProposal({
        ctx: ctxA,
        runScoped: runScopedA,
        proposalId: cooldownProp.id,
        scopePool: trackedAppPool.pool,
        workerPool,
        fxOptions: { db: workerPool },
        marketDispatcher: mockAgent,
        now: () => fixedNowIso,
      }),
    );
    expect(recovered.proposal.status).toBe("approved");
    expect(recovered.appliedSummary?.overallStatus).toBe("ok");
    expect(recovered.appliedSummary?.fxQuotesSaved).toBeGreaterThanOrEqual(1);
    expect(recovered.appliedSummary?.goldPrice).toBe("384");
  });

  it("6. Dual module-gating, viewer RBAC, and 50 active pending proposal queue cap (ASI02)", async () => {
    // 6a. Enable ai_assistant temporarily to create a Mode B (assistant_llm) proposal, then disable ai_assistant!
    await setWorkspaceModules(["budgets", "goals", "receipts_invoices", "ai_assistant"]);
    const llmGoalProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_goal",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Mode B Goal",
        rationale: "Created by LLM",
        name: "LLM Emergency Fund",
        targetMinor: "500000",
        currency: "PLN",
        scopeVisibility: "shared",
      },
    });

    // Disable ai_assistant!
    await setWorkspaceModules(["budgets", "goals", "receipts_invoices"]);

    // Mode B (assistant_llm) MUST fail closed with 403 MODULE_DISABLED on approve AND reject!
    const llmApproveDisabled = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${llmGoalProp.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(llmApproveDisabled.statusCode).toBe(403);
    expect((llmApproveDisabled.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    const llmRejectDisabled = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${llmGoalProp.id}/reject`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(llmRejectDisabled.statusCode).toBe(403);
    expect((llmRejectDisabled.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    // Mode A (local_command) approves AND rejects cleanly while ai_assistant is disabled!
    const localGoalProp1 = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_goal",
      sourceMode: "local_command",
      rawArgs: {
        title: "Mode A Goal Approve",
        rationale: "Local command",
        name: "Local Holiday Fund",
        targetMinor: "300000",
        currency: "PLN",
        scopeVisibility: "shared",
      },
    });
    const localApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${localGoalProp1.id}/approve`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(localApproveRes.statusCode, localApproveRes.body).toBe(200);

    const localGoalProp2 = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_goal",
      sourceMode: "local_command",
      rawArgs: {
        title: "Mode A Goal Reject",
        rationale: "Local command",
        name: "Local Discard Fund",
        targetMinor: "100000",
        currency: "PLN",
        scopeVisibility: "shared",
      },
    });
    const localRejectRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${localGoalProp2.id}/reject`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(localRejectRes.statusCode, localRejectRes.body).toBe(200);

    // Mode A still enforces domain requiredModules (e.g. budgets disabled -> 403 MODULE_DISABLED)
    await setWorkspaceModules(["goals", "receipts_invoices"]);
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_budget",
        sourceMode: "local_command",
        rawArgs: {
          title: "Blocked Budget",
          rationale: "Budgets module off",
          categoryId: sharedGroceriesCatId,
          limitMinor: "100000",
          currency: "PLN",
          scopeVisibility: "shared",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });

    // 6b. Viewer RBAC: 403 on create, approve, and reject
    const sharedLocalProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "ours",
      proposalKind: "propose_transaction",
      sourceMode: "local_command",
      rawArgs: {
        title: "Shared viewer guard",
        rationale: "Testing viewer 403",
        kind: "expense",
        accountId: sharedPlnAccId,
        amountMinor: "1500",
        currency: "PLN",
        bookedOn: fixedToday,
      },
    });

    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxC,
        callerView: "ours",
        proposalKind: "propose_transaction",
        sourceMode: "local_command",
        rawArgs: {
          title: "Viewer create attempt",
          rationale: "Should fail 403",
          kind: "expense",
          accountId: sharedPlnAccId,
          amountMinor: "1500",
          currency: "PLN",
          bookedOn: fixedToday,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });

    const viewerApprove = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${sharedLocalProp.id}/approve`,
      headers: writeHeaders(viewerC),
      payload: {},
    });
    expect(viewerApprove.statusCode).toBe(403);

    const viewerReject = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${sharedLocalProp.id}/reject`,
      headers: writeHeaders(viewerC),
      payload: {},
    });
    expect(viewerReject.statusCode).toBe(403);

    // 6b2. Household viewer MUST NOT see pending staged receipt proposals in GET /api/v1/assistant/proposals!
    const stagedForViewerCheck = await stageReceiptDocument(sharedScope, {
      stagingState: "staged",
      vendorName: "Secret Staged Pharmacy",
      totalMinor: "12345",
      currency: "PLN",
      capturedOn: fixedToday,
    });
    const pendingStagedReceiptProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "ours",
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: stagedForViewerCheck.docId,
      rawArgs: {
        title: "Receipt: Secret Staged Pharmacy",
        rationale: "Pending staged receipt hidden from viewers",
        stagedDocumentId: stagedForViewerCheck.docId,
        commitMode: "archive_only",
        vendor: "Secret Staged Pharmacy",
        totalMinor: "12345",
        currency: "PLN",
        bookedOn: fixedToday,
      },
    });
    const viewerListRes = await app.inject({
      method: "GET",
      url: "/api/v1/assistant/proposals?view=all&status=pending&limit=50",
      headers: {
        cookie: viewerC.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(viewerListRes.statusCode, viewerListRes.body).toBe(200);
    const viewerListed = (
      viewerListRes.json() as {
        proposals: Array<{ id: string; proposalKind: string; stagedDocumentId: string | null }>;
      }
    ).proposals;
    expect(
      viewerListed.filter(
        (p) =>
          p.proposalKind === "propose_receipt_commit" ||
          p.stagedDocumentId !== null,
      ),
    ).toEqual([]);
    expect(viewerListed.some((p) => p.id === pendingStagedReceiptProp.id)).toBe(
      false,
    );
    // Owner still sees the pending staged receipt proposal
    const ownerListRes = await app.inject({
      method: "GET",
      url: "/api/v1/assistant/proposals?view=all&status=pending&limit=50",
      headers: {
        cookie: ownerA.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(ownerListRes.statusCode).toBe(200);
    expect(
      (ownerListRes.json() as { proposals: Array<{ id: string }> }).proposals.some(
        (p) => p.id === pendingStagedReceiptProp.id,
      ),
    ).toBe(true);
    // Clean up pending staged receipt proposal
    const cleanupReject = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${pendingStagedReceiptProp.id}/reject`,
      headers: writeHeaders(ownerA),
      payload: {},
    });
    expect(cleanupReject.statusCode).toBe(200);

    // 6c. 50 active pending proposals cap per (workspace_id, scope_id) (ASI02)
    // Test in Member B's clean private scope so count starts strictly at 0!
    const createdIds: Id[] = [];
    for (let i = 0; i < MAX_ACTIVE_PENDING_PROPOSALS_PER_SCOPE; i += 1) {
      const p = await createPendingActionProposal({
        pool: appPool,
        ctx: ctxB,
        callerView: "mine",
        proposalKind: "propose_refresh_free_quotes",
        sourceMode: "local_quick_action",
        rawArgs: {
          title: `Queue cap item #${i + 1}`,
          rationale: "Filling scope pending queue",
        },
      });
      createdIds.push(p.id);
    }
    expect(createdIds).toHaveLength(50);

    // 51st MUST fail closed with 429 AI_PROPOSAL_QUEUE_FULL!
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxB,
        callerView: "mine",
        proposalKind: "propose_refresh_free_quotes",
        sourceMode: "local_quick_action",
        rawArgs: {
          title: "Queue cap overflow #51",
          rationale: "Must be rejected",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 429, code: "AI_PROPOSAL_QUEUE_FULL" });

    // Rejecting 1 pending proposal frees capacity for a new one!
    const freeSlotRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${createdIds[0]}/reject`,
      headers: writeHeaders(memberB),
      payload: {},
    });
    expect(freeSlotRes.statusCode).toBe(200);

    const replacement = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxB,
      callerView: "mine",
      proposalKind: "propose_refresh_free_quotes",
      sourceMode: "local_quick_action",
      rawArgs: {
        title: "Replacement #50",
        rationale: "Allowed after rejecting one",
      },
    });
    expect(replacement.status).toBe("pending");

    const auditCheck = await verifyAuditChain({ db: auditPool, keyring });
    expect(auditCheck.ok).toBe(true);
  });
});
