import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getTodayInTimeZone } from "../../apps/api/src/accounts.js";
import { loadLoanDue } from "../../apps/api/src/assets.js";
import { executeReadonlyAiTool, queryAssistant } from "../../apps/api/src/assistant.js";
import { getDataHealth } from "../../apps/api/src/dataHealth.js";
import { getOkiYearSummaryDetail } from "../../apps/api/src/oki.js";
import {
  createDiskStorageBackend,
  put as putDocument,
} from "../../apps/api/src/documents/store.js";
import {
  acceptInvite,
  changeRole,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  availableReportTools,
  loadAllowanceExcludedTransactionIds,
} from "../../apps/api/src/reportTools.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import { readActiveMembershipEpoch } from "../../apps/api/src/visibility.js";
import {
  addCalendarDays,
  balance,
  buildForecastMonthWindows,
  buildOccurrenceKey,
  type Ctx,
  type Day,
  frameUntrustedToolResult,
  type MoneyTx,
  projectLoanInstallmentDates,
  report,
  sanitizeForLlmToolResult,
  type Scope,
  setEnabledModules,
  TRESORIUM_PAT_PREFIX,
  TRESORIUM_REFRESH_TOKEN_PREFIX,
} from "../../packages/core/src/index.js";
import { NBP_TABLE_A_SOURCE } from "../../packages/country-packs/pl/fx.js";
import {
  migrate,
  type ScopeDb,
  withScope,
} from "../../packages/db/src/index.js";
import { upsertMarketQuote } from "../../packages/providers/src/fx.js";
import {
  createTestDatabase,
  type TestDatabase,
  type TestPgPool,
} from "../pg.js";

const ORIGIN = "http://localhost:3569";
const PASSWORD = "Block4-Audit-Regressions-2026!";

function minimalPdfBytes(label: string): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% ${label}\n%%EOF\n`,
    "utf8",
  );
}

class CookieJar {
  private readonly cookies = new Map<string, string>();
  absorb(rawHeaders: string | string[] | number | undefined): void {
    if (!rawHeaders) return;
    const list = Array.isArray(rawHeaders) ? rawHeaders : [String(rawHeaders)];
    for (const raw of list) {
      const first = raw.split(";")[0]?.trim();
      if (!first) continue;
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (value === "" || raw.toLowerCase().includes("max-age=0")) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }
  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

interface SignedUpUser {
  readonly userId: string;
  readonly email: string;
  readonly jar: CookieJar;
  readonly csrfToken: string;
}

describe("Wave E Block 4 Audit Regressions (C1, C2, I1, I2, I3, I4, I5)", () => {
  let db: TestDatabase;
  let dbUrl: string;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: KekKeyring;
  let tmpDir: string;
  let docStorage: ReturnType<typeof createDiskStorageBackend>;
  let app: Awaited<ReturnType<typeof buildServer>>;

  let ownerA: SignedUpUser;
  let memberB: SignedUpUser;
  let viewerC: SignedUpUser;

  const sessionHeaders = (
    u: SignedUpUser,
    workspaceId: string,
    extra: Record<string, string> = {},
  ): Record<string, string> => ({
    cookie: u.jar.header(),
    "x-csrf-token": u.csrfToken,
    "x-workspace-id": workspaceId,
    origin: ORIGIN,
    ...extra,
  });

  const signUp = async (email: string, name: string): Promise<SignedUpUser> => {
    const jar = new CookieJar();
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { "content-type": "application/json", origin: ORIGIN },
      payload: { email, password: PASSWORD, name },
    });
    expect(res.statusCode, `signUp(${email}): ${res.body}`).toBe(200);
    jar.absorb(res.headers["set-cookie"]);
    const userId = (res.json() as { user: { id: string } }).user.id;
    await adminPool.query(
      `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
      [userId],
    );
    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: jar.header(), origin: ORIGIN },
    });
    jar.absorb(csrfRes.headers["set-cookie"]);
    const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;
    return { userId, email, jar, csrfToken };
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    dbUrl = await db.createFreshDatabase();
    adminPool = db.createPool(dbUrl);
    await migrate({ connectionString: dbUrl });

    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-b4-audit-"));
    docStorage = createDiskStorageBackend(tmpDir);

    app = await buildServer({
      databaseUrl: dbUrl,
      scopePool: appPool,
      verifyMigrations: false,
      staticDir: false,
      rateLimit: false,
      keyring,
      documentStorage: docStorage,
      localAiOrigin: "http://127.0.0.1:11434",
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

    ownerA = await signUp("owner-b4@tresorium.test", "Owner B4");
    memberB = await signUp("member-b4@tresorium.test", "Member B4");
    viewerC = await signUp("viewer-b4@tresorium.test", "Viewer B4");
  }, 120_000);

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await db?.cleanup().catch(() => undefined);
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  // ===========================================================================
  // I4 & I5: Canonical PAT/RT masking + deterministic numeric DTO preservation
  // ===========================================================================
  it("I4 & I5: masks canonical trs_pat_/trs_rt_ tokens while preserving 16-digit Luhn-valid FIRE outputs", async () => {
    const syntheticPat = `${TRESORIUM_PAT_PREFIX}AbCdEfGhIjKlMnOpQrStUvWxYz012345`;
    const syntheticRt = `${TRESORIUM_REFRESH_TOKEN_PREFIX}ZyXwVuTsRqPoNmLkJiHgFeDcBa987654`;
    const syntheticPan = "4532015112830366";

    const rawMixed = {
      notes: `Leak probe: ${syntheticPat} and ${syntheticRt} and card ${syntheticPan}`,
      payee: `Vendor ${syntheticPat}`,
      target: syntheticPan,
      nominal: [syntheticPan, "100000"],
      real: [syntheticPan],
    };

    const sanitized = sanitizeForLlmToolResult(rawMixed);
    expect(sanitized.notes).not.toContain(syntheticPat);
    expect(sanitized.notes).not.toContain(syntheticRt);
    expect(sanitized.notes).not.toContain(syntheticPan);
    expect(sanitized.notes).toContain("[redacted]");
    expect(sanitized.payee).not.toContain(syntheticPat);
    // Numeric server-computed DTO keys preserve exact integer strings verbatim!
    expect(sanitized.target).toBe(syntheticPan);
    expect(sanitized.nominal[0]).toBe(syntheticPan);
    expect(sanitized.real[0]).toBe(syntheticPan);

    const framed = frameUntrustedToolResult("search_receipts", {
      items: [{ notes: `Pasted token ${syntheticPat}` }],
    });
    expect(framed).not.toContain(syntheticPat);
    expect(framed).toContain("[redacted]");

    // End-to-end simulate_financial_independence with exact 16-digit Luhn-valid target & nominal
    const ws = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "B4 I5 FIRE WS",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const ctx: Ctx = {
      workspace_id: ws.workspace.id,
      user_id: ownerA.userId,
      role: "owner",
    };
    await withScope(
      ctx,
      (tx) =>
        setEnabledModules(tx, [
          "investments_net_worth",
          "portfolio_planning",
          "ai_assistant",
        ]),
      { pool: appPool },
    );

    const fireResult = await executeReadonlyAiTool(
      appPool,
      ctx,
      "simulate_financial_independence",
      {
        preset: "base",
        start: "2026-01-01",
        annualGap: syntheticPan,
        withdrawal: { n: "1", d: "1" },
        accounts: [
          {
            id: "broker-1",
            kind: "taxable",
            value: syntheticPan,
            available: "2026-01-01",
          },
        ],
        months: [
          {
            income: "0",
            expense: "0",
            debt: "0",
            contribution: "0",
            pension: "0",
            growth: { n: "0", d: "10000" },
            inflation: { n: "0", d: "10000" },
            tax: "0",
            fees: "0",
          },
        ],
      },
    );
    expect(fireResult.target).toBe(syntheticPan);
    expect(fireResult.nominal[0]).toBe(syntheticPan);
    expect(fireResult.real[0]).toBe(syntheticPan);
  });

  // ===========================================================================
  // C1 & I3: OKI view isolation (ours rejected, mine vs all distinguishable)
  //          + Data Health OKI outage respects country_packs gate
  // ===========================================================================
  it("C1 & I3: blocks get_oki_summary & pl-oki-year-end in 'ours' view, isolates 'mine' vs 'all', and gates Data Health OKI outages on country_packs", async () => {
    const ws = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "B4 C1/I3 OKI PL WS",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = ws.workspace.id;
    const ctxOwner: Ctx = {
      workspace_id: wsId,
      user_id: ownerA.userId,
      role: "owner",
    };

    await withScope(
      ctxOwner,
      (tx) =>
        setEnabledModules(tx, [
          "household",
          "investments_net_worth",
          "country_packs",
          "data_health",
          "ai_assistant",
        ]),
      { pool: appPool },
    );

    // Resolve private and shared scopes for ownerA
    const scopesRes = await adminPool.query<{ id: string; visibility: string }>(
      `SELECT id, visibility FROM public.scopes
       WHERE workspace_id = $1::uuid
         AND (visibility = 'shared' OR owner_user_id = $2::uuid)`,
      [wsId, ownerA.userId],
    );
    const privScopeId = scopesRes.rows.find((r) => r.visibility === "private")!.id;
    const sharedScopeId = scopesRes.rows.find((r) => r.visibility === "shared")!.id;

    // Seed TWO OKI portfolios & accounts for ownerA inside a single atomic CTE
    // (satisfying deferred oki_accounts constraint trigger):
    // - Private OKI account: 60,000.00 PLN (6_000_000 gr) + foreign div withheld 12,300 gr
    // - Shared OKI account:  80,000.00 PLN (8_000_000 gr) + foreign div withheld 45,600 gr
    const privPortfolioId = crypto.randomUUID();
    const sharedPortfolioId = crypto.randomUUID();
    const okiSeedClient = await adminPool.connect();
    try {
      await okiSeedClient.query("BEGIN");
      await okiSeedClient.query(
        `INSERT INTO public.portfolios (id, workspace_id, scope_id, owner_user_id, visibility, name, currency, tax_wrapper)
         VALUES
           ($1::uuid, $3::uuid, $4::uuid, $6::uuid, 'private', 'Private OKI B4', 'PLN', 'oki'),
           ($2::uuid, $3::uuid, $5::uuid, $6::uuid, 'shared', 'Shared OKI B4', 'PLN', 'oki')`,
        [privPortfolioId, sharedPortfolioId, wsId, privScopeId, sharedScopeId, ownerA.userId],
      );
      await okiSeedClient.query(
        `INSERT INTO public.oki_accounts (workspace_id, scope_id, owner_user_id, visibility, portfolio_id, taxpayer_user_id, taxpayer_confirmed, institution_name, account_form, opened_on)
         VALUES
           ($1::uuid, $2::uuid, $4::uuid, 'private', $5::uuid, $4::uuid, true, 'Private Broker PL', 'brokerage', '2027-01-01'),
           ($1::uuid, $3::uuid, $4::uuid, 'shared',  $6::uuid, $4::uuid, true, 'Shared Broker PL',  'brokerage', '2027-01-01')`,
        [wsId, privScopeId, sharedScopeId, ownerA.userId, privPortfolioId, sharedPortfolioId],
      );
      await okiSeedClient.query("COMMIT");
    } catch (err) {
      await okiSeedClient.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      okiSeedClient.release();
    }

    // Create published valuation runs and full-year 2027 oki_days for BOTH private & shared
    const privRunId = crypto.randomUUID();
    const sharedRunId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO public.valuation_runs (id, workspace_id, scope_id, owner_user_id, visibility, generation, state, is_active, base_currency, from_day, to_day, source_revision, membership_epoch, published_at)
       VALUES
         ($1::uuid, $3::uuid, $4::uuid, $6::uuid, 'private', 1, 'published', true, 'PLN', '2027-01-01', '2027-12-31', 'b4-priv-v1', 1, now()),
         ($2::uuid, $3::uuid, $5::uuid, $6::uuid, 'shared',  1, 'published', true, 'PLN', '2027-01-01', '2027-12-31', 'b4-shared-v1', 1, now())`,
      [privRunId, sharedRunId, wsId, privScopeId, sharedScopeId, ownerA.userId],
    );

    await adminPool.query(
      `INSERT INTO public.oki_days (workspace_id, scope_id, owner_user_id, visibility, run_id, portfolio_id, day, oki_group, minor, source_day, missing_codes)
       SELECT $1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, d::date, 'investment', 6000000::bigint, d::date, '{}'::text[]
       FROM generate_series('2027-01-01'::date, '2027-12-31'::date, interval '1 day') AS d`,
      [wsId, privScopeId, ownerA.userId, privRunId, privPortfolioId],
    );
    await adminPool.query(
      `INSERT INTO public.oki_days (workspace_id, scope_id, owner_user_id, visibility, run_id, portfolio_id, day, oki_group, minor, source_day, missing_codes)
       SELECT $1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, d::date, 'investment', 8000000::bigint, d::date, '{}'::text[]
       FROM generate_series('2027-01-01'::date, '2027-12-31'::date, interval '1 day') AS d`,
      [wsId, sharedScopeId, ownerA.userId, sharedRunId, sharedPortfolioId],
    );

    // Seed foreign dividends on private (12_300) and shared (45_600) OKI portfolios
    const instRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.instruments (kind, symbol, name, currency)
       VALUES ('etf', 'B4VWCE', 'B4 World ETF', 'PLN')
       RETURNING id`,
    );
    const instId = instRes.rows[0]!.id;
    await adminPool.query(
      `INSERT INTO public.dividends (workspace_id, scope_id, owner_user_id, visibility, portfolio_id, instrument_id, country, pay_day, withholding_tax_day, fee_tax_day, gross_minor, gross_currency, withheld_minor, withheld_currency, fee_minor, fee_currency, net_minor, net_currency, gross_pln, withheld_pln, fee_pln, net_pln, fx_pending)
       VALUES
         ($1::uuid, $2::uuid, $4::uuid, 'private', $5::uuid, $7::uuid, 'US', '2027-06-15', '2027-06-15', '2027-06-15', 100000, 'PLN', 12300, 'PLN', 0, 'PLN', 87700, 'PLN', 100000, 12300, 0, 87700, false),
         ($1::uuid, $3::uuid, $4::uuid, 'shared',  $6::uuid, $7::uuid, 'US', '2027-06-20', '2027-06-20', '2027-06-20', 200000, 'PLN', 45600, 'PLN', 0, 'PLN', 154400, 'PLN', 200000, 45600, 0, 154400, false)`,
      [wsId, privScopeId, sharedScopeId, ownerA.userId, privPortfolioId, sharedPortfolioId, instId],
    );

    // 1. availableReportTools omits get_oki_summary in 'ours' view, keeps it in 'mine' and 'all'
    const toolsOurs = await withScope(
      ctxOwner,
      (tx) => availableReportTools(tx, ctxOwner, { view: "ours" }),
      { pool: appPool },
    );
    const toolsMine = await withScope(
      ctxOwner,
      (tx) => availableReportTools(tx, ctxOwner, { view: "mine" }),
      { pool: appPool },
    );
    const toolsAll = await withScope(
      ctxOwner,
      (tx) => availableReportTools(tx, ctxOwner, { view: "all" }),
      { pool: appPool },
    );
    expect(toolsOurs).not.toContain("get_oki_summary");
    expect(toolsMine).toContain("get_oki_summary");
    expect(toolsAll).toContain("get_oki_summary");

    // 2. Direct dispatch rejects get_oki_summary in 'ours' (both pinnedView and explicit view arg)
    await expect(
      executeReadonlyAiTool(
        appPool,
        ctxOwner,
        "get_oki_summary",
        { year: 2027 },
        undefined,
        { pinnedView: "ours" },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "TOOL_UNAVAILABLE_IN_VIEW" });

    await expect(
      executeReadonlyAiTool(appPool, ctxOwner, "get_oki_summary", {
        year: 2027,
        view: "ours",
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "TOOL_UNAVAILABLE_IN_VIEW" });

    // 3. queryAssistant with pl-oki-year-end in 'ours' fails BEFORE any outbound provider call!
    let providerCalls = 0;
    const spyServer = http.createServer((_req, res) => {
      providerCalls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "response", output: [] }));
    });
    await new Promise<void>((resolve) => spyServer.listen(0, "127.0.0.1", resolve));
    const spyPort = (spyServer.address() as { port: number }).port;
    const spyOrigin = `http://127.0.0.1:${spyPort}`;
    try {
      const settingsRes = await app.inject({
        method: "PUT",
        url: "/api/v1/ai/settings",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-ai-set-${crypto.randomUUID()}`,
        }),
        payload: {
          providerMode: "local_operator",
          localModelName: "local-test-model",
          consents: { assistant: true },
        },
      });
      expect(settingsRes.statusCode, `ai settings: ${settingsRes.body}`).toBe(200);

      await expect(
        queryAssistant(
          ctxOwner,
          {
            prompt: "Summarize my OKI limit usage",
            view: "ours",
            skillId: "pl-oki-year-end",
          },
          {
            pool: appPool,
            keyring,
            localAiOrigin: spyOrigin,
          },
        ),
      ).rejects.toMatchObject({ statusCode: 403, code: "TOOL_UNAVAILABLE_IN_VIEW" });
      expect(providerCalls).toBe(0);
    } finally {
      await new Promise<void>((resolve) => spyServer.close(() => resolve()));
    }

    // 4. 'mine' vs 'all' produce distinguishable exact private vs combined OKI totals
    const okiMine = await executeReadonlyAiTool(
      appPool,
      ctxOwner,
      "get_oki_summary",
      { year: 2027, asOf: "2027-12-31", view: "mine" },
    );
    const okiAll = await executeReadonlyAiTool(
      appPool,
      ctxOwner,
      "get_oki_summary",
      { year: 2027, asOf: "2027-12-31", view: "all" },
    );
    expect(okiMine.value).not.toBeNull();
    expect(okiAll.value).not.toBeNull();
    // Private only: 60k PLN <= 100k limit -> base 0, tax 0, foreignWithheld 12300
    expect(okiMine.value!.annual.usedInvestment).toBe("6000000");
    expect(okiMine.value!.annual.base).toBe("0");
    expect(okiMine.value!.annual.tax).toBe("0");
    expect(okiMine.value!.foreignWithheld).toBe("12300");
    expect(okiMine.assumptions.join(" ")).toContain("view=mine");
    // All (private 60k + shared 80k = 140k PLN): 100k exempt, 40k taxable base, tax > 0, foreignWithheld 57900
    expect(okiAll.value!.annual.usedInvestment).toBe("10000000");
    expect(okiAll.value!.annual.base).toBe("4000000");
    expect(BigInt(okiAll.value!.annual.tax)).toBeGreaterThan(0n);
    expect(okiAll.value!.foreignWithheld).toBe("57900");

    // 4b. C1: Institution-only statement fallback MUST resolve against the COMPLETE
    //     account identity set BEFORE applying view='mine', preserving ambiguity when
    //     both a private and a shared OKI account exist at the same institution!
    const sharedInstPrivPortfolioId = crypto.randomUUID();
    const sameInstClient = await adminPool.connect();
    try {
      await sameInstClient.query("BEGIN");
      await sameInstClient.query(
        `INSERT INTO public.portfolios (id, workspace_id, scope_id, owner_user_id, visibility, name, currency, tax_wrapper)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'Private SameInst OKI B4', 'PLN', 'oki')`,
        [sharedInstPrivPortfolioId, wsId, privScopeId, ownerA.userId],
      );
      await sameInstClient.query(
        `INSERT INTO public.oki_accounts (workspace_id, scope_id, owner_user_id, visibility, portfolio_id, taxpayer_user_id, taxpayer_confirmed, institution_name, account_form, opened_on)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $3::uuid, true, 'Shared Broker PL', 'brokerage', '2027-01-01')`,
        [wsId, privScopeId, ownerA.userId, sharedInstPrivPortfolioId],
      );
      await sameInstClient.query("COMMIT");
    } catch (err) {
      await sameInstClient.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      sameInstClient.release();
    }
    // Publish generation=2 private valuation run covering BOTH private OKI accounts cleanly
    const privRun2Id = crypto.randomUUID();
    const privRun2Client = await adminPool.connect();
    try {
      await privRun2Client.query("BEGIN");
      await privRun2Client.query(
        `UPDATE public.valuation_runs SET is_active = false WHERE id = $1::uuid`,
        [privRunId],
      );
      await privRun2Client.query(
        `INSERT INTO public.valuation_runs (id, workspace_id, scope_id, owner_user_id, visibility, generation, state, is_active, base_currency, from_day, to_day, source_revision, membership_epoch, published_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 2, 'published', true, 'PLN', '2027-01-01', '2027-12-31', 'b4-priv-v2', 1, now())`,
        [privRun2Id, wsId, privScopeId, ownerA.userId],
      );
      await privRun2Client.query(
        `INSERT INTO public.oki_days (workspace_id, scope_id, owner_user_id, visibility, run_id, portfolio_id, day, oki_group, minor, source_day, missing_codes)
         SELECT $1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, d::date, 'investment', 6000000::bigint, d::date, '{}'::text[]
         FROM generate_series('2027-01-01'::date, '2027-12-31'::date, interval '1 day') AS d`,
        [wsId, privScopeId, ownerA.userId, privRun2Id, privPortfolioId],
      );
      await privRun2Client.query(
        `INSERT INTO public.oki_days (workspace_id, scope_id, owner_user_id, visibility, run_id, portfolio_id, day, oki_group, minor, source_day, missing_codes)
         SELECT $1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, d::date, 'investment', 1000000::bigint, d::date, '{}'::text[]
         FROM generate_series('2027-01-01'::date, '2027-12-31'::date, interval '1 day') AS d`,
        [wsId, privScopeId, ownerA.userId, privRun2Id, sharedInstPrivPortfolioId],
      );
      await privRun2Client.query("COMMIT");
    } catch (err) {
      await privRun2Client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      privRun2Client.release();
    }

    const ambigStmtId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO public.oki_statements (id, workspace_id, scope_id, owner_user_id, visibility, institution_ref, account_ref, year, version, statement_kind, mean_s, mean_i, mean_n, source, confirmed_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'Shared Broker PL', 'NON-UUID-AMBIGUOUS-REF', 2027, 1, 'account_reconciliation', 0, 9000000, 0, 'manual', now())`,
      [ambigStmtId, wsId, privScopeId, ownerA.userId],
    );
    const okiAmbigAll = await executeReadonlyAiTool(
      appPool,
      ctxOwner,
      "get_oki_summary",
      { year: 2027, asOf: "2027-12-31", view: "all" },
    );
    const okiAmbigMine = await executeReadonlyAiTool(
      appPool,
      ctxOwner,
      "get_oki_summary",
      { year: 2027, asOf: "2027-12-31", view: "mine" },
    );
    expect(okiAmbigAll.complete).toBe(false);
    expect(okiAmbigAll.missing).toContain("AMBIGUOUS_OKI_STATEMENT_MATCH");
    expect(okiAmbigMine.complete).toBe(false);
    expect(okiAmbigMine.missing).toContain("AMBIGUOUS_OKI_STATEMENT_MATCH");
    expect(okiAmbigMine.value).toBeNull();
    await adminPool.query(`DELETE FROM public.oki_statements WHERE id = $1::uuid`, [ambigStmtId]);

    // 4c. C1 Data Health view propagation: a superseded statement chain reconciling ONLY
    //     the shared OKI account with a tax discrepancy MUST appear in getDataHealth('all')
    //     and MUST NOT appear in getDataHealth('mine')!
    const sharedStmtV1Id = crypto.randomUUID();
    const sharedStmtV2Id = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO public.oki_statements (id, workspace_id, scope_id, owner_user_id, visibility, institution_ref, account_ref, year, version, supersedes_id, statement_kind, mean_s, mean_i, mean_n, source, confirmed_at)
       VALUES
         ($1::uuid, $3::uuid, $4::uuid, $5::uuid, 'private', 'Shared Broker PL', $6::text, 2027, 1, NULL, 'account_reconciliation', 0, 8000000, 0, 'manual', now()),
         ($2::uuid, $3::uuid, $4::uuid, $5::uuid, 'private', 'Shared Broker PL', $6::text, 2027, 2, $1::uuid, 'account_reconciliation', 0, 15000000, 0, 'manual', now())`,
      [sharedStmtV1Id, sharedStmtV2Id, wsId, privScopeId, ownerA.userId, sharedPortfolioId],
    );
    const healthStmtAll = await withScope(
      ctxOwner,
      (tx) => getDataHealth(tx, "all", { from: "2027-01-01", to: "2028-01-01" }),
      { pool: appPool },
    );
    const healthStmtMine = await withScope(
      ctxOwner,
      (tx) => getDataHealth(tx, "mine", { from: "2027-01-01", to: "2028-01-01" }),
      { pool: appPool },
    );
    expect(
      healthStmtAll.value!.some(
        (i) => i.params.reconciliationKind === "oki_statement" && i.resourceId === sharedStmtV2Id,
      ),
    ).toBe(true);
    expect(
      healthStmtMine.value!.some(
        (i) => i.params.reconciliationKind === "oki_statement" && i.resourceId === sharedStmtV2Id,
      ),
    ).toBe(false);
    await adminPool.query(
      `DELETE FROM public.oki_statements WHERE id IN ($1::uuid, $2::uuid)`,
      [sharedStmtV2Id, sharedStmtV1Id],
    );

    // 4d. C1 Colliding shared statements: TWO statements resolving to the SAME active
    //     shared OKI account (one by portfolio UUID, one by portfolio name 'Shared OKI B4')
    //     collide in Pass 3 -> ambiguous in 'all', but MUST BOTH be excluded in 'mine'
    //     so they never appear in response.statements or invalidate the private summary!
    const colMineBefore = await withScope(
      ctxOwner,
      (tx) => getOkiYearSummaryDetail(tx, ctxOwner, 2027, { asOf: "2027-12-31", view: "mine" }),
      { pool: appPool },
    );
    const colSharedByUuidId = crypto.randomUUID();
    const colSharedByNameId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO public.oki_statements (id, workspace_id, scope_id, owner_user_id, visibility, institution_ref, account_ref, year, version, statement_kind, mean_s, mean_i, mean_n, source, confirmed_at)
       VALUES
         ($1::uuid, $3::uuid, $4::uuid, $5::uuid, 'private', 'Shared Broker PL', $6::text, 2027, 1, 'account_reconciliation', 0, 8100000, 0, 'manual', now()),
         ($2::uuid, $3::uuid, $4::uuid, $5::uuid, 'private', 'Shared Broker PL', 'Shared OKI B4', 2027, 1, 'account_reconciliation', 0, 8200000, 0, 'manual', now())`,
      [colSharedByUuidId, colSharedByNameId, wsId, privScopeId, ownerA.userId, sharedPortfolioId],
    );
    const colAll = await executeReadonlyAiTool(
      appPool,
      ctxOwner,
      "get_oki_summary",
      { year: 2027, asOf: "2027-12-31", view: "all" },
    );
    expect(colAll.complete).toBe(false);
    expect(colAll.missing).toContain("AMBIGUOUS_OKI_STATEMENT_MATCH");
    expect(colAll.value).toBeNull();

    const colMineDetail = await withScope(
      ctxOwner,
      (tx) => getOkiYearSummaryDetail(tx, ctxOwner, 2027, { asOf: "2027-12-31", view: "mine" }),
      { pool: appPool },
    );
    expect(colMineDetail.report.missing).not.toContain("AMBIGUOUS_OKI_STATEMENT_MATCH");
    expect(colMineDetail.report.missing).toEqual(colMineBefore.report.missing);
    expect(colMineDetail.report.complete).toBe(colMineBefore.report.complete);
    expect(colMineDetail.response.statements).toEqual([]);
    expect(
      colMineDetail.response.statements.some(
        (s) => s.id === colSharedByUuidId || s.id === colSharedByNameId,
      ),
    ).toBe(false);
    const colMineTool = await executeReadonlyAiTool(
      appPool,
      ctxOwner,
      "get_oki_summary",
      { year: 2027, asOf: "2027-12-31", view: "mine" },
    );
    expect(colMineTool.missing).not.toContain("AMBIGUOUS_OKI_STATEMENT_MATCH");
    expect(colMineTool.value).not.toBeNull();
    // 60k Private OKI B4 + 10k Private SameInst OKI B4 = 70k PLN (<= 100k limit -> tax 0)
    expect(colMineTool.value!.annual.usedInvestment).toBe("7000000");
    expect(colMineTool.value!.annual.tax).toBe("0");

    await adminPool.query(
      `DELETE FROM public.oki_statements WHERE id IN ($1::uuid, $2::uuid)`,
      [colSharedByUuidId, colSharedByNameId],
    );

    // 5. I3: Seed an OKI valuation outage on 2027-07-01 (append-only oki_days -> generation 2 run),
    // verify visible when country_packs ON, hidden when OFF
    const sharedRun2Id = crypto.randomUUID();
    const okiOutageClient = await adminPool.connect();
    try {
      await okiOutageClient.query("BEGIN");
      await okiOutageClient.query(
        `UPDATE public.valuation_runs SET is_active = false WHERE id = $1::uuid`,
        [sharedRunId],
      );
      await okiOutageClient.query(
        `INSERT INTO public.valuation_runs (id, workspace_id, scope_id, owner_user_id, visibility, generation, state, is_active, base_currency, from_day, to_day, source_revision, membership_epoch, published_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', 2, 'published', true, 'PLN', '2027-01-01', '2027-12-31', 'b4-shared-v2', 1, now())`,
        [sharedRun2Id, wsId, sharedScopeId, ownerA.userId],
      );
      await okiOutageClient.query(
        `INSERT INTO public.oki_days (workspace_id, scope_id, owner_user_id, visibility, run_id, portfolio_id, day, oki_group, minor, source_day, missing_codes)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2027-07-01'::date, 'investment', NULL, NULL, ARRAY['MISSING_PRICE']::text[])`,
        [wsId, sharedScopeId, ownerA.userId, sharedRun2Id, sharedPortfolioId],
      );
      await okiOutageClient.query("COMMIT");
    } catch (err) {
      await okiOutageClient.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      okiOutageClient.release();
    }

    const healthOn = await withScope(
      ctxOwner,
      (tx) =>
        getDataHealth(tx, "all", { from: "2027-01-01", to: "2028-01-01" }),
      { pool: appPool },
    );
    expect(
      healthOn.value!.some((i) => i.params.gapKind === "oki_daily_valuation"),
    ).toBe(true);

    // Disable country_packs while keeping investments_net_worth & data_health enabled
    await withScope(
      ctxOwner,
      (tx) =>
        setEnabledModules(tx, [
          "household",
          "investments_net_worth",
          "data_health",
          "ai_assistant",
        ]),
      { pool: appPool },
    );
    const healthCountryPackOff = await withScope(
      ctxOwner,
      (tx) =>
        getDataHealth(tx, "all", { from: "2027-01-01", to: "2028-01-01" }),
      { pool: appPool },
    );
    expect(
      healthCountryPackOff.value!.some(
        (i) => i.params.gapKind === "oki_daily_valuation",
      ),
    ).toBe(false);

    const toolHealthOff = await executeReadonlyAiTool(
      appPool,
      ctxOwner,
      "get_data_health",
      { view: "all", period: { from: "2027-01-01", to: "2028-01-01" } },
    );
    expect(
      toolHealthOff.value!.some(
        (i) => i.params.gapKind === "oki_daily_valuation",
      ),
    ).toBe(false);
  });

  // ===========================================================================
  // C2 & I1: Numerical invariance across spending, budgets, forecast & inflation
  //          for guardian, non-guardian member & viewer + >100 receipt SQL filter
  // ===========================================================================
  it("C2 & I1: achieves exact numerical invariance across financial aggregates (whole tx, splits, balances, L2 basket) and SQL-level receipt pagination with >100 docs", async () => {
    const ws = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "B4 C2/I1 Allowances WS",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = ws.workspace.id;
    const ctxOwner: Ctx = {
      workspace_id: wsId,
      user_id: ownerA.userId,
      role: "owner",
    };

    const invB = await invite(ctxOwner, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, invB, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const invC = await invite(ctxOwner, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerC.userId, invC, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const ctxMember: Ctx = {
      workspace_id: wsId,
      user_id: memberB.userId,
      role: "member",
    };
    const ctxViewer: Ctx = {
      workspace_id: wsId,
      user_id: viewerC.userId,
      role: "viewer",
    };

    await withScope(
      ctxOwner,
      (tx) =>
        setEnabledModules(tx, [
          "household",
          "budgets",
          "subscriptions_cards",
          "receipts_invoices",
          "personal_inflation",
          "family_allowances",
          "ai_assistant",
        ]),
      { pool: appPool },
    );

    const scopesRes = await adminPool.query<{ id: string; visibility: string }>(
      `SELECT id, visibility FROM public.scopes
       WHERE workspace_id = $1::uuid AND visibility = 'shared' LIMIT 1`,
      [wsId],
    );
    const sharedScopeId = scopesRes.rows[0]!.id;
    const sharedScope: Scope = {
      workspace_id: wsId,
      scope_id: sharedScopeId,
      owner_user_id: ownerA.userId,
      visibility: "shared",
    };

    // Seed normal shared account, category, monthly budget, and normal transactions
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2-acc-${crypto.randomUUID()}`,
      }),
      payload: {
        name: "Household Main PLN",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "1000000",
        openingBalanceOn: "2025-01-01",
        openingState: "known",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accId = (accRes.json() as { account: { id: string } }).account.id;

    const catRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2-cat-${crypto.randomUUID()}`,
      }),
      payload: {
        name: "Groceries B4",
        kind: "expense",
        visibility: "shared",
      },
    });
    expect(catRes.statusCode).toBe(201);
    const catId = (catRes.json() as { category: { id: string } }).category.id;

    const budRes = await app.inject({
      method: "POST",
      url: "/api/v1/budgets",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2-bud-${crypto.randomUUID()}`,
      }),
      payload: {
        name: "Groceries Monthly B4",
        periodKind: "monthly",
        limitMinor: "200000",
        startsOn: "2026-01-01",
        rollover: true,
        categoryIds: [catId],
        visibility: "shared",
      },
    });
    expect(budRes.statusCode).toBe(201);

    const postTx = async (bookedOn: string, amountMinor: string, payee: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2-tx-${crypto.randomUUID()}`,
        }),
        payload: {
          accountId: accId,
          bookedOn,
          amountMinor,
          payee,
          title: payee,
          categoryId: catId,
        },
      });
      expect(res.statusCode, `postTx(${payee}): ${res.body}`).toBe(201);
      return (res.json() as { transaction: { id: string } }).transaction.id;
    };

    // Normal baseline transactions (trailing history + base & current inflation periods)
    await postTx("2025-03-10", "-10000", "Normal Base Shop");
    await postTx("2026-01-12", "-25000", "Normal Jan Shop");
    await postTx("2026-02-12", "-30000", "Normal Feb Shop");
    const normalCurTxId = await postTx("2026-03-10", "-40000", "Normal Mar Shop");

    // Grant ownerA Level 2 receipt basket consent + seed a normal receipt SKU in base & current
    const consentRes = await app.inject({
      method: "PUT",
      url: "/api/v1/personal-inflation/basket",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2-consent-${crypto.randomUUID()}`,
      }),
      payload: {
        expectedRevision: "0",
        consentGranted: true,
        sharedSummaryOptIn: true,
      },
    });
    expect(consentRes.statusCode, `consentRes: ${consentRes.body}`).toBe(200);

    // Helper to capture all 4 aggregates for a caller
    const captureAggregates = async (caller: Ctx, includeL2: boolean) => {
      const spending = await executeReadonlyAiTool(
        appPool,
        caller,
        "get_spending_breakdown",
        { view: "all", from: "2026-03-01", to: "2026-03-31" },
      );
      const budgets = await executeReadonlyAiTool(
        appPool,
        caller,
        "get_budget_status",
        { view: "all", month: "2026-03" },
      );
      const forecast = await executeReadonlyAiTool(
        appPool,
        caller,
        "run_cashflow_forecast",
        { view: "all", months: 3 },
      );
      const inflationL1 = await executeReadonlyAiTool(
        appPool,
        caller,
        "get_personal_inflation",
        {
          view: "all",
          base: { from: "2025-03-01", to: "2025-04-01" },
          current: { from: "2026-03-01", to: "2026-04-01" },
          level: 1,
        },
      );
      const inflationL2 = includeL2
        ? await executeReadonlyAiTool(appPool, caller, "get_personal_inflation", {
            view: "all",
            base: { from: "2025-03-01", to: "2025-04-01" },
            current: { from: "2026-03-01", to: "2026-04-01" },
            level: 2,
          })
        : null;
      return { spending, budgets, forecast, inflationL1, inflationL2 };
    };

    // WORLD A: Baseline BEFORE any child allowance records
    const baselineOwner = await captureAggregates(ctxOwner, true);
    const baselineMember = await captureAggregates(ctxMember, false);
    const baselineViewer = await captureAggregates(ctxViewer, false);

    // WORLD B: Add child allowance program (ownerA sole guardian) +
    //   1) whole reconciled tx in 2026-03 (-5000) and in trailing 2026-01 (-7000)
    //   2) split tx (-9000 = -4000 + -5000) with one split reconciled to allowance entry
    //   3) receipt linked to reconciled allowance tx + confirmed L2 basket_item on it!
    const allowWholeMarTxId = await postTx("2026-03-15", "-5000", "ATM Pocket Money Mar");
    const allowWholeJanTxId = await postTx("2026-01-18", "-7000", "ATM Pocket Money Jan");

    const splitTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2-split-${crypto.randomUUID()}`,
      }),
      payload: {
        accountId: accId,
        bookedOn: "2026-03-16",
        amountMinor: "-9000",
        payee: "Mixed Mall Checkout",
        title: "Mixed shopping + allowance split",
        splits: [
          { amountMinor: "-4000", categoryId: catId, note: "Household item" },
          { amountMinor: "-5000", categoryId: catId, note: "Allowance split" },
        ],
      },
    });
    expect(splitTxRes.statusCode, `splitTxRes: ${splitTxRes.body}`).toBe(201);
    const splitTxId = (splitTxRes.json() as { transaction: { id: string } }).transaction.id;
    const splitsRows = await adminPool.query<{ id: string; amount_minor: string }>(
      `SELECT id, amount_minor::text FROM public.splits
       WHERE transaction_id = $1::uuid ORDER BY amount_minor ASC`,
      [splitTxId],
    );
    const allowanceSplitId = splitsRows.rows.find((r) => r.amount_minor === "-5000")!.id;

    // Create allowance program & grant entries
    const progRes = await app.inject({
      method: "POST",
      url: "/api/v1/allowances",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2-prog-${crypto.randomUUID()}`,
      }),
      payload: {
        alias: "Zosia Secret B4",
        currency: "PLN",
        cadence: "weekly",
        defaultGrantMinor: "5000",
        nextOn: "2026-03-22",
        visibility: "shared",
        jars: [{ name: "Spend Jar", bps: 10000 }],
      },
    });
    expect(progRes.statusCode, `progRes: ${progRes.body}`).toBe(201);
    const progBody = progRes.json() as {
      program: { id: string };
      jars: Array<{ id: string }>;
    };
    const jarId = progBody.jars[0]!.id;

    const grantRes = await app.inject({
      method: "POST",
      url: `/api/v1/allowances/${progBody.program.id}/grants`,
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2-grant-${crypto.randomUUID()}`,
      }),
      payload: {
        amountMinor: "50000",
        currency: "PLN",
        occurrence: "2026-W11",
        occurredOn: "2026-03-01",
        title: "Initial Grant",
      },
    });
    expect([200, 201]).toContain(grantRes.statusCode);

    const recordAndReconcile = async (
      amountMinor: string,
      occurredOn: string,
      transactionId: string,
      splitId?: string,
    ) => {
      const absMinor = (BigInt(amountMinor) < 0n
        ? -BigInt(amountMinor)
        : BigInt(amountMinor)
      ).toString(10);
      const spendRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progBody.program.id}/entries`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2-ent-${crypto.randomUUID()}`,
        }),
        payload: {
          jarId,
          entryKind: "expense",
          amountMinor: absMinor,
          occurredOn,
          title: "Child Spend",
          approveImmediately: true,
        },
      });
      expect(spendRes.statusCode, `spendRes: ${spendRes.body}`).toBe(201);
      const entryId = (spendRes.json() as { entry: { id: string } }).entry.id;
      const recRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progBody.program.id}/reconcile`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2-rec-${crypto.randomUUID()}`,
        }),
        payload: {
          entryId,
          transactionId,
          splitId: splitId ?? null,
          minor: absMinor,
        },
      });
      expect(recRes.statusCode, `recRes: ${recRes.body}`).toBe(200);
    };

    await recordAndReconcile("-5000", "2026-03-15", allowWholeMarTxId);
    await recordAndReconcile("-7000", "2026-01-18", allowWholeJanTxId);
    await recordAndReconcile("-5000", "2026-03-16", splitTxId, allowanceSplitId);

    // Link a shared receipt + confirmed Level 2 basket item to the child allowance tx
    await withScope(
      ctxOwner,
      async (tx) => {
        const allowDocId = await putDocument(
          tx,
          sharedScope,
          Readable.from([minimalPdfBytes("AllowanceReceiptL2")]),
          {
            storage: docStorage,
            keyring,
            docType: "receipt",
            originalFilename: "child-snack.pdf",
            vendorName: "Toy Corner B4",
            capturedOn: "2026-03-15",
            currency: "PLN",
            totalMinor: 5000n,
          },
        );
        await tx.client.query(
          `INSERT INTO public.document_transaction_links (workspace_id, scope_id, owner_user_id, visibility, document_id, transaction_id, allocated_minor)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 5000)`,
          [wsId, sharedScopeId, ownerA.userId, allowDocId, allowWholeMarTxId],
        );
        const riRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.receipt_items (workspace_id, scope_id, owner_user_id, visibility, document_id, line_no, label, quantity_milli, gross_minor, discount_minor, amount_minor)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 1, 'Kids Candy', 1000, 5000, 0, 5000)
           RETURNING id`,
          [wsId, sharedScopeId, ownerA.userId, allowDocId],
        );
        const basketRes = await tx.client.query<{ id: string }>(
          `SELECT id FROM public.inflation_baskets WHERE workspace_id = $1::uuid AND owner_user_id = $2::uuid LIMIT 1`,
          [wsId, ownerA.userId],
        );
        await tx.client.query(
          `INSERT INTO public.basket_items (workspace_id, scope_id, owner_user_id, visibility, basket_id, receipt_item_scope_id, receipt_item_id, product_key, pack_atoms, pack_scale, unit, confirmed, confirmed_receipt_revision, confirmed_label, confirmed_quantity_milli, confirmed_amount_minor)
           SELECT $1::uuid, b.scope_id, b.owner_user_id, 'private', b.id, $2::uuid, $3::uuid, 'kids-candy-b4', 100, 0, 'g', true, 1, 'Kids Candy', 1000, 5000
           FROM public.inflation_baskets AS b WHERE b.id = $4::uuid`,
          [wsId, sharedScopeId, riRes.rows[0]!.id, basketRes.rows[0]!.id],
        );
      },
      { pool: appPool },
    );

    // Assert EXACT numerical invariance across ALL 4 aggregates for Guardian, Non-Guardian Member, and Viewer!
    const afterOwner = await captureAggregates(ctxOwner, true);
    const afterMember = await captureAggregates(ctxMember, false);
    const afterViewer = await captureAggregates(ctxViewer, false);

    expect(afterOwner).toEqual(baselineOwner);
    expect(afterMember).toEqual(baselineMember);
    expect(afterViewer).toEqual(baselineViewer);

    // Assert normal non-AI ledger accounting IS preserved (includes -5000, -7000, -9000)!
    const normalLedger = await withScope(
      ctxOwner,
      async (tx) => {
        const rep = await report(tx, "all", "2026-03-01", "2026-04-01");
        const bal = await balance(tx, accId, "2026-03-31");
        return { expense: rep.expense, balance: bal.minor };
      },
      { pool: appPool },
    );
    // Normal March expense: 40_000 (normal) + 5_000 (whole allowance) + 9_000 (split tx) = 54_000
    expect(normalLedger.expense).toBe(54000n);
    // AI March expense stays strictly 40_000!
    expect(afterOwner.spending.expenseMinor).toBe("40000");
    // Normal balance includes all outflows: 1_000_000 - (10_000 + 25_000 + 30_000 + 40_000 + 5_000 + 7_000 + 9_000) = 874_000
    expect(normalLedger.balance).toBe(874000n);
    // AI balance excludes the 3 allowance-reconciled txs: 1_000_000 - 105_000 = 895_000
    expect(afterOwner.spending.accountBalances[0]!.balanceMinor).toBe("895000");
    expect(normalCurTxId).toBeTruthy();

    // =========================================================================
    // I1: > 100 matching documents (105 safe + 10 child-linked) -> SQL predicate
    //     excludes child docs from totalCount, facets, and page 1 with ZERO displacement!
    // =========================================================================
    const safeDocIds: string[] = [];
    const childDocIds: string[] = [];
    // Bulk insert 105 ready safe receipts (captured 2026-03-01..2026-03-10) +
    // 10 newer child-linked receipts (captured 2026-03-25 — would otherwise rank #1..#10!)
    const dummySha = crypto.createHash("sha256").update("dummy-i1").digest();
    const dummyNonce = Buffer.alloc(12, 1);
    const dummyTag = Buffer.alloc(16, 2);
    const dummyWrap = Buffer.alloc(32, 3);
    for (let i = 0; i < 105; i += 1) {
      const id = crypto.randomUUID();
      safeDocIds.push(id);
      await adminPool.query(
        `INSERT INTO public.documents (
           id, workspace_id, scope_id, owner_user_id, visibility, doc_type, status,
           mime_type, plain_size_bytes, cipher_size_bytes, plain_sha256,
           uploaded_by_user_id, storage_backend, storage_key,
           wrapped_file_key, wrap_nonce, wrap_tag, content_nonce, content_tag, key_version,
           vendor_name, captured_on, currency, total_minor, search_tsv
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', 'receipt', 'ready',
           'application/pdf', 64, 64, $5::bytea,
           $4::uuid, 'disk', $6::text,
           $9::bytea, $7::bytea, $8::bytea, $7::bytea, $8::bytea, 1,
           $10::text, '2026-03-05'::date, 'PLN', 1000,
           to_tsvector('simple', $10::text)
         )`,
        [
          id,
          wsId,
          sharedScopeId,
          ownerA.userId,
          dummySha,
          `b4-i1/safe-receipt-${String(i).padStart(4, "0")}.bin`,
          dummyNonce,
          dummyTag,
          dummyWrap,
          `WidgetQuotaI1 SafeVendor ${i}`,
        ],
      );
    }
    for (let j = 0; j < 10; j += 1) {
      const id = crypto.randomUUID();
      childDocIds.push(id);
      await adminPool.query(
        `INSERT INTO public.documents (
           id, workspace_id, scope_id, owner_user_id, visibility, doc_type, status,
           mime_type, plain_size_bytes, cipher_size_bytes, plain_sha256,
           uploaded_by_user_id, storage_backend, storage_key,
           wrapped_file_key, wrap_nonce, wrap_tag, content_nonce, content_tag, key_version,
           vendor_name, captured_on, currency, total_minor, search_tsv
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', 'receipt', 'ready',
           'application/pdf', 64, 64, $5::bytea,
           $4::uuid, 'disk', $6::text,
           $9::bytea, $7::bytea, $8::bytea, $7::bytea, $8::bytea, 1,
           $10::text, '2026-03-25'::date, 'PLN', 100,
           to_tsvector('simple', $10::text)
         )`,
        [
          id,
          wsId,
          sharedScopeId,
          ownerA.userId,
          dummySha,
          `b4-i1/child-receipt-${String(j).padStart(4, "0")}.bin`,
          dummyNonce,
          dummyTag,
          dummyWrap,
          `WidgetQuotaI1 ChildVendor ${j}`,
        ],
      );
      await adminPool.query(
        `INSERT INTO public.document_transaction_links (workspace_id, scope_id, owner_user_id, visibility, document_id, transaction_id, allocated_minor)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 100)`,
        [wsId, sharedScopeId, ownerA.userId, id, allowWholeMarTxId],
      );
    }

    const childDocSet = new Set(childDocIds);
    for (const caller of [ctxOwner, ctxMember, ctxViewer]) {
      const res = await executeReadonlyAiTool(appPool, caller, "search_receipts", {
        view: "all",
        query: "WidgetQuotaI1",
        limit: 50,
      });
      expect(res.totalCount).toBe(105);
      expect(res.facets.receipt).toBe(105);
      expect(res.items).toHaveLength(50);
      for (const hit of res.items) {
        expect(childDocSet.has(hit.documentId)).toBe(false);
        expect(hit.vendorName).not.toContain("ChildVendor");
      }
    }
  });

  // ===========================================================================
  // I2 & I4 (MCP audit): Pinned membership epoch across revocation, same-role
  //                      reactivation, mid-run ai_assistant disablement + audit hygiene
  // ===========================================================================
  it("I2 & I4: pins membership epoch across revocation, same-role reactivation & mid-run module disablement in Assistant and MCP, and sanitizes rejected MCP audit fields", async () => {
    const ws = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "B4 I2 Epoch WS",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = ws.workspace.id;
    const ctxOwner: Ctx = {
      workspace_id: wsId,
      user_id: ownerA.userId,
      role: "owner",
    };
    const invB = await invite(ctxOwner, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, invB, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const ctxMember: Ctx = {
      workspace_id: wsId,
      user_id: memberB.userId,
      role: "member",
    };

    await withScope(
      ctxOwner,
      (tx) => setEnabledModules(tx, ["household", "ai_assistant"]),
      { pool: appPool },
    );

    // Enable local_operator consent for memberB
    const memberAiRes = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: sessionHeaders(memberB, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-i2-ai-${crypto.randomUUID()}`,
      }),
      payload: {
        providerMode: "local_operator",
        localModelName: "local-test-model",
        consents: { assistant: true },
      },
    });
    expect(memberAiRes.statusCode, `memberAiRes: ${memberAiRes.body}`).toBe(200);

    // 1. Direct executeReadonlyAiTool epoch pinning: same-role reactivation bumps epoch -> rejected!
    const initialEpoch = await withScope(
      ctxMember,
      (tx) => readActiveMembershipEpoch(tx),
      { pool: appPool },
    );
    // Revoke memberB then re-add with the EXACT SAME "member" role -> epoch increments!
    await changeRole(ctxOwner, memberB.userId, null, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    await expect(
      executeReadonlyAiTool(
        appPool,
        ctxMember,
        "get_spending_breakdown",
        { view: "all" },
        undefined,
        { expectedEpoch: initialEpoch, requireAiAssistantModule: true },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });

    const reInv = await invite(ctxOwner, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, reInv, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const reactivatedEpoch = await withScope(
      ctxMember,
      (tx) => readActiveMembershipEpoch(tx),
      { pool: appPool },
    );
    expect(reactivatedEpoch).toBeGreaterThan(initialEpoch);

    // Even though memberB has the SAME role again, stale initialEpoch MUST reject!
    await expect(
      executeReadonlyAiTool(
        appPool,
        ctxMember,
        "get_spending_breakdown",
        { view: "all" },
        undefined,
        { expectedEpoch: initialEpoch, requireAiAssistantModule: true },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "MEMBERSHIP_EPOCH_CHANGED" });

    // 2. queryAssistant mid-run same-role reactivation aborts BEFORE round 2 LLM request!
    let scenario: "reactivate" | "disable_module" = "reactivate";
    let llmHits = 0;
    const mockLlm = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        llmHits += 1;
        void (async () => {
          if (llmHits === 1) {
            if (scenario === "reactivate") {
              // Revoke + re-invite memberB with the EXACT SAME role while Round 0 is in flight!
              await changeRole(ctxOwner, memberB.userId, null, {
                bootstrapDb: bootstrapPool,
                authPool,
                auditDb: auditPool,
              });
              const rInv = await invite(ctxOwner, memberB.email, "member", {
                pool: appPool,
                auditDb: auditPool,
              });
              await acceptInvite(memberB.userId, rInv, {
                bootstrapDb: bootstrapPool,
                authPool,
                auditDb: auditPool,
              });
            } else {
              // Disable ai_assistant module while Round 0 is in flight!
              await withScope(
                ctxOwner,
                (tx) => setEnabledModules(tx, ["household"]),
                { pool: appPool },
              );
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                id: "resp_1",
                object: "response",
                output: [
                  {
                    type: "function_call",
                    call_id: "call_1",
                    name: "get_spending_breakdown",
                    arguments: JSON.stringify({ view: "all" }),
                  },
                ],
              }),
            );
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "resp_2",
              object: "response",
              output: [
                {
                  type: "message",
                  content: [{ type: "output_text", text: "Should never run" }],
                },
              ],
            }),
          );
        })();
      });
    });
    await new Promise<void>((resolve) => mockLlm.listen(0, "127.0.0.1", resolve));
    const mockPort = (mockLlm.address() as { port: number }).port;
    const mockOrigin = `http://127.0.0.1:${mockPort}`;

    try {
      // Case A: Same-role reactivation mid-query -> MEMBERSHIP_EPOCH_CHANGED, 0 Round-2 calls
      scenario = "reactivate";
      llmHits = 0;
      await expect(
        queryAssistant(
          ctxMember,
          { prompt: "Show spending", view: "all" },
          { pool: appPool, keyring, localAiOrigin: mockOrigin },
        ),
      ).rejects.toMatchObject({ statusCode: 403, code: "MEMBERSHIP_EPOCH_CHANGED" });
      expect(llmHits).toBe(1);

      // Case B: Mid-run ai_assistant disablement -> MODULE_DISABLED, 0 Round-2 calls
      scenario = "disable_module";
      llmHits = 0;
      await expect(
        queryAssistant(
          ctxMember,
          { prompt: "Show spending", view: "all" },
          { pool: appPool, keyring, localAiOrigin: mockOrigin },
        ),
      ).rejects.toMatchObject({ statusCode: 403, code: "MODULE_DISABLED" });
      expect(llmHits).toBe(1);
    } finally {
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
    }

    // Re-enable ai_assistant for MCP audit hygiene test (I4)
    await withScope(
      ctxOwner,
      (tx) => setEnabledModules(tx, ["household", "ai_assistant"]),
      { pool: appPool },
    );
    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-i4-pat-${crypto.randomUUID()}`,
      }),
      payload: {
        name: "B4 MCP Audit PAT",
        scopes: ["read:finance"],
        expiresInDays: 30,
      },
    });
    expect(patRes.statusCode, `patRes: ${patRes.body}`).toBe(201);
    const patToken = (patRes.json() as { token: string }).token;
    expect(patToken.startsWith(TRESORIUM_PAT_PREFIX)).toBe(true);

    // Intercept structured logger on rejected MCP probe containing raw untrusted method/tool/view
    const loggedEvents: Array<Record<string, unknown>> = [];
    const origInfo = app.log.info.bind(app.log);
    const childSpy = app.log.child.bind(app.log);
    (app.log as unknown as { child: typeof childSpy }).child = (...args: Parameters<typeof childSpy>) => {
      const child = childSpy(...args);
      const origChildInfo = child.info.bind(child);
      (child as unknown as { info: typeof origChildInfo }).info = ((obj: unknown, msg?: string) => {
        if (obj && typeof obj === "object" && (obj as { event?: string }).event === "mcp.call") {
          loggedEvents.push(obj as Record<string, unknown>);
        }
        return origChildInfo(obj as never, msg as never);
      }) as typeof origChildInfo;
      return child;
    };
    try {
      const probeRes = await app.inject({
        method: "POST",
        url: "/api/v1/mcp",
        headers: {
          authorization: `Bearer ${patToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        payload: {
          jsonrpc: "2.0",
          id: 99,
          method: "evil/forged_method_xyz",
          params: {
            name: "evil_nonexistent_tool_xyz",
            arguments: {
              view: "evil_view_xyz",
              scopeId: crypto.randomUUID(),
            },
          },
        },
      });
      expect(probeRes.statusCode).toBe(403);
      expect(loggedEvents.length).toBeGreaterThanOrEqual(1);
      const evt = loggedEvents[loggedEvents.length - 1]!;
      expect(evt.method).toBe("mcp.unknown_method");
      expect(evt.toolName).toBe("unknown_tool");
      expect(evt.view).toBe("invalid_view");
      expect(JSON.stringify(evt)).not.toContain("evil_");
    } finally {
      (app.log as unknown as { info: typeof origInfo }).info = origInfo;
      (app.log as unknown as { child: typeof childSpy }).child = childSpy;
    }
  });

  // ===========================================================================
  // C2 (Extended): Allowance invariance across ALL remaining transaction-derived
  //                AI reports (asset TCO, rental performance, project status,
  //                personal settlements, data health), forecast FX preparation
  //                (both directions), and REPEATABLE READ snapshot consistency
  // ===========================================================================
  it("C2 (Extended): enforces allowance exclusion across asset TCO, rental performance, project status, personal settlements, data health, forecast FX preparation, and concurrent reconciliation snapshots", async () => {
    const ws = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "B4 C2 Full Reports WS",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = ws.workspace.id;
    const invM = await invite(
      { workspace_id: wsId, user_id: ownerA.userId, role: "owner" },
      memberB.email,
      "member",
      { pool: appPool, auditDb: auditPool },
    );
    await acceptInvite(memberB.userId, invM, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const invV = await invite(
      { workspace_id: wsId, user_id: ownerA.userId, role: "owner" },
      viewerC.email,
      "viewer",
      { pool: appPool, auditDb: auditPool },
    );
    await acceptInvite(viewerC.userId, invV, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const ctxOwner: Ctx = { workspace_id: wsId, user_id: ownerA.userId, role: "owner" };
    const ctxMember: Ctx = { workspace_id: wsId, user_id: memberB.userId, role: "member" };
    const ctxViewer: Ctx = { workspace_id: wsId, user_id: viewerC.userId, role: "viewer" };

    await withScope(
      ctxOwner,
      (tx) =>
        setEnabledModules(tx, [
          "household",
          "subscriptions_cards",
          "investments_net_worth",
          "asset_costs",
          "projects",
          "personal_loans",
          "data_health",
          "family_allowances",
          "receipts_invoices",
          "ai_assistant",
        ]),
      { pool: appPool },
    );

    const sharedScopeId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared' LIMIT 1`,
        [wsId],
      )
    ).rows[0]!.id;

    // Accounts: PLN checking (opening 1_000_000), EUR checking (opening 0, NO EUR fixing!),
    //           USD checking (opening +10_000 USD cents, cached USD/PLN fixing = 4.00)
    const createAccount = async (name: string, currency: string, openingBalanceMinor: string) => {
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2ext-acc-${crypto.randomUUID()}`,
        }),
        payload: {
          name,
          kind: "checking",
          currency,
          visibility: "shared",
          openingBalanceMinor,
          openingBalanceOn: "2026-01-01",
          openingState: "known",
        },
      });
      expect(r.statusCode, `acc ${name}: ${r.body}`).toBe(201);
      return (r.json() as { account: { id: string } }).account.id;
    };

    const plnAccId = await createAccount("Shared PLN B4", "PLN", "1000000");
    const eurAccId = await createAccount("Shared EUR NoFx B4", "EUR", "0");
    const usdAccId = await createAccount("Shared USD Fx B4", "USD", "10000");

    // Seed cached USD/PLN fixing = 4/1 for today (intentionally NO EUR/PLN fixing!)
    const todayPl = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Warsaw",
    }).format(new Date());
    await adminPool.query(
      `INSERT INTO public.market_quotes (source, instrument, currency, effective_day, quoted_at, basis, value_n, value_d, is_current, interval)
       VALUES ('nbp:a', 'USD/PLN', 'PLN', $1::date, now(), 'fixing', 4, 1, true, '1day')`,
      [todayPl],
    );

    const postTx = async (
      accountId: string,
      bookedOn: string,
      amountMinor: string,
      payee: string,
    ) => {
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2ext-tx-${crypto.randomUUID()}`,
        }),
        payload: { accountId, bookedOn, amountMinor, payee, title: payee },
      });
      expect(r.statusCode, `tx ${payee}: ${r.body}`).toBe(201);
      return (r.json() as { transaction: { id: string } }).transaction.id;
    };

    // Baseline normal posted transactions
    const normalCarTxId = await postTx(plnAccId, "2026-03-05", "-10000", "Normal Garage");
    const normalFlatCostTxId = await postTx(plnAccId, "2026-03-06", "-20000", "Normal HOA");
    const normalFlatRentTxId = await postTx(plnAccId, "2026-03-07", "200000", "Normal Tenant Rent");
    const normalProjTxId = await postTx(plnAccId, "2026-03-08", "-15000", "Normal Paint");

    // Confirmed statement coverage on PLN account reconciling baseline opening+normal:
    // 1_000_000 - 10_000 - 20_000 + 200_000 - 15_000 = 1_155_000 -> 0 BALANCE_UNRECONCILED
    const batchId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO public.import_batches (id, workspace_id, scope_id, owner_user_id, visibility, account_id, format, input_hash, status, row_count, expires_at, committed_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::uuid, 'csv', $6::text, 'committed', 4, now() + interval '1 day', now())`,
      [batchId, wsId, sharedScopeId, ownerA.userId, plnAccId, "b".repeat(64)],
    );
    await adminPool.query(
      `INSERT INTO public.statement_coverage (workspace_id, scope_id, owner_user_id, visibility, account_id, batch_id, from_day, to_day, confirmed, closing_minor)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, '2026-01-01', '2026-03-31', true, 1155000)`,
      [wsId, sharedScopeId, ownerA.userId, plnAccId, batchId],
    );

    // 1) Vehicle + normal operating cost
    const carRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2ext-car-${crypto.randomUUID()}`,
      }),
      payload: {
        assetKind: "vehicle",
        name: "Family Car B4",
        currency: "PLN",
        acquiredOn: "2025-01-01",
        acquisitionCostMinor: "5000000",
        visibility: "shared",
      },
    });
    expect(carRes.statusCode, `car: ${carRes.body}`).toBe(201);
    const carId = (carRes.json() as { property: { id: string } }).property.id;
    const carPartRes = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${normalCarTxId}/asset-parts`,
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2ext-carpart-${crypto.randomUUID()}`,
      }),
      payload: {
        revision: "1",
        parts: [{ assetId: carId, kind: "service", minor: "10000" }],
      },
    });
    expect(carPartRes.statusCode, `carPart: ${carPartRes.body}`).toBe(200);

    // 2) Real estate + rent due + confirmed rent receipt + normal operating cost
    const flatRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2ext-flat-${crypto.randomUUID()}`,
      }),
      payload: {
        assetKind: "real_estate",
        name: "Rental Flat B4",
        currency: "PLN",
        acquiredOn: "2025-01-01",
        acquisitionCostMinor: "40000000",
        visibility: "shared",
      },
    });
    expect(flatRes.statusCode, `flat: ${flatRes.body}`).toBe(201);
    const flatId = (flatRes.json() as { property: { id: string } }).property.id;
    const flatPartRes = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${normalFlatCostTxId}/asset-parts`,
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2ext-flatpart-${crypto.randomUUID()}`,
      }),
      payload: {
        revision: "1",
        parts: [{ assetId: flatId, kind: "utilities", minor: "20000" }],
      },
    });
    expect(flatPartRes.statusCode, `flatPart: ${flatPartRes.body}`).toBe(200);

    const usagePut = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${flatId}/usage`,
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2ext-usage-${crypto.randomUUID()}`,
      }),
      payload: {
        revision: "1",
        usagePeriods: [{ fromDay: "2025-01-01", toDay: null, kind: "rent" }],
      },
    });
    expect(usagePut.statusCode, `usagePut: ${usagePut.body}`).toBe(200);
    const rentUsageId = (
      usagePut.json() as { usagePeriods: Array<{ id: string }> }
    ).usagePeriods[0]!.id;

    const dueRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${flatId}/rent/dues`,
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2ext-due-${crypto.randomUUID()}`,
      }),
      payload: { usageId: rentUsageId, dueOn: "2026-03-01", minor: "200000", currency: "PLN" },
    });
    expect(dueRes.statusCode, `due: ${dueRes.body}`).toBe(201);
    const dueId = (dueRes.json() as { due: { id: string } }).due.id;
    const rentRcptRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${flatId}/rent/receipts`,
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2ext-rcpt-${crypto.randomUUID()}`,
      }),
      payload: {
        dueId,
        transactionId: normalFlatRentTxId,
        minor: "200000",
        classification: "rent",
        confirmed: true,
      },
    });
    expect(rentRcptRes.statusCode, `rentRcpt: ${rentRcptRes.body}`).toBe(201);

    // 3) Project + normal expense part
    const projRes = await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2ext-proj-${crypto.randomUUID()}`,
      }),
      payload: {
        name: "Garden Project B4",
        currency: "PLN",
        budgetMinor: "100000",
        visibility: "shared",
      },
    });
    expect(projRes.statusCode, `proj: ${projRes.body}`).toBe(201);
    const projId = (projRes.json() as { project: { id: string } }).project.id;
    const projPartRes = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${projId}/parts`,
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2ext-projpart-${crypto.randomUUID()}`,
      }),
      payload: {
        partKind: "expense",
        transactionId: normalProjTxId,
        minor: "15000",
        currency: "PLN",
      },
    });
    expect(projPartRes.statusCode, `projPart: ${projPartRes.body}`).toBe(201);

    // 4) Normal personal loan claim (unlinked manual claim)
    const normalLoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/personal-loans",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2ext-iou-${crypto.randomUUID()}`,
      }),
      payload: {
        kind: "lent",
        partyAlias: "Friend Baseline B4",
        principalMinor: "30000",
        currency: "PLN",
        occurredOn: "2026-03-01",
        visibility: "shared",
      },
    });
    expect(normalLoanRes.statusCode, `normalLoan: ${normalLoanRes.body}`).toBe(201);

    const captureAllReports = async (caller: Ctx) => {
      const tco = await executeReadonlyAiTool(appPool, caller, "get_asset_tco", {
        assetId: carId,
        period: { from: "2026-03-01", to: "2026-04-01" },
      });
      const rentalOurs = await executeReadonlyAiTool(appPool, caller, "get_rental_performance", {
        assetId: flatId,
        view: "ours",
        period: { from: "2026-03-01", to: "2026-04-01" },
      });
      const project = await executeReadonlyAiTool(appPool, caller, "get_project_status", {
        id: projId,
        asOf: "2026-03-31",
      });
      const settlements = await executeReadonlyAiTool(appPool, caller, "get_personal_settlements", {
        view: "all",
        asOf: "2026-03-31",
      });
      const health = await executeReadonlyAiTool(appPool, caller, "get_data_health", {
        view: "all",
        period: { from: "2026-03-01", to: "2026-04-01" },
      });
      const forecast = await executeReadonlyAiTool(appPool, caller, "run_cashflow_forecast", {
        view: "all",
        months: 3,
      });
      return {
        tco: tco.value,
        rentalOurs: rentalOurs.value,
        project: project.value,
        settlements: settlements.value,
        health: health.value,
        forecastOpening: forecast.openingBalanceMinor,
        forecastPoints: forecast.points,
      };
    };

    const baselineOwner = await captureAllReports(ctxOwner);
    const baselineMember = await captureAllReports(ctxMember);
    const baselineViewer = await captureAllReports(ctxViewer);
    // Confirm baseline forecast includes USD (+10_000 USD * 4 = +40_000 PLN) on top of PLN (1_155_000)
    expect(baselineMember.forecastOpening).toBe("1195000");
    // Confirm baseline data health has ZERO BALANCE_UNRECONCILED issues
    expect(
      baselineMember.health!.some((i) => i.code === "BALANCE_UNRECONCILED"),
    ).toBe(false);

    // NOW create a guardian allowance program + extra shared transactions allocated to
    // car, rental property, project, personal loan, EUR account (no FX!), AND USD account
    // (netting ordinary USD balance to 0!) — then reconcile ALL of them with allowance entries!
    const progRes = await app.inject({
      method: "POST",
      url: "/api/v1/allowances",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2ext-prog-${crypto.randomUUID()}`,
      }),
      payload: {
        alias: "Child B4 Extended",
        currency: "PLN",
        cadence: "weekly",
        defaultGrantMinor: "50000",
        nextOn: "2026-03-08",
        jars: [{ name: "Spend", bps: 10000 }],
      },
    });
    expect(progRes.statusCode, `prog: ${progRes.body}`).toBe(201);
    const progId = (progRes.json() as { program: { id: string } }).program.id;
    const jarId = (progRes.json() as { jars: Array<{ id: string }> }).jars[0]!.id;
    await app.inject({
      method: "POST",
      url: `/api/v1/allowances/${progId}/grants`,
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2ext-grant-${crypto.randomUUID()}`,
      }),
      payload: {
        amountMinor: "500000",
        currency: "PLN",
        occurrence: "2026-W10",
        occurredOn: "2026-03-01",
        title: "Allowance Grant",
      },
    });

    const reconcileTx = async (txId: string, absMinor: string, occurredOn: string) => {
      const eRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progId}/entries`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2ext-ent-${crypto.randomUUID()}`,
        }),
        payload: {
          jarId,
          entryKind: "expense",
          amountMinor: absMinor,
          occurredOn,
          title: "Child Allowance Item",
          approveImmediately: true,
        },
      });
      expect(eRes.statusCode, `entry: ${eRes.body}`).toBe(201);
      const entryId = (eRes.json() as { entry: { id: string } }).entry.id;
      const rRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${progId}/reconcile`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2ext-rec-${crypto.randomUUID()}`,
        }),
        payload: { entryId, transactionId: txId, splitId: null, minor: absMinor },
      });
      expect(rRes.statusCode, `reconcile: ${rRes.body}`).toBe(200);
    };

    const allowCarTxId = await postTx(plnAccId, "2026-03-12", "-7500", "Child Car Wash");
    const allowFlatTxId = await postTx(plnAccId, "2026-03-13", "-8500", "Child Flat Repair");
    const allowProjTxId = await postTx(plnAccId, "2026-03-14", "-6500", "Child Garden Toy");
    const allowLoanTxId = await postTx(plnAccId, "2026-03-15", "-4500", "Child Friend Split");
    const allowEurTxId = await postTx(eurAccId, "2026-03-16", "-5000", "Child EUR Souvenir");
    const allowUsdTxId = await postTx(usdAccId, "2026-03-17", "-10000", "Child USD Net-To-Zero");

    // Allocate the 4 PLN transactions to car, flat, project, and personal_loans BEFORE reconciling!
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/v1/transactions/${allowCarTxId}/asset-parts`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c2ext-acar-${crypto.randomUUID()}`,
          }),
          payload: {
            revision: "1",
            parts: [{ assetId: carId, kind: "service", minor: "7500" }],
          },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/v1/transactions/${allowFlatTxId}/asset-parts`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c2ext-aflat-${crypto.randomUUID()}`,
          }),
          payload: {
            revision: "1",
            parts: [{ assetId: flatId, kind: "utilities", minor: "8500" }],
          },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/projects/${projId}/parts`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c2ext-aproj-${crypto.randomUUID()}`,
          }),
          payload: {
            partKind: "expense",
            transactionId: allowProjTxId,
            minor: "6500",
            currency: "PLN",
          },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/personal-loans",
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c2ext-aloan-${crypto.randomUUID()}`,
          }),
          payload: {
            kind: "expense",
            partyAlias: "Child Friend",
            principalMinor: "4500",
            currency: "PLN",
            occurredOn: "2026-03-15",
            transactionId: allowLoanTxId,
            visibility: "shared",
          },
        })
      ).statusCode,
    ).toBe(201);

    // Reconcile all 6 allowance transactions (note: allowEurTxId & allowUsdTxId reconcile in their
    // own currencies — create EUR/USD allowance programs or link via PLN/matching currency programs)
    await reconcileTx(allowCarTxId, "7500", "2026-03-12");
    await reconcileTx(allowFlatTxId, "8500", "2026-03-13");
    await reconcileTx(allowProjTxId, "6500", "2026-03-14");
    await reconcileTx(allowLoanTxId, "4500", "2026-03-15");

    // Reconcile EUR and USD transactions with currency-matched allowance programs
    const reconcileForeign = async (currency: "EUR" | "USD", txId: string, absMinor: string, day: string) => {
      const fpRes = await app.inject({
        method: "POST",
        url: "/api/v1/allowances",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2ext-fp-${currency}-${crypto.randomUUID()}`,
        }),
        payload: {
          alias: `Child ${currency} B4`,
          currency,
          cadence: "weekly",
          defaultGrantMinor: absMinor,
          nextOn: "2026-03-08",
          jars: [{ name: "Spend", bps: 10000 }],
        },
      });
      expect(fpRes.statusCode, `fp ${currency}: ${fpRes.body}`).toBe(201);
      const fProgId = (fpRes.json() as { program: { id: string } }).program.id;
      const fJarId = (fpRes.json() as { jars: Array<{ id: string }> }).jars[0]!.id;
      await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${fProgId}/grants`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2ext-fg-${currency}-${crypto.randomUUID()}`,
        }),
        payload: {
          amountMinor: "50000",
          currency,
          occurrence: "2026-W10",
          occurredOn: "2026-03-01",
          title: "Foreign Grant",
        },
      });
      const feRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${fProgId}/entries`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2ext-fe-${currency}-${crypto.randomUUID()}`,
        }),
        payload: {
          jarId: fJarId,
          entryKind: "expense",
          amountMinor: absMinor,
          occurredOn: day,
          title: `Foreign Spend ${currency}`,
          approveImmediately: true,
        },
      });
      expect(feRes.statusCode, `fe ${currency}: ${feRes.body}`).toBe(201);
      const fEntryId = (feRes.json() as { entry: { id: string } }).entry.id;
      const frRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${fProgId}/reconcile`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2ext-fr-${currency}-${crypto.randomUUID()}`,
        }),
        payload: { entryId: fEntryId, transactionId: txId, splitId: null, minor: absMinor },
      });
      expect(frRes.statusCode, `fr ${currency}: ${frRes.body}`).toBe(200);
    };
    await reconcileForeign("EUR", allowEurTxId, "5000", "2026-03-16");
    await reconcileForeign("USD", allowUsdTxId, "10000", "2026-03-17");

    // Verify EXACT numerical invariance across ALL 6 reports (incl. EUR no-FX & USD net-to-zero FX!)
    // for Owner, Non-Guardian Member, and Viewer!
    const afterOwner = await captureAllReports(ctxOwner);
    const afterMember = await captureAllReports(ctxMember);
    const afterViewer = await captureAllReports(ctxViewer);

    expect(afterOwner).toEqual(baselineOwner);
    expect(afterMember).toEqual(baselineMember);
    expect(afterViewer).toEqual(baselineViewer);

    // Concurrent reconciliation snapshot consistency (REPEATABLE READ):
    // Intercept right after `has_reconciled_allowance_links` finishes inside
    // `get_spending_breakdown` and commit BOTH a brand-new posted transaction (-3300)
    // AND its allowance reconciliation on a concurrent connection!
    // Under Read Committed, the subsequent spending query would see the newly committed
    // -3300 row WITHOUT excluding it (leaking +3300 into expenseMinor!).
    // Under REPEATABLE READ, the spending query reads the exact same pre-commit snapshot
    // as exclusion discovery -> expenseMinor stays exact baseline (zero leak!).
    let raceCommitted = false;
    const racePool: ScopeDb = {
      connect: async () => {
        const client = await appPool.connect();
        const origQuery = client.query.bind(client);
        const wrapped = Object.create(client) as typeof client;
        (wrapped as unknown as { query: typeof origQuery }).query = (async (
          ...args: Parameters<typeof origQuery>
        ) => {
          const sql = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text ?? "";
          const res = await origQuery(...args);
          if (!raceCommitted && sql.includes("has_reconciled_allowance_links")) {
            raceCommitted = true;
            const raceTxId = await postTx(plnAccId, "2026-03-20", "-3300", "Concurrent New Allowance Tx");
            await reconcileTx(raceTxId, "3300", "2026-03-20");
          }
          return res;
        }) as typeof origQuery;
        return wrapped;
      },
    };
    const duringRace = await executeReadonlyAiTool(racePool, ctxMember, "get_spending_breakdown", {
      view: "all",
      from: "2026-03-01",
      to: "2026-04-01",
    });
    expect(raceCommitted).toBe(true);
    // REPEATABLE READ prevents mixing pre-commit exclusions with post-commit ledger rows!
    expect(duringRace.expenseMinor).toBe(String(10000 + 20000 + 15000));
    // Subsequent call after commit sees both the new tx AND its reconciliation -> still excluded!
    const afterRace = await executeReadonlyAiTool(appPool, ctxMember, "get_spending_breakdown", {
      view: "all",
      from: "2026-03-01",
      to: "2026-04-01",
    });
    expect(afterRace.expenseMinor).toBe(String(10000 + 20000 + 15000));
  });

  // ===========================================================================
  // I2 & I4 (Live MCP Concurrency + Persisted Audit UA + Assistant Prompt Gate)
  // ===========================================================================
  it("I2 & I4: revalidates PAT, epoch, and ai_assistant immediately before MCP result release, redacts canonical tokens in persisted audit_events.user_agent, and blocks canonical tokens in Assistant prompts before reaching the LLM provider", async () => {
    const ws = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "B4 Live MCP Concurrency WS",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = ws.workspace.id;
    const invM = await invite(
      { workspace_id: wsId, user_id: ownerA.userId, role: "owner" },
      memberB.email,
      "member",
      { pool: appPool, auditDb: auditPool },
    );
    await acceptInvite(memberB.userId, invM, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const ctxOwner: Ctx = { workspace_id: wsId, user_id: ownerA.userId, role: "owner" };
    await withScope(
      ctxOwner,
      (tx) => setEnabledModules(tx, ["household", "ai_assistant"]),
      { pool: appPool },
    );

    // Seed an account + identifiable transaction (amount -42424) so we can verify
    // ZERO financial leakage when in-flight MCP revocation triggers!
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-i2mcp-acc-${crypto.randomUUID()}`,
      }),
      payload: {
        name: "MCP Canary Account",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "500000",
        openingBalanceOn: "2026-01-01",
        openingState: "known",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accId = (accRes.json() as { account: { id: string } }).account.id;
    const txRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-i2mcp-tx-${crypto.randomUUID()}`,
      }),
      payload: {
        accountId: accId,
        bookedOn: "2026-03-10",
        amountMinor: "-42424",
        payee: "MCP Canary Payee",
        title: "MCP Canary Spend",
      },
    });
    expect(txRes.statusCode).toBe(201);

    // Build an isolated Fastify server with a deterministic ScopeDb interceptor
    // (ZERO production test hooks!) that executes a concurrent revocation callback
    // right as executeReadonlyAiTool's REPEATABLE READ transaction executes COMMIT.
    let onToolCommit: (() => Promise<void>) | null = null;
    const interceptPool: ScopeDb = {
      connect: async () => {
        const client = await appPool.connect();
        const origQuery = client.query.bind(client);
        let sawRepeatableRead = false;
        const wrapped = Object.create(client) as typeof client;
        (wrapped as unknown as { query: typeof origQuery }).query = (async (
          ...args: Parameters<typeof origQuery>
        ) => {
          const sql = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text ?? "";
          if (sql.includes("REPEATABLE READ")) {
            sawRepeatableRead = true;
          }
          const res = await origQuery(...args);
          if (sawRepeatableRead && sql === "COMMIT" && onToolCommit) {
            const cb = onToolCommit;
            onToolCommit = null;
            await cb();
          }
          return res;
        }) as typeof origQuery;
        return wrapped;
      },
    };

    let mockPromptHits = 0;
    const mockPromptServer = http.createServer((_req, res) => {
      mockPromptHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "response", output: [] }));
    });
    await new Promise<void>((resolve) =>
      mockPromptServer.listen(0, "127.0.0.1", resolve),
    );
    const mockPromptOrigin = `http://127.0.0.1:${(mockPromptServer.address() as { port: number }).port}`;

    const liveApp = await buildServer({
      databaseUrl: dbUrl,
      scopePool: interceptPool,
      verifyMigrations: false,
      staticDir: false,
      rateLimit: false,
      keyring,
      documentStorage: docStorage,
      localAiOrigin: mockPromptOrigin,
      authOptions: {
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        trustedOrigins: [ORIGIN],
        baseURL: ORIGIN,
      },
    });
    await liveApp.ready();

    try {
      // Configure AI settings for Assistant prompt boundary test (I4)
      const aiSetRes = await liveApp.inject({
        method: "PUT",
        url: "/api/v1/ai/settings",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-i4-set-${crypto.randomUUID()}`,
        }),
        payload: {
          providerMode: "local_operator",
          localModelName: "local-prompt-guard",
          consents: { assistant: true },
        },
      });
      expect(aiSetRes.statusCode, `aiSet: ${aiSetRes.body}`).toBe(200);

      // I4a + I4.2: Canonical PAT, refresh token, PEM block, and labeled Authorization: Bearer
      //      in Assistant prompts MUST be rejected (422 CREDENTIAL_SECRET_FORBIDDEN) at BOTH
      //      HTTP schema boundary AND queryAssistant service boundary with 0 LLM hits!
      const fakePromptPat = `${TRESORIUM_PAT_PREFIX}SyntheticPromptSecret9876543210`;
      const fakePromptRt = `${TRESORIUM_REFRESH_TOKEN_PREFIX}SyntheticRefreshSecret9876543210`;
      const fakePemComplete =
        "-----BEGIN PRIVATE KEY----- SYNTHETICBODY -----END PRIVATE KEY-----";
      const fakePemIncomplete =
        "-----BEGIN RSA PRIVATE KEY----- TRUNCATEDKEYBODY999";
      const fakeLabeledBearer = "Authorization: Bearer SyntheticBearerValue";
      const fakeOverlapAuthPem = `Authorization: ${fakePemComplete}`;
      const fakeOverlapAuthPemTrunc = `Authorization: ${fakePemIncomplete}`;
      const fakeDigestComma =
        'Authorization: Digest username="alice", realm="api", nonce="SecretDigestNonce99", response="SecretDigestResp88"';
      const fakeDigestSpace =
        'Authorization: Digest username="alice" nonce="SpaceNonce77" response="SpaceResp66"';
      const fakeDigestExtUsername =
        'Authorization: Digest username*=UTF-8\'\'J%C3%A4s%C3%B8n%20Doe, realm="api", nonce="ExtNonce55", response="ExtResp44"';
      const fakeDigestEscapedQuote =
        'Authorization: Digest username="alice\\"bob", realm="api", nonce="EscNonce33", response="EscResp22"';
      const fakeDigestExtBang =
        'Authorization: Digest ext!tag="foo", realm="api", nonce="BangNonce11", response="BangResp22"';
      const fakeDigestTcharEmptyElem =
        'Authorization: Digest a#b$c%d&e\'f^g`h|i~j=val, , nonce="TcharNonce33", response="TcharResp44"';
      const fakeDigestLeadingEmpty =
        'Authorization: Digest , , username="alice", nonce="LeadNonce55", response="LeadResp66",';
      const fakeDigestSingleQuoteToken =
        'Authorization: Digest ext!tag=\'x\'y, realm="api", nonce="SqTokNonce77", response="SqTokResp88"';
      const fakeDigestLeadingSingleQuoteSpan =
        'Authorization: Digest ext!tag=\'x, realm="users\' area", nonce="SqSpanNonce99", response="SqSpanResp00"';
      for (const secretPrompt of [
        `Please check my token ${fakePromptPat} in March`,
        `Refresh token is ${fakePromptRt}`,
        `Key: ${fakePemComplete}`,
        `Header ${fakeLabeledBearer}`,
        `Overlap ${fakeOverlapAuthPem}`,
        `Digest ${fakeDigestComma}`,
        `DigestExt ${fakeDigestExtUsername}`,
        `DigestEsc ${fakeDigestEscapedQuote}`,
        `DigestBang ${fakeDigestExtBang}`,
        `DigestTchar ${fakeDigestTcharEmptyElem}`,
        `DigestLead ${fakeDigestLeadingEmpty}`,
        `DigestSqTok ${fakeDigestSingleQuoteToken}`,
        `DigestSqSpan ${fakeDigestLeadingSingleQuoteSpan}`,
      ]) {
        const httpRes = await liveApp.inject({
          method: "POST",
          url: "/api/v1/assistant/query",
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
          }),
          payload: { prompt: secretPrompt, view: "all" },
        });
        expect(httpRes.statusCode, `http prompt guard: ${httpRes.body}`).toBe(422);
        expect((httpRes.json() as { code: string }).code).toBe(
          "CREDENTIAL_SECRET_FORBIDDEN",
        );
        await expect(
          queryAssistant(
            ctxOwner,
            { prompt: secretPrompt, view: "all" },
            { pool: appPool, keyring, localAiOrigin: mockPromptOrigin },
          ),
        ).rejects.toMatchObject({ statusCode: 422, code: "CREDENTIAL_SECRET_FORBIDDEN" });
      }
      expect(mockPromptHits).toBe(0);

      // I4.1 tool-result sanitization: complete PEM, incomplete PEM, labeled bearer,
      // overlapping Authorization + PEM, and multi-parameter Digest MUST leave zero
      // key body, nonce, response, or bearer credential exposed!
      const sanitizedTool = sanitizeForLlmToolResult({
        noteA: `Prefix ${fakePemComplete} Suffix`,
        noteB: `Prefix ${fakePemIncomplete}`,
        noteC: `Header ${fakeLabeledBearer} trailing`,
        noteD: fakeOverlapAuthPem,
        noteE: fakeOverlapAuthPemTrunc,
        noteF: `Req ${fakeDigestComma} Tail/1.0`,
        noteG: `Req ${fakeDigestSpace}`,
        noteH: `Req ${fakeDigestExtUsername} Tail/2.0`,
        noteI: `Req ${fakeDigestEscapedQuote} Tail/3.0`,
        noteJ: `Req ${fakeDigestExtBang} Tail/4.0`,
        noteK: `Req ${fakeDigestTcharEmptyElem} Tail/5.0`,
        noteL: `Req ${fakeDigestLeadingEmpty} Tail/6.0`,
        noteM: `Req ${fakeDigestSingleQuoteToken} Tail/7.0`,
        noteN: `Req ${fakeDigestLeadingSingleQuoteSpan} Tail/8.0`,
      });
      expect(sanitizedTool.noteA).toBe("Prefix [redacted] Suffix");
      expect(sanitizedTool.noteA).not.toContain("SYNTHETICBODY");
      expect(sanitizedTool.noteA).not.toContain("END PRIVATE KEY");
      expect(sanitizedTool.noteB).toBe("Prefix [redacted]");
      expect(sanitizedTool.noteB).not.toContain("TRUNCATEDKEYBODY999");
      expect(sanitizedTool.noteC).toBe("Header [redacted] trailing");
      expect(sanitizedTool.noteC).not.toContain("SyntheticBearerValue");
      expect(sanitizedTool.noteD).toBe("[redacted]");
      expect(sanitizedTool.noteD).not.toContain("SYNTHETICBODY");
      expect(sanitizedTool.noteD).not.toContain("PRIVATE KEY");
      expect(sanitizedTool.noteE).toBe("[redacted]");
      expect(sanitizedTool.noteE).not.toContain("TRUNCATEDKEYBODY999");
      expect(sanitizedTool.noteF).toBe("Req [redacted] Tail/1.0");
      expect(sanitizedTool.noteF).not.toContain("SecretDigestNonce99");
      expect(sanitizedTool.noteF).not.toContain("SecretDigestResp88");
      expect(sanitizedTool.noteG).toBe("Req [redacted]");
      expect(sanitizedTool.noteG).not.toContain("SpaceNonce77");
      expect(sanitizedTool.noteG).not.toContain("SpaceResp66");
      expect(sanitizedTool.noteH).toBe("Req [redacted] Tail/2.0");
      expect(sanitizedTool.noteH).not.toContain("ExtNonce55");
      expect(sanitizedTool.noteH).not.toContain("ExtResp44");
      expect(sanitizedTool.noteI).toBe("Req [redacted] Tail/3.0");
      expect(sanitizedTool.noteI).not.toContain("EscNonce33");
      expect(sanitizedTool.noteI).not.toContain("EscResp22");
      expect(sanitizedTool.noteJ).toBe("Req [redacted] Tail/4.0");
      expect(sanitizedTool.noteJ).not.toContain("BangNonce11");
      expect(sanitizedTool.noteJ).not.toContain("BangResp22");
      expect(sanitizedTool.noteK).toBe("Req [redacted] Tail/5.0");
      expect(sanitizedTool.noteK).not.toContain("TcharNonce33");
      expect(sanitizedTool.noteK).not.toContain("TcharResp44");
      expect(sanitizedTool.noteL).toBe("Req [redacted] Tail/6.0");
      expect(sanitizedTool.noteL).not.toContain("LeadNonce55");
      expect(sanitizedTool.noteL).not.toContain("LeadResp66");
      expect(sanitizedTool.noteM).toBe("Req [redacted] Tail/7.0");
      expect(sanitizedTool.noteM).not.toContain("SqTokNonce77");
      expect(sanitizedTool.noteM).not.toContain("SqTokResp88");
      expect(sanitizedTool.noteN).toBe("Req [redacted] Tail/8.0");
      expect(sanitizedTool.noteN).not.toContain("SqSpanNonce99");
      expect(sanitizedTool.noteN).not.toContain("SqSpanResp00");

      // Mint a read:finance PAT for memberB
      const mintPat = async (name: string) => {
        const res = await liveApp.inject({
          method: "POST",
          url: "/api/security/tokens",
          headers: sessionHeaders(memberB, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-i2mcp-pat-${crypto.randomUUID()}`,
          }),
          payload: { name, scopes: ["read:finance"], expiresInDays: 30 },
        });
        expect(res.statusCode, `mintPat: ${res.body}`).toBe(201);
        return res.json() as { id: string; token: string };
      };

      const pat1 = await mintPat("Live MCP PAT 1");
      const mcpCallPayload = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "get_spending_breakdown",
          arguments: {
            view: "all",
            from: "2026-03-01",
            to: "2026-04-01",
          },
        },
      };

      // I4b + I4.1: Authorized MCP calls with canonical PAT/RT, labeled Authorization: Bearer,
      //      complete PEM block, and truncated PEM block in User-Agent -> succeed, AND persisted
      //      public.audit_events.user_agent leaves ZERO tokens, bearer values, or PEM bodies!
      const fakeUaPat = `${TRESORIUM_PAT_PREFIX}SyntheticUaAuditSecret11223344`;
      const fakeUaRt = `${TRESORIUM_REFRESH_TOKEN_PREFIX}SyntheticUaRefreshSecret55667788`;
      const uaAuditCases = [
        {
          ua: `McpClient/1.0 ${fakeUaPat} ${fakeUaRt}`,
          forbidden: ["SyntheticUaAuditSecret", "SyntheticUaRefreshSecret"],
        },
        {
          ua: `McpClient/1.0 ${fakeLabeledBearer}`,
          forbidden: ["SyntheticBearerValue"],
        },
        {
          ua: `McpClient/1.0 ${fakePemComplete}`,
          forbidden: ["SYNTHETICBODY", "END PRIVATE KEY"],
        },
        {
          ua: `McpClient/1.0 ${fakePemIncomplete}`,
          forbidden: ["TRUNCATEDKEYBODY999"],
        },
        {
          ua: `McpClient/1.0 ${fakeOverlapAuthPem}`,
          forbidden: ["SYNTHETICBODY", "PRIVATE KEY", "END PRIVATE KEY"],
        },
        {
          ua: `McpClient/1.0 ${fakeOverlapAuthPemTrunc}`,
          forbidden: ["TRUNCATEDKEYBODY999", "PRIVATE KEY"],
        },
        {
          ua: `McpClient/1.0 ${fakeDigestComma} Tail/1.0`,
          forbidden: ["SecretDigestNonce99", "SecretDigestResp88", "alice"],
        },
        {
          ua: `McpClient/1.0 ${fakeDigestSpace}`,
          forbidden: ["SpaceNonce77", "SpaceResp66", "alice"],
        },
        {
          ua: `McpClient/1.0 ${fakeDigestExtUsername} Tail/2.0`,
          forbidden: ["ExtNonce55", "ExtResp44", "UTF-8"],
        },
        {
          ua: `McpClient/1.0 ${fakeDigestEscapedQuote} Tail/3.0`,
          forbidden: ["EscNonce33", "EscResp22", "alice"],
        },
        {
          ua: `McpClient/1.0 ${fakeDigestExtBang} Tail/4.0`,
          forbidden: ["BangNonce11", "BangResp22", "ext!tag"],
        },
        {
          ua: `McpClient/1.0 ${fakeDigestTcharEmptyElem} Tail/5.0`,
          forbidden: ["TcharNonce33", "TcharResp44"],
        },
        {
          ua: `McpClient/1.0 ${fakeDigestLeadingEmpty} Tail/6.0`,
          forbidden: ["LeadNonce55", "LeadResp66", "alice"],
        },
        {
          ua: `McpClient/1.0 ${fakeDigestSingleQuoteToken} Tail/7.0`,
          forbidden: ["SqTokNonce77", "SqTokResp88", "ext!tag"],
        },
        {
          ua: `McpClient/1.0 ${fakeDigestLeadingSingleQuoteSpan} Tail/8.0`,
          forbidden: ["SqSpanNonce99", "SqSpanResp00", "users' area", "ext!tag"],
        },
      ] as const;
      for (const tc of uaAuditCases) {
        const okRes = await liveApp.inject({
          method: "POST",
          url: "/api/v1/mcp",
          headers: {
            authorization: `Bearer ${pat1.token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": tc.ua,
          },
          payload: mcpCallPayload,
        });
        expect(okRes.statusCode, `okRes: ${okRes.body}`).toBe(200);
        expect(okRes.body).toContain("42424");

        const auditRows = await adminPool.query<{ result: string; user_agent: string | null }>(
          `SELECT result, user_agent
           FROM public.audit_events
           WHERE workspace_id = $1::uuid
             AND action = 'mcp.tool_call'
           ORDER BY seq DESC
           LIMIT 1`,
          [wsId],
        );
        expect(auditRows.rows).toHaveLength(1);
        expect(auditRows.rows[0]!.result).toBe("success");
        expect(auditRows.rows[0]!.user_agent).toContain("[redacted]");
        for (const leaked of tc.forbidden) {
          expect(auditRows.rows[0]!.user_agent).not.toContain(leaked);
        }
      }

      // I2 Case A: Mid-flight PAT revocation AFTER tool execution, BEFORE final auth check
      onToolCommit = async () => {
        await authPool.query(
          `UPDATE auth.personal_access_tokens SET revoked_at = now() WHERE id = $1::uuid`,
          [pat1.id],
        );
      };
      const patRevokedRes = await liveApp.inject({
        method: "POST",
        url: "/api/v1/mcp",
        headers: {
          authorization: `Bearer ${pat1.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        payload: mcpCallPayload,
      });
      expect(patRevokedRes.statusCode).toBe(200);
      expect(patRevokedRes.body).toContain('"isError":true');
      expect(patRevokedRes.body).not.toContain("42424");
      const patRevAudit = await adminPool.query<{ result: string }>(
        `SELECT result FROM public.audit_events WHERE workspace_id = $1::uuid AND action = 'mcp.tool_call' ORDER BY seq DESC LIMIT 1`,
        [wsId],
      );
      expect(patRevAudit.rows[0]!.result).toBe("denied");

      // I2 Case B: Mid-flight ai_assistant disablement AFTER tool execution, BEFORE final auth check
      const pat2 = await mintPat("Live MCP PAT 2");
      onToolCommit = async () => {
        await withScope(
          ctxOwner,
          (tx) => setEnabledModules(tx, ["household"]),
          { pool: appPool },
        );
      };
      const modDisabledRes = await liveApp.inject({
        method: "POST",
        url: "/api/v1/mcp",
        headers: {
          authorization: `Bearer ${pat2.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        payload: mcpCallPayload,
      });
      expect(modDisabledRes.statusCode).toBe(200);
      expect(modDisabledRes.body).toContain('"isError":true');
      expect(modDisabledRes.body).toContain("MODULE_DISABLED");
      expect(modDisabledRes.body).not.toContain("42424");
      const modDisAudit = await adminPool.query<{ result: string }>(
        `SELECT result FROM public.audit_events WHERE workspace_id = $1::uuid AND action = 'mcp.tool_call' ORDER BY seq DESC LIMIT 1`,
        [wsId],
      );
      expect(modDisAudit.rows[0]!.result).toBe("denied");

      // Re-enable ai_assistant and test I2 Case C: Mid-flight membership epoch bump
      // while PAT remains active -> verifyFinalAuthorization rejects with MEMBERSHIP_EPOCH_CHANGED!
      await withScope(
        ctxOwner,
        (tx) => setEnabledModules(tx, ["household", "ai_assistant"]),
        { pool: appPool },
      );
      onToolCommit = async () => {
        await adminPool.query(
          `UPDATE public.memberships
           SET epoch = epoch + 1
           WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
          [wsId, memberB.userId],
        );
      };
      const epochBumpRes = await liveApp.inject({
        method: "POST",
        url: "/api/v1/mcp",
        headers: {
          authorization: `Bearer ${pat2.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        payload: mcpCallPayload,
      });
      expect(epochBumpRes.statusCode).toBe(200);
      expect(epochBumpRes.body).toContain('"isError":true');
      expect(epochBumpRes.body).toContain("MEMBERSHIP_EPOCH_CHANGED");
      expect(epochBumpRes.body).not.toContain("42424");
      const epochAudit = await adminPool.query<{ result: string }>(
        `SELECT result FROM public.audit_events WHERE workspace_id = $1::uuid AND action = 'mcp.tool_call' ORDER BY seq DESC LIMIT 1`,
        [wsId],
      );
      expect(epochAudit.rows[0]!.result).toBe("denied");
    } finally {
      await liveApp.close();
      await new Promise<void>((resolve) => mockPromptServer.close(() => resolve()));
    }
  });

  // ===========================================================================
  // C2.1, C2.2 & C2.3 — Retirement limits, isolated/intermediate loan installments,
  // unreconstructible loan suppression, and tx-bound FX precedence over fxOptions.db
  // ===========================================================================
  it("C2.1, C2.2 & C2.3: enforces allowance exclusion across retirement limits, isolated & intermediate loan installments in debt payoff & rental performance (plus manual-jump suppression), and tx-bound FX precedence over injected fxOptions.db", async () => {
    const ws = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "B4 C2.1-C2.3 WS",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = ws.workspace.id;
    const invM = await invite(
      { workspace_id: wsId, user_id: ownerA.userId, role: "owner" },
      memberB.email,
      "member",
      { pool: appPool, auditDb: auditPool },
    );
    await acceptInvite(memberB.userId, invM, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    const invV = await invite(
      { workspace_id: wsId, user_id: ownerA.userId, role: "owner" },
      viewerC.email,
      "viewer",
      { pool: appPool, auditDb: auditPool },
    );
    await acceptInvite(viewerC.userId, invV, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const ctxOwner: Ctx = { workspace_id: wsId, user_id: ownerA.userId, role: "owner" };
    const ctxMember: Ctx = { workspace_id: wsId, user_id: memberB.userId, role: "member" };
    const ctxViewer: Ctx = { workspace_id: wsId, user_id: viewerC.userId, role: "viewer" };

    await withScope(
      ctxOwner,
      (tx) =>
        setEnabledModules(tx, [
          "household",
          "investments_net_worth",
          "country_packs",
          "asset_costs",
          "subscriptions_cards",
          "family_allowances",
          "ai_assistant",
        ]),
      { pool: appPool },
    );

    // Accounts: PLN checking + isolated CHF checking (for C2.3 — never seeded by any earlier test)
    const createAcc = async (name: string, currency: "PLN" | "CHF", opening: string) => {
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2123-acc-${crypto.randomUUID()}`,
        }),
        payload: {
          name,
          kind: "checking",
          currency,
          visibility: "shared",
          openingBalanceMinor: opening,
          openingBalanceOn: "2026-01-01",
          openingState: "known",
        },
      });
      expect(r.statusCode, `acc ${name}: ${r.body}`).toBe(201);
      return (r.json() as { account: { id: string } }).account.id;
    };
    const plnAccId = await createAcc("C2123 PLN", "PLN", "1000000");
    const chfAccId = await createAcc("C2123 CHF", "CHF", "10000");

    // Helper: post transaction
    const postTx = async (
      bookedOn: string,
      amountMinor: string,
      payee: string,
      categoryId?: string,
    ) => {
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2123-tx-${crypto.randomUUID()}`,
        }),
        payload: {
          accountId: plnAccId,
          bookedOn,
          amountMinor,
          payee,
          title: payee,
          ...(categoryId ? { categoryId } : {}),
        },
      });
      expect(r.statusCode, `tx ${payee}: ${r.body}`).toBe(201);
      return (r.json() as { transaction: { id: string } }).transaction.id;
    };

    // Allowance program owned exclusively by Owner A (Member B & Viewer C are NOT guardians)
    const allowProgRes = await app.inject({
      method: "POST",
      url: "/api/v1/allowances",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c2123-allow-${crypto.randomUUID()}`,
      }),
      payload: {
        alias: "Child C2123",
        currency: "PLN",
        cadence: "weekly",
        defaultGrantMinor: "50000",
        nextOn: "2026-01-05",
        visibility: "shared",
        jars: [{ name: "Spend", bps: 10000 }],
      },
    });
    expect(allowProgRes.statusCode, `allowProg: ${allowProgRes.body}`).toBe(201);
    const allowProg = allowProgRes.json() as {
      program: { id: string };
      jars: Array<{ id: string }>;
    };
    const reconcileTx = async (txId: string, absMinor: string, day: string) => {
      const eRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${allowProg.program.id}/entries`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2123-ent-${crypto.randomUUID()}`,
        }),
        payload: {
          jarId: allowProg.jars[0]!.id,
          entryKind: "expense",
          amountMinor: absMinor,
          occurredOn: day,
          title: "Child C2123 Spend",
          approveImmediately: true,
        },
      });
      expect(eRes.statusCode, `entry: ${eRes.body}`).toBe(201);
      const entryId = (eRes.json() as { entry: { id: string } }).entry.id;
      const rRes = await app.inject({
        method: "POST",
        url: `/api/v1/allowances/${allowProg.program.id}/reconcile`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c2123-rec-${crypto.randomUUID()}`,
        }),
        payload: { entryId, transactionId: txId, splitId: null, minor: absMinor },
      });
      expect(rRes.statusCode, `reconcile: ${rRes.body}`).toBe(200);
    };

    // -------------------------------------------------------------------------
    // C2.1: get_retirement_limits — transfer-linked deposit AND non-transfer deposit
    // -------------------------------------------------------------------------
    const sharedScopeRes = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared' LIMIT 1`,
      [wsId],
    );
    const sharedScopeId = sharedScopeRes.rows[0]!.id;

    const createRetPort = async (name: string, taxWrapper: "ike" | "ikze") => {
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c21-port-${crypto.randomUUID()}`,
        }),
        payload: { name, currency: "PLN", taxWrapper, visibility: "shared" },
      });
      expect(r.statusCode, `port ${name}: ${r.body}`).toBe(201);
      return (r.json() as { portfolio: { id: string } }).portfolio.id;
    };
    const ikePortId = await createRetPort("Shared IKE C21", "ike");
    const ikzePortId = await createRetPort("Shared IKZE C21", "ikze");

    // Transfer category for testing transfer-linked retirement deposit
    const xferCatId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO public.categories (id, workspace_id, scope_id, owner_user_id, visibility, name, kind)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', 'Internal Transfer C21', 'transfer')`,
      [xferCatId, wsId, sharedScopeId, ownerA.userId],
    );

    const retBaseOwner = await executeReadonlyAiTool(appPool, ctxOwner, "get_retirement_limits", {
      view: "all",
      year: 2026,
    });
    const retBaseMember = await executeReadonlyAiTool(appPool, ctxMember, "get_retirement_limits", {
      view: "all",
      year: 2026,
    });
    const retBaseViewer = await executeReadonlyAiTool(appPool, ctxViewer, "get_retirement_limits", {
      view: "all",
      year: 2026,
    });
    expect(retBaseOwner.excludedTransfersCount).toBe(0);
    expect(retBaseOwner.excludedTransfersMinor).toBe("0");

    // Seed transfer-linked IKE deposit (50000) & non-transfer IKZE deposit (40000)
    const retTransferTxId = await postTx("2026-02-10", "-50000", "IKE Transfer C21", xferCatId);
    const retPlainTxId = await postTx("2026-02-12", "-40000", "IKZE Deposit C21");
    await adminPool.query(
      `INSERT INTO public.trades (
         workspace_id, scope_id, owner_user_id, visibility, portfolio_id,
         kind, status, occurred_at, tax_day, gross_minor, gross_currency, fee_minor, fee_currency, linked_transaction_id
       ) VALUES
         ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, 'deposit', 'active', '2026-02-10T10:00:00Z', '2026-02-10', 50000, 'PLN', 0, 'PLN', $6::uuid),
         ($1::uuid, $2::uuid, $3::uuid, 'shared', $5::uuid, 'deposit', 'active', '2026-02-12T10:00:00Z', '2026-02-12', 40000, 'PLN', 0, 'PLN', $7::uuid)`,
      [wsId, sharedScopeId, ownerA.userId, ikePortId, ikzePortId, retTransferTxId, retPlainTxId],
    );

    // Before reconciliation, BOTH trades affect the retirement limits report!
    const retBefore = await executeReadonlyAiTool(appPool, ctxOwner, "get_retirement_limits", {
      view: "all",
      year: 2026,
    });
    expect(retBefore.excludedTransfersCount).toBe(1);
    expect(retBefore.excludedTransfersMinor).toBe("50000");
    expect(
      retBefore.persons.some((p) =>
        p.incompleteCoverageReasons.includes("unlinked_retirement_portfolios"),
      ),
    ).toBe(true);

    // Reconcile both transactions with child allowance entries -> MUST restore exact baseline for ALL roles!
    await reconcileTx(retTransferTxId, "50000", "2026-02-10");
    await reconcileTx(retPlainTxId, "40000", "2026-02-12");

    const retAfterOwner = await executeReadonlyAiTool(appPool, ctxOwner, "get_retirement_limits", {
      view: "all",
      year: 2026,
    });
    const retAfterMember = await executeReadonlyAiTool(appPool, ctxMember, "get_retirement_limits", {
      view: "all",
      year: 2026,
    });
    const retAfterViewer = await executeReadonlyAiTool(appPool, ctxViewer, "get_retirement_limits", {
      view: "all",
      year: 2026,
    });
    expect(retAfterOwner).toEqual(retBaseOwner);
    expect(retAfterMember).toEqual(retBaseMember);
    expect(retAfterViewer).toEqual(retBaseViewer);

    // -------------------------------------------------------------------------
    // C2.2: Isolated & intermediate excluded loan installments in debt payoff & rental performance
    // -------------------------------------------------------------------------
    const createRentalProp = async (name: string) => {
      const pRes = await app.inject({
        method: "POST",
        url: "/api/v1/assets/properties",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22-prop-${crypto.randomUUID()}`,
        }),
        payload: {
          assetKind: "real_estate",
          name,
          currency: "PLN",
          acquiredOn: "2026-01-01",
          acquisitionCostMinor: "5000000",
          visibility: "shared",
        },
      });
      expect(pRes.statusCode, `prop ${name}: ${pRes.body}`).toBe(201);
      const propId = (pRes.json() as { property: { id: string } }).property.id;
      const uRes = await app.inject({
        method: "PUT",
        url: `/api/v1/assets/${propId}/usage`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22-use-${crypto.randomUUID()}`,
        }),
        payload: {
          revision: "1",
          usagePeriods: [{ kind: "rent", fromDay: "2026-01-01", toDay: null }],
        },
      });
      expect(uRes.statusCode, `usage: ${uRes.body}`).toBe(200);
      for (const [day, val] of [
        ["2026-01-01", "5000000"],
        ["2026-12-20", "5200000"],
      ] as const) {
        const aRes = await app.inject({
          method: "POST",
          url: `/api/v1/assets/properties/${propId}/appraisals`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22-appr-${crypto.randomUUID()}`,
          }),
          payload: { valuedOn: day, valueMinor: val, method: "manual" },
        });
        expect(aRes.statusCode, `appr ${day}: ${aRes.body}`).toBe(201);
      }
      return propId;
    };

    const createLoan = async (params: {
      propertyId: string;
      name: string;
      principalMinor: string;
      annualRateBps: number;
      termMonths: number;
      scheduledPaymentMinor: string;
    }) => {
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/assets/loans",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22-loan-${crypto.randomUUID()}`,
        }),
        payload: {
          ...params,
          currency: "PLN",
          startedOn: "2026-01-01",
          prepaymentMode: "shorten",
          visibility: "shared",
        },
      });
      expect(r.statusCode, `loan ${params.name}: ${r.body}`).toBe(201);
      return (r.json() as { loan: { id: string } }).loan.id;
    };

    const recordLoanInst = async (
      loanId: string,
      payload: Record<string, unknown>,
    ) => {
      const r = await app.inject({
        method: "POST",
        url: `/api/v1/assets/loans/${loanId}/installments`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22-ins-${crypto.randomUUID()}`,
        }),
        payload,
      });
      expect(r.statusCode, `inst: ${r.body}`).toBe(201);
    };

    // Case 1: Isolated excluded installment (100,000 -> 90,000 in DB)
    const propIsoId = await createRentalProp("Rental Iso C22");
    const loanIsoId = await createLoan({
      propertyId: propIsoId,
      name: "Loan Iso C22",
      principalMinor: "100000",
      annualRateBps: 0,
      termMonths: 10,
      scheduledPaymentMinor: "10000",
    });

    const isoDebtBaseline = await executeReadonlyAiTool(appPool, ctxOwner, "simulate_debt_payoff", {
      view: "all",
    });
    expect(isoDebtBaseline.totalCurrentBalanceMinor).toBe("100000");
    const isoRentalBaseline = await executeReadonlyAiTool(
      appPool,
      ctxOwner,
      "get_rental_performance",
      { assetId: propIsoId, view: "all", period: { from: "2026-01-01", to: "2027-01-01" } },
    );
    expect(isoRentalBaseline.value?.xirr).not.toBeNull();

    const isoInstTxId = await postTx("2026-02-01", "-10000", "Iso Loan Installment C22");
    await recordLoanInst(loanIsoId, {
      paidOn: "2026-02-01",
      paymentMinor: "10000",
      linkedTransactionId: isoInstTxId,
    });
    // Confirm DB persisted balance actually dropped to 90,000
    const dbIsoBal = await adminPool.query<{ current_balance_minor: string }>(
      `SELECT current_balance_minor::text FROM public.loans WHERE id = $1::uuid`,
      [loanIsoId],
    );
    expect(dbIsoBal.rows[0]!.current_balance_minor).toBe("90000");

    // Reconcile installment tx with allowance -> debt simulator & rental performance MUST restore 100,000!
    await reconcileTx(isoInstTxId, "10000", "2026-02-01");

    for (const caller of [ctxOwner, ctxMember, ctxViewer]) {
      const debtAfterIso = await executeReadonlyAiTool(appPool, caller, "simulate_debt_payoff", {
        view: "all",
      });
      expect(debtAfterIso.totalCurrentBalanceMinor).toBe("100000");
      expect(debtAfterIso.avalanche.timeline[0]?.currentBalanceMinor).toBe("100000");

      const rentalAfterIso = await executeReadonlyAiTool(
        appPool,
        caller,
        "get_rental_performance",
        { assetId: propIsoId, view: "all", period: { from: "2026-01-01", to: "2027-01-01" } },
      );
      expect(rentalAfterIso.value?.xirr).not.toBeNull();
      expect(rentalAfterIso.value).toEqual(isoRentalBaseline.value);
    }

    // Case 2: Intermediate excluded installment on 12% APR loan (twin control comparison!)
    // Property/Loan Mid gets I1 (eligible 10,000 -> 91,000), I2 (EXCLUDED extra-only 20,000 -> 71,000),
    // and I3 (eligible 10,000 -> DB 61,710 with interest 710, principal 9,290).
    // Twin Property/Loan Clean gets ONLY I1 (10,000 -> 91,000) and I3 (10,000 -> 81,910 with interest 910, principal 9,090).
    const propMidId = await createRentalProp("Rental Mid C22");
    const loanMidId = await createLoan({
      propertyId: propMidId,
      name: "Loan Mid C22",
      principalMinor: "100000",
      annualRateBps: 1200,
      termMonths: 12,
      scheduledPaymentMinor: "10000",
    });
    const propTwinId = await createRentalProp("Rental Twin Clean C22");
    const loanTwinId = await createLoan({
      propertyId: propTwinId,
      name: "Loan Twin Clean C22",
      principalMinor: "100000",
      annualRateBps: 1200,
      termMonths: 12,
      scheduledPaymentMinor: "10000",
    });

    await recordLoanInst(loanMidId, { paidOn: "2026-01-15", paymentMinor: "10000" });
    await recordLoanInst(loanTwinId, { paidOn: "2026-01-15", paymentMinor: "10000" });

    // Intermediate excluded extra-only prepayment on Loan Mid ONLY
    const midExcludedTxId = await postTx("2026-02-15", "-20000", "Mid Excluded Prepay C22");
    await recordLoanInst(loanMidId, {
      paidOn: "2026-02-15",
      extraMinor: "20000",
      extraOnly: true,
      linkedTransactionId: midExcludedTxId,
    });
    await reconcileTx(midExcludedTxId, "20000", "2026-02-15");

    // Subsequent eligible installment I3 on BOTH Loan Mid and Loan Twin
    await recordLoanInst(loanMidId, { paidOn: "2026-03-15", paymentMinor: "10000" });
    await recordLoanInst(loanTwinId, { paidOn: "2026-03-15", paymentMinor: "10000" });

    // Verify DB persisted balance on Loan Mid is contaminated (61,710) while Twin is clean (81,910)
    const dbMidVsTwin = await adminPool.query<{ id: string; current_balance_minor: string }>(
      `SELECT id, current_balance_minor::text FROM public.loans WHERE id IN ($1::uuid, $2::uuid)`,
      [loanMidId, loanTwinId],
    );
    expect(dbMidVsTwin.rows.find((r) => r.id === loanMidId)!.current_balance_minor).toBe("61710");
    expect(dbMidVsTwin.rows.find((r) => r.id === loanTwinId)!.current_balance_minor).toBe("81910");

    for (const caller of [ctxOwner, ctxMember, ctxViewer]) {
      const debtMid = await executeReadonlyAiTool(appPool, caller, "simulate_debt_payoff", {
        view: "all",
      });
      // Iso (100,000) + Mid reconstructed (81,910) + Twin (81,910) = 263,820!
      expect(debtMid.totalCurrentBalanceMinor).toBe(String(100000 + 81910 + 81910));

      const rentalMid = await executeReadonlyAiTool(appPool, caller, "get_rental_performance", {
        assetId: propMidId,
        view: "all",
        period: { from: "2026-01-01", to: "2027-01-01" },
      });
      const rentalTwin = await executeReadonlyAiTool(appPool, caller, "get_rental_performance", {
        assetId: propTwinId,
        view: "all",
        period: { from: "2026-01-01", to: "2027-01-01" },
      });
      // Exact numerical parity with clean Twin (principal 9000 + 9090 = 18090, exact non-null XIRR)!
      expect(rentalMid.value?.xirr).not.toBeNull();
      expect(rentalMid.value?.principal).toBe("18090");
      expect(rentalMid.value).toEqual(rentalTwin.value);
    }

    // -------------------------------------------------------------------------
    // C2.3: Injected fxOptions.db MUST NOT override params.tx inside prepareForecastFx
    //       (isolated CHF/PLN fixture with canonical NBP_TABLE_A_SOURCE 'nbp:a' and
    //        workspace-relative date so this test passes completely standalone,
    //        verified while all open loans with excluded installments are reconstructible!)
    // -------------------------------------------------------------------------
    const wsToday = getTodayInTimeZone("Europe/Warsaw");
    const quoteDay = addCalendarDays(wsToday, -2);
    await adminPool.query(
      `DELETE FROM public.market_quotes WHERE instrument = 'CHF/PLN'`,
    );
    await upsertMarketQuote(adminPool, {
      instrument: "CHF/PLN",
      currency: "PLN",
      effectiveDay: quoteDay,
      at: `${quoteDay}T12:00:00Z`,
      value: { n: 45000n, d: 10000n },
      source: NBP_TABLE_A_SOURCE,
      basis: "fixing",
      tableNumber: "245/A/NBP/2026",
    });
    let poisonedDbCalls = 0;
    const poisonedFxDb: MoneyTx = {
      query: async () => {
        poisonedDbCalls += 1;
        return {
          rows: [
            {
              instrument: "CHF/PLN",
              currency: "PLN",
              value_n: "99900",
              value_d: "10000",
              at: `${wsToday}T12:00:00Z`,
              source: "injected-poisoned-db",
              basis: "fixing",
              effective_day: wsToday,
            },
          ],
        } as never;
      },
    };
    const forecastClean = await executeReadonlyAiTool(
      appPool,
      ctxOwner,
      "run_cashflow_forecast",
      { view: "all", months: 3 },
    );
    const forecastWithInjectedDb = await executeReadonlyAiTool(
      appPool,
      ctxOwner,
      "run_cashflow_forecast",
      { view: "all", months: 3 },
      { db: poisonedFxDb },
    );
    expect(poisonedDbCalls).toBe(0);
    expect(forecastWithInjectedDb.openingBalanceMinor).toBe(
      forecastClean.openingBalanceMinor,
    );
    // Confirm CHF account (10000 * 4.5000 = 45000 PLN minor) used DB 'nbp:a' quote 4.5, NOT 9.99!
    expect(BigInt(forecastWithInjectedDb.openingBalanceMinor)).toBe(
      BigInt(1000000 + 45000),
    );
    expect(chfAccId).toBeTruthy();

    // Case 3: Manual balance jump breaks ledger continuity on Loan Mid -> suppress derived metrics
    // AND fail closed in run_cashflow_forecast (never silently omit broken loan installments)!
    await adminPool.query(
      `UPDATE public.loans SET current_balance_minor = 55000 WHERE id = $1::uuid`,
      [loanMidId],
    );
    const rentalSuppressed = await executeReadonlyAiTool(
      appPool,
      ctxMember,
      "get_rental_performance",
      { assetId: propMidId, view: "all", period: { from: "2026-01-01", to: "2027-01-01" } },
    );
    expect(rentalSuppressed.complete).toBe(false);
    expect(rentalSuppressed.missing).toContain(
      `excluded_installment_debt_unavailable:${loanMidId}`,
    );
    expect(rentalSuppressed.value?.xirr ?? null).toBeNull();

    const debtSuppressed = await executeReadonlyAiTool(
      appPool,
      ctxMember,
      "simulate_debt_payoff",
      { view: "all" },
    );
    // Unreconstructible Loan Mid omitted; Iso (100,000) + Twin (81,910) = 181,910!
    expect(debtSuppressed.totalCurrentBalanceMinor).toBe(String(100000 + 81910));

    await expect(
      executeReadonlyAiTool(appPool, ctxMember, "run_cashflow_forecast", {
        view: "all",
        months: 3,
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "FORECAST_EXCLUDED_LOAN_UNAVAILABLE",
    });

    // Case 4 (C2.2 Reduce-mode explicit-override reliability):
    // Zero-interest reduce-mode loan with principal 100,000, 10 months, custom scheduled
    // payment 12,000. Recording an excluded explicit payment of 10,000 recalculates
    // persisted scheduled_payment_minor to 90,000 / 9 = 10,000. Reconstruction MUST NOT
    // trust the circular comparison against persisted 10,000 -> MUST suppress this loan
    // from simulate_debt_payoff instead of exposing contaminated 10,000!
    const reduceLoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c22-redloan-${crypto.randomUUID()}`,
      }),
      payload: {
        name: "Reduce Custom Override C22",
        currency: "PLN",
        principalMinor: "100000",
        annualRateBps: 0,
        termMonths: 10,
        prepaymentMode: "reduce",
        scheduledPaymentMinor: "12000",
        startedOn: "2026-01-01",
        visibility: "shared",
      },
    });
    expect(reduceLoanRes.statusCode, `reduceLoan: ${reduceLoanRes.body}`).toBe(201);
    const reduceLoanId = (reduceLoanRes.json() as { loan: { id: string } }).loan.id;
    const reduceExcludedTxId = await postTx("2026-02-01", "-10000", "Reduce Explicit Override C22");
    await recordLoanInst(reduceLoanId, {
      paidOn: "2026-02-01",
      paymentMinor: "10000",
      linkedTransactionId: reduceExcludedTxId,
    });
    // Verify DB recalculated scheduled_payment_minor from 12,000 -> 10,000!
    const dbReduceLoan = await adminPool.query<{
      current_balance_minor: string;
      scheduled_payment_minor: string;
    }>(
      `SELECT current_balance_minor::text, scheduled_payment_minor::text
       FROM public.loans WHERE id = $1::uuid`,
      [reduceLoanId],
    );
    expect(dbReduceLoan.rows[0]!.current_balance_minor).toBe("90000");
    expect(dbReduceLoan.rows[0]!.scheduled_payment_minor).toBe("10000");

    await reconcileTx(reduceExcludedTxId, "10000", "2026-02-01");
    for (const caller of [ctxOwner, ctxMember, ctxViewer]) {
      const debtAfterReduce = await executeReadonlyAiTool(
        appPool,
        caller,
        "simulate_debt_payoff",
        { view: "all" },
      );
      expect(
        debtAfterReduce.avalanche.timeline.some((t) => t.debtId === reduceLoanId),
      ).toBe(false);
      // Still strictly Iso (100,000) + Twin (81,910) = 181,910 (never exposes contaminated 10,000!)
      expect(debtAfterReduce.totalCurrentBalanceMinor).toBe(String(100000 + 81910));
    }

    // Case 5 (C2.2 Reduce-mode loan created with remainingMonths < termMonths while
    // opening balance === principal):
    // 10-month loan created with remainingMonths = 5, principal = 100,000, 0% rate.
    // Eligible extra 10,000 reduces balance to 90,000 and sets payment to 90,000 / 5 = 18,000.
    // Excluded extra 10,000 reduces persisted balance to 80,000 and payment to 16,000.
    // Reconstruction MUST derive remainingMonths = 5 (NOT termMonths = 10 -> 9,000!) and
    // expose exact minPaymentMinor = 18,000 and currentBalanceMinor = 90,000!
    const reduceShortRemOpenRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c22-redshort-open-${crypto.randomUUID()}`,
      }),
      payload: {
        name: "Reduce Short Remaining Open C22",
        currency: "PLN",
        principalMinor: "100000",
        annualRateBps: 0,
        termMonths: 10,
        remainingMonths: 5,
        prepaymentMode: "reduce",
        startedOn: "2026-01-01",
        visibility: "shared",
      },
    });
    expect(reduceShortRemOpenRes.statusCode, `redShortOpen: ${reduceShortRemOpenRes.body}`).toBe(201);
    const reduceShortRemOpenId = (reduceShortRemOpenRes.json() as { loan: { id: string } }).loan.id;
    await recordLoanInst(reduceShortRemOpenId, {
      paidOn: "2026-02-01",
      extraMinor: "10000",
      extraOnly: true,
    });
    const redShortOpenExclTxId = await postTx("2026-03-01", "-10000", "Reduce Short Open Excl C22");
    await recordLoanInst(reduceShortRemOpenId, {
      paidOn: "2026-03-01",
      extraMinor: "10000",
      extraOnly: true,
      linkedTransactionId: redShortOpenExclTxId,
    });
    await reconcileTx(redShortOpenExclTxId, "10000", "2026-03-01");

    // Case 6 (Closed reduce-mode loan with remainingMonths = 5 < termMonths = 10):
    // Eligible extra 10,000 (payment 18,000), then excluded full payoff 90,000 wiping
    // remaining_months to 0. Because initial remaining_months (< term_months) cannot be
    // proven once closed_at IS NOT NULL, reconstruction MUST fail closed and suppress
    // this loan instead of assuming termMonths = 10 and fabricating 9,000!
    const reduceShortRemClosedRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: sessionHeaders(ownerA, wsId, {
        "content-type": "application/json",
        "idempotency-key": `b4-c22-redshort-closed-${crypto.randomUUID()}`,
      }),
      payload: {
        name: "Reduce Short Remaining Closed C22",
        currency: "PLN",
        principalMinor: "100000",
        annualRateBps: 0,
        termMonths: 10,
        remainingMonths: 5,
        prepaymentMode: "reduce",
        startedOn: "2026-01-01",
        visibility: "shared",
      },
    });
    expect(reduceShortRemClosedRes.statusCode, `redShortClosed: ${reduceShortRemClosedRes.body}`).toBe(201);
    const reduceShortRemClosedId = (reduceShortRemClosedRes.json() as { loan: { id: string } }).loan.id;
    await recordLoanInst(reduceShortRemClosedId, {
      paidOn: "2026-02-01",
      extraMinor: "10000",
      extraOnly: true,
    });
    const redShortClosedExclTxId = await postTx("2026-03-01", "-90000", "Reduce Short Closed Payoff C22");
    await recordLoanInst(reduceShortRemClosedId, {
      paidOn: "2026-03-01",
      extraMinor: "90000",
      extraOnly: true,
      linkedTransactionId: redShortClosedExclTxId,
    });
    await reconcileTx(redShortClosedExclTxId, "90000", "2026-03-01");

    for (const caller of [ctxOwner, ctxMember, ctxViewer]) {
      const debtShortRem = await executeReadonlyAiTool(
        appPool,
        caller,
        "simulate_debt_payoff",
        { view: "all" },
      );
      const openEntry = debtShortRem.avalanche.timeline.find(
        (t) => t.debtId === reduceShortRemOpenId,
      );
      expect(openEntry).toBeDefined();
      expect(openEntry!.currentBalanceMinor).toBe("90000");
      expect(openEntry!.minPaymentMinor).toBe("18000");
      expect(
        debtShortRem.avalanche.timeline.some((t) => t.debtId === reduceShortRemClosedId),
      ).toBe(false);
    }
  });

  // ===========================================================================
  // C2.2 (Forecast Reconstruction & Fail-Closed Closed-Loan Guard):
  // - Open unpatched loans with excluded installments MUST match clean twin bit-for-bit
  //   (including unmaterialized virtual installments, restored custom settled occurrences,
  //   preserved DELETE-detached independent cancellations, short remainingMonths with
  //   custom payments, and earlier eligible installments excluded from variable spending).
  // - Closed loans reopened by excluded payoffs (full-term, short-remaining default, AND
  //   short-remaining custom-payment matching another term's canonical payment) MUST fail
  //   closed with 409 FORECAST_EXCLUDED_LOAN_UNAVAILABLE in BOTH loadLoanDue AND
  //   run_cashflow_forecast (NEVER silently omitting installments AND NEVER fabricating
  //   unprovable remaining_months!), while simulate_debt_payoff still matches clean twin.
  // - Partial rent settlements under allowance exclusion MUST reconstruct exact arrears.
  // ===========================================================================
  it("C2.2 (Forecast Reconstruction & Fail-Closed Guard): preserves open reconstructed loan schedules & custom occurrences, fails closed on unrecoverable closed-loan schedules, and reconstructs partial rent arrears", async () => {
    const wsToday = getTodayInTimeZone("Europe/Warsaw");
    const horizonWindows = buildForecastMonthWindows(wsToday, 3);
    const horizonPeriod = {
      from: horizonWindows[0]!.from,
      to: horizonWindows[2]!.to,
    };
    const currentMonthStart = `${wsToday.slice(0, 7)}-01` as Day;
    const shiftFirstOfMonth = (monthStart: Day, deltaMonths: number): Day => {
      const [yStr, mStr] = monthStart.split("-");
      const total = Number(yStr) * 12 + (Number(mStr) - 1) + deltaMonths;
      const y = Math.floor(total / 12);
      const m = (total % 12) + 1;
      return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-01` as Day;
    };
    const prevMonth1 = shiftFirstOfMonth(currentMonthStart, -1); // 1 month ago (trailing baseline)
    const prevMonth2 = shiftFirstOfMonth(currentMonthStart, -2); // 2 months ago (trailing baseline)
    const prevMonth3 = shiftFirstOfMonth(currentMonthStart, -3); // 3 months ago (trailing baseline)
    const projectedLoanDates = projectLoanInstallmentDates(horizonPeriod, {
      startedOn: prevMonth2,
      termMonths: 12,
      remainingMonths: 11,
      scheduleLength: 11,
    });
    expect(projectedLoanDates).toHaveLength(3);
    const futureMonth0 = projectedLoanDates[0]!.due; // inside horizonWindows[0]
    const futureMonth1 = projectedLoanDates[1]!.due; // inside horizonWindows[1]
    const futureMonth2 = projectedLoanDates[2]!.due; // inside horizonWindows[2]

    const buildTwinWorkspace = async (
      label: string,
      payoffMode: "none" | "open_extra" | "open_regular_settle" | "extra_close",
    ) => {
      const ws = await createHouseholdWorkspace(
        ownerA.userId,
        {
          name: `B4 C22 Forecast ${label}`,
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const wsId = ws.workspace.id;
      const invM = await invite(
        { workspace_id: wsId, user_id: ownerA.userId, role: "owner" },
        memberB.email,
        "member",
        { pool: appPool, auditDb: auditPool },
      );
      await acceptInvite(memberB.userId, invM, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });
      const invV = await invite(
        { workspace_id: wsId, user_id: ownerA.userId, role: "owner" },
        viewerC.email,
        "viewer",
        { pool: appPool, auditDb: auditPool },
      );
      await acceptInvite(viewerC.userId, invV, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });

      const ctxOwner: Ctx = { workspace_id: wsId, user_id: ownerA.userId, role: "owner" };
      const ctxMember: Ctx = { workspace_id: wsId, user_id: memberB.userId, role: "member" };
      const ctxViewer: Ctx = { workspace_id: wsId, user_id: viewerC.userId, role: "viewer" };
      await withScope(
        ctxOwner,
        (tx) =>
          setEnabledModules(tx, [
            "household",
            "investments_net_worth",
            "subscriptions_cards",
            "family_allowances",
            "ai_assistant",
          ]),
        { pool: appPool },
      );

      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22fc-acc-${crypto.randomUUID()}`,
        }),
        payload: {
          name: "Forecast Checking",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "500000",
          openingBalanceOn: addCalendarDays(prevMonth3, -15),
          openingState: "known",
        },
      });
      expect(accRes.statusCode, `acc: ${accRes.body}`).toBe(201);
      const accId = (accRes.json() as { account: { id: string } }).account.id;

      const postTx = async (bookedOn: Day, amountMinor: string, payee: string) => {
        const r = await app.inject({
          method: "POST",
          url: "/api/v1/transactions",
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22fc-tx-${crypto.randomUUID()}`,
          }),
          payload: { accountId: accId, bookedOn, amountMinor, payee, title: payee },
        });
        expect(r.statusCode, `tx ${payee}: ${r.body}`).toBe(201);
        return (r.json() as { transaction: { id: string } }).transaction.id;
      };

      // Seed variable grocery spend across the 3 trailing completed months (-6000 each month)
      await postTx(addCalendarDays(prevMonth3, 5), "-6000", "Groceries M-3");
      await postTx(addCalendarDays(prevMonth2, 5), "-6000", "Groceries M-2");
      await postTx(addCalendarDays(prevMonth1, 5), "-6000", "Groceries M-1");

      // Create 12-month 0% shorten loan starting on prevMonth2
      const loanRes = await app.inject({
        method: "POST",
        url: "/api/v1/assets/loans",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22fc-loan-${crypto.randomUUID()}`,
        }),
        payload: {
          name: "Twin Forecast Loan",
          currency: "PLN",
          principalMinor: "120000",
          annualRateBps: 0,
          termMonths: 12,
          prepaymentMode: "shorten",
          scheduledPaymentMinor: "10000",
          startedOn: prevMonth2,
          visibility: "shared",
        },
      });
      expect(loanRes.statusCode, `loan: ${loanRes.body}`).toBe(201);
      const loanId = (loanRes.json() as { loan: { id: string } }).loan.id;

      // Record earlier ELIGIBLE installment #1 on prevMonth1 linked to a posted tx
      // WITHOUT a matched flow_occurrence (inside the 3-month variable baseline window!).
      const eligInstTxId = await postTx(prevMonth1, "-10000", "Eligible Loan Inst #1");
      const eligInstRes = await app.inject({
        method: "POST",
        url: `/api/v1/assets/loans/${loanId}/installments`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22fc-ins1-${crypto.randomUUID()}`,
        }),
        payload: {
          paidOn: prevMonth1,
          paymentMinor: "10000",
          linkedTransactionId: eligInstTxId,
        },
      });
      expect(eligInstRes.statusCode, `eligInst: ${eligInstRes.body}`).toBe(201);

      const sharedScopeRes = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared' LIMIT 1`,
        [wsId],
      );
      const sharedScopeId = sharedScopeRes.rows[0]!.id;
      let matRegOccId: string | null = null;
      if (payoffMode === "open_regular_settle" || label === "Clean Regular") {
        matRegOccId = crypto.randomUUID();
        await adminPool.query(
          `INSERT INTO public.flow_occurrences (
             id, workspace_id, scope_id, owner_user_id, visibility,
             occurrence_key, due_on, amount_minor, currency, state, loan_id,
             created_at, updated_at
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::text, $6::date, -12000, 'PLN', 'planned', $7::uuid, now() - interval '1 hour', now() - interval '1 hour')`,
          [
            matRegOccId,
            wsId,
            sharedScopeId,
            ownerA.userId,
            buildOccurrenceKey("loan", loanId, futureMonth0),
            futureMonth0,
            loanId,
          ],
        );
      }

      // Create an independently cancelled occurrence linked to BOTH a scheduled_flow AND loan,
      // then DELETE that scheduled_flow (revision = 2, scheduled_flow_id = NULL) -> MUST stay cancelled!
      const sfRes = await app.inject({
        method: "POST",
        url: "/api/v1/scheduled-flows",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22fc-sf-${crypto.randomUUID()}`,
        }),
        payload: {
          label: "Detachable Cancel Guard SF",
          kind: "expense",
          amountMinor: "12000",
          currency: "PLN",
          cadence: "once",
          startOn: futureMonth1,
          accountId: accId,
        },
      });
      expect(sfRes.statusCode, `sf: ${sfRes.body}`).toBe(201);
      const sfId = (sfRes.json() as { scheduledFlow: { id: string } }).scheduledFlow.id;

      const indCancelRes = await app.inject({
        method: "POST",
        url: "/api/v1/forecast/occurrences",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22fc-indcancel-${crypto.randomUUID()}`,
        }),
        payload: {
          occurrenceKey: buildOccurrenceKey("loan", loanId, futureMonth1),
          dueOn: futureMonth1,
          amountMinor: "-12000",
          currency: "PLN",
          state: "cancelled",
          scheduledFlowId: sfId,
          loanId,
        },
      });
      expect(indCancelRes.statusCode, `indCancel: ${indCancelRes.body}`).toBe(201);

      const delSfRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/scheduled-flows/${sfId}`,
        headers: sessionHeaders(ownerA, wsId, {
          "idempotency-key": `b4-c22fc-delsf-${crypto.randomUUID()}`,
        }),
      });
      expect(delSfRes.statusCode, `delSf: ${delSfRes.body}`).toBe(204);

      const matPlannedOccId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO public.flow_occurrences (
           id, workspace_id, scope_id, owner_user_id, visibility,
           occurrence_key, due_on, amount_minor, currency, state, loan_id,
           created_at, updated_at
         ) VALUES
           ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared', $5::text, $6::date, -12000, 'PLN', 'planned', $7::uuid, now() - interval '1 hour', now() - interval '1 hour')`,
        [
          matPlannedOccId,
          wsId,
          sharedScopeId,
          ownerA.userId,
          buildOccurrenceKey("loan", loanId, futureMonth2),
          futureMonth2,
          loanId,
        ],
      );

      if (payoffMode !== "none") {
        const excludedMinor =
          payoffMode === "extra_close"
            ? "110000"
            : payoffMode === "open_regular_settle"
              ? "40000"
              : "50000";
        const payoffTxId = await postTx(
          wsToday,
          `-${excludedMinor}`,
          `Excluded Loan Payment ${payoffMode}`,
        );
        const payoffRes = await app.inject({
          method: "POST",
          url: `/api/v1/assets/loans/${loanId}/installments`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22fc-payoff-${crypto.randomUUID()}`,
          }),
          payload:
            payoffMode === "open_regular_settle"
              ? {
                  paidOn: futureMonth0,
                  paymentMinor: "10000",
                  extraMinor: "30000",
                  linkedTransactionId: payoffTxId,
                }
              : {
                  paidOn: wsToday,
                  extraMinor: excludedMinor,
                  extraOnly: true,
                  linkedTransactionId: payoffTxId,
                },
        });
        expect(payoffRes.statusCode, `payoff ${payoffMode}: ${payoffRes.body}`).toBe(201);

        if (payoffMode === "open_regular_settle" && matRegOccId) {
          const regCheck = await adminPool.query<{
            state: string;
            transaction_id: string | null;
            amount_minor: string;
          }>(
            `SELECT state, transaction_id, amount_minor::text FROM public.flow_occurrences WHERE id = $1::uuid`,
            [matRegOccId],
          );
          expect(regCheck.rows[0]!.state).toBe("paid");
          expect(regCheck.rows[0]!.transaction_id).toBe(payoffTxId);
          expect(regCheck.rows[0]!.amount_minor).toBe("-12000");
        }

        // Reconcile the loan payment transaction with a guardian-only child allowance entry
        const progRes = await app.inject({
          method: "POST",
          url: "/api/v1/allowances",
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22fc-prog-${crypto.randomUUID()}`,
          }),
          payload: {
            alias: "Child Forecast Payoff",
            currency: "PLN",
            cadence: "weekly",
            defaultGrantMinor: excludedMinor,
            nextOn: wsToday,
            visibility: "shared",
            jars: [{ name: "Spend", bps: 10000 }],
          },
        });
        expect(progRes.statusCode, `prog: ${progRes.body}`).toBe(201);
        const prog = progRes.json() as { program: { id: string }; jars: Array<{ id: string }> };
        const entRes = await app.inject({
          method: "POST",
          url: `/api/v1/allowances/${prog.program.id}/entries`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22fc-ent-${crypto.randomUUID()}`,
          }),
          payload: {
            jarId: prog.jars[0]!.id,
            entryKind: "expense",
            amountMinor: excludedMinor,
            occurredOn: wsToday,
            title: "Child Payoff Entry",
            approveImmediately: true,
          },
        });
        expect(entRes.statusCode, `ent: ${entRes.body}`).toBe(201);
        const entId = (entRes.json() as { entry: { id: string } }).entry.id;
        const recRes = await app.inject({
          method: "POST",
          url: `/api/v1/allowances/${prog.program.id}/reconcile`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22fc-rec-${crypto.randomUUID()}`,
          }),
          payload: {
            entryId: entId,
            transactionId: payoffTxId,
            splitId: null,
            minor: excludedMinor,
          },
        });
        expect(recRes.statusCode, `rec: ${recRes.body}`).toBe(200);
      }

      return { ctxOwner, ctxMember, ctxViewer, wsId, sharedScopeId, loanId };
    };

    // Probe A (Open shorten loan with excluded intermediate extra-only prepayment):
    // Full bit-for-bit parity across ALL three forecast windows (unmaterialized virtual
    // points[0] = -10000, DELETE-detached independent cancellation on points[1], custom
    // materialized -12000 on points[2], earlier eligible installment excluded from baseline)!
    const cleanTwin = await buildTwinWorkspace("Clean Twin", "none");
    const dirtyOpenExtra = await buildTwinWorkspace("Open Excluded Extra", "open_extra");

    const cleanForecast = await executeReadonlyAiTool(
      appPool,
      cleanTwin.ctxOwner,
      "run_cashflow_forecast",
      { view: "all", months: 3 },
    );
    expect(cleanForecast.points[0]!.variableExpenseMinor).toBe("-6000");
    expect(cleanForecast.points[0]!.netMinor).toBe("-16000");
    expect(cleanForecast.points[1]!.variableExpenseMinor).toBe("-6000");
    expect(cleanForecast.points[1]!.netMinor).toBe("-6000");
    expect(cleanForecast.points[2]!.variableExpenseMinor).toBe("-6000");
    expect(cleanForecast.points[2]!.netMinor).toBe("-18000");

    for (const caller of [
      dirtyOpenExtra.ctxOwner,
      dirtyOpenExtra.ctxMember,
      dirtyOpenExtra.ctxViewer,
    ]) {
      const dirtyForecast = await executeReadonlyAiTool(
        appPool,
        caller,
        "run_cashflow_forecast",
        { view: "all", months: 3 },
      );
      expect(dirtyForecast.openingBalanceMinor).toBe(cleanForecast.openingBalanceMinor);
      expect(dirtyForecast.closingBalanceMinor).toBe(cleanForecast.closingBalanceMinor);
      expect(dirtyForecast.points).toEqual(cleanForecast.points);
    }

    // Probe B (Open shorten loan with excluded REGULAR installment settling custom -12000 occurrence):
    // MUST restore custom -12000 (netMinor = -18000), NEVER project default -10000 (-16000)!
    const cleanRegTwin = await buildTwinWorkspace("Clean Regular", "none");
    const dirtyOpenReg = await buildTwinWorkspace("Open Excluded Regular", "open_regular_settle");

    const cleanRegForecast = await executeReadonlyAiTool(
      appPool,
      cleanRegTwin.ctxOwner,
      "run_cashflow_forecast",
      { view: "all", months: 3 },
    );
    expect(cleanRegForecast.points[0]!.variableExpenseMinor).toBe("-6000");
    expect(cleanRegForecast.points[0]!.netMinor).toBe("-18000");
    expect(cleanRegForecast.points[1]!.netMinor).toBe("-6000");
    expect(cleanRegForecast.points[2]!.netMinor).toBe("-18000");

    for (const caller of [
      dirtyOpenReg.ctxOwner,
      dirtyOpenReg.ctxMember,
      dirtyOpenReg.ctxViewer,
    ]) {
      const dirtyRegForecast = await executeReadonlyAiTool(
        appPool,
        caller,
        "run_cashflow_forecast",
        { view: "all", months: 3 },
      );
      expect(dirtyRegForecast.openingBalanceMinor).toBe(cleanRegForecast.openingBalanceMinor);
      expect(dirtyRegForecast.closingBalanceMinor).toBe(cleanRegForecast.closingBalanceMinor);
      expect(dirtyRegForecast.points).toEqual(cleanRegForecast.points);
    }

    // Probe C1 (Full-term 12m loan CLOSED by excluded payoff — wipes remaining_months to 0):
    // MUST fail closed with 409 FORECAST_EXCLUDED_LOAN_UNAVAILABLE in BOTH loadLoanDue AND
    // run_cashflow_forecast (NEVER silently returning [] / -6000 AND NEVER guessing remaining_months),
    // while simulate_debt_payoff still reconstructs exact balance 110,000 & payment 10,000!
    const closedFullWs = await buildTwinWorkspace("Closed Full 12m", "extra_close");
    await withScope(
      closedFullWs.ctxOwner,
      async (tx) => {
        const exclIds = await loadAllowanceExcludedTransactionIds(tx, [
          closedFullWs.sharedScopeId,
        ]);
        expect(exclIds.length).toBeGreaterThan(0);
        await expect(
          loadLoanDue(
            tx,
            { workspace_id: closedFullWs.wsId, scope_id: closedFullWs.sharedScopeId },
            horizonPeriod,
            { excludeTransactionIds: exclIds },
          ),
        ).rejects.toMatchObject({
          statusCode: 409,
          code: "FORECAST_EXCLUDED_LOAN_UNAVAILABLE",
        });
      },
      { pool: appPool },
    );
    for (const caller of [
      closedFullWs.ctxOwner,
      closedFullWs.ctxMember,
      closedFullWs.ctxViewer,
    ]) {
      await expect(
        executeReadonlyAiTool(appPool, caller, "run_cashflow_forecast", {
          view: "all",
          months: 3,
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "FORECAST_EXCLUDED_LOAN_UNAVAILABLE",
      });
      const debtAfterClose = await executeReadonlyAiTool(
        appPool,
        caller,
        "simulate_debt_payoff",
        { view: "all" },
      );
      expect(debtAfterClose.totalCurrentBalanceMinor).toBe("110000");
      expect(debtAfterClose.avalanche.timeline[0]?.minPaymentMinor).toBe("10000");
    }

    // Helper for short-remaining 10m loans created with remainingMonths = 5 (default OR custom payment)
    const buildShortRemLoanTwin = async (params: {
      readonly label: string;
      readonly startedOn: Day;
      readonly scheduledPaymentMinor?: string;
      readonly excludedPaymentMinor: string | null;
    }) => {
      const ws = await createHouseholdWorkspace(
        ownerA.userId,
        {
          name: `B4 C22 ShortRem ${params.label}`,
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const wsId = ws.workspace.id;
      const invM = await invite(
        { workspace_id: wsId, user_id: ownerA.userId, role: "owner" },
        memberB.email,
        "member",
        { pool: appPool, auditDb: auditPool },
      );
      await acceptInvite(memberB.userId, invM, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });
      const invV = await invite(
        { workspace_id: wsId, user_id: ownerA.userId, role: "owner" },
        viewerC.email,
        "viewer",
        { pool: appPool, auditDb: auditPool },
      );
      await acceptInvite(viewerC.userId, invV, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });
      const ctxOwner: Ctx = { workspace_id: wsId, user_id: ownerA.userId, role: "owner" };
      const ctxMember: Ctx = { workspace_id: wsId, user_id: memberB.userId, role: "member" };
      const ctxViewer: Ctx = { workspace_id: wsId, user_id: viewerC.userId, role: "viewer" };
      await withScope(
        ctxOwner,
        (tx) =>
          setEnabledModules(tx, [
            "household",
            "investments_net_worth",
            "subscriptions_cards",
            "family_allowances",
            "ai_assistant",
          ]),
        { pool: appPool },
      );
      const sharedScopeRes = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared' LIMIT 1`,
        [wsId],
      );
      const sharedScopeId = sharedScopeRes.rows[0]!.id;
      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22sr-acc-${crypto.randomUUID()}`,
        }),
        payload: {
          name: "ShortRem Checking",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "500000",
          openingBalanceOn: addCalendarDays(prevMonth3, -15),
          openingState: "known",
        },
      });
      expect(accRes.statusCode, `srAcc: ${accRes.body}`).toBe(201);
      const accId = (accRes.json() as { account: { id: string } }).account.id;
      const postTx = async (bookedOn: Day, amountMinor: string, payee: string) => {
        const r = await app.inject({
          method: "POST",
          url: "/api/v1/transactions",
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22sr-tx-${crypto.randomUUID()}`,
          }),
          payload: { accountId: accId, bookedOn, amountMinor, payee, title: payee },
        });
        expect(r.statusCode, `srTx ${payee}: ${r.body}`).toBe(201);
        return (r.json() as { transaction: { id: string } }).transaction.id;
      };
      await postTx(addCalendarDays(prevMonth3, 5), "-6000", "SR Groceries M-3");
      await postTx(addCalendarDays(prevMonth2, 5), "-6000", "SR Groceries M-2");
      await postTx(addCalendarDays(prevMonth1, 5), "-6000", "SR Groceries M-1");

      const srLoanRes = await app.inject({
        method: "POST",
        url: "/api/v1/assets/loans",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22sr-loan-${crypto.randomUUID()}`,
        }),
        payload: {
          name: "Shorten 10m Created With 5 Remaining",
          currency: "PLN",
          principalMinor: "100000",
          annualRateBps: 0,
          termMonths: 10,
          remainingMonths: 5,
          prepaymentMode: "shorten",
          ...(params.scheduledPaymentMinor !== undefined
            ? { scheduledPaymentMinor: params.scheduledPaymentMinor }
            : {}),
          startedOn: params.startedOn,
          visibility: "shared",
        },
      });
      expect(srLoanRes.statusCode, `srLoan: ${srLoanRes.body}`).toBe(201);
      const srLoanId = (srLoanRes.json() as { loan: { id: string } }).loan.id;

      if (params.excludedPaymentMinor !== null) {
        const payoffTxId = await postTx(
          wsToday,
          `-${params.excludedPaymentMinor}`,
          "SR Excluded Payoff",
        );
        const payoffRes = await app.inject({
          method: "POST",
          url: `/api/v1/assets/loans/${srLoanId}/installments`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22sr-payoff-${crypto.randomUUID()}`,
          }),
          payload: {
            paidOn: wsToday,
            extraMinor: params.excludedPaymentMinor,
            extraOnly: true,
            linkedTransactionId: payoffTxId,
          },
        });
        expect(payoffRes.statusCode, `srPayoff: ${payoffRes.body}`).toBe(201);

        const progRes = await app.inject({
          method: "POST",
          url: "/api/v1/allowances",
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22sr-prog-${crypto.randomUUID()}`,
          }),
          payload: {
            alias: "Child SR Payoff",
            currency: "PLN",
            cadence: "weekly",
            defaultGrantMinor: params.excludedPaymentMinor,
            nextOn: wsToday,
            visibility: "shared",
            jars: [{ name: "Spend", bps: 10000 }],
          },
        });
        expect(progRes.statusCode, `srProg: ${progRes.body}`).toBe(201);
        const prog = progRes.json() as { program: { id: string }; jars: Array<{ id: string }> };
        const entRes = await app.inject({
          method: "POST",
          url: `/api/v1/allowances/${prog.program.id}/entries`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22sr-ent-${crypto.randomUUID()}`,
          }),
          payload: {
            jarId: prog.jars[0]!.id,
            entryKind: "expense",
            amountMinor: params.excludedPaymentMinor,
            occurredOn: wsToday,
            title: "Child SR Payoff Entry",
            approveImmediately: true,
          },
        });
        expect(entRes.statusCode, `srEnt: ${entRes.body}`).toBe(201);
        const entId = (entRes.json() as { entry: { id: string } }).entry.id;
        const recRes = await app.inject({
          method: "POST",
          url: `/api/v1/allowances/${prog.program.id}/reconcile`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22sr-rec-${crypto.randomUUID()}`,
          }),
          payload: {
            entryId: entId,
            transactionId: payoffTxId,
            splitId: null,
            minor: params.excludedPaymentMinor,
          },
        });
        expect(recRes.statusCode, `srRec: ${recRes.body}`).toBe(200);
      }
      return { ctxOwner, ctxMember, ctxViewer, wsId, sharedScopeId };
    };

    // Probe C2 (Short-remaining 10m/5m default payment 20,000 CLOSED by excluded payoff):
    // MUST fail closed with 409 FORECAST_EXCLUDED_LOAN_UNAVAILABLE!
    const dirtySrDefaultClosed = await buildShortRemLoanTwin({
      label: "Closed Default 20k",
      startedOn: currentMonthStart,
      excludedPaymentMinor: "100000",
    });
    for (const caller of [
      dirtySrDefaultClosed.ctxOwner,
      dirtySrDefaultClosed.ctxMember,
      dirtySrDefaultClosed.ctxViewer,
    ]) {
      await expect(
        executeReadonlyAiTool(appPool, caller, "run_cashflow_forecast", {
          view: "all",
          months: 3,
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "FORECAST_EXCLUDED_LOAN_UNAVAILABLE",
      });
    }

    // Probe C3 (EXACT Round 8 counterexample — 100,000 / 0% / termMonths=10 / remainingMonths=5 /
    // custom scheduledPaymentMinor=10,000 coinciding with 10m canonical payment / startedOn=prevMonth1):
    // Clean twin has 0 installments in 3m horizon; CLOSED excluded-payoff twin MUST fail closed
    // with 409 FORECAST_EXCLUDED_LOAN_UNAVAILABLE in BOTH loadLoanDue AND run_cashflow_forecast
    // (NEVER inferring remainingMonths=10 and fabricating three -10000 installments!),
    // while OPEN excluded-prepayment twin (20,000 leaving remaining_months=5 > 1) MUST match clean twin bit-for-bit!
    const cleanSrCustom = await buildShortRemLoanTwin({
      label: "Clean Custom 10k",
      startedOn: prevMonth1,
      scheduledPaymentMinor: "10000",
      excludedPaymentMinor: null,
    });
    const closedSrCustom = await buildShortRemLoanTwin({
      label: "Closed Custom 10k",
      startedOn: prevMonth1,
      scheduledPaymentMinor: "10000",
      excludedPaymentMinor: "100000",
    });
    const openSrCustom = await buildShortRemLoanTwin({
      label: "Open Custom 10k",
      startedOn: prevMonth1,
      scheduledPaymentMinor: "10000",
      excludedPaymentMinor: "20000",
    });

    const cleanSrCustomForecast = await executeReadonlyAiTool(
      appPool,
      cleanSrCustom.ctxOwner,
      "run_cashflow_forecast",
      { view: "all", months: 3 },
    );
    expect(cleanSrCustomForecast.points[0]!.netMinor).toBe("-6000");
    expect(cleanSrCustomForecast.points[1]!.netMinor).toBe("-6000");
    expect(cleanSrCustomForecast.points[2]!.netMinor).toBe("-6000");

    await withScope(
      closedSrCustom.ctxOwner,
      async (tx) => {
        const exclIds = await loadAllowanceExcludedTransactionIds(tx, [
          closedSrCustom.sharedScopeId,
        ]);
        await expect(
          loadLoanDue(
            tx,
            { workspace_id: closedSrCustom.wsId, scope_id: closedSrCustom.sharedScopeId },
            horizonPeriod,
            { excludeTransactionIds: exclIds },
          ),
        ).rejects.toMatchObject({
          statusCode: 409,
          code: "FORECAST_EXCLUDED_LOAN_UNAVAILABLE",
        });
      },
      { pool: appPool },
    );
    for (const caller of [
      closedSrCustom.ctxOwner,
      closedSrCustom.ctxMember,
      closedSrCustom.ctxViewer,
    ]) {
      await expect(
        executeReadonlyAiTool(appPool, caller, "run_cashflow_forecast", {
          view: "all",
          months: 3,
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "FORECAST_EXCLUDED_LOAN_UNAVAILABLE",
      });
    }
    for (const caller of [
      openSrCustom.ctxOwner,
      openSrCustom.ctxMember,
      openSrCustom.ctxViewer,
    ]) {
      const openSrForecast = await executeReadonlyAiTool(
        appPool,
        caller,
        "run_cashflow_forecast",
        { view: "all", months: 3 },
      );
      expect(openSrForecast.openingBalanceMinor).toBe(
        cleanSrCustomForecast.openingBalanceMinor,
      );
      expect(openSrForecast.closingBalanceMinor).toBe(
        cleanSrCustomForecast.closingBalanceMinor,
      );
      expect(openSrForecast.points).toEqual(cleanSrCustomForecast.points);
    }

    // Probe D (Partial rent settlement under allowance exclusion):
    // Due #1 (10,000): 4,000 eligible + 6,000 excluded (flips occurrence to 'paid', amount=10,000) ->
    //   MUST restore planned arrears = 6,000 (NOT 10,000!).
    // Due #2 (10,000): 0 eligible + 4,000 excluded partial (mutates planned amount to 6,000, tx=NULL) ->
    //   MUST restore planned arrears = 10,000 (NOT 6,000!).
    const buildPartialRentTwin = async (label: string, withExcludedReceipts: boolean) => {
      const ws = await createHouseholdWorkspace(
        ownerA.userId,
        {
          name: `B4 C22 PartialRent ${label}`,
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const wsId = ws.workspace.id;
      const invM = await invite(
        { workspace_id: wsId, user_id: ownerA.userId, role: "owner" },
        memberB.email,
        "member",
        { pool: appPool, auditDb: auditPool },
      );
      await acceptInvite(memberB.userId, invM, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });
      const invV = await invite(
        { workspace_id: wsId, user_id: ownerA.userId, role: "owner" },
        viewerC.email,
        "viewer",
        { pool: appPool, auditDb: auditPool },
      );
      await acceptInvite(viewerC.userId, invV, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });
      const ctxOwner: Ctx = { workspace_id: wsId, user_id: ownerA.userId, role: "owner" };
      const ctxMember: Ctx = { workspace_id: wsId, user_id: memberB.userId, role: "member" };
      const ctxViewer: Ctx = { workspace_id: wsId, user_id: viewerC.userId, role: "viewer" };
      await withScope(
        ctxOwner,
        (tx) =>
          setEnabledModules(tx, [
            "household",
            "investments_net_worth",
            "asset_costs",
            "subscriptions_cards",
            "family_allowances",
            "ai_assistant",
          ]),
        { pool: appPool },
      );
      const accRes = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22pr-acc-${crypto.randomUUID()}`,
        }),
        payload: {
          name: "PartialRent Checking",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "500000",
          openingBalanceOn: addCalendarDays(prevMonth3, -15),
          openingState: "known",
        },
      });
      expect(accRes.statusCode, `prAcc: ${accRes.body}`).toBe(201);
      const accId = (accRes.json() as { account: { id: string } }).account.id;
      const postTx = async (bookedOn: Day, amountMinor: string, payee: string) => {
        const r = await app.inject({
          method: "POST",
          url: "/api/v1/transactions",
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22pr-tx-${crypto.randomUUID()}`,
          }),
          payload: { accountId: accId, bookedOn, amountMinor, payee, title: payee },
        });
        expect(r.statusCode, `prTx ${payee}: ${r.body}`).toBe(201);
        return (r.json() as { transaction: { id: string } }).transaction.id;
      };
      await postTx(addCalendarDays(prevMonth3, 5), "-6000", "PR Groceries M-3");
      await postTx(addCalendarDays(prevMonth2, 5), "-6000", "PR Groceries M-2");
      await postTx(addCalendarDays(prevMonth1, 5), "-6000", "PR Groceries M-1");

      const propRes = await app.inject({
        method: "POST",
        url: "/api/v1/assets/properties",
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22pr-prop-${crypto.randomUUID()}`,
        }),
        payload: {
          name: "Partial Rent Flat",
          assetKind: "real_estate",
          currency: "PLN",
          acquiredOn: addCalendarDays(prevMonth3, -30),
          acquisitionCostMinor: "50000000",
          visibility: "shared",
        },
      });
      expect(propRes.statusCode, `prProp: ${propRes.body}`).toBe(201);
      const propId = (propRes.json() as { property: { id: string } }).property.id;
      const usageRes = await app.inject({
        method: "PUT",
        url: `/api/v1/assets/${propId}/usage`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22pr-usage-${crypto.randomUUID()}`,
        }),
        payload: {
          revision: "1",
          usagePeriods: [{ fromDay: prevMonth3, toDay: null, kind: "rent" }],
        },
      });
      expect(usageRes.statusCode, `prUsage: ${usageRes.body}`).toBe(200);
      const usageId = (usageRes.json() as { usagePeriods: Array<{ id: string }> }).usagePeriods[0]!.id;

      const createRentDue = async (dueOn: Day) => {
        const res = await app.inject({
          method: "POST",
          url: `/api/v1/assets/${propId}/rent/dues`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22pr-due-${crypto.randomUUID()}`,
          }),
          payload: { usageId, dueOn, minor: "10000", currency: "PLN" },
        });
        expect(res.statusCode, `prDue: ${res.body}`).toBe(201);
        return (res.json() as { due: { id: string } }).due.id;
      };
      const due1Id = await createRentDue(futureMonth1);
      const due2Id = await createRentDue(futureMonth2);

      // Eligible 4,000 partial receipt on Due #1 in BOTH workspaces
      const eligRentTxId = await postTx(wsToday, "4000", "Eligible Partial Rent");
      const eligRcptRes = await app.inject({
        method: "POST",
        url: `/api/v1/assets/${propId}/rent/receipts`,
        headers: sessionHeaders(ownerA, wsId, {
          "content-type": "application/json",
          "idempotency-key": `b4-c22pr-elig-${crypto.randomUUID()}`,
        }),
        payload: {
          dueId: due1Id,
          transactionId: eligRentTxId,
          minor: "4000",
          classification: "rent",
          confirmed: true,
        },
      });
      expect(eligRcptRes.statusCode, `prEligRcpt: ${eligRcptRes.body}`).toBe(201);

      if (withExcludedReceipts) {
        const exclTx1Id = await postTx(wsToday, "6000", "Excluded Rent Settlement");
        const rcpt1Res = await app.inject({
          method: "POST",
          url: `/api/v1/assets/${propId}/rent/receipts`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22pr-ex1-${crypto.randomUUID()}`,
          }),
          payload: {
            dueId: due1Id,
            transactionId: exclTx1Id,
            minor: "6000",
            classification: "rent",
            confirmed: true,
          },
        });
        expect(rcpt1Res.statusCode, `prEx1: ${rcpt1Res.body}`).toBe(201);

        const exclTx2Id = await postTx(wsToday, "4000", "Excluded Partial Rent Only");
        const rcpt2Res = await app.inject({
          method: "POST",
          url: `/api/v1/assets/${propId}/rent/receipts`,
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22pr-ex2-${crypto.randomUUID()}`,
          }),
          payload: {
            dueId: due2Id,
            transactionId: exclTx2Id,
            minor: "4000",
            classification: "rent",
            confirmed: true,
          },
        });
        expect(rcpt2Res.statusCode, `prEx2: ${rcpt2Res.body}`).toBe(201);

        const progRes = await app.inject({
          method: "POST",
          url: "/api/v1/allowances",
          headers: sessionHeaders(ownerA, wsId, {
            "content-type": "application/json",
            "idempotency-key": `b4-c22pr-prog-${crypto.randomUUID()}`,
          }),
          payload: {
            alias: "Child Rent Excl",
            currency: "PLN",
            cadence: "weekly",
            defaultGrantMinor: "10000",
            nextOn: wsToday,
            visibility: "shared",
            jars: [{ name: "Spend", bps: 10000 }],
          },
        });
        expect(progRes.statusCode, `prProg: ${progRes.body}`).toBe(201);
        const prog = progRes.json() as { program: { id: string }; jars: Array<{ id: string }> };

        for (const [txId, minor] of [
          [exclTx1Id, "6000"],
          [exclTx2Id, "4000"],
        ] as const) {
          const entRes = await app.inject({
            method: "POST",
            url: `/api/v1/allowances/${prog.program.id}/entries`,
            headers: sessionHeaders(ownerA, wsId, {
              "content-type": "application/json",
              "idempotency-key": `b4-c22pr-ent-${crypto.randomUUID()}`,
            }),
            payload: {
              jarId: prog.jars[0]!.id,
              entryKind: "adjustment",
              amountMinor: minor,
              occurredOn: wsToday,
              title: `Child Rent Entry ${minor}`,
              approveImmediately: true,
            },
          });
          expect(entRes.statusCode, `prEnt: ${entRes.body}`).toBe(201);
          const entId = (entRes.json() as { entry: { id: string } }).entry.id;
          const recRes = await app.inject({
            method: "POST",
            url: `/api/v1/allowances/${prog.program.id}/reconcile`,
            headers: sessionHeaders(ownerA, wsId, {
              "content-type": "application/json",
              "idempotency-key": `b4-c22pr-rec-${crypto.randomUUID()}`,
            }),
            payload: { entryId: entId, transactionId: txId, splitId: null, minor },
          });
          expect(recRes.statusCode, `prRec: ${recRes.body}`).toBe(200);
        }
      }
      return { ctxOwner, ctxMember, ctxViewer };
    };

    const cleanPrTwin = await buildPartialRentTwin("Clean", false);
    const dirtyPrWs = await buildPartialRentTwin("Excluded", true);
    const cleanPrForecast = await executeReadonlyAiTool(
      appPool,
      cleanPrTwin.ctxOwner,
      "run_cashflow_forecast",
      { view: "all", months: 3 },
    );
    // Due #1 has 6,000 remaining arrears; Due #2 has full 10,000 remaining arrears!
    expect(cleanPrForecast.points[1]!.scheduledIncomeMinor).toBe("6000");
    expect(cleanPrForecast.points[2]!.scheduledIncomeMinor).toBe("10000");
    for (const caller of [dirtyPrWs.ctxOwner, dirtyPrWs.ctxMember, dirtyPrWs.ctxViewer]) {
      const dirtyPrForecast = await executeReadonlyAiTool(
        appPool,
        caller,
        "run_cashflow_forecast",
        { view: "all", months: 3 },
      );
      expect(dirtyPrForecast.openingBalanceMinor).toBe(cleanPrForecast.openingBalanceMinor);
      expect(dirtyPrForecast.closingBalanceMinor).toBe(cleanPrForecast.closingBalanceMinor);
      expect(dirtyPrForecast.points).toEqual(cleanPrForecast.points);
    }
  });
});
