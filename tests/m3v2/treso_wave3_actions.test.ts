import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAccount } from "../../apps/api/src/accounts.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
} from "../../apps/api/src/documents/store.js";
import { createGoal, updateGoal } from "../../apps/api/src/goals.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { createBusinessWorkspaceDetailed } from "../../apps/api/src/business.js";
import {
  createCategoryApi,
  createRuleApi,
  updateRuleApi,
} from "../../apps/api/src/rules.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createTransaction } from "../../apps/api/src/transactions.js";
import { createPendingActionProposal } from "../../apps/api/src/treso/actionRegistry.js";
import { executeContextReadTool } from "../../apps/api/src/treso/contextReadTools.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  AiProposalDtoSchema,
  ApproveAiProposalResponseSchema,
} from "../../packages/contracts/src/http.js";
import {
  ASSISTANT_CONTEXT_READ_TOOL_NAMES,
  createBudgetCore,
  createPortfolio,
  DISCOVER_TRESO_TOOLS_NAME,
  READONLY_AI_TOOL_NAMES,
  REGISTERED_ACTION_METADATA,
  REGISTERED_TRESO_PROPOSAL_KINDS,
  setEnabledModules,
  TRESO_ACTION_UI_METADATA,
  TRESO_CORE_LLM_ACTION_TOOLS,
  TRESO_CORE_LLM_READ_TOOLS,
  TRESO_EXCLUDED_SECURITY_MODULES,
  TRESO_PROPOSAL_KINDS,
  updateBudgetCore,
  upsertInstrument,
  WAVE3_ACTION_UI_METADATA,
  WAVE3_TRESO_PROPOSAL_KINDS,
} from "../../packages/core/src/index.js";
import type { Ctx, Day, Id, Scope } from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  createOfflineMockAgent,
  NBP_API_ORIGIN,
} from "../../packages/providers/src/fx.js";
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

function assertSummaryHasNoRawUuids(
  summary:
    | {
        readonly headline: string;
        readonly chips: readonly string[];
        readonly diffRows?: ReadonlyArray<{
          readonly label: string;
          readonly before: string;
          readonly after: string;
        }>;
      }
    | null
    | undefined,
): void {
  expect(summary).toBeTruthy();
  expect(UUID_RE.test(summary!.headline)).toBe(false);
  for (const chip of summary!.chips) {
    expect(UUID_RE.test(chip)).toBe(false);
  }
  for (const row of summary!.diffRows ?? []) {
    expect(UUID_RE.test(row.label)).toBe(false);
    expect(UUID_RE.test(row.before)).toBe(false);
    expect(UUID_RE.test(row.after)).toBe(false);
  }
}

describe("Plan C Task 2 · Wave 3 Context Read Tools, 12 Action Handlers & Full 31-Action Discovery", () => {
  const origin = "http://localhost:3393";
  const keyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
    authKey: crypto.randomBytes(32),
  });

  const FULL_WAVE3_HOUSEHOLD_MODULES = [
    "budgets",
    "goals",
    "subscriptions_cards",
    "receipts_invoices",
    "investments_net_worth",
    "asset_costs",
    "household",
    "country_packs",
    "ai_assistant",
    "projects",
    "personal_loans",
    "contracts",
    "inbox",
  ] as const;

  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let mockAgent: ReturnType<typeof createOfflineMockAgent>;
  let tmpRoot: string;
  let storageDir: string;
  let bufferDir: string;
  let storage: DocumentStorageBackend;
  let app: Awaited<ReturnType<typeof buildServer>>;

  let localServer: http.Server;
  let localPort: number;
  let localOrigin: string;
  let capturedBodies: Array<Record<string, unknown>> = [];
  let localResponder: (
    reqBody: Record<string, unknown>,
    callIndex: number,
  ) => Promise<{ readonly status?: number; readonly body: unknown }> = async () => ({
    status: 200,
    body: makeResponsesMessage("Default Wave 3 assistant reply."),
  });

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;
  let workspaceId: Id;
  let businessWorkspaceId: Id;
  let ctxA: Ctx;
  let ctxB: Ctx;
  let ctxC: Ctx;
  let ctxBizA: Ctx;

  let sharedScope: Scope;
  let ownerPrivateScope: Scope;
  let memberBPrivateScope: Scope;

  let sharedPlnAccId: Id;
  let sharedEurAccId: Id;
  let ownerPrivatePlnAccId: Id;
  let memberBPrivatePlnAccId: Id;
  let sharedCategoryId: Id;
  let sharedCategory2Id: Id;
  let sharedPortfolioId: Id;
  let memberBPrivatePortfolioId: Id;
  let vwceInstrumentId: Id;
  let sharedVehicleId: Id;
  let memberBPrivatePropertyId: Id;
  let sharedRuleId: Id;
  let memberBPrivateRuleId: Id;

  let bizSharedPlnAccId: Id;
  let bizSharedEurAccId: Id;
  let bizSharedCategoryId: Id;

  const SECRET_B_PORTFOLIO = "B_PRIV_PORTFOLIO_SENTINEL_9301";
  const SECRET_B_PROPERTY = "B_PRIV_PROPERTY_SENTINEL_9302";
  const SECRET_B_RULE = "B_PRIV_RULE_SENTINEL_9303";
  const SECRET_RAW_PAN = "4532015112830366";

  const writeHeaders = (
    user: TestUser,
    wsId: Id = workspaceId,
    idempKey: string = crypto.randomUUID(),
  ) => ({
    origin,
    cookie: user.cookie,
    "x-csrf-token": user.csrfToken,
    "x-workspace-id": wsId,
    "idempotency-key": idempKey,
    "content-type": "application/json",
  });

  async function signUpSession(name: string): Promise<TestUser> {
    const email = `treso-w3-${name.toLowerCase().replace(/\s+/g, "-")}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `TresoW3Pass!-${crypto.randomBytes(6).toString("hex")}`;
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

  async function setWorkspaceModules(
    ctx: Ctx,
    keys: readonly string[],
  ): Promise<void> {
    await withScope(
      ctx,
      async (tx) => {
        await setEnabledModules(tx, [...keys]);
      },
      { pool: appPool },
    );
  }

  async function enableLocalAssistantForUser(
    user: TestUser,
    wsId: Id,
  ): Promise<void> {
    const putRes = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: writeHeaders(user, wsId),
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
    expect(putRes.statusCode, `enableLocalAssistant failed: ${putRes.body}`).toBe(
      200,
    );
  }

  async function approveProposalHttp(
    user: TestUser,
    proposalId: Id,
    payload: Record<string, unknown> = {},
    wsId: Id = workspaceId,
  ) {
    return app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${proposalId}/approve`,
      headers: writeHeaders(user, wsId),
      payload,
    });
  }

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-treso-w3-"));
    storageDir = path.join(tmpRoot, "docs");
    bufferDir = path.join(tmpRoot, "buf");
    await fs.mkdir(storageDir, { recursive: true });
    await fs.mkdir(bufferDir, { recursive: true });
    storage = createDiskStorageBackend(storageDir);

    let callCounter = 0;
    localServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        callCounter += 1;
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
        void localResponder(parsed, callCounter).then(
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

    mockAgent = createOfflineMockAgent();
    const nbpPool = mockAgent.get(NBP_API_ORIGIN);
    nbpPool
      .intercept({
        path: /\/api\/exchangerates\/rates\/A\/EUR\/\d{4}-\d{2}-\d{2}\/?\?format=json/i,
        method: "GET",
      })
      .reply(
        200,
        {
          table: "A",
          currency: "euro",
          code: "EUR",
          rates: [
            {
              no: "112/A/NBP/2026",
              effectiveDate: "2026-06-15",
              mid: 4.3,
            },
          ],
        },
        { headers: { "content-type": "application/json" } },
      )
      .persist();

    app = await buildServer({
      logger: false,
      staticDir: false,
      rateLimit: false,
      pool: appPool,
      scopePool: appPool,
      workerPool,
      verifyMigrations: false,
      keyring,
      documentStorage: storage,
      documentBufferDir: bufferDir,
      localAiOrigin: localOrigin,
      marketDispatcher: mockAgent,
      fxOptions: { db: workerPool },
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
    await app.ready();

    ownerA = await signUpSession("Owner A");
    memberB = await signUpSession("Member B");
    viewerC = await signUpSession("Viewer C");

    // 1. Household workspace
    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Wave 3 Household",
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
      role: "member",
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
      role: "viewer",
    };

    await setWorkspaceModules(ctxA, FULL_WAVE3_HOUSEHOLD_MODULES);
    await enableLocalAssistantForUser(ownerA, workspaceId);

    // 2. Business workspace for Owner A
    const biz = await createBusinessWorkspaceDetailed(
      ownerA.userId,
      "Wave 3 JDG",
      "PL",
      null,
      {
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
      },
    );
    businessWorkspaceId = biz.workspace.id;
    ctxBizA = biz.ctx;
    await setWorkspaceModules(ctxBizA, [
      "business",
      "investments_net_worth",
      "asset_costs",
      "ai_assistant",
      "country_packs",
    ]);

    // Seed Household Owner A + Member B fixtures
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

        sharedPlnAccId = (
          await createAccount(tx, ctxA, {
            name: "Wspólne mBank PLN",
            kind: "checking",
            currency: "PLN",
            openingBalanceMinor: "5000000",
            openingBalanceOn: "2026-01-01",
            visibility: "shared",
          })
        ).id;
        sharedEurAccId = (
          await createAccount(tx, ctxA, {
            name: "Wspólne Revolut EUR",
            kind: "checking",
            currency: "EUR",
            openingBalanceMinor: "200000",
            openingBalanceOn: "2026-01-01",
            visibility: "shared",
          })
        ).id;
        ownerPrivatePlnAccId = (
          await createAccount(tx, ctxA, {
            name: "Prywatne Konto A PLN",
            kind: "checking",
            currency: "PLN",
            openingBalanceMinor: "800000",
            openingBalanceOn: "2026-01-01",
            visibility: "private",
          })
        ).id;

        sharedCategoryId = (
          await createCategoryApi(tx, ctxA, {
            name: "Auto i paliwo",
            kind: "expense",
            visibility: "shared",
          })
        ).id;
        sharedCategory2Id = (
          await createCategoryApi(tx, ctxA, {
            name: "Zakupy codzienne",
            kind: "expense",
            visibility: "shared",
          })
        ).id;

        const inst = await upsertInstrument(tx, {
          symbol: "VWCE",
          name: "Vanguard FTSE All-World UCITS ETF",
          kind: "etf",
          currency: "EUR",
          isin: "IE00BK5BQT80",
          mic: "XETR",
          scale: 8,
        });
        vwceInstrumentId = inst.id;

        const pf = await createPortfolio(tx, ctxA, {
          name: "XTB IKE Shared",
          taxWrapper: "ike",
          assetClass: "etf",
          currency: "EUR",
          brokerName: "XTB",
          settlementAccountId: sharedEurAccId,
          visibility: "shared",
        });
        sharedPortfolioId = pf.id;

        const propRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.properties (
             workspace_id, scope_id, owner_user_id, visibility,
             asset_kind, name, currency, acquired_on, acquisition_cost_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'vehicle', 'Skoda Octavia', 'PLN', '2024-03-01', 12000000)
           RETURNING id`,
          [
            sharedScope.workspace_id,
            sharedScope.scope_id,
            sharedScope.owner_user_id,
          ],
        );
        sharedVehicleId = propRes.rows[0]!.id;

        const rule = await createRuleApi(tx, ctxA, {
          name: "Orlen -> Auto",
          priority: 100,
          filters: { payee: "Orlen" },
          categoryId: sharedCategoryId,
          visibility: "shared",
        });
        sharedRuleId = rule.id;
      },
      { pool: appPool },
    );

    // Seed Member B private fixtures (MUST NEVER leak to Owner A)
    await withScope(
      ctxB,
      async (tx) => {
        const bScopeRes = await tx.client.query<{
          id: string;
          owner_user_id: string;
        }>(
          `SELECT id, owner_user_id
           FROM public.scopes
           WHERE workspace_id = $1::uuid
             AND visibility = 'private'
             AND owner_user_id = $2::uuid
           LIMIT 1`,
          [workspaceId, memberB.userId],
        );
        memberBPrivateScope = {
          workspace_id: workspaceId,
          scope_id: bScopeRes.rows[0]!.id,
          owner_user_id: bScopeRes.rows[0]!.owner_user_id,
          visibility: "private",
        };
        memberBPrivatePlnAccId = (
          await createAccount(tx, ctxB, {
            name: "Member B Private PLN",
            kind: "checking",
            currency: "PLN",
            openingBalanceMinor: "500000",
            openingBalanceOn: "2026-01-01",
            visibility: "private",
          })
        ).id;
        const bCat = await createCategoryApi(tx, ctxB, {
          name: "Member B Secret Cat",
          kind: "expense",
          visibility: "private",
        });
        const bPf = await createPortfolio(tx, ctxB, {
          name: SECRET_B_PORTFOLIO,
          taxWrapper: "taxable",
          assetClass: "equity",
          currency: "PLN",
          brokerName: "B Private Broker",
          visibility: "private",
        });
        memberBPrivatePortfolioId = bPf.id;

        const bProp = await tx.client.query<{ id: string }>(
          `INSERT INTO public.properties (
             workspace_id, scope_id, owner_user_id, visibility,
             asset_kind, name, currency, acquired_on, acquisition_cost_minor
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'real_estate', $4::text, 'PLN', '2025-01-01', 90000000)
           RETURNING id`,
          [
            memberBPrivateScope.workspace_id,
            memberBPrivateScope.scope_id,
            memberBPrivateScope.owner_user_id,
            SECRET_B_PROPERTY,
          ],
        );
        memberBPrivatePropertyId = bProp.rows[0]!.id;

        const bRule = await createRuleApi(tx, ctxB, {
          name: SECRET_B_RULE,
          priority: 50,
          filters: { payee: SECRET_B_RULE },
          categoryId: bCat.id,
          visibility: "private",
        });
        memberBPrivateRuleId = bRule.id;
      },
      { pool: appPool },
    );

    // Seed Business workspace fixtures
    await withScope(
      ctxBizA,
      async (tx) => {
        bizSharedPlnAccId = (
          await createAccount(tx, ctxBizA, {
            name: "Firmowe PLN",
            kind: "checking",
            currency: "PLN",
            openingBalanceMinor: "3000000",
            openingBalanceOn: "2026-01-01",
            visibility: "shared",
          })
        ).id;
        bizSharedEurAccId = (
          await createAccount(tx, ctxBizA, {
            name: "Firmowe EUR",
            kind: "checking",
            currency: "EUR",
            openingBalanceMinor: "500000",
            openingBalanceOn: "2026-01-01",
            visibility: "shared",
          })
        ).id;
        bizSharedCategoryId = (
          await createCategoryApi(tx, ctxBizA, {
            name: "Usługi IT i oprogramowanie",
            kind: "expense",
            visibility: "shared",
          })
        ).id;
      },
      { pool: appPool },
    );
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await closeServer(localServer);
    await Promise.all([
      appPool?.end(),
      workerPool?.end(),
      authPool?.end(),
      bootstrapPool?.end(),
      auditPool?.end(),
      adminPool?.end(),
    ]);
    await db?.cleanup();
    if (tmpRoot) {
      await fs
        .rm(tmpRoot, { recursive: true, force: true })
        .catch(() => undefined);
    }
  }, 60_000);

  beforeEach(() => {
    capturedBodies = [];
    localResponder = async () => ({
      status: 200,
      body: makeResponsesMessage("Default Wave 3 assistant reply."),
    });
  });

  // ===========================================================================
  // 1. Catalog, Security Constants & 3 New Context Read Tools
  // ===========================================================================

  it("registers all 31 actions, TRESO_EXCLUDED_SECURITY_MODULES, and 15 session-only context tools (strictly excluded from /api/v1/mcp)", async () => {
    expect(TRESO_PROPOSAL_KINDS).toHaveLength(31);
    expect(REGISTERED_TRESO_PROPOSAL_KINDS).toHaveLength(31);
    expect(WAVE3_TRESO_PROPOSAL_KINDS).toHaveLength(12);
    expect(Object.keys(WAVE3_ACTION_UI_METADATA)).toHaveLength(12);
    expect(Object.keys(TRESO_ACTION_UI_METADATA)).toHaveLength(31);
    expect(Object.keys(REGISTERED_ACTION_METADATA)).toHaveLength(31);

    expect(TRESO_EXCLUDED_SECURITY_MODULES).toEqual([
      "ai_assistant",
      "emergency_vault",
      "broker_sync",
      "inbox",
    ]);

    expect(ASSISTANT_CONTEXT_READ_TOOL_NAMES).toHaveLength(15);
    expect(ASSISTANT_CONTEXT_READ_TOOL_NAMES).toContain("list_portfolios");
    expect(ASSISTANT_CONTEXT_READ_TOOL_NAMES).toContain("list_assets");
    expect(ASSISTANT_CONTEXT_READ_TOOL_NAMES).toContain("list_rules");

    // Round 0 core tools remain lean (6 read + 6 action = 12)
    expect(TRESO_CORE_LLM_READ_TOOLS).toHaveLength(6);
    expect(TRESO_CORE_LLM_ACTION_TOOLS).toHaveLength(6);

    // External MCP stays strictly at 21 read-only tools
    expect(READONLY_AI_TOOL_NAMES).toHaveLength(21);
    for (const tool of ["list_portfolios", "list_assets", "list_rules"]) {
      expect(READONLY_AI_TOOL_NAMES as readonly string[]).not.toContain(tool);
    }
    for (const kind of WAVE3_TRESO_PROPOSAL_KINDS) {
      expect(READONLY_AI_TOOL_NAMES as readonly string[]).not.toContain(kind);
    }

    // Verify /api/v1/mcp tools/list does NOT expose any Wave 3 context or action tools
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
        name: "Wave3-MCP-PAT",
        scopes: ["read:finance"],
        expiresInDays: 7,
      },
    });
    expect(patRes.statusCode).toBe(201);
    const patToken = (patRes.json() as { token: string }).token;

    const mcpListRes = await app.inject({
      method: "POST",
      url: "/api/v1/mcp",
      headers: {
        authorization: `Bearer ${patToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(mcpListRes.statusCode).toBe(200);
    const mcpNames = (
      mcpListRes.json() as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((t) => t.name);
    expect(mcpNames.length).toBeLessThanOrEqual(21);
    expect(mcpNames).not.toContain("list_portfolios");
    expect(mcpNames).not.toContain("list_assets");
    expect(mcpNames).not.toContain("list_rules");
    expect(mcpNames).not.toContain("propose_workspace_modules");
    expect(mcpNames).not.toContain("propose_crypto_holding");

    // Test list_portfolios (with instrumentQuery), list_assets, list_rules with FORCE RLS + pinnedView + limits
    const pfOut = (await executeContextReadTool(
      appPool,
      ctxA,
      "list_portfolios",
      { instrumentQuery: "VWCE", limit: 10 },
      { pinnedView: "all" },
    )) as {
      portfolios: Array<{ id: string; name: string }>;
      instruments: Array<{ id: string; symbol: string }>;
    };
    expect(pfOut.portfolios.map((p) => p.id)).toContain(sharedPortfolioId);
    expect(pfOut.instruments.map((i) => i.id)).toContain(vwceInstrumentId);
    expect(JSON.stringify(pfOut)).not.toContain(SECRET_B_PORTFOLIO);

    // Pinned view='mine' hides shared portfolio even if rawArgs requests view='all'
    const pfMine = (await executeContextReadTool(
      appPool,
      ctxA,
      "list_portfolios",
      { view: "all" },
      { pinnedView: "mine" },
    )) as { view: string; portfolios: Array<{ id: string }> };
    expect(pfMine.view).toBe("mine");
    expect(pfMine.portfolios.map((p) => p.id)).not.toContain(sharedPortfolioId);

    const assetsOut = (await executeContextReadTool(
      appPool,
      ctxA,
      "list_assets",
      { assetKind: "vehicle", limit: 10 },
      { pinnedView: "all" },
    )) as {
      assets: Array<{ id: string; name: string; assetKind: string }>;
    };
    expect(assetsOut.assets.map((a) => a.id)).toContain(sharedVehicleId);
    expect(JSON.stringify(assetsOut)).not.toContain(SECRET_B_PROPERTY);

    const rulesOut = (await executeContextReadTool(
      appPool,
      ctxA,
      "list_rules",
      { limit: 10 },
      { pinnedView: "all" },
    )) as {
      rules: Array<{ id: string; name: string }>;
    };
    expect(rulesOut.rules.map((r) => r.id)).toContain(sharedRuleId);
    expect(JSON.stringify(rulesOut)).not.toContain(SECRET_B_RULE);

    // Module gates: disable investments_net_worth -> list_portfolios and list_assets throw 403 MODULE_DISABLED
    await setWorkspaceModules(ctxA, ["ai_assistant"]);
    try {
      await expect(
        executeContextReadTool(
          appPool,
          ctxA,
          "list_portfolios",
          {},
          { pinnedView: "all" },
        ),
      ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });

      await expect(
        executeContextReadTool(
          appPool,
          ctxA,
          "list_assets",
          {},
          { pinnedView: "all" },
        ),
      ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });

      // list_rules has no optional module gate -> still succeeds
      const rulesCore = (await executeContextReadTool(
        appPool,
        ctxA,
        "list_rules",
        {},
        { pinnedView: "all" },
      )) as { rules: Array<{ id: string }> };
      expect(rulesCore.rules.map((r) => r.id)).toContain(sharedRuleId);
    } finally {
      await setWorkspaceModules(ctxA, FULL_WAVE3_HOUSEHOLD_MODULES);
    }
  });

  // ===========================================================================
  // 2. Wealth Actions: manual_valuation, crypto_holding, metal_holding, bond_lot, portfolio_trade, property_asset
  // ===========================================================================

  it("handles propose_manual_valuation (persists byok_market_quotes + recomputes wealth_days), propose_crypto_holding, propose_metal_holding, propose_bond_lot, propose_portfolio_trade & propose_property_asset", async () => {
    // 2a. propose_manual_valuation
    const valProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_manual_valuation",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Wycena BTC na 10 czerwca",
        rationale: "Ręczna aktualizacja kursu BTC",
        kind: "crypto",
        instrument: "crypto:bitcoin",
        currency: "PLN",
        priceDecimal: "350000.50",
        valuationDay: "2026-06-10",
        scopeVisibility: "shared",
      },
    });
    expect(AiProposalDtoSchema.safeParse(valProp).success).toBe(true);
    assertSummaryHasNoRawUuids(valProp.deterministicSummary);

    const valApprove = await approveProposalHttp(ownerA, valProp.id, {
      overrides: { priceDecimal: "362500.25" },
    });
    expect(valApprove.statusCode, `valApprove failed: ${valApprove.body}`).toBe(
      200,
    );
    expect(
      ApproveAiProposalResponseSchema.safeParse(valApprove.json()).success,
    ).toBe(true);

    const quoteCheck = await adminPool.query<{
      value_n: string;
      value_d: string;
      effective_day: string;
    }>(
      `SELECT value_n::text AS value_n, value_d::text AS value_d, effective_day::text AS effective_day
       FROM public.byok_market_quotes
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND instrument = 'crypto:bitcoin'
         AND effective_day = '2026-06-10'
         AND is_current = true`,
      [workspaceId, sharedScope.scope_id],
    );
    expect(quoteCheck.rows).toHaveLength(1);
    expect(
      Number(quoteCheck.rows[0]!.value_n) / Number(quoteCheck.rows[0]!.value_d),
    ).toBeCloseTo(362500.25, 2);

    const wealthDaysCheck = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.wealth_days
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND day >= '2026-06-10'::date`,
      [workspaceId, sharedScope.scope_id],
    );
    expect(Number(wealthDaysCheck.rows[0]!.cnt)).toBeGreaterThan(0);

    // 2b. propose_crypto_holding
    const cryptoProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_crypto_holding",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Zakup 0.05 BTC",
        rationale: "Dodanie pozycji krypto",
        symbol: "BTC",
        chain: "bitcoin",
        tradeKind: "buy",
        quantityAtoms: "5000000",
        quantityScale: 8,
        costBasisMinor: "1800000",
        costBasisCurrency: "PLN",
        acquiredAt: "2026-06-12T10:00:00Z",
        scopeVisibility: "shared",
      },
    });
    assertSummaryHasNoRawUuids(cryptoProp.deterministicSummary);

    const cryptoApprove = await approveProposalHttp(ownerA, cryptoProp.id, {
      overrides: { quantityAtoms: "7500000" },
    });
    expect(
      cryptoApprove.statusCode,
      `cryptoApprove failed: ${cryptoApprove.body}`,
    ).toBe(200);
    const cryptoBody = cryptoApprove.json() as { appliedResourceId: Id };
    const cryptoRow = await adminPool.query<{ atoms: string; symbol: string }>(
      `SELECT atoms::text AS atoms, symbol
       FROM public.crypto_manual_positions
       WHERE id = $1::uuid`,
      [cryptoBody.appliedResourceId],
    );
    expect(cryptoRow.rows[0]).toEqual({ atoms: "7500000", symbol: "BTC" });

    // 2c. propose_metal_holding
    const metalProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_metal_holding",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Moneta Krugerrand 1 oz",
        rationale: "Zapis fizycznego złota",
        metalCode: "XAU",
        name: "Krugerrand 1 oz",
        form: "coin",
        units: 1,
        grossWeight: "1",
        grossUnit: "oz",
        purityPerMille: "916.7",
        acquiredOn: "2026-06-12",
        costMinor: "1100000",
        costCurrency: "PLN",
        spreadBps: 300,
        scopeVisibility: "shared",
      },
    });
    assertSummaryHasNoRawUuids(metalProp.deterministicSummary);

    const metalApprove = await approveProposalHttp(ownerA, metalProp.id, {
      overrides: { units: 2, costMinor: "2200000" },
    });
    expect(
      metalApprove.statusCode,
      `metalApprove failed: ${metalApprove.body}`,
    ).toBe(200);
    const metalBody = metalApprove.json() as { appliedResourceId: Id };
    const metalRow = await adminPool.query<{
      units: number;
      cost_minor: string;
      metal_code: string;
    }>(
      `SELECT units, cost_minor::text AS cost_minor, metal_code
       FROM public.metal_lots
       WHERE id = $1::uuid`,
      [metalBody.appliedResourceId],
    );
    expect(metalRow.rows[0]).toEqual({
      units: 2,
      cost_minor: "2200000",
      metal_code: "XAU",
    });

    // 2d. propose_bond_lot
    const bondProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_bond_lot",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Obligacje EDO1136 (10 szt.)",
        rationale: "Zakup detalicznych obligacji skarbowych",
        series: "EDO1136",
        units: 10,
        boughtOn: "2026-11-15",
        scopeVisibility: "shared",
      },
    });
    assertSummaryHasNoRawUuids(bondProp.deterministicSummary);

    const bondApprove = await approveProposalHttp(ownerA, bondProp.id, {
      overrides: { units: 15 },
    });
    expect(
      bondApprove.statusCode,
      `bondApprove failed: ${bondApprove.body}`,
    ).toBe(200);
    const bondBody = bondApprove.json() as { appliedResourceId: Id };
    const bondRow = await adminPool.query<{ series: string; units: number }>(
      `SELECT series, units
       FROM public.bond_positions
       WHERE id = $1::uuid`,
      [bondBody.appliedResourceId],
    );
    expect(bondRow.rows[0]).toEqual({ series: "EDO1136", units: 15 });

    // Unknown bond series must fail validation at creation
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_bond_lot",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Nieznana seria",
          rationale: "Powinno odrzucić",
          series: "FAKE9999",
          units: 5,
          boughtOn: "2026-01-15",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "UNKNOWN_BOND_SERIES" });

    // 2e. propose_portfolio_trade (with postCashMovement=true on EUR settlement account -> FX outside tx!)
    const tradeProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_portfolio_trade",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Zakup 10 szt. VWCE",
        rationale: "Miesięczna dopłata do ETF",
        portfolioId: sharedPortfolioId,
        instrumentId: vwceInstrumentId,
        kind: "buy",
        occurredAt: "2026-06-15T11:00:00Z",
        taxDay: "2026-06-15",
        quantityAtoms: "1000000000",
        quantityScale: 8,
        grossMinor: "120000",
        grossCurrency: "EUR",
        feeMinor: "100",
        feeCurrency: "EUR",
        settlementAccountId: sharedEurAccId,
        postCashMovement: true,
      },
    });
    assertSummaryHasNoRawUuids(tradeProp.deterministicSummary);

    const tradeApprove = await approveProposalHttp(ownerA, tradeProp.id, {
      overrides: { grossMinor: "125000" },
    });
    expect(
      tradeApprove.statusCode,
      `tradeApprove failed: ${tradeApprove.body}`,
    ).toBe(200);
    const tradeBody = tradeApprove.json() as { appliedResourceId: Id };
    const tradeRow = await adminPool.query<{
      gross_minor: string;
      cash_posted: boolean;
      linked_transaction_id: string | null;
    }>(
      `SELECT gross_minor::text AS gross_minor, cash_posted, linked_transaction_id
       FROM public.trades
       WHERE id = $1::uuid`,
      [tradeBody.appliedResourceId],
    );
    expect(tradeRow.rows[0]?.gross_minor).toBe("125000");
    expect(tradeRow.rows[0]?.cash_posted).toBe(true);
    expect(tradeRow.rows[0]?.linked_transaction_id).toBeTruthy();

    // 2f. propose_property_asset
    const propAsset = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_property_asset",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Dodaj mieszkanie na wynajem",
        rationale: "Rejestracja nieruchomości w majątku",
        assetKind: "real_estate",
        name: "Kawalerka Wola",
        currency: "PLN",
        acquiredOn: "2026-05-01",
        acquisitionCostMinor: "55000000",
        scopeVisibility: "shared",
      },
    });
    assertSummaryHasNoRawUuids(propAsset.deterministicSummary);

    const propApprove = await approveProposalHttp(ownerA, propAsset.id, {
      overrides: { name: "Kawalerka Wola 32m2", acquisitionCostMinor: "56000000" },
    });
    expect(
      propApprove.statusCode,
      `propApprove failed: ${propApprove.body}`,
    ).toBe(200);
    const propBody = propApprove.json() as { appliedResourceId: Id };
    const propRow = await adminPool.query<{
      name: string;
      acquisition_cost_minor: string;
    }>(
      `SELECT name, acquisition_cost_minor::text AS acquisition_cost_minor
       FROM public.properties
       WHERE id = $1::uuid`,
      [propBody.appliedResourceId],
    );
    expect(propRow.rows[0]).toEqual({
      name: "Kawalerka Wola 32m2",
      acquisition_cost_minor: "56000000",
    });

    // Cross-scope FK check: Owner A referencing Member B private portfolio MUST fail at create
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_portfolio_trade",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Cross-scope trade",
          rationale: "Should fail",
          portfolioId: memberBPrivatePortfolioId,
          instrumentId: vwceInstrumentId,
          kind: "buy",
          occurredAt: "2026-06-15T12:00:00Z",
          quantityAtoms: "100000000",
          quantityScale: 8,
          grossMinor: "10000",
          grossCurrency: "EUR",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  // ===========================================================================
  // 3. Dual-Mode Asset Cost & Business Cost (Existing Tx AND Atomic Foreign-Currency Outflow + FX Outside Tx)
  // ===========================================================================

  it("handles propose_asset_cost in BOTH modes: linking existing outflow AND atomic foreign-currency (EUR) outflow + allocation", async () => {
    // Mode A: link existing ordinary outflow
    const existingTx = await withScope(
      ctxA,
      (tx) =>
        createTransaction(tx, ctxA, {
          accountId: sharedPlnAccId,
          bookedOn: "2026-06-14",
          amountMinor: "-35000",
          payee: "Orlen S.A.",
          title: "Tankowanie Octavia",
          categoryId: sharedCategoryId,
        }),
      { pool: appPool },
    );

    const linkProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_asset_cost",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Przypisz tankowanie do Skody",
        rationale: "Koszt paliwa pojazdu",
        assetId: sharedVehicleId,
        kind: "fuel",
        transactionId: existingTx.id,
        amountMinor: "35000",
      },
    });
    assertSummaryHasNoRawUuids(linkProp.deterministicSummary);

    const linkApprove = await approveProposalHttp(ownerA, linkProp.id, {
      overrides: { kind: "service" },
    });
    expect(
      linkApprove.statusCode,
      `linkApprove failed: ${linkApprove.body}`,
    ).toBe(200);

    const partRowA = await adminPool.query<{
      asset_id: string;
      transaction_id: string;
      minor: string;
      kind: string;
    }>(
      `SELECT asset_id, transaction_id, minor::text AS minor, kind
       FROM public.asset_cost_parts
       WHERE transaction_id = $1::uuid`,
      [existingTx.id],
    );
    expect(partRowA.rows).toEqual([
      {
        asset_id: sharedVehicleId,
        transaction_id: existingTx.id,
        minor: "35000",
        kind: "service",
      },
    ]);

    // Mode B: atomic new EUR outflow (FX resolved in prepare outside tx!) + asset_cost_parts in one commit
    const atomicProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_asset_cost",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Winieta Austria EUR",
        rationale: "Opłata autostradowa w EUR dla Skody",
        assetId: sharedVehicleId,
        kind: "parking_tolls",
        accountId: sharedEurAccId,
        bookedOn: "2026-06-15",
        amountMinor: "5000",
        currency: "EUR",
        payee: "ASFINAG Austria",
        transactionTitle: "Winieta 2026",
        categoryId: sharedCategoryId,
      },
    });
    assertSummaryHasNoRawUuids(atomicProp.deterministicSummary);

    const atomicApprove = await approveProposalHttp(ownerA, atomicProp.id, {
      overrides: { amountMinor: "6000" },
    });
    expect(
      atomicApprove.statusCode,
      `atomicApprove failed: ${atomicApprove.body}`,
    ).toBe(200);
    const atomicBody = atomicApprove.json() as {
      appliedResourceId: Id;
      appliedSummary: { transactionId: Id };
    };
    const createdTxId = atomicBody.appliedSummary.transactionId;
    expect(createdTxId).toBeTruthy();

    const txRowB = await adminPool.query<{
      amount_minor: string;
      currency: string;
      base_amount_minor: string | null;
      base_currency: string | null;
      fx_snapshot_id: string | null;
    }>(
      `SELECT amount_minor::text AS amount_minor, currency,
              base_amount_minor::text AS base_amount_minor, base_currency,
              fx_snapshot_id
       FROM public.transactions
       WHERE id = $1::uuid`,
      [createdTxId],
    );
    expect(txRowB.rows[0]?.amount_minor).toBe("-6000");
    expect(txRowB.rows[0]?.currency).toBe("EUR");
    expect(txRowB.rows[0]?.base_currency).toBe("PLN");
    expect(txRowB.rows[0]?.fx_snapshot_id).toBeTruthy();
    expect(BigInt(txRowB.rows[0]!.base_amount_minor!)).toBeLessThan(-20000n);

    const partRowB = await adminPool.query<{
      asset_id: string;
      minor: string;
      kind: string;
    }>(
      `SELECT asset_id, minor::text AS minor, kind
       FROM public.asset_cost_parts
       WHERE transaction_id = $1::uuid`,
      [createdTxId],
    );
    expect(partRowB.rows).toEqual([
      {
        asset_id: sharedVehicleId,
        minor: "6000",
        kind: "parking_tolls",
      },
    ]);
  });

  it("handles propose_business_cost: enforces business workspace + module gate, and supports BOTH existing outflow AND atomic EUR outflow + allocation", async () => {
    // 1. Personal/household workspace MUST reject propose_business_cost!
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_business_cost",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Nielegalny koszt firmowy w gospodarstwie",
          rationale: "Powinno zostać zablokowane",
          accountId: sharedPlnAccId,
          bookedOn: "2026-06-15",
          currency: "PLN",
          profileMode: "manual",
          netMinor: "10000",
          vatMinor: "2300",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    // 2. Business workspace Mode A: link existing outflow
    const bizTx = await withScope(
      ctxBizA,
      (tx) =>
        createTransaction(tx, ctxBizA, {
          accountId: bizSharedPlnAccId,
          bookedOn: "2026-06-14",
          amountMinor: "-123000",
          payee: "OVH Cloud",
          title: "Serwer firmowy czerwiec",
          categoryId: bizSharedCategoryId,
        }),
      { pool: appPool },
    );

    const bizLinkProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxBizA,
      callerView: "all",
      proposalKind: "propose_business_cost",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Koszt firmowy OVH",
        rationale: "Alokacja VAT/KUP dla faktury za serwer",
        transactionId: bizTx.id,
        profileMode: "manual",
        netMinor: "100000",
        vatMinor: "23000",
        deductibleVatMinor: "23000",
        kupMinor: "100000",
        costCenter: "IT-INFRA",
      },
    });
    assertSummaryHasNoRawUuids(bizLinkProp.deterministicSummary);

    const bizLinkApprove = await approveProposalHttp(
      ownerA,
      bizLinkProp.id,
      { overrides: { costCenter: "CLOUD-OPS" } },
      businessWorkspaceId,
    );
    expect(
      bizLinkApprove.statusCode,
      `bizLinkApprove failed: ${bizLinkApprove.body}`,
    ).toBe(200);
    const bizLinkBody = bizLinkApprove.json() as { appliedResourceId: Id };
    const bizAllocA = await adminPool.query<{
      transaction_id: string;
      net_minor: string;
      vat_minor: string;
      cost_center: string | null;
    }>(
      `SELECT a.transaction_id, a.net_minor::text AS net_minor,
              a.vat_minor::text AS vat_minor, t.cost_center
       FROM public.business_cost_allocations AS a
       JOIN public.transactions AS t ON t.id = a.transaction_id
       WHERE a.id = $1::uuid`,
      [bizLinkBody.appliedResourceId],
    );
    expect(bizAllocA.rows[0]).toEqual({
      transaction_id: bizTx.id,
      net_minor: "100000",
      vat_minor: "23000",
      cost_center: "CLOUD-OPS",
    });

    // 3. Business workspace Mode B: atomic new EUR outflow (FX outside tx!) + business_cost_allocations in one commit
    const bizAtomicProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxBizA,
      callerView: "all",
      proposalKind: "propose_business_cost",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Licencja JetBrains EUR",
        rationale: "Nowy wydatek firmowy w EUR z alokacją KUP",
        accountId: bizSharedEurAccId,
        bookedOn: "2026-06-15",
        currency: "EUR",
        payee: "JetBrains s.r.o.",
        transactionTitle: "All Products Pack",
        categoryId: bizSharedCategoryId,
        profileMode: "manual",
        netMinor: "20000",
        vatMinor: "0",
        deductibleVatMinor: "0",
        kupMinor: "20000",
        costCenter: "DEV-TOOLS",
      },
    });
    assertSummaryHasNoRawUuids(bizAtomicProp.deterministicSummary);

    const bizAtomicApprove = await approveProposalHttp(
      ownerA,
      bizAtomicProp.id,
      { overrides: { netMinor: "25000", kupMinor: "25000" } },
      businessWorkspaceId,
    );
    expect(
      bizAtomicApprove.statusCode,
      `bizAtomicApprove failed: ${bizAtomicApprove.body}`,
    ).toBe(200);
    const bizAtomicBody = bizAtomicApprove.json() as {
      appliedResourceId: Id;
      appliedSummary: { transactionId: Id };
    };
    const bizCreatedTxId = bizAtomicBody.appliedSummary.transactionId;

    const bizTxRow = await adminPool.query<{
      amount_minor: string;
      currency: string;
      base_amount_minor: string | null;
      base_currency: string | null;
      fx_snapshot_id: string | null;
    }>(
      `SELECT amount_minor::text AS amount_minor, currency,
              base_amount_minor::text AS base_amount_minor, base_currency,
              fx_snapshot_id
       FROM public.transactions
       WHERE id = $1::uuid`,
      [bizCreatedTxId],
    );
    expect(bizTxRow.rows[0]?.amount_minor).toBe("-25000");
    expect(bizTxRow.rows[0]?.currency).toBe("EUR");
    expect(bizTxRow.rows[0]?.base_currency).toBe("PLN");
    expect(bizTxRow.rows[0]?.fx_snapshot_id).toBeTruthy();
    expect(BigInt(bizTxRow.rows[0]!.base_amount_minor!)).toBeLessThan(-90000n);

    const bizAllocB = await adminPool.query<{
      transaction_id: string;
      net_minor: string;
      kup_minor: string;
    }>(
      `SELECT transaction_id, net_minor::text AS net_minor, kup_minor::text AS kup_minor
       FROM public.business_cost_allocations
       WHERE id = $1::uuid`,
      [bizAtomicBody.appliedResourceId],
    );
    expect(bizAllocB.rows[0]).toEqual({
      transaction_id: bizCreatedTxId,
      net_minor: "25000",
      kup_minor: "25000",
    });
  });

  // ===========================================================================
  // 4. Optimistic Concurrency Updates: budget_update, goal_update, rule_update
  // ===========================================================================

  it("handles propose_budget_update, propose_goal_update, and propose_rule_update with diffRows, inline overrides, and 409 REVISION_CONFLICT on stale revisions", async () => {
    // Seed a fresh budget, goal, and rule for update + concurrency tests
    const { budget, goal, rule } = await withScope(
      ctxA,
      async (tx) => {
        const b = await createBudgetCore(tx, sharedScope, {
          name: "Budżet Paliwo",
          periodKind: "monthly",
          limitMinor: 80000n,
          startsOn: "2026-06-01",
          categoryIds: [sharedCategoryId],
        });
        const g = await createGoal(tx, ctxA, {
          name: "Poduszka 2026",
          targetMinor: "1000000",
          currency: "PLN",
          targetOn: "2026-12-31",
          visibility: "shared",
        });
        const r = await createRuleApi(tx, ctxA, {
          name: "Shell -> Auto",
          priority: 120,
          filters: { payee: "Shell" },
          categoryId: sharedCategoryId,
          visibility: "shared",
        });
        return { budget: b, goal: g, rule: r };
      },
      { pool: appPool },
    );

    // 4a. propose_budget_update (success + override) AND stale 409 REVISION_CONFLICT
    const budgetProp1 = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_budget_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Podnieś budżet paliwowy",
        rationale: "Wyższe ceny paliwa",
        budgetId: budget.id,
        limitMinor: "100000",
        rollover: true,
      },
    });
    expect(budgetProp1.deterministicSummary?.diffRows?.length).toBeGreaterThan(0);
    assertSummaryHasNoRawUuids(budgetProp1.deterministicSummary);

    // Create a second proposal pinned at the SAME revision before approving the first
    const budgetPropStale = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_budget_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Konkurencyjna zmiana budżetu",
        rationale: "Powinna dostać 409 po zmianie wersji",
        budgetId: budget.id,
        limitMinor: "90000",
      },
    });

    const bApp1 = await approveProposalHttp(ownerA, budgetProp1.id, {
      overrides: { limitMinor: "110000" },
    });
    expect(bApp1.statusCode, `bApp1 failed: ${bApp1.body}`).toBe(200);
    const bRow = await adminPool.query<{ limit_minor: string; rollover: boolean }>(
      `SELECT limit_minor::text AS limit_minor, rollover
       FROM public.budgets
       WHERE id = $1::uuid`,
      [budget.id],
    );
    expect(bRow.rows[0]).toEqual({ limit_minor: "110000", rollover: true });

    // Stale budget proposal MUST fail closed with 409 REVISION_CONFLICT!
    const bAppStale = await approveProposalHttp(ownerA, budgetPropStale.id);
    expect(bAppStale.statusCode).toBe(409);
    expect((bAppStale.json() as { code?: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    // 4b. propose_goal_update (success + override) AND stale 409 REVISION_CONFLICT
    const goalProp1 = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_goal_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Zwiększ cel poduszki",
        rationale: "Wyższe koszty utrzymania",
        goalId: goal.id,
        targetMinor: "1500000",
        targetOn: "2027-06-30",
      },
    });
    expect(goalProp1.deterministicSummary?.diffRows?.length).toBeGreaterThan(0);
    assertSummaryHasNoRawUuids(goalProp1.deterministicSummary);

    const goalPropStale = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_goal_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Konkurencyjna zmiana celu",
        rationale: "Stale revision test",
        goalId: goal.id,
        targetMinor: "1200000",
      },
    });

    const gApp1 = await approveProposalHttp(ownerA, goalProp1.id, {
      overrides: { targetMinor: "1600000" },
    });
    expect(gApp1.statusCode, `gApp1 failed: ${gApp1.body}`).toBe(200);
    const gRow = await adminPool.query<{
      target_minor: string;
      target_on: string;
    }>(
      `SELECT target_minor::text AS target_minor, target_on::text AS target_on
       FROM public.goals
       WHERE id = $1::uuid`,
      [goal.id],
    );
    expect(gRow.rows[0]).toEqual({
      target_minor: "1600000",
      target_on: "2027-06-30",
    });

    // Stale goal proposal MUST fail closed with 409 REVISION_CONFLICT!
    const gAppStale = await approveProposalHttp(ownerA, goalPropStale.id);
    expect(gAppStale.statusCode).toBe(409);
    expect((gAppStale.json() as { code?: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    // 4c. propose_rule_update (success + override) AND stale 409 REVISION_CONFLICT
    const ruleProp1 = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_rule_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Zmień kategorię reguły Shell",
        rationale: "Przeniesienie do zakupów",
        ruleId: rule.id,
        categoryId: sharedCategory2Id,
        priority: 80,
      },
    });
    expect(ruleProp1.deterministicSummary?.diffRows?.length).toBeGreaterThan(0);
    assertSummaryHasNoRawUuids(ruleProp1.deterministicSummary);

    const rulePropStale = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_rule_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Konkurencyjna zmiana reguły",
        rationale: "Stale revision test",
        ruleId: rule.id,
        enabled: false,
      },
    });

    const rApp1 = await approveProposalHttp(ownerA, ruleProp1.id, {
      overrides: { priority: 60 },
    });
    expect(rApp1.statusCode, `rApp1 failed: ${rApp1.body}`).toBe(200);
    const rRow = await adminPool.query<{
      category_id: string;
      priority: number;
    }>(
      `SELECT category_id, priority
       FROM public.rules
       WHERE id = $1::uuid`,
      [rule.id],
    );
    expect(rRow.rows[0]).toEqual({
      category_id: sharedCategory2Id,
      priority: 60,
    });

    // Stale rule proposal MUST fail closed with 409 REVISION_CONFLICT!
    const rAppStale = await approveProposalHttp(ownerA, rulePropStale.id);
    expect(rAppStale.statusCode).toBe(409);
    expect((rAppStale.json() as { code?: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    // Unused imports sanity check (prevent TS unused)
    expect(typeof updateBudgetCore).toBe("function");
    expect(typeof updateGoal).toBe("function");
    expect(typeof updateRuleApi).toBe("function");
  });

  // ===========================================================================
  // 5. propose_workspace_modules: Owner-Only, Security Exclusion & Dependency Resolution
  // ===========================================================================

  it("enforces owner-only, 422 FORBIDDEN_MODULE_TOGGLE on security modules, auto-parent disclosure on enable, and 422 MODULE_DEPENDENCY_CONFLICT on disabling parent with active dependent", async () => {
    // 5a. Member & Viewer get 403 FORBIDDEN on creation
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxB,
        callerView: "all",
        proposalKind: "propose_workspace_modules",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Member próbujący włączyć projekty",
          rationale: "Powinno zwrócić 403",
          enableModules: ["projects"],
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });

    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxC,
        callerView: "all",
        proposalKind: "propose_workspace_modules",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Viewer próbujący włączyć projekty",
          rationale: "Powinno zwrócić 403",
          enableModules: ["projects"],
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });

    // 5b. Security-excluded modules MUST be rejected with 422 FORBIDDEN_MODULE_TOGGLE (both enable & disable!)
    for (const excludedMod of TRESO_EXCLUDED_SECURITY_MODULES) {
      await expect(
        createPendingActionProposal({
          pool: appPool,
          ctx: ctxA,
          callerView: "all",
          proposalKind: "propose_workspace_modules",
          sourceMode: "assistant_llm",
          rawArgs: {
            title: `Włącz ${excludedMod}`,
            rationale: "Should fail security gate",
            enableModules: [excludedMod],
          },
        }),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "FORBIDDEN_MODULE_TOGGLE",
      });

      await expect(
        createPendingActionProposal({
          pool: appPool,
          ctx: ctxA,
          callerView: "all",
          proposalKind: "propose_workspace_modules",
          sourceMode: "assistant_llm",
          rawArgs: {
            title: `Wyłącz ${excludedMod}`,
            rationale: "Should fail security gate",
            disableModules: [excludedMod],
          },
        }),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "FORBIDDEN_MODULE_TOGGLE",
      });
    }

    // 5c. Enabling `asset_costs` while `investments_net_worth` is disabled auto-includes parent & discloses it!
    await setWorkspaceModules(ctxA, ["budgets", "ai_assistant"]);
    try {
      const enableDepProp = await createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_workspace_modules",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Włącz moduł kosztów majątku",
          rationale: "Śledzenie TCO samochodu",
          enableModules: ["asset_costs"],
        },
      });
      expect(enableDepProp.highImpact).toBe(true);
      expect(enableDepProp.destructiveHint).toBe(false);
      expect(enableDepProp.deterministicSummary?.cautionLevel).toBe("caution");
      assertSummaryHasNoRawUuids(enableDepProp.deterministicSummary);
      const payload = enableDepProp.actionPayload as {
        autoAddedParentModules?: string[];
      };
      expect(payload.autoAddedParentModules).toContain("investments_net_worth");
      // Disclosed on preview card!
      const summaryText = JSON.stringify(enableDepProp.deterministicSummary);
      expect(summaryText).toContain("investments_net_worth");

      // Member B trying to approve owner's workspace modules proposal MUST get 403!
      const memberApprove = await approveProposalHttp(memberB, enableDepProp.id);
      expect(memberApprove.statusCode).toBe(403);

      // Owner approves -> BOTH investments_net_worth AND asset_costs are now enabled
      const ownerApprove = await approveProposalHttp(ownerA, enableDepProp.id);
      expect(
        ownerApprove.statusCode,
        `ownerApprove failed: ${ownerApprove.body}`,
      ).toBe(200);

      const wsModRow = await adminPool.query<{ enabled_modules: string[] }>(
        `SELECT enabled_modules FROM public.workspaces WHERE id = $1::uuid`,
        [workspaceId],
      );
      expect(wsModRow.rows[0]!.enabled_modules).toContain("asset_costs");
      expect(wsModRow.rows[0]!.enabled_modules).toContain(
        "investments_net_worth",
      );

      // 5d. Disabling `investments_net_worth` while `asset_costs` is active WITHOUT listing `asset_costs` fails closed!
      await expect(
        createPendingActionProposal({
          pool: appPool,
          ctx: ctxA,
          callerView: "all",
          proposalKind: "propose_workspace_modules",
          sourceMode: "assistant_llm",
          rawArgs: {
            title: "Wyłącz inwestycje",
            rationale: "Powinno odrzucić z powodu aktywnego asset_costs",
            disableModules: ["investments_net_worth"],
          },
        }),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "MODULE_DEPENDENCY_CONFLICT",
      });

      // Disabling BOTH `investments_net_worth` and `asset_costs` succeeds cleanly!
      const disableBothProp = await createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_workspace_modules",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Wyłącz inwestycje i koszty majątku",
          rationale: "Uproszczenie przestrzeni roboczej",
          disableModules: ["investments_net_worth", "asset_costs"],
        },
      });
      expect(disableBothProp.destructiveHint).toBe(true);
      expect(disableBothProp.highImpact).toBe(true);
      expect(disableBothProp.deterministicSummary?.cautionLevel).toBe("caution");

      const disableApprove = await approveProposalHttp(
        ownerA,
        disableBothProp.id,
      );
      expect(disableApprove.statusCode).toBe(200);
      const wsAfterDisable = await adminPool.query<{
        enabled_modules: string[];
      }>(`SELECT enabled_modules FROM public.workspaces WHERE id = $1::uuid`, [
        workspaceId,
      ]);
      expect(wsAfterDisable.rows[0]!.enabled_modules).not.toContain(
        "investments_net_worth",
      );
      expect(wsAfterDisable.rows[0]!.enabled_modules).not.toContain(
        "asset_costs",
      );

      // 5e. Concurrent workspace preferences edit -> stale expectedRevision MUST return 409 REVISION_CONFLICT
      const staleModProp = await createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_workspace_modules",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Włącz projekty (stale revision test)",
          rationale: "Powinno zwrócić 409 po równoległej zmianie ustawień",
          enableModules: ["projects"],
        },
      });
      expect(staleModProp.destructiveHint).toBe(false);
      await setWorkspaceModules(ctxA, ["budgets", "goals", "ai_assistant"]);
      const staleModApprove = await approveProposalHttp(ownerA, staleModProp.id);
      expect(staleModApprove.statusCode).toBe(409);
      expect((staleModApprove.json() as { code?: string }).code).toBe(
        "REVISION_CONFLICT",
      );
    } finally {
      await setWorkspaceModules(ctxA, FULL_WAVE3_HOUSEHOLD_MODULES);
    }
  });

  // ===========================================================================
  // 6. Mode B Two-Tier Discovery: Round 0 <= 14 core tools, Round 1 dynamically mounts Wave 3 tools
  // ===========================================================================

  it("mounts Wave 3 tools dynamically via discover_treso_tools({ query: 'krypto' }) and { domain: 'wealth' } while keeping Round 0 <= 14 core tools", async () => {
    let round = 0;
    localResponder = async () => {
      round += 1;
      if (round === 1) {
        return {
          status: 200,
          body: makeResponsesToolCalls([
            {
              call_id: "call_disc_krypto",
              name: DISCOVER_TRESO_TOOLS_NAME,
              arguments: { query: "krypto" },
            },
            {
              call_id: "call_disc_wealth",
              name: DISCOVER_TRESO_TOOLS_NAME,
              arguments: { query: "portfel", domain: "wealth" },
            },
          ]),
        };
      }
      if (round === 2) {
        return {
          status: 200,
          body: makeResponsesToolCalls([
            {
              call_id: "call_w3_crypto",
              name: "propose_crypto_holding",
              arguments: {
                title: "Zakup 0.01 BTC przez czat",
                rationale: "Użytkownik zgłosił zakup BTC",
                symbol: "BTC",
                chain: "bitcoin",
                tradeKind: "buy",
                quantityAtoms: "1000000",
                quantityScale: 8,
                costBasisMinor: "360000",
                costBasisCurrency: "PLN",
                acquiredAt: "2026-06-15T09:00:00Z",
              },
            },
            {
              call_id: "call_w3_list_pf",
              name: "list_portfolios",
              arguments: { instrumentQuery: "VWCE" },
            },
          ]),
        };
      }
      return {
        status: 200,
        body: makeResponsesMessage(
          "Przygotowałem propozycję dodania pozycji BTC i sprawdziłem Twoje portfele.",
        ),
      };
    };

    const queryRes = await app.inject({
      method: "POST",
      url: "/api/v1/assistant/query",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "content-type": "application/json",
      },
      payload: {
        prompt: "Dodaj 0.01 BTC do mojego portfela krypto i pokaż portfele VWCE",
        view: "all",
      },
    });
    expect(queryRes.statusCode, `queryRes failed: ${queryRes.body}`).toBe(200);
    const body = queryRes.json() as {
      toolCallsUsed: string[];
      proposalsCreated: Array<{ proposalKind: string }>;
    };

    expect(capturedBodies).toHaveLength(3);
    const round0Tools = (
      capturedBodies[0]!.tools as Array<{ name: string }>
    ).map((t) => t.name);
    expect(round0Tools.length).toBeLessThanOrEqual(14);
    expect(round0Tools).toContain(DISCOVER_TRESO_TOOLS_NAME);
    expect(round0Tools).not.toContain("propose_crypto_holding");
    expect(round0Tools).not.toContain("list_portfolios");

    const round1Tools = (
      capturedBodies[1]!.tools as Array<{ name: string }>
    ).map((t) => t.name);
    expect(round1Tools).toContain("propose_crypto_holding");
    expect(round1Tools).toContain("list_portfolios");

    expect(body.toolCallsUsed).toContain("propose_crypto_holding");
    expect(body.toolCallsUsed).toContain("list_portfolios");
    expect(body.proposalsCreated).toHaveLength(1);
    expect(body.proposalsCreated[0]!.proposalKind).toBe(
      "propose_crypto_holding",
    );

    // Ensure card secret rejection works in Wave 3 too
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_property_asset",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Asset z numerem karty",
          rationale: `Karta ${SECRET_RAW_PAN}`,
          assetKind: "vehicle",
          name: "Auto testowe",
          currency: "PLN",
          acquiredOn: "2026-06-15",
          acquisitionCostMinor: "5000000",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "CARD_SECRET_FORBIDDEN" });

    expect(ownerPrivateScope.scope_id).toBeTruthy();
    expect(ownerPrivatePlnAccId).toBeTruthy();
    expect(memberBPrivatePlnAccId).toBeTruthy();
    expect(memberBPrivatePropertyId).toBeTruthy();
    expect(memberBPrivateRuleId).toBeTruthy();
  });

  // ===========================================================================
  // 7. Review Hardening Regressions: goal archive/unarchive, asset_cost Mode A merge & archived asset,
  //    portfolio_trade jsonSchema completeness, crypto paired fields, rule matchField-only update
  // ===========================================================================

  it("covers review hardening: goal archive/unarchive concurrency, asset_cost Mode A merge + archived asset rejection, portfolio_trade jsonSchema, crypto fee/cost pairs, and rule matchField-only update", async () => {
    // 7a. propose_portfolio_trade LLM jsonSchema includes instrument, splitRatioN, splitRatioD
    const tradeProps = (
      REGISTERED_ACTION_METADATA.propose_portfolio_trade.jsonSchema as {
        properties: Record<string, unknown>;
      }
    ).properties;
    expect(tradeProps).toHaveProperty("instrument");
    expect(tradeProps).toHaveProperty("splitRatioN");
    expect(tradeProps).toHaveProperty("splitRatioD");

    // 7b. propose_goal_update archive + unarchive + stale 409 REVISION_CONFLICT on both
    const archGoal = await withScope(
      ctxA,
      (tx) =>
        createGoal(tx, ctxA, {
          name: "Cel Archiwum Test",
          targetMinor: "500000",
          currency: "PLN",
          visibility: "shared",
        }),
      { pool: appPool },
    );

    const archiveProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_goal_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Archiwizuj cel",
        rationale: "Cel nieaktualny",
        goalId: archGoal.id,
        archived: true,
      },
    });
    const staleArchiveProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_goal_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Konkurencyjna archiwizacja",
        rationale: "Powinna dostać 409",
        goalId: archGoal.id,
        archived: true,
      },
    });
    const archiveOk = await approveProposalHttp(ownerA, archiveProp.id);
    expect(archiveOk.statusCode, `archiveOk failed: ${archiveOk.body}`).toBe(
      200,
    );
    const archivedCheck = await adminPool.query<{ archived_at: Date | null }>(
      `SELECT archived_at FROM public.goals WHERE id = $1::uuid`,
      [archGoal.id],
    );
    expect(archivedCheck.rows[0]!.archived_at).not.toBeNull();

    const archiveStaleRes = await approveProposalHttp(
      ownerA,
      staleArchiveProp.id,
    );
    expect(archiveStaleRes.statusCode).toBe(409);
    expect((archiveStaleRes.json() as { code?: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    // Unarchive via propose_goal_update (canonical accounts -> goals lock order + 409 on stale revision)
    const unarchiveProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_goal_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Przywróć cel",
        rationale: "Wznowienie oszczędzania",
        goalId: archGoal.id,
        archived: false,
      },
    });
    const staleUnarchiveProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_goal_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Konkurencyjne przywrócenie celu",
        rationale: "Powinno dostać 409",
        goalId: archGoal.id,
        archived: false,
      },
    });
    const unarchiveOk = await approveProposalHttp(ownerA, unarchiveProp.id);
    expect(
      unarchiveOk.statusCode,
      `unarchiveOk failed: ${unarchiveOk.body}`,
    ).toBe(200);
    const unarchivedCheck = await adminPool.query<{ archived_at: Date | null }>(
      `SELECT archived_at FROM public.goals WHERE id = $1::uuid`,
      [archGoal.id],
    );
    expect(unarchivedCheck.rows[0]!.archived_at).toBeNull();

    const unarchiveStaleRes = await approveProposalHttp(
      ownerA,
      staleUnarchiveProp.id,
    );
    expect(unarchiveStaleRes.statusCode).toBe(409);
    expect((unarchiveStaleRes.json() as { code?: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    // 7c. propose_asset_cost Mode A preserves pre-existing split asset_cost_parts AND rejects archived asset on execute
    const { splitTxId, split1Id, split2Id, secondVehicleId, archivedVehicleId } =
      await withScope(
        ctxA,
        async (tx) => {
          const p2 = await tx.client.query<{ id: string }>(
            `INSERT INTO public.properties (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_kind, name, currency, acquired_on, acquisition_cost_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'vehicle', 'Honda Civic', 'PLN', '2025-01-01', 9000000)
             RETURNING id`,
            [
              sharedScope.workspace_id,
              sharedScope.scope_id,
              sharedScope.owner_user_id,
            ],
          );
          const pArch = await tx.client.query<{ id: string }>(
            `INSERT INTO public.properties (
               workspace_id, scope_id, owner_user_id, visibility,
               asset_kind, name, currency, acquired_on, acquisition_cost_minor, archived_at
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'vehicle', 'Archived Car', 'PLN', '2020-01-01', 5000000, now())
             RETURNING id`,
            [
              sharedScope.workspace_id,
              sharedScope.scope_id,
              sharedScope.owner_user_id,
            ],
          );
          const created = await createTransaction(tx, ctxA, {
            accountId: sharedPlnAccId,
            bookedOn: "2026-06-14",
            amountMinor: "-40000",
            payee: "Warsztat Multi",
            title: "Serwis obu aut",
            splits: [
              {
                categoryId: sharedCategoryId,
                amountMinor: "-20000",
                note: "Skoda",
              },
              {
                categoryId: sharedCategoryId,
                amountMinor: "-20000",
                note: "Honda",
              },
            ],
          });
          return {
            splitTxId: created.id,
            split1Id: created.splits[0]!.id,
            split2Id: created.splits[1]!.id,
            secondVehicleId: p2.rows[0]!.id,
            archivedVehicleId: pArch.rows[0]!.id,
          };
        },
        { pool: appPool },
      );

    // Link split 1 to Skoda first
    const part1Prop = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_asset_cost",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Część 1 dla Skody",
        rationale: "Split 1 serwis",
        assetId: sharedVehicleId,
        kind: "service",
        transactionId: splitTxId,
        splitId: split1Id,
        amountMinor: "20000",
      },
    });
    const part1Approve = await approveProposalHttp(ownerA, part1Prop.id);
    expect(
      part1Approve.statusCode,
      `part1Approve failed: ${part1Approve.body}`,
    ).toBe(200);

    // Link split 2 to Honda -> MUST preserve Skoda's split 1 allocation!
    const part2Prop = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_asset_cost",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Część 2 dla Hondy",
        rationale: "Split 2 serwis",
        assetId: secondVehicleId,
        kind: "tires",
        transactionId: splitTxId,
        splitId: split2Id,
        amountMinor: "20000",
      },
    });
    const part2Approve = await approveProposalHttp(ownerA, part2Prop.id);
    expect(
      part2Approve.statusCode,
      `part2Approve failed: ${part2Approve.body}`,
    ).toBe(200);

    const preservedParts = await adminPool.query<{
      asset_id: string;
      split_id: string | null;
      minor: string;
    }>(
      `SELECT asset_id, split_id, minor::text AS minor
       FROM public.asset_cost_parts
       WHERE transaction_id = $1::uuid
       ORDER BY created_at ASC`,
      [splitTxId],
    );
    expect(preservedParts.rows).toHaveLength(2);
    expect(preservedParts.rows.map((r) => r.asset_id).sort()).toEqual(
      [sharedVehicleId, secondVehicleId].sort(),
    );

    // Overriding assetId to an archived asset on approve MUST fail with 422 ASSET_ARCHIVED!
    const archivedOverrideProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_asset_cost",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Koszt z nadpisaniem na archiwalne auto",
        rationale: "Test walidacji archiwalnego majątku",
        assetId: sharedVehicleId,
        kind: "fuel",
        accountId: sharedPlnAccId,
        bookedOn: "2026-06-15",
        amountMinor: "5000",
        currency: "PLN",
      },
    });
    const archOverrideRes = await approveProposalHttp(
      ownerA,
      archivedOverrideProp.id,
      { overrides: { assetId: archivedVehicleId } },
    );
    expect(archOverrideRes.statusCode).toBe(422);
    expect((archOverrideRes.json() as { code?: string }).code).toBe(
      "ASSET_ARCHIVED",
    );

    // 7d. propose_crypto_holding paired-field validation (feeMinor/feeCurrency on create AND costBasis/fee on override)
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_crypto_holding",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Krypto z niepełną prowizją",
          rationale: "Brak waluty prowizji",
          symbol: "ETH",
          chain: "ethereum",
          quantityAtoms: "100000000000000000",
          quantityScale: 18,
          feeMinor: "500",
          acquiredAt: "2026-06-15T10:00:00Z",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422 });

    const cryptoPairProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_crypto_holding",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "ETH bez costBasis",
        rationale: "Test walidacji par po override",
        symbol: "ETH",
        chain: "ethereum",
        quantityAtoms: "100000000000000000",
        quantityScale: 18,
        acquiredAt: "2026-06-15T10:00:00Z",
      },
    });
    const halfPairOverride = await approveProposalHttp(
      ownerA,
      cryptoPairProp.id,
      { overrides: { costBasisMinor: "120000" } },
    );
    expect(halfPairOverride.statusCode).toBe(422);

    // 7e. propose_rule_update matchField-only update preserves existing pattern & updates filters
    const matchFieldRule = await withScope(
      ctxA,
      (tx) =>
        createRuleApi(tx, ctxA, {
          name: "BP -> Auto",
          priority: 130,
          filters: { payee: "BP Station" },
          categoryId: sharedCategoryId,
          visibility: "shared",
        }),
      { pool: appPool },
    );
    const matchFieldProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_rule_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Zmień pole dopasowania reguły BP na title",
        rationale: "Dopasuj po tytule przelewu zachowując wzorzec",
        ruleId: matchFieldRule.id,
        matchField: "title",
      },
    });
    const matchFieldApprove = await approveProposalHttp(
      ownerA,
      matchFieldProp.id,
    );
    expect(
      matchFieldApprove.statusCode,
      `matchFieldApprove failed: ${matchFieldApprove.body}`,
    ).toBe(200);
    const updatedRuleRow = await adminPool.query<{
      filters: Record<string, unknown>;
    }>(`SELECT filters FROM public.rules WHERE id = $1::uuid`, [
      matchFieldRule.id,
    ]);
    expect(updatedRuleRow.rows[0]!.filters).toEqual({ title: "BP Station" });
  });

  // ===========================================================================
  // 8. Final Fix Wave Hardening: C3 (rule filter preservation), I5 (goal edit+archive lock order), I11 (asset_cost Mode A split_id lookup)
  // ===========================================================================

  it("preserves compound regex & non-text rule filters on propose_rule_update (C3), handles combined goal edits+archive with canonical lock order (I5), and returns exact split part IDs on propose_asset_cost Mode A (I11)", async () => {
    // --- C3a: untouched confirmation of name-only & enabled-only propose_rule_update preserves compound regex + accountId + minAmountMinor verbatim ---
    const compoundRule = await withScope(
      ctxA,
      (tx) =>
        createRuleApi(tx, ctxA, {
          name: "Compound Regex Fuel",
          priority: 90,
          filters: {
            regex: "^(?:ORLEN|BP)\\s+#\\d+",
            regexField: "payee",
            accountId: sharedPlnAccId,
            minAmountMinor: "-50000",
            maxAmountMinor: "-1000",
          },
          categoryId: sharedCategoryId,
          visibility: "shared",
        }),
      { pool: appPool },
    );

    const nameOnlyProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_rule_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Rename compound rule",
        rationale: "Name-only update must keep every filter predicate intact",
        ruleId: compoundRule.id,
        name: "Compound Regex Fuel v2",
      },
    });
    const nameOnlyApprove = await approveProposalHttp(ownerA, nameOnlyProp.id);
    expect(nameOnlyApprove.statusCode, nameOnlyApprove.body).toBe(200);

    const afterNameOnly = await adminPool.query<{
      name: string;
      filters: Record<string, unknown>;
    }>(`SELECT name, filters FROM public.rules WHERE id = $1::uuid`, [
      compoundRule.id,
    ]);
    expect(afterNameOnly.rows[0]!.name).toBe("Compound Regex Fuel v2");
    expect(afterNameOnly.rows[0]!.filters).toEqual({
      regex: "^(?:ORLEN|BP)\\s+#\\d+",
      regexField: "payee",
      accountId: sharedPlnAccId,
      minAmountMinor: "-50000",
      maxAmountMinor: "-1000",
    });

    // Enabled-only update ALSO preserves all compound predicates verbatim
    const enabledOnlyProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_rule_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Disable compound rule",
        rationale: "Toggle enabled only",
        ruleId: compoundRule.id,
        enabled: false,
      },
    });
    const enabledOnlyApprove = await approveProposalHttp(
      ownerA,
      enabledOnlyProp.id,
    );
    expect(enabledOnlyApprove.statusCode, enabledOnlyApprove.body).toBe(200);
    const afterEnabledOnly = await adminPool.query<{
      enabled: boolean;
      filters: Record<string, unknown>;
    }>(`SELECT enabled, filters FROM public.rules WHERE id = $1::uuid`, [
      compoundRule.id,
    ]);
    expect(afterEnabledOnly.rows[0]!.enabled).toBe(false);
    expect(afterEnabledOnly.rows[0]!.filters).toEqual({
      regex: "^(?:ORLEN|BP)\\s+#\\d+",
      regexField: "payee",
      accountId: sharedPlnAccId,
      minAmountMinor: "-50000",
      maxAmountMinor: "-1000",
    });

    // Explicit pattern update preserves non-text predicates (accountId, minAmountMinor, maxAmountMinor) AND discloses regex->literal in diffRows
    const patternReplaceProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_rule_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Replace regex with literal payee",
        rationale: "Simplify pattern while preserving amount and account filters",
        ruleId: compoundRule.id,
        pattern: "ORLEN",
        matchField: "payee",
      },
    });
    expect(
      patternReplaceProp.deterministicSummary?.diffRows?.some(
        (r) => r.field === "filterMode",
      ),
    ).toBe(true);
    const patternReplaceApprove = await approveProposalHttp(
      ownerA,
      patternReplaceProp.id,
    );
    expect(patternReplaceApprove.statusCode, patternReplaceApprove.body).toBe(200);
    const afterPatternReplace = await adminPool.query<{
      filters: Record<string, unknown>;
    }>(`SELECT filters FROM public.rules WHERE id = $1::uuid`, [
      compoundRule.id,
    ]);
    expect(afterPatternReplace.rows[0]!.filters).toEqual({
      payee: "ORLEN",
      accountId: sharedPlnAccId,
      minAmountMinor: "-50000",
      maxAmountMinor: "-1000",
    });

    // --- C3b: rule with ZERO text predicates (accountId + minAmountMinor only) confirms cleanly ---
    const nonTextRule = await withScope(
      ctxA,
      (tx) =>
        createRuleApi(tx, ctxA, {
          name: "Large Account Outflow",
          priority: 140,
          filters: {
            accountId: sharedPlnAccId,
            minAmountMinor: "-200000",
          },
          categoryId: sharedCategoryId,
          visibility: "shared",
        }),
      { pool: appPool },
    );
    const nonTextProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_rule_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Disable non-text rule",
        rationale: "Confirm zero-text rule without breaking filters",
        ruleId: nonTextRule.id,
        enabled: false,
      },
    });
    const nonTextApprove = await approveProposalHttp(ownerA, nonTextProp.id);
    expect(nonTextApprove.statusCode, nonTextApprove.body).toBe(200);
    const afterNonText = await adminPool.query<{
      enabled: boolean;
      filters: Record<string, unknown>;
    }>(`SELECT enabled, filters FROM public.rules WHERE id = $1::uuid`, [
      nonTextRule.id,
    ]);
    expect(afterNonText.rows[0]!.enabled).toBe(false);
    expect(afterNonText.rows[0]!.filters).toEqual({
      accountId: sharedPlnAccId,
      minAmountMinor: "-200000",
    });

    // --- I5: combined propose_goal_update changing targetMinor + archived: true succeeds cleanly under canonical account-before-goal lock order ---
    const combinedGoal = await withScope(
      ctxA,
      (tx) =>
        createGoal(tx, ctxA, {
          name: "Combined Edit Archive Goal",
          targetMinor: "500000",
          currency: "PLN",
          targetOn: "2027-01-01",
          visibility: "shared",
        }),
      { pool: appPool },
    );
    const combinedGoalProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_goal_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Update target and archive goal",
        rationale: "Combined field edit + archival under canonical lock order",
        goalId: combinedGoal.id,
        targetMinor: "750000",
        archived: true,
      },
    });
    const combinedGoalApprove = await approveProposalHttp(
      ownerA,
      combinedGoalProp.id,
    );
    expect(combinedGoalApprove.statusCode, combinedGoalApprove.body).toBe(200);
    const archivedGoalRow = await adminPool.query<{
      target_minor: string;
      archived_at: Date | string | null;
    }>(
      `SELECT target_minor::text AS target_minor, archived_at
       FROM public.goals WHERE id = $1::uuid`,
      [combinedGoal.id],
    );
    expect(archivedGoalRow.rows[0]!.target_minor).toBe("750000");
    expect(archivedGoalRow.rows[0]!.archived_at).not.toBeNull();

    // --- I11: propose_asset_cost Mode A two splits on SAME transaction linked to SAME asset return exact distinct appliedResourceIds ---
    const sameAssetSplitTx = await withScope(
      ctxA,
      (tx) =>
        createTransaction(tx, ctxA, {
          accountId: sharedPlnAccId,
          bookedOn: "2026-06-15",
          amountMinor: "-30000",
          payee: "Multi-Part Car Invoice",
          title: "Fuel + Wash on same invoice",
          splits: [
            {
              categoryId: sharedCategoryId,
              amountMinor: "-20000",
              note: "Fuel part",
            },
            {
              categoryId: sharedCategoryId,
              amountMinor: "-10000",
              note: "Wash part",
            },
          ],
        }),
      { pool: appPool },
    );
    const s1 = sameAssetSplitTx.splits[0]!.id;
    const s2 = sameAssetSplitTx.splits[1]!.id;

    const acProp1 = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_asset_cost",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Skoda fuel split",
        rationale: "Split 1 to Skoda",
        assetId: sharedVehicleId,
        kind: "fuel",
        transactionId: sameAssetSplitTx.id,
        splitId: s1,
        amountMinor: "20000",
      },
    });
    const acApprove1 = await approveProposalHttp(ownerA, acProp1.id);
    expect(acApprove1.statusCode, acApprove1.body).toBe(200);
    const id1 = (acApprove1.json() as { appliedResourceId: Id })
      .appliedResourceId;

    const acProp2 = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_asset_cost",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Skoda wash split",
        rationale: "Split 2 to Skoda",
        assetId: sharedVehicleId,
        kind: "wash_other",
        transactionId: sameAssetSplitTx.id,
        splitId: s2,
        amountMinor: "10000",
      },
    });
    const acApprove2 = await approveProposalHttp(ownerA, acProp2.id);
    expect(acApprove2.statusCode, acApprove2.body).toBe(200);
    const id2 = (acApprove2.json() as { appliedResourceId: Id })
      .appliedResourceId;

    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id2).not.toBe(id1);

    const exactPart2 = await adminPool.query<{
      id: string;
      split_id: string | null;
      kind: string;
    }>(
      `SELECT id, split_id, kind FROM public.asset_cost_parts WHERE id = $1::uuid`,
      [id2],
    );
    expect(exactPart2.rows[0]).toEqual({
      id: id2,
      split_id: s2,
      kind: "wash_other",
    });
  });
});
