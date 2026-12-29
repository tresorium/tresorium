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
import type { Day } from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import { createOfflineMockAgent } from "../../packages/providers/src/fx.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const RAW_I18N_KEY_RE =
  /\b(tresoWorkbench|tresoAction|tresoProposal|tresoChat|tresoGuide|treso|connections\.guide)\.[a-zA-Z0-9_.-]+\b/;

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

function getTodayWarsawIso(): Day {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Warsaw",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date()) as Day;
}

async function waitBoundedQuiet(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
}

test.describe
  .serial("Wave T2 E2E: InteractiveGuide (G01-G16), Top 20 Guides & Mobile/Desktop Ergonomics", () => {
    let db: TestDatabase;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let appPool: TestPgPool;
    let workerPool: TestPgPool;
    let authPool: TestPgPool;
    let bootstrapPool: TestPgPool;
    let auditPool: TestPgPool;
    let mockAgent: ReturnType<typeof createOfflineMockAgent>;
    let tmpDir: string;
    let baseUrl: string;

    const ownerEmail = `treso-w2-${crypto.randomBytes(4).toString("hex")}@example.test`;
    const ownerPassword = "StrongTresoWave2Password!2026";
    const todayDay = getTodayWarsawIso();

    test.beforeAll(async () => {
      test.setTimeout(90_000);
      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "tresorium-treso-w2-e2e-"),
      );

      appPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_app"]),
        { max: 20 },
      );
      workerPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_worker"]),
        { max: 10 },
      );
      authPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_auth"]),
      );
      bootstrapPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
      );
      auditPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_audit"]),
      );
      mockAgent = createOfflineMockAgent();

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
        pool: appPool,
        workerPool,
        verifyMigrations: false,
        rateLimit: false,
        keyring,
        documentStorage: createDiskStorageBackend(path.join(tmpDir, "docs")),
        documentBufferDir: path.join(tmpDir, "buf"),
        marketDispatcher: mockAgent,
        fxOptions: { db: workerPool },
        walletOptions: { dispatcher: mockAgent },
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
      await app?.close().catch(() => {});
      await mockAgent?.close().catch(() => {});
      await db?.cleanup().catch(() => {});
      if (tmpDir) {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    });

    test("Scenario 1 (Desktop 1440×900): Top 20 contextual guides, ContextHelpButton, InteractiveGuide G01/G02/G03/G11, Polish search, hide/restore, P1-03 empty quick form & 0 AI requests", async ({
      browser,
    }) => {
      test.setTimeout(90_000);
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        locale: "pl-PL",
      });
      const page = await context.newPage();

      const pageErrors: string[] = [];
      const assistantRequests: string[] = [];
      const localProposalPosts: string[] = [];

      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("request", (req) => {
        const url = req.url();
        if (url.includes("/api/v1/assistant/query")) {
          assistantRequests.push(url);
        }
        if (
          req.method() === "POST" &&
          url.includes("/api/v1/treso/proposals")
        ) {
          localProposalPosts.push(url);
        }
      });

      try {
        // 1. Sign up & finish PL onboarding
        await page.goto(baseUrl);
        await page.getByTestId("tab-signup").click();
        await page.getByTestId("signup-name").fill("Mariusz Żurek");
        await page.getByTestId("signup-email").fill(ownerEmail);
        await page.getByTestId("signup-password").fill(ownerPassword);
        await page.getByTestId("signup-submit").click();
        await expect(page.getByTestId("onboarding-form")).toBeVisible({
          timeout: 20_000,
        });

        await page.getByTestId("onboarding-lang-pl").click();
        await page.getByTestId("onboarding-next-step").click();
        await expect(page.getByTestId("onboarding-step-2")).toBeVisible();
        await page.getByTestId("onboarding-next-step").click();
        await expect(page.getByTestId("onboarding-step-3")).toBeVisible();
        await page.getByTestId("onboarding-next-step").click();
        await expect(page.getByTestId("onboarding-step-4")).toBeVisible();
        await page.getByTestId("onboarding-submit").click();
        await expect(page.getByTestId("dashboard-day0-vault")).toBeVisible({
          timeout: 15_000,
        });

        // 2. Enable key modules & seed checking account
        await page.evaluate(
          async ({ initialDay }) => {
            const csrfRes = await fetch("/api/security/csrf", {
              credentials: "include",
            });
            const { csrfToken } = (await csrfRes.json()) as {
              csrfToken: string;
            };
            const headers = () => ({
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": `w2-seed-${crypto.randomUUID()}`,
            });
            await fetch("/api/v1/preferences", {
              method: "PUT",
              credentials: "include",
              headers: headers(),
              body: JSON.stringify({
                locale: "pl",
                theme: "emerald",
                colorMode: "dark",
              }),
            });
            const modRes = await fetch("/api/v1/modules", {
              method: "PUT",
              credentials: "include",
              headers: headers(),
              body: JSON.stringify({
                enabledModules: [
                  "budgets",
                  "goals",
                  "household",
                  "receipts_invoices",
                  "inbox",
                  "investments_net_worth",
                  "emergency_vault",
                  "family_allowances",
                ],
              }),
            });
            if (!modRes.ok) {
              throw new Error(`Enable modules failed: ${modRes.status}`);
            }
            await fetch("/api/v1/accounts", {
              method: "POST",
              credentials: "include",
              headers: headers(),
              body: JSON.stringify({
                name: "mBank eKonto",
                kind: "checking",
                currency: "PLN",
                visibility: "private",
                openingBalanceMinor: "250000",
                openingBalanceOn: initialDay,
                openingState: "known",
              }),
            });
          },
          { initialDay: todayDay },
        );

        // 3. P1-03: Quick Action "+ Wydatek" opens empty local form with ZERO API POSTs
        await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
        await expect(page.getByTestId("dashboard-view")).toBeVisible({
          timeout: 15_000,
        });
        await waitBoundedQuiet(page);

        await page.getByTestId("sidebar-treso-pill").click();
        const drawer = page.getByTestId("treso-drawer");
        await expect(drawer).toBeVisible();
        await expect(
          drawer.getByTestId("treso-quick-action-new_expense"),
        ).toBeVisible({ timeout: 10_000 });

        // Verify Privacy aria-pressed (P2-09)
        const privacyToggle = drawer.getByTestId("treso-privacy-toggle");
        await expect(privacyToggle).toHaveAttribute("aria-pressed", "false");
        await privacyToggle.click();
        await expect(privacyToggle).toHaveAttribute("aria-pressed", "true");
        await privacyToggle.click();
        await expect(privacyToggle).toHaveAttribute("aria-pressed", "false");

        const postsBeforeClick = localProposalPosts.length;
        await drawer.getByTestId("treso-quick-action-new_expense").click();
        const quickForm = drawer.getByTestId("treso-local-quick-form");
        await expect(quickForm).toBeVisible();
        await expect(
          quickForm.getByTestId("treso-quick-form-amount"),
        ).toHaveValue("");
        expect(localProposalPosts.length).toBe(postsBeforeClick);

        // Fill real amount and submit -> NOW creates durable proposal with 64,50
        await quickForm.getByTestId("treso-quick-form-amount").fill("64,50");
        await quickForm.getByTestId("treso-quick-form-title").fill("Piekarnia");
        await quickForm.getByTestId("treso-quick-form-submit").click();
        const pendingCard = drawer
          .locator('[data-testid^="proposal-card-"][data-status="pending"]')
          .first();
        await expect(pendingCard).toBeVisible({ timeout: 15_000 });
        await expect(pendingCard).toContainText("64,50");
        expect(localProposalPosts.length).toBe(postsBeforeClick + 1);

        // 4. Upgraded Poradnik: sections, Polish diacritic-free search, hide + 1-click restore
        await drawer.getByTestId("treso-tab-guide").click();
        await expect(drawer.getByTestId("treso-tips-list")).toBeVisible();
        await expect(
          drawer.getByTestId("treso-guide-section-screen"),
        ).toBeVisible();

        // Search Polish without diacritics ("ksiegowej") -> finds G09 InteractiveGuide
        await drawer.getByTestId("treso-search-input").fill("ksiegowej");
        await expect(
          drawer.getByTestId("treso-open-interactive-guide-accountant-pack"),
        ).toBeVisible();
        await drawer.getByTestId("treso-search-input").fill("");

        // Dismiss a tip & restore in 1 click from Hidden section
        const dashTip = drawer.getByTestId("treso-tip-dash-vault-overview");
        await expect(dashTip).toBeVisible();
        await drawer.getByTestId("treso-dismiss-dash-vault-overview").click();
        await expect(dashTip).toHaveCount(0);
        await expect(
          drawer.getByTestId("treso-hidden-tips-section"),
        ).toBeVisible();
        await drawer.getByTestId("treso-hidden-tips-toggle").click();
        await drawer
          .getByTestId("treso-restore-tip-dash-vault-overview")
          .click();
        await expect(dashTip).toBeVisible();

        await drawer.getByTestId("treso-drawer-close").click();
        await expect(drawer).toHaveCount(0);

        // 5. Top 20 ContextHelpButton opens InteractiveGuide directly (G02 Inbox + G11 Emergency + G03 PIT-38)
        await page.goto(`${baseUrl}/inbox`, { waitUntil: "domcontentloaded" });
        await waitBoundedQuiet(page);
        await expect(page.getByTestId("inbox-help-btn")).toBeVisible({
          timeout: 15_000,
        });
        await page.getByTestId("inbox-help-btn").click();
        const ig = page.getByTestId("treso-interactive-guide");
        await expect(ig).toBeVisible();
        await expect(ig).toHaveAttribute("data-guide-id", "inbox-automation");
        await expect(ig.getByTestId("treso-guide-variants")).toBeVisible();
        await ig.getByTestId("treso-guide-variant-apple_shortcuts").click();
        await expect(ig.getByTestId("treso-guide-variant-body")).toContainText(
          "Apple Pay",
        );
        await expect(ig).not.toContainText(RAW_I18N_KEY_RE);

        // Close interactive guide via Back button
        await ig.getByTestId("treso-guide-back-btn").click();
        await expect(page.getByTestId("treso-tips-list")).toBeVisible();
        await page.getByTestId("treso-drawer-close").click();

        // Emergency Vault G11
        await page.goto(`${baseUrl}/emergency-vault`, {
          waitUntil: "domcontentloaded",
        });
        await waitBoundedQuiet(page);
        await expect(
          page.getByTestId("emergency-vault-help-btn"),
        ).toBeVisible({ timeout: 15_000 });
        await page.getByTestId("emergency-vault-help-btn").click();
        await expect(ig).toBeVisible();
        await expect(ig).toHaveAttribute("data-guide-id", "emergency-recovery");
        await expect(ig).toContainText("age-keygen");
        await expect(ig).toContainText("age --decrypt");
        await expect(
          ig.getByTestId("treso-guide-warning-never_store_secrets"),
        ).toBeVisible();
        await page.getByTestId("treso-drawer-close").click();

        // Tax Report PIT-38 G03
        await page.goto(`${baseUrl}/tax`, { waitUntil: "domcontentloaded" });
        await waitBoundedQuiet(page);
        await expect(page.getByTestId("tax-report-help-btn")).toBeVisible({
          timeout: 15_000,
        });
        await page.getByTestId("tax-report-help-btn").click();
        await expect(ig).toBeVisible();
        await expect(ig).toHaveAttribute("data-guide-id", "tax-pit38");
        await expect(
          ig.getByTestId("treso-guide-warning-draft_only"),
        ).toBeVisible();
        await page.getByTestId("treso-drawer-close").click();

        // Zero AI requests & zero uncaught page errors
        expect(assistantRequests).toEqual([]);
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });

    test("Scenario 2 (Mobile 390×844): tap targets >=44px (P1-04), auto-expand half->full (P1-05), InteractiveGuide CTA closes drawer (P1-11), and Enable Banking P2-08", async ({
      browser,
    }) => {
      test.setTimeout(90_000);
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        locale: "pl-PL",
      });
      const page = await context.newPage();

      const pageErrors: string[] = [];
      const assistantRequests: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("request", (req) => {
        if (req.url().includes("/api/v1/assistant/query")) {
          assistantRequests.push(req.url());
        }
      });

      try {
        // Sign in with account created in Scenario 1
        await page.goto(baseUrl);
        await page.getByTestId("signin-email").fill(ownerEmail);
        await page.getByTestId("signin-password").fill(ownerPassword);
        await page.getByTestId("signin-submit").click();
        await expect(page.getByTestId("dashboard-view")).toBeVisible({
          timeout: 20_000,
        });
        await waitBoundedQuiet(page);

        // 1. Open Treso Drawer on Mobile 390x844 -> starts at half snap with drag-handle & snap-btn
        await page.getByTestId("header-treso-trigger").click();
        const drawer = page.getByTestId("treso-drawer");
        await expect(drawer).toBeVisible();
        await expect(drawer).toHaveAttribute("data-snap", "half");
        await expect(
          drawer.getByTestId("treso-drawer-drag-handle"),
        ).toBeVisible();
        await expect(drawer.getByTestId("treso-drawer-snap-btn")).toBeVisible();

        // 2. P1-04: Verify >= 44px touch targets on critical mobile controls
        const tapChecks: ReadonlyArray<{
          readonly testId: string;
          readonly checkWidth: boolean;
        }> = [
          { testId: "treso-drawer-snap-btn", checkWidth: true },
          { testId: "treso-drawer-close", checkWidth: true },
          { testId: "treso-tab-workbench", checkWidth: true },
          { testId: "treso-tab-guide", checkWidth: true },
          { testId: "treso-privacy-toggle", checkWidth: true },
          { testId: "treso-receipt-attach-btn", checkWidth: true },
          { testId: "treso-command-submit", checkWidth: true },
          { testId: "treso-quick-action-new_expense", checkWidth: false },
          { testId: "treso-mute-toggle", checkWidth: false },
        ];
        for (const item of tapChecks) {
          const box = await drawer.getByTestId(item.testId).boundingBox();
          expect(box, `Missing boundingBox for ${item.testId}`).not.toBeNull();
          expect(
            box!.height,
            `${item.testId} height must be >= 44px on mobile`,
          ).toBeGreaterThanOrEqual(43.5);
          if (item.checkWidth) {
            expect(
              box!.width,
              `${item.testId} width must be >= 44px on mobile`,
            ).toBeGreaterThanOrEqual(43.5);
          }
        }

        // 3. P1-05: Clicking "+ Wydatek" auto-expands mobile drawer half -> full
        await drawer.getByTestId("treso-quick-action-new_expense").click();
        await expect(drawer).toHaveAttribute("data-snap", "full");
        await expect(
          drawer.getByTestId("treso-local-quick-form"),
        ).toBeVisible();

        // Collapse back to half via snap button
        await drawer.getByTestId("treso-drawer-snap-btn").click();
        await expect(drawer).toHaveAttribute("data-snap", "half");

        // Switch to Poradnik and open an InteractiveGuide -> auto-expands half -> full
        await drawer.getByTestId("treso-tab-guide").click();
        const csvGuideCardBtn = drawer.getByTestId(
          "treso-open-interactive-guide-csv-import",
        );
        await expect(csvGuideCardBtn).toBeVisible();
        await csvGuideCardBtn.click();
        await expect(drawer).toHaveAttribute("data-snap", "full");
        await expect(
          drawer.getByTestId("treso-interactive-guide"),
        ).toBeVisible();

        // Zero horizontal overflow on 390x844
        const overflow = await page.evaluate(() => {
          const g = globalThis as unknown as {
            innerWidth: number;
            document: { documentElement: { scrollWidth: number } };
          };
          return g.document.documentElement.scrollWidth - g.innerWidth;
        });
        expect(overflow).toBeLessThanOrEqual(1);

        // 4. P1-11: Clicking InteractiveGuide primary CTA on mobile closes drawer before focusing form
        await page.goto(`${baseUrl}/import`, { waitUntil: "domcontentloaded" });
        await waitBoundedQuiet(page);
        await expect(page.getByTestId("import-help-btn")).toBeVisible({
          timeout: 15_000,
        });
        await page.getByTestId("import-help-btn").click();
        const ig = page.getByTestId("treso-interactive-guide");
        await expect(ig).toBeVisible();
        await expect(page.getByTestId("treso-drawer")).toHaveAttribute(
          "data-snap",
          "full",
        );
        await ig.getByTestId("treso-guide-focus-form-btn").click();
        await expect(page.getByTestId("treso-drawer")).toHaveCount(0);

        // 5. P2-08 + P1-11: Enable Banking ConnectionGuide on mobile shows loopback warning, no "poniżej", and CTA closes drawer
        await page.goto(`${baseUrl}/connections`, {
          waitUntil: "domcontentloaded",
        });
        await waitBoundedQuiet(page);
        await expect(
          page.getByTestId("connections-guide-btn-enable_banking"),
        ).toBeVisible({ timeout: 15_000 });
        await page.getByTestId("connections-guide-btn-enable_banking").click();
        const connGuide = page.getByTestId("treso-connection-guide");
        await expect(connGuide).toBeVisible();
        await expect(
          connGuide.getByTestId("treso-guide-callback-loopback-note"),
        ).toBeVisible();
        await expect(connGuide).not.toContainText("skopiowany poniżej");
        await connGuide.getByTestId("treso-guide-focus-form-btn").click();
        await expect(page.getByTestId("treso-drawer")).toHaveCount(0);

        expect(assistantRequests).toEqual([]);
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });
  });
