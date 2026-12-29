import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authorize,
  issueRefreshToken,
  rotate,
} from "../../apps/api/src/access.js";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import { resolveDefaultContext } from "../../apps/api/src/bootstrap.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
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
  readonly rawSetCookies: string[] = [];

  absorb(setCookies: readonly string[]): void {
    for (const raw of setCookies) {
      this.rawSetCookies.push(raw);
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

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }

  findBySuffix(suffix: string): { name: string; value: string } | undefined {
    for (const [k, v] of this.cookies.entries()) {
      if (k === suffix || k.endsWith(suffix)) {
        return { name: k, value: v };
      }
    }
    return undefined;
  }

  set(name: string, value: string): void {
    this.cookies.set(name, value);
  }

  delete(name: string): void {
    this.cookies.delete(name);
  }

  header(): string {
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  clone(): CookieJar {
    const copy = new CookieJar();
    for (const [k, v] of this.cookies.entries()) {
      copy.set(k, v);
    }
    return copy;
  }
}

describe("M1-06 · Sessions, Refresh Rotation Reuse, PAT Scope Intersection, and HTTP Shield", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let keyring: KekKeyring;

  const ORIGIN = "http://localhost:3457";
  const RP_ID = "localhost";

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toContain(1);
    expect(appliedVersions).toContain(2);
    expect(appliedVersions).toContain(3);
    expect(appliedVersions).toContain(4);
    expect(appliedVersions).toContain(5);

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

    keyring = createKeyring({
      activeVersion: 1,
      keys: {
        1: crypto.randomBytes(32),
      },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  function buildAuthOptions(overrides: Partial<AuthOptions> = {}): AuthOptions {
    return {
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
      rpID: RP_ID,
      rpName: "Tresorium",
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      keyring,
      freshAgeSeconds: 300,
      ...overrides,
    };
  }

  async function signUpUser(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<{
    userId: string;
    email: string;
    password: string;
    jar: CookieJar;
    csrfToken: string;
    workspaceId: string;
  }> {
    const email = `${label}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Tr3s0rium!M106-${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "user-agent": `TresoriumTest/${label}`,
        ...extraHeaders,
      },
      payload: {
        name: `User ${label}`,
        email,
        password,
      },
    });
    expect(signUpRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(signUpRes.headers));

    const body = signUpRes.json() as { user: { id: string } };
    const userId = body.user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: {
        origin: ORIGIN,
        cookie: jar.header(),
        ...extraHeaders,
      },
    });
    expect(csrfRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(csrfRes.headers));
    const { csrfToken } = csrfRes.json() as { csrfToken: string };
    expect(csrfToken).toBeTruthy();

    const wsRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
      [userId],
    );
    const workspaceId = wsRes.rows[0]!.id;

    return { userId, email, password, jar, csrfToken, workspaceId };
  }

  it("rejects refresh token reuse by revoking the entire family and invalidating the old session (401 + audit)", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
    });

    app.get("/api/test/transactions", async (request, reply) => {
      const ctx = await authorize(request, "read:transactions");
      return reply.code(200).send({ ctx });
    });

    try {
      const user = await signUpUser(app, "reuse");

      // Session cookie must be HttpOnly and SameSite=Lax; refresh token cookie issued on sign-up
      const refreshCookieEntry = user.jar.findBySuffix("tresorium.refresh_token");
      expect(refreshCookieEntry?.value).toBeTruthy();
      const refresh1 = refreshCookieEntry!.value;

      const rawRefreshSetCookie = user.jar.rawSetCookies.find((c) =>
        c.includes("tresorium.refresh_token="),
      );
      expect(rawRefreshSetCookie).toMatch(/HttpOnly/i);
      expect(rawRefreshSetCookie).toMatch(/SameSite=Lax/i);

      // Verify session works before rotation
      const beforeRotate = await app.inject({
        method: "GET",
        url: "/api/test/transactions",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
        },
      });
      expect(beforeRotate.statusCode).toBe(200);

      // Rotate refresh1 -> refresh2 via exported rotate()
      const refresh2 = await rotate(refresh1, {
        authPool,
        auditDb: auditPool,
      });
      expect(refresh2).toBeTruthy();
      expect(refresh2).not.toBe(refresh1);

      // Confirm plaintext refresh tokens are NEVER stored in auth.refresh_tokens
      const storedTokens = await authPool.query<{ token_hash: string }>(
        "SELECT token_hash FROM auth.refresh_tokens WHERE user_id = $1::uuid",
        [user.userId],
      );
      expect(storedTokens.rows.length).toBe(2);
      for (const row of storedTokens.rows) {
        expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(row.token_hash).not.toBe(refresh1);
        expect(row.token_hash).not.toBe(refresh2);
      }

      // Replay refresh1 (reuse!) -> MUST fail with 401 and revoke the ENTIRE family + sessions!
      await expect(
        rotate(refresh1, { authPool, auditDb: auditPool }),
      ).rejects.toMatchObject({
        statusCode: 401,
      });

      // Old session bound to that family MUST immediately return 401 (no cookie cache!)
      const oldSession = await app.inject({
        method: "GET",
        url: "/api/test/transactions",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
        },
      });
      expect(oldSession.statusCode).toBe(401);

      // Even the newer rotated token refresh2 in the same family MUST now fail with 401!
      await expect(
        rotate(refresh2, { authPool, auditDb: auditPool }),
      ).rejects.toMatchObject({
        statusCode: 401,
      });

      // Reuse event MUST be recorded in append-only public.audit_events
      const reuseAudit = await auditPool.query<{
        action: string;
        result: string;
        actor_user_id: string | null;
      }>(
        `SELECT action, result, actor_user_id
         FROM public.audit_events
         WHERE actor_user_id = $1::uuid
           AND action = 'auth.refresh.reuse_detected'
         ORDER BY seq DESC
         LIMIT 1`,
        [user.userId],
      );
      expect(reuseAudit.rows[0]).toEqual({
        action: "auth.refresh.reuse_detected",
        result: "denied",
        actor_user_id: user.userId,
      });

      // Also verify HTTP POST /api/auth/refresh endpoint rotates and rejects replay with 401
      const user2 = await signUpUser(app, "reuse-http");
      const jarWithRefresh1 = user2.jar.clone();

      const httpRotate1 = await app.inject({
        method: "POST",
        url: "/api/auth/refresh",
        headers: {
          origin: ORIGIN,
          cookie: user2.jar.header(),
          "x-csrf-token": user2.csrfToken,
        },
      });
      expect(httpRotate1.statusCode).toBe(200);
      user2.jar.absorb(extractSetCookies(httpRotate1.headers));

      // Replay old cookie jar containing refresh1 via HTTP POST /api/auth/refresh -> 401
      const httpReplay = await app.inject({
        method: "POST",
        url: "/api/auth/refresh",
        headers: {
          origin: ORIGIN,
          cookie: jarWithRefresh1.header(),
          "x-csrf-token": user2.csrfToken,
        },
      });
      expect(httpReplay.statusCode).toBe(401);

      // Active session of user2 MUST now return 401!
      const oldSessionHttp = await app.inject({
        method: "GET",
        url: "/api/test/transactions",
        headers: {
          origin: ORIGIN,
          cookie: user2.jar.header(),
        },
      });
      expect(oldSessionHttp.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("enforces PAT scope boundaries (read:transactions on write -> 403), live role intersection after demotion (-> 403), and expired PAT/refresh rejection (-> 401)", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
    });

    app.get("/api/test/transactions", async (request, reply) => {
      const ctx = await authorize(request, "read:transactions");
      return reply.code(200).send({ ctx });
    });

    app.post("/api/test/transactions", async (request, reply) => {
      const ctx = await authorize(request, "write:transactions");
      return reply.code(201).send({ ctx });
    });

    try {
      const owner = await signUpUser(app, "pat-owner");
      const member = await signUpUser(app, "pat-member");

      // Add member to owner's workspace with role='member'
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, 'member', 'active')`,
        [owner.workspaceId, member.userId],
      );

      // 1. Mint read-only PAT (scopes: ["read:transactions"]) for owner
      const createReadPatRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          name: "Read-Only Transactions Script",
          scopes: ["read:transactions"],
          expiresInDays: 30,
        },
      });
      expect(createReadPatRes.statusCode).toBe(201);
      const readPatBody = createReadPatRes.json() as {
        id: string;
        token: string;
        tokenPrefix: string;
        scopes: string[];
      };
      expect(readPatBody.token).toMatch(/^trs_pat_/);
      expect(readPatBody.scopes).toEqual(["read:transactions"]);

      // Verify digest stored in PG, never plaintext
      const patRow = await authPool.query<{ token_hash: string }>(
        "SELECT token_hash FROM auth.personal_access_tokens WHERE id = $1::uuid",
        [readPatBody.id],
      );
      expect(patRow.rows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(patRow.rows[0]?.token_hash).not.toBe(readPatBody.token);

      // Read endpoint succeeds (200)
      const patReadOk = await app.inject({
        method: "GET",
        url: "/api/test/transactions",
        headers: {
          authorization: `Bearer ${readPatBody.token}`,
        },
      });
      expect(patReadOk.statusCode).toBe(200);
      expect(patReadOk.json()).toEqual({
        ctx: {
          workspace_id: owner.workspaceId,
          user_id: owner.userId,
          role: "owner",
        },
      });

      // Write endpoint with read:transactions PAT MUST return 403!
      const patWriteDenied = await app.inject({
        method: "POST",
        url: "/api/test/transactions",
        headers: {
          authorization: `Bearer ${readPatBody.token}`,
          "content-type": "application/json",
        },
        payload: { amount: "100" },
      });
      expect(patWriteDenied.statusCode).toBe(403);

      // 2. Member mints PAT with ["read:transactions", "write:transactions"] in owner's workspace
      const createMemberPatRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: member.jar.header(),
          "x-csrf-token": member.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "content-type": "application/json",
        },
        payload: {
          name: "Member Write Token",
          scopes: ["read:transactions", "write:transactions"],
          expiresInDays: 7,
        },
      });
      expect(createMemberPatRes.statusCode).toBe(201);
      const memberPat = createMemberPatRes.json() as {
        id: string;
        token: string;
      };

      // Write succeeds while member has role='member'
      const memberWriteBefore = await app.inject({
        method: "POST",
        url: "/api/test/transactions",
        headers: {
          authorization: `Bearer ${memberPat.token}`,
          "content-type": "application/json",
        },
        payload: { amount: "200" },
      });
      expect(memberWriteBefore.statusCode).toBe(201);

      // Demote member to viewer in public.memberships -> live role ∩ PAT scopes MUST deny write (403)!
      await adminPool.query(
        `UPDATE public.memberships
         SET role = 'viewer', epoch = epoch + 1
         WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
        [owner.workspaceId, member.userId],
      );

      const memberWriteAfterDemotion = await app.inject({
        method: "POST",
        url: "/api/test/transactions",
        headers: {
          authorization: `Bearer ${memberPat.token}`,
          "content-type": "application/json",
        },
        payload: { amount: "300" },
      });
      expect(memberWriteAfterDemotion.statusCode).toBe(403);

      // Read STILL succeeds for demoted viewer because read:transactions is allowed for viewer
      const memberReadAfterDemotion = await app.inject({
        method: "GET",
        url: "/api/test/transactions",
        headers: {
          authorization: `Bearer ${memberPat.token}`,
        },
      });
      expect(memberReadAfterDemotion.statusCode).toBe(200);
      expect((memberReadAfterDemotion.json() as { ctx: { role: string } }).ctx.role).toBe(
        "viewer",
      );

      // 3. Expired PAT -> 401
      await authPool.query(
        `UPDATE auth.personal_access_tokens
         SET expires_at = now() - interval '1 minute'
         WHERE id = $1::uuid`,
        [readPatBody.id],
      );
      const expiredPatRes = await app.inject({
        method: "GET",
        url: "/api/test/transactions",
        headers: {
          authorization: `Bearer ${readPatBody.token}`,
        },
      });
      expect(expiredPatRes.statusCode).toBe(401);

      // 4. Expired refresh token -> 401
      const sessionRes = await authPool.query<{ id: string }>(
        'SELECT id FROM auth."session" WHERE "userId" = $1::uuid LIMIT 1',
        [owner.userId],
      );
      const issuedExpired = await issueRefreshToken(
        {
          userId: owner.userId,
          sessionId: sessionRes.rows[0]!.id,
          ttlSeconds: 60,
        },
        { authPool },
      );
      await authPool.query(
        `UPDATE auth.refresh_tokens
         SET expires_at = now() - interval '1 minute'
         WHERE id = $1::uuid`,
        [issuedExpired.tokenId],
      );
      await expect(
        rotate(issuedExpired.token, { authPool, auditDb: auditPool }),
      ).rejects.toMatchObject({
        statusCode: 401,
      });

      // 5. Revoking a PAT via DELETE /api/security/tokens/:id is workspace-scoped and immediately rejects it with 401
      // Calling without owner.workspaceId targets member's personal workspace -> 404 (cannot cross-revoke)
      const wrongWorkspaceRevoke = await app.inject({
        method: "DELETE",
        url: `/api/security/tokens/${memberPat.id}`,
        headers: {
          origin: ORIGIN,
          cookie: member.jar.header(),
          "x-csrf-token": member.csrfToken,
        },
      });
      expect(wrongWorkspaceRevoke.statusCode).toBe(404);

      // Even as a demoted viewer in owner.workspaceId, member CAN revoke their own PAT in that workspace!
      const revokePatRes = await app.inject({
        method: "DELETE",
        url: `/api/security/tokens/${memberPat.id}`,
        headers: {
          origin: ORIGIN,
          cookie: member.jar.header(),
          "x-csrf-token": member.csrfToken,
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(revokePatRes.statusCode).toBe(200);

      const revokedPatUse = await app.inject({
        method: "GET",
        url: "/api/test/transactions",
        headers: {
          authorization: `Bearer ${memberPat.token}`,
        },
      });
      expect(revokedPatUse.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("enforces strict Origin (403) and CSRF double-submit verification (403) on mutating cookie requests, plus device session listing & revocation", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
    });

    app.post("/api/test/transactions", async (request, reply) => {
      const ctx = await authorize(request, "write:transactions");
      return reply.code(201).send({ ctx });
    });

    try {
      const device1 = await signUpUser(app, "csrf-dev1");

      // Wrong Origin on mutating API route with valid session + CSRF -> 403
      const badOriginRes = await app.inject({
        method: "POST",
        url: "/api/test/transactions",
        headers: {
          origin: "https://evil.attacker.example",
          cookie: device1.jar.header(),
          "x-csrf-token": device1.csrfToken,
          "content-type": "application/json",
        },
        payload: { amount: "50" },
      });
      expect(badOriginRes.statusCode).toBe(403);

      // Missing CSRF token on mutating cookie request -> 403
      const missingCsrfRes = await app.inject({
        method: "POST",
        url: "/api/test/transactions",
        headers: {
          origin: ORIGIN,
          cookie: device1.jar.header(),
          "content-type": "application/json",
        },
        payload: { amount: "50" },
      });
      expect(missingCsrfRes.statusCode).toBe(403);

      // Wrong CSRF token on mutating cookie request -> 403
      const wrongCsrfRes = await app.inject({
        method: "POST",
        url: "/api/test/transactions",
        headers: {
          origin: ORIGIN,
          cookie: device1.jar.header(),
          "x-csrf-token": "forged-csrf-token-value",
          "content-type": "application/json",
        },
        payload: { amount: "50" },
      });
      expect(wrongCsrfRes.statusCode).toBe(403);

      // Valid Origin + matching CSRF token -> 201
      const validMutateRes = await app.inject({
        method: "POST",
        url: "/api/test/transactions",
        headers: {
          origin: ORIGIN,
          cookie: device1.jar.header(),
          "x-csrf-token": device1.csrfToken,
          "content-type": "application/json",
        },
        payload: { amount: "50" },
      });
      expect(validMutateRes.statusCode).toBe(201);

      // Sign in from a second device -> list active devices -> revoke device2 -> device2 gets 401!
      const device2Jar = new CookieJar();
      const signInDev2 = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          "user-agent": "TresoriumMobile/2.0",
        },
        payload: {
          email: device1.email,
          password: device1.password,
        },
      });
      expect(signInDev2.statusCode).toBe(200);
      device2Jar.absorb(extractSetCookies(signInDev2.headers));

      const sessionsRes = await app.inject({
        method: "GET",
        url: "/api/security/sessions",
        headers: {
          origin: ORIGIN,
          cookie: device1.jar.header(),
        },
      });
      expect(sessionsRes.statusCode).toBe(200);
      const { sessions } = sessionsRes.json() as {
        sessions: Array<{
          id: string;
          current: boolean;
          userAgent: string | null;
        }>;
      };
      expect(sessions.length).toBe(2);
      const otherSession = sessions.find((s) => !s.current);
      expect(otherSession).toBeDefined();

      // Revoke other device from device1
      const revokeSessionRes = await app.inject({
        method: "DELETE",
        url: `/api/security/sessions/${otherSession!.id}`,
        headers: {
          origin: ORIGIN,
          cookie: device1.jar.header(),
          "x-csrf-token": device1.csrfToken,
        },
      });
      expect(revokeSessionRes.statusCode).toBe(200);

      // Device2 MUST now receive 401 immediately!
      const dev2AfterRevoke = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: {
          origin: ORIGIN,
          cookie: device2Jar.header(),
        },
      });
      expect(dev2AfterRevoke.statusCode).toBe(401);

      // Device1 MUST still be authenticated (200)
      const dev1StillActive = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: {
          origin: ORIGIN,
          cookie: device1.jar.header(),
        },
      });
      expect(dev1StillActive.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("enforces PostgreSQL-backed rate limits per trusted-proxy IP (429) and per account across rotating IPs (429), plus HTTP security headers and Secure cookies on HTTPS", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      trustProxy: ["127.0.0.1", "::1"],
      rateLimit: {
        ipMax: 4,
        ipTimeWindowMs: 60_000,
        accountMax: 3,
        accountTimeWindowMs: 60_000,
      },
      authOptions: buildAuthOptions(),
    });

    app.get("/api/test/ping", async (request, reply) => {
      const ctx = await authorize(request, "read:transactions");
      return reply.code(200).send({ ok: true, userId: ctx.user_id });
    });

    try {
      // 1. Verify HTTP security headers on /api/* and non-API routes
      const healthRes = await app.inject({
        method: "GET",
        url: "/health/ready",
      });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.headers["strict-transport-security"]).toContain(
        "max-age=31536000",
      );
      expect(healthRes.headers["x-frame-options"]).toBe("DENY");
      expect(healthRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(String(healthRes.headers["content-security-policy"])).toContain(
        "script-src 'self'",
      );

      // Sign up a user from IP 198.51.100.10 (uses 2 IP hits: sign-up + csrf)
      const user = await signUpUser(app, "ratelimit", {
        "x-forwarded-for": "198.51.100.10",
      });

      // Verify Cache-Control: no-store on /api/*
      const apiHeaderRes = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-forwarded-for": "198.51.100.11",
        },
      });
      expect(apiHeaderRes.statusCode).toBe(200);
      expect(apiHeaderRes.headers["cache-control"]).toBe("no-store");
      expect(apiHeaderRes.headers["strict-transport-security"]).toContain(
        "max-age=31536000",
      );
      expect(apiHeaderRes.headers["x-frame-options"]).toBe("DENY");
      expect(String(apiHeaderRes.headers["content-security-policy"])).toContain(
        "script-src 'self'",
      );

      // 2. Trusted-proxy IP rate limit: burst from single client IP 203.0.113.55 -> 5th request returns 429 + Retry-After
      const burstIp = "203.0.113.55";
      for (let i = 0; i < 4; i++) {
        const res = await app.inject({
          method: "GET",
          url: "/api/me",
          headers: {
            "x-forwarded-for": burstIp,
          },
        });
        // Unauthenticated -> 401, not yet rate-limited
        expect(res.statusCode).toBe(401);
      }
      const ipLimited = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: {
          "x-forwarded-for": burstIp,
        },
      });
      expect(ipLimited.statusCode).toBe(429);
      expect(Number(ipLimited.headers["retry-after"])).toBeGreaterThan(0);

      // Confirm bucket is persisted in PostgreSQL auth.rate_limits
      const ipBucketRow = await authPool.query<{
        bucket_key: string;
        hit_count: number;
      }>(
        "SELECT bucket_key, hit_count FROM auth.rate_limits WHERE bucket_key LIKE $1",
        [`%${burstIp}%`],
      );
      expect(ipBucketRow.rows.length).toBeGreaterThanOrEqual(1);
      expect(ipBucketRow.rows[0]!.hit_count).toBeGreaterThanOrEqual(5);

      // 3. Account/user rate limit across DIFFERENT IPs -> 4th authorized request for same user returns 429 + Retry-After!
      for (let i = 1; i <= 3; i++) {
        const res = await app.inject({
          method: "GET",
          url: "/api/test/ping",
          headers: {
            origin: ORIGIN,
            cookie: user.jar.header(),
            "x-forwarded-for": `198.51.100.${100 + i}`,
          },
        });
        expect(res.statusCode).toBe(200);
      }
      const accountLimited = await app.inject({
        method: "GET",
        url: "/api/test/ping",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-forwarded-for": "198.51.100.200",
        },
      });
      expect(accountLimited.statusCode).toBe(429);
      expect(Number(accountLimited.headers["retry-after"])).toBeGreaterThan(0);

      // Verify account bucket exists in PostgreSQL auth.rate_limits
      const acctBucketRow = await authPool.query<{
        bucket_key: string;
        hit_count: number;
      }>(
        "SELECT bucket_key, hit_count FROM auth.rate_limits WHERE bucket_key LIKE $1",
        [`%${user.userId}%`],
      );
      expect(acctBucketRow.rows.length).toBeGreaterThanOrEqual(1);
      expect(acctBucketRow.rows[0]!.hit_count).toBeGreaterThanOrEqual(4);

      // 4. Verify Secure cookie attribute when x-forwarded-proto: https comes from trusted proxy
      const httpsCsrfRes = await app.inject({
        method: "GET",
        url: "/api/security/csrf",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-forwarded-for": "198.51.100.201",
          "x-forwarded-proto": "https",
        },
      });
      expect(httpsCsrfRes.statusCode).toBe(200);
      const csrfSetCookies = extractSetCookies(httpsCsrfRes.headers);
      expect(csrfSetCookies.some((c) => /;\s*Secure\b/i.test(c))).toBe(true);
      expect(csrfSetCookies.some((c) => /;\s*SameSite=Lax\b/i.test(c))).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("enforces public.idempotency_keys uniqueness per (workspace, actor, operation, key) and strict RLS isolation across workspaces/actors", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
    });

    try {
      const userA = await signUpUser(app, "idem-a");
      const userB = await signUpUser(app, "idem-b");

      // Add userB as member in userA's workspace to test same-workspace different-actor RLS isolation
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, 'member', 'active')`,
        [userA.workspaceId, userB.userId],
      );

      const ctxA = {
        workspace_id: userA.workspaceId,
        user_id: userA.userId,
        role: "owner" as const,
      };
      const ctxBInWsA = {
        workspace_id: userA.workspaceId,
        user_id: userB.userId,
        role: "member" as const,
      };
      const ctxBInWsB = {
        workspace_id: userB.workspaceId,
        user_id: userB.userId,
        role: "owner" as const,
      };

      const payloadHash = crypto
        .createHash("sha256")
        .update('{"amount":"1000"}')
        .digest("hex");

      // Insert idempotency key for userA
      await withScope(
        ctxA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.idempotency_keys (
               workspace_id, actor_user_id, operation, idempotency_key,
               payload_hash, status_code, response_body, expires_at
             )
             VALUES ($1::uuid, $2::uuid, 'tx.create', 'key-001', $3, 201, '{"id":"t1"}'::jsonb, now() + interval '24 hours')`,
            [ctxA.workspace_id, ctxA.user_id, payloadHash],
          );
        },
        { pool: appPool },
      );

      // Duplicate (workspace, actor, operation, key) MUST violate unique constraint (23505)
      await expect(
        withScope(
          ctxA,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.idempotency_keys (
                 workspace_id, actor_user_id, operation, idempotency_key,
                 payload_hash, expires_at
               )
               VALUES ($1::uuid, $2::uuid, 'tx.create', 'key-001', $3, now() + interval '24 hours')`,
              [ctxA.workspace_id, ctxA.user_id, payloadHash],
            );
          },
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ code: "23505" });

      // Different actor in the SAME workspace cannot see userA's idempotency keys
      await withScope(
        ctxBInWsA,
        async (tx) => {
          const visible = await tx.client.query<{ id: string }>(
            "SELECT id FROM public.idempotency_keys",
          );
          expect(visible.rows.length).toBe(0);
        },
        { pool: appPool },
      );

      // Actor spoofing (trying to insert with actor_user_id = userA) MUST fail RLS WITH CHECK (42501)
      await expect(
        withScope(
          ctxBInWsA,
          async (tx) => {
            await tx.client.query(
              `INSERT INTO public.idempotency_keys (
                 workspace_id, actor_user_id, operation, idempotency_key,
                 payload_hash, expires_at
               )
               VALUES ($1::uuid, $2::uuid, 'tx.create', 'key-spoof', $3, now() + interval '24 hours')`,
              [ctxA.workspace_id, ctxA.user_id, payloadHash],
            );
          },
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ code: "42501" });

      // Own actor row with same key succeeds independently
      await withScope(
        ctxBInWsA,
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.idempotency_keys (
               workspace_id, actor_user_id, operation, idempotency_key,
               payload_hash, expires_at
             )
             VALUES ($1::uuid, $2::uuid, 'tx.create', 'key-001', $3, now() + interval '24 hours')`,
            [ctxBInWsA.workspace_id, ctxBInWsA.user_id, payloadHash],
          );
        },
        { pool: appPool },
      );

      // Different workspace sees 0 rows from wsA
      await withScope(
        ctxBInWsB,
        async (tx) => {
          const visible = await tx.client.query<{ id: string }>(
            "SELECT id FROM public.idempotency_keys",
          );
          expect(visible.rows.length).toBe(0);
        },
        { pool: appPool },
      );
    } finally {
      await app.close();
    }
  });

  it("ignores spoofed X-Forwarded-For when trustProxy is false, blocks PAT self-escalation, and enforces atomic CAS under concurrent refresh races", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      // Default trustProxy = false: X-Forwarded-For from untrusted peer MUST be ignored!
      rateLimit: {
        ipMax: 3,
        ipTimeWindowMs: 60_000,
        accountMax: 10,
        accountTimeWindowMs: 60_000,
      },
      authOptions: buildAuthOptions(),
    });

    try {
      // Clear any rate-limit rows for 127.0.0.1 from prior tests
      await authPool.query(
        "DELETE FROM auth.rate_limits WHERE bucket_key = 'ip:127.0.0.1'",
      );

      // Attempt to spoof rotating X-Forwarded-For headers -> MUST still hit 429 on 4th request from 127.0.0.1!
      for (let i = 1; i <= 3; i++) {
        const res = await app.inject({
          method: "GET",
          url: "/api/me",
          headers: { "x-forwarded-for": `198.51.100.${i}` },
        });
        expect(res.statusCode).toBe(401);
      }
      const spoofed4th = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: { "x-forwarded-for": "198.51.100.99" },
      });
      expect(spoofed4th.statusCode).toBe(429);
    } finally {
      await app.close();
    }

    // Separate server with ample rate limits to test concurrent refresh CAS & PAT escalation denial
    const app2 = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
    });

    try {
      // Repeated concurrent races on the exact same single-use refresh token:
      // in every attempt at most 1 succeeds, and the concurrent loser MUST observe
      // the committed rotation under PostgreSQL READ COMMITTED and revoke the entire family + session!
      for (let attempt = 0; attempt < 5; attempt++) {
        const user = await signUpUser(app2, `race-and-esc-${attempt}`);
        const refresh1 = user.jar.findBySuffix("tresorium.refresh_token")!.value;

        const race = await Promise.allSettled([
          rotate(refresh1, { authPool, auditDb: auditPool }),
          rotate(refresh1, { authPool, auditDb: auditPool }),
        ]);
        const fulfilled = race.filter((r) => r.status === "fulfilled");
        const rejected = race.filter((r) => r.status === "rejected");
        expect(fulfilled.length).toBe(1);
        expect(rejected.length).toBe(1);

        // Because the concurrent loser detected reuse, the entire family + session MUST be revoked!
        const afterRace = await app2.inject({
          method: "GET",
          url: "/api/me",
          headers: {
            origin: ORIGIN,
            cookie: user.jar.header(),
          },
        });
        expect(afterRace.statusCode).toBe(401);
      }

      // Sign in fresh and verify a PAT cannot mint another PAT (403)
      const user3 = await signUpUser(app2, "pat-no-self-mint");
      const patRes = await app2.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: user3.jar.header(),
          "x-csrf-token": user3.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          name: "Security Scope PAT",
          scopes: ["read:security", "write:security"],
          expiresInDays: 7,
        },
      });
      expect(patRes.statusCode).toBe(201);
      const { token: secPat } = patRes.json() as { token: string };

      const patTriesToMintPat = await app2.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          authorization: `Bearer ${secPat}`,
          "content-type": "application/json",
        },
        payload: {
          name: "Escalated PAT",
          scopes: ["admin:workspace"],
          expiresInDays: 30,
        },
      });
      expect(patTriesToMintPat.statusCode).toBe(403);
    } finally {
      await app2.close();
    }
  });

  it("Fix Round 1 regressions: personal workspace default ordering, viewer self-service, 1-arg rotate(), multi-tab CSRF stability, post-day-7 refresh renewal, and PG reauth/sign-in/MFA/refresh rate limits", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      trustProxy: ["127.0.0.1", "::1"],
      rateLimit: {
        ipMax: 200,
        ipTimeWindowMs: 60_000,
        accountMax: 25,
        accountTimeWindowMs: 60_000,
      },
      authOptions: buildAuthOptions({
        reauthMaxFailedAttempts: 2,
        reauthWindowSeconds: 60,
      }),
    });

    app.get("/api/test/transactions", async (request, reply) => {
      const ctx = await authorize(request, "read:transactions");
      return reply.code(200).send({ ctx });
    });

    app.post("/api/test/transactions", async (request, reply) => {
      const ctx = await authorize(request, "write:transactions");
      return reply.code(201).send({ ctx });
    });

    try {
      // 1. [Finding 1] User with an EARLIER household (viewer) membership + personal (owner) workspace:
      //    resolveDefaultContext() and default authorize() MUST always select personal workspace!
      const user = await signUpUser(app, "default-ws-viewer");
      const earlierHouseholdRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.workspaces (kind, base_currency, timezone, country, personal_owner_user_id, created_at)
         VALUES ('household', 'PLN', 'Europe/Warsaw', 'PL', NULL, now() - interval '10 days')
         RETURNING id`,
      );
      const householdWsId = earlierHouseholdRes.rows[0]!.id;
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status, created_at)
         VALUES ($1::uuid, $2::uuid, 'viewer', 'active', now() - interval '10 days')`,
        [householdWsId, user.userId],
      );

      const resolvedDefault = await resolveDefaultContext(
        user.userId,
        bootstrapPool,
      );
      expect(resolvedDefault).toEqual({
        workspace_id: user.workspaceId,
        user_id: user.userId,
        role: "owner",
      });

      const defaultWriteRes = await app.inject({
        method: "POST",
        url: "/api/test/transactions",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "content-type": "application/json",
        },
        payload: { amount: "10" },
      });
      expect(defaultWriteRes.statusCode).toBe(201);
      expect((defaultWriteRes.json() as { ctx: { workspace_id: string } }).ctx.workspace_id).toBe(
        user.workspaceId,
      );

      // 2. [Finding 2] Viewer in householdWsId CAN revoke own second device session,
      //    CAN mint read:transactions PAT, CANNOT mint write:transactions PAT (403), and CAN revoke own PAT!
      const viewerDev2Jar = new CookieJar();
      const dev2SignIn = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        payload: { email: user.email, password: user.password },
      });
      expect(dev2SignIn.statusCode).toBe(200);
      viewerDev2Jar.absorb(extractSetCookies(dev2SignIn.headers));

      const viewerSessionsRes = await app.inject({
        method: "GET",
        url: "/api/security/sessions",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-workspace-id": householdWsId,
        },
      });
      expect(viewerSessionsRes.statusCode).toBe(200);
      const viewerSessions = (
        viewerSessionsRes.json() as {
          sessions: Array<{ id: string; current: boolean }>;
        }
      ).sessions;
      const otherDevSession = viewerSessions.find((s) => !s.current)!;

      const viewerRevokeDev2 = await app.inject({
        method: "DELETE",
        url: `/api/security/sessions/${otherDevSession.id}`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "x-workspace-id": householdWsId,
        },
      });
      expect(viewerRevokeDev2.statusCode).toBe(200);

      const dev2Dead = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: {
          origin: ORIGIN,
          cookie: viewerDev2Jar.header(),
        },
      });
      expect(dev2Dead.statusCode).toBe(401);

      const viewerMintWritePat = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "x-workspace-id": householdWsId,
          "content-type": "application/json",
        },
        payload: {
          name: "Disallowed Write PAT",
          scopes: ["write:transactions"],
          expiresInDays: 7,
        },
      });
      expect(viewerMintWritePat.statusCode).toBe(403);

      const viewerMintReadPat = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "x-workspace-id": householdWsId,
          "content-type": "application/json",
        },
        payload: {
          name: "Viewer Read PAT",
          scopes: ["read:transactions"],
          expiresInDays: 7,
        },
      });
      expect(viewerMintReadPat.statusCode).toBe(201);
      const viewerPatBody = viewerMintReadPat.json() as {
        id: string;
        token: string;
      };

      const viewerPatReadOk = await app.inject({
        method: "GET",
        url: "/api/test/transactions",
        headers: { authorization: `Bearer ${viewerPatBody.token}` },
      });
      expect(viewerPatReadOk.statusCode).toBe(200);

      const viewerRevokePat = await app.inject({
        method: "DELETE",
        url: `/api/security/tokens/${viewerPatBody.id}`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "x-workspace-id": householdWsId,
        },
      });
      expect(viewerRevokePat.statusCode).toBe(200);

      // 3. [Finding 6] Multi-tab CSRF stability: second GET /api/security/csrf returns exact same token without clobbering tab 1
      const tab1CsrfRes = await app.inject({
        method: "GET",
        url: "/api/security/csrf",
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(tab1CsrfRes.statusCode).toBe(200);
      const tab1Token = (tab1CsrfRes.json() as { csrfToken: string }).csrfToken;
      user.jar.absorb(extractSetCookies(tab1CsrfRes.headers));

      const tab2CsrfRes = await app.inject({
        method: "GET",
        url: "/api/security/csrf",
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(tab2CsrfRes.statusCode).toBe(200);
      const tab2Token = (tab2CsrfRes.json() as { csrfToken: string }).csrfToken;
      expect(tab2Token).toBe(tab1Token);
      user.jar.absorb(extractSetCookies(tab2CsrfRes.headers));

      const tab1StillWorks = await app.inject({
        method: "POST",
        url: "/api/test/transactions",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": tab1Token,
          "content-type": "application/json",
        },
        payload: { amount: "20" },
      });
      expect(tab1StillWorks.statusCode).toBe(201);

      // 4. [Finding 4] 1-argument rotate(refresh) works after buildServer() without options!
      const oneArgUser = await signUpUser(app, "one-arg-rotate");
      const r1 = oneArgUser.jar.findBySuffix("tresorium.refresh_token")!.value;
      const r2 = await rotate(r1);
      expect(r2).toBeTruthy();
      expect(r2).not.toBe(r1);
      await expect(rotate(r1)).rejects.toMatchObject({ statusCode: 401 });

      // 5. [Fix Round 2 · Finding 7 & Real-Browser Day-8 Renewal + Cross-Session Mismatch + Explicit Sign-Out]
      const renewUser = await signUpUser(app, "renew-day8");

      // Confirm CSRF cookie carries 30-day Max-Age (2592000s) matching refresh token TTL
      const initialCsrfSetCookie = renewUser.jar.rawSetCookies.find((c) =>
        c.includes("tresorium.csrf_token="),
      );
      expect(initialCsrfSetCookie).toContain("Max-Age=2592000");

      // Backdate auth.session AND auth.refresh_families to Day 8 (created 8 days ago, expired 1 day ago)
      await authPool.query(
        'UPDATE auth."session" SET "createdAt" = now() - interval \'8 days\', "expiresAt" = now() - interval \'1 day\' WHERE "userId" = $1::uuid',
        [renewUser.userId],
      );
      await authPool.query(
        "UPDATE auth.refresh_families SET created_at = now() - interval '8 days' WHERE user_id = $1::uuid",
        [renewUser.userId],
      );

      // Step 5a: Call Better Auth GET /api/auth/get-session -> returns null and clears expired session cookie
      const expiredGetSession = await app.inject({
        method: "GET",
        url: "/api/auth/get-session",
        headers: { origin: ORIGIN, cookie: renewUser.jar.header() },
      });
      expect(expiredGetSession.statusCode).toBe(200);
      expect(expiredGetSession.json()).toBeNull();
      renewUser.jar.absorb(extractSetCookies(expiredGetSession.headers));

      // Evict better-auth.session_token (keeping ONLY tresorium.refresh_token + 30d tresorium.csrf_token)
      renewUser.jar.delete("better-auth.session_token");
      renewUser.jar.delete("__Secure-better-auth.session_token");
      expect(
        renewUser.jar.findBySuffix("better-auth.session_token"),
      ).toBeUndefined();

      // Step 5b: Call POST /api/auth/refresh with NO incoming session cookie -> 200 + authoritative server-signed session cookie + rotated refresh + 30d CSRF!
      const renewRes = await app.inject({
        method: "POST",
        url: "/api/auth/refresh",
        headers: {
          origin: ORIGIN,
          cookie: renewUser.jar.header(),
          "x-csrf-token": renewUser.csrfToken,
        },
      });
      expect(renewRes.statusCode).toBe(200);
      const renewCookies = extractSetCookies(renewRes.headers);
      expect(
        renewCookies.some(
          (c) =>
            c.includes("tresorium.refresh_token=") &&
            c.includes("Max-Age=2592000"),
        ),
      ).toBe(true);
      expect(
        renewCookies.some(
          (c) =>
            c.includes("better-auth.session_token=") &&
            /HttpOnly/i.test(c) &&
            /SameSite=Lax/i.test(c) &&
            c.includes("Max-Age=604800"),
        ),
      ).toBe(true);
      expect(
        renewCookies.some(
          (c) =>
            c.includes("tresorium.csrf_token=") &&
            c.includes("Max-Age=2592000"),
        ),
      ).toBe(true);
      renewUser.jar.absorb(renewCookies);

      // Step 5c: Better Auth getSession + authenticate(request) accept the freshly server-signed cookie (200)
      const afterRenewMe = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: { origin: ORIGIN, cookie: renewUser.jar.header() },
      });
      expect(afterRenewMe.statusCode).toBe(200);
      expect(afterRenewMe.json()).toEqual({
        userId: renewUser.userId,
        authenticated: true,
      });

      // And mutating API route accepts the renewed CSRF token bound to the renewed session
      const renewedCsrf = renewUser.jar.get("tresorium.csrf_token")!;
      const afterRenewMutate = await app.inject({
        method: "POST",
        url: "/api/test/transactions",
        headers: {
          origin: ORIGIN,
          cookie: renewUser.jar.header(),
          "x-csrf-token": renewedCsrf,
          "content-type": "application/json",
        },
        payload: { amount: "42" },
      });
      expect(afterRenewMutate.statusCode).toBe(201);

      // [Fix Round 3 · Finding 1] Day-8 refresh MUST preserve original createdAt (NOT now()),
      // so sensitive PAT creation still requires fresh re-authentication (403 REAUTHENTICATION_REQUIRED)!
      const stalePatAfterDay8Renew = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: renewUser.jar.header(),
          "x-csrf-token": renewedCsrf,
          "content-type": "application/json",
        },
        payload: {
          name: "Should Require Reauth",
          scopes: ["read:transactions"],
          expiresInDays: 7,
        },
      });
      expect(stalePatAfterDay8Renew.statusCode).toBe(403);
      expect(stalePatAfterDay8Renew.json()).toMatchObject({
        code: "REAUTHENTICATION_REQUIRED",
      });

      // Step 5d: Cross-session mismatch guard: Session A active cookie + Session B refresh cookie -> 403, Session B untouched!
      const sessionBJar = new CookieJar();
      const sessionBSignIn = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { email: renewUser.email, password: renewUser.password },
      });
      expect(sessionBSignIn.statusCode).toBe(200);
      sessionBJar.absorb(extractSetCookies(sessionBSignIn.headers));
      const sessionBRefresh = sessionBJar.get("tresorium.refresh_token")!;
      const sessionBCsrf = sessionBJar.get("tresorium.csrf_token")!;
      const sessionACookieVal = renewUser.jar.get("better-auth.session_token")!;

      const crossSessionMismatch = await app.inject({
        method: "POST",
        url: "/api/auth/refresh",
        headers: {
          origin: ORIGIN,
          cookie: `better-auth.session_token=${sessionACookieVal}; tresorium.refresh_token=${sessionBRefresh}; tresorium.csrf_token=${sessionBCsrf}`,
          "x-csrf-token": sessionBCsrf,
        },
      });
      expect(crossSessionMismatch.statusCode).toBe(403);

      // Session B's refresh token MUST still be untouched and valid on its own!
      const sessionBValidRefresh = await app.inject({
        method: "POST",
        url: "/api/auth/refresh",
        headers: {
          origin: ORIGIN,
          cookie: sessionBJar.header(),
          "x-csrf-token": sessionBCsrf,
        },
      });
      expect(sessionBValidRefresh.statusCode).toBe(200);
      sessionBJar.absorb(extractSetCookies(sessionBValidRefresh.headers));

      // Step 5e: Explicit POST /api/auth/sign-out revokes refresh family -> subsequent POST /api/auth/refresh returns 401 (never revived!)
      const preSignOutJar = sessionBJar.clone();
      const preSignOutCsrf = preSignOutJar.get("tresorium.csrf_token")!;
      const signOutRes = await app.inject({
        method: "POST",
        url: "/api/auth/sign-out",
        headers: {
          origin: ORIGIN,
          cookie: sessionBJar.header(),
          "content-type": "application/json",
        },
        payload: {},
      });
      expect(signOutRes.statusCode).toBe(200);

      const refreshAfterSignOut = await app.inject({
        method: "POST",
        url: "/api/auth/refresh",
        headers: {
          origin: ORIGIN,
          cookie: preSignOutJar.header(),
          "x-csrf-token": preSignOutCsrf,
        },
      });
      expect(refreshAfterSignOut.statusCode).toBe(401);

      // [Fix Round 3 · Finding 2] Better Auth /api/auth/revoke-other-sessions and /api/auth/change-password
      // (revokeOtherSessions: true) MUST revoke other devices' refresh families so rotate() / /api/auth/refresh return 401!
      const revokeRoutesUser = await signUpUser(app, "ba-revoke-routes");

      // Device B signs in
      const devBJar = new CookieJar();
      const devBSignIn = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: revokeRoutesUser.email,
          password: revokeRoutesUser.password,
        },
      });
      expect(devBSignIn.statusCode).toBe(200);
      devBJar.absorb(extractSetCookies(devBSignIn.headers));
      const devBRefresh = devBJar.get("tresorium.refresh_token")!;
      const devBCsrf = devBJar.get("tresorium.csrf_token")!;

      // Device A calls Better Auth POST /api/auth/revoke-other-sessions
      const revokeOthersRes = await app.inject({
        method: "POST",
        url: "/api/auth/revoke-other-sessions",
        headers: {
          origin: ORIGIN,
          cookie: revokeRoutesUser.jar.header(),
          "content-type": "application/json",
        },
        payload: {},
      });
      expect(revokeOthersRes.statusCode).toBe(200);

      // Device B's refresh MUST be rejected (401) — never revives revoked session!
      const devBRefreshAfterRevoke = await app.inject({
        method: "POST",
        url: "/api/auth/refresh",
        headers: {
          origin: ORIGIN,
          cookie: devBJar.header(),
          "x-csrf-token": devBCsrf,
        },
      });
      expect(devBRefreshAfterRevoke.statusCode).toBe(401);
      await expect(rotate(devBRefresh)).rejects.toMatchObject({
        statusCode: 401,
      });

      // Device A remains active
      const devAStillOk = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: { origin: ORIGIN, cookie: revokeRoutesUser.jar.header() },
      });
      expect(devAStillOk.statusCode).toBe(200);

      // Device C signs in, then Device A calls POST /api/auth/change-password with revokeOtherSessions: true
      const devCJar = new CookieJar();
      const devCSignIn = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: revokeRoutesUser.email,
          password: revokeRoutesUser.password,
        },
      });
      expect(devCSignIn.statusCode).toBe(200);
      devCJar.absorb(extractSetCookies(devCSignIn.headers));
      const devCRefresh = devCJar.get("tresorium.refresh_token")!;
      const devCCsrf = devCJar.get("tresorium.csrf_token")!;

      const newPassword = `Tr3s0rium!New-${crypto.randomBytes(6).toString("hex")}`;
      const changePwRes = await app.inject({
        method: "POST",
        url: "/api/auth/change-password",
        headers: {
          origin: ORIGIN,
          cookie: revokeRoutesUser.jar.header(),
          "content-type": "application/json",
        },
        payload: {
          currentPassword: revokeRoutesUser.password,
          newPassword,
          revokeOtherSessions: true,
        },
      });
      expect(changePwRes.statusCode).toBe(200);

      // Device C's refresh MUST be rejected (401) — never revives session revoked by password change!
      const devCRefreshAfterPwChange = await app.inject({
        method: "POST",
        url: "/api/auth/refresh",
        headers: {
          origin: ORIGIN,
          cookie: devCJar.header(),
          "x-csrf-token": devCCsrf,
        },
      });
      expect(devCRefreshAfterPwChange.statusCode).toBe(401);
      await expect(rotate(devCRefresh)).rejects.toMatchObject({
        statusCode: 401,
      });

      // 6. [Finding 5] Content-Type: text/plain JSON sign-in rejected (415); untrusted Origin on /api/me & /api/security/reauthenticate -> 403;
      //    missing CSRF on /api/security/reauthenticate -> 403; forged CSRF on unknown refresh token -> 403 (zero oracle);
      //    PG-backed reauth throttle -> 429 persisted in auth.rate_limits
      const textPlainSignIn = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: {
          origin: ORIGIN,
          "content-type": "text/plain",
        },
        payload: JSON.stringify({ email: user.email, password: user.password }),
      });
      expect(textPlainSignIn.statusCode).toBe(415);

      const badOriginMe = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: {
          origin: "https://evil.attacker.example",
          cookie: user.jar.header(),
        },
      });
      expect(badOriginMe.statusCode).toBe(403);

      const badOriginReauth = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: "https://evil.attacker.example",
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "content-type": "application/json",
        },
        payload: { password: user.password },
      });
      expect(badOriginReauth.statusCode).toBe(403);

      const missingCsrfReauth = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "content-type": "application/json",
        },
        payload: { password: user.password },
      });
      expect(missingCsrfReauth.statusCode).toBe(403);

      // Unknown refresh token with non-verifiable double-submit CSRF fails closed with 403 (no existence oracle)
      const unknownRefreshOracleProbe = await app.inject({
        method: "POST",
        url: "/api/auth/refresh",
        headers: {
          origin: ORIGIN,
          cookie:
            "tresorium.refresh_token=trs_rt_nonexistent; tresorium.csrf_token=forged.token",
          "x-csrf-token": "forged.token",
        },
      });
      expect(unknownRefreshOracleProbe.statusCode).toBe(403);

      // Reauth PG rate limit: 2 failures persist in auth.rate_limits, 3rd returns 429 + Retry-After
      for (let i = 0; i < 2; i++) {
        const failReauth = await app.inject({
          method: "POST",
          url: "/api/security/reauthenticate",
          headers: {
            origin: ORIGIN,
            cookie: user.jar.header(),
            "x-csrf-token": user.csrfToken,
            "content-type": "application/json",
          },
          payload: { password: "WrongPassword!" },
        });
        expect(failReauth.statusCode).toBe(401);
      }
      const pgReauthBucket = await authPool.query<{ hit_count: number }>(
        "SELECT hit_count FROM auth.rate_limits WHERE bucket_key = $1",
        [`reauth:${user.userId}`],
      );
      expect(pgReauthBucket.rows[0]?.hit_count).toBe(2);

      const throttledReauth = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "content-type": "application/json",
        },
        payload: { password: user.password },
      });
      expect(throttledReauth.statusCode).toBe(429);
      expect(Number(throttledReauth.headers["retry-after"])).toBeGreaterThan(0);
    } finally {
      await app.close();
    }

    // 7. [Finding 5 continued] PG account rate limit on POST /api/auth/refresh & /api/auth/two-factor/verify-totp across rotating IPs
    const appTight = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      trustProxy: ["127.0.0.1", "::1"],
      rateLimit: {
        ipMax: 50,
        ipTimeWindowMs: 60_000,
        accountMax: 2,
        accountTimeWindowMs: 60_000,
      },
      authOptions: buildAuthOptions(),
    });

    try {
      const mfaUser = await signUpUser(appTight, "mfa-rl", {
        "x-forwarded-for": "198.51.100.210",
      });

      // Enable TOTP setup so /two-factor/verify-totp has an active session/user target
      const enableTotp = await appTight.inject({
        method: "POST",
        url: "/api/auth/two-factor/enable",
        headers: {
          origin: ORIGIN,
          cookie: mfaUser.jar.header(),
          "x-forwarded-for": "198.51.100.211",
          "content-type": "application/json",
        },
        payload: { password: mfaUser.password },
      });
      expect(enableTotp.statusCode).toBe(200);

      // 2 invalid TOTP verifications from different IPs hit acct_mfa:<userId>, 3rd returns 429!
      for (let i = 1; i <= 2; i++) {
        const res = await appTight.inject({
          method: "POST",
          url: "/api/auth/two-factor/verify-totp",
          headers: {
            origin: ORIGIN,
            cookie: mfaUser.jar.header(),
            "x-forwarded-for": `198.51.100.${211 + i}`,
            "content-type": "application/json",
          },
          payload: { code: "000000" },
        });
        expect(res.statusCode).not.toBe(429);
      }
      const mfaRateLimited = await appTight.inject({
        method: "POST",
        url: "/api/auth/two-factor/verify-totp",
        headers: {
          origin: ORIGIN,
          cookie: mfaUser.jar.header(),
          "x-forwarded-for": "198.51.100.220",
          "content-type": "application/json",
        },
        payload: { code: "000000" },
      });
      expect(mfaRateLimited.statusCode).toBe(429);

      // Refresh endpoint account rate limit across rotating IPs -> 3rd rotation returns 429!
      const refUser = await signUpUser(appTight, "refresh-rl", {
        "x-forwarded-for": "198.51.100.230",
      });
      for (let i = 1; i <= 2; i++) {
        const res = await appTight.inject({
          method: "POST",
          url: "/api/auth/refresh",
          headers: {
            origin: ORIGIN,
            cookie: refUser.jar.header(),
            "x-csrf-token": refUser.csrfToken,
            "x-forwarded-for": `198.51.100.${230 + i}`,
          },
        });
        expect(res.statusCode).toBe(200);
        refUser.jar.absorb(extractSetCookies(res.headers));
      }
      const refreshRateLimited = await appTight.inject({
        method: "POST",
        url: "/api/auth/refresh",
        headers: {
          origin: ORIGIN,
          cookie: refUser.jar.header(),
          "x-csrf-token": refUser.csrfToken,
          "x-forwarded-for": "198.51.100.240",
        },
      });
      expect(refreshRateLimited.statusCode).toBe(429);
    } finally {
      await appTight.close();
    }
  });
});
