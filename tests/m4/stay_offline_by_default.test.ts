import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import {
  createDbEntitlementProvider,
  DEFAULT_OPERATOR_JWS_AUDIENCE,
  DEFAULT_OPERATOR_JWS_ISSUER,
  loadOperatorJwsKeyring,
  type OperatorJwsAlgorithm,
  type OperatorJwsKeyring,
  verifyOperatorJws,
} from "../../apps/api/src/entitlements.js";
import { createHouseholdWorkspace } from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import { EntitlementsResponseSchema } from "../../packages/contracts/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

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
      const lower = raw.toLowerCase();
      if (
        value === "" ||
        lower.includes("max-age=0") ||
        lower.includes("expires=thu, 01 jan 1970")
      ) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function generateTestKeyPair(alg: OperatorJwsAlgorithm): {
  privateKey: crypto.KeyObject;
  publicKey: crypto.KeyObject;
  publicJwk: Record<string, unknown>;
  privateJwk: Record<string, unknown>;
} {
  const pair =
    alg === "EdDSA"
      ? crypto.generateKeyPairSync("ed25519")
      : crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicJwk: pair.publicKey.export({ format: "jwk" }) as Record<
      string,
      unknown
    >,
    privateJwk: pair.privateKey.export({ format: "jwk" }) as Record<
      string,
      unknown
    >,
  };
}

function signOperatorRequest(params: {
  privateKey: crypto.KeyObject;
  alg: OperatorJwsAlgorithm;
  kid: string;
  method: string;
  path: string;
  rawBody: Uint8Array;
  iss?: string;
  aud?: string;
  iat?: number;
  exp?: number;
  jti?: string;
  bodySha256Override?: string;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const iat = params.iat ?? nowSec;
  const exp = params.exp ?? iat + 30;
  const claims = {
    iss: params.iss ?? DEFAULT_OPERATOR_JWS_ISSUER,
    aud: params.aud ?? DEFAULT_OPERATOR_JWS_AUDIENCE,
    iat,
    exp,
    jti: params.jti ?? crypto.randomUUID(),
    method: params.method,
    path: params.path,
    bodySha256: params.bodySha256Override ?? sha256Hex(params.rawBody),
  };

  const encodedHeader = Buffer.from(
    JSON.stringify({ alg: params.alg, kid: params.kid }),
    "utf8",
  ).toString("base64url");
  const encodedPayload = Buffer.from(
    JSON.stringify(claims),
    "utf8",
  ).toString("base64url");
  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, "ascii");

  const sig =
    params.alg === "EdDSA"
      ? crypto.sign(null, signingInput, params.privateKey)
      : crypto.sign("sha256", signingInput, {
          key: params.privateKey,
          dsaEncoding: "ieee-p1363",
        });

  return `${encodedHeader}.${encodedPayload}.${sig.toString("base64url")}`;
}

async function collectSourceFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === ".git"
    ) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectSourceFiles(fullPath)));
    } else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

describe("M4-01 · DbEntitlementProvider, Signed JWS Hook & Self-Host Offline Guarantee", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let kekKeyring: KekKeyring;

  const ORIGIN = "http://localhost:3465";
  const RP_ID = "localhost";

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(65);

    adminPool = db.createPool(db.connectionString);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);
    appPool = db.createPool(appUrl);
    kekKeyring = createKeyring({
      activeVersion: 1,
      keys: {
        1: crypto.randomBytes(32),
      },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  });

  function buildAuthOptions(): AuthOptions {
    return {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      scopePool: appPool,
      keyring: kekKeyring,
      baseURL: ORIGIN,
      rpID: RP_ID,
      rpName: "Tresorium M4 Test",
      secureCookies: false,
      trustedOrigins: [ORIGIN],
    };
  }

  async function signUpUser(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
  ): Promise<{
    jar: CookieJar;
    userId: string;
    workspaceId: string;
    email: string;
  }> {
    const email = `m4-${label}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `M4TestPass!${crypto.randomBytes(4).toString("hex")}`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
      },
      payload: {
        email,
        password,
        name: `User ${label}`,
      },
    });
    expect(signUpRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(signUpRes.headers));

    const body = signUpRes.json() as { user: { id: string } };
    const userId = body.user.id;
    const wsRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
      [userId],
    );
    const workspaceId = wsRes.rows[0]!.id;

    return {
      jar,
      userId,
      workspaceId,
      email,
    };
  }

  it("stays 100% offline by default: zero outbound requests, unlimited null quotas on GET /api/v1/entitlements, and 404 on POST /api/v1/hooks/entitlements", async () => {
    const prevMode = process.env.TRESORIUM_ENTITLEMENTS_MODE;
    const prevPubKey = process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY;
    const prevPubKeyFile = process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_FILE;
    const prevPubKeyNext = process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT;
    delete process.env.TRESORIUM_ENTITLEMENTS_MODE;
    delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY;
    delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_FILE;
    delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT;

    const outbound: string[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input: unknown) => {
        outbound.push(`fetch:${String(input)}`);
        throw new Error("Outbound fetch forbidden in self-host default mode");
      });
    const httpSpy = vi
      .spyOn(http, "request")
      .mockImplementation((...args: unknown[]) => {
        outbound.push(`http.request:${String(args[0])}`);
        throw new Error("Outbound http.request forbidden in self-host default mode");
      });
    const httpsSpy = vi
      .spyOn(https, "request")
      .mockImplementation((...args: unknown[]) => {
        outbound.push(`https.request:${String(args[0])}`);
        throw new Error("Outbound https.request forbidden in self-host default mode");
      });

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    try {
      const owner = await signUpUser(app, "selfhost");

      const entRes = await app.inject({
        method: "GET",
        url: "/api/v1/entitlements",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
        },
      });
      expect(entRes.statusCode).toBe(200);
      const parsed = EntitlementsResponseSchema.parse(entRes.json());
      expect(parsed).toEqual({
        workspaceId: owner.workspaceId,
        revision: "0",
        expiresAt: null,
        limits: {
          members: null,
          connections: null,
          storageBytes: null,
        },
      });

      const hookRes = await app.inject({
        method: "POST",
        url: "/api/v1/hooks/entitlements",
        headers: {
          "content-type": "application/json",
        },
        payload: JSON.stringify({
          eventId: "evt-self-host-disabled",
          workspaceId: owner.workspaceId,
          grant: { revision: 1 },
        }),
      });
      expect(hookRes.statusCode).toBe(404);
      expect(outbound).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
      httpSpy.mockRestore();
      httpsSpy.mockRestore();
      await app.close();
      if (prevMode !== undefined) process.env.TRESORIUM_ENTITLEMENTS_MODE = prevMode;
      if (prevPubKey !== undefined) process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY = prevPubKey;
      if (prevPubKeyFile !== undefined) process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_FILE = prevPubKeyFile;
      if (prevPubKeyNext !== undefined) process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT = prevPubKeyNext;
    }
  });

  it("static import audit: apps/api/src and packages/ contain zero imports of stripe, brevo, or billing SDKs", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const files = [
      ...(await collectSourceFiles(path.join(repoRoot, "apps/api/src"))),
      ...(await collectSourceFiles(path.join(repoRoot, "packages"))),
    ];
    expect(files.length).toBeGreaterThan(20);

    const forbiddenImportPattern =
      /(?:from\s+["']|import\s*\(\s*["']|require\s*\(\s*["'])(?:@?stripe\b|@?getbrevo\b|brevo\b|sib-api-v3-sdk\b|@?paddle\b|@?lemonsqueezy\b|chargebee\b|recurly\b|braintree\b|@?fakturownia\b)/i;

    const violations: string[] = [];
    for (const file of files) {
      const content = await fs.readFile(file, "utf8");
      if (forbiddenImportPattern.test(content)) {
        violations.push(path.relative(repoRoot, file));
      }
    }
    expect(violations).toEqual([]);
  });

  it("verifyOperatorJws enforces pinned EdDSA/ES256, 2-key kid rotation, iss/aud, exp-iat<=60s, clock skew, jti, method, exact path+query, and raw bodySha256", async () => {
    const edPair = generateTestKeyPair("EdDSA");
    const esPair = generateTestKeyPair("ES256");
    const edPub = { ...edPair.publicJwk, kid: "k-ed-1", alg: "EdDSA" };
    const esPub = { ...esPair.publicJwk, kid: "k-es-2", alg: "ES256" };

    const keyring: OperatorJwsKeyring = await loadOperatorJwsKeyring(
      JSON.stringify({ keys: [edPub, esPub] }),
      {
        expectedIssuer: "tresorium-ops",
        expectedAudience: "tresorium-core",
      },
    );

    const rawBody = new TextEncoder().encode('{"hello":  "world"}');
    const pathWithQuery = "/api/v1/operator/accounts?limit=25&status=active";

    // 1. Valid EdDSA
    const edJws = await signOperatorRequest({
      privateKey: edPair.privateKey,
      alg: "EdDSA",
      kid: "k-ed-1",
      method: "POST",
      path: pathWithQuery,
      rawBody,
    });
    const verifiedEd = await verifyOperatorJws(
      edJws,
      rawBody,
      "POST",
      pathWithQuery,
      keyring,
    );
    expect(verifiedEd.kid).toBe("k-ed-1");
    expect(verifiedEd.alg).toBe("EdDSA");
    expect(verifiedEd.bodySha256).toBe(sha256Hex(rawBody));

    // 2. Valid ES256 (second rotation key) with empty body on GET
    const emptyBody = new Uint8Array(0);
    const esJws = await signOperatorRequest({
      privateKey: esPair.privateKey,
      alg: "ES256",
      kid: "k-es-2",
      method: "GET",
      path: pathWithQuery,
      rawBody: emptyBody,
    });
    const verifiedEs = await verifyOperatorJws(
      esJws,
      emptyBody,
      "GET",
      pathWithQuery,
      keyring,
    );
    expect(verifiedEs.kid).toBe("k-es-2");
    expect(verifiedEs.alg).toBe("ES256");

    // 3. Query tampering fails
    await expect(
      verifyOperatorJws(
        esJws,
        emptyBody,
        "GET",
        "/api/v1/operator/accounts?limit=999&status=active",
        keyring,
      ),
    ).rejects.toMatchObject({ statusCode: 401 });

    // 4. Raw body whitespace difference fails (must hash raw bytes, not re-serialized JSON)
    const compactBody = new TextEncoder().encode('{"hello":"world"}');
    await expect(
      verifyOperatorJws(edJws, compactBody, "POST", pathWithQuery, keyring),
    ).rejects.toMatchObject({ statusCode: 401 });

    // 5. Method mismatch fails
    await expect(
      verifyOperatorJws(edJws, rawBody, "PATCH", pathWithQuery, keyring),
    ).rejects.toMatchObject({ statusCode: 401 });

    // 6. Wrong aud fails
    const badAudJws = await signOperatorRequest({
      privateKey: edPair.privateKey,
      alg: "EdDSA",
      kid: "k-ed-1",
      method: "POST",
      path: pathWithQuery,
      rawBody,
      aud: "wrong-aud",
    });
    await expect(
      verifyOperatorJws(badAudJws, rawBody, "POST", pathWithQuery, keyring),
    ).rejects.toMatchObject({ statusCode: 401 });

    // 7. exp - iat > 60 fails
    const nowSec = Math.floor(Date.now() / 1000);
    const longLivedJws = await signOperatorRequest({
      privateKey: edPair.privateKey,
      alg: "EdDSA",
      kid: "k-ed-1",
      method: "POST",
      path: pathWithQuery,
      rawBody,
      iat: nowSec,
      exp: nowSec + 61,
    });
    await expect(
      verifyOperatorJws(longLivedJws, rawBody, "POST", pathWithQuery, keyring),
    ).rejects.toMatchObject({ statusCode: 401 });

    // 8. Empty jti fails
    const emptyJtiJws = await signOperatorRequest({
      privateKey: edPair.privateKey,
      alg: "EdDSA",
      kid: "k-ed-1",
      method: "POST",
      path: pathWithQuery,
      rawBody,
      jti: "   ",
    });
    await expect(
      verifyOperatorJws(emptyJtiJws, rawBody, "POST", pathWithQuery, keyring),
    ).rejects.toMatchObject({ statusCode: 401 });

    // 9. alg: "none" unsigned token fails
    const noneHeader = Buffer.from(
      JSON.stringify({ alg: "none", kid: "k-ed-1" }),
    ).toString("base64url");
    const nonePayload = Buffer.from(
      JSON.stringify({
        iss: "tresorium-ops",
        aud: "tresorium-core",
        iat: nowSec,
        exp: nowSec + 30,
        jti: crypto.randomUUID(),
        method: "POST",
        path: pathWithQuery,
        bodySha256: sha256Hex(rawBody),
      }),
    ).toString("base64url");
    await expect(
      verifyOperatorJws(
        `${noneHeader}.${nonePayload}.`,
        rawBody,
        "POST",
        pathWithQuery,
        keyring,
      ),
    ).rejects.toMatchObject({ statusCode: 401 });

    // 10. Rejects private key material (`d`) in public key config
    const edPrivJwk = { ...edPair.privateJwk, kid: "k-priv", alg: "EdDSA" };
    await expect(
      loadOperatorJwsKeyring(JSON.stringify(edPrivJwk)),
    ).rejects.toThrow(/private/i);
  });

  it("with TRESORIUM_ENTITLEMENTS_MODE=local_grants and Ed25519 JWS keyring: fails closed without row, verifies JWS, enforces idempotent 202/204/409, ignores stale revision, and reflects live storage", async () => {
    const edPrimary = generateTestKeyPair("EdDSA");
    const edSecondary = generateTestKeyPair("EdDSA");
    const rogueKey = generateTestKeyPair("EdDSA");

    const primaryPubJwk = {
      ...edPrimary.publicJwk,
      kid: "ops-primary",
      alg: "EdDSA",
    };
    const secondaryPubJwk = {
      ...edSecondary.publicJwk,
      kid: "ops-secondary",
      alg: "EdDSA",
    };

    const prevMode = process.env.TRESORIUM_ENTITLEMENTS_MODE;
    const prevPubKey = process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY;
    const prevPubKeyNext = process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT;
    process.env.TRESORIUM_ENTITLEMENTS_MODE = "local_grants";
    process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY = JSON.stringify(primaryPubJwk);
    process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT = JSON.stringify(secondaryPubJwk);

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    try {
      const owner = await signUpUser(app, "cloud");

      // 1. Without an account_entitlements row yet, DbEntitlementProvider MUST fail closed (NOT unlimited null)
      const directProvider = createDbEntitlementProvider(bootstrapPool);
      const initialGrant = await directProvider.get(owner.workspaceId);
      expect(initialGrant.ownerUserId).toBe(owner.userId);
      expect(initialGrant.expiresAt).not.toBeNull();
      expect(initialGrant.limits.storageBytes).not.toBeNull();
      expect(initialGrant.limits.members).not.toBeNull();
      expect(initialGrant.maxOwnedWorkspaces).not.toBeNull();
      expect(initialGrant.storageUsedBytes).toBe(0n);

      const initialRes = await app.inject({
        method: "GET",
        url: "/api/v1/entitlements",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(initialRes.statusCode).toBe(200);
      const initialDto = EntitlementsResponseSchema.parse(initialRes.json());
      expect(initialDto.planCode).toBe("trial");
      expect(initialDto.limits.storageBytes).not.toBeNull();

      // 2. Reject missing/bad signature, wrong aud, exp - iat > 60, and mismatched body hash with 401
      const hookUrl = "/api/v1/hooks/entitlements";
      const expiresAt = "2027-06-28T00:00:00.000Z";
      const graceUntil = "2027-08-27T00:00:00.000Z";
      const rev3Raw = JSON.stringify(
        {
          eventId: "evt-rev-3",
          workspaceId: owner.workspaceId,
          occurredAt: "2026-12-28T21:00:00.000Z",
          grant: {
            revision: 3,
            planCode: "trial",
            status: "active",
            expiresAt,
            graceUntil,
            maxOwnedWorkspaces: 3,
            maxMembersPerWorkspace: 5,
            maxConnections: null,
            maxStorageBytes: 524288000,
          },
        },
        null,
        2, // Non-compact formatting to prove raw wire bytes are hashed verbatim!
      );
      const rev3Bytes = new TextEncoder().encode(rev3Raw);

      // 2a. Missing header -> 401
      const missingAuthRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: { "content-type": "application/json" },
        payload: rev3Raw,
      });
      expect(missingAuthRes.statusCode).toBe(401);

      // 2b. Bad signature (rogue key) -> 401
      const rogueJws = await signOperatorRequest({
        privateKey: rogueKey.privateKey,
        alg: "EdDSA",
        kid: "ops-primary",
        method: "POST",
        path: hookUrl,
        rawBody: rev3Bytes,
      });
      const badSigRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rogueJws}`,
        },
        payload: rev3Raw,
      });
      expect(badSigRes.statusCode).toBe(401);

      // 2c. Wrong aud -> 401
      const wrongAudJws = await signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-primary",
        method: "POST",
        path: hookUrl,
        rawBody: rev3Bytes,
        aud: "https://other.example",
      });
      const wrongAudRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${wrongAudJws}`,
        },
        payload: rev3Raw,
      });
      expect(wrongAudRes.statusCode).toBe(401);

      // 2d. exp - iat > 60 -> 401
      const nowSec = Math.floor(Date.now() / 1000);
      const longExpJws = await signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-primary",
        method: "POST",
        path: hookUrl,
        rawBody: rev3Bytes,
        iat: nowSec,
        exp: nowSec + 120,
      });
      const longExpRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${longExpJws}`,
        },
        payload: rev3Raw,
      });
      expect(longExpRes.statusCode).toBe(401);

      // 2e. Mismatched body hash -> 401
      const badHashJws = await signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-primary",
        method: "POST",
        path: hookUrl,
        rawBody: new TextEncoder().encode('{"tampered":true}'),
      });
      const badHashRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${badHashJws}`,
        },
        payload: rev3Raw,
      });
      expect(badHashRes.statusCode).toBe(401);

      // 3. Valid signed grant (revision: 3) -> 202 and persisted
      const validRev3Jws = await signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-primary",
        method: "POST",
        path: hookUrl,
        rawBody: rev3Bytes,
      });
      const applyRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${validRev3Jws}`,
        },
        payload: rev3Raw,
      });
      expect(applyRes.statusCode).toBe(202);
      expect(applyRes.json()).toMatchObject({
        status: "applied",
        ownerUserId: owner.userId,
        revision: "3",
      });

      const afterRev3Res = await app.inject({
        method: "GET",
        url: "/api/v1/entitlements",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(afterRev3Res.statusCode).toBe(200);
      const afterRev3 = EntitlementsResponseSchema.parse(afterRev3Res.json());
      expect(afterRev3).toEqual({
        workspaceId: owner.workspaceId,
        revision: "3",
        expiresAt,
        graceUntil,
        planCode: "trial",
        status: "active",
        maxOwnedWorkspaces: 3,
        storageUsedBytes: "0",
        limits: {
          members: "5",
          connections: null,
          storageBytes: "524288000",
        },
      });

      // 4. Exact replay of same eventId + same payload -> 204
      const replayJws = await signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-primary",
        method: "POST",
        path: hookUrl,
        rawBody: rev3Bytes,
      });
      const replayRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${replayJws}`,
        },
        payload: rev3Raw,
      });
      expect(replayRes.statusCode).toBe(204);

      // 5. Same eventId + altered payload -> 409
      const conflictRaw = JSON.stringify({
        eventId: "evt-rev-3",
        workspaceId: owner.workspaceId,
        grant: {
          revision: 3,
          planCode: "annual",
          status: "active",
          expiresAt: "2028-06-28T00:00:00.000Z",
          maxStorageBytes: 999999999,
        },
      });
      const conflictBytes = new TextEncoder().encode(conflictRaw);
      const conflictJws = await signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-primary",
        method: "POST",
        path: hookUrl,
        rawBody: conflictBytes,
      });
      const conflictRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${conflictJws}`,
        },
        payload: conflictRaw,
      });
      expect(conflictRes.statusCode).toBe(409);

      // 6. Stale revision: 2 after revision: 3 -> 202 no-op (saved.revision === 3n)
      const staleRaw = JSON.stringify({
        eventId: "evt-stale-rev-2",
        ownerUserId: owner.userId,
        grant: {
          revision: 2,
          planCode: "trial",
          status: "suspended",
          expiresAt: "2026-01-01T00:00:00.000Z",
          maxStorageBytes: 1024,
        },
      });
      const staleBytes = new TextEncoder().encode(staleRaw);
      const staleJws = await signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-primary",
        method: "POST",
        path: hookUrl,
        rawBody: staleBytes,
      });
      const staleRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${staleJws}`,
        },
        payload: staleRaw,
      });
      expect(staleRes.statusCode).toBe(202);
      expect(staleRes.json()).toMatchObject({
        status: "stale",
        ownerUserId: owner.userId,
        revision: "3",
      });

      const savedGrant = await directProvider.get(owner.workspaceId);
      expect(savedGrant.revision).toBe(3n);
      expect(savedGrant.status).toBe("active");
      expect(savedGrant.limits.storageBytes).toBe(524288000n);

      // 7. Secondary rotation key (ops-secondary) can sign revision: 4 via ownerUserId
      //    and live storageUsedBytes sums across personal + household workspaces owned by owner
      const hh = await createHouseholdWorkspace(
        owner.userId,
        {
          name: "Cloud Shared Home",
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
          country: "PL",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );

      // Insert one active document in personal workspace and one in household workspace
      const personalScopeRes = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'private' LIMIT 1`,
        [owner.workspaceId],
      );
      const zero32 = Buffer.alloc(32, 1);
      const zero12 = Buffer.alloc(12, 2);
      const zero16 = Buffer.alloc(16, 3);
      await adminPool.query(
        `INSERT INTO public.documents (
           workspace_id, scope_id, owner_user_id, visibility,
           mime_type, plain_size_bytes, uploaded_by_user_id,
           status, storage_backend, storage_key,
           cipher_size_bytes, plain_sha256, wrapped_file_key, wrap_nonce, wrap_tag, content_nonce, content_tag
         ) VALUES
         (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           'application/pdf', 1000, $3::uuid,
           'ready', 'disk', 'docs/m4-p-doc.bin',
           1200, $6, $6, $7, $8, $7, $8
         ),
         (
           $4::uuid, $5::uuid, $3::uuid, 'shared',
           'application/pdf', 2000, $3::uuid,
           'ready', 'disk', 'docs/m4-h-doc.bin',
           2300, $6, $6, $7, $8, $7, $8
         )`,
        [
          owner.workspaceId,
          personalScopeRes.rows[0]!.id,
          owner.userId,
          hh.workspace.id,
          hh.sharedScopeId,
          zero32,
          zero12,
          zero16,
        ],
      );

      const rev4Raw = JSON.stringify({
        eventId: "evt-rev-4-annual",
        ownerUserId: owner.userId,
        grant: {
          revision: 4,
          planCode: "annual",
          status: "active",
          expiresAt: "2028-06-28T00:00:00.000Z",
          graceUntil: "2028-08-27T00:00:00.000Z",
          maxOwnedWorkspaces: 3,
          maxMembersPerWorkspace: 5,
          maxConnections: null,
          maxStorageBytes: 1073741824,
        },
      });
      const rev4Bytes = new TextEncoder().encode(rev4Raw);
      const rev4Jws = await signOperatorRequest({
        privateKey: edSecondary.privateKey,
        alg: "EdDSA",
        kid: "ops-secondary",
        method: "POST",
        path: hookUrl,
        rawBody: rev4Bytes,
      });
      const rev4Res = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rev4Jws}`,
        },
        payload: rev4Raw,
      });
      expect(rev4Res.statusCode).toBe(202);
      expect(rev4Res.json()).toMatchObject({
        status: "applied",
        ownerUserId: owner.userId,
        revision: "4",
      });

      // Both personal and household workspaces share the exact same account grant + combined storageUsedBytes (1200 + 2300 = 3500)
      const hhGrant = await directProvider.get(hh.workspace.id);
      expect(hhGrant.ownerUserId).toBe(owner.userId);
      expect(hhGrant.revision).toBe(4n);
      expect(hhGrant.planCode).toBe("annual");
      expect(hhGrant.limits.storageBytes).toBe(1073741824n);
      expect(hhGrant.storageUsedBytes).toBe(3500n);

      const entAfterRev4 = await app.inject({
        method: "GET",
        url: "/api/v1/entitlements",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(entAfterRev4.statusCode).toBe(200);
      expect(entAfterRev4.json()).toMatchObject({
        revision: "4",
        planCode: "annual",
        storageUsedBytes: "3500",
        limits: {
          members: "5",
          connections: null,
          storageBytes: "1073741824",
        },
      });

      // 8. Partial expiresAt updates keep graceUntil coherent:
      // 8a. +30d extension (expiresAt moved from 2028-06-28 to 2028-07-28 while old graceUntil was 2028-08-27)
      //     recomputes graceUntil = expiresAt + 60d (2028-09-26), rather than shortening grace to 30d.
      const extend30Raw = JSON.stringify({
        eventId: "evt-rev-5-extend-30d",
        ownerUserId: owner.userId,
        grant: {
          revision: 5,
          expiresAt: "2028-07-28T00:00:00.000Z",
        },
      });
      const extend30Bytes = new TextEncoder().encode(extend30Raw);
      const extend30Res = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signOperatorRequest({
            privateKey: edPrimary.privateKey,
            alg: "EdDSA",
            kid: "ops-primary",
            method: "POST",
            path: hookUrl,
            rawBody: extend30Bytes,
          })}`,
        },
        payload: extend30Raw,
      });
      expect(extend30Res.statusCode).toBe(202);
      expect(extend30Res.json()).toMatchObject({
        status: "applied",
        revision: "5",
        expiresAt: "2028-07-28T00:00:00.000Z",
        graceUntil: "2028-09-26T00:00:00.000Z",
      });

      // 8b. Clearing expiresAt: null (without graceUntil) clears graceUntil to null.
      const clearExpiryRaw = JSON.stringify({
        eventId: "evt-rev-6-clear-expiry",
        ownerUserId: owner.userId,
        grant: {
          revision: 6,
          expiresAt: null,
        },
      });
      const clearExpiryBytes = new TextEncoder().encode(clearExpiryRaw);
      const clearExpiryRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signOperatorRequest({
            privateKey: edPrimary.privateKey,
            alg: "EdDSA",
            kid: "ops-primary",
            method: "POST",
            path: hookUrl,
            rawBody: clearExpiryBytes,
          })}`,
        },
        payload: clearExpiryRaw,
      });
      expect(clearExpiryRes.statusCode).toBe(202);
      expect(clearExpiryRes.json()).toMatchObject({
        status: "applied",
        revision: "6",
        expiresAt: null,
        graceUntil: null,
      });

      // 8c. Setting expiresAt from null (without graceUntil) computes graceUntil = expiresAt + 60d.
      const setFromNullRaw = JSON.stringify({
        eventId: "evt-rev-7-set-expiry-from-null",
        ownerUserId: owner.userId,
        grant: {
          revision: 7,
          expiresAt: "2028-10-01T00:00:00.000Z",
        },
      });
      const setFromNullBytes = new TextEncoder().encode(setFromNullRaw);
      const setFromNullRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signOperatorRequest({
            privateKey: edPrimary.privateKey,
            alg: "EdDSA",
            kid: "ops-primary",
            method: "POST",
            path: hookUrl,
            rawBody: setFromNullBytes,
          })}`,
        },
        payload: setFromNullRaw,
      });
      expect(setFromNullRes.statusCode).toBe(202);
      expect(setFromNullRes.json()).toMatchObject({
        status: "applied",
        revision: "7",
        expiresAt: "2028-10-01T00:00:00.000Z",
        graceUntil: "2028-11-30T00:00:00.000Z",
      });

      // 8d. Partial update omitting both expiresAt and graceUntil preserves both untouched.
      const statusOnlyRaw = JSON.stringify({
        eventId: "evt-rev-8-status-only",
        ownerUserId: owner.userId,
        grant: {
          revision: 8,
          status: "active",
        },
      });
      const statusOnlyBytes = new TextEncoder().encode(statusOnlyRaw);
      const statusOnlyRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signOperatorRequest({
            privateKey: edPrimary.privateKey,
            alg: "EdDSA",
            kid: "ops-primary",
            method: "POST",
            path: hookUrl,
            rawBody: statusOnlyBytes,
          })}`,
        },
        payload: statusOnlyRaw,
      });
      expect(statusOnlyRes.statusCode).toBe(202);
      expect(statusOnlyRes.json()).toMatchObject({
        status: "applied",
        revision: "8",
        expiresAt: "2028-10-01T00:00:00.000Z",
        graceUntil: "2028-11-30T00:00:00.000Z",
      });

      // 9. Out-of-range int8 / int4 hook inputs return 400 (never 500)
      const overflowCases = [
        {
          eventId: "evt-overflow-storage",
          ownerUserId: owner.userId,
          grant: {
            revision: 9,
            maxStorageBytes: "9223372036854775808", // int8 max + 1
          },
        },
        {
          eventId: "evt-overflow-revision",
          ownerUserId: owner.userId,
          grant: {
            revision: "9223372036854775808", // int8 max + 1
          },
        },
        {
          eventId: "evt-overflow-workspaces",
          ownerUserId: owner.userId,
          grant: {
            revision: 9,
            maxOwnedWorkspaces: 2_147_483_648, // int4 max + 1
          },
        },
      ];
      for (const overflowPayload of overflowCases) {
        const overflowRaw = JSON.stringify(overflowPayload);
        const overflowBytes = new TextEncoder().encode(overflowRaw);
        const overflowRes = await app.inject({
          method: "POST",
          url: hookUrl,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${signOperatorRequest({
              privateKey: edPrimary.privateKey,
              alg: "EdDSA",
              kid: "ops-primary",
              method: "POST",
              path: hookUrl,
              rawBody: overflowBytes,
            })}`,
          },
          payload: overflowRaw,
        });
        expect(overflowRes.statusCode).toBe(400);
      }

      // 10. Unknown workspace/owner -> 403
      const unknownRaw = JSON.stringify({
        eventId: "evt-unknown-owner",
        workspaceId: crypto.randomUUID(),
        grant: { revision: 1, planCode: "trial", status: "active" },
      });
      const unknownBytes = new TextEncoder().encode(unknownRaw);
      const unknownJws = await signOperatorRequest({
        privateKey: edPrimary.privateKey,
        alg: "EdDSA",
        kid: "ops-primary",
        method: "POST",
        path: hookUrl,
        rawBody: unknownBytes,
      });
      const unknownRes = await app.inject({
        method: "POST",
        url: hookUrl,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${unknownJws}`,
        },
        payload: unknownRaw,
      });
      expect(unknownRes.statusCode).toBe(403);
    } finally {
      await app.close();
      if (prevMode !== undefined) {
        process.env.TRESORIUM_ENTITLEMENTS_MODE = prevMode;
      } else {
        delete process.env.TRESORIUM_ENTITLEMENTS_MODE;
      }
      if (prevPubKey !== undefined) {
        process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY = prevPubKey;
      } else {
        delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY;
      }
      if (prevPubKeyNext !== undefined) {
        process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT = prevPubKeyNext;
      } else {
        delete process.env.TRESORIUM_OPERATOR_JWS_PUBLIC_KEY_NEXT;
      }
    }
  });
});
