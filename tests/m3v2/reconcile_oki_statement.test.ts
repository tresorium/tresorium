import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadScopeLedgerSnapshot } from "../../apps/api/src/backfill.js";
import { exportAll } from "../../apps/api/src/export.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  getOkiSummary,
  PL_ASSET_VALUE_TAX_PUBLIC_LABELS,
} from "../../apps/api/src/oki.js";
import { stageOkiDays } from "../../apps/api/src/okiDays.js";
import { loadDue } from "../../apps/api/src/occurrences.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { resolveForecastOccurrenceLabel } from "../../apps/web/src/features/forecastMatchController.js";
import {
  allowedOkiGroupsForTarget,
  compatibleOkiEventKindsForSignedAmount,
  defaultOkiGroupForTarget,
  deriveOkiAnnualView,
  mapOkiErrorKey,
  type OkiYearSummaryPayload,
} from "../../apps/web/src/features/okiSummaryModel.js";
import {
  type GetOkiYearSummaryResponseDto,
  GetOkiYearSummaryResponseSchema,
} from "../../packages/contracts/src/http.js";
import {
  type CalculationReport,
  type Ctx,
  type Day,
  enumerateCalendarDays,
  fifo,
  type Id,
  type OkiDay,
  type OkiSummary,
  type PricedTrade,
  type Scope,
  type TaxAccountInput,
} from "../../packages/core/src/index.js";
import { registerPlCountryPack } from "../../packages/country-packs/pl/index.js";
import { evaluatePlPit38 } from "../../packages/country-packs/pl/pit38.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { assertM3v2Namespaces } from "../locales.js";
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
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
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

describe("M3v2-16 · PIT-38 isolation, OKI foreign withholding, and public naming guard (unit)", () => {
  it("isolates both OKI capital gains and OKI capital losses from ordinary PIT-38 while surfacing OKI foreign dividend withholding without leaking into PIT-38 credit", () => {
    const ownerId: Id = "11111111-1111-4111-8111-111111111111";
    const instId: Id = "22222222-2222-4222-8222-222222222222";
    const taxablePortfolioId: Id = "33333333-3333-4333-8333-333333333331";
    const okiGainPortfolioId: Id = "33333333-3333-4333-8333-333333333332";
    const okiLossPortfolioId: Id = "33333333-3333-4333-8333-333333333333";

    const makeTrade = (
      id: Id,
      portfolioId: Id,
      kind: "buy" | "sell",
      day: Day,
      seq: number,
      grossPln: bigint,
    ): PricedTrade => ({
      id,
      portfolioId,
      instrumentId: instId,
      kind,
      occurredAt: `${day}T10:00:00.000Z`,
      sequence: seq,
      taxDay: day,
      quantity: { atoms: 1_000_000_000n, scale: 8 },
      gross: { minor: grossPln, currency: "PLN" },
      fee: { minor: 0n, currency: "PLN" },
      grossPln,
      feePln: 0n,
      fxPending: false,
    });

    // Ordinary taxable portfolio: +50,000 gr gain -> 19% = 9,500 gr tax
    const taxableBook = fifo([
      makeTrade("44444444-4444-4444-8444-444444444401", taxablePortfolioId, "buy", "2027-01-10", 0, 100_000n),
      makeTrade("44444444-4444-4444-8444-444444444402", taxablePortfolioId, "sell", "2027-06-10", 1, 150_000n),
    ]);

    // OKI portfolio 1: +100,000 gr capital gain + US dividend with 1,500 gr foreign tax withheld
    const okiGainBook = fifo([
      makeTrade("44444444-4444-4444-8444-444444444403", okiGainPortfolioId, "buy", "2027-01-15", 0, 200_000n),
      makeTrade("44444444-4444-4444-8444-444444444404", okiGainPortfolioId, "sell", "2027-07-15", 1, 300_000n),
    ]);

    // OKI portfolio 2: -80,000 gr capital loss (must NOT offset ordinary taxable gain!)
    const okiLossBook = fifo([
      makeTrade("44444444-4444-4444-8444-444444444405", okiLossPortfolioId, "buy", "2027-02-01", 0, 180_000n),
      makeTrade("44444444-4444-4444-8444-444444444406", okiLossPortfolioId, "sell", "2027-08-01", 1, 100_000n),
    ]);

    const accounts: TaxAccountInput[] = [
      {
        accountId: taxablePortfolioId,
        name: "Ordinary Broker",
        ownerUserId: ownerId,
        visibility: "private",
        taxWrapper: "taxable",
        assetClass: "etf",
        book: taxableBook,
        instrumentMeta: {
          [instId]: { symbol: "VWCE", isin: "IE00BK5BQT80", kind: "etf" },
        },
      },
      {
        accountId: okiGainPortfolioId,
        name: "OKI Gain Account",
        ownerUserId: ownerId,
        assignedTaxpayerId: ownerId,
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "etf",
        book: okiGainBook,
        dividends: [
          {
            id: "55555555-5555-4555-8555-555555555501",
            portfolioId: okiGainPortfolioId,
            instrumentId: instId,
            instrumentSymbol: "VWCE",
            country: "US",
            payDay: "2027-09-15",
            grossBaseMinor: 10_000n,
            withheldBaseMinor: 1_500n,
            treatyDocumented: true,
          },
        ],
        instrumentMeta: {
          [instId]: { symbol: "VWCE", isin: "IE00BK5BQT80", kind: "etf" },
        },
      },
      {
        accountId: okiLossPortfolioId,
        name: "OKI Loss Account",
        ownerUserId: ownerId,
        assignedTaxpayerId: ownerId,
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "etf",
        book: okiLossBook,
        instrumentMeta: {
          [instId]: { symbol: "VWCE", isin: "IE00BK5BQT80", kind: "etf" },
        },
      },
    ];

    const summary = evaluatePlPit38({
      year: 2027,
      ownerId,
      baseCurrency: "PLN",
      accounts,
      documentedDividendIds: ["55555555-5555-4555-8555-555555555501"],
    });

    // Ordinary PIT-38 reflects ONLY the ordinary taxable portfolio (+50,000n -> 9,500n tax)
    expect(summary.complete).toBe(true);
    expect(summary.proceeds).toBe(150_000n);
    expect(summary.costs).toBe(100_000n);
    expect(summary.gain).toBe(50_000n);
    expect(summary.taxableBase).toBe(50_000n);
    expect(summary.estimate).toBe(9_500n);
    expect(summary.matches).toHaveLength(1);

    // Foreign dividend inside OKI NEVER enters PIT-38 Section G tax base or credit
    expect(summary.foreign.items).toHaveLength(0);
    expect(summary.foreign.grossPln).toBe(0n);
    expect(summary.foreign.withheldPln).toBe(0n);
    expect(summary.foreign.creditedTaxPln).toBe(0n);
    expect(summary.foreign.taxDuePln).toBe(0n);
    expect(summary.totalEstimate).toBe(9_500n);

    // Exclusions record both OKI accounts cleanly, including isolated foreign withholding 1500n
    const okiExclusions = summary.exclusions.filter((e) => e.reason === "OKI_REGIME");
    expect(okiExclusions).toHaveLength(2);
    const gainExcl = okiExclusions.find((e) => e.accountId === okiGainPortfolioId);
    const lossExcl = okiExclusions.find((e) => e.accountId === okiLossPortfolioId);
    expect(gainExcl?.isolatedGainPln).toBe(100_000n);
    expect(gainExcl?.isolatedForeignWithheldPln).toBe(1_500n);
    expect(lossExcl?.isolatedGainPln).toBe(-80_000n);
    expect(lossExcl?.isolatedForeignWithheldPln).toBe(0n);
  });

  it("enforces Art. 20 & 31 neutral public naming policy (zero 'OKI Tracker' across locales, UI, and docs)", async () => {
    assertM3v2Namespaces();

    const plLocaleRaw = await fs.readFile(
      path.resolve(import.meta.dirname, "../../apps/web/src/locales/pl/oki.json"),
      "utf8",
    );
    const enLocaleRaw = await fs.readFile(
      path.resolve(import.meta.dirname, "../../apps/web/src/locales/en/oki.json"),
      "utf8",
    );
    const plPortfolioRaw = await fs.readFile(
      path.resolve(import.meta.dirname, "../../apps/web/src/locales/pl/portfolio.json"),
      "utf8",
    );
    const enPortfolioRaw = await fs.readFile(
      path.resolve(import.meta.dirname, "../../apps/web/src/locales/en/portfolio.json"),
      "utf8",
    );
    const plPlanningRaw = await fs.readFile(
      path.resolve(import.meta.dirname, "../../apps/web/src/locales/pl/planning.json"),
      "utf8",
    );
    const enPlanningRaw = await fs.readFile(
      path.resolve(import.meta.dirname, "../../apps/web/src/locales/en/planning.json"),
      "utf8",
    );
    const okiTsx = await fs.readFile(
      path.resolve(import.meta.dirname, "../../apps/web/src/features/Oki.tsx"),
      "utf8",
    );
    const taxReportTsx = await fs.readFile(
      path.resolve(import.meta.dirname, "../../apps/web/src/features/TaxReport.tsx"),
      "utf8",
    );
    const docsOki = await fs.readFile(
      path.resolve(import.meta.dirname, "../../docs/oki.md"),
      "utf8",
    );

    const plLocale = JSON.parse(plLocaleRaw) as {
      oki: { publicBrand?: string; title?: string; wrapperLabel?: string };
    };
    const enLocale = JSON.parse(enLocaleRaw) as {
      oki: { publicBrand?: string; title?: string; wrapperLabel?: string };
    };
    const plPortfolio = JSON.parse(plPortfolioRaw) as {
      portfolio: { taxWrappers: { oki?: string } };
    };
    const enPortfolio = JSON.parse(enPortfolioRaw) as {
      portfolio: { taxWrappers: { oki?: string } };
    };
    const plPlanning = JSON.parse(plPlanningRaw) as {
      forecast: { occurrences: { okiTaxLabel: string } };
    };
    const enPlanning = JSON.parse(enPlanningRaw) as {
      forecast: { occurrences: { okiTaxLabel: string } };
    };

    expect(PL_ASSET_VALUE_TAX_PUBLIC_LABELS.pl).toBe("Podatek od wartości aktywów");
    expect(PL_ASSET_VALUE_TAX_PUBLIC_LABELS.en).toBe("Asset value tax");

    const publicBrand = [
      PL_ASSET_VALUE_TAX_PUBLIC_LABELS.pl,
      PL_ASSET_VALUE_TAX_PUBLIC_LABELS.en,
      plLocale.oki.publicBrand ?? "",
      enLocale.oki.publicBrand ?? "",
      plLocale.oki.title ?? "",
      enLocale.oki.title ?? "",
      plLocale.oki.wrapperLabel ?? "",
      enLocale.oki.wrapperLabel ?? "",
      plPortfolio.portfolio.taxWrappers.oki ?? "",
      enPortfolio.portfolio.taxWrappers.oki ?? "",
    ].join(" | ");

    expect(publicBrand).not.toContain("OKI Tracker");
    expect(publicBrand).not.toMatch(/\bOKI\b(?!-IN)/);
    expect(plLocale.oki.publicBrand).toBe("Podatek od wartości aktywów");
    expect(enLocale.oki.publicBrand).toBe("Asset value tax");
    expect(plPortfolio.portfolio.taxWrappers.oki).toBe(
      "Rachunek z podatkiem od wartości aktywów",
    );
    expect(enPortfolio.portfolio.taxWrappers.oki).toBe(
      "Asset value tax account",
    );
    expect(plLocaleRaw).not.toContain("OKI Tracker");
    expect(enLocaleRaw).not.toContain("OKI Tracker");
    expect(plLocaleRaw).not.toMatch(/\bOKI\b(?!-IN)/);
    expect(enLocaleRaw).not.toMatch(/\bOKI\b(?!-IN)/);
    expect(okiTsx).not.toContain("OKI Tracker");
    expect(taxReportTsx).not.toContain("OKI Tracker");
    expect(docsOki).not.toContain("OKI Tracker");
    expect(docsOki).toContain("Podatek od wartości aktywów");

    // Verify localized Forecast occurrence label resolution for source === "oki" in EN and PL
    const plFormatted = resolveForecastOccurrenceLabel(
      {
        source: "oki",
        okiTaxYear: 2027,
        label: "Asset value tax (2027)",
        due: "2028-05-31",
      },
      (year) =>
        plPlanning.forecast.occurrences.okiTaxLabel.replace(
          "{{year}}",
          String(year),
        ),
    );
    const enFormatted = resolveForecastOccurrenceLabel(
      {
        source: "oki",
        okiTaxYear: 2027,
        label: "Asset value tax (2027)",
        due: "2028-05-31",
      },
      (year) =>
        enPlanning.forecast.occurrences.okiTaxLabel.replace(
          "{{year}}",
          String(year),
        ),
    );
    expect(plFormatted).toBe("Podatek od wartości aktywów (2027)");
    expect(enFormatted).toBe("Asset value tax (2027)");
  });
});

describe("M3v2-16 · OKI-IN statement reconciliation, May 31 payment forecast, RLS isolation, simulation & restore (PostgreSQL + HTTP)", () => {
  let db: TestDatabase;
  let dbUrl: string;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let workerPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;
  const origin = "http://localhost:3000";
  const keyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
    authKey: crypto.randomBytes(32),
  });

  let ownerUserId: Id;
  let memberUserId: Id;
  let viewerUserId: Id;
  let workspaceId: Id;
  let ownerPrivateScope: Scope;
  let sharedScope: Scope;
  let ownerCookies: string;
  let memberCookies: string;
  let viewerCookies: string;

  async function signupAndSignIn(email: string, name: string): Promise<{
    userId: Id;
    cookies: string;
    csrfToken: string;
  }> {
    const signup = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { email, password: "CorrectHorseBatteryStaple123!", name },
    });
    expect(signup.statusCode).toBe(200);
    const jar = extractSetCookies(signup.headers["set-cookie"]);
    const body = signup.json() as { user: { id: Id } };
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [body.user.id],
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
    return {
      userId: body.user.id,
      cookies: toCookieHeader(jar),
      csrfToken: (csrfRes.json() as { csrfToken: string }).csrfToken,
    };
  }

  async function getCsrf(cookies: string): Promise<{ csrfToken: string; cookies: string }> {
    const res = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: cookies },
    });
    expect(res.statusCode).toBe(200);
    const jar = new Map<string, string>();
    for (const part of cookies.split(";")) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf("=");
      if (eq > 0) jar.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
    for (const [k, v] of extractSetCookies(res.headers["set-cookie"])) {
      jar.set(k, v);
    }
    return {
      csrfToken: (res.json() as { csrfToken: string }).csrfToken,
      cookies: toCookieHeader(jar),
    };
  }

  async function createPublishedValuationRun(
    scope: Scope,
    fromDay: Day,
    toDay: Day,
    generation: number,
  ): Promise<Id> {
    const liveSnapshot = await withScope(
      {
        workspace_id: scope.workspace_id,
        user_id: scope.owner_user_id,
        role: "owner",
      },
      (tx) => loadScopeLedgerSnapshot(tx, scope, "PLN", fromDay, toDay),
      { pool: appPool },
    );
    await adminPool.query(
      `UPDATE public.valuation_runs
       SET is_active = false
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND base_currency = 'PLN'
         AND is_active = true`,
      [scope.workspace_id, scope.scope_id],
    );
    const res = await adminPool.query<{ id: Id }>(
      `INSERT INTO public.valuation_runs (
         workspace_id, scope_id, owner_user_id, visibility,
         generation, state, base_currency, from_day, to_day,
         earliest_dirty_day, source_revision, membership_epoch,
         missing_count, missing_summary, is_active, published_at
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::bigint, 'published', 'PLN', $6::date, $7::date,
         NULL, $8::text, 1,
         0, '[]'::jsonb, true, now()
       )
       RETURNING id`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        generation,
        fromDay,
        toDay,
        liveSnapshot.sourceRevision,
      ],
    );
    return res.rows[0]!.id;
  }

  beforeAll(async () => {
    registerPlCountryPack();
    db = await createTestDatabase();
    dbUrl = await db.createFreshDatabase();
    await migrate({ connectionString: dbUrl });

    adminPool = db.createPool(dbUrl);
    appPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl));
    workerPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_worker"], dbUrl));
    bootstrapPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl));
    authPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl));
    auditPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl));

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      scopePool: appPool,
      workerPool,
      verifyMigrations: true,
      rateLimit: false,
      keyring,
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

    const ownerSignup = await signupAndSignIn("owner-oki16@example.test", "Owner A");
    const memberSignup = await signupAndSignIn("member-oki16@example.test", "Member B");
    const viewerSignup = await signupAndSignIn("viewer-oki16@example.test", "Viewer C");

    ownerUserId = ownerSignup.userId;
    memberUserId = memberSignup.userId;
    viewerUserId = viewerSignup.userId;
    ownerCookies = ownerSignup.cookies;
    memberCookies = memberSignup.cookies;
    viewerCookies = viewerSignup.cookies;

    // Create a Polish household workspace with Owner A, Member B, Viewer C
    const hh = await createHouseholdWorkspace(
      ownerUserId,
      {
        name: "Rodzina OKI 16",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = hh.workspace.id;

    // Enable required modules: investments_net_worth, country_packs, subscriptions_cards, data_health, household
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["investments_net_worth","country_packs","subscriptions_cards","data_health","household"]'::jsonb,
           country = 'PL',
           base_currency = 'PLN'
       WHERE id = $1::uuid`,
      [workspaceId],
    );

    const ownerCtx: Ctx = { workspace_id: workspaceId, user_id: ownerUserId, role: "owner" };
    const invMemberToken = await invite(ownerCtx, "member-oki16@example.test", "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberUserId, invMemberToken, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const invViewerToken = await invite(ownerCtx, "viewer-oki16@example.test", "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerUserId, invViewerToken, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const scopesRes = await adminPool.query<{
      id: Id;
      workspace_id: Id;
      owner_user_id: Id;
      visibility: "private" | "shared";
    }>(
      `SELECT id, workspace_id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    const toScope = (r: {
      id: Id;
      workspace_id: Id;
      owner_user_id: Id;
      visibility: "private" | "shared";
    }): Scope => ({
      workspace_id: r.workspace_id,
      scope_id: r.id,
      owner_user_id: r.owner_user_id,
      visibility: r.visibility,
    });

    ownerPrivateScope = toScope(
      scopesRes.rows.find((r) => r.visibility === "private" && r.owner_user_id === ownerUserId)!,
    );
    sharedScope = toScope(scopesRes.rows.find((r) => r.visibility === "shared")!);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("reconciles OKI-IN v1 (1700n) -> v2 (1800n) with diff 100n without summing projection, schedules ONE -1800n payment on 2028-05-31 after explicit consent, surfaces foreignWithheld=1500n, isolates PIT-38 and private statements (404), and round-trips export/restore", async () => {
    const ownerCtx: Ctx = { workspace_id: workspaceId, user_id: ownerUserId, role: "owner" };
    const memberCtx: Ctx = { workspace_id: workspaceId, user_id: memberUserId, role: "member" };

    // 1. Create Owner A's private OKI portfolio at XTB (opened 2027-01-01, full year 2027)
    const { csrfToken: csrfOwner, cookies: ownerC } = await getCsrf(ownerCookies);
    const createOkiRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: ownerC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfOwner,
        "idempotency-key": "m3v2-16-create-oki-xtb",
      },
      payload: {
        name: "XTB OKI Primary",
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "etf",
        currency: "PLN",
        brokerName: "XTB",
        oki: {
          taxpayerId: ownerUserId,
          taxpayerConfirmed: true,
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: "2027-01-01",
        },
      },
    });
    expect(createOkiRes.statusCode).toBe(201);
    const okiPortfolioId = (createOkiRes.json() as { portfolio: { id: Id } }).portfolio.id;

    // 2. Create Owner A's ordinary taxable portfolio (+50,000 gr gain)
    const createTaxableRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: ownerC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfOwner,
        "idempotency-key": "m3v2-16-create-taxable",
      },
      payload: {
        name: "Ordinary Brokerage",
        visibility: "private",
        taxWrapper: "taxable",
        assetClass: "etf",
        currency: "PLN",
        brokerName: "BOSSA",
      },
    });
    expect(createTaxableRes.statusCode).toBe(201);
    const taxablePortfolioId = (createTaxableRes.json() as { portfolio: { id: Id } }).portfolio.id;

    // 3. Seed instrument + trades + US dividend (withheldPln = 1500n) on OKI portfolio
    const instRes = await adminPool.query<{ id: Id }>(
      `INSERT INTO public.instruments (symbol, name, kind, currency, isin)
       VALUES ('VWCE16', 'Vanguard FTSE All-World', 'etf', 'PLN', 'IE00BK5BQT16')
       RETURNING id`,
    );
    const instrumentId = instRes.rows[0]!.id;

    // OKI trades: buy 200_000, sell 300_000 (+100_000 gain) + buy 180_000, sell 100_000 (-80_000 loss)
    await adminPool.query(
      `INSERT INTO public.trades (
         workspace_id, scope_id, owner_user_id, visibility,
         portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
         qty_atoms, qty_scale, gross_minor, gross_currency, fee_minor, fee_currency, status
       )
       VALUES
         ($1,$2,$3,'private',$4,$5,'buy','2027-01-10T10:00:00Z',0,'2027-01-10',100000000,8,200000,'PLN',0,'PLN','active'),
         ($1,$2,$3,'private',$4,$5,'sell','2027-06-10T10:00:00Z',1,'2027-06-10',100000000,8,300000,'PLN',0,'PLN','active'),
         ($1,$2,$3,'private',$6,$5,'buy','2027-02-01T10:00:00Z',0,'2027-02-01',100000000,8,100000,'PLN',0,'PLN','active'),
         ($1,$2,$3,'private',$6,$5,'sell','2027-07-01T10:00:00Z',1,'2027-07-01',100000000,8,150000,'PLN',0,'PLN','active')`,
      [
        ownerPrivateScope.workspace_id,
        ownerPrivateScope.scope_id,
        ownerPrivateScope.owner_user_id,
        okiPortfolioId,
        instrumentId,
        taxablePortfolioId,
      ],
    );

    // US foreign dividend inside OKI: gross 10,000 gr, foreign tax withheld 1,500 gr!
    await adminPool.query(
      `INSERT INTO public.dividends (
         workspace_id, scope_id, owner_user_id, visibility,
         portfolio_id, instrument_id, country, ex_day, pay_day,
         withholding_tax_day, fee_tax_day,
         gross_minor, gross_currency, withheld_minor, withheld_currency,
         fee_minor, fee_currency, net_minor, net_currency,
         gross_pln, withheld_pln, fee_pln, net_pln, calc_version, fx_pending
       )
       VALUES (
         $1,$2,$3,'private',$4,$5,'US','2027-09-01','2027-09-15',
         '2027-09-15','2027-09-15',
         10000,'PLN',1500,'PLN',0,'PLN',8500,'PLN',
         10000,1500,0,8500,'v1',false
       )`,
      [
        ownerPrivateScope.workspace_id,
        ownerPrivateScope.scope_id,
        ownerPrivateScope.owner_user_id,
        okiPortfolioId,
        instrumentId,
      ],
    );

    // 4. Stage full-year 2027 daily OKI valuations for XTB OKI:
    //    25,000 PLN savings + 77,000 PLN investment every day -> base 2,000 PLN -> tax 17 PLN = 1700n!
    const runId = await createPublishedValuationRun(
      ownerPrivateScope,
      "2027-01-01",
      "2027-12-31",
      1,
    );
    const days2027 = enumerateCalendarDays("2027-01-01", "2027-12-31");
    const okiDayRows: OkiDay[] = [];
    for (const day of days2027) {
      okiDayRows.push(
        {
          portfolioId: okiPortfolioId,
          day,
          group: "savings",
          minor: 2_500_000n,
          sourceDay: day,
          missing: [],
        },
        {
          portfolioId: okiPortfolioId,
          day,
          group: "investment",
          minor: 7_700_000n,
          sourceDay: day,
          missing: [],
        },
      );
    }
    await withScope(
      ownerCtx,
      async (tx) => {
        await stageOkiDays(tx, runId, okiDayRows);
      },
      { pool: appPool },
    );

    // 5. Verify getOkiSummary(tx, ctx, 2027) BEFORE statements:
    //    Exact CalculationReport<OkiSummary> contract + foreignWithheld === 1500n!
    const preReport: CalculationReport<OkiSummary> = await withScope(
      ownerCtx,
      (tx) => getOkiSummary(tx, ownerCtx, 2027),
      { pool: appPool },
    );
    expect(preReport.complete).toBe(true);
    expect(preReport.currency).toBe("PLN");
    expect(preReport.value).not.toBeNull();
    const foreignWithheld = preReport.value!.foreignWithheld;
    expect(foreignWithheld).toBe(1500n);
    expect(preReport.value!.annual).toEqual({
      usedSavings: 2_500_000n,
      usedInvestment: 7_500_000n,
      base: 200_000n,
      tax: 1700n,
    });
    expect(preReport.value!.differences).toEqual([]);
    expect(preReport.value!.warning).toBe(false);

    // Verify PIT-38 HTTP endpoint is completely untouched by OKI gain (+100,000n) and OKI foreign dividend (1500n)!
    const pit38Res = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38?year=2027&view=all",
      headers: { cookie: ownerC, "x-workspace-id": workspaceId },
    });
    expect(pit38Res.statusCode).toBe(200);
    const pit38Body = pit38Res.json() as {
      report: {
        gainMinor: string;
        estimateMinor: string;
        totalEstimateMinor: string;
        foreign: { withheldPlnMinor: string; creditedTaxPlnMinor: string; items: unknown[] };
        exclusions: Array<{ reason: string; isolatedForeignWithheldPlnMinor: string | null }>;
      };
    };
    expect(pit38Body.report.gainMinor).toBe("50000");
    expect(pit38Body.report.estimateMinor).toBe("9500");
    expect(pit38Body.report.totalEstimateMinor).toBe("9500");
    expect(pit38Body.report.foreign.withheldPlnMinor).toBe("0");
    expect(pit38Body.report.foreign.creditedTaxPlnMinor).toBe("0");
    expect(pit38Body.report.foreign.items).toHaveLength(0);
    expect(
      pit38Body.report.exclusions.find((e) => e.reason === "OKI_REGIME")
        ?.isolatedForeignWithheldPlnMinor,
    ).toBe("1500");

    // 6. Verify calling /oki/2027/forecast WITHOUT explicit consent is rejected (422) and schedules NOTHING
    const unconfirmedForecastRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: ownerC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfOwner,
        "idempotency-key": "m3v2-16-forecast-no-consent",
      },
      payload: { confirm: false },
    });
    expect(unconfirmedForecastRes.statusCode).toBe(422);

    const occBefore = await adminPool.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM public.flow_occurrences WHERE workspace_id = $1::uuid AND oki_tax_year = 2027`,
      [workspaceId],
    );
    expect(occBefore.rows[0]!.c).toBe(0);

    // 7. Record OKI-IN statement v1 (yielding tax 1700n) matching XTB OKI account:
    //    MUST replace projection (NEVER sum statement + projection!)
    const stmtV1Res = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: ownerC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfOwner,
        "idempotency-key": "m3v2-16-stmt-v1",
      },
      payload: {
        institutionRef: "XTB",
        accountRef: okiPortfolioId,
        statementKind: "oki_in",
        meanSMinor: "2500000",
        meanIMinor: "7700000",
        meanNMinor: "0",
        source: "OKI-IN 2027 v1 (XTB)",
        confirmed: true,
        asOf: "2028-02-01",
      },
    });
    expect(stmtV1Res.statusCode).toBe(201);
    const stmtV1Body = stmtV1Res.json() as {
      statement: { id: Id; version: number };
      taxDifferenceMinor: string | null;
      summary: {
        status: string;
        isFinal: boolean;
        report: { value: { annual: { taxMinor: string }; differencesMinor: string[] } };
      };
    };
    expect(stmtV1Body.statement.version).toBe(1);
    expect(stmtV1Body.summary.report.value.annual.taxMinor).toBe("1700");
    expect(stmtV1Body.summary.report.value.differencesMinor).toEqual([]);
    expect(stmtV1Body.summary.isFinal).toBe(true);

    // 8. Accept May 31 payment forecast after v1 -> creates ONE occurrence -1700n on 2028-05-31
    const forecastV1Res = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: ownerC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfOwner,
        "idempotency-key": "m3v2-16-forecast-v1",
      },
      payload: { confirm: true },
    });
    expect(forecastV1Res.statusCode).toBe(201);
    const forecastV1Body = forecastV1Res.json() as {
      action: string;
      occurrence: {
        id: Id;
        amountMinor: string;
        dueOn: Day;
        okiTaxYear: number | null;
        okiStatementId: Id | null;
      };
    };
    expect(forecastV1Body.action).toBe("created");
    expect(forecastV1Body.occurrence.amountMinor).toBe("-1700");
    expect(forecastV1Body.occurrence.dueOn).toBe("2028-05-31");
    expect(forecastV1Body.occurrence.okiTaxYear).toBe(2027);
    expect(forecastV1Body.occurrence.okiStatementId).toBe(stmtV1Body.statement.id);

    // 9. Record OKI-IN v2 correction (supersedes v1, yielding tax 1800n: base 210,000n * 0.85% = 17.85 -> 18 PLN = 1800n)
    const stmtV2Res = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: ownerC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfOwner,
        "idempotency-key": "m3v2-16-stmt-v2",
      },
      payload: {
        institutionRef: "XTB",
        accountRef: okiPortfolioId,
        statementKind: "oki_in",
        supersedesId: stmtV1Body.statement.id,
        meanSMinor: "2500000",
        meanIMinor: "7710000",
        meanNMinor: "0",
        source: "OKI-IN 2027 korekta v2 (XTB)",
        confirmed: true,
      },
    });
    expect(stmtV2Res.statusCode).toBe(201);
    const stmtV2Body = stmtV2Res.json() as {
      statement: { id: Id; version: number; supersedesId: Id | null };
      taxDifferenceMinor: string | null;
      summary: {
        report: { value: { annual: { taxMinor: string }; differencesMinor: string[] } };
      };
    };
    expect(stmtV2Body.statement.version).toBe(2);
    expect(stmtV2Body.statement.supersedesId).toBe(stmtV1Body.statement.id);
    expect(stmtV2Body.taxDifferenceMinor).toBe("100");
    expect(stmtV2Body.summary.report.value.annual.taxMinor).toBe("1800");
    expect(stmtV2Body.summary.report.value.differencesMinor).toEqual(["100"]);

    // Verify getOkiSummary returns exact bigint differences [100n] and tax 1800n (v2 replaces v1 AND projection)
    const afterV2Report = await withScope(
      ownerCtx,
      (tx) => getOkiSummary(tx, ownerCtx, 2027),
      { pool: appPool },
    );
    expect(afterV2Report.value!.annual.tax).toBe(1800n);
    expect(afterV2Report.value!.differences).toEqual([100n]);
    expect(afterV2Report.value!.foreignWithheld).toBe(1500n);

    // 10. Update May 31 payment forecast after v2 -> MUST update the EXACT SAME single row to -1800n!
    const forecastV2Res = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: ownerC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfOwner,
        "idempotency-key": "m3v2-16-forecast-v2",
      },
      payload: { accept: true },
    });
    expect(forecastV2Res.statusCode).toBe(200);
    const forecastV2Body = forecastV2Res.json() as {
      action: string;
      occurrence: {
        id: Id;
        amountMinor: string;
        dueOn: Day;
        okiTaxYear: number | null;
        okiStatementId: Id | null;
      };
    };
    expect(forecastV2Body.action).toBe("updated");
    expect(forecastV2Body.occurrence.id).toBe(forecastV1Body.occurrence.id);
    expect(forecastV2Body.occurrence.amountMinor).toBe("-1800");
    expect(forecastV2Body.occurrence.dueOn).toBe("2028-05-31");
    expect(forecastV2Body.occurrence.okiStatementId).toBe(stmtV2Body.statement.id);

    // Strictly ONE occurrence row in DB and in loadDue/Forecast!
    const occAfterV2 = await adminPool.query<{ id: Id; amount_minor: string; due_on: string }>(
      `SELECT id, amount_minor::text AS amount_minor, due_on::text AS due_on
       FROM public.flow_occurrences
       WHERE workspace_id = $1::uuid AND oki_tax_year = 2027`,
      [workspaceId],
    );
    expect(occAfterV2.rows).toEqual([
      {
        id: forecastV1Body.occurrence.id,
        amount_minor: "-1800",
        due_on: "2028-05-31",
      },
    ]);

    const dueItems = await withScope(
      ownerCtx,
      (tx) =>
        loadDue(tx, ownerPrivateScope, { from: "2028-05-01", to: "2028-06-01" }),
      { pool: appPool },
    );
    const okiDue = dueItems.filter((d) => d.source === "oki");
    expect(okiDue).toHaveLength(1);
    expect(okiDue[0]!.due).toBe("2028-05-31");
    expect(okiDue[0]!.amount).toEqual({ minor: -1800n, currency: "PLN" });

    // Data Health surfaces the OKI-IN reconciliation discrepancy for Owner A
    const healthRes = await app.inject({
      method: "GET",
      url: "/api/v1/data-health?view=mine&from=2027-01-01&to=2028-01-01",
      headers: { cookie: ownerC, "x-workspace-id": workspaceId },
    });
    expect(healthRes.statusCode).toBe(200);
    const healthBody = healthRes.json() as {
      value: Array<{ code: string; params: Record<string, unknown> }>;
    };
    expect(
      healthBody.value.some(
        (issue) =>
          issue.code === "BALANCE_UNRECONCILED" &&
          issue.params.reconciliationKind === "oki_statement" &&
          issue.params.deltaMinor === "100",
      ),
    ).toBe(true);

    // 11. Private isolation: Member B -> 404 on Owner A's statement, 0 rows under PG FORCE RLS; Viewer C -> 403 on write
    const { csrfToken: csrfMember, cookies: memberC } = await getCsrf(memberCookies);
    const memberGetStmt = await app.inject({
      method: "GET",
      url: `/api/v1/oki/2027/statements/${stmtV2Body.statement.id}`,
      headers: { cookie: memberC, "x-workspace-id": workspaceId },
    });
    expect(memberGetStmt.statusCode).toBe(404);

    const memberSupersedeForeign = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: memberC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfMember,
        "idempotency-key": "m3v2-16-member-foreign-supersede",
      },
      payload: {
        institutionRef: "XTB",
        accountRef: okiPortfolioId,
        statementKind: "oki_in",
        supersedesId: stmtV2Body.statement.id,
        meanSMinor: "2500000",
        meanIMinor: "7720000",
        meanNMinor: "0",
        source: "Forged supersede",
        confirmed: true,
      },
    });
    expect(memberSupersedeForeign.statusCode).toBe(404);

    const memberForecastForeign = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: memberC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfMember,
        "idempotency-key": "m3v2-16-member-foreign-forecast",
      },
      payload: { confirm: true, statementId: stmtV2Body.statement.id },
    });
    expect(memberForecastForeign.statusCode).toBe(404);

    const memberSummaryRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2027",
      headers: { cookie: memberC, "x-workspace-id": workspaceId },
    });
    expect(memberSummaryRes.statusCode).toBe(200);
    const memberSummary = memberSummaryRes.json() as {
      statements: unknown[];
      report: { value: { annual: { taxMinor: string } } };
    };
    expect(memberSummary.statements).toHaveLength(0);
    expect(memberSummary.report.value.annual.taxMinor).toBe("0");

    // PG FORCE RLS check: Member B sees 0 rows in oki_statements
    const memberRlsCount = await withScope(
      memberCtx,
      async (tx) => {
        const res = await tx.client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM public.oki_statements`,
        );
        return res.rows[0]!.c;
      },
      { pool: appPool },
    );
    expect(memberRlsCount).toBe(0);

    // Viewer C cannot create statements or schedule forecast (403)
    const { csrfToken: csrfViewer, cookies: viewerC } = await getCsrf(viewerCookies);
    const viewerStmtRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: viewerC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfViewer,
        "idempotency-key": "m3v2-16-viewer-stmt",
      },
      payload: {
        institutionRef: "XTB",
        accountRef: "V-1",
        statementKind: "external_manual",
        meanSMinor: "100000",
        meanIMinor: "0",
        meanNMinor: "0",
        source: "Viewer attempt",
      },
    });
    expect(viewerStmtRes.statusCode).toBe(403);

    // 12. Export & Restore round-trip of oki_statements (v1 -> v2 chain!) + OKI flow_occurrence
    const exportedZip = await collectAsyncIterable(
      exportAll(ownerCtx, {
        view: "all",
        pool: appPool,
        bootstrapDb: bootstrapPool,
      }),
    );
    const memberExportZip = await collectAsyncIterable(
      exportAll(memberCtx, {
        view: "all",
        pool: appPool,
        bootstrapDb: bootstrapPool,
      }),
    );

    const restoreTargetWs = await createHouseholdWorkspace(
      ownerUserId,
      {
        name: "Restored OKI 16",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const restoreCtx: Ctx = {
      workspace_id: restoreTargetWs.workspace.id,
      user_id: ownerUserId,
      role: "owner",
    };

    const plan = await planRestore(restoreCtx, exportedZip, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
    });
    expect(plan.counts.oki_statements).toBe(2);
    expect(plan.counts.flow_occurrences).toBe(1);

    await withScope(
      restoreCtx,
      (tx) =>
        restoreArchive(tx, restoreCtx, exportedZip, plan.digest, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
        }),
      { pool: appPool },
    );

    const restoredStatements = await adminPool.query<{
      id: Id;
      version: number;
      supersedes_id: Id | null;
      mean_i: string;
    }>(
      `SELECT id, version, supersedes_id, mean_i::text AS mean_i
       FROM public.oki_statements
       WHERE workspace_id = $1::uuid
       ORDER BY version ASC`,
      [restoreTargetWs.workspace.id],
    );
    expect(restoredStatements.rows).toHaveLength(2);
    expect(restoredStatements.rows[0]!.version).toBe(1);
    expect(restoredStatements.rows[0]!.supersedes_id).toBeNull();
    expect(restoredStatements.rows[1]!.version).toBe(2);
    expect(restoredStatements.rows[1]!.supersedes_id).toBe(
      restoredStatements.rows[0]!.id,
    );
    expect(restoredStatements.rows[1]!.mean_i).toBe("7710000");

    const restoredOcc = await adminPool.query<{
      amount_minor: string;
      due_on: string;
      oki_tax_year: number | null;
      oki_statement_id: Id | null;
    }>(
      `SELECT amount_minor::text AS amount_minor, due_on::text AS due_on,
              oki_tax_year, oki_statement_id
       FROM public.flow_occurrences
       WHERE workspace_id = $1::uuid AND oki_tax_year = 2027`,
      [restoreTargetWs.workspace.id],
    );
    expect(restoredOcc.rows).toEqual([
      {
        amount_minor: "-1800",
        due_on: "2028-05-31",
        oki_tax_year: 2027,
        oki_statement_id: restoredStatements.rows[1]!.id,
      },
    ]);

    // Member B's export MUST contain ZERO of Owner A's private oki_statements!
    const memberRestoreWs = await createHouseholdWorkspace(
      memberUserId,
      {
        name: "Member Restore Check",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const memberPlan = await planRestore(
      { workspace_id: memberRestoreWs.workspace.id, user_id: memberUserId, role: "owner" },
      memberExportZip,
      { pool: appPool, bootstrapDb: bootstrapPool },
    );
    expect(memberPlan.counts.oki_statements ?? 0).toBe(0);
    expect(memberPlan.counts.flow_occurrences ?? 0).toBe(0);
  }, 60_000);

  it("supports shared OKI reconciliation by private (institution_ref, account_ref) without cross-scope FK, pools external manual OKI, enforces partial-year non-final warning, ongoing-year carry-forward forecast, and pre-2027 simulation mode", async () => {
    const memberCtx: Ctx = { workspace_id: workspaceId, user_id: memberUserId, role: "member" };
    const { csrfToken: csrfMember, cookies: memberC } = await getCsrf(memberCookies);

    // 1. Create a SHARED OKI account bound to Member B (opened mid-year 2027-07-01 -> partial year!)
    const sharedOkiRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: memberC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfMember,
        "idempotency-key": "m3v2-16-create-shared-oki-bossa",
      },
      payload: {
        name: "BOSSA Shared OKI",
        visibility: "shared",
        taxWrapper: "oki",
        assetClass: "etf",
        currency: "PLN",
        brokerName: "BOSSA",
        oki: {
          taxpayerId: memberUserId,
          taxpayerConfirmed: true,
          institutionName: "BOSSA",
          accountForm: "brokerage",
          openedOn: "2027-07-01",
        },
      },
    });
    expect(sharedOkiRes.statusCode).toBe(201);
    const sharedPortfolioId = (sharedOkiRes.json() as { portfolio: { id: Id } }).portfolio.id;

    // Stage daily valuations for 2027-07-01..2027-12-31 (184 days) at 30,000 PLN savings (3,000,000n)
    const sharedRunId = await createPublishedValuationRun(
      sharedScope,
      "2027-07-01",
      "2027-12-31",
      1,
    );
    const secondHalfDays = enumerateCalendarDays("2027-07-01", "2027-12-31");
    await withScope(
      memberCtx,
      async (tx) => {
        await stageOkiDays(
          tx,
          sharedRunId,
          secondHalfDays.map((day) => ({
            portfolioId: sharedPortfolioId,
            day,
            group: "savings" as const,
            minor: 3_000_000n,
            sourceDay: day,
            missing: [],
          })),
        );
      },
      { pool: appPool },
    );

    // 2. Partial-year holding MUST have warning: true and NEVER receive final status!
    const partialRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2027?asOf=2027-12-31",
      headers: { cookie: memberC, "x-workspace-id": workspaceId },
    });
    expect(partialRes.statusCode).toBe(200);
    const partialBody = partialRes.json() as {
      status: string;
      isFinal: boolean;
      isSimulation: boolean;
      report: {
        complete: boolean;
        value: {
          warning: boolean;
          annual: { usedSavingsMinor: string; baseMinor: string; taxMinor: string };
          held: { usedSavingsMinor: string; baseMinor: string; taxMinor: string };
          forecast: unknown;
        };
      };
    };
    expect(partialBody.report.complete).toBe(true);
    expect(partialBody.report.value.warning).toBe(true);
    expect(partialBody.isFinal).toBe(false);
    expect(partialBody.status).not.toBe("final");
    // Held-period mean is 30,000 PLN (base 5,000 PLN -> tax 43 PLN = 4300n),
    // while annual (365-day) mean is 30,000 * 184 / 365 = 15,123.29 PLN (base 0 -> tax 0n)!
    expect(partialBody.report.value.annual.taxMinor).toBe("0");
    expect(partialBody.report.value.held.taxMinor).toBe("4300");

    // 3. Ongoing-year forecast with asOf=2027-09-30 carries last valuation forward ONLY for future days!
    const ongoingRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2027?asOf=2027-09-30",
      headers: { cookie: memberC, "x-workspace-id": workspaceId },
    });
    expect(ongoingRes.statusCode).toBe(200);
    const ongoingBody = ongoingRes.json() as {
      report: {
        value: {
          forecast: { usedSavingsMinor: string; baseMinor: string; taxMinor: string } | null;
        };
        assumptions: string[];
      };
    };
    expect(ongoingBody.report.value.forecast).not.toBeNull();
    expect(
      ongoingBody.report.assumptions.some((a) => /future/i.test(a)),
    ).toBe(true);

    // 4. Reconcile the SHARED OKI account privately via (institutionRef="BOSSA", accountRef=sharedPortfolioId)
    //    WITHOUT any cross-scope FK, AND add an external manual OKI account outside workspace -> pooled!
    const sharedReconRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: memberC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfMember,
        "idempotency-key": "m3v2-16-shared-recon",
      },
      payload: {
        institutionRef: "BOSSA",
        accountRef: sharedPortfolioId,
        statementKind: "account_reconciliation",
        meanSMinor: "1300000",
        meanIMinor: "0",
        meanNMinor: "0",
        source: "BOSSA OKI-IN 2027",
        confirmed: true,
      },
    });
    expect(sharedReconRes.statusCode).toBe(201);
    const sharedReconBody = sharedReconRes.json() as {
      statement: { matchedOkiAccountId: Id | null };
      summary: { isFinal: boolean; status: string; report: { value: { warning: boolean } } };
    };
    // Matched the shared OKI account by private identifier (no cross-scope FK!), and partial-year STILL never final!
    expect(sharedReconBody.statement.matchedOkiAccountId).not.toBeNull();
    expect(sharedReconBody.summary.report.value.warning).toBe(true);
    expect(sharedReconBody.summary.isFinal).toBe(false);
    expect(sharedReconBody.summary.status).not.toBe("final");

    // Add external manual OKI outside workspace: 13,000 PLN savings -> pooled with BOSSA's 13,000 PLN = 26,000 PLN -> base 1,000 PLN -> tax 900n!
    const extManualRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: memberC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfMember,
        "idempotency-key": "m3v2-16-ext-manual",
      },
      payload: {
        institutionRef: "PKO BP Obligacje",
        accountRef: "EXT-PKO-2027",
        statementKind: "external_manual",
        meanSMinor: "1300000",
        meanIMinor: "0",
        meanNMinor: "0",
        source: "OKI-IN PKO BP (poza workspace)",
        confirmed: true,
      },
    });
    expect(extManualRes.statusCode).toBe(201);
    const extManualBody = extManualRes.json() as {
      statement: { matchedOkiAccountId: Id | null };
      summary: {
        report: {
          value: {
            annual: { usedSavingsMinor: string; baseMinor: string; taxMinor: string };
          };
        };
      };
    };
    expect(extManualBody.statement.matchedOkiAccountId).toBeNull();
    expect(extManualBody.summary.report.value.annual).toEqual({
      usedSavingsMinor: "2500000",
      usedInvestmentMinor: "0",
      baseMinor: "100000",
      taxMinor: "900",
    });

    // 5. Pre-2027 period runs strictly in simulation mode (using 2027 rules, never final, cannot schedule forecast payment)
    const simRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2026",
      headers: { cookie: memberC, "x-workspace-id": workspaceId },
    });
    expect(simRes.statusCode).toBe(200);
    const simBody = simRes.json() as {
      status: string;
      isSimulation: boolean;
      isFinal: boolean;
      rules: { rateBps: string; simulatedWith2027Rules: boolean } | null;
      report: { assumptions: string[] };
    };
    expect(simBody.isSimulation).toBe(true);
    expect(simBody.isFinal).toBe(false);
    expect(simBody.status).toBe("simulation");
    expect(simBody.rules?.rateBps).toBe("85");
    expect(simBody.rules?.simulatedWith2027Rules).toBe(true);
    expect(
      simBody.report.assumptions.some((a) => /simulation/i.test(a)),
    ).toBe(true);

    const simForecastRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2026/forecast",
      headers: {
        origin,
        cookie: memberC,
        "x-workspace-id": workspaceId,
        "x-csrf-token": csrfMember,
        "idempotency-key": "m3v2-16-sim-forecast-blocked",
      },
      payload: { confirm: true },
    });
    expect(simForecastRes.statusCode).toBe(422);
    expect((simForecastRes.json() as { code?: string }).code).toBe(
      "OKI_SIMULATION_FORECAST_FORBIDDEN",
    );
  }, 60_000);

  it("enforces contract/UI type parity, rejects historical-gap ongoing forecast, gates incomplete forecast & cancels obsolete May 31 payment when tax drops to 0n, chains statements case-insensitively, and ignores inactive-year OKI accounts", async () => {
    // 0. Compile-time bidirectional DTO <-> UI payload parity + exact error-code mapping
    const assertBidirectionalParity = (
      dto: GetOkiYearSummaryResponseDto,
    ): GetOkiYearSummaryResponseDto => {
      const uiPayload: OkiYearSummaryPayload = dto;
      const backToDto: GetOkiYearSummaryResponseDto = uiPayload;
      return backToDto;
    };

    const mappedErrors: ReadonlyArray<readonly [string, string]> = [
      ["OKI_FORECAST_CONSENT_REQUIRED", "oki.errors.forecastConsentRequired"],
      ["OKI_SIMULATION_FORECAST_FORBIDDEN", "oki.errors.forecastSimulationBlocked"],
      ["OKI_SUMMARY_UNAVAILABLE", "oki.errors.forecastIncomplete"],
      ["OKI_FORECAST_INCOMPLETE", "oki.errors.forecastIncomplete"],
      ["OKI_NO_TAX_DUE", "oki.errors.forecastZeroTax"],
      ["OCCURRENCE_ALREADY_PAID", "oki.errors.forecastAlreadyPaid"],
      ["INVALID_OKI_INSTITUTION", "oki.errors.invalidStatement"],
      ["INVALID_OKI_ACCOUNT_REF", "oki.errors.invalidStatement"],
      ["INVALID_OKI_SOURCE", "oki.errors.invalidStatement"],
      ["OKI_SUPERSEDES_MISMATCH", "oki.errors.invalidStatement"],
      ["DUPLICATE_OKI_STATEMENT_VERSION", "oki.errors.duplicateStatementVersion"],
      ["STATEMENT_ALREADY_SUPERSEDED", "oki.errors.statementAlreadySuperseded"],
      ["STATEMENT_SUPERSEDED", "oki.errors.statementSuperseded"],
      ["DUPLICATE_OKI_TRANSACTION_LINK", "oki.errors.duplicateTransactionLink"],
      ["INVALID_OKI_TRANSACTION_LINK", "oki.errors.invalidTransactionLink"],
      ["OKI_SETTLEMENT_ACCOUNT_SHARED", "oki.errors.settlementAccountShared"],
      ["INVALID_OKI_FUND_EXCEPTION", "oki.errors.invalidFundException"],
      ["INVALID_OKI_CASH_CLASSIFICATION", "oki.errors.invalidCashClassification"],
      ["AMBIGUOUS_OKI_STATEMENT_MATCH", "oki.errors.ambiguousStatementMatch"],
      ["STALE_OKI_VALUATION", "oki.errors.staleValuation"],
    ];
    for (const [code, expectedKey] of mappedErrors) {
      expect(mapOkiErrorKey(code, 422)).toBe(expectedKey);
    }

    // I7 UI guard helpers: cash classification restrictions & ledger event direction parity
    expect(allowedOkiGroupsForTarget("cash", "foreign_cash")).toEqual([
      "non_exempt",
      "unclassified",
    ]);
    expect(allowedOkiGroupsForTarget("cash", "foreign_deposit")).toEqual([
      "non_exempt",
      "unclassified",
    ]);
    expect(allowedOkiGroupsForTarget("cash", "pln_cash")).toEqual([
      "savings",
      "non_exempt",
      "unclassified",
    ]);
    expect(allowedOkiGroupsForTarget("cash", "pln_deposit")).toEqual([
      "savings",
      "non_exempt",
      "unclassified",
    ]);
    expect(defaultOkiGroupForTarget("cash", "foreign_cash")).toBe("non_exempt");
    expect(defaultOkiGroupForTarget("cash", "pln_cash")).toBe("savings");
    expect(compatibleOkiEventKindsForSignedAmount(100_000n)).toEqual([
      "deposit",
      "transfer_in",
      "receivable",
    ]);
    expect(compatibleOkiEventKindsForSignedAmount(-100_000n)).toEqual([
      "withdrawal",
      "transfer_out",
    ]);

    // Fresh isolated household workspace for deterministic gap / zero-tax / case-insensitivity / inactive-year checks
    const freshUser = await signupAndSignIn(
      "m3v2-16-reg@tresorium.test",
      "Regression Taxpayer",
    );
    const wsCreated = await createHouseholdWorkspace(
      freshUser.userId,
      {
        name: "OKI Regression 16",
        baseCurrency: "PLN",
        country: "PL",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const regWsId = wsCreated.workspace.id;
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["investments_net_worth","country_packs","data_health","subscriptions_cards"]'::jsonb
       WHERE id = $1::uuid`,
      [regWsId],
    );
    const regScopeRow = await adminPool.query<{ id: Id }>(
      `SELECT id FROM public.scopes
       WHERE workspace_id = $1::uuid AND owner_user_id = $2::uuid AND visibility = 'private'
       LIMIT 1`,
      [regWsId, freshUser.userId],
    );
    const regPrivateScope: Scope = {
      workspace_id: regWsId,
      scope_id: regScopeRow.rows[0]!.id,
      owner_user_id: freshUser.userId,
      visibility: "private",
    };
    const regCtx: Ctx = {
      workspace_id: regWsId,
      user_id: freshUser.userId,
      role: "owner",
    };
    const { csrfToken: csrfReg, cookies: regC } = await getCsrf(freshUser.cookies);

    // 1. Create a 2027 OKI account (opened 2027-07-01) AND a 2028-opened second OKI account at the SAME institution ("mBank")
    const acc2027Res = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: regC,
        "x-workspace-id": regWsId,
        "x-csrf-token": csrfReg,
        "idempotency-key": "m3v2-16-reg-acc-2027",
      },
      payload: {
        name: "mBank OKI 2027",
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "etf",
        currency: "PLN",
        brokerName: "mBank",
        oki: {
          taxpayerId: freshUser.userId,
          taxpayerConfirmed: true,
          institutionName: "mBank",
          accountForm: "brokerage",
          openedOn: "2027-07-01",
        },
      },
    });
    expect(acc2027Res.statusCode).toBe(201);
    const acc2027Body = acc2027Res.json() as {
      portfolio: { id: Id; oki: { id: Id } };
    };
    const port2027Id = acc2027Body.portfolio.id;
    const oki2027Id = acc2027Body.portfolio.oki.id;

    const acc2028Res = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: regC,
        "x-workspace-id": regWsId,
        "x-csrf-token": csrfReg,
        "idempotency-key": "m3v2-16-reg-acc-2028",
      },
      payload: {
        name: "mBank OKI 2028 Future",
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "etf",
        currency: "PLN",
        brokerName: "mBank",
        oki: {
          taxpayerId: freshUser.userId,
          taxpayerConfirmed: true,
          institutionName: "mBank",
          accountForm: "brokerage",
          openedOn: "2028-01-01",
        },
      },
    });
    expect(acc2028Res.statusCode).toBe(201);

    // 2. Stage oki_days ONLY through 2027-09-15 (leaving historical days 2027-09-16..2027-09-30 missing!)
    const partialRunId = await createPublishedValuationRun(
      regPrivateScope,
      "2027-07-01",
      "2027-09-15",
      1,
    );
    await withScope(
      regCtx,
      async (tx) => {
        await stageOkiDays(
          tx,
          partialRunId,
          enumerateCalendarDays("2027-07-01", "2027-09-15").map((day) => ({
            portfolioId: port2027Id,
            day,
            group: "investment" as const,
            minor: 15_000_000n, // 150,000 PLN -> produces positive partial tax if not gated
            sourceDay: day,
            missing: [],
          })),
        );
      },
      { pool: appPool },
    );

    // 2a. Ongoing-year forecast with asOf=2027-09-30 MUST be null (never backfill missing historical days 2027-09-16..2027-09-30!)
    //     AND the 2028-opened inactive account MUST NOT appear in 2027's accounts breakdown!
    const gapRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2027?asOf=2027-09-30",
      headers: { cookie: regC, "x-workspace-id": regWsId },
    });
    expect(gapRes.statusCode).toBe(200);
    const gapParsed = assertBidirectionalParity(
      GetOkiYearSummaryResponseSchema.parse(gapRes.json()),
    );
    const gapView = deriveOkiAnnualView(gapParsed);
    expect(gapParsed.report.complete).toBe(false);
    expect(gapView.complete).toBe(false);
    expect(gapParsed.report.value?.forecast ?? null).toBeNull();
    expect(gapParsed.forecastCarryFromDay).toBeNull();
    expect(gapView.forecastCarryFromDay).toBeNull();
    expect(gapParsed.accounts).toHaveLength(1);
    expect(gapParsed.accounts[0]!.okiAccountId).toBe(oki2027Id);
    expect(gapParsed.accounts[0]!.sourceKind).toBe("workspace");
    expect(gapParsed.accounts[0]!.reconciledStatementVersion).toBeNull();

    // 2b. POST /api/v1/oki/2027/forecast MUST reject incomplete calculations with 422 OKI_FORECAST_INCOMPLETE!
    const incompleteForecastRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: regC,
        "x-workspace-id": regWsId,
        "x-csrf-token": csrfReg,
        "idempotency-key": "m3v2-16-reg-incomplete-forecast",
      },
      payload: { confirm: true, asOf: "2027-09-30" },
    });
    expect(incompleteForecastRes.statusCode).toBe(422);
    expect((incompleteForecastRes.json() as { code?: string }).code).toBe(
      "OKI_FORECAST_INCOMPLETE",
    );

    // 2c. Complete the missing historical days through 2027-09-30 -> now ongoing-year forecast IS computed with forecastCarryFromDay="2027-09-30"
    const completeToSep30RunId = await createPublishedValuationRun(
      regPrivateScope,
      "2027-07-01",
      "2027-09-30",
      2,
    );
    await withScope(
      regCtx,
      async (tx) => {
        await stageOkiDays(
          tx,
          completeToSep30RunId,
          enumerateCalendarDays("2027-07-01", "2027-09-30").map((day) => ({
            portfolioId: port2027Id,
            day,
            group: "investment" as const,
            minor: 15_000_000n,
            sourceDay: day,
            missing: [],
          })),
        );
      },
      { pool: appPool },
    );
    const sep30Res = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2027?asOf=2027-09-30",
      headers: { cookie: regC, "x-workspace-id": regWsId },
    });
    expect(sep30Res.statusCode).toBe(200);
    const sep30Parsed = assertBidirectionalParity(
      GetOkiYearSummaryResponseSchema.parse(sep30Res.json()),
    );
    const sep30View = deriveOkiAnnualView(sep30Parsed);
    expect(sep30View.summary?.forecast).not.toBeNull();
    expect(sep30Parsed.forecastCarryFromDay).toBe("2027-09-30");
    expect(sep30View.forecastCarryFromDay).toBe("2027-09-30");

    // 3. Inactive 2028 mBank account MUST NOT break Pass 2 institution matching for 2027 statement,
    //    AND mixed-case ("mBank"/"MBANK-EXT-REF" -> "mbank"/"mbank-ext-ref") MUST chain as v2 superseding v1!
    const stmtV1Res = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: regC,
        "x-workspace-id": regWsId,
        "x-csrf-token": csrfReg,
        "idempotency-key": "m3v2-16-reg-case-v1",
      },
      payload: {
        institutionRef: "mBank",
        accountRef: "MBANK-OKI-2027",
        statementKind: "oki_in",
        meanSMinor: "2500000",
        meanIMinor: "7700000", // 1700n tax
        meanNMinor: "0",
        source: "mBank OKI-IN v1",
        confirmed: true,
      },
    });
    expect(stmtV1Res.statusCode).toBe(201);
    const stmtV1Body = stmtV1Res.json() as {
      statement: { id: Id; version: number; matchedOkiAccountId: Id | null };
      summary: GetOkiYearSummaryResponseDto;
    };
    // Matched the unique ACTIVE 2027 mBank account even though a 2028 mBank account also exists!
    expect(stmtV1Body.statement.version).toBe(1);
    expect(stmtV1Body.statement.matchedOkiAccountId).toBe(oki2027Id);

    // Validate live summary schema + UI helper consumption after reconciliation
    const v1SummaryParsed = assertBidirectionalParity(
      GetOkiYearSummaryResponseSchema.parse(stmtV1Body.summary),
    );
    const v1View = deriveOkiAnnualView(v1SummaryParsed);
    expect(v1View.complete).toBe(true);
    expect(v1View.annualTaxMinor).toBe(1700n);
    expect(v1SummaryParsed.accounts[0]!.sourceKind).toBe("workspace");
    expect(v1SummaryParsed.accounts[0]!.reconciledStatementVersion).toBe(1);
    expect(v1SummaryParsed.accounts[0]!.annualMeansMinor).toEqual({
      savingsMinor: "2500000",
      investmentMinor: "7700000",
      nonExemptMinor: "0",
    });

    // Accept May 31 payment (-1700n on 2028-05-31)
    const acceptV1Res = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: regC,
        "x-workspace-id": regWsId,
        "x-csrf-token": csrfReg,
        "idempotency-key": "m3v2-16-reg-accept-v1",
      },
      payload: { confirm: true },
    });
    expect(acceptV1Res.statusCode).toBe(201);
    const acceptV1Body = acceptV1Res.json() as {
      action: string;
      occurrence: { id: Id; state: string; amountMinor: string };
    };
    expect(acceptV1Body.action).toBe("created");
    expect(acceptV1Body.occurrence.state).toBe("planned");
    expect(acceptV1Body.occurrence.amountMinor).toBe("-1700");

    // Attempt explicit duplicate version 1 with different casing -> 409 DUPLICATE_OKI_STATEMENT_VERSION!
    const dupCaseRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: regC,
        "x-workspace-id": regWsId,
        "x-csrf-token": csrfReg,
        "idempotency-key": "m3v2-16-reg-dup-case-v1",
      },
      payload: {
        institutionRef: "mbank",
        accountRef: "mbank-oki-2027",
        statementKind: "oki_in",
        version: 1,
        meanSMinor: "0",
        meanIMinor: "0",
        meanNMinor: "0",
        source: "Duplicate casing v1",
        confirmed: true,
      },
    });
    expect(dupCaseRes.statusCode).toBe(409);
    expect((dupCaseRes.json() as { code?: string }).code).toBe(
      "DUPLICATE_OKI_STATEMENT_VERSION",
    );

    // Record v2 with different casing ("mbank" / "mbank-oki-2027") reducing tax to 0n (auto-links supersedesId -> v1!)
    const stmtV2ZeroRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: regC,
        "x-workspace-id": regWsId,
        "x-csrf-token": csrfReg,
        "idempotency-key": "m3v2-16-reg-case-v2-zero",
      },
      payload: {
        institutionRef: "mbank",
        accountRef: "mbank-oki-2027",
        statementKind: "oki_in",
        meanSMinor: "2500000",
        meanIMinor: "7500000", // 0n tax!
        meanNMinor: "0",
        source: "mBank OKI-IN correction v2 (zero tax)",
        confirmed: true,
      },
    });
    expect(stmtV2ZeroRes.statusCode).toBe(201);
    const stmtV2ZeroBody = stmtV2ZeroRes.json() as {
      statement: { id: Id; version: number; supersedesId: Id | null };
      summary: GetOkiYearSummaryResponseDto;
    };
    expect(stmtV2ZeroBody.statement.version).toBe(2);
    expect(stmtV2ZeroBody.statement.supersedesId).toBe(stmtV1Body.statement.id);
    const zeroView = deriveOkiAnnualView(
      assertBidirectionalParity(
        GetOkiYearSummaryResponseSchema.parse(stmtV2ZeroBody.summary),
      ),
    );
    expect(zeroView.annualTaxMinor).toBe(0n);
    expect(zeroView.hasPlannedPaymentToCancel).toBe(true);

    // 4. Confirming Forecast after tax dropped to 0n cancels the obsolete unpaid -1700n May 31 payment cleanly!
    const cancelRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: regC,
        "x-workspace-id": regWsId,
        "x-csrf-token": csrfReg,
        "idempotency-key": "m3v2-16-reg-cancel-zero-tax",
      },
      payload: { confirm: true },
    });
    expect(cancelRes.statusCode).toBe(200);
    const cancelBody = cancelRes.json() as {
      action: string;
      taxMinor: string;
      occurrence: { id: Id; state: string; okiStatementId: Id | null };
    };
    expect(cancelBody.action).toBe("cancelled");
    expect(cancelBody.taxMinor).toBe("0");
    expect(cancelBody.occurrence.id).toBe(acceptV1Body.occurrence.id);
    expect(cancelBody.occurrence.state).toBe("cancelled");
    expect(cancelBody.occurrence.okiStatementId).toBe(stmtV2ZeroBody.statement.id);

    // Calling Forecast again once cancelled (with 0n tax) rejects with 422 OKI_NO_TAX_DUE
    const zeroAgainRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: regC,
        "x-workspace-id": regWsId,
        "x-csrf-token": csrfReg,
        "idempotency-key": "m3v2-16-reg-zero-again",
      },
      payload: { confirm: true },
    });
    expect(zeroAgainRes.statusCode).toBe(422);
    expect((zeroAgainRes.json() as { code?: string }).code).toBe(
      "OKI_NO_TAX_DUE",
    );
  }, 60_000);

  it("remaps UUID account_ref across double restore for two same-institution OKI accounts without double-counting, flags ambiguous statements, and rejects superseded statementId in forecast (C2 + minor)", async () => {
    const c2User = await signupAndSignIn("c2-double-restore@example.com", "C2 Double Restore");
    const c2Ws = await createHouseholdWorkspace(
      c2User.userId,
      { name: "C2 Source WS", baseCurrency: "PLN", timezone: "Europe/Warsaw", country: "PL" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const c2WsId = c2Ws.workspace.id;
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth","household"]'::jsonb
       WHERE id = $1::uuid`,
      [c2WsId],
    );
    const c2Ctx: Ctx = { workspace_id: c2WsId, user_id: c2User.userId, role: "owner" };
    const { csrfToken: csrfC2, cookies: c2C } = await getCsrf(c2User.cookies);

    const createOkiAtMbank = async (name: string, idemKey: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: {
          origin,
          cookie: c2C,
          "x-workspace-id": c2WsId,
          "x-csrf-token": csrfC2,
          "idempotency-key": idemKey,
        },
        payload: {
          name,
          visibility: "private",
          taxWrapper: "oki",
          assetClass: "mixed",
          currency: "PLN",
          oki: {
            taxpayerId: c2User.userId,
            taxpayerConfirmed: true,
            institutionName: "mBank",
            accountForm: "bank_deposit",
            openedOn: "2027-01-01",
          },
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { portfolio: { id: Id; oki: { id: Id } } }).portfolio;
    };

    const port1 = await createOkiAtMbank("mBank OKI 1", "c2-port-1");
    const port2 = await createOkiAtMbank("mBank OKI 2", "c2-port-2");

    // Reconcile Account 1 (v1 -> v2) with portfolio UUID accountRef = 13,000 PLN savings
    const stmt1v1Res = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: c2C,
        "x-workspace-id": c2WsId,
        "x-csrf-token": csrfC2,
        "idempotency-key": "c2-stmt-1-v1",
      },
      payload: {
        institutionRef: "mBank",
        accountRef: port1.id,
        statementKind: "oki_in",
        meanSMinor: "1200000",
        meanIMinor: "0",
        meanNMinor: "0",
        source: "mBank OKI-IN #1 v1",
        confirmed: true,
        asOf: "2028-02-01",
      },
    });
    expect(stmt1v1Res.statusCode).toBe(201);
    const stmt1v1Id = (stmt1v1Res.json() as { statement: { id: Id } }).statement.id;

    const stmt1v2Res = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: c2C,
        "x-workspace-id": c2WsId,
        "x-csrf-token": csrfC2,
        "idempotency-key": "c2-stmt-1-v2",
      },
      payload: {
        institutionRef: "mBank",
        accountRef: port1.id,
        statementKind: "oki_in",
        supersedesId: stmt1v1Id,
        meanSMinor: "1300000",
        meanIMinor: "0",
        meanNMinor: "0",
        source: "mBank OKI-IN #1 v2",
        confirmed: true,
        asOf: "2028-02-01",
      },
    });
    expect(stmt1v2Res.statusCode).toBe(201);

    // Reconcile Account 2 with portfolio UUID accountRef = 13,000 PLN savings -> total 26,000 PLN -> base 1,000 PLN -> tax 9 PLN (900n)!
    const stmt2Res = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: c2C,
        "x-workspace-id": c2WsId,
        "x-csrf-token": csrfC2,
        "idempotency-key": "c2-stmt-2-v1",
      },
      payload: {
        institutionRef: "mBank",
        accountRef: port2.id,
        statementKind: "account_reconciliation",
        meanSMinor: "1300000",
        meanIMinor: "0",
        meanNMinor: "0",
        source: "mBank OKI-IN #2",
        confirmed: true,
        asOf: "2028-02-01",
      },
    });
    expect(stmt2Res.statusCode).toBe(201);

    // Promoted minor: POST /oki/2027/forecast with superseded v1 statementId MUST reject with 409 STATEMENT_SUPERSEDED!
    const supersededForecastRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: c2C,
        "x-workspace-id": c2WsId,
        "x-csrf-token": csrfC2,
        "idempotency-key": "c2-superseded-forecast",
      },
      payload: { confirm: true, statementId: stmt1v1Id, asOf: "2028-02-01" },
    });
    expect(supersededForecastRes.statusCode).toBe(409);
    expect((supersededForecastRes.json() as { code?: string }).code).toBe(
      "STATEMENT_SUPERSEDED",
    );

    const assertCleanTwoAccountSummary = async (wsId: Id) => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/oki/2027?asOf=2028-02-01",
        headers: { cookie: c2C, "x-workspace-id": wsId },
      });
      expect(res.statusCode).toBe(200);
      const body = GetOkiYearSummaryResponseSchema.parse(res.json());
      expect(body.accounts).toHaveLength(2);
      expect(body.accounts.every((a) => a.sourceKind === "workspace")).toBe(true);
      expect(body.report.complete).toBe(true);
      expect(body.isFinal).toBe(true);
      expect(body.report.value?.annual).toEqual({
        usedSavingsMinor: "2500000",
        usedInvestmentMinor: "0",
        baseMinor: "100000",
        taxMinor: "900",
      });
      return body;
    };

    await assertCleanTwoAccountSummary(c2WsId);

    // Restore #1: export -> restore into Target WS 1
    const zip1 = await collectAsyncIterable(
      exportAll(c2Ctx, { view: "mine", pool: appPool, bootstrapDb: bootstrapPool }),
    );
    const target1 = await createHouseholdWorkspace(
      c2User.userId,
      { name: "C2 Target 1", baseCurrency: "PLN", timezone: "Europe/Warsaw", country: "PL" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth","household"]'::jsonb
       WHERE id = $1::uuid`,
      [target1.workspace.id],
    );
    const target1Ctx: Ctx = {
      workspace_id: target1.workspace.id,
      user_id: c2User.userId,
      role: "owner",
    };
    const plan1 = await planRestore(target1Ctx, zip1, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: false,
    });
    await withScope(
      target1Ctx,
      async (tx) => {
        await restoreArchive(tx, target1Ctx, zip1, plan1.digest, {
          includePrivate: true,
          includeShared: false,
        });
      },
      { pool: appPool },
    );
    const bodyAfterRestore1 = await assertCleanTwoAccountSummary(target1.workspace.id);
    // Remapped accountRef must point to the NEW portfolio UUIDs (not original port1/port2 IDs)
    expect(
      bodyAfterRestore1.statements.every(
        (s) => s.accountRef !== port1.id && s.accountRef !== port2.id,
      ),
    ).toBe(true);

    // Restore #2: re-export from Target WS 1 -> re-restore into Target WS 2!
    const zip2 = await collectAsyncIterable(
      exportAll(target1Ctx, { view: "mine", pool: appPool, bootstrapDb: bootstrapPool }),
    );
    const target2 = await createHouseholdWorkspace(
      c2User.userId,
      { name: "C2 Target 2", baseCurrency: "PLN", timezone: "Europe/Warsaw", country: "PL" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth","household"]'::jsonb
       WHERE id = $1::uuid`,
      [target2.workspace.id],
    );
    const target2Ctx: Ctx = {
      workspace_id: target2.workspace.id,
      user_id: c2User.userId,
      role: "owner",
    };
    const plan2 = await planRestore(target2Ctx, zip2, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: false,
    });
    await withScope(
      target2Ctx,
      async (tx) => {
        await restoreArchive(tx, target2Ctx, zip2, plan2.digest, {
          includePrivate: true,
          includeShared: false,
        });
      },
      { pool: appPool },
    );
    await assertCleanTwoAccountSummary(target2.workspace.id);

    // Ambiguous match: an account_reconciliation statement with an unresolved UUID MUST NEVER pool as a 3rd account!
    const ambigRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: c2C,
        "x-workspace-id": target2.workspace.id,
        "x-csrf-token": csrfC2,
        "idempotency-key": "c2-ambig-stmt",
      },
      payload: {
        institutionRef: "mBank",
        accountRef: crypto.randomUUID(),
        statementKind: "account_reconciliation",
        meanSMinor: "1300000",
        meanIMinor: "0",
        meanNMinor: "0",
        source: "Orphaned UUID reconciliation",
        confirmed: true,
        asOf: "2028-02-01",
      },
    });
    expect(ambigRes.statusCode).toBe(201);
    const ambigSummary = (
      ambigRes.json() as { summary: GetOkiYearSummaryResponseDto }
    ).summary;
    expect(ambigSummary.accounts).toHaveLength(2);
    expect(ambigSummary.report.complete).toBe(false);
    expect(ambigSummary.report.missing).toContain("AMBIGUOUS_OKI_STATEMENT_MATCH");
    expect(ambigSummary.report.value).toBeNull();
    expect(ambigSummary.isFinal).toBe(false);

    const ambigForecastRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: c2C,
        "x-workspace-id": target2.workspace.id,
        "x-csrf-token": csrfC2,
        "idempotency-key": "c2-ambig-forecast",
      },
      payload: { confirm: true, asOf: "2028-02-01" },
    });
    expect(ambigForecastRes.statusCode).toBe(422);
    expect((ambigForecastRes.json() as { code?: string }).code).toBe(
      "OKI_FORECAST_INCOMPLETE",
    );
  }, 60_000);

  it("detects stale published OKI valuation runs (STALE_OKI_VALUATION) and enforces I8 ongoing-year FX gap, W>0 forecast, pre-year-end finality guard, and macro asOf cutoffs", async () => {
    const i8User = await signupAndSignIn("i8-hardening@example.com", "I8 Hardening");
    const i8Ws = await createHouseholdWorkspace(
      i8User.userId,
      { name: "I8 Hardening WS", baseCurrency: "PLN", timezone: "Europe/Warsaw", country: "PL" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const i8WsId = i8Ws.workspace.id;
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth","household"]'::jsonb
       WHERE id = $1::uuid`,
      [i8WsId],
    );
    const i8Ctx: Ctx = { workspace_id: i8WsId, user_id: i8User.userId, role: "owner" };
    const { csrfToken: csrfI8, cookies: i8C } = await getCsrf(i8User.cookies);

    const scopeRes = await adminPool.query<{
      workspace_id: Id;
      id: Id;
      owner_user_id: Id;
      visibility: "private" | "shared";
    }>(
      `SELECT workspace_id, id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid
       LIMIT 1`,
      [i8WsId, i8User.userId],
    );
    const i8PrivateScope: Scope = {
      workspace_id: scopeRes.rows[0]!.workspace_id,
      scope_id: scopeRes.rows[0]!.id,
      owner_user_id: scopeRes.rows[0]!.owner_user_id,
      visibility: "private",
    };

    const portRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: i8C,
        "x-workspace-id": i8WsId,
        "x-csrf-token": csrfI8,
        "idempotency-key": "i8-port-1",
      },
      payload: {
        name: "I8 OKI Brokerage",
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "equity",
        currency: "PLN",
        oki: {
          taxpayerId: i8User.userId,
          taxpayerConfirmed: true,
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: "2027-01-01",
        },
      },
    });
    expect(portRes.statusCode).toBe(201);
    const port = (portRes.json() as { portfolio: { id: Id; oki: { id: Id } } }).portfolio;

    // 1. Seed same-day deposit + withdrawal (10,000 PLN -> W = 1,000,000n > 0n) on 2027-03-10
    for (const [kind, idem] of [
      ["deposit", "i8-dep-pln"],
      ["withdrawal", "i8-wdr-pln"],
    ] as const) {
      const evRes = await app.inject({
        method: "POST",
        url: `/api/v1/oki/${port.oki.id}/events`,
        headers: {
          origin,
          cookie: i8C,
          "x-workspace-id": i8WsId,
          "x-csrf-token": csrfI8,
          "idempotency-key": idem,
        },
        payload: {
          eventKind: kind,
          eventDay: "2027-03-10",
          currency: "PLN",
          amountMinor: "1000000",
          source: "same_day_test",
        },
      });
      expect(evRes.statusCode).toBe(201);
    }

    // Publish complete historical OKI days for [2027-01-01 .. 2027-06-30] at 120,000 PLN investment every day
    const runH1 = await createPublishedValuationRun(
      i8PrivateScope,
      "2027-01-01",
      "2027-06-30",
      1,
    );
    const h1Rows: OkiDay[] = [];
    for (const d of enumerateCalendarDays("2027-01-01", "2027-06-30")) {
      h1Rows.push(
        { portfolioId: port.id, day: d, group: "savings", minor: 0n, sourceDay: d, missing: [] },
        { portfolioId: port.id, day: d, group: "investment", minor: 12_000_000n, sourceDay: d, missing: [] },
        { portfolioId: port.id, day: d, group: "non_exempt", minor: 0n, sourceDay: d, missing: [] },
      );
    }
    await withScope(i8Ctx, (tx) => stageOkiDays(tx, runH1, h1Rows), { pool: appPool });

    // I8 #2: Ongoing year (asOf=2027-06-30) with complete historical days + W > 0n MUST still compute valid full-year forecast!
    // Art. 23 ust. 3 adds W to the numerator: (12,000,000 * 365 + 1,000,000) / 365 = 12,002,739.7260... gr
    // Base = 12,002,739.7260 - 10,000,000 = 2,002,739.7260 gr -> 20,027 PLN (2,002,700n)
    // Tax = 20,027 * 0.85% = 170.2295 PLN -> 170 PLN (17,000n)
    const ongoingWRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2027?asOf=2027-06-30",
      headers: { cookie: i8C, "x-workspace-id": i8WsId },
    });
    expect(ongoingWRes.statusCode).toBe(200);
    const ongoingW = GetOkiYearSummaryResponseSchema.parse(ongoingWRes.json());
    expect(ongoingW.report.complete).toBe(false);
    expect(ongoingW.status).toBe("incomplete");
    expect(ongoingW.isFinal).toBe(false);
    expect(ongoingW.accounts[0]!.annualMeansMinor).toBeNull();
    expect(ongoingW.accounts[0]!.heldMeansMinor).toBeNull();
    expect(ongoingW.report.value?.forecast).toEqual({
      usedSavingsMinor: "0",
      usedInvestmentMinor: "10000000",
      baseMinor: "2002700",
      taxMinor: "17000",
    });

    // I8 #1: Adding a confirmed USD deposit on 2027-03-11 with missing D-1 NBP FX (pln_minor=NULL) MUST set forecast=null!
    await adminPool.query(
      `INSERT INTO public.oki_cash_events (
         workspace_id, scope_id, owner_user_id, visibility,
         oki_account_id, portfolio_id, event_kind, event_day,
         cash_kind, currency, amount_minor, pln_minor, fx_rate_day,
         confirmed, source
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         $4::uuid, $5::uuid, 'deposit', '2027-03-11'::date,
         'foreign_cash', 'USD', 50000, NULL, NULL,
         true, 'missing_fx_movement_test'
       )`,
      [i8PrivateScope.workspace_id, i8PrivateScope.scope_id, i8User.userId, port.oki.id, port.id],
    );
    // Refresh published run source_revision so the ONLY failure is the historical movement FX gap
    const runAfterUsd = await createPublishedValuationRun(
      i8PrivateScope,
      "2027-01-01",
      "2027-06-30",
      2,
    );
    await withScope(i8Ctx, (tx) => stageOkiDays(tx, runAfterUsd, h1Rows), { pool: appPool });

    const fxGapRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2027?asOf=2027-06-30",
      headers: { cookie: i8C, "x-workspace-id": i8WsId },
    });
    expect(fxGapRes.statusCode).toBe(200);
    const fxGap = GetOkiYearSummaryResponseSchema.parse(fxGapRes.json());
    expect(fxGap.report.complete).toBe(false);
    expect(fxGap.report.missing).toContain("MISSING_OKI_MOVEMENT_FX:USD/PLN:2027-03-11");
    expect(fxGap.report.value?.forecast ?? null).toBeNull();

    // I1: Mutate live OKI evidence directly in DB without republishing (making active run source_revision stale)
    //     -> STALE_OKI_VALUATION, complete=false, blocks forecast & /days complete=false!
    await adminPool.query(
      `INSERT INTO public.oki_classifications (
         workspace_id, scope_id, owner_user_id, visibility,
         oki_account_id, cash_kind, valid_from, oki_group,
         legal_article, source, confirmed
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         $4::uuid, 'pln_cash', '2027-01-01'::date, 'savings',
         'art. 26 ust. 1 pkt 1', 'direct_stale_mutation', true
       )`,
      [i8PrivateScope.workspace_id, i8PrivateScope.scope_id, i8User.userId, port.oki.id],
    );
    const staleSummaryRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2027?asOf=2028-02-01",
      headers: { cookie: i8C, "x-workspace-id": i8WsId },
    });
    expect(staleSummaryRes.statusCode).toBe(200);
    const staleSummary = GetOkiYearSummaryResponseSchema.parse(staleSummaryRes.json());
    expect(staleSummary.report.complete).toBe(false);
    expect(staleSummary.report.missing).toContain("STALE_OKI_VALUATION");
    expect(staleSummary.isFinal).toBe(false);

    const staleDaysRes = await app.inject({
      method: "GET",
      url: `/api/v1/oki/${port.oki.id}/days?year=2027`,
      headers: { cookie: i8C, "x-workspace-id": i8WsId },
    });
    expect(staleDaysRes.statusCode).toBe(200);
    expect((staleDaysRes.json() as { complete: boolean }).complete).toBe(false);

    const staleForecastRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: i8C,
        "x-workspace-id": i8WsId,
        "x-csrf-token": csrfI8,
        "idempotency-key": "i8-stale-forecast",
      },
      payload: { confirm: true, asOf: "2028-02-01" },
    });
    expect(staleForecastRes.statusCode).toBe(422);
    expect((staleForecastRes.json() as { code?: string }).code).toBe(
      "OKI_FORECAST_INCOMPLETE",
    );

    // I1 + I8 #3: Even WITH a confirmed OKI-IN statement, a stale published run MUST keep
    // complete=false, isFinal=false, and block forecast until recalculation runs!
    const earlyStmtRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: i8C,
        "x-workspace-id": i8WsId,
        "x-csrf-token": csrfI8,
        "idempotency-key": "i8-early-stmt",
      },
      payload: {
        institutionRef: "XTB",
        accountRef: port.id,
        statementKind: "oki_in",
        meanSMinor: "2500000",
        meanIMinor: "7700000",
        meanNMinor: "0",
        source: "Confirmed statement",
        confirmed: true,
        asOf: "2027-06-30",
      },
    });
    expect(earlyStmtRes.statusCode).toBe(201);
    const earlySummaryStale = (
      earlyStmtRes.json() as { summary: GetOkiYearSummaryResponseDto }
    ).summary;
    expect(earlySummaryStale.report.complete).toBe(false);
    expect(earlySummaryStale.report.missing).toContain("STALE_OKI_VALUATION");
    expect(earlySummaryStale.isFinal).toBe(false);
    expect(earlySummaryStale.status).toBe("incomplete");

    const postYearEndStaleRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2027?asOf=2028-02-01",
      headers: { cookie: i8C, "x-workspace-id": i8WsId },
    });
    expect(postYearEndStaleRes.statusCode).toBe(200);
    const postYearEndStale = GetOkiYearSummaryResponseSchema.parse(
      postYearEndStaleRes.json(),
    );
    expect(postYearEndStale.report.complete).toBe(false);
    expect(postYearEndStale.report.missing).toContain("STALE_OKI_VALUATION");
    expect(postYearEndStale.isFinal).toBe(false);

    const staleWithStmtForecastRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: i8C,
        "x-workspace-id": i8WsId,
        "x-csrf-token": csrfI8,
        "idempotency-key": "i8-stale-with-stmt-forecast",
      },
      payload: { confirm: true, asOf: "2028-02-01" },
    });
    expect(staleWithStmtForecastRes.statusCode).toBe(422);
    expect((staleWithStmtForecastRes.json() as { code?: string }).code).toBe(
      "OKI_FORECAST_INCOMPLETE",
    );

    // Recalculate & publish fresh run -> now STALE_OKI_VALUATION clears:
    // before Dec 31 remains provisional (never final!), after Dec 31 becomes final!
    const runAfterRecalc = await createPublishedValuationRun(
      i8PrivateScope,
      "2027-01-01",
      "2027-06-30",
      3,
    );
    await withScope(i8Ctx, (tx) => stageOkiDays(tx, runAfterRecalc, h1Rows), {
      pool: appPool,
    });

    const preYearEndFreshRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2027?asOf=2027-06-30",
      headers: { cookie: i8C, "x-workspace-id": i8WsId },
    });
    expect(preYearEndFreshRes.statusCode).toBe(200);
    const preYearEndFresh = GetOkiYearSummaryResponseSchema.parse(
      preYearEndFreshRes.json(),
    );
    expect(preYearEndFresh.report.complete).toBe(true);
    expect(preYearEndFresh.isFinal).toBe(false);
    expect(preYearEndFresh.status).toBe("provisional");

    const postYearEndRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2027?asOf=2028-02-01",
      headers: { cookie: i8C, "x-workspace-id": i8WsId },
    });
    expect(postYearEndRes.statusCode).toBe(200);
    const postYearEnd = GetOkiYearSummaryResponseSchema.parse(postYearEndRes.json());
    expect(postYearEnd.report.complete).toBe(true);
    expect(postYearEnd.isFinal).toBe(true);
    expect(postYearEnd.status).toBe("final");

    // I8 #4: Macro publication cutoffs on 2030 via GET /api/v1/oki/2030?asOf=...
    //        (GUS Q1-Q3 CPI published 2029-11-05, NBP ref rate effective 2029-10-01)
    await adminPool.query(
      `INSERT INTO public.macro_series (
         country, series_kind, period, published_at, effective_from,
         value_n, value_d, value_bps, source, revision, is_current
       )
       VALUES
         ('PL', 'cpi_q1_q3_yoy', '2029-Q1-Q3', '2029-11-05T08:00:00Z'::timestamptz, '2029-09-30'::date,
          400, 10000, 400, 'gus:cpi_q1_q3', 1, true),
         ('PL', 'nbp_ref_rate', '2029-10-01', '2029-10-01T08:00:00Z'::timestamptz, '2029-10-01'::date,
          450, 10000, 450, 'nbp:ref', 1, true)
       ON CONFLICT DO NOTHING`,
    );

    const beforeMacroRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2030?asOf=2029-11-01",
      headers: { cookie: i8C, "x-workspace-id": i8WsId },
    });
    expect(beforeMacroRes.statusCode).toBe(200);
    const beforeMacro = GetOkiYearSummaryResponseSchema.parse(beforeMacroRes.json());
    expect(beforeMacro.rules).toBeNull();
    expect(beforeMacro.report.missing).toContain("MISSING_OKI_RULES");

    const afterMacroRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2030?asOf=2029-11-05",
      headers: { cookie: i8C, "x-workspace-id": i8WsId },
    });
    expect(afterMacroRes.statusCode).toBe(200);
    const afterMacro = GetOkiYearSummaryResponseSchema.parse(afterMacroRes.json());
    expect(afterMacro.rules).not.toBeNull();
    expect(afterMacro.rules!.savingsMinor).toBe("2600000");
    expect(afterMacro.rules!.totalMinor).toBe("10400000");
    expect(afterMacro.rules!.rateBps).toBe("85");
  }, 60_000);

  it("C2: resolves competing statements against the complete active account set (Alpha UUID + 'Alpha' name never overwrite Beta and flag both ambiguous)", async () => {
    const c2User = await signupAndSignIn(
      "c2-collision@example.com",
      "C2 Colliding Statements",
    );
    const c2Ws = await createHouseholdWorkspace(
      c2User.userId,
      {
        name: "C2 Collision Workspace",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const c2WsId = c2Ws.workspace.id;
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth","household"]'::jsonb,
           country = 'PL',
           base_currency = 'PLN'
       WHERE id = $1::uuid`,
      [c2WsId],
    );
    const { csrfToken: csrfC2, cookies: c2C } = await getCsrf(c2User.cookies);

    const createOkiAccount = async (name: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: {
          origin,
          cookie: c2C,
          "x-workspace-id": c2WsId,
          "x-csrf-token": csrfC2,
          "idempotency-key": `c2-port-${name}-${crypto.randomUUID()}`,
        },
        payload: {
          name,
          visibility: "private",
          taxWrapper: "oki",
          assetClass: "mixed",
          currency: "PLN",
          oki: {
            taxpayerId: c2User.userId,
            taxpayerConfirmed: true,
            institutionName: "XTB",
            accountForm: "brokerage",
            openedOn: "2027-01-01",
          },
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { portfolio: { id: Id; oki: { id: Id } } }).portfolio;
    };

    const alpha = await createOkiAccount("Alpha");
    const beta = await createOkiAccount("Beta");

    // Statement 1 targets Alpha by UUID
    const stmtAlphaUuidRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: c2C,
        "x-workspace-id": c2WsId,
        "x-csrf-token": csrfC2,
        "idempotency-key": "c2-stmt-alpha-uuid",
      },
      payload: {
        institutionRef: "XTB",
        accountRef: alpha.id,
        statementKind: "oki_in",
        meanSMinor: "1000000",
        meanIMinor: "5000000",
        meanNMinor: "0",
        source: "OKI-IN Alpha UUID",
        confirmed: true,
      },
    });
    expect(stmtAlphaUuidRes.statusCode).toBe(201);

    // Statement 2 ALSO targets Alpha by portfolio name "Alpha" (NOT Beta!)
    const stmtAlphaNameRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/statements",
      headers: {
        origin,
        cookie: c2C,
        "x-workspace-id": c2WsId,
        "x-csrf-token": csrfC2,
        "idempotency-key": "c2-stmt-alpha-name",
      },
      payload: {
        institutionRef: "XTB",
        accountRef: "Alpha",
        statementKind: "oki_in",
        meanSMinor: "2000000",
        meanIMinor: "6000000",
        meanNMinor: "0",
        source: "OKI-IN Alpha Name",
        confirmed: true,
      },
    });
    expect(stmtAlphaNameRes.statusCode).toBe(201);

    const summaryRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/2027?asOf=2028-02-01",
      headers: { cookie: c2C, "x-workspace-id": c2WsId },
    });
    expect(summaryRes.statusCode).toBe(200);
    const summary = GetOkiYearSummaryResponseSchema.parse(summaryRes.json());

    // Beta MUST NEVER be overwritten by "Alpha", and BOTH colliding Alpha chains are ambiguous!
    const alphaBreakdown = summary.accounts.find(
      (a) => a.portfolioId === alpha.id,
    );
    const betaBreakdown = summary.accounts.find(
      (a) => a.portfolioId === beta.id,
    );
    expect(alphaBreakdown?.reconciledByStatementId).toBeNull();
    expect(betaBreakdown?.reconciledByStatementId).toBeNull();
    expect(summary.statements).toHaveLength(2);
    expect(summary.statements.every((s) => s.matchedOkiAccountId === null)).toBe(
      true,
    );
    expect(summary.report.complete).toBe(false);
    expect(summary.report.missing).toContain("AMBIGUOUS_OKI_STATEMENT_MATCH");
    expect(summary.report.value).toBeNull();
    expect(summary.isFinal).toBe(false);

    // Forecast scheduling MUST be blocked
    const forecastRes = await app.inject({
      method: "POST",
      url: "/api/v1/oki/2027/forecast",
      headers: {
        origin,
        cookie: c2C,
        "x-workspace-id": c2WsId,
        "x-csrf-token": csrfC2,
        "idempotency-key": "c2-blocked-forecast",
      },
      payload: { confirm: true, asOf: "2028-02-01" },
    });
    expect(forecastRes.statusCode).toBe(422);
    expect((forecastRes.json() as { code?: string }).code).toBe(
      "OKI_FORECAST_INCOMPLETE",
    );
  }, 60_000);
});
