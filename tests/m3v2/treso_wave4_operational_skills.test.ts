import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAccount } from "../../apps/api/src/accounts.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { createCategoryApi } from "../../apps/api/src/rules.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  ASSISTANT_CONTEXT_READ_TOOL_NAMES,
  DISCOVER_TRESO_TOOLS_NAME,
  isAllowedSkillToolName,
  isOperationalSkillToolName,
  isReadonlySkillToolName,
  PROPOSAL_AI_TOOL_NAMES,
  READONLY_AI_TOOL_NAMES,
  setEnabledModules,
  TRESO_PROPOSAL_KINDS,
} from "../../packages/core/src/index.js";
import type { Ctx, Id } from "../../packages/core/src/types.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import {
  ALL_SKILL_NAMES,
  getAnySkill,
  getSkill,
  listAllSkills,
  listOperationalSkills,
  listSkills,
  OPERATIONAL_SKILL_NAMES,
  SKILL_NAMES,
  verifySkillSafety,
} from "../../packages/skills/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const EXPECTED_OPERATIONAL_SKILL_TOOLS = {
  "receipt-intake": [
    "list_accounts",
    "list_categories",
    "search_transactions",
    "list_assets",
    "propose_personal_loan",
    "propose_household_settlement",
    "propose_asset_cost",
    "propose_business_cost",
  ],
  "quick-ledger-entry": [
    "list_accounts",
    "list_categories",
    "search_transactions",
    "propose_transaction",
    "propose_transaction_update",
  ],
  "inbox-triage": [
    "list_inbox_events",
    "list_accounts",
    "list_categories",
    "propose_inbox_book",
  ],
  "wealth-valuation-checkup": [
    "list_valuations",
    "list_portfolios",
    "list_assets",
    "propose_refresh_free_quotes",
    "propose_manual_valuation",
  ],
  "household-split-helper": [
    "list_accounts",
    "search_transactions",
    "list_personal_loans",
    "list_subscriptions",
    "propose_household_settlement",
    "propose_personal_loan",
    "propose_subscription",
  ],
  "workspace-setup-coach": [
    "list_workspace_modules",
    "propose_workspace_modules",
  ],
} as const;

const READONLY_LEGACY_SKILLS = [
  "debt-payoff",
  "pl-ike-ikze-year-end",
  "pl-mortgage-vs-edo",
  "vehicle-tco",
  "rental-performance",
  "contribution-rebalance",
  "financial-independence",
  "pl-oki-year-end",
  "contract-deadlines",
  "accountant-checklist",
] as const;

const LEGACY_M2_PROPOSAL_SKILLS: Readonly<
  Record<
    "subscription-audit" | "monthly-review" | "lifestyle-creep" | "big-purchase",
    {
      readonly readTools: readonly string[];
      readonly proposalTools: readonly string[];
    }
  >
> = {
  "subscription-audit": {
    readTools: ["get_subscriptions_by_card", "get_spending_breakdown"],
    proposalTools: ["propose_budget", "propose_rule"],
  },
  "monthly-review": {
    readTools: ["get_spending_breakdown", "get_budget_status", "search_receipts"],
    proposalTools: ["propose_rule", "propose_budget"],
  },
  "lifestyle-creep": {
    readTools: [
      "get_spending_breakdown",
      "get_budget_status",
      "get_subscriptions_by_card",
    ],
    proposalTools: ["propose_budget", "propose_goal"],
  },
  "big-purchase": {
    readTools: [
      "run_cashflow_forecast",
      "get_spending_breakdown",
      "get_budget_status",
    ],
    proposalTools: ["propose_goal"],
  },
};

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

describe("Wave 4: Operational Skills (packages/skills) & Role-Gated Skill-Pinned Dispatch", () => {
  const origin = "http://localhost:3544";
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
  let sharedAccountId: Id;
  let sharedCategoryId: Id;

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
    body: makeResponsesMessage("Default Wave 4 assistant reply."),
  });

  async function signUpSession(name: string): Promise<TestUser> {
    const email = `w4-${name.toLowerCase().replace(/\s+/g, "-")}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `W4Pass!-${crypto.randomBytes(6).toString("hex")}`;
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
        "idempotency-key": `w4-ai-settings-${crypto.randomUUID()}`,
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

  function getSkillsHttp(user: TestUser) {
    return app.inject({
      method: "GET",
      url: "/api/v1/assistant/skills",
      headers: {
        cookie: user.cookie,
        "x-workspace-id": workspaceId,
      },
    });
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

  beforeAll(async () => {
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

    ownerA = await signUpSession("Owner W4");
    memberB = await signUpSession("Member W4");
    viewerC = await signUpSession("Viewer W4");

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Wave 4 Household",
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
    await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    const invC = await invite(ctxA, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    await withScope(
      ctxA,
      async (tx) => {
        await setEnabledModules(tx, [...FULL_HOUSEHOLD_MODULES]);
        const acc = await createAccount(tx, ctxA, {
          name: "Shared Checking W4",
          kind: "checking",
          currency: "PLN",
          openingBalanceMinor: "500000",
          openingBalanceOn: "2026-01-01",
          visibility: "shared",
        });
        sharedAccountId = acc.id;
        const cat = await createCategoryApi(tx, ctxA, {
          name: "Groceries W4",
          kind: "expense",
          visibility: "shared",
        });
        sharedCategoryId = cat.id;
      },
      { pool: appPool },
    );

    await enableLocalAssistantForUser(ownerA);
    await enableLocalAssistantForUser(memberB);

    // Seed pre-existing opted-in ai_settings for Viewer C (simulating role downgrade)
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
  }, 120_000);

  beforeEach(async () => {
    outboundCalls = 0;
    capturedBodies = [];
    localResponder = async () => ({
      status: 200,
      body: makeResponsesMessage("Default Wave 4 assistant reply."),
    });
    await withScope(
      ctxA,
      async (tx) => {
        await setEnabledModules(tx, [...FULL_HOUSEHOLD_MODULES]);
      },
      { pool: appPool },
    );
  });

  afterAll(async () => {
    await app?.close();
    await closeServer(localServer);
    await db?.cleanup();
  }, 60_000);

  it("preserves SKILL_NAMES=14 & READONLY_AI_TOOL_NAMES=21 while exporting 6 verified operational skills and ALL_SKILL_NAMES=20", () => {
    // M3v2-61 & M2-17 compatibility invariants
    expect(READONLY_AI_TOOL_NAMES).toHaveLength(21);
    expect(PROPOSAL_AI_TOOL_NAMES).toHaveLength(3);
    expect(SKILL_NAMES).toHaveLength(14);
    expect(listSkills()).toHaveLength(14);

    // Explicitly verify EVERY single one of the 14 legacy SKILL_NAMES (10 strictly read-only + 4 M2 proposal skills)
    expect(
      [...READONLY_LEGACY_SKILLS, ...Object.keys(LEGACY_M2_PROPOSAL_SKILLS)].sort(),
    ).toEqual([...SKILL_NAMES].sort());

    for (const roSkill of READONLY_LEGACY_SKILLS) {
      const def = getSkill(roSkill);
      expect(def, `Missing read-only skill ${roSkill}`).not.toBeNull();
      expect(def!.readOnly).toBe(true);
      expect(def!.allowedTools.every((t) => isReadonlySkillToolName(t))).toBe(
        true,
      );
      expect(verifySkillSafety(def!.rawMarkdown)).toEqual({
        safe: true,
        violations: [],
      });
    }

    for (const [m2Name, expected] of Object.entries(LEGACY_M2_PROPOSAL_SKILLS)) {
      const def = getSkill(m2Name);
      expect(def, `Missing legacy M2 skill ${m2Name}`).not.toBeNull();
      expect(def!.readOnly).toBe(false);
      expect(def!.allowedTools).toEqual([
        ...expected.readTools,
        ...expected.proposalTools,
      ]);
      expect(verifySkillSafety(def!.rawMarkdown)).toEqual({
        safe: true,
        violations: [],
      });
    }

    // Operational tool allowlist widened cleanly without altering isReadonlySkillToolName
    expect(ASSISTANT_CONTEXT_READ_TOOL_NAMES).toHaveLength(15);
    expect(TRESO_PROPOSAL_KINDS).toHaveLength(31);
    for (const toolName of ASSISTANT_CONTEXT_READ_TOOL_NAMES) {
      expect(isOperationalSkillToolName(toolName)).toBe(true);
      expect(isAllowedSkillToolName(toolName)).toBe(true);
      expect(isReadonlySkillToolName(toolName)).toBe(false);
    }
    for (const proposalKind of TRESO_PROPOSAL_KINDS) {
      expect(isOperationalSkillToolName(proposalKind)).toBe(true);
      expect(isAllowedSkillToolName(proposalKind)).toBe(true);
      expect(isReadonlySkillToolName(proposalKind)).toBe(false);
    }
    expect(isOperationalSkillToolName("execute_raw_sql")).toBe(false);
    expect(isAllowedSkillToolName("execute_raw_sql")).toBe(false);

    // 6 operational skills + 20 total skills
    expect(OPERATIONAL_SKILL_NAMES).toHaveLength(6);
    expect([...OPERATIONAL_SKILL_NAMES]).toEqual([
      "receipt-intake",
      "quick-ledger-entry",
      "inbox-triage",
      "wealth-valuation-checkup",
      "household-split-helper",
      "workspace-setup-coach",
    ]);
    expect(ALL_SKILL_NAMES).toHaveLength(20);
    expect(listOperationalSkills()).toHaveLength(6);
    expect(listAllSkills()).toHaveLength(20);

    const rootDir = process.cwd();
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(rootDir, "packages/skills/package.json"), "utf8"),
    ) as { files: string[] };

    for (const skillName of OPERATIONAL_SKILL_NAMES) {
      // Legacy getSkill() stays strictly on SKILL_NAMES (14)
      expect(getSkill(skillName)).toBeNull();

      const def = getAnySkill(skillName);
      expect(def, `Missing operational skill ${skillName}`).not.toBeNull();
      expect(def!.name).toBe(skillName);
      expect(def!.readOnly).toBe(false);
      expect(def!.allowedTools).toEqual(
        EXPECTED_OPERATIONAL_SKILL_TOOLS[skillName],
      );

      const safety = verifySkillSafety(def!.rawMarkdown);
      expect(
        safety,
        `Safety violations for ${skillName}: ${safety.violations.join(", ")}`,
      ).toEqual({ safe: true, violations: [] });

      // Explicitly double-check zero external URLs, shell commands, or raw SQL
      expect(def!.rawMarkdown).not.toMatch(/https?:\/\//i);
      expect(def!.rawMarkdown).not.toMatch(/\b(curl|wget|bash|powershell)\b/i);
      expect(def!.rawMarkdown).not.toMatch(
        /\b(SELECT\s+\*\s+FROM|INSERT\s+INTO|DELETE\s+FROM|DROP\s+TABLE)\b/i,
      );

      // Packaged cleanly in packages/skills/package.json
      expect(pkgJson.files).toContain(skillName);
      expect(
        fs.existsSync(
          path.join(rootDir, "packages/skills", skillName, "SKILL.md"),
        ),
      ).toBe(true);
    }
  });

  it("role-gates and module-gates GET /api/v1/assistant/skills for owner, member, and viewer", async () => {
    // 1. Owner with all modules enabled sees 14 base + 6 operational = 20 skills (including workspace-setup-coach)
    const ownerRes = await getSkillsHttp(ownerA);
    expect(ownerRes.statusCode).toBe(200);
    const ownerSkills = (
      ownerRes.json() as {
        skills: Array<{
          name: string;
          allowedTools: string[];
          readOnly: boolean;
        }>;
      }
    ).skills;
    expect(ownerSkills.map((s) => s.name)).toEqual(
      expect.arrayContaining([...SKILL_NAMES, ...OPERATIONAL_SKILL_NAMES]),
    );
    expect(ownerSkills).toHaveLength(20);
    for (const opName of OPERATIONAL_SKILL_NAMES) {
      const item = ownerSkills.find((s) => s.name === opName);
      expect(item).toBeDefined();
      expect(item!.readOnly).toBe(false);
    }
    for (const roSkill of READONLY_LEGACY_SKILLS) {
      const ownerItem = ownerSkills.find((s) => s.name === roSkill);
      expect(ownerItem?.readOnly, `Owner ${roSkill} readOnly`).toBe(true);
    }
    for (const [m2Name, expected] of Object.entries(LEGACY_M2_PROPOSAL_SKILLS)) {
      const ownerItem = ownerSkills.find((s) => s.name === m2Name);
      expect(ownerItem, `Owner missing M2 skill ${m2Name}`).toBeDefined();
      expect(ownerItem!.readOnly).toBe(false);
      expect(ownerItem!.allowedTools).toEqual([
        ...expected.readTools,
        ...expected.proposalTools,
      ]);
    }
    // Receipt-intake in a household workspace (business module disabled) omits propose_business_cost
    const ownerReceiptSkill = ownerSkills.find(
      (s) => s.name === "receipt-intake",
    )!;
    expect(ownerReceiptSkill.allowedTools).not.toContain("propose_business_cost");
    expect(ownerReceiptSkill.allowedTools).toEqual(
      expect.arrayContaining([
        "list_accounts",
        "list_categories",
        "search_transactions",
        "list_assets",
        "propose_personal_loan",
        "propose_household_settlement",
        "propose_asset_cost",
      ]),
    );

    // 2. Member sees operational skills EXCEPT owner-only workspace-setup-coach (19 skills)
    const memberRes = await getSkillsHttp(memberB);
    expect(memberRes.statusCode).toBe(200);
    const memberSkills = (
      memberRes.json() as {
        skills: Array<{
          name: string;
          allowedTools: string[];
          readOnly: boolean;
        }>;
      }
    ).skills;
    const memberNames = memberSkills.map((s) => s.name);
    expect(memberNames).not.toContain("workspace-setup-coach");
    expect(memberNames).toEqual(
      expect.arrayContaining([
        "receipt-intake",
        "quick-ledger-entry",
        "inbox-triage",
        "wealth-valuation-checkup",
        "household-split-helper",
      ]),
    );
    expect(memberSkills).toHaveLength(19);

    // 3. Viewer sees read-only skills ONLY (ZERO operational skills, zero propose_* tools)
    const viewerRes = await getSkillsHttp(viewerC);
    expect(viewerRes.statusCode).toBe(200);
    const viewerSkills = (
      viewerRes.json() as {
        skills: Array<{
          name: string;
          allowedTools: string[];
          readOnly: boolean;
        }>;
      }
    ).skills;
    expect(viewerSkills).toHaveLength(14);
    for (const opName of OPERATIONAL_SKILL_NAMES) {
      expect(viewerSkills.map((s) => s.name)).not.toContain(opName);
    }
    for (const skill of viewerSkills) {
      expect(skill.readOnly).toBe(true);
      expect(
        skill.allowedTools.every((t) => !t.startsWith("propose_")),
      ).toBe(true);
    }
    for (const [m2Name, expected] of Object.entries(LEGACY_M2_PROPOSAL_SKILLS)) {
      const viewerItem = viewerSkills.find((s) => s.name === m2Name);
      expect(viewerItem, `Viewer missing projected M2 skill ${m2Name}`).toBeDefined();
      expect(viewerItem!.readOnly).toBe(true);
      expect(viewerItem!.allowedTools).toEqual([...expected.readTools]);
    }

    // 4. Module gating: core + ai_assistant ONLY hides receipt-intake, inbox-triage, and household-split-helper
    await withScope(
      ctxA,
      async (tx) => {
        await setEnabledModules(tx, ["ai_assistant"]);
      },
      { pool: appPool },
    );
    const coreOnlyRes = await getSkillsHttp(ownerA);
    expect(coreOnlyRes.statusCode).toBe(200);
    const coreOnlySkills = (
      coreOnlyRes.json() as {
        skills: Array<{ name: string; allowedTools: string[] }>;
      }
    ).skills;
    const coreNames = coreOnlySkills.map((s) => s.name);
    expect(coreNames).not.toContain("receipt-intake");
    expect(coreNames).not.toContain("inbox-triage");
    expect(coreNames).not.toContain("household-split-helper");
    expect(coreNames).toEqual(
      expect.arrayContaining([
        "quick-ledger-entry",
        "wealth-valuation-checkup",
        "workspace-setup-coach",
      ]),
    );
    const coreWealthSkill = coreOnlySkills.find(
      (s) => s.name === "wealth-valuation-checkup",
    )!;
    expect(coreWealthSkill.allowedTools).toEqual(["propose_refresh_free_quotes"]);
  });

  it("pre-loads pinned operational skill tools in Round 0 without discover_treso_tools and emits propose_transaction for writers", async () => {
    localResponder = async (_reqBody, callIndex) => {
      if (callIndex === 1) {
        return {
          status: 200,
          body: makeResponsesToolCalls([
            {
              call_id: "call_w4_tx_1",
              name: "propose_transaction",
              arguments: {
                title: "Dodaj wydatek w Biedronce 84,50 PLN",
                rationale: "Użytkownik poprosił o szybki wpis wydatku za zakupy.",
                kind: "expense",
                accountId: sharedAccountId,
                amountMinor: "8450",
                currency: "PLN",
                bookedOn: "2026-12-28",
                payee: "Biedronka",
                transactionTitle: "Zakupy spożywcze",
                categoryId: sharedCategoryId,
                scopeVisibility: "shared",
              },
            },
          ]),
        };
      }
      return {
        status: 200,
        body: makeResponsesMessage(
          "Przygotowałem propozycję transakcji w Biedronce na 84,50 PLN do zatwierdzenia.",
        ),
      };
    };

    const res = await postAssistantQuery(ownerA, {
      prompt: "Zapisz wydatek 84,50 PLN w Biedronce dzisiaj",
      skillId: "quick-ledger-entry",
      view: "all",
    });

    expect(res.statusCode, `Unexpected status: ${res.body}`).toBe(200);
    const body = res.json() as {
      skillId: string | null;
      toolCallsUsed: string[];
      proposalsCreated: Array<{
        id: string;
        proposalKind: string;
        status: string;
      }>;
    };

    expect(body.skillId).toBe("quick-ledger-entry");
    expect(body.toolCallsUsed).toEqual(["propose_transaction"]);
    expect(body.toolCallsUsed).not.toContain(DISCOVER_TRESO_TOOLS_NAME);
    expect(body.proposalsCreated).toHaveLength(1);
    expect(body.proposalsCreated[0]!.proposalKind).toBe("propose_transaction");
    expect(body.proposalsCreated[0]!.status).toBe("pending");

    // Inspect Round 0 wire request: exact 5 allowedTools pre-loaded, zero discover_treso_tools
    expect(capturedBodies.length).toBeGreaterThanOrEqual(1);
    const round0Tools = (
      (capturedBodies[0]!.tools as Array<{ name: string }>) ?? []
    ).map((t) => t.name);
    expect(round0Tools).toEqual([
      "list_accounts",
      "list_categories",
      "search_transactions",
      "propose_transaction",
      "propose_transaction_update",
    ]);
    expect(round0Tools).not.toContain(DISCOVER_TRESO_TOOLS_NAME);
  });

  it("blocks viewer (403) on all operational skills, blocks member (403) on workspace-setup-coach, and blocks disabled module skills (403) with 0 outbound calls", async () => {
    // 1. Viewer blocked (403) on every operational skill with 0 outbound LLM calls
    for (const opSkill of OPERATIONAL_SKILL_NAMES) {
      const res = await postAssistantQuery(viewerC, {
        prompt: "Wykonaj akcję",
        skillId: opSkill,
        view: "all",
      });
      expect(
        res.statusCode,
        `Viewer should receive 403 for ${opSkill}, got ${res.statusCode}: ${res.body}`,
      ).toBe(403);
      expect((res.json() as { code: string }).code).toBe("FORBIDDEN_ROLE");
    }
    expect(outboundCalls).toBe(0);

    // 2. Member blocked (403) on owner-only workspace-setup-coach with 0 outbound LLM calls
    const memberCoachRes = await postAssistantQuery(memberB, {
      prompt: "Włącz moduł budżetów",
      skillId: "workspace-setup-coach",
      view: "all",
    });
    expect(memberCoachRes.statusCode).toBe(403);
    expect((memberCoachRes.json() as { code: string }).code).toBe(
      "FORBIDDEN_ROLE",
    );
    expect(outboundCalls).toBe(0);

    // 3. Member allowed on quick-ledger-entry (Round 0 pre-loaded)
    const memberQuickRes = await postAssistantQuery(memberB, {
      prompt: "Sprawdź konta przed wpisem",
      skillId: "quick-ledger-entry",
      view: "all",
    });
    expect(memberQuickRes.statusCode).toBe(200);
    expect(outboundCalls).toBe(1);
    const memberRound0Tools = (
      (capturedBodies[0]!.tools as Array<{ name: string }>) ?? []
    ).map((t) => t.name);
    expect(memberRound0Tools).toEqual([
      "list_accounts",
      "list_categories",
      "search_transactions",
      "propose_transaction",
      "propose_transaction_update",
    ]);

    // 4. Disabled module operational skills return 403 MODULE_DISABLED with 0 additional outbound calls
    outboundCalls = 0;
    await withScope(
      ctxA,
      async (tx) => {
        await setEnabledModules(tx, ["ai_assistant"]);
      },
      { pool: appPool },
    );

    const receiptDisabledRes = await postAssistantQuery(ownerA, {
      prompt: "Rozlicz ten paragon",
      skillId: "receipt-intake",
      view: "all",
    });
    expect(receiptDisabledRes.statusCode).toBe(403);
    expect((receiptDisabledRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    const inboxDisabledRes = await postAssistantQuery(ownerA, {
      prompt: "Sprawdź skrzynkę",
      skillId: "inbox-triage",
      view: "all",
    });
    expect(inboxDisabledRes.statusCode).toBe(403);
    expect((inboxDisabledRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );

    const splitDisabledRes = await postAssistantQuery(ownerA, {
      prompt: "Rozlicz rachunek ze współlokatorem",
      skillId: "household-split-helper",
      view: "all",
    });
    expect(splitDisabledRes.statusCode).toBe(403);
    expect((splitDisabledRes.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );
    expect(outboundCalls).toBe(0);
  });

  it("keeps external /api/v1/mcp strictly limited to the 21 READONLY_AI_TOOL_NAMES", async () => {
    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "Wave 4 MCP Check PAT",
        scopes: ["read:finance"],
        expiresInDays: 30,
      },
    });
    expect(patRes.statusCode).toBe(201);
    const { token } = patRes.json() as { token: string };

    const mcpRes = await app.inject({
      method: "POST",
      url: "/api/v1/mcp",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      },
    });
    expect(mcpRes.statusCode).toBe(200);
    const tools = (
      mcpRes.json() as { result: { tools: Array<{ name: string }> } }
    ).result.tools;
    const toolNames = tools.map((t) => t.name);
    expect(toolNames.length).toBeLessThanOrEqual(READONLY_AI_TOOL_NAMES.length);
    for (const name of toolNames) {
      expect(READONLY_AI_TOOL_NAMES).toContain(name);
    }
    for (const opTool of [
      ...ASSISTANT_CONTEXT_READ_TOOL_NAMES,
      ...TRESO_PROPOSAL_KINDS,
    ]) {
      expect(toolNames).not.toContain(opTool);
    }
  });
});
