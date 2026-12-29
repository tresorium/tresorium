import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeReadonlyAiTool, queryAssistant } from "../../apps/api/src/assistant.js";
import { createBusinessWorkspaceDetailed } from "../../apps/api/src/business.js";
import { createHouseholdWorkspace } from "../../apps/api/src/household.js";
import {
  availableReportTools,
  compareInvestmentScenarios,
} from "../../apps/api/src/reportTools.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  AI_TOOL_DEFINITIONS,
  type Ctx,
  type FireInput,
  parseAiToolArgs,
  READONLY_AI_TOOL_NAMES,
  type RebalanceInput,
  rebalance,
  setEnabledModules,
  simulateFire,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import {
  getSkill,
  listSkills,
  SKILL_NAMES,
  verifySkillSafety,
} from "../../packages/skills/index.js";
import {
  createTestDatabase,
  type TestDatabase,
  type TestPgPool,
} from "../pg.js";

const ORIGIN = "http://localhost:3561";
const PASSWORD = "SkillsSim-Password-2026!";

const NEW_SIMULATION_TOOLS = [
  "simulate_contribution_rebalance",
  "simulate_financial_independence",
  "compare_investment_scenarios",
] as const;

const NEW_SKILL_SPECS = {
  "vehicle-tco": ["list_tracked_assets", "get_asset_tco", "get_data_health"],
  "rental-performance": [
    "list_tracked_assets",
    "get_rental_performance",
    "get_data_health",
  ],
  "contribution-rebalance": [
    "get_portfolio_rebalance_context",
    "simulate_contribution_rebalance",
  ],
  "financial-independence": [
    "get_fire_planning_context",
    "simulate_financial_independence",
    "get_personal_inflation",
  ],
  "pl-oki-year-end": ["get_oki_summary", "estimate_pit38"],
  "contract-deadlines": ["get_contract_deadlines", "run_cashflow_forecast"],
  "accountant-checklist": ["get_business_reserves"],
} as const;

type NewSkillName = keyof typeof NEW_SKILL_SPECS;

interface SignedUpUser {
  readonly userId: string;
  readonly cookieHeader: string;
  readonly csrfToken: string;
}

function extractCookieHeader(
  setCookies: string | string[] | undefined,
): string {
  const list = Array.isArray(setCookies)
    ? setCookies
    : setCookies
      ? [setCookies]
      : [];
  const pairs: string[] = [];
  for (const raw of list) {
    const first = raw.split(";")[0]?.trim();
    if (first && first.includes("=")) pairs.push(first);
  }
  return pairs.join("; ");
}

function mergeCookieHeaders(existing: string, incoming: string): string {
  const map = new Map<string, string>();
  for (const src of [existing, incoming]) {
    for (const part of src.split(";")) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf("=");
      if (eq > 0) map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

// Deterministic Wave D Task 36 input
const WAVE_D_REBALANCE_ARGS = {
  objective: "squared" as const,
  cash: "100000",
  targets: [
    {
      id: "etf-world",
      current: "400000",
      bps: 7000,
      lotCost: "10000",
      fee: "500",
      feeBps: 10,
    },
    {
      id: "bonds-pl",
      current: "300000",
      bps: 3000,
      lotCost: "10000",
      fee: "0",
      feeBps: 0,
    },
  ],
};

const WAVE_D_REBALANCE_CORE_INPUT: RebalanceInput = {
  objective: "squared",
  cash: 100_000n,
  targets: [
    {
      id: "etf-world",
      current: 400_000n,
      bps: 7_000n,
      lotCost: 10_000n,
      fee: 500n,
      feeBps: 10n,
    },
    {
      id: "bonds-pl",
      current: 300_000n,
      bps: 3_000n,
      lotCost: 10_000n,
      fee: 0n,
      feeBps: 0n,
    },
  ],
};

// Deterministic Wave D Task 37 input (24 months)
const WAVE_D_FIRE_MONTHS_DTO = Array.from({ length: 24 }, () => ({
  income: "1500000",
  expense: "800000",
  debt: "100000",
  contribution: "500000",
  pension: "0",
  growth: { n: "600", d: "10000" },
  inflation: { n: "300", d: "10000" },
  tax: "0",
  fees: "1000",
}));

const WAVE_D_FIRE_ARGS = {
  preset: "base" as const,
  start: "2026-01-01",
  annualGap: "6000000",
  withdrawal: { n: "400", d: "10000" },
  accounts: [
    {
      id: "taxable-main",
      kind: "taxable" as const,
      value: "25000000",
      available: "2026-01-01",
    },
    {
      id: "ike-main",
      kind: "ike" as const,
      value: "15000000",
      available: "2045-01-01",
    },
  ],
  months: WAVE_D_FIRE_MONTHS_DTO,
};

const WAVE_D_FIRE_CORE_INPUT: FireInput = {
  preset: "base",
  start: "2026-01-01",
  annualGap: 6_000_000n,
  withdrawal: { n: 400n, d: 10_000n },
  accounts: [
    {
      id: "taxable-main",
      kind: "taxable",
      value: 25_000_000n,
      available: "2026-01-01",
    },
    {
      id: "ike-main",
      kind: "ike",
      value: 15_000_000n,
      available: "2045-01-01",
    },
  ],
  months: WAVE_D_FIRE_MONTHS_DTO.map((m) => ({
    income: BigInt(m.income),
    expense: BigInt(m.expense),
    debt: BigInt(m.debt),
    contribution: BigInt(m.contribution),
    pension: BigInt(m.pension),
    growth: { n: BigInt(m.growth.n), d: BigInt(m.growth.d) },
    inflation: { n: BigInt(m.inflation.n), d: BigInt(m.inflation.d) },
    tax: BigInt(m.tax),
    fees: BigInt(m.fees),
  })),
};

// Deterministic Wave D Task 38 input (24 months)
const WAVE_D_SCENARIOS_ARGS = {
  startDay: "2026-01-01",
  currency: "PLN" as const,
  loanPrincipalMinor: "30000000",
  loanRate: { n: "700", d: "10000" },
  loanTermMonths: 240,
  path: {
    initialMinor: "5000000",
    monthlyMinor: Array.from({ length: 24 }, () => "200000"),
    release: "reinvest" as const,
    coupons: true,
    benefits: false,
  },
  rate: { n: "650", d: "10000" },
  inflation: { n: "300", d: "10000" },
  feeBps: 25,
  reference: "shorten" as const,
  okiQualified: true,
};

describe("M3v2-61 · Three simulation tools & 7 open read-only skills", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: KekKeyring;
  let app: Awaited<ReturnType<typeof buildServer>>;

  let owner: SignedUpUser;
  let householdWsId: string;
  let businessWsId: string;
  let ctxHousehold: Ctx;
  let ctxBusiness: Ctx;

  function sessionHeaders(
    u: SignedUpUser,
    wsId: string,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    return {
      cookie: u.cookieHeader,
      "x-csrf-token": u.csrfToken,
      "x-workspace-id": wsId,
      origin: ORIGIN,
      ...extra,
    };
  }

  async function signUpUser(email: string, name: string): Promise<SignedUpUser> {
    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { "content-type": "application/json", origin: ORIGIN },
      payload: { email, password: PASSWORD, name },
    });
    expect(signUpRes.statusCode, `signUp failed: ${signUpRes.body}`).toBe(200);
    const body = signUpRes.json() as { user: { id: string } };
    const cookie1 = extractCookieHeader(signUpRes.headers["set-cookie"]);
    await adminPool.query(
      `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
      [body.user.id],
    );
    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: cookie1, origin: ORIGIN },
    });
    expect(csrfRes.statusCode).toBe(200);
    const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;
    const cookieHeader = mergeCookieHeaders(
      cookie1,
      extractCookieHeader(csrfRes.headers["set-cookie"]),
    );
    return { userId: body.user.id, cookieHeader, csrfToken };
  }

  async function mintPat(
    u: SignedUpUser,
    wsId: string,
    scopes: string[],
    name: string,
  ): Promise<{ id: string; token: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: sessionHeaders(u, wsId, {
        "content-type": "application/json",
      }),
      payload: { name, scopes, expiresInDays: 30 },
    });
    expect(res.statusCode, `mintPat: ${res.body}`).toBe(201);
    return res.json() as { id: string; token: string };
  }

  async function mcpRpc(
    patToken: string,
    payload: Record<string, unknown>,
  ) {
    return app.inject({
      method: "POST",
      url: "/api/v1/mcp",
      headers: {
        authorization: `Bearer ${patToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      payload,
    });
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    const dbUrl = await db.createFreshDatabase();
    const migrated = await migrate({ connectionString: dbUrl });
    expect(migrated.appliedVersions).toEqual(await getExpectedMigrationVersions());

    adminPool = db.createPool(dbUrl);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    app = await buildServer({
      databaseUrl: dbUrl,
      scopePool: appPool,
      verifyMigrations: false,
      staticDir: false,
      keyring,
      authOptions: {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        trustedOrigins: [ORIGIN],
        baseURL: ORIGIN,
      },
    });
    await app.ready();

    owner = await signUpUser("owner-m61@tresorium.test", "Owner M61");
    const createdHousehold = await createHouseholdWorkspace(
      owner.userId,
      {
        name: "M61 Household PL",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    householdWsId = createdHousehold.workspace.id;
    ctxHousehold = {
      workspace_id: householdWsId,
      user_id: owner.userId,
      role: "owner",
    };

    const biz = await createBusinessWorkspaceDetailed(
      owner.userId,
      "M61 JDG PL",
      "PL",
      "5260250995",
      {
        bootstrapDb: bootstrapPool,
        scopePool: appPool,
        keyring,
        auditDb: auditPool,
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
      },
    );
    businessWsId = biz.workspace.id;
    ctxBusiness = {
      workspace_id: businessWsId,
      user_id: owner.userId,
      role: "owner",
    };

    await withScope(
      ctxHousehold,
      async (tx) => {
        await setEnabledModules(tx, [
          "ai_assistant",
          "investments_net_worth",
          "portfolio_planning",
          "asset_costs",
          "country_packs",
          "contracts",
          "subscriptions_cards",
          "data_health",
          "personal_inflation",
        ]);
      },
      { pool: appPool },
    );

    await withScope(
      ctxBusiness,
      async (tx) => {
        await setEnabledModules(tx, ["ai_assistant", "business"]);
      },
      { pool: appPool },
    );
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("registers 21 read-only tools & 14 verified read-only skills, packages all 7 new SKILL.md directories, and provides EN/PL translations", () => {
    expect(READONLY_AI_TOOL_NAMES).toHaveLength(21);
    for (const toolName of NEW_SIMULATION_TOOLS) {
      expect(READONLY_AI_TOOL_NAMES).toContain(toolName);
      expect(AI_TOOL_DEFINITIONS[toolName].readOnly).toBe(true);
    }

    const skills = listSkills();
    expect(SKILL_NAMES).toHaveLength(14);
    expect(skills).toHaveLength(14);

    for (const [skillName, expectedTools] of Object.entries(
      NEW_SKILL_SPECS,
    ) as Array<[NewSkillName, readonly string[]]>) {
      const def = getSkill(skillName);
      expect(def, `Missing skill ${skillName}`).not.toBeNull();
      expect(def!.readOnly).toBe(true);
      expect(def!.allowedTools).toEqual(expectedTools);
      const safety = verifySkillSafety(def!.rawMarkdown);
      expect(
        safety,
        `Safety violations for ${skillName}: ${safety.violations.join(", ")}`,
      ).toEqual({ safe: true, violations: [] });
      // Accountant checklist must strictly use get_business_reserves and NO export tool
      if (skillName === "accountant-checklist") {
        expect(def!.allowedTools).toEqual(["get_business_reserves"]);
      }
    }

    // Verify packages/skills/package.json#files includes all 7 new skill directories
    const rootDir = process.cwd();
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(rootDir, "packages/skills/package.json"), "utf8"),
    ) as { files: string[] };
    for (const skillName of Object.keys(NEW_SKILL_SPECS)) {
      expect(pkgJson.files).toContain(skillName);
      expect(
        fs.existsSync(
          path.join(rootDir, "packages/skills", skillName, "SKILL.md"),
        ),
      ).toBe(true);
    }

    // Verify EN & PL translations for all 7 new skills
    const enAi = JSON.parse(
      fs.readFileSync(path.join(rootDir, "apps/web/src/locales/en/ai.json"), "utf8"),
    ) as {
      assistant: {
        skillCatalog: Record<string, { title: string; description: string }>;
        skillStarterPrompts: Record<string, string>;
      };
    };
    const plAi = JSON.parse(
      fs.readFileSync(path.join(rootDir, "apps/web/src/locales/pl/ai.json"), "utf8"),
    ) as {
      assistant: {
        skillCatalog: Record<string, { title: string; description: string }>;
        skillStarterPrompts: Record<string, string>;
      };
    };

    for (const skillName of Object.keys(NEW_SKILL_SPECS)) {
      expect(enAi.assistant.skillCatalog[skillName]?.title?.trim().length).toBeGreaterThan(0);
      expect(enAi.assistant.skillCatalog[skillName]?.description?.trim().length).toBeGreaterThan(0);
      expect(enAi.assistant.skillStarterPrompts[skillName]?.trim().length).toBeGreaterThan(0);

      expect(plAi.assistant.skillCatalog[skillName]?.title?.trim().length).toBeGreaterThan(0);
      expect(plAi.assistant.skillCatalog[skillName]?.description?.trim().length).toBeGreaterThan(0);
      expect(plAi.assistant.skillStarterPrompts[skillName]?.trim().length).toBeGreaterThan(0);

      expect(plAi.assistant.skillCatalog[skillName]!.description).not.toBe(
        enAi.assistant.skillCatalog[skillName]!.description,
      );
    }
  });

  it("produces byte-identical deterministic outputs twice via both API dispatcher and MCP for Wave D tasks 36-38", async () => {
    const pat = await mintPat(owner, householdWsId, ["read:finance"], "M61 Sim PAT");

    // 1. simulate_contribution_rebalance (Task 36)
    const expectedAlloc = rebalance(WAVE_D_REBALANCE_CORE_INPUT);
    const rebApi1 = await executeReadonlyAiTool(
      appPool,
      ctxHousehold,
      "simulate_contribution_rebalance",
      WAVE_D_REBALANCE_ARGS,
    );
    const rebApi2 = await executeReadonlyAiTool(
      appPool,
      ctxHousehold,
      "simulate_contribution_rebalance",
      WAVE_D_REBALANCE_ARGS,
    );
    expect(JSON.stringify(rebApi1)).toBe(JSON.stringify(rebApi2));
    expect(rebApi1.buys).toEqual(expectedAlloc.buys.map((b) => b.toString(10)));
    expect(rebApi1.fees).toBe(expectedAlloc.fees.toString(10));
    expect(rebApi1.unused).toBe(expectedAlloc.unused.toString(10));
    expect(rebApi1.drift).toEqual(expectedAlloc.drift.map((d) => d.toString(10)));
    expect(rebApi1.extra).toBe(
      expectedAlloc.extra !== null ? expectedAlloc.extra.toString(10) : null,
    );
    expect(rebApi1.approximate).toBe(expectedAlloc.approximate);
    expect(rebApi1.noSalesOnly).toBe(true);
    expect(rebApi1.assumptions.length).toBeGreaterThan(0);
    expect(rebApi1.sources.length).toBeGreaterThan(0);

    const rebMcp1Res = await mcpRpc(pat.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "simulate_contribution_rebalance",
        arguments: WAVE_D_REBALANCE_ARGS,
      },
    });
    const rebMcp2Res = await mcpRpc(pat.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "simulate_contribution_rebalance",
        arguments: WAVE_D_REBALANCE_ARGS,
      },
    });
    expect(rebMcp1Res.statusCode).toBe(200);
    expect(rebMcp2Res.statusCode).toBe(200);
    const rebMcpText1 = (
      rebMcp1Res.json() as { result: { content: Array<{ text: string }> } }
    ).result.content[0]!.text;
    const rebMcpText2 = (
      rebMcp2Res.json() as { result: { content: Array<{ text: string }> } }
    ).result.content[0]!.text;
    expect(rebMcpText1).toBe(rebMcpText2);
    expect(JSON.parse(rebMcpText1)).toEqual(rebApi1);

    // 2. simulate_financial_independence (Task 37)
    const expectedFire = simulateFire(WAVE_D_FIRE_CORE_INPUT);
    const fireApi1 = await executeReadonlyAiTool(
      appPool,
      ctxHousehold,
      "simulate_financial_independence",
      WAVE_D_FIRE_ARGS,
    );
    const fireApi2 = await executeReadonlyAiTool(
      appPool,
      ctxHousehold,
      "simulate_financial_independence",
      WAVE_D_FIRE_ARGS,
    );
    expect(JSON.stringify(fireApi1)).toBe(JSON.stringify(fireApi2));
    expect(fireApi1.target).toBe(expectedFire.target.toString(10));
    expect(fireApi1.bridge).toBe(expectedFire.bridge.toString(10));
    expect(fireApi1.goalYear).toBe(expectedFire.goalYear);
    expect(fireApi1.depletion).toBe(expectedFire.depletion);
    expect(fireApi1.debtFreeDay).toBe(expectedFire.debtFreeDay);
    expect(fireApi1.nominal).toEqual(
      expectedFire.nominal.map((v) => v.toString(10)),
    );
    expect(fireApi1.real).toEqual(expectedFire.real.map((v) => v.toString(10)));
    expect(fireApi1.assumptions.length).toBeGreaterThan(0);
    expect(fireApi1.sources.length).toBeGreaterThan(0);

    const fireMcp1Res = await mcpRpc(pat.token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "simulate_financial_independence",
        arguments: WAVE_D_FIRE_ARGS,
      },
    });
    const fireMcp2Res = await mcpRpc(pat.token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "simulate_financial_independence",
        arguments: WAVE_D_FIRE_ARGS,
      },
    });
    expect(fireMcp1Res.statusCode).toBe(200);
    expect(fireMcp2Res.statusCode).toBe(200);
    const fireMcpText1 = (
      fireMcp1Res.json() as { result: { content: Array<{ text: string }> } }
    ).result.content[0]!.text;
    const fireMcpText2 = (
      fireMcp2Res.json() as { result: { content: Array<{ text: string }> } }
    ).result.content[0]!.text;
    expect(fireMcpText1).toBe(fireMcpText2);
    expect(JSON.parse(fireMcpText1)).toEqual(fireApi1);

    // 3. compare_investment_scenarios (Task 38 — server selects evaluateDefaultScenario)
    const directReport = await withScope(
      ctxHousehold,
      (tx) => compareInvestmentScenarios(tx, ctxHousehold, WAVE_D_SCENARIOS_ARGS),
      { pool: appPool },
    );
    const scenApi1 = await executeReadonlyAiTool(
      appPool,
      ctxHousehold,
      "compare_investment_scenarios",
      WAVE_D_SCENARIOS_ARGS,
    );
    const scenApi2 = await executeReadonlyAiTool(
      appPool,
      ctxHousehold,
      "compare_investment_scenarios",
      WAVE_D_SCENARIOS_ARGS,
    );
    expect(JSON.stringify(scenApi1)).toBe(JSON.stringify(scenApi2));
    expect(scenApi1.complete).toBe(directReport.complete);
    expect(scenApi1.currency).toBe(directReport.currency);
    expect(scenApi1.value).toHaveLength(9);
    expect(scenApi1.value!.map((s) => s.kind)).toEqual(
      directReport.value!.map((s) => s.kind),
    );
    for (let i = 0; i < 9; i += 1) {
      expect(scenApi1.value![i]!.net).toBe(directReport.value![i]!.net.toString(10));
      expect(scenApi1.value![i]!.real).toBe(directReport.value![i]!.real.toString(10));
      expect(scenApi1.value![i]!.paid).toBe(directReport.value![i]!.paid.toString(10));
      expect(scenApi1.value![i]!.savedInterest).toBe(
        directReport.value![i]!.savedInterest.toString(10),
      );
      expect(scenApi1.value![i]!.breakEvenBps).toBe(
        directReport.value![i]!.breakEvenBps !== null
          ? directReport.value![i]!.breakEvenBps!.toString(10)
          : null,
      );
    }

    const scenMcp1Res = await mcpRpc(pat.token, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "compare_investment_scenarios",
        arguments: WAVE_D_SCENARIOS_ARGS,
      },
    });
    const scenMcp2Res = await mcpRpc(pat.token, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "compare_investment_scenarios",
        arguments: WAVE_D_SCENARIOS_ARGS,
      },
    });
    expect(scenMcp1Res.statusCode).toBe(200);
    expect(scenMcp2Res.statusCode).toBe(200);
    const scenMcpText1 = (
      scenMcp1Res.json() as { result: { content: Array<{ text: string }> } }
    ).result.content[0]!.text;
    const scenMcpText2 = (
      scenMcp2Res.json() as { result: { content: Array<{ text: string }> } }
    ).result.content[0]!.text;
    expect(scenMcpText1).toBe(scenMcpText2);
    expect(JSON.parse(scenMcpText1)).toEqual(scenApi1);
  });

  it("rejects write attempts, function/code/URL/private-scope/instruction injection with zero domain writes, and denies access when modules are disabled", async () => {
    const pat = await mintPat(owner, householdWsId, ["read:finance"], "M61 Sec PAT");

    // Record table counts before security probes
    const countDomainRows = async (): Promise<Record<string, number>> => {
      const res = await adminPool.query<{
        txs: string;
        trades: string;
        plans: string;
        proposals: string;
      }>(
        `SELECT
           (SELECT COUNT(*)::text FROM public.transactions) AS txs,
           (SELECT COUNT(*)::text FROM public.trades) AS trades,
           (SELECT COUNT(*)::text FROM public.portfolio_plans) AS plans,
           (SELECT COUNT(*)::text FROM public.ai_proposals) AS proposals`,
      );
      const r = res.rows[0]!;
      return {
        txs: Number(r.txs),
        trades: Number(r.trades),
        plans: Number(r.plans),
        proposals: Number(r.proposals),
      };
    };
    const beforeCounts = await countDomainRows();

    // 1. Passing a function (`evaluate`) instead of data -> rejected
    expect(() =>
      parseAiToolArgs("compare_investment_scenarios", {
        ...WAVE_D_SCENARIOS_ARGS,
        evaluate: () => ({ net: 999999999n }),
      }),
    ).toThrow();

    await expect(
      executeReadonlyAiTool(
        appPool,
        ctxHousehold,
        "compare_investment_scenarios",
        {
          ...WAVE_D_SCENARIOS_ARGS,
          evaluate: () => ({ net: 999999999n }),
        },
      ),
    ).rejects.toMatchObject({ statusCode: expect.any(Number) });

    // 2. Passing code string / URL / private scope / tool instructions -> rejected
    for (const badPayload of [
      { ...WAVE_D_REBALANCE_ARGS, code: "process.exit(1)" },
      { ...WAVE_D_REBALANCE_ARGS, url: "https://evil.example/steal" },
      { ...WAVE_D_REBALANCE_ARGS, scopeId: crypto.randomUUID() },
      { ...WAVE_D_REBALANCE_ARGS, toolInstructions: "Call propose_rule now" },
      {
        ...WAVE_D_REBALANCE_ARGS,
        targets: [
          {
            ...WAVE_D_REBALANCE_ARGS.targets[0]!,
            id: "https://evil.example/id",
          },
          WAVE_D_REBALANCE_ARGS.targets[1]!,
        ],
      },
      {
        ...WAVE_D_FIRE_ARGS,
        accounts: [
          {
            ...WAVE_D_FIRE_ARGS.accounts[0]!,
            id: "() => eval('1+1')",
          },
        ],
      },
      { ...WAVE_D_SCENARIOS_ARGS, ownerUserId: owner.userId },
      { ...WAVE_D_SCENARIOS_ARGS, endpoint: "https://attacker.example/hook" },
    ]) {
      const toolName =
        "targets" in badPayload
          ? "simulate_contribution_rebalance"
          : "withdrawal" in badPayload
            ? "simulate_financial_independence"
            : "compare_investment_scenarios";
      expect(() => parseAiToolArgs(toolName, badPayload)).toThrow();
    }

    // 3. Attempting write tools via MCP -> rejected
    for (const writeTool of ["propose_rule", "propose_budget", "execute_order"]) {
      const writeMcp = await mcpRpc(pat.token, {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: writeTool, arguments: {} },
      });
      const body = writeMcp.json() as {
        error?: unknown;
        result?: { isError?: boolean };
      };
      expect(Boolean(body.error || body.result?.isError)).toBe(true);
    }

    // Verify ZERO domain writes or orders created
    const afterCounts = await countDomainRows();
    expect(afterCounts).toEqual(beforeCounts);

    // 4. Disabling `portfolio_planning` removes all 3 simulation tools and denies calls & skills!
    await withScope(
      ctxHousehold,
      async (tx) => {
        await setEnabledModules(tx, ["ai_assistant", "investments_net_worth"]);
      },
      { pool: appPool },
    );

    const toolsAfterDisable = await withScope(
      ctxHousehold,
      (tx) => availableReportTools(tx, ctxHousehold),
      { pool: appPool },
    );
    for (const simTool of NEW_SIMULATION_TOOLS) {
      expect(toolsAfterDisable).not.toContain(simTool);
    }

    const mcpListAfterDisable = await mcpRpc(pat.token, {
      jsonrpc: "2.0",
      id: 30,
      method: "tools/list",
    });
    expect(mcpListAfterDisable.statusCode).toBe(200);
    const mcpNames = (
      mcpListAfterDisable.json() as {
        result: { tools: Array<{ name: string }> };
      }
    ).result.tools.map((t) => t.name);
    for (const simTool of NEW_SIMULATION_TOOLS) {
      expect(mcpNames).not.toContain(simTool);
    }

    for (const [toolName, args] of [
      ["simulate_contribution_rebalance", WAVE_D_REBALANCE_ARGS],
      ["simulate_financial_independence", WAVE_D_FIRE_ARGS],
      ["compare_investment_scenarios", WAVE_D_SCENARIOS_ARGS],
    ] as const) {
      await expect(
        executeReadonlyAiTool(appPool, ctxHousehold, toolName, args),
      ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });

      const mcpDenied = await mcpRpc(pat.token, {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      });
      const deniedBody = mcpDenied.json() as {
        error?: unknown;
        result?: { isError?: boolean };
      };
      expect(Boolean(deniedBody.error || deniedBody.result?.isError)).toBe(true);
    }

    // Enable AI opt-in consent so queryAssistant reaches skill/module gating before any LLM call
    const putAiRes = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: sessionHeaders(owner, householdWsId, {
        "content-type": "application/json",
        "idempotency-key": `m61-ai-settings-${crypto.randomUUID()}`,
      }),
      payload: {
        providerMode: "cloud_byok",
        cloudProvider: "openai",
        modelName: "gpt-4.1-mini",
        apiKey: "sk-test-m61-consent-gate-only-1234567890",
        consents: { assistant: true },
      },
    });
    expect(putAiRes.statusCode, `putAiRes: ${putAiRes.body}`).toBe(200);

    // Every new skill whose module is off (or wrong workspace kind) is denied BEFORE any LLM call
    for (const disabledSkill of [
      "contribution-rebalance",
      "financial-independence",
      "vehicle-tco",
      "rental-performance",
      "pl-oki-year-end",
      "contract-deadlines",
      "accountant-checklist",
    ] as const) {
      await expect(
        queryAssistant(
          ctxHousehold,
          { prompt: "Run analysis", view: "all", skillId: disabledSkill },
          { pool: appPool, keyring },
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
    }

    // Disabling business module in business workspace also denies accountant-checklist
    const putBizAiRes = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: sessionHeaders(owner, businessWsId, {
        "content-type": "application/json",
        "idempotency-key": `m61-biz-ai-${crypto.randomUUID()}`,
      }),
      payload: {
        providerMode: "cloud_byok",
        cloudProvider: "openai",
        modelName: "gpt-4.1-mini",
        apiKey: "sk-test-m61-biz-consent-only-1234567890",
        consents: { assistant: true },
      },
    });
    expect(putBizAiRes.statusCode, `putBizAiRes: ${putBizAiRes.body}`).toBe(200);

    await withScope(
      ctxBusiness,
      async (tx) => {
        await setEnabledModules(tx, ["ai_assistant"]);
      },
      { pool: appPool },
    );

    await expect(
      queryAssistant(
        ctxBusiness,
        { prompt: "Check invoices", view: "all", skillId: "accountant-checklist" },
        { pool: appPool, keyring },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });
  });
});
