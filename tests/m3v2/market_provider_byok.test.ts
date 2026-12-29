import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/api/src/server.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  createKeyring,
  rotateScopeDek,
  seal,
} from "../../apps/api/src/vault.js";
import { computeVisibleReportWatermark } from "../../apps/api/src/reports.js";
import { getDataHealth } from "../../apps/api/src/dataHealth.js";
import {
  MANUAL_CSV_KEY_FINGERPRINT,
  MANUAL_CSV_QUOTE_SOURCE,
  MANUAL_ENTRY_KEY_FINGERPRINT,
  MANUAL_ENTRY_QUOTE_SOURCE,
} from "../../apps/api/src/quotes.js";
import {
  clearMarketProviderTestState,
  computeMarketByokFingerprint,
  maskMarketApiKey,
} from "../../apps/api/src/marketProviders.js";
import {
  CryptoOverviewResponseSchema,
  GetMarketProvidersResponseSchema,
  MarketProviderStatusDtoSchema,
  MetalsOverviewResponseSchema,
  SpotQuoteResponseSchema,
  TestMarketProviderResponseSchema,
} from "../../packages/contracts/src/http.js";
import {
  type Ctx,
  type Currency,
  type Day,
  type Id,
  type PriceProvider,
  type Quote,
  type Scope,
} from "../../packages/core/src/index.js";
import { migrate, type ScopeDb, withScope } from "../../packages/db/src/index.js";
import {
  COINGECKO_API_ORIGIN,
  COINGECKO_PRO_API_ORIGIN,
  CoinGeckoProvider,
} from "../../packages/providers/src/coingecko.js";
import { createEnableProvider } from "../../packages/providers/src/enable.js";
import { createOfflineMockAgent } from "../../packages/providers/src/fx.js";
import {
  clearInFlightQuoteState,
  computeSpotTtlSeconds,
  isMarketSessionOpen,
} from "../../packages/providers/src/quotes.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

interface LoggedInUser {
  readonly userId: Id;
  readonly email: string;
  readonly cookieHeader: string;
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

function createTxTrackingPool(inner: TestPgPool): {
  readonly pool: ScopeDb;
  readonly getActiveTransactions: () => number;
  readonly getCommittedTransactions: () => number;
} {
  let activeTransactions = 0;
  let committedTransactions = 0;
  const pool: ScopeDb = {
    async connect() {
      const client = await inner.connect();
      let clientInTx = false;
      const origQuery = client.query.bind(client);
      const origRelease = client.release.bind(client);
      const wrappedClient = Object.create(client) as typeof client;
      wrappedClient.query = ((...args: Parameters<typeof origQuery>) => {
        const sql =
          typeof args[0] === "string"
            ? args[0]
            : typeof (args[0] as { text?: unknown } | undefined)?.text === "string"
              ? String((args[0] as { text: string }).text)
              : "";
        const normalized = sql.trim().toUpperCase();
        if (normalized.startsWith("BEGIN")) {
          if (!clientInTx) {
            clientInTx = true;
            activeTransactions += 1;
          }
        } else if (
          normalized.startsWith("COMMIT") ||
          normalized.startsWith("ROLLBACK")
        ) {
          if (clientInTx) {
            clientInTx = false;
            activeTransactions = Math.max(0, activeTransactions - 1);
            if (normalized.startsWith("COMMIT")) {
              committedTransactions += 1;
            }
          }
        }
        return origQuery(...args);
      }) as typeof origQuery;
      wrappedClient.release = ((err?: Error | boolean) => {
        if (clientInTx) {
          clientInTx = false;
          activeTransactions = Math.max(0, activeTransactions - 1);
        }
        return origRelease(err);
      }) as typeof origRelease;
      return wrappedClient;
    },
  };
  return {
    pool,
    getActiveTransactions: () => activeTransactions,
    getCommittedTransactions: () => committedTransactions,
  };
}

async function loadScope(
  adminPool: TestPgPool,
  workspaceId: Id,
  visibility: "shared" | "private",
  ownerUserId?: Id,
): Promise<Scope> {
  const res = ownerUserId
    ? await adminPool.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: "shared" | "private";
      }>(
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid
           AND visibility = $2::text
           AND owner_user_id = $3::uuid`,
        [workspaceId, visibility, ownerUserId],
      )
    : await adminPool.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: "shared" | "private";
      }>(
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid
           AND visibility = $2::text
         ORDER BY id ASC
         LIMIT 1`,
        [workspaceId, visibility],
      );
  const row = res.rows[0];
  if (!row) {
    throw new Error(`Scope not found (${workspaceId}, ${visibility})`);
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

describe("Wave 5 Task 2 · Market Provider BYOK Vault, Safe DELETE /banks/config, CoinGecko Pro Origin & Scope-Isolated Quote Wiring", () => {
  const origin = "http://localhost:3000";
  const callbackUrl = `${origin}/api/v1/banks/callback`;
  const fixedNowIso = "2026-03-16T12:00:00.000Z";

  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let trackedAppPool: ReturnType<typeof createTxTrackingPool>;
  let mockAgent: ReturnType<typeof createOfflineMockAgent>;
  let customFxCalls = 0;

  let keyring: ReturnType<typeof createKeyring>;
  let app: Awaited<ReturnType<typeof buildServer>>;

  let ownerA: LoggedInUser;
  let memberB: LoggedInUser;
  let viewerC: LoggedInUser;
  let ownerB: LoggedInUser;

  let wsA: Id;
  let wsB: Id;
  let ctxA: Ctx;
  let ctxB: Ctx;
  let wsASharedScope: Scope;
  let wsAOwnerPrivateScope: Scope;
  let wsAMemberPrivateScope: Scope;
  let wsBSharedScope: Scope;

  let rsaPrivateKeyPem: string;
  let rsaPrivateKeyPem2: string;

  const readHeaders = (user: LoggedInUser, workspaceId: Id) => ({
    cookie: user.cookieHeader,
    "x-workspace-id": workspaceId,
  });

  const writeHeaders = (
    user: LoggedInUser,
    workspaceId: Id,
    idempKey: string = crypto.randomUUID(),
  ) => ({
    cookie: user.cookieHeader,
    origin,
    "x-csrf-token": user.csrfToken,
    "x-workspace-id": workspaceId,
    "idempotency-key": idempKey,
  });

  async function signUpVerifiedUser(name: string): Promise<LoggedInUser> {
    const email = `${name.toLowerCase().replace(/\s+/g, ".")}.${crypto.randomBytes(4).toString("hex")}@example.com`;
    const password = "Tresorium-Strong-Pass-2026!";

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin },
      payload: { email, password, name },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const body = signUpRes.json() as { user: { id: string } };
    const userId = body.user.id;

    await adminPool.query(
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
    expect(csrfToken.length).toBeGreaterThan(10);

    return {
      userId,
      email,
      cookieHeader: toCookieHeader(jar),
      csrfToken,
    };
  }

  beforeAll(async () => {
    const kp1 = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const kp2 = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    rsaPrivateKeyPem = kp1.privateKey;
    rsaPrivateKeyPem2 = kp2.privateKey;

    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
      { max: 20 },
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
      { max: 20 },
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );

    trackedAppPool = createTxTrackingPool(appPool);
    mockAgent = createOfflineMockAgent();

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    const countingLiveFxProvider: PriceProvider = {
      async spot(instrument: string, currency: Currency): Promise<Quote> {
        customFxCalls += 1;
        return {
          instrument,
          currency,
          value: { n: 4n, d: 1n },
          at: fixedNowIso,
          source: "test-counting-fx",
          basis: "fixing",
        };
      },
      async history(): Promise<Quote[]> {
        customFxCalls += 1;
        return [];
      },
    };

    app = await buildServer({
      logger: false,
      pool: appPool,
      scopePool: trackedAppPool.pool,
      workerPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      bankCallbackUrl: callbackUrl,
      marketDispatcher: mockAgent,
      bankDispatcher: mockAgent,
      fxOptions: {
        db: workerPool,
        liveProvider: countingLiveFxProvider,
      },
      now: () => fixedNowIso,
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

    ownerA = await signUpVerifiedUser("Owner Alpha");
    memberB = await signUpVerifiedUser("Member Beta");
    viewerC = await signUpVerifiedUser("Viewer Gamma");
    ownerB = await signUpVerifiedUser("Owner Workspace B");

    const hhA = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Household Alpha",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsA = hhA.workspace.id;
    ctxA = hhA.ctx;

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

    const hhB = await createHouseholdWorkspace(
      ownerB.userId,
      {
        name: "Household Beta",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    wsB = hhB.workspace.id;
    ctxB = hhB.ctx;

    // Enable investments_net_worth module in both workspaces
    for (const [owner, ws] of [
      [ownerA, wsA],
      [ownerB, wsB],
    ] as const) {
      const modRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: writeHeaders(owner, ws, `enable-inv-${ws}`),
        payload: { enabledModules: ["investments_net_worth", "data_health"] },
      });
      expect(modRes.statusCode).toBe(200);
    }

    wsASharedScope = await loadScope(adminPool, wsA, "shared");
    wsAOwnerPrivateScope = await loadScope(
      adminPool,
      wsA,
      "private",
      ownerA.userId,
    );
    wsAMemberPrivateScope = await loadScope(
      adminPool,
      wsA,
      "private",
      memberB.userId,
    );
    wsBSharedScope = await loadScope(adminPool, wsB, "shared");
  }, 60_000);

  beforeEach(() => {
    clearInFlightQuoteState();
    clearMarketProviderTestState();
    customFxCalls = 0;
  });

  afterAll(async () => {
    await app?.close();
    await mockAgent?.close();
    await db?.cleanup();
  }, 60_000);

  it("1. Owner CRUD, preserved recordId on update/rotation, envelope binding failure on tamper, preserved BYOK quotes on delete, and zero secret leak", async () => {
    const secretKeyV1 = "CG-DEMO-SUPER-SECRET-KEY-V1-998877";
    const secretKeyV2 = "CG-PRO-ROTATED-SECRET-KEY-V2-665544";

    expect(maskMarketApiKey(secretKeyV1)).not.toContain("SUPER-SECRET");
    expect(computeMarketByokFingerprint(wsA, "coingecko", secretKeyV1)).toMatch(
      /^[0-9a-f]{64}$/,
    );

    // PUT create
    const put1 = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/coingecko",
      headers: writeHeaders(ownerA, wsA, "cg-put-1"),
      payload: { apiKey: secretKeyV1, tier: "demo" },
    });
    expect(put1.statusCode).toBe(200);
    const status1 = MarketProviderStatusDtoSchema.parse(put1.json());
    expect(status1).toMatchObject({
      provider: "coingecko",
      configured: true,
      source: "vault",
      tier: "demo",
      canConfigure: true,
    });
    expect(JSON.stringify(status1)).not.toContain(secretKeyV1);

    const row1Res = await adminPool.query<{
      id: string;
      secret_dek_version: number;
      secret_nonce: Buffer;
      secret_tag: Buffer;
      secret_ciphertext: Buffer;
      revision: string;
    }>(
      `SELECT id, secret_dek_version, secret_nonce, secret_tag, secret_ciphertext, revision::text AS revision
       FROM public.market_provider_credentials
       WHERE workspace_id = $1::uuid AND provider = 'coingecko'`,
      [wsA],
    );
    expect(row1Res.rows).toHaveLength(1);
    const recordId = row1Res.rows[0]!.id;
    expect(row1Res.rows[0]!.secret_nonce.byteLength).toBe(12);
    expect(row1Res.rows[0]!.secret_tag.byteLength).toBe(16);
    expect(row1Res.rows[0]!.secret_ciphertext.toString("utf8")).not.toContain(
      secretKeyV1,
    );

    // Rotate shared scope DEK, then update credential -> MUST preserve recordId and re-seal under new DEK version!
    const rotated = await withScope(
      ctxA,
      async (tx) => await rotateScopeDek(tx, wsASharedScope, { keyring }),
      { pool: appPool },
    );
    expect(rotated.dekVersion).toBeGreaterThan(
      Number(row1Res.rows[0]!.secret_dek_version),
    );

    const put2 = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/coingecko",
      headers: writeHeaders(ownerA, wsA, "cg-put-2"),
      payload: { apiKey: secretKeyV2, tier: "pro" },
    });
    expect(put2.statusCode).toBe(200);
    const status2 = MarketProviderStatusDtoSchema.parse(put2.json());
    expect(status2.tier).toBe("pro");
    expect(JSON.stringify(status2)).not.toContain(secretKeyV2);

    const row2Res = await adminPool.query<{
      id: string;
      secret_dek_version: number;
      revision: string;
    }>(
      `SELECT id, secret_dek_version, revision::text AS revision
       FROM public.market_provider_credentials
       WHERE workspace_id = $1::uuid AND provider = 'coingecko'`,
      [wsA],
    );
    expect(row2Res.rows).toHaveLength(1);
    expect(row2Res.rows[0]!.id).toBe(recordId);
    expect(Number(row2Res.rows[0]!.secret_dek_version)).toBe(rotated.dekVersion);
    expect(Number(row2Res.rows[0]!.revision)).toBe(2);

    // Tamper envelope: seal payload claiming provider = "twelvedata" (or mismatched tier "demo") under the SAME recordId!
    const tamperedEnv = await withScope(
      ctxA,
      async (tx) =>
        await seal(
          tx,
          wsASharedScope,
          recordId,
          new Uint8Array(
            Buffer.from(
              JSON.stringify({
                v: 1,
                provider: "twelvedata",
                tier: "pro",
                apiKey: secretKeyV2,
              }),
              "utf8",
            ),
          ),
          { keyring },
        ),
      { pool: appPool },
    );
    await adminPool.query(
      `UPDATE public.market_provider_credentials
       SET secret_key_id = $2::uuid,
           secret_dek_version = $3::integer,
           secret_nonce = $4::bytea,
           secret_tag = $5::bytea,
           secret_ciphertext = $6::bytea
       WHERE id = $1::uuid`,
      [
        recordId,
        tamperedEnv.keyId,
        tamperedEnv.version,
        Buffer.from(tamperedEnv.nonce),
        Buffer.from(tamperedEnv.tag),
        Buffer.from(tamperedEnv.ciphertext),
      ],
    );

    const tamperTestRes = await app.inject({
      method: "POST",
      url: "/api/v1/market-providers/coingecko/test",
      headers: writeHeaders(ownerA, wsA, "cg-tamper-test"),
      payload: {},
    });
    expect([500, 422]).toContain(tamperTestRes.statusCode);
    expect(tamperTestRes.body).not.toContain(secretKeyV2);

    // Seed a cached BYOK quote, then DELETE credential -> cached BYOK quote MUST remain preserved!
    await withScope(
      ctxA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.byok_market_quotes (
             workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
             source, license_tier, instrument, mic, currency, basis, interval,
             effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
             delayed_seconds, fetched_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared', $4::text,
             'coingecko', 'byok', 'crypto:bitcoin', 'CRYPTO', 'USD', 'raw', '1day',
             '2026-03-15', '2026-03-15T23:59:59.000Z', 90000, 1, 1, true,
             60, $5::timestamptz
           )`,
          [
            wsASharedScope.workspace_id,
            wsASharedScope.scope_id,
            wsASharedScope.owner_user_id,
            computeMarketByokFingerprint(wsA, "coingecko", secretKeyV2),
            fixedNowIso,
          ],
        );
      },
      { pool: appPool },
    );

    const delRes = await app.inject({
      method: "DELETE",
      url: "/api/v1/market-providers/coingecko",
      headers: writeHeaders(ownerA, wsA, "cg-del-1"),
    });
    expect(delRes.statusCode).toBe(200);
    expect(MarketProviderStatusDtoSchema.parse(delRes.json())).toMatchObject({
      provider: "coingecko",
      configured: false,
      source: "none",
      tier: null,
      keyHint: null,
    });

    const cachedByokCount = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.byok_market_quotes
       WHERE workspace_id = $1::uuid AND instrument = 'crypto:bitcoin'`,
      [wsA],
    );
    expect(Number(cachedByokCount.rows[0]!.cnt)).toBe(1);

    // Zero secret leakage in audit_events
    const auditRows = await adminPool.query<{ action: string; user_agent: string | null }>(
      `SELECT action, user_agent FROM public.audit_events WHERE workspace_id = $1::uuid`,
      [wsA],
    );
    const auditDump = JSON.stringify(auditRows.rows);
    expect(auditDump).not.toContain(secretKeyV1);
    expect(auditDump).not.toContain(secretKeyV2);
    expect(auditRows.rows.some((r) => r.action === "market_provider.configure")).toBe(
      true,
    );
    expect(auditRows.rows.some((r) => r.action === "market_provider.delete")).toBe(
      true,
    );
  });

  it("2. CoinGecko Demo vs Pro host and header pinning", async () => {
    expect(COINGECKO_API_ORIGIN).toBe("https://api.coingecko.com");
    expect(COINGECKO_PRO_API_ORIGIN).toBe("https://pro-api.coingecko.com");

    const demoKey = "CG-DEMO-HOST-PIN-1111";
    const proKey = "CG-PRO-HOST-PIN-2222";
    let demoHits = 0;
    let proHits = 0;

    const demoPool = mockAgent.get("https://api.coingecko.com");
    demoPool
      .intercept({
        path: /\/api\/v3\/simple\/price/,
        method: "GET",
      })
      .reply((opts) => {
        demoHits += 1;
        const headers = opts.headers as Record<string, string>;
        expect(headers["x-cg-demo-api-key"]).toBe(demoKey);
        expect(headers["x-cg-pro-api-key"]).toBeUndefined();
        return {
          statusCode: 200,
          data: JSON.stringify({
            bitcoin: { usd: 88000.5, last_updated_at: 1773662400 },
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    const proPool = mockAgent.get("https://pro-api.coingecko.com");
    proPool
      .intercept({
        path: /\/api\/v3\/simple\/price/,
        method: "GET",
      })
      .reply((opts) => {
        proHits += 1;
        const headers = opts.headers as Record<string, string>;
        expect(headers["x-cg-pro-api-key"]).toBe(proKey);
        expect(headers["x-cg-demo-api-key"]).toBeUndefined();
        return {
          statusCode: 200,
          data: JSON.stringify({
            bitcoin: { usd: 88500.25, last_updated_at: 1773662400 },
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    const demoProvider = new CoinGeckoProvider({
      apiKey: demoKey,
      tier: "demo",
      dispatcher: mockAgent,
      requireApiKey: true,
    });
    const demoSpot = await demoProvider.spot("crypto:bitcoin", "USD");
    expect(demoSpot.value.n).toBeGreaterThan(0n);
    expect(demoHits).toBe(1);

    const proProvider = new CoinGeckoProvider({
      apiKey: proKey,
      tier: "pro",
      dispatcher: mockAgent,
      requireApiKey: true,
    });
    const proSpot = await proProvider.spot("crypto:bitcoin", "USD");
    expect(proSpot.value.n).toBeGreaterThan(0n);
    expect(proHits).toBe(1);
  });

  it("3. RBAC & unconditional viewer cache-only (zero HTTP even with custom fxOptions) + manual:entry same-day override merge on ALL cache-only branches", async () => {
    const cgKey = "CG-RBAC-TEST-KEY-5555";
    const putCg = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/coingecko",
      headers: writeHeaders(ownerA, wsA, "rbac-cg-put"),
      payload: { apiKey: cgKey, tier: "demo" },
    });
    expect(putCg.statusCode).toBe(200);

    // Member & viewer read masked GET /market-providers, get 403 on mutations & DELETE /banks/config
    for (const actor of [memberB, viewerC]) {
      const getRes = await app.inject({
        method: "GET",
        url: "/api/v1/market-providers",
        headers: readHeaders(actor, wsA),
      });
      expect(getRes.statusCode).toBe(200);
      const parsed = GetMarketProvidersResponseSchema.parse(getRes.json());
      expect(parsed.canConfigure).toBe(false);
      const cg = parsed.providers.find((p) => p.provider === "coingecko")!;
      expect(cg.configured).toBe(true);
      expect(cg.source).toBe("vault");
      expect(cg.canConfigure).toBe(false);
      expect(cg.keyHint).toBe(maskMarketApiKey(cgKey));
      expect(JSON.stringify(parsed)).not.toContain(cgKey);

      const putDenied = await app.inject({
        method: "PUT",
        url: "/api/v1/market-providers/coingecko",
        headers: writeHeaders(actor, wsA, `denied-put-${actor.userId}`),
        payload: { apiKey: "CG-ILLEGAL-9999", tier: "demo" },
      });
      expect(putDenied.statusCode).toBe(403);

      const delDenied = await app.inject({
        method: "DELETE",
        url: "/api/v1/market-providers/coingecko",
        headers: writeHeaders(actor, wsA, `denied-del-${actor.userId}`),
      });
      expect(delDenied.statusCode).toBe(403);

      const testDenied = await app.inject({
        method: "POST",
        url: "/api/v1/market-providers/coingecko/test",
        headers: writeHeaders(actor, wsA, `denied-test-${actor.userId}`),
        payload: {},
      });
      expect(testDenied.statusCode).toBe(403);

      const delBankDenied = await app.inject({
        method: "DELETE",
        url: "/api/v1/banks/config",
        headers: writeHeaders(actor, wsA, `denied-bank-del-${actor.userId}`),
      });
      expect(delBankDenied.statusCode).toBe(403);
    }

    // Seed shared automated market_quotes (revision = 3) AND conflicting shared manual:entry override (revision = 1) on SAME effectiveDay 2026-03-16
    // for equity:XNAS:MSFT, crypto:bitcoin, and metal:XAU
    const conflictDay: Day = "2026-03-16";
    for (const row of [
      { source: "twelvedata", tier: "public", inst: "equity:XNAS:MSFT", mic: "XNAS", ccy: "USD", basis: "raw", interval: "spot", n: "400", d: "1", at: "2026-03-16T11:00:00.000Z", rev: 3 },
      { source: "twelvedata", tier: "public", inst: "equity:XNAS:MSFT", mic: "XNAS", ccy: "USD", basis: "raw", interval: "1day", n: "400", d: "1", at: "2026-03-16T11:00:00.000Z", rev: 3 },
      { source: "coingecko", tier: "public", inst: "crypto:bitcoin", mic: "CRYPTO", ccy: "PLN", basis: "raw", interval: "spot", n: "300000", d: "1", at: "2026-03-16T11:00:00.000Z", rev: 3 },
      { source: "coingecko", tier: "public", inst: "crypto:bitcoin", mic: "CRYPTO", ccy: "PLN", basis: "raw", interval: "1day", n: "300000", d: "1", at: "2026-03-16T11:00:00.000Z", rev: 3 },
      { source: "metalpriceapi", tier: "free", inst: "metal:XAU", mic: "", ccy: "USD", basis: "raw", interval: "spot", n: "2900", d: "1", at: "2026-03-16T11:00:00.000Z", rev: 3 },
      { source: "metalpriceapi", tier: "free", inst: "metal:XAU", mic: "", ccy: "USD", basis: "raw", interval: "1day", n: "2900", d: "1", at: "2026-03-16T11:00:00.000Z", rev: 3 },
      // Seed cached USD/PLN fixing so metals conversion does not need live FX
      { source: "nbp:table_a", tier: "public", inst: "USD/PLN", mic: "", ccy: "PLN", basis: "fixing", interval: "spot", n: "4", d: "1", at: "2026-03-16T10:00:00.000Z", rev: 1 },
    ]) {
      await workerPool.query(
        `INSERT INTO public.market_quotes (
           source, license_tier, instrument, mic, currency, basis, interval,
           effective_day, quoted_at, value_n, value_d, revision, is_current,
           delayed_seconds, fetched_at
         )
         VALUES (
           $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text,
           $8::date, $9::timestamptz, $10::numeric, $11::numeric, $12::integer, true,
           0, $13::timestamptz
         )`,
        [
          row.source,
          row.tier,
          row.inst,
          row.mic,
          row.ccy,
          row.basis,
          row.interval,
          conflictDay,
          row.at,
          row.n,
          row.d,
          row.rev,
          fixedNowIso,
        ],
      );
    }

    // Insert manual:entry overrides (revision = 1, earlier timestamp than automated quote!) in shared scope
    await withScope(
      ctxA,
      async (tx) => {
        for (const row of [
          { inst: "equity:XNAS:MSFT", mic: "XNAS", ccy: "USD", n: "455", d: "1" },
          { inst: "crypto:bitcoin", mic: "CRYPTO", ccy: "PLN", n: "333333", d: "1" },
          { inst: "metal:XAU", mic: "", ccy: "USD", n: "3100", d: "1" },
        ]) {
          await tx.client.query(
            `INSERT INTO public.byok_market_quotes (
               workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
               source, license_tier, instrument, mic, currency, basis, interval,
               effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
               delayed_seconds, fetched_at
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'shared', $4::text,
               $5::text, 'byok', $6::text, $7::text, $8::text, 'raw', '1day',
               $9::date, '2026-03-16T08:00:00.000Z', $10::numeric, $11::numeric, 1, true,
               0, $12::timestamptz
             )`,
            [
              wsASharedScope.workspace_id,
              wsASharedScope.scope_id,
              wsASharedScope.owner_user_id,
              MANUAL_ENTRY_KEY_FINGERPRINT,
              MANUAL_ENTRY_QUOTE_SOURCE,
              row.inst,
              row.mic,
              row.ccy,
              conflictDay,
              row.n,
              row.d,
              fixedNowIso,
            ],
          );
        }
      },
      { pool: appPool },
    );

    // Seed shared crypto manual position + shared metal lot so overviews include them
    const sharedCryptoPos = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/manual-positions",
      headers: writeHeaders(ownerA, wsA, "shared-btc-pos"),
      payload: {
        visibility: "shared",
        chain: "bitcoin",
        coingeckoId: "bitcoin",
        symbol: "BTC",
        tradeKind: "buy",
        quantity: { atoms: "100000000", scale: 8 },
        acquiredAt: "2026-03-01T10:00:00.000Z",
      },
    });
    expect(sharedCryptoPos.statusCode).toBe(201);

    const sharedMetalLot = await app.inject({
      method: "POST",
      url: "/api/v1/metals/lots",
      headers: writeHeaders(ownerA, wsA, "shared-xau-lot"),
      payload: {
        visibility: "shared",
        metalCode: "XAU",
        name: "Shared Gold Coin",
        form: "coin",
        units: 1,
        grossWeight: "31.1034768",
        grossUnit: "g",
        purityPerMille: "999.9",
        acquiredOn: "2026-03-01",
        cost: { minor: "1100000", currency: "PLN" },
      },
    });
    expect(sharedMetalLot.statusCode).toBe(201);

    // Viewer calls ALL 4 endpoints with viewActive=true&forceRefresh=true -> MUST make ZERO outbound HTTP & ZERO custom FX calls,
    // AND MUST return manual:entry override on the conflicting effectiveDay!
    customFxCalls = 0;

    const viewerSpot = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XNAS:MSFT&currency=USD&viewActive=true&forceRefresh=true",
      headers: readHeaders(viewerC, wsA),
    });
    expect(viewerSpot.statusCode).toBe(200);
    const viewerSpotBody = SpotQuoteResponseSchema.parse(viewerSpot.json());
    expect(viewerSpotBody.refreshSkipped).toBe(true);
    expect(viewerSpotBody.fromCache).toBe(true);
    expect(viewerSpotBody.cacheScope).toBe("manual_entry");
    expect(viewerSpotBody.quote?.source).toBe(MANUAL_ENTRY_QUOTE_SOURCE);
    expect(viewerSpotBody.quote?.decimalPrice).toBe("455");

    const viewerHist = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/history?kind=equity&instrument=equity:XNAS:MSFT&currency=USD&from=2026-03-16&to=2026-03-16&viewActive=true&forceRefresh=true",
      headers: readHeaders(viewerC, wsA),
    });
    expect(viewerHist.statusCode).toBe(200);
    const viewerHistBody = viewerHist.json();
    expect(viewerHistBody.refreshSkipped).toBe(true);
    expect(viewerHistBody.quotes).toHaveLength(1);
    expect(viewerHistBody.quotes[0].source).toBe(MANUAL_ENTRY_QUOTE_SOURCE);
    expect(viewerHistBody.quotes[0].decimalPrice).toBe("455");

    const viewerCrypto = await app.inject({
      method: "GET",
      url: "/api/v1/crypto/overview?view=all&currency=PLN&from=2026-03-16&to=2026-03-16&viewActive=true",
      headers: readHeaders(viewerC, wsA),
    });
    expect(viewerCrypto.statusCode).toBe(200);
    const viewerCryptoBody = CryptoOverviewResponseSchema.parse(viewerCrypto.json());
    const sharedBtcSeries = viewerCryptoBody.assetPrices.find(
      (s) => s.coingeckoId === "bitcoin" && s.visibility === "shared",
    );
    expect(sharedBtcSeries).toBeDefined();
    expect(sharedBtcSeries!.refreshSkipped).toBe(true);
    expect(sharedBtcSeries!.spotQuote?.source).toBe(MANUAL_ENTRY_QUOTE_SOURCE);
    expect(sharedBtcSeries!.spotQuote?.decimalPrice).toBe("333333");
    expect(sharedBtcSeries!.history[0]?.source).toBe(MANUAL_ENTRY_QUOTE_SOURCE);

    const viewerMetals = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview?view=all&unit=oz&currency=PLN&metal=XAU&from=2026-03-16&to=2026-03-16&viewActive=true",
      headers: readHeaders(viewerC, wsA),
    });
    expect(viewerMetals.statusCode).toBe(200);
    const viewerMetalsBody = MetalsOverviewResponseSchema.parse(viewerMetals.json());
    const sharedXauSeries = viewerMetalsBody.series.find(
      (s) => s.metalCode === "XAU" && s.visibility === "shared",
    );
    expect(sharedXauSeries).toBeDefined();
    expect(sharedXauSeries!.refreshSkipped).toBe(true);
    expect(sharedXauSeries!.spotQuote?.source).toBe(MANUAL_ENTRY_QUOTE_SOURCE);
    expect(sharedXauSeries!.spotQuote?.decimalPrice).toBe("3100");

    // Custom FX provider MUST NOT have been invoked by viewer even though fxOptions.liveProvider is configured!
    expect(customFxCalls).toBe(0);

    // Clean up coingecko credential from this test
    await app.inject({
      method: "DELETE",
      url: "/api/v1/market-providers/coingecko",
      headers: writeHeaders(ownerA, wsA, "rbac-cg-del"),
    });
  });

  it("4. Cross-tenant & private-vs-shared scope isolation (quotes, crypto/metals view=all visibility series, and data-health)", async () => {
    const tdKey = "TD-WS-A-PRIVATE-KEY-7777";
    const putTd = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/twelvedata",
      headers: writeHeaders(ownerA, wsA, "td-put-iso"),
      payload: { apiKey: tdKey, tier: "free" },
    });
    expect(putTd.statusCode).toBe(200);

    let tdHits = 0;
    const tdPool = mockAgent.get("https://api.twelvedata.com");
    tdPool
      .intercept({
        path: /\/quote\?/,
        method: "GET",
      })
      .reply((opts) => {
        tdHits += 1;
        const headers = opts.headers as Record<string, string>;
        const authHeader = headers.Authorization ?? headers.authorization;
        expect(authHeader).toBe(`apikey ${tdKey}`);
        // Also assert NO active DB transaction is held during GET /quotes/spot outbound HTTP!
        expect(trackedAppPool.getActiveTransactions()).toBe(0);
        return {
          statusCode: 200,
          data: JSON.stringify({
            symbol: "AAPL",
            mic_code: "XNAS",
            currency: "USD",
            datetime: "2026-03-16",
            timestamp: 1773662400,
            close: "212.50",
            basis: "raw",
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    // Workspace A fetches AAPL strictly in private scope
    const aaplRes = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XNAS:AAPL&currency=USD&visibility=private&viewActive=true",
      headers: readHeaders(ownerA, wsA),
    });
    expect(aaplRes.statusCode).toBe(200);
    const aaplBody = SpotQuoteResponseSchema.parse(aaplRes.json());
    expect(aaplBody.cacheScope).toBe("byok");
    expect(aaplBody.quote?.decimalPrice).toBe("212.5");
    expect(tdHits).toBe(1);

    // public.market_quotes MUST have 0 rows for equity:XNAS:AAPL
    const pubCount = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.market_quotes WHERE instrument = 'equity:XNAS:AAPL'`,
    );
    expect(Number(pubCount.rows[0]!.cnt)).toBe(0);

    // byok_market_quotes MUST have 1 row strictly in Workspace A private scope
    const byokRows = await adminPool.query<{
      workspace_id: string;
      scope_id: string;
      visibility: string;
    }>(
      `SELECT workspace_id, scope_id, visibility
       FROM public.byok_market_quotes
       WHERE instrument = 'equity:XNAS:AAPL'`,
    );
    expect(byokRows.rows).toHaveLength(1);
    expect(byokRows.rows[0]).toEqual({
      workspace_id: wsA,
      scope_id: wsAOwnerPrivateScope.scope_id,
      visibility: "private",
    });

    // Workspace A shared scope sees 0 rows (cache-only)
    const sharedCheck = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XNAS:AAPL&currency=USD&visibility=shared&viewActive=false",
      headers: readHeaders(ownerA, wsA),
    });
    expect(sharedCheck.statusCode).toBe(200);
    expect(SpotQuoteResponseSchema.parse(sharedCheck.json()).quote).toBeNull();

    // Workspace B (no key) receives quote: null, entitlementMissing: true with ZERO upstream calls!
    const wsBRes = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XNAS:AAPL&currency=USD&viewActive=true",
      headers: readHeaders(ownerB, wsB),
    });
    expect(wsBRes.statusCode).toBe(200);
    const wsBBody = SpotQuoteResponseSchema.parse(wsBRes.json());
    expect(wsBBody.quote).toBeNull();
    expect(wsBBody.entitlementMissing).toBe(true);
    expect(tdHits).toBe(1);

    // Private vs shared overview series isolation for SAME asset in view=all
    // Seed a private BTC manual position and a private XAU metal lot + distinct private manual:entry quotes
    const privCryptoPos = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/manual-positions",
      headers: writeHeaders(ownerA, wsA, "priv-btc-pos"),
      payload: {
        visibility: "private",
        chain: "bitcoin",
        coingeckoId: "bitcoin",
        symbol: "BTC",
        tradeKind: "buy",
        quantity: { atoms: "100000000", scale: 8 },
        acquiredAt: "2026-03-01T10:00:00.000Z",
      },
    });
    expect(privCryptoPos.statusCode).toBe(201);

    const privMetalLot = await app.inject({
      method: "POST",
      url: "/api/v1/metals/lots",
      headers: writeHeaders(ownerA, wsA, "priv-xau-lot"),
      payload: {
        visibility: "private",
        metalCode: "XAU",
        name: "Private Gold Coin",
        form: "coin",
        units: 1,
        grossWeight: "31.1034768",
        grossUnit: "g",
        purityPerMille: "999.9",
        acquiredOn: "2026-03-01",
        cost: { minor: "1100000", currency: "PLN" },
      },
    });
    expect(privMetalLot.statusCode).toBe(201);

    await withScope(
      ctxA,
      async (tx) => {
        for (const row of [
          { inst: "crypto:bitcoin", mic: "CRYPTO", ccy: "PLN", n: "410000", d: "1" },
          { inst: "metal:XAU", mic: "", ccy: "USD", n: "3500", d: "1" },
        ]) {
          await tx.client.query(
            `INSERT INTO public.byok_market_quotes (
               workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
               source, license_tier, instrument, mic, currency, basis, interval,
               effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
               delayed_seconds, fetched_at
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private', $4::text,
               $5::text, 'byok', $6::text, $7::text, $8::text, 'raw', '1day',
               '2026-03-16', '2026-03-16T09:00:00.000Z', $9::numeric, $10::numeric, 1, true,
               0, $11::timestamptz
             )`,
            [
              wsAOwnerPrivateScope.workspace_id,
              wsAOwnerPrivateScope.scope_id,
              wsAOwnerPrivateScope.owner_user_id,
              MANUAL_ENTRY_KEY_FINGERPRINT,
              MANUAL_ENTRY_QUOTE_SOURCE,
              row.inst,
              row.mic,
              row.ccy,
              row.n,
              row.d,
              fixedNowIso,
            ],
          );
        }
      },
      { pool: appPool },
    );

    const cryptoAllRes = await app.inject({
      method: "GET",
      url: "/api/v1/crypto/overview?view=all&currency=PLN&from=2026-03-16&to=2026-03-16&viewActive=false",
      headers: readHeaders(ownerA, wsA),
    });
    expect(cryptoAllRes.statusCode).toBe(200);
    const cryptoAll = CryptoOverviewResponseSchema.parse(cryptoAllRes.json());
    const privBtc = cryptoAll.assetPrices.find(
      (s) => s.coingeckoId === "bitcoin" && s.visibility === "private",
    );
    const sharedBtc = cryptoAll.assetPrices.find(
      (s) => s.coingeckoId === "bitcoin" && s.visibility === "shared",
    );
    expect(privBtc?.spotQuote?.decimalPrice).toBe("410000");
    expect(sharedBtc?.spotQuote?.decimalPrice).toBe("333333");

    const metalsAllRes = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview?view=all&unit=oz&currency=USD&metal=XAU&from=2026-03-16&to=2026-03-16&viewActive=false",
      headers: readHeaders(ownerA, wsA),
    });
    expect(metalsAllRes.statusCode).toBe(200);
    const metalsAll = MetalsOverviewResponseSchema.parse(metalsAllRes.json());
    const privXau = metalsAll.series.find(
      (s) => s.metalCode === "XAU" && s.visibility === "private",
    );
    const sharedXau = metalsAll.series.find(
      (s) => s.metalCode === "XAU" && s.visibility === "shared",
    );
    expect(privXau?.spotQuote?.decimalPrice).toBe("3500");
    expect(sharedXau?.spotQuote?.decimalPrice).toBe("3100");

    // Clean up twelvedata key
    await app.inject({
      method: "DELETE",
      url: "/api/v1/market-providers/twelvedata",
      headers: writeHeaders(ownerA, wsA, "td-del-iso"),
    });
  });

  it("5. No held DB tx during POST /market-providers/:provider/test + concurrent coalescing + HTTP 429 cooldown", async () => {
    const cgKey = "CG-COALESCE-429-KEY-3333";
    const putCg = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/coingecko",
      headers: writeHeaders(ownerA, wsA, "cg-coalesce-put"),
      payload: { apiKey: cgKey, tier: "demo" },
    });
    expect(putCg.statusCode).toBe(200);

    let upstreamCalls = 0;
    let resolveUpstreamEntered!: () => void;
    const upstreamEntered = new Promise<void>((resolve) => {
      resolveUpstreamEntered = resolve;
    });
    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });

    const cgPool = mockAgent.get("https://api.coingecko.com");
    cgPool
      .intercept({
        path: /\/api\/v3\/simple\/price/,
        method: "GET",
      })
      .reply(async () => {
        upstreamCalls += 1;
        // Assert ZERO active DB transactions while outbound HTTP runs!
        expect(trackedAppPool.getActiveTransactions()).toBe(0);
        resolveUpstreamEntered();
        await upstreamGate;
        return {
          statusCode: 200,
          data: JSON.stringify({
            bitcoin: { usd: 89123.45, last_updated_at: 1773662400 },
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    // Two concurrent identical test calls MUST coalesce into 1 upstream request
    const commitsBefore = trackedAppPool.getCommittedTransactions();
    const p1 = app.inject({
      method: "POST",
      url: "/api/v1/market-providers/coingecko/test",
      headers: writeHeaders(ownerA, wsA, "cg-test-c1"),
      payload: {},
    });
    const p2 = app.inject({
      method: "POST",
      url: "/api/v1/market-providers/coingecko/test",
      headers: writeHeaders(ownerA, wsA, "cg-test-c2"),
      payload: {},
    });
    // Wait deterministically until p1 is inside MockAgent AND both requests finished Phase-1 DB preRead
    await upstreamEntered;
    const deadline = Date.now() + 5_000;
    while (
      trackedAppPool.getCommittedTransactions() < commitsBefore + 2 &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 10));
    releaseUpstream();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(TestMarketProviderResponseSchema.parse(r1.json()).ok).toBe(true);
    expect(TestMarketProviderResponseSchema.parse(r2.json()).ok).toBe(true);
    expect(upstreamCalls).toBe(1);

    // Now return HTTP 429 -> triggers cooldown returning { ok: false, errorCode: "RATE_LIMITED" }
    // and immediate follow-up call MUST NOT hit upstream!
    cgPool
      .intercept({
        path: /\/api\/v3\/simple\/price/,
        method: "GET",
      })
      .reply(() => {
        upstreamCalls += 1;
        return {
          statusCode: 429,
          data: JSON.stringify({
            status: { error_code: 429, error_message: "Too Many Requests" },
          }),
          responseOptions: {
            headers: {
              "content-type": "application/json",
              "retry-after": "60",
            },
          },
        };
      });

    const r429 = await app.inject({
      method: "POST",
      url: "/api/v1/market-providers/coingecko/test",
      headers: writeHeaders(ownerA, wsA, "cg-test-429-1"),
      payload: {},
    });
    expect(r429.statusCode).toBe(200);
    const body429 = TestMarketProviderResponseSchema.parse(r429.json());
    expect(body429.ok).toBe(false);
    expect(body429.errorCode).toBe("RATE_LIMITED");
    expect(upstreamCalls).toBe(2);

    // Follow-up during cooldown MUST NOT hit upstream!
    const rCooldown = await app.inject({
      method: "POST",
      url: "/api/v1/market-providers/coingecko/test",
      headers: writeHeaders(ownerA, wsA, "cg-test-429-2"),
      payload: {},
    });
    expect(rCooldown.statusCode).toBe(200);
    const bodyCooldown = TestMarketProviderResponseSchema.parse(rCooldown.json());
    expect(bodyCooldown.ok).toBe(false);
    expect(bodyCooldown.errorCode).toBe("RATE_LIMITED");
    expect(upstreamCalls).toBe(2);

    await app.inject({
      method: "DELETE",
      url: "/api/v1/market-providers/coingecko",
      headers: writeHeaders(ownerA, wsA, "cg-coalesce-del"),
    });
  });

  it("6. Env fallback defaults OFF and when TRESORIUM_ALLOW_ENV_MARKET_KEYS=true still isolates quotes into byok_market_quotes", async () => {
    const prevAllow = process.env.TRESORIUM_ALLOW_ENV_MARKET_KEYS;
    const prevTdKey = process.env.TWELVEDATA_API_KEY;
    const envTdKey = "TD-ENV-FALLBACK-KEY-8888";

    try {
      delete process.env.TRESORIUM_ALLOW_ENV_MARKET_KEYS;
      process.env.TWELVEDATA_API_KEY = envTdKey;

      const offRes = await app.inject({
        method: "GET",
        url: "/api/v1/market-providers",
        headers: readHeaders(ownerB, wsB),
      });
      expect(offRes.statusCode).toBe(200);
      const offTd = GetMarketProvidersResponseSchema.parse(
        offRes.json(),
      ).providers.find((p) => p.provider === "twelvedata")!;
      expect(offTd.configured).toBe(false);
      expect(offTd.source).toBe("none");

      // Turn opt-in env fallback ON
      process.env.TRESORIUM_ALLOW_ENV_MARKET_KEYS = "true";

      const onRes = await app.inject({
        method: "GET",
        url: "/api/v1/market-providers",
        headers: readHeaders(ownerB, wsB),
      });
      expect(onRes.statusCode).toBe(200);
      const onTd = GetMarketProvidersResponseSchema.parse(
        onRes.json(),
      ).providers.find((p) => p.provider === "twelvedata")!;
      expect(onTd.configured).toBe(true);
      expect(onTd.source).toBe("env");
      expect(JSON.stringify(onTd)).not.toContain(envTdKey);

      const tdPool = mockAgent.get("https://api.twelvedata.com");
      tdPool
        .intercept({
          path: /\/quote\?/,
          method: "GET",
        })
        .reply((opts) => {
          const headers = opts.headers as Record<string, string>;
          const authHeader = headers.Authorization ?? headers.authorization;
          expect(authHeader).toBe(`apikey ${envTdKey}`);
          return {
            statusCode: 200,
            data: JSON.stringify({
              symbol: "NVDA",
              mic_code: "XNAS",
              currency: "USD",
              datetime: "2026-03-16",
              timestamp: 1773662400,
              close: "135.75",
              basis: "raw",
            }),
            responseOptions: { headers: { "content-type": "application/json" } },
          };
        });

      const quoteRes = await app.inject({
        method: "GET",
        url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XNAS:NVDA&currency=USD&visibility=shared&viewActive=true",
        headers: readHeaders(ownerB, wsB),
      });
      expect(quoteRes.statusCode).toBe(200);
      const quoteBody = SpotQuoteResponseSchema.parse(quoteRes.json());
      expect(quoteBody.cacheScope).toBe("byok");
      expect(quoteBody.quote?.decimalPrice).toBe("135.75");

      // Env-sourced quote MUST NOT touch public.market_quotes!
      const pubNvda = await adminPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.market_quotes WHERE instrument = 'equity:XNAS:NVDA'`,
      );
      expect(Number(pubNvda.rows[0]!.cnt)).toBe(0);

      const byokNvda = await adminPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM public.byok_market_quotes
         WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND instrument = 'equity:XNAS:NVDA'`,
        [wsB, wsBSharedScope.scope_id],
      );
      expect(Number(byokNvda.rows[0]!.cnt)).toBe(1);
    } finally {
      if (prevAllow === undefined) {
        delete process.env.TRESORIUM_ALLOW_ENV_MARKET_KEYS;
      } else {
        process.env.TRESORIUM_ALLOW_ENV_MARKET_KEYS = prevAllow;
      }
      if (prevTdKey === undefined) {
        delete process.env.TWELVEDATA_API_KEY;
      } else {
        process.env.TWELVEDATA_API_KEY = prevTdKey;
      }
    }
  });

  it("7. Safe DELETE /api/v1/banks/config, incompatible PUT guard (409 BANK_CONFIG_IN_USE), and Phase-3 race revalidation (409 BANK_CONFIG_CHANGED + callback remote revoke)", async () => {
    const appIdV1 = "enable-app-v1";
    const appIdV2 = "enable-app-v2";

    // Owner configures Enable Banking in vault
    const putBank1 = await app.inject({
      method: "PUT",
      url: "/api/v1/banks/config",
      headers: writeHeaders(ownerA, wsA, "bank-put-v1"),
      payload: {
        appId: appIdV1,
        privateKeyPem: rsaPrivateKeyPem,
        redirectUrl: callbackUrl,
      },
    });
    expect(putBank1.statusCode).toBe(200);
    expect(putBank1.json()).toMatchObject({
      configured: true,
      source: "vault",
    });

    // Helper: seed member's private bank connection directly via adminPool
    const memberConnId = crypto.randomUUID();
    const dummySessionEnv = await withScope(
      { workspace_id: wsA, user_id: memberB.userId, role: "member" },
      async (tx) =>
        await seal(
          tx,
          wsAMemberPrivateScope,
          memberConnId,
          new Uint8Array(
            Buffer.from(
              JSON.stringify({
                v: 1,
                provider: "enable_banking",
                sessionId: "sess-member-private-1",
                aspspName: "mBank",
                aspspCountry: "PL",
                psuType: "personal",
                authorizedAt: fixedNowIso,
              }),
              "utf8",
            ),
          ),
          { keyring },
        ),
      { pool: appPool },
    );
    await adminPool.query(
      `INSERT INTO public.bank_connections (
         id, workspace_id, scope_id, owner_user_id, visibility,
         connected_by_user_id, provider, aspsp_name, aspsp_country, psu_type,
         status, valid_until,
         session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
         $4::uuid, 'enable_banking', 'mBank', 'PL', 'personal',
         'active', now() + interval '30 days',
         $5::uuid, $6::integer, $7::bytea, $8::bytea, $9::bytea
       )`,
      [
        memberConnId,
        wsAMemberPrivateScope.workspace_id,
        wsAMemberPrivateScope.scope_id,
        wsAMemberPrivateScope.owner_user_id,
        dummySessionEnv.keyId,
        dummySessionEnv.version,
        Buffer.from(dummySessionEnv.nonce),
        Buffer.from(dummySessionEnv.tag),
        Buffer.from(dummySessionEnv.ciphertext),
      ],
    );

    // 7a. Active private member connection blocks DELETE and incompatible PUT (different appId) with 409 BANK_CONFIG_IN_USE and zero private member details!
    const delBlockedConn = await app.inject({
      method: "DELETE",
      url: "/api/v1/banks/config",
      headers: writeHeaders(ownerA, wsA, "bank-del-blocked-conn"),
    });
    expect(delBlockedConn.statusCode).toBe(409);
    expect(delBlockedConn.json().code).toBe("BANK_CONFIG_IN_USE");
    expect(delBlockedConn.body).not.toContain(memberConnId);
    expect(delBlockedConn.body).not.toContain(memberB.userId);
    expect(delBlockedConn.body).not.toContain("mBank");

    const putDiffAppBlocked = await app.inject({
      method: "PUT",
      url: "/api/v1/banks/config",
      headers: writeHeaders(ownerA, wsA, "bank-put-diff-blocked"),
      payload: {
        appId: appIdV2,
        privateKeyPem: rsaPrivateKeyPem2,
        redirectUrl: callbackUrl,
      },
    });
    expect(putDiffAppBlocked.statusCode).toBe(409);
    expect(putDiffAppBlocked.json().code).toBe("BANK_CONFIG_IN_USE");

    // Rotating key for SAME appId succeeds even while dependencies exist!
    const putSameAppOk = await app.inject({
      method: "PUT",
      url: "/api/v1/banks/config",
      headers: writeHeaders(ownerA, wsA, "bank-put-same-ok"),
      payload: {
        appId: appIdV1,
        privateKeyPem: rsaPrivateKeyPem2,
        redirectUrl: callbackUrl,
      },
    });
    expect(putSameAppOk.statusCode).toBe(200);

    // 7b. Phase-3 race in POST /banks/connections/:id/reconnect (credential replaced mid-flight during Phase 2!)
    const ebPool = mockAgent.get("https://api.enablebanking.com");
    ebPool
      .intercept({
        path: "/auth",
        method: "POST",
      })
      .reply(async () => {
        // Simulate mid-flight credential replacement between Phase 1 and Phase 3!
        await adminPool.query(
          `UPDATE public.bank_provider_credentials
           SET app_id = $2::text, revision = revision + 1
           WHERE workspace_id = $1::uuid`,
          [wsA, appIdV2],
        );
        return {
          statusCode: 200,
          data: JSON.stringify({
            url: "https://auth.enablebanking.com/reconnect-race",
            authorization_id: "auth-race-1",
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    const reconnectRaceRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${memberConnId}/reconnect`,
      headers: writeHeaders(memberB, wsA, "reconnect-race-1"),
      payload: { validDays: 90 },
    });
    expect(reconnectRaceRes.statusCode).toBe(409);
    expect(reconnectRaceRes.json().code).toBe("BANK_CONFIG_CHANGED");

    const statesAfterReconnectRace = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.bank_auth_states WHERE workspace_id = $1::uuid`,
      [wsA],
    );
    expect(Number(statesAfterReconnectRace.rows[0]!.cnt)).toBe(0);

    // Restore appIdV1 and mark connection revoked so we can test auth_states, revoke job, connect race, callback race, and final delete
    await adminPool.query(
      `UPDATE public.bank_provider_credentials SET app_id = $2::text WHERE workspace_id = $1::uuid`,
      [wsA, appIdV1],
    );
    await adminPool.query(
      `UPDATE public.bank_connections
       SET status = 'revoked',
           revoked_at = now(),
           session_key_id = NULL,
           session_dek_version = NULL,
           session_nonce = NULL,
           session_tag = NULL,
           session_ciphertext = NULL
       WHERE id = $1::uuid`,
      [memberConnId],
    );

    // 7c. Recently-consumed bank_auth_states row blocks DELETE with 409 BANK_CONFIG_IN_USE
    const recentStateId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO public.bank_auth_states (
         id, workspace_id, scope_id, owner_user_id, visibility,
         user_id, provider, state_hash, aspsp_name, aspsp_country, psu_type,
         redirect_url, valid_until, expires_at, consumed_at
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
         $4::uuid, 'enable_banking', $5::text, 'mBank', 'PL', 'personal',
         $6::text, now() + interval '90 days', now() + interval '10 minutes', now()
       )`,
      [
        recentStateId,
        wsAMemberPrivateScope.workspace_id,
        wsAMemberPrivateScope.scope_id,
        wsAMemberPrivateScope.owner_user_id,
        crypto.createHash("sha256").update("recent-state-1").digest("hex"),
        callbackUrl,
      ],
    );

    const delBlockedState = await app.inject({
      method: "DELETE",
      url: "/api/v1/banks/config",
      headers: writeHeaders(ownerA, wsA, "bank-del-blocked-state"),
    });
    expect(delBlockedState.statusCode).toBe(409);
    expect(delBlockedState.json().code).toBe("BANK_CONFIG_IN_USE");

    // Clear state, add running banks.revoke_session job -> still 409 BANK_CONFIG_IN_USE
    await adminPool.query(
      `DELETE FROM public.bank_auth_states WHERE id = $1::uuid`,
      [recentStateId],
    );
    const revokeJobId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO public.job_outbox (
         id, workspace_id, scope_id, owner_user_id, visibility,
         actor_user_id, actor_role, actor_epoch,
         kind, module_key, resource_id, effect_window, dedupe_key, status
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
         $4::uuid, 'member', 1,
         'banks.revoke_session', NULL, $5::uuid, 'revoke:1', $6::text, 'running'
       )`,
      [
        revokeJobId,
        wsAMemberPrivateScope.workspace_id,
        wsAMemberPrivateScope.scope_id,
        wsAMemberPrivateScope.owner_user_id,
        memberConnId,
        `banks.revoke_session:${revokeJobId}`,
      ],
    );

    const delBlockedJob = await app.inject({
      method: "DELETE",
      url: "/api/v1/banks/config",
      headers: writeHeaders(ownerA, wsA, "bank-del-blocked-job"),
    });
    expect(delBlockedJob.statusCode).toBe(409);
    expect(delBlockedJob.json().code).toBe("BANK_CONFIG_IN_USE");

    await adminPool.query(`DELETE FROM public.job_outbox WHERE id = $1::uuid`, [
      revokeJobId,
    ]);

    // 7d. Phase-3 race in POST /api/v1/banks/connect: credential deleted mid-flight -> 409 BANK_CONFIG_CHANGED & 0 bank_auth_states!
    ebPool
      .intercept({
        path: "/auth",
        method: "POST",
      })
      .reply(async () => {
        await adminPool.query(
          `DELETE FROM public.bank_provider_credentials WHERE workspace_id = $1::uuid`,
          [wsA],
        );
        return {
          statusCode: 200,
          data: JSON.stringify({
            url: "https://auth.enablebanking.com/connect-race",
            authorization_id: "auth-connect-race",
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    const connectRaceRes = await app.inject({
      method: "POST",
      url: "/api/v1/banks/connect",
      headers: writeHeaders(ownerA, wsA, "connect-race-1"),
      payload: {
        aspspName: "mBank",
        aspspCountry: "PL",
        visibility: "private",
        psuType: "personal",
      },
    });
    expect(connectRaceRes.statusCode).toBe(409);
    expect(connectRaceRes.json().code).toBe("BANK_CONFIG_CHANGED");

    const statesAfterConnectRace = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.bank_auth_states WHERE workspace_id = $1::uuid`,
      [wsA],
    );
    expect(Number(statesAfterConnectRace.rows[0]!.cnt)).toBe(0);

    // Re-seed vault config for callback Phase-3 race test
    const putBankAgain = await app.inject({
      method: "PUT",
      url: "/api/v1/banks/config",
      headers: writeHeaders(ownerA, wsA, "bank-put-v1-again"),
      payload: {
        appId: appIdV1,
        privateKeyPem: rsaPrivateKeyPem,
        redirectUrl: callbackUrl,
      },
    });
    expect(putBankAgain.statusCode).toBe(200);

    // 7e. Phase-3 race in GET /api/v1/banks/callback: credential replaced mid-flight -> 409 BANK_CONFIG_CHANGED, 0 new connections, AND remote DELETE /sessions/:id called!
    const rawCallbackState = crypto.randomBytes(24).toString("base64url");
    const callbackStateHash = crypto
      .createHash("sha256")
      .update(rawCallbackState, "utf8")
      .digest("hex");
    await adminPool.query(
      `INSERT INTO public.bank_auth_states (
         workspace_id, scope_id, owner_user_id, visibility,
         user_id, provider, state_hash, aspsp_name, aspsp_country, psu_type,
         redirect_url, valid_until, expires_at
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         $3::uuid, 'enable_banking', $4::text, 'mBank', 'PL', 'personal',
         $5::text, now() + interval '90 days', now() + interval '10 minutes'
       )`,
      [
        wsAOwnerPrivateScope.workspace_id,
        wsAOwnerPrivateScope.scope_id,
        wsAOwnerPrivateScope.owner_user_id,
        callbackStateHash,
        callbackUrl,
      ],
    );

    const raceSessionId = "sess-callback-race-99";
    let remoteRevokeCalls = 0;

    ebPool
      .intercept({
        path: "/sessions",
        method: "POST",
      })
      .reply(() => ({
        statusCode: 200,
        data: JSON.stringify({
          session_id: raceSessionId,
          aspsp: { name: "mBank", country: "PL" },
          psu_type: "personal",
          access: { valid_until: "2026-06-15T00:00:00.000Z" },
          accounts: [
            {
              uid: "acc-uid-1",
              account_id: { iban: "PL61109010140000071219812874" },
              name: "eKonto",
              currency: "PLN",
              cash_account_type: "CACC",
            },
          ],
        }),
        responseOptions: { headers: { "content-type": "application/json" } },
      }));

    ebPool
      .intercept({
        path: `/sessions/${raceSessionId}`,
        method: "GET",
      })
      .reply(async () => {
        // Simulate mid-flight credential replacement before Phase 3!
        await adminPool.query(
          `UPDATE public.bank_provider_credentials
           SET app_id = $2::text, revision = revision + 1
           WHERE workspace_id = $1::uuid`,
          [wsA, appIdV2],
        );
        return {
          statusCode: 200,
          data: JSON.stringify({
            status: "AUTHORIZED",
            aspsp: { name: "mBank", country: "PL" },
            psu_type: "personal",
            access: { valid_until: "2026-06-15T00:00:00.000Z" },
            accounts: ["acc-uid-1"],
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    ebPool
      .intercept({
        path: `/sessions/${raceSessionId}`,
        method: "DELETE",
      })
      .reply(() => {
        remoteRevokeCalls += 1;
        return {
          statusCode: 200,
          data: JSON.stringify({ message: "OK" }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    const callbackRaceRes = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=auth-code-race&state=${encodeURIComponent(rawCallbackState)}`,
      headers: {
        ...readHeaders(ownerA, wsA),
        accept: "application/json",
      },
    });
    expect(callbackRaceRes.statusCode).toBe(409);
    expect(callbackRaceRes.json().code).toBe("BANK_CONFIG_CHANGED");
    expect(remoteRevokeCalls).toBe(1);

    // No non-revoked bank_connections inserted!
    const activeConnsAfterCallback = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.bank_connections
       WHERE workspace_id = $1::uuid AND status <> 'revoked'`,
      [wsA],
    );
    expect(Number(activeConnsAfterCallback.rows[0]!.cnt)).toBe(0);

    // Clear consumed auth state so all dependencies === 0, then DELETE /api/v1/banks/config succeeds 200!
    await adminPool.query(
      `DELETE FROM public.bank_auth_states WHERE workspace_id = $1::uuid`,
      [wsA],
    );

    const delBankOk = await app.inject({
      method: "DELETE",
      url: "/api/v1/banks/config",
      headers: writeHeaders(ownerA, wsA, "bank-del-ok"),
    });
    expect(delBankOk.statusCode).toBe(200);
    expect(delBankOk.json()).toMatchObject({
      configured: false,
      source: "none",
      appIdMasked: null,
    });

    const statusAfterDel = await app.inject({
      method: "GET",
      url: "/api/v1/banks/status",
      headers: readHeaders(ownerA, wsA),
    });
    expect(statusAfterDel.statusCode).toBe(200);
    expect(statusAfterDel.json()).toMatchObject({
      configured: false,
      source: "none",
      appIdMasked: null,
    });

    const bankDeleteAudits = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.audit_events
       WHERE workspace_id = $1::uuid AND action = 'bank.config_delete'`,
      [wsA],
    );
    expect(Number(bankDeleteAudits.rows[0]!.cnt)).toBe(1);
  });

  it("8. Report watermark invalidation immediately reflects writes to byok_market_quotes in visible scopes", async () => {
    const before = await withScope(
      ctxB,
      async (tx) =>
        await computeVisibleReportWatermark(tx, [wsBSharedScope.scope_id]),
      { pool: appPool },
    );

    // Insert a BYOK quote into Workspace A (invisible to Workspace B) -> Workspace B watermark MUST stay identical
    await withScope(
      ctxA,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.byok_market_quotes (
             workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
             source, license_tier, instrument, mic, currency, basis, interval,
             effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
             delayed_seconds, fetched_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared', $4::text,
             $5::text, 'byok', 'equity:XNAS:AMZN', 'XNAS', 'USD', 'raw', '1day',
             '2026-03-16', '2026-03-16T12:00:00.000Z', 200, 1, 1, true,
             0, $6::timestamptz
           )`,
          [
            wsASharedScope.workspace_id,
            wsASharedScope.scope_id,
            wsASharedScope.owner_user_id,
            MANUAL_CSV_KEY_FINGERPRINT,
            MANUAL_CSV_QUOTE_SOURCE,
            fixedNowIso,
          ],
        );
      },
      { pool: appPool },
    );

    const afterOtherWs = await withScope(
      ctxB,
      async (tx) =>
        await computeVisibleReportWatermark(tx, [wsBSharedScope.scope_id]),
      { pool: appPool },
    );
    expect(afterOtherWs.sig).toBe(before.sig);

    // Now write a BYOK quote in Workspace B shared scope -> Workspace B watermark MUST change immediately!
    await withScope(
      ctxB,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.byok_market_quotes (
             workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
             source, license_tier, instrument, mic, currency, basis, interval,
             effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
             delayed_seconds, fetched_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared', $4::text,
             $5::text, 'byok', 'equity:XNAS:GOOG', 'XNAS', 'USD', 'raw', '1day',
             '2026-03-16', '2026-03-16T12:00:00.000Z', 175, 1, 1, true,
             0, $6::timestamptz
           )`,
          [
            wsBSharedScope.workspace_id,
            wsBSharedScope.scope_id,
            wsBSharedScope.owner_user_id,
            MANUAL_ENTRY_KEY_FINGERPRINT,
            MANUAL_ENTRY_QUOTE_SOURCE,
            fixedNowIso,
          ],
        );
      },
      { pool: appPool },
    );

    const afterSameWs = await withScope(
      ctxB,
      async (tx) =>
        await computeVisibleReportWatermark(tx, [wsBSharedScope.scope_id]),
      { pool: appPool },
    );
    expect(afterSameWs.sig).not.toBe(before.sig);
  });

  it("9. Active-provider manual:entry override precedence & vault-BYOK backfill gate without injected quoteProviders", async () => {
    const tdKey = "TD-BACKFILL-AND-MERGE-KEY-9999";
    const putTd = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/twelvedata",
      headers: writeHeaders(ownerB, wsB, "td-put-bf"),
      payload: { apiKey: tdKey, tier: "free" },
    });
    expect(putTd.statusCode).toBe(200);

    // Seed manual:entry override for equity:XNAS:GOOG2 on 2026-03-16 (value 175)
    await withScope(
      ctxB,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.byok_market_quotes (
             workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
             source, license_tier, instrument, mic, currency, basis, interval,
             effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
             delayed_seconds, fetched_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'shared', $4::text,
             $5::text, 'byok', 'equity:XNAS:GOOG2', 'XNAS', 'USD', 'raw', '1day',
             '2026-03-16', '2026-03-16T08:00:00.000Z', 175, 1, 1, true,
             0, $6::timestamptz
           )`,
          [
            wsBSharedScope.workspace_id,
            wsBSharedScope.scope_id,
            wsBSharedScope.owner_user_id,
            MANUAL_ENTRY_KEY_FINGERPRINT,
            MANUAL_ENTRY_QUOTE_SOURCE,
            fixedNowIso,
          ],
        );
      },
      { pool: appPool },
    );

    // Now live provider returns 160 on the SAME effectiveDay 2026-03-16 -> manual:entry (175) MUST win!
    const tdPool = mockAgent.get("https://api.twelvedata.com");
    tdPool
      .intercept({
        path: /\/quote\?.*symbol=GOOG2/,
        method: "GET",
      })
      .reply(() => ({
        statusCode: 200,
        data: JSON.stringify({
          symbol: "GOOG2",
          mic_code: "XNAS",
          currency: "USD",
          datetime: "2026-03-16",
          timestamp: 1773662400,
          close: "160.00",
          basis: "raw",
        }),
        responseOptions: { headers: { "content-type": "application/json" } },
      }));

    const mergedSpotRes = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XNAS:GOOG2&currency=USD&visibility=shared&viewActive=true",
      headers: readHeaders(ownerB, wsB),
    });
    expect(mergedSpotRes.statusCode).toBe(200);
    const mergedSpot = SpotQuoteResponseSchema.parse(mergedSpotRes.json());
    expect(mergedSpot.cacheScope).toBe("manual_entry");
    expect(mergedSpot.quote?.source).toBe(MANUAL_ENTRY_QUOTE_SOURCE);
    expect(mergedSpot.quote?.decimalPrice).toBe("175");

    // Verify POST /api/v1/net-worth/backfill triggers vault-BYOK prefetch (Gate 2) with NO injected quoteProviders!
    const instRes = await app.inject({
      method: "POST",
      url: "/api/v1/instruments",
      headers: writeHeaders(ownerB, wsB, "bf-inst-1"),
      payload: {
        kind: "equity",
        symbol: "META",
        mic: "XNAS",
        currency: "USD",
        name: "Meta Platforms",
      },
    });
    expect(instRes.statusCode).toBe(201);
    const instId = instRes.json().instrument.id as Id;

    const portRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerB, wsB, "bf-port-1"),
      payload: {
        name: "US Brokerage",
        visibility: "shared",
        currency: "USD",
        taxWrapper: "taxable",
      },
    });
    expect(portRes.statusCode).toBe(201);
    const portId = portRes.json().portfolio.id as Id;

    const tradeRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerB, wsB, "bf-trade-1"),
      payload: {
        portfolioId: portId,
        kind: "buy",
        instrumentId: instId,
        occurredAt: "2026-03-14T15:00:00.000Z",
        taxDay: "2026-03-14",
        quantity: { atoms: "1000000", scale: 6 },
        gross: { minor: "50000", currency: "USD" },
        fee: { minor: "0", currency: "USD" },
      },
    });
    expect(tradeRes.statusCode).toBe(201);

    let timeSeriesHits = 0;
    tdPool
      .intercept({
        path: /\/time_series\?.*symbol=META/,
        method: "GET",
      })
      .reply(() => {
        timeSeriesHits += 1;
        return {
          statusCode: 200,
          data: JSON.stringify({
            status: "ok",
            meta: {
              symbol: "META",
              interval: "1day",
              currency: "USD",
              exchange_timezone: "America/New_York",
              mic_code: "XNAS",
              adjust: "none",
            },
            values: [
              { datetime: "2026-03-16", close: "610.00", basis: "raw" },
            ],
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    const bfRes = await app.inject({
      method: "POST",
      url: "/api/v1/net-worth/backfill",
      headers: writeHeaders(ownerB, wsB, "bf-run-1"),
      payload: {
        view: "ours",
        from: "2026-03-14",
        to: "2026-03-16",
        publish: true,
      },
    });
    expect(bfRes.statusCode, bfRes.body).toBe(200);
    expect(timeSeriesHits).toBe(1);

    // Written strictly to byok_market_quotes, NEVER public.market_quotes!
    const pubMetaCnt = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.market_quotes WHERE instrument = 'equity:XNAS:META'`,
    );
    expect(Number(pubMetaCnt.rows[0]!.cnt)).toBe(0);
    const byokMetaCnt = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.byok_market_quotes
       WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND instrument = 'equity:XNAS:META'`,
      [wsB, wsBSharedScope.scope_id],
    );
    expect(Number(byokMetaCnt.rows[0]!.cnt)).toBeGreaterThanOrEqual(1);

    await app.inject({
      method: "DELETE",
      url: "/api/v1/market-providers/twelvedata",
      headers: writeHeaders(ownerB, wsB, "td-del-bf"),
    });

    // Also verify dataHealth preserves scope & currency separation:
    // Create a shared holding of STALECO (stale 2026-03-10 USD quote) AND a fresh private BYOK quote (2026-03-16 USD)
    // plus a fresh shared EUR quote (wrong currency) -> shared USD holding MUST STILL report VALUATION_STALE!
    const staleInstRes = await app.inject({
      method: "POST",
      url: "/api/v1/instruments",
      headers: writeHeaders(ownerB, wsB, "dh-inst-1"),
      payload: {
        kind: "equity",
        symbol: "STALECO",
        mic: "XNAS",
        currency: "USD",
        name: "Stale Co",
      },
    });
    expect(staleInstRes.statusCode).toBe(201);
    const staleInstId = staleInstRes.json().instrument.id as Id;

    const staleTradeRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerB, wsB, "dh-trade-1"),
      payload: {
        portfolioId: portId,
        kind: "buy",
        instrumentId: staleInstId,
        occurredAt: "2026-03-10T15:00:00.000Z",
        taxDay: "2026-03-10",
        quantity: { atoms: "1000000", scale: 6 },
        gross: { minor: "10000", currency: "USD" },
        fee: { minor: "0", currency: "USD" },
      },
    });
    expect(staleTradeRes.statusCode).toBe(201);

    const recomputeLotsRes = await app.inject({
      method: "POST",
      url: `/api/v1/portfolios/${portId}/lots/recompute`,
      headers: writeHeaders(ownerB, wsB, "dh-recompute-1"),
      payload: {},
    });
    expect(recomputeLotsRes.statusCode).toBe(200);

    const wsBOwnerPrivateScope = await loadScope(
      adminPool,
      wsB,
      "private",
      ownerB.userId,
    );
    await withScope(
      ctxB,
      async (tx) => {
        // Stale shared USD quote on 2026-03-10
        await tx.client.query(
          `INSERT INTO public.byok_market_quotes (
             workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
             source, license_tier, instrument, mic, currency, basis, interval,
             effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
             delayed_seconds, fetched_at
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::text,
              $5::text, 'byok', 'equity:XNAS:STALECO', 'XNAS', 'USD', 'raw', '1day',
              '2026-03-10', '2026-03-10T16:00:00.000Z', 100, 1, 1, true, 0, $6::timestamptz),
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::text,
              $5::text, 'byok', 'equity:XNAS:STALECO', 'XNAS', 'EUR', 'raw', '1day',
              '2026-03-16', '2026-03-16T16:00:00.000Z', 95, 1, 1, true, 0, $6::timestamptz),
             ($1::uuid, $7::uuid, $8::uuid, 'private', $4::text,
              $5::text, 'byok', 'equity:XNAS:STALECO', 'XNAS', 'USD', 'raw', '1day',
              '2026-03-16', '2026-03-16T16:00:00.000Z', 110, 1, 1, true, 0, $6::timestamptz)`,
          [
            wsBSharedScope.workspace_id,
            wsBSharedScope.scope_id,
            wsBSharedScope.owner_user_id,
            MANUAL_ENTRY_KEY_FINGERPRINT,
            MANUAL_ENTRY_QUOTE_SOURCE,
            fixedNowIso,
            wsBOwnerPrivateScope.scope_id,
            wsBOwnerPrivateScope.owner_user_id,
          ],
        );
      },
      { pool: appPool },
    );

    const dhReport = await withScope(
      ctxB,
      async (tx) =>
        await getDataHealth(tx, "all", {
          from: "2026-03-01",
          to: "2026-03-17",
        }),
      { pool: appPool },
    );
    const staleIssue = dhReport.value.find(
      (i) => i.code === "VALUATION_STALE" && i.resourceId === staleInstId,
    );
    expect(staleIssue).toBeDefined();
    expect(staleIssue!.params?.lastQuoteDay).toBe("2026-03-10");
  });

  it("10. Review Fix #1: POST /market-providers/:provider/test does not corrupt saved last_tested_at/last_test_ok on candidate tier override or concurrent PUT tier/revision change", async () => {
    const savedKey = "CG-FIX1-SAVED-DEMO-KEY-9999";

    const putDemo = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/coingecko",
      headers: writeHeaders(ownerA, wsA, "fix1-put-demo"),
      payload: { apiKey: savedKey, tier: "demo" },
    });
    expect(putDemo.statusCode).toBe(200);

    // First probe saved demo key cleanly -> records lastTestOk = true & lastTestedAt
    const demoPool = mockAgent.get(COINGECKO_API_ORIGIN);
    demoPool
      .intercept({
        path: (p) => p.startsWith("/api/v3/simple/price"),
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify({
          bitcoin: { usd: 88000, last_updated_at: 1773756000 },
        }),
        { headers: { "content-type": "application/json" } },
      );

    const testDemo = await app.inject({
      method: "POST",
      url: "/api/v1/market-providers/coingecko/test",
      headers: writeHeaders(ownerA, wsA, "fix1-test-demo"),
      payload: {},
    });
    expect(testDemo.statusCode).toBe(200);
    expect(testDemo.json().ok).toBe(true);

    const statusAfterDemo = await app.inject({
      method: "GET",
      url: "/api/v1/market-providers",
      headers: readHeaders(ownerA, wsA),
    });
    expect(statusAfterDemo.statusCode).toBe(200);
    const cgAfterDemo = GetMarketProvidersResponseSchema.parse(
      statusAfterDemo.json(),
    ).providers.find((p) => p.provider === "coingecko")!;
    expect(cgAfterDemo.tier).toBe("demo");
    expect(cgAfterDemo.lastTestOk).toBe(true);
    expect(cgAfterDemo.lastTestedAt).not.toBeNull();
    const originalTestedAt = cgAfterDemo.lastTestedAt;

    // 10a. Probe saved key with candidate tier override ("pro") that fails -> MUST NOT overwrite saved demo status!
    const proPool = mockAgent.get(COINGECKO_PRO_API_ORIGIN);
    proPool
      .intercept({
        path: (p) => p.startsWith("/api/v3/simple/price"),
        method: "GET",
      })
      .reply(401, JSON.stringify({ error: "Invalid Pro API key" }), {
        headers: { "content-type": "application/json" },
      });

    const testCandidateTier = await app.inject({
      method: "POST",
      url: "/api/v1/market-providers/coingecko/test",
      headers: writeHeaders(ownerA, wsA, "fix1-test-candidate-pro"),
      payload: { tier: "pro" },
    });
    expect(testCandidateTier.statusCode).toBe(200);
    expect(testCandidateTier.json().ok).toBe(false);
    expect(testCandidateTier.json().tier).toBe("pro");

    const statusAfterCandidate = await app.inject({
      method: "GET",
      url: "/api/v1/market-providers",
      headers: readHeaders(ownerA, wsA),
    });
    const cgAfterCandidate = GetMarketProvidersResponseSchema.parse(
      statusAfterCandidate.json(),
    ).providers.find((p) => p.provider === "coingecko")!;
    expect(cgAfterCandidate.tier).toBe("demo");
    expect(cgAfterCandidate.lastTestOk).toBe(true);
    expect(cgAfterCandidate.lastTestedAt).toBe(originalTestedAt);

    // 10b. Concurrent PUT changing provider_tier with SAME apiKey while demo test is in-flight -> Phase 3 MUST NOT overwrite reset status!
    demoPool
      .intercept({
        path: (p) => p.startsWith("/api/v3/simple/price"),
        method: "GET",
      })
      .reply(async () => {
        const concurrentPut = await app.inject({
          method: "PUT",
          url: "/api/v1/market-providers/coingecko",
          headers: writeHeaders(ownerA, wsA, "fix1-concurrent-put-pro"),
          payload: { apiKey: savedKey, tier: "pro" },
        });
        expect(concurrentPut.statusCode).toBe(200);
        return {
          statusCode: 200,
          data: JSON.stringify({
            bitcoin: { usd: 88100, last_updated_at: 1773756060 },
          }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      });

    const testRacingPut = await app.inject({
      method: "POST",
      url: "/api/v1/market-providers/coingecko/test",
      headers: writeHeaders(ownerA, wsA, "fix1-test-racing-put"),
      payload: {},
    });
    expect(testRacingPut.statusCode).toBe(200);
    expect(testRacingPut.json().ok).toBe(true);

    const statusAfterRace = await app.inject({
      method: "GET",
      url: "/api/v1/market-providers",
      headers: readHeaders(ownerA, wsA),
    });
    const cgAfterRace = GetMarketProvidersResponseSchema.parse(
      statusAfterRace.json(),
    ).providers.find((p) => p.provider === "coingecko")!;
    expect(cgAfterRace.tier).toBe("pro");
    expect(cgAfterRace.lastTestOk).toBeNull();
    expect(cgAfterRace.lastTestedAt).toBeNull();

    await app.inject({
      method: "DELETE",
      url: "/api/v1/market-providers/coingecko",
      headers: writeHeaders(ownerA, wsA, "fix1-cleanup"),
    });
  });

  it("11. Review Fixes #2 & #6: fetchNbpGoldPanel isolates private manual overrides from view=ours, and GET /metals/overview top-level metadata reflects workspace BYOK MetalpriceAPI tier", async () => {
    const wsAOwnerPrivate = await loadScope(
      adminPool,
      wsA,
      "private",
      ownerA.userId,
    );
    const wsAShared = await loadScope(adminPool, wsA, "shared");
    const ownerCtx: Ctx = {
      workspace_id: wsA,
      user_id: ownerA.userId,
      role: "owner",
    };

    // Seed shared (350 PLN/g) and private (999 PLN/g) manual:entry goldPL:XAU quotes on same day
    await withScope(
      ownerCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.byok_market_quotes (
             workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
             source, license_tier, instrument, mic, currency, basis, interval,
             effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
             delayed_seconds, fetched_at
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::text,
              $5::text, 'byok', 'goldPL:XAU', '', 'PLN', 'fixing', '1day',
              '2026-03-16', '2026-03-16T12:00:00.000Z', 350, 1, 1, true, 0, $6::timestamptz),
             ($1::uuid, $7::uuid, $8::uuid, 'private', $4::text,
              $5::text, 'byok', 'goldPL:XAU', '', 'PLN', 'fixing', '1day',
              '2026-03-16', '2026-03-16T12:00:00.000Z', 999, 1, 1, true, 0, $6::timestamptz)`,
          [
            wsA,
            wsAShared.scope_id,
            wsAShared.owner_user_id,
            MANUAL_ENTRY_KEY_FINGERPRINT,
            MANUAL_ENTRY_QUOTE_SOURCE,
            fixedNowIso,
            wsAOwnerPrivate.scope_id,
            wsAOwnerPrivate.owner_user_id,
          ],
        );
      },
      { pool: appPool },
    );

    // 11a. view=ours MUST NOT leak private manual goldPL:XAU override (must return shared 350, not private 999)
    const oursMetals = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview?view=ours&currency=PLN&unit=g&from=2026-03-15&to=2026-03-17&viewActive=false",
      headers: readHeaders(ownerA, wsA),
    });
    expect(oursMetals.statusCode).toBe(200);
    const oursParsed = MetalsOverviewResponseSchema.parse(oursMetals.json());
    expect(oursParsed.nbpGold.latestQuote?.decimalPrice).toBe("350");
    expect(
      oursParsed.nbpGold.history.some((q) => q.decimalPrice === "999"),
    ).toBe(false);

    // view=mine MUST return private manual goldPL:XAU override (999)
    const mineMetals = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview?view=mine&currency=PLN&unit=g&from=2026-03-15&to=2026-03-17&viewActive=false",
      headers: readHeaders(ownerA, wsA),
    });
    expect(mineMetals.statusCode).toBe(200);
    const mineParsed = MetalsOverviewResponseSchema.parse(mineMetals.json());
    expect(mineParsed.nbpGold.latestQuote?.decimalPrice).toBe("999");

    // 11b. Finding #6: Workspace BYOK MetalpriceAPI paid tier drives top-level recommendedPollIntervalSeconds & delayedSeconds
    const metalKey = "MP-PAID-TIER-KEY-6666";
    const putMetal = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/metalpriceapi",
      headers: writeHeaders(ownerA, wsA, "fix6-put-metal-paid"),
      payload: { apiKey: metalKey, tier: "paid" },
    });
    expect(putMetal.statusCode).toBe(200);

    const mpPool = mockAgent.get("https://api.metalpriceapi.com");
    mpPool
      .intercept({
        path: (p) => p.startsWith("/v1/latest"),
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify({
          success: true,
          base: "USD",
          timestamp: 1773756000,
          unit: "troy_oz",
          rates: { USDXAU: 3000 },
        }),
        { headers: { "content-type": "application/json" } },
      );
    mpPool
      .intercept({
        path: (p) => p.startsWith("/v1/timeframe"),
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify({
          success: true,
          base: "USD",
          unit: "troy_oz",
          rates: {
            "2026-03-16": { USDXAU: 3000 },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );

    const nbpPool = mockAgent.get("https://api.nbp.pl");
    nbpPool
      .intercept({
        path: (p) => p.startsWith("/api/cenyzlota"),
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify([{ data: "2026-03-16", cena: 345.0 }]),
        { headers: { "content-type": "application/json" } },
      )
      .times(2);

    const paidOverviewRes = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview?view=ours&currency=USD&unit=oz&metal=XAU&from=2026-03-16&to=2026-03-16&viewActive=true",
      headers: readHeaders(ownerA, wsA),
    });
    expect(paidOverviewRes.statusCode).toBe(200);
    const paidOverview = MetalsOverviewResponseSchema.parse(
      paidOverviewRes.json(),
    );
    const expectedByokPoll = Math.max(
      15,
      computeSpotTtlSeconds({
        entitlementTier: "byok",
        marketOpen: isMarketSessionOpen(fixedNowIso),
      }),
    );
    const freePoll = Math.max(
      15,
      computeSpotTtlSeconds({
        entitlementTier: "free",
        marketOpen: isMarketSessionOpen(fixedNowIso),
      }),
    );
    expect(expectedByokPoll).not.toBe(freePoll);
    expect(paidOverview.recommendedPollIntervalSeconds).toBe(expectedByokPoll);
    const xauSharedSeries = paidOverview.series.find(
      (s) => s.metalCode === "XAU" && s.visibility === "shared",
    );
    expect(xauSharedSeries).toBeDefined();
    expect(xauSharedSeries!.licenseTier).toBe("byok");
    expect(xauSharedSeries!.recommendedPollIntervalSeconds).toBe(
      expectedByokPoll,
    );
    expect(xauSharedSeries!.delayedSeconds).toBe(60);

    await app.inject({
      method: "DELETE",
      url: "/api/v1/market-providers/metalpriceapi",
      headers: writeHeaders(ownerA, wsA, "fix6-cleanup-metal"),
    });
  });

  it("12. Review Fix #3: resolveActiveBankCredentialIdentity falls through to vault credentials identically to resolveProviderInTx when an unconfigured EnableBankSyncProvider is injected", async () => {
    const unconfiguredInjected = createEnableProvider({
      redirectUrl: callbackUrl,
      dispatcher: mockAgent,
    });
    expect(unconfiguredInjected.isConfigured()).toBe(false);

    const serverWithUnconfigured = await buildServer({
      logger: false,
      pool: appPool,
      scopePool: trackedAppPool.pool,
      workerPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      bankCallbackUrl: callbackUrl,
      bankSyncProvider: unconfiguredInjected,
      bankDispatcher: mockAgent,
      marketDispatcher: mockAgent,
      now: () => fixedNowIso,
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

    try {
      const putBankRes = await serverWithUnconfigured.inject({
        method: "PUT",
        url: "/api/v1/banks/config",
        headers: writeHeaders(ownerA, wsA, "fix3-put-bank"),
        payload: {
          appId: "eb-app-fix3-fallthrough",
          privateKeyPem: rsaPrivateKeyPem,
          redirectUrl: callbackUrl,
        },
      });
      expect(putBankRes.statusCode).toBe(200);

      const ebPool = mockAgent.get("https://api.enablebanking.com");
      ebPool
        .intercept({
          path: "/auth",
          method: "POST",
        })
        .reply(
          200,
          JSON.stringify({
            url: "https://auth.enablebanking.com/fix3-ok",
            authorization_id: "auth-fix3-ok",
          }),
          { headers: { "content-type": "application/json" } },
        );

      // Must succeed (201), NOT falsely abort in Phase 3 with 409 BANK_CONFIG_CHANGED!
      const connectRes = await serverWithUnconfigured.inject({
        method: "POST",
        url: "/api/v1/banks/connect",
        headers: writeHeaders(ownerA, wsA, "fix3-connect-ok"),
        payload: {
          aspspName: "mBank",
          aspspCountry: "PL",
          visibility: "private",
          psuType: "personal",
        },
      });
      expect(connectRes.statusCode).toBe(201);
      expect(connectRes.json().url).toBe(
        "https://auth.enablebanking.com/fix3-ok",
      );
    } finally {
      await adminPool.query(
        `DELETE FROM public.bank_auth_states WHERE workspace_id = $1::uuid`,
        [wsA],
      );
      await adminPool.query(
        `DELETE FROM public.bank_provider_credentials WHERE workspace_id = $1::uuid`,
        [wsA],
      );
      await serverWithUnconfigured.close();
    }
  });

  it("13. Review Fixes #4 & #5: preserved byok_market_quotes remain visible to owner/member in cache-only mode after DELETE, and non-entitlement provider errors in GET /quotes/spot & /quotes/history fall back to manual overrides", async () => {
    const tdKey = "TD-FIX45-KEY-4455";
    const putTd = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/twelvedata",
      headers: writeHeaders(ownerB, wsB, "fix45-put-td"),
      payload: { apiKey: tdKey, tier: "free" },
    });
    expect(putTd.statusCode).toBe(200);

    // 13a. Fetch KEEPME spot + history via BYOK key into ownerB's private scope
    const tdPool = mockAgent.get("https://api.twelvedata.com");
    tdPool
      .intercept({
        path: (p) => p.startsWith("/quote") && p.includes("symbol=KEEPME"),
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify({
          symbol: "KEEPME",
          exchange: "NASDAQ",
          mic_code: "XNAS",
          currency: "USD",
          close: "321.50",
          datetime: "2026-03-16",
          timestamp: 1773691200,
        }),
        { headers: { "content-type": "application/json" } },
      );
    tdPool
      .intercept({
        path: (p) => p.startsWith("/time_series") && p.includes("symbol=KEEPME"),
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify({
          status: "ok",
          meta: {
            symbol: "KEEPME",
            interval: "1day",
            currency: "USD",
            exchange: "NASDAQ",
            mic_code: "XNAS",
            exchange_timezone: "America/New_York",
            adjust: "none",
          },
          values: [{ datetime: "2026-03-16", close: "321.50" }],
        }),
        { headers: { "content-type": "application/json" } },
      );

    const liveSpot = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XNAS:KEEPME&currency=USD&mic=XNAS&visibility=private&viewActive=true",
      headers: readHeaders(ownerB, wsB),
    });
    expect(liveSpot.statusCode).toBe(200);
    expect(liveSpot.json().quote?.decimalPrice).toBe("321.5");

    const liveHist = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/history?kind=equity&instrument=equity:XNAS:KEEPME&currency=USD&mic=XNAS&from=2026-03-16&to=2026-03-16&visibility=private&viewActive=true",
      headers: readHeaders(ownerB, wsB),
    });
    expect(liveHist.statusCode).toBe(200);
    expect(liveHist.json().quotes).toHaveLength(1);

    // Also seed preserved private BYOK quotes for crypto:solana and metal:XAG + holdings in ownerB private scope
    const wsBOwnerPrivate = await loadScope(
      adminPool,
      wsB,
      "private",
      ownerB.userId,
    );
    const ctxB: Ctx = {
      workspace_id: wsB,
      user_id: ownerB.userId,
      role: "owner",
    };

    const addEth = await app.inject({
      method: "POST",
      url: "/api/v1/crypto/manual-positions",
      headers: writeHeaders(ownerB, wsB, "fix4-eth-pos"),
      payload: {
        visibility: "private",
        chain: "ethereum",
        coingeckoId: "ethereum",
        symbol: "ETH",
        tradeKind: "buy",
        quantity: { atoms: "1000000000000000000", scale: 18 },
        acquiredAt: "2026-03-10T10:00:00.000Z",
      },
    });
    expect(addEth.statusCode).toBe(201);

    const addXag = await app.inject({
      method: "POST",
      url: "/api/v1/metals/lots",
      headers: writeHeaders(ownerB, wsB, "fix4-xag-lot"),
      payload: {
        visibility: "private",
        metalCode: "XAG",
        name: "Silver Bar",
        form: "bar",
        units: 1,
        grossWeight: "31.1034768",
        grossUnit: "g",
        purityPerMille: "999",
        acquiredOn: "2026-03-10",
        cost: { minor: "3000", currency: "USD" },
      },
    });
    expect(addXag.statusCode).toBe(201);

    const deletedCgFp = computeMarketByokFingerprint(
      wsB,
      "coingecko",
      "DELETED-CG-KEY",
    );
    const deletedMpFp = computeMarketByokFingerprint(
      wsB,
      "metalpriceapi",
      "DELETED-MP-KEY",
    );
    await withScope(
      ctxB,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.byok_market_quotes (
             workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
             source, license_tier, instrument, mic, currency, basis, interval,
             effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
             delayed_seconds, fetched_at
           )
           VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::text,
              'coingecko', 'byok', 'crypto:ethereum', 'CRYPTO', 'USD', 'raw', 'spot',
              '2026-03-16', '2026-03-16T12:00:00.000Z', 3175, 1, 1, true, 60, $6::timestamptz),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $5::text,
              'metalpriceapi', 'byok', 'metal:XAG', '', 'USD', 'raw', 'spot',
              '2026-03-16', '2026-03-16T12:00:00.000Z', 35, 1, 1, true, 60, $6::timestamptz)`,
          [
            wsB,
            wsBOwnerPrivate.scope_id,
            wsBOwnerPrivate.owner_user_id,
            deletedCgFp,
            deletedMpFp,
            fixedNowIso,
          ],
        );
      },
      { pool: appPool },
    );

    // Now DELETE the twelvedata BYOK key (preserved byok_market_quotes remain in DB!)
    const delTd = await app.inject({
      method: "DELETE",
      url: "/api/v1/market-providers/twelvedata",
      headers: writeHeaders(ownerB, wsB, "fix4-del-td"),
    });
    expect(delTd.statusCode).toBe(200);

    // Owner MUST still see preserved private BYOK quotes in cache-only mode across quotes, crypto, and metals!
    const cachedSpotAfterDel = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XNAS:KEEPME&currency=USD&mic=XNAS&visibility=private&viewActive=false",
      headers: readHeaders(ownerB, wsB),
    });
    expect(cachedSpotAfterDel.statusCode).toBe(200);
    expect(cachedSpotAfterDel.json().quote?.decimalPrice).toBe("321.5");
    expect(cachedSpotAfterDel.json().cacheScope).toBe("byok");

    const cachedHistAfterDel = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/history?kind=equity&instrument=equity:XNAS:KEEPME&currency=USD&mic=XNAS&from=2026-03-16&to=2026-03-16&visibility=private&viewActive=false",
      headers: readHeaders(ownerB, wsB),
    });
    expect(cachedHistAfterDel.statusCode).toBe(200);
    expect(cachedHistAfterDel.json().quotes).toHaveLength(1);
    expect(cachedHistAfterDel.json().quotes[0].decimalPrice).toBe("321.5");
    expect(cachedHistAfterDel.json().cacheScope).toBe("byok");

    // Shared scope MUST NOT see private preserved BYOK quotes!
    const sharedSpotAfterDel = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XNAS:KEEPME&currency=USD&mic=XNAS&visibility=shared&viewActive=false",
      headers: readHeaders(ownerB, wsB),
    });
    expect(sharedSpotAfterDel.statusCode).toBe(200);
    expect(sharedSpotAfterDel.json().quote).toBeNull();

    const cryptoCacheAfterDel = await app.inject({
      method: "GET",
      url: "/api/v1/crypto/overview?view=mine&currency=USD&from=2026-03-15&to=2026-03-17&viewActive=false",
      headers: readHeaders(ownerB, wsB),
    });
    expect(cryptoCacheAfterDel.statusCode).toBe(200);
    const ethSeries = CryptoOverviewResponseSchema.parse(
      cryptoCacheAfterDel.json(),
    ).assetPrices.find(
      (s) => s.coingeckoId === "ethereum" && s.visibility === "private",
    );
    expect(ethSeries?.spotQuote?.decimalPrice).toBe("3175");

    const metalsCacheAfterDel = await app.inject({
      method: "GET",
      url: "/api/v1/metals/overview?view=mine&currency=USD&unit=oz&metal=XAG&from=2026-03-15&to=2026-03-17&viewActive=false",
      headers: readHeaders(ownerB, wsB),
    });
    expect(metalsCacheAfterDel.statusCode).toBe(200);
    const xagSeries = MetalsOverviewResponseSchema.parse(
      metalsCacheAfterDel.json(),
    ).series.find((s) => s.metalCode === "XAG" && s.visibility === "private");
    expect(xagSeries?.spotQuote?.decimalPrice).toBe("35");

    // 13b. Finding #5: Non-entitlement transient errors (429 / 503) in GET /quotes/spot & /quotes/history
    // Re-add twelvedata key so active provider calls hit upstream
    const putTd2 = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/twelvedata",
      headers: writeHeaders(ownerB, wsB, "fix5-put-td"),
      payload: { apiKey: tdKey, tier: "free" },
    });
    expect(putTd2.statusCode).toBe(200);

    // Without manual override -> transient 429 error still surfaces as non-200 error
    tdPool
      .intercept({
        path: (p) => p.startsWith("/quote") && p.includes("symbol=FAILOVER"),
        method: "GET",
      })
      .reply(
        429,
        JSON.stringify({ code: 429, message: "Rate limit exceeded" }),
        { headers: { "content-type": "application/json", "retry-after": "30" } },
      );
    tdPool
      .intercept({
        path: (p) => p.startsWith("/time_series") && p.includes("symbol=FAILOVER"),
        method: "GET",
      })
      .reply(
        429,
        JSON.stringify({ code: 429, message: "Rate limit exceeded" }),
        { headers: { "content-type": "application/json", "retry-after": "30" } },
      );

    const spotErrNoManual = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XNAS:FAILOVER&currency=USD&mic=XNAS&visibility=private&viewActive=true",
      headers: readHeaders(ownerB, wsB),
    });
    expect(spotErrNoManual.statusCode).toBeGreaterThanOrEqual(400);

    const histErrNoManual = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/history?kind=equity&instrument=equity:XNAS:FAILOVER&currency=USD&mic=XNAS&from=2026-03-16&to=2026-03-16&visibility=private&viewActive=true",
      headers: readHeaders(ownerB, wsB),
    });
    expect(histErrNoManual.statusCode).toBeGreaterThanOrEqual(400);

    // Now insert scoped manual:entry override for FAILOVER on 2026-03-16
    await withScope(
      ctxB,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.byok_market_quotes (
             workspace_id, scope_id, owner_user_id, visibility, byok_key_fingerprint,
             source, license_tier, instrument, mic, currency, basis, interval,
             effective_day, quoted_at, value_n, value_d, quote_revision, is_current,
             delayed_seconds, fetched_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private', $4::text,
             $5::text, 'byok', 'equity:XNAS:FAILOVER', 'XNAS', 'USD', 'raw', '1day',
             '2026-03-16', '2026-03-16T16:00:00.000Z', 444, 1, 1, true, 0, $6::timestamptz
           )`,
          [
            wsB,
            wsBOwnerPrivate.scope_id,
            wsBOwnerPrivate.owner_user_id,
            MANUAL_ENTRY_KEY_FINGERPRINT,
            MANUAL_ENTRY_QUOTE_SOURCE,
            fixedNowIso,
          ],
        );
      },
      { pool: appPool },
    );

    // Under transient 503 upstream failure, BOTH spot & history fall back to manual:entry override (200)!
    tdPool
      .intercept({
        path: (p) => p.startsWith("/quote") && p.includes("symbol=FAILOVER"),
        method: "GET",
      })
      .reply(503, JSON.stringify({ message: "Service temporarily unavailable" }), {
        headers: { "content-type": "application/json" },
      });
    tdPool
      .intercept({
        path: (p) => p.startsWith("/time_series") && p.includes("symbol=FAILOVER"),
        method: "GET",
      })
      .reply(503, JSON.stringify({ message: "Service temporarily unavailable" }), {
        headers: { "content-type": "application/json" },
      });

    const spotFallback = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/spot?kind=equity&instrument=equity:XNAS:FAILOVER&currency=USD&mic=XNAS&visibility=private&viewActive=true",
      headers: readHeaders(ownerB, wsB),
    });
    expect(spotFallback.statusCode).toBe(200);
    const spotFallbackBody = SpotQuoteResponseSchema.parse(spotFallback.json());
    expect(spotFallbackBody.quote?.decimalPrice).toBe("444");
    expect(spotFallbackBody.cacheScope).toBe("manual_entry");
    expect(spotFallbackBody.stale).toBe(false);
    expect(spotFallbackBody.fromCache).toBe(true);

    const histFallback = await app.inject({
      method: "GET",
      url: "/api/v1/quotes/history?kind=equity&instrument=equity:XNAS:FAILOVER&currency=USD&mic=XNAS&from=2026-03-16&to=2026-03-16&visibility=private&viewActive=true",
      headers: readHeaders(ownerB, wsB),
    });
    expect(histFallback.statusCode).toBe(200);
    expect(histFallback.json().quotes).toHaveLength(1);
    expect(histFallback.json().quotes[0].decimalPrice).toBe("444");
    expect(histFallback.json().cacheScope).toBe("manual_entry");
    expect(histFallback.json().stale).toBe(false);

    await app.inject({
      method: "DELETE",
      url: "/api/v1/market-providers/twelvedata",
      headers: writeHeaders(ownerB, wsB, "fix5-cleanup-td"),
    });
  });

  it("14. Final Fix Wave regressions: multi-owner Phase-3 test persists under 063 RLS, concurrent first-time PUT avoids 23505 race, and audit timestamps honor injected now()", async () => {
    clearMarketProviderTestState();

    // 14a. Finding #1: Co-Owner B testing Co-Owner A's saved key MUST pass 063 rls_update WITH CHECK
    const coOwner = await signUpVerifiedUser("Co-Owner Delta");
    const coOwnerToken = await invite(ctxA, coOwner.email, "owner", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(coOwner.userId, coOwnerToken, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    const cgKey = "CG-COOWNER-SHARED-KEY-9876543210";
    const putByOwnerA = await app.inject({
      method: "PUT",
      url: "/api/v1/market-providers/coingecko",
      headers: writeHeaders(ownerA, wsA, "coowner-put-cg"),
      payload: { apiKey: cgKey, tier: "demo" },
    });
    expect(putByOwnerA.statusCode).toBe(200);
    expect(putByOwnerA.json().lastTestedAt).toBeNull();
    expect(putByOwnerA.json().lastTestOk).toBeNull();

    const cgPool = mockAgent.get(COINGECKO_API_ORIGIN);
    cgPool
      .intercept({
        path: /\/api\/v3\/simple\/price\?/,
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify({ bitcoin: { usd: 92500.25 } }),
        { headers: { "content-type": "application/json" } },
      )
      .times(1);

    // Co-Owner B tests Owner A's vault credential (no candidate apiKey in body)
    const testByCoOwner = await app.inject({
      method: "POST",
      url: "/api/v1/market-providers/coingecko/test",
      headers: writeHeaders(coOwner, wsA, "coowner-test-cg"),
      payload: {},
    });
    expect(testByCoOwner.statusCode).toBe(200);
    const testBody = TestMarketProviderResponseSchema.parse(testByCoOwner.json());
    expect(testBody.ok).toBe(true);
    expect(testBody.testedAt).toBe(fixedNowIso);

    // Verify GET /market-providers AND DB row persisted last_tested_at / last_test_ok cleanly
    const listAfterCoOwnerTest = await app.inject({
      method: "GET",
      url: "/api/v1/market-providers",
      headers: readHeaders(ownerA, wsA),
    });
    expect(listAfterCoOwnerTest.statusCode).toBe(200);
    const cgStatus = GetMarketProvidersResponseSchema.parse(
      listAfterCoOwnerTest.json(),
    ).providers.find((p) => p.provider === "coingecko");
    expect(cgStatus).toBeDefined();
    expect(cgStatus!.lastTestedAt).toBe(fixedNowIso);
    expect(cgStatus!.lastTestOk).toBe(true);

    const dbCredRow = await adminPool.query<{
      last_tested_at: Date | string | null;
      last_test_ok: boolean | null;
      configured_by_user_id: string;
    }>(
      `SELECT last_tested_at, last_test_ok, configured_by_user_id
       FROM public.market_provider_credentials
       WHERE workspace_id = $1::uuid AND provider = 'coingecko'`,
      [wsA],
    );
    expect(dbCredRow.rows).toHaveLength(1);
    expect(new Date(dbCredRow.rows[0]!.last_tested_at!).toISOString()).toBe(
      fixedNowIso,
    );
    expect(dbCredRow.rows[0]!.last_test_ok).toBe(true);
    expect(dbCredRow.rows[0]!.configured_by_user_id).toBe(coOwner.userId);

    // Finding #7: Market provider audit events honor injected now()
    const mpAuditRows = await adminPool.query<{
      action: string;
      occurred_at: Date | string;
    }>(
      `SELECT action, occurred_at
       FROM public.audit_events
       WHERE workspace_id = $1::uuid
         AND action IN ('market_provider.configure', 'market_provider.test')
       ORDER BY seq DESC
       LIMIT 2`,
      [wsA],
    );
    expect(mpAuditRows.rows.length).toBe(2);
    for (const row of mpAuditRows.rows) {
      expect(new Date(row.occurred_at).toISOString()).toBe(fixedNowIso);
    }

    // 14b. Finding #6: Simultaneous first-time PUT requests for the same (workspace, provider) serialize cleanly (zero 23505/500)
    await app.inject({
      method: "DELETE",
      url: "/api/v1/market-providers/metalpriceapi",
      headers: writeHeaders(ownerA, wsA, "race-pre-clean-mp"),
    });

    const raceResults = await Promise.all([
      app.inject({
        method: "PUT",
        url: "/api/v1/market-providers/metalpriceapi",
        headers: writeHeaders(ownerA, wsA, "race-put-mp-1"),
        payload: { apiKey: "MP-CONCURRENT-FIRST-KEY-1111", tier: "free" },
      }),
      app.inject({
        method: "PUT",
        url: "/api/v1/market-providers/metalpriceapi",
        headers: writeHeaders(coOwner, wsA, "race-put-mp-2"),
        payload: { apiKey: "MP-CONCURRENT-FIRST-KEY-2222", tier: "paid" },
      }),
      app.inject({
        method: "PUT",
        url: "/api/v1/market-providers/metalpriceapi",
        headers: writeHeaders(ownerA, wsA, "race-put-mp-3"),
        payload: { apiKey: "MP-CONCURRENT-FIRST-KEY-3333", tier: "free" },
      }),
    ]);
    for (const res of raceResults) {
      expect(res.statusCode, res.body).toBe(200);
      MarketProviderStatusDtoSchema.parse(res.json());
    }

    const mpRows = await adminPool.query<{ id: string; revision: string }>(
      `SELECT id, revision::text AS revision
       FROM public.market_provider_credentials
       WHERE workspace_id = $1::uuid AND provider = 'metalpriceapi'`,
      [wsA],
    );
    expect(mpRows.rows).toHaveLength(1);
    expect(Number(mpRows.rows[0]!.revision)).toBe(3);

    // Clean up credentials added by this test
    await app.inject({
      method: "DELETE",
      url: "/api/v1/market-providers/coingecko",
      headers: writeHeaders(ownerA, wsA, "coowner-cleanup-cg"),
    });
    await app.inject({
      method: "DELETE",
      url: "/api/v1/market-providers/metalpriceapi",
      headers: writeHeaders(ownerA, wsA, "race-cleanup-mp"),
    });
  });
});
