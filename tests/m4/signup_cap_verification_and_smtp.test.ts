import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import {
  claimRegistrationSlotOnVerification,
  claimTrialLifecycleReminder,
  cleanupExpiredUnverifiedUsers,
  listDueTrialLifecycleReminders,
  provisionOwnerWorkspaceIfEntitled,
  resolveDefaultMembershipWithEpoch,
  savePendingSignupMetadata,
  withBootstrapTx,
} from "../../apps/api/src/bootstrap.js";
import {
  DEFAULT_OPERATOR_JWS_AUDIENCE,
  DEFAULT_OPERATOR_JWS_ISSUER,
} from "../../apps/api/src/entitlements.js";
import { createHouseholdWorkspace, invite } from "../../apps/api/src/household.js";
import {
  createJobRuntime,
  runTrialLifecycleReminders,
  runUnverifiedUserCleanup,
  UNVERIFIED_USER_CLEANUP_QUEUE,
} from "../../apps/api/src/jobs.js";
import {
  createSmtpMailer,
  type SentMailMessage,
  type SmtpTransportLike,
} from "../../apps/api/src/mail.js";
import {
  buildServer,
  LOGGER_REDACT_PATHS,
  parseOperatorRuntimeSettingsFromEnv,
  sanitizeUrlForLogging,
} from "../../apps/api/src/server.js";
import { verifyTurnstileToken } from "../../apps/api/src/turnstile.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  PublicAuthCapabilitiesResponseSchema,
  PublicRegistrationStatusResponseSchema,
} from "../../packages/contracts/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ORIGIN = "http://localhost:3467";
const RP_ID = "localhost";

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

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }

  header(): string {
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

function createMockTransport(): {
  sent: SentMailMessage[];
  transport: SmtpTransportLike;
} {
  const sent: SentMailMessage[] = [];
  return {
    sent,
    transport: {
      async sendMail(message) {
        sent.push({
          from: String(message.from ?? ""),
          to: String(message.to ?? ""),
          subject: String(message.subject ?? ""),
          text: String(message.text ?? ""),
          html: String(message.html ?? ""),
        });
        return { messageId: `mock-${sent.length}@tresorium.test` };
      },
    },
  };
}

function extractVerifyUrlFromMail(mail: SentMailMessage): string {
  const match = /https?:\/\/[^\s"'<>]+\/api\/auth\/verify-email\?[^\s"'<>]+/.exec(
    mail.text,
  );
  if (!match?.[0]) {
    throw new Error(`Verification URL not found in mail text: ${mail.text}`);
  }
  return match[0];
}

function extractResetTokenFromMail(mail: SentMailMessage): string {
  const pathMatch = /\/api\/auth\/reset-password\/([A-Za-z0-9_-]+)/.exec(
    mail.text,
  );
  if (pathMatch?.[1]) {
    return pathMatch[1];
  }
  const queryMatch = /[?&]token=([A-Za-z0-9_-]+)/.exec(mail.text);
  if (queryMatch?.[1]) {
    return queryMatch[1];
  }
  throw new Error(`Reset token not found in mail text: ${mail.text}`);
}

describe("M4-01 · Optional SMTP Mailer, Turnstile, Mandatory Email Verification, Cap Gate & Invite Bypass", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let kekKeyring: KekKeyring;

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
    const workerUrl = await db.createRestrictedLoginUrl(["tresorium_worker"]);

    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);
    appPool = db.createPool(appUrl);
    workerPool = db.createPool(workerUrl);
    kekKeyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  });

  function baseAuthOptions(overrides: Partial<AuthOptions> = {}): AuthOptions {
    return {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      scopePool: appPool,
      keyring: kekKeyring,
      baseURL: ORIGIN,
      rpID: RP_ID,
      rpName: "Tresorium M4 Auth Test",
      secureCookies: false,
      trustedOrigins: [ORIGIN],
      ...overrides,
    };
  }

  it("1. Self-host default unchanged: auth-capabilities all false/null, registration-status 404, strict CSP, immediate signup+workspace", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: baseAuthOptions(),
      rateLimit: false,
    });

    try {
      const capRes = await app.inject({
        method: "GET",
        url: "/api/v1/public/auth-capabilities",
      });
      expect(capRes.statusCode).toBe(200);
      const capabilities = PublicAuthCapabilitiesResponseSchema.parse(
        capRes.json(),
      );
      expect(capabilities).toEqual({
        passwordResetEnabled: false,
        emailVerificationRequired: false,
        turnstileSiteKey: null,
        termsUrl: null,
        termsVersion: null,
        privacyUrl: null,
        updatesOptInEnabled: false,
      });

      // CSP strictly unchanged in self-host (no Cloudflare Turnstile relaxation)
      const csp = String(capRes.headers["content-security-policy"] ?? "");
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("challenges.cloudflare.com");

      // Public registration-status strictly 404 unless opted in
      const regRes = await app.inject({
        method: "GET",
        url: "/api/v1/public/registration-status",
      });
      expect(regRes.statusCode).toBe(404);

      // Immediate signup + login + personal workspace provisioning
      const email = `selfhost-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const password = `SelfHostPass!${crypto.randomBytes(4).toString("hex")}`;
      const signUpRes = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { email, password, name: "Self Host Owner" },
      });
      expect(signUpRes.statusCode).toBe(200);
      const jar = new CookieJar();
      jar.absorb(extractSetCookies(signUpRes.headers));
      expect(jar.header()).toContain("better-auth.session_token=");

      const body = signUpRes.json() as { user: { id: string } };
      const wsRes = await adminPool.query<{ id: string }>(
        "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
        [body.user.id],
      );
      expect(wsRes.rows).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("verifyTurnstileToken validates success + pinned hostname and fails closed", async () => {
    const okResult = await verifyTurnstileToken(
      "valid-turnstile-token",
      "203.0.113.10",
      "test-secret",
      "app.tresorium.org",
      {
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              success: true,
              hostname: "app.tresorium.org",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    );
    expect(okResult.ok).toBe(true);

    const wrongHost = await verifyTurnstileToken(
      "valid-turnstile-token",
      "203.0.113.10",
      "test-secret",
      "app.tresorium.org",
      {
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              success: true,
              hostname: "evil.example.com",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    );
    expect(wrongHost.ok).toBe(false);

    const emptyToken = await verifyTurnstileToken(
      "   ",
      null,
      "test-secret",
      "app.tresorium.org",
    );
    expect(emptyToken.ok).toBe(false);
  });

  it("security hardening: URL/body log redaction, partial Turnstile fail-fast, positive-int env validation, and self-host cleanup schedule gating", async () => {
    // 1. Password reset URL path token and req.body.newPassword redaction
    expect(
      sanitizeUrlForLogging(
        "/api/auth/reset-password/secret-token-123?callbackURL=%2F",
      ),
    ).toBe("/api/auth/reset-password/[redacted]?callbackURL=%2F");
    expect(
      sanitizeUrlForLogging(
        "/api/auth/reset-password/secret-token-123?token=also-secret&callbackURL=%2F",
      ),
    ).toBe(
      "/api/auth/reset-password/[redacted]?token=%5Bredacted%5D&callbackURL=%2F",
    );
    expect(LOGGER_REDACT_PATHS).toContain("req.body.newPassword");
    expect(LOGGER_REDACT_PATHS).toContain("req.body.turnstileToken");
    expect(LOGGER_REDACT_PATHS).toContain("req.body.inviteToken");
    expect(LOGGER_REDACT_PATHS).toContain('req.headers["x-turnstile-token"]');

    // 2. Partial Turnstile config throws fast at startup (siteKey without secretKey and vice versa)
    await expect(
      buildServer({
        logger: false,
        staticDir: false,
        pool: appPool,
        verifyMigrations: false,
        authOptions: baseAuthOptions({
          turnstileSiteKey: "0x4AAAAAAA_only_site",
          turnstileSecretKey: null,
        }),
        rateLimit: false,
      }),
    ).rejects.toThrow(/Partial Turnstile configuration/i);

    await expect(
      buildServer({
        logger: false,
        staticDir: false,
        pool: appPool,
        verifyMigrations: false,
        authOptions: baseAuthOptions({
          turnstileSiteKey: null,
          turnstileSecretKey: "0x4AAAAAAA_only_secret",
        }),
        rateLimit: false,
      }),
    ).rejects.toThrow(/Partial Turnstile configuration/i);

    // 3. Positive-integer operator runtime settings env validation rejects 0 for >= 1 DB columns
    expect(() =>
      parseOperatorRuntimeSettingsFromEnv({
        TRESORIUM_DEFAULT_TRIAL_DAYS: "0",
      }),
    ).toThrow(/TRESORIUM_DEFAULT_TRIAL_DAYS/);
    expect(() =>
      parseOperatorRuntimeSettingsFromEnv({
        TRESORIUM_DEFAULT_MAX_OWNED_WORKSPACES: "0",
      }),
    ).toThrow(/TRESORIUM_DEFAULT_MAX_OWNED_WORKSPACES/);
    expect(() =>
      parseOperatorRuntimeSettingsFromEnv({
        TRESORIUM_DEFAULT_MAX_MEMBERS: "0",
      }),
    ).toThrow(/TRESORIUM_DEFAULT_MAX_MEMBERS/);
    expect(
      parseOperatorRuntimeSettingsFromEnv({
        TRESORIUM_MAX_ACCOUNTS: "0",
        TRESORIUM_DEFAULT_GRACE_DAYS: "0",
        TRESORIUM_DEFAULT_TRIAL_DAYS: "90",
        TRESORIUM_DEFAULT_MAX_OWNED_WORKSPACES: "3",
        TRESORIUM_DEFAULT_MAX_MEMBERS: "5",
        TRESORIUM_DEFAULT_MAX_STORAGE_BYTES: "0",
      }),
    ).toEqual({
      maxAccounts: 0,
      defaultTrialDays: 90,
      defaultGraceDays: 0,
      defaultMaxOwnedWorkspaces: 3,
      defaultMaxMembers: 5n,
      defaultMaxStorageBytes: 0n,
    });

    // 4. Self-host job runtime (enableUnverifiedUserCleanup omitted/false) does NOT schedule unverified_user_cleanup
    const selfHostJobs = createJobRuntime({
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      supervise: false,
      autoStart: false,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    await selfHostJobs.start();
    try {
      const schedRes = await adminPool.query<{ name: string }>(
        "SELECT name FROM pgboss.schedule WHERE name = $1::text",
        [UNVERIFIED_USER_CLEANUP_QUEUE],
      );
      expect(schedRes.rows).toHaveLength(0);
    } finally {
      await selfHostJobs.stop({ graceful: false });
    }
  });

  it("2–7. Cloud mode: Turnstile, Terms, mandatory email verification, advisory-locked 5-way race, invite bypass at cap & closed, 24h cleanup, password reset & idempotent reminders", async () => {
    // Configure Cloud runtime settings: open, max_accounts = 2, 90d trial, 60d grace
    await adminPool.query("DELETE FROM public.account_entitlements");
    await adminPool.query("DELETE FROM public.pending_signup_metadata");
    await adminPool.query(
      `UPDATE public.operator_runtime_settings
       SET registration_mode = 'open',
           max_accounts = 2,
           default_trial_days = 90,
           default_grace_days = 60,
           default_max_owned_workspaces = 3,
           default_max_members = 5,
           default_max_storage_bytes = 524288000,
           updated_at = now()
       WHERE id = 1`,
    );

    const mockMail = createMockTransport();
    const mailer = createSmtpMailer({
      from: "Tresorium Cloud <no-reply@tresorium.test>",
      transport: mockMail.transport,
    });

    const turnstileCalls: Array<{ token: string; secret: string }> = [];
    const mockTurnstileFetch: typeof fetch = async (_input, init) => {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const token = form.get("response") ?? "";
      const secret = form.get("secret") ?? "";
      turnstileCalls.push({ token, secret });
      if (token === "valid-cf-token") {
        return new Response(
          JSON.stringify({ success: true, hostname: "localhost" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (token === "wrong-host-token") {
        return new Response(
          JSON.stringify({ success: true, hostname: "phishing.example" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          success: false,
          "error-codes": ["invalid-input-response"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      bootstrapDb: bootstrapPool,
      verifyMigrations: false,
      entitlementsMode: "local_grants",
      publicRegistrationStatus: true,
      authOptions: baseAuthOptions({
        mailer,
        requireEmailVerification: true,
        turnstileSiteKey: "0x4AAAAAAA_test_site_key",
        turnstileSecretKey: "0x4AAAAAAA_test_secret_key",
        turnstileFetch: mockTurnstileFetch,
        termsUrl: "https://tresorium.org/terms/",
        termsVersion: "2026-12-28",
        privacyUrl: "https://tresorium.org/privacy/",
        updatesOptInEnabled: true,
      }),
      rateLimit: false,
    });

    try {
      // Capabilities + CSP opt-in + registration-status
      const capRes = await app.inject({
        method: "GET",
        url: "/api/v1/public/auth-capabilities",
      });
      expect(capRes.statusCode).toBe(200);
      expect(
        PublicAuthCapabilitiesResponseSchema.parse(capRes.json()),
      ).toEqual({
        passwordResetEnabled: true,
        emailVerificationRequired: true,
        turnstileSiteKey: "0x4AAAAAAA_test_site_key",
        termsUrl: "https://tresorium.org/terms/",
        termsVersion: "2026-12-28",
        privacyUrl: "https://tresorium.org/privacy/",
        updatesOptInEnabled: true,
      });

      const cloudCsp = String(capRes.headers["content-security-policy"] ?? "");
      expect(cloudCsp).toContain("script-src 'self' https://challenges.cloudflare.com");
      expect(cloudCsp).toContain("frame-src 'self' https://challenges.cloudflare.com");

      const statusRes0 = await app.inject({
        method: "GET",
        url: "/api/v1/public/registration-status",
      });
      expect(statusRes0.statusCode).toBe(200);
      expect(statusRes0.headers["cache-control"]).toBe("public, max-age=30");
      expect(
        PublicRegistrationStatusResponseSchema.parse(statusRes0.json()),
      ).toEqual({
        open: true,
        maxAccounts: 2,
        usedAccounts: 0,
        remainingAccounts: 2,
      });

      // Missing Turnstile token -> 400
      const noTurnstile = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: "noturnstile@tresorium.test",
          password: "StrongPassword!123",
          name: "No Turnstile",
          termsAccepted: true,
        },
      });
      expect(noTurnstile.statusCode).toBe(400);
      expect(noTurnstile.json()).toMatchObject({ code: "TURNSTILE_REQUIRED" });

      // Invalid Turnstile token / wrong hostname -> 403
      const badTurnstile = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          "x-turnstile-token": "wrong-host-token",
        },
        payload: {
          email: "badturnstile@tresorium.test",
          password: "StrongPassword!123",
          name: "Bad Turnstile",
          termsAccepted: true,
        },
      });
      expect(badTurnstile.statusCode).toBe(403);
      expect(badTurnstile.json()).toMatchObject({ code: "TURNSTILE_FAILED" });

      // Missing termsAccepted -> 400
      const noTerms = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: "noterms@tresorium.test",
          password: "StrongPassword!123",
          name: "No Terms",
          turnstileToken: "valid-cf-token",
          termsAccepted: false,
        },
      });
      expect(noTerms.statusCode).toBe(400);
      expect(noTerms.json()).toMatchObject({
        code: "TERMS_ACCEPTANCE_REQUIRED",
      });

      // Mismatched client-supplied termsVersion -> 400 (cannot forge arbitrary consent version)
      const forgedTerms = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: "forgedterms@tresorium.test",
          password: "StrongPassword!123",
          name: "Forged Terms",
          turnstileToken: "valid-cf-token",
          termsAccepted: true,
          termsVersion: "fake-version-999",
        },
      });
      expect(forgedTerms.statusCode).toBe(400);
      expect(forgedTerms.json()).toMatchObject({
        code: "TERMS_VERSION_MISMATCH",
      });

      // Valid signup #1 with updatesOptIn: true, locale: "pl"
      const owner1Email = `cloud-owner-1-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const owner1Pass = "OwnerOnePass!123";
      const signUp1 = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: owner1Email,
          password: owner1Pass,
          name: "Owner One",
          turnstileToken: "valid-cf-token",
          termsAccepted: true,
          updatesOptIn: true,
          locale: "pl",
        },
      });
      expect(signUp1.statusCode).toBe(200);
      const signUp1Body = signUp1.json() as {
        token: string | null;
        user: { id: string; emailVerified: boolean };
      };
      expect(signUp1Body.token).toBeNull();
      expect(signUp1Body.user.emailVerified).toBe(false);
      expect(extractSetCookies(signUp1.headers)).toEqual([]);

      // Verification email sent in Polish
      const owner1Mail = mockMail.sent.find((m) => m.to === owner1Email);
      expect(owner1Mail).toBeDefined();
      expect(owner1Mail!.subject).toMatch(/Potwierdź/i);
      expect(owner1Mail!.html).toContain("/api/auth/verify-email?");
      expect(owner1Mail!.text).toContain("/api/auth/verify-email?");

      // No workspace created yet, usedAccounts stays 0
      const wsBeforeVerify = await adminPool.query(
        "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
        [signUp1Body.user.id],
      );
      expect(wsBeforeVerify.rows).toHaveLength(0);

      const statusBeforeVerify = await app.inject({
        method: "GET",
        url: "/api/v1/public/registration-status",
      });
      expect(statusBeforeVerify.json()).toMatchObject({
        usedAccounts: 0,
        remainingAccounts: 2,
      });

      // Login before verification rejected with 403
      const loginBeforeVerify = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { email: owner1Email, password: owner1Pass },
      });
      expect(loginBeforeVerify.statusCode).toBe(403);

      // Verify owner #1 -> claims slot 1/2, provisions workspace + entitlement
      const verifyUrl1 = new URL(extractVerifyUrlFromMail(owner1Mail!));
      const verify1Res = await app.inject({
        method: "GET",
        url: `${verifyUrl1.pathname}${verifyUrl1.search}`,
        headers: { origin: ORIGIN },
      });
      expect([200, 302]).toContain(verify1Res.statusCode);
      const owner1Jar = new CookieJar();
      owner1Jar.absorb(extractSetCookies(verify1Res.headers));
      expect(owner1Jar.header()).toContain("better-auth.session_token=");

      // Audit event for successful 302 verify-email records result='success' and non-null actor_user_id
      const verify1Audit = await adminPool.query<{
        actor_user_id: string | null;
        action: string;
        result: string;
      }>(
        `SELECT actor_user_id::text AS actor_user_id, action, result
         FROM public.audit_events
         WHERE action = 'auth.email.verify'
           AND actor_user_id = $1::uuid
         ORDER BY seq DESC
         LIMIT 1`,
        [signUp1Body.user.id],
      );
      expect(verify1Audit.rows).toEqual([
        {
          actor_user_id: signUp1Body.user.id,
          action: "auth.email.verify",
          result: "success",
        },
      ]);

      const ent1Res = await adminPool.query<{
        plan_code: string;
        status: string;
        expires_at: Date;
        grace_until: Date;
        signup_locale: string;
        terms_version: string;
        terms_accepted_at: Date | null;
        updates_opt_in: boolean;
        updates_opt_in_at: Date | null;
      }>(
        "SELECT * FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
        [signUp1Body.user.id],
      );
      expect(ent1Res.rows).toHaveLength(1);
      expect(ent1Res.rows[0]).toMatchObject({
        plan_code: "trial",
        status: "active",
        signup_locale: "pl",
        terms_version: "2026-12-28",
        updates_opt_in: true,
      });
      expect(ent1Res.rows[0]!.terms_accepted_at).not.toBeNull();
      expect(ent1Res.rows[0]!.updates_opt_in_at).not.toBeNull();
      const trialSpanDays =
        (ent1Res.rows[0]!.expires_at.getTime() - Date.now()) / 86_400_000;
      const graceSpanDays =
        (ent1Res.rows[0]!.grace_until.getTime() -
          ent1Res.rows[0]!.expires_at.getTime()) /
        86_400_000;
      expect(trialSpanDays).toBeGreaterThan(89);
      expect(trialSpanDays).toBeLessThan(91);
      expect(graceSpanDays).toBeGreaterThan(59.5);
      expect(graceSpanDays).toBeLessThan(60.5);

      const ws1Res = await adminPool.query<{ id: string }>(
        "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
        [signUp1Body.user.id],
      );
      expect(ws1Res.rows).toHaveLength(1);

      // 5 concurrent verifications at 1/2 slots (Review Focus #2)
      const racers: Array<{ email: string; userId: string; verifyPath: string }> =
        [];
      for (let i = 0; i < 5; i += 1) {
        const racerEmail = `racer-${i}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
        const res = await app.inject({
          method: "POST",
          url: "/api/auth/sign-up/email",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          payload: {
            email: racerEmail,
            password: `RacerPass!${i}234`,
            name: `Racer ${i}`,
            turnstileToken: "valid-cf-token",
            termsAccepted: true,
            updatesOptIn: true,
            locale: "pl",
          },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json() as { user: { id: string } };
        const mail = mockMail.sent.find((m) => m.to === racerEmail);
        expect(mail).toBeDefined();
        const url = new URL(extractVerifyUrlFromMail(mail!));
        racers.push({
          email: racerEmail,
          userId: body.user.id,
          verifyPath: `${url.pathname}${url.search}`,
        });
      }

      // Still 1/2 slots used before verification
      const preRaceStatus = await app.inject({
        method: "GET",
        url: "/api/v1/public/registration-status",
      });
      expect(preRaceStatus.json()).toMatchObject({
        usedAccounts: 1,
        remainingAccounts: 1,
        open: true,
      });

      const raceResponses = await Promise.all(
        racers.map((racer) =>
          app.inject({
            method: "GET",
            url: racer.verifyPath,
            headers: { origin: ORIGIN },
          }),
        ),
      );

      const isVerifiedStatus = (code: number): boolean =>
        code === 200 || code === 302;
      const winners = racers.filter((_, idx) =>
        isVerifiedStatus(raceResponses[idx]!.statusCode),
      );
      const losers = racers.filter(
        (_, idx) => !isVerifiedStatus(raceResponses[idx]!.statusCode),
      );
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(4);

      for (let i = 0; i < racers.length; i += 1) {
        if (!isVerifiedStatus(raceResponses[i]!.statusCode)) {
          expect(raceResponses[i]!.statusCode).toBe(403);
          expect(raceResponses[i]!.json()).toMatchObject({
            code: "REGISTRATION_CAP_REACHED",
          });
        }
      }

      // Winner has personal workspace + 90d trial + 60d grace + updates_opt_in + signup_locale
      const winnerId = winners[0]!.userId;
      const winnerEnt = await adminPool.query<{
        plan_code: string;
        updates_opt_in: boolean;
        signup_locale: string;
        expires_at: Date;
        grace_until: Date;
      }>(
        "SELECT plan_code, updates_opt_in, signup_locale, expires_at, grace_until FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
        [winnerId],
      );
      expect(winnerEnt.rows).toHaveLength(1);
      expect(winnerEnt.rows[0]).toMatchObject({
        plan_code: "trial",
        updates_opt_in: true,
        signup_locale: "pl",
      });
      const winnerWs = await adminPool.query(
        "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
        [winnerId],
      );
      expect(winnerWs.rows).toHaveLength(1);

      // Losers stay unverified with zero workspaces and zero entitlements
      for (const loser of losers) {
        const uRes = await adminPool.query<{ emailVerified: boolean }>(
          'SELECT "emailVerified" FROM auth."user" WHERE id = $1::uuid',
          [loser.userId],
        );
        expect(uRes.rows[0]?.emailVerified).toBe(false);
        const lWs = await adminPool.query(
          "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
          [loser.userId],
        );
        expect(lWs.rows).toHaveLength(0);
      }

      const postRaceStatus = await app.inject({
        method: "GET",
        url: "/api/v1/public/registration-status",
      });
      expect(postRaceStatus.json()).toEqual({
        open: false,
        maxAccounts: 2,
        usedAccounts: 2,
        remainingAccounts: 0,
      });

      // Non-invited signup while cap full fails fast with 403 REGISTRATION_CAP_REACHED
      const mailCountBeforeBlocked = mockMail.sent.length;
      const blockedSignup = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: "latecomer@tresorium.test",
          password: "LatePassword!123",
          name: "Late Comer",
          turnstileToken: "valid-cf-token",
          termsAccepted: true,
        },
      });
      expect(blockedSignup.statusCode).toBe(403);
      expect(blockedSignup.json()).toMatchObject({
        code: "REGISTRATION_CAP_REACHED",
      });
      expect(mockMail.sent.length).toBe(mailCountBeforeBlocked);

      // Invited member bypass at 2/2 cap full (Review Focus #3)
      const household = await createHouseholdWorkspace(
        signUp1Body.user.id,
        { name: "Family Home" },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );

      const spouse1Email = `spouse-cap-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const invite1Token = await invite(
        household.ctx,
        spouse1Email,
        "member",
        { pool: appPool, auditDb: auditPool },
      );

      const spouse1SignUp = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: spouse1Email,
          password: "SpouseOnePass!123",
          name: "Spouse One",
          turnstileToken: "valid-cf-token",
          termsAccepted: true,
          inviteToken: invite1Token,
          locale: "pl",
        },
      });
      expect(spouse1SignUp.statusCode).toBe(200);
      const spouse1Id = (spouse1SignUp.json() as { user: { id: string } }).user
        .id;
      const spouse1Mail = mockMail.sent.find((m) => m.to === spouse1Email);
      expect(spouse1Mail).toBeDefined();

      // Double-click / concurrent verify-email by invited member at 2/2 cap full:
      // must produce ZERO personal workspace and leave user strictly in the invited household
      const spouse1VerifyUrl = new URL(extractVerifyUrlFromMail(spouse1Mail!));
      const [spouse1VerifyResA, spouse1VerifyResB] = await Promise.all([
        app.inject({
          method: "GET",
          url: `${spouse1VerifyUrl.pathname}${spouse1VerifyUrl.search}`,
          headers: { origin: ORIGIN },
        }),
        app.inject({
          method: "GET",
          url: `${spouse1VerifyUrl.pathname}${spouse1VerifyUrl.search}`,
          headers: { origin: ORIGIN },
        }),
      ]);
      expect([200, 302]).toContain(spouse1VerifyResA.statusCode);
      expect([200, 302]).toContain(spouse1VerifyResB.statusCode);

      // Calling verification completion again with no pending metadata (e.g. change-email-verification)
      // MUST NOT create a personal workspace for an invited-only member
      const reProvisioned = await provisionOwnerWorkspaceIfEntitled(
        spouse1Id,
        bootstrapPool,
      );
      expect(reProvisioned).toBe(false);

      // Joined inviting household directly, ZERO personal workspace, ZERO account_entitlements, usedAccounts stays 2
      const spouse1Memberships = await adminPool.query<{
        workspace_id: string;
        role: string;
        status: string;
      }>(
        "SELECT workspace_id, role, status FROM public.memberships WHERE user_id = $1::uuid",
        [spouse1Id],
      );
      expect(spouse1Memberships.rows).toEqual([
        {
          workspace_id: household.workspace.id,
          role: "member",
          status: "active",
        },
      ]);
      const spouse1PersonalWs = await adminPool.query(
        "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
        [spouse1Id],
      );
      expect(spouse1PersonalWs.rows).toHaveLength(0);
      const spouse1Ent = await adminPool.query(
        "SELECT owner_user_id FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
        [spouse1Id],
      );
      expect(spouse1Ent.rows).toHaveLength(0);

      const statusAfterSpouse1 = await app.inject({
        method: "GET",
        url: "/api/v1/public/registration-status",
      });
      expect(statusAfterSpouse1.json()).toMatchObject({ usedAccounts: 2 });

      // Invited member bypass when registration_mode = 'closed' (Review Focus #3)
      await adminPool.query(
        "UPDATE public.operator_runtime_settings SET registration_mode = 'closed', max_accounts = 100 WHERE id = 1",
      );

      const closedNonInvite = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: "closed-noninvite@tresorium.test",
          password: "ClosedPass!123",
          name: "Closed User",
          turnstileToken: "valid-cf-token",
          termsAccepted: true,
        },
      });
      expect(closedNonInvite.statusCode).toBe(403);
      expect(closedNonInvite.json()).toMatchObject({
        code: "REGISTRATION_CLOSED",
      });

      const spouse2Email = `spouse-closed-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const invite2Token = await invite(
        household.ctx,
        spouse2Email,
        "viewer",
        { pool: appPool, auditDb: auditPool },
      );

      const spouse2SignUp = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: spouse2Email,
          password: "SpouseTwoPass!123",
          name: "Spouse Two",
          turnstileToken: "valid-cf-token",
          termsAccepted: true,
          inviteToken: invite2Token,
        },
      });
      expect(spouse2SignUp.statusCode).toBe(200);
      const spouse2Id = (spouse2SignUp.json() as { user: { id: string } }).user
        .id;
      const spouse2Mail = mockMail.sent.find((m) => m.to === spouse2Email);
      expect(spouse2Mail).toBeDefined();

      const spouse2VerifyUrl = new URL(extractVerifyUrlFromMail(spouse2Mail!));
      const spouse2VerifyRes = await app.inject({
        method: "GET",
        url: `${spouse2VerifyUrl.pathname}${spouse2VerifyUrl.search}`,
        headers: { origin: ORIGIN },
      });
      expect([200, 302]).toContain(spouse2VerifyRes.statusCode);

      const spouse2PersonalWs = await adminPool.query(
        "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
        [spouse2Id],
      );
      expect(spouse2PersonalWs.rows).toHaveLength(0);
      const spouse2Memberships = await adminPool.query<{
        workspace_id: string;
        role: string;
      }>(
        "SELECT workspace_id, role FROM public.memberships WHERE user_id = $1::uuid",
        [spouse2Id],
      );
      expect(spouse2Memberships.rows).toEqual([
        { workspace_id: household.workspace.id, role: "viewer" },
      ]);

      // Revoked invite before verification fails in beforeEmailVerification BEFORE emailVerified flips to true
      const revokedSpouseEmail = `spouse-revoked-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const revokedInviteToken = await invite(
        household.ctx,
        revokedSpouseEmail,
        "viewer",
        { pool: appPool, auditDb: auditPool },
      );
      const revokedSpouseSignUp = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: revokedSpouseEmail,
          password: "SpouseRevoked!123",
          name: "Spouse Revoked",
          turnstileToken: "valid-cf-token",
          termsAccepted: true,
          inviteToken: revokedInviteToken,
        },
      });
      expect(revokedSpouseSignUp.statusCode).toBe(200);
      const revokedSpouseId = (
        revokedSpouseSignUp.json() as { user: { id: string } }
      ).user.id;
      const revokedSpouseMail = mockMail.sent.find(
        (m) => m.to === revokedSpouseEmail,
      );
      expect(revokedSpouseMail).toBeDefined();

      // Revoke the invite BEFORE email verification is clicked
      await adminPool.query(
        `UPDATE public.workspace_invites
         SET revoked_at = now(), revoke_reason = 'manual'
         WHERE workspace_id = $1::uuid AND email = $2::text`,
        [household.workspace.id, revokedSpouseEmail],
      );

      const revokedVerifyUrl = new URL(
        extractVerifyUrlFromMail(revokedSpouseMail!),
      );
      const revokedVerifyRes = await app.inject({
        method: "GET",
        url: `${revokedVerifyUrl.pathname}${revokedVerifyUrl.search}`,
        headers: { origin: ORIGIN },
      });
      expect(revokedVerifyRes.statusCode).toBe(403);
      expect(revokedVerifyRes.json()).toMatchObject({ code: "INVITE_REVOKED" });
      const revokedUserRow = await adminPool.query<{ emailVerified: boolean }>(
        'SELECT "emailVerified" FROM auth."user" WHERE id = $1::uuid',
        [revokedSpouseId],
      );
      expect(revokedUserRow.rows[0]?.emailVerified).toBe(false);

      // 24h unverified cleanup: backdate one clean losing user AND one user with a refresh_families FK row;
      // cleanup must delete the clean stale user and safely skip the FK-referenced user (no 23503 abort!)
      const staleLoserId = losers[0]!.userId;
      const fkGuardedLoserId = losers[2]!.userId;
      const freshLoserId = losers[1]!.userId;
      await adminPool.query(
        `UPDATE auth."user" SET "createdAt" = now() - interval '25 hours' WHERE id = ANY($1::uuid[])`,
        [[staleLoserId, fkGuardedLoserId]],
      );
      await adminPool.query(
        `UPDATE public.pending_signup_metadata SET created_at = now() - interval '25 hours' WHERE user_id = ANY($1::uuid[])`,
        [[staleLoserId, fkGuardedLoserId]],
      );
      await adminPool.query(
        `INSERT INTO auth.refresh_families (id, user_id, session_id)
         VALUES ($1::uuid, $2::uuid, 'stale-session-fk-guard')`,
        [crypto.randomUUID(), fkGuardedLoserId],
      );
      // Also backdate verified owner #1 by 30h to prove verified users are NEVER deleted
      await adminPool.query(
        `UPDATE auth."user" SET "createdAt" = now() - interval '30 hours' WHERE id = $1::uuid`,
        [signUp1Body.user.id],
      );

      const cleanupRes = await runUnverifiedUserCleanup({
        bootstrapDb: bootstrapPool,
      });
      expect(cleanupRes.deletedUsers).toBe(1);

      const staleCheck = await adminPool.query(
        'SELECT id FROM auth."user" WHERE id = $1::uuid',
        [staleLoserId],
      );
      expect(staleCheck.rows).toHaveLength(0);
      const staleMetaCheck = await adminPool.query(
        "SELECT user_id FROM public.pending_signup_metadata WHERE user_id = $1::uuid",
        [staleLoserId],
      );
      expect(staleMetaCheck.rows).toHaveLength(0);

      const fkGuardedCheck = await adminPool.query(
        'SELECT id FROM auth."user" WHERE id = $1::uuid',
        [fkGuardedLoserId],
      );
      expect(fkGuardedCheck.rows).toHaveLength(1);

      const freshCheck = await adminPool.query(
        'SELECT id FROM auth."user" WHERE id = $1::uuid',
        [freshLoserId],
      );
      expect(freshCheck.rows).toHaveLength(1);
      const verifiedCheck = await adminPool.query(
        'SELECT id FROM auth."user" WHERE id = $1::uuid',
        [signUp1Body.user.id],
      );
      expect(verifiedCheck.rows).toHaveLength(1);

      // Password reset: request reset -> SMTP email -> reset password -> revokes live sessions
      const meBeforeReset = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: { origin: ORIGIN, cookie: owner1Jar.header() },
      });
      expect(meBeforeReset.statusCode).toBe(200);

      const sentBeforeReset = mockMail.sent.length;
      const reqResetRes = await app.inject({
        method: "POST",
        url: "/api/auth/request-password-reset",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: owner1Email,
          redirectTo: `${ORIGIN}/reset-password`,
        },
      });
      expect(reqResetRes.statusCode).toBe(200);
      expect(mockMail.sent.length).toBe(sentBeforeReset + 1);
      const resetMail = mockMail.sent[mockMail.sent.length - 1]!;
      expect(resetMail.to).toBe(owner1Email);
      const resetToken = extractResetTokenFromMail(resetMail);

      const newPassword = "BrandNewOwnerPass!999";
      const doResetRes = await app.inject({
        method: "POST",
        url: "/api/auth/reset-password",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { token: resetToken, newPassword },
      });
      expect(doResetRes.statusCode).toBe(200);

      // Live session was revoked
      const meAfterReset = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: { origin: ORIGIN, cookie: owner1Jar.header() },
      });
      expect(meAfterReset.statusCode).toBe(401);

      // Old password rejected, new password succeeds
      const oldPwLogin = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { email: owner1Email, password: owner1Pass },
      });
      expect(oldPwLogin.statusCode).toBe(401);

      const newPwLogin = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { email: owner1Email, password: newPassword },
      });
      expect(newPwLogin.statusCode).toBe(200);

      // Trial lifecycle reminders: 14d pre-expiry, 30d pre-purge, 7d pre-purge — idempotent across repeated runs
      // Prepare 3 verified owners (owner1, winner, plus a 3rd verified account)
      const reminder3Id = crypto.randomUUID();
      const reminder3Email = `reminder3-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      await adminPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1::uuid, 'Reminder Three', $2::text, true, now() - interval '150 days', now())`,
        [reminder3Id, reminder3Email],
      );
      await adminPool.query(
        `INSERT INTO public.account_entitlements (
           owner_user_id, plan_code, status, revision, expires_at, grace_until, signup_locale
         )
         VALUES (
           $1::uuid, 'trial', 'expired', 1,
           now() - interval '55 days', now() + interval '5 days', 'pl'
         )`,
        [reminder3Id],
      );
      // Owner 1: 10 days before expiry -> 14d notice
      await adminPool.query(
        `UPDATE public.account_entitlements
         SET status = 'active',
             expires_at = now() + interval '10 days',
             grace_until = now() + interval '70 days',
             signup_locale = 'pl',
             expiry_notice_14d_sent_at = NULL,
             purge_notice_30d_sent_at = NULL,
             purge_notice_7d_sent_at = NULL
         WHERE owner_user_id = $1::uuid`,
        [signUp1Body.user.id],
      );
      // Winner: 35 days after expiry (25 days before purge) -> 30d pre-purge notice in EN
      await adminPool.query(
        `UPDATE public.account_consents
         SET signup_locale = 'en'
         WHERE user_id = $1::uuid`,
        [winnerId],
      );
      await adminPool.query(
        `UPDATE public.account_entitlements
         SET status = 'expired',
             expires_at = now() - interval '35 days',
             grace_until = now() + interval '25 days',
             signup_locale = 'en',
             expiry_notice_14d_sent_at = now() - interval '49 days',
             purge_notice_30d_sent_at = NULL,
             purge_notice_7d_sent_at = NULL
         WHERE owner_user_id = $1::uuid`,
        [winnerId],
      );

      // Overlapping concurrent runTrialLifecycleReminders calls send each reminder strictly ONCE
      const delayedMailer = createSmtpMailer({
        from: "Tresorium Cloud <no-reply@tresorium.test>",
        transport: {
          async sendMail(message) {
            await new Promise((resolve) => setTimeout(resolve, 60));
            return await mockMail.transport.sendMail(message);
          },
        },
      });
      const sentBeforeReminders = mockMail.sent.length;
      const [concurrentRunA, concurrentRunB] = await Promise.all([
        runTrialLifecycleReminders({
          bootstrapDb: bootstrapPool,
          mailer: delayedMailer,
          appUrl: ORIGIN,
        }),
        runTrialLifecycleReminders({
          bootstrapDb: bootstrapPool,
          mailer: delayedMailer,
          appUrl: ORIGIN,
        }),
      ]);
      expect({
        sent14d: concurrentRunA.sent14d + concurrentRunB.sent14d,
        sent30d: concurrentRunA.sent30d + concurrentRunB.sent30d,
        sent7d: concurrentRunA.sent7d + concurrentRunB.sent7d,
        failed: concurrentRunA.failed + concurrentRunB.failed,
      }).toEqual({
        sent14d: 1,
        sent30d: 1,
        sent7d: 1,
        failed: 0,
      });

      const reminderMails = mockMail.sent.slice(sentBeforeReminders);
      expect(reminderMails).toHaveLength(3);
      expect(reminderMails.find((m) => m.to === owner1Email)?.subject).toMatch(
        /okres próbny|wygaśnie/i,
      );
      expect(reminderMails.find((m) => m.to === winners[0]!.email)?.subject).toMatch(
        /export|data|30 days|grace/i,
      );
      expect(reminderMails.find((m) => m.to === reminder3Email)?.subject).toMatch(
        /7 dni|ostateczn|usunię/i,
      );

      // Verify timestamp columns stamped
      const stampedCheck = await withBootstrapTx(bootstrapPool, async () => {
        const res = await adminPool.query<{
          owner_user_id: string;
          expiry_notice_14d_sent_at: Date | null;
          purge_notice_30d_sent_at: Date | null;
          purge_notice_7d_sent_at: Date | null;
        }>(
          `SELECT owner_user_id, expiry_notice_14d_sent_at, purge_notice_30d_sent_at, purge_notice_7d_sent_at
           FROM public.account_entitlements
           WHERE owner_user_id = ANY($1::uuid[])`,
          [[signUp1Body.user.id, winnerId, reminder3Id]],
        );
        return res.rows;
      });
      expect(
        stampedCheck.find((r) => r.owner_user_id === signUp1Body.user.id)
          ?.expiry_notice_14d_sent_at,
      ).not.toBeNull();
      expect(
        stampedCheck.find((r) => r.owner_user_id === winnerId)
          ?.purge_notice_30d_sent_at,
      ).not.toBeNull();
      expect(
        stampedCheck.find((r) => r.owner_user_id === reminder3Id)
          ?.purge_notice_7d_sent_at,
      ).not.toBeNull();

      // Running a second time sends strictly ZERO emails (idempotent)
      const run2 = await runTrialLifecycleReminders({
        bootstrapDb: bootstrapPool,
        mailer,
        appUrl: ORIGIN,
      });
      expect(run2).toEqual({
        sent14d: 0,
        sent30d: 0,
        sent7d: 0,
        failed: 0,
      });
      expect(mockMail.sent.length).toBe(sentBeforeReminders + 3);

      // C2+I9: Invited-only member consent was persisted to public.account_consents BEFORE pending_signup_metadata deletion
      const spouseConsentRes = await adminPool.query<{
        signup_locale: string | null;
        terms_version: string | null;
        terms_accepted_at: Date | null;
        updates_opt_in: boolean;
      }>(
        "SELECT signup_locale, terms_version, terms_accepted_at, updates_opt_in FROM public.account_consents WHERE user_id = $1::uuid",
        [spouse1Id],
      );
      expect(spouseConsentRes.rows).toHaveLength(1);
      expect(spouseConsentRes.rows[0]!.terms_version).toBe("2026-12-28");
      expect(spouseConsentRes.rows[0]!.terms_accepted_at).not.toBeNull();
    } finally {
      await app.close();
    }
  }, 60_000);

  it("5. C3 partial-commit recovery (crash 1->2 unverified orphan slot freed; crash 2->3 verified owner auto-provisioned), I8 resetToken redaction, I9 non-verification consent, I10 deadline-bound reminders, and Task 4 minors", async () => {
    // I8: sanitizeUrlForLogging must redact resetToken query key (case-insensitive)
    const sanitizedResetUrl = sanitizeUrlForLogging(
      "/reset-password?resetToken=super-secret-reset-tok-999&locale=pl",
    );
    expect(sanitizedResetUrl).not.toContain("super-secret-reset-tok-999");
    expect(sanitizedResetUrl).toContain("resetToken=%5Bredacted%5D");
    expect(sanitizedResetUrl).toContain("locale=pl");
    expect(LOGGER_REDACT_PATHS).toContain("req.query.resetToken");

    const mockMail = createMockTransport();
    const mockMailer = createSmtpMailer({
      from: "Tresorium Cloud <no-reply@tresorium.test>",
      transport: mockMail.transport,
    });
    const edPair = crypto.generateKeyPairSync("ed25519");
    const edPubJwk = {
      ...(edPair.publicKey.export({ format: "jwk" }) as Record<string, unknown>),
      kid: "m4-c3-ed-1",
      alg: "EdDSA",
    };
    const signHook = (rawBody: string): string => {
      const nowSec = Math.floor(Date.now() / 1000);
      const header = Buffer.from(
        JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: "m4-c3-ed-1" }),
      ).toString("base64url");
      const payload = Buffer.from(
        JSON.stringify({
          iss: DEFAULT_OPERATOR_JWS_ISSUER,
          aud: DEFAULT_OPERATOR_JWS_AUDIENCE,
          iat: nowSec,
          exp: nowSec + 30,
          jti: crypto.randomUUID(),
          method: "POST",
          path: "/api/v1/hooks/entitlements",
          bodySha256: crypto
            .createHash("sha256")
            .update(rawBody, "utf8")
            .digest("hex"),
        }),
      ).toString("base64url");
      const signingInput = `${header}.${payload}`;
      const sig = crypto
        .sign(null, Buffer.from(signingInput, "utf8"), edPair.privateKey)
        .toString("base64url");
      return `${signingInput}.${sig}`;
    };

    // Task 4 minor: top-level options.turnstileSiteKey propagates into /api/v1/public/auth-capabilities
    // AND I9: non-verification signup with termsUrl persists consent into public.account_consents
    // AND Task 4 minor: per-email throttling on /request-password-reset and /send-verification-email
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      entitlementsMode: "local_grants",
      publicRegistrationStatus: true,
      operatorJwsPublicKey: JSON.stringify(edPubJwk),
      turnstileSiteKey: "1x-top-level-propagated-key",
      rateLimit: {
        enabled: true,
        ipMax: 100,
        ipTimeWindowMs: 60_000,
        accountMax: 2,
        accountTimeWindowMs: 60_000,
      },
      authOptions: {
        ...baseAuthOptions({
          mailer: mockMailer,
          requireEmailVerification: false,
          turnstileSecretKey: "1x-top-level-secret",
          turnstileFetch: async () =>
            new Response(
              JSON.stringify({ success: true, hostname: "localhost" }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          termsUrl: "https://tresorium.org/terms/",
          termsVersion: "2026-12-28",
          updatesOptInEnabled: true,
          entitlementsMode: "local_grants",
        }),
      },
    });

    try {
      // Top-level turnstileSiteKey propagated cleanly to /api/v1/public/auth-capabilities
      const capRes = await app.inject({
        method: "GET",
        url: "/api/v1/public/auth-capabilities",
      });
      expect(capRes.statusCode).toBe(200);
      expect(capRes.json().turnstileSiteKey).toBe(
        "1x-top-level-propagated-key",
      );

      // Reset settings to clean open state
      await adminPool.query(
        "UPDATE public.operator_runtime_settings SET registration_mode = 'open', max_accounts = NULL WHERE id = 1",
      );

      // I9: non-verification signup with termsUrl configured persists consent into account_consents
      const noVerifyEmail = `noverify-consent-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const noVerifyRes = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: {
          email: noVerifyEmail,
          password: "NoVerifyPass!1234",
          name: "NoVerify Consent User",
          turnstileToken: "valid",
          termsAccepted: true,
          updatesOptIn: true,
          locale: "pl",
        },
      });
      expect(noVerifyRes.statusCode).toBe(200);
      const noVerifyUserId = (noVerifyRes.json() as { user: { id: string } })
        .user.id;
      const noVerifyConsent = await adminPool.query<{
        signup_locale: string | null;
        terms_version: string | null;
        terms_accepted_at: Date | null;
        updates_opt_in: boolean;
        updates_opt_in_at: Date | null;
      }>(
        "SELECT signup_locale, terms_version, terms_accepted_at, updates_opt_in, updates_opt_in_at FROM public.account_consents WHERE user_id = $1::uuid",
        [noVerifyUserId],
      );
      expect(noVerifyConsent.rows).toHaveLength(1);
      expect(noVerifyConsent.rows[0]).toMatchObject({
        signup_locale: "pl",
        terms_version: "2026-12-28",
        updates_opt_in: true,
      });
      expect(noVerifyConsent.rows[0]!.terms_accepted_at).not.toBeNull();
      expect(noVerifyConsent.rows[0]!.updates_opt_in_at).not.toBeNull();

      // Task 4 minor: per-email throttling via accountLimiter on /request-password-reset
      const resetEmail = `throttle-reset-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const r1 = await app.inject({
        method: "POST",
        url: "/api/auth/request-password-reset",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { email: resetEmail, redirectTo: `${ORIGIN}/reset-password` },
      });
      const r2 = await app.inject({
        method: "POST",
        url: "/api/auth/request-password-reset",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { email: resetEmail, redirectTo: `${ORIGIN}/reset-password` },
      });
      const r3 = await app.inject({
        method: "POST",
        url: "/api/auth/request-password-reset",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { email: resetEmail, redirectTo: `${ORIGIN}/reset-password` },
      });
      expect(r1.statusCode).not.toBe(429);
      expect(r2.statusCode).not.toBe(429);
      expect(r3.statusCode).toBe(429);

      // Task 4 minor: per-email throttling via accountLimiter on /send-verification-email
      const verEmail = `throttle-verify-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const v1 = await app.inject({
        method: "POST",
        url: "/api/auth/send-verification-email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { email: verEmail },
      });
      const v2 = await app.inject({
        method: "POST",
        url: "/api/auth/send-verification-email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { email: verEmail },
      });
      const v3 = await app.inject({
        method: "POST",
        url: "/api/auth/send-verification-email",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: { email: verEmail },
      });
      expect(v1.statusCode).not.toBe(429);
      expect(v2.statusCode).not.toBe(429);
      expect(v3.statusCode).toBe(429);

      // C3 Crash Boundary 1->2: unverified user (>24h old) with orphaned account_entitlements
      // and ZERO workspaces/memberships is cleaned up by 24h sweep, freeing the registration slot!
      const orphanCrashId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified", "createdAt")
         VALUES ($1::uuid, 'Crash 1-2 Orphan', $2::text, false, now() - interval '25 hours')`,
        [orphanCrashId, `crash12-${orphanCrashId}@tresorium.test`],
      );
      await adminPool.query(
        `INSERT INTO public.account_entitlements (owner_user_id, plan_code, status, revision, expires_at, grace_until)
         VALUES ($1::uuid, 'trial', 'active', 0, now() + interval '90 days', now() + interval '150 days')`,
        [orphanCrashId],
      );
      await adminPool.query(
        `INSERT INTO public.account_consents (user_id, signup_locale, terms_version, terms_accepted_at)
         VALUES ($1::uuid, 'pl', '2026-12-28', now() - interval '25 hours')`,
        [orphanCrashId],
      );
      const usedBeforeCleanup = Number(
        (
          await adminPool.query<{ c: string }>(
            "SELECT COUNT(*)::text AS c FROM public.account_entitlements",
          )
        ).rows[0]!.c,
      );

      const orphanCleanup = await runUnverifiedUserCleanup({
        bootstrapDb: bootstrapPool,
      });
      expect(orphanCleanup.deletedUsers).toBeGreaterThanOrEqual(1);

      const orphanUserLeft = await adminPool.query(
        'SELECT id FROM auth."user" WHERE id = $1::uuid',
        [orphanCrashId],
      );
      expect(orphanUserLeft.rows).toHaveLength(0);
      const orphanEntLeft = await adminPool.query(
        "SELECT owner_user_id FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
        [orphanCrashId],
      );
      expect(orphanEntLeft.rows).toHaveLength(0);
      const orphanConsentLeft = await adminPool.query(
        "SELECT user_id FROM public.account_consents WHERE user_id = $1::uuid",
        [orphanCrashId],
      );
      expect(orphanConsentLeft.rows).toHaveLength(0);
      const usedAfterCleanup = Number(
        (
          await adminPool.query<{ c: string }>(
            "SELECT COUNT(*)::text AS c FROM public.account_entitlements",
          )
        ).rows[0]!.c,
      );
      expect(usedAfterCleanup).toBe(usedBeforeCleanup - 1);

      // C3 Crash Boundary 2->3: verified owner (emailVerified=true) with account_entitlements
      // and ZERO personal workspace is automatically provisioned on resolveDefaultMembershipWithEpoch!
      const crash23UserId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified")
         VALUES ($1::uuid, 'Crash 2-3 Verified', $2::text, true)`,
        [crash23UserId, `crash23-${crash23UserId}@tresorium.test`],
      );
      await adminPool.query(
        `INSERT INTO public.account_entitlements (owner_user_id, plan_code, status, revision, expires_at, grace_until)
         VALUES ($1::uuid, 'trial', 'active', 0, now() + interval '90 days', now() + interval '150 days')`,
        [crash23UserId],
      );
      // Confirm 0 workspaces before recovery
      expect(
        (
          await adminPool.query(
            "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
            [crash23UserId],
          )
        ).rows,
      ).toHaveLength(0);

      const recovered = await resolveDefaultMembershipWithEpoch(
        crash23UserId,
        bootstrapPool,
      );
      expect(recovered.ctx.user_id).toBe(crash23UserId);
      expect(recovered.ctx.role).toBe("owner");
      expect(
        (
          await adminPool.query(
            "SELECT id FROM public.workspaces WHERE id = $1::uuid AND personal_owner_user_id = $2::uuid",
            [recovered.ctx.workspace_id, crash23UserId],
          )
        ).rows,
      ).toHaveLength(1);

      // I10: Deadline-bound reminder milestones — sending 14d reminder then extending expiresAt
      // via signed entitlement hook resets expiry_notice_14d_sent_at so a fresh reminder fires once
      // when within 14d of the NEW deadline!
      const i10UserId = crypto.randomUUID();
      const i10Email = `i10-ext-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      await adminPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified")
         VALUES ($1::uuid, 'I10 Extended User', $2::text, true)`,
        [i10UserId, i10Email],
      );
      const firstNow = new Date("2027-01-01T12:00:00.000Z");
      const firstExpires = new Date("2027-01-10T12:00:00.000Z"); // 9d away
      const firstGrace = new Date("2027-03-11T12:00:00.000Z");
      await adminPool.query(
        `INSERT INTO public.account_entitlements (
           owner_user_id, plan_code, status, revision, expires_at, grace_until, signup_locale
         )
         VALUES ($1::uuid, 'trial', 'active', 1, $2::timestamptz, $3::timestamptz, 'en')`,
        [i10UserId, firstExpires.toISOString(), firstGrace.toISOString()],
      );

      const sentBeforeI10 = mockMail.sent.length;
      const i10Run1 = await runTrialLifecycleReminders({
        bootstrapDb: bootstrapPool,
        mailer: mockMailer,
        now: firstNow,
        appUrl: ORIGIN,
      });
      expect(i10Run1.sent14d).toBeGreaterThanOrEqual(1);
      expect(
        mockMail.sent.slice(sentBeforeI10).filter((m) => m.to === i10Email),
      ).toHaveLength(1);

      // Extend expiresAt via signed POST /api/v1/hooks/entitlements (revision 2)
      const extendedExpires = new Date("2027-06-01T12:00:00.000Z");
      const extendedGrace = new Date("2027-07-31T12:00:00.000Z");
      const extendBody = JSON.stringify({
        eventId: `evt-i10-extend-${crypto.randomUUID()}`,
        ownerUserId: i10UserId,
        grant: {
          planCode: "trial",
          status: "active",
          revision: 2,
          expiresAt: extendedExpires.toISOString(),
          graceUntil: extendedGrace.toISOString(),
        },
      });
      const extendRes = await app.inject({
        method: "POST",
        url: "/api/v1/hooks/entitlements",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signHook(extendBody)}`,
        },
        payload: extendBody,
      });
      expect(extendRes.statusCode).toBe(202);

      // Milestone timestamp must have been reset to NULL on extension
      const resetCheck = await adminPool.query<{
        expiry_notice_14d_sent_at: Date | null;
      }>(
        "SELECT expiry_notice_14d_sent_at FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
        [i10UserId],
      );
      expect(resetCheck.rows[0]!.expiry_notice_14d_sent_at).toBeNull();

      // Run reminders at 10 days before the NEW extended deadline -> sends fresh 14d notice ONCE
      const secondNow = new Date("2027-05-22T12:00:00.000Z");
      const sentBeforeSecond = mockMail.sent.length;
      await runTrialLifecycleReminders({
        bootstrapDb: bootstrapPool,
        mailer: mockMailer,
        now: secondNow,
        appUrl: ORIGIN,
      });
      expect(
        mockMail.sent.slice(sentBeforeSecond).filter((m) => m.to === i10Email),
      ).toHaveLength(1);

      // Re-running sends 0 for i10Email
      const sentBeforeThird = mockMail.sent.length;
      await runTrialLifecycleReminders({
        bootstrapDb: bootstrapPool,
        mailer: mockMailer,
        now: secondNow,
        appUrl: ORIGIN,
      });
      expect(
        mockMail.sent.slice(sentBeforeThird).filter((m) => m.to === i10Email),
      ).toHaveLength(0);

      // I2: claimRegistrationSlotOnVerification for a deleted/non-existent user ID exits cleanly
      // with outcome='user_not_found' and inserts ZERO orphan account_entitlements row!
      const deletedUserId = crypto.randomUUID();
      const missingClaim = await claimRegistrationSlotOnVerification(
        deletedUserId,
        "deleted-race@tresorium.test",
        {},
        bootstrapPool,
      );
      expect(missingClaim.outcome).toBe("user_not_found");
      expect(
        (
          await adminPool.query(
            "SELECT owner_user_id FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
            [deletedUserId],
          )
        ).rows,
      ).toHaveLength(0);

      // I2: cleanupExpiredUnverifiedUsers skips a candidate concurrently verified before delete
      const verifiedCandidateId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified", "createdAt")
         VALUES ($1::uuid, 'Concurrently Verified', $2::text, true, now() - interval '48 hours')`,
        [
          verifiedCandidateId,
          `verified-race-${verifiedCandidateId}@tresorium.test`,
        ],
      );
      await cleanupExpiredUnverifiedUsers({
        cutoff: new Date(Date.now() - 24 * 60 * 60 * 1000),
        db: bootstrapPool,
      });
      expect(
        (
          await adminPool.query(
            'SELECT id FROM auth."user" WHERE id = $1::uuid',
            [verifiedCandidateId],
          )
        ).rows,
      ).toHaveLength(1);

      // I9: Operator pre-applies a grant BEFORE email verification -> verifying email
      // still persists pending_signup_metadata into public.account_consents before deleting staged row!
      const preAppliedUserId = crypto.randomUUID();
      const preAppliedEmail = `preapplied-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const acceptedAtIso = "2026-12-28T15:30:00.000Z";
      await adminPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified")
         VALUES ($1::uuid, 'Pre-Applied Owner', $2::text, false)`,
        [preAppliedUserId, preAppliedEmail],
      );
      await savePendingSignupMetadata(
        {
          userId: preAppliedUserId,
          signupLocale: "pl",
          termsVersion: "2026-12-28",
          termsAcceptedAt: acceptedAtIso,
          updatesOptIn: true,
          pendingInviteTokenHash: null,
        },
        bootstrapPool,
      );
      // Operator pre-applies entitlement grant BEFORE verification completes
      const preApplyBody = JSON.stringify({
        eventId: `evt-i9-preapply-${crypto.randomUUID()}`,
        ownerUserId: preAppliedUserId,
        grant: {
          planCode: "annual",
          status: "active",
          revision: 1,
          expiresAt: "2028-01-01T00:00:00.000Z",
          graceUntil: "2028-03-01T00:00:00.000Z",
        },
      });
      const preApplyRes = await app.inject({
        method: "POST",
        url: "/api/v1/hooks/entitlements",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signHook(preApplyBody)}`,
        },
        payload: preApplyBody,
      });
      expect(preApplyRes.statusCode).toBe(202);

      // Now user verifies email -> early return in Path C MUST persist account_consents first!
      const preAppliedClaim = await claimRegistrationSlotOnVerification(
        preAppliedUserId,
        preAppliedEmail,
        {},
        bootstrapPool,
      );
      expect(preAppliedClaim.outcome).toBe("allowed");
      expect(preAppliedClaim.mode).toBe("owner");

      const consentRow = await adminPool.query<{
        signup_locale: string | null;
        terms_version: string | null;
        terms_accepted_at: Date | null;
        updates_opt_in: boolean;
      }>(
        `SELECT signup_locale, terms_version, terms_accepted_at, updates_opt_in
         FROM public.account_consents
         WHERE user_id = $1::uuid`,
        [preAppliedUserId],
      );
      expect(consentRow.rows).toHaveLength(1);
      expect(consentRow.rows[0]!.signup_locale).toBe("pl");
      expect(consentRow.rows[0]!.terms_version).toBe("2026-12-28");
      expect(consentRow.rows[0]!.terms_accepted_at?.toISOString()).toBe(
        acceptedAtIso,
      );
      expect(consentRow.rows[0]!.updates_opt_in).toBe(true);
      expect(
        (
          await adminPool.query(
            "SELECT user_id FROM public.pending_signup_metadata WHERE user_id = $1::uuid",
            [preAppliedUserId],
          )
        ).rows,
      ).toHaveLength(0);

      // I10: Stale deadline-bound claim — operator extends expires_at / grace_until AFTER candidate
      // listing and BEFORE claimTrialLifecycleReminder -> stale claim returns false, NO obsolete
      // email is sent, and milestone column stays NULL for the new deadline!
      const raceRemUserId = crypto.randomUUID();
      const raceRemEmail = `i10-stale-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      await adminPool.query(
        `INSERT INTO auth."user" (id, name, email, "emailVerified")
         VALUES ($1::uuid, 'I10 Stale Claim User', $2::text, true)`,
        [raceRemUserId, raceRemEmail],
      );
      const staleNow = new Date("2027-08-01T12:00:00.000Z");
      const oldExpires = new Date("2027-08-10T12:00:00.000Z"); // 9d away
      const oldGrace = new Date("2027-10-09T12:00:00.000Z");
      await adminPool.query(
        `INSERT INTO public.account_entitlements (
           owner_user_id, plan_code, status, revision, expires_at, grace_until, signup_locale
         )
         VALUES ($1::uuid, 'trial', 'active', 1, $2::timestamptz, $3::timestamptz, 'en')`,
        [raceRemUserId, oldExpires.toISOString(), oldGrace.toISOString()],
      );

      const dueBeforeExtend = await listDueTrialLifecycleReminders({
        now: staleNow,
        db: bootstrapPool,
      });
      const dueCandidate = dueBeforeExtend.find(
        (d) =>
          d.ownerUserId === raceRemUserId && d.milestone === "expiry_14d",
      );
      expect(dueCandidate).toBeDefined();

      // Operator extends deadline concurrently BEFORE claim runs
      const newExpires = new Date("2027-12-01T12:00:00.000Z");
      const newGrace = new Date("2028-01-30T12:00:00.000Z");
      const raceExtBody = JSON.stringify({
        eventId: `evt-i10-stale-${crypto.randomUUID()}`,
        ownerUserId: raceRemUserId,
        grant: {
          planCode: "trial",
          status: "active",
          revision: 2,
          expiresAt: newExpires.toISOString(),
          graceUntil: newGrace.toISOString(),
        },
      });
      const raceExtRes = await app.inject({
        method: "POST",
        url: "/api/v1/hooks/entitlements",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signHook(raceExtBody)}`,
        },
        payload: raceExtBody,
      });
      expect(raceExtRes.statusCode).toBe(202);

      // Attempting to claim with the STALE listed deadline MUST return false!
      const staleClaimed = await claimTrialLifecycleReminder(
        {
          ownerUserId: raceRemUserId,
          milestone: "expiry_14d",
          expectedDeadline: dueCandidate!.expiresAt,
          sentAt: staleNow,
        },
        bootstrapPool,
      );
      expect(staleClaimed).toBe(false);

      // Milestone remains NULL so the user WILL receive a timely reminder for the new deadline
      const afterStaleRow = await adminPool.query<{
        expiry_notice_14d_sent_at: Date | null;
      }>(
        "SELECT expiry_notice_14d_sent_at FROM public.account_entitlements WHERE owner_user_id = $1::uuid",
        [raceRemUserId],
      );
      expect(afterStaleRow.rows[0]!.expiry_notice_14d_sent_at).toBeNull();
    } finally {
      await app.close();
    }
  }, 60_000);
});
