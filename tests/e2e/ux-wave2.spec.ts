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
    /\b(quickEntry|accounts|onboarding|dashboard|appearance|nav|modules|states|common|wealthHub|confirm|security|budgets|rules|business|netWorth|portfolio|portfolioPlanning|brokerSync|familyAllowances|emergencyVault|personalLoans|capture|archive|receipt|assistant|aiSettings|connections|valuations|crypto|metals|bonds|property|dataHealth|import|contracts|goals|treso|tresoWorkbench)\.[a-zA-Z0-9_.-]+\b/,
  );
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

async function signUpPolishAndCompleteOnboarding(
  page: Page,
  baseUrl: string,
): Promise<void> {
  const email = `wave2-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
  const password = `Wave2!-${crypto.randomBytes(6).toString("hex")}`;

  await page.goto(baseUrl);
  await expect(page.locator("html")).toHaveAttribute("lang", "pl");
  await page.getByTestId("tab-signup").click();
  await page.getByTestId("signup-name").fill("Marek Fala2");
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

async function enableModules(
  page: Page,
  modules: readonly string[],
): Promise<void> {
  await page.evaluate(async (mods) => {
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
        "idempotency-key": `w2-mods-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({ enabledModules: mods }),
    });
    if (!res.ok) throw new Error(`Enable modules failed: ${res.status}`);
  }, [...modules]);
}

test.describe.serial("UX Audit Wave 2 E2E Regression Suite", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let baseUrl: string;
  let e2eTmpDir: string;

  test.beforeAll(async () => {
    test.setTimeout(90_000);
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    e2eTmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-wave2-e2e-"),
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

    await app.listen({ host: "127.0.0.1", port: freePort });
  });

  test.afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (e2eTmpDir) {
      await fs.rm(e2eTmpDir, { recursive: true, force: true });
    }
  });

  test("Pillar 1: Decomposed 6 heavy screens (NetWorth, Portfolio, EmergencyVault, PersonalLoans, Capture->Archive) at 390px PL", async ({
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
      await signUpPolishAndCompleteOnboarding(page, baseUrl);
      await enableModules(page, [
        "investments_net_worth",
        "portfolio_planning",
        "broker_sync",
        "emergency_vault",
        "personal_loans",
        "receipts_invoices",
        "household",
      ]);

      // 1. /net-worth: 4 tabs + FIRE sample origin notice
      await page.goto(`${baseUrl}/net-worth`);
      await expect(page.getByTestId("net-worth-tabs")).toBeVisible({
        timeout: 15_000,
      });
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave 2 /net-worth overview 390px");

      await page.getByTestId("net-worth-tab-fire").click();
      await expect(page.getByTestId("fire-data-origin-badge")).toBeVisible();
      await expect(page.getByTestId("fire-sample-banner")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave 2 /net-worth FIRE 390px");

      await page.getByTestId("net-worth-tab-diagnostics").click();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(
        page,
        "Wave 2 /net-worth diagnostics 390px",
      );

      // 2. /investments: 4 tabs + file-only broker notice + rebalance data-source guard
      await page.goto(`${baseUrl}/investments`);
      await expect(page.getByTestId("portfolio-tabs")).toBeVisible({
        timeout: 15_000,
      });
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave 2 /investments 390px");

      await page.getByTestId("portfolio-tab-import-sync").click();
      await expect(page.getByTestId("broker-file-only-notice")).toBeVisible();
      await assertNoHorizontalOverflow(
        page,
        "Wave 2 /investments import-sync 390px",
      );

      await page.getByTestId("portfolio-tab-planning").click();
      await expect(page.getByTestId("rebalance-source-prompt")).toBeVisible();
      await page.getByTestId("rebalance-load-sample-btn").click();
      await expect(page.getByTestId("rebalance-sample-badge")).toBeVisible();
      await assertNoHorizontalOverflow(
        page,
        "Wave 2 /investments planning 390px",
      );

      // 3. /emergency-vault: empty status is NOT green "Aktualna"; after saving an item, form collapses behind button
      await page.goto(`${baseUrl}/emergency-vault`);
      await expect(page.getByTestId("emergency-vault-page")).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        page.getByTestId("emergency-vault-empty-badge"),
      ).toBeVisible();
      await expect(
        page.getByTestId("emergency-vault-up-to-date-badge"),
      ).toHaveCount(0);
      await page
        .getByTestId("emergency-vault-label-input")
        .fill("Polisa na życie");
      await page.getByTestId("emergency-vault-save-btn").click();
      await expect(
        page.getByTestId("emergency-vault-items-table"),
      ).toContainText("Polisa na życie");
      await expect(
        page.getByTestId("emergency-vault-toggle-form-btn"),
      ).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave 2 /emergency-vault 390px");

      // 4. /personal-loans: unambiguous Polish direction & collapsed forms after creating claim
      await page.goto(`${baseUrl}/personal-loans`);
      await expect(page.getByTestId("personal-loans-page")).toBeVisible({
        timeout: 15_000,
      });
      await page.getByTestId("pl-new-party-alias-input").fill("Tomasz (brat)");
      await page.getByTestId("pl-add-party-btn").click();
      await page.getByTestId("pl-participant-alias-0").fill("Tomasz (brat)");
      await page.locator("#pl-total-amount").fill("450");
      await page.getByTestId("pl-submit-btn").click();
      await expect(page.getByTestId("personal-loans-page")).toContainText(
        "Do odzyskania od: Tomasz (brat)",
      );
      await expect(page.getByTestId("pl-toggle-forms-btn")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave 2 /personal-loans 390px");

      // 5. /capture & /archive: camera/file action ABOVE privacy notice on 390px + collapsed empty warranties
      await page.goto(`${baseUrl}/capture`);
      await expect(page.getByTestId("capture-screen")).toBeVisible({
        timeout: 15_000,
      });
      const fileBtnBox = await page
        .getByTestId("capture-file-btn")
        .boundingBox();
      const noticeBox = await page
        .getByTestId("capture-privacy-notice")
        .boundingBox();
      expect(fileBtnBox).not.toBeNull();
      expect(noticeBox).not.toBeNull();
      expect(fileBtnBox!.y).toBeLessThan(noticeBox!.y);
      await expect(page.getByTestId("capture-scope-private")).toBeVisible();
      await expect(page.getByTestId("capture-scope-shared")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave 2 /capture 390px");

      await page.goto(`${baseUrl}/archive`);
      await expect(page.getByTestId("archive-screen")).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        page.getByTestId("archive-warranty-toggle-btn"),
      ).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave 2 /archive 390px");

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("Pillar 2: Dedicated JDG workspace (4 tabs, safe copy, negative cash Dashboard alert, business mobile dock & PL locale persistence)", async ({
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
      await signUpPolishAndCompleteOnboarding(page, baseUrl);
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");

      // Create JDG workspace from /business boundary
      await page.goto(`${baseUrl}/business`);
      await expect(page.getByTestId("business-boundary-view")).toBeVisible({
        timeout: 15_000,
      });
      await page.getByTestId("business-name-input").fill("Studio Fala2 JDG");
      await page.getByTestId("business-tax-id-input").fill("5260250995");
      await page.getByTestId("create-business-submit").click();
      await expect(page.getByTestId("business-created-banner")).toBeVisible();
      await page.getByTestId("switch-created-business-btn").click();
      await expect(page.getByTestId("business-workspace-view")).toBeVisible({
        timeout: 15_000,
      });

      // Polish locale MUST survive workspace switch!
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");

      // Mobile dock shows dedicated Business slot
      await expect(page.getByTestId("mobile-dock-business")).toBeVisible();

      // ViewSwitcher must NOT show personal Mine/Ours/All radiogroup in business workspace
      await expect(
        page.getByTestId("header-view-switcher-business-badge"),
      ).toBeVisible();
      await expect(page.getByTestId("header-view-switcher-ours")).toHaveCount(
        0,
      );

      // 4 decomposed business tabs
      await expect(page.getByTestId("business-tabs")).toBeVisible();

      // Create a 5000 PLN unpaid reserve -> safe "Oznacz jako opłaconą" button
      await page.getByTestId("reserve-zus-input").fill("5000");
      await page.getByTestId("save-manual-reserves-btn").click();
      await expect(page.getByTestId("business-workspace-view")).toContainText(
        "Oznacz jako opłaconą",
      );
      await expect(
        page.getByTestId("business-workspace-view"),
      ).not.toContainText("Zapłać rezerwę");

      // Check Costs tab uses natural Polish labels (zero raw business_asset_mixed code)
      await page.getByTestId("business-tab-costs").click();
      const costsText = await page
        .getByTestId("business-workspace-view")
        .innerText();
      expect(costsText).not.toContain("business_asset_mixed");
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave 2 /business costs 390px");

      // Check Profile tab marks calculator defaults clearly
      await page.getByTestId("business-tab-profile").click();
      await expect(
        page.getByTestId("business-calc-sample-badge"),
      ).toBeVisible();

      // Check Accountant tab loads cleanly inside JDG tabs
      await page.getByTestId("business-tab-accountant").click();
      await assertNoRawTranslationKeys(page);

      // Navigate to JDG Dashboard -> unpaid 5000 PLN reserve vs 0 cash MUST trigger negative cash danger alert!
      await page.goto(`${baseUrl}/`);
      await expect(page.getByTestId("business-dashboard-panel")).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        page.getByTestId("dashboard-business-negative-cash-alert"),
      ).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave 2 JDG Dashboard 390px");

      // Switch back to personal workspace via API and verify /business boundary offers direct "Przejdź do firmy" CTA FIRST
      const personalWsId = await page.evaluate(async () => {
        const res = await fetch("/api/v1/workspaces", {
          credentials: "include",
        });
        const data = (await res.json()) as {
          workspaces: Array<{ id: string; kind: string }>;
        };
        return data.workspaces.find((w) => w.kind === "personal")?.id ?? null;
      });
      expect(personalWsId).toBeTruthy();

      await page.evaluate(async (wsId) => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const res = await fetch("/api/v1/workspaces/switch", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({ workspaceId: wsId }),
        });
        if (!res.ok) throw new Error(`Switch failed: ${res.status}`);
      }, personalWsId!);

      await page.goto(`${baseUrl}/business`);
      await expect(
        page.getByTestId("business-existing-workspaces-card"),
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        page.getByTestId("business-switch-existing-btn"),
      ).toContainText("Studio Fala2 JDG");

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("Pillars 3 & 4: Unified AI/Treso ecosystem & mobile first-screen hierarchy (0px overflow at 390px PL)", async ({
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
      await signUpPolishAndCompleteOnboarding(page, baseUrl);
      await enableModules(page, [
        "ai_assistant",
        "budgets",
        "goals",
        "contracts",
        "investments_net_worth",
        "country_packs",
        "data_health",
      ]);

      // 1. /assistant (AI disabled): compact opt-in banner + local Treso button + collapsed MCP
      await page.goto(`${baseUrl}/assistant`);
      await expect(page.getByTestId("assistant-optin-banner")).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        page.getByTestId("assistant-open-local-treso-btn"),
      ).toBeVisible();
      await expect(page.getByTestId("treso-chat-composer")).toHaveCount(0);
      await expect(page.getByTestId("assistant-mcp-toggle")).toBeVisible();
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave 2 /assistant 390px");

      // Open local Treso -> verify unified "Tryb lokalny (bez AI)" naming
      await page.getByTestId("assistant-open-local-treso-btn").click();
      await expect(page.getByTestId("treso-drawer")).toBeVisible();
      await expect(page.getByTestId("treso-drawer")).toContainText(
        "Tryb lokalny (bez AI)",
      );
      await page.getByTestId("treso-drawer-close").click();

      // 2. /connections: unconfigured forms collapsed by default
      await page.goto(`${baseUrl}/connections`);
      await expect(page.getByTestId("connections-page")).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        page.getByTestId("connection-configure-btn-coingecko"),
      ).toBeVisible();
      await expect(
        page.getByTestId("connection-key-input-coingecko"),
      ).toHaveCount(0);
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave 2 /connections 390px");

      // 3. /settings/ai: unsaved draft banner separation & discard reset
      await page.goto(`${baseUrl}/settings/ai`);
      await expect(page.getByTestId("ai-settings-page")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("ai-settings-unsaved-banner")).toHaveCount(
        0,
      );
      await page.getByTestId("ai-provider-card-openai").click();
      await expect(page.getByTestId("ai-settings-unsaved-banner")).toBeVisible();
      await page.getByTestId("ai-settings-discard-btn").click();
      await expect(page.getByTestId("ai-settings-unsaved-banner")).toHaveCount(
        0,
      );
      await assertNoRawTranslationKeys(page);
      await assertNoHorizontalOverflow(page, "Wave 2 /settings/ai 390px");

      // 4. Pillar 4 mobile overview screens: 0px overflow & clean Polish copy
      const overviewRoutes = [
        "/accounts",
        "/budgets",
        "/goals",
        "/contracts",
        "/bonds",
        "/crypto",
        "/metals",
        "/valuations",
        "/property",
        "/data-health",
        "/import",
      ] as const;

      for (const route of overviewRoutes) {
        await page.goto(`${baseUrl}${route}`);
        await page.waitForTimeout(250);
        await assertNoRawTranslationKeys(page);
        await assertNoHorizontalOverflow(page, `Wave 2 ${route} 390px`);
      }

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
