import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { migrate } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

interface ApiPreferencesPayload {
  readonly enabledModules: string[];
  readonly countryPack: string | null;
  readonly country: string;
  readonly baseCurrency: string;
  readonly timezone: string;
  readonly locale: string;
  readonly theme: string;
  readonly colorMode: string;
  readonly layout: string;
  readonly preset: string | null;
  readonly onboardingCompleted: boolean;
}

interface ApiModulesPayload {
  readonly enabledModules: string[];
}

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

async function signUpFreshAccount(
  page: Page,
  baseUrl: string,
  name: string,
): Promise<{ email: string; password: string }> {
  const email = `setup-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
  const password = `Setup30s!-${crypto.randomBytes(6).toString("hex")}`;

  await page.goto(baseUrl);
  await page.getByTestId("tab-signup").click();
  await page.getByTestId("signup-name").fill(name);
  await page.getByTestId("signup-email").fill(email);
  await page.getByTestId("signup-password").fill(password);
  await page.getByTestId("signup-submit").click();

  await expect(page.getByTestId("onboarding-form")).toBeVisible();
  return { email, password };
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
    /\b(onboarding|dashboard|appearance|nav|modules|states|common)\.[a-zA-Z0-9_.-]+\b/,
  );
}

test.describe.serial("M1-08 · UI system & 30-second onboarding E2E", () => {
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
    const freePort = await findFreePort();
    baseUrl = `http://localhost:${freePort}`;

    app = await buildServer({
      logger: false,
      staticDir,
      pool: appPool,
      verifyMigrations: false,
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

  test("finish_setup_in_30_seconds: PL, PLN, Simple preset + Emerald Neo default + Appearance cancel/error + Cobalt Dark Top-Nav persistence", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);
    const onboardingSecurityRequests: string[] = [];

    page.on("request", (req) => {
      const url = new URL(req.url());
      if (
        url.pathname === "/api/security/sessions" ||
        url.pathname === "/api/security/tokens"
      ) {
        onboardingSecurityRequests.push(url.pathname);
      }
    });

    try {
      await signUpFreshAccount(page, baseUrl, "Jan Kowalski");

      const startedAt = Date.now();

      // Primary "/" onboarding view must render ONLY Onboarding with semantic <h1> (no bolted-on Security panel)
      await expect(page.locator("main h1")).toBeVisible();
      await expect(page.getByTestId("session-status")).toHaveCount(0);
      expect(onboardingSecurityRequests).toEqual([]);

      // Default theme must be Emerald Neo
      await expect(page.locator("html")).toHaveAttribute(
        "data-theme",
        "emerald",
      );

      // Switch language to Polish in Step 1 and verify instant live copy update
      await page.getByTestId("onboarding-lang-pl").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");
      await assertNoRawTranslationKeys(page);

      // Step 2: Select Poland (PL) -> auto-suggests Europe/Warsaw (under disclosure) & PLN
      await page.getByTestId("onboarding-step-tab-2").click();
      await page.getByTestId("onboarding-country-trigger").click();
      await page.getByRole("option", { name: /Polska|Poland/i }).click();

      await page.getByTestId("onboarding-timezone-disclosure").click();
      await expect(
        page.getByTestId("onboarding-timezone-trigger"),
      ).toContainText("Europe/Warsaw");
      await expect(
        page.getByTestId("onboarding-currency-trigger"),
      ).toContainText("PLN");

      // Step 3: Choose Simple preset
      await page.getByTestId("onboarding-step-tab-3").click();
      await page.getByTestId("onboarding-advanced-presets-toggle").click();
      await expect(page.getByTestId("onboarding-preset-simple")).toContainText(
        "Prosty",
      );
      await page.getByTestId("onboarding-preset-simple").click();

      // Submit onboarding
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();

      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThanOrEqual(30000);

      // Verify backend persistence via /api/v1/preferences and /api/v1/modules
      const apiState = await page.evaluate(async () => {
        const [prefsRes, modsRes] = await Promise.all([
          fetch("/api/v1/preferences", { credentials: "include" }),
          fetch("/api/v1/modules", { credentials: "include" }),
        ]);
        return {
          prefsStatus: prefsRes.status,
          modsStatus: modsRes.status,
          prefs: (await prefsRes.json()) as ApiPreferencesPayload,
          mods: (await modsRes.json()) as ApiModulesPayload,
        };
      });

      expect(apiState.prefsStatus).toBe(200);
      expect(apiState.modsStatus).toBe(200);

      const keys = apiState.mods.enabledModules as string[];
      const pack = apiState.prefs.countryPack as string | null;

      expect(keys).toEqual(["budgets", "country_packs"]);
      expect(apiState.prefs.enabledModules).toEqual([
        "budgets",
        "country_packs",
      ]);
      expect(pack).toBe("pl");
      expect(apiState.prefs.country).toBe("PL");
      expect(apiState.prefs.baseCurrency).toBe("PLN");
      expect(apiState.prefs.timezone).toBe("Europe/Warsaw");
      expect(apiState.prefs.locale).toBe("pl");
      expect(apiState.prefs.theme).toBe("emerald");
      expect(apiState.prefs.onboardingCompleted).toBe(true);

      // Dashboard shows real formatMoney balance, country pack badge, and explicit empty state
      await expect(page.getByTestId("dashboard-net-worth")).toContainText(
        /0,00\s*zł/,
      );
      await expect(page.getByTestId("dashboard-country-pack")).toContainText(
        "PL",
      );
      await expect(page.getByTestId("dashboard-empty-state")).toBeVisible();
      await assertNoRawTranslationKeys(page);

      // Appearance dialog: live preview + Cancel MUST revert DOM attributes to committed values
      await page.getByTestId("appearance-trigger").click();
      await expect(page.getByTestId("appearance-dialog")).toBeVisible();
      await page.getByTestId("appearance-theme-cobalt").click();
      await page.getByTestId("appearance-mode-dark").click();
      await page.getByTestId("appearance-layout-top-nav").click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-theme",
        "cobalt",
      );
      await expect(page.locator("html")).toHaveAttribute(
        "data-color-mode",
        "dark",
      );
      await expect(page.locator("html")).toHaveAttribute(
        "data-layout",
        "top-nav",
      );
      await page.getByTestId("appearance-cancel").click();
      await expect(page.getByTestId("appearance-dialog")).toBeHidden();
      await expect(page.locator("html")).toHaveAttribute(
        "data-theme",
        "emerald",
      );
      await expect(page.locator("html")).toHaveAttribute(
        "data-color-mode",
        "system",
      );
      await expect(page.locator("html")).toHaveAttribute(
        "data-layout",
        "sidebar",
      );

      // Appearance dialog: preview + Escape MUST also revert DOM attributes
      await page.getByTestId("appearance-trigger").click();
      await page.getByTestId("appearance-theme-swiss").click();
      await page.getByTestId("appearance-mode-dark").click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "swiss");
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("appearance-dialog")).toBeHidden();
      await expect(page.locator("html")).toHaveAttribute(
        "data-theme",
        "emerald",
      );
      await expect(page.locator("html")).toHaveAttribute(
        "data-color-mode",
        "system",
      );

      // Appearance dialog: save failure shows role="alert", keeps dialog open with draft intact, and emits zero unhandled rejections
      await page.route("**/api/v1/preferences", async (route) => {
        if (route.request().method() === "PUT") {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({
              code: "INTERNAL_SERVER_ERROR",
              requestId: "req-appearance-err",
            }),
          });
          return;
        }
        await route.continue();
      });

      await page.getByTestId("appearance-trigger").click();
      await expect(page.getByTestId("appearance-dialog")).toBeVisible();
      await page.getByTestId("appearance-theme-cobalt").click();
      await page.getByTestId("appearance-mode-dark").click();
      await page.getByTestId("appearance-layout-top-nav").click();
      await page.getByTestId("appearance-save").click();

      await expect(page.getByTestId("appearance-dialog")).toBeVisible();
      await expect(page.getByTestId("appearance-save-error")).toBeVisible();
      await expect(page.getByTestId("appearance-save-error")).toHaveAttribute(
        "role",
        "alert",
      );
      await expect(page.getByTestId("appearance-theme-cobalt")).toHaveAttribute(
        "aria-checked",
        "true",
      );
      expect(pageErrors).toEqual([]);

      // Clear fault and save Cobalt Glass + Dark + Top-Nav -> persists across reload
      await page.unroute("**/api/v1/preferences");
      await page.getByTestId("appearance-save").click();

      await expect(page.getByTestId("appearance-dialog")).toBeHidden();
      await expect(page.locator("html")).toHaveAttribute(
        "data-theme",
        "cobalt",
      );
      await expect(page.locator("html")).toHaveAttribute(
        "data-color-mode",
        "dark",
      );
      await expect(page.locator("html")).toHaveAttribute(
        "data-layout",
        "top-nav",
      );

      // Full page reload must restore Cobalt Glass + Dark + Top-Nav + PL from PostgreSQL
      await page.reload();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute(
        "data-theme",
        "cobalt",
      );
      await expect(page.locator("html")).toHaveAttribute(
        "data-color-mode",
        "dark",
      );
      await expect(page.locator("html")).toHaveAttribute(
        "data-layout",
        "top-nav",
      );
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");

      // Direct navigation to Security panel works seamlessly inside AppShell (localized in PL)
      await page.getByTestId("nav-security").click();
      await expect(page.getByTestId("session-status")).toHaveText(
        "Zalogowano",
      );
      await page.getByTestId("nav-dashboard").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("finish_setup_in_30_seconds: EN, USD, Custom manual module selection", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      await signUpFreshAccount(page, baseUrl, "Alex Mercer");

      const startedAt = Date.now();

      // Step 1: Ensure English language
      await page.getByTestId("onboarding-lang-en").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await assertNoRawTranslationKeys(page);

      // Step 2: Select United States -> auto-suggests America/New_York and USD
      await page.getByTestId("onboarding-step-tab-2").click();
      await page.getByTestId("onboarding-country-trigger").click();
      await page.getByRole("option", { name: /United States/i }).click();

      await page.getByTestId("onboarding-timezone-disclosure").click();
      await expect(
        page.getByTestId("onboarding-timezone-trigger"),
      ).toContainText("America/New_York");
      await expect(
        page.getByTestId("onboarding-currency-trigger"),
      ).toContainText("USD");

      // Step 3: Switch to Custom manual module selection
      await page.getByTestId("onboarding-step-tab-3").click();
      await page.getByTestId("onboarding-advanced-presets-toggle").click();
      await page.getByTestId("onboarding-preset-custom").click();
      await expect(page.getByTestId("onboarding-custom-modules")).toBeVisible();

      // Configure exact custom module subset: ["budgets", "goals", "investments_net_worth"]
      const desired = new Set(["budgets", "goals", "investments_net_worth"]);
      const allModuleKeys = [
        "budgets",
        "goals",
        "subscriptions_cards",
        "receipts_invoices",
        "investments_net_worth",
        "household",
        "country_packs",
        "ai_assistant",
      ];

      for (const key of allModuleKeys) {
        const sw = page.getByTestId(`onboarding-module-${key}`);
        const checked = (await sw.getAttribute("aria-checked")) === "true";
        if (checked !== desired.has(key)) {
          await sw.click();
        }
      }

      // Submit setup
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();

      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThanOrEqual(30000);

      // Verify exact modules and EN/USD preferences via API
      const apiState = await page.evaluate(async () => {
        const [prefsRes, modsRes] = await Promise.all([
          fetch("/api/v1/preferences", { credentials: "include" }),
          fetch("/api/v1/modules", { credentials: "include" }),
        ]);
        return {
          prefs: (await prefsRes.json()) as ApiPreferencesPayload,
          mods: (await modsRes.json()) as ApiModulesPayload,
        };
      });

      expect(apiState.mods.enabledModules).toEqual([
        "budgets",
        "goals",
        "investments_net_worth",
      ]);
      expect(apiState.prefs.enabledModules).toEqual([
        "budgets",
        "goals",
        "investments_net_worth",
      ]);
      expect(apiState.prefs.locale).toBe("en");
      expect(apiState.prefs.country).toBe("US");
      expect(apiState.prefs.baseCurrency).toBe("USD");
      expect(apiState.prefs.timezone).toBe("America/New_York");
      expect(apiState.prefs.preset).toBe("custom");
      expect(apiState.prefs.countryPack).toBeNull();

      await expect(page.getByTestId("dashboard-net-worth")).toContainText(
        "$0.00",
      );
      await assertNoRawTranslationKeys(page);

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("keyboard accessibility, ARIA semantics, loading/empty/error states, and 360/768/1440px responsive snapshots", async ({
    browser,
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      await signUpFreshAccount(page, baseUrl, "Maria Nowak");

      // Navigate to focused /onboarding route for clean snapshot & keyboard testing
      await page.goto(`${baseUrl}/onboarding`);
      await expect(page.getByTestId("onboarding-form")).toBeVisible();

      // Verify ARIA landmarks and WAI-ARIA APG RadioGroup roving tabIndex + Arrow-key selection
      await expect(page.locator("header")).toBeVisible();
      await expect(page.locator("main")).toBeVisible();
      await expect(page.locator("main h1")).toBeVisible();
      await expect(page.getByRole("navigation").first()).toBeVisible();
      // Navigate to Step 3 to verify ARIA RadioGroup roving tabIndex + Arrow-key selection
      await page.getByTestId("onboarding-step-tab-3").click();
      await page.getByTestId("onboarding-advanced-presets-toggle").click();
      await expect(page.getByRole("radiogroup").first()).toBeVisible();

      const simplePresetRadio = page.getByTestId("onboarding-preset-simple");
      const standardPresetRadio = page.getByTestId("onboarding-preset-standard");
      const fullPresetRadio = page.getByTestId("onboarding-preset-full");
      const customPresetRadio = page.getByTestId("onboarding-preset-custom");

      await expect(simplePresetRadio).toHaveAttribute("aria-checked", "true");
      await simplePresetRadio.focus();
      await expect(simplePresetRadio).toBeFocused();
      await expect(simplePresetRadio).toHaveAttribute("tabindex", "0");
      await expect(standardPresetRadio).toHaveAttribute("tabindex", "-1");

      await page.keyboard.press("ArrowRight");
      await expect(standardPresetRadio).toHaveAttribute("aria-checked", "true");
      await expect(standardPresetRadio).toBeFocused();
      await expect(standardPresetRadio).toHaveAttribute("tabindex", "0");
      await expect(simplePresetRadio).toHaveAttribute("tabindex", "-1");
      await page.keyboard.press("ArrowRight");
      await expect(fullPresetRadio).toHaveAttribute("aria-checked", "true");
      await page.keyboard.press("ArrowRight");
      await expect(customPresetRadio).toHaveAttribute("aria-checked", "true");

      // Test Space toggling on custom module switch
      const goalsSwitch = page.getByTestId("onboarding-module-goals");
      const beforeGoals = await goalsSwitch.getAttribute("aria-checked");
      await goalsSwitch.focus();
      await page.keyboard.press("Space");
      await expect(goalsSwitch).toHaveAttribute(
        "aria-checked",
        beforeGoals === "true" ? "false" : "true",
      );

      // Test arrow-key selection inside Appearance dialog + Escape close & revert
      await page.getByTestId("appearance-trigger").click();
      await expect(page.getByTestId("appearance-dialog")).toBeVisible();
      const appearanceEmerald = page.getByTestId("appearance-theme-emerald");
      const appearanceCobalt = page.getByTestId("appearance-theme-cobalt");
      await appearanceEmerald.focus();
      await page.keyboard.press("ArrowRight");
      await expect(appearanceCobalt).toHaveAttribute("aria-checked", "true");
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("appearance-dialog")).toBeHidden();
      await expect(page.locator("html")).toHaveAttribute(
        "data-theme",
        "emerald",
      );

      // Test explicit error state (role="alert") AND real WCAG AA contrast under OS dark mode + colorMode="system"
      await page.route("**/api/v1/preferences", async (route) => {
        if (route.request().method() === "PUT") {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({
              code: "INTERNAL_SERVER_ERROR",
              requestId: "req-e2e-err",
            }),
          });
          return;
        }
        await route.continue();
      });

      await page.getByTestId("onboarding-preset-full").click();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("onboarding-error")).toBeVisible();
      await expect(page.getByTestId("onboarding-error")).toHaveAttribute(
        "role",
        "alert",
      );

      // Navigate to Step 4 to test live theme contrast under dark OS + colorMode="system"
      await page.getByTestId("onboarding-step-tab-4").click();
      // Verify StatePanel error WCAG AA contrast (>= 4.5:1) under dark OS + colorMode="system" on cobalt and swiss
      await page.emulateMedia({ colorScheme: "dark" });
      for (const darkCheckTheme of ["cobalt", "swiss"] as const) {
        await page.getByTestId(`onboarding-theme-${darkCheckTheme}`).click();
        await expect(page.locator("html")).toHaveAttribute(
          "data-theme",
          darkCheckTheme,
        );
        await expect(page.locator("html")).toHaveAttribute(
          "data-color-mode",
          "system",
        );

        const contrastRatio = await page.evaluate<number>(`(() => {
          const parseRgba = (str) => {
            const m = str.match(/rgba?\\(([^)]+)\\)/i);
            if (!m) return [0, 0, 0, 1];
            const parts = m[1].split(/[,/\\s]+/).filter(Boolean).map(Number);
            return [parts[0] || 0, parts[1] || 0, parts[2] || 0, parts[3] ?? 1];
          };
          const blend = (fg, bg) => {
            const a = fg[3];
            return [
              fg[0] * a + bg[0] * (1 - a),
              fg[1] * a + bg[1] * (1 - a),
              fg[2] * a + bg[2] * (1 - a),
            ];
          };
          const luminance = ([r, g, b]) => {
            const c = [r, g, b].map((v) => {
              const s = v / 255;
              return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
            });
            return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
          };
          const bodyBg = parseRgba(getComputedStyle(document.body).backgroundColor);
          const panel = document.querySelector('[data-testid="onboarding-error"]');
          const titleEl = panel.querySelector('p');
          const panelBg = blend(parseRgba(getComputedStyle(panel).backgroundColor), bodyBg);
          const textColor = parseRgba(getComputedStyle(titleEl).color);
          const l1 = luminance(panelBg);
          const l2 = luminance([textColor[0], textColor[1], textColor[2]]);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        })()`);

        expect(
          contrastRatio,
          `${darkCheckTheme} system-dark StatePanel error contrast must be >= 4.5`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      // Restore light media and emerald theme before responsive snapshots
      await page.emulateMedia({ colorScheme: "light" });
      await page.getByTestId("onboarding-theme-emerald").click();

      // Remove route fault and complete onboarding with Full preset
      await page.unroute("**/api/v1/preferences");

      // Capture Onboarding responsive snapshots at 360 / 768 / 1440 px and assert zero horizontal overflow
      for (const width of [360, 768, 1440] as const) {
        await page.setViewportSize({ width, height: 900 });
        const overflow = await page.evaluate<number>(
          "document.documentElement.scrollWidth - window.innerWidth",
        );
        expect(
          overflow,
          `Onboarding horizontal overflow at ${width}px`,
        ).toBeLessThanOrEqual(1);
        await page.screenshot({
          path: testInfo.outputPath(`onboarding-${width}px.png`),
          fullPage: true,
        });
      }

      // Submit Full preset -> lands on Dashboard
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();
      await expect(page.getByTestId("dashboard-empty-state")).toHaveAttribute(
        "role",
        "status",
      );

      // Verify Full preset activated all 7 core financial modules while keeping ai_assistant opt-in (off)
      const fullPrefs = await page.evaluate(async () => {
        const res = await fetch("/api/v1/preferences", {
          credentials: "include",
        });
        return (await res.json()) as ApiPreferencesPayload;
      });
      expect(fullPrefs.enabledModules).toEqual([
        "budgets",
        "goals",
        "subscriptions_cards",
        "receipts_invoices",
        "investments_net_worth",
        "household",
        "country_packs",
      ]);

      // Verify grouped sidebar navigation (Full mode for Full preset) and single authoritative header ViewSwitcher
      await expect(page.getByTestId("nav-group-daily")).toBeVisible();
      await expect(page.getByTestId("nav-group-planning")).toBeVisible();
      await expect(page.getByTestId("nav-group-wealth")).toBeVisible();
      await expect(page.getByTestId("nav-group-system")).toBeVisible();
      await expect(page.getByTestId("header-view-switcher")).toBeVisible();
      await expect(page.getByTestId("dashboard-scope-view")).toHaveCount(0);

      // Wait for wealth summary cards to finish initial fetch before responsive snapshots
      await expect(page.getByTestId("dashboard-wealth-summary")).toBeVisible();
      await expect(page.getByTestId("dashboard-missing-data-gaps")).toBeVisible();

      // Capture Dashboard responsive snapshots at 360 / 768 / 1440 px and assert zero horizontal overflow
      for (const width of [360, 768, 1440] as const) {
        await page.setViewportSize({ width, height: 900 });
        const overflow = await page.evaluate<number>(
          "document.documentElement.scrollWidth - window.innerWidth",
        );
        expect(
          overflow,
          `Dashboard horizontal overflow at ${width}px`,
        ).toBeLessThanOrEqual(1);
        await page.screenshot({
          path: testInfo.outputPath(`dashboard-${width}px.png`),
          fullPage: true,
        });
      }

      // Verify explicit loading state on slow GET /api/v1/preferences
      await page.route("**/api/v1/preferences", async (route) => {
        if (route.request().method() === "GET") {
          await new Promise((r) => setTimeout(r, 350));
        }
        await route.continue();
      });
      await page.reload();
      await expect(page.getByTestId("app-loading-state")).toBeVisible();
      await expect(page.getByTestId("app-loading-state")).toHaveAttribute(
        "role",
        "status",
      );
      await expect(page.getByTestId("dashboard-view")).toBeVisible();
      await page.unroute("**/api/v1/preferences");

      await assertNoRawTranslationKeys(page);
      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
