import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provision } from "../../apps/api/src/bootstrap.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  balance,
  ConflictError,
  enabled,
  type InstrumentRef,
  type Money,
  NotFoundError,
  post,
  type Qty,
  type Scope,
  setEnabledModules,
  ValidationError,
} from "../../packages/core/src/index.js";
import {
  createPortfolio,
  getPosition,
  listPortfolioPositions,
  listPortfolioTrades,
  record,
  supersedeTrade,
  type Trade,
  upsertInstrument,
  voidTrade,
} from "../../packages/core/src/wealth/trades.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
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

describe("M3-01 · Separate broker positions, event validation & cashflow deduplication", () => {
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;
  const origin = "http://localhost:3301";

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    adminPool = db.createPool(db.connectionString);

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    appPool = db.createPool(appUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    authPool = db.createPool(authUrl);
    auditPool = db.createPool(auditUrl);

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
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
  }, 60_000);

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await db?.cleanup();
  }, 60_000);

  async function signUpAndGetWorkspace(name: string) {
    const email = `m3-01-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `WealthPass!-${crypto.randomBytes(6).toString("hex")}`;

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

    const wsRes = await app.inject({
      method: "GET",
      url: "/api/v1/workspaces",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(wsRes.statusCode).toBe(200);
    const workspaceId = (wsRes.json() as { activeWorkspaceId: string })
      .activeWorkspaceId;

    return { userId, workspaceId, jar, csrfToken };
  }

  async function enableInvestmentsModule(
    user: { jar: Map<string, string>; csrfToken: string },
    workspaceId: string,
    modules: string[] = ["investments_net_worth", "household"],
  ) {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin,
        cookie: toCookieHeader(user.jar),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { enabledModules: modules },
    });
    expect(res.statusCode).toBe(200);
  }

  it("separate_broker_positions: isolates the exact same ISIN across two broker portfolios and rejects foreign scopes with 404", async () => {
    const userA = await signUpAndGetWorkspace("Broker Owner A");
    const userB = await signUpAndGetWorkspace("Foreign Owner B");

    const ctxA = {
      workspace_id: userA.workspaceId,
      user_id: userA.userId,
      role: "owner" as const,
    };
    const ctxB = {
      workspace_id: userB.workspaceId,
      user_id: userB.userId,
      role: "owner" as const,
    };

    const { portfolioAId, portfolioBId, instrumentId } = await withScope(
      ctxA,
      async (tx) => {
        const inst = await upsertInstrument(tx, {
          isin: "IE00B4L5Y983",
          mic: "XETR",
          symbol: "EUNL",
          name: "iShares Core MSCI World UCITS ETF",
          kind: "etf",
          currency: "EUR",
          scale: 8,
        });

        const pA = await createPortfolio(tx, ctxA, {
          name: "XTB ETF Account",
          taxWrapper: "taxable",
          assetClass: "etf",
          currency: "EUR",
          brokerName: "XTB",
          visibility: "private",
        });

        const pB = await createPortfolio(tx, ctxA, {
          name: "mBank IKE ETF Account",
          taxWrapper: "ike",
          assetClass: "etf",
          currency: "EUR",
          brokerName: "mBank eMakler",
          visibility: "shared",
        });

        const qty: Qty = { atoms: 100000001n, scale: 8 };
        const gross: Money = { minor: 950000n, currency: "EUR" };
        const fee: Money = { minor: 0n, currency: "EUR" };

        const event: Trade = {
          id: crypto.randomUUID(),
          portfolioId: pA.id,
          instrument: inst.id,
          kind: "buy",
          occurredAt: "2026-04-10T10:15:00.000Z",
          sequence: 1,
          taxDay: "2026-04-14",
          quantity: qty,
          gross,
          fee,
          splitRatio: null,
          externalId: "xtb-eunl-1",
        };
        const recordedId = await record(tx, event);
        expect(recordedId).toBe(event.id);

        return {
          portfolioAId: pA.id,
          portfolioBId: pB.id,
          instrumentId: inst.id,
        };
      },
      { pool: appPool },
    );

    const [positionA, positionB] = await withScope(
      ctxA,
      async (tx) => {
        const posA = await getPosition(tx, portfolioAId, instrumentId);
        const posB = await getPosition(tx, portfolioBId, instrumentId);
        return [posA, posB] as const;
      },
      { pool: appPool },
    );

    expect(positionA.atoms).toBe(100000001n);
    expect(positionA.scale).toBe(8);
    expect(positionB.atoms).toBe(0n);

    // Foreign scope access -> 404 NotFoundError at core & HTTP levels
    await expect(
      withScope(
        ctxB,
        async (tx) => getPosition(tx, portfolioAId, instrumentId),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(NotFoundError);

    await expect(
      withScope(
        ctxB,
        async (tx) =>
          record(tx, {
            portfolioId: portfolioAId,
            instrument: instrumentId,
            kind: "buy",
            occurredAt: "2026-04-11T09:00:00.000Z",
            sequence: 0,
            taxDay: "2026-04-13",
            quantity: { atoms: 100n, scale: 8 },
            gross: { minor: 100n, currency: "EUR" },
            fee: null,
            splitRatio: null,
            externalId: "cross-tenant-attack",
          }),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(NotFoundError);

    // HTTP foreign scope -> 404
    await enableInvestmentsModule(userB, userB.workspaceId);
    const foreignGetRes = await app.inject({
      method: "GET",
      url: `/api/v1/portfolios/${portfolioAId}`,
      headers: {
        cookie: toCookieHeader(userB.jar),
        "x-workspace-id": userB.workspaceId,
      },
    });
    expect(foreignGetRes.statusCode).toBe(404);

    const foreignPosRes = await app.inject({
      method: "GET",
      url: `/api/v1/portfolios/${portfolioAId}/positions`,
      headers: {
        cookie: toCookieHeader(userB.jar),
        "x-workspace-id": userB.workspaceId,
      },
    });
    expect(foreignPosRes.statusCode).toBe(404);

    const foreignTradeRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: {
        origin,
        cookie: toCookieHeader(userB.jar),
        "x-csrf-token": userB.csrfToken,
        "x-workspace-id": userB.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        portfolioId: portfolioAId,
        instrumentId,
        kind: "buy",
        occurredAt: "2026-04-11T09:00:00.000Z",
        sequence: 0,
        taxDay: "2026-04-13",
        quantity: { atoms: "100", scale: 8 },
        gross: { minor: "100", currency: "EUR" },
      },
    });
    expect(foreignTradeRes.statusCode).toBe(404);
  });

  it("requires positive quantity, validates event-kind fields, enforces deterministic (occurredAt, sequence, id) ordering, and supports all 7 versioned event kinds", async () => {
    const ctx = await provision(crypto.randomUUID(), {
      db: bootstrapPool,
    });

    await withScope(
      ctx,
      async (tx) => {
        const stockInst = await upsertInstrument(tx, {
          isin: "PLOPTTM00012",
          mic: "XWAR",
          symbol: "CDR",
          name: "CD Projekt S.A.",
          kind: "equity",
          currency: "PLN",
          scale: 8,
        });
        const portfolio = await createPortfolio(tx, ctx, {
          name: "DM BOŚ Akcje",
          taxWrapper: "taxable",
          assetClass: "equity",
          currency: "PLN",
          brokerName: "DM BOŚ",
          visibility: "shared",
        });

        // 1. Non-positive quantities MUST fail
        await expect(
          record(tx, {
            portfolioId: portfolio.id,
            instrument: stockInst.id,
            kind: "buy",
            occurredAt: "2026-05-01T10:00:00.000Z",
            sequence: 0,
            taxDay: "2026-05-05",
            quantity: { atoms: 0n, scale: 8 },
            gross: { minor: 10000n, currency: "PLN" },
          }),
        ).rejects.toBeInstanceOf(ValidationError);

        await expect(
          record(tx, {
            portfolioId: portfolio.id,
            instrument: stockInst.id,
            kind: "sell",
            occurredAt: "2026-05-01T10:00:00.000Z",
            sequence: 0,
            taxDay: "2026-05-05",
            quantity: { atoms: -5n, scale: 8 },
            gross: { minor: 10000n, currency: "PLN" },
          }),
        ).rejects.toBeInstanceOf(ValidationError);

        // 2. Kind-specific invalid field combinations MUST fail
        // split with quantity -> fail
        await expect(
          record(tx, {
            portfolioId: portfolio.id,
            instrument: stockInst.id,
            kind: "split",
            occurredAt: "2026-05-01T10:00:00.000Z",
            sequence: 0,
            taxDay: "2026-05-05",
            quantity: { atoms: 100000000n, scale: 8 },
            splitRatio: { n: 2n, d: 1n },
          }),
        ).rejects.toBeInstanceOf(ValidationError);

        // deposit with instrument -> fail
        await expect(
          record(tx, {
            portfolioId: portfolio.id,
            instrument: stockInst.id,
            kind: "deposit",
            occurredAt: "2026-05-01T10:00:00.000Z",
            sequence: 0,
            taxDay: "2026-05-01",
            gross: { minor: 100000n, currency: "PLN" },
          }),
        ).rejects.toBeInstanceOf(ValidationError);

        // dividend without instrument -> fail
        await expect(
          record(tx, {
            portfolioId: portfolio.id,
            instrument: null,
            kind: "dividend",
            occurredAt: "2026-05-01T10:00:00.000Z",
            sequence: 0,
            taxDay: "2026-05-01",
            gross: { minor: 5000n, currency: "PLN" },
          }),
        ).rejects.toBeInstanceOf(ValidationError);

        // fee without positive fee -> fail
        await expect(
          record(tx, {
            portfolioId: portfolio.id,
            instrument: null,
            kind: "fee",
            occurredAt: "2026-05-01T10:00:00.000Z",
            sequence: 0,
            taxDay: "2026-05-01",
            fee: { minor: 0n, currency: "PLN" },
          }),
        ).rejects.toBeInstanceOf(ValidationError);

        // 3. Record all 7 kinds intentionally out of chronological/sequence/id order
        const sameTs = "2026-05-02T12:00:00.000Z";
        const idHigh = "ffffffff-0000-4000-8000-000000000002";
        const idLow = "00000001-0000-4000-8000-000000000001";

        await record(tx, {
          id: idHigh,
          portfolioId: portfolio.id,
          instrument: stockInst.id,
          kind: "buy",
          occurredAt: sameTs,
          sequence: 2,
          taxDay: "2026-05-06",
          quantity: { atoms: 100000000n, scale: 8 },
          gross: { minor: 15000n, currency: "PLN" },
          fee: { minor: 500n, currency: "PLN" },
          externalId: "ord-2",
        });

        await record(tx, {
          portfolioId: portfolio.id,
          instrument: null,
          kind: "deposit",
          occurredAt: "2026-05-01T09:00:00.000Z",
          sequence: 0,
          taxDay: "2026-05-01",
          gross: { minor: 500000n, currency: "PLN" },
          externalId: "dep-1",
        });

        await record(tx, {
          id: idLow,
          portfolioId: portfolio.id,
          instrument: stockInst.id,
          kind: "buy",
          occurredAt: sameTs,
          sequence: 2,
          taxDay: "2026-05-06",
          quantity: { atoms: 200000000n, scale: 8 },
          gross: { minor: 30000n, currency: "PLN" },
          fee: { minor: 500n, currency: "PLN" },
          externalId: "ord-1",
        });

        await record(tx, {
          portfolioId: portfolio.id,
          instrument: stockInst.id,
          kind: "split",
          occurredAt: "2026-05-03T08:00:00.000Z",
          sequence: 0,
          taxDay: "2026-05-03",
          splitRatio: { n: 2n, d: 1n },
          externalId: "split-2-1",
        });

        await record(tx, {
          portfolioId: portfolio.id,
          instrument: stockInst.id,
          kind: "sell",
          occurredAt: "2026-05-04T10:00:00.000Z",
          sequence: 0,
          taxDay: "2026-05-06",
          quantity: { atoms: 150000000n, scale: 8 },
          gross: { minor: 24000n, currency: "PLN" },
          fee: { minor: 400n, currency: "PLN" },
          externalId: "sell-1",
        });

        await record(tx, {
          portfolioId: portfolio.id,
          instrument: stockInst.id,
          kind: "dividend",
          occurredAt: "2026-05-05T08:00:00.000Z",
          sequence: 0,
          taxDay: "2026-05-05",
          gross: { minor: 2500n, currency: "PLN" },
          externalId: "div-1",
        });

        await record(tx, {
          portfolioId: portfolio.id,
          instrument: null,
          kind: "fee",
          occurredAt: "2026-05-06T08:00:00.000Z",
          sequence: 0,
          taxDay: "2026-05-06",
          fee: { minor: 1000n, currency: "PLN" },
          externalId: "custody-fee-1",
        });

        await record(tx, {
          portfolioId: portfolio.id,
          instrument: null,
          kind: "withdrawal",
          occurredAt: "2026-05-07T08:00:00.000Z",
          sequence: 0,
          taxDay: "2026-05-07",
          gross: { minor: 50000n, currency: "PLN" },
          externalId: "wd-1",
        });

        const trades = await listPortfolioTrades(tx, portfolio.id);
        expect(trades.map((t) => t.kind)).toEqual([
          "deposit",
          "buy",
          "buy",
          "split",
          "sell",
          "dividend",
          "fee",
          "withdrawal",
        ]);
        // Tie on (occurredAt, sequence) orders strictly by id ASC
        expect(trades[1]!.id).toBe(idLow);
        expect(trades[2]!.id).toBe(idHigh);

        // Position math: (1.0 + 2.0) * 2 - 1.5 = 4.5 -> 450000000n atoms
        const pos = await getPosition(tx, portfolio.id, stockInst.id);
        expect(pos.atoms).toBe(450000000n);

        // Versioned trade amendment: supersede ord-2 from 1.0 to 1.5 -> total becomes (1.5 + 2.0) * 2 - 1.5 = 5.5 -> 550000000n
        const v2Id = await supersedeTrade(tx, idHigh, {
          quantity: { atoms: 150000000n, scale: 8 },
          gross: { minor: 22500n, currency: "PLN" },
        });
        expect(v2Id).not.toBe(idHigh);
        const posAfterAmend = await getPosition(tx, portfolio.id, stockInst.id);
        expect(posAfterAmend.atoms).toBe(550000000n);

        // Oversell validation (INSUFFICIENT_POSITION) — end of timeline, chronological out-of-order, and voiding covered buy
        const instRef: InstrumentRef = stockInst.id;
        await expect(
          record(tx, {
            portfolioId: portfolio.id,
            instrument: instRef,
            kind: "sell",
            occurredAt: "2026-05-08T10:00:00.000Z",
            sequence: 0,
            taxDay: "2026-05-08",
            quantity: { atoms: 600000000n, scale: 8 },
            gross: { minor: 90000n, currency: "PLN" },
          }),
        ).rejects.toMatchObject({ code: "INSUFFICIENT_POSITION" });

        await expect(
          record(tx, {
            portfolioId: portfolio.id,
            instrument: instRef,
            kind: "sell",
            occurredAt: "2026-05-02T11:00:00.000Z",
            sequence: 0,
            taxDay: "2026-05-04",
            quantity: { atoms: 100000000n, scale: 8 },
            gross: { minor: 15000n, currency: "PLN" },
          }),
        ).rejects.toMatchObject({ code: "INSUFFICIENT_POSITION" });

        await record(tx, {
          portfolioId: portfolio.id,
          instrument: instRef,
          kind: "sell",
          occurredAt: "2026-05-07T12:00:00.000Z",
          sequence: 0,
          taxDay: "2026-05-07",
          quantity: { atoms: 450000000n, scale: 8 },
          gross: { minor: 67500n, currency: "PLN" },
          externalId: "sell-partial-4-5",
        });

        // Remaining = 1.0 (5.5 - 4.5). Voiding idLow (2.0 * 2 = 4.0) would push holdings to -3.0 -> must reject cleanly
        await expect(voidTrade(tx, idLow)).rejects.toMatchObject({
          code: "INSUFFICIENT_POSITION",
        });
        expect((await getPosition(tx, portfolio.id, stockInst.id)).atoms).toBe(
          100000000n,
        );
      },
      { pool: appPool },
    );
  });

  it("assigns cashflow strictly once and prevents double-counting imported settlement transactions", async () => {
    const user = await signUpAndGetWorkspace("Cashflow Dedup Owner");
    const ctx = {
      workspace_id: user.workspaceId,
      user_id: user.userId,
      role: "owner" as const,
    };
    const today = "2026-04-15";

    await withScope(
      ctx,
      async (tx) => {
        const scopeRes = await tx.client.query<Scope>(
          `SELECT workspace_id, id AS scope_id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid AND visibility = 'shared'
           LIMIT 1`,
          [ctx.workspace_id],
        );
        const scope = scopeRes.rows[0]!;

        // Settlement account with 1000.00 PLN opening balance
        const accRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'Broker Settlement PLN', 'checking', 'PLN', 100000, '2026-04-01')
           RETURNING id`,
          [scope.workspace_id, scope.scope_id, scope.owner_user_id, scope.visibility],
        );
        const settlementAccId = accRes.rows[0]!.id;

        const bondInst = await upsertInstrument(tx, {
          symbol: "EDO0436",
          name: "Obligacje Skarbowe EDO0436",
          kind: "bond",
          currency: "PLN",
          scale: 0,
        });

        const portfolio = await createPortfolio(tx, ctx, {
          name: "PKO Obligacje",
          taxWrapper: "taxable",
          assetClass: "bond",
          currency: "PLN",
          brokerName: "PKO BP Obligacje",
          settlementAccountId: settlementAccId,
          visibility: "shared",
        });

        // Case A: Trade posts cash movement ONCE (gross 200.00 + fee 5.00 = -205.00 PLN)
        const buyTradeId = await record(tx, {
          portfolioId: portfolio.id,
          instrument: bondInst.id,
          kind: "buy",
          occurredAt: "2026-04-10T10:00:00.000Z",
          sequence: 0,
          taxDay: "2026-04-10",
          quantity: { atoms: 2n, scale: 0 },
          gross: { minor: 20000n, currency: "PLN" },
          fee: { minor: 500n, currency: "PLN" },
          externalId: "edo-buy-1",
          postCashMovement: true,
        });

        // Replay with identical externalId -> idempotent return, cash debited ONLY ONCE!
        const replayedId = await record(tx, {
          portfolioId: portfolio.id,
          instrument: bondInst.id,
          kind: "buy",
          occurredAt: "2026-04-10T10:00:00.000Z",
          sequence: 0,
          taxDay: "2026-04-10",
          quantity: { atoms: 2n, scale: 0 },
          gross: { minor: 20000n, currency: "PLN" },
          fee: { minor: 500n, currency: "PLN" },
          externalId: "edo-buy-1",
          postCashMovement: true,
        });
        expect(replayedId).toBe(buyTradeId);

        const balAfterAutoPost = await balance(tx, settlementAccId, today);
        expect(balAfterAutoPost.minor).toBe(79500n); // 100000 - 20500

        // Case B: Imported bank settlement transaction already exists on settlement account (-300.00 PLN)
        const importedTxId = await post(
          tx,
          settlementAccId,
          {
            sourceId: "bank-stmt-edo-2",
            booked: "2026-04-12",
            occurred: "2026-04-12",
            amount: { minor: -30000n, currency: "PLN" },
            payee: "PKO BP Obligacje",
            title: "Zakup EDO0436 x3",
          },
          {
            instrument: "PLN/PLN",
            currency: "PLN",
            value: { n: 1n, d: 1n },
            at: "2026-04-12T00:00:00.000Z",
            source: "identity",
            basis: "fixing",
          },
          { source: "import" },
        );

        // Link trade to that already-imported settlement transaction -> NO second debit!
        const linkedBuyId = await record(tx, {
          portfolioId: portfolio.id,
          instrument: bondInst.id,
          kind: "buy",
          occurredAt: "2026-04-12T10:00:00.000Z",
          sequence: 0,
          taxDay: "2026-04-12",
          quantity: { atoms: 3n, scale: 0 },
          gross: { minor: 30000n, currency: "PLN" },
          fee: { minor: 0n, currency: "PLN" },
          externalId: "edo-buy-2",
          linkedTransactionId: importedTxId,
          postCashMovement: true,
        });

        const balAfterLinkedImport = await balance(tx, settlementAccId, today);
        expect(balAfterLinkedImport.minor).toBe(49500n); // 79500 - 30000 (NEVER 79500 - 60000)

        // Second trade claiming the exact same imported transaction MUST fail with ConflictError
        await expect(
          record(tx, {
            portfolioId: portfolio.id,
            instrument: bondInst.id,
            kind: "buy",
            occurredAt: "2026-04-12T11:00:00.000Z",
            sequence: 0,
            taxDay: "2026-04-12",
            quantity: { atoms: 3n, scale: 0 },
            gross: { minor: 30000n, currency: "PLN" },
            fee: { minor: 0n, currency: "PLN" },
            externalId: "edo-buy-2-dup-cash",
            linkedTransactionId: importedTxId,
          }),
        ).rejects.toBeInstanceOf(ConflictError);

        const positions = await listPortfolioPositions(tx, portfolio.id);
        expect(positions).toHaveLength(1);
        expect(positions[0]!.quantity.atoms).toBe(5n);

        // Case C: supersedeTrade on cash_posted = true voids old -20500 tx and posts single replacement -40500 tx
        const buyTradeV2Id = await supersedeTrade(tx, buyTradeId, {
          quantity: { atoms: 4n, scale: 0 },
          gross: { minor: 40000n, currency: "PLN" },
        });
        expect((await balance(tx, settlementAccId, today)).minor).toBe(29500n); // 100000 - 40500 - 30000

        // Case D: voidTrade on cash_posted = true voids the auto-posted cash tx cleanly
        await voidTrade(tx, buyTradeV2Id);
        expect((await balance(tx, settlementAccId, today)).minor).toBe(70000n); // 100000 - 30000

        // Case E: supersedeTrade on bank-linked trade (cash_posted = false) transfers link cleanly without voiding/duplicating bank tx
        const linkedBuyV2Id = await supersedeTrade(tx, linkedBuyId, {
          quantity: { atoms: 3n, scale: 0 },
          taxDay: "2026-04-12",
        });
        expect((await balance(tx, settlementAccId, today)).minor).toBe(70000n);

        // Case F: voidTrade on bank-linked trade leaves imported bank tx 'posted' AND frees link slot for replacement active trade
        await voidTrade(tx, linkedBuyV2Id);
        expect((await balance(tx, settlementAccId, today)).minor).toBe(70000n);

        const relinkedAfterVoidId = await record(tx, {
          portfolioId: portfolio.id,
          instrument: bondInst.id,
          kind: "buy",
          occurredAt: "2026-04-12T12:00:00.000Z",
          sequence: 0,
          taxDay: "2026-04-12",
          quantity: { atoms: 3n, scale: 0 },
          gross: { minor: 30000n, currency: "PLN" },
          fee: { minor: 0n, currency: "PLN" },
          externalId: "edo-buy-3-relink",
          linkedTransactionId: importedTxId,
        });
        expect(relinkedAfterVoidId).toBeTruthy();
        expect((await balance(tx, settlementAccId, today)).minor).toBe(70000n);
      },
      { pool: appPool },
    );
  });

  it("gates /portfolios, /trades, and /instruments behind investments_net_worth module, enforces viewer read-only, supports separate brokerage asset classes, and verifies M3-12 retirement tables", async () => {
    const owner = await signUpAndGetWorkspace("Wealth Owner");
    const member = await signUpAndGetWorkspace("Wealth Member");
    const viewer = await signUpAndGetWorkspace("Wealth Viewer");
    const foreignOwner = await signUpAndGetWorkspace("Wealth Foreign Owner");

    // Create household workspace with owner + member + viewer (PLN / PL native)
    const hhRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        name: "Family Wealth HH",
        kind: "household",
        baseCurrency: "PLN",
        country: "PL",
      },
    });
    expect(hhRes.statusCode).toBe(201);
    const hhId = (hhRes.json() as { workspace: { id: string } }).workspace.id;

    // Add member & viewer directly via household helper / admin
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES
         ($1::uuid, $2::uuid, 'member', 'active'),
         ($1::uuid, $3::uuid, 'viewer', 'active')`,
      [hhId, member.userId, viewer.userId],
    );
    await adminPool.query(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES
         ($1::uuid, $2::uuid, 'private'),
         ($1::uuid, $3::uuid, 'private')
       ON CONFLICT DO NOTHING`,
      [hhId, member.userId, viewer.userId],
    );

    // 1. Module disabled initially -> 403 MODULE_DISABLED on ALL wealth endpoints
    const disabledGet = await app.inject({
      method: "GET",
      url: "/api/v1/portfolios",
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(disabledGet.statusCode).toBe(403);
    expect(disabledGet.json()).toMatchObject({ code: "MODULE_DISABLED" });

    const disabledPost = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        name: "Disabled Account",
        taxWrapper: "taxable",
        assetClass: "equity",
        currency: "PLN",
      },
    });
    expect(disabledPost.statusCode).toBe(403);
    expect(disabledPost.json()).toMatchObject({ code: "MODULE_DISABLED" });

    // 2. Enable investments_net_worth
    await enableInvestmentsModule(owner, hhId, ["investments_net_worth", "household"]);

    // Verify enabled() helper inside withScope
    const isModOn = await withScope(
      { workspace_id: hhId, user_id: owner.userId, role: "owner" },
      async (tx) => enabled(tx, "investments_net_worth"),
      { pool: appPool },
    );
    expect(isModOn).toBe(true);

    // 3. Create separate brokerage portfolios for stocks, ETFs, funds, and bonds
    const createdPortfolios: Array<{ id: string; revision: string; assetClass: string }> = [];
    for (const spec of [
      { name: "GPW Akcje", assetClass: "equity", taxWrapper: "taxable" },
      { name: "Global ETF IKE", assetClass: "etf", taxWrapper: "ike" },
      { name: "TFI Fundusze", assetClass: "fund", taxWrapper: "ikze" },
      { name: "Skarbowe Obligacje", assetClass: "bond", taxWrapper: "taxable" },
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/portfolios",
        headers: {
          origin,
          cookie: toCookieHeader(owner.jar),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": hhId,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          name: spec.name,
          assetClass: spec.assetClass,
          taxWrapper: spec.taxWrapper,
          currency: "PLN",
          visibility: "shared",
        },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json() as { portfolio: { id: string; revision: string; assetClass: string } };
      createdPortfolios.push(body.portfolio);
    }

    // Exercise HTTP instrument upsert, trade recording, positions, PATCH, and void
    const equityPortfolio = createdPortfolios[0]!;
    const bondPortfolio = createdPortfolios[3]!;
    const instRes = await app.inject({
      method: "POST",
      url: "/api/v1/instruments",
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        isin: "PLPKO0000016",
        mic: "XWAR",
        symbol: "PKO",
        name: "PKO Bank Polski S.A.",
        kind: "equity",
        currency: "PLN",
        scale: 8,
      },
    });
    expect(instRes.statusCode).toBe(201);
    const pkoInstId = (instRes.json() as { instrument: { id: string } }).instrument.id;

    const buyHttpRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        portfolioId: equityPortfolio.id,
        instrumentId: pkoInstId,
        kind: "buy",
        occurredAt: "2026-06-01T10:00:00.000Z",
        sequence: 0,
        taxDay: "2026-06-03",
        quantity: { atoms: "100000001", scale: 8 },
        gross: { minor: "600000", currency: "PLN" },
        externalId: "http-pko-buy-1",
      },
    });
    expect(buyHttpRes.statusCode).toBe(201);
    const httpTradeId = (buyHttpRes.json() as { trade: { id: string } }).trade.id;

    const eqPosRes = await app.inject({
      method: "GET",
      url: `/api/v1/portfolios/${equityPortfolio.id}/positions`,
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(eqPosRes.statusCode).toBe(200);
    expect(
      (eqPosRes.json() as { positions: Array<{ quantity: { atoms: string } }> })
        .positions[0]?.quantity.atoms,
    ).toBe("100000001");

    const bondPosRes = await app.inject({
      method: "GET",
      url: `/api/v1/portfolios/${bondPortfolio.id}/positions`,
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(bondPosRes.statusCode).toBe(200);
    expect(
      (bondPosRes.json() as { positions: unknown[] }).positions,
    ).toHaveLength(0);

    const patchPortfolioRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/portfolios/${equityPortfolio.id}`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        revision: equityPortfolio.revision,
        brokerName: "BM PKO BP",
      },
    });
    expect(patchPortfolioRes.statusCode).toBe(200);
    expect(
      (patchPortfolioRes.json() as { portfolio: { brokerName: string | null } })
        .portfolio.brokerName,
    ).toBe("BM PKO BP");

    const voidHttpRes = await app.inject({
      method: "POST",
      url: `/api/v1/trades/${httpTradeId}/void`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {},
    });
    expect(voidHttpRes.statusCode).toBe(200);
    expect(
      (voidHttpRes.json() as { trade: { status: string } }).trade.status,
    ).toBe("voided");

    const eqPosAfterVoid = await app.inject({
      method: "GET",
      url: `/api/v1/portfolios/${equityPortfolio.id}/positions`,
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(
      (eqPosAfterVoid.json() as { positions: unknown[] }).positions,
    ).toHaveLength(0);

    const tradesHistoryRes = await app.inject({
      method: "GET",
      url: `/api/v1/portfolios/${equityPortfolio.id}/trades?includeInactive=true`,
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(tradesHistoryRes.statusCode).toBe(200);
    expect(
      (tradesHistoryRes.json() as { trades: Array<{ status: string }> })
        .trades.map((t) => t.status),
    ).toEqual(["voided"]);

    // Verify GET /portfolios/:id respects includeInactive query param
    const detailDefaultRes = await app.inject({
      method: "GET",
      url: `/api/v1/portfolios/${equityPortfolio.id}`,
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(detailDefaultRes.statusCode).toBe(200);
    expect(
      (detailDefaultRes.json() as { trades: unknown[] }).trades,
    ).toHaveLength(0);

    const detailInactiveRes = await app.inject({
      method: "GET",
      url: `/api/v1/portfolios/${equityPortfolio.id}?includeInactive=true`,
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(detailInactiveRes.statusCode).toBe(200);
    expect(
      (detailInactiveRes.json() as { trades: Array<{ status: string }> }).trades.map(
        (t) => t.status,
      ),
    ).toEqual(["voided"]);

    // Reject unknown supersedesTradeId on POST /trades (422 strictObject)
    const rawSupersedeRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        portfolioId: equityPortfolio.id,
        instrumentId: pkoInstId,
        kind: "buy",
        occurredAt: "2026-06-02T10:00:00.000Z",
        sequence: 0,
        taxDay: "2026-06-04",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "10000", currency: "PLN" },
        supersedesTradeId: httpTradeId,
      },
    });
    expect(rawSupersedeRes.statusCode).toBe(422);

    // Reject oversell on POST /trades with 422 INSUFFICIENT_POSITION
    const oversellHttpRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        portfolioId: equityPortfolio.id,
        instrumentId: pkoInstId,
        kind: "sell",
        occurredAt: "2026-06-02T11:00:00.000Z",
        sequence: 0,
        taxDay: "2026-06-04",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "10000", currency: "PLN" },
      },
    });
    expect(oversellHttpRes.statusCode).toBe(422);
    expect(oversellHttpRes.json()).toMatchObject({ code: "INSUFFICIENT_POSITION" });

    // Record deposit & withdrawal trades cleanly via HTTP (no instrument)
    const depositHttpRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        portfolioId: equityPortfolio.id,
        kind: "deposit",
        occurredAt: "2026-06-03T09:00:00.000Z",
        sequence: 0,
        taxDay: "2026-06-03",
        gross: { minor: "250000", currency: "PLN" },
        externalId: "http-dep-1",
      },
    });
    expect(depositHttpRes.statusCode).toBe(201);
    const depositTradeId = (depositHttpRes.json() as { trade: { id: string } })
      .trade.id;

    const withdrawalHttpRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        portfolioId: equityPortfolio.id,
        kind: "withdrawal",
        occurredAt: "2026-06-04T09:00:00.000Z",
        sequence: 0,
        taxDay: "2026-06-04",
        gross: { minor: "50000", currency: "PLN" },
        externalId: "http-wd-1",
      },
    });
    expect(withdrawalHttpRes.statusCode).toBe(201);
    const withdrawalTradeId = (
      withdrawalHttpRes.json() as { trade: { id: string } }
    ).trade.id;

    // Exercise POST /api/v1/trades/:id/link-cash (200, idempotent 200, 409 conflict, 403 viewer, 404 foreign)
    const settleAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        name: "HH Settlement PLN",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "500000",
        openingBalanceOn: "2026-06-01",
      },
    });
    expect(settleAccRes.statusCode).toBe(201);
    const settleAccId = (settleAccRes.json() as { account: { id: string } })
      .account.id;

    const bankTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        accountId: settleAccId,
        bookedOn: "2026-06-03",
        amountMinor: "-250000",
        payee: "BM PKO BP",
        title: "Wpłata maklerska",
      },
    });
    expect(bankTxRes.statusCode).toBe(201);
    const bankTxId = (bankTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    const linkCashRes = await app.inject({
      method: "POST",
      url: `/api/v1/trades/${depositTradeId}/link-cash`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { transactionId: bankTxId },
    });
    expect(linkCashRes.statusCode).toBe(200);
    expect(
      (
        linkCashRes.json() as {
          trade: { linkedTransactionId: string | null; cashPosted: boolean };
        }
      ).trade,
    ).toMatchObject({
      linkedTransactionId: bankTxId,
      cashPosted: false,
    });

    // Idempotent repeat of link-cash with same transactionId -> 200
    const linkCashRepeatRes = await app.inject({
      method: "POST",
      url: `/api/v1/trades/${depositTradeId}/link-cash`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { transactionId: bankTxId },
    });
    expect(linkCashRepeatRes.statusCode).toBe(200);

    // Second trade claiming same bank transaction -> 409 TRADE_CASH_ALREADY_LINKED
    const linkCashDupRes = await app.inject({
      method: "POST",
      url: `/api/v1/trades/${withdrawalTradeId}/link-cash`,
      headers: {
        origin,
        cookie: toCookieHeader(owner.jar),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { transactionId: bankTxId },
    });
    expect(linkCashDupRes.statusCode).toBe(409);
    expect(linkCashDupRes.json()).toMatchObject({
      code: "TRADE_CASH_ALREADY_LINKED",
    });

    // Viewer -> 403, Foreign workspace -> 404
    const viewerLinkRes = await app.inject({
      method: "POST",
      url: `/api/v1/trades/${withdrawalTradeId}/link-cash`,
      headers: {
        origin,
        cookie: toCookieHeader(viewer.jar),
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { transactionId: bankTxId },
    });
    expect(viewerLinkRes.statusCode).toBe(403);

    await enableInvestmentsModule(foreignOwner, foreignOwner.workspaceId);
    const foreignLinkRes = await app.inject({
      method: "POST",
      url: `/api/v1/trades/${withdrawalTradeId}/link-cash`,
      headers: {
        origin,
        cookie: toCookieHeader(foreignOwner.jar),
        "x-csrf-token": foreignOwner.csrfToken,
        "x-workspace-id": foreignOwner.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { transactionId: bankTxId },
    });
    expect(foreignLinkRes.statusCode).toBe(404);

    // Member creates a PRIVATE portfolio -> Owner CANNOT see it or query it (404)
    const memberPrivRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: toCookieHeader(member.jar),
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        name: "Member Secret Crypto",
        assetClass: "crypto",
        taxWrapper: "taxable",
        currency: "USD",
        visibility: "private",
      },
    });
    expect(memberPrivRes.statusCode).toBe(201);
    const memberPrivId = (memberPrivRes.json() as { portfolio: { id: string } })
      .portfolio.id;

    const ownerListRes = await app.inject({
      method: "GET",
      url: "/api/v1/portfolios?view=all",
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(ownerListRes.statusCode).toBe(200);
    const ownerIds = (
      ownerListRes.json() as { portfolios: Array<{ id: string }> }
    ).portfolios.map((p) => p.id);
    expect(ownerIds).not.toContain(memberPrivId);
    expect(ownerIds).toHaveLength(4);

    const ownerPrivProbe = await app.inject({
      method: "GET",
      url: `/api/v1/portfolios/${memberPrivId}`,
      headers: {
        cookie: toCookieHeader(owner.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(ownerPrivProbe.statusCode).toBe(404);

    // 4. Viewer can read shared portfolios, gets 403 on write routes
    const viewerListRes = await app.inject({
      method: "GET",
      url: "/api/v1/portfolios?view=all",
      headers: {
        cookie: toCookieHeader(viewer.jar),
        "x-workspace-id": hhId,
      },
    });
    expect(viewerListRes.statusCode).toBe(200);
    expect(
      (viewerListRes.json() as { portfolios: unknown[]; canWrite: boolean })
        .canWrite,
    ).toBe(false);

    const viewerWriteRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: {
        origin,
        cookie: toCookieHeader(viewer.jar),
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        name: "Viewer Forbidden",
        assetClass: "equity",
        taxWrapper: "taxable",
        currency: "PLN",
      },
    });
    expect(viewerWriteRes.statusCode).toBe(403);

    const viewerTradeRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: {
        origin,
        cookie: toCookieHeader(viewer.jar),
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        portfolioId: equityPortfolio.id,
        instrumentId: pkoInstId,
        kind: "buy",
        occurredAt: "2026-06-02T10:00:00.000Z",
        sequence: 0,
        taxDay: "2026-06-04",
        quantity: { atoms: "100", scale: 8 },
        gross: { minor: "100", currency: "PLN" },
      },
    });
    expect(viewerTradeRes.statusCode).toBe(403);

    const viewerInstRes = await app.inject({
      method: "POST",
      url: "/api/v1/instruments",
      headers: {
        origin,
        cookie: toCookieHeader(viewer.jar),
        "x-csrf-token": viewer.csrfToken,
        "x-workspace-id": hhId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        symbol: "KGH",
        name: "KGHM Polska Miedź",
        kind: "equity",
        currency: "PLN",
      },
    });
    expect(viewerInstRes.statusCode).toBe(403);

    // 5. Verify M3-12 prepared tables (contribution_limits & contributions) schema columns
    const colsRes = await adminPool.query<{
      table_name: string;
      column_name: string;
    }>(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('contribution_limits', 'contributions')
       ORDER BY table_name, ordinal_position`,
    );
    const byTable = new Map<string, Set<string>>();
    for (const r of colsRes.rows) {
      if (!byTable.has(r.table_name)) byTable.set(r.table_name, new Set());
      byTable.get(r.table_name)!.add(r.column_name);
    }
    expect([...(byTable.get("contribution_limits") ?? [])]).toEqual(
      expect.arrayContaining([
        "year",
        "kind",
        "employment_profile",
        "allowed_minor",
        "rate_bps",
        "source",
        "effective_from",
        "version",
      ]),
    );
    expect([...(byTable.get("contributions") ?? [])]).toEqual(
      expect.arrayContaining([
        "workspace_id",
        "scope_id",
        "owner_user_id",
        "visibility",
        "portfolio_id",
        "year",
        "kind",
        "employment_profile",
        "party",
        "paid_minor",
        "payroll_minor",
        "occurred_on",
        "source",
        "version",
      ]),
    );
  });
});
