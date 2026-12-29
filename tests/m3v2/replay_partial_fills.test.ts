import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyBrokerPage,
  compareBrokerPage,
} from "../../apps/api/src/brokerEvents.js";
import { connectBroker } from "../../apps/api/src/brokerConnections.js";
import {
  EXPORT_EXCLUDED_TABLES,
  EXPORTABLE_TABLES,
} from "../../apps/api/src/export.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  type BrokerPage,
  type BrokerSyncProvider,
  type Ctx,
  detectMissingBasisFromObservations,
  record,
  upsertInstrument,
} from "../../packages/core/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ORIGIN = "http://localhost:3501";

function extractSetCookies(
  headers: Record<string, string | string[] | number | undefined>,
): string[] {
  const raw = headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

class CookieJar {
  private readonly cookies = new Map<string, string>();
  absorb(setCookies: readonly string[]): void {
    for (const raw of setCookies) {
      const firstPart = raw.split(";")[0]?.trim();
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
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

describe("M3v2-41 · Broker event reconciliation, partial fills, revisions & third-asset fees", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let keyring: KekKeyring;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let ownerCtx: Ctx;
  let portfolioId: string;
  let instrumentId: string;
  let brokerAccountId: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    adminPool = db.createPool();
    await migrate({ connectionString: db.connectionString });
    const authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    const bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    const auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
    );
    keyring = createKeyring({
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
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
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

    const jar = new CookieJar();
    const s = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      payload: {
        email: "owner41@example.test",
        password: "CorrectHorseBatteryStaple41!",
        name: "Owner 41",
      },
    });
    expect(s.statusCode).toBe(200);
    jar.absorb(extractSetCookies(s.headers));
    const userId = (s.json() as { user: { id: string } }).user.id;
    await adminPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [userId],
    );
    const c = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { origin: ORIGIN, cookie: jar.header() },
    });
    jar.absorb(extractSetCookies(c.headers));
    const csrf = (c.json() as { csrfToken: string }).csrfToken;
    const wsRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
      [userId],
    );
    const wsId = wsRes.rows[0]!.id;
    ownerCtx = { workspace_id: wsId, user_id: userId, role: "owner" };

    const hdrs = {
      origin: ORIGIN,
      cookie: jar.header(),
      "x-csrf-token": csrf,
      "x-workspace-id": wsId,
      "content-type": "application/json",
    };
    const m = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: { ...hdrs, "idempotency-key": "m3v2-41-mods" },
      payload: { enabledModules: ["investments_net_worth", "broker_sync"] },
    });
    expect(m.statusCode).toBe(200);

    // Create private portfolio via HTTP
    const pRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: { ...hdrs, "idempotency-key": "m3v2-41-p1" },
      payload: {
        name: "Broker Sync Portfolio",
        currency: "EUR",
        visibility: "private",
        taxWrapper: "taxable",
        assetClass: "etf",
      },
    });
    expect(pRes.statusCode, pRes.body).toBe(201);
    portfolioId = (pRes.json() as { portfolio: { id: string } }).portfolio.id;

    // Create instrument and broker connection/account
    await withScope(
      ownerCtx,
      async (tx) => {
        const inst = await upsertInstrument(tx, {
          symbol: "VWCE",
          name: "Vanguard FTSE All-World",
          kind: "etf",
          currency: "EUR",
          scale: 8,
          isin: "IE00BK5BQT80",
          mic: "XETR",
        });
        instrumentId = inst.id;

        const fakeProv: BrokerSyncProvider = {
          id: "fake-sync",
          version: "1.0.0",
          capabilities: () => ({
            accounts: ["taxable"],
            events: ["fill", "transfer", "fee"],
            historyFrom: "2020-01-01",
            gaps: [],
            remoteRevoke: true,
          }),
          connect: async () => ({ id: "ref-41", provider: "fake-sync" }),
          verifyPermissions: async (_c, ref) => ({
            ref,
            verified: true,
            grants: ["read"],
            accounts: ["ACC-1"],
            checkedAt: "2026-12-21T12:00:00.000Z",
            evidence: "verified",
          }),
          listAccounts: async () => [
            { remoteRef: "ACC-1", label: "Main", kind: "taxable" },
          ],
          pullEvents: async (_c, _r, account, period) => ({
            account,
            period,
            rows: [],
            next: null,
            gaps: [],
          }),
          pullPositions: async () => [],
          pullBalances: async () => [],
          revoke: async () => undefined,
        };
        const connId = await connectBroker(
          tx,
          ownerCtx,
          fakeProv,
          { method: "api", secret: new TextEncoder().encode("SECRET-41") },
          ["ACC-1"],
          { keyring },
        );
        const accRes = await tx.client.query<{ id: string }>(
          `UPDATE public.broker_accounts
           SET portfolio_id = $2::uuid
           WHERE connection_id = $1::uuid AND remote_ref = 'ACC-1'
           RETURNING id`,
          [connId, portfolioId],
        );
        brokerAccountId = accRes.rows[0]!.id;
      },
      { pool: appPool },
    );
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("excludes broker_checkpoints from EXPORTABLE_TABLES while exporting broker_events/coverage/observations", () => {
    expect(
      EXPORTABLE_TABLES.some((t) => t.tableName === "broker_checkpoints"),
    ).toBe(false);
    expect(EXPORT_EXCLUDED_TABLES["public.broker_checkpoints"]).toBeTruthy();
    expect(EXPORTABLE_TABLES.some((t) => t.tableName === "broker_events")).toBe(
      true,
    );
    expect(
      EXPORTABLE_TABLES.some((t) => t.tableName === "broker_coverage"),
    ).toBe(true);
    expect(
      EXPORTABLE_TABLES.some((t) => t.tableName === "broker_observations"),
    ).toBe(true);
  });

  it("reconciles 2 partial fills (1 already in CSV -> [added=1, linked=1]), replays idempotently (0 new), handles version-2 revision via supersedeTrade, preserves 1n atom third-asset fee, creates 0 sales on transfer, and flags missing basis without synthetic buys", async () => {
    // 1. Seed 1st partial fill as imported from real CSV (deterministic `brk:...` externalId)
    await withScope(
      ownerCtx,
      async (tx) => {
        await record(tx, {
          portfolioId,
          instrument: { id: instrumentId, symbol: "VWCE", currency: "EUR" },
          kind: "buy",
          occurredAt: "2026-06-15T10:00:00.000Z",
          sequence: 1,
          taxDay: "2026-06-15",
          quantity: { atoms: 100_000_000n, scale: 8 },
          gross: { minor: 10_000n, currency: "EUR" },
          fee: { minor: 0n, currency: "EUR" },
          externalId: "brk:ibkr:id:csv-fill-1:1",
        });
      },
      { pool: appPool },
    );

    const page1: BrokerPage = {
      account: "ACC-1",
      period: { from: "2026-06-01", to: "2026-07-01" },
      next: null,
      gaps: [],
      rows: [
        // Partial fill #1 — matches existing CSV trade by exact (instrument, at, qty, gross, fee)
        {
          externalId: "ORD-1-FILL-1",
          version: 1,
          kind: "fill",
          at: "2026-06-15T10:00:00.000Z",
          trade: {
            portfolioId,
            instrument: { id: instrumentId, symbol: "VWCE", currency: "EUR" },
            kind: "buy",
            occurredAt: "2026-06-15T10:00:00.000Z",
            sequence: 1,
            taxDay: "2026-06-15",
            quantity: { atoms: 100_000_000n, scale: 8 },
            gross: { minor: 10_000n, currency: "EUR" },
            fee: { minor: 0n, currency: "EUR" },
            externalId: "ORD-1-FILL-1",
          },
          cash: null,
          withheld: null,
          fee: null,
        },
        // Partial fill #2 — new fill with 1n atom fee in third asset (BNB)
        {
          externalId: "ORD-1-FILL-2",
          version: 1,
          kind: "fill",
          at: "2026-06-15T10:00:05.000Z",
          trade: {
            portfolioId,
            instrument: { id: instrumentId, symbol: "VWCE", currency: "EUR" },
            kind: "buy",
            occurredAt: "2026-06-15T10:00:05.000Z",
            sequence: 2,
            taxDay: "2026-06-15",
            quantity: { atoms: 200_000_000n, scale: 8 },
            gross: { minor: 20_000n, currency: "EUR" },
            fee: { minor: 0n, currency: "EUR" },
            externalId: "ORD-1-FILL-2",
          },
          cash: null,
          withheld: null,
          fee: { asset: "BNB", qty: { atoms: 1n, scale: 8 } },
        },
        // Self-transfer — must create 0 sales
        {
          externalId: "XFER-SELF-1",
          version: 1,
          kind: "transfer",
          at: "2026-06-16T09:00:00.000Z",
          trade: null,
          cash: null,
          withheld: null,
          fee: null,
        },
      ],
    };

    // Preview matches [added=1, linked=1]
    const preview = await withScope(
      ownerCtx,
      (tx) => compareBrokerPage(tx, portfolioId, page1),
      { pool: appPool },
    );
    expect([preview.added, preview.linked]).toEqual([1, 1]);

    // Apply page1 -> [added=1, linked=1]
    const applied = await withScope(
      ownerCtx,
      (tx) =>
        applyBrokerPage(tx, portfolioId, page1, { brokerAccountId }),
      { pool: appPool },
    );
    expect([applied.added, applied.linked]).toEqual([1, 1]);

    // Replay page1 -> 0 new added
    const replayed = await withScope(
      ownerCtx,
      (tx) =>
        applyBrokerPage(tx, portfolioId, page1, { brokerAccountId }),
      { pool: appPool },
    );
    expect(replayed.added).toBe(0);

    // Third-asset fee 1n atom BNB preserved in broker_events
    const feeRow = await adminPool.query<{
      fee_asset: string;
      fee_atoms: string;
      fee_scale: number;
    }>(
      `SELECT fee_asset, fee_atoms::text AS fee_atoms, fee_scale
       FROM public.broker_events
       WHERE broker_account_id = $1::uuid AND external_id = 'ORD-1-FILL-2' AND version = 1`,
      [brokerAccountId],
    );
    expect(feeRow.rows[0]).toEqual({
      fee_asset: "BNB",
      fee_atoms: "1",
      fee_scale: 8,
    });

    // Self-transfer produced 0 sell trades
    const sellsCount = await adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.trades WHERE portfolio_id = $1::uuid AND kind = 'sell'`,
      [portfolioId],
    );
    expect(sellsCount.rows[0]?.cnt).toBe("0");

    // Revision (version 2) of ORD-1-FILL-2 -> supersedes v1, leaving 1 active v2 and preserving v1!
    const pageRevision: BrokerPage = {
      account: "ACC-1",
      period: { from: "2026-06-01", to: "2026-07-01" },
      next: null,
      gaps: [],
      rows: [
        {
          externalId: "ORD-1-FILL-2",
          version: 2,
          kind: "fill",
          at: "2026-06-15T10:00:05.000Z",
          trade: {
            portfolioId,
            instrument: { id: instrumentId, symbol: "VWCE", currency: "EUR" },
            kind: "buy",
            occurredAt: "2026-06-15T10:00:05.000Z",
            sequence: 2,
            taxDay: "2026-06-15",
            quantity: { atoms: 200_000_000n, scale: 8 },
            gross: { minor: 20_100n, currency: "EUR" },
            fee: { minor: 0n, currency: "EUR" },
            externalId: "ORD-1-FILL-2",
          },
          cash: null,
          withheld: null,
          fee: { asset: "BNB", qty: { atoms: 1n, scale: 8 } },
        },
      ],
    };
    const revDiff = await withScope(
      ownerCtx,
      (tx) =>
        applyBrokerPage(tx, portfolioId, pageRevision, { brokerAccountId }),
      { pool: appPool },
    );
    expect(revDiff.revised).toBe(1);

    const activeTrades = await adminPool.query<{ status: string; version: number }>(
      `SELECT status, version FROM public.trades WHERE portfolio_id = $1::uuid ORDER BY version ASC`,
      [portfolioId],
    );
    expect(activeTrades.rows.filter((r) => r.status === "superseded")).toHaveLength(1);
    expect(activeTrades.rows.filter((r) => r.status === "active" && r.version === 2)).toHaveLength(1);

    // Control balance observation of 3 units without acquisition history -> 0 synthetic buys, flags missing basis
    const missing = detectMissingBasisFromObservations(
      [{ instrumentId: "unacquired-inst", atoms: 300_000_000n, scale: 8 }],
      new Map(),
    );
    expect(missing).toEqual(["unacquired-inst"]);
  });
});
