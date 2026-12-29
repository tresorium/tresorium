import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAccount, updateAccount } from "../../apps/api/src/accounts.js";
import { createContract, updateContract } from "../../apps/api/src/contracts.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
} from "../../apps/api/src/documents/store.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { patchInboxEvent } from "../../apps/api/src/inboxBookings.js";
import { saveMethod } from "../../apps/api/src/methods.js";
import { createCategoryApi } from "../../apps/api/src/rules.js";
import { buildServer } from "../../apps/api/src/server.js";
import {
  createSubscription,
  updateSubscription,
} from "../../apps/api/src/subscriptions.js";
import { createTransaction } from "../../apps/api/src/transactions.js";
import { createPendingActionProposal } from "../../apps/api/src/treso/actionRegistry.js";
import { executeContextReadTool } from "../../apps/api/src/treso/contextReadTools.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  AiProposalDtoSchema,
  ApproveAiProposalResponseSchema,
} from "../../packages/contracts/src/http.js";
import {
  ASSISTANT_CONTEXT_READ_TOOL_DEFINITIONS,
  ASSISTANT_CONTEXT_READ_TOOL_NAMES,
  buildSessionOpenAiToolSpecs,
  READONLY_AI_TOOL_NAMES,
  REGISTERED_ACTION_METADATA,
  searchDiscoverableTools,
  TRESO_CORE_LLM_ACTION_TOOLS,
  TRESO_CORE_LLM_READ_TOOLS,
  WAVE2_TRESO_PROPOSAL_KINDS,
  setEnabledModules,
} from "../../packages/core/src/index.js";
import type { Ctx, Day, Id, Scope } from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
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

describe("Plan C Task 1 · Wave 2 Context Read Tools & 12 Action Registry Handlers", () => {
  const origin = "http://localhost:3391";
  const fixedToday: Day = "2026-06-15";
  const keyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
    authKey: crypto.randomBytes(32),
  });

  const FULL_WAVE2_MODULES = [
    "budgets",
    "goals",
    "subscriptions_cards",
    "receipts_invoices",
    "investments_net_worth",
    "household",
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

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;
  let workspaceId: Id;
  let ctxA: Ctx;
  let ctxB: Ctx;
  let ctxC: Ctx;

  let sharedScope: Scope;
  let ownerPrivateScope: Scope;
  let memberBPrivateScope: Scope;

  let sharedPlnAccId: Id;
  let ownerPrivatePlnAccId: Id;
  let ownerPrivateEurAccId: Id;
  let memberBPrivatePlnAccId: Id;
  let sharedCategoryId: Id;
  let ownerPrivateCategoryId: Id;
  let ownerSharedPaymentMethodId: Id;
  let memberBPrivatePaymentMethodId: Id;
  let ownerInboxAliasPlnId: Id;
  let ownerInboxAliasEurId: Id;
  let memberBInboxAliasId: Id;

  const SECRET_B_METHOD_LABEL = "B_PRIV_CARD_SENTINEL_8201";
  const SECRET_B_INBOX_MERCHANT = "B_PRIV_INBOX_MERCHANT_8202";
  const SECRET_RAW_PAN = "4532015112830366";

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
    const email = `treso-w2-${name.toLowerCase().replace(/\s+/g, "-")}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `TresoW2Pass!-${crypto.randomBytes(6).toString("hex")}`;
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
        await setEnabledModules(tx, [...keys]);
      },
      { pool: appPool },
    );
  }

  async function seedInboxEvent(params: {
    readonly ctx: Ctx;
    readonly scope: Scope;
    readonly aliasId: Id;
    readonly amountMinor: string;
    readonly currency: string;
    readonly merchant: string;
    readonly occurredAt?: string;
  }): Promise<{ readonly id: Id; readonly revision: string }> {
    return withScope(
      params.ctx,
      async (tx) => {
        const extId = `w2-evt-${crypto.randomBytes(6).toString("hex")}`;
        const res = await tx.client.query<{ id: string; revision: string }>(
          `INSERT INTO public.inbox_events (
             workspace_id, scope_id, owner_user_id, visibility,
             alias_id, source, external_event_id, ingestion_digest,
             amount_minor, currency, occurred_at, merchant, state, expires_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, 'android_notification', $5::text, $6::text,
             $7::bigint, $8::text, $9::timestamptz, $10::text, 'pending', now() + interval '30 days'
           )
           RETURNING id, revision::text AS revision`,
          [
            params.scope.workspace_id,
            params.scope.scope_id,
            params.scope.owner_user_id,
            params.aliasId,
            extId,
            crypto.createHash("sha256").update(extId).digest("hex"),
            params.amountMinor,
            params.currency,
            params.occurredAt ?? "2026-06-14T10:15:00Z",
            params.merchant,
          ],
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
  }

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-treso-w2-"));
    storageDir = path.join(tmpRoot, "docs");
    bufferDir = path.join(tmpRoot, "buf");
    await fs.mkdir(storageDir, { recursive: true });
    await fs.mkdir(bufferDir, { recursive: true });
    storage = createDiskStorageBackend(storageDir);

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
        path: /\/api\/exchangerates\/rates\/A\/EUR\/2026-06-1[0-5]\/\?format=json/i,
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
              effectiveDate: "2026-06-14",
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

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Wave 2 Household",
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

    await setWorkspaceModules(FULL_WAVE2_MODULES);

    // Seed cached EUR->PLN FX rate for deterministic offline FX
    await upsertMarketQuote(workerPool, {
      instrument: "EUR/PLN",
      currency: "PLN",
      value: { n: 430n, d: 100n },
      at: "2026-06-14T00:00:00Z",
      effectiveDay: "2026-06-14",
      tableNumber: "114/A/NBP/2026",
      source: "nbp:a",
      basis: "fixing",
    });

    await withScope(
      ctxA,
      async (tx) => {
        const sAcc = await createAccount(tx, ctxA, {
          name: "Shared Main PLN",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "500000",
          openingBalanceOn: "2026-01-01",
        });
        sharedPlnAccId = sAcc.id;
        sharedScope = {
          workspace_id: workspaceId,
          scope_id: sAcc.scopeId,
          owner_user_id: sAcc.ownerUserId,
          visibility: "shared",
        };

        const pAcc = await createAccount(tx, ctxA, {
          name: "Owner Private PLN",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "250000",
          openingBalanceOn: "2026-01-01",
        });
        ownerPrivatePlnAccId = pAcc.id;
        ownerPrivateScope = {
          workspace_id: workspaceId,
          scope_id: pAcc.scopeId,
          owner_user_id: pAcc.ownerUserId,
          visibility: "private",
        };

        const pEurAcc = await createAccount(tx, ctxA, {
          name: "Owner Private EUR",
          kind: "checking",
          currency: "EUR",
          visibility: "private",
          openingBalanceMinor: "100000",
          openingBalanceOn: "2026-01-01",
        });
        ownerPrivateEurAccId = pEurAcc.id;

        const sCat = await createCategoryApi(tx, ctxA, {
          name: "Zakupy domowe",
          kind: "expense",
          visibility: "shared",
        });
        sharedCategoryId = sCat.id;

        const pCat = await createCategoryApi(tx, ctxA, {
          name: "Kawa prywatna",
          kind: "expense",
          visibility: "private",
        });
        ownerPrivateCategoryId = pCat.id;

        ownerSharedPaymentMethodId = await saveMethod(tx, {
          label: "Shared Visa Gold",
          accountId: sharedPlnAccId,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "4242",
          expiryMonth: "2028-12",
        });

        const aliasPln = await tx.client.query<{ id: string }>(
          `INSERT INTO public.inbox_aliases (
             workspace_id, scope_id, owner_user_id, visibility, alias, account_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'owner-pln-card', $4::uuid)
           RETURNING id`,
          [
            ownerPrivateScope.workspace_id,
            ownerPrivateScope.scope_id,
            ownerPrivateScope.owner_user_id,
            ownerPrivatePlnAccId,
          ],
        );
        ownerInboxAliasPlnId = aliasPln.rows[0]!.id;

        const aliasEur = await tx.client.query<{ id: string }>(
          `INSERT INTO public.inbox_aliases (
             workspace_id, scope_id, owner_user_id, visibility, alias, account_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'owner-eur-card', $4::uuid)
           RETURNING id`,
          [
            ownerPrivateScope.workspace_id,
            ownerPrivateScope.scope_id,
            ownerPrivateScope.owner_user_id,
            ownerPrivateEurAccId,
          ],
        );
        ownerInboxAliasEurId = aliasEur.rows[0]!.id;
      },
      { pool: appPool },
    );

    // Seed Member B private payment method + private inbox event (RLS isolation sentinels)
    await withScope(
      ctxB,
      async (tx) => {
        const bAcc = await createAccount(tx, ctxB, {
          name: "Member B Private PLN",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "120000",
          openingBalanceOn: "2026-01-01",
        });
        memberBPrivatePlnAccId = bAcc.id;
        memberBPrivateScope = {
          workspace_id: workspaceId,
          scope_id: bAcc.scopeId,
          owner_user_id: bAcc.ownerUserId,
          visibility: "private",
        };

        memberBPrivatePaymentMethodId = await saveMethod(tx, {
          label: SECRET_B_METHOD_LABEL,
          accountId: memberBPrivatePlnAccId,
          kind: "virtual",
          ownerId: memberB.userId,
          last4: "9876",
          expiryMonth: "2027-09",
        });

        const bAlias = await tx.client.query<{ id: string }>(
          `INSERT INTO public.inbox_aliases (
             workspace_id, scope_id, owner_user_id, visibility, alias, account_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'member-b-card', $4::uuid)
           RETURNING id`,
          [
            memberBPrivateScope.workspace_id,
            memberBPrivateScope.scope_id,
            memberBPrivateScope.owner_user_id,
            memberBPrivatePlnAccId,
          ],
        );
        memberBInboxAliasId = bAlias.rows[0]!.id;
      },
      { pool: appPool },
    );

    await seedInboxEvent({
      ctx: ctxB,
      scope: memberBPrivateScope,
      aliasId: memberBInboxAliasId,
      amountMinor: "-8899",
      currency: "PLN",
      merchant: SECRET_B_INBOX_MERCHANT,
    });
  }, 60_000);

  beforeEach(async () => {
    clearInFlightQuoteState();
    await setWorkspaceModules(FULL_WAVE2_MODULES);
  });

  afterAll(async () => {
    await app?.close();
    await mockAgent?.close();
    await db?.cleanup();
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  // ===========================================================================
  // 1. Two New Context Read Tools: list_payment_methods & list_inbox_events
  // ===========================================================================

  it("registers list_payment_methods and list_inbox_events as session-only context tools (never on /api/v1/mcp) with FORCE RLS, secret masking & module gates", async () => {
    expect(ASSISTANT_CONTEXT_READ_TOOL_NAMES).toContain("list_payment_methods");
    expect(ASSISTANT_CONTEXT_READ_TOOL_NAMES).toContain("list_inbox_events");
    expect(ASSISTANT_CONTEXT_READ_TOOL_NAMES.length).toBeGreaterThanOrEqual(12);

    // External MCP must remain strictly 21 read-only tools!
    expect(READONLY_AI_TOOL_NAMES).toHaveLength(21);
    expect(READONLY_AI_TOOL_NAMES as readonly string[]).not.toContain(
      "list_payment_methods",
    );
    expect(READONLY_AI_TOOL_NAMES as readonly string[]).not.toContain(
      "list_inbox_events",
    );
    for (const kind of WAVE2_TRESO_PROPOSAL_KINDS) {
      expect(READONLY_AI_TOOL_NAMES as readonly string[]).not.toContain(kind);
    }

    // Core Round 0 LLM tool set stays strictly unchanged (6 read + 6 action = 12)
    expect(TRESO_CORE_LLM_READ_TOOLS).toHaveLength(6);
    expect(TRESO_CORE_LLM_ACTION_TOOLS).toHaveLength(6);

    // Wave 2 context tools & Wave 2 action tools are discoverable via searchDiscoverableTools + buildSessionOpenAiToolSpecs
    const catalog = [
      ...ASSISTANT_CONTEXT_READ_TOOL_NAMES.map((name) => {
        const def = ASSISTANT_CONTEXT_READ_TOOL_DEFINITIONS[name];
        return {
          name: def.name,
          title: def.title,
          description: def.description,
          domain: def.domain,
          readOnly: true,
          keywords: def.keywords,
        };
      }),
      ...WAVE2_TRESO_PROPOSAL_KINDS.map((kind) => {
        const meta = REGISTERED_ACTION_METADATA[kind];
        return {
          name: meta.kind,
          title: meta.llmToolTitle,
          description: meta.llmToolDescription,
          domain: meta.domain,
          readOnly: false,
          keywords: meta.keywords,
        };
      }),
    ];
    const discoveredSub = searchDiscoverableTools("subskrypcja netflix", "planning", catalog, 8);
    expect(discoveredSub.map((e) => e.name)).toContain("propose_subscription");
    const discoveredInbox = searchDiscoverableTools("skrzynka inbox", "ledger", catalog, 8);
    expect(discoveredInbox.map((e) => e.name)).toContain("list_inbox_events");
    expect(discoveredInbox.map((e) => e.name)).toContain("propose_inbox_book");
    const specs = buildSessionOpenAiToolSpecs([
      "list_payment_methods",
      "list_inbox_events",
      ...WAVE2_TRESO_PROPOSAL_KINDS,
    ]);
    expect(specs).toHaveLength(14);

    // Seed an Owner A inbox event containing a raw PAN to verify masking
    await seedInboxEvent({
      ctx: ctxA,
      scope: ownerPrivateScope,
      aliasId: ownerInboxAliasPlnId,
      amountMinor: "-4599",
      currency: "PLN",
      merchant: `Cafe PAN ${SECRET_RAW_PAN}`,
    });

    // Execute list_payment_methods as Owner A: sees shared card, NEVER Member B private card
    const pmRes = (await executeContextReadTool(
      appPool,
      ctxA,
      "list_payment_methods",
      { view: "all" },
      { pinnedView: "all" },
    )) as {
      paymentMethods: Array<{ id: string; label: string }>;
    };
    const pmJson = JSON.stringify(pmRes);
    expect(pmRes.paymentMethods.some((m) => m.id === ownerSharedPaymentMethodId)).toBe(
      true,
    );
    expect(pmJson).not.toContain(SECRET_B_METHOD_LABEL);
    expect(pmJson).not.toContain(memberBPrivatePaymentMethodId);

    // Execute list_inbox_events as Owner A: sees masked Owner A event, NEVER Member B event
    const inboxRes = (await executeContextReadTool(
      appPool,
      ctxA,
      "list_inbox_events",
      { state: "pending" },
      { pinnedView: "all" },
    )) as {
      events: Array<{ id: string; merchant: string }>;
    };
    const inboxJson = JSON.stringify(inboxRes);
    expect(inboxRes.events.length).toBeGreaterThanOrEqual(1);
    expect(inboxJson).not.toContain(SECRET_B_INBOX_MERCHANT);
    expect(inboxJson).not.toContain(SECRET_RAW_PAN);

    // Module gates: disabling subscriptions_cards blocks list_payment_methods; disabling inbox blocks list_inbox_events
    await setWorkspaceModules(["ai_assistant", "inbox"]);
    await expect(
      executeContextReadTool(
        appPool,
        ctxA,
        "list_payment_methods",
        {},
        { pinnedView: "all" },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });

    await setWorkspaceModules(["ai_assistant", "subscriptions_cards"]);
    await expect(
      executeContextReadTool(
        appPool,
        ctxA,
        "list_inbox_events",
        {},
        { pinnedView: "all" },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });
  });

  // ===========================================================================
  // 2. Ledger Foundations: propose_account, propose_account_archive, propose_category, propose_tag
  // ===========================================================================

  it("handles propose_account, propose_account_archive (with caution & 409 REVISION_CONFLICT), propose_category, and propose_tag", async () => {
    // 2a. propose_account
    const accProposal = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_account",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Nowe konto oszczędnościowe",
        rationale: "Użytkownik poprosił o nowe konto oszczędnościowe w PLN.",
        name: "Konto wakacyjne",
        kind: "savings",
        currency: "PLN",
        openingBalanceMinor: "100000",
        openingBalanceOn: fixedToday,
        scopeVisibility: "shared",
      },
    });
    expect(AiProposalDtoSchema.safeParse(accProposal).success).toBe(true);
    assertSummaryHasNoRawUuids(accProposal.deterministicSummary);
    expect(accProposal.deterministicSummary?.cautionLevel).toBe("normal");

    const accApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${accProposal.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: {
          name: "Konto Wakacje 2026",
          openingBalanceMinor: "150000",
        },
      },
    });
    expect(accApproveRes.statusCode).toBe(200);
    const accApproved = ApproveAiProposalResponseSchema.parse(
      accApproveRes.json(),
    );
    expect(accApproved.appliedResourceKind).toBe("account");
    expect(accApproved.appliedResourceId).toBeTruthy();

    const createdAccRow = await withScope(
      ctxA,
      async (tx) => {
        const res = await tx.client.query<{
          id: string;
          name: string;
          opening_balance_minor: string;
          archived_at: string | null;
          revision: string;
        }>(
          `SELECT id, name, opening_balance_minor::text, archived_at::text, revision::text
           FROM public.accounts WHERE id = $1::uuid`,
          [accApproved.appliedResourceId],
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
    expect(createdAccRow.name).toBe("Konto Wakacje 2026");
    expect(createdAccRow.opening_balance_minor).toBe("150000");

    // 2b. propose_account_archive: conflict first, then fresh proposal succeeds
    const archiveStale = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_account_archive",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Archiwizacja konta Wakacje 2026",
        rationale: "Konto nie jest już używane.",
        accountId: createdAccRow.id,
        archived: true,
      },
    });
    expect(archiveStale.deterministicSummary?.cautionLevel).toBe("caution");
    assertSummaryHasNoRawUuids(archiveStale.deterministicSummary);
    // Balance warning should be reflected in deterministicSummary
    expect(
      archiveStale.deterministicSummary!.headline +
        " " +
        archiveStale.deterministicSummary!.chips.join(" "),
    ).toMatch(/1[\s,.]?500/);

    // Mutate account concurrently before approval -> 409 REVISION_CONFLICT
    await withScope(
      ctxA,
      async (tx) => {
        await updateAccount(tx, createdAccRow.id, {
          revision: createdAccRow.revision,
          name: "Konto Wakacje 2026 (zmienione)",
        });
      },
      { pool: appPool },
    );

    const staleArchiveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${archiveStale.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(staleArchiveRes.statusCode).toBe(409);
    expect((staleArchiveRes.json() as { code: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    // Fresh archive proposal succeeds
    const archiveFresh = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_account_archive",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Archiwizacja konta",
        rationale: "Zamknięcie starego konta.",
        accountId: createdAccRow.id,
        archived: true,
      },
    });
    const archiveOkRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${archiveFresh.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(archiveOkRes.statusCode).toBe(200);
    const archivedCheck = await withScope(
      ctxA,
      async (tx) => {
        const res = await tx.client.query<{ archived_at: string | null }>(
          `SELECT archived_at::text FROM public.accounts WHERE id = $1::uuid`,
          [createdAccRow.id],
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
    expect(archivedCheck.archived_at).not.toBeNull();

    // 2c. propose_category
    const catProposal = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_category",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Nowa kategoria Transport",
        rationale: "Rozdzielenie kosztów komunikacji.",
        name: "Transport",
        kind: "expense",
        scopeVisibility: "shared",
      },
    });
    assertSummaryHasNoRawUuids(catProposal.deterministicSummary);
    const catApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${catProposal.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { name: "Komunikacja miejska" },
      },
    });
    expect(catApproveRes.statusCode).toBe(200);
    const catApproved = ApproveAiProposalResponseSchema.parse(
      catApproveRes.json(),
    );
    expect(catApproved.appliedResourceKind).toBe("category");

    // 2d. propose_tag
    const tagProposal = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_tag",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Nowy tag wakacje",
        rationale: "Oznaczanie wydatków urlopowych.",
        name: "wakacje",
        color: "#0ea5e9",
        scopeVisibility: "shared",
      },
    });
    assertSummaryHasNoRawUuids(tagProposal.deterministicSummary);
    const tagApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${tagProposal.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { name: "urlop-2026", color: "#22c55e" },
      },
    });
    expect(tagApproveRes.statusCode).toBe(200);
    const tagApproved = ApproveAiProposalResponseSchema.parse(
      tagApproveRes.json(),
    );
    expect(tagApproved.appliedResourceKind).toBe("tag");
  });

  // ===========================================================================
  // 3. Subscriptions (accountId auto standing_order + Plan D split AND paymentMethodId) + Update
  // ===========================================================================

  it("handles propose_subscription (accountId auto standing_order + Plan D recurring split AND paymentMethodId) and propose_subscription_update (with 409 REVISION_CONFLICT)", async () => {
    // 3a. Mode A: accountId ONLY + Plan D recurring split
    const subSplitProposal = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_subscription",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Netflix Family ze splitem",
        rationale: "Miesięczna subskrypcja dzielona na 3 osoby.",
        accountId: ownerPrivatePlnAccId,
        payee: "Netflix",
        label: "Netflix 4K",
        amountMinor: "6000",
        currency: "PLN",
        cadence: "monthly",
        nextDueOn: "2026-07-01",
        split: {
          splitMode: "equal",
          ownerIncluded: true,
          dueOffsetDays: 5,
          autoAccrue: true,
          participants: [{ partyAlias: "Ania" }, { partyAlias: "Marek" }],
        },
      },
    });
    assertSummaryHasNoRawUuids(subSplitProposal.deterministicSummary);
    expect(subSplitProposal.actionPayload?.autoCreateStandingOrder).toBe(true);

    // If personal_loans is disabled before approval, approval fails closed with 403 MODULE_DISABLED
    await setWorkspaceModules(["ai_assistant", "subscriptions_cards"]);
    const blockedSubRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${subSplitProposal.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(blockedSubRes.statusCode).toBe(403);
    expect((blockedSubRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    // Re-enable personal_loans and approve with inline override on amountMinor
    await setWorkspaceModules(FULL_WAVE2_MODULES);
    const subSplitApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${subSplitProposal.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { amountMinor: "6600" },
      },
    });
    expect(subSplitApproveRes.statusCode).toBe(200);
    const subSplitApproved = ApproveAiProposalResponseSchema.parse(
      subSplitApproveRes.json(),
    );
    expect(subSplitApproved.appliedResourceKind).toBe("subscription");
    const sub1Id = subSplitApproved.appliedResourceId!;

    // Verify subscription, auto-created standing_order method, and Plan D split rows
    const sub1Db = await withScope(
      ctxA,
      async (tx) => {
        const subRow = (
          await tx.client.query<{
            id: string;
            amount_minor: string;
            payment_method_id: string;
          }>(
            `SELECT id, amount_minor::text, payment_method_id
             FROM public.subscriptions WHERE id = $1::uuid`,
            [sub1Id],
          )
        ).rows[0]!;
        const pmRow = (
          await tx.client.query<{ id: string; kind: string; account_id: string }>(
            `SELECT id, kind, account_id FROM public.payment_methods WHERE id = $1::uuid`,
            [subRow.payment_method_id],
          )
        ).rows[0]!;
        const splitRow = (
          await tx.client.query<{ id: string; split_mode: string; due_offset_days: number }>(
            `SELECT id, split_mode, due_offset_days
             FROM public.subscription_splits WHERE subscription_id = $1::uuid`,
            [sub1Id],
          )
        ).rows[0]!;
        const partRows = (
          await tx.client.query<{ id: string }>(
            `SELECT id FROM public.subscription_split_participants WHERE split_id = $1::uuid`,
            [splitRow.id],
          )
        ).rows;
        return { subRow, pmRow, splitRow, partCount: partRows.length };
      },
      { pool: appPool },
    );
    expect(sub1Db.subRow.amount_minor).toBe("6600");
    expect(sub1Db.pmRow.kind).toBe("standing_order");
    expect(sub1Db.pmRow.account_id).toBe(ownerPrivatePlnAccId);
    expect(sub1Db.splitRow.split_mode).toBe("equal");
    expect(sub1Db.splitRow.due_offset_days).toBe(5);
    expect(sub1Db.partCount).toBe(2);

    // 3a-ii. Second subscription on the same accountId reuses the existing standing_order (no duplicate!)
    const subReuseProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_subscription",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "iCloud+ na tym samym koncie",
        rationale: "Powinien użyć istniejącego zlecenia stałego.",
        accountId: ownerPrivatePlnAccId,
        payee: "Apple iCloud",
        amountMinor: "1499",
        currency: "PLN",
        cadence: "monthly",
        nextDueOn: "2026-07-10",
      },
    });
    expect(subReuseProp.actionPayload?.autoCreateStandingOrder).toBe(false);
    expect(subReuseProp.actionPayload?.paymentMethodId).toBe(sub1Db.pmRow.id);
    const subReuseApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${subReuseProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(subReuseApproveRes.statusCode).toBe(200);
    const subReuseApproved = ApproveAiProposalResponseSchema.parse(
      subReuseApproveRes.json(),
    );
    expect(subReuseApproved.appliedSummary?.paymentMethodId).toBe(
      sub1Db.pmRow.id,
    );
    expect(subReuseApproved.appliedSummary?.autoCreatedPaymentMethodId).toBeNull();

    // 3b. Mode B: existing paymentMethodId
    const subPmProposal = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_subscription",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Spotify Duo",
        rationale: "Subskrypcja muzyczna na wspólnej karcie.",
        paymentMethodId: ownerSharedPaymentMethodId,
        payee: "Spotify",
        amountMinor: "2999",
        currency: "PLN",
        cadence: "monthly",
        nextDueOn: "2026-07-05",
      },
    });
    assertSummaryHasNoRawUuids(subPmProposal.deterministicSummary);
    const subPmApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${subPmProposal.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(subPmApproveRes.statusCode).toBe(200);
    const sub2Id = ApproveAiProposalResponseSchema.parse(
      subPmApproveRes.json(),
    ).appliedResourceId!;

    // 3c. propose_subscription_update: verify diffRows, 409 REVISION_CONFLICT, and double-L 'cancelled'
    const subUpdStale = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_subscription_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Zmiana ceny Spotify",
        rationale: "Podwyżka abonamentu.",
        subscriptionId: sub2Id,
        amountMinor: "3499",
      },
    });
    assertSummaryHasNoRawUuids(subUpdStale.deterministicSummary);
    expect(
      (subUpdStale.deterministicSummary?.diffRows?.length ?? 0) > 0,
    ).toBe(true);

    // Mutate concurrently -> 409 REVISION_CONFLICT
    await withScope(
      ctxA,
      async (tx) => {
        await updateSubscription(tx, sub2Id, {
          expectedRevision: 1n,
          notes: "Concurrent edit",
        });
      },
      { pool: appPool },
    );
    const subUpdConflictRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${subUpdStale.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(subUpdConflictRes.statusCode).toBe(409);
    expect((subUpdConflictRes.json() as { code: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    // Fresh update with inline override to double-L 'cancelled'
    const subUpdFresh = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_subscription_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Wstrzymanie Spotify",
        rationale: "Anulowanie subskrypcji.",
        subscriptionId: sub2Id,
        status: "paused",
      },
    });
    const subUpdOkRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${subUpdFresh.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { status: "cancelled" },
      },
    });
    expect(subUpdOkRes.statusCode).toBe(200);
    const subStatusRow = await withScope(
      ctxA,
      async (tx) => {
        const r = await tx.client.query<{ status: string }>(
          `SELECT status FROM public.subscriptions WHERE id = $1::uuid`,
          [sub2Id],
        );
        return r.rows[0]!;
      },
      { pool: appPool },
    );
    expect(subStatusRow.status).toBe("cancelled");
  });

  // ===========================================================================
  // 4. Contracts (create & update + 409) & Projects
  // ===========================================================================

  it("handles propose_contract, propose_contract_update (with diffRows & 409 REVISION_CONFLICT), and propose_project", async () => {
    const contractProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_contract",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Umowa na internet światłowodowy",
        rationale: "Śledzenie terminu wypowiedzenia.",
        name: "Światłowód Orange",
        provider: "Orange",
        kind: "telecom",
        startsOn: "2026-01-01",
        endsOn: "2027-01-01",
        autoRenew: true,
        renewalMinor: "9900",
        renewalCurrency: "PLN",
        noticeCount: 1,
        noticeUnit: "months",
        scopeVisibility: "shared",
      },
    });
    assertSummaryHasNoRawUuids(contractProp.deterministicSummary);
    const contractApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${contractProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { provider: "Orange Polska", renewalMinor: "10900" },
      },
    });
    expect(contractApproveRes.statusCode).toBe(200);
    const contractId = ApproveAiProposalResponseSchema.parse(
      contractApproveRes.json(),
    ).appliedResourceId!;

    // Contract update with diffRows + 409 REVISION_CONFLICT
    const contractUpdStale = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_contract_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Decyzja o wypowiedzeniu umowy",
        rationale: "Zmiana dostawcy.",
        contractId,
        decision: "keep",
      },
    });
    assertSummaryHasNoRawUuids(contractUpdStale.deterministicSummary);
    expect(
      (contractUpdStale.deterministicSummary?.diffRows?.length ?? 0) > 0,
    ).toBe(true);

    await withScope(
      ctxA,
      async (tx) => {
        await updateContract(tx, contractId, {
          expectedRevision: "1",
          notes: "Concurrent contract edit",
        });
      },
      { pool: appPool },
    );

    const contractConflictRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${contractUpdStale.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(contractConflictRes.statusCode).toBe(409);
    expect((contractConflictRes.json() as { code: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    const contractUpdFresh = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_contract_update",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Wypowiedzenie umowy",
        rationale: "Ustawienie decyzji na cancel.",
        contractId,
        decision: "keep",
      },
    });
    const contractUpdOkRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${contractUpdFresh.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { decision: "cancel" },
      },
    });
    expect(contractUpdOkRes.statusCode).toBe(200);

    // propose_project
    const projectProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_project",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Projekt Remont Kuchni",
        rationale: "Budżetowanie kosztów remontu.",
        name: "Remont kuchni",
        currency: "PLN",
        budgetMinor: "2500000",
        status: "planned",
        startsOn: "2026-07-01",
        endsOn: "2026-09-30",
        scopeVisibility: "shared",
      },
    });
    assertSummaryHasNoRawUuids(projectProp.deterministicSummary);
    const projectApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${projectProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { budgetMinor: "3000000", status: "active" },
      },
    });
    expect(projectApproveRes.statusCode).toBe(200);
    const projectApproved = ApproveAiProposalResponseSchema.parse(
      projectApproveRes.json(),
    );
    expect(projectApproved.appliedResourceKind).toBe("project");
  });

  // ===========================================================================
  // 5. Personal Loans (IOU + multi-party split) & Household Settlement (strictly settlements.share)
  // ===========================================================================

  it("handles propose_personal_loan (IOU + multi-party split) and propose_household_settlement (wrapping settlements.share)", async () => {
    // 5a. Single IOU
    const iouProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_personal_loan",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Pożyczka dla Tomka",
        rationale: "Pożyczka gotówkowa do oddania w lipcu.",
        kind: "lent",
        partyAlias: "Tomek",
        principalMinor: "50000",
        currency: "PLN",
        occurredOn: fixedToday,
        dueOn: "2026-07-15",
        scopeVisibility: "private",
      },
    });
    assertSummaryHasNoRawUuids(iouProp.deterministicSummary);
    const iouApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${iouProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { principalMinor: "55000" },
      },
    });
    expect(iouApproveRes.statusCode).toBe(200);
    expect(
      ApproveAiProposalResponseSchema.parse(iouApproveRes.json())
        .appliedResourceKind,
    ).toBe("personal_loan");

    // 5b. Multi-party expense split
    const multiProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_personal_loan",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Kolacja ze znajomymi",
        rationale: "Podział rachunku po równo na 3 osoby.",
        kind: "expense",
        splitMode: "equal",
        includeOwnShare: true,
        totalMinor: "30000",
        currency: "PLN",
        occurredOn: fixedToday,
        participants: [{ partyAlias: "Kasia" }, { partyAlias: "Piotr" }],
        scopeVisibility: "private",
      },
    });
    assertSummaryHasNoRawUuids(multiProp.deterministicSummary);
    const multiApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${multiProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(multiApproveRes.statusCode).toBe(200);
    const multiApproved = ApproveAiProposalResponseSchema.parse(
      multiApproveRes.json(),
    );
    expect(multiApproved.appliedResourceKind).toBe("personal_loan");
    expect(multiApproved.appliedSummary?.claimsCreatedCount).toBe(2);

    // 5c. propose_household_settlement: strictly wraps settlements.share (rejects fake ratio fields)
    const privTx = await withScope(
      ctxA,
      async (tx) =>
        createTransaction(tx, ctxA, {
          accountId: ownerPrivatePlnAccId,
          bookedOn: fixedToday,
          amountMinor: "-20000",
          payee: "IKEA",
          title: "Zakupy do salonu",
          categoryId: ownerPrivateCategoryId,
          source: "manual",
        }),
      { pool: appPool },
    );

    // Fake ratio field must be rejected by strict schema!
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_household_settlement",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Udostępnienie IKEA",
          rationale: "Podział domowy.",
          transactionId: privTx.id,
          ratio: 0.5,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422 });

    const settlementProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_household_settlement",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Udostępnienie wydatku IKEA",
        rationale: "Wspólne zakupy do salonu.",
        transactionId: privTx.id,
        label: "IKEA salon",
        amountMinor: "-15000",
      },
    });
    assertSummaryHasNoRawUuids(settlementProp.deterministicSummary);
    expect(settlementProp.deterministicSummary?.cautionLevel).toBe("caution");

    const settlementApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${settlementProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { label: "IKEA meble salon", amountMinor: "-12000" },
      },
    });
    expect(settlementApproveRes.statusCode).toBe(200);
    const settlementApproved = ApproveAiProposalResponseSchema.parse(
      settlementApproveRes.json(),
    );
    expect(settlementApproved.appliedResourceKind).toBe("settlement");
    expect(settlementApproved.appliedResourceId).toBeTruthy();

    const sharedRow = await withScope(
      ctxA,
      async (tx) => {
        const r = await tx.client.query<{ id: string }>(
          `SELECT id FROM public.shared_settlements WHERE id = $1::uuid`,
          [settlementApproved.appliedResourceId],
        );
        return r.rows[0];
      },
      { pool: appPool },
    );
    expect(sharedRow?.id).toBe(settlementApproved.appliedResourceId);
  });

  // ===========================================================================
  // 6. Inbox Book (book with cross-currency FX + dismiss + 409 REVISION_CONFLICT)
  // ===========================================================================

  it("handles propose_inbox_book in book mode (with FX outside tx), dismiss mode, and 409 REVISION_CONFLICT", async () => {
    // 6a. Cross-currency EUR inbox event -> book mode
    const eurEvent = await seedInboxEvent({
      ctx: ctxA,
      scope: ownerPrivateScope,
      aliasId: ownerInboxAliasEurId,
      amountMinor: "-2500",
      currency: "EUR",
      merchant: "Berlin Coffee",
    });

    const bookProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_inbox_book",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Zaksięguj Berlin Coffee",
        rationale: "Potwierdzona płatność kartą EUR.",
        eventId: eurEvent.id,
        action: "book",
        accountId: ownerPrivateEurAccId,
      },
    });
    assertSummaryHasNoRawUuids(bookProp.deterministicSummary);

    const bookApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${bookProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: {
          merchant: "Berlin Specialty Coffee",
          categoryId: ownerPrivateCategoryId,
        },
      },
    });
    expect(bookApproveRes.statusCode).toBe(200);
    const bookApproved = ApproveAiProposalResponseSchema.parse(
      bookApproveRes.json(),
    );
    expect(bookApproved.appliedResourceKind).toBe("inbox_item");

    const bookedState = await withScope(
      ctxA,
      async (tx) => {
        const r = await tx.client.query<{ state: string }>(
          `SELECT state FROM public.inbox_events WHERE id = $1::uuid`,
          [eurEvent.id],
        );
        return r.rows[0]!;
      },
      { pool: appPool },
    );
    expect(bookedState.state).toBe("accepted");

    // 6b. Stale revision conflict on inbox event
    const staleEvent = await seedInboxEvent({
      ctx: ctxA,
      scope: ownerPrivateScope,
      aliasId: ownerInboxAliasPlnId,
      amountMinor: "-1999",
      currency: "PLN",
      merchant: "Żabka",
    });
    const staleInboxProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_inbox_book",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Zaksięguj Żabkę",
        rationale: "Płatność w Żabce.",
        eventId: staleEvent.id,
        action: "book",
        accountId: ownerPrivatePlnAccId,
      },
    });

    await withScope(
      ctxA,
      async (tx) => {
        await patchInboxEvent(tx, ctxA, staleEvent.id, {
          revision: staleEvent.revision,
          merchant: "Żabka Nano",
        });
      },
      { pool: appPool },
    );

    const inboxConflictRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${staleInboxProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(inboxConflictRes.statusCode).toBe(409);
    expect((inboxConflictRes.json() as { code: string }).code).toBe(
      "REVISION_CONFLICT",
    );

    // 6c. Dismiss mode (zero ledger writes)
    const dismissEvent = await seedInboxEvent({
      ctx: ctxA,
      scope: ownerPrivateScope,
      aliasId: ownerInboxAliasPlnId,
      amountMinor: "-500",
      currency: "PLN",
      merchant: "Duplicate Notification",
    });
    const dismissProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_inbox_book",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Odrzuć duplikat ze skrzynki",
        rationale: "Powiadomienie testowe.",
        eventId: dismissEvent.id,
        action: "dismiss",
      },
    });
    assertSummaryHasNoRawUuids(dismissProp.deterministicSummary);
    const dismissApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${dismissProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(dismissApproveRes.statusCode).toBe(200);
    const dismissedState = await withScope(
      ctxA,
      async (tx) => {
        const r = await tx.client.query<{ state: string }>(
          `SELECT state FROM public.inbox_events WHERE id = $1::uuid`,
          [dismissEvent.id],
        );
        return r.rows[0]!;
      },
      { pool: appPool },
    );
    expect(dismissedState.state).toBe("rejected");
  });

  // ===========================================================================
  // 7. Security Gates: Viewer 403, shared -> private forbidden, module gating, card secrets
  // ===========================================================================

  it("enforces viewer 403, forbids shared -> private override, enforces module gates, and blocks card secrets", async () => {
    // Viewer cannot create Wave 2 proposal
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxC,
        callerView: "all",
        proposalKind: "propose_category",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Kategoria Viewer",
          rationale: "Próba viewera.",
          name: "Viewer Cat",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });

    // Create a shared proposal in `ours` view -> Viewer cannot approve (403) & Owner cannot override shared -> private (403)
    const sharedCatProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "ours",
      proposalKind: "propose_category",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Wspólna kategoria",
        rationale: "Kategoria domowa.",
        name: "Dom i ogród",
      },
    });

    const viewerApproveRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${sharedCatProp.id}/approve`,
      headers: { ...writeHeaders(viewerC), "content-type": "application/json" },
      payload: { view: "ours" },
    });
    expect(viewerApproveRes.statusCode).toBe(403);

    const crossScopeRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${sharedCatProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { scopeVisibility: "private" },
      },
    });
    expect(crossScopeRes.statusCode).toBe(403);
    expect((crossScopeRes.json() as { code: string }).code).toBe(
      "SCOPE_OVERRIDE_FORBIDDEN",
    );

    // Card secret in args rejected with 422 CARD_SECRET_FORBIDDEN
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_tag",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Tag z PAN",
          rationale: "Test PAN",
          name: `card-${SECRET_RAW_PAN}`,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "CARD_SECRET_FORBIDDEN" });

    // Disabled module returns 403 MODULE_DISABLED
    await setWorkspaceModules(["ai_assistant"]);
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_project",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Projekt bez modułu",
          rationale: "Moduł projects wyłączony.",
          name: "Test projekt",
          currency: "PLN",
          budgetMinor: "100000",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });
  });

  // ===========================================================================
  // 8. Review Hardening: `ours` view-pinning, cross-scope linked FKs, subscription accountId override label & split pre-validation
  // ===========================================================================

  it("enforces ours view-pinning on private inbox/settlement tools, rejects cross-scope linked FKs at creation, and derives overridden standing-order labels", async () => {
    // 8a. list_inbox_events in pinnedView="ours" MUST return empty counts/events (no private inbox leak)
    const privInboxEvt = await seedInboxEvent({
      ctx: ctxA,
      scope: ownerPrivateScope,
      aliasId: ownerInboxAliasPlnId,
      amountMinor: "-3300",
      currency: "PLN",
      merchant: "Private Ours-Pin Sentinel",
    });

    const oursInbox = (await executeContextReadTool(
      appPool,
      ctxA,
      "list_inbox_events",
      { state: "pending" },
      { pinnedView: "ours" },
    )) as {
      events: unknown[];
      pendingCount: number;
      reviewRequiredCount: number;
      truncated: boolean;
    };
    expect(oursInbox.events).toEqual([]);
    expect(oursInbox.pendingCount).toBe(0);
    expect(oursInbox.reviewRequiredCount).toBe(0);
    expect(oursInbox.truncated).toBe(false);

    // 8b. propose_household_settlement and propose_inbox_book fail closed in callerView="ours"
    const privTx = await withScope(
      ctxA,
      async (tx) =>
        createTransaction(tx, ctxA, {
          accountId: ownerPrivatePlnAccId,
          bookedOn: fixedToday,
          amountMinor: "-9900",
          payee: "Private Store",
          title: "Private purchase",
          categoryId: ownerPrivateCategoryId,
          source: "manual",
        }),
      { pool: appPool },
    );

    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "ours",
        proposalKind: "propose_household_settlement",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Blocked in ours",
          rationale: "Should not read private tx in ours view.",
          transactionId: privTx.id,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "SCOPE_MISMATCH" });

    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "ours",
        proposalKind: "propose_inbox_book",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Blocked inbox in ours",
          rationale: "Should not read private inbox event in ours view.",
          eventId: privInboxEvt.id,
          action: "book",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "SCOPE_MISMATCH" });

    // propose_inbox_book in mine view cannot target a shared account
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "mine",
        proposalKind: "propose_inbox_book",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Mine view targeting shared account",
          rationale: "Should reject shared account in mine view.",
          eventId: privInboxEvt.id,
          action: "book",
          accountId: sharedPlnAccId,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "SCOPE_MISMATCH" });

    // propose_inbox_book rejects zero amountMinor ("0")
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_inbox_book",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Zero amount inbox",
          rationale: "Zero amount must fail validation.",
          eventId: privInboxEvt.id,
          action: "book",
          amountMinor: "0",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "AI_PROPOSAL_INVALID" });

    // 8c. Cross-scope linked FK rejection at creation (zero private UUID leaks into shared ai_proposals)
    const { privatePmId, sharedSubId, privateSubId, privateAssetId } =
      await withScope(
        ctxA,
        async (tx) => {
          const privPm = await saveMethod(tx, {
            label: "Owner Private Card",
            accountId: ownerPrivatePlnAccId,
            kind: "virtual",
            ownerId: ownerA.userId,
            last4: "1111",
            expiryMonth: "2028-11",
          });
          const sSub = await createSubscription(tx, {
            paymentMethodId: ownerSharedPaymentMethodId,
            payee: "Shared Cloud",
            amountMinor: 1999n,
            currency: "PLN",
            cadence: "monthly",
            nextDueOn: "2026-07-01",
          });
          const pSub = await createSubscription(tx, {
            paymentMethodId: privPm,
            payee: "Private Cloud",
            amountMinor: 1500n,
            currency: "PLN",
            cadence: "monthly",
            nextDueOn: "2026-07-01",
          });
          const propRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.properties (
               workspace_id, scope_id, owner_user_id, visibility,
               name, asset_kind, currency, acquired_on, acquisition_cost_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Private Car', 'vehicle', 'PLN', '2025-01-01', 8000000)
             RETURNING id`,
            [
              ownerPrivateScope.workspace_id,
              ownerPrivateScope.scope_id,
              ownerPrivateScope.owner_user_id,
            ],
          );
          return {
            privatePmId: privPm,
            sharedSubId: sSub.id,
            privateSubId: pSub.id,
            privateAssetId: propRes.rows[0]!.id,
          };
        },
        { pool: appPool },
      );

    // propose_subscription_update: shared sub cannot reference private paymentMethodId
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_subscription_update",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Cross-scope payment method",
          rationale: "Should reject private pm on shared sub.",
          subscriptionId: sharedSubId,
          paymentMethodId: privatePmId,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "SCOPE_MISMATCH" });

    // propose_contract in ours (shared): reject private accountId, private assetId, private subscriptionId
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "ours",
        proposalKind: "propose_contract",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Shared contract with private account",
          rationale: "Cross-scope accountId must fail.",
          name: "Shared Fiber",
          kind: "telecom",
          startsOn: "2026-01-01",
          accountId: ownerPrivatePlnAccId,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "SCOPE_MISMATCH" });

    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "ours",
        proposalKind: "propose_contract",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Shared contract with private asset",
          rationale: "Cross-scope assetId must fail.",
          name: "Shared Auto Insurance",
          kind: "auto_insurance",
          startsOn: "2026-01-01",
          assetId: privateAssetId,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "SCOPE_MISMATCH" });

    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "ours",
        proposalKind: "propose_contract",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Shared contract with private subscription",
          rationale: "Cross-scope subscriptionId must fail.",
          name: "Shared Bundle",
          kind: "telecom",
          startsOn: "2026-01-01",
          subscriptionId: privateSubId,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "SCOPE_MISMATCH" });

    // propose_project in ours (shared): reject private assetId
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "ours",
        proposalKind: "propose_project",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Shared project with private asset",
          rationale: "Cross-scope assetId must fail.",
          name: "Car Service",
          currency: "PLN",
          budgetMinor: "50000",
          assetId: privateAssetId,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "SCOPE_MISMATCH" });

    // 8d. propose_subscription pre-validates split math at creation AND derives overridden accountId's standing-order label
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_subscription",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Invalid exact split sum",
          rationale: "Exact participant sum exceeds subscription total.",
          accountId: ownerPrivatePlnAccId,
          payee: "TooExpensiveSplit",
          amountMinor: "3000",
          currency: "PLN",
          cadence: "monthly",
          nextDueOn: "2026-07-01",
          split: {
            splitMode: "exact",
            ownerIncluded: true,
            participants: [{ partyAlias: "Ania", exactMinor: "4000" }],
          },
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422 });

    const altPrivAcc = await withScope(
      ctxA,
      async (tx) =>
        createAccount(tx, ctxA, {
          name: "Owner Private Sub Alt",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "50000",
          openingBalanceOn: "2026-01-01",
        }),
      { pool: appPool },
    );

    const subOverrideProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_subscription",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Subskrypcja z nadpisaniem konta",
        rationale: "Test etykiety zlecenia stałego po zmianie konta.",
        accountId: ownerPrivatePlnAccId,
        payee: "YouTube Premium",
        amountMinor: "2599",
        currency: "PLN",
        cadence: "monthly",
        nextDueOn: "2026-07-12",
      },
    });

    const subOverrideRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${subOverrideProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { accountId: altPrivAcc.id },
      },
    });
    expect(subOverrideRes.statusCode).toBe(200);
    const subOverrideApproved = ApproveAiProposalResponseSchema.parse(
      subOverrideRes.json(),
    );
    const createdPmId = subOverrideApproved.appliedSummary
      ?.autoCreatedPaymentMethodId as string;
    expect(createdPmId).toBeTruthy();

    const pmRow = await withScope(
      ctxA,
      async (tx) => {
        const r = await tx.client.query<{ account_id: string; label: string }>(
          `SELECT account_id, label FROM public.payment_methods WHERE id = $1::uuid`,
          [createdPmId],
        );
        return r.rows[0]!;
      },
      { pool: appPool },
    );
    expect(pmRow.account_id).toBe(altPrivAcc.id);
    expect(pmRow.label).toBe("Standing order — Owner Private Sub Alt");
  });

  // ===========================================================================
  // 9. Final Fix Wave Hardening: C2, I3, I4, I6, I10
  // ===========================================================================

  it("enforces inbox household disclosure & view='mine' guard (C2), counterparty canonicalization (I3), linked splitId & exact-mode checks (I4), subscription split preview/revalidation (I6), and concurrent standing-order locking (I10)", async () => {
    // --- C2: propose_inbox_book distinct summary + cautionLevel when shareToHousehold: true, and 422 SCOPE_MISMATCH on view='mine' + shared account override ---
    const c2EvtA = await seedInboxEvent({
      ctx: ctxA,
      scope: ownerPrivateScope,
      aliasId: ownerInboxAliasPlnId,
      amountMinor: "-8900",
      currency: "PLN",
      merchant: "Biedronka C2",
    });
    const c2PropNoShare = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_inbox_book",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Book Biedronka private",
        rationale: "Private inbox booking",
        eventId: c2EvtA.id,
        action: "book",
        accountId: ownerPrivatePlnAccId,
        shareToHousehold: false,
      },
    });
    const c2PropShare = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_inbox_book",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Book Biedronka shared",
        rationale: "Shared household inbox booking",
        eventId: c2EvtA.id,
        action: "book",
        accountId: ownerPrivatePlnAccId,
        shareToHousehold: true,
        shareLabel: "Zakupy wspólne",
      },
    });
    expect(c2PropNoShare.deterministicSummary?.cautionLevel).toBe("normal");
    expect(c2PropShare.deterministicSummary?.cautionLevel).toBe("caution");
    expect(c2PropShare.deterministicSummary?.headline).not.toBe(
      c2PropNoShare.deterministicSummary?.headline,
    );
    expect(c2PropShare.deterministicSummary?.chips.join(" ")).toMatch(
      /wspólnych|household/i,
    );
    expect(c2PropNoShare.deterministicSummary?.chips.join(" ")).toMatch(
      /Prywatne|Private/i,
    );

    // Approving with view: "mine" + overriding accountId to a shared account MUST fail with 422 SCOPE_MISMATCH!
    const mineSharedOverrideRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${c2PropNoShare.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "mine",
        overrides: { accountId: sharedPlnAccId },
      },
    });
    expect(mineSharedOverrideRes.statusCode).toBe(422);
    expect((mineSharedOverrideRes.json() as { code: string }).code).toBe(
      "SCOPE_MISMATCH",
    );

    // --- I3: personal loan counterparty ambiguity rejected (422) & preview === persisted counterparty ---
    const alicePartyId = await withScope(
      ctxA,
      async (tx) => {
        const res = await tx.client.query<{ id: string }>(
          `INSERT INTO public.local_parties (
             workspace_id, scope_id, owner_user_id, visibility, alias
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Alice I3')
           RETURNING id`,
          [
            ownerPrivateScope.workspace_id,
            ownerPrivateScope.scope_id,
            ownerPrivateScope.owner_user_id,
          ],
        );
        return res.rows[0]!.id;
      },
      { pool: appPool },
    );

    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_personal_loan",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Mismatched partyId and partyAlias",
          rationale: "Must reject Alice id with Bob alias",
          kind: "lent",
          partyId: alicePartyId,
          partyAlias: "Bob",
          principalMinor: "5000",
          currency: "PLN",
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "PARTY_ALIAS_MISMATCH" });

    const i3ValidProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_personal_loan",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Loan to Alice",
        rationale: "Canonical alias from partyId",
        kind: "lent",
        partyId: alicePartyId,
        principalMinor: "5000",
        currency: "PLN",
      },
    });
    expect(i3ValidProp.deterministicSummary?.chips).toContain("Alice I3");

    const i3Approve = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${i3ValidProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(i3Approve.statusCode).toBe(200);
    const i3Approved = ApproveAiProposalResponseSchema.parse(i3Approve.json());
    const persistedLoanAlias = await withScope(
      ctxA,
      async (tx) => {
        const r = await tx.client.query<{ alias: string }>(
          `SELECT lp.alias
           FROM public.personal_loans AS pl
           JOIN public.local_parties AS lp ON lp.id = pl.party_id
           WHERE pl.id = $1::uuid`,
          [i3Approved.appliedResourceId],
        );
        return r.rows[0]?.alias;
      },
      { pool: appPool },
    );
    expect(persistedLoanAlias).toBe("Alice I3");

    // --- I4: linked splitId derives ABS(split.amount_minor) (smaller than parent tx) & exact-mode missing exactMinor fails closed 422 ---
    const splitParentTx = await withScope(
      ctxA,
      async (tx) =>
        createTransaction(tx, ctxA, {
          accountId: ownerPrivatePlnAccId,
          bookedOn: fixedToday,
          amountMinor: "-10000",
          payee: "Split Dinner",
          title: "Dinner + Drinks",
          splits: [
            {
              categoryId: ownerPrivateCategoryId,
              amountMinor: "-3000",
              note: "Shared dessert",
            },
            {
              categoryId: ownerPrivateCategoryId,
              amountMinor: "-7000",
              note: "Own meal",
            },
          ],
        }),
      { pool: appPool },
    );
    const smallSplitId = splitParentTx.splits[0]!.id;

    const i4SplitProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_personal_loan",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Split dessert only",
        rationale: "Link strictly to the 30 PLN split",
        kind: "expense",
        transactionId: splitParentTx.id,
        splitId: smallSplitId,
        splitMode: "equal",
        includeOwnShare: true,
        participants: [{ partyId: alicePartyId }],
      },
    });
    expect(
      (i4SplitProp.actionPayload as Record<string, unknown>).sourceAmountMinor,
    ).toBe("3000");

    const i4SplitApprove = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${i4SplitProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(i4SplitApprove.statusCode).toBe(200);
    const i4SplitApproved = ApproveAiProposalResponseSchema.parse(
      i4SplitApprove.json(),
    );
    const i4Claim = await withScope(
      ctxA,
      async (tx) => {
        const r = await tx.client.query<{
          principal_minor: string;
          own_minor: string;
          split_id: string | null;
        }>(
          `SELECT principal_minor::text AS principal_minor, own_minor::text AS own_minor, split_id
           FROM public.personal_loans WHERE id = $1::uuid`,
          [i4SplitApproved.appliedResourceId],
        );
        return r.rows[0]!;
      },
      { pool: appPool },
    );
    expect(i4Claim).toEqual({
      principal_minor: "1500",
      own_minor: "1500",
      split_id: smallSplitId,
    });

    // Exact-mode participant missing exactMinor MUST fail closed with 422 at creation AND on override (never TypeError!)
    await expect(
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_personal_loan",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Exact split missing exactMinor",
          rationale: "Must fail 422",
          kind: "expense",
          splitMode: "exact",
          totalMinor: "4000",
          participants: [{ partyAlias: "Bob I4" }],
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422 });

    const eqBatchProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_personal_loan",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Equal split switched to exact on override",
        rationale: "Switching splitMode to exact without exactMinor must fail 422",
        kind: "expense",
        splitMode: "equal",
        totalMinor: "4000",
        participants: [{ partyAlias: "Bob I4" }],
      },
    });
    const badExactOverrideRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${eqBatchProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { splitMode: "exact" },
      },
    });
    expect(badExactOverrideRes.statusCode).toBe(422);

    // --- I6: propose_subscription split summary includes per-person shares/aliases/autoAccrue & rejects lowered amountMinor ---
    const i6SubProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_subscription",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Netflix exact split",
        rationale: "Split Netflix with Alice I3",
        accountId: ownerPrivatePlnAccId,
        payee: "Netflix I6",
        amountMinor: "6000",
        currency: "PLN",
        cadence: "monthly",
        nextDueOn: "2026-08-01",
        split: {
          splitMode: "exact",
          ownerIncluded: true,
          dueOffsetDays: 5,
          autoAccrue: true,
          participants: [{ partyId: alicePartyId, exactMinor: "4000" }],
        },
      },
    });
    const i6ChipsText = (i6SubProp.deterministicSummary?.chips ?? []).join(" | ");
    expect(i6ChipsText).toContain("Alice I3");
    expect(i6ChipsText).toMatch(/40[.,]00/);
    expect(i6ChipsText).toMatch(/20[.,]00/);
    expect(i6ChipsText).toMatch(/\+5/);
    expect(i6ChipsText).toMatch(/Auto-naliczanie|Auto-accrue/i);

    const loweredAmountRes = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${i6SubProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: {
        view: "all",
        overrides: { amountMinor: "3000" },
      },
    });
    expect(loweredAmountRes.statusCode).toBe(422);

    // --- I10: concurrent account-only propose_subscription approvals create strictly ONE standing_order ---
    const raceAcc = await withScope(
      ctxA,
      async (tx) =>
        createAccount(tx, ctxA, {
          name: "Race Standing Order Acc",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "100000",
          openingBalanceOn: "2026-01-01",
        }),
      { pool: appPool },
    );

    const [raceProp1, raceProp2] = await Promise.all([
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_subscription",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Race Sub 1",
          rationale: "Concurrent approval 1",
          accountId: raceAcc.id,
          payee: "RaceService1",
          amountMinor: "1999",
          currency: "PLN",
          cadence: "monthly",
          nextDueOn: "2026-08-05",
        },
      }),
      createPendingActionProposal({
        pool: appPool,
        ctx: ctxA,
        callerView: "all",
        proposalKind: "propose_subscription",
        sourceMode: "assistant_llm",
        rawArgs: {
          title: "Race Sub 2",
          rationale: "Concurrent approval 2",
          accountId: raceAcc.id,
          payee: "RaceService2",
          amountMinor: "2999",
          currency: "PLN",
          cadence: "monthly",
          nextDueOn: "2026-08-06",
        },
      }),
    ]);

    const [raceRes1, raceRes2] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/assistant/proposals/${raceProp1.id}/approve`,
        headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
        payload: { view: "all" },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/assistant/proposals/${raceProp2.id}/approve`,
        headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
        payload: { view: "all" },
      }),
    ]);
    expect(raceRes1.statusCode, raceRes1.body).toBe(200);
    expect(raceRes2.statusCode, raceRes2.body).toBe(200);

    const raceBody1 = ApproveAiProposalResponseSchema.parse(raceRes1.json());
    const raceBody2 = ApproveAiProposalResponseSchema.parse(raceRes2.json());
    expect(raceBody1.appliedSummary?.paymentMethodId).toBe(
      raceBody2.appliedSummary?.paymentMethodId,
    );

    const standingOrderCount = await withScope(
      ctxA,
      async (tx) => {
        const r = await tx.client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM public.payment_methods
           WHERE account_id = $1::uuid AND kind = 'standing_order' AND archived_at IS NULL`,
          [raceAcc.id],
        );
        return r.rows[0]?.cnt;
      },
      { pool: appPool },
    );
    expect(standingOrderCount).toBe("1");

    // --- Residual I4: exact personal loan with linked 30 PLN split + 10 PLN exactMinor (totalMinor omitted) displays 10 PLN, NOT 30 PLN ---
    const exactLinkedTx = await withScope(
      ctxA,
      async (tx) =>
        createTransaction(tx, ctxA, {
          accountId: ownerPrivatePlnAccId,
          bookedOn: "2026-07-02",
          amountMinor: "-10000",
          payee: "Split Cafe Exact",
          splits: [
            {
              categoryId: ownerPrivateCategoryId,
              amountMinor: "-3000",
              note: "Shared coffee",
            },
            {
              categoryId: ownerPrivateCategoryId,
              amountMinor: "-7000",
              note: "Own lunch",
            },
          ],
        }),
      { pool: appPool },
    );
    const exactLinkedSplitId = exactLinkedTx.splits[0]!.id;

    const exactLinkedProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_personal_loan",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Exact 10 PLN share of 30 PLN split",
        rationale: "Alice owes exactly 10 PLN",
        kind: "expense",
        transactionId: exactLinkedTx.id,
        splitId: exactLinkedSplitId,
        splitMode: "exact",
        participants: [{ partyId: alicePartyId, exactMinor: "1000" }],
      },
    });
    expect(exactLinkedProp.deterministicSummary?.headline).toMatch(/10[.,]00/);
    expect(exactLinkedProp.deterministicSummary?.headline).not.toMatch(/30[.,]00/);

    const exactLinkedApprove = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${exactLinkedProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(exactLinkedApprove.statusCode).toBe(200);
    const exactLinkedApproved = ApproveAiProposalResponseSchema.parse(
      exactLinkedApprove.json(),
    );
    const exactLinkedClaim = await withScope(
      ctxA,
      async (tx) => {
        const r = await tx.client.query<{ principal_minor: string }>(
          `SELECT principal_minor::text AS principal_minor FROM public.personal_loans WHERE id = $1::uuid`,
          [exactLinkedApproved.appliedResourceId],
        );
        return r.rows[0]!;
      },
      { pool: appPool },
    );
    expect(exactLinkedClaim.principal_minor).toBe("1000");

    // --- Residual I6a: 6-participant propose_subscription discloses ALL 6 aliases + per-person amounts (zero truncation) ---
    const sixSubProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_subscription",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Six-way family plan",
        rationale: "Split across 6 friends",
        accountId: ownerPrivatePlnAccId,
        payee: "FamilySix",
        amountMinor: "6000",
        currency: "PLN",
        cadence: "monthly",
        nextDueOn: "2026-08-10",
        split: {
          splitMode: "equal",
          ownerIncluded: false,
          dueOffsetDays: 7,
          autoAccrue: true,
          enabled: true,
          participants: [
            { partyAlias: "FriendOne" },
            { partyAlias: "FriendTwo" },
            { partyAlias: "FriendThree" },
            { partyAlias: "FriendFour" },
            { partyAlias: "FriendFive" },
            { partyAlias: "FriendSix" },
          ],
        },
      },
    });
    const sixChips = sixSubProp.deterministicSummary?.chips ?? [];
    const sixChipsJoined = sixChips.join(" | ");
    for (const alias of [
      "FriendOne",
      "FriendTwo",
      "FriendThree",
      "FriendFour",
      "FriendFive",
      "FriendSix",
    ]) {
      expect(sixChipsJoined).toContain(alias);
      expect(
        sixChips.some((c) => c.includes(alias) && /10[.,]00/.test(c)),
      ).toBe(true);
    }
    expect(sixChips).not.toContain("+2");
    expect(sixChips.length).toBeGreaterThan(12);

    // HTTP-level regression: GET /api/v1/assistant/proposals?view=all must pass response validation with >12 chips (no 500 RESPONSE_VALIDATION_ERROR)
    const listWithSixRes = await app.inject({
      method: "GET",
      url: "/api/v1/assistant/proposals?view=all",
      headers: writeHeaders(ownerA),
    });
    expect(listWithSixRes.statusCode).toBe(200);
    const listedSix = (
      listWithSixRes.json() as {
        proposals: Array<{
          id: string;
          deterministicSummary?: { chips: string[] } | null;
        }>;
      }
    ).proposals.find((p) => p.id === sixSubProp.id);
    expect(listedSix?.deterministicSummary?.chips.length).toBe(sixChips.length);

    // --- Residual I6b: disabled split with autoAccrue: true discloses Split disabled and NEVER advertises Auto-accrue ---
    const disabledSplitProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_subscription",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Disabled split sub",
        rationale: "Disabled split must not advertise auto-accrue",
        accountId: ownerPrivatePlnAccId,
        payee: "DisabledSplitSvc",
        amountMinor: "4000",
        currency: "PLN",
        cadence: "monthly",
        nextDueOn: "2026-08-12",
        split: {
          splitMode: "equal",
          ownerIncluded: true,
          dueOffsetDays: 7,
          autoAccrue: true,
          enabled: false,
          participants: [{ partyId: alicePartyId }],
        },
      },
    });
    const disabledChipsText = (
      disabledSplitProp.deterministicSummary?.chips ?? []
    ).join(" | ");
    expect(disabledChipsText).toMatch(/Podział wyłączony|Split disabled/i);
    expect(disabledChipsText).not.toMatch(/Auto-naliczanie|Auto-accrue/i);

    // --- Residual Minor: uppercase UUID partyId resolves cleanly on top-level and participants[] ---
    const upperPartyId = alicePartyId.toUpperCase();
    const upperTopProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_personal_loan",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Uppercase UUID top-level partyId",
        rationale: "Verify case-insensitive UUID lookup",
        kind: "lent",
        partyId: upperPartyId,
        principalMinor: "1200",
        currency: "PLN",
      },
    });
    expect(
      (upperTopProp.actionPayload as Record<string, unknown>).partyAlias,
    ).toBe("Alice I3");
    const upperTopApprove = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${upperTopProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(upperTopApprove.statusCode, upperTopApprove.body).toBe(200);

    const upperBatchProp = await createPendingActionProposal({
      pool: appPool,
      ctx: ctxA,
      callerView: "all",
      proposalKind: "propose_personal_loan",
      sourceMode: "assistant_llm",
      rawArgs: {
        title: "Uppercase UUID batch participant partyId",
        rationale: "Verify case-insensitive UUID lookup in participants[]",
        kind: "expense",
        splitMode: "exact",
        currency: "PLN",
        participants: [{ partyId: upperPartyId, exactMinor: "1300" }],
      },
    });
    const upperBatchApprove = await app.inject({
      method: "POST",
      url: `/api/v1/assistant/proposals/${upperBatchProp.id}/approve`,
      headers: { ...writeHeaders(ownerA), "content-type": "application/json" },
      payload: { view: "all" },
    });
    expect(upperBatchApprove.statusCode, upperBatchApprove.body).toBe(200);
  });
});
