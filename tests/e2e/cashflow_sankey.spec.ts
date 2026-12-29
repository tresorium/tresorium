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
    /\b(cashflow|quickEntry|accounts|onboarding|dashboard|appearance|nav|modules|states|common)\.[a-zA-Z0-9_.-]+\b/,
  );
}

test.describe.serial("M1-17 · Dashboard & Cashflow Sankey E2E (CSP, 360px/1440px, TanStack Table, Drill-Down, PL locale)", () => {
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

  test("renders /cashflow Sankey canvas, TanStack Table, drill-down, year editing, Polish localization, 360px/1440px zero overflow, and 0 CSP violations", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 360, height: 800 },
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      const email = `cf-e2e-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `CfE2e!-${crypto.randomBytes(6).toString("hex")}`;

      // 1. Sign up & finish onboarding (PL locale so we also assert Polish localization!)
      await page.goto(baseUrl);
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Cashflow Tester");
      await page.getByTestId("signup-email").fill(email);
      await page.getByTestId("signup-password").fill(password);
      await page.getByTestId("signup-submit").click();
      await expect(page.getByTestId("onboarding-form")).toBeVisible();
      await page.getByRole("button", { name: "Polski" }).click();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();

      // 2. Seed checking account, salary income (+10000), uncategorized expense (-12000) -> deficit 2000
      const todayIso = new Date().toISOString().slice(0, 10);
      await page.evaluate(async (today: string) => {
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
              "idempotency-key": `cf-${crypto.randomUUID()}`,
            },
            body: JSON.stringify(body),
          });
          if (!res.ok) throw new Error(`POST ${url} failed: ${res.status}`);
          return res.json();
        };

        const accRes = (await postJson("/api/v1/accounts", {
          name: "ROR Główny",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "50000",
          openingBalanceOn: "2025-01-01",
        })) as { account: { id: string } };

        const catRes = (await postJson("/api/v1/categories", {
          name: "Wynagrodzenie",
          kind: "income",
          visibility: "shared",
        })) as { category: { id: string } };

        await postJson("/api/v1/transactions", {
          accountId: accRes.account.id,
          bookedOn: today,
          amountMinor: "10000",
          payee: "Pracodawca",
          title: "Pensja",
          categoryId: catRes.category.id,
        });

        await postJson("/api/v1/transactions", {
          accountId: accRes.account.id,
          bookedOn: today,
          amountMinor: "-12000",
          payee: "Sklep",
          title: "Zakup bez kategorii",
        });
      }, todayIso);

      // 3. Visit /cashflow at 360px mobile viewport
      await page.goto(`${baseUrl}/cashflow`);
      await expect(page.getByTestId("cashflow-view")).toBeVisible();
      // Wave 3: On mobile (<640px), vertical flow bars render by default (zero 2-axis scrolling)
      const mobileFlows = page.getByTestId("cashflow-mobile-flows");
      await expect(mobileFlows).toBeVisible();
      await expect(mobileFlows).toContainText("Finansowanie niedoboru");
      await expect(mobileFlows).toContainText("Wydatki bez kategorii");

      const mobileOverflow = await page.evaluate<number>(
        "document.documentElement.scrollWidth - window.innerWidth",
      );
      expect(mobileOverflow).toBeLessThanOrEqual(1);

      // Mobile user can switch on demand to the Sankey diagram (horizontally contained inside card)
      await page.getByTestId("cashflow-mobile-view-sankey").click();
      await expect(page.getByTestId("cashflow-sankey-canvas")).toBeVisible();
      const canvasEl = page.locator('[data-testid="cashflow-sankey-canvas"] canvas');
      await expect(canvasEl.first()).toBeVisible();
      const canvasBox = await canvasEl.first().boundingBox();
      expect(canvasBox).not.toBeNull();
      expect(canvasBox!.width).toBeGreaterThanOrEqual(550);
      expect(canvasBox!.height).toBeGreaterThanOrEqual(300);

      const mobileSankeyOverflow = await page.evaluate<number>(
        "document.documentElement.scrollWidth - window.innerWidth",
      );
      expect(mobileSankeyOverflow).toBeLessThanOrEqual(1);

      // Mobile breakdown renders stacked cards instead of horizontal-scrolling table
      const mobileCards = page.getByTestId("cashflow-table-mobile-cards");
      await expect(mobileCards).toBeVisible();
      await expect(mobileCards).toContainText("Finansowanie niedoboru");
      await expect(mobileCards).toContainText("Wydatki bez kategorii");
      await assertNoRawTranslationKeys(page);

      // 4. Switch to Yearly mode -> verify localized top expense (no raw "Uncategorized expenses") + Year Backspace editing
      await page.getByTestId("cashflow-mode-yearly").click();
      await expect(page.getByTestId("cashflow-yearly-panel")).toBeVisible();
      const yearlyPanelText = await page
        .getByTestId("cashflow-yearly-panel")
        .innerText();
      expect(yearlyPanelText).toContain("Wydatki bez kategorii");
      expect(yearlyPanelText).not.toContain("Uncategorized expenses");

      // Keyboard editing on year input: Backspace must NOT snap back
      const yearInput = page.getByTestId("cashflow-year-input");
      await yearInput.click();
      await yearInput.press("Backspace");
      const draftAfterBackspace = await yearInput.inputValue();
      expect(draftAfterBackspace).toHaveLength(3);
      await yearInput.type("5");
      expect(await yearInput.inputValue()).toMatch(/^\d{4}$/);

      // 5. Switch to 1440px desktop viewport, verify Sankey + drill-down to filtered transactions
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByTestId("cashflow-mode-sankey").click();
      await expect(page.getByTestId("cashflow-accessible-table")).toBeVisible();
      const desktopOverflow = await page.evaluate<number>(
        "document.documentElement.scrollWidth - window.innerWidth",
      );
      expect(desktopOverflow).toBeLessThanOrEqual(1);

      // Click Inspect on uncategorized expenses -> drills into /transactions with active filters
      await page.getByTestId("cashflow-drilldown-expense:uncategorized").click();
      await expect(page.getByTestId("transactions-active-filters")).toBeVisible();
      expect(page.url()).toContain("uncategorized=true");
      expect(page.url()).toContain("direction=outflow");

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
