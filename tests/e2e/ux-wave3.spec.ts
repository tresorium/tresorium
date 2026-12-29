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

async function assertNoRawTranslationOrLeakStrings(
  page: Page,
  routeLabel: string,
): Promise<void> {
  const bodyText = await page.locator("body").innerText();
  expect(
    bodyText,
    `Raw translation key leaked on ${routeLabel}`,
  ).not.toMatch(
    /\b(quickEntry|accounts|onboarding|dashboard|appearance|nav|modules|states|common|wealthHub|confirm|security|budgets|rules|business|netWorth|portfolio|portfolioPlanning|brokerSync|familyAllowances|emergencyVault|personalLoans|capture|archive|receipt|assistant|aiSettings|connections|valuations|crypto|metals|bonds|property|dataHealth|import|contracts|goals|treso|tresoWorkbench|personalInflation|projects|taxReport|forecast|household|banks|cashflow)\.[a-zA-Z0-9_.-]+\b/,
  );
  expect(bodyText, `"(null)" leak on ${routeLabel}`).not.toContain("(null)");
  expect(bodyText, `"0-AI" leak on ${routeLabel}`).not.toMatch(/\b0[-–]AI\b/i);
  expect(bodyText, `"Podłącz z Treso" leak on ${routeLabel}`).not.toContain(
    "Podłącz z Treso",
  );
}

async function assertNoHorizontalOverflow(
  page: Page,
  label: string,
): Promise<void> {
  const overflow = await page.evaluate<number>(
    "document.documentElement.scrollWidth - window.innerWidth",
  );
  expect(overflow, `Document horizontal overflow at ${label}`).toBeLessThanOrEqual(
    1,
  );
}

async function assertNoBareNumberH2(
  page: Page,
  routeLabel: string,
): Promise<void> {
  const bareH2 = await page.evaluate<string[]>(`(() => {
    const headings = Array.from(document.querySelectorAll("h2"));
    const bad = [];
    for (const h of headings) {
      const style = window.getComputedStyle(h);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const text = (h.textContent || "").trim();
      if (
        /^[-+−]?\\d[\\d\\s.,]*(?:%|zł|PLN|EUR|USD|GBP|CHF)?$/.test(text) ||
        text === "—"
      ) {
        bad.push(text);
      }
    }
    return bad;
  })()`);
  expect(bareH2, `Bare-number <h2> detected on ${routeLabel}`).toEqual([]);
}

async function signUpPolishAndCompleteOnboarding(
  page: Page,
  baseUrl: string,
): Promise<void> {
  const email = `wave3-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
  const password = `Wave3!-${crypto.randomBytes(6).toString("hex")}`;

  await page.goto(baseUrl);
  await expect(page.locator("html")).toHaveAttribute("lang", "pl");
  await page.getByTestId("tab-signup").click();
  await page.getByTestId("signup-name").fill("Kasia Fala3");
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
}

async function enableAllWave3Modules(page: Page): Promise<void> {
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
        "idempotency-key": `w3-mods-${crypto.randomUUID()}`,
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
        ],
      }),
    });
    if (!res.ok) throw new Error(`Enable modules failed: ${res.status}`);
  });
}

test.describe.serial("UX Audit Wave 3 E2E Regression Suite", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let baseUrl: string;
  let e2eTmpDir: string;

  test.beforeAll(async () => {
    test.setTimeout(90_000);
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    e2eTmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-wave3-e2e-"),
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

  test("verifies Sankey desktop/mobile, mobile table cards, copy leak purge, WCAG headings, Privacy Mode & Dark Mode contrast", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: "pl-PL",
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      await signUpPolishAndCompleteOnboarding(page, baseUrl);
      await enableAllWave3Modules(page);

      // Seed real data across Cashflow, Bonds, Projects, Crypto, Metals, Contracts, Forecast
      const todayIso = new Date().toISOString().slice(0, 10);
      await page.evaluate(async (today) => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const postJson = async (url: string, body: unknown) => {
          const res = await fetch(url, {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": `w3-seed-${crypto.randomUUID()}`,
            },
            body: JSON.stringify(body),
          });
          if (!res.ok) {
            throw new Error(`POST ${url} failed: ${res.status} ${await res.text()}`);
          }
          return res.json();
        };

        const accRes = (await postJson("/api/v1/accounts", {
          name: "Konto Codzienne",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "1500000",
          openingBalanceOn: "2025-01-01",
        })) as { account: { id: string } };

        const incCat = (await postJson("/api/v1/categories", {
          name: "Wynagrodzenie główne",
          kind: "income",
          visibility: "shared",
        })) as { category: { id: string } };

        const expCat = (await postJson("/api/v1/categories", {
          name: "Mieszkanie i rachunki stałe",
          kind: "expense",
          visibility: "shared",
        })) as { category: { id: string } };

        await postJson("/api/v1/transactions", {
          accountId: accRes.account.id,
          bookedOn: today,
          amountMinor: "1200000",
          payee: "Firma ABC",
          title: "Pensja",
          categoryId: incCat.category.id,
        });

        const txExp = (await postJson("/api/v1/transactions", {
          accountId: accRes.account.id,
          bookedOn: today,
          amountMinor: "-450000",
          payee: "Wspólnota Mieszkaniowa",
          title: "Czynsz i media",
          categoryId: expCat.category.id,
        })) as { transaction: { id: string } };

        // Seed a project with a PLN part (would have shown "identity" FX leak before Wave 3!)
        const proj = (await postJson("/api/v1/projects", {
          name: "Remont łazienki",
          currency: "PLN",
          visibility: "shared",
          budgetMinor: "2000000",
          status: "active",
          startsOn: "2026-01-01",
          endsOn: "2026-12-31",
          excludeTypical: true,
        })) as { project: { id: string } };

        await postJson(`/api/v1/projects/${proj.project.id}/parts`, {
          partKind: "expense",
          transactionId: txExp.transaction.id,
          minor: "450000",
        });

        // Seed a Polish Treasury Bond from catalog
        const seriesRes = await fetch("/api/v1/bonds/series", {
          credentials: "include",
        });
        if (!seriesRes.ok) {
          throw new Error(`GET /api/v1/bonds/series failed: ${seriesRes.status}`);
        }
        const seriesData = (await seriesRes.json()) as {
          series?: Array<{ series: string }>;
        };
        const firstSeries = seriesData.series?.[0]?.series;
        if (!firstSeries) {
          throw new Error("No bond series available in catalog");
        }
        await postJson("/api/v1/bonds/positions", {
          series: firstSeries,
          units: 20,
          boughtOn: today,
          visibility: "shared",
        });

        // Seed manual BTC position (would have leaked crypto.reconciliation.status.manual_only / shared / buy / manual_entry!)
        await postJson("/api/v1/crypto/manual-positions", {
          visibility: "shared",
          chain: "bitcoin",
          symbol: "BTC",
          tradeKind: "buy",
          quantity: { atoms: "15000000", scale: 8 },
          costBasis: { minor: "5200000", currency: "PLN" },
          acquiredAt: `${today}T10:00:00.000Z`,
        });

        // Seed a Contract
        await postJson("/api/v1/contracts", {
          name: "Internet Światłowód",
          kind: "telecom",
          visibility: "shared",
          startsOn: "2026-01-01",
          endsOn: "2027-01-01",
          autoRenew: true,
          renewalMinor: "11990",
          renewalCurrency: "PLN",
          noticeUnit: "months",
          noticeCount: 1,
        });
      }, todayIso);

      // === 1. Cashflow Desktop (1440px): Sankey + 4th KPI Savings Rate + Table ===
      await page.goto(`${baseUrl}/cashflow`);
      await expect(page.getByTestId("cashflow-view")).toBeVisible();
      await expect(page.getByTestId("cashflow-sankey-canvas")).toBeVisible();
      await expect(page.getByTestId("cashflow-kpi-savings-rate")).toBeVisible();
      await expect(page.getByTestId("cashflow-accessible-table")).toBeVisible();
      await assertNoHorizontalOverflow(page, "Cashflow Desktop 1440px");
      await assertNoRawTranslationOrLeakStrings(page, "Cashflow Desktop");

      // === 2. Pillar 1 & 3 Desktop checks across refactored screens ===
      // PersonalInflation: zero "Nieznany (null)" and zero bare-number h2
      await page.goto(`${baseUrl}/personal-inflation`);
      await expect(page.getByTestId("personal-inflation-page")).toBeVisible();
      await assertNoRawTranslationOrLeakStrings(page, "PersonalInflation");
      await assertNoBareNumberH2(page, "PersonalInflation");

      // Projects: zero raw "identity", single unified parts card, zero glued heading+badge
      await page.goto(`${baseUrl}/projects`);
      await expect(page.getByTestId("projects-page")).toBeVisible();
      await expect(page.getByTestId("project-parts-card")).toBeVisible();
      const projectsText = await page.getByTestId("projects-page").innerText();
      expect(projectsText).not.toMatch(/\bidentity\b/i);
      await assertNoRawTranslationOrLeakStrings(page, "Projects");

      // Crypto: zero raw status/tradeKind/scope keys
      await page.goto(`${baseUrl}/crypto`);
      await expect(page.getByTestId("crypto-page")).toBeVisible();
      const cryptoText = await page.getByTestId("crypto-page").innerText();
      expect(cryptoText).not.toContain("manual_only");
      expect(cryptoText).not.toContain("manual_entry");
      expect(cryptoText).not.toMatch(/\bshared\b/);
      await assertNoRawTranslationOrLeakStrings(page, "Crypto");

      // TaxReport: single consolidated banner + PIT-38 / OKI tabs + zero bare-number h2
      await page.goto(`${baseUrl}/tax-report`);
      await expect(page.getByTestId("tax-report-feature")).toBeVisible();
      await expect(page.getByTestId("tax-report-status-banner")).toBeVisible();
      await expect(page.getByTestId("tax-report-tabs")).toBeVisible();
      await assertNoBareNumberH2(page, "TaxReport");
      await assertNoRawTranslationOrLeakStrings(page, "TaxReport");

      // Banks: calm intro, multiline PEM private key masked by default and toggles visibility on demand
      await page.goto(`${baseUrl}/banks`);
      await expect(page.getByTestId("banks-page")).toBeVisible();
      await page.getByTestId("banks-open-manual-config-btn").click();
      const keyInput = page.locator("textarea#bank-cfg-private-key");
      await expect(keyInput).toBeVisible();
      await expect(keyInput).toHaveAttribute("data-masked", "true");
      const samplePem =
        "-----BEGIN PRIVATE KEY-----\nsecret-test-key-material\n-----END PRIVATE KEY-----";
      await keyInput.fill(samplePem);
      await expect(keyInput).toHaveValue(samplePem);
      await page.getByTestId("banks-toggle-key-visibility").click();
      await expect(keyInput).toHaveAttribute("data-masked", "false");
      await expect(keyInput).toHaveValue(samplePem);
      await assertNoRawTranslationOrLeakStrings(page, "Banks");

      // Security: autocomplete="current-password" + human-readable session label + visible passkey label
      await page.goto(`${baseUrl}/security`);
      await expect(page.getByTestId("sessions-section")).toBeVisible();
      await expect(page.getByTestId("session-device-label").first()).toBeVisible();
      await assertNoRawTranslationOrLeakStrings(page, "Security");

      // Forecast: partial badge when variable history empty + zero bare-number h2
      await page.goto(`${baseUrl}/forecast`);
      await expect(page.getByTestId("forecast-page")).toBeVisible();
      await expect(page.getByTestId("forecast-chart-summary")).toBeVisible();
      await assertNoBareNumberH2(page, "Forecast");
      await assertNoRawTranslationOrLeakStrings(page, "Forecast");

      // Household: calm privacy card + primary create CTA on personal vault
      await page.goto(`${baseUrl}/household`);
      await expect(page.getByTestId("household-page")).toBeVisible();
      await expect(page.getByTestId("create-household-btn")).toBeVisible();
      await expect(page.getByTestId("household-privacy-card")).toBeVisible();
      await assertNoRawTranslationOrLeakStrings(page, "Household");

      // Subscriptions, Methods, Contracts: zero bare-number <h2>
      for (const [route, testId] of [
        ["/subscriptions", "subscriptions-page"],
        ["/methods", "methods-page"],
        ["/contracts", "contracts-page"],
      ] as const) {
        await page.goto(`${baseUrl}${route}`);
        await expect(page.getByTestId(testId)).toBeVisible();
        await assertNoBareNumberH2(page, route);
        await assertNoRawTranslationOrLeakStrings(page, route);
      }

      // === 3. Privacy Mode (Ukryj kwoty) masks MoneyAmount across Wave 3 screens ===
      for (const [route, testId] of [
        ["/contracts", "contracts-page"],
        ["/projects", "project-parts-card"],
        ["/crypto", "crypto-page"],
        ["/forecast", "forecast-page"],
      ] as const) {
        await page.goto(`${baseUrl}${route}`);
        await expect(page.getByTestId(testId)).toBeVisible();
        await page.getByTestId("privacy-mode-toggle").first().click();
        await expect(
          page
            .locator('[data-privacy-amount="true"][data-privacy-masked="true"]')
            .first(),
          `Privacy Mode must mask <MoneyAmount> on ${route}`,
        ).toBeVisible({ timeout: 10_000 });
      }

      // === 4. Dark Mode active "Wydatek" button WCAG AA contrast (>= 4.5:1) ===
      await page.emulateMedia({ colorScheme: "dark" });
      await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const res = await fetch("/api/v1/preferences", {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `w3-dark-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({ theme: "emerald", colorMode: "dark" }),
        });
        if (!res.ok) throw new Error(`Set dark mode failed: ${res.status}`);
      });
      await page.goto(`${baseUrl}/transactions`);
      await expect(page.getByTestId("quick-entry-card")).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute(
        "data-resolved-color-mode",
        "dark",
      );

      const expenseBtnContrast = await page.evaluate<{
        ratio: number;
        fg: string;
        bg: string;
      } | null>(`(() => {
        const btn = document.querySelector('[data-testid="quick-entry-sign-expense"]');
        if (!btn) return null;
        const style = window.getComputedStyle(btn);
        const parseRgb = (s) => {
          const m = s.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
          return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
        };
        const lum = ([r, g, b]) => {
          const f = (c) => {
            const v = c / 255;
            return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const l1 = lum(parseRgb(style.color));
        const l2 = lum(parseRgb(style.backgroundColor));
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        return { ratio, fg: style.color, bg: style.backgroundColor };
      })()`);
      expect(expenseBtnContrast).not.toBeNull();
      expect(
        expenseBtnContrast!.ratio,
        `QuickEntry Expense dark contrast (${expenseBtnContrast!.fg} on ${expenseBtnContrast!.bg})`,
      ).toBeGreaterThanOrEqual(4.5);

      // === 5. Mobile 390px: Cashflow vertical bars & responsive table cards (0 overflow!) ===
      await page.setViewportSize({ width: 390, height: 844 });

      await page.goto(`${baseUrl}/cashflow`);
      await expect(page.getByTestId("cashflow-mobile-flows")).toBeVisible();
      await expect(page.getByTestId("cashflow-table-mobile-cards")).toBeVisible();
      await assertNoHorizontalOverflow(page, "Cashflow Mobile 390px");

      await page.goto(`${baseUrl}/bonds`);
      await expect(page.getByTestId("bonds-mobile-cards")).toBeVisible();
      await assertNoHorizontalOverflow(page, "Bonds Mobile 390px");

      await page.goto(`${baseUrl}/forecast`);
      await expect(
        page.getByTestId("forecast-breakdown-mobile-cards"),
      ).toBeVisible();
      await assertNoHorizontalOverflow(page, "Forecast Mobile 390px");

      await page.goto(`${baseUrl}/projects`);
      await expect(page.getByTestId("project-parts-mobile-cards")).toBeVisible();
      await assertNoHorizontalOverflow(page, "Projects Mobile 390px");

      for (const [route, testId] of [
        ["/data-health", "data-health-page"],
        ["/net-worth", "net-worth-view"],
        ["/valuations", "valuations-page"],
        ["/tax-report", "tax-report-feature"],
        ["/rules", "rules-view"],
      ] as const) {
        await page.goto(`${baseUrl}${route}`);
        await expect(page.getByTestId(testId)).toBeVisible();
        await assertNoHorizontalOverflow(page, `${route} Mobile 390px`);
        await assertNoRawTranslationOrLeakStrings(page, `${route} Mobile 390px`);
      }

      // Create a shared household workspace and verify owner sees primary "Zaproś domownika" CTA
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${baseUrl}/household`);
      await page.getByTestId("create-household-btn").click();
      await page.getByTestId("new-household-name-input").fill("Dom Fala3");
      await page.getByTestId("confirm-create-household-btn").click();
      await expect(page.getByTestId("header-invite-member-btn")).toBeVisible({
        timeout: 15_000,
      });

      expect(cspViolations, "Zero CSP violations").toEqual([]);
      expect(pageErrors, "Zero uncaught page errors").toEqual([]);
    } finally {
      await context.close();
    }
  });
});
