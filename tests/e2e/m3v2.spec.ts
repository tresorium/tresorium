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
      if (!isExpectedPreAuthProbe) {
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

function buildSampleMbankCsv(): string {
  return [
    "mBank S.A. Bankowość Detaliczna;",
    "#Klient;JAN KOWALSKI;",
    "#Za okres;2025-01-01;2025-12-31;",
    "#Waluta;PLN;",
    "",
    "#Data operacji;#Opis operacji;#Rachunek;#Kategoria;#Kwota;",
    "2025-01-02;WYNAGRODZENIE PRACODAWCA SP Z OO;eKonto 1140...;Inne;9500,00 PLN;",
    "2025-01-05;ZAKUP KARTA BIEDRONKA 1234 WARSZAWA;eKonto 1140...;Inne;-340,50 PLN;",
    "2025-01-08;PKN ORLEN STACJA 104;eKonto 1140...;Inne;-285,00 PLN;",
    "2025-01-10;SPOTIFY AB STOCKHOLM;eKonto 1140...;Inne;-29,99 PLN;",
    "2025-01-12;ROSSMANN SDP DROGERIA;eKonto 1140...;Inne;-112,40 PLN;",
    "2025-01-15;PAYU *ALLEGRO.PL;eKonto 1140...;Inne;-199,00 PLN;",
    "2025-01-18;PRZELEW WLASNY NA KONTO OSZCZEDNOSCIOWE;eKonto 1140...;Inne;-1000,00 PLN;",
    "2025-01-20;PIEKARNIA LOKALNA CENTRUM;eKonto 1140...;Inne;-45,00 PLN;",
    "2025-01-22;BP;eKonto 1140...;Inne;-60,00 PLN;",
  ].join("\n");
}

test.describe.serial("M3v2 · Wave A, Wave B & Wave C E2E (EN/PL, 390x844 mobile & 1440x900 desktop)", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let baseUrl: string;
  let e2eTmpDir: string;

  test.beforeAll(async () => {
    test.setTimeout(90_000);
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    e2eTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-m3v2-e2e-"));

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

  test("renders Day-0 dry-run First Sankey without DB commit, Data Health, and neutral OKI title in both EN and PL on 390x844 mobile with zero overflow and zero CSP errors", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const { cspViolations, consoleErrors, pageErrors, markAuthenticated } =
      attachStrictCspCollectors(page);

    try {
      const email = `m3v2-e2e-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `WaveA!-${crypto.randomBytes(6).toString("hex")}`;

      // 1. Sign up & complete onboarding in EN
      await page.goto(baseUrl);
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Wave A Tester");
      await page.getByTestId("signup-email").fill(email);
      await page.getByTestId("signup-password").fill(password);
      await page.getByTestId("signup-submit").click();
      await expect(page.getByTestId("onboarding-form")).toBeVisible();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();
      markAuthenticated();

      // Day-0 empty ledger CTA visible in EN at 390x844 with zero overflow
      await expect(page.getByTestId("dashboard-day0-import-cta")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Dashboard (EN, 390px)");

      // 2. Enable Wave A modules (data_health, country_packs, investments_net_worth) for PL,
      //    create a checking account with unknown opening balance + a private OKI portfolio.
      await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const meRes = await fetch("/api/me", { credentials: "include" });
        const me = (await meRes.json()) as { userId: string };

        const putPrefs = await fetch("/api/v1/preferences", {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `m3v2-prefs-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            locale: "en",
            country: "PL",
            baseCurrency: "PLN",
            timezone: "Europe/Warsaw",
            enabledModules: [
              "country_packs",
              "investments_net_worth",
              "data_health",
            ],
            onboardingCompleted: true,
          }),
        });
        if (!putPrefs.ok) {
          throw new Error(`PUT /api/v1/preferences failed: ${putPrefs.status}`);
        }

        const accRes = await fetch("/api/v1/accounts", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `m3v2-acc-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            name: "mBank eKonto",
            kind: "checking",
            currency: "PLN",
            visibility: "shared",
            openingBalanceMinor: "0",
            openingBalanceOn: "2025-01-01",
            openingState: "unknown",
          }),
        });
        if (!accRes.ok) {
          throw new Error(`POST /api/v1/accounts failed: ${accRes.status}`);
        }

        const okiRes = await fetch("/api/v1/portfolios", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `m3v2-oki-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            name: "XTB OKI E2E",
            visibility: "private",
            taxWrapper: "oki",
            assetClass: "etf",
            currency: "PLN",
            brokerName: "XTB",
            oki: {
              taxpayerId: me.userId,
              taxpayerConfirmed: true,
              institutionName: "XTB",
              accountForm: "brokerage",
              openedOn: "2027-01-01",
            },
          }),
        });
        if (!okiRes.ok) {
          throw new Error(`POST /api/v1/portfolios failed: ${okiRes.status}`);
        }
      });

      // 3. Navigate to /import -> upload CSV -> preview (dry-run, DO NOT click Commit!)
      await page.goto(`${baseUrl}/import`);
      await expect(page.getByTestId("import-view")).toBeVisible();
      await assertNoHorizontalOverflow(page, "Import upload (EN, 390px)");

      await page.getByTestId("import-file-input").setInputFiles({
        name: "mbank-2025.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(buildSampleMbankCsv(), "utf8"),
      });
      await page.getByTestId("import-preview-button").click();

      // Verify Dry-Run First Sankey & Annual Summary rendered in EN BEFORE commit
      const sankeyCard = page.getByTestId("import-dryrun-sankey-card");
      await expect(sankeyCard).toBeVisible();
      await expect(page.getByTestId("import-dryrun-badge")).toContainText(
        "Dry-run preview",
      );
      await expect(page.getByTestId("import-dryrun-sankey-svg")).toBeVisible();
      await expect(page.getByTestId("import-dryrun-sankey-table")).toBeVisible();
      // 5 known Polish merchants (Biedronka, Orlen, Spotify, Rossmann, Allegro) of 7 eligible -> 2 to review
      await expect(page.getByTestId("import-dryrun-merchants")).toContainText(
        "5 of 7",
      );
      await expect(page.getByTestId("import-dryrun-merchants")).toContainText(
        "2 to review",
      );
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Import dry-run Sankey (EN, 390px)");

      // Assert ZERO transactions were written to the database during dry-run preview!
      const txCountDryRun = await page.evaluate(async () => {
        const res = await fetch("/api/v1/transactions?view=all", {
          credentials: "include",
        });
        const data = (await res.json()) as { transactions?: unknown[] };
        return data.transactions?.length ?? 0;
      });
      expect(txCountDryRun).toBe(0);

      // 4. Switch locale to PL via header language picker -> verify Polish Dry-Run First Sankey at 390x844
      await page.getByTestId("header-locale-toggle").click();
      await page.getByTestId("header-locale-option-pl").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");
      await expect(page.getByTestId("import-dryrun-badge")).toContainText(
        "Podgląd próbny",
      );
      await expect(page.getByTestId("import-dryrun-merchants")).toContainText(
        "5 z 7",
      );
      await expect(page.getByTestId("import-dryrun-sankey-table")).toContainText(
        "Zakupy spożywcze",
      );
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Import dry-run Sankey (PL, 390px)");

      // 5. Visit /data-health in PL at 390x844 -> verify unknown opening balance issue + zero overflow
      await page.goto(`${baseUrl}/data-health`);
      await expect(page.getByTestId("data-health-page")).toBeVisible();
      await expect(
        page.getByTestId("data-health-issue-OPENING_BALANCE_UNKNOWN"),
      ).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Data Health (PL, 390px)");

      // Switch to EN on /data-health and verify zero overflow + zero raw keys
      await page.getByTestId("header-locale-toggle").click();
      await page.getByTestId("header-locale-option-en").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await expect(
        page.getByTestId("data-health-issue-OPENING_BALANCE_UNKNOWN"),
      ).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Data Health (EN, 390px)");

      // 6. Visit /tax-report -> open OKI tab, verify neutral OKI public title in BOTH EN & PL, ZERO "OKI Tracker",
      //    and zero horizontal overflow at 390x844!
      await page.goto(`${baseUrl}/tax-report`);
      await expect(page.getByTestId("tax-report-tab-oki")).toBeVisible();
      await page.getByTestId("tax-report-tab-oki").click();
      const okiSection = page.getByTestId("oki-annual-summary");
      await expect(okiSection).toBeVisible();
      await expect(okiSection).toContainText("Asset value tax");
      const enTaxBody = await page.locator("body").innerText();
      expect(enTaxBody).not.toContain("OKI Tracker");
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Tax Report / OKI (EN, 390px)");

      // Switch to PL on /tax-report -> verify "Podatek od wartości aktywów" & ZERO "OKI Tracker"
      await page.getByTestId("header-locale-toggle").click();
      await page.getByTestId("header-locale-option-pl").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");
      await expect(okiSection).toContainText("Podatek od wartości aktywów");
      const plTaxBody = await page.locator("body").innerText();
      expect(plTaxBody).not.toContain("OKI Tracker");
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Tax Report / OKI (PL, 390px)");

      // 7. Also verify desktop 1440x900 viewport on /tax-report & /data-health
      await page.setViewportSize({ width: 1440, height: 900 });
      await assertNoHorizontalOverflow(page, "Tax Report / OKI (PL, 1440px)");

      expect(cspViolations).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("suppresses private OKI summary & API requests in shared (ours) view, restores cleanly in mine view, and enforces ledger cash attribution & I7 UI guards", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    const { cspViolations, consoleErrors, pageErrors, markAuthenticated } =
      attachStrictCspCollectors(page);

    try {
      const email = `m3v2-c1-c4-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `WaveA!-${crypto.randomBytes(6).toString("hex")}`;

      // 1. Sign up & onboard in EN
      await page.goto(baseUrl);
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Wave A Hardening");
      await page.getByTestId("signup-email").fill(email);
      await page.getByTestId("signup-password").fill(password);
      await page.getByTestId("signup-submit").click();
      await expect(page.getByTestId("onboarding-form")).toBeVisible();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();
      markAuthenticated();

      // 2. Enable PL + Wave A modules, create private settlement account + posted deposit +
      //    private OKI portfolio linked to that settlement account + private 2027 OKI-IN statement.
      const seeded = await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const meRes = await fetch("/api/me", { credentials: "include" });
        const me = (await meRes.json()) as { userId: string };

        const putPrefs = await fetch("/api/v1/preferences", {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `c1-prefs-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            locale: "en",
            country: "PL",
            baseCurrency: "PLN",
            timezone: "Europe/Warsaw",
            enabledModules: [
              "country_packs",
              "investments_net_worth",
              "data_health",
              "subscriptions_cards",
            ],
            onboardingCompleted: true,
          }),
        });
        if (!putPrefs.ok) {
          throw new Error(`PUT /api/v1/preferences failed: ${putPrefs.status}`);
        }

        const accRes = await fetch("/api/v1/accounts", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `c1-acc-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            name: "XTB Private Settlement",
            kind: "checking",
            currency: "PLN",
            visibility: "private",
            openingBalanceMinor: "0",
            openingBalanceOn: "2027-01-01",
            openingState: "known",
          }),
        });
        if (!accRes.ok) {
          throw new Error(`POST /api/v1/accounts failed: ${accRes.status}`);
        }
        const accJson = (await accRes.json()) as { account: { id: string } };
        const settlementAccountId = accJson.account.id;

        const txRes = await fetch("/api/v1/transactions", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `c1-tx-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            accountId: settlementAccountId,
            bookedOn: "2027-01-10",
            amountMinor: "100000",
            payee: "XTB Cash Transfer",
            title: "Initial funding 2027",
          }),
        });
        if (!txRes.ok) {
          throw new Error(`POST /api/v1/transactions failed: ${txRes.status}`);
        }
        const txJson = (await txRes.json()) as {
          transaction: { id: string };
        };

        const okiRes = await fetch("/api/v1/portfolios", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `c1-oki-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            name: "XTB Private Asset Tax",
            visibility: "private",
            taxWrapper: "oki",
            assetClass: "etf",
            currency: "PLN",
            brokerName: "XTB",
            settlementAccountId,
            oki: {
              taxpayerId: me.userId,
              taxpayerConfirmed: true,
              institutionName: "XTB",
              accountForm: "brokerage",
              openedOn: "2027-01-01",
            },
          }),
        });
        if (!okiRes.ok) {
          throw new Error(`POST /api/v1/portfolios failed: ${okiRes.status}`);
        }

        const stmtRes = await fetch("/api/v1/oki/2027/statements", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `c1-stmt-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            institutionRef: "XTB",
            accountRef: "PRIVATE-SECRET-STMT-77",
            statementKind: "oki_in",
            meanSMinor: "2500000",
            meanIMinor: "7700000",
            meanNMinor: "0",
            source: "OKI-IN 2027 PRIVATE PDF",
            confirmed: true,
          }),
        });
        if (!stmtRes.ok) {
          throw new Error(
            `POST /api/v1/oki/2027/statements failed: ${stmtRes.status}`,
          );
        }

        return {
          settlementAccountId,
          transactionId: txJson.transaction.id,
        };
      });

      // 3. C1: Navigate to /tax-report?year=2027 and open OKI tab -> verify summary loads in default (all) view
      await page.goto(`${baseUrl}/tax-report?year=2027`);
      await expect(page.getByTestId("tax-report-tab-oki")).toBeVisible();
      await page.getByTestId("tax-report-tab-oki").click();
      await expect(page.getByTestId("oki-annual-summary")).toBeVisible();
      await expect(page.getByTestId("oki-annual-summary")).toContainText(
        "PRIVATE-SECRET-STMT-77",
      );
      await expect(page.getByTestId("oki-annual-tax")).toContainText(
        /(?:PLN\s*17\.00|17[.,]00\s*(?:zł|PLN))/,
      );

      // Record ALL /api/v1/oki/ requests while switching to and browsing in shared ("ours") view
      const okiRequestsInOurs: string[] = [];
      let recordingOurs = false;
      page.on("request", (req) => {
        if (recordingOurs && req.url().includes("/api/v1/oki/")) {
          okiRequestsInOurs.push(req.url());
        }
      });

      recordingOurs = true;
      const pit38OursResponse = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/tax/pit38") &&
          res.url().includes("view=ours"),
      );
      await page.getByTestId("header-view-switcher-ours").click();
      await pit38OursResponse;

      await expect(
        page.getByTestId("tax-oki-shared-hidden-notice"),
      ).toBeVisible();
      await expect(page.getByTestId("oki-annual-summary")).toHaveCount(0);

      const oursEnBody = await page.locator("body").innerText();
      expect(oursEnBody).not.toContain("PRIVATE-SECRET-STMT-77");
      expect(oursEnBody).not.toContain("OKI-IN 2027 PRIVATE PDF");
      expect(oursEnBody).not.toMatch(/(?:PLN\s*17\.00|17[.,]00\s*(?:zł|PLN))/);
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Tax Report ours (EN, 1440px)");

      // Switch to PL while still in ours view and confirm notice stays localized with 0 OKI requests
      await page.getByTestId("header-locale-toggle").click();
      await page.getByTestId("header-locale-option-pl").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");
      await expect(
        page.getByTestId("tax-oki-shared-hidden-notice"),
      ).toBeVisible();
      await expect(page.getByTestId("oki-annual-summary")).toHaveCount(0);
      await assertNoRawTranslationKeys(page);
      expect(okiRequestsInOurs).toEqual([]);

      // Switch back to EN, then switch global view to "mine" -> summary mounts and loads cleanly
      await page.getByTestId("header-locale-toggle").click();
      await page.getByTestId("header-locale-option-en").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      expect(okiRequestsInOurs).toEqual([]);
      recordingOurs = false;

      const okiMineResponse = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/oki/2027") && res.status() === 200,
      );
      await page.getByTestId("header-view-switcher-mine").click();
      await okiMineResponse;

      await expect(page.getByTestId("oki-annual-summary")).toBeVisible();
      await expect(
        page.getByTestId("tax-oki-shared-hidden-notice"),
      ).toHaveCount(0);
      await expect(page.getByTestId("oki-annual-summary")).toContainText(
        "PRIVATE-SECRET-STMT-77",
      );
      await expect(page.getByTestId("oki-annual-tax")).toContainText(
        /(?:PLN\s*17\.00|17[.,]00\s*(?:zł|PLN))/,
      );

      // 4. C4-UI & I7: Navigate to /investments via Wealth hub (preserving mine view)
      await page.getByTestId("nav-wealth").click();
      await page.getByTestId("wealth-hub-tile-investments").click();
      await expect(page.getByTestId("portfolio-page")).toBeVisible();
      await expect(page.getByTestId("oki-account-card")).toBeVisible();

      // Open Event Dialog -> verify "ledger" is default when settlement account is linked
      await page.getByTestId("oki-add-event-btn").click();
      await expect(page.getByTestId("oki-event-source-ledger")).toBeChecked();

      // Switching to "external" displays explicit double-counting warning
      await page.getByTestId("oki-event-source-external").check();
      await expect(
        page.getByTestId("oki-event-external-warning"),
      ).toBeVisible();

      // Switch back to "ledger", pick posted +1000.00 PLN settlement tx -> locks date/amount & submits transactionId
      await page.getByTestId("oki-event-source-ledger").check();
      await page.getByTestId("oki-event-settlement-tx-select").click();
      await page
        .getByRole("option", { name: /2027-01-10.*1000\.00 PLN/ })
        .click();

      await expect(page.locator("#oki-event-day")).toBeDisabled();
      await expect(page.locator("#oki-event-day")).toHaveValue("2027-01-10");
      await expect(page.locator("#oki-event-amount")).toBeDisabled();
      await expect(page.locator("#oki-event-amount")).toHaveValue("1000.00");
      await page.locator("#oki-event-source").fill("Broker cash statement");

      let submittedEventPayload: Record<string, unknown> | null = null;
      const eventPostPromise = page.waitForRequest(
        (req) =>
          req.method() === "POST" && /\/api\/v1\/oki\/[^/]+\/events$/.test(req.url()),
      );
      const eventRespPromise = page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          /\/api\/v1\/oki\/[^/]+\/events$/.test(res.url()),
      );
      await page.getByTestId("oki-event-submit").click();
      const eventReq = await eventPostPromise;
      submittedEventPayload = JSON.parse(eventReq.postData() ?? "{}") as Record<
        string,
        unknown
      >;
      const eventResp = await eventRespPromise;
      expect(eventResp.status()).toBe(201);
      expect(submittedEventPayload.transactionId).toBe(seeded.transactionId);

      await expect(page.getByTestId("oki-events-section")).toContainText(
        "Linked tx (rollback protected)",
      );

      // I7 UI guard #1: Classification dialog restricts foreign_cash to non_exempt / unclassified only
      await page.getByTestId("oki-add-classification-btn").click();
      await page.locator("#oki-target-kind").click();
      await page.getByRole("option", { name: /Cash \/ deposit kind/i }).click();
      await page.locator("#oki-cash-kind").click();
      await page
        .getByRole("option", { name: /Foreign currency cash/i })
        .click();
      await page.locator("#oki-group-select").click();
      const foreignGroupOptions = await page
        .getByRole("option")
        .allInnerTexts();
      expect(foreignGroupOptions).toHaveLength(2);
      expect(foreignGroupOptions.join(" | ")).not.toContain("Savings");
      expect(foreignGroupOptions.join(" | ")).not.toContain(
        "Qualified investment",
      );
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");

      // I7 UI guard #2: Portfolio creation dialog only shows Art. 23(5) fundException for investment_fund
      await page.getByTestId("portfolio-add-btn").click();
      await expect(page.getByTestId("portfolio-dialog")).toBeVisible();
      await page.locator("#portfolio-tax-wrapper").click();
      await page
        .getByRole("option", { name: "Asset value tax account" })
        .click();
      await expect(
        page.getByTestId("oki-fund-exception-switch"),
      ).toHaveCount(0);

      await page.locator("#oki-account-form").click();
      await page
        .getByRole("option", { name: "Investment fund register" })
        .click();
      await expect(
        page.getByTestId("oki-fund-exception-switch"),
      ).toBeVisible();

      await page.locator("#oki-account-form").click();
      await page.getByRole("option", { name: "Brokerage account" }).click();
      await expect(
        page.getByTestId("oki-fund-exception-switch"),
      ).toHaveCount(0);
      await page.keyboard.press("Escape");

      // C1 (Portfolio -> OkiPanel): Create a shared OKI portfolio, switch to "ours" view,
      // and verify strict zero-mount of OkiAnnualSummary + 0 /api/v1/oki/:year requests!
      await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const meRes = await fetch("/api/me", { credentials: "include" });
        const me = (await meRes.json()) as { userId: string };
        const res = await fetch("/api/v1/portfolios", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `c1-shared-oki-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            name: "Shared Household Asset Tax",
            visibility: "shared",
            taxWrapper: "oki",
            assetClass: "etf",
            currency: "PLN",
            brokerName: "XTB",
            oki: {
              taxpayerId: me.userId,
              taxpayerConfirmed: true,
              institutionName: "XTB",
              accountForm: "brokerage",
              openedOn: "2027-01-01",
            },
          }),
        });
        if (!res.ok) {
          throw new Error(`POST shared OKI portfolio failed: ${res.status}`);
        }
      });

      const annualOkiRequestsInPortfolioOurs: string[] = [];
      let recordingPortfolioOurs = false;
      page.on("request", (req) => {
        if (
          recordingPortfolioOurs &&
          /\/api\/v1\/oki\/\d{4}(?:\/|$|\?)/.test(req.url())
        ) {
          annualOkiRequestsInPortfolioOurs.push(req.url());
        }
      });

      recordingPortfolioOurs = true;
      await page.getByTestId("header-view-switcher-ours").click();
      await expect(page.getByTestId("oki-account-card")).toBeVisible();
      await expect(
        page.getByTestId("oki-annual-shared-hidden-notice"),
      ).toBeVisible();
      await expect(page.getByTestId("oki-annual-summary")).toHaveCount(0);
      const portfolioOursBody = await page.locator("body").innerText();
      expect(portfolioOursBody).not.toContain("PRIVATE-SECRET-STMT-77");
      expect(portfolioOursBody).not.toContain("17.00 PLN");
      expect(annualOkiRequestsInPortfolioOurs).toEqual([]);
      recordingPortfolioOurs = false;

      await assertNoRawTranslationKeys(page);
      expect(cspViolations).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("M3v2-26 · exercises Inbox (PAT webhook + accept), Projects, Personal Loans/IOU, Contracts (leap-year deadline 2028-02-29 + reminder offsets), and Dashboard widget in EN & PL at 390x844 & 1440x900 with zero overflow and zero CSP errors", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const { cspViolations, consoleErrors, pageErrors, markAuthenticated } =
      attachStrictCspCollectors(page);

    try {
      const email = `m3v2-waveb-e2e-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `WaveB!-${crypto.randomBytes(6).toString("hex")}`;

      // 1. Sign up & onboard in EN
      await page.goto(baseUrl);
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Wave B Tester");
      await page.getByTestId("signup-email").fill(email);
      await page.getByTestId("signup-password").fill(password);
      await page.getByTestId("signup-submit").click();
      await expect(page.getByTestId("onboarding-form")).toBeVisible();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();
      markAuthenticated();

      // 2. Enable Wave B modules (inbox, projects, personal_loans, contracts), create a private account,
      //    configure private inbox alias 'personal-card', mint a write:inbox PAT, and POST a webhook event!
      const seeded = await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };

        const putMods = await fetch("/api/v1/modules", {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `wb-mods-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            enabledModules: [
              "inbox",
              "projects",
              "personal_loans",
              "contracts",
            ],
          }),
        });
        if (!putMods.ok) {
          throw new Error(`PUT /api/v1/modules failed: ${putMods.status}`);
        }

        const accRes = await fetch("/api/v1/accounts", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `wb-acc-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            name: "Private Card ROR",
            kind: "checking",
            currency: "PLN",
            visibility: "private",
            openingBalanceMinor: "200000",
            openingBalanceOn: "2026-01-01",
            openingState: "known",
          }),
        });
        if (!accRes.ok) {
          throw new Error(`POST /api/v1/accounts failed: ${accRes.status}`);
        }
        const accData = (await accRes.json()) as { account: { id: string } };
        const accountId = accData.account.id;

        const aliasRes = await fetch("/api/v1/inbox/aliases/personal-card", {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `wb-alias-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({ accountId }),
        });
        if (!aliasRes.ok) {
          throw new Error(`PUT /api/v1/inbox/aliases failed: ${aliasRes.status}`);
        }

        const patRes = await fetch("/api/security/tokens", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({
            name: "Wave B MacroDroid E2E",
            scopes: ["write:inbox"],
            inboxSource: "macrodroid",
            expiresInDays: 30,
          }),
        });
        if (!patRes.ok) {
          throw new Error(`POST /api/security/tokens failed: ${patRes.status}`);
        }
        const patJson = (await patRes.json()) as { token: string };

        // Ingest webhook event strictly via Bearer write:inbox PAT (credentials: 'omit')
        const ingestRes = await fetch("/api/v1/inbox", {
          method: "POST",
          credentials: "omit",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${patJson.token}`,
            "idempotency-key": `wb-webhook-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            amountMinor: "-4599",
            currency: "PLN",
            accountAlias: "personal-card",
            merchant: "Wave B Cafe",
            source: "macrodroid",
            externalEventId: `wb-ext-${crypto.randomUUID()}`,
            occurredAt: new Date().toISOString(),
          }),
        });
        if (!ingestRes.ok) {
          throw new Error(`POST /api/v1/inbox failed: ${ingestRes.status}`);
        }

        const listRes = await fetch("/api/v1/inbox?state=pending", {
          credentials: "include",
        });
        const listJson = (await listRes.json()) as {
          events: Array<{ id: string; merchant: string | null }>;
        };
        const eventId = listJson.events[0]?.id ?? "";
        if (!eventId) {
          throw new Error("Expected ingested inbox event to be listed");
        }

        return { accountId, eventId };
      });

      // 3. /inbox — verify ingested event visible & accept into ledger booking (EN + PL at 390x844)
      await page.goto(`${baseUrl}/inbox`);
      await expect(page.getByTestId("inbox-view")).toBeVisible();
      await expect(page.getByTestId(`inbox-card-${seeded.eventId}`)).toBeVisible();
      await expect(page.getByTestId(`inbox-card-${seeded.eventId}`)).toContainText(
        "Wave B Cafe",
      );
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Inbox pending (EN, 390px)");

      // Switch to PL on /inbox -> verify zero raw keys & zero overflow
      await switchLocale(page, "pl");
      await expect(page.getByTestId(`inbox-card-${seeded.eventId}`)).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Inbox pending (PL, 390px)");

      // Accept the pending inbox event -> posts ledger booking!
      const acceptRespPromise = page.waitForResponse(
        (res) =>
          res.url().includes(`/api/v1/inbox/${seeded.eventId}/accept`) &&
          res.request().method() === "POST",
      );
      await page.getByTestId(`inbox-accept-btn-${seeded.eventId}`).click();
      const acceptResp = await acceptRespPromise;
      expect(
        acceptResp.status(),
        `Inbox accept failed: ${await acceptResp.text()}`,
      ).toBe(200);
      await expect(page.getByTestId("inbox-post-accept-actions")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Inbox accepted (PL, 390px)");

      // Switch back to EN
      await switchLocale(page, "en");

      // 4. /projects — create a project via UI & verify detail panel in EN & PL at 390x844
      await page.goto(`${baseUrl}/projects`);
      await expect(page.getByTestId("projects-page")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Projects empty (EN, 390px)");

      await page.getByTestId("projects-create-btn").click();
      const projDialog = page.getByRole("dialog");
      await expect(projDialog).toBeVisible();
      await projDialog.locator('input[type="text"]').first().fill("Wave B Kitchen E2E");
      await projDialog.locator('input[inputmode="decimal"]').fill("5000");
      await projDialog.locator('button[type="submit"]').click();

      await expect(page.getByTestId("project-detail-panel")).toBeVisible();
      await expect(page.getByTestId("project-detail-panel")).toContainText(
        "Wave B Kitchen E2E",
      );
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Projects detail (EN, 390px)");

      await switchLocale(page, "pl");
      await expect(page.getByTestId("project-detail-panel")).toContainText(
        "Wave B Kitchen E2E",
      );
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Projects detail (PL, 390px)");

      await switchLocale(page, "en");

      // 5. /personal-loans — create a local party & lent IOU claim via UI in EN & PL at 390x844
      await page.goto(`${baseUrl}/personal-loans`);
      await expect(page.getByTestId("personal-loans-page")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Personal Loans (EN, 390px)");

      await page.getByTestId("pl-new-party-alias-input").fill("Kasia E2E");
      await page.getByTestId("pl-add-party-btn").click();
      await expect(page.getByTestId("personal-loans-page")).toContainText(
        "Kasia E2E",
      );

      // Create a simple lent IOU claim for Kasia E2E via the form
      await page.getByTestId("pl-kind-select").selectOption("lent");
      await page.getByTestId("pl-participant-alias-0").fill("Kasia E2E");
      const plForm = page.getByTestId("pl-submit-btn").locator("xpath=ancestor::form");
      await plForm.locator('input[inputmode="decimal"]').first().fill("150.00");
      await page.getByTestId("pl-submit-btn").click();
      await expect(page.getByTestId("personal-loans-claims-card")).toContainText(
        "Kasia E2E",
      );
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Personal Loans with claim (EN, 390px)");

      await switchLocale(page, "pl");
      await expect(page.getByTestId("personal-loans-claims-card")).toContainText(
        "Kasia E2E",
      );
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Personal Loans with claim (PL, 390px)");

      await switchLocale(page, "en");

      // 6. /contracts — create policy (2027-04-01 -> 2028-03-31, 1 month notice -> 2028-02-29 leap clamp!),
      //    verify deadline preview & card, update reminder offsets via UI, check EN & PL at 390px & 1440px!
      await page.goto(`${baseUrl}/contracts`);
      await expect(page.getByTestId("contracts-page")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Contracts empty (EN, 390px)");

      await page.getByTestId("contracts-add-btn").click();
      await page.locator("#contract-name").fill("Wave B Auto Policy");
      await page.locator("#contract-provider").fill("PZU");
      await page.locator("#contract-starts-on").fill("2027-04-01");
      await page.locator("#contract-ends-on").fill("2028-03-31");
      await page.locator("#contract-renewal-amount").fill("1200.00");
      await page.locator("#contract-notice-count").fill("1");
      await page.locator("#contract-notice-opens").fill("2028-02-01");

      // Live deadline preview MUST show leap-year clamped 2028-02-29!
      await expect(page.getByTestId("contract-deadline-preview")).toContainText(
        "2028-02-29",
      );
      await page.getByTestId("contract-dialog-submit").click();

      await expect(page.getByTestId("contracts-list")).toBeVisible();
      await expect(page.getByTestId("contracts-list")).toContainText(
        "Wave B Auto Policy",
      );
      await expect(page.getByTestId("contracts-list")).toContainText(
        "2028-02-29",
      );
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Contracts list (EN, 390px)");

      // Open Reminders dialog, update custom offsets, verify live reminder date preview, save!
      await page.locator('[data-testid^="contract-reminders-btn-"]').first().click();
      await expect(page.getByTestId("contract-reminders-dialog")).toBeVisible();
      await page.getByTestId("contract-reminders-open-input").fill("20");
      await page.getByTestId("contract-reminders-last-input").fill("14, 3");
      // 2028-02-01 - 20d = 2028-01-12; 2028-02-29 - 14d = 2028-02-15; 2028-02-29 - 3d = 2028-02-26
      await expect(page.getByTestId("contract-reminders-preview")).toContainText(
        "2028-01-12",
      );
      await expect(page.getByTestId("contract-reminders-preview")).toContainText(
        "2028-02-15",
      );
      await expect(page.getByTestId("contract-reminders-preview")).toContainText(
        "2028-02-26",
      );
      await page.getByTestId("contract-reminders-save").click();
      await expect(page.getByTestId("contract-reminders-dialog")).toBeHidden();
      await expect(page.getByTestId("contracts-toast")).toBeVisible();
      await expect(
        page.locator('[data-testid^="contract-reminder-summary-"]').first(),
      ).toContainText("20");
      await expect(
        page.locator('[data-testid^="contract-reminder-summary-"]').first(),
      ).toContainText("14/3");

      // Switch to PL on /contracts at 390x844 and then 1440x900 desktop
      await switchLocale(page, "pl");
      await expect(page.getByTestId("contracts-list")).toContainText(
        "2028-02-29",
      );
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Contracts list (PL, 390px)");

      // 7. /dashboard — verify Expiring Contracts widget renders in PL & EN at 390px and 1440px,
      //    then disable contracts module and verify widget hidden with ZERO /api/v1/contracts requests!
      await page.goto(`${baseUrl}/dashboard`);
      await expect(page.getByTestId("dashboard-view")).toBeVisible();
      await expect(
        page.getByTestId("dashboard-expiring-contracts-widget"),
      ).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Dashboard Wave B widgets (PL, 390px)");

      await page.setViewportSize({ width: 1440, height: 900 });
      await assertNoHorizontalOverflow(page, "Dashboard Wave B widgets (PL, 1440px)");

      await switchLocale(page, "en");
      await expect(
        page.getByTestId("dashboard-expiring-contracts-widget"),
      ).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Dashboard Wave B widgets (EN, 1440px)");

      // Also check desktop 1440x900 on /inbox, /projects, /personal-loans, /contracts
      for (const route of ["/inbox", "/projects", "/personal-loans", "/contracts"]) {
        await page.goto(`${baseUrl}${route}`);
        await assertNoRawTranslationKeys(page);
        await assertNoHorizontalOverflow(page, `${route} (EN, 1440px)`);
      }

      // Disable contracts module -> navigating to /dashboard MUST hide widget AND make 0 /api/v1/contracts requests!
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
            "idempotency-key": `wb-disable-contracts-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            enabledModules: ["inbox", "projects", "personal_loans"],
          }),
        });
        if (!res.ok) {
          throw new Error(`Disable contracts failed: ${res.status}`);
        }
      });

      const contractRequestsWhenDisabled: string[] = [];
      page.on("request", (req) => {
        if (req.url().includes("/api/v1/contracts")) {
          contractRequestsWhenDisabled.push(req.url());
        }
      });

      await page.goto(`${baseUrl}/dashboard`);
      await expect(page.getByTestId("dashboard-view")).toBeVisible();
      await expect(
        page.getByTestId("dashboard-expiring-contracts-widget"),
      ).toHaveCount(0);
      expect(contractRequestsWhenDisabled).toEqual([]);

      expect(cspViolations).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("M3v2-35 · exercises Wave C Property/TCO/Energy/Rental (with zero private /api/v1/rental-tax/* requests in ours view) and Personal Inflation Level 1 + Level 2 consent workflow in EN & PL at 390x844 & 1440x900", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const { cspViolations, consoleErrors, pageErrors, markAuthenticated } =
      attachStrictCspCollectors(page);

    try {
      const email = `m3v2-wavec-e2e-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `WaveC!-${crypto.randomBytes(6).toString("hex")}`;

      // 1. Sign up & onboard in EN
      await page.goto(baseUrl);
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Wave C Tester");
      await page.getByTestId("signup-email").fill(email);
      await page.getByTestId("signup-password").fill(password);
      await page.getByTestId("signup-submit").click();
      await expect(page.getByTestId("onboarding-form")).toBeVisible();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();
      markAuthenticated();

      // 2. Enable PL + Wave C modules and seed vehicle, real estate, rental usage + private tax profile
      const seeded = await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const postJson = async (url: string, method: string, body: unknown) => {
          const res = await fetch(url, {
            method,
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": `wc-${crypto.randomUUID()}`,
            },
            body: JSON.stringify(body),
          });
          if (!res.ok) {
            throw new Error(
              `${method} ${url} failed (${res.status}): ${await res.text()}`,
            );
          }
          return res.json();
        };

        await postJson("/api/v1/preferences", "PUT", {
          locale: "en",
          country: "PL",
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
          enabledModules: [
            "country_packs",
            "investments_net_worth",
            "subscriptions_cards",
            "receipts_invoices",
            "asset_costs",
            "personal_inflation",
          ],
          onboardingCompleted: true,
        });

        const accJson = (await postJson("/api/v1/accounts", "POST", {
          name: "Wave C Shared ROR",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "500000",
          openingBalanceOn: "2025-01-01",
          openingState: "known",
        })) as { account: { id: string } };

        const carJson = (await postJson("/api/v1/assets/properties", "POST", {
          name: "Wave C Auto E2E",
          assetKind: "vehicle",
          visibility: "shared",
          currency: "PLN",
          acquiredOn: "2025-01-01",
          acquisitionCostMinor: "6000000",
        })) as { property: { id: string } };

        const flatJson = (await postJson("/api/v1/assets/properties", "POST", {
          name: "Wave C Flat E2E",
          assetKind: "real_estate",
          visibility: "shared",
          currency: "PLN",
          acquiredOn: "2025-01-01",
          acquisitionCostMinor: "50000000",
        })) as { property: { id: string } };

        await postJson(
          `/api/v1/assets/${flatJson.property.id}/usage`,
          "PUT",
          {
            revision: "1",
            profile: { areaMilliM2: "50000", purchaseFeesMinor: "0" },
            usagePeriods: [
              { fromDay: "2025-01-01", toDay: null, kind: "rent" },
            ],
            ownershipPeriods: [
              { fromDay: "2025-01-01", toDay: null, shareN: "1", shareD: "1" },
            ],
          },
        );

        await postJson("/api/v1/rental-tax/2026", "PUT", {
          expectedRevision: "0",
          maritalElection: false,
          maritalCommunityConfirmed: false,
          statementFiledConfirmed: false,
          inputs: [
            {
              propertyRef: "PRIVATE-TAX-SECRET-FLAT",
              day: "2026-01-15",
              eligibleMinor: "250000",
              related: false,
              confirmed: true,
            },
          ],
        });

        // Seed a private receipt + item for Level 2 basket privacy sentinel in view=ours
        const form = new FormData();
        const pdfBytes = new Blob(
          [
            "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj\n%%EOF\n",
          ],
          { type: "application/pdf" },
        );
        form.append("file", pdfBytes, "private-receipt.pdf");
        form.append("docType", "receipt");
        form.append("visibility", "private");
        form.append("capturedOn", "2026-01-10");
        form.append("currency", "PLN");
        form.append("totalMinor", "500");
        form.append("vendorName", "Private E2E Shop");
        const docUpload = await fetch("/api/v1/documents", {
          method: "POST",
          credentials: "include",
          headers: {
            "x-csrf-token": csrfToken,
            "idempotency-key": `wc-doc-${crypto.randomUUID()}`,
          },
          body: form,
        });
        if (!docUpload.ok) {
          throw new Error(
            `POST /api/v1/documents failed (${docUpload.status}): ${await docUpload.text()}`,
          );
        }
        const docJson = (await docUpload.json()) as {
          document: { id: string };
        };
        const itemsJson = (await postJson(
          `/api/v1/documents/${docJson.document.id}/items`,
          "PUT",
          {
            items: [
              {
                label: "Private Sentinel Butter",
                quantityMilli: 1000,
                grossMinor: "500",
                discountMinor: "0",
              },
            ],
          },
        )) as { items: Array<{ id: string }> };

        return {
          accountId: accJson.account.id,
          carId: carJson.property.id,
          flatId: flatJson.property.id,
          privateReceiptItemId: itemsJson.items[0]!.id,
        };
      });

      // 3. /assets — inspect Property/TCO/Energy/Rental in EN & PL at 390x844 mobile
      await page.goto(`${baseUrl}/assets`);
      await expect(page.getByTestId("property-page")).toBeVisible();
      await expect(page.getByTestId("property-page")).toContainText(
        "Wave C Auto E2E",
      );
      await expect(page.getByTestId("property-page")).toContainText(
        "Wave C Flat E2E",
      );
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Assets Wave C (EN, 390px)");

      // Switch to PL on /assets at 390x844
      await switchLocale(page, "pl");
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Assets Wave C (PL, 390px)");

      // Verify shared 'ours' view makes ZERO /api/v1/rental-tax/* requests and never leaks private tax input!
      const rentalTaxRequestsInOurs: string[] = [];
      let recordingOurs = false;
      page.on("request", (req) => {
        if (recordingOurs && req.url().includes("/api/v1/rental-tax/")) {
          rentalTaxRequestsInOurs.push(req.url());
        }
      });

      recordingOurs = true;
      await page.getByTestId("header-view-switcher-ours").click();
      await page.waitForTimeout(300);
      // Expand Wave C Flat E2E in ours view if collapsible toggle exists
      const flatToggle = page.locator(
        `[data-testid="property-costs-${seeded.flatId}"]`,
      );
      if ((await flatToggle.count()) === 0) {
        const expandBtn = page
          .getByRole("button", { name: /Wave C Flat E2E/i })
          .first();
        if ((await expandBtn.count()) > 0) {
          await expandBtn.click();
          await page.waitForTimeout(300);
        }
      }
      const oursAssetsBody = await page.locator("body").innerText();
      expect(oursAssetsBody).not.toContain("PRIVATE-TAX-SECRET-FLAT");
      expect(rentalTaxRequestsInOurs).toEqual([]);
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Assets Wave C ours (PL, 390px)");
      recordingOurs = false;

      // Switch back to EN & all view
      await page.getByTestId("header-view-switcher-all").click();
      await switchLocale(page, "en");

      // 4. /personal-inflation — Level 1 -> Level 2 explicit consent prompt -> Grant -> Verify -> Revoke (EN & PL, 390x844 & 1440x900)
      await page.goto(`${baseUrl}/personal-inflation`);
      await expect(page.getByTestId("personal-inflation-page")).toBeVisible();
      await expect(
        page.getByTestId("personal-inflation-level1-badge"),
      ).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(
        page,
        "Personal Inflation L1 (EN, 390px)",
      );

      // Switch to Level 2 BEFORE granting consent -> UI short-circuits cleanly to consent prompt (0 403 console noise!)
      await page.getByTestId("personal-inflation-level-2-btn").click();
      await expect(
        page.getByTestId("personal-inflation-l2-consent-card"),
      ).toBeVisible();

      // Grant consent from Level 2 consent prompt -> loads Level 2 cleanly
      const grantRespPromise = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/personal-inflation/basket") &&
          res.request().method() === "PUT" &&
          res.status() === 200,
      );
      const l2RespPromise = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/personal-inflation?") &&
          res.url().includes("level=2") &&
          res.status() === 200,
      );
      await page
        .getByTestId("personal-inflation-l2-consent-card")
        .getByTestId("personal-inflation-grant-consent-btn")
        .click();
      await grantRespPromise;
      await l2RespPromise;

      // Tag private sentinel SKU into the private basket via API (simulating tagged receipt item)
      await page.evaluate(async (receiptItemId: string) => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const curBasketRes = await fetch("/api/v1/personal-inflation/basket", {
          credentials: "include",
        });
        const curBasket = (await curBasketRes.json()) as { revision: string };
        const putRes = await fetch("/api/v1/personal-inflation/basket", {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `wc-sentinel-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            expectedRevision: curBasket.revision,
            consentGranted: true,
            sharedSummaryOptIn: false,
            items: [
              {
                receiptItemId,
                productKey: "E2E_PRIVATE_SKU_SENTINEL",
                packAtoms: "500",
                packScale: 0,
                unit: "g",
                confirmed: true,
              },
            ],
          }),
        });
        if (!putRes.ok) {
          throw new Error(
            `PUT sentinel basket failed (${putRes.status}): ${await putRes.text()}`,
          );
        }
      }, seeded.privateReceiptItemId);

      // Reload /personal-inflation in mine/all view to confirm private SKU renders in private view
      await page.goto(`${baseUrl}/personal-inflation`);
      await expect(page.getByTestId("personal-inflation-basket-card")).toContainText(
        "E2E_PRIVATE_SKU_SENTINEL",
      );

      // Switch to Level 2, then verify view=ours makes ZERO /api/v1/personal-inflation/basket requests
      // and NEVER renders E2E_PRIVATE_SKU_SENTINEL (with sharedSummaryOptIn=false)!
      await page.getByTestId("personal-inflation-level-2-btn").click();
      await expect(
        page.getByTestId("personal-inflation-level2-badge"),
      ).toBeVisible();

      const basketRequestsInOurs: string[] = [];
      let recordingBasketOurs = false;
      page.on("request", (req) => {
        if (
          recordingBasketOurs &&
          req.url().includes("/api/v1/personal-inflation/basket")
        ) {
          basketRequestsInOurs.push(req.url());
        }
      });

      recordingBasketOurs = true;
      const oursL1NoOptResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/personal-inflation?") &&
          res.url().includes("view=ours") &&
          res.url().includes("level=1") &&
          res.status() === 200,
      );
      await page.getByTestId("header-view-switcher-ours").click();
      await oursL1NoOptResp;
      // Explicitly click Level 2 in view=ours (since remount defaults to Level 1)
      const oursL2NoOptResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/personal-inflation?") &&
          res.url().includes("view=ours") &&
          res.url().includes("level=2") &&
          res.status() === 200,
      );
      await page.getByTestId("personal-inflation-level-2-btn").click();
      const oursL2NoOptHttp = await oursL2NoOptResp;
      const oursL2NoOptBody = (await oursL2NoOptHttp.json()) as {
        basket: unknown;
      };
      expect(oursL2NoOptBody.basket).toBeNull();
      expect(JSON.stringify(oursL2NoOptBody)).not.toContain(
        "E2E_PRIVATE_SKU_SENTINEL",
      );
      await expect(
        page.getByTestId("personal-inflation-basket-hidden-card"),
      ).toBeVisible();
      await expect(
        page.getByTestId("personal-inflation-basket-card"),
      ).toHaveCount(0);
      expect(await page.locator("body").innerText()).not.toContain(
        "E2E_PRIVATE_SKU_SENTINEL",
      );
      expect(basketRequestsInOurs).toEqual([]);
      recordingBasketOurs = false;

      // Switch back to all, enable sharedSummaryOptIn=true, then switch back to view=ours -> STILL 0 basket requests & 0 sentinels on Level 2!
      await page.getByTestId("header-view-switcher-all").click();
      await expect(
        page.getByTestId("personal-inflation-shared-optin-toggle"),
      ).toBeVisible();
      const optInResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/personal-inflation/basket") &&
          res.request().method() === "PUT" &&
          res.status() === 200,
      );
      const allRefreshAfterOptIn = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/personal-inflation?") &&
          res.url().includes("view=all") &&
          res.status() === 200,
      );
      await page.getByTestId("personal-inflation-shared-optin-toggle").click();
      await optInResp;
      await allRefreshAfterOptIn;

      recordingBasketOurs = true;
      const oursL1OptInResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/personal-inflation?") &&
          res.url().includes("view=ours") &&
          res.url().includes("level=1") &&
          res.status() === 200,
      );
      await page.getByTestId("header-view-switcher-ours").click();
      await oursL1OptInResp;
      // Explicitly exercise shared Level 2 with sharedSummaryOptIn=true
      const oursL2OptInResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/personal-inflation?") &&
          res.url().includes("view=ours") &&
          res.url().includes("level=2") &&
          res.status() === 200,
      );
      await page.getByTestId("personal-inflation-level-2-btn").click();
      const oursL2OptInHttp = await oursL2OptInResp;
      const oursL2OptInBody = (await oursL2OptInHttp.json()) as {
        basket: unknown;
      };
      expect(oursL2OptInBody.basket).toBeNull();
      expect(JSON.stringify(oursL2OptInBody)).not.toContain(
        "E2E_PRIVATE_SKU_SENTINEL",
      );
      await expect(
        page.getByTestId("personal-inflation-basket-hidden-card"),
      ).toBeVisible();
      expect(await page.locator("body").innerText()).not.toContain(
        "E2E_PRIVATE_SKU_SENTINEL",
      );
      expect(basketRequestsInOurs).toEqual([]);
      recordingBasketOurs = false;

      // Switch back to all view for PL + desktop checks, then revoke consent via DELETE /basket/consent!
      await page.getByTestId("header-view-switcher-all").click();
      await page.getByTestId("personal-inflation-level-2-btn").click();
      await expect(
        page.getByTestId("personal-inflation-level2-badge"),
      ).toBeVisible();
      await expect(
        page.getByTestId("personal-inflation-shared-optin-toggle"),
      ).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(
        page,
        "Personal Inflation L2 (EN, 390px)",
      );

      // Switch to PL on /personal-inflation L2 at 390x844
      await switchLocale(page, "pl");
      await expect(
        page.getByTestId("personal-inflation-level2-badge"),
      ).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(
        page,
        "Personal Inflation L2 (PL, 390px)",
      );

      // Desktop 1440x900 verification for /personal-inflation (including UI revoke via DELETE /basket/consent) and /assets
      await page.setViewportSize({ width: 1440, height: 900 });
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(
        page,
        "Personal Inflation L2 (PL, 1440px)",
      );

      await switchLocale(page, "en");
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(
        page,
        "Personal Inflation L2 (EN, 1440px)",
      );

      const revokeDelResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/personal-inflation/basket/consent") &&
          res.request().method() === "DELETE" &&
          res.status() === 200,
      );
      await page.getByTestId("personal-inflation-revoke-consent-btn").click();
      await revokeDelResp;
      await expect(
        page.getByTestId("personal-inflation-l2-consent-card"),
      ).toBeVisible();
      await assertNoRawTranslationKeys(page);

      await page.goto(`${baseUrl}/assets`);
      await expect(page.getByTestId("property-page")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Assets Wave C (EN, 1440px)");

      expect(cspViolations).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("Wave D · 3 portfolio calculators (CSRF submit), 6 file-only broker gates, and zero requests when disabled in EN & PL at 390x844 & 1440x900", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      locale: "en-US",
    });
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const cspViolations: string[] = [];

    let authenticated = false;
    page.on("console", (msg) => {
      if (authenticated && msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    page.on("securitypolicyviolation" as any, (v: any) =>
      cspViolations.push(String(v)),
    );

    try {
      const email = `m3v2-waved-e2e-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password = `WaveD!-${crypto.randomBytes(6).toString("hex")}`;

      await page.goto(baseUrl);
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Wave D Tester");
      await page.getByTestId("signup-email").fill(email);
      await page.getByTestId("signup-password").fill(password);
      await page.getByTestId("signup-submit").click();
      await expect(page.getByTestId("onboarding-form")).toBeVisible();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();
      authenticated = true;

      // Enable investments_net_worth + portfolio_planning + broker_sync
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
            "idempotency-key": `wd-enable-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            enabledModules: [
              "investments_net_worth",
              "portfolio_planning",
              "broker_sync",
            ],
          }),
        });
        if (!res.ok) throw new Error(`Enable Wave D failed: ${res.status}`);
      });

      // 1. /portfolios: verify decomposed tabs — Import & Sync (6 file-only gates) + Planning (Rebalance & Instrument Simulator)
      await page.goto(`${baseUrl}/portfolios`);
      await expect(page.getByTestId("portfolio-tabs")).toBeVisible({
        timeout: 15_000,
      });

      await page.getByTestId("portfolio-tab-import-sync").click();
      await expect(page.getByTestId("broker-sync-panel")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("broker-connect-form")).toBeVisible();
      await expect(page.getByTestId("broker-file-only-notice")).toBeVisible();
      await expect(page.getByTestId("broker-gate-kraken")).toContainText(
        "active",
      );

      for (const id of [
        "ibkr",
        "trading212",
        "coinbase",
        "binance",
        "bybit",
      ]) {
        await expect(page.getByTestId(`broker-gate-${id}`)).toContainText(
          "file-only",
        );
      }

      await page.getByTestId("portfolio-tab-planning").click();
      await expect(page.getByTestId("rebalance-panel")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("instrument-simulator-panel")).toBeVisible();

      // Explicitly select sample model in Rebalance before running calculation (no fake silent pre-calc)
      await page.getByTestId("rebalance-load-sample-btn").click();
      await expect(page.getByTestId("rebalance-sample-badge")).toBeVisible();

      // Browser-level CSRF submission check for Rebalance & Instrument Simulator
      const rebResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/portfolio-plans/rebalance") &&
          res.request().method() === "POST" &&
          res.status() === 200,
      );
      await page.getByTestId("rebalance-calculate-btn").click();
      await rebResp;

      const simResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/portfolio-plans/compare") &&
          res.request().method() === "POST" &&
          res.status() === 200,
      );
      await page.getByTestId("simulator-compare-btn").click();
      await simResp;

      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave D /portfolios (EN, 390px)");

      // Switch to PL at 390x844
      await switchLocale(page, "pl");
      await page.getByTestId("portfolio-tab-import-sync").click();
      await expect(page.getByTestId("broker-sync-panel")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave D /portfolios (PL, 390px)");

      // 2. /net-worth: verify decomposed tabs -> FIRE panel + browser-level CSRF submit in PL & EN at 1440x900
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${baseUrl}/net-worth`);
      await expect(page.getByTestId("net-worth-tabs")).toBeVisible({
        timeout: 15_000,
      });
      await page.getByTestId("net-worth-tab-fire").click();
      await expect(page.getByTestId("fire-panel")).toBeVisible({
        timeout: 15_000,
      });
      await page.getByTestId("fire-return-bps-input").fill("40");
      const fireResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/portfolio-plans/fire") &&
          res.request().method() === "POST" &&
          res.status() === 200,
      );
      await page.getByTestId("fire-simulate-btn").click();
      await fireResp;

      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave D /net-worth (PL, 1440px)");

      await switchLocale(page, "en");
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave D /net-worth (EN, 1440px)");

      // 3. Disable portfolio_planning & broker_sync -> 0 panels & 0 Wave D network calls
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
            "idempotency-key": `wd-disable-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            enabledModules: ["investments_net_worth"],
          }),
        });
        if (!res.ok) throw new Error(`Disable Wave D failed: ${res.status}`);
      });

      const waveDRequestsWhenDisabled: string[] = [];
      page.on("request", (req) => {
        const u = req.url();
        if (
          u.includes("/api/v1/brokers") ||
          u.includes("/api/v1/portfolio-plans") ||
          u.includes("/api/v1/fire") ||
          u.includes("/api/v1/scenarios")
        ) {
          waveDRequestsWhenDisabled.push(u);
        }
      });

      await page.goto(`${baseUrl}/portfolios`);
      await expect(page.getByTestId("rebalance-panel")).toHaveCount(0);
      await expect(page.getByTestId("instrument-simulator-panel")).toHaveCount(0);
      await expect(page.getByTestId("broker-sync-panel")).toHaveCount(0);
      expect(waveDRequestsWhenDisabled).toEqual([]);

      expect(cspViolations).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("Wave E Block 1 (M3v2-50..52): Emergency Vault controlled CRUD, forbidden-secret rejection, inventory checkboxes & explicit re-authenticated HTML export on 390px mobile in EN & PL", async ({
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
      const email = `vault-e2e-${crypto.randomUUID().slice(0, 8)}@tresorium.test`;
      const password = "StrongVaultE2ePassword!2026";

      await page.goto(baseUrl);
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Vault E2E Owner");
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

      // Enable emergency_vault + seed a real bank account so inventory references render
      await page.evaluate(async () => {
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
            "idempotency-key": `e2e-ev-mod-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({ enabledModules: ["emergency_vault"] }),
        });
        if (!modRes.ok) throw new Error(`Enable emergency_vault failed: ${modRes.status}`);

        const accRes = await fetch("/api/v1/accounts", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `e2e-ev-acc-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            name: "E2E Primary Checking",
            kind: "checking",
            currency: "PLN",
            visibility: "private",
            openingBalanceMinor: "1500000",
            openingBalanceOn: "2026-01-01",
          }),
        });
        if (!accRes.ok) throw new Error(`Create account failed: ${accRes.status}`);
      });

      await page.goto(`${baseUrl}/emergency-vault`);
      await expect(page.getByTestId("emergency-vault-page")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("emergency-vault-limitation-note")).toBeVisible();
      await expect(page.getByTestId("emergency-vault-inventory-card")).toContainText(
        "E2E Primary Checking",
      );

      // 1. Forbidden secret rejected with 422 in UI
      await page.getByTestId("emergency-vault-label-input").fill("Primary Bank");
      await page
        .getByTestId("emergency-vault-instruction-input")
        .fill("PIN do karty: 4321");
      const badResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/emergency/items") &&
          res.request().method() === "POST" &&
          res.status() === 422,
      );
      await page.getByTestId("emergency-vault-save-btn").click();
      await badResp;
      await expect(page.getByTestId("emergency-vault-error")).toBeVisible();

      // 2. Valid controlled entry saved and visible
      await page
        .getByTestId("emergency-vault-instruction-input")
        .fill("Bring estate papers to local branch");
      await page.getByTestId("emergency-vault-last4-input").fill("0042");
      const okResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/emergency/items") &&
          res.request().method() === "POST" &&
          res.status() === 201,
      );
      await page.getByTestId("emergency-vault-save-btn").click();
      await okResp;
      await expect(page.getByTestId("emergency-vault-items-table")).toContainText(
        "Primary Bank",
      );

      // 3. Check item checkbox + export standalone HTML with fresh reauth
      await page
        .locator('[data-testid^="emergency-select-item-"]')
        .first()
        .check();
      await page.getByTestId("emergency-export-reauth-input").fill(password);
      const exportResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/emergency/export") &&
          res.request().method() === "POST" &&
          res.status() === 200,
      );
      await page.getByTestId("emergency-export-html-btn").click();
      const htmlRes = await exportResp;
      const htmlBody = await htmlRes.text();
      expect(htmlBody).toContain("Primary Bank");
      expect(htmlBody).not.toContain("E2E Primary Checking"); // C2: unselected account excluded!

      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave E /emergency-vault (EN, 390px)");

      // Switch to PL at 390x844 AND test explicit inventory checkbox selection + Polish export flow
      await switchLocale(page, "pl");
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave E /emergency-vault (PL, 390px)");

      await page
        .locator('[data-testid^="emergency-select-inventory-"]')
        .first()
        .check();
      await page.getByTestId("emergency-export-reauth-input").fill(password);
      const plExportResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/emergency/export") &&
          res.request().method() === "POST" &&
          res.status() === 200,
      );
      await page.getByTestId("emergency-export-html-btn").click();
      const plHtmlBody = await (await plExportResp).text();
      expect(plHtmlBody).toContain("Primary Bank");
      expect(plHtmlBody).toContain("E2E Primary Checking"); // C2: explicitly checked account included!

      expect(cspViolations).toEqual([]);
      // Filter only the intentional 422 browser network log from our negative PIN-rejection test
      const unexpectedConsoleErrors = consoleErrors.filter(
        (msg) =>
          !(
            msg.includes("422 (Unprocessable Entity)") &&
            msg.includes("/api/v1/emergency/items")
          ),
      );
      expect(unexpectedConsoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("Wave E Block 2: /allowances creates guardian program with 60/30/10 jars, grants 100.00 PLN, stays clean on 390px mobile in EN and PL without child role controls", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      locale: "en-US",
    });
    const page = await context.newPage();
    const { cspViolations, consoleErrors, pageErrors, markAuthenticated } =
      attachStrictCspCollectors(page);

    try {
      const email = `allow-e2e-${crypto.randomUUID().slice(0, 8)}@tresorium.test`;
      const password = "StrongAllowE2ePassword!2026";

      await page.goto(baseUrl);
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Allowance Guardian");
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

      // Create a Household workspace (so Household invite role selector mounts!) and enable family_allowances
      await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const hhRes = await fetch("/api/v1/workspaces", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({
            name: "Allowance E2E Household",
            baseCurrency: "PLN",
          }),
        });
        if (!hhRes.ok) {
          throw new Error(`Create household workspace failed: ${hhRes.status}`);
        }
        const hhData = (await hhRes.json()) as { workspace: { id: string } };
        const switchRes = await fetch("/api/v1/workspaces/switch", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({ workspaceId: hhData.workspace.id }),
        });
        if (!switchRes.ok) {
          throw new Error(`Switch household workspace failed: ${switchRes.status}`);
        }
        const modRes = await fetch("/api/v1/modules", {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `e2e-allow-mod-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            enabledModules: ["household", "family_allowances"],
          }),
        });
        if (!modRes.ok) {
          throw new Error(`Enable family_allowances failed: ${modRes.status}`);
        }
      });

      await page.goto(`${baseUrl}/allowances`);
      await expect(page.getByTestId("allowances-page")).toBeVisible({
        timeout: 15_000,
      });

      // Verify zero child login inputs or 'child' role controls exist in UI (M3v2-54 gate CLOSED)
      expect(await page.locator('input[type="password"]').count()).toBe(0);
      expect(await page.locator('input[type="email"]').count()).toBe(0);
      expect(await page.locator('option[value="child"]').count()).toBe(0);
      await expect(page.getByTestId("allowances-page")).toContainText(
        /no child login/i,
      );

      // Test long alias + long jar name for mobile 390px overflow safety (M4)
      const longAlias = "Zosia-Aleksandra-Kieszonkowe-Program-2026-LongLabel";
      const longJarName = "BiezaceWydatkiKieszonkoweSuperDlugaNazwaSloika2026";
      await page.getByTestId("allowance-alias-input").fill(longAlias);
      await page.getByTestId("allowance-jar-name-input-0").fill(longJarName);
      const createResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/allowances") &&
          res.request().method() === "POST" &&
          res.status() === 201,
      );
      await page.getByTestId("allowance-create-btn").click();
      await createResp;

      await expect(page.getByTestId("allowance-program-detail")).toBeVisible({
        timeout: 10_000,
      });

      // Grant 100.00 PLN (natural currency input, converted to 10000 minor) for 2026-04 -> 60.00 / 30.00 / 10.00 PLN
      await page.getByTestId("allowance-grant-amount-input").fill("100.00");
      await page.getByTestId("allowance-grant-occurrence-input").fill("2026-04");
      const grantResp = page.waitForResponse(
        (res) =>
          res.url().includes("/grants") &&
          res.request().method() === "POST" &&
          res.status() === 200,
      );
      await page.getByTestId("allowance-grant-submit-btn").click();
      await grantResp;

      // Formatted locale-aware currency summary (not raw integer "10000")
      await expect(page.getByTestId("allowances-total-allocated")).toContainText(
        /PLN\s*100\.00|100\.00\s*PLN/,
      );
      const detailPanel = page.getByTestId("allowance-program-detail");
      await expect(detailPanel).toContainText(/PLN\s*60\.00|60\.00\s*PLN/);
      await expect(detailPanel).toContainText(/PLN\s*30\.00|30\.00\s*PLN/);
      await expect(detailPanel).toContainText(/PLN\s*10\.00|10\.00\s*PLN/);

      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave E /allowances (EN, 390px)");

      // Switch to PL at 390x844 and re-verify Polish Intl currency formatting (100,00 zł) & layout
      await switchLocale(page, "pl");
      await expect(page.getByTestId("allowances-page")).toBeVisible();
      await expect(page.getByTestId("allowances-total-allocated")).toContainText(
        /100,00\s*zł/,
      );
      await expect(detailPanel).toContainText(/60,00\s*zł/);
      await expect(detailPanel).toContainText(/30,00\s*zł/);
      await expect(detailPanel).toContainText(/10,00\s*zł/);
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave E /allowances (PL, 390px)");

      // Navigate to Household page in our real Household workspace, open the mounted
      // Radix invite role selector, and verify strictly Owner/Member/Viewer (NO 'child' role!)
      await page.goto(`${baseUrl}/household`);
      const inviteRoleTrigger = page.getByTestId("invite-role-select");
      await expect(inviteRoleTrigger).toBeVisible({ timeout: 15_000 });
      await inviteRoleTrigger.click();
      const roleOptions = page.getByRole("option");
      await expect(roleOptions).toHaveCount(3);
      const optionTexts = (await roleOptions.allInnerTexts()).map((s) =>
        s.toLowerCase(),
      );
      for (const txt of optionTexts) {
        expect(txt).not.toContain("child");
        expect(txt).not.toContain("dzieck");
      }
      await page.keyboard.press("Escape");

      expect(cspViolations).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("Wave E Blocks 3-4: /business creates a separate pl-business workspace & manual reserves, and /assistant renders all 14 readonly Open Skills cleanly at 390px in EN and PL", async ({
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
      const email = `biz-ai-e2e-${crypto.randomUUID().slice(0, 8)}@tresorium.test`;
      const password = "StrongBizAiE2ePassword!2026";

      await page.goto(baseUrl);
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Wave E Owner");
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

      // Enable ai_assistant in personal workspace (business module is restricted to business workspaces by design;
      // /business boundary view is directly accessible to create a separate pl-business workspace)
      await page.evaluate(async () => {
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
            "idempotency-key": `e2e-we-mod-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            enabledModules: ["ai_assistant"],
          }),
        });
        if (!modRes.ok) throw new Error(`Enable modules failed: ${modRes.status}`);
      });

      // 1. /assistant renders opt-in banner & ALL 14 skill chips at 390px in EN & PL
      const ALL_14_SKILLS = [
        "subscription-audit",
        "monthly-review",
        "lifestyle-creep",
        "big-purchase",
        "debt-payoff",
        "pl-ike-ikze-year-end",
        "pl-mortgage-vs-edo",
        "vehicle-tco",
        "rental-performance",
        "contribution-rebalance",
        "financial-independence",
        "pl-oki-year-end",
        "contract-deadlines",
        "accountant-checklist",
      ] as const;
      await page.goto(`${baseUrl}/assistant`);
      await expect(page.getByTestId("assistant-page")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("assistant-optin-banner")).toBeVisible();
      await page.getByTestId("assistant-skills-toggle").click();
      for (const skillName of ALL_14_SKILLS) {
        await expect(
          page.getByTestId(`skill-chip-${skillName}`),
          `Expected skill chip '${skillName}' visible in EN`,
        ).toBeVisible();
      }
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave E /assistant (EN, 390px)");

      await switchLocale(page, "pl");
      await expect(page.getByTestId("assistant-page")).toBeVisible();
      const firstChipPl = page.getByTestId(`skill-chip-${ALL_14_SKILLS[0]}`);
      if (!(await firstChipPl.isVisible())) {
        await page.getByTestId("assistant-skills-toggle").click();
      }
      for (const skillName of ALL_14_SKILLS) {
        await expect(
          page.getByTestId(`skill-chip-${skillName}`),
          `Expected skill chip '${skillName}' visible in PL`,
        ).toBeVisible();
      }
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave E /assistant (PL, 390px)");

      // 2. /business in personal workspace shows clean boundary & creates separate pl-business workspace
      await switchLocale(page, "en");
      await page.goto(`${baseUrl}/business`);
      await expect(page.getByTestId("business-boundary-view")).toBeVisible({
        timeout: 15_000,
      });
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave E /business boundary (EN, 390px)");

      await page.getByTestId("business-name-input").fill("Studio M3v2 JDG");
      await page.getByTestId("business-tax-id-input").fill("5260250995");
      const createBizResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/workspaces/business") &&
          res.request().method() === "POST" &&
          res.status() === 201,
      );
      await page.getByTestId("create-business-submit").click();
      await createBizResp;
      await expect(page.getByTestId("business-created-banner")).toBeVisible();
      await page.getByTestId("switch-created-business-btn").click();
      await expect(page.getByTestId("business-workspace-view")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("business-tax-id-value")).toContainText("5260250995");

      // Fill, save, reload, and verify manual ZUS/PIT/VAT reserves persist across reload
      await page.getByTestId("reserve-zus-input").fill("1926.76");
      await page.getByTestId("reserve-pit-input").fill("850.00");
      await page.getByTestId("reserve-vat-input").fill("460.00");
      const saveReservesResp = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/business/reserves") &&
          res.request().method() === "PUT" &&
          (res.status() === 200 || res.status() === 201),
      );
      await page.getByTestId("save-manual-reserves-btn").click();
      await saveReservesResp;
      await expect(page.getByTestId("business-reserves-card")).toContainText("1926.76 PLN");
      await expect(page.getByTestId("business-reserves-card")).toContainText("850.00 PLN");
      await expect(page.getByTestId("business-reserves-card")).toContainText("460.00 PLN");
      await page.reload();
      await expect(page.getByTestId("business-workspace-view")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("business-reserves-card")).toContainText("1926.76 PLN");
      await expect(page.getByTestId("business-reserves-card")).toContainText("850.00 PLN");
      await expect(page.getByTestId("business-reserves-card")).toContainText("460.00 PLN");
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave E /business workspace (EN, 390px)");

      await switchLocale(page, "pl");
      await expect(page.getByTestId("business-workspace-view")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave E /business workspace (PL, 390px)");

      expect(cspViolations).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
