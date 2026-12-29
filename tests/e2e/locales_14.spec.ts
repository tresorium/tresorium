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
import { SUPPORTED_LOCALES, type UiLocaleId } from "../../apps/web/src/locales/manifest.js";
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

async function assertNoRawTranslationKeys(page: Page, contextLabel: string): Promise<void> {
  const bodyText = await page.locator("body").innerText();
  expect(
    bodyText,
    `Raw translation key detected in ${contextLabel}`,
  ).not.toMatch(
    /\b(day0|dataHealth|oki|import|cashflow|quickEntry|accounts|onboarding|dashboard|appearance|nav|modules|states|common|inbox|projects|personalLoans|contracts|assetCosts|personalInflation|portfolioPlanning|brokerSync|emergencyVault|familyAllowances|business|ai)\.[a-zA-Z0-9_.-]+\b/,
  );
  expect(bodyText, `Forbidden "OKI Tracker" label in ${contextLabel}`).not.toMatch(
    /\bOKI Tracker\b/i,
  );
}

async function assertNoHorizontalOverflow(page: Page, contextLabel: string): Promise<void> {
  const overflow = await page.evaluate<number>(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  );
  expect(
    overflow,
    `Horizontal overflow in ${contextLabel} (scrollWidth - clientWidth = ${overflow})`,
  ).toBeLessThanOrEqual(1);
}

test.describe.serial(
  "Post-UI §23.1 · 22-Locale Global LTR E2E (390×844 mobile zero-overflow, CJK/Devanagari/TR scripts, persistence & lazy bundle switching)",
  () => {
    let db: TestDatabase;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let baseUrl: string;
    let tmpDir: string;

    test.beforeAll(async () => {
      test.setTimeout(90_000);
      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-14loc-e2e-"));

      const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
      const bootstrapUrl = await db.createRestrictedLoginUrl(["tresorium_bootstrap"]);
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

    test("switches across all 22 locales on 390×844 mobile with zero overflow, authentic rendering, and reload persistence", async ({
      browser,
    }) => {
      test.setTimeout(180_000);
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        locale: "en-US",
      });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      let authenticated = false;

      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          const text = msg.text();
          const locUrl = msg.location()?.url ?? "";
          const isPreAuthProbe =
            !authenticated &&
            /status of 401 \(Unauthorized\)/i.test(text) &&
            locUrl.endsWith("/api/me");
          if (!isPreAuthProbe) {
            consoleErrors.push(locUrl ? `${text} (${locUrl})` : text);
          }
        }
      });

      try {
        const email = `locales14-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
        const password = "Locales14E2e!2026";

        // 1. Sign up & inspect Onboarding 14-locale select at 390×844
        await page.goto(baseUrl);
        await page.getByTestId("tab-signup").click();
        await page.getByTestId("signup-name").fill("Locale Tester");
        await page.getByTestId("signup-email").fill(email);
        await page.getByTestId("signup-password").fill(password);
        await page.getByTestId("signup-submit").click();
        await expect(page.getByTestId("onboarding-form")).toBeVisible({
          timeout: 20_000,
        });

        const onboardingSelect = page.getByTestId("onboarding-lang-select");
        await expect(onboardingSelect).toBeVisible();
        const onboardingOptionValues = await page.evaluate<string[]>(
          "Array.from(document.querySelectorAll('[data-testid=\"onboarding-lang-select\"] option'), (o) => o.value)",
        );
        expect(onboardingOptionValues).toEqual([...SUPPORTED_LOCALES]);

        // Select German ("de") during Onboarding and confirm zero overflow
        await onboardingSelect.selectOption("de");
        await expect(page.locator("html")).toHaveAttribute("lang", "de");
        await assertNoRawTranslationKeys(page, "onboarding (de)");
        await assertNoHorizontalOverflow(page, "onboarding (de, 390×844)");

        await page.getByTestId("onboarding-submit").click();
        await expect(page.getByTestId("dashboard-view")).toBeVisible({
          timeout: 20_000,
        });
        authenticated = true;
        await expect(page.locator("html")).toHaveAttribute("lang", "de");
        await assertNoRawTranslationKeys(page, "dashboard after onboarding (de)");
        await assertNoHorizontalOverflow(page, "dashboard (de, 390×844)");

        // 2. Verify all 22 options in Appearance dialog & switch through all European, LatAm, CJK, Devanagari, Turkish, and SEA locales
        const localesToStress: readonly {
          id: UiLocaleId;
          expectedPattern: RegExp;
        }[] = [
          { id: "pt-BR", expectedPattern: /[ãõçáéíóúâêô]/i },
          { id: "uk", expectedPattern: /[а-яА-ЯєЄіІїЇґҐ]/ },
          { id: "hu", expectedPattern: /[áéíóöőúüű]/i },
          { id: "cs", expectedPattern: /[ěščřžýáíéůúďťň]/i },
          { id: "sk", expectedPattern: /[áäčďéíĺľňóôŕšťúýž]/i },
          { id: "ro", expectedPattern: /[ăâîșț]/i },
          { id: "fr", expectedPattern: /[éèêëàâçîïôùûüœ]/i },
          { id: "es", expectedPattern: /[áéíóúüñ]/i },
          { id: "it", expectedPattern: /[àèéìòù]/i },
          { id: "nl", expectedPattern: /Overzicht|Rekeningen|Vermogen|Instellingen/i },
          { id: "sv", expectedPattern: /[åäö]/i },
          { id: "pl", expectedPattern: /[ąćęłńóśźż]/i },
          { id: "en", expectedPattern: /Dashboard|Overview|Accounts|Starter Vault|Net worth/i },
          { id: "zh-CN", expectedPattern: /[\u4E00-\u9FFF]/ },
          { id: "zh-TW", expectedPattern: /[\u4E00-\u9FFF]/ },
          { id: "ja", expectedPattern: /[\u3040-\u309F\u30A0-\u30FF]/ },
          { id: "ko", expectedPattern: /[\uAC00-\uD7AF]/ },
          { id: "tr", expectedPattern: /[çğıİöşüÇĞÖŞÜ]/ },
          { id: "hi", expectedPattern: /[\u0900-\u097F]/ },
          { id: "id", expectedPattern: /Ringkasan|Rekening|Kekayaan|Anggaran|Dasbor/i },
          { id: "vi", expectedPattern: /[ăâđêôơưĂÂĐÊÔƠƯ]/ },
          { id: "de", expectedPattern: /[äöüß]|Übersicht|Konten|Vermögen/i },
        ];

        await page.getByTestId("appearance-trigger").click();
        await expect(page.getByTestId("appearance-dialog")).toBeVisible();
        await expect(page.getByTestId("appearance-locale-select")).toBeVisible();
        const appearanceOptionValues = await page.evaluate<string[]>(
          "Array.from(document.querySelectorAll('[data-testid=\"appearance-locale-select\"] option'), (o) => o.value)",
        );
        expect(appearanceOptionValues).toEqual([...SUPPORTED_LOCALES]);
        await page.getByTestId("appearance-cancel").click();

        for (const loc of localesToStress) {
          await page.getByTestId("appearance-trigger").click();
          await expect(page.getByTestId("appearance-dialog")).toBeVisible();

          await page.getByTestId("appearance-locale-select").selectOption(loc.id);
          await expect(page.locator("html")).toHaveAttribute("lang", loc.id);
          const prefResp = page.waitForResponse(
            (res) =>
              res.url().includes("/api/v1/preferences") &&
              res.request().method() === "PUT" &&
              res.status() === 200,
          );
          await page.getByTestId("appearance-save").click();
          await prefResp;
          await expect(page.getByTestId("appearance-dialog")).toBeHidden();

          await assertNoRawTranslationKeys(page, `dashboard (${loc.id})`);
          await assertNoHorizontalOverflow(page, `dashboard (${loc.id}, 390×844)`);
          const bodyText = await page.locator("body").innerText();
          expect(
            bodyText,
            `Expected localized content matching ${loc.expectedPattern} for "${loc.id}"`,
          ).toMatch(loc.expectedPattern);
        }

        // 3. Reload page while on "de" and verify persistence + zero overflow
        await page.reload();
        await expect(page.getByTestId("dashboard-view")).toBeVisible({
          timeout: 20_000,
        });
        await expect(page.locator("html")).toHaveAttribute("lang", "de");
        await assertNoRawTranslationKeys(page, "dashboard post-reload (de)");
        await assertNoHorizontalOverflow(page, "dashboard post-reload (de, 390×844)");

        expect(consoleErrors).toEqual([]);
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });
  },
);
