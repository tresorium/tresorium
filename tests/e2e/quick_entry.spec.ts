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
    /\b(quickEntry|accounts|onboarding|dashboard|appearance|nav|modules|states|common)\.[a-zA-Z0-9_.-]+\b/,
  );
}

test.describe.serial("M1-11 · Mobile Quick Entry E2E (<= 5s entry, autoFocus, split dialog, void, CSP, 360px)", () => {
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

  test("posts a mobile quick entry in <= 5s with autoFocus, pre-selected last account & today date, splits -1.00 into -0.33/-0.33/-0.34, voids cleanly, and passes 360/768/1440 + CSP", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 360, height: 800 },
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      const email = `qe-e2e-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `QeE2e!-${crypto.randomBytes(6).toString("hex")}`;

      // 1. Sign up and complete quick onboarding
      await page.goto(baseUrl);
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Quick Entry Mobile");
      await page.getByTestId("signup-email").fill(email);
      await page.getByTestId("signup-password").fill(password);
      await page.getByTestId("signup-submit").click();
      await expect(page.getByTestId("onboarding-form")).toBeVisible();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();

      // 2. Seed 2 active accounts & 3 categories via authenticated browser session fetch
      const seedResult = await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };

        const postJson = async (url: string, body: Record<string, unknown>) => {
          const res = await fetch(url, {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": `seed-${crypto.randomUUID()}`,
            },
            body: JSON.stringify(body),
          });
          if (!res.ok) throw new Error(`Seed ${url} failed: ${res.status}`);
          return res.json();
        };

        const firstAcc = (await postJson("/api/v1/accounts", {
          name: "First Vault",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "10000",
          openingBalanceOn: "2026-01-01",
        })) as { account: { id: string; name: string; balanceAsOf: string } };

        const lastAcc = (await postJson("/api/v1/accounts", {
          name: "Everyday Card",
          kind: "payment",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "50000",
          openingBalanceOn: "2026-01-01",
        })) as { account: { id: string; name: string; balanceAsOf: string } };

        const catFood = (await postJson("/api/v1/categories", {
          name: "Coffee",
          kind: "expense",
          visibility: "shared",
        })) as { category: { id: string; name: string } };

        const catHome = (await postJson("/api/v1/categories", {
          name: "Household",
          kind: "expense",
          visibility: "shared",
        })) as { category: { id: string; name: string } };

        const catMisc = (await postJson("/api/v1/categories", {
          name: "Snacks",
          kind: "expense",
          visibility: "shared",
        })) as { category: { id: string; name: string } };

        return {
          firstAccName: firstAcc.account.name,
          lastAccName: lastAcc.account.name,
          today: lastAcc.account.balanceAsOf,
          catFoodId: catFood.category.id,
          catHomeId: catHome.category.id,
          catMiscId: catMisc.category.id,
        };
      });

      // 3. Navigate directly to Quick Entry on 360px mobile viewport
      await page.goto(`${baseUrl}/transactions`);
      await expect(page.getByTestId("quick-entry-form")).toBeVisible();
      await assertNoRawTranslationKeys(page);

      // Verify immediate autoFocus on decimal amount input
      const amountInput = page.getByTestId("quick-entry-amount");
      await expect(amountInput).toBeFocused();
      await expect(amountInput).toHaveAttribute("inputmode", "decimal");

      // Verify last visible active account and today's date are pre-filled
      await expect(page.getByTestId("quick-entry-account")).toContainText(
        seedResult.lastAccName,
      );
      await expect(page.getByTestId("quick-entry-date")).toHaveValue(
        seedResult.today,
      );

      // Strictly zero B2B fields in personal workspace DOM
      const formHtml = await page.getByTestId("quick-entry-form").innerHTML();
      expect(formHtml).not.toContain("tax_deductible_pct_bps");
      expect(formHtml).not.toContain("cost_center");
      expect(formHtml).not.toContain("quick-entry-tax-deductible");
      expect(formHtml).not.toContain("quick-entry-cost-center");

      // Zero financial data persisted in localStorage
      const lsLen = await page.evaluate<number>("window.localStorage.length");
      expect(lsLen).toBe(0);

      // 4. Measure <= 5s mobile entry: type amount + tap category + submit!
      const startMs = Date.now();
      await amountInput.fill("1.00");
      await page.getByTestId(`quick-entry-cat-${seedResult.catFoodId}`).click();
      await page.getByTestId("quick-entry-submit").click();

      const txRows = page.locator('[data-testid^="transaction-row-"]');
      await expect(txRows).toHaveCount(1);
      const elapsedMs = Date.now() - startMs;
      expect(elapsedMs).toBeLessThanOrEqual(5000);
      await expect(txRows.first()).toContainText("Coffee");
      await expect(txRows.first()).toContainText("Everyday Card");

      // 5. Split dialog: mobile-friendly sign toggle (no '-' key needed!) + live remaining delta + 3-way split (-0.33, -0.33, -0.34)
      await txRows
        .first()
        .locator('[data-testid^="tx-split-btn-"]')
        .click();
      await expect(page.getByTestId("split-dialog")).toBeVisible();
      await expect(page.getByTestId("split-row-sign-0")).toHaveText("-");
      await expect(page.getByTestId("split-row-sign-1")).toHaveText("-");

      // Pure positive decimal keypad input on mobile with '-' sign toggle active
      await page.getByTestId("split-row-amount-0").fill("0.33");
      await page.getByTestId("split-row-amount-1").fill("0.33");
      await page.getByTestId("split-add-row-btn").click();
      // Introduce 1 grosz mismatch (0.33 instead of 0.34) -> submit blocked cleanly with alert
      await page.getByTestId("split-row-amount-2").fill("0.33");
      await page.getByTestId("split-dialog-submit").click();
      await expect(page.getByTestId("split-dialog-error")).toBeVisible();

      // Fix remainder to exact 0.34 -> live delta shows Balanced -> save succeeds
      await page.getByTestId("split-row-amount-2").fill("0.34");
      await expect(page.getByTestId("split-remaining-delta")).toContainText(
        /Balanced|Zgodne/,
      );
      await page.getByTestId("split-dialog-submit").click();
      await expect(page.getByTestId("split-dialog")).toBeHidden();
      await expect(txRows.first()).toContainText(/Split \(3\)|Podział \(3\)/);

      // 6. Void transaction (with Wave 1 destructive confirmation) + verify toggling "Show voided" preserves in-progress form draft without unmounting
      await txRows
        .first()
        .locator('[data-testid^="tx-void-btn-"]')
        .click();
      await expect(page.getByTestId("tx-void-confirm-dialog")).toBeVisible();
      await page.getByTestId("tx-void-confirm-btn").click();
      await expect(page.getByTestId("tx-void-confirm-dialog")).toBeHidden();
      await expect(page.getByTestId("transactions-empty-state")).toBeVisible();

      await page.getByTestId("quick-entry-payee").fill("Keep My Draft");
      await page.getByTestId("transactions-show-voided").click();
      await expect(txRows).toHaveCount(1);
      await expect(txRows.first()).toContainText(/Voided|Unieważniona|Anulowana/);
      await expect(page.getByTestId("quick-entry-payee")).toHaveValue(
        "Keep My Draft",
      );

      // 7. Responsive zero-overflow check at 360 / 768 / 1440 px + PL switch
      for (const width of [360, 768, 1440] as const) {
        await page.setViewportSize({ width, height: 800 });
        const overflow = await page.evaluate<number>(
          "document.documentElement.scrollWidth - window.innerWidth",
        );
        expect(
          overflow,
          `QuickEntry horizontal overflow at ${width}px`,
        ).toBeLessThanOrEqual(1);
      }

      await page.getByTestId("header-locale-toggle").click();
      await page.getByTestId("header-locale-option-pl").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");
      await expect(page.getByTestId("quick-entry-view")).toContainText(
        "Szybki wpis",
      );
      await assertNoRawTranslationKeys(page);

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
