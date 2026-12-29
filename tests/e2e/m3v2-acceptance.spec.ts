import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { createDiskStorageBackend } from "../../apps/api/src/documents/store.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { migrate } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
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
}

function attachStrictCspCollectors(page: Page): {
  cspViolations: string[];
  consoleErrors: string[];
  pageErrors: string[];
  markAuthenticated: () => void;
} {
  const cspViolations: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let authenticated = false;

  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      const locUrl = msg.location()?.url ?? "";
      if (/content security policy|csp|refused to/i.test(text)) {
        cspViolations.push(text);
      }
      const isExpectedPreAuthProbe =
        !authenticated &&
        /status of 401 \(Unauthorized\)/i.test(text) &&
        locUrl.endsWith("/api/me");
      const isExpectedOfflineError = /ERR_INTERNET_DISCONNECTED|Failed to fetch/i.test(
        text,
      );
      if (!isExpectedPreAuthProbe && !isExpectedOfflineError) {
        consoleErrors.push(locUrl ? `${text} (${locUrl})` : text);
      }
    }
  });

  return {
    cspViolations,
    consoleErrors,
    pageErrors,
    markAuthenticated: () => {
      authenticated = true;
    },
  };
}

async function assertNoRawTranslationKeys(page: Page): Promise<void> {
  const bodyText = await page.locator("body").innerText();
  expect(bodyText).not.toMatch(
    /\b(day0|dataHealth|oki|import|cashflow|quickEntry|accounts|onboarding|dashboard|appearance|nav|modules|states|common|inbox|projects|personalLoans|contracts|assetCosts|personalInflation|portfolioPlanning|brokerSync|emergencyVault|familyAllowances|business|ai)\.[a-zA-Z0-9_.-]+\b/,
  );
}

async function assertNoHorizontalOverflow(
  page: Page,
  contextLabel: string,
): Promise<void> {
  const overflow = await page.evaluate<number>(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  );
  expect(
    overflow,
    `Horizontal overflow detected in ${contextLabel} (scrollWidth - clientWidth = ${overflow})`,
  ).toBeLessThanOrEqual(1);
}

async function switchLocale(
  page: Page,
  expectedLang: "en" | "pl",
): Promise<void> {
  const prefResp = page.waitForResponse(
    (res) =>
      res.url().includes("/api/v1/preferences") &&
      res.request().method() === "PUT" &&
      res.status() === 200,
  );
  await page.getByTestId("header-locale-toggle").click();
  await page.getByTestId(`header-locale-option-${expectedLang}`).click();
  await expect(page.locator("html")).toHaveAttribute("lang", expectedLang);
  await prefResp;
}

test.describe.serial(
  "M3v2-63 · Final Release Acceptance E2E (390px mobile, 4 menu groups, themes, keyboard, accessible tables, disabled-module export, logout & zero browser financial persistence)",
  () => {
    let db: TestDatabase;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let baseUrl: string;
    let tmpDir: string;

    test.beforeAll(async () => {
      test.setTimeout(90_000);
      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "tresorium-m3v2-accept-e2e-"),
      );

      const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
      const bootstrapUrl = await db.createRestrictedLoginUrl([
        "tresorium_bootstrap",
      ]);
      const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
      const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

      const keyring = createKeyring({
        activeVersion: 1,
        keys: { 1: crypto.randomBytes(32) },
        authKey: crypto.randomBytes(32),
      });

      const repoRoot = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../..",
      );
      const staticDir = path.join(repoRoot, "apps/web/dist");
      const freePort = await findFreePort();
      baseUrl = `http://localhost:${freePort}`;

      app = await buildServer({
        logger: false,
        staticDir,
        pool: db.createPool(appUrl),
        verifyMigrations: false,
        rateLimit: false,
        keyring,
        documentStorage: createDiskStorageBackend(path.join(tmpDir, "docs")),
        documentBufferDir: path.join(tmpDir, "buf"),
        authOptions: {
          baseURL: baseUrl,
          trustedOrigins: [baseUrl],
          rpID: "localhost",
          rpName: "Tresorium",
          authPool: db.createPool(authUrl),
          bootstrapDb: db.createPool(bootstrapUrl),
          auditDb: db.createPool(auditUrl),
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
      if (tmpDir) {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });

    test("verifies 390px mobile zero overflow, 4 menu groups, 6 themes + dark/light mode, keyboard navigation, accessible tables, export after module disable, logout & zero financial data in Cache Storage / localStorage / IndexedDB", async ({
      browser,
    }) => {
      test.setTimeout(120_000);
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        locale: "en-US",
      });
      const page = await context.newPage();
      const { cspViolations, consoleErrors, pageErrors, markAuthenticated } =
        attachStrictCspCollectors(page);

      try {
        const email = `accept-e2e-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
        const password = "ReleaseAcceptE2e!2026";
        const secretAccountName = "Accept Private Checking 9876";

        // Block any external network request from browser
        const externalBrowserRequests: string[] = [];
        await page.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (
            url.hostname !== "localhost" &&
            url.hostname !== "127.0.0.1" &&
            url.protocol !== "data:" &&
            url.protocol !== "blob:"
          ) {
            externalBrowserRequests.push(route.request().url());
            return route.abort("blockedbyclient");
          }
          return route.continue();
        });

        // 1. Sign up & onboard in EN on 390x844 mobile
        await page.goto(baseUrl);
        await page.getByTestId("tab-signup").click();
        await page.getByTestId("signup-name").fill("Release Tester");
        await page.getByTestId("signup-email").fill(email);
        await page.getByTestId("signup-password").fill(password);
        await page.getByTestId("signup-submit").click();
        await expect(page.getByTestId("onboarding-form")).toBeVisible({
          timeout: 20_000,
        });
        await page.getByTestId("onboarding-submit").click();
        await expect(page.getByTestId("dashboard-view")).toBeVisible({
          timeout: 20_000,
        });
        markAuthenticated();

        // Enable representative modules across all 4 nav groups + seed a private account & emergency item
        await page.evaluate(
          async ({ acctName }) => {
            const csrfRes = await fetch("/api/security/csrf", {
              credentials: "include",
            });
            const { csrfToken } = (await csrfRes.json()) as {
              csrfToken: string;
            };
            const modRes = await fetch("/api/v1/modules", {
              method: "PUT",
              credentials: "include",
              headers: {
                "content-type": "application/json",
                "x-csrf-token": csrfToken,
                "idempotency-key": `acc-e2e-mod-${crypto.randomUUID()}`,
              },
              body: JSON.stringify({
                enabledModules: [
                  "budgets",
                  "investments_net_worth",
                  "emergency_vault",
                  "projects",
                ],
              }),
            });
            if (!modRes.ok) {
              throw new Error(`Enable modules failed: ${modRes.status}`);
            }

            const accRes = await fetch("/api/v1/accounts", {
              method: "POST",
              credentials: "include",
              headers: {
                "content-type": "application/json",
                "x-csrf-token": csrfToken,
                "idempotency-key": `acc-e2e-acc-${crypto.randomUUID()}`,
              },
              body: JSON.stringify({
                name: acctName,
                kind: "checking",
                currency: "PLN",
                visibility: "private",
                openingBalanceMinor: "420000",
                openingBalanceOn: "2026-01-01",
                openingState: "known",
              }),
            });
            if (!accRes.ok) {
              throw new Error(`Create account failed: ${accRes.status}`);
            }

            const evRes = await fetch("/api/v1/emergency/items", {
              method: "POST",
              credentials: "include",
              headers: {
                "content-type": "application/json",
                "x-csrf-token": csrfToken,
                "idempotency-key": `acc-e2e-ev-${crypto.randomUUID()}`,
              },
              body: JSON.stringify({
                section: "banks",
                label: "Accessible Vault Table Row",
                contact: "Notary Office",
                instruction: "Contact branch manager with estate binder",
                last4: "0042",
              }),
            });
            if (!evRes.ok) {
              throw new Error(`Create emergency item failed: ${evRes.status}`);
            }
          },
          { acctName: secretAccountName },
        );

        await page.reload();
        await expect(page.getByTestId("dashboard-view")).toBeVisible({
          timeout: 15_000,
        });

        // 2. Verify Simple mode & Full mode (4 navigation groups) in mobile drawer (EN) with zero overflow
        await page.getByTestId("mobile-menu-toggle").click();
        await page.getByTestId("nav-mode-toggle").click();
        const navTextEn = (await page.locator("nav").first().innerText()).toUpperCase();
        expect(navTextEn).toContain("DAILY");
        expect(navTextEn).toContain("PLANNING");
        expect(navTextEn).toContain("WEALTH");
        expect(navTextEn).toContain("SYSTEM");
        await assertNoRawTranslationKeys(page);
        await assertNoHorizontalOverflow(page, "Mobile nav drawer (EN, 390px)");
        await page.keyboard.press("Escape");

        // 3. Verify Themes, Color Modes & Keyboard Escape via Appearance dialog
        await page.getByTestId("appearance-trigger").click();
        await expect(page.getByTestId("appearance-dialog")).toBeVisible();
        for (const themeId of [
          "cobalt",
          "swiss",
          "nordic",
          "terminal",
          "organic",
          "emerald",
        ] as const) {
          await page.getByTestId(`appearance-theme-${themeId}`).click();
          await expect(page.locator("html")).toHaveAttribute(
            "data-theme",
            themeId,
          );
        }
        await page.getByTestId("appearance-mode-dark").click();
        await expect(page.locator("html")).toHaveAttribute(
          "data-color-mode",
          "dark",
        );
        const saveThemeResp = page.waitForResponse(
          (res) =>
            res.url().includes("/api/v1/preferences") &&
            res.request().method() === "PUT" &&
            res.status() === 200,
        );
        await page.getByTestId("appearance-save").click();
        await saveThemeResp;
        await expect(page.getByTestId("appearance-dialog")).toHaveCount(0);

        // Re-open Appearance dialog and verify Escape key closes it cleanly (keyboard nav)
        await page.getByTestId("appearance-trigger").focus();
        await page.keyboard.press("Enter");
        await expect(page.getByTestId("appearance-dialog")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("appearance-dialog")).toHaveCount(0);

        // Verify Tab keyboard navigation moves focus to an interactive element
        await page.keyboard.press("Tab");
        const focusedTag = await page.evaluate<string>(
          "document.activeElement?.tagName ?? ''",
        );
        expect(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA"]).toContain(
          focusedTag,
        );

        // 4. Verify Accessible Tables on /emergency-vault & /accounts at 390px in EN and PL
        await page.goto(`${baseUrl}/emergency-vault`);
        await expect(page.getByTestId("emergency-vault-page")).toBeVisible({
          timeout: 15_000,
        });
        const vaultTable = page.getByTestId("emergency-vault-items-table");
        await expect(vaultTable).toBeVisible();
        const thCount = await vaultTable.locator("thead th").count();
        expect(thCount).toBeGreaterThanOrEqual(3);
        await assertNoRawTranslationKeys(page);
        await assertNoHorizontalOverflow(
          page,
          "Emergency Vault table (EN, 390px)",
        );

        await switchLocale(page, "pl");
        await expect(vaultTable).toBeVisible();
        await assertNoRawTranslationKeys(page);
        await assertNoHorizontalOverflow(
          page,
          "Emergency Vault table (PL, 390px)",
        );

        // Also check 1440x900 desktop viewport on /accounts + 4 Polish menu group headers
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(`${baseUrl}/accounts`);
        await expect(page.getByText(secretAccountName)).toBeVisible({
          timeout: 15_000,
        });
        const navTextPl = (await page.locator("nav").first().innerText()).toUpperCase();
        expect(navTextPl).toContain("CODZIENNE");
        expect(navTextPl).toContain("PLANOWANIE");
        expect(navTextPl).toContain("MAJĄTEK");
        expect(navTextPl).toContain("SYSTEM");
        await assertNoRawTranslationKeys(page);
        await assertNoHorizontalOverflow(page, "Accounts desktop (PL, 1440px)");

        // 5. Disable 'projects' module -> /api/v1/projects returns 403, yet /api/v1/export STILL works (200 ZIP)!
        const disableAndExportResult = await page.evaluate(async () => {
          const csrfRes = await fetch("/api/security/csrf", {
            credentials: "include",
          });
          const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
          const modRes = await fetch("/api/v1/modules", {
            method: "PUT",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": `acc-e2e-dis-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              enabledModules: ["budgets", "investments_net_worth"],
            }),
          });
          const projRes = await fetch("/api/v1/projects", {
            credentials: "include",
          });
          const exportRes = await fetch("/api/v1/export", {
            credentials: "include",
          });
          const exportBuf = await exportRes.arrayBuffer();
          const magic = Array.from(new Uint8Array(exportBuf).slice(0, 2));
          return {
            modStatus: modRes.status,
            projStatus: projRes.status,
            exportStatus: exportRes.status,
            exportBytes: exportBuf.byteLength,
            isZipMagic: magic[0] === 0x50 && magic[1] === 0x4b,
          };
        });
        expect(disableAndExportResult.modStatus).toBe(200);
        expect(disableAndExportResult.projStatus).toBe(403);
        expect(disableAndExportResult.exportStatus).toBe(200);
        expect(disableAndExportResult.exportBytes).toBeGreaterThan(200);
        expect(disableAndExportResult.isZipMagic).toBe(true);

        // 6. Logout wipes financial screen & leaves ZERO financial persistence in Cache Storage, localStorage, sessionStorage & IndexedDB
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByTestId("signout-btn").click();
        await expect(page.getByTestId("signin-email")).toBeVisible({
          timeout: 15_000,
        });
        await expect(page.getByText(secretAccountName)).toHaveCount(0);

        const persistenceAudit = await page.evaluate<{
          leaks: string[];
        }>(`(async () => {
          const secrets = ${JSON.stringify([secretAccountName, "Accessible Vault Table Row", email])};
          const leaks = [];

          for (let i = 0; i < window.localStorage.length; i += 1) {
            const k = window.localStorage.key(i);
            if (k !== null) leaks.push("localStorage:" + k);
          }
          for (let i = 0; i < window.sessionStorage.length; i += 1) {
            const k = window.sessionStorage.key(i);
            if (k !== null) leaks.push("sessionStorage:" + k);
          }
          if (typeof indexedDB.databases === "function") {
            const dbs = await indexedDB.databases();
            for (const info of dbs) {
              if (info.name) leaks.push("indexedDB:" + info.name);
            }
          }
          if ("caches" in window) {
            const cacheNames = await caches.keys();
            for (const name of cacheNames) {
              const cache = await caches.open(name);
              const reqs = await cache.keys();
              for (const req of reqs) {
                const u = new URL(req.url);
                if (u.pathname.startsWith("/api") || u.pathname.startsWith("/export")) {
                  leaks.push("cache-api:" + name + ":" + u.pathname);
                }
                const res = await cache.match(req);
                if (res) {
                  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
                  if (ct.includes("text/") || ct.includes("json") || ct.includes("javascript")) {
                    const txt = await res.clone().text();
                    for (const s of secrets) {
                      if (txt.includes(s)) leaks.push("cache-secret:" + name + ":" + s);
                    }
                  }
                }
              }
            }
          }
          return { leaks };
        })()`);
        expect(persistenceAudit.leaks).toEqual([]);

        // Offline shell check after logout (recognizable offline-shell rendered, zero financial data)
        await page.evaluate(`(async () => {
          if ("serviceWorker" in navigator) {
            await navigator.serviceWorker.ready;
          }
        })()`);
        await context.setOffline(true);
        await page.evaluate(`window.dispatchEvent(new Event("offline"))`);
        await expect(page.getByTestId("offline-shell")).toBeVisible({
          timeout: 15_000,
        });
        await expect(page.getByTestId("offline-retry-btn")).toBeVisible();
        const offlineText = await page.getByTestId("offline-shell").innerText();
        expect(offlineText.trim().length).toBeGreaterThan(20);
        expect(offlineText).not.toContain(secretAccountName);
        expect(offlineText).not.toContain("Accessible Vault Table Row");
        await context.setOffline(false);

        expect(externalBrowserRequests).toEqual([]);
        expect(cspViolations).toEqual([]);
        const unexpectedConsoleErrors = consoleErrors.filter(
          (msg) =>
            !(
              msg.includes("403 (Forbidden)") &&
              msg.includes("/api/v1/projects")
            ),
        );
        expect(unexpectedConsoleErrors).toEqual([]);
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });
  },
);
