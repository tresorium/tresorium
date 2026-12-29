import crypto from "node:crypto";
import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import {
  BANK_REVOKE_SESSION_JOB_KIND,
} from "../../apps/api/src/banks.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { runJobWithResult } from "../../apps/api/src/jobs.js";
import {
  buildServer,
  sanitizeUrlForLogging,
} from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  type Ctx,
  type EntitlementProvider,
  ForbiddenError,
  type Id,
  NotConfiguredError,
} from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import {
  assertAllowedEnableEndpoint,
  createEnableProvider,
  ENABLE_BANKING_API_ORIGIN,
  type EnableFetch,
  type EnableFetchResponse,
} from "../../packages/providers/src/enable.js";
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

function makeJsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): EnableFetchResponse {
  const text = body === undefined ? "" : JSON.stringify(body);
  const lowerHeaders = new Map<string, string>([
    ["content-type", "application/json"],
    ...Object.entries(headers).map(
      ([k, v]) => [k.toLowerCase(), v] as [string, string],
    ),
  ]);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get(name: string) {
        return lowerHeaders.get(name.toLowerCase()) ?? null;
      },
    },
    async text() {
      return text;
    },
  };
}

function verifyRs256JwtWithPublicKey(
  token: string,
  publicKeyPem: string,
): {
  readonly header: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
} {
  const parts = token.split(".");
  expect(parts).toHaveLength(3);
  const [encodedHeader, encodedPayload, encodedSig] = parts as [
    string,
    string,
    string,
  ];
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const sigBytes = Buffer.from(encodedSig, "base64url");
  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(signingInput, "utf8");
  verifier.end();
  expect(verifier.verify(publicKeyPem, sigBytes)).toBe(true);

  const header = JSON.parse(
    Buffer.from(encodedHeader, "base64url").toString("utf8"),
  ) as Record<string, unknown>;
  const payload = JSON.parse(
    Buffer.from(encodedPayload, "base64url").toString("utf8"),
  ) as Record<string, unknown>;
  return { header, payload };
}

describe("M2-05 · Enable Banking AIS Provider Unit & Security", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const pkcs1PrivateKey = crypto
    .createPrivateKey(privateKey)
    .export({ type: "pkcs1", format: "pem" })
    .toString();

  const dummyCtx: Ctx = {
    workspace_id: crypto.randomUUID(),
    user_id: crypto.randomUUID(),
    role: "owner",
  };

  it("fails closed with NOT_CONFIGURED and 0 outbound HTTP calls when credentials are absent", async () => {
    const savedAppId = process.env.ENABLE_BANKING_APP_ID;
    const savedKey = process.env.ENABLE_BANKING_PRIVATE_KEY;
    const savedKeyFile = process.env.ENABLE_BANKING_PRIVATE_KEY_FILE;
    delete process.env.ENABLE_BANKING_APP_ID;
    delete process.env.ENABLE_BANKING_PRIVATE_KEY;
    delete process.env.ENABLE_BANKING_PRIVATE_KEY_FILE;

    let outboundCalls = 0;
    const fetchImpl: EnableFetch = async () => {
      outboundCalls += 1;
      return makeJsonResponse(200, {});
    };

    try {
      const provider = createEnableProvider({ fetchImpl });
      expect(provider.isConfigured()).toBe(false);

      await expect(provider.listAspsps("PL")).rejects.toMatchObject({
        code: "NOT_CONFIGURED",
        statusCode: 503,
      });
      await expect(provider.begin(dummyCtx, "PL:mBank", "s1")).rejects.toThrow(
        NotConfiguredError,
      );
      await expect(
        provider.complete(dummyCtx, "code-1", "s1"),
      ).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
      await expect(
        provider.pull(
          dummyCtx,
          { id: crypto.randomUUID(), provider: "enable_banking" },
          "2026-03-01",
          null,
        ),
      ).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
      await expect(
        provider.revoke(dummyCtx, {
          id: crypto.randomUUID(),
          provider: "enable_banking",
        }),
      ).rejects.toMatchObject({ code: "NOT_CONFIGURED" });

      expect(outboundCalls).toBe(0);
    } finally {
      if (savedAppId !== undefined)
        process.env.ENABLE_BANKING_APP_ID = savedAppId;
      if (savedKey !== undefined)
        process.env.ENABLE_BANKING_PRIVATE_KEY = savedKey;
      if (savedKeyFile !== undefined)
        process.env.ENABLE_BANKING_PRIVATE_KEY_FILE = savedKeyFile;
    }
  });

  it("signs short-lived RS256 JWTs with exact Enable Banking claims (PKCS#8 and PKCS#1) and hard-blocks all PISP/non-allowlisted endpoints", async () => {
    const appId = crypto.randomUUID();
    const capturedAuthHeaders: string[] = [];
    const capturedUrls: string[] = [];

    const fetchImpl: EnableFetch = async (url, init) => {
      capturedUrls.push(url);
      const auth = init.headers.authorization ?? init.headers.Authorization ?? "";
      capturedAuthHeaders.push(auth);
      return makeJsonResponse(200, {
        aspsps: [
          {
            name: "mBank",
            country: "PL",
            logo: "https://enablebanking.com/brands/mbank.png",
            bic: "BREXPLPW",
            maximum_consent_validity: 7776000,
            psu_types: ["personal", "business"],
            beta: false,
          },
        ],
      });
    };

    const providerPkcs8 = createEnableProvider({
      appId,
      privateKeyPem: privateKey,
      jwtTtlSeconds: 120,
      fetchImpl,
    });
    expect(providerPkcs8.isConfigured()).toBe(true);

    const list = await providerPkcs8.listAspsps("PL");
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: "mBank",
      country: "PL",
      bic: "BREXPLPW",
      maximumConsentValiditySeconds: 7776000,
    });
    expect(capturedUrls[0]).toBe(
      `${ENABLE_BANKING_API_ORIGIN}/aspsps?country=PL&service=AIS`,
    );

    const bearer = capturedAuthHeaders[0]!;
    expect(bearer.startsWith("Bearer ")).toBe(true);
    const verified = verifyRs256JwtWithPublicKey(
      bearer.slice("Bearer ".length),
      publicKey,
    );
    expect(verified.header).toMatchObject({
      alg: "RS256",
      typ: "JWT",
      kid: appId,
    });
    expect(verified.payload.iss).toBe("enablebanking.com");
    expect(verified.payload.aud).toBe("api.enablebanking.com");
    expect(typeof verified.payload.iat).toBe("number");
    expect(typeof verified.payload.exp).toBe("number");
    const ttl =
      (verified.payload.exp as number) - (verified.payload.iat as number);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(300);

    // PKCS#1 RSA private key (openssl genrsa default) must also sign cleanly
    const providerPkcs1 = createEnableProvider({
      appId,
      privateKeyPem: pkcs1PrivateKey,
      jwtTtlSeconds: 60,
      fetchImpl,
    });
    await providerPkcs1.listAspsps("PL");
    const verifiedPkcs1 = verifyRs256JwtWithPublicKey(
      capturedAuthHeaders[1]!.slice("Bearer ".length),
      publicKey,
    );
    expect(verifiedPkcs1.header.alg).toBe("RS256");
    expect(verifiedPkcs1.header.kid).toBe(appId);

    // Hard endpoint & origin allowlist: strictly 7 read-only AIS endpoints; ZERO PISP / payments!
    const forbiddenCalls: Array<[string, string]> = [
      ["POST", "https://api.enablebanking.com/payments"],
      ["GET", "https://api.enablebanking.com/payments/pay-123"],
      ["DELETE", "https://api.enablebanking.com/payments/pay-123"],
      ["POST", "https://api.enablebanking.com/payments/pay-123/submit"],
      ["GET", "https://api.enablebanking.com/application"],
      ["POST", "https://api.enablebanking.com/aspsps"],
      ["DELETE", "https://api.enablebanking.com/accounts/acc-1/transactions"],
      ["GET", "https://api.tilisy.com/aspsps?country=PL"],
      ["http://api.enablebanking.com/aspsps?country=PL", "GET"].reverse() as [
        string,
        string,
      ],
      ["GET", "https://evil.example.com/aspsps?country=PL"],
      ["GET", "https://api.enablebanking.com/sessions/abc/../../payments"],
      ["GET", "https://api.enablebanking.com/sessions/%2e%2e/payments"],
      ["GET", "https://api.enablebanking.com/sessions/abc%2Fdef"],
      ["GET", "https://api.enablebanking.com/sessions/abc%5cdef"],
      ["GET", "https://api.enablebanking.com/aspsps?country=PL&service=PIS"],
      [
        "GET",
        "https://api.enablebanking.com/accounts/acc-123/transactions?continuation_key=ok#frag",
      ],
      [
        "GET",
        "https://api.enablebanking.com/accounts/acc-123/transactions?continuation_key=a\\b",
      ],
    ];

    for (const [method, url] of forbiddenCalls) {
      expect(() => assertAllowedEnableEndpoint(method, url), `${method} ${url}`).toThrow(
        ForbiddenError,
      );
    }

    // All 7 allowlisted AIS endpoints pass — including Base64 continuation_key with %2F and .. in query!
    const allowedCalls: Array<[string, string]> = [
      ["GET", "https://api.enablebanking.com/aspsps?country=PL&service=AIS"],
      ["POST", "https://api.enablebanking.com/auth"],
      ["POST", "https://api.enablebanking.com/sessions"],
      ["GET", "https://api.enablebanking.com/sessions/sess-123_abc"],
      ["DELETE", "https://api.enablebanking.com/sessions/sess-123_abc"],
      [
        "GET",
        "https://api.enablebanking.com/accounts/acc-123_abc/balances",
      ],
      [
        "GET",
        "https://api.enablebanking.com/accounts/acc-123_abc/transactions?date_from=2026-01-01",
      ],
      [
        "GET",
        "https://api.enablebanking.com/accounts/acc-123_abc/transactions?continuation_key=eyJwYWdlIjoiYS9iLi5jIn0%2Fxyz..123%3D%3D",
      ],
    ];
    for (const [method, url] of allowedCalls) {
      expect(() => assertAllowedEnableEndpoint(method, url), `${method} ${url}`).not.toThrow();
    }

    // End-to-end provider pagination with Base64 continuation_key containing `/` (%2F) and `..`
    let capturedContinuationUrl = "";
    const pagedProvider = createEnableProvider({
      appId: crypto.randomUUID(),
      privateKeyPem: privateKey,
      redirectUrl: "https://app.tresorium.test/api/v1/banks/callback",
      fetchImpl: async (url) => {
        capturedContinuationUrl = url;
        return makeJsonResponse(200, {
          transactions: [],
          continuation_key: null,
        });
      },
    });
    const page = await pagedProvider.getAccountTransactions("acc-123_abc", {
      continuationKey: "abc/def..ghi==",
    });
    expect(page.transactions).toEqual([]);
    expect(capturedContinuationUrl).toContain("continuation_key=abc%2Fdef..ghi%3D%3D");
  });

  it("sanitizeUrlForLogging strips callback queries and redacts mixed-case sensitive query params", () => {
    expect(
      sanitizeUrlForLogging(
        "/api/v1/banks/callback?code=raw-code&state=raw-state",
      ),
    ).toBe("/api/v1/banks/callback");
    expect(
      sanitizeUrlForLogging(
        "/API/V1/BANKS/CALLBACK/?CODE=raw-code&STATE=raw-state",
      ),
    ).toBe("/API/V1/BANKS/CALLBACK/");

    const redacted = sanitizeUrlForLogging(
      "/some/other/route?CODE=secretCode123&State=secretState456&Token=tok789&INVITE=inv000&safe=ok",
    );
    expect(redacted).not.toContain("secretCode123");
    expect(redacted).not.toContain("secretState456");
    expect(redacted).not.toContain("tok789");
    expect(redacted).not.toContain("inv000");
    expect(redacted).toContain("safe=ok");
    expect(redacted).toContain("CODE=%5Bredacted%5D");
    expect(redacted).toContain("State=%5Bredacted%5D");
    expect(redacted).toContain("Token=%5Bredacted%5D");
    expect(redacted).toContain("INVITE=%5Bredacted%5D");
  });
});

describe("M2-05 · Połączenie Enable Banking AIS (bind_consent_state)", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let workerPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let keyring: ReturnType<typeof createKeyring>;

  const origin = "http://localhost:3205";
  const callbackUrl = `${origin}/api/v1/banks/callback`;
  const appId = crypto.randomUUID();
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  // Mock Enable Banking state & counters
  let aspspCalls = 0;
  let authCalls = 0;
  let sessionCalls = 0;
  let getSessionCalls = 0;
  let deleteSessionCalls = 0;
  let lastAuthStateSent: string | null = null;
  let lastAuthRedirectUrlSent: string | null = null;
  let nextSessionId = "eb-sess-secret-9f1b4c2d-8841-4092-9210-f01a2b3c4d5e";
  let nextDeleteFailOnce = false;
  let nextGetSessionFailOnce = false;
  let deleteGate: { promise: Promise<void>; onEntered?: () => void } | null =
    null;
  const activeRemoteSessions = new Map<
    string,
    {
      readonly aspspName: string;
      readonly aspspCountry: string;
      readonly validUntil: string;
      readonly accountUid: string;
    }
  >();

  // Captured raw Fastify Pino log output for callback query redaction verification
  const capturedLogChunks: string[] = [];
  const logCaptureStream = new Writable({
    write(chunk, _encoding, callback) {
      capturedLogChunks.push(chunk.toString("utf8"));
      callback();
    },
  });

  interface TestUser {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;
  let workspace1Id: Id;
  let workspace2Id: Id;
  let ctxA1: Ctx;

  let ownerPrivateAccId: Id;
  let sharedAccId: Id;
  let memberPrivateAccId: Id;

  const mockFetch: EnableFetch = async (rawUrl, init) => {
    const parsed = new URL(rawUrl);
    expect(parsed.origin).toBe(ENABLE_BANKING_API_ORIGIN);

    // Every single call MUST present a valid RS256 JWT signed by our self-host RSA key
    const authHeader =
      init.headers.authorization ?? init.headers.Authorization ?? "";
    expect(authHeader.startsWith("Bearer ")).toBe(true);
    const jwtCheck = verifyRs256JwtWithPublicKey(
      authHeader.slice("Bearer ".length),
      publicKey,
    );
    expect(jwtCheck.header).toMatchObject({
      alg: "RS256",
      typ: "JWT",
      kid: appId,
    });
    expect(jwtCheck.payload.iss).toBe("enablebanking.com");
    expect(jwtCheck.payload.aud).toBe("api.enablebanking.com");

    if (init.method === "GET" && parsed.pathname === "/aspsps") {
      aspspCalls += 1;
      const country = parsed.searchParams.get("country") ?? "PL";
      expect(parsed.searchParams.get("service")).toBe("AIS");
      return makeJsonResponse(200, {
        aspsps: [
          {
            name: "mBank",
            country,
            logo: "https://enablebanking.com/brands/mbank.png",
            bic: "BREXPLPW",
            maximum_consent_validity: 7776000,
            psu_types: ["personal", "business"],
            beta: false,
          },
          {
            name: "PKO BP",
            country,
            logo: "https://enablebanking.com/brands/pkobp.png",
            bic: "BPKOPLPW",
            maximum_consent_validity: 7776000,
            psu_types: ["personal"],
            beta: false,
          },
        ],
      });
    }

    if (init.method === "POST" && parsed.pathname === "/auth") {
      authCalls += 1;
      const body = JSON.parse(init.body ?? "{}") as {
        state: string;
        redirect_url: string;
        aspsp: { name: string; country: string };
        access: { valid_until: string };
      };
      lastAuthStateSent = body.state;
      lastAuthRedirectUrlSent = body.redirect_url;
      return makeJsonResponse(200, {
        url: `https://auth.enablebanking.com/ais/start?authorization_id=auth-${authCalls}`,
        authorization_id: `auth-${authCalls}`,
      });
    }

    if (init.method === "POST" && parsed.pathname === "/sessions") {
      sessionCalls += 1;
      const body = JSON.parse(init.body ?? "{}") as { code?: string };
      expect(typeof body.code).toBe("string");
      expect((body.code ?? "").length).toBeGreaterThan(0);

      const sessionId = nextSessionId;
      const validUntil = new Date(
        Date.now() + 90 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const accountUid = `acct-uid-${sessionCalls}`;
      activeRemoteSessions.set(sessionId, {
        aspspName: "mBank",
        aspspCountry: "PL",
        validUntil,
        accountUid,
      });

      return makeJsonResponse(200, {
        session_id: sessionId,
        aspsp: { name: "mBank", country: "PL" },
        psu_type: "personal",
        access: { valid_until: validUntil },
        accounts: [
          {
            uid: accountUid,
            account_id: { iban: "PL61109010140000071219812874" },
            name: "eKonto osobiste",
            currency: "PLN",
            cash_account_type: "CACC",
          },
        ],
      });
    }

    const sessionMatch = /^\/sessions\/([^/]+)$/.exec(parsed.pathname);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]!);
      if (init.method === "GET") {
        getSessionCalls += 1;
        if (nextGetSessionFailOnce) {
          nextGetSessionFailOnce = false;
          return makeJsonResponse(500, {
            message: "Simulated getSession failure",
          });
        }
        const stored = activeRemoteSessions.get(sessionId);
        if (!stored) {
          return makeJsonResponse(404, { message: "Session not found" });
        }
        return makeJsonResponse(200, {
          status: "AUTHORIZED",
          authorized: new Date().toISOString(),
          created: new Date().toISOString(),
          psu_type: "personal",
          aspsp: { name: stored.aspspName, country: stored.aspspCountry },
          access: { valid_until: stored.validUntil },
          accounts: [stored.accountUid],
          accounts_data: [{ uid: stored.accountUid }],
        });
      }

      if (init.method === "DELETE") {
        deleteSessionCalls += 1;
        if (deleteGate) {
          const gate = deleteGate;
          gate.onEntered?.();
          await gate.promise;
        }
        if (nextDeleteFailOnce) {
          nextDeleteFailOnce = false;
          return makeJsonResponse(
            503,
            { message: "Upstream ASPSP temporarily unavailable" },
            { "retry-after": "5" },
          );
        }
        activeRemoteSessions.delete(sessionId);
        return makeJsonResponse(200, { message: "OK" });
      }
    }

    throw new Error(`Unexpected Enable Banking mock call: ${init.method} ${rawUrl}`);
  };

  async function signUpVerifiedUser(name: string): Promise<TestUser> {
    const email = `banks-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `BanksPass!-${crypto.randomBytes(6).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin,
        "content-type": "application/json",
      },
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

    return {
      userId,
      email,
      cookie: toCookieHeader(jar),
      csrfToken,
    };
  }

  function writeHeaders(
    user: TestUser,
    wsId: Id,
    keySuffix: string,
    hasBody = true,
  ) {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": wsId,
      "idempotency-key": `m205-${keySuffix}-${crypto.randomBytes(4).toString("hex")}`,
      ...(hasBody ? { "content-type": "application/json" } : {}),
    };
  }

  function readHeaders(user: TestUser, wsId: Id) {
    return {
      cookie: user.cookie,
      "x-workspace-id": wsId,
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const workerUrl = await db.createRestrictedLoginUrl(["tresorium_worker"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    workerPool = db.createPool(workerUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    const enableProvider = createEnableProvider({
      appId,
      privateKeyPem: privateKey,
      redirectUrl: callbackUrl,
      fetchImpl: mockFetch,
    });

    app = await buildServer({
      logger: {
        level: "info",
        stream: logCaptureStream,
      },
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      bankSyncProvider: enableProvider,
      bankCallbackUrl: callbackUrl,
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

    ownerA = await signUpVerifiedUser("Owner A");
    memberB = await signUpVerifiedUser("Member B");
    viewerC = await signUpVerifiedUser("Viewer C");

    const hh1 = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Household Banks 1",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspace1Id = hh1.workspace.id;
    ctxA1 = hh1.ctx;

    const hh2 = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Household Banks 2",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspace2Id = hh2.workspace.id;

    const invB = await invite(ctxA1, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    const invC = await invite(ctxA1, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    // Seed accounts in different scopes to test strict same-scope mapping
    const privAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(ownerA, workspace1Id, "owner-priv-acc"),
      payload: {
        name: "Konto prywatne Owner A",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "0",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(privAccRes.statusCode).toBe(201);
    ownerPrivateAccId = privAccRes.json().account.id as Id;

    const sharedAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(ownerA, workspace1Id, "shared-acc"),
      payload: {
        name: "Konto wspólne domowe",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "0",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(sharedAccRes.statusCode).toBe(201);
    sharedAccId = sharedAccRes.json().account.id as Id;

    const memAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(memberB, workspace1Id, "member-priv-acc"),
      payload: {
        name: "Konto prywatne Member B",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "0",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(memAccRes.statusCode).toBe(201);
    memberPrivateAccId = memAccRes.json().account.id as Id;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  });

  it("lists real ASPSPs by country via Enable Banking AIS and stores vault-sealed self-host credentials safely", async () => {
    const aspspsRes = await app.inject({
      method: "GET",
      url: "/api/v1/banks/aspsps?country=PL",
      headers: readHeaders(ownerA, workspace1Id),
    });
    expect(aspspsRes.statusCode).toBe(200);
    const body = aspspsRes.json() as {
      country: string;
      aspsps: Array<{ name: string; country: string; bic: string | null }>;
    };
    expect(body.country).toBe("PL");
    expect(body.aspsps.map((b) => b.name)).toEqual(["mBank", "PKO BP"]);
    expect(aspspCalls).toBe(1);

    // Self-host vault configuration: owner can store appId + RSA private key sealed under workspace DEK
    const configRes = await app.inject({
      method: "PUT",
      url: "/api/v1/banks/config",
      headers: writeHeaders(ownerA, workspace1Id, "vault-cfg"),
      payload: {
        appId,
        privateKeyPem: privateKey,
        redirectUrl: callbackUrl,
      },
    });
    expect(configRes.statusCode).toBe(200);
    expect(configRes.json().configured).toBe(true);
    expect(JSON.stringify(configRes.json())).not.toContain("PRIVATE KEY");

    // Raw DB inspection: private key PEM MUST NEVER exist in plaintext!
    const rawCreds = await adminPool.query<{
      app_id: string;
      secret_ciphertext: Buffer;
      secret_nonce: Buffer;
      secret_tag: Buffer;
    }>(
      "SELECT app_id, secret_ciphertext, secret_nonce, secret_tag FROM public.bank_provider_credentials WHERE workspace_id = $1::uuid",
      [workspace1Id],
    );
    expect(rawCreds.rows).toHaveLength(1);
    expect(rawCreds.rows[0]!.secret_nonce.byteLength).toBe(12);
    expect(rawCreds.rows[0]!.secret_tag.byteLength).toBe(16);
    expect(rawCreds.rows[0]!.secret_ciphertext.toString("utf8")).not.toContain(
      "PRIVATE KEY",
    );

    // Member & viewer cannot write workspace bank provider config
    const memberCfgRes = await app.inject({
      method: "PUT",
      url: "/api/v1/banks/config",
      headers: writeHeaders(memberB, workspace1Id, "member-cfg"),
      payload: { appId, privateKeyPem: privateKey },
    });
    expect(memberCfgRes.statusCode).toBe(403);
  });

  it("bind_consent_state: rejects tampered, wrong-user, wrong-workspace, expired, and replayed state with 400 and sessionCalls===0; valid callback seals session, strips callback logs, enforces same-scope mapping, and disconnects with single DELETE + audit + retry", async () => {
    // Disable ALL optional modules to verify bank disconnect (consent_revocation) always stays available
    const disableModsRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: writeHeaders(ownerA, workspace1Id, "disable-mods"),
      payload: { enabledModules: [] },
    });
    expect(disableModsRes.statusCode).toBe(200);

    // 1. Initiate bank connection in Owner A's private scope
    const connectRes = await app.inject({
      method: "POST",
      url: "/api/v1/banks/connect",
      headers: writeHeaders(ownerA, workspace1Id, "connect-1"),
      payload: {
        aspspName: "mBank",
        aspspCountry: "PL",
        visibility: "private",
        psuType: "personal",
      },
    });
    expect(connectRes.statusCode).toBe(201);
    const connectJson = connectRes.json() as {
      url: string;
      expiresAt: string;
      visibility: string;
    };
    expect(connectJson.url).toContain("https://auth.enablebanking.com/");
    expect(connectJson.visibility).toBe("private");
    expect(lastAuthStateSent).toBeTruthy();
    expect(lastAuthRedirectUrlSent).toBe(callbackUrl);

    const validState = lastAuthStateSent!;
    const rawCallbackCode = `CANARY_AUTH_CODE_${crypto.randomBytes(8).toString("hex")}`;

    // Verify raw state is NOT stored in plaintext in bank_auth_states (only SHA-256 hash)
    const stateDbRows = await adminPool.query<{
      id: string;
      state_hash: string;
      expires_at: Date;
      created_at: Date;
    }>("SELECT id, state_hash, expires_at, created_at FROM public.bank_auth_states");
    expect(stateDbRows.rows).toHaveLength(1);
    expect(stateDbRows.rows[0]!.state_hash).toBe(
      crypto.createHash("sha256").update(validState, "utf8").digest("hex"),
    );
    expect(stateDbRows.rows[0]!.state_hash).not.toBe(validState);
    const ttlMs =
      new Date(stateDbRows.rows[0]!.expires_at).getTime() -
      new Date(stateDbRows.rows[0]!.created_at).getTime();
    expect(ttlMs).toBeGreaterThan(0);
    expect(ttlMs).toBeLessThanOrEqual(10 * 60 * 1000);

    // 2a. Unauthenticated callback -> 401 and sessionCalls === 0
    const unauthCb = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=${encodeURIComponent(rawCallbackCode)}&state=${encodeURIComponent(validState)}`,
    });
    expect(unauthCb.statusCode).toBe(401);
    expect(sessionCalls).toBe(0);

    // 2b. Tampered state -> 400 and sessionCalls === 0
    const tamperedCb = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=${encodeURIComponent(rawCallbackCode)}&state=${encodeURIComponent(`${validState}-tampered`)}`,
      headers: readHeaders(ownerA, workspace1Id),
    });
    expect(tamperedCb.statusCode).toBe(400);
    expect(sessionCalls).toBe(0);

    // 2c. Wrong-user state (Member B in same workspace tries Owner A's state) -> 400 and sessionCalls === 0
    const wrongUserCb = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=${encodeURIComponent(rawCallbackCode)}&state=${encodeURIComponent(validState)}`,
      headers: readHeaders(memberB, workspace1Id),
    });
    expect(wrongUserCb.statusCode).toBe(400);
    expect(sessionCalls).toBe(0);

    // 2d. Wrong-workspace state (Owner A calls callback against Workspace 2) -> 400 and sessionCalls === 0
    const wrongWorkspaceCb = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=${encodeURIComponent(rawCallbackCode)}&state=${encodeURIComponent(validState)}`,
      headers: readHeaders(ownerA, workspace2Id),
    });
    expect(wrongWorkspaceCb.statusCode).toBe(400);
    expect(sessionCalls).toBe(0);

    // 2e. Expired state (>10 min old) -> 400 and sessionCalls === 0
    const connectExpiredRes = await app.inject({
      method: "POST",
      url: "/api/v1/banks/connect",
      headers: writeHeaders(ownerA, workspace1Id, "connect-expired"),
      payload: {
        aspspName: "mBank",
        aspspCountry: "PL",
        visibility: "private",
      },
    });
    expect(connectExpiredRes.statusCode).toBe(201);
    const expiredState = lastAuthStateSent!;
    const expiredStateHash = crypto
      .createHash("sha256")
      .update(expiredState, "utf8")
      .digest("hex");
    // Backdate created_at & expires_at by 15 minutes (keeping expires_at <= created_at + 10 min constraint valid!)
    await adminPool.query(
      `UPDATE public.bank_auth_states
       SET created_at = now() - interval '15 minutes',
           expires_at = now() - interval '5 minutes'
       WHERE state_hash = $1::text`,
      [expiredStateHash],
    ).catch(async () => {
      // Immutability trigger protects created_at/expires_at from UPDATE; insert a clean expired fixture directly
      await adminPool.query(
        "DELETE FROM public.bank_auth_states WHERE state_hash = $1::text",
        [expiredStateHash],
      );
      const privScopeRes = await adminPool.query<{
        id: string;
        owner_user_id: string;
      }>(
        `SELECT id, owner_user_id FROM public.scopes
         WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid`,
        [workspace1Id, ownerA.userId],
      );
      await adminPool.query(
        `INSERT INTO public.bank_auth_states (
           workspace_id, scope_id, owner_user_id, visibility, user_id,
           provider, state_hash, aspsp_name, aspsp_country, psu_type,
           redirect_url, valid_until, created_at, expires_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private', $3::uuid,
           'enable_banking', $4::text, 'mBank', 'PL', 'personal',
           $5::text, now() + interval '90 days',
           now() - interval '15 minutes', now() - interval '5 minutes'
         )`,
        [
          workspace1Id,
          privScopeRes.rows[0]!.id,
          ownerA.userId,
          expiredStateHash,
          callbackUrl,
        ],
      );
    });

    const expiredCb = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=${encodeURIComponent(rawCallbackCode)}&state=${encodeURIComponent(expiredState)}`,
      headers: readHeaders(ownerA, workspace1Id),
    });
    expect(expiredCb.statusCode).toBe(400);
    expect(sessionCalls).toBe(0);

    // 3. Valid callback exchanges code ONCE, verifies session, seals ONLY session envelope in DB, strips callback query from logs
    const secretSessionId1 =
      "eb-sess-secret-9f1b4c2d-8841-4092-9210-f01a2b3c4d5e";
    nextSessionId = secretSessionId1;
    capturedLogChunks.length = 0;

    const validCb = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=${encodeURIComponent(rawCallbackCode)}&state=${encodeURIComponent(validState)}`,
      headers: readHeaders(ownerA, workspace1Id),
    });
    expect(validCb.statusCode).toBe(200);
    expect(sessionCalls).toBe(1);
    expect(getSessionCalls).toBe(1);

    const cbJson = validCb.json() as {
      connection: {
        id: Id;
        provider: string;
        aspspName: string;
        aspspCountry: string;
        visibility: string;
        status: string;
        validUntil: string;
        accounts: Array<{
          id: Id;
          remoteAccountUid: string;
          accountId: Id | null;
          ibanMasked: string | null;
          accountName: string;
          currency: string;
        }>;
      };
    };
    const connId = cbJson.connection.id;
    const linkId = cbJson.connection.accounts[0]!.id;
    expect(cbJson.connection.status).toBe("active");
    expect(cbJson.connection.visibility).toBe("private");
    expect(cbJson.connection.accounts).toHaveLength(1);
    expect(cbJson.connection.accounts[0]!.accountId).toBeNull();
    expect(cbJson.connection.accounts[0]!.ibanMasked).toContain("****");
    expect(cbJson.connection.accounts[0]!.ibanMasked).not.toBe(
      "PL61109010140000071219812874",
    );
    // HTTP response MUST NOT leak plaintext session_id!
    expect(JSON.stringify(cbJson)).not.toContain(secretSessionId1);

    // 4. Replayed / already-used state -> 400 and ZERO new POST /sessions calls!
    const replayedCb = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=${encodeURIComponent(rawCallbackCode)}&state=${encodeURIComponent(validState)}`,
      headers: readHeaders(ownerA, workspace1Id),
    });
    expect(replayedCb.statusCode).toBe(400);
    expect(sessionCalls).toBe(1);

    // 5. Raw DB inspection: ZERO plaintext session_id, code, or state anywhere in bank tables or audit log!
    const rawConn = await adminPool.query<{
      row_text: string;
      session_key_id: string | null;
      session_dek_version: number | null;
      session_nonce: Buffer | null;
      session_tag: Buffer | null;
      session_ciphertext: Buffer | null;
    }>(
      `SELECT
         row_to_json(c)::text AS row_text,
         c.session_key_id,
         c.session_dek_version,
         c.session_nonce,
         c.session_tag,
         c.session_ciphertext
       FROM public.bank_connections AS c
       WHERE c.id = $1::uuid`,
      [connId],
    );
    expect(rawConn.rows).toHaveLength(1);
    const connRow = rawConn.rows[0]!;
    expect(connRow.session_key_id).toBeTruthy();
    expect(connRow.session_dek_version).toBeGreaterThanOrEqual(1);
    expect(connRow.session_nonce?.byteLength).toBe(12);
    expect(connRow.session_tag?.byteLength).toBe(16);
    expect((connRow.session_ciphertext?.byteLength ?? 0)).toBeGreaterThan(0);
    expect(connRow.row_text).not.toContain(secretSessionId1);
    expect(connRow.session_ciphertext!.toString("utf8")).not.toContain(
      secretSessionId1,
    );
    expect(connRow.row_text).not.toContain(rawCallbackCode);
    expect(connRow.row_text).not.toContain(validState);

    // 6. Fastify Pino logs MUST record callback path WITHOUT logging query params (`code`, `state`) or `session_id`!
    const allLogs = capturedLogChunks.join("\n");
    expect(allLogs.length).toBeGreaterThan(0);
    expect(allLogs).toContain("/api/v1/banks/callback");
    expect(allLogs).not.toContain(rawCallbackCode);
    expect(allLogs).not.toContain(validState);
    expect(allLogs).not.toContain(secretSessionId1);

    // 7. Strict same-scope account mapping:
    // Mapping a private bank connection to a SHARED account MUST fail!
    const wrongScopeMapRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${connId}/accounts`,
      headers: writeHeaders(ownerA, workspace1Id, "map-wrong-scope"),
      payload: {
        mappings: [{ linkId, accountId: sharedAccId }],
      },
    });
    expect([403, 422]).toContain(wrongScopeMapRes.statusCode);

    // Mapping a private bank connection to Member B's private account MUST fail!
    const foreignScopeMapRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${connId}/accounts`,
      headers: writeHeaders(ownerA, workspace1Id, "map-foreign-scope"),
      payload: {
        mappings: [{ linkId, accountId: memberPrivateAccId }],
      },
    });
    expect([403, 404, 422]).toContain(foreignScopeMapRes.statusCode);

    // Mapping to Owner A's own private account succeeds!
    const validMapRes = await app.inject({
      method: "POST",
      url: `/api/v1/banks/connections/${connId}/accounts`,
      headers: writeHeaders(ownerA, workspace1Id, "map-valid"),
      payload: {
        mappings: [{ linkId, accountId: ownerPrivateAccId }],
      },
    });
    expect(validMapRes.statusCode).toBe(200);
    expect(validMapRes.json().connection.accounts[0].accountId).toBe(
      ownerPrivateAccId,
    );

    // Member B MUST NOT see Owner A's private bank connection via GET /api/v1/banks/connections!
    const memberListRes = await app.inject({
      method: "GET",
      url: "/api/v1/banks/connections",
      headers: readHeaders(memberB, workspace1Id),
    });
    expect(memberListRes.statusCode).toBe(200);
    expect(memberListRes.json().connections).toEqual([]);

    // 8. Disconnect (`DELETE /api/v1/banks/connections/:id`):
    // Works with ALL optional modules disabled, fires strictly ONE DELETE /sessions/{session_id},
    // erases local sealed session secret, halts sync, and writes post-commit audit!
    expect(deleteSessionCalls).toBe(0);
    const disconnectRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/banks/connections/${connId}`,
      headers: writeHeaders(ownerA, workspace1Id, "disconnect-1", false),
    });
    expect(disconnectRes.statusCode).toBe(200);
    expect(deleteSessionCalls).toBe(1);
    expect(disconnectRes.json()).toMatchObject({
      remoteRevoked: true,
      retryQueued: false,
      connection: {
        id: connId,
        status: "revoked",
      },
    });

    // Verify local sealed session columns are ALL erased (NULL) and sync halted!
    const afterRevokeRow = await adminPool.query<{
      status: string;
      revoked_at: Date | null;
      next_sync_at: Date | null;
      session_key_id: string | null;
      session_dek_version: number | null;
      session_nonce: Buffer | null;
      session_tag: Buffer | null;
      session_ciphertext: Buffer | null;
    }>(
      `SELECT status, revoked_at, next_sync_at,
              session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext
       FROM public.bank_connections
       WHERE id = $1::uuid`,
      [connId],
    );
    expect(afterRevokeRow.rows[0]).toMatchObject({
      status: "revoked",
      next_sync_at: null,
      session_key_id: null,
      session_dek_version: null,
      session_nonce: null,
      session_tag: null,
      session_ciphertext: null,
    });
    expect(afterRevokeRow.rows[0]!.revoked_at).not.toBeNull();

    // Re-calling disconnect with a fresh idempotency key fires ZERO duplicate DELETE /sessions calls!
    const disconnectAgainRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/banks/connections/${connId}`,
      headers: writeHeaders(ownerA, workspace1Id, "disconnect-repeat", false),
    });
    expect(disconnectAgainRes.statusCode).toBe(200);
    expect(deleteSessionCalls).toBe(1);

    // Post-commit audit events record all denied callback attempts + success create & revoke, and hash chain stays valid!
    const bankAudits = await adminPool.query<{
      action: string;
      result: string;
    }>(
      `SELECT action, result
       FROM public.audit_events
       WHERE actor_user_id = $1::uuid
         AND action IN ($2::text, $3::text)
       ORDER BY seq ASC`,
      [
        ownerA.userId,
        AUDIT_ACTIONS.BANK_CONNECTION_CREATE,
        AUDIT_ACTIONS.BANK_CONNECTION_REVOKE,
      ],
    );
    expect(bankAudits.rows).toEqual([
      { action: AUDIT_ACTIONS.BANK_CONNECTION_CREATE, result: "denied" },
      { action: AUDIT_ACTIONS.BANK_CONNECTION_CREATE, result: "denied" },
      { action: AUDIT_ACTIONS.BANK_CONNECTION_CREATE, result: "denied" },
      { action: AUDIT_ACTIONS.BANK_CONNECTION_CREATE, result: "success" },
      { action: AUDIT_ACTIONS.BANK_CONNECTION_CREATE, result: "denied" },
      { action: AUDIT_ACTIONS.BANK_CONNECTION_REVOKE, result: "success" },
    ]);
    const chain = await verifyAuditChain({ db: auditPool, keyring });
    expect(chain.ok).toBe(true);

    // 9. Transient upstream 503 during disconnect -> immediately halts sync (`revoking`),
    //    queues M2-04 durable `banks.revoke_session` retry job, then worker completes remote DELETE & erases local secret!
    const connect2Res = await app.inject({
      method: "POST",
      url: "/api/v1/banks/connect",
      headers: writeHeaders(ownerA, workspace1Id, "connect-2"),
      payload: {
        aspspName: "mBank",
        aspspCountry: "PL",
        visibility: "shared",
      },
    });
    expect(connect2Res.statusCode).toBe(201);
    const state2 = lastAuthStateSent!;
    const secretSessionId2 =
      "eb-sess-secret-retry-7721-4e92-a301-8899aabbccdd";
    nextSessionId = secretSessionId2;

    const cb2Res = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=code-retry-2&state=${encodeURIComponent(state2)}`,
      headers: readHeaders(ownerA, workspace1Id),
    });
    expect(cb2Res.statusCode).toBe(200);
    const conn2Id = cb2Res.json().connection.id as Id;

    nextDeleteFailOnce = true;
    const beforeRetryDeleteCalls = deleteSessionCalls;
    const disconnect503Res = await app.inject({
      method: "DELETE",
      url: `/api/v1/banks/connections/${conn2Id}`,
      headers: writeHeaders(ownerA, workspace1Id, "disconnect-2-503", false),
    });
    expect(disconnect503Res.statusCode).toBe(200);
    expect(deleteSessionCalls).toBe(beforeRetryDeleteCalls + 1);
    expect(disconnect503Res.json()).toMatchObject({
      remoteRevoked: false,
      retryQueued: true,
      connection: {
        id: conn2Id,
        status: "revoking",
      },
    });

    // Immediately halted sync (`status = 'revoking'`, `next_sync_at = NULL`), sealed session retained ONLY for retry
    const revokingRow = await adminPool.query<{
      status: string;
      next_sync_at: Date | null;
      session_ciphertext: Buffer | null;
    }>(
      "SELECT status, next_sync_at, session_ciphertext FROM public.bank_connections WHERE id = $1::uuid",
      [conn2Id],
    );
    expect(revokingRow.rows[0]?.status).toBe("revoking");
    expect(revokingRow.rows[0]?.next_sync_at).toBeNull();
    expect(revokingRow.rows[0]?.session_ciphertext).not.toBeNull();

    // Find queued M2-04 outbox job (`banks.revoke_session`, `module_key IS NULL`)
    const outboxRes = await adminPool.query<{
      id: string;
      kind: string;
      module_key: string | null;
      status: string;
    }>(
      `SELECT id, kind, module_key, status
       FROM public.job_outbox
       WHERE kind = $1::text AND resource_id = $2::uuid`,
      [BANK_REVOKE_SESSION_JOB_KIND, conn2Id],
    );
    expect(outboxRes.rows).toHaveLength(1);
    expect(outboxRes.rows[0]!.module_key).toBeNull();

    // Execute the M2-04 retry job directly through the SERVER-REGISTERED global handler
    // (NO manual `handlers` override!) using the separate `workerPool`, proving `exec.pool`
    // routes `withScope(..., { role: "tresorium_worker" })` to the worker DB pool even when
    // `buildServer` was called without `options.jobs.pool` (e.g. `start()` / `JOBS_DATABASE_URL`).
    const jobResult = await runJobWithResult(outboxRes.rows[0]!.id, {
      pool: workerPool,
      bootstrapDb: bootstrapPool,
    });
    expect(jobResult.outcome).toBe("completed");
    expect(deleteSessionCalls).toBe(beforeRetryDeleteCalls + 2);

    // After worker retry succeeds: status = 'revoked' and ALL 5 sealed session columns erased (NULL)!
    const finalRow = await adminPool.query<{
      status: string;
      revoked_at: Date | null;
      session_key_id: string | null;
      session_ciphertext: Buffer | null;
    }>(
      `SELECT status, revoked_at, session_key_id, session_ciphertext
       FROM public.bank_connections
       WHERE id = $1::uuid`,
      [conn2Id],
    );
    expect(finalRow.rows[0]).toMatchObject({
      status: "revoked",
      session_key_id: null,
      session_ciphertext: null,
    });
    expect(finalRow.rows[0]!.revoked_at).not.toBeNull();

    // 10. PAT Bearer token MUST be rejected on interactive callback (`403 SESSION_REQUIRED`, 0 sessionCalls)
    const patMintRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin,
        cookie: ownerA.cookie,
        "x-csrf-token": ownerA.csrfToken,
        "x-workspace-id": workspace1Id,
        "content-type": "application/json",
      },
      payload: {
        name: "Bank Callback Probe PAT",
        scopes: ["write:accounts"],
        expiresInDays: 7,
      },
    });
    expect(patMintRes.statusCode).toBe(201);
    const patToken = patMintRes.json().token as string;
    const beforePatSessionCalls = sessionCalls;
    const patCbRes = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=pat-probe&state=${encodeURIComponent(validState)}`,
      headers: { authorization: `Bearer ${patToken}` },
    });
    expect(patCbRes.statusCode).toBe(403);
    expect(patCbRes.json().code).toBe("SESSION_REQUIRED");
    expect(sessionCalls).toBe(beforePatSessionCalls);

    // 11. Bank cancellation callback (`?error=access_denied&state=...`) consumes state and returns 400 with 0 sessionCalls
    const connectCancelRes = await app.inject({
      method: "POST",
      url: "/api/v1/banks/connect",
      headers: writeHeaders(ownerA, workspace1Id, "connect-cancel"),
      payload: {
        aspspName: "mBank",
        aspspCountry: "PL",
        visibility: "private",
      },
    });
    expect(connectCancelRes.statusCode).toBe(201);
    const cancelState = lastAuthStateSent!;
    const beforeCancelSessionCalls = sessionCalls;
    const cancelCbRes = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?error=access_denied&error_description=Cancelled+by+user&state=${encodeURIComponent(cancelState)}`,
      headers: readHeaders(ownerA, workspace1Id),
    });
    expect(cancelCbRes.statusCode).toBe(400);
    expect(cancelCbRes.json().code).toBe("BANK_AUTHORIZATION_DENIED");
    expect(sessionCalls).toBe(beforeCancelSessionCalls);

    // Cancelled state is consumed and cannot be replayed with a code!
    const replayCancelledRes = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=late-code&state=${encodeURIComponent(cancelState)}`,
      headers: readHeaders(ownerA, workspace1Id),
    });
    expect(replayCancelledRes.statusCode).toBe(400);
    expect(sessionCalls).toBe(beforeCancelSessionCalls);
  });

  it("single-flight concurrent DELETE fires strictly ONE upstream DELETE and preserves intact revoked state", async () => {
    const connectRes = await app.inject({
      method: "POST",
      url: "/api/v1/banks/connect",
      headers: writeHeaders(ownerA, workspace1Id, "connect-race"),
      payload: {
        aspspName: "mBank",
        aspspCountry: "PL",
        visibility: "private",
      },
    });
    expect(connectRes.statusCode).toBe(201);
    const raceState = lastAuthStateSent!;
    nextSessionId = "eb-sess-concurrent-delete-race-001122334455";

    const cbRes = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=code-race&state=${encodeURIComponent(raceState)}`,
      headers: readHeaders(ownerA, workspace1Id),
    });
    expect(cbRes.statusCode).toBe(200);
    const connRaceId = cbRes.json().connection.id as Id;

    const beforeDeletes = deleteSessionCalls;
    let releaseUpstream!: () => void;
    let enteredResolve!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const upstreamBlock = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    deleteGate = {
      promise: upstreamBlock,
      onEntered: () => enteredResolve(),
    };

    try {
      // Request 1 claims single-flight revocation in Phase 1 and blocks in Phase 2 upstream DELETE
      const req1Promise = app.inject({
        method: "DELETE",
        url: `/api/v1/banks/connections/${connRaceId}`,
        headers: writeHeaders(ownerA, workspace1Id, "race-delete-1", false),
      });

      // Wait until Request 1 is actively inside upstream DELETE /sessions/{session_id}
      await enteredPromise;

      // Request 2 arrives concurrently with a distinct Idempotency-Key while Request 1 is in flight
      const req2Promise = app.inject({
        method: "DELETE",
        url: `/api/v1/banks/connections/${connRaceId}`,
        headers: writeHeaders(ownerA, workspace1Id, "race-delete-2", false),
      });

      const res2 = await req2Promise;
      expect(res2.statusCode).toBe(200);
      expect(res2.json()).toMatchObject({
        remoteRevoked: false,
        retryQueued: true,
        connection: {
          id: connRaceId,
          status: "revoking",
        },
      });
      // Request 2 MUST NOT fire a second upstream DELETE!
      expect(deleteSessionCalls).toBe(beforeDeletes + 1);

      // Release Request 1's upstream DELETE
      releaseUpstream();
      const res1 = await req1Promise;
      expect(res1.statusCode).toBe(200);
      expect(res1.json()).toMatchObject({
        remoteRevoked: true,
        retryQueued: false,
        connection: {
          id: connRaceId,
          status: "revoked",
        },
      });
      expect(deleteSessionCalls).toBe(beforeDeletes + 1);
    } finally {
      deleteGate = null;
    }

    // Final DB state MUST be cleanly revoked with all 5 sealed session columns NULL & no error clobber
    const row = await adminPool.query<{
      status: string;
      last_error_code: string | null;
      last_error: string | null;
      session_key_id: string | null;
      session_ciphertext: Buffer | null;
    }>(
      `SELECT status, last_error_code, last_error, session_key_id, session_ciphertext
       FROM public.bank_connections
       WHERE id = $1::uuid`,
      [connRaceId],
    );
    expect(row.rows[0]).toEqual({
      status: "revoked",
      last_error_code: null,
      last_error: null,
      session_key_id: null,
      session_ciphertext: null,
    });

    // Even if the delayed fallback outbox job runs later on a worker, it skips with 0 upstream DELETEs
    const fallbackOutbox = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.job_outbox
       WHERE kind = $1::text AND resource_id = $2::uuid`,
      [BANK_REVOKE_SESSION_JOB_KIND, connRaceId],
    );
    expect(fallbackOutbox.rows).toHaveLength(1);
    const noopRun = await runJobWithResult(fallbackOutbox.rows[0]!.id, {
      pool: workerPool,
      bootstrapDb: bootstrapPool,
    });
    expect(noopRun.outcome).toBe("completed");
    expect(deleteSessionCalls).toBe(beforeDeletes + 1);

    // Also verify true simultaneous Promise.all([DELETE, DELETE]) race on a fresh connection
    const connectSimRes = await app.inject({
      method: "POST",
      url: "/api/v1/banks/connect",
      headers: writeHeaders(ownerA, workspace1Id, "connect-sim-race"),
      payload: {
        aspspName: "mBank",
        aspspCountry: "PL",
        visibility: "private",
      },
    });
    expect(connectSimRes.statusCode).toBe(201);
    const simState = lastAuthStateSent!;
    nextSessionId = "eb-sess-simultaneous-promise-all-race-77665544";
    const cbSimRes = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=code-sim-race&state=${encodeURIComponent(simState)}`,
      headers: readHeaders(ownerA, workspace1Id),
    });
    expect(cbSimRes.statusCode).toBe(200);
    const connSimId = cbSimRes.json().connection.id as Id;

    const beforeSimDeletes = deleteSessionCalls;
    deleteGate = {
      promise: new Promise<void>((resolve) => setTimeout(resolve, 60)),
    };
    try {
      const [simResA, simResB] = await Promise.all([
        app.inject({
          method: "DELETE",
          url: `/api/v1/banks/connections/${connSimId}`,
          headers: writeHeaders(ownerA, workspace1Id, "sim-race-a", false),
        }),
        app.inject({
          method: "DELETE",
          url: `/api/v1/banks/connections/${connSimId}`,
          headers: writeHeaders(ownerA, workspace1Id, "sim-race-b", false),
        }),
      ]);
      expect(simResA.statusCode).toBe(200);
      expect(simResB.statusCode).toBe(200);
      expect(deleteSessionCalls).toBe(beforeSimDeletes + 1);
      const bodies = [simResA.json(), simResB.json()];
      expect(bodies.some((b) => b.remoteRevoked === true && b.connection.status === "revoked")).toBe(true);
    } finally {
      deleteGate = null;
    }

    const simFinalRow = await adminPool.query<{
      status: string;
      last_error_code: string | null;
      session_ciphertext: Buffer | null;
    }>(
      `SELECT status, last_error_code, session_ciphertext
       FROM public.bank_connections
       WHERE id = $1::uuid`,
      [connSimId],
    );
    expect(simFinalRow.rows[0]).toEqual({
      status: "revoked",
      last_error_code: null,
      session_ciphertext: null,
    });
  });

  it("handles interactive browser HTML navigation callbacks with secret-free 302 redirects and revokes orphaned sessions on post-exchange or entitlement-limit failure", async () => {
    const htmlAcceptHeaders = {
      ...readHeaders(ownerA, workspace1Id),
      accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    };

    // 1. Browser HTML navigation with valid state -> 302 /banks#bank_status=connected (no secrets!)
    const connHtmlRes = await app.inject({
      method: "POST",
      url: "/api/v1/banks/connect",
      headers: writeHeaders(ownerA, workspace1Id, "connect-html-ok"),
      payload: {
        aspspName: "mBank",
        aspspCountry: "PL",
        visibility: "private",
      },
    });
    expect(connHtmlRes.statusCode).toBe(201);
    const htmlState = lastAuthStateSent!;
    nextSessionId = "eb-sess-html-redirect-112233445566";

    const htmlCbOk = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=html-code-1&state=${encodeURIComponent(htmlState)}`,
      headers: htmlAcceptHeaders,
    });
    expect(htmlCbOk.statusCode).toBe(302);
    expect(htmlCbOk.headers.location).toBe("/banks#bank_status=connected");
    expect(htmlCbOk.headers["cache-control"]).toBe("no-store");
    expect(htmlCbOk.headers["referrer-policy"]).toBe("no-referrer");
    expect(String(htmlCbOk.headers.location)).not.toContain("html-code-1");
    expect(String(htmlCbOk.headers.location)).not.toContain(htmlState);

    // 2. Browser HTML navigation with invalid state -> 302 /banks#bank_error=INVALID_BANK_STATE & 0 sessionCalls
    const beforeHtmlInvalidSessions = sessionCalls;
    const htmlCbBad = await app.inject({
      method: "GET",
      url: "/api/v1/banks/callback?code=bad&state=tampered-html-state",
      headers: htmlAcceptHeaders,
    });
    expect(htmlCbBad.statusCode).toBe(302);
    expect(htmlCbBad.headers.location).toBe(
      "/banks#bank_error=INVALID_BANK_STATE",
    );
    expect(sessionCalls).toBe(beforeHtmlInvalidSessions);

    // 3. Post-exchange getSession() failure -> best-effort DELETE /sessions/{session_id} so session is NOT orphaned
    const connFailGetRes = await app.inject({
      method: "POST",
      url: "/api/v1/banks/connect",
      headers: writeHeaders(ownerA, workspace1Id, "connect-get-fail"),
      payload: {
        aspspName: "mBank",
        aspspCountry: "PL",
        visibility: "private",
      },
    });
    expect(connFailGetRes.statusCode).toBe(201);
    const failGetState = lastAuthStateSent!;
    const orphanCandidateSess = "eb-sess-orphan-cleanup-9988776655";
    nextSessionId = orphanCandidateSess;
    nextGetSessionFailOnce = true;

    const beforeOrphanDeletes = deleteSessionCalls;
    const failGetCb = await app.inject({
      method: "GET",
      url: `/api/v1/banks/callback?code=code-get-fail&state=${encodeURIComponent(failGetState)}`,
      headers: readHeaders(ownerA, workspace1Id),
    });
    expect(failGetCb.statusCode).toBe(503);
    expect(deleteSessionCalls).toBe(beforeOrphanDeletes + 1);
    expect(activeRemoteSessions.has(orphanCandidateSess)).toBe(false);

    // 4. Phase 3 entitlement limit re-verification under workspace lock:
    //    Two states initiated concurrently while workspace2 has 0 connections (limit = 1).
    //    First callback succeeds (200); second callback hits 409 ENTITLEMENT_LIMIT_REACHED
    //    and revokes its freshly created remote session so it is never orphaned!
    const limitOneEntitlements: EntitlementProvider = {
      async get() {
        return {
          revision: 1n,
          expiresAt: null,
          limits: { members: null, connections: 1n, storageBytes: null },
        };
      },
    };
    const limitedProvider = createEnableProvider({
      appId,
      privateKeyPem: privateKey,
      redirectUrl: callbackUrl,
      fetchImpl: mockFetch,
    });
    const limitedApp = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      entitlementProvider: limitOneEntitlements,
      bankSyncProvider: limitedProvider,
      bankCallbackUrl: callbackUrl,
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
      const startA = await limitedApp.inject({
        method: "POST",
        url: "/api/v1/banks/connect",
        headers: writeHeaders(ownerA, workspace2Id, "limit-connect-a"),
        payload: {
          aspspName: "mBank",
          aspspCountry: "PL",
          visibility: "private",
        },
      });
      expect(startA.statusCode).toBe(201);
      const stateA = lastAuthStateSent!;

      const startB = await limitedApp.inject({
        method: "POST",
        url: "/api/v1/banks/connect",
        headers: writeHeaders(ownerA, workspace2Id, "limit-connect-b"),
        payload: {
          aspspName: "mBank",
          aspspCountry: "PL",
          visibility: "private",
        },
      });
      expect(startB.statusCode).toBe(201);
      const stateB = lastAuthStateSent!;

      nextSessionId = "eb-sess-limit-ok-11111111";
      const cbA = await limitedApp.inject({
        method: "GET",
        url: `/api/v1/banks/callback?code=limit-code-a&state=${encodeURIComponent(stateA)}`,
        headers: readHeaders(ownerA, workspace2Id),
      });
      expect(cbA.statusCode).toBe(200);

      const overflowSess = "eb-sess-limit-overflow-22222222";
      nextSessionId = overflowSess;
      const beforeOverflowDeletes = deleteSessionCalls;
      const cbB = await limitedApp.inject({
        method: "GET",
        url: `/api/v1/banks/callback?code=limit-code-b&state=${encodeURIComponent(stateB)}`,
        headers: readHeaders(ownerA, workspace2Id),
      });
      expect(cbB.statusCode).toBe(409);
      expect(cbB.json().code).toBe("ENTITLEMENT_LIMIT_REACHED");
      // Remote session created before Phase 3 MUST be revoked best-effort!
      expect(deleteSessionCalls).toBe(beforeOverflowDeletes + 1);
      expect(activeRemoteSessions.has(overflowSess)).toBe(false);

      // Strictly 1 active connection persisted in workspace2
      const ws2Count = await adminPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM public.bank_connections
         WHERE workspace_id = $1::uuid AND status <> 'revoked'`,
        [workspace2Id],
      );
      expect(ws2Count.rows[0]?.cnt).toBe("1");
    } finally {
      await limitedApp.close();
    }
  });

  it("returns 503 NOT_CONFIGURED with 0 outbound calls on an unconfigured self-host server", async () => {
    const savedAppId = process.env.ENABLE_BANKING_APP_ID;
    const savedKey = process.env.ENABLE_BANKING_PRIVATE_KEY;
    const savedKeyFile = process.env.ENABLE_BANKING_PRIVATE_KEY_FILE;
    delete process.env.ENABLE_BANKING_APP_ID;
    delete process.env.ENABLE_BANKING_PRIVATE_KEY;
    delete process.env.ENABLE_BANKING_PRIVATE_KEY_FILE;

    const unconfiguredApp = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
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

    try {
      // Workspace 2 has zero vault credentials and env vars are unset
      const statusRes = await unconfiguredApp.inject({
        method: "GET",
        url: "/api/v1/banks/status",
        headers: readHeaders(ownerA, workspace2Id),
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json()).toMatchObject({
        provider: "enable_banking",
        configured: false,
        source: "none",
      });

      const aspspsRes = await unconfiguredApp.inject({
        method: "GET",
        url: "/api/v1/banks/aspsps?country=PL",
        headers: readHeaders(ownerA, workspace2Id),
      });
      expect(aspspsRes.statusCode).toBe(503);
      expect(aspspsRes.json().code).toBe("NOT_CONFIGURED");
    } finally {
      await unconfiguredApp.close();
      if (savedAppId !== undefined)
        process.env.ENABLE_BANKING_APP_ID = savedAppId;
      if (savedKey !== undefined)
        process.env.ENABLE_BANKING_PRIVATE_KEY = savedKey;
      if (savedKeyFile !== undefined)
        process.env.ENABLE_BANKING_PRIVATE_KEY_FILE = savedKeyFile;
    }
  });
});
