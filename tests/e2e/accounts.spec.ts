import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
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
    /\b(accounts|onboarding|dashboard|appearance|nav|modules|states|common)\.[a-zA-Z0-9_.-]+\b/,
  );
}

test.describe.serial("M1-09 · Accounts UI E2E (CRUD, hierarchy, archive, i18n, CSP)", () => {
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
  });

  test("creates checking + nested subaccount, rejects JPY excess decimals, edits, archives/restores, hides B2B fields, and passes responsive + CSP checks", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      const email = `acct-e2e-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `AcctE2e!-${crypto.randomBytes(6).toString("hex")}`;

      await page.goto(baseUrl);
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Accounts E2E");
      await page.getByTestId("signup-email").fill(email);
      await page.getByTestId("signup-password").fill(password);
      await page.getByTestId("signup-submit").click();
      await expect(page.getByTestId("onboarding-form")).toBeVisible();

      // Navigate directly to Accounts (under Simple mode "More" disclosure)
      await page.getByTestId("nav-group-toggle-more").click();
      await page.getByTestId("nav-accounts").click();
      await expect(page.getByTestId("accounts-view")).toBeVisible();
      await expect(page.getByTestId("accounts-empty-state")).toBeVisible();
      await assertNoRawTranslationKeys(page);

      // Open create dialog and verify client-side JPY 1.1 validation rejection
      await page.getByTestId("accounts-create-btn").click();
      await expect(page.getByTestId("account-form-dialog")).toBeVisible();

      // Strictly zero B2B fields in personal workspace dialog
      const dialogHtml = await page
        .getByTestId("account-form-dialog")
        .innerHTML();
      expect(dialogHtml).not.toContain("tax_deductible_pct_bps");
      expect(dialogHtml).not.toContain("cost_center");

      await page.getByTestId("account-form-name").fill("Main Checking");
      await page.getByTestId("account-form-currency").click();
      await page.getByRole("option", { name: "JPY", exact: true }).click();
      await page.getByTestId("account-form-opening-balance").fill("1.1");
      await page.getByTestId("account-form-submit").click();
      await expect(page.getByTestId("account-form-error")).toBeVisible();

      // Switch back to PLN and create checking account with 1234.56 PLN
      await page.getByTestId("account-form-currency").click();
      await page.getByRole("option", { name: "PLN", exact: true }).click();
      await page.getByTestId("account-form-opening-balance").fill("1234.56");
      await page.getByTestId("account-form-opening-date").fill("2026-01-01");
      await page.getByTestId("account-form-submit").click();

      await expect(page.getByTestId("account-form-dialog")).toBeHidden();
      await expect(page.getByTestId("accounts-summary")).toBeVisible();
      await expect(page.getByTestId("accounts-view")).toContainText(
        "Main Checking",
      );

      // Create nested private savings or shared subaccount under Main Checking
      await page.getByTestId("accounts-create-btn").click();
      await page.getByTestId("account-form-name").fill("Emergency Sub");
      await page.getByTestId("account-form-kind").click();
      await page.getByRole("option", { name: /Subaccount|Subkonto/i }).click();
      await page.getByTestId("account-form-parent").click();
      await page.getByRole("option", { name: /Main Checking/i }).click();
      await page.getByTestId("account-form-opening-balance").fill("500.00");
      await page.getByTestId("account-form-opening-date").fill("2026-01-01");
      await page.getByTestId("account-form-submit").click();

      await expect(page.getByTestId("account-form-dialog")).toBeHidden();
      await expect(page.getByTestId("accounts-view")).toContainText(
        "Emergency Sub",
      );

      // Edit Emergency Sub -> rename to Holiday Sub
      const editBtn = page.getByRole("button", { name: /Edit Emergency Sub/i });
      await editBtn.click();
      await expect(page.getByTestId("account-form-dialog")).toBeVisible();
      await page.getByTestId("account-form-name").fill("Holiday Sub");
      await page.getByTestId("account-form-submit").click();
      await expect(page.getByTestId("account-form-dialog")).toBeHidden();
      await expect(page.getByTestId("accounts-view")).toContainText(
        "Holiday Sub",
      );

      // Archive Holiday Sub (with Wave 1 confirmation) -> hidden from default list, visible with Show archived, then restored
      await page
        .getByRole("button", { name: /Archive Holiday Sub/i })
        .click();
      await expect(page.getByTestId("account-archive-confirm-dialog")).toBeVisible();
      await page.getByTestId("account-archive-confirm").click();
      await expect(page.getByTestId("account-archive-confirm-dialog")).toBeHidden();
      await expect(page.getByTestId("accounts-view")).not.toContainText(
        "Holiday Sub",
      );

      await page.getByTestId("accounts-show-archived").click();
      await expect(page.getByTestId("accounts-view")).toContainText(
        "Holiday Sub",
      );

      await page
        .getByRole("button", { name: /Restore Holiday Sub/i })
        .click();
      await page.getByTestId("accounts-show-archived").click();
      await expect(page.getByTestId("accounts-view")).toContainText(
        "Holiday Sub",
      );

      // Switch to Polish via header 22-locale picker and verify PL copy + zero raw keys
      await page.getByTestId("header-locale-toggle").click();
      await page.getByTestId("header-locale-option-pl").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");
      await expect(page.getByTestId("accounts-view")).toContainText("Konta");
      await assertNoRawTranslationKeys(page);

      // Responsive zero-overflow check at 360 / 768 / 1440 px
      for (const width of [360, 768, 1440] as const) {
        await page.setViewportSize({ width, height: 900 });
        const overflow = await page.evaluate<number>(
          "document.documentElement.scrollWidth - window.innerWidth",
        );
        expect(
          overflow,
          `Accounts horizontal overflow at ${width}px`,
        ).toBeLessThanOrEqual(1);
      }

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
