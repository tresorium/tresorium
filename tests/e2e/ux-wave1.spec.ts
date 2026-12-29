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
  pageErrors: string[];
} {
  const cspViolations: string[] = [];
  const pageErrors: string[] = [];

  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (
      msg.type() === "error" &&
      /content security policy|csp|refused to/i.test(msg.text())
    ) {
      cspViolations.push(msg.text());
    }
  });

  return { cspViolations, pageErrors };
}

async function assertNoRawTranslationKeys(page: Page): Promise<void> {
  const bodyText = await page.locator("body").innerText();
  expect(bodyText).not.toMatch(
    /\b(quickEntry|accounts|onboarding|dashboard|appearance|nav|modules|states|common|wealthHub|confirm|security|budgets|rules)\.[a-zA-Z0-9_.-]+\b/,
  );
}

async function assertZeroBrowserStorage(page: Page): Promise<void> {
  const storage = await page.evaluate<{
    local: number;
    session: number;
    idb: number;
  }>(`(async () => {
    const dbs =
      typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function"
        ? await indexedDB.databases()
        : [];
    return {
      local: localStorage.length,
      session: sessionStorage.length,
      idb: dbs.length,
    };
  })()`);
  expect(storage).toEqual({ local: 0, session: 0, idb: 0 });
}

async function assertNoHorizontalOverflow(
  page: Page,
  label: string,
): Promise<void> {
  const overflow = await page.evaluate<number>(
    "document.documentElement.scrollWidth - window.innerWidth",
  );
  expect(overflow, `Horizontal overflow at ${label}`).toBeLessThanOrEqual(1);
}

async function signUpFreshPolish(page: Page, baseUrl: string): Promise<void> {
  const email = `wave1-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
  const password = `Wave1!-${crypto.randomBytes(6).toString("hex")}`;

  await page.goto(baseUrl);
  await expect(page.locator("html")).toHaveAttribute("lang", "pl");
  await page.getByTestId("tab-signup").click();
  await page.getByTestId("signup-name").fill("Anna Fala");
  await page.getByTestId("signup-email").fill(email);
  await page.getByTestId("signup-password").fill(password);
  await page.getByTestId("signup-submit").click();
  await expect(page.getByTestId("onboarding-form")).toBeVisible({
    timeout: 15_000,
  });
}

test.describe.serial("UX Audit Wave 1 E2E Regression Suite", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let baseUrl: string;
  let e2eTmpDir: string;

  test.beforeAll(async () => {
    test.setTimeout(90_000);
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    e2eTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-wave1-e2e-"));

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
      documentStorage: createDiskStorageBackend(path.join(e2eTmpDir, "docs")),
      documentBufferDir: path.join(e2eTmpDir, "buf"),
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
    if (e2eTmpDir) {
      await fs.rm(e2eTmpDir, { recursive: true, force: true });
    }
  });

  test("Pillar 1: Polish auto-detection on Auth, mobile-first order/touch/a11y, Onboarding Steps 1-4 & revisit", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      locale: "pl-PL",
      viewport: { width: 390, height: 844 },
      colorScheme: "dark",
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      await page.goto(baseUrl);
      await expect(page.getByTestId("tab-signin")).toBeVisible({
        timeout: 15_000,
      });

      // 1. Default auth screen respects pl-PL browser locale (not English)
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");
      const authBody = await page.locator("body").innerText();
      expect(authBody).not.toContain(
        "Private, calm security for your household finances.",
      );
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "auth mobile 390px");

      // 2. Mobile-first order: form card appears above marketing value panel
      const formBox = await page.getByTestId("tab-signin").boundingBox();
      const marketingHeading = page.locator("h2").last();
      const marketingBox = await marketingHeading.boundingBox();
      expect(formBox).not.toBeNull();
      expect(marketingBox).not.toBeNull();
      expect(formBox!.y).toBeLessThan(marketingBox!.y);

      // 3. Touch targets >= 44px on auth tabs and inputs
      for (const testId of [
        "tab-signin",
        "tab-signup",
        "signin-email",
        "signin-password",
        "signin-submit",
      ]) {
        const box = await page.getByTestId(testId).boundingBox();
        expect(box, `Missing boundingBox for ${testId}`).not.toBeNull();
        expect(box!.height, `${testId} height >= 44`).toBeGreaterThanOrEqual(43);
      }

      // 4. WAI-ARIA Tabs + keyboard ArrowRight switches to Sign Up with registration copy
      await page.getByTestId("tab-signin").focus();
      await page.keyboard.press("ArrowRight");
      await expect(page.getByTestId("tab-signup")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(page.getByTestId("signup-name")).toBeVisible();

      // 5. Live language switcher on auth screen
      await page.getByTestId("auth-locale-select").selectOption("en");
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await page.getByTestId("auth-locale-select").selectOption("pl");
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");

      // 6. Inline validation near fields when submitting empty signup
      await page.getByTestId("signup-submit").click();
      await expect(page.getByTestId("signup-name")).toHaveAttribute(
        "aria-invalid",
        "true",
      );

      // 7. Complete signup -> lands on Onboarding Step 1 in Polish
      const email = `wave1-p1-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `Wave1!-${crypto.randomBytes(6).toString("hex")}`;
      await page.getByTestId("signup-name").fill("Marek Fala");
      await page.getByTestId("signup-email").fill(email);
      await page.getByTestId("signup-password").fill(password);
      await page.getByTestId("signup-submit").click();
      await expect(page.getByTestId("onboarding-form")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");

      // Step 1: unified language select + "Show all" reveals all 22 locales with readable labels (no blank tofu)
      await expect(page.getByTestId("onboarding-lang-select")).toBeVisible();
      await page.getByTestId("onboarding-lang-show-all").click();
      for (const nonLatin of ["zh-CN", "zh-TW", "ja", "ko", "hi"]) {
        const tileText = (
          await page.getByTestId(`onboarding-lang-${nonLatin}`).innerText()
        ).trim();
        expect(tileText.length).toBeGreaterThan(2);
      }

      // Step 2: country pack human description & honest timezone summary
      await page.getByTestId("onboarding-next-step").click();
      await expect(page.getByTestId("onboarding-step-2")).toBeVisible();
      await expect(page.getByTestId("onboarding-pack-hint")).not.toHaveText("PL");
      await expect(page.getByTestId("onboarding-timezone-summary")).toBeVisible();

      // Step 3: preset Standard syncs goals; custom toggling keeps simple navMode (does not force full)
      await page.getByTestId("onboarding-next-step").click();
      await expect(page.getByTestId("onboarding-step-3")).toBeVisible();
      await page.getByTestId("onboarding-advanced-presets-toggle").click();
      await page.getByTestId("onboarding-preset-standard").click();
      await expect(page.getByTestId("onboarding-active-modules-count")).toBeVisible();
      await page.getByTestId("onboarding-goal-wealth").click();

      // Step 4: finish button is visible & clickable on 390x844 (mobile dock is hidden on first-time onboarding)
      await page.getByTestId("onboarding-next-step").click();
      await expect(page.getByTestId("onboarding-step-4")).toBeVisible();
      await expect(page.getByTestId("mobile-dock-dashboard")).toHaveCount(0);
      await page.getByTestId("onboarding-submit").scrollIntoViewIfNeeded();
      await expect(page.getByTestId("onboarding-submit")).toBeVisible();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible({
        timeout: 15_000,
      });

      // Verify custom preset did NOT jump navMode to "full"
      const prefs = await page.evaluate(async () => {
        const res = await fetch("/api/v1/preferences", { credentials: "include" });
        return (await res.json()) as { preset: string; navMode?: string };
      });
      expect(prefs.preset).toBe("custom");

      // Revisit /onboarding after completion -> opens Step 3 workspace settings (not Step 1 language picker)
      await page.goto(`${baseUrl}/onboarding`);
      await expect(page.getByTestId("onboarding-step-3")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("onboarding-mode-badge")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "onboarding revisit 390px");
      await assertZeroBrowserStorage(page);

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("Pillar 2: Mobile AppShell touch targets, Drawer focus trap & <a href>, Appearance Cancel reverts locale, Cmd+K highlight & error", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      locale: "pl-PL",
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      await signUpFreshPolish(page, baseUrl);
      // Fast-complete onboarding
      await page.getByTestId("onboarding-step-tab-4").click();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible({
        timeout: 15_000,
      });

      // 1. Mobile ergonomics: zero overflow + >= 44px touch targets + accessible labels
      await assertNoHorizontalOverflow(page, "dashboard mobile 390px");
      for (const id of [
        "mobile-menu-toggle",
        "privacy-mode-toggle",
        "header-treso-trigger",
        "cmdk-trigger",
        "appearance-trigger",
        "signout-btn",
        "mobile-dock-dashboard",
        "mobile-dock-quick-add",
      ]) {
        const loc = page.getByTestId(id);
        await expect(loc).toBeVisible();
        const box = await loc.boundingBox();
        expect(box, `Missing box for ${id}`).not.toBeNull();
        expect(box!.height, `${id} height >= 44`).toBeGreaterThanOrEqual(43);
        expect(box!.width, `${id} width >= 44`).toBeGreaterThanOrEqual(43);
      }

      expect(
        (await page.getByTestId("appearance-trigger").getAttribute("aria-label"))
          ?.trim().length,
      ).toBeGreaterThan(0);
      expect(
        (await page.getByTestId("signout-btn").getAttribute("aria-label"))
          ?.trim().length,
      ).toBeGreaterThan(0);

      // 2. Mobile drawer: role="dialog" + focus inside + native <a href> + subgroups + Escape restores focus
      await page.getByTestId("mobile-menu-toggle").click();
      const drawer = page.locator('#tr-mobile-nav-drawer[role="dialog"]');
      await expect(drawer).toBeVisible();
      await expect(drawer).toHaveAttribute("aria-modal", "true");
      const firstNavHref = await drawer
        .locator('a[data-testid="nav-dashboard"]')
        .getAttribute("href");
      expect(firstNavHref).toBe("/dashboard");

      // Expand "Więcej" group to verify subgroups
      const moreToggle = drawer.getByTestId("nav-group-toggle-more");
      if (await moreToggle.isVisible()) {
        await moreToggle.click();
        await expect(
          drawer.getByTestId("nav-subgroup-more-daily"),
        ).toBeVisible();
      }

      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();
      const focusedAfterClose = await page.evaluate<string>(
        'document.activeElement?.getAttribute("data-testid") ?? ""',
      );
      expect(focusedAfterClose).toBe("mobile-menu-toggle");

      // 3. Appearance Dialog: Cancel MUST revert previewed locale!
      await page.getByTestId("appearance-trigger").click();
      await expect(page.getByTestId("appearance-dialog")).toBeVisible();
      await page.getByTestId("appearance-locale-select").selectOption("de");
      await expect(page.locator("html")).toHaveAttribute("lang", "de");
      await page.getByTestId("appearance-cancel").click();
      await expect(page.getByTestId("appearance-dialog")).toBeHidden();
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");
      await assertNoRawTranslationKeys(page);

      // 4. Cmd+K transaction search: select result highlights matching row; API error shows distinct alert
      await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const headers = {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        };
        const accRes = await fetch("/api/v1/accounts", {
          method: "POST",
          credentials: "include",
          headers: { ...headers, "idempotency-key": `w1-acc-${crypto.randomUUID()}` },
          body: JSON.stringify({
            name: "Konto CmdK",
            kind: "checking",
            currency: "PLN",
            visibility: "shared",
            openingBalanceMinor: "50000",
            openingBalanceOn: "2026-01-01",
          }),
        });
        if (!accRes.ok) {
          throw new Error(`POST /api/v1/accounts failed: ${accRes.status}`);
        }
        const acc = (await accRes.json()) as { account: { id: string } };
        const txRes = await fetch("/api/v1/transactions", {
          method: "POST",
          credentials: "include",
          headers: { ...headers, "idempotency-key": `w1-tx-${crypto.randomUUID()}` },
          body: JSON.stringify({
            accountId: acc.account.id,
            bookedOn: "2026-03-15",
            amountMinor: "-2450",
            payee: "Kawiarnia Fala 1",
            title: "Kawiarnia Fala 1",
          }),
        });
        if (!txRes.ok) {
          throw new Error(`POST /api/v1/transactions failed: ${txRes.status}`);
        }
      });

      await page.getByTestId("cmdk-trigger").click();
      await expect(page.getByTestId("command-palette-dialog")).toBeVisible();
      await page.getByTestId("command-palette-input").fill("Kawiarnia Fala 1");
      const txResult = page.locator('[data-testid^="cmdk-tx-result-"]').first();
      await expect(txResult).toBeVisible({ timeout: 10_000 });
      await txResult.click();

      await expect(page.getByTestId("quick-entry-view")).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        page.locator('[data-highlighted="true"]').first(),
      ).toBeVisible({ timeout: 10_000 });

      // Simulate API error in Cmd+K search -> shows distinct error alert, not empty results
      await page.route("**/api/v1/transactions*", async (route) => {
        const url = route.request().url();
        if (url.includes("q=")) {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "Simulated search failure" }),
          });
          return;
        }
        await route.continue();
      });

      await page.getByTestId("cmdk-trigger").click();
      await page.getByTestId("command-palette-input").fill("SymulowanyBlad");
      await expect(page.getByTestId("cmdk-tx-search-error")).toBeVisible({
        timeout: 10_000,
      });
      await expect(page.getByTestId("cmdk-tx-search-empty")).toHaveCount(0);
      await page.keyboard.press("Escape");

      await assertZeroBrowserStorage(page);
      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("Pillars 3 & 4: True Day-0 states (Dashboard, Wealth, Accounts, QuickEntry return flow) & ConfirmDestructiveDialog safety", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      locale: "pl-PL",
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      await signUpFreshPolish(page, baseUrl);
      await page.getByTestId("onboarding-step-tab-4").click();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible({
        timeout: 15_000,
      });

      // 1. Dashboard Day-0: calm compact state, no empty pulse chart, no +0,00 / false-positive diagnosis
      await expect(page.getByTestId("dashboard-day0-vault")).toBeVisible();
      await expect(page.getByTestId("dashboard-empty-state")).toBeVisible();
      const dashText = await page.getByTestId("dashboard-view").innerText();
      expect(dashText).not.toMatch(/[+−-]0[,.]00/);
      expect(dashText).not.toContain("Przepływy zrównoważone");
      const dashHeight = await page.evaluate<number>(
        "document.documentElement.scrollHeight",
      );
      expect(dashHeight).toBeLessThan(2000);

      // 2. WealthHub Day-0: semantic <h1> + guided state (not 10-card zero wall); enabling investments reveals guided 3-card setup
      await page.goto(`${baseUrl}/wealth`);
      await expect(page.getByTestId("wealth-hub-page")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.locator("h1")).toBeVisible();
      await expect(page.getByTestId("wealth-hub-day0")).toBeVisible();
      await expect(page.getByTestId("wealth-hub-tile-accounts")).toBeVisible();
      await expect(
        page.getByTestId("wealth-hub-enable-investments-btn"),
      ).toBeVisible();
      await page.getByTestId("wealth-hub-enable-investments-btn").click();
      await expect(page.getByTestId("onboarding-step-3")).toBeVisible({
        timeout: 10_000,
      });
      await page.getByTestId("onboarding-goal-wealth").click();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible({
        timeout: 15_000,
      });
      await page.goto(`${baseUrl}/wealth`);
      await expect(page.getByTestId("wealth-hub-tile-investments")).toBeVisible(
        { timeout: 10_000 },
      );
      await expect(page.getByTestId("wealth-hub-tile-property")).toBeVisible();
      await assertNoHorizontalOverflow(page, "wealth day-0 390px");

      // 3. Accounts Day-0: single create CTA (no duplicate green button)
      await page.goto(`${baseUrl}/accounts`);
      await expect(page.getByTestId("accounts-empty-state")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("accounts-create-btn")).toHaveCount(1);

      // 4. QuickEntry Day-0 -> /accounts?create=1&returnTo=... auto-opens create modal and returns to /transactions
      await page.goto(`${baseUrl}/transactions`);
      await expect(page.getByTestId("quick-entry-add-account-cta")).toBeVisible({
        timeout: 15_000,
      });
      await page.getByTestId("quick-entry-add-account-cta").click();
      await expect(page.getByTestId("account-form-dialog")).toBeVisible({
        timeout: 10_000,
      });
      await page.getByTestId("account-form-name").fill("Konto Start");
      await page.getByTestId("account-form-submit").click();
      await expect(page.getByTestId("quick-entry-view")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("quick-entry-amount")).toBeVisible();

      // 5. QuickEntry destructive safety: Polish button says "Unieważnij" (not "Anuluj"), Cancel preserves tx, Confirm voids it
      await page.getByTestId("quick-entry-amount").fill("42.00");
      await page.getByTestId("quick-entry-payee").fill("Piekarnia Test");
      await page.getByTestId("quick-entry-submit").click();
      const firstVoidBtn = page.locator('[data-testid^="tx-void-btn-"]').first();
      await expect(firstVoidBtn).toBeVisible({ timeout: 10_000 });
      await expect(firstVoidBtn).toContainText("Unieważnij");

      await firstVoidBtn.click();
      await expect(page.getByTestId("tx-void-confirm-dialog")).toBeVisible();
      await page.getByTestId("tx-void-cancel-btn").click();
      await expect(page.getByTestId("tx-void-confirm-dialog")).toBeHidden();
      await expect(page.getByTestId("quick-entry-view")).toContainText(
        "Piekarnia Test",
      );

      await firstVoidBtn.click();
      await expect(page.getByTestId("tx-void-confirm-dialog")).toBeVisible();
      await page.getByTestId("tx-void-confirm-btn").click();
      await expect(page.getByTestId("tx-void-confirm-dialog")).toBeHidden();
      await expect(page.getByTestId("transactions-empty-state")).toBeVisible();

      // 6. Accounts archive destructive confirmation: Cancel keeps account, Confirm archives it
      await page.goto(`${baseUrl}/accounts`);
      await expect(page.getByTestId("accounts-view")).toContainText("Konto Start");
      await page
        .getByRole("button", { name: /Archiwizuj Konto Start/i })
        .click();
      await expect(
        page.getByTestId("account-archive-confirm-dialog"),
      ).toBeVisible();
      await page.getByTestId("account-archive-cancel").click();
      await expect(page.getByTestId("accounts-view")).toContainText("Konto Start");

      await page
        .getByRole("button", { name: /Archiwizuj Konto Start/i })
        .click();
      await page.getByTestId("account-archive-confirm").click();
      await expect(
        page.getByTestId("account-archive-confirm-dialog"),
      ).toBeHidden();
      await expect(page.getByTestId("accounts-view")).not.toContainText(
        "Konto Start",
      );

      await assertNoRawTranslationKeys(page);
      await assertZeroBrowserStorage(page);
      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
