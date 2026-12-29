import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import {
  createSmtpMailer,
  type SentMailMessage,
} from "../../apps/api/src/mail.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { migrate } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const STATIC_DIR = path.join(REPO_ROOT, "apps/web/dist");

async function findFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not find free port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function createMockSmtpMailer() {
  const sent: SentMailMessage[] = [];
  const mailer = createSmtpMailer({
    from: "Tresorium <no-reply@tresorium.test>",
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
  });
  return { mailer, sent };
}

function extractVerifyUrlFromMail(mail: SentMailMessage): string {
  const match =
    /https?:\/\/[^\s"'<>]+\/api\/auth\/verify-email\?[^\s"'<>]+/.exec(
      mail.text,
    );
  if (!match?.[0]) {
    throw new Error(`Verification URL not found in mail text: ${mail.text}`);
  }
  return match[0];
}

function extractResetUrlFromMail(mail: SentMailMessage): string {
  const match =
    /https?:\/\/[^\s"'<>]+\/api\/auth\/reset-password\/[^\s"'<>]+/.exec(
      mail.text,
    );
  if (!match?.[0]) {
    throw new Error(`Reset URL not found in mail text: ${mail.text}`);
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

function attachPageGuards(page: Page): {
  consoleErrors: string[];
  pageErrors: string[];
  cspViolations: string[];
  setExpectUnauthenticatedProbe: (expected: boolean) => void;
} {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const cspViolations: string[] = [];
  let expectUnauthProbe = true;

  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      const locUrl = msg.location()?.url ?? "";
      if (/content security policy|csp|refused to/i.test(text)) {
        cspViolations.push(text);
      }
      const isExpectedPreAuthProbe =
        expectUnauthProbe &&
        /status of 401 \(Unauthorized\)/i.test(text) &&
        locUrl.endsWith("/api/me");
      if (!isExpectedPreAuthProbe) {
        consoleErrors.push(locUrl ? `${text} (${locUrl})` : text);
      }
    }
  });

  return {
    consoleErrors,
    pageErrors,
    cspViolations,
    setExpectUnauthenticatedProbe: (expected: boolean) => {
      expectUnauthProbe = expected;
    },
  };
}

async function assertZeroBrowserStorage(page: Page): Promise<void> {
  const sizes = await page.evaluate(() => {
    const win = globalThis as unknown as {
      localStorage: { length: number };
      sessionStorage: { length: number };
    };
    return {
      local: win.localStorage.length,
      session: win.sessionStorage.length,
    };
  });
  expect(sizes.local).toBe(0);
  expect(sizes.session).toBe(0);
}

async function openSecurityViaNav(page: Page): Promise<void> {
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

test.describe("M4-01 Task 7 · Neutral Cloud Auth, Status Banner & Account Deletion UI", () => {
  test.describe.serial("Default Self-Host Mode (zero Cloud clutter)", () => {
    let db: TestDatabase;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let baseUrl: string;

    test.beforeAll(async () => {
      test.setTimeout(90_000);
      db = await createTestDatabase();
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
      const appPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_app"]),
      );
      const keyring = createKeyring({
        activeVersion: 1,
        keys: { 1: crypto.randomBytes(32) },
        authKey: crypto.randomBytes(32),
      });

      const freePort = await findFreePort();
      baseUrl = `http://localhost:${freePort}`;

      app = await buildServer({
        logger: false,
        staticDir: STATIC_DIR,
        pool: appPool,
        verifyMigrations: false,
        rateLimit: false,
        entitlementsMode: "self_host",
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
          mailer: null,
          requireEmailVerification: false,
          turnstileSiteKey: null,
          turnstileSecretKey: null,
          termsUrl: null,
          privacyUrl: null,
          updatesOptInEnabled: false,
          entitlementsMode: "self_host",
        },
      });
      await app.listen({ host: "127.0.0.1", port: freePort });
    });

    test.afterAll(async () => {
      await app?.close();
      await db?.cleanup();
    });

    test("renders zero Terms, Turnstile, Forgot-password, trial card, or grace banner in self-host mode", async ({
      browser,
    }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const guards = attachPageGuards(page);

      const email = `selfhost-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const password = `SelfHost!${crypto.randomBytes(6).toString("hex")}`;

      try {
        await page.goto(`${baseUrl}/security`);
        await expect(page.getByTestId("signin-email")).toBeVisible();
        await expect(page.getByTestId("forgot-password-btn")).toHaveCount(0);

        await page.getByTestId("tab-signup").click();
        await expect(page.getByTestId("signup-terms-checkbox")).toHaveCount(0);
        await expect(page.getByTestId("signup-updates-checkbox")).toHaveCount(0);
        await expect(page.getByTestId("turnstile-widget")).toHaveCount(0);

        await page.getByTestId("signup-name").fill("Self Host User");
        await page.getByTestId("signup-email").fill(email);
        await page.getByTestId("signup-password").fill(password);
        await page.getByTestId("signup-submit").click();

        await expect(page.getByTestId("session-status")).toHaveText(
          "Authenticated",
        );
        guards.setExpectUnauthenticatedProbe(false);
        await expect(page.getByTestId("account-entitlement-card")).toHaveCount(
          0,
        );
        await expect(page.getByTestId("account-status-banner")).toHaveCount(0);

        await assertZeroBrowserStorage(page);
        expect(guards.cspViolations).toEqual([]);
        expect(guards.pageErrors).toEqual([]);
        expect(guards.consoleErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });

    test("sanitizes unsafe javascript: / data: legal URLs in auth-capabilities and renders plain text without unsafe href", async ({
      browser,
    }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const guards = attachPageGuards(page);

      await page.route("**/api/v1/public/auth-capabilities", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            passwordResetEnabled: false,
            emailVerificationRequired: false,
            turnstileSiteKey: null,
            termsUrl: "javascript:alert(1)",
            termsVersion: "v1",
            privacyUrl: "data:text/html,<script>alert(1)</script>",
            updatesOptInEnabled: false,
          }),
        });
      });

      try {
        await page.goto(`${baseUrl}/security`);
        await page.getByTestId("tab-signup").click();
        await expect(page.getByTestId("signup-terms-checkbox")).toBeVisible();

        const unsafeAnchors = await page.locator("a[href]").evaluateAll((els) =>
          els
            .map(
              (el) =>
                (
                  el as unknown as {
                    getAttribute(name: string): string | null;
                  }
                ).getAttribute("href") ?? "",
            )
            .filter((href) =>
              /^(?:javascript|data|vbscript):/i.test(href.trim()),
            ),
        );
        expect(unsafeAnchors).toEqual([]);
        await expect(page.locator("#auth-panel-signup a")).toHaveCount(0);

        await assertZeroBrowserStorage(page);
        expect(guards.cspViolations).toEqual([]);
        expect(guards.pageErrors).toEqual([]);
        expect(guards.consoleErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });
  });

  test.describe.serial("Cloud Early Access Mode (Turnstile, Terms, Verification, Reset, Status, Grace Export, GDPR Delete)", () => {
    let db: TestDatabase;
    let adminPool: ReturnType<TestDatabase["createPool"]>;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let baseUrl: string;
    const mockMail = createMockSmtpMailer();
    const userEmail = `cloud-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const initialPassword = `CloudInit!${crypto.randomBytes(6).toString("hex")}`;
    const resetPassword = `CloudReset!${crypto.randomBytes(6).toString("hex")}`;

    test.beforeAll(async () => {
      test.setTimeout(90_000);
      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      adminPool = db.createPool(db.connectionString);

      const authPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_auth"]),
      );
      const bootstrapPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
      );
      const auditPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_audit"]),
      );
      const appPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_app"]),
      );
      const keyring = createKeyring({
        activeVersion: 1,
        keys: { 1: crypto.randomBytes(32) },
        authKey: crypto.randomBytes(32),
      });

      const freePort = await findFreePort();
      baseUrl = `http://localhost:${freePort}`;

      const turnstileFetch: typeof fetch = async (_input, init) => {
        const bodyText =
          typeof init?.body === "string"
            ? init.body
            : init?.body instanceof URLSearchParams
              ? init.body.toString()
              : "";
        const params = new URLSearchParams(bodyText);
        const token = params.get("response");
        return new Response(
          JSON.stringify({
            success: token === "mock-e2e-turnstile-token",
            hostname: "localhost",
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      };

      app = await buildServer({
        logger: false,
        staticDir: STATIC_DIR,
        pool: appPool,
        verifyMigrations: false,
        rateLimit: false,
        entitlementsMode: "local_grants",
        turnstileSiteKey: "1x00000000000000000000AA",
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
          mailer: mockMail.mailer,
          requireEmailVerification: true,
          turnstileSiteKey: "1x00000000000000000000AA",
          turnstileSecretKey: "1x0000000000000000000000000000000AA",
          turnstileFetch,
          termsUrl: "https://tresorium.org/terms/",
          termsVersion: "2026-12-28",
          privacyUrl: "https://tresorium.org/privacy/",
          updatesOptInEnabled: true,
          entitlementsMode: "local_grants",
        },
      });
      await app.listen({ host: "127.0.0.1", port: freePort });
    });

    test.afterAll(async () => {
      await app?.close();
      await db?.cleanup();
    });

    test("requires Terms + Turnstile on signup, shows verification-pending with resend, and displays Settings trial/storage card after verification", async ({
      browser,
    }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const guards = attachPageGuards(page);

      let turnstileScriptLoaded = false;
      await page.route(
        "https://challenges.cloudflare.com/turnstile/v0/api.js*",
        async (route) => {
          turnstileScriptLoaded = true;
          await route.fulfill({
            status: 200,
            contentType: "application/javascript; charset=utf-8",
            body: `
              window.turnstile = {
                render(el, opts) {
                  if (el) el.setAttribute("data-turnstile-rendered", "1");
                  if (opts && typeof opts.callback === "function") {
                    setTimeout(() => opts.callback("mock-e2e-turnstile-token"), 10);
                  }
                  return "mock-widget-1";
                },
                reset() {},
                remove() {}
              };
            `,
          });
        },
      );

      try {
        await page.goto(`${baseUrl}/security`);
        await expect(page.getByTestId("forgot-password-btn")).toBeVisible();

        await page.getByTestId("tab-signup").click();
        await expect(page.getByTestId("signup-terms-checkbox")).toBeVisible();
        await expect(page.getByTestId("signup-updates-checkbox")).toBeVisible();
        await expect(
          page.getByTestId("signup-updates-checkbox"),
        ).not.toBeChecked();
        await expect(page.getByTestId("turnstile-widget")).toBeVisible();
        await expect
          .poll(() => turnstileScriptLoaded, { timeout: 5_000 })
          .toBe(true);
        await expect(page.getByTestId("turnstile-widget")).toHaveAttribute(
          "data-turnstile-rendered",
          "1",
        );

        // Attempting signup without checking Terms must be blocked
        await page.getByTestId("signup-name").fill("Cloud Early User");
        await page.getByTestId("signup-email").fill(userEmail);
        await page.getByTestId("signup-password").fill(initialPassword);
        await page.getByTestId("signup-submit").click();
        await expect(page.getByTestId("verification-pending")).toHaveCount(0);
        expect(mockMail.sent.length).toBe(0);

        // Check Terms and submit -> transitions cleanly to verification-pending screen
        await page.getByTestId("signup-terms-checkbox").check();
        await page.getByTestId("signup-submit").click();

        await expect(page.getByTestId("verification-pending")).toBeVisible();
        await expect(page.getByTestId("verification-pending")).toContainText(
          userEmail,
        );
        await expect.poll(() => mockMail.sent.length).toBe(1);

        // Resend verification email button works
        await page.getByTestId("resend-verification-btn").click();
        await expect(page.getByTestId("security-status")).toBeVisible();
        await expect.poll(() => mockMail.sent.length).toBe(2);

        // Open emailed verification link -> activates account and auto-signs in
        const verifyUrl = extractVerifyUrlFromMail(
          mockMail.sent[mockMail.sent.length - 1]!,
        );
        await page.goto(verifyUrl);
        await openSecurityViaNav(page);

        await expect(page.getByTestId("session-status")).toHaveText(
          "Authenticated",
        );
        guards.setExpectUnauthenticatedProbe(false);
        // Active 90d trial (>14d remaining) shows ZERO top banner, but shows Settings status card
        await expect(page.getByTestId("account-status-banner")).toHaveCount(0);
        const entitlementCard = page.getByTestId("account-entitlement-card");
        await expect(entitlementCard).toBeVisible();
        await expect(
          page.getByTestId("account-storage-meter"),
        ).toContainText(/MB\s*\/\s*500\s*MB/);

        // Verify progress element has zero inline style attribute (strict CSP hygiene)
        const progressStyleAttr = await entitlementCard
          .locator("progress")
          .getAttribute("style");
        expect(progressStyleAttr).toBeNull();

        // Delete Account confirmation dialog opens with 1-click ZIP export reminder
        await page.getByTestId("open-delete-account-btn").click();
        await expect(page.getByTestId("delete-account-dialog")).toBeVisible();
        await expect(
          page.getByTestId("delete-account-export-btn"),
        ).toBeVisible();
        await page.getByTestId("delete-account-cancel-btn").click();
        await expect(page.getByTestId("delete-account-dialog")).toBeHidden();

        await assertZeroBrowserStorage(page);
        expect(guards.cspViolations).toEqual([]);
        expect(guards.pageErrors).toEqual([]);
        expect(guards.consoleErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });

    test("supports Forgot Password & Reset Password via actual emailed /api/auth/reset-password/<token> redirect and clears token from location", async ({
      browser,
    }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const guards = attachPageGuards(page);

      try {
        const sentBefore = mockMail.sent.length;
        await page.goto(`${baseUrl}/security`);
        await page.getByTestId("forgot-password-btn").click();
        await expect(page.getByTestId("forgot-email-input")).toBeVisible();
        await page.getByTestId("forgot-email-input").fill(userEmail);
        await page.getByTestId("forgot-submit-btn").click();
        await expect(page.getByTestId("security-status")).toBeVisible();
        await expect.poll(() => mockMail.sent.length).toBe(sentBefore + 1);

        const resetMail = mockMail.sent[mockMail.sent.length - 1]!;
        const resetUrl = extractResetUrlFromMail(resetMail);
        const resetToken = extractResetTokenFromMail(resetMail);

        // I8: Navigate to the ACTUAL emailed Better Auth reset URL and follow the real redirect to the SPA
        await page.goto(resetUrl);
        await expect(page.getByTestId("reset-password-form")).toBeVisible();
        // Token must be scrubbed from URL via history.replaceState on commit
        await expect.poll(() => page.url()).not.toContain(resetToken);

        await page.getByTestId("reset-new-password").fill(resetPassword);
        await page.getByTestId("reset-confirm-password").fill(resetPassword);
        await page.getByTestId("reset-password-submit").click();

        await expect(page.getByTestId("security-status")).toBeVisible();
        await expect(page.getByTestId("signin-email")).toBeVisible();

        // Sign in using the newly reset password
        await page.getByTestId("signin-email").fill(userEmail);
        await page.getByTestId("signin-password").fill(resetPassword);
        await page.getByTestId("signin-submit").click();
        await expect(page.getByTestId("app-shell")).toBeVisible();

        await assertZeroBrowserStorage(page);
        expect(guards.cspViolations).toEqual([]);
        expect(guards.pageErrors).toEqual([]);
        expect(guards.consoleErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });

    test("renders expiring-soon banner (<=14d), read-only grace banner with working ZIP export, and completes GDPR self-delete", async ({
      browser,
    }) => {
      // First set account grant to expire in 10 days -> gentle expiring-soon top notice appears
      await adminPool.query(
        `UPDATE public.account_entitlements ae
         SET status = 'active',
             expires_at = now() + interval '10 days',
             grace_until = now() + interval '70 days',
             revision = ae.revision + 1
         FROM auth."user" u
         WHERE u.id = ae.owner_user_id
           AND lower(u.email) = lower($1::text)`,
        [userEmail],
      );

      const context = await browser.newContext({ acceptDownloads: true });
      const page = await context.newPage();
      const guards = attachPageGuards(page);

      try {
        await page.goto(`${baseUrl}/security`);
        await page.getByTestId("signin-email").fill(userEmail);
        await page.getByTestId("signin-password").fill(resetPassword);
        await page.getByTestId("signin-submit").click();
        await expect(page.getByTestId("app-shell")).toBeVisible();
        guards.setExpectUnauthenticatedProbe(false);

        const banner = page.getByTestId("account-status-banner");
        await expect(banner).toBeVisible();
        await expect(banner).toContainText(/expires on/i);

        // Now transition account grant into expired read-only grace mode and reload
        await adminPool.query(
          `UPDATE public.account_entitlements ae
           SET status = 'expired',
               expires_at = now() - interval '2 days',
               grace_until = now() + interval '58 days',
               revision = ae.revision + 1
           FROM auth."user" u
           WHERE u.id = ae.owner_user_id
             AND lower(u.email) = lower($1::text)`,
          [userEmail],
        );
        await page.reload();
        await expect(page.getByTestId("app-shell")).toBeVisible();

        // Top read-only grace banner is visible with working 1-click ZIP export link
        await expect(banner).toBeVisible();
        await expect(banner).toContainText(/read-only/i);
        const exportLink = page.getByTestId("grace-banner-export-link");
        await expect(exportLink).toBeVisible();

        const [download] = await Promise.all([
          page.waitForEvent("download"),
          exportLink.click(),
        ]);
        expect(download.suggestedFilename()).toMatch(/\.zip$/i);
        const downloadPath = await download.path();
        expect(downloadPath).toBeTruthy();
        const zipBytes = fs.readFileSync(downloadPath!);
        expect(zipBytes.byteLength).toBeGreaterThan(22);
        expect(zipBytes.subarray(0, 4).toString("binary")).toBe("PK\x03\x04");

        // Verify suspended account with null expiresAt/storageBytes still renders status card in /security
        await adminPool.query(
          `UPDATE public.account_entitlements ae
           SET status = 'suspended',
               expires_at = NULL,
               grace_until = NULL,
               max_storage_bytes = NULL,
               revision = ae.revision + 1
           FROM auth."user" u
           WHERE u.id = ae.owner_user_id
             AND lower(u.email) = lower($1::text)`,
          [userEmail],
        );
        await page.goto(`${baseUrl}/security`);
        await expect(
          page.getByTestId("account-entitlement-card"),
        ).toBeVisible();
        await expect(
          page.getByTestId("account-entitlement-status"),
        ).toHaveText("Suspended");
        await expect(page.getByTestId("account-storage-meter")).toHaveCount(0);

        // Delete account via GDPR confirmation dialog
        await page.getByTestId("open-delete-account-btn").click();
        await expect(page.getByTestId("delete-account-dialog")).toBeVisible();
        await page.getByTestId("delete-account-confirm-btn").click();

        // Returned to unauthenticated sign-in screen and /api/me is 401
        guards.setExpectUnauthenticatedProbe(true);
        await expect(page.getByTestId("signin-email")).toBeVisible();
        const meStatus = await page.evaluate(async () => {
          const res = await fetch("/api/me", { credentials: "include" });
          return res.status;
        });
        expect(meStatus).toBe(401);

        await assertZeroBrowserStorage(page);
        expect(guards.cspViolations).toEqual([]);
        expect(guards.pageErrors).toEqual([]);
        expect(guards.consoleErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });

    test("I11 + Task 7 minors: displays active/other workspace export clarity, prompts for stale-session reauth, shows 409 ownership transfer error, and completes deletion after promotion", async ({
      browser,
    }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const guards = attachPageGuards(page);

      const owner2Email = `cloud-owner2-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const owner2Pass = `OwnerTwo!${crypto.randomBytes(6).toString("hex")}`;
      const member2Email = `cloud-member2-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;

      await page.route(
        "https://challenges.cloudflare.com/turnstile/v0/api.js*",
        async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/javascript; charset=utf-8",
            body: `
              window.turnstile = {
                render(el, opts) {
                  if (el) el.setAttribute("data-turnstile-rendered", "1");
                  if (opts && typeof opts.callback === "function") {
                    setTimeout(() => opts.callback("mock-e2e-turnstile-token"), 10);
                  }
                  return "mock-widget-2";
                },
                reset() {},
                remove() {}
              };
            `,
          });
        },
      );

      try {
        const sentBefore = mockMail.sent.length;
        await page.goto(`${baseUrl}/security`);
        await page.getByTestId("tab-signup").click();
        await expect(page.getByTestId("turnstile-widget")).toHaveAttribute(
          "data-turnstile-rendered",
          "1",
        );
        await page.getByTestId("signup-name").fill("Owner Two");
        await page.getByTestId("signup-email").fill(owner2Email);
        await page.getByTestId("signup-password").fill(owner2Pass);
        await page.getByTestId("signup-terms-checkbox").check();
        await page.getByTestId("signup-submit").click();
        await expect(page.getByTestId("verification-pending")).toBeVisible();
        await expect
          .poll(() => mockMail.sent.length)
          .toBeGreaterThan(sentBefore);

        const verifyUrl = extractVerifyUrlFromMail(
          mockMail.sent[mockMail.sent.length - 1]!,
        );
        await page.goto(verifyUrl);
        await openSecurityViaNav(page);
        await expect(page.getByTestId("session-status")).toHaveText(
          "Authenticated",
        );
        guards.setExpectUnauthenticatedProbe(false);

        // Create a shared household workspace ("E2E Family Shared") via authenticated session
        const hhId = await page.evaluate(async () => {
          const csrfRes = await fetch("/api/security/csrf", {
            credentials: "include",
          });
          const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
          const createRes = await fetch("/api/v1/workspaces", {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
            },
            body: JSON.stringify({
              name: "E2E Family Shared",
              baseCurrency: "PLN",
            }),
          });
          const created = (await createRes.json()) as {
            workspace: { id: string };
          };
          return created.workspace.id;
        });

        // Add a second active member to "E2E Family Shared" in DB so owner2 is sole owner of a shared household
        const member2Id = crypto.randomUUID();
        await adminPool.query(
          `INSERT INTO auth."user" (id, name, email, "emailVerified")
           VALUES ($1::uuid, 'Household Partner', $2::text, true)`,
          [member2Id, member2Email],
        );
        await adminPool.query(
          `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
           VALUES ($1::uuid, $2::uuid, 'member', 'active', 1)`,
          [hhId, member2Id],
        );
        await adminPool.query(
          `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
           VALUES ($1::uuid, $2::uuid, 'private')
           ON CONFLICT DO NOTHING`,
          [hhId, member2Id],
        );

        // Reload /security so active workspace & workspaces list reflect both workspaces
        await page.reload();
        await expect(page.getByTestId("session-status")).toHaveText(
          "Authenticated",
        );

        // I11: Delete Account dialog displays active workspace ("E2E Family Shared") AND lists other workspace!
        await page.getByTestId("open-delete-account-btn").click();
        await expect(page.getByTestId("delete-account-dialog")).toBeVisible();
        await expect(
          page.getByTestId("delete-account-active-workspace"),
        ).toContainText("E2E Family Shared");
        await expect(
          page.getByTestId("delete-account-other-workspaces"),
        ).toContainText(/personal workspace/i);

        // Age owner2's session > freshAgeSeconds (300s) so DELETE /api/v1/account returns 403 REAUTHENTICATION_REQUIRED
        await adminPool.query(
          `UPDATE auth."session" AS s
           SET "createdAt" = now() - interval '20 minutes',
               "updatedAt" = now() - interval '20 minutes'
           FROM auth."user" AS u
           WHERE u.id = s."userId"
             AND lower(u.email) = lower($1::text)`,
          [owner2Email],
        );

        // Clicking confirm triggers inline password re-authentication prompt (403 REAUTHENTICATION_REQUIRED)
        await page.getByTestId("delete-account-confirm-btn").click();
        await expect(
          page.getByTestId("delete-account-password-input"),
        ).toBeVisible();
        await expect(page.getByTestId("delete-account-dialog")).toContainText(
          /current password/i,
        );

        // Enter correct password -> reauth succeeds & clears deleteReauthNeeded,
        // then DELETE /api/v1/account returns 409 OWNERSHIP_TRANSFER_REQUIRED!
        await page.getByTestId("delete-account-password-input").fill(owner2Pass);
        await page.getByTestId("delete-account-confirm-btn").click();
        await expect(
          page.getByTestId("delete-account-password-input"),
        ).toHaveCount(0);
        await expect(page.getByTestId("delete-account-dialog")).toContainText(
          /transfer ownership/i,
        );

        // Promote Household Partner to 'owner' via API -> now delete succeeds!
        const promoteStatus = await page.evaluate(
          async ({ workspaceId, targetUserId }) => {
            const csrfRes = await fetch("/api/security/csrf", {
              credentials: "include",
            });
            const { csrfToken } = (await csrfRes.json()) as {
              csrfToken: string;
            };
            const res = await fetch(
              `/api/v1/household/members/${targetUserId}`,
              {
                method: "PATCH",
                credentials: "include",
                headers: {
                  "content-type": "application/json",
                  "x-csrf-token": csrfToken,
                  "x-workspace-id": workspaceId,
                },
                body: JSON.stringify({ role: "owner" }),
              },
            );
            return res.status;
          },
          { workspaceId: hhId, targetUserId: member2Id },
        );
        expect(promoteStatus).toBe(200);

        // Confirm delete now succeeds cleanly (200 OK)
        await page.getByTestId("delete-account-confirm-btn").click();
        guards.setExpectUnauthenticatedProbe(true);
        await expect(page.getByTestId("signin-email")).toBeVisible();

        const meStatus = await page.evaluate(async () => {
          const res = await fetch("/api/me", { credentials: "include" });
          return res.status;
        });
        expect(meStatus).toBe(401);

        await assertZeroBrowserStorage(page);
        expect(guards.cspViolations).toEqual([]);
        expect(guards.pageErrors).toEqual([]);
        // Filter expected 403/409 network console errors from intentionally triggered reauth & ownership-transfer checks
        const unexpectedConsoleErrors = guards.consoleErrors.filter(
          (msg) =>
            !/status of (?:403 \(Forbidden\)|409 \(Conflict\))/i.test(msg),
        );
        expect(unexpectedConsoleErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });

    test("M17: offers localized retry button when Turnstile script fails to load and mounts widget on retry without page refresh", async ({
      browser,
    }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const guards = attachPageGuards(page);

      let scriptAttempts = 0;
      await page.route(
        "https://challenges.cloudflare.com/turnstile/v0/api.js*",
        async (route) => {
          scriptAttempts += 1;
          if (scriptAttempts === 1) {
            await route.abort("failed");
            return;
          }
          await route.fulfill({
            status: 200,
            contentType: "application/javascript; charset=utf-8",
            body: `
              window.turnstile = {
                render(el, opts) {
                  if (el) el.setAttribute("data-turnstile-rendered", "1");
                  if (opts && typeof opts.callback === "function") {
                    setTimeout(() => opts.callback("mock-e2e-turnstile-token"), 10);
                  }
                  return "mock-widget-retry";
                },
                reset() {},
                remove() {},
              };
            `,
          });
        },
      );

      try {
        await page.goto(`${baseUrl}/security`);
        await page.getByTestId("tab-signup").click();

        // First script load aborted -> shows error alert AND retry button
        await expect(page.getByTestId("turnstile-retry")).toBeVisible();
        expect(scriptAttempts).toBe(1);

        // Click retry -> re-injects script cleanly without page refresh and renders widget
        await page.getByTestId("turnstile-retry").click();
        await expect(
          page.locator('[data-testid="turnstile-widget"][data-turnstile-rendered="1"]'),
        ).toBeVisible();
        await expect(page.getByTestId("turnstile-retry")).toHaveCount(0);
        expect(scriptAttempts).toBe(2);

        await assertZeroBrowserStorage(page);
        expect(guards.cspViolations).toEqual([]);
        expect(guards.pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });
  });
});
