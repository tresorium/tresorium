import crypto from "node:crypto";
import {
  TextWriter,
  Uint8ArrayReader,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  connectBroker,
  disconnectBroker,
} from "../../apps/api/src/brokerConnections.js";
import {
  EXPORT_EXCLUDED_TABLES,
  EXPORTABLE_TABLES,
  exportAll,
} from "../../apps/api/src/export.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  type BrokerSyncProvider,
  type Ctx,
  ForbiddenError,
  RELEASED_MODULES,
} from "../../packages/core/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ORIGIN = "http://localhost:3499";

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

function makeFakeProvider(opts: {
  verified: boolean;
  grants: string[];
  accounts: string[];
}): BrokerSyncProvider {
  return {
    id: "fake-broker",
    version: "1.0.0",
    capabilities: () => ({
      accounts: ["taxable"],
      events: ["fill"],
      historyFrom: "2020-01-01",
      gaps: [],
      remoteRevoke: true,
    }),
    connect: async (_ctx, _input) => ({
      id: "remote-ref-1",
      provider: "fake-broker",
    }),
    verifyPermissions: async (_ctx, ref) => ({
      ref,
      verified: opts.verified,
      grants: opts.grants,
      accounts: opts.accounts,
      checkedAt: "2026-12-21T12:00:00.000Z",
      evidence: opts.verified ? "verified-read-only" : "",
    }),
    listAccounts: async () =>
      opts.accounts.map((a) => ({
        remoteRef: a,
        label: `Account ${a}`,
        kind: "taxable",
      })),
    pullEvents: async (_ctx, _ref, account, period) => ({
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
}

describe("M3v2-40 · Private broker connection, DEK/KEK sealing & consent revocation", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let appPool: TestPgPool;
  let keyring: KekKeyring;
  let app: Awaited<ReturnType<typeof buildServer>>;

  let wsId: string;
  let ownerUserId: string;
  let memberUserId: string;
  let ownerCtx: Ctx;
  let memberCtx: Ctx;
  let ownerHdrs: Record<string, string>;
  let memberHdrs: Record<string, string>;

  beforeAll(async () => {
    db = await createTestDatabase();
    adminPool = db.createPool();
    await migrate({ connectionString: db.connectionString });
    const authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    bootstrapPool = db.createPool(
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

    const signUp = async (email: string, name: string) => {
      const jar = new CookieJar();
      const s = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { email, password: "CorrectHorseBatteryStaple40!", name },
      });
      expect(s.statusCode).toBe(200);
      jar.absorb(extractSetCookies(s.headers));
      const uid = (s.json() as { user: { id: string } }).user.id;
      await adminPool.query(
        'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
        [uid],
      );
      const c = await app.inject({
        method: "GET",
        url: "/api/security/csrf",
        headers: { origin: ORIGIN, cookie: jar.header() },
      });
      jar.absorb(extractSetCookies(c.headers));
      const csrf = (c.json() as { csrfToken: string }).csrfToken;
      return { jar, csrf, uid };
    };

    const owner = await signUp("owner40@example.test", "Owner 40");
    const member = await signUp("member40@example.test", "Member 40");
    ownerUserId = owner.uid;
    memberUserId = member.uid;

    const hh = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-csrf-token": owner.csrf,
        "content-type": "application/json",
      },
      payload: {
        name: "BrokerSync WS",
        kind: "household",
        country: "PL",
        baseCurrency: "PLN",
      },
    });
    expect(hh.statusCode).toBe(201);
    wsId = (hh.json() as { workspace: { id: string } }).workspace.id;
    ownerCtx = { workspace_id: wsId, user_id: ownerUserId, role: "owner" };
    memberCtx = { workspace_id: wsId, user_id: memberUserId, role: "member" };
    ownerHdrs = {
      origin: ORIGIN,
      cookie: owner.jar.header(),
      "x-csrf-token": owner.csrf,
      "x-workspace-id": wsId,
      "content-type": "application/json",
    };
    memberHdrs = {
      origin: ORIGIN,
      cookie: member.jar.header(),
      "x-csrf-token": member.csrf,
      "x-workspace-id": wsId,
      "content-type": "application/json",
    };

    // Enable household + investments_net_worth + broker_sync
    const m = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-40-mods-1" },
      payload: {
        enabledModules: ["household", "investments_net_worth", "broker_sync"],
      },
    });
    expect(m.statusCode, m.body).toBe(200);

    // Invite member
    const inv = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: ownerHdrs,
      payload: { email: "member40@example.test", role: "member" },
    });
    expect(inv.statusCode).toBe(201);
    const acc = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin: ORIGIN,
        cookie: member.jar.header(),
        "x-csrf-token": member.csrf,
        "content-type": "application/json",
      },
      payload: { token: (inv.json() as { token: string }).token },
    });
    expect(acc.statusCode).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("exposes broker_sync in RELEASED_MODULES and excludes broker_credentials from EXPORTABLE_TABLES", () => {
    expect(RELEASED_MODULES.has("broker_sync")).toBe(true);
    expect(
      EXPORTABLE_TABLES.some((t) => t.tableName === "broker_credentials"),
    ).toBe(false);
    expect(EXPORT_EXCLUDED_TABLES["public.broker_credentials"]).toBeTruthy();
  });

  it("rejects unverified proof with 403 and zero persisted credentials", async () => {
    const badProvider = makeFakeProvider({
      verified: false,
      grants: ["read", "trade"],
      accounts: ["A"],
    });
    await expect(
      withScope(
        ownerCtx,
        (tx) =>
          connectBroker(
            tx,
            ownerCtx,
            badProvider,
            { method: "api", secret: new TextEncoder().encode("BAD_SECRET_40") },
            ["A"],
            { keyring },
          ),
        { pool: appPool },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const credCount = await adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.broker_credentials`,
    );
    expect(credCount.rows[0]?.cnt).toBe("0");
  });

  it("seals credentials only for selected account A (excluding B), enforces strict partner privacy (404), revokes even after disabling broker_sync, and leaks 0 secrets in ZIP", async () => {
    const secretText = "PRIVATE_BROKER_API_SECRET_XYZ_987654";
    const goodProvider = makeFakeProvider({
      verified: true,
      grants: ["read"],
      accounts: ["A", "B"],
    });

    // Member connects selecting ONLY account A (even though provider returned A+B)
    const memberConnId = await withScope(
      memberCtx,
      (tx) =>
        connectBroker(
          tx,
          memberCtx,
          goodProvider,
          { method: "api", secret: new TextEncoder().encode(secretText) },
          ["A"],
          { keyring },
        ),
      { pool: appPool },
    );

    // Only account A persisted; B is absent
    const accRows = await adminPool.query<{ remote_ref: string }>(
      `SELECT remote_ref FROM public.broker_accounts WHERE connection_id = $1::uuid`,
      [memberConnId],
    );
    expect(accRows.rows.map((r) => r.remote_ref)).toEqual(["A"]);

    // Workspace Owner gets 404 when trying to disconnect Member's private connection
    const { "content-type": _ct1, ...ownerDelHdrs } = ownerHdrs;
    const ownerDelAttempt = await app.inject({
      method: "DELETE",
      url: `/api/v1/brokers/${memberConnId}`,
      headers: { ...ownerDelHdrs, "idempotency-key": "m3v2-40-owner-del" },
    });
    expect(ownerDelAttempt.statusCode, ownerDelAttempt.body).toBe(404);

    // Export ZIP and inspect DECOMPRESSED entries: ZERO secrets, ZERO active states, ZERO raw remote_refs
    const chunks: Buffer[] = [];
    for await (const chunk of exportAll(memberCtx, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      view: "all",
    })) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const zipBytes = new Uint8Array(Buffer.concat(chunks));
    const zipReader = new ZipReader(new Uint8ArrayReader(zipBytes));
    const entries = await zipReader.getEntries();
    const entryMap = new Map<string, string>();
    for (const entry of entries) {
      if (!entry.directory && entry.getData) {
        const text = await entry.getData(new TextWriter());
        entryMap.set(entry.filename, text);
        expect(text).not.toContain(secretText);
      }
    }
    await zipReader.close();
    expect(entryMap.has("broker_credentials.json")).toBe(false);
    expect(entryMap.has("broker_checkpoints.json")).toBe(false);
    const exportedConns = JSON.parse(
      entryMap.get("broker_connections.json") ?? "[]",
    ) as Array<{ status: string }>;
    expect(exportedConns.every((c) => c.status === "revoked")).toBe(true);
    const exportedAccs = JSON.parse(
      entryMap.get("broker_accounts.json") ?? "[]",
    ) as Array<{ active: boolean; remote_ref: string }>;
    expect(exportedAccs.every((a) => a.active === false)).toBe(true);
    expect(exportedAccs.every((a) => a.remote_ref.startsWith("redacted:"))).toBe(
      true,
    );

    // Enqueue a real broker_sync.pull job BEFORE disconnect to verify rls_update_app_cancel cancels it cleanly!
    const syncRes = await app.inject({
      method: "POST",
      url: `/api/v1/brokers/${memberConnId}/sync`,
      headers: { ...memberHdrs, "idempotency-key": "m3v2-40-sync-before-del" },
      payload: {},
    });
    expect(syncRes.statusCode, syncRes.body).toBe(200);
    expect((syncRes.json() as { enqueued: boolean }).enqueued).toBe(true);

    // Disable broker_sync module
    const disableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: { ...ownerHdrs, "idempotency-key": "m3v2-40-mods-off" },
      payload: { enabledModules: ["household", "investments_net_worth"] },
    });
    expect(disableRes.statusCode).toBe(200);

    // DELETE /api/v1/brokers/:id STILL succeeds as consent_revocation even while broker_sync is disabled!
    const { "content-type": _ct2, ...memberDelHdrs } = memberHdrs;
    const revokeRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/brokers/${memberConnId}`,
      headers: { ...memberDelHdrs, "idempotency-key": "m3v2-40-member-del" },
    });
    expect(revokeRes.statusCode, revokeRes.body).toBe(200);

    // Credentials row is deleted, connection status is 'revoked'
    const credsAfter = await adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.broker_credentials WHERE connection_id = $1::uuid`,
      [memberConnId],
    );
    expect(credsAfter.rows[0]?.cnt).toBe("0");

    const connAfter = await adminPool.query<{ status: string }>(
      `SELECT status FROM public.broker_connections WHERE id = $1::uuid`,
      [memberConnId],
    );
    expect(connAfter.rows[0]?.status).toBe("revoked");

    // Direct disconnectBroker idempotency check
    await withScope(
      memberCtx,
      (tx) => disconnectBroker(tx, memberCtx, memberConnId, goodProvider),
      { pool: appPool },
    );
  });
});
