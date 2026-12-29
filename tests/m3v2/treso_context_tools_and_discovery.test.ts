import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import sharp from "../../apps/api/node_modules/sharp/dist/index.mjs";
import { createAccount } from "../../apps/api/src/accounts.js";
import { createContract } from "../../apps/api/src/contracts.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
} from "../../apps/api/src/documents/store.js";
import { createGoal } from "../../apps/api/src/goals.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { saveMethod } from "../../apps/api/src/methods.js";
import {
  createLocalParty,
  createPersonalLoans,
} from "../../apps/api/src/personalLoans.js";
import { createProject } from "../../apps/api/src/projects.js";
import {
  MANUAL_ENTRY_KEY_FINGERPRINT,
  MANUAL_ENTRY_QUOTE_SOURCE,
  upsertScopedManualQuotes,
} from "../../apps/api/src/quotes.js";
import { createCategoryApi, createTagApi } from "../../apps/api/src/rules.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createSubscription } from "../../apps/api/src/subscriptions.js";
import { createTransaction } from "../../apps/api/src/transactions.js";
import { executeContextReadTool } from "../../apps/api/src/treso/contextReadTools.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  ASSISTANT_CONTEXT_READ_TOOL_NAMES,
  DISCOVER_TRESO_TOOLS_NAME,
  READONLY_AI_TOOL_NAMES,
  setEnabledModules,
  WAVE1_TRESO_PROPOSAL_KINDS,
} from "../../packages/core/src/index.js";
import type { Ctx, Id, Scope } from "../../packages/core/src/types.js";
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

function listenServer(
  server: net.Server | http.Server,
  host = "127.0.0.1",
): Promise<number> {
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

async function createSampleWebp(): Promise<Buffer> {
  return await sharp({
    create: {
      width: 32,
      height: 32,
      channels: 3,
      background: { r: 245, g: 246, b: 248 },
    },
  })
    .webp({ quality: 80 })
    .toBuffer();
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
  const boundary = `----TresoTask5Boundary${crypto.randomBytes(6).toString("hex")}`;
  const chunks: Buffer[] = [];
  for (const [key, val] of Object.entries(params.fields ?? {})) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`,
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
  return { boundary, payload: Buffer.concat(chunks) };
}

function makeResponsesMessage(
  text: string,
  model = "local-assistant-v1",
): Record<string, unknown> {
  return {
    id: `resp_${crypto.randomBytes(6).toString("hex")}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    error: null,
    incomplete_details: null,
    instructions: null,
    metadata: {},
    model,
    output: [
      {
        id: `msg_${crypto.randomBytes(6).toString("hex")}`,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    parallel_tool_calls: true,
    temperature: 0,
    tools: [],
    tool_choice: "auto",
    store: false,
  };
}

function makeResponsesToolCalls(
  calls: ReadonlyArray<{
    readonly call_id: string;
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }>,
  model = "local-assistant-v1",
): Record<string, unknown> {
  return {
    id: `resp_${crypto.randomBytes(6).toString("hex")}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    error: null,
    incomplete_details: null,
    instructions: null,
    metadata: {},
    model,
    output: calls.map((call) => ({
      id: `fc_${crypto.randomBytes(6).toString("hex")}`,
      type: "function_call",
      status: "completed",
      call_id: call.call_id,
      name: call.name,
      arguments: JSON.stringify(call.arguments),
    })),
    parallel_tool_calls: true,
    temperature: 0,
    tools: [],
    tool_choice: "auto",
    store: false,
  };
}

describe("Task 5: 10 Session Context Read Tools, Tiered Tool Discovery & Staged Receipt Context", () => {
  const origin = "http://localhost:3505";
  const keyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
    authKey: crypto.randomBytes(32),
  });

  const FULL_HOUSEHOLD_MODULES = [
    "budgets",
    "goals",
    "subscriptions_cards",
    "receipts_invoices",
    "investments_net_worth",
    "household",
    "family_allowances",
    "country_packs",
    "ai_assistant",
    "data_health",
    "projects",
    "personal_loans",
    "contracts",
    "asset_costs",
    "personal_inflation",
    "portfolio_planning",
    "inbox",
  ] as const;

  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let tempDir: string;
  let storage: DocumentStorageBackend;
  let bufferDir: string;
  let sampleWebp: Buffer;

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

  let sharedAccountId: Id;
  let ownerPrivateAccountId: Id;
  let memberBPrivateAccountId: Id;
  let sharedCategoryId: Id;
  let sharedTagId: Id;
  let sharedTxIdForUpdate: Id;
  let sharedScope: Scope;
  let memberBPrivateScope: Scope;

  // Sentinels belonging strictly to Member B private scope (MUST NEVER leak to Owner A)
  const SECRET_B_ACCOUNT = "B_PRIV_ACC_SENTINEL_7001";
  const SECRET_B_CATEGORY = "B_PRIV_CAT_SENTINEL_7002";
  const SECRET_B_TAG = "B_PRIV_TAG_SENTINEL_7003";
  const SECRET_B_PAYEE = "B_PRIV_TX_PAYEE_SENTINEL_7004";
  const SECRET_B_GOAL = "B_PRIV_GOAL_SENTINEL_7005";
  const SECRET_B_VALUATION_ASSET = "B_PRIV_VAL_PROP_SENTINEL_7006";
  const SECRET_B_VALUATION_QUOTE = "crypto:b-priv-token-7007";
  const SECRET_B_SUB = "B_PRIV_SUB_SENTINEL_7008";
  const SECRET_B_CONTRACT = "B_PRIV_CONTRACT_SENTINEL_7009";
  const SECRET_B_PROJECT = "B_PRIV_PROJECT_SENTINEL_7010";
  const SECRET_B_LOAN_PARTY = "B_PRIV_LOAN_PARTY_SENTINEL_7011";
  const SECRET_POLICY_NUMBER = "POL-SECRET-99887766";
  const SECRET_WALLET_ADDRESS = "0x1234567890abcdef1234567890abcdef12345678";
  const SECRET_RAW_PAN = "4532015112830366";

  let localServer: http.Server;
  let localPort: number;
  let localOrigin: string;
  let outboundCalls = 0;
  let capturedBodies: Array<Record<string, unknown>> = [];
  let localResponder: (
    reqBody: Record<string, unknown>,
    callIndex: number,
  ) => Promise<{ readonly status?: number; readonly body: unknown }> = async () => ({
    status: 200,
    body: makeResponsesMessage("Default Task 5 assistant reply."),
  });

  async function signUpSession(name: string): Promise<TestUser> {
    const email = `t5-${name.toLowerCase().replace(/\s+/g, "-")}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `T5Pass!-${crypto.randomBytes(6).toString("hex")}`;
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
    return { userId, email, cookie: toCookieHeader(jar), csrfToken };
  }

  async function enableLocalAssistantForUser(user: TestUser): Promise<void> {
    const putRes = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: {
        origin,
        cookie: user.cookie,
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `t5-ai-settings-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        providerMode: "local_operator",
        localModelName: "local-assistant-v1",
        consents: {
          receiptOcr: false,
          categorySuggestions: false,
          bankPdfPreview: false,
          assistant: true,
        },
      },
    });
    expect(putRes.statusCode).toBe(200);
  }

  function postAssistantQuery(
    user: TestUser,
    payload: Record<string, unknown>,
  ) {
    return app.inject({
      method: "POST",
      url: "/api/v1/assistant/query",
      headers: {
        origin,
        cookie: user.cookie,
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": workspaceId,
        "content-type": "application/json",
      },
      payload,
    });
  }

  async function stageReceiptForUser(
    user: TestUser,
    fields: Record<string, string>,
  ): Promise<{ readonly stagedDocumentId: Id; readonly proposalId: Id }> {
    const mp = buildMultipartPayload({
      fields: {
        skipOcr: "true",
        ...fields,
      },
      file: {
        filename: "receipt.webp",
        contentType: "image/webp",
        data: sampleWebp,
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/treso/receipt-stage",
      headers: {
        origin,
        cookie: user.cookie,
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": workspaceId,
        "content-type": `multipart/form-data; boundary=${mp.boundary}`,
      },
      payload: mp.payload,
    });
    expect(res.statusCode, `receipt-stage failed: ${res.body}`).toBe(201);
    const body = res.json() as {
      stagedDocumentId: Id;
      proposal: { id: Id };
    };
    return {
      stagedDocumentId: body.stagedDocumentId,
      proposalId: body.proposal.id,
    };
  }

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-task5-"));
    storage = createDiskStorageBackend(path.join(tempDir, "docs"));
    bufferDir = path.join(tempDir, "buf");
    await fs.mkdir(bufferDir, { recursive: true });
    sampleWebp = await createSampleWebp();

    localServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        outboundCalls += 1;
        const callIndex = outboundCalls;
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >;
        } catch {
          parsed = {};
        }
        capturedBodies.push(parsed);
        void localResponder(parsed, callIndex).then(
          (reply) => {
            res.statusCode = reply.status ?? 200;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(reply.body));
          },
          (err) => {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: String(err) }));
          },
        );
      });
    });
    localPort = await listenServer(localServer, "127.0.0.1");
    localOrigin = `http://127.0.0.1:${localPort}`;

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

    app = await buildServer({
      logger: false,
      staticDir: false,
      rateLimit: false,
      pool: appPool,
      scopePool: appPool,
      verifyMigrations: false,
      keyring,
      documentStorage: storage,
      documentBufferDir: bufferDir,
      localAiOrigin: localOrigin,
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

    ownerA = await signUpSession("Owner A");
    memberB = await signUpSession("Member B");
    viewerC = await signUpSession("Viewer C");

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Task 5 Full Household",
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

    await withScope(
      ctxA,
      async (tx) => {
        await setEnabledModules(tx, [...FULL_HOUSEHOLD_MODULES]);
      },
      { pool: appPool },
    );

    await enableLocalAssistantForUser(ownerA);
    await enableLocalAssistantForUser(memberB);

    // Seed pre-existing opted-in ai_settings for Viewer C (simulating role downgrade member -> viewer)
    const viewerScopeRes = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.scopes
       WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid
       LIMIT 1`,
      [workspaceId, viewerC.userId],
    );
    await adminPool.query(
      `INSERT INTO public.ai_settings (
         workspace_id, scope_id, owner_user_id, visibility, provider_mode,
         local_model_name, consent_assistant, consent_updated_at
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'local_operator', 'local-assistant-v1', true, now())
       ON CONFLICT (workspace_id, scope_id, owner_user_id)
       DO UPDATE SET provider_mode = 'local_operator',
                     local_model_name = 'local-assistant-v1',
                     consent_assistant = true`,
      [workspaceId, viewerScopeRes.rows[0]!.id, viewerC.userId],
    );

    // Seed Owner A shared + private data across all 10 context tool domains
    await withScope(
      ctxA,
      async (tx) => {
        const scopesRes = await tx.client.query<{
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
        sharedScope = {
          workspace_id: workspaceId,
          scope_id: sRow.id,
          owner_user_id: sRow.owner_user_id,
          visibility: "shared",
        };

        const shAcc = await createAccount(tx, ctxA, {
          name: "Shared mBank Checking",
          kind: "checking",
          currency: "PLN",
          openingBalanceMinor: "1000000",
          openingBalanceOn: "2026-01-01",
          visibility: "shared",
        });
        sharedAccountId = shAcc.id;

        const ownPriv = await createAccount(tx, ctxA, {
          name: "Owner A Private Savings",
          kind: "savings",
          currency: "PLN",
          openingBalanceMinor: "250000",
          openingBalanceOn: "2026-01-01",
          visibility: "private",
        });
        ownerPrivateAccountId = ownPriv.id;

        const cat = await createCategoryApi(tx, ctxA, {
          name: "Zakupy domowe",
          kind: "expense",
          visibility: "shared",
        });
        sharedCategoryId = cat.id;

        const tag = await createTagApi(tx, ctxA, {
          name: "priorytet",
          visibility: "shared",
        });
        sharedTagId = tag.id;

        // Seed 34 posted transactions in Owner A visible scope (to verify search_transactions <= 30 cap!)
        for (let i = 1; i <= 34; i += 1) {
          const day = String(((i - 1) % 24) + 1).padStart(2, "0");
          const created = await createTransaction(tx, ctxA, {
            accountId: sharedAccountId,
            bookedOn: `2026-12-${day}`,
            amountMinor: String(-1000 * i),
            payee: i === 1 ? "Biedronka Warszawa" : `Sklep Batch #${i}`,
            title: i === 1 ? "Zakupy grudniowe" : `Paragon #${i}`,
            ...(i <= 5 ? { categoryId: sharedCategoryId } : {}),
          });
          if (i === 1) {
            sharedTxIdForUpdate = created.id;
          }
        }
        // Seed 1 Owner A private transaction
        await createTransaction(tx, ctxA, {
          accountId: ownerPrivateAccountId,
          bookedOn: "2026-12-20",
          amountMinor: "-4200",
          payee: "Owner A Private Coffee",
          title: "Kawa prywatna",
        });

        // Seed shared goal
        await createGoal(tx, ctxA, {
          name: "Wakacje 2027",
          targetMinor: "1200000",
          currency: "PLN",
          targetOn: "2027-07-01",
          visibility: "shared",
        });

        // Seed shared subscription
        const sharedCardId = await saveMethod(tx, {
          accountId: sharedAccountId,
          label: "Wspólna Visa",
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "4242",
          expiryMonth: "2028-09",
        });
        await createSubscription(tx, {
          paymentMethodId: sharedCardId,
          payee: "Netflix Family",
          label: "Netflix 4K",
          amountMinor: 6000n,
          currency: "PLN",
          cadence: "monthly",
          nextDueOn: "2026-12-28",
        });

        // Seed shared contract (including policyNumber to confirm it's omitted!)
        await createContract(tx, ctxA, {
          name: "Internet Światłowód",
          provider: "Orange",
          policyNumber: SECRET_POLICY_NUMBER,
          kind: "telecom",
          startsOn: "2026-01-01",
          endsOn: "2027-01-01",
          autoRenew: true,
          renewalMinor: "9900",
          renewalCurrency: "PLN",
          noticeCount: 1,
          noticeUnit: "months",
          visibility: "shared",
        });

        // Seed shared project
        await createProject(tx, ctxA, {
          name: "Remont łazienki",
          currency: "PLN",
          budgetMinor: "2500000",
          startsOn: "2026-11-01",
          endsOn: "2027-03-01",
          visibility: "shared",
        });

        // Seed shared personal loan + local party
        const partyA = await createLocalParty(tx, ctxA, {
          alias: "Marek K.",
          visibility: "shared",
        });
        await createPersonalLoans(tx, ctxA, {
          kind: "lent",
          visibility: "shared",
          partyId: partyA.id,
          principalMinor: "50000",
          currency: "PLN",
          occurredOn: "2026-12-10",
          dueOn: "2027-01-15",
          note: "Wspólny wyjazd",
        });

        // Seed shared manual valuation quote
        await upsertScopedManualQuotes(
          tx,
          sharedScope,
          [
            {
              day: "2026-12-20",
              instrument: "crypto:bitcoin",
              mic: "CRYPTO",
              currency: "PLN",
              basis: "raw",
              quotedAt: "2026-12-20T17:00:00.000Z",
              value: { n: 380000n, d: 1n },
            },
          ],
          {
            source: MANUAL_ENTRY_QUOTE_SOURCE,
            byokKeyFingerprint: MANUAL_ENTRY_KEY_FINGERPRINT,
            nowIso: "2026-12-20T17:00:00.000Z",
          },
        );
      },
      { pool: appPool },
    );

    // Inject a legacy bank-imported PAN directly into one shared transaction title + a property + crypto_addresses row (via adminPool)
    await adminPool.query(
      `UPDATE public.transactions
       SET title = $1::text
       WHERE id = $2::uuid`,
      [`Zakupy kartą ${SECRET_RAW_PAN} w sklepie`, sharedTxIdForUpdate],
    );
    await adminPool.query(
      `INSERT INTO public.crypto_addresses (
         workspace_id, scope_id, owner_user_id, visibility,
         chain, address, canonical_address, coingecko_id, native_symbol, label, disclosure_acknowledged_at
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'ethereum', $4::text, $4::text, 'ethereum', 'ETH', 'Shared Cold Wallet', now())`,
      [workspaceId, sharedScope.scope_id, sharedScope.owner_user_id, SECRET_WALLET_ADDRESS],
    );
    const sharedPropRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.properties (
         workspace_id, scope_id, owner_user_id, visibility,
         asset_kind, name, currency, acquired_on, acquisition_cost_minor
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'real_estate', 'Mieszkanie Mokotów', 'PLN', '2024-01-01', 80000000)
       RETURNING id`,
      [workspaceId, sharedScope.scope_id, sharedScope.owner_user_id],
    );
    await adminPool.query(
      `INSERT INTO public.appraisals (
         workspace_id, scope_id, owner_user_id, visibility,
         property_id, valued_on, value_minor, currency, method
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, '2026-12-15', 85000000, 'PLN', 'manual')`,
      [
        workspaceId,
        sharedScope.scope_id,
        sharedScope.owner_user_id,
        sharedPropRes.rows[0]!.id,
      ],
    );

    // Seed Member B PRIVATE records across ALL domains (MUST NEVER leak to Owner A!)
    await withScope(
      ctxB,
      async (tx) => {
        const bScopes = await tx.client.query<{
          id: string;
          owner_user_id: string;
          visibility: "private" | "shared";
        }>(
          `SELECT id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid
           LIMIT 1`,
          [workspaceId, memberB.userId],
        );
        memberBPrivateScope = {
          workspace_id: workspaceId,
          scope_id: bScopes.rows[0]!.id,
          owner_user_id: bScopes.rows[0]!.owner_user_id,
          visibility: "private",
        };

        const bAcc = await createAccount(tx, ctxB, {
          name: SECRET_B_ACCOUNT,
          kind: "checking",
          currency: "PLN",
          openingBalanceMinor: "999000",
          openingBalanceOn: "2026-01-01",
          visibility: "private",
        });
        memberBPrivateAccountId = bAcc.id;

        const bCat = await createCategoryApi(tx, ctxB, {
          name: SECRET_B_CATEGORY,
          kind: "expense",
          visibility: "private",
        });
        await createTagApi(tx, ctxB, {
          name: SECRET_B_TAG,
          visibility: "private",
        });
        await createTransaction(tx, ctxB, {
          accountId: memberBPrivateAccountId,
          bookedOn: "2026-12-12",
          amountMinor: "-9999",
          payee: SECRET_B_PAYEE,
          title: "Secret Member B tx",
          categoryId: bCat.id,
        });
        await createGoal(tx, ctxB, {
          name: SECRET_B_GOAL,
          targetMinor: "500000",
          currency: "PLN",
          visibility: "private",
        });
        const bCard = await saveMethod(tx, {
          accountId: memberBPrivateAccountId,
          label: "Private Card B",
          kind: "virtual",
          ownerId: memberB.userId,
          last4: "9876",
          expiryMonth: "2029-01",
        });
        await createSubscription(tx, {
          paymentMethodId: bCard,
          payee: SECRET_B_SUB,
          label: SECRET_B_SUB,
          amountMinor: 4900n,
          currency: "PLN",
          cadence: "monthly",
          nextDueOn: "2026-12-27",
        });
        await createContract(tx, ctxB, {
          name: SECRET_B_CONTRACT,
          provider: "PrivateProvider",
          kind: "other",
          startsOn: "2026-01-01",
          endsOn: "2027-06-01",
          autoRenew: false,
          visibility: "private",
        });
        await createProject(tx, ctxB, {
          name: SECRET_B_PROJECT,
          currency: "PLN",
          budgetMinor: "300000",
          visibility: "private",
        });
        const bParty = await createLocalParty(tx, ctxB, {
          alias: SECRET_B_LOAN_PARTY,
          visibility: "private",
        });
        await createPersonalLoans(tx, ctxB, {
          kind: "lent",
          visibility: "private",
          partyId: bParty.id,
          principalMinor: "12345",
          currency: "PLN",
          occurredOn: "2026-12-09",
        });
        await upsertScopedManualQuotes(
          tx,
          memberBPrivateScope,
          [
            {
              day: "2026-12-20",
              instrument: SECRET_B_VALUATION_QUOTE,
              mic: "CRYPTO",
              currency: "PLN",
              basis: "raw",
              quotedAt: "2026-12-20T17:00:00.000Z",
              value: { n: 777n, d: 1n },
            },
          ],
          {
            source: MANUAL_ENTRY_QUOTE_SOURCE,
            byokKeyFingerprint: MANUAL_ENTRY_KEY_FINGERPRINT,
            nowIso: "2026-12-20T17:00:00.000Z",
          },
        );
      },
      { pool: appPool },
    );

    const bPropRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.properties (
         workspace_id, scope_id, owner_user_id, visibility,
         asset_kind, name, currency, acquired_on, acquisition_cost_minor
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'vehicle', $4::text, 'PLN', '2025-01-01', 10000000)
       RETURNING id`,
      [
        workspaceId,
        memberBPrivateScope.scope_id,
        memberBPrivateScope.owner_user_id,
        SECRET_B_VALUATION_ASSET,
      ],
    );
    await adminPool.query(
      `INSERT INTO public.appraisals (
         workspace_id, scope_id, owner_user_id, visibility,
         property_id, valued_on, value_minor, currency, method
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, '2026-12-15', 9500000, 'PLN', 'manual')`,
      [
        workspaceId,
        memberBPrivateScope.scope_id,
        memberBPrivateScope.owner_user_id,
        bPropRes.rows[0]!.id,
      ],
    );
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await closeServer(localServer);
    await Promise.all([
      appPool?.end(),
      authPool?.end(),
      bootstrapPool?.end(),
      auditPool?.end(),
      adminPool?.end(),
    ]);
    await db?.cleanup();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    outboundCalls = 0;
    capturedBodies = [];
    localResponder = async () => ({
      status: 200,
      body: makeResponsesMessage("Default Task 5 assistant reply."),
    });
  });

  it("executes all 10 context read tools with strict RLS isolation, view pinning, secret/IBAN omission, search_transactions <= 30 cap, and module gates", async () => {
    const memberBSentinels = [
      SECRET_B_ACCOUNT,
      SECRET_B_CATEGORY,
      SECRET_B_TAG,
      SECRET_B_PAYEE,
      SECRET_B_GOAL,
      SECRET_B_VALUATION_ASSET,
      SECRET_B_VALUATION_QUOTE,
      SECRET_B_SUB,
      SECRET_B_CONTRACT,
      SECRET_B_PROJECT,
      SECRET_B_LOAN_PARTY,
      SECRET_POLICY_NUMBER,
      SECRET_WALLET_ADDRESS,
      SECRET_RAW_PAN,
    ];

    const outputs: Record<string, unknown> = {};
    for (const toolName of ASSISTANT_CONTEXT_READ_TOOL_NAMES) {
      const args =
        toolName === "search_transactions"
          ? { limit: 30 }
          : toolName === "list_categories"
            ? { includeTags: true }
            : {};
      outputs[toolName] = await executeContextReadTool(
        appPool,
        ctxA,
        toolName,
        args,
        { pinnedView: "all" },
      );
    }

    const serializedAll = JSON.stringify(outputs);
    for (const secret of memberBSentinels) {
      expect(serializedAll, `Leaked forbidden secret/sentinel: ${secret}`).not.toContain(
        secret,
      );
    }

    // Verify no sensitive column keys leaked anywhere
    expect(serializedAll).not.toMatch(/"(iban|ibanMasked|accountNumber|account_number|policyNumber|policy_number|byokKeyFingerprint|publicAddress|public_address|storageKey|storage_key|wrappedFileKey)"/i);

    // 1. list_accounts: Owner A sees Shared + Own Private, and pinnedView='mine' cannot widen via rawArgs.view='all'
    const accountsAll = outputs.list_accounts as {
      accounts: Array<{ id: string; name: string; visibility: string }>;
    };
    expect(accountsAll.accounts.map((a) => a.id)).toContain(sharedAccountId);
    expect(accountsAll.accounts.map((a) => a.id)).toContain(ownerPrivateAccountId);

    const accountsPinnedMine = (await executeContextReadTool(
      appPool,
      ctxA,
      "list_accounts",
      { view: "all" }, // attempted escalation MUST be ignored!
      { pinnedView: "mine" },
    )) as { view: string; accounts: Array<{ id: string; visibility: string }> };
    expect(accountsPinnedMine.view).toBe("mine");
    expect(accountsPinnedMine.accounts.every((a) => a.visibility === "private")).toBe(
      true,
    );
    expect(accountsPinnedMine.accounts.map((a) => a.id)).not.toContain(
      sharedAccountId,
    );

    const accountsPinnedOurs = (await executeContextReadTool(
      appPool,
      ctxA,
      "list_accounts",
      { view: "all" },
      { pinnedView: "ours" },
    )) as { view: string; accounts: Array<{ id: string; visibility: string }> };
    expect(accountsPinnedOurs.view).toBe("ours");
    expect(accountsPinnedOurs.accounts.every((a) => a.visibility === "shared")).toBe(
      true,
    );

    // 2. list_categories returns both shared category & tag
    const catsOut = outputs.list_categories as {
      categories: Array<{ id: string }>;
      tags: Array<{ id: string }>;
    };
    expect(catsOut.categories.map((c) => c.id)).toContain(sharedCategoryId);
    expect(catsOut.tags.map((t) => t.id)).toContain(sharedTagId);

    // 3. search_transactions strictly capped at <= 30 rows, masks PAN, filters accurately
    const txOut = outputs.search_transactions as {
      transactions: Array<{ id: string; payee: string; title: string }>;
    };
    expect(txOut.transactions.length).toBe(30);

    // limit > 30 rejected by strict schema
    await expect(
      executeContextReadTool(
        appPool,
        ctxA,
        "search_transactions",
        { limit: 31 },
        { pinnedView: "all" },
      ),
    ).rejects.toMatchObject({ code: "AI_TOOL_ARGS_INVALID" });

    // Query search finds Biedronka transaction & masks embedded PAN
    const txQuery = (await executeContextReadTool(
      appPool,
      ctxA,
      "search_transactions",
      {
        query: "Biedronka",
        accountId: sharedAccountId,
        categoryId: sharedCategoryId,
        from: "2026-12-01",
        to: "2026-12-31",
        minMinor: "500",
        maxMinor: "5000",
        limit: 10,
      },
      { pinnedView: "all" },
    )) as { transactions: Array<{ id: string; title: string }> };
    expect(txQuery.transactions.map((t) => t.id)).toContain(sharedTxIdForUpdate);
    expect(txQuery.transactions[0]!.title).not.toContain(SECRET_RAW_PAN);

    const txUncat = (await executeContextReadTool(
      appPool,
      ctxA,
      "search_transactions",
      { uncategorizedOnly: true, limit: 10 },
      { pinnedView: "all" },
    )) as { transactions: Array<{ categoryId: string | null }> };
    expect(txUncat.transactions.length).toBeGreaterThan(0);
    expect(txUncat.transactions.every((t) => t.categoryId === null)).toBe(true);

    // list_valuations assetType filtering
    const valCryptoOnly = (await executeContextReadTool(
      appPool,
      ctxA,
      "list_valuations",
      { assetType: "crypto", limit: 10 },
      { pinnedView: "all" },
    )) as {
      scopedQuotes: Array<{ assetType: string }>;
      assetAppraisals: unknown[];
    };
    expect(valCryptoOnly.scopedQuotes.length).toBeGreaterThan(0);
    expect(valCryptoOnly.scopedQuotes.every((q) => q.assetType === "crypto")).toBe(
      true,
    );
    expect(valCryptoOnly.assetAppraisals).toEqual([]);

    // 4-10. Domain records present for Owner A
    expect(
      (outputs.list_goals as { goals: Array<{ name: string }> }).goals.some(
        (g) => g.name === "Wakacje 2027",
      ),
    ).toBe(true);
    const valOut = outputs.list_valuations as {
      scopedQuotes: Array<{ instrument: string }>;
      assetAppraisals: Array<{ name: string }>;
    };
    expect(valOut.scopedQuotes.some((q) => q.instrument === "crypto:bitcoin")).toBe(
      true,
    );
    expect(
      valOut.assetAppraisals.some((a) => a.name === "Mieszkanie Mokotów"),
    ).toBe(true);
    expect(
      (
        outputs.list_subscriptions as {
          subscriptions: Array<{ payee: string }>;
        }
      ).subscriptions.some((s) => s.payee === "Netflix Family"),
    ).toBe(true);
    expect(
      (
        outputs.list_contracts as { contracts: Array<{ name: string }> }
      ).contracts.some((c) => c.name === "Internet Światłowód"),
    ).toBe(true);
    expect(
      (
        outputs.list_projects as { projects: Array<{ name: string }> }
      ).projects.some((p) => p.name === "Remont łazienki"),
    ).toBe(true);
    expect(
      (
        outputs.list_personal_loans as {
          loans: Array<{ partyAlias: string }>;
        }
      ).loans.some((l) => l.partyAlias === "Marek K."),
    ).toBe(true);
    expect(
      (outputs.list_workspace_modules as { enabledModules: string[] })
        .enabledModules,
    ).toContain("ai_assistant");

    // Epoch mismatch rejected
    await expect(
      executeContextReadTool(
        appPool,
        ctxA,
        "list_accounts",
        {},
        { pinnedView: "all", expectedEpoch: 999999n },
      ),
    ).rejects.toMatchObject({ code: "MEMBERSHIP_EPOCH_CHANGED" });

    // Module gates: disable all 6 optional domain modules and assert clean MODULE_DISABLED error
    await withScope(
      ctxA,
      async (tx) => {
        await setEnabledModules(tx, ["ai_assistant"]);
      },
      { pool: appPool },
    );
    try {
      for (const gatedTool of [
        "list_goals",
        "list_valuations",
        "list_subscriptions",
        "list_contracts",
        "list_projects",
        "list_personal_loans",
      ] as const) {
        await expect(
          executeContextReadTool(
            appPool,
            ctxA,
            gatedTool,
            {},
            { pinnedView: "all" },
          ),
        ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });
      }
      // Core context tools still work with only ai_assistant enabled
      const coreAccs = (await executeContextReadTool(
        appPool,
        ctxA,
        "list_accounts",
        {},
        { pinnedView: "all" },
      )) as { accounts: unknown[] };
      expect(coreAccs.accounts.length).toBeGreaterThanOrEqual(2);
    } finally {
      await withScope(
        ctxA,
        async (tx) => {
          await setEnabledModules(tx, [...FULL_HOUSEHOLD_MODULES]);
        },
        { pool: appPool },
      );
    }
  });

  it("keeps external /api/v1/mcp strictly on the 21 READONLY_AI_TOOL_NAMES with zero context or discovery tools exposed", async () => {
    expect(READONLY_AI_TOOL_NAMES).toHaveLength(21);

    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
      },
      payload: {
        name: "Task5-MCP-PAT",
        scopes: ["read:finance"],
        expiresInDays: 7,
      },
    });
    expect(patRes.statusCode).toBe(201);
    const patToken = (patRes.json() as { token: string }).token;

    const listRes = await app.inject({
      method: "POST",
      url: "/api/v1/mcp",
      headers: {
        authorization: `Bearer ${patToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(listRes.statusCode).toBe(200);
    const exposedNames = (
      listRes.json() as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((t) => t.name);

    const readonlySet = new Set<string>(READONLY_AI_TOOL_NAMES);
    expect(exposedNames.length).toBeLessThanOrEqual(21);
    for (const name of exposedNames) {
      expect(readonlySet.has(name)).toBe(true);
    }
    for (const ctxTool of ASSISTANT_CONTEXT_READ_TOOL_NAMES) {
      expect(exposedNames).not.toContain(ctxTool);
    }
    expect(exposedNames).not.toContain(DISCOVER_TRESO_TOOLS_NAME);
    for (const propKind of WAVE1_TRESO_PROPOSAL_KINDS) {
      expect(exposedNames).not.toContain(propKind);
    }

    // Calling search_transactions directly via external MCP MUST be rejected
    const callRes = await app.inject({
      method: "POST",
      url: "/api/v1/mcp",
      headers: {
        authorization: `Bearer ${patToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      payload: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "search_transactions", arguments: {} },
      },
    });
    const callJson = callRes.json() as {
      error?: unknown;
      result?: { isError?: boolean };
    };
    expect(Boolean(callJson.error || callJson.result?.isError)).toBe(true);
  });

  it("enforces tiered discover_treso_tools in Full mode (<= 14 tools in Round 0, dynamic mount on Round 1, 0 propose_* for viewers, framed context reads & Wave 1 proposals)", async () => {
    // 1. Writer in Full-mode workspace (>18 eligible tools):
    // Round 0 -> discover_treso_tools({ query: "obligacje" }) + list_accounts
    // Round 1 -> simulate_treasury_bonds + propose_transaction_update
    // Round 2 -> final answer
    let round = 0;
    localResponder = async () => {
      round += 1;
      if (round === 1) {
        return {
          status: 200,
          body: makeResponsesToolCalls([
            {
              call_id: "call_disc_bonds",
              name: DISCOVER_TRESO_TOOLS_NAME,
              arguments: { query: "obligacje" },
            },
            {
              call_id: "call_ctx_accounts",
              name: "list_accounts",
              arguments: {},
            },
          ]),
        };
      }
      if (round === 2) {
        return {
          status: 200,
          body: makeResponsesToolCalls([
            {
              call_id: "call_bonds_sim",
              name: "simulate_treasury_bonds",
              arguments: {},
            },
            {
              call_id: "call_tx_upd",
              name: "propose_transaction_update",
              arguments: {
                title: "Dodaj tag do Biedronki",
                rationale: "Użytkownik poprosił o otagowanie zakupu",
                transactionId: sharedTxIdForUpdate,
                tagIds: [sharedTagId],
              },
            },
            {
              // LLM MUST NOT be able to invoke propose_receipt_commit directly
              call_id: "call_forbidden_receipt_commit",
              name: "propose_receipt_commit",
              arguments: {
                title: "Forged receipt",
                rationale: "Should be blocked",
                stagedDocumentId: crypto.randomUUID(),
                commitMode: "archive_only",
              },
            },
          ]),
        };
      }
      return {
        status: 200,
        body: makeResponsesMessage("Sprawdziłem obligacje i przygotowałem zmianę."),
      };
    };

    const writerRes = await postAssistantQuery(ownerA, {
      prompt: "Sprawdź moje obligacje i dodaj tag do ostatniej Biedronki",
      view: "all",
    });
    expect(writerRes.statusCode, `writerRes failed: ${writerRes.body}`).toBe(200);
    const writerBody = writerRes.json() as {
      answer: string;
      toolCallsUsed: string[];
      proposalsCreated: Array<{
        id: string;
        proposalKind: string;
        sourceMode?: string;
      }>;
    };

    // Round 0 sent <= 14 tools including discover_treso_tools, excluding propose_receipt_commit and simulate_treasury_bonds
    expect(capturedBodies.length).toBe(3);
    const round0Tools = (
      capturedBodies[0]!.tools as Array<{ name: string }>
    ).map((t) => t.name);
    expect(round0Tools.length).toBeLessThanOrEqual(14);
    expect(round0Tools).toContain(DISCOVER_TRESO_TOOLS_NAME);
    expect(round0Tools).toContain("list_accounts");
    expect(round0Tools).toContain("propose_transaction");
    expect(round0Tools).not.toContain("propose_receipt_commit");
    expect(round0Tools).not.toContain("simulate_treasury_bonds");

    // Round 1 dynamically mounted simulate_treasury_bonds AND framed list_accounts output
    const round1Tools = (
      capturedBodies[1]!.tools as Array<{ name: string }>
    ).map((t) => t.name);
    expect(round1Tools).toContain("simulate_treasury_bonds");
    const round1Input = JSON.stringify(capturedBodies[1]!.input ?? []);
    expect(round1Input).toContain(
      "BEGIN_UNTRUSTED_FINANCIAL_DATA (tool=list_accounts)",
    );
    expect(round1Input).not.toContain(SECRET_B_ACCOUNT);

    // Round 2 input shows propose_receipt_commit was blocked with AI_TOOL_FORBIDDEN
    const round2Input = JSON.stringify(capturedBodies[2]!.input ?? []);
    expect(round2Input).toContain("AI_TOOL_FORBIDDEN");

    // Wave 1 propose_transaction_update persisted via Action Registry with sourceMode='assistant_llm'
    expect(writerBody.toolCallsUsed).toContain(DISCOVER_TRESO_TOOLS_NAME);
    expect(writerBody.toolCallsUsed).toContain("list_accounts");
    expect(writerBody.toolCallsUsed).toContain("simulate_treasury_bonds");
    expect(writerBody.toolCallsUsed).toContain("propose_transaction_update");
    expect(writerBody.proposalsCreated).toHaveLength(1);
    expect(writerBody.proposalsCreated[0]!.proposalKind).toBe(
      "propose_transaction_update",
    );
    expect(writerBody.proposalsCreated[0]!.sourceMode).toBe("assistant_llm");

    // 2. Viewer C calling discover_treso_tools({ query: "dodaj wydatek" }) receives 0 propose_* tools!
    capturedBodies = [];
    let viewerRound = 0;
    localResponder = async () => {
      viewerRound += 1;
      if (viewerRound === 1) {
        return {
          status: 200,
          body: makeResponsesToolCalls([
            {
              call_id: "call_v_disc",
              name: DISCOVER_TRESO_TOOLS_NAME,
              arguments: { query: "dodaj wydatek" },
            },
            {
              call_id: "call_v_forbid",
              name: "propose_transaction",
              arguments: {
                title: "Unauthorized expense",
                rationale: "Viewer attempt",
                kind: "expense",
                accountId: sharedAccountId,
                amountMinor: "5000",
                currency: "PLN",
                bookedOn: "2026-12-20",
              },
            },
          ]),
        };
      }
      return {
        status: 200,
        body: makeResponsesMessage("Tryb tylko do odczytu."),
      };
    };

    const viewerRes = await postAssistantQuery(viewerC, {
      prompt: "Dodaj wydatek 50 zł",
      view: "all",
    });
    expect(viewerRes.statusCode).toBe(200);
    const viewerBody = viewerRes.json() as { proposalsCreated: unknown[] };
    expect(viewerBody.proposalsCreated).toEqual([]);

    const viewerRound0Tools = (
      capturedBodies[0]!.tools as Array<{ name: string }>
    ).map((t) => t.name);
    expect(viewerRound0Tools.length).toBeLessThanOrEqual(14);
    expect(viewerRound0Tools).toContain(DISCOVER_TRESO_TOOLS_NAME);
    expect(viewerRound0Tools.filter((n) => n.startsWith("propose_"))).toEqual(
      [],
    );

    const viewerRound1Tools = (
      capturedBodies[1]!.tools as Array<{ name: string }>
    ).map((t) => t.name);
    expect(viewerRound1Tools.filter((n) => n.startsWith("propose_"))).toEqual(
      [],
    );
    const viewerRound1Input = JSON.stringify(capturedBodies[1]!.input ?? []);
    expect(viewerRound1Input).not.toContain("propose_transaction\\\"");
    expect(viewerRound1Input).toContain("AI_TOOL_FORBIDDEN");

    // 3. Skill-pinned mode loads strictly that skill's allowedTools (NO discover_treso_tools!)
    capturedBodies = [];
    localResponder = async () => ({
      status: 200,
      body: makeResponsesMessage("Podsumowanie miesięczne."),
    });
    const skillRes = await postAssistantQuery(ownerA, {
      prompt: "Podsumuj miesiąc",
      skillId: "monthly-review",
      view: "all",
    });
    expect(skillRes.statusCode).toBe(200);
    const skillTools = (
      capturedBodies[0]!.tools as Array<{ name: string }>
    ).map((t) => t.name);
    expect(skillTools).not.toContain(DISCOVER_TRESO_TOOLS_NAME);
    expect(skillTools).toContain("get_spending_breakdown");

    // 4. Backward compatibility: direct call to non-core eligible tool in Round 0 succeeds
    capturedBodies = [];
    let compatRound = 0;
    localResponder = async () => {
      compatRound += 1;
      if (compatRound === 1) {
        return {
          status: 200,
          body: makeResponsesToolCalls([
            {
              call_id: "call_direct_noncore",
              name: "search_receipts",
              arguments: { query: "test" },
            },
          ]),
        };
      }
      return {
        status: 200,
        body: makeResponsesMessage("Direct non-core tool succeeded."),
      };
    };
    const compatRes = await postAssistantQuery(ownerA, {
      prompt: "Znajdź paragony",
      view: "all",
    });
    expect(compatRes.statusCode).toBe(200);
    expect(
      (compatRes.json() as { toolCallsUsed: string[] }).toolCallsUsed,
    ).toContain("search_receipts");

    // 5. Discovery grants strictly +1 round (hard-capped at 5 total rounds)
    capturedBodies = [];
    let discBudgetCalls = 0;
    localResponder = async () => {
      discBudgetCalls += 1;
      if (discBudgetCalls === 1) {
        return {
          status: 200,
          body: makeResponsesToolCalls([
            {
              call_id: "disc_cap_0",
              name: DISCOVER_TRESO_TOOLS_NAME,
              arguments: { query: "obligacje" },
            },
          ]),
        };
      }
      if (discBudgetCalls <= 4) {
        return {
          status: 200,
          body: makeResponsesToolCalls([
            {
              call_id: `disc_cap_${discBudgetCalls}`,
              name: "list_workspace_modules",
              arguments: {},
            },
          ]),
        };
      }
      return {
        status: 200,
        body: makeResponsesMessage("Round 5 final answer after discovery."),
      };
    };
    const discBudgetRes = await postAssistantQuery(ownerA, {
      prompt: "Sprawdź obligacje w wielu krokach",
      view: "all",
    });
    expect(discBudgetRes.statusCode).toBe(200);
    expect(capturedBodies).toHaveLength(5);
    expect((discBudgetRes.json() as { answer: string }).answer).toBe(
      "Round 5 final answer after discovery.",
    );
  });

  it("verifies stagedDocumentId from DB (frames receipt context, allows up to 5 companion proposals, and fails closed with 404 BEFORE any outbound LLM call on cross-scope/missing/deleted/viewer)", async () => {
    const ownerStaged = await stageReceiptForUser(ownerA, {
      visibility: "shared",
      vendorName: "Castorama Polska",
      totalMinor: "45990",
      currency: "PLN",
      capturedOn: "2026-12-21",
      docType: "invoice",
    });

    const memberBPrivateStaged = await stageReceiptForUser(memberB, {
      visibility: "private",
      vendorName: "B_PRIVATE_CLINIC_RECEIPT",
      totalMinor: "32000",
      currency: "PLN",
      capturedOn: "2026-12-21",
      docType: "receipt",
    });

    // Inject a card PAN directly in DB notes to prove masking on staged receipt summary
    await adminPool.query(
      `UPDATE public.documents SET notes = $1::text WHERE id = $2::uuid`,
      [`Faktura opłacona kartą ${SECRET_RAW_PAN}`, ownerStaged.stagedDocumentId],
    );

    // 1. Negative fail-closed cases (ALL MUST return 404 NOT_FOUND with ZERO outbound LLM calls!)
    // 1a. Member B's private stagedDocumentId passed by Owner A
    const crossScopeRes = await postAssistantQuery(ownerA, {
      prompt: "Rozlicz ten paragon",
      view: "all",
      stagedDocumentId: memberBPrivateStaged.stagedDocumentId,
    });
    expect(crossScopeRes.statusCode).toBe(404);
    expect((crossScopeRes.json() as { code?: string }).code).toBe("NOT_FOUND");
    expect(outboundCalls).toBe(0);

    // 1b. Nonexistent UUID
    const missingRes = await postAssistantQuery(ownerA, {
      prompt: "Rozlicz ten paragon",
      view: "all",
      stagedDocumentId: crypto.randomUUID(),
    });
    expect(missingRes.statusCode).toBe(404);
    expect((missingRes.json() as { code?: string }).code).toBe("NOT_FOUND");
    expect(outboundCalls).toBe(0);

    // 1c. Shared stagedDocumentId requested under view='mine'
    const wrongViewRes = await postAssistantQuery(ownerA, {
      prompt: "Rozlicz ten paragon",
      view: "mine",
      stagedDocumentId: ownerStaged.stagedDocumentId,
    });
    expect(wrongViewRes.statusCode).toBe(404);
    expect((wrongViewRes.json() as { code?: string }).code).toBe("NOT_FOUND");
    expect(outboundCalls).toBe(0);

    // 1d. Viewer C trying to reference a staging_state='staged' shared document
    const viewerStagedRes = await postAssistantQuery(viewerC, {
      prompt: "Pokaż ten paragon",
      view: "all",
      stagedDocumentId: ownerStaged.stagedDocumentId,
    });
    expect(viewerStagedRes.statusCode).toBe(404);
    expect((viewerStagedRes.json() as { code?: string }).code).toBe(
      "NOT_FOUND",
    );
    expect(outboundCalls).toBe(0);

    // 2. Positive combined photo+prompt: Owner A references own visible stagedDocumentId
    //    LLM sees framed verified DB summary AND can emit up to 5 companion proposals (6th capped!)
    let round = 0;
    localResponder = async () => {
      round += 1;
      if (round === 1) {
        return {
          status: 200,
          body: makeResponsesToolCalls([
            {
              call_id: "comp_1",
              name: "propose_transaction",
              arguments: {
                title: "Dodatkowy transport z Castorama",
                rationale: "Koszt dostawy materiałów",
                kind: "expense",
                accountId: sharedAccountId,
                amountMinor: "5000",
                currency: "PLN",
                bookedOn: "2026-12-21",
                payee: "Castorama Transport",
                categoryId: sharedCategoryId,
                scopeVisibility: "shared",
              },
            },
            {
              call_id: "comp_2",
              name: "propose_rule",
              arguments: {
                title: "Reguła Castorama -> Zakupy domowe",
                rationale: "Automatyczna kategoryzacja",
                pattern: "Castorama",
                matchField: "payee",
                categoryId: sharedCategoryId,
                scopeVisibility: "shared",
              },
            },
            {
              call_id: "comp_3",
              name: "propose_budget",
              arguments: {
                title: "Budżet remontowy",
                rationale: "Limit na grudzień",
                categoryId: sharedCategoryId,
                limitMinor: "200000",
                currency: "PLN",
                month: "2026-12",
                scopeVisibility: "shared",
              },
            },
            {
              call_id: "comp_4",
              name: "propose_goal",
              arguments: {
                title: "Fundusz na remont",
                rationale: "Odkładanie na materiały",
                name: "Fundusz Castorama",
                targetMinor: "500000",
                currency: "PLN",
                scopeVisibility: "shared",
              },
            },
            {
              call_id: "comp_5",
              name: "propose_refresh_free_quotes",
              arguments: {
                title: "Odśwież kursy NBP",
                rationale: "Aktualizacja wycen po zakupach",
              },
            },
            {
              call_id: "comp_6_over_cap",
              name: "propose_goal",
              arguments: {
                title: "Szósta propozycja ponad limit",
                rationale: "Powinna zostać odrzucona limitem 5",
                name: "Cel #6",
                targetMinor: "100000",
                currency: "PLN",
                scopeVisibility: "shared",
              },
            },
          ]),
        };
      }
      return {
        status: 200,
        body: makeResponsesMessage(
          "Przygotowałem 5 towarzyszących propozycji na podstawie załączonej faktury Castorama.",
        ),
      };
    };

    const okRes = await postAssistantQuery(ownerA, {
      prompt: "Do tej faktury z Castoramy dodaj budżet, regułę, cel i dostawę",
      view: "all",
      stagedDocumentId: ownerStaged.stagedDocumentId,
    });
    expect(okRes.statusCode, `okRes failed: ${okRes.body}`).toBe(200);
    expect(outboundCalls).toBe(2);

    const firstInputJson = JSON.stringify(capturedBodies[0]!.input ?? []);
    expect(firstInputJson).toContain(
      "BEGIN_UNTRUSTED_FINANCIAL_DATA (tool=staged_receipt_context)",
    );
    expect(firstInputJson).toContain("Castorama Polska");
    expect(firstInputJson).toContain("45990");
    expect(firstInputJson).toContain(ownerStaged.proposalId);
    expect(firstInputJson).not.toContain(SECRET_RAW_PAN);
    expect(firstInputJson).not.toContain("storage_key");
    expect(firstInputJson).not.toContain("wrapped_file_key");

    const secondInputJson = JSON.stringify(capturedBodies[1]!.input ?? []);
    expect(secondInputJson).toContain("AI_PROPOSAL_LIMIT_EXCEEDED");

    const okBody = okRes.json() as {
      proposalsCreated: Array<{ proposalKind: string }>;
    };
    expect(okBody.proposalsCreated).toHaveLength(5);
    expect(okBody.proposalsCreated.map((p) => p.proposalKind)).toEqual([
      "propose_transaction",
      "propose_rule",
      "propose_budget",
      "propose_goal",
      "propose_refresh_free_quotes",
    ]);

    // 3. Rejecting the staged proposal deletes the staged doc -> referencing it again fails closed 404 BEFORE any LLM call!
    outboundCalls = 0;
    const rejectRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${ownerStaged.proposalId}/reject`,
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `t5-reject-staged-${crypto.randomUUID()}`,
      },
      payload: {},
    });
    expect(rejectRes.statusCode).toBe(200);

    const afterDeleteRes = await postAssistantQuery(ownerA, {
      prompt: "Rozlicz usunięty paragon",
      view: "all",
      stagedDocumentId: ownerStaged.stagedDocumentId,
    });
    expect(afterDeleteRes.statusCode).toBe(404);
    expect((afterDeleteRes.json() as { code?: string }).code).toBe("NOT_FOUND");
    expect(outboundCalls).toBe(0);

    // 4. Expired un-swept staged receipt MUST fail closed with 404 BEFORE any outbound LLM call!
    const expiredStaged = await stageReceiptForUser(ownerA, {
      visibility: "shared",
      vendorName: "Expired Unswept Vendor",
      totalMinor: "19900",
      currency: "PLN",
      capturedOn: "2026-12-20",
      docType: "receipt",
    });
    // Replace the pending proposal with an identical expired row (created_at < expires_at < now())
    // while leaving the staged document un-swept in staging_state='staged'.
    await adminPool.query(
      `INSERT INTO public.ai_proposals (
         id, workspace_id, scope_id, owner_user_id, visibility,
         proposal_kind, source_mode, status, title, rationale, payload_json,
         staged_document_id, created_by_user_id, created_at, expires_at
       )
       SELECT
         gen_random_uuid(), workspace_id, scope_id, owner_user_id, visibility,
         proposal_kind, source_mode, status, title, rationale, payload_json,
         staged_document_id, created_by_user_id,
         now() - interval '2 hours', now() - interval '10 minutes'
       FROM public.ai_proposals
       WHERE id = $1::uuid`,
      [expiredStaged.proposalId],
    );
    await adminPool.query(
      `DELETE FROM public.ai_proposals WHERE id = $1::uuid`,
      [expiredStaged.proposalId],
    );
    outboundCalls = 0;
    const expiredRes = await postAssistantQuery(ownerA, {
      prompt: "Rozlicz wygasły paragon",
      view: "all",
      stagedDocumentId: expiredStaged.stagedDocumentId,
    });
    expect(expiredRes.statusCode).toBe(404);
    expect((expiredRes.json() as { code?: string }).code).toBe("NOT_FOUND");
    expect(outboundCalls).toBe(0);

    // 5. Approved receipt with inline overrides reflects edited/committed fields (never shadowed by stale payload_json!)
    const editedStaged = await stageReceiptForUser(ownerA, {
      visibility: "shared",
      vendorName: "Stale Initial Vendor",
      totalMinor: "12000",
      currency: "PLN",
      capturedOn: "2026-12-18",
      docType: "receipt",
    });
    const approveEditedRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${editedStaged.proposalId}/approve`,
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `t5-approve-edited-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        overrides: {
          commitMode: "archive_only",
          vendor: "Edited Final Vendor",
          totalMinor: "24500",
          bookedOn: "2026-12-22",
          docType: "invoice",
          vatMinor: "4500",
          warrantyUntil: "2028-12-22",
        },
      },
    });
    expect(
      approveEditedRes.statusCode,
      `approve edited failed: ${approveEditedRes.body}`,
    ).toBe(200);

    capturedBodies = [];
    outboundCalls = 0;
    localResponder = async () => ({
      status: 200,
      body: makeResponsesMessage("Odczytałem zaktualizowane dane z zatwierdzonej faktury."),
    });
    const committedQueryRes = await postAssistantQuery(ownerA, {
      prompt: "Sprawdź kwotę i gwarancję tej zatwierdzonej faktury",
      view: "all",
      stagedDocumentId: editedStaged.stagedDocumentId,
    });
    expect(
      committedQueryRes.statusCode,
      `committedQueryRes failed: ${committedQueryRes.body}`,
    ).toBe(200);
    expect(outboundCalls).toBe(1);
    const committedInputJson = JSON.stringify(capturedBodies[0]!.input ?? []);
    expect(committedInputJson).toContain("Edited Final Vendor");
    expect(committedInputJson).toContain("24500");
    expect(committedInputJson).toContain("2026-12-22");
    expect(committedInputJson).toContain("4500");
    expect(committedInputJson).toContain("2028-12-22");
    expect(committedInputJson).toContain("archive_only");
    expect(committedInputJson).toContain("committed");
    expect(committedInputJson).not.toContain("Stale Initial Vendor");
    expect(committedInputJson).not.toContain("12000");

    // 6. Disabling receipts_invoices gates loadVerifiedStagedReceiptContext with 403 MODULE_DISABLED and 0 outbound LLM calls!
    await withScope(
      ctxA,
      async (tx) => {
        await setEnabledModules(tx, ["ai_assistant"]);
      },
      { pool: appPool },
    );
    try {
      outboundCalls = 0;
      const moduleDisabledRes = await postAssistantQuery(ownerA, {
        prompt: "Pokaż szczegóły tej faktury",
        view: "all",
        stagedDocumentId: editedStaged.stagedDocumentId,
      });
      expect(moduleDisabledRes.statusCode).toBe(403);
      expect((moduleDisabledRes.json() as { code?: string }).code).toBe(
        "MODULE_DISABLED",
      );
      expect(outboundCalls).toBe(0);
    } finally {
      await withScope(
        ctxA,
        async (tx) => {
          await setEnabledModules(tx, [...FULL_HOUSEHOLD_MODULES]);
        },
        { pool: appPool },
      );
    }
  });

  it("omits child-allowance reconciled personal-loan transactions from list_personal_loans (AI isolation parity)", async () => {
    const ALLOWANCE_LOAN_SENTINEL = "ALLOWANCE_LINKED_LOAN_SENTINEL_7099";

    // Create shared outflow transaction, reconcile it with an approved child allowance payout,
    // and attach a personal_loans expense split claim to that same transaction.
    const txRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `t5-allow-tx-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        accountId: sharedAccountId,
        bookedOn: "2026-12-19",
        amountMinor: "-5000",
        payee: "Kieszonkowe gotówka",
        title: "Wypłata kieszonkowego",
      },
    });
    expect(txRes.statusCode, `txRes failed: ${txRes.body}`).toBe(201);
    const allowanceTxId = (txRes.json() as { transaction: { id: Id } }).transaction.id;

    const progRes = await app.inject({
      method: "POST",
      url: "/api/v1/allowances",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `t5-allow-prog-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        alias: "Kid_T5_Private_Alias",
        currency: "PLN",
        cadence: "weekly",
        defaultGrantMinor: "5000",
        nextOn: "2026-12-26",
        visibility: "shared",
        jars: [{ name: "Skarbonka T5", bps: 10000 }],
      },
    });
    expect(progRes.statusCode, `progRes failed: ${progRes.body}`).toBe(201);
    const progBody = progRes.json() as {
      program: { id: Id };
      jars: Array<{ id: Id }>;
    };

    const grantRes = await app.inject({
      method: "POST",
      url: `/api/v1/allowances/${progBody.program.id}/grants`,
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `t5-allow-grant-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        amountMinor: "10000",
        currency: "PLN",
        occurrence: "2026-W51",
        occurredOn: "2026-12-18",
        title: "Kieszonkowe grudzień grant",
      },
    });
    expect([200, 201], `grantRes failed: ${grantRes.body}`).toContain(
      grantRes.statusCode,
    );

    const entryRes = await app.inject({
      method: "POST",
      url: `/api/v1/allowances/${progBody.program.id}/entries`,
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `t5-allow-entry-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        jarId: progBody.jars[0]!.id,
        entryKind: "cash_payout",
        occurredOn: "2026-12-19",
        amountMinor: "5000",
        title: "Kieszonkowe grudzień",
        approveImmediately: true,
      },
    });
    expect(entryRes.statusCode, `entryRes failed: ${entryRes.body}`).toBe(201);
    const entryId = (entryRes.json() as { entry: { id: Id } }).entry.id;

    const reconRes = await app.inject({
      method: "POST",
      url: `/api/v1/allowances/${progBody.program.id}/reconcile`,
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": `t5-allow-recon-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        entryId,
        transactionId: allowanceTxId,
        splitId: null,
        minor: "5000",
      },
    });
    expect(reconRes.statusCode, `reconRes failed: ${reconRes.body}`).toBe(200);

    // Attach a personal_loans claim to the allowance-reconciled transaction
    await withScope(
      ctxA,
      async (tx) => {
        const party = await createLocalParty(tx, ctxA, {
          alias: "Znajomy Split T5",
          visibility: "shared",
        });
        await createPersonalLoans(tx, ctxA, {
          kind: "expense",
          transactionId: allowanceTxId,
          ownMinor: "2500",
          participants: [
            {
              partyId: party.id,
              exactMinor: "2500",
              note: ALLOWANCE_LOAN_SENTINEL,
            },
          ],
        });
      },
      { pool: appPool },
    );

    const loansOut = (await executeContextReadTool(
      appPool,
      ctxA,
      "list_personal_loans",
      { includeSettled: true },
      { pinnedView: "all" },
    )) as {
      loans: Array<{ partyAlias: string; note: string | null }>;
    };

    const serialized = JSON.stringify(loansOut);
    expect(serialized).not.toContain(ALLOWANCE_LOAN_SENTINEL);
    expect(loansOut.loans.some((l) => l.partyAlias === "Marek K.")).toBe(true);
    expect(
      loansOut.loans.some((l) => l.partyAlias === "Znajomy Split T5"),
    ).toBe(false);
  });
});
