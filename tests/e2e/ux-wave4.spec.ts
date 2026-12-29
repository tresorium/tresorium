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

function addDaysIso(baseIso: string, days: number): string {
  const d = new Date(`${baseIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function assertNoRawTranslationKeys(
  page: Page,
  routeLabel: string,
): Promise<void> {
  const bodyText = await page.locator("body").innerText();
  expect(
    bodyText,
    `Raw translation key leaked on ${routeLabel}`,
  ).not.toMatch(
    /\b(quickEntry|accounts|onboarding|dashboard|appearance|nav|modules|states|common|wealthHub|confirm|security|budgets|rules|business|netWorth|portfolio|brokerSync|emergencyVault|personalLoans|capture|archive|receipt|assistant|aiSettings|connections|valuations|crypto|metals|bonds|property|dataHealth|import|contracts|goals|treso|personalInflation|projects|taxReport|forecast|household|banks|cashflow|settlements|subscriptions)\.[a-zA-Z0-9_.-]+\b/,
  );
}

async function signUpPolishAndEnableModules(
  page: Page,
  baseUrl: string,
): Promise<{ readonly email: string; readonly password: string }> {
  const email = `wave4-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
  const password = `Wave4!-${crypto.randomBytes(6).toString("hex")}`;

  await page.goto(baseUrl);
  await expect(page.locator("html")).toHaveAttribute("lang", "pl");
  await page.getByTestId("tab-signup").click();
  await page.getByTestId("signup-name").fill("Marek Fala4");
  await page.getByTestId("signup-email").fill(email);
  await page.getByTestId("signup-password").fill(password);
  await page.getByTestId("signup-submit").click();
  await expect(page.getByTestId("onboarding-form")).toBeVisible({
    timeout: 15_000,
  });
  await page.getByTestId("onboarding-submit").click();
  await expect(page.getByTestId("dashboard-view")).toBeVisible({
    timeout: 20_000,
  });

  await page.evaluate(async () => {
    const csrfRes = await fetch("/api/security/csrf", {
      credentials: "include",
    });
    const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
    const res = await fetch("/api/v1/modules", {
      method: "PUT",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
        "idempotency-key": `w4-mods-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({
        enabledModules: [
          "budgets",
          "goals",
          "subscriptions_cards",
          "receipts_invoices",
          "investments_net_worth",
          "household",
          "country_packs",
          "data_health",
          "projects",
          "personal_loans",
          "contracts",
          "asset_costs",
          "personal_inflation",
          "family_allowances",
          "emergency_vault",
        ],
      }),
    });
    if (!res.ok) throw new Error(`PUT /api/v1/modules failed: ${res.status}`);
  });

  return { email, password };
}

test.describe.serial("UX Audit Wave 4 (Go-Live Stabilization) E2E Suite", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let baseUrl: string;
  let e2eTmpDir: string;

  test.beforeAll(async () => {
    test.setTimeout(90_000);
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    e2eTmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-wave4-e2e-"),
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
    await app.listen({ port: freePort, host: "127.0.0.1" });
  });

  test.afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (e2eTmpDir) {
      await fs.rm(e2eTmpDir, { recursive: true, force: true });
    }
  });

  test("verifies all Wave 4 P0 and P1 go-live regressions across desktop and 390px mobile", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: "pl-PL",
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      const creds = await signUpPolishAndEnableModules(page, baseUrl);
      const todayIso = new Date().toISOString().slice(0, 10);

      // Seed comprehensive domain fixtures for all Wave 4 scenarios
      const seeded = await page.evaluate(
        async ({ today, contractEndsOn }) => {
          const csrfRes = await fetch("/api/security/csrf", {
            credentials: "include",
          });
          const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
          const reqJson = async (
            url: string,
            body: unknown,
            method: "POST" | "PUT" = "POST",
          ) => {
            const res = await fetch(url, {
              method,
              credentials: "include",
              headers: {
                "content-type": "application/json",
                "x-csrf-token": csrfToken,
                "idempotency-key": `w4-seed-${crypto.randomUUID()}`,
              },
              body: JSON.stringify(body),
            });
            if (!res.ok) {
              throw new Error(
                `${method} ${url} failed: ${res.status} ${await res.text()}`,
              );
            }
            return res.json();
          };

          const acc1 = (await reqJson("/api/v1/accounts", {
            name: "Konto Główne Fala4",
            kind: "checking",
            currency: "PLN",
            visibility: "private",
            openingBalanceMinor: "2000000",
            openingBalanceOn: "2025-01-01",
          })) as { account: { id: string } };

          const acc2 = (await reqJson("/api/v1/accounts", {
            name: "Konto Oszczędnościowe Fala4",
            kind: "savings",
            currency: "PLN",
            visibility: "shared",
            openingBalanceMinor: "5000000",
            openingBalanceOn: "2025-01-01",
          })) as { account: { id: string } };

          const incCat = (await reqJson("/api/v1/categories", {
            name: "Pensja Fala4",
            kind: "income",
            visibility: "shared",
          })) as { category: { id: string } };

          const expCatPrivate = (await reqJson("/api/v1/categories", {
            name: "Zakupy Prywatne Fala4",
            kind: "expense",
            visibility: "private",
          })) as { category: { id: string } };

          const expCatShared = (await reqJson("/api/v1/categories", {
            name: "Zakupy Codzienne Fala4",
            kind: "expense",
            visibility: "shared",
          })) as { category: { id: string } };

          const tx1 = (await reqJson("/api/v1/transactions", {
            accountId: acc1.account.id,
            bookedOn: today,
            amountMinor: "-12345",
            payee: "Sklep Główny Fala4",
            title: "Zakupy Główne Fala4",
            categoryId: expCatPrivate.category.id,
          })) as { transaction: { id: string; revision: string } };

          await reqJson("/api/v1/transactions", {
            accountId: acc2.account.id,
            bookedOn: today,
            amountMinor: "1200000",
            payee: "Bank Oszczędności Fala4",
            title: "Odsetki Oszczędnościowe Fala4",
            categoryId: incCat.category.id,
          });

          await reqJson("/api/v1/transactions", {
            accountId: acc2.account.id,
            bookedOn: today,
            amountMinor: "-450000",
            payee: "Wspólnota Fala4",
            title: "Czynsz Fala4",
            categoryId: expCatShared.category.id,
          });

          // Receipt with 2 items totaling 80.90 PLN
          const form = new FormData();
          const pdfBytes = new Blob(
            [
              "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj\n%%EOF\n",
            ],
            { type: "application/pdf" },
          );
          form.append("file", pdfBytes, "wave4-receipt.pdf");
          form.append("docType", "receipt");
          form.append("visibility", "private");
          form.append("capturedOn", today);
          form.append("currency", "PLN");
          form.append("totalMinor", "8090");
          form.append("vendorName", "Sklep Paragon Fala4");
          const docRes = await fetch("/api/v1/documents", {
            method: "POST",
            credentials: "include",
            headers: {
              "x-csrf-token": csrfToken,
              "idempotency-key": `w4-doc-${crypto.randomUUID()}`,
            },
            body: form,
          });
          if (!docRes.ok) {
            throw new Error(`POST /api/v1/documents failed: ${docRes.status}`);
          }
          const docJson = (await docRes.json()) as { document: { id: string } };
          await reqJson(
            `/api/v1/documents/${docJson.document.id}/items`,
            {
              items: [
                {
                  label: "Chleb rzemieślniczy",
                  quantityMilli: 1000,
                  grossMinor: "3000",
                  discountMinor: "0",
                },
                {
                  label: "Kawa ziarnista",
                  quantityMilli: 1000,
                  grossMinor: "5090",
                  discountMinor: "0",
                },
              ],
            },
            "PUT",
          );

          // Forecast scheduled flow
          const flowRes = (await reqJson("/api/v1/scheduled-flows", {
            accountId: acc1.account.id,
            label: "Czynsz Testowy Fala4",
            kind: "expense",
            amountMinor: "250000",
            currency: "PLN",
            cadence: "monthly",
            startOn: today,
          })) as { scheduledFlow: { id: string } };

          // Contract with undecided notice deadline in 5 days
          const contractRes = (await reqJson("/api/v1/contracts", {
            name: "Umowa Pilna Fala4",
            kind: "telecom",
            visibility: "shared",
            startsOn: "2025-01-01",
            endsOn: contractEndsOn,
            autoRenew: true,
            renewalMinor: "9900",
            renewalCurrency: "PLN",
            noticeUnit: "days",
            noticeCount: 30,
          })) as { contract: { id: string } };

          // Property for Privacy Mode check (650 000,00 zł)
          const propRes = (await reqJson("/api/v1/assets/properties", {
            visibility: "shared",
            assetKind: "real_estate",
            name: "Mieszkanie Fala4",
            currency: "PLN",
            acquiredOn: "2024-05-10",
            acquisitionCostMinor: "65000000",
          })) as { property: { id: string } };

          // Crypto: buy 1.0 BTC + sell 0.7 BTC -> net 0.3 BTC + manual spot quote 400,000 PLN
          await reqJson("/api/v1/crypto/manual-positions", {
            visibility: "shared",
            chain: "bitcoin",
            symbol: "BTC",
            tradeKind: "buy",
            quantity: { atoms: "100000000", scale: 8 },
            costBasis: { minor: "35000000", currency: "PLN" },
            acquiredAt: `${today}T09:00:00.000Z`,
          });
          await reqJson("/api/v1/crypto/manual-positions", {
            visibility: "shared",
            chain: "bitcoin",
            symbol: "BTC",
            tradeKind: "sell",
            quantity: { atoms: "70000000", scale: 8 },
            costBasis: { minor: "28000000", currency: "PLN" },
            acquiredAt: `${today}T10:00:00.000Z`,
          });
          await reqJson("/api/v1/valuations/batch", {
            valuationDay: today,
            entries: [
              {
                visibility: "shared",
                kind: "crypto",
                instrument: "bitcoin",
                currency: "PLN",
                priceDecimal: "400000",
              },
            ],
          });

          // Backfill net worth snapshot so chart mounts on /net-worth
          await reqJson("/api/v1/net-worth/backfill", {
            view: "all",
            baseCurrency: "PLN",
            publish: true,
          });

          return {
            acc1Id: acc1.account.id,
            acc2Id: acc2.account.id,
            tx1Id: tx1.transaction.id,
            tx1Revision: tx1.transaction.revision,
            docId: docJson.document.id,
            flowId: flowRes.scheduledFlow.id,
            contractId: contractRes.contract.id,
            propId: propRes.property.id,
          };
        },
        {
          today: todayIso,
          contractEndsOn: addDaysIso(todayIso, 35),
        },
      );

      // === #11 Cold direct entry to /business/accountant (fresh page, NEVER visited /business) ===
      const coldPage = await context.newPage();
      const coldCsp = attachStrictCspCollectors(coldPage);
      await coldPage.goto(`${baseUrl}/business/accountant`);
      await expect(
        coldPage.getByTestId("accountant-pack-workspace-required"),
      ).toBeVisible({
        timeout: 15_000,
      });
      await assertNoRawTranslationKeys(coldPage, "/business/accountant (cold)");
      const coldBody = await coldPage.locator("body").innerText();
      expect(coldBody).not.toContain("business.accountantPackPageTitle");
      expect(coldBody).not.toContain("business.accountantPackPageSubtitle");
      expect(coldBody).not.toContain("business.accountantPackTitle");
      expect(coldCsp.cspViolations).toEqual([]);
      expect(coldCsp.pageErrors).toEqual([]);
      await coldPage.close();

      // === #12 /net-worth: 0 CSP violations + chart caption strictly below chart container ===
      await page.goto(`${baseUrl}/net-worth`);
      await expect(page.getByTestId("net-worth-view")).toBeVisible({
        timeout: 15_000,
      });
      await assertNoRawTranslationKeys(page, "/net-worth");
      const captionEl = page.getByTestId("net-worth-chart-caption");
      if (await captionEl.isVisible()) {
        const chartEl = page.getByTestId("net-worth-chart");
        const chartBox = await chartEl.boundingBox();
        const captionBox = await captionEl.boundingBox();
        expect(chartBox).not.toBeNull();
        expect(captionBox).not.toBeNull();
        expect(captionBox!.y).toBeGreaterThanOrEqual(
          chartBox!.y + chartBox!.height - 2,
        );
      }
      expect(cspViolations, "CSP violations on /net-worth").toEqual([]);

      // === #1 /crypto: buy 1.0 BTC + sell 0.7 BTC -> values net 0.3 BTC (120 000,00 zł), NOT 400 000,00 zł ===
      await page.goto(`${baseUrl}/crypto`);
      await expect(page.getByTestId("crypto-holdings-value")).toBeVisible({
        timeout: 15_000,
      });
      const cryptoValText = (
        await page.getByTestId("crypto-holdings-value").innerText()
      ).replace(/\s+/g, " ");
      expect(cryptoValText).toContain("120 000");
      expect(cryptoValText).not.toContain("400 000");

      // === #13 /banks: multiline PEM key preserves newlines while masked ===
      await page.goto(`${baseUrl}/banks`);
      await expect(page.getByTestId("banks-page")).toBeVisible({
        timeout: 15_000,
      });
      if (await page.getByTestId("banks-toggle-config-btn").isVisible()) {
        await page.getByTestId("banks-toggle-config-btn").click();
      }
      if (await page.getByTestId("banks-open-manual-config-btn").isVisible()) {
        await page.getByTestId("banks-open-manual-config-btn").click();
      }
      const pemInput = page.getByTestId("banks-private-key-input");
      await expect(pemInput).toBeVisible();
      await expect(pemInput).toHaveJSProperty("tagName", "TEXTAREA");
      await expect(pemInput).toHaveAttribute("data-masked", "true");
      const samplePem =
        "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----";
      await pemInput.fill(samplePem);
      expect(await pemInput.inputValue()).toBe(samplePem);
      await page.getByTestId("banks-toggle-key-visibility").click();
      await expect(pemInput).toHaveAttribute("data-masked", "false");
      expect(await pemInput.inputValue()).toBe(samplePem);

      // === #16 /accounts -> /transactions?accountId=... filters history ===
      await page.goto(`${baseUrl}/accounts`);
      await expect(
        page.getByTestId(`account-transactions-${seeded.acc1Id}`),
      ).toBeVisible({ timeout: 15_000 });
      await page.getByTestId(`account-transactions-${seeded.acc1Id}`).click();
      await expect(page).toHaveURL(
        new RegExp(`/transactions\\?.*accountId=${seeded.acc1Id}`),
      );
      const accFilterBadge = page.getByTestId("transactions-filter-account-badge");
      await expect(accFilterBadge).toBeVisible({ timeout: 15_000 });
      await expect(accFilterBadge).toContainText("Konto Główne Fala4");
      await expect(page.locator("body")).toContainText("Sklep Główny Fala4");
      await expect(page.locator("body")).not.toContainText(
        "Bank Oszczędności Fala4",
      );

      // === #8 Repeated "Dodaj przychód" while already on /transactions switches back to income ===
      await page.goto(`${baseUrl}/transactions?kind=income`);
      await expect(page.getByTestId("quick-entry-sign-income")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await page.getByTestId("quick-entry-sign-expense").click();
      await expect(page.getByTestId("quick-entry-sign-expense")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      // Trigger Cmd+K -> Add Income while already on /transactions?kind=income
      await page.getByTestId("cmdk-trigger").click();
      await expect(page.getByTestId("command-palette-dialog")).toBeVisible();
      await page
        .getByTestId("command-palette-dialog")
        .locator("[cmdk-item]")
        .filter({ hasText: /przychód/i })
        .first()
        .click();
      await expect(page.getByTestId("quick-entry-sign-income")).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      // === #15 & #10 /receipts/:id: items count KPI ("2", not "80,90 zł") + dirty navigation guard ===
      await page.goto(`${baseUrl}/receipts/${seeded.docId}`);
      await expect(page.getByTestId("receipt-detail-screen")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("receipt-kpi-items-count")).toHaveText("2");
      await expect(page.getByTestId("receipt-kpi-items-sum")).toContainText(
        "80,90",
      );
      // Dirty metadata guard on Back navigation
      await page.getByTestId("receipt-tab-metadata").click();
      const vendorField = page.locator("#receipt-vendor");
      await expect(vendorField).toBeVisible();
      await vendorField.fill("Zmieniony Sklep Niezapisany");
      await expect(page.getByTestId("receipt-metadata-dirty")).toBeVisible();
      await page.getByTestId("receipt-back-btn").click();
      await expect(page.getByTestId("receipt-dirty-nav-dialog")).toBeVisible();
      await page.getByTestId("receipt-dirty-nav-stay").click();
      await expect(page.getByTestId("receipt-dirty-nav-dialog")).toBeHidden();
      expect(page.url()).toContain(`/receipts/${seeded.docId}`);
      await page.getByTestId("receipt-back-btn").click();
      await page.getByTestId("receipt-dirty-nav-discard").click();
      await expect(page).toHaveURL(/\/archive|\/capture/);

      // === #10 /forecast: confirm dialog before deleting scheduled flow ===
      await page.goto(`${baseUrl}/forecast`);
      await expect(
        page.getByTestId(`forecast-delete-flow-${seeded.flowId}`),
      ).toBeVisible({ timeout: 15_000 });
      await page.getByTestId(`forecast-delete-flow-${seeded.flowId}`).click();
      await expect(page.getByTestId("forecast-delete-flow-dialog")).toBeVisible();
      await page.getByTestId("forecast-delete-flow-cancel").click();
      await expect(
        page.getByTestId(`forecast-delete-flow-${seeded.flowId}`),
      ).toBeVisible();
      await page.getByTestId(`forecast-delete-flow-${seeded.flowId}`).click();
      await page.getByTestId("forecast-delete-flow-confirm").click();
      await expect(
        page.getByTestId(`forecast-delete-flow-${seeded.flowId}`),
      ).toBeHidden({ timeout: 10_000 });

      // === #17 /contracts: urgent deadline alert for decision='undecided' + notice date dialog ===
      await page.goto(`${baseUrl}/contracts`);
      await expect(
        page.getByTestId(`contract-urgent-row-${seeded.contractId}`),
      ).toBeVisible({ timeout: 15_000 });
      await page
        .getByTestId(`contract-urgent-send-notice-${seeded.contractId}`)
        .click();
      await expect(page.getByTestId("contract-notice-date-input")).toBeVisible();
      await page.keyboard.press("Escape");

      // === #9 Privacy Mode: QuickEntry split gate, Property, Cashflow conservation ===
      // QuickEntry split dialog hides split inputs behind privacy gate
      await page.goto(`${baseUrl}/transactions`);
      await expect(page.getByTestId(`tx-split-btn-${seeded.tx1Id}`)).toBeVisible({
        timeout: 15_000,
      });
      await page.getByTestId("privacy-mode-toggle").click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-privacy-mode",
        "true",
      );
      await page.getByTestId(`tx-split-btn-${seeded.tx1Id}`).click();
      await expect(page.getByTestId("split-dialog")).toBeVisible();
      await expect(page.getByTestId("split-privacy-gate")).toBeVisible();
      await expect(page.getByTestId("split-row-amount-0")).toHaveCount(0);
      await expect(page.getByTestId("split-dialog-submit")).toBeDisabled();
      await page.getByTestId("split-privacy-reveal-btn").click();
      await expect(page.getByTestId("split-row-amount-0")).toBeVisible();
      await page.keyboard.press("Escape");

      // Property acquisition cost masked in DOM
      await page.goto(`${baseUrl}/property`);
      await expect(
        page.getByTestId(`property-cost-meta-${seeded.propId}`),
      ).toBeVisible({ timeout: 15_000 });
      await page.getByTestId("privacy-mode-toggle").click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-privacy-mode",
        "true",
      );
      const maskedPropCost = await page
        .getByTestId(`property-cost-meta-${seeded.propId}`)
        .innerText();
      expect(maskedPropCost).not.toContain("650");
      expect(maskedPropCost).toContain("••••");

      // Cashflow collapsible conservation note masked in DOM
      await page.goto(`${baseUrl}/cashflow`);
      await expect(page.getByTestId("cashflow-view")).toBeVisible({
        timeout: 15_000,
      });
      await page.getByTestId("privacy-mode-toggle").click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-privacy-mode",
        "true",
      );
      const detailsSummary = page
        .locator('[data-testid="cashflow-view"] details > summary')
        .first();
      if (await detailsSummary.isVisible()) {
        await detailsSummary.click();
        const noteText = await page
          .getByTestId("cashflow-conservation-note")
          .innerText();
        expect(noteText).not.toContain("12 000");
        expect(noteText).toContain("••••");
      }

      // Turn Privacy Mode off again
      await page.getByTestId("privacy-mode-toggle").click();
      await expect(page.locator("html")).not.toHaveAttribute(
        "data-privacy-mode",
        "true",
      );

      // === #10 /settlements: stale preview snapshot guard blocks publish & refreshes ===
      await page.goto(`${baseUrl}/settlements`);
      await expect(page.getByTestId("settlements-view")).toBeVisible({
        timeout: 15_000,
      });
      // Select our private transaction via preview API & verify UI rejects stale publish
      await page.getByTestId("settlement-source-select").click();
      await page
        .locator('[role="option"]')
        .filter({ hasText: "Sklep Główny Fala4" })
        .first()
        .click();
      await page.getByTestId("settlement-preview-btn").click();
      await expect(
        page.getByTestId("settlement-preview-dialog"),
      ).toBeVisible({ timeout: 10_000 });
      // Mutate source transaction behind the scenes before confirming publish
      await page.evaluate(
        async ({ txId, revision }) => {
          const csrfRes = await fetch("/api/security/csrf", {
            credentials: "include",
          });
          const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
          const patchRes = await fetch(`/api/v1/transactions/${txId}`, {
            method: "PATCH",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": `w4-patch-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              revision,
              amountMinor: "-19999",
            }),
          });
          if (!patchRes.ok) {
            throw new Error(
              `PATCH /api/v1/transactions failed: ${patchRes.status} ${await patchRes.text()}`,
            );
          }
        },
        { txId: seeded.tx1Id, revision: seeded.tx1Revision },
      );
      await page.getByTestId("settlement-confirm-publish-btn").click();
      await expect(page.getByTestId("settlement-preview-error")).toBeVisible({
        timeout: 10_000,
      });
      // Dialog remains open with refreshed preview amount (199,99)
      await expect(
        page.getByTestId("settlement-preview-dialog"),
      ).toContainText("199,99");
      await page.keyboard.press("Escape");

      // === #18 /archive: search input keeps full width on desktop (not ~179px) ===
      await page.goto(`${baseUrl}/archive`);
      await expect(page.getByTestId("archive-search-input")).toBeVisible({
        timeout: 15_000,
      });
      const archiveInputBox = await page
        .getByTestId("archive-search-input")
        .boundingBox();
      expect(archiveInputBox).not.toBeNull();
      expect(archiveInputBox!.width).toBeGreaterThanOrEqual(360);

      // === #7 /onboarding revisit preserves all previously enabled modules ===
      await page.goto(`${baseUrl}/onboarding`);
      await expect(page.getByTestId("onboarding-form")).toBeVisible({
        timeout: 15_000,
      });
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible({
        timeout: 15_000,
      });
      const enabledAfterOnboarding = await page.evaluate(async () => {
        const res = await fetch("/api/v1/modules", { credentials: "include" });
        const body = (await res.json()) as { enabledModules: string[] };
        return body.enabledModules;
      });
      for (const expectedMod of [
        "contracts",
        "projects",
        "investments_net_worth",
        "receipts_invoices",
        "emergency_vault",
      ]) {
        expect(
          enabledAfterOnboarding,
          `Module ${expectedMod} must stay enabled after revisiting /onboarding`,
        ).toContain(expectedMod);
      }

      // === #15 & #18 Mobile 390×844: compact <= 2-row topbar + Receipt 3rd tab visible ===
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${baseUrl}/receipts/${seeded.docId}`);
      await expect(page.getByTestId("receipt-detail-screen")).toBeVisible({
        timeout: 15_000,
      });
      const headerBox = await page.locator("header.tr-shell-header").boundingBox();
      expect(headerBox).not.toBeNull();
      expect(
        headerBox!.height,
        "Mobile topbar should stay compact (max 2 rows, <= 124px)",
      ).toBeLessThanOrEqual(124);

      for (const tabId of [
        "receipt-tab-summary",
        "receipt-tab-items",
        "receipt-tab-metadata",
      ]) {
        const tabBox = await page.getByTestId(tabId).boundingBox();
        expect(tabBox, `Mobile tab ${tabId} bounding box`).not.toBeNull();
        expect(tabBox!.x).toBeGreaterThanOrEqual(0);
        expect(tabBox!.x + tabBox!.width).toBeLessThanOrEqual(391);
      }

      const mobileOverflow = await page.evaluate<number>(
        "document.documentElement.scrollWidth - window.innerWidth",
      );
      expect(mobileOverflow).toBeLessThanOrEqual(1);

      // === #18 /personal-inflation on 390px mobile: "Zmień porównywany okres" opens & reveals dates ===
      await page.goto(`${baseUrl}/personal-inflation`);
      await expect(page.getByTestId("personal-inflation-page")).toBeVisible({
        timeout: 15_000,
      });
      const changePeriodCta = page.getByTestId(
        "personal-inflation-change-period-cta",
      );
      if (await changePeriodCta.isVisible()) {
        await changePeriodCta.click();
        await expect(
          page.getByTestId("personal-inflation-controls-card"),
        ).toBeInViewport();
      }

      // === #11 Cold /business/accountant inside an active JDG Business workspace (full AccountantPackPage H1/subtitle) ===
      await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const createRes = await fetch("/api/v1/workspaces/business", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({
            name: "Studio Fala4 JDG",
            country: "PL",
            taxId: null,
            baseCurrency: "PLN",
          }),
        });
        if (!createRes.ok) {
          throw new Error(
            `POST /api/v1/workspaces/business failed: ${createRes.status} ${await createRes.text()}`,
          );
        }
        const created = (await createRes.json()) as {
          workspace: { id: string };
        };
        const switchRes = await fetch("/api/v1/workspaces/switch", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({ workspaceId: created.workspace.id }),
        });
        if (!switchRes.ok) {
          throw new Error(`Switch to business failed: ${switchRes.status}`);
        }
      });

      const coldBizPage = await context.newPage();
      const coldBizCsp = attachStrictCspCollectors(coldBizPage);
      await coldBizPage.goto(`${baseUrl}/business/accountant`);
      await expect(
        coldBizPage.getByTestId("accountant-pack-page"),
      ).toBeVisible({ timeout: 15_000 });
      await assertNoRawTranslationKeys(
        coldBizPage,
        "/business/accountant (business cold)",
      );
      const coldBizH1 = await coldBizPage.locator("h1").first().innerText();
      expect(coldBizH1).not.toContain("business.");
      expect(coldBizH1.trim().length).toBeGreaterThan(3);
      expect(coldBizCsp.cspViolations).toEqual([]);
      expect(coldBizCsp.pageErrors).toEqual([]);
      await coldBizPage.close();

      expect(cspViolations, "Zero CSP violations across Wave 4").toEqual([]);
      expect(pageErrors, "Zero uncaught page errors across Wave 4").toEqual([]);
      expect(creds.email).toBeTruthy();
    } finally {
      await context.close();
    }
  });
});
