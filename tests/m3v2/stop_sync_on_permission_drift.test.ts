import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectBroker } from "../../apps/api/src/brokerConnections.js";
import { syncBroker } from "../../apps/api/src/brokerJobs.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  type BrokerSyncProvider,
  type Ctx,
  upsertInstrument,
} from "../../packages/core/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { brokerProviders } from "../../packages/providers/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ORIGIN = "http://localhost:3502";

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

describe("M3v2-42 · Incremental broker sync with per-page permission re-check & cursor loop guard", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let keyring: KekKeyring;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let ownerCtx: Ctx;
  let ownerHdrs: Record<string, string>;
  let portfolioId: string;
  let instrumentId: string;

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
        email: "owner42@example.test",
        password: "CorrectHorseBatteryStaple42!",
        name: "Owner 42",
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
    ownerHdrs = {
      origin: ORIGIN,
      cookie: jar.header(),
      "x-csrf-token": csrf,
      "x-workspace-id": wsId,
      "content-type": "application/json",
    };

    const m = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-42-mods" },
      payload: { enabledModules: ["investments_net_worth", "broker_sync"] },
    });
    expect(m.statusCode).toBe(200);

    const pRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-42-p1" },
      payload: {
        name: "Sync Portfolio",
        currency: "EUR",
        visibility: "private",
        taxWrapper: "taxable",
        assetClass: "etf",
      },
    });
    expect(pRes.statusCode).toBe(201);
    portfolioId = (pRes.json() as { portfolio: { id: string } }).portfolio.id;

    await withScope(
      ownerCtx,
      async (tx) => {
        const inst = await upsertInstrument(tx, {
          symbol: "EUNL",
          name: "iShares Core MSCI World",
          kind: "etf",
          currency: "EUR",
          scale: 8,
          isin: "IE00B4L5Y983",
          mic: "XETR",
        });
        instrumentId = inst.id;
      },
      { pool: appPool },
    );
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("keeps unverified providers out of public brokerProviders while exposing only live-trial-verified kraken", () => {
    expect([...brokerProviders.keys()].sort()).toEqual(["kraken"]);
  });

  it("stops immediately on permission drift after page 1 (pulls === 1), sets paused_drift, and does not advance second cursor", async () => {
    let verifyCount = 0;
    let pulls = 0;

    const driftingProvider: BrokerSyncProvider = {
      id: "drift-broker",
      version: "1.0.0",
      capabilities: () => ({
        accounts: ["taxable"],
        events: ["fill"],
        historyFrom: "2020-01-01",
        gaps: [],
        remoteRevoke: false,
      }),
      connect: async () => ({ id: "ref-drift", provider: "drift-broker" }),
      verifyPermissions: async (_ctx, ref) => {
        verifyCount++;
        // Call 1 (connect) & Call 2 (before page 1): read-only
        // Call 3 (before page 2): expanded to 'trade'!
        return {
          ref,
          verified: true,
          grants: verifyCount <= 2 ? ["read"] : ["read", "trade"],
          accounts: ["ACC-D"],
          checkedAt: "2026-12-21T12:00:00.000Z",
          evidence: "verified",
        };
      },
      listAccounts: async () => [
        { remoteRef: "ACC-D", label: "Main", kind: "taxable" },
      ],
      pullEvents: async (_ctx, _ref, account, period, cursor) => {
        pulls++;
        return {
          account,
          period,
          rows: [
            {
              externalId: `DRIFT-FILL-${pulls}`,
              version: 1,
              kind: "fill",
              at: "2026-06-15T10:00:00.000Z",
              trade: {
                portfolioId,
                instrument: { id: instrumentId, symbol: "EUNL", currency: "EUR" },
                kind: "buy",
                occurredAt: "2026-06-15T10:00:00.000Z",
                sequence: pulls,
                taxDay: "2026-06-15",
                quantity: { atoms: 100_000_000n, scale: 8 },
                gross: { minor: 10_000n, currency: "EUR" },
                fee: { minor: 0n, currency: "EUR" },
                externalId: `DRIFT-FILL-${pulls}`,
              },
              cash: null,
              withheld: null,
              fee: null,
            },
          ],
          next: cursor === null ? "page-2" : "page-3",
          gaps: [],
        };
      },
      pullPositions: async () => [],
      pullBalances: async () => [],
      revoke: async () => undefined,
    };

    const connId = await withScope(
      ownerCtx,
      async (tx) => {
        const id = await connectBroker(
          tx,
          ownerCtx,
          driftingProvider,
          { method: "api", secret: new TextEncoder().encode("DRIFT-SECRET") },
          ["ACC-D"],
          { keyring },
        );
        await tx.client.query(
          `UPDATE public.broker_accounts SET portfolio_id = $2::uuid WHERE connection_id = $1::uuid`,
          [id, portfolioId],
        );
        return id;
      },
      { pool: appPool },
    );

    const diff = await syncBroker(ownerCtx, connId, driftingProvider, {
      pool: appPool,
      keyring,
    });

    expect(pulls).toBe(1);
    expect(diff.added).toBe(1);

    // Connection status must be paused_drift
    const connRow = await adminPool.query<{ status: string }>(
      `SELECT status FROM public.broker_connections WHERE id = $1::uuid`,
      [connId],
    );
    expect(connRow.rows[0]?.status).toBe("paused_drift");

    // Checkpoint must stay at page-2 (first page's next cursor), NOT page-3
    const cpRow = await adminPool.query<{ cursor: string | null }>(
      `SELECT cursor FROM public.broker_checkpoints`,
    );
    expect(cpRow.rows[0]?.cursor).toBe("page-2");
  });

  it("terminates cleanly on looped cursor and performs 0 writes when broker_sync is disabled", async () => {
    let loopPulls = 0;
    const loopProvider: BrokerSyncProvider = {
      id: "loop-broker",
      version: "1.0.0",
      capabilities: () => ({
        accounts: ["taxable"],
        events: ["fill"],
        historyFrom: "2020-01-01",
        gaps: [],
        remoteRevoke: false,
      }),
      connect: async () => ({ id: "ref-loop", provider: "loop-broker" }),
      verifyPermissions: async (_ctx, ref) => ({
        ref,
        verified: true,
        grants: ["read"],
        accounts: ["ACC-L"],
        checkedAt: "2026-12-21T12:00:00.000Z",
        evidence: "verified",
      }),
      listAccounts: async () => [
        { remoteRef: "ACC-L", label: "Loop", kind: "taxable" },
      ],
      pullEvents: async (_ctx, _ref, account, period) => {
        loopPulls++;
        return {
          account,
          period,
          rows: [],
          next: "same-cursor-forever",
          gaps: [],
        };
      },
      pullPositions: async () => [],
      pullBalances: async () => [],
      revoke: async () => undefined,
    };

    const connId = await withScope(
      ownerCtx,
      async (tx) => {
        const id = await connectBroker(
          tx,
          ownerCtx,
          loopProvider,
          { method: "api", secret: new TextEncoder().encode("LOOP-SECRET") },
          ["ACC-L"],
          { keyring },
        );
        await tx.client.query(
          `UPDATE public.broker_accounts SET portfolio_id = $2::uuid WHERE connection_id = $1::uuid`,
          [id, portfolioId],
        );
        return id;
      },
      { pool: appPool },
    );

    await syncBroker(ownerCtx, connId, loopProvider, {
      pool: appPool,
      keyring,
    });
    // Pulls page 1 (returns "same-cursor-forever"), pulls page 2 (returns "same-cursor-forever" again -> loop detected & stops!)
    expect(loopPulls).toBe(2);

    // Disable broker_sync -> syncBroker performs 0 writes and 0 pulls
    const offRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-42-off" },
      payload: { enabledModules: ["investments_net_worth"] },
    });
    expect(offRes.statusCode).toBe(200);

    const pullsBefore = loopPulls;
    const disabledDiff = await syncBroker(ownerCtx, connId, loopProvider, {
      pool: appPool,
      keyring,
    });
    expect(loopPulls).toBe(pullsBefore);
    expect(disabledDiff.added).toBe(0);
  });
});
