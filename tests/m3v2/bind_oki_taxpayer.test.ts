import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeReadonlyAiTool } from "../../apps/api/src/assistant.js";
import { exportAll } from "../../apps/api/src/export.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  CONTRIBUTION_KINDS,
  type Ctx,
  type Day,
  type Id,
  type OkiAccount,
  type OkiEvidence,
  type OkiGroup,
  PORTFOLIO_TAX_WRAPPERS,
  type PricedTrade,
  RETIREMENT_WRAPPER_KINDS,
  type TaxAccountInput,
  ValidationError,
  fifo,
} from "../../packages/core/src/index.js";
import {
  plCountryPack,
  registerPlCountryPack,
} from "../../packages/country-packs/pl/index.js";
import rawPlLimits from "../../packages/country-packs/pl/limits.json" with { type: "json" };
import {
  classifyOki,
  inclusiveDatesToOkiPeriod,
  plOkiClassifier,
} from "../../packages/country-packs/pl/oki.js";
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

describe("M3v2-12 · Pure OKI classification, PIT-38 exclusion, and registry boundaries (unit)", () => {
  it("classifies empty evidence as unclassified (including ETFs), rejects unconfirmed/out-of-period/conflicting evidence, and resolves confirmed art. 26 evidence", () => {
    const day: Day = "2027-06-15";

    // Core requirement: empty evidence -> unclassified (never auto-classifies ETF/equity/bond)
    expect(classifyOki(day, [])).toBe("unclassified");

    // ETF with unconfirmed suggestion -> still unclassified
    const unconfirmedEtf: OkiEvidence[] = [
      {
        article: "art. 26 ust. 1 pkt 2",
        valid: { from: "2027-01-01", to: "2028-01-01" },
        source: "broker_etf_tag",
        confirmed: false,
        group: "investment",
      },
    ];
    expect(classifyOki(day, unconfirmedEtf)).toBe("unclassified");

    // Out-of-period confirmed evidence (half-open [from, to)) -> unclassified
    const expiredEvidence: OkiEvidence[] = [
      {
        article: "art. 26 ust. 1 pkt 1",
        valid: { from: "2027-01-01", to: "2027-06-15" },
        source: "issuer_kid",
        confirmed: true,
        group: "savings",
      },
    ];
    expect(classifyOki("2027-06-14", expiredEvidence)).toBe("savings");
    expect(classifyOki("2027-06-15", expiredEvidence)).toBe("unclassified");
    expect(classifyOki("2026-12-31", expiredEvidence)).toBe("unclassified");

    // Valid confirmed savings / investment / non_exempt classifications
    const savingsEv: OkiEvidence = {
      article: "art. 26 ust. 1 pkt 1",
      valid: { from: "2027-01-01", to: "2028-01-01" },
      source: "mf_treasury_letter",
      confirmed: true,
      group: "savings",
    };
    const investmentEv: OkiEvidence = {
      article: "art. 26 ust. 1 pkt 2",
      valid: { from: "2027-01-01", to: "2028-01-01" },
      source: "issuer_prospectus",
      confirmed: true,
      group: "investment",
    };
    const nonExemptEv: OkiEvidence = {
      article: "art. 26 ust. 4",
      valid: { from: "2027-01-01", to: "2028-01-01" },
      source: "issuer_kid",
      confirmed: true,
      group: "non_exempt",
    };

    expect(classifyOki(day, [savingsEv])).toBe("savings");
    expect(classifyOki(day, [investmentEv])).toBe("investment");
    expect(classifyOki(day, [nonExemptEv])).toBe("non_exempt");

    // Agreeing confirmed evidence from two sources -> stays classified
    expect(
      classifyOki(day, [
        investmentEv,
        { ...investmentEv, source: "broker_confirmation" },
      ]),
    ).toBe("investment");

    // Conflicting confirmed evidence on the same day -> MUST fall back to unclassified!
    expect(classifyOki(day, [savingsEv, investmentEv])).toBe("unclassified");
    expect(classifyOki(day, [investmentEv, nonExemptEv])).toBe("unclassified");

    // Missing or non-Art.-26 article, or missing source -> treated as incomplete evidence -> unclassified
    expect(
      classifyOki(day, [{ ...investmentEv, article: "   " }]),
    ).toBe("unclassified");
    expect(
      classifyOki(day, [{ ...investmentEv, article: "broker automatic etf label" }]),
    ).toBe("unclassified");
    expect(
      classifyOki(day, [{ ...investmentEv, source: "" }]),
    ).toBe("unclassified");

    // inclusiveDatesToOkiPeriod boundary guard against 9999-12-31 overflow / degenerate period
    expect(inclusiveDatesToOkiPeriod("2027-01-01", "2027-12-31")).toEqual({
      from: "2027-01-01",
      to: "2028-01-01",
    });
    expect(inclusiveDatesToOkiPeriod("2027-01-01", null)).toEqual({
      from: "2027-01-01",
      to: "9999-12-31",
    });
    expect(() => inclusiveDatesToOkiPeriod("9999-12-31", null)).toThrow(
      ValidationError,
    );
    expect(() => inclusiveDatesToOkiPeriod("2027-01-01", "9999-12-31")).toThrow(
      ValidationError,
    );

    // Plugin & CountryPack integration
    registerPlCountryPack();
    expect(plOkiClassifier.id).toBeTruthy();
    expect(plOkiClassifier.version).toBeTruthy();
    expect(plOkiClassifier.classify(day, [])).toBe("unclassified");
    expect(plCountryPack.okiClassifier?.id).toBe(plOkiClassifier.id);

    // OkiAccount shape contract check
    const sampleAccount: OkiAccount = {
      portfolioId: "11111111-1111-4111-8111-111111111111",
      taxpayerId: "22222222-2222-4222-8222-222222222222",
      opened: "2027-01-02",
      closed: null,
      fundException: false,
    };
    expect(sampleAccount.closed).toBeNull();
  });

  it("keeps oki out of RETIREMENT_WRAPPER_KINDS, CONTRIBUTION_KINDS, and limits.json while exposing it on PORTFOLIO_TAX_WRAPPERS", () => {
    expect(PORTFOLIO_TAX_WRAPPERS).toContain("oki");
    expect(RETIREMENT_WRAPPER_KINDS as readonly string[]).not.toContain("oki");
    expect(CONTRIBUTION_KINDS as readonly string[]).not.toContain("oki");
    const limitKinds = new Set(rawPlLimits.rules.map((r) => r.kind));
    expect(limitKinds.has("oki")).toBe(false);
  });

  it("excludes 100000n realized gain inside an OKI portfolio from ordinary PIT-38 (0n tax) while taxing ordinary portfolios normally", () => {
    const ownerId: Id = "11111111-1111-4111-8111-111111111111";
    const okiPortfolioId: Id = "22222222-2222-4222-8222-222222222222";
    const taxablePortfolioId: Id = "33333333-3333-4333-8333-333333333333";
    const instId: Id = "44444444-4444-4444-8444-444444444444";

    const okiBuy: PricedTrade = {
      id: "55555555-5555-4555-8555-555555555551",
      portfolioId: okiPortfolioId,
      instrumentId: instId,
      kind: "buy",
      occurredAt: "2027-02-01T10:00:00.000Z",
      sequence: 0,
      taxDay: "2027-02-01",
      quantity: { atoms: 1000000000n, scale: 8 },
      gross: { minor: 200000n, currency: "PLN" },
      fee: { minor: 0n, currency: "PLN" },
      grossPln: 200000n,
      feePln: 0n,
      fxPending: false,
    };
    const okiSell: PricedTrade = {
      id: "55555555-5555-4555-8555-555555555552",
      portfolioId: okiPortfolioId,
      instrumentId: instId,
      kind: "sell",
      occurredAt: "2027-05-01T10:00:00.000Z",
      sequence: 1,
      taxDay: "2027-05-01",
      quantity: { atoms: 1000000000n, scale: 8 },
      gross: { minor: 300000n, currency: "PLN" },
      fee: { minor: 0n, currency: "PLN" },
      grossPln: 300000n,
      feePln: 0n,
      fxPending: false,
    };
    const okiBook = fifo([okiBuy, okiSell]);
    expect(okiBook.totals.realizedGainPln).toBe(100000n);

    const okiAccountInput: TaxAccountInput = {
      accountId: okiPortfolioId,
      name: "My OKI",
      ownerUserId: ownerId,
      assignedTaxpayerId: ownerId,
      visibility: "private",
      taxWrapper: "oki",
      assetClass: "etf",
      book: okiBook,
      instrumentMeta: {
        [instId]: { symbol: "VWCE", isin: "IE00BK5BQT80", kind: "etf" },
      },
    };

    // OKI alone: 100000n realized gain -> 0n in ordinary PIT-38!
    const okiOnlySummary = evaluatePlPit38({
      year: 2027,
      ownerId,
      baseCurrency: "PLN",
      accounts: [okiAccountInput],
    });
    expect(okiOnlySummary.complete).toBe(true);
    expect(okiOnlySummary.proceeds).toBe(0n);
    expect(okiOnlySummary.costs).toBe(0n);
    expect(okiOnlySummary.gain).toBe(0n);
    expect(okiOnlySummary.taxableBase).toBe(0n);
    expect(okiOnlySummary.estimate).toBe(0n);
    expect(okiOnlySummary.totalEstimate).toBe(0n);
    expect(okiOnlySummary.matches).toHaveLength(0);
    expect(okiOnlySummary.exclusions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accountId: okiPortfolioId,
          taxWrapper: "oki",
          reason: "OKI_REGIME",
          isolatedGainPln: 100000n,
        }),
      ]),
    );

    // OKI + ordinary taxable portfolio: only ordinary gain (50000n -> 9500n tax) enters PIT-38
    const taxableBuy: PricedTrade = {
      id: "66666666-6666-4666-8666-666666666661",
      portfolioId: taxablePortfolioId,
      instrumentId: instId,
      kind: "buy",
      occurredAt: "2027-02-01T10:00:00.000Z",
      sequence: 0,
      taxDay: "2027-02-01",
      quantity: { atoms: 1000000000n, scale: 8 },
      gross: { minor: 100000n, currency: "PLN" },
      fee: { minor: 0n, currency: "PLN" },
      grossPln: 100000n,
      feePln: 0n,
      fxPending: false,
    };
    const taxableSell: PricedTrade = {
      id: "66666666-6666-4666-8666-666666666662",
      portfolioId: taxablePortfolioId,
      instrumentId: instId,
      kind: "sell",
      occurredAt: "2027-06-01T10:00:00.000Z",
      sequence: 1,
      taxDay: "2027-06-01",
      quantity: { atoms: 1000000000n, scale: 8 },
      gross: { minor: 150000n, currency: "PLN" },
      fee: { minor: 0n, currency: "PLN" },
      grossPln: 150000n,
      feePln: 0n,
      fxPending: false,
    };
    const taxableBook = fifo([taxableBuy, taxableSell]);

    const mixedSummary = evaluatePlPit38({
      year: 2027,
      ownerId,
      baseCurrency: "PLN",
      accounts: [
        okiAccountInput,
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
      ],
    });
    expect(mixedSummary.gain).toBe(50000n);
    expect(mixedSummary.estimate).toBe(9500n);
  });

  it("enforces Oki.tsx has no contribution-limit bar and validates EN/PL oki locale parity", async () => {
    assertM3v2Namespaces();

    const okiTsxPath = path.resolve(
      import.meta.dirname,
      "../../apps/web/src/features/Oki.tsx",
    );
    const source = await fs.readFile(okiTsxPath, "utf8");
    expect(source).not.toMatch(/<progress\b/i);
    expect(source).not.toMatch(/Pozostały limit wpłat/i);
    expect(source).not.toMatch(/remainingLimit|contributionLimitBar/i);
    expect(source).not.toContain("OKI Tracker");
  });
});

interface TestUser {
  readonly userId: Id;
  readonly email: string;
  readonly workspaceId: Id;
  readonly cookieHeader: string;
  readonly csrfToken: string;
}

describe("M3v2-12 · OKI accounts, taxpayer binding, classification, PIT-38 exclusion, and export/restore (PG + HTTP)", () => {
  let db: TestDatabase;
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

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;
  let outsiderD: TestUser;
  let householdWsId: Id;

  const signUp = async (name: string): Promise<TestUser> => {
    const email = `${name.toLowerCase().replace(/\s+/g, ".")}.${crypto.randomUUID().slice(0, 8)}@example.com`;
    const password = `Tr3s!${crypto.randomUUID().slice(0, 12)}`;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { email, password, name },
    });
    expect(res.statusCode).toBe(200);
    const jar = extractSetCookies(res.headers["set-cookie"]);
    const userId = (res.json() as { user: { id: string } }).user.id;
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [userId],
    );

    const wsRes = await app.inject({
      method: "GET",
      url: "/api/v1/workspaces",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(wsRes.statusCode).toBe(200);
    const wsList = wsRes.json() as {
      activeWorkspaceId: string;
      workspaces: Array<{ id: string }>;
    };
    const personalWsId = wsList.activeWorkspaceId ?? wsList.workspaces[0]!.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;
    return {
      userId,
      email,
      workspaceId: personalWsId,
      cookieHeader: toCookieHeader(jar),
      csrfToken,
    };
  };

  const writeHeaders = (
    user: TestUser,
    workspaceId: Id = householdWsId,
    idempKey = `oki-${crypto.randomUUID()}`,
  ) => ({
    origin,
    cookie: user.cookieHeader,
    "x-csrf-token": user.csrfToken,
    "x-workspace-id": workspaceId,
    "idempotency-key": idempKey,
  });

  const readHeaders = (user: TestUser, workspaceId: Id = householdWsId) => ({
    cookie: user.cookieHeader,
    "x-workspace-id": workspaceId,
  });

  beforeAll(async () => {
    db = await createTestDatabase();
    const freshUrl = await db.createFreshDatabase();
    await migrate({ connectionString: freshUrl });

    const appUrl = await db.createRestrictedLoginUrl(
      ["tresorium_app"],
      freshUrl,
    );
    const workerUrl = await db.createRestrictedLoginUrl(
      ["tresorium_worker"],
      freshUrl,
    );
    const bootstrapUrl = await db.createRestrictedLoginUrl(
      ["tresorium_bootstrap"],
      freshUrl,
    );
    const authUrl = await db.createRestrictedLoginUrl(
      ["tresorium_auth"],
      freshUrl,
    );
    const auditUrl = await db.createRestrictedLoginUrl(
      ["tresorium_audit"],
      freshUrl,
    );

    adminPool = db.createPool(freshUrl);
    appPool = db.createPool(appUrl);
    workerPool = db.createPool(workerUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    authPool = db.createPool(authUrl);
    auditPool = db.createPool(auditUrl);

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

    ownerA = await signUp("Owner Alpha");
    memberB = await signUp("Member Beta");
    viewerC = await signUp("Viewer Gamma");
    outsiderD = await signUp("Outsider Delta");

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "OKI Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    householdWsId = hh.workspace.id;

    const ownerCtx: Ctx = {
      workspace_id: householdWsId,
      user_id: ownerA.userId,
      role: "owner",
    };
    const invBToken = await invite(ownerCtx, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, invBToken, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const invCToken = await invite(ownerCtx, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerC.userId, invCToken, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    // Enable investments_net_worth + country_packs + household on household workspace
    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(ownerA),
      payload: {
        enabledModules: ["investments_net_worth", "country_packs", "household"],
      },
    });
    expect(modRes.statusCode).toBe(200);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("enforces taxpayer binding (missing -> 422, foreign -> 404, shared requires explicit confirmation, two OKI portfolios per taxpayer -> 201) and blocks historical wrapper regime switches", async () => {
    // 1. Missing OKI config -> 422
    const noConfigRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Invalid OKI No Config",
        taxWrapper: "oki",
        currency: "PLN",
        visibility: "private",
      },
    });
    expect(noConfigRes.statusCode).toBe(422);

    // 2. Missing taxpayerId -> 422
    const noTaxpayerRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Invalid OKI No Taxpayer",
        taxWrapper: "oki",
        currency: "PLN",
        visibility: "shared",
        oki: {
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: "2027-01-02",
          taxpayerConfirmed: true,
        },
      },
    });
    expect(noTaxpayerRes.statusCode).toBe(422);

    // 3. Shared OKI without explicit confirmation (attempting implicit owner_user_id assignment) -> 422
    const unconfirmedSharedRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Unconfirmed Shared OKI",
        taxWrapper: "oki",
        currency: "PLN",
        visibility: "shared",
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: false,
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: "2027-01-02",
        },
      },
    });
    expect(unconfirmedSharedRes.statusCode).toBe(422);

    // 4. Foreign / non-member taxpayer -> 404 (not leaked or created)
    const foreignTaxpayerRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Foreign Taxpayer OKI",
        taxWrapper: "oki",
        currency: "PLN",
        visibility: "shared",
        oki: {
          taxpayerId: outsiderD.userId,
          taxpayerConfirmed: true,
          institutionName: "mBank eMakler",
          accountForm: "brokerage",
          openedOn: "2027-01-02",
        },
      },
    });
    expect(foreignTaxpayerRes.statusCode).toBe(404);

    // 5. Private OKI assigned to another member of the same workspace -> 422
    const wrongPrivateTaxpayerRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Wrong Private OKI",
        taxWrapper: "oki",
        currency: "PLN",
        visibility: "private",
        oki: {
          taxpayerId: memberB.userId,
          taxpayerConfirmed: true,
          institutionName: "BOSSA",
          accountForm: "brokerage",
          openedOn: "2027-01-02",
        },
      },
    });
    expect(wrongPrivateTaxpayerRes.statusCode).toBe(422);

    // 6. Fund exception without evidence -> 422
    const missingFundProofRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Fund Exception Missing Proof",
        taxWrapper: "oki",
        currency: "PLN",
        visibility: "private",
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "TFI Example",
          accountForm: "investment_fund",
          openedOn: "2027-01-02",
          fundException: true,
        },
      },
    });
    expect(missingFundProofRes.statusCode).toBe(422);

    // 7. Two OKI portfolios belonging to the SAME taxpayer (Owner A) -> BOTH 201!
    const okiA1Res = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Owner A OKI Brokerage",
        taxWrapper: "oki",
        assetClass: "etf",
        currency: "PLN",
        visibility: "private",
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: "2027-01-02",
        },
      },
    });
    expect(okiA1Res.statusCode).toBe(201);
    const okiA1 = okiA1Res.json() as {
      portfolio: {
        id: Id;
        taxWrapper: string;
        revision: string;
        oki: { id: Id; taxpayerId: Id; institutionName: string };
      };
    };
    expect(okiA1.portfolio.taxWrapper).toBe("oki");
    expect(okiA1.portfolio.oki.taxpayerId).toBe(ownerA.userId);

    const okiA2Res = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Owner A OKI Bonds",
        taxWrapper: "oki",
        assetClass: "bond",
        currency: "PLN",
        visibility: "shared",
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "PKO TFI",
          accountForm: "investment_fund",
          openedOn: "2027-01-05",
          fundException: true,
          fundExceptionBasis: "art. 23 ust. 5 ustawy o OKI",
          fundExceptionSource: "Regulamin funduszu OKI 2027",
        },
      },
    });
    expect(okiA2Res.statusCode).toBe(201);
    const okiA2 = okiA2Res.json() as {
      portfolio: {
        id: Id;
        taxWrapper: string;
        revision: string;
        oki: { id: Id; taxpayerId: Id; fundException: boolean };
      };
    };
    expect(okiA2.portfolio.oki.taxpayerId).toBe(ownerA.userId);
    expect(okiA2.portfolio.oki.fundException).toBe(true);

    // 8. Shared OKI explicitly bound & confirmed to Member B (different from shared scope owner_user_id = Owner A)
    const sharedOkiBRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Spouse B Shared OKI",
        taxWrapper: "oki",
        assetClass: "etf",
        currency: "PLN",
        visibility: "shared",
        oki: {
          taxpayerId: memberB.userId,
          taxpayerConfirmed: true,
          institutionName: "BOSSA",
          accountForm: "brokerage",
          openedOn: "2027-01-10",
        },
      },
    });
    expect(sharedOkiBRes.statusCode).toBe(201);
    const sharedOkiB = sharedOkiBRes.json() as {
      portfolio: {
        id: Id;
        ownerUserId: Id;
        oki: { id: Id; taxpayerId: Id; taxpayerConfirmed: boolean };
      };
    };
    expect(sharedOkiB.portfolio.ownerUserId).toBe(ownerA.userId);
    expect(sharedOkiB.portfolio.oki.taxpayerId).toBe(memberB.userId);
    expect(sharedOkiB.portfolio.oki.taxpayerConfirmed).toBe(true);

    // 9. Attempting to switch historical taxWrapper out of OKI via PATCH -> 409
    const switchOutRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/portfolios/${okiA1.portfolio.id}`,
      headers: writeHeaders(ownerA),
      payload: {
        revision: okiA1.portfolio.revision,
        taxWrapper: "taxable",
      },
    });
    expect(switchOutRes.statusCode).toBe(409);

    // 10. Attempting to switch an ordinary taxable portfolio into OKI via PATCH -> 409
    const taxableRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Ordinary Taxable",
        taxWrapper: "taxable",
        currency: "PLN",
        visibility: "private",
      },
    });
    expect(taxableRes.statusCode).toBe(201);
    const taxablePf = (
      taxableRes.json() as { portfolio: { id: Id; revision: string } }
    ).portfolio;

    const switchInRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/portfolios/${taxablePf.id}`,
      headers: writeHeaders(ownerA),
      payload: {
        revision: taxablePf.revision,
        taxWrapper: "oki",
      },
    });
    expect(switchInRes.statusCode).toBe(409);

    // 11. Attempting to change taxpayerId via PATCH /oki/accounts/:id -> 422 (immutable & rejected by strict schema)
    const mutateTaxpayerRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/oki/accounts/${sharedOkiB.portfolio.oki.id}`,
      headers: writeHeaders(ownerA),
      payload: {
        revision: "1",
        taxpayerId: ownerA.userId,
      },
    });
    expect(mutateTaxpayerRes.statusCode).toBe(422);

    // 12. Deferred DB consistency check: raw INSERT of portfolios(tax_wrapper='oki') without oki_accounts fails on commit!
    await expect(
      withScope(
        { workspace_id: householdWsId, user_id: ownerA.userId, role: "owner" },
        async (tx) => {
          const scopeRes = await tx.client.query<{ id: string }>(
            `SELECT id FROM public.scopes
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND visibility = 'private'
               AND owner_user_id = app_rls.ctx_user_id()
             LIMIT 1`,
          );
          await tx.client.query(
            `INSERT INTO public.portfolios (
               workspace_id, scope_id, owner_user_id, visibility,
               name, tax_wrapper, asset_class, currency
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'Orphan OKI', 'oki', 'mixed', 'PLN')`,
            [householdWsId, scopeRes.rows[0]!.id, ownerA.userId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toThrow();
  });

  it("isolates 100000n OKI realized gain from PIT-38 from day 1, blocks taxpayer override via report params & assistant tool, and excludes OKI from retirement limits", async () => {
    // Create private OKI portfolio + private ordinary taxable portfolio for Member B
    const okiBRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(memberB),
      payload: {
        name: "Member B Private OKI",
        taxWrapper: "oki",
        assetClass: "etf",
        currency: "PLN",
        visibility: "private",
        oki: {
          taxpayerId: memberB.userId,
          taxpayerConfirmed: true,
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: "2027-01-02",
        },
      },
    });
    expect(okiBRes.statusCode).toBe(201);
    const okiBId = (okiBRes.json() as { portfolio: { id: Id } }).portfolio.id;

    const sharedOkiARes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Owner A Shared OKI for Override Test",
        taxWrapper: "oki",
        assetClass: "etf",
        currency: "PLN",
        visibility: "shared",
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: "2027-01-02",
        },
      },
    });
    expect(sharedOkiARes.statusCode).toBe(201);
    const sharedOkiAId = (sharedOkiARes.json() as { portfolio: { id: Id } })
      .portfolio.id;

    // Upsert an ETF instrument
    const instRes = await app.inject({
      method: "POST",
      url: "/api/v1/instruments",
      headers: writeHeaders(memberB),
      payload: {
        symbol: "VWCE",
        isin: "IE00BK5BQT80",
        mic: "XETR",
        name: "Vanguard FTSE All-World UCITS ETF",
        kind: "etf",
        currency: "PLN",
      },
    });
    expect(instRes.statusCode).toBe(201);
    const etfId = (instRes.json() as { instrument: { id: Id } }).instrument.id;

    // Record buy 200000n + sell 300000n -> 100000n realized gain inside Member B's OKI
    const buyRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(memberB),
      payload: {
        portfolioId: okiBId,
        instrumentId: etfId,
        kind: "buy",
        occurredAt: "2027-02-01T10:00:00.000Z",
        taxDay: "2027-02-01",
        quantity: { atoms: "1000000000", scale: 8 },
        gross: { minor: "200000", currency: "PLN" },
      },
    });
    expect(buyRes.statusCode).toBe(201);

    const sellRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(memberB),
      payload: {
        portfolioId: okiBId,
        instrumentId: etfId,
        kind: "sell",
        occurredAt: "2027-05-01T10:00:00.000Z",
        taxDay: "2027-05-01",
        quantity: { atoms: "1000000000", scale: 8 },
        gross: { minor: "300000", currency: "PLN" },
      },
    });
    expect(sellRes.statusCode).toBe(201);

    // Even BEFORE lot recompute (day 1!), PIT-38 MUST report 0n gain & 0n tax for Member B!
    const pitDay1Res = await app.inject({
      method: "GET",
      url: "/api/v1/tax/pit38?year=2027",
      headers: readHeaders(memberB),
    });
    expect(pitDay1Res.statusCode).toBe(200);
    const pitDay1 = pitDay1Res.json() as {
      report: {
        proceedsMinor: string | null;
        gainMinor: string | null;
        estimateMinor: string | null;
        totalEstimateMinor: string | null;
        exclusions: Array<{
          accountId: string | null;
          reason: string;
          taxWrapper: string | null;
          isolatedGainPlnMinor: string | null;
        }>;
      };
    };
    expect(pitDay1.report.proceedsMinor).toBe("0");
    expect(pitDay1.report.gainMinor).toBe("0");
    expect(pitDay1.report.estimateMinor).toBe("0");
    expect(pitDay1.report.totalEstimateMinor).toBe("0");
    expect(pitDay1.report.exclusions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accountId: okiBId,
          reason: "OKI_REGIME",
          taxWrapper: "oki",
          isolatedGainPlnMinor: "100000",
        }),
      ]),
    );

    // Recompute lots on OKI -> still 0n PIT-38 estimate
    const recomputeRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${okiBId}/lots/recompute`,
      headers: writeHeaders(memberB),
      payload: {},
    });
    expect(recomputeRes.statusCode).toBe(200);
    const recomputeJson = recomputeRes.json() as {
      summary: { realizedGainPln: string | null; estimatedPitTaxPln: string | null };
    };
    expect(recomputeJson.summary.realizedGainPln).toBe("100000");
    expect(recomputeJson.summary.estimatedPitTaxPln).toBe("0");

    // Blocking manual taxpayer override via report query parameters!
    const overrideAssignedRes = await app.inject({
      method: "GET",
      url: `/api/v1/tax/pit38?year=2027&assignedSharedPortfolioIds=${sharedOkiAId}`,
      headers: readHeaders(memberB),
    });
    expect(overrideAssignedRes.statusCode).toBe(422);

    const overrideExportRes = await app.inject({
      method: "GET",
      url: `/api/v1/tax/pit38/export?year=2027&format=json&assignedSharedPortfolioIds=${sharedOkiAId}`,
      headers: readHeaders(memberB),
    });
    expect(overrideExportRes.statusCode).toBe(422);

    const overrideTaxpayerParamRes = await app.inject({
      method: "GET",
      url: `/api/v1/tax/pit38?year=2027&taxpayerId=${ownerA.userId}`,
      headers: readHeaders(memberB),
    });
    expect(overrideTaxpayerParamRes.statusCode).toBe(422);

    const overrideOkiListParamRes = await app.inject({
      method: "GET",
      url: `/api/v1/oki/accounts?taxpayerId=${ownerA.userId}`,
      headers: readHeaders(memberB),
    });
    expect(overrideOkiListParamRes.statusCode).toBe(422);

    // Blocking taxpayer override via assistant/MCP estimate_pit38 tool!
    await expect(
      executeReadonlyAiTool(
        appPool,
        {
          workspace_id: householdWsId,
          user_id: memberB.userId,
          role: "member",
        },
        "estimate_pit38",
        {
          year: 2027,
          assignedSharedPortfolioIds: [sharedOkiAId],
        },
      ),
    ).rejects.toBeInstanceOf(ValidationError);

    // Retirement limits MUST NOT list OKI portfolios and MUST reject contributions to OKI!
    const retLimitsRes = await app.inject({
      method: "GET",
      url: "/api/v1/retirement/limits?year=2027",
      headers: readHeaders(memberB),
    });
    expect(retLimitsRes.statusCode).toBe(200);
    const retBody = retLimitsRes.json() as {
      portfolios: Array<{ id: string; taxWrapper: string }>;
    };
    expect(retBody.portfolios.some((p) => p.taxWrapper === "oki")).toBe(false);

    const contribToOkiRes = await app.inject({
      method: "POST",
      url: "/api/v1/retirement/contributions",
      headers: writeHeaders(memberB),
      payload: {
        kind: "ike",
        year: 2027,
        employmentProfile: "employee",
        party: "self",
        paidMinor: "10000",
        currency: "PLN",
        occurredOn: "2027-02-01",
        portfolioId: okiBId,
        visibility: "private",
      },
    });
    expect(contribToOkiRes.statusCode).toBe(422);
  });

  it("handles PUT /api/v1/oki/:id/classification (art. 26 evidence, conflicts -> unclassified, viewer -> 403, foreign/private -> 404) and export/restore round-trip", async () => {
    // Create private OKI for Owner A + instrument + bond position
    const okiRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Owner A Classification OKI",
        taxWrapper: "oki",
        assetClass: "mixed",
        currency: "PLN",
        visibility: "private",
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "mBank eMakler",
          accountForm: "brokerage",
          openedOn: "2027-01-02",
        },
      },
    });
    expect(okiRes.statusCode).toBe(201);
    const okiPortfolio = (
      okiRes.json() as { portfolio: { id: Id; oki: { id: Id } } }
    ).portfolio;

    const instRes = await app.inject({
      method: "POST",
      url: "/api/v1/instruments",
      headers: writeHeaders(ownerA),
      payload: {
        symbol: "BETAETF",
        isin: "PLBTETF00017",
        mic: "XWAR",
        name: "Beta ETF WIG20TR",
        kind: "etf",
        currency: "PLN",
      },
    });
    expect(instRes.statusCode).toBe(201);
    const instId = (instRes.json() as { instrument: { id: Id } }).instrument.id;

    // 1. Confirmed classification WITHOUT art. 26 legal basis -> 422
    const badBasisRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.oki.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "instrument", instrumentId: instId },
        group: "investment",
        article: "ETF automatic assumption",
        source: "broker_label",
        validFrom: "2027-01-01",
        validTo: null,
        confirmed: true,
      },
    });
    expect(badBasisRes.statusCode).toBe(422);

    // 2. Unconfirmed classification -> stored, effectiveGroup === 'unclassified'
    const unconfRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.oki.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "instrument", instrumentId: instId },
        group: "investment",
        article: "art. 26 ust. 1 pkt 2",
        source: "draft_note",
        validFrom: "2027-01-01",
        validTo: "2027-12-31",
        confirmed: false,
      },
    });
    expect(unconfRes.statusCode).toBe(200);
    const unconfBody = unconfRes.json() as {
      effectiveGroup: OkiGroup;
      conflict: boolean;
    };
    expect(unconfBody.effectiveGroup).toBe("unclassified");
    expect(unconfBody.conflict).toBe(false);

    // 3. Valid confirmed art. 26 classification -> effectiveGroup === 'investment'
    const confRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.oki.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "instrument", instrumentId: instId },
        group: "investment",
        article: "art. 26 ust. 1 pkt 2",
        source: "issuer_kid_2027",
        validFrom: "2027-01-01",
        validTo: "2027-12-31",
        confirmed: true,
      },
    });
    expect(confRes.statusCode).toBe(200);
    const confBody = confRes.json() as {
      effectiveGroup: OkiGroup;
      conflict: boolean;
    };
    expect(confBody.effectiveGroup).toBe("investment");
    expect(confBody.conflict).toBe(false);

    // 4. Conflicting confirmed classification from another source -> effectiveGroup === 'unclassified' & conflict === true!
    const conflictRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.oki.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "instrument", instrumentId: instId },
        group: "non_exempt",
        article: "art. 26 ust. 4",
        source: "broker_errata",
        validFrom: "2027-01-01",
        validTo: "2027-12-31",
        confirmed: true,
      },
    });
    expect(conflictRes.statusCode).toBe(200);
    const conflictBody = conflictRes.json() as {
      effectiveGroup: OkiGroup;
      conflict: boolean;
    };
    expect(conflictBody.effectiveGroup).toBe("unclassified");
    expect(conflictBody.conflict).toBe(true);

    // 5. Resolve conflict with replaceExisting: true -> clean 'investment'
    const resolveRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.oki.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "instrument", instrumentId: instId },
        group: "investment",
        article: "art. 26 ust. 1 pkt 2",
        source: "verified_prospectus_2027",
        validFrom: "2027-01-01",
        validTo: "2027-12-31",
        confirmed: true,
        replaceExisting: true,
      },
    });
    expect(resolveRes.statusCode).toBe(200);
    const resolveBody = resolveRes.json() as {
      effectiveGroup: OkiGroup;
      conflict: boolean;
    };
    expect(resolveBody.effectiveGroup).toBe("investment");
    expect(resolveBody.conflict).toBe(false);

    // 6. Cash kind classification (savings under art. 26 ust. 1 pkt 1)
    const cashRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "cash", cashKind: "pln_cash" },
        group: "savings",
        article: "art. 26 ust. 1 pkt 1",
        source: "bank_terms_2027",
        validFrom: "2027-01-01",
        validTo: null,
        confirmed: true,
      },
    });
    expect(cashRes.statusCode).toBe(200);
    expect((cashRes.json() as { effectiveGroup: OkiGroup }).effectiveGroup).toBe(
      "savings",
    );

    // 6a. Existing classificationId optimistic revision lock (409) & immutable target guard (422)
    const cashJson = cashRes.json() as {
      classification: { id: Id; revision: string };
      effectiveGroup: OkiGroup;
    };
    const staleRevRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        classificationId: cashJson.classification.id,
        revision: "999",
        target: { kind: "cash", cashKind: "pln_cash" },
        group: "savings",
        article: "art. 26 ust. 1 pkt 1",
        source: "bank_terms_2027_v2",
        validFrom: "2027-01-01",
        validTo: null,
        confirmed: true,
      },
    });
    expect(staleRevRes.statusCode).toBe(409);

    const mutateTargetRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        classificationId: cashJson.classification.id,
        revision: cashJson.classification.revision,
        target: { kind: "cash", cashKind: "foreign_cash" },
        group: "savings",
        article: "art. 26 ust. 1 pkt 1",
        source: "bank_terms_2027_v2",
        validFrom: "2027-01-01",
        validTo: null,
        confirmed: true,
      },
    });
    expect(mutateTargetRes.statusCode).toBe(422);

    const validUpdateClsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        classificationId: cashJson.classification.id,
        revision: cashJson.classification.revision,
        target: { kind: "cash", cashKind: "pln_cash" },
        group: "savings",
        article: "art. 26 ust. 1 pkt 1",
        source: "bank_terms_2027_updated",
        validFrom: "2027-01-01",
        validTo: null,
        confirmed: true,
      },
    });
    expect(validUpdateClsRes.statusCode).toBe(200);
    expect(
      (validUpdateClsRes.json() as { classification: { revision: string } })
        .classification.revision,
    ).toBe("2");

    // 6b. Bond position classification inside OKI + rejection of standalone (NULL portfolio) and foreign-portfolio bonds + DB reparenting guard
    const okiBondRes = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/positions",
      headers: writeHeaders(ownerA),
      payload: {
        series: "TOS0429",
        units: 10,
        boughtOn: "2026-04-15",
        portfolioId: okiPortfolio.id,
        visibility: "private",
      },
    });
    expect(okiBondRes.statusCode).toBe(201);
    const okiBondId = (okiBondRes.json() as { position: { id: Id } }).position.id;

    const otherTaxableRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Owner A Separate Bond Portfolio",
        taxWrapper: "taxable",
        assetClass: "bond",
        currency: "PLN",
        visibility: "private",
      },
    });
    expect(otherTaxableRes.statusCode).toBe(201);
    const otherTaxableId = (otherTaxableRes.json() as { portfolio: { id: Id } })
      .portfolio.id;

    const otherBondRes = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/positions",
      headers: writeHeaders(ownerA),
      payload: {
        series: "TOS0429",
        units: 5,
        boughtOn: "2026-04-15",
        portfolioId: otherTaxableId,
        visibility: "private",
      },
    });
    expect(otherBondRes.statusCode).toBe(201);
    const otherBondId = (otherBondRes.json() as { position: { id: Id } })
      .position.id;

    // Classifying bond from another portfolio under this OKI -> 422
    const wrongBondClsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.oki.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "bond_position", bondPositionId: otherBondId },
        group: "savings",
        article: "art. 26 ust. 1 pkt 1",
        source: "mf_letter",
        validFrom: "2027-01-01",
        validTo: null,
        confirmed: true,
      },
    });
    expect(wrongBondClsRes.statusCode).toBe(422);

    // Standalone bond position (portfolioId: null) MUST be rejected under OKI -> 422
    const standaloneBondRes = await app.inject({
      method: "POST",
      url: "/api/v1/bonds/positions",
      headers: writeHeaders(ownerA),
      payload: {
        series: "TOS0429",
        units: 3,
        boughtOn: "2026-04-15",
        portfolioId: null,
        visibility: "private",
      },
    });
    expect(standaloneBondRes.statusCode).toBe(201);
    const standaloneBondId = (
      standaloneBondRes.json() as { position: { id: Id } }
    ).position.id;

    const standaloneBondClsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.oki.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "bond_position", bondPositionId: standaloneBondId },
        group: "savings",
        article: "art. 26 ust. 1 pkt 1",
        source: "mf_letter",
        validFrom: "2027-01-01",
        validTo: null,
        confirmed: true,
      },
    });
    expect(standaloneBondClsRes.statusCode).toBe(422);

    // Classifying bond inside this OKI -> 200 savings
    const okiBondClsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.oki.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "bond_position", bondPositionId: okiBondId },
        group: "savings",
        article: "art. 26 ust. 1 pkt 1",
        source: "mf_treasury_letter_2026",
        validFrom: "2027-01-01",
        validTo: null,
        confirmed: true,
      },
    });
    expect(okiBondClsRes.statusCode).toBe(200);
    expect(
      (okiBondClsRes.json() as { effectiveGroup: OkiGroup }).effectiveGroup,
    ).toBe("savings");

    // DB trigger prevents detaching or reparenting a bond_position referenced by oki_classifications
    await expect(
      withScope(
        { workspace_id: householdWsId, user_id: ownerA.userId, role: "owner" },
        async (tx) => {
          await tx.client.query(
            `UPDATE public.bond_positions SET portfolio_id = NULL WHERE id = $1::uuid`,
            [okiBondId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      withScope(
        { workspace_id: householdWsId, user_id: ownerA.userId, role: "owner" },
        async (tx) => {
          await tx.client.query(
            `UPDATE public.bond_positions SET portfolio_id = $2::uuid WHERE id = $1::uuid`,
            [okiBondId, otherTaxableId],
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // 6c. Broker CSV import into OKI portfolio NEVER auto-classifies imported ETF
    const csvContent = [
      "occurred_at,tax_day,kind,symbol,isin,mic,name,instrument_kind,quantity,price,gross,fee,currency,external_id",
      "2027-03-10T10:00:00Z,2027-03-12,buy,CSPX,IE00B5BMR087,XETR,iShares Core S&P 500 UCITS ETF,etf,2,500.00,1000.00,0.00,PLN,OKI-IMP-1",
    ].join("\n");
    const fileBase64 = Buffer.from(csvContent, "utf8").toString("base64");
    const previewRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${okiPortfolio.id}/broker-import/preview`,
      headers: writeHeaders(ownerA),
      payload: {
        broker: "generic",
        fileBase64,
        encoding: "utf-8",
        delimiter: ",",
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as { previewDigest: string };

    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${okiPortfolio.id}/broker-import/commit`,
      headers: writeHeaders(ownerA),
      payload: {
        broker: "generic",
        fileBase64,
        encoding: "utf-8",
        delimiter: ",",
        previewDigest: previewBody.previewDigest,
      },
    });
    expect(commitRes.statusCode).toBe(200);

    const detailAfterImportRes = await app.inject({
      method: "GET",
      url: `/api/v1/oki/accounts/${okiPortfolio.oki.id}?asOf=2027-06-15`,
      headers: readHeaders(ownerA),
    });
    expect(detailAfterImportRes.statusCode).toBe(200);
    const detailAfterImport = detailAfterImportRes.json() as {
      account: {
        effectiveTargets: Array<{
          targetKind: string;
          instrumentSymbol: string | null;
          effectiveGroup: OkiGroup;
        }>;
      };
    };
    const cspxTarget = detailAfterImport.account.effectiveTargets.find(
      (t) => t.instrumentSymbol === "CSPX",
    );
    expect(cspxTarget).toBeDefined();
    expect(cspxTarget!.effectiveGroup).toBe("unclassified");

    // 7. Viewer forbidden -> 403
    const viewerPutRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.oki.id}/classification`,
      headers: writeHeaders(viewerC),
      payload: {
        target: { kind: "cash", cashKind: "pln_cash" },
        group: "savings",
        article: "art. 26 ust. 1 pkt 1",
        source: "viewer_attempt",
        validFrom: "2027-01-01",
        validTo: null,
        confirmed: true,
      },
    });
    expect(viewerPutRes.statusCode).toBe(403);

    // 8. Private scope isolation: Member B attempting GET or PUT on Owner A's private OKI -> 404
    const memberGetPrivate = await app.inject({
      method: "GET",
      url: `/api/v1/oki/accounts/${okiPortfolio.oki.id}`,
      headers: readHeaders(memberB),
    });
    expect(memberGetPrivate.statusCode).toBe(404);

    const memberPutPrivate = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPortfolio.oki.id}/classification`,
      headers: writeHeaders(memberB),
      payload: {
        target: { kind: "cash", cashKind: "pln_cash" },
        group: "savings",
        article: "art. 26 ust. 1 pkt 1",
        source: "cross_user_attempt",
        validFrom: "2027-01-01",
        validTo: null,
        confirmed: true,
      },
    });
    expect(memberPutPrivate.statusCode).toBe(404);

    // 8b. Cross-workspace outsider D (in own PL workspace with modules enabled) querying Owner A's OKI -> 404
    const outsiderModRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(outsiderD, outsiderD.workspaceId),
      payload: {
        enabledModules: ["investments_net_worth", "country_packs"],
      },
    });
    expect(outsiderModRes.statusCode).toBe(200);
    const outsiderGetRes = await app.inject({
      method: "GET",
      url: `/api/v1/oki/accounts/${okiPortfolio.oki.id}`,
      headers: readHeaders(outsiderD, outsiderD.workspaceId),
    });
    expect(outsiderGetRes.statusCode).toBe(404);

    // 8c. Module gate & country gate: workspace without country_packs -> 403; non-PL workspace -> 422
    const deHh = await createHouseholdWorkspace(
      outsiderD.userId,
      {
        name: "DE Workspace",
        baseCurrency: "EUR",
        timezone: "Europe/Berlin",
        country: "DE",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const deNoModuleRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/accounts",
      headers: readHeaders(outsiderD, deHh.workspace.id),
    });
    expect(deNoModuleRes.statusCode).toBe(403);

    const deEnableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(outsiderD, deHh.workspace.id),
      payload: {
        enabledModules: ["investments_net_worth", "country_packs"],
      },
    });
    expect(deEnableRes.statusCode).toBe(200);

    const deCountryGateRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/accounts",
      headers: readHeaders(outsiderD, deHh.workspace.id),
    });
    expect(deCountryGateRes.statusCode).toBe(422);

    // 9. Export & Restore round-trip preserving oki_accounts & oki_classifications (and isolating private scopes!)
    const ownerCtx: Ctx = {
      workspace_id: householdWsId,
      user_id: ownerA.userId,
      role: "owner",
    };
    const zipBytes = await collectAsyncIterable(
      exportAll(ownerCtx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
      }),
    );

    // Restore into a fresh household workspace where BOTH Owner A and Member B are active members
    const targetHh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Restored OKI Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const targetOwnerCtx: Ctx = {
      workspace_id: targetHh.workspace.id,
      user_id: ownerA.userId,
      role: "owner",
    };
    const invTargetBToken = await invite(
      targetOwnerCtx,
      memberB.email,
      "member",
      { pool: appPool, auditDb: auditPool },
    );
    await acceptInvite(memberB.userId, invTargetBToken, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const plan = await planRestore(targetOwnerCtx, zipBytes, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: true,
    });
    expect(plan.counts.oki_accounts).toBeGreaterThanOrEqual(4);
    expect(plan.counts.oki_classifications).toBeGreaterThanOrEqual(2);

    await withScope(
      targetOwnerCtx,
      async (tx) => {
        await restoreArchive(tx, targetOwnerCtx, zipBytes, plan.digest, {
          includePrivate: true,
          includeShared: true,
          keyring,
        });
      },
      { pool: appPool },
    );

    // Verify restored OKI accounts & classifications exist with fresh UUIDs and preserved taxpayers!
    const restoredAccountsRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/accounts",
      headers: readHeaders(ownerA, targetHh.workspace.id),
    });
    expect(restoredAccountsRes.statusCode).toBe(200);
    const restored = restoredAccountsRes.json() as {
      accounts: Array<{
        id: Id;
        portfolioId: Id;
        taxpayerId: Id;
        institutionName: string;
        classifications: Array<{
          okiGroup: OkiGroup;
          article: string | null;
          cashKind: string | null;
          instrumentId: string | null;
        }>;
      }>;
    };
    expect(restored.accounts.length).toBeGreaterThanOrEqual(4);
    // Member B's private OKI from source MUST NOT have been exported into Owner A's archive
    expect(
      restored.accounts.some(
        (a) => a.institutionName === "XTB" && a.taxpayerId === memberB.userId,
      ),
    ).toBe(false);
    // Shared OKI belonging to Member B preserved its taxpayerId === memberB.userId!
    expect(
      restored.accounts.some(
        (a) => a.institutionName === "BOSSA" && a.taxpayerId === memberB.userId,
      ),
    ).toBe(true);
    // Restored mBank OKI has remapped IDs and preserved classifications
    const restoredMbank = restored.accounts.find(
      (a) => a.institutionName === "mBank eMakler",
    );
    expect(restoredMbank).toBeDefined();
    expect(restoredMbank!.id).not.toBe(okiPortfolio.oki.id);
    expect(restoredMbank!.portfolioId).not.toBe(okiPortfolio.id);
    expect(restoredMbank!.classifications).toHaveLength(3);
    expect(
      restoredMbank!.classifications.some(
        (c) => c.cashKind === "pln_cash" && c.okiGroup === "savings",
      ),
    ).toBe(true);
    expect(
      restoredMbank!.classifications.some(
        (c) => c.instrumentId !== null && c.okiGroup === "investment",
      ),
    ).toBe(true);
    expect(
      restoredMbank!.classifications.some(
        (c) =>
          (c as { bondPositionId?: string | null }).bondPositionId !== null &&
          c.okiGroup === "savings",
      ),
    ).toBe(true);

    // 10. Restore taxpayer security regression tests (Critical #1):
    const computePlanDigest = (
      archive: Uint8Array,
      allowPrivate: boolean,
      allowShared: boolean,
    ): string => {
      const archiveSha = crypto.createHash("sha256").update(archive).digest("hex");
      return crypto
        .createHash("sha256")
        .update(
          `tresorium-restore-plan-v1:${archiveSha}:private=${allowPrivate ? "1" : "0"}:shared=${allowShared ? "1" : "0"}`,
        )
        .digest("hex");
    };

    // 10a. Archive with Owner A private OKI + Member B shared OKI restored into workspace WITHOUT Member B
    // MUST be rejected with ARCHIVE_OKI_TAXPAYER_MISMATCH in BOTH planRestore AND restoreArchive!
    const missingMemberHh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Missing Spouse OKI Target",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const missingMemberCtx: Ctx = {
      workspace_id: missingMemberHh.workspace.id,
      user_id: ownerA.userId,
      role: "owner",
    };

    await expect(
      planRestore(missingMemberCtx, zipBytes, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        includePrivate: true,
        includeShared: true,
      }),
    ).rejects.toMatchObject({ code: "ARCHIVE_OKI_TAXPAYER_MISMATCH" });

    await expect(
      withScope(
        missingMemberCtx,
        async (tx) => {
          await restoreArchive(
            tx,
            missingMemberCtx,
            zipBytes,
            computePlanDigest(zipBytes, true, true),
            {
              includePrivate: true,
              includeShared: true,
              keyring,
            },
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "ARCHIVE_OKI_TAXPAYER_MISMATCH" });

    // 10b. Shared OKI with REVOKED taxpayer in target workspace (and shared-only archive for non-member)
    // MUST be rejected with ARCHIVE_OKI_TAXPAYER_MISMATCH rather than reassigned to ctx.user_id!
    const revokedMemberHh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Revoked Spouse OKI Target",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const revokedMemberCtx: Ctx = {
      workspace_id: revokedMemberHh.workspace.id,
      user_id: ownerA.userId,
      role: "owner",
    };
    const invRevokeB = await invite(revokedMemberCtx, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, invRevokeB, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });
    // Revoke Member B in target workspace
    await adminPool.query(
      `UPDATE public.memberships SET status = 'revoked', epoch = epoch + 1
       WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
      [revokedMemberHh.workspace.id, memberB.userId],
    );

    const sharedOnlyZip = await collectAsyncIterable(
      exportAll(ownerCtx, {
        view: "ours",
        pool: appPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
      }),
    );

    await expect(
      planRestore(revokedMemberCtx, sharedOnlyZip, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        includePrivate: false,
        includeShared: true,
      }),
    ).rejects.toMatchObject({ code: "ARCHIVE_OKI_TAXPAYER_MISMATCH" });

    await expect(
      withScope(
        revokedMemberCtx,
        async (tx) => {
          await restoreArchive(
            tx,
            revokedMemberCtx,
            sharedOnlyZip,
            computePlanDigest(sharedOnlyZip, false, true),
            {
              includePrivate: false,
              includeShared: true,
              keyring,
            },
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "ARCHIVE_OKI_TAXPAYER_MISMATCH" });

    // 10c. Legitimate single-owner archive (single source taxpayer === sole private owner across both private & shared OKI)
    // restored into a fresh single-user workspace with a brand-new user UUID -> succeeds cleanly!
    const soloSourceUser = await signUp("Solo Source");
    const soloFreshUser = await signUp("Solo Disaster Recovery");
    const soloSourceHh = await createHouseholdWorkspace(
      soloSourceUser.userId,
      {
        name: "Solo OKI Source",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const soloModRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(soloSourceUser, soloSourceHh.workspace.id),
      payload: {
        enabledModules: ["investments_net_worth", "country_packs"],
      },
    });
    expect(soloModRes.statusCode).toBe(200);

    const soloPrivOkiRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(soloSourceUser, soloSourceHh.workspace.id),
      payload: {
        name: "Solo Private OKI",
        taxWrapper: "oki",
        assetClass: "etf",
        currency: "PLN",
        visibility: "private",
        oki: {
          taxpayerId: soloSourceUser.userId,
          taxpayerConfirmed: true,
          institutionName: "XTB Solo Priv",
          accountForm: "brokerage",
          openedOn: "2027-01-02",
        },
      },
    });
    expect(soloPrivOkiRes.statusCode).toBe(201);

    const soloSharedOkiRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(soloSourceUser, soloSourceHh.workspace.id),
      payload: {
        name: "Solo Shared OKI",
        taxWrapper: "oki",
        assetClass: "bond",
        currency: "PLN",
        visibility: "shared",
        oki: {
          taxpayerId: soloSourceUser.userId,
          taxpayerConfirmed: true,
          institutionName: "PKO Solo Shared",
          accountForm: "treasury_bonds",
          openedOn: "2027-01-05",
        },
      },
    });
    expect(soloSharedOkiRes.statusCode).toBe(201);

    const soloZip = await collectAsyncIterable(
      exportAll(
        {
          workspace_id: soloSourceHh.workspace.id,
          user_id: soloSourceUser.userId,
          role: "owner",
        },
        {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          auditDb: auditPool,
          keyring,
        },
      ),
    );

    const soloTargetHh = await createHouseholdWorkspace(
      soloFreshUser.userId,
      {
        name: "Solo Fresh Recovery",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const soloTargetCtx: Ctx = {
      workspace_id: soloTargetHh.workspace.id,
      user_id: soloFreshUser.userId,
      role: "owner",
    };

    const soloPlan = await planRestore(soloTargetCtx, soloZip, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: true,
    });
    expect(soloPlan.counts.oki_accounts).toBe(2);

    await withScope(
      soloTargetCtx,
      async (tx) => {
        await restoreArchive(tx, soloTargetCtx, soloZip, soloPlan.digest, {
          includePrivate: true,
          includeShared: true,
          keyring,
        });
      },
      { pool: appPool },
    );

    const soloRestoredRes = await app.inject({
      method: "GET",
      url: "/api/v1/oki/accounts",
      headers: readHeaders(soloFreshUser, soloTargetHh.workspace.id),
    });
    expect(soloRestoredRes.statusCode).toBe(200);
    const soloRestored = soloRestoredRes.json() as {
      accounts: Array<{ taxpayerId: Id; institutionName: string }>;
    };
    expect(soloRestored.accounts).toHaveLength(2);
    expect(
      soloRestored.accounts.every((a) => a.taxpayerId === soloFreshUser.userId),
    ).toBe(true);
  });

  it("enforces Art. 23 ust. 5 fundException accountForm='investment_fund' and Art. 26 cash-kind classification rules across HTTP API and archive restore (I7)", async () => {
    // 1. POST /portfolios with fundException=true on brokerage / bank_deposit / treasury_bonds -> 422 INVALID_OKI_FUND_EXCEPTION
    for (const forbiddenForm of ["brokerage", "bank_deposit", "treasury_bonds"] as const) {
      const badFundRes = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: writeHeaders(ownerA),
        payload: {
          name: `Bad Fund Exception ${forbiddenForm}`,
          taxWrapper: "oki",
          assetClass: "equity",
          currency: "PLN",
          visibility: "private",
          oki: {
            taxpayerId: ownerA.userId,
            taxpayerConfirmed: true,
            institutionName: "Test Bank",
            accountForm: forbiddenForm,
            openedOn: "2027-01-01",
            fundException: true,
            fundExceptionBasis: "art. 23 ust. 5",
            fundExceptionSource: "invalid_test",
          },
        },
      });
      expect(badFundRes.statusCode).toBe(422);
      expect((badFundRes.json() as { code?: string }).code).toBe(
        "INVALID_OKI_FUND_EXCEPTION",
      );
    }

    // 2. Create a valid investment_fund OKI account with fundException=true, then verify PATCH forbids changing form to brokerage while fundException=true
    const goodFundRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "Valid Fund Exception OKI",
        taxWrapper: "oki",
        assetClass: "fund",
        currency: "PLN",
        visibility: "private",
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "TFI Valid",
          accountForm: "investment_fund",
          openedOn: "2027-01-01",
          fundException: true,
          fundExceptionBasis: "art. 23 ust. 5",
          fundExceptionSource: "Statut funduszu",
        },
      },
    });
    expect(goodFundRes.statusCode).toBe(201);
    const goodFund = (
      goodFundRes.json() as {
        portfolio: { id: Id; oki: { id: Id; revision: string } };
      }
    ).portfolio;

    const badPatchFormRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/oki/accounts/${goodFund.oki.id}`,
      headers: writeHeaders(ownerA),
      payload: {
        revision: goodFund.oki.revision,
        accountForm: "brokerage",
      },
    });
    expect(badPatchFormRes.statusCode).toBe(422);
    expect((badPatchFormRes.json() as { code?: string }).code).toBe(
      "INVALID_OKI_FUND_EXCEPTION",
    );

    // 3. Art. 26 cash-kind rules: foreign_cash/foreign_deposit cannot be 'savings' or 'investment'; pln_cash cannot be 'investment'
    for (const [cashKind, group] of [
      ["foreign_cash", "savings"],
      ["foreign_cash", "investment"],
      ["foreign_deposit", "savings"],
      ["foreign_deposit", "investment"],
      ["pln_cash", "investment"],
      ["pln_deposit", "investment"],
    ] as const) {
      const badClsRes = await app.inject({
        method: "PUT",
        url: `/api/v1/oki/${goodFund.oki.id}/classification`,
        headers: writeHeaders(ownerA),
        payload: {
          target: { kind: "cash", cashKind },
          group,
          article: "art. 26 ust. 1 pkt 1",
          source: "invalid_cash_test",
          validFrom: "2027-01-01",
          confirmed: true,
        },
      });
      expect(badClsRes.statusCode).toBe(422);
      expect((badClsRes.json() as { code?: string }).code).toBe(
        "INVALID_OKI_CASH_CLASSIFICATION",
      );
    }

    // Valid Art. 26 foreign_cash -> non_exempt succeeds
    const okForeignClsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${goodFund.oki.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "cash", cashKind: "foreign_cash" },
        group: "non_exempt",
        article: "art. 26 ust. 1 pkt 3",
        source: "oki_terms",
        validFrom: "2027-01-01",
        confirmed: true,
      },
    });
    expect(okForeignClsRes.statusCode).toBe(200);

    // 4. Tampered archive restore MUST reject invalid fund_exception on brokerage AND invalid foreign_cash -> savings!
    const cleanZip = await collectAsyncIterable(
      exportAll(
        {
          workspace_id: householdWsId,
          user_id: ownerA.userId,
          role: "owner",
        },
        {
          view: "mine",
          pool: appPool,
          bootstrapDb: bootstrapPool,
          auditDb: auditPool,
          keyring,
        },
      ),
    );

    const tamperTableInZip = async (
      zipBytes: Uint8Array,
      tableName: string,
      mutate: (rows: Array<Record<string, unknown>>) => void,
    ): Promise<Uint8Array> => {
      const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
      const entries = await reader.getEntries();
      const files = new Map<string, Uint8Array>();
      for (const entry of entries) {
        if (entry.directory || !entry.getData) continue;
        const w = new Uint8ArrayWriter();
        await entry.getData(w);
        files.set(entry.filename, await w.getData());
      }
      await reader.close();

      const tablePath = `${tableName}.json`;
      const rows = JSON.parse(
        Buffer.from(files.get(tablePath)!).toString("utf8"),
      ) as Array<Record<string, unknown>>;
      mutate(rows);
      const nextTableBytes = new Uint8Array(
        Buffer.from(JSON.stringify(rows, null, 2), "utf8"),
      );
      files.set(tablePath, nextTableBytes);

      const manifest = JSON.parse(
        Buffer.from(files.get("manifest.json")!).toString("utf8"),
      ) as {
        files: Array<{ path: string; sha256: string; bytes: number }>;
      };
      const fileEntry = manifest.files.find((f) => f.path === tablePath);
      if (fileEntry) {
        fileEntry.sha256 = crypto
          .createHash("sha256")
          .update(nextTableBytes)
          .digest("hex");
        fileEntry.bytes = nextTableBytes.byteLength;
      }
      files.set(
        "manifest.json",
        new Uint8Array(Buffer.from(JSON.stringify(manifest, null, 2), "utf8")),
      );

      const outWriter = new Uint8ArrayWriter();
      const zw = new ZipWriter(outWriter, { bufferedWrite: true });
      for (const [name, data] of files.entries()) {
        await zw.add(name, new Uint8ArrayReader(data));
      }
      await zw.close();
      return outWriter.getData();
    };

    const badFundZip = await tamperTableInZip(cleanZip, "oki_accounts", (rows) => {
      for (const r of rows) {
        if (r.fund_exception === true) {
          r.account_form = "brokerage";
        }
      }
    });

    const badCashZip = await tamperTableInZip(
      cleanZip,
      "oki_classifications",
      (rows) => {
        for (const r of rows) {
          if (r.cash_kind === "foreign_cash") {
            r.oki_group = "savings";
          }
        }
      },
    );

    const targetHh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "I7 Tamper Reject Target",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const targetCtx: Ctx = {
      workspace_id: targetHh.workspace.id,
      user_id: ownerA.userId,
      role: "owner",
    };

    await expect(
      planRestore(targetCtx, badFundZip, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        includePrivate: true,
        includeShared: false,
      }),
    ).rejects.toMatchObject({ code: "INVALID_OKI_FUND_EXCEPTION" });

    await expect(
      planRestore(targetCtx, badCashZip, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        includePrivate: true,
        includeShared: false,
      }),
    ).rejects.toMatchObject({ code: "INVALID_OKI_CASH_CLASSIFICATION" });
  });
});
