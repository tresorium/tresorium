import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { migrate } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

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
    throw new Error(`Missing secret in totpURI: ${totpUri}`);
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

test.describe.serial("M1-05 · Passkey WebAuthn & TOTP 2FA E2E", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let baseUrl: string;

  test.beforeAll(async () => {
    test.setTimeout(90_000);
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    const authPool = db.createPool(authUrl);
    const bootstrapPool = db.createPool(bootstrapUrl);
    const auditPool = db.createPool(auditUrl);
    const appPool = db.createPool(appUrl);

    const keyring = createKeyring({
      activeVersion: 1,
      keys: {
        1: crypto.randomBytes(32),
      },
      authKey: crypto.randomBytes(32),
    });

    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../..",
    );
    const staticDir = path.join(repoRoot, "apps/web/dist");

    // Pick a free ephemeral port first by listening on port 0, then bind auth to http://localhost:<port>
    const net = await import("node:net");
    const freePort = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (!addr || typeof addr === "string") {
          srv.close(() => reject(new Error("Could not find free port")));
          return;
        }
        const port = addr.port;
        srv.close((err) => (err ? reject(err) : resolve(port)));
      });
    });

    baseUrl = `http://localhost:${freePort}`;

    app = await buildServer({
      logger: false,
      staticDir,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      authOptions: {
        baseURL: baseUrl,
        trustedOrigins: [baseUrl],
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

    await app.listen({ host: "127.0.0.1", port: freePort });
  });

  test.afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  });

  async function openSecurityViaNav(
    page: import("@playwright/test").Page,
  ): Promise<void> {
    await expect(page.getByTestId("app-shell")).toBeVisible();
    await expect(page.getByTestId("app-loading-state")).toHaveCount(0);
    const secBtn = page.getByTestId("nav-security");
    const moreToggle = page.getByTestId("nav-group-toggle-more");
    await expect(secBtn.or(moreToggle).first()).toBeVisible();
    if (
      !(await secBtn.isVisible()) &&
      (await moreToggle.getAttribute("aria-expanded")) === "false"
    ) {
      await moreToggle.click();
    }
    await secBtn.click();
  }

  test("registers and authenticates a passkey on a CDP virtual WebAuthn authenticator", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();

    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const { authenticatorId } = await cdp.send(
      "WebAuthn.addVirtualAuthenticator",
      {
        options: {
          protocol: "ctap2",
          transport: "internal",
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
        },
      },
    );

    const email = `passkey-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `P@sskeyE2E-${crypto.randomBytes(6).toString("hex")}`;

    try {
      await page.goto(`${baseUrl}/security`);

      // Register user account
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Passkey User");
      await page.getByTestId("signup-email").fill(email);
      await page.getByTestId("signup-password").fill(password);
      await page.getByTestId("signup-submit").click();

      await expect(page.getByTestId("session-status")).toHaveText(
        "Authenticated",
      );
      const userId = (
        await page.getByTestId("authenticated-user-id").textContent()
      )?.trim();
      expect(userId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );

      // Register passkey via UI on the virtual authenticator
      await page.getByTestId("passkey-name-input").fill("E2E Virtual Key");
      await page.getByTestId("register-passkey-btn").click();

      await expect(page.getByTestId("passkeys-list")).toContainText(
        "E2E Virtual Key",
      );

      // Verify virtual authenticator now holds a resident credential
      const { credentials } = await cdp.send("WebAuthn.getCredentials", {
        authenticatorId,
      });
      expect(credentials.length).toBe(1);

      // Sign out and confirm protected /api/me returns 401
      await page.getByTestId("signout-btn").click();
      await expect(page.getByTestId("passkey-signin-btn")).toBeVisible();
      const signedOutStatus = await page.evaluate(async () => {
        const res = await fetch("/api/me", { credentials: "include" });
        return res.status;
      });
      expect(signedOutStatus).toBe(401);

      // Sign back in using ONLY the passkey (no password entered!)
      await page.getByTestId("passkey-signin-btn").click();
      await openSecurityViaNav(page);

      await expect(page.getByTestId("session-status")).toHaveText(
        "Authenticated",
      );
      await expect(page.getByTestId("authenticated-user-id")).toHaveText(
        userId!,
      );
      await expect(page.getByTestId("passkeys-list")).toContainText(
        "E2E Virtual Key",
      );

      const signedInStatus = await page.evaluate(async () => {
        const res = await fetch("/api/me", { credentials: "include" });
        return res.status;
      });
      expect(signedInStatus).toBe(200);
    } finally {
      await cdp
        .send("WebAuthn.removeVirtualAuthenticator", { authenticatorId })
        .catch(() => undefined);
      await context.close();
    }
  });

  test("enforces TOTP and single-use recovery codes for a separate password user", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();

    const email = `totp-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `T0tpUserE2E-${crypto.randomBytes(6).toString("hex")}`;

    try {
      await page.goto(`${baseUrl}/security`);

      // Create separate password-based user
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Password TOTP User");
      await page.getByTestId("signup-email").fill(email);
      await page.getByTestId("signup-password").fill(password);
      await page.getByTestId("signup-submit").click();

      await expect(page.getByTestId("session-status")).toHaveText(
        "Authenticated",
      );
      const userId = (
        await page.getByTestId("authenticated-user-id").textContent()
      )?.trim();
      expect(userId).toBeTruthy();

      // Enable TOTP 2FA in UI
      await page.getByTestId("totp-enable-password").fill(password);
      await page.getByTestId("enable-totp-btn").click();

      const totpUriEl = page.getByTestId("totp-uri");
      await expect(totpUriEl).toBeVisible();
      const totpUri = (await totpUriEl.textContent())?.trim() ?? "";
      expect(totpUri).toMatch(/^otpauth:\/\/totp\//);

      const backupCodes = await page
        .getByTestId("backup-code-item")
        .allTextContents();
      expect(backupCodes.length).toBeGreaterThanOrEqual(8);
      const firstRecoveryCode = backupCodes[0]!.trim();

      // Confirm TOTP setup with generated RFC 6238 code
      const setupCode = generateTotpFromUri(totpUri);
      await page.getByTestId("totp-setup-code-input").fill(setupCode);
      await page.getByTestId("totp-setup-confirm-btn").click();

      await expect(page.getByTestId("totp-status")).toHaveText("2FA enabled");

      // Sign out
      await page.getByTestId("signout-btn").click();
      await expect(page.getByTestId("signin-email")).toBeVisible();

      // Sign in with password -> MUST require second factor; skipping TOTP -> 401!
      await page.getByTestId("signin-email").fill(email);
      await page.getByTestId("signin-password").fill(password);
      await page.getByTestId("signin-submit").click();

      await expect(page.getByTestId("two-factor-challenge")).toBeVisible();

      const skippedTotpStatus = await page.evaluate(async () => {
        const res = await fetch("/api/me", { credentials: "include" });
        return res.status;
      });
      expect(skippedTotpStatus).toBe(401);

      // Complete login with valid TOTP code
      const loginTotp = generateTotpFromUri(totpUri);
      await page.getByTestId("totp-code-input").fill(loginTotp);
      await page.getByTestId("totp-verify-submit").click();
      await openSecurityViaNav(page);

      await expect(page.getByTestId("session-status")).toHaveText(
        "Authenticated",
      );
      await expect(page.getByTestId("authenticated-user-id")).toHaveText(
        userId!,
      );

      // Sign out and test single-use recovery code flow (first use succeeds, replay fails!)
      await page.getByTestId("signout-btn").click();
      await expect(page.getByTestId("signin-email")).toBeVisible();

      await page.getByTestId("signin-email").fill(email);
      await page.getByTestId("signin-password").fill(password);
      await page.getByTestId("signin-submit").click();
      await expect(page.getByTestId("two-factor-challenge")).toBeVisible();

      await page.getByTestId("recovery-mode-btn").click();
      await page.getByTestId("recovery-code-input").fill(firstRecoveryCode);
      await page.getByTestId("recovery-verify-submit").click();
      await openSecurityViaNav(page);

      await expect(page.getByTestId("session-status")).toHaveText(
        "Authenticated",
      );

      // Sign out and attempt to replay the exact same recovery code -> must be rejected!
      await page.getByTestId("signout-btn").click();
      await expect(page.getByTestId("signin-email")).toBeVisible();

      await page.getByTestId("signin-email").fill(email);
      await page.getByTestId("signin-password").fill(password);
      await page.getByTestId("signin-submit").click();
      await expect(page.getByTestId("two-factor-challenge")).toBeVisible();

      await page.getByTestId("recovery-mode-btn").click();
      await page.getByTestId("recovery-code-input").fill(firstRecoveryCode);
      await page.getByTestId("recovery-verify-submit").click();

      await expect(page.getByTestId("security-error")).toBeVisible();
      const replayStatus = await page.evaluate(async () => {
        const res = await fetch("/api/me", { credentials: "include" });
        return res.status;
      });
      expect(replayStatus).toBe(401);
    } finally {
      await context.close();
    }
  });

  test("renders Active Devices & PAT controls with zero CSP violations, revokes remote device session, and mints/revokes a PAT", async ({
    browser,
  }) => {
    const context1 = await browser.newContext({
      viewport: { width: 1280, height: 900 },
    });
    const context2 = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page1 = await context1.newPage();
    const page2 = await context2.newPage();

    const cspViolations: string[] = [];
    const pageErrors: string[] = [];
    for (const p of [page1, page2]) {
      p.on("pageerror", (err) => pageErrors.push(err.message));
      p.on("console", (msg) => {
        if (
          msg.type() === "error" &&
          /content security policy|csp/i.test(msg.text())
        ) {
          cspViolations.push(msg.text());
        }
      });
    }

    const email = `access-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Acc3ssE2E!-${crypto.randomBytes(6).toString("hex")}`;

    try {
      await page1.goto(`${baseUrl}/security`);
      await page1.getByTestId("tab-signup").click();
      await page1.getByTestId("signup-name").fill("Access Control User");
      await page1.getByTestId("signup-email").fill(email);
      await page1.getByTestId("signup-password").fill(password);
      await page1.getByTestId("signup-submit").click();
      await expect(page1.getByTestId("session-status")).toHaveText(
        "Authenticated",
      );

      // Sign in on a second device (390px mobile viewport)
      await page2.goto(`${baseUrl}/security`);
      await page2.getByTestId("signin-email").fill(email);
      await page2.getByTestId("signin-password").fill(password);
      await page2.getByTestId("signin-submit").click();
      await expect(page2.getByTestId("session-status")).toHaveText(
        "Authenticated",
      );

      // Reload page1 and confirm 2 active sessions appear
      await page1.reload();
      await expect(page1.getByTestId("sessions-list")).toBeVisible();
      await expect(page1.getByTestId("session-item")).toHaveCount(2);
      await expect(page1.getByTestId("current-session-badge")).toHaveCount(1);

      // Revoke the non-current session from device 1
      const otherDeviceItem = page1
        .getByTestId("session-item")
        .filter({ hasNot: page1.getByTestId("current-session-badge") })
        .first();
      await otherDeviceItem.getByTestId("revoke-session-btn").click();
      await expect(page1.getByTestId("security-confirm-dialog")).toBeVisible();
      await page1.getByTestId("security-confirm-btn").click();
      await expect(page1.getByTestId("security-confirm-dialog")).toBeHidden();
      await expect(page1.getByTestId("session-item")).toHaveCount(1);

      // Device 2 MUST immediately get 401 on /api/me
      const device2Status = await page2.evaluate(async () => {
        const res = await fetch("/api/me", { credentials: "include" });
        return res.status;
      });
      expect(device2Status).toBe(401);

      // Mint a Personal Access Token via UI and verify one-time plaintext reveal + revocation
      await page1.getByTestId("pat-name-input").fill("E2E Ledger Reader");
      await page1.getByTestId("create-pat-btn").click();

      await expect(page1.getByTestId("pat-created-banner")).toBeVisible();
      const plaintextPat = (
        await page1.getByTestId("pat-plaintext-token").textContent()
      )?.trim();
      expect(plaintextPat).toMatch(/^trs_pat_/);
      await expect(page1.getByTestId("pat-list")).toContainText(
        "E2E Ledger Reader",
      );

      // Revoke the newly minted PAT via UI (with Wave 1 confirmation)
      await page1.getByTestId("revoke-pat-btn").first().click();
      await expect(page1.getByTestId("security-confirm-dialog")).toBeVisible();
      await page1.getByTestId("security-confirm-btn").click();
      await expect(page1.getByTestId("security-confirm-dialog")).toBeHidden();
      await expect(page1.getByTestId("pat-empty")).toBeVisible();

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context1.close();
      await context2.close();
    }
  });
});
