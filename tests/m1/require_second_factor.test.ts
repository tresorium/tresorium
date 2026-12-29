import crypto from "node:crypto";
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  audit,
  createAuditCheckpoint,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import {
  authenticate,
  type AuthOptions,
  deriveBetterAuthSubSecret,
} from "../../apps/api/src/auth.js";
import { buildServer } from "../../apps/api/src/server.js";
import {
  createKeyring,
  deriveDomainKey,
  type KekKeyring,
} from "../../apps/api/src/vault.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

/**
 * RFC 6238 / RFC 4226 TOTP generator for tests (SHA-1, 6 digits, 30s period).
 */
function decodeBase32(input: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = input.toUpperCase().replace(/=+$/g, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) {
      throw new Error(`Invalid base32 character: ${ch}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotpFromUri(totpUri: string, timestampMs = Date.now()): string {
  const parsed = new URL(totpUri);
  const secretParam = parsed.searchParams.get("secret");
  if (!secretParam) {
    throw new Error(`Missing secret parameter in totpURI: ${totpUri}`);
  }
  const digits = Number.parseInt(parsed.searchParams.get("digits") ?? "6", 10);
  const period = Number.parseInt(parsed.searchParams.get("period") ?? "30", 10);
  const key = decodeBase32(secretParam);
  const counter = BigInt(Math.floor(timestampMs / 1000 / period));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter, 0);
  const hmac = crypto.createHmac("sha1", key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const code =
    (((hmac[offset]! & 0x7f) << 24) |
      ((hmac[offset + 1]! & 0xff) << 16) |
      ((hmac[offset + 2]! & 0xff) << 8) |
      (hmac[offset + 3]! & 0xff)) %
    10 ** digits;
  return String(code).padStart(digits, "0");
}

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

  has(substring: string): boolean {
    return [...this.cookies.keys()].some((k) => k.includes(substring));
  }

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }

  clear(): void {
    this.cookies.clear();
  }
}

describe("M1-05 · Identity, Second Factor (TOTP + Passkey), and Append-Only Audit", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let keyring: KekKeyring;

  const ORIGIN = "http://localhost:3456";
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

  it("enforces Argon2id OWASP hashing, auto-provisioning, origin check (401), TOTP enforcement (401->200), encrypted secrets, atomic recovery codes ([200,401]), fresh re-auth for MFA changes, and tamper-proof audit chain", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
    });

    // Register a test route explicitly exercising authenticate(request)
    app.get("/api/test-protected", async (request, reply) => {
      const userId = await authenticate(request);
      return reply.code(200).send({ userId });
    });

    const email = `alice-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Tr3s0rium!Pass-${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    try {
      // 1. Role separation sanity check: tresorium_auth cannot touch public domain tables,
      //    and tresorium_app cannot touch auth.* tables
      await expect(
        authPool.query("SELECT id FROM public.workspaces LIMIT 1"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        appPool.query('SELECT id FROM auth."user" LIMIT 1'),
      ).rejects.toMatchObject({ code: "42501" });

      // 2. Wrong origin is strictly rejected with 401 BEFORE auth processing
      const badOriginSignIn = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: {
          origin: "https://evil.attacker.example",
          "content-type": "application/json",
        },
        payload: { email, password },
      });
      expect(badOriginSignIn.statusCode).toBe(401);

      const badOriginPasskey = await app.inject({
        method: "GET",
        url: "/api/auth/passkey/generate-authenticate-options",
        headers: {
          origin: "https://evil.attacker.example",
        },
      });
      expect(badOriginPasskey.statusCode).toBe(401);

      // Forged WebAuthn clientDataJSON with untrusted origin -> 401
      const forgedClientData = Buffer.from(
        JSON.stringify({
          type: "webauthn.get",
          challenge: "fake-challenge",
          origin: "https://evil.attacker.example",
        }),
        "utf8",
      ).toString("base64url");
      const badWebAuthnOrigin = await app.inject({
        method: "POST",
        url: "/api/auth/passkey/verify-authentication",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        payload: {
          response: {
            id: "cred-id",
            rawId: "cred-id",
            type: "public-key",
            response: {
              clientDataJSON: forgedClientData,
              authenticatorData: "AAAA",
              signature: "AAAA",
            },
          },
        },
      });
      expect(badWebAuthnOrigin.statusCode).toBe(401);

      // 3. Sign up with email + password -> Argon2id hash + auto provision(userId)
      const signUpRes = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        payload: {
          name: "Alice Kowalska",
          email,
          password,
        },
      });
      expect(signUpRes.statusCode).toBe(200);
      jar.absorb(extractSetCookies(signUpRes.headers));
      const signUpBody = signUpRes.json() as { user: { id: string } };
      const userId = signUpBody.user.id;
      expect(userId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );

      // Verify Argon2id hash format and OWASP parameters (>= 19 MiB, t >= 2, p >= 1)
      const accountRes = await adminPool.query<{ password: string }>(
        'SELECT password FROM auth."account" WHERE "userId" = $1::uuid AND "providerId" = $2',
        [userId, "credential"],
      );
      const hash = accountRes.rows[0]?.password ?? "";
      expect(hash.startsWith("$argon2id$")).toBe(true);
      const paramMatch = /\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(hash);
      expect(paramMatch).not.toBeNull();
      expect(Number(paramMatch![1])).toBeGreaterThanOrEqual(19456);
      expect(Number(paramMatch![2])).toBeGreaterThanOrEqual(2);
      expect(Number(paramMatch![3])).toBeGreaterThanOrEqual(1);

      // Verify provision(userId) automatically created personal workspace + membership + scopes
      const provRes = await adminPool.query<{
        workspace_id: string;
        role: string;
      }>(
        "SELECT workspace_id, role FROM public.memberships WHERE user_id = $1::uuid AND status = 'active'",
        [userId],
      );
      expect(provRes.rows).toHaveLength(1);
      expect(provRes.rows[0]?.role).toBe("owner");
      const workspaceId = provRes.rows[0]!.workspace_id;

      // Verify authenticate(request) works for valid session
      const meRes = await app.inject({
        method: "GET",
        url: "/api/test-protected",
        headers: { cookie: jar.header() },
      });
      expect(meRes.statusCode).toBe(200);
      expect(meRes.json()).toEqual({ userId });

      // Verify passkey registration options enforce UV=required and RP ID/Name
      const pkRegOptsRes = await app.inject({
        method: "GET",
        url: "/api/auth/passkey/generate-register-options",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
        },
      });
      expect(pkRegOptsRes.statusCode).toBe(200);
      const pkRegOpts = pkRegOptsRes.json() as {
        rp: { id: string; name: string };
        authenticatorSelection?: { userVerification?: string };
        challenge: string;
      };
      expect(pkRegOpts.rp.id).toBe(RP_ID);
      expect(pkRegOpts.rp.name).toBe("Tresorium");
      expect(pkRegOpts.authenticatorSelection?.userVerification).toBe("required");
      expect(pkRegOpts.challenge.length).toBeGreaterThan(16);

      // 4. Enable TOTP 2FA -> verify secrets are encrypted in DB (not plaintext!)
      const enableRes = await app.inject({
        method: "POST",
        url: "/api/auth/two-factor/enable",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: {
          password,
        },
      });
      expect(enableRes.statusCode).toBe(200);
      const enableBody = enableRes.json() as {
        totpURI: string;
        backupCodes: string[];
      };
      expect(enableBody.totpURI).toMatch(/^otpauth:\/\/totp\//);
      expect(enableBody.backupCodes.length).toBeGreaterThanOrEqual(8);

      const rawTotpSecretParam = new URL(enableBody.totpURI).searchParams.get(
        "secret",
      )!;
      const tfDbRes = await adminPool.query<{
        secret: string;
        backupCodes: string;
      }>(
        'SELECT secret, "backupCodes" FROM auth."twoFactor" WHERE "userId" = $1::uuid',
        [userId],
      );
      const storedSecret = tfDbRes.rows[0]?.secret ?? "";
      const storedBackupCodes = tfDbRes.rows[0]?.backupCodes ?? "";
      expect(storedSecret).not.toContain(rawTotpSecretParam);
      expect(storedSecret.startsWith("trs1:")).toBe(true);
      expect(storedBackupCodes.startsWith("trs1:")).toBe(true);
      for (const code of enableBody.backupCodes) {
        expect(storedBackupCodes).not.toContain(code);
      }

      // Confirm TOTP setup with real RFC 6238 code
      const setupCode = generateTotpFromUri(enableBody.totpURI);
      const confirmSetupRes = await app.inject({
        method: "POST",
        url: "/api/auth/two-factor/verify-totp",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { code: setupCode },
      });
      expect(confirmSetupRes.statusCode).toBe(200);
      jar.absorb(extractSetCookies(confirmSetupRes.headers));

      // Sign out completely
      const signOutRes = await app.inject({
        method: "POST",
        url: "/api/auth/sign-out",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: {},
      });
      expect(signOutRes.statusCode).toBe(200);
      jar.clear();

      // 5. Sign in with password -> MUST require TOTP; skipping TOTP -> 401!
      const signInChallengeRes = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        payload: { email, password },
      });
      expect(signInChallengeRes.statusCode).toBe(200);
      expect(signInChallengeRes.json()).toMatchObject({
        twoFactorRedirect: true,
      });
      jar.absorb(extractSetCookies(signInChallengeRes.headers));

      // Skipping TOTP and hitting protected route -> 401!
      const skippedTotpRes = await app.inject({
        method: "GET",
        url: "/api/test-protected",
        headers: { cookie: jar.header() },
      });
      expect(skippedTotpRes.statusCode).toBe(401);

      const skippedMeRes = await app.inject({
        method: "GET",
        url: "/api/me",
        headers: { cookie: jar.header() },
      });
      expect(skippedMeRes.statusCode).toBe(401);

      // Invalid TOTP code -> 401
      const wrongTotpRes = await app.inject({
        method: "POST",
        url: "/api/auth/two-factor/verify-totp",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { code: setupCode === "000000" ? "999999" : "000000" },
      });
      expect(wrongTotpRes.statusCode).toBe(401);

      // Valid TOTP code -> 200 and grants full authenticated session
      const loginTotpCode = generateTotpFromUri(enableBody.totpURI);
      const verifyTotpRes = await app.inject({
        method: "POST",
        url: "/api/auth/two-factor/verify-totp",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { code: loginTotpCode },
      });
      expect(verifyTotpRes.statusCode).toBe(200);
      jar.absorb(extractSetCookies(verifyTotpRes.headers));

      const afterTotpMe = await app.inject({
        method: "GET",
        url: "/api/test-protected",
        headers: { cookie: jar.header() },
      });
      expect(afterTotpMe.statusCode).toBe(200);
      expect(afterTotpMe.json()).toEqual({ userId });

      // 6. Single-use recovery/backup code replay: sequential [200, 401]
      const signInForRecovery = async (): Promise<CookieJar> => {
        const challengeJar = new CookieJar();
        const res = await app.inject({
          method: "POST",
          url: "/api/auth/sign-in/email",
          headers: {
            origin: ORIGIN,
            "content-type": "application/json",
          },
          payload: { email, password },
        });
        expect(res.statusCode).toBe(200);
        challengeJar.absorb(extractSetCookies(res.headers));
        return challengeJar;
      };

      const recoveryCode0 = enableBody.backupCodes[0]!;
      const recJar1 = await signInForRecovery();
      const firstRecovery = await app.inject({
        method: "POST",
        url: "/api/auth/two-factor/verify-backup-code",
        headers: {
          origin: ORIGIN,
          cookie: recJar1.header(),
          "content-type": "application/json",
        },
        payload: { code: recoveryCode0 },
      });

      const recJar2 = await signInForRecovery();
      const secondRecovery = await app.inject({
        method: "POST",
        url: "/api/auth/two-factor/verify-backup-code",
        headers: {
          origin: ORIGIN,
          cookie: recJar2.header(),
          "content-type": "application/json",
        },
        payload: { code: recoveryCode0 },
      });

      const recoveryStatuses = [
        firstRecovery.statusCode,
        secondRecovery.statusCode,
      ];
      expect(recoveryStatuses).toEqual([200, 401]);

      // Concurrent atomic replay of recovery code #1 -> strictly [200, 401]
      const recoveryCode1 = enableBody.backupCodes[1]!;
      const [concJarA, concJarB] = await Promise.all([
        signInForRecovery(),
        signInForRecovery(),
      ]);
      const [concResA, concResB] = await Promise.all([
        app.inject({
          method: "POST",
          url: "/api/auth/two-factor/verify-backup-code",
          headers: {
            origin: ORIGIN,
            cookie: concJarA.header(),
            "content-type": "application/json",
          },
          payload: { code: recoveryCode1 },
        }),
        app.inject({
          method: "POST",
          url: "/api/auth/two-factor/verify-backup-code",
          headers: {
            origin: ORIGIN,
            cookie: concJarB.header(),
            "content-type": "application/json",
          },
          payload: { code: recoveryCode1 },
        }),
      ]);
      const concurrentRecoveryStatuses = [
        concResA.statusCode,
        concResB.statusCode,
      ].sort((a, b) => a - b);
      expect(concurrentRecoveryStatuses).toEqual([200, 401]);

      // Verify rewritten 409 -> 401 response has clean JSON content-type and parseable body (no mismatched content-length)
      const deniedConcRes =
        concResA.statusCode === 401 ? concResA : concResB;
      expect(String(deniedConcRes.headers["content-type"] ?? "")).toContain(
        "application/json",
      );
      expect(deniedConcRes.json()).toMatchObject({
        code: "INVALID_BACKUP_CODE",
      });

      // 7. MFA changes require fresh re-authentication (stale session -> denied 403; wrong password -> denied 401)
      await adminPool.query(
        'UPDATE auth."session" SET "createdAt" = now() - interval \'1 hour\' WHERE "userId" = $1::uuid',
        [userId],
      );

      const staleDisableRes = await app.inject({
        method: "POST",
        url: "/api/auth/two-factor/disable",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { password },
      });
      expect([401, 403]).toContain(staleDisableRes.statusCode);

      const staleRegenRes = await app.inject({
        method: "POST",
        url: "/api/auth/two-factor/generate-backup-codes",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { password },
      });
      expect([401, 403]).toContain(staleRegenRes.statusCode);

      const stalePasskeyOptsRes = await app.inject({
        method: "GET",
        url: "/api/auth/passkey/generate-register-options",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
        },
      });
      expect([401, 403]).toContain(stalePasskeyOptsRes.statusCode);

      // Re-authenticate with wrong password -> 401
      const reauthCsrf1 = jar.get("tresorium.csrf_token") ?? "";
      expect(reauthCsrf1).toBeTruthy();
      const badReauthRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": reauthCsrf1,
          "content-type": "application/json",
        },
        payload: { password: "WrongPassword123!" },
      });
      expect(badReauthRes.statusCode).toBe(401);

      // Re-authenticate with valid password -> 200, unlocks MFA changes again
      const goodReauthRes = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": reauthCsrf1,
          "content-type": "application/json",
        },
        payload: { password },
      });
      expect(goodReauthRes.statusCode).toBe(200);

      // Fresh session + wrong password on backup code regen -> 401
      const wrongPwRegenRes = await app.inject({
        method: "POST",
        url: "/api/auth/two-factor/generate-backup-codes",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { password: "WrongPassword123!" },
      });
      expect(wrongPwRegenRes.statusCode).toBe(401);

      // Fresh session + valid password on backup code regen -> 200
      const okRegenRes = await app.inject({
        method: "POST",
        url: "/api/auth/two-factor/generate-backup-codes",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { password },
      });
      expect(okRegenRes.statusCode).toBe(200);

      // 8. Audit log: failed attempt survives caller transaction rollback!
      const rollbackMarkerAction = "bank.sync_run";
      await expect(
        withScope(
          { workspace_id: workspaceId, user_id: userId, role: "owner" },
          async (tx) => {
            const scopeRes = await tx.client.query<{
              id: string;
              owner_user_id: string;
              visibility: "shared" | "private";
            }>(
              "SELECT id, owner_user_id, visibility FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared'",
              [workspaceId],
            );
            const shared = scopeRes.rows[0]!;
            await audit(
              {
                actor: userId,
                action: rollbackMarkerAction,
                result: "denied",
                ip: "127.0.0.1",
                userAgent: "TresoriumTest/1.0",
                at: new Date().toISOString(),
                scope: {
                  workspace_id: workspaceId,
                  scope_id: shared.id,
                  owner_user_id: shared.owner_user_id,
                  visibility: shared.visibility,
                },
              },
              { db: auditPool },
            );
            throw new Error("Simulated domain transaction rollback");
          },
          { pool: appPool },
        ),
      ).rejects.toThrow("Simulated domain transaction rollback");

      const survivedRes = await auditPool.query<{
        action: string;
        result: string;
        workspace_id: string;
      }>(
        "SELECT action, result, workspace_id FROM public.audit_events WHERE action = $1",
        [rollbackMarkerAction],
      );
      expect(survivedRes.rows).toHaveLength(1);
      expect(survivedRes.rows[0]).toMatchObject({
        action: rollbackMarkerAction,
        result: "denied",
        workspace_id: workspaceId,
      });

      // 9. Audit log hash chain + signed checkpoint + zero secret leakage
      const checkpoint = await createAuditCheckpoint({
        db: auditPool,
        keyring,
      });
      expect(checkpoint.eventCount).toBeGreaterThanOrEqual(5);
      expect(checkpoint.signature.byteLength).toBe(32);

      const verification = await verifyAuditChain({
        db: auditPool,
        keyring,
      });
      expect(verification.error).toBeUndefined();
      expect(verification.ok).toBe(true);
      expect(verification.eventCount).toBeGreaterThanOrEqual(5);
      expect(verification.checkpointCount).toBeGreaterThanOrEqual(1);

      // Verify zero passwords, TOTP secrets, recovery codes, or session cookies leaked into audit_events
      const allAuditRes = await auditPool.query<{
        action: string;
        ip: string | null;
        user_agent: string | null;
      }>("SELECT action, ip, user_agent FROM public.audit_events");
      const serializedAudit = JSON.stringify(allAuditRes.rows);
      expect(serializedAudit).not.toContain(password);
      expect(serializedAudit).not.toContain(rawTotpSecretParam);
      expect(serializedAudit).not.toContain(recoveryCode0);
      expect(serializedAudit).not.toContain(recoveryCode1);

      // 10. Append-only immutability: modification or deletion of audit log MUST be denied (even for admin!)
      for (const pool of [adminPool, auditPool, appPool]) {
        await expect(
          pool.query(
            "UPDATE public.audit_events SET action = 'tampered' WHERE seq = 1",
          ),
        ).rejects.toMatchObject({ code: "42501" });

        await expect(
          pool.query("DELETE FROM public.audit_events WHERE seq = 1"),
        ).rejects.toMatchObject({ code: "42501" });

        await expect(
          pool.query("TRUNCATE public.audit_events CASCADE"),
        ).rejects.toMatchObject({ code: "42501" });

        await expect(
          pool.query("UPDATE public.audit_checkpoints SET event_count = 0"),
        ).rejects.toMatchObject({ code: "42501" });

        await expect(
          pool.query("DELETE FROM public.audit_checkpoints"),
        ).rejects.toMatchObject({ code: "42501" });
      }
    } finally {
      await app.close();
    }
  }, 60_000);

  it("enforces fresh re-auth on passkey deletion, one-time WebAuthn challenges, UA secret redaction, domain audit categories, and checkpoint signature verification", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
    });

    const email = `bob-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Tr3s0rium!Bob-${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    try {
      const signUpRes = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        payload: { name: "Bob Nowak", email, password },
      });
      expect(signUpRes.statusCode).toBe(200);
      jar.absorb(extractSetCookies(signUpRes.headers));
      const userId = (signUpRes.json() as { user: { id: string } }).user.id;

      // One-time WebAuthn challenge: get an authentication challenge cookie, consume it once,
      // and confirm replaying the exact same challenge cookie is rejected
      const authOptsRes = await app.inject({
        method: "GET",
        url: "/api/auth/passkey/generate-authenticate-options",
        headers: { origin: ORIGIN },
      });
      expect(authOptsRes.statusCode).toBe(200);
      const challengeJar = new CookieJar();
      challengeJar.absorb(extractSetCookies(authOptsRes.headers));
      expect(challengeJar.has("passkey")).toBe(true);

      const dummyClientData = Buffer.from(
        JSON.stringify({
          type: "webauthn.get",
          challenge: (authOptsRes.json() as { challenge: string }).challenge,
          origin: ORIGIN,
        }),
        "utf8",
      ).toString("base64url");

      const firstChallengeUse = await app.inject({
        method: "POST",
        url: "/api/auth/passkey/verify-authentication",
        headers: {
          origin: ORIGIN,
          cookie: challengeJar.header(),
          "content-type": "application/json",
        },
        payload: {
          response: {
            id: "unknown-credential-id",
            rawId: "unknown-credential-id",
            type: "public-key",
            response: {
              clientDataJSON: dummyClientData,
              authenticatorData: "AAAA",
              signature: "AAAA",
            },
          },
        },
      });
      expect(firstChallengeUse.statusCode).toBe(401);

      // Replaying the same challenge cookie MUST fail with CHALLENGE_NOT_FOUND (400) because it was consumed once!
      const replayedChallengeUse = await app.inject({
        method: "POST",
        url: "/api/auth/passkey/verify-authentication",
        headers: {
          origin: ORIGIN,
          cookie: challengeJar.header(),
          "content-type": "application/json",
        },
        payload: {
          response: {
            id: "unknown-credential-id",
            rawId: "unknown-credential-id",
            type: "public-key",
            response: {
              clientDataJSON: dummyClientData,
              authenticatorData: "AAAA",
              signature: "AAAA",
            },
          },
        },
      });
      expect(replayedChallengeUse.statusCode).toBe(400);
      expect(replayedChallengeUse.json()).toMatchObject({
        code: "CHALLENGE_NOT_FOUND",
      });

      // Backdate session and confirm passkey deletion is denied (403) without fresh re-auth
      await adminPool.query(
        'UPDATE auth."session" SET "createdAt" = now() - interval \'2 hours\' WHERE "userId" = $1::uuid',
        [userId],
      );
      const staleDeletePasskey = await app.inject({
        method: "POST",
        url: "/api/auth/passkey/delete-passkey",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { id: crypto.randomUUID() },
      });
      expect(staleDeletePasskey.statusCode).toBe(403);

      // Audit domain categories + secret redaction in userAgent
      const secretBearer = `secret-jwt-${crypto.randomBytes(6).toString("hex")}`;
      for (const action of [
        "permissions.role_change",
        "export.generate",
        "family.invite_create",
      ]) {
        await audit(
          {
            actor: userId,
            action,
            result: "success",
            ip: "10.0.0.5",
            userAgent: `TresoriumCLI/1.0 Bearer ${secretBearer} token=leak123`,
            at: new Date().toISOString(),
          },
          { db: auditPool },
        );
      }

      const uaRes = await auditPool.query<{ user_agent: string | null }>(
        "SELECT user_agent FROM public.audit_events WHERE action = 'export.generate'",
      );
      expect(uaRes.rows[0]?.user_agent).toContain("[redacted]");
      expect(uaRes.rows[0]?.user_agent).not.toContain(secretBearer);
      expect(uaRes.rows[0]?.user_agent).not.toContain("leak123");

      // Checkpoint signature verification fails closed under a different signing key
      await createAuditCheckpoint({ db: auditPool, keyring });
      const okCheck = await verifyAuditChain({ db: auditPool, keyring });
      expect(okCheck.ok).toBe(true);

      const wrongKeyring = createKeyring({
        activeVersion: 1,
        keys: { 1: crypto.randomBytes(32) },
      });
      const wrongKeyCheck = await verifyAuditChain({
        db: auditPool,
        keyring: wrongKeyring,
      });
      expect(wrongKeyCheck.ok).toBe(false);
      expect(wrongKeyCheck.error).toMatch(/signature invalid/i);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("blocks dot-segment path-normalization bypasses, hardens get-totp-uri & reauthenticate (CSRF, length cap, 429), supports KEK v1->v2 rotation, isolates concurrent audit snapshots, and propagates databaseUrl", async () => {
    // Finding 2a: Better Auth sub-derived secret MUST NOT reuse raw auth_bootstrap AES-GCM key bytes
    const k1 = crypto.randomBytes(32);
    const k2 = crypto.randomBytes(32);
    const rawAuthDomainHex = deriveDomainKey(k1, "auth_bootstrap", 1).toString(
      "hex",
    );
    const derivedBaSecretV1 = deriveBetterAuthSubSecret(k1, 1);
    expect(derivedBaSecretV1).not.toBe(rawAuthDomainHex);
    expect(derivedBaSecretV1.length).toBe(64);

    // Finding 2b: KEK active-version rotation v1 -> v2 preserves TOTP & backup code verification
    const keyringV1 = createKeyring({
      activeVersion: 1,
      keys: { 1: k1 },
    });
    const keyringV2 = createKeyring({
      activeVersion: 2,
      keys: { 1: k1, 2: k2 },
    });

    const appV1 = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions({ keyring: keyringV1 }),
    });

    const email = `rot-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Tr3s0rium!Rot-${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();
    let userId = "";
    let totpURI = "";
    let backupCodes: string[] = [];

    try {
      const signUpRes = await appV1.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        payload: { name: "Rotation User", email, password },
      });
      expect(signUpRes.statusCode).toBe(200);
      jar.absorb(extractSetCookies(signUpRes.headers));
      userId = (signUpRes.json() as { user: { id: string } }).user.id;

      // Enable & confirm TOTP under KEK v1
      const enableRes = await appV1.inject({
        method: "POST",
        url: "/api/auth/two-factor/enable",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { password },
      });
      expect(enableRes.statusCode).toBe(200);
      const enableBody = enableRes.json() as {
        totpURI: string;
        backupCodes: string[];
      };
      totpURI = enableBody.totpURI;
      backupCodes = enableBody.backupCodes;

      const confirmRes = await appV1.inject({
        method: "POST",
        url: "/api/auth/two-factor/verify-totp",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { code: generateTotpFromUri(totpURI) },
      });
      expect(confirmRes.statusCode).toBe(200);
      jar.absorb(extractSetCookies(confirmRes.headers));

      // Finding 3: /two-factor/get-totp-uri requires fresh session (403 stale) & valid password (401) and is audited
      const wrongPwUri = await appV1.inject({
        method: "POST",
        url: "/api/auth/two-factor/get-totp-uri",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { password: "WrongPassword123!" },
      });
      expect(wrongPwUri.statusCode).toBe(401);

      const okUri = await appV1.inject({
        method: "POST",
        url: "/api/auth/two-factor/get-totp-uri",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { password },
      });
      expect(okUri.statusCode).toBe(200);
      expect((okUri.json() as { totpURI: string }).totpURI).toMatch(
        /^otpauth:\/\/totp\//,
      );

      const uriAuditRes = await auditPool.query<{ action: string; result: string }>(
        "SELECT action, result FROM public.audit_events WHERE actor_user_id = $1::uuid AND action = 'auth.mfa.totp_uri_view' ORDER BY seq ASC",
        [userId],
      );
      expect(uriAuditRes.rows).toEqual([
        { action: "auth.mfa.totp_uri_view", result: "denied" },
        { action: "auth.mfa.totp_uri_view", result: "success" },
      ]);

      // Backdate session to stale -> test Findings 1, 3, and 4!
      await adminPool.query(
        'UPDATE auth."session" SET "createdAt" = now() - interval \'2 hours\' WHERE "userId" = $1::uuid',
        [userId],
      );

      // Finding 3: stale session on /two-factor/get-totp-uri -> 403
      const staleGetUri = await appV1.inject({
        method: "POST",
        url: "/api/auth/two-factor/get-totp-uri",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { password },
      });
      expect(staleGetUri.statusCode).toBe(403);

      // Finding 1: Dot-segment & encoded-path traversal bypasses sent over a REAL raw HTTP socket
      // (so client/inject URL parsers cannot pre-collapse dot-segments) MUST be rejected with 400 and NEVER execute
      await appV1.listen({ host: "127.0.0.1", port: 0 });
      const addr = appV1.server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Expected bound TCP address for raw wire traversal test");
      }
      const sendRawPost = async (
        rawPath: string,
        headers: Record<string, string>,
        bodyObj: Record<string, unknown>,
      ): Promise<{ statusCode: number; body: string }> =>
        await new Promise((resolve, reject) => {
          const payload = JSON.stringify(bodyObj);
          const req = http.request(
            {
              host: "127.0.0.1",
              port: addr.port,
              method: "POST",
              path: rawPath,
              headers: {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(payload)),
                ...headers,
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () =>
                resolve({
                  statusCode: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString("utf8"),
                }),
              );
            },
          );
          req.on("error", reject);
          req.write(payload);
          req.end();
        });

      for (const bypassUrl of [
        "/api/auth/./passkey/delete-passkey",
        "/api/auth/x/../two-factor/disable",
        "/api/auth/%2e/two-factor/disable",
        "/api/auth/two-factor%2fdisable",
        "/api/auth//two-factor/disable",
        "/api/auth/./sign-in/email",
        "/api/auth/./passkey/verify-authentication",
      ]) {
        const res = await sendRawPost(
          bypassUrl,
          {
            origin: ORIGIN,
            cookie: jar.header(),
          },
          { password, id: crypto.randomUUID() },
        );
        expect(res.statusCode, `bypass rejected for ${bypassUrl}`).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({ code: "INVALID_PATH" });
      }

      // Confirm 2FA was NOT disabled by any traversal attempt
      const userCheck = await adminPool.query<{ twoFactorEnabled: boolean }>(
        'SELECT "twoFactorEnabled" FROM auth."user" WHERE id = $1::uuid',
        [userId],
      );
      expect(userCheck.rows[0]?.twoFactorEnabled).toBe(true);

      // Confirm traversal attempts were audited as auth.path.denied
      const pathDeniedRes = await auditPool.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM public.audit_events WHERE action = 'auth.path.denied' AND result = 'denied'",
      );
      expect(Number(pathDeniedRes.rows[0]?.cnt)).toBeGreaterThanOrEqual(7);

      // Finding 4a: Cookie-bearing mutating requests without Origin AND without Referer -> 403 on API security route, 401 on /api/auth/*
      const reauthCsrf2 = jar.get("tresorium.csrf_token") ?? "";
      expect(reauthCsrf2).toBeTruthy();

      const missingOriginReauth = await appV1.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          cookie: jar.header(),
          "x-csrf-token": reauthCsrf2,
          "content-type": "application/json",
        },
        payload: { password },
      });
      expect(missingOriginReauth.statusCode).toBe(403);
      expect(missingOriginReauth.json()).toMatchObject({
        code: "INVALID_ORIGIN",
      });

      const missingOriginDisable = await appV1.inject({
        method: "POST",
        url: "/api/auth/two-factor/disable",
        headers: {
          cookie: jar.header(),
          "content-type": "application/json",
        },
        payload: { password },
      });
      expect(missingOriginDisable.statusCode).toBe(401);
      expect(missingOriginDisable.json()).toMatchObject({
        code: "INVALID_ORIGIN",
      });

      // Finding 4b: Oversized password (>128 chars) rejected immediately with 401
      const oversizedPwRes = await appV1.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": reauthCsrf2,
          "content-type": "application/json",
        },
        payload: { password: "A".repeat(129) },
      });
      expect(oversizedPwRes.statusCode).toBe(401);

      // Finding 4c: Per-user PG-backed rate limit on /api/security/reauthenticate -> 429 after 5 failed attempts
      // (oversizedPwRes already counted as attempt #1; 4 more wrong passwords reach limit 5, then 6th -> 429)
      for (let i = 0; i < 4; i++) {
        const failRes = await appV1.inject({
          method: "POST",
          url: "/api/security/reauthenticate",
          headers: {
            origin: ORIGIN,
            cookie: jar.header(),
            "x-csrf-token": reauthCsrf2,
            "content-type": "application/json",
          },
          payload: { password: `WrongPass-${i}` },
        });
        expect(failRes.statusCode).toBe(401);
      }

      const rateLimitedRes = await appV1.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: jar.header(),
          "x-csrf-token": reauthCsrf2,
          "content-type": "application/json",
        },
        payload: { password },
      });
      expect(rateLimitedRes.statusCode).toBe(429);
      expect(rateLimitedRes.headers["retry-after"]).toBeTruthy();
      expect(rateLimitedRes.json()).toMatchObject({
        code: "TOO_MANY_REQUESTS",
      });
    } finally {
      await appV1.close();
    }

    // Boot server V2 with rotated KEK activeVersion=2 (retaining v1 in keyring)
    const appV2 = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions({ keyring: keyringV2 }),
    });

    try {
      // Existing v1 user signs in with password + TOTP on v2 server
      const v2ChallengeJar = new CookieJar();
      const signInRes = await appV2.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        payload: { email, password },
      });
      expect(signInRes.statusCode).toBe(200);
      expect(signInRes.json()).toMatchObject({ twoFactorRedirect: true });
      v2ChallengeJar.absorb(extractSetCookies(signInRes.headers));

      const verifyV1TotpOnV2 = await appV2.inject({
        method: "POST",
        url: "/api/auth/two-factor/verify-totp",
        headers: {
          origin: ORIGIN,
          cookie: v2ChallengeJar.header(),
          "content-type": "application/json",
        },
        payload: { code: generateTotpFromUri(totpURI) },
      });
      expect(verifyV1TotpOnV2.statusCode).toBe(200);
      v2ChallengeJar.absorb(extractSetCookies(verifyV1TotpOnV2.headers));

      const meV2 = await appV2.inject({
        method: "GET",
        url: "/api/me",
        headers: { cookie: v2ChallengeJar.header() },
      });
      expect(meV2.statusCode).toBe(200);
      expect(meV2.json()).toEqual({ userId, authenticated: true });

      // Existing v1 backup code also verifies cleanly on v2 server
      const v2RecJar = new CookieJar();
      const signInRec = await appV2.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        payload: { email, password },
      });
      expect(signInRec.statusCode).toBe(200);
      v2RecJar.absorb(extractSetCookies(signInRec.headers));

      const verifyV1BackupOnV2 = await appV2.inject({
        method: "POST",
        url: "/api/auth/two-factor/verify-backup-code",
        headers: {
          origin: ORIGIN,
          cookie: v2RecJar.header(),
          "content-type": "application/json",
        },
        payload: { code: backupCodes[0]! },
      });
      expect(verifyV1BackupOnV2.statusCode).toBe(200);
    } finally {
      await appV2.close();
    }

    // Finding 5: verifyAuditChain() under REPEATABLE READ READ ONLY has zero snapshot-skew false positives under concurrent writes
    const concurrentVerifications = await Promise.all([
      (async () => {
        for (let i = 0; i < 8; i++) {
          await audit(
            {
              actor: userId,
              action: "bank.sync_run",
              result: "success",
              ip: "127.0.0.1",
              userAgent: "ConcurrentWriter/1.0",
              at: new Date().toISOString(),
            },
            { db: auditPool },
          );
          if (i % 3 === 0) {
            await createAuditCheckpoint({ db: auditPool, keyring });
          }
        }
      })(),
      verifyAuditChain({ db: auditPool, keyring }),
      verifyAuditChain({ db: auditPool, keyring }),
      verifyAuditChain({ db: auditPool, keyring }),
    ]);
    for (const check of concurrentVerifications.slice(1)) {
      const res = check as Awaited<ReturnType<typeof verifyAuditChain>>;
      expect(res.error).toBeUndefined();
      expect(res.ok).toBe(true);
    }

    // Finding 6: buildServer({ databaseUrl }) propagates databaseUrl cleanly to auth, bootstrap, and audit without env vars
    const envKeys = [
      "DATABASE_URL",
      "DATABASE_URL_FILE",
      "AUTH_DATABASE_URL",
      "AUTH_DATABASE_URL_FILE",
      "BOOTSTRAP_DATABASE_URL",
      "BOOTSTRAP_DATABASE_URL_FILE",
      "AUDIT_DATABASE_URL",
      "AUDIT_DATABASE_URL_FILE",
      "PGHOST",
    ] as const;
    const savedEnv = new Map<string, string | undefined>();
    for (const k of envKeys) {
      savedEnv.set(k, process.env[k]);
      delete process.env[k];
    }

    try {
      const urlOnlyApp = await buildServer({
        logger: false,
        staticDir: false,
        databaseUrl: db.connectionString,
        verifyMigrations: false,
        authOptions: {
          baseURL: ORIGIN,
          trustedOrigins: [ORIGIN],
          rpID: RP_ID,
          keyring,
        },
      });
      try {
        const urlEmail = `urlonly-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
        const urlSignUp = await urlOnlyApp.inject({
          method: "POST",
          url: "/api/auth/sign-up/email",
          headers: {
            origin: ORIGIN,
            "content-type": "application/json",
          },
          payload: {
            name: "URL Propagated User",
            email: urlEmail,
            password: `UrlProp!Pass-${crypto.randomBytes(4).toString("hex")}`,
          },
        });
        expect(urlSignUp.statusCode).toBe(200);
        const urlUserId = (urlSignUp.json() as { user: { id: string } }).user
          .id;

        const memRes = await adminPool.query<{ role: string }>(
          "SELECT role FROM public.memberships WHERE user_id = $1::uuid AND status = 'active'",
          [urlUserId],
        );
        expect(memRes.rows).toHaveLength(1);
        expect(memRes.rows[0]?.role).toBe("owner");

        const audRes = await auditPool.query<{ action: string }>(
          "SELECT action FROM public.audit_events WHERE actor_user_id = $1::uuid AND action = 'auth.sign_up'",
          [urlUserId],
        );
        expect(audRes.rows).toHaveLength(1);
      } finally {
        await urlOnlyApp.close();
      }
    } finally {
      for (const [k, v] of savedEnv.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 60_000);
});
