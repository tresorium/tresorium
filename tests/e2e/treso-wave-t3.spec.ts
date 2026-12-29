import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { createDiskStorageBackend } from "../../apps/api/src/documents/store.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { migrate } from "../../packages/db/src/index.js";
import { createOfflineMockAgent } from "../../packages/providers/src/fx.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const RAW_I18N_KEY_RE =
  /\b(tresoWorkbench|tresoAction|tresoProposal|tresoChat|tresoGuide|treso|assistant|suggestions)\.[a-zA-Z0-9_.-]+\b/;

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

async function waitBoundedQuiet(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
}

test.describe
  .serial("Wave T3 E2E: 44/44 Guides, G17, Mode B 3-Tab Coexistence, /assistant Deduplication & /suggestions CTAs", () => {
    let db: TestDatabase;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let appPool: TestPgPool;
    let workerPool: TestPgPool;
    let authPool: TestPgPool;
    let bootstrapPool: TestPgPool;
    let auditPool: TestPgPool;
    let mockAgent: ReturnType<typeof createOfflineMockAgent>;
    let mockAiServer: http.Server;
    let tmpDir: string;
    let baseUrl: string;
    let mockAiCategoryId = "";
    let mockAiCallCount = 0;

    const ownerEmail = `treso-w3-${crypto.randomBytes(4).toString("hex")}@example.test`;
    const ownerPassword = "StrongTresoWave3Password!2026";

    test.beforeAll(async () => {
      test.setTimeout(90_000);
      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "tresorium-treso-w3-e2e-"),
      );

      // Deterministic local mock OpenAI Responses server for Mode B E2E
      mockAiServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed: { input?: unknown[] } = {};
          try {
            parsed = JSON.parse(raw) as { input?: unknown[] };
          } catch {
            parsed = {};
          }
          const alreadyHasToolOutput = Array.isArray(parsed.input)
            ? parsed.input.some(
                (item) =>
                  item &&
                  typeof item === "object" &&
                  (item as { type?: string }).type === "function_call_output",
              )
            : false;

          mockAiCallCount += 1;
          let output: unknown[];
          if (!alreadyHasToolOutput && mockAiCategoryId.length > 0) {
            output = [
              {
                id: `fc_${crypto.randomBytes(4).toString("hex")}`,
                type: "function_call",
                status: "completed",
                call_id: `call_rule_w3_${mockAiCallCount}`,
                name: "propose_rule",
                arguments: JSON.stringify({
                  title: "Reguła: Biedronka -> Zakupy",
                  rationale: "Automatyczna kategoryzacja zakupów spożywczych.",
                  pattern: "Biedronka",
                  matchField: "payee",
                  categoryId: mockAiCategoryId,
                  priority: 100,
                  scopeVisibility: "private",
                }),
              },
            ];
          } else {
            output = [
              {
                id: `msg_${crypto.randomBytes(4).toString("hex")}`,
                type: "message",
                status: "completed",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: "Przygotowałem propozycję reguły kategoryzacji dla Biedronki. Sprawdź szczegóły i zatwierdź poniżej.",
                    annotations: [],
                  },
                ],
              },
            ];
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `resp_${crypto.randomBytes(4).toString("hex")}`,
              object: "response",
              created_at: Math.floor(Date.now() / 1000),
              status: "completed",
              error: null,
              incomplete_details: null,
              instructions: null,
              metadata: {},
              model: "llama3.2",
              output,
              parallel_tool_calls: true,
              temperature: 0,
              tools: [],
              tool_choice: "auto",
              store: false,
            }),
          );
        });
      });

      const mockAiPort = await new Promise<number>((resolve, reject) => {
        mockAiServer.once("error", reject);
        mockAiServer.listen(0, "127.0.0.1", () => {
          const addr = mockAiServer.address();
          if (!addr || typeof addr === "string") {
            reject(new Error("Expected numeric port"));
            return;
          }
          resolve(addr.port);
        });
      });
      const localAiOrigin = `http://127.0.0.1:${mockAiPort}`;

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
        localAiOrigin,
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
      await app?.close();
      await new Promise<void>((resolve) => {
        if (!mockAiServer) return resolve();
        mockAiServer.close(() => resolve());
      });
      await appPool?.end();
      await workerPool?.end();
      await authPool?.end();
      await bootstrapPool?.end();
      await auditPool?.end();
      await db?.cleanup();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    test("verifies contextual guides on newly wired routes + G17 backup-restore, Mode B 3-tab coexistence, /assistant deduplication + receipt button, and /suggestions CTAs", async ({
      page,
    }) => {
      test.setTimeout(120_000);
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      // 1. Register user via UI & finish PL onboarding, then enable modules & seed 1 category
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);

      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Wave T3 Owner");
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

      // Start asserting zero console errors once authenticated (excludes expected initial 401 session probe before sign-up)
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      mockAiCategoryId = await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const headers = () => ({
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": `w3-seed-${crypto.randomUUID()}`,
        });

        const prefRes = await fetch("/api/v1/preferences", {
          method: "PUT",
          credentials: "include",
          headers: headers(),
          body: JSON.stringify({
            locale: "pl",
            theme: "emerald",
            colorMode: "dark",
          }),
        });
        if (!prefRes.ok) {
          throw new Error(`preferences failed: ${prefRes.status}`);
        }

        const modRes = await fetch("/api/v1/modules", {
          method: "PUT",
          credentials: "include",
          headers: headers(),
          body: JSON.stringify({
            enabledModules: [
              "budgets",
              "goals",
              "subscriptions_cards",
              "receipts_invoices",
              "investments_net_worth",
              "portfolio_planning",
              "data_health",
              "ai_assistant",
            ],
          }),
        });
        if (!modRes.ok) {
          throw new Error(`modules failed: ${modRes.status}`);
        }

        const catRes = await fetch("/api/v1/categories", {
          method: "POST",
          credentials: "include",
          headers: headers(),
          body: JSON.stringify({
            name: "Zakupy spożywcze",
            kind: "expense",
            visibility: "private",
          }),
        });
        if (!catRes.ok) throw new Error(`category failed: ${catRes.status}`);
        const catJson = (await catRes.json()) as {
          category?: { id: string };
          id?: string;
        };
        return catJson.category?.id ?? catJson.id ?? "";
      });
      expect(mockAiCategoryId.length).toBeGreaterThan(10);

      // 2. Verify contextual guides on representative newly wired screens (cashflow, budgets, rules, data_health, export + G17)
      const routesToCheck = [
        { path: "/cashflow", tipId: "cashflow-sankey-overview" },
        { path: "/budgets", tipId: "budgets-rollover-alerts" },
        { path: "/rules", tipId: "rules-priority-order" },
        { path: "/data-health", tipId: "data-health-fix-priority" },
      ] as const;

      for (const item of routesToCheck) {
        await page.goto(`${baseUrl}${item.path}`, {
          waitUntil: "domcontentloaded",
        });
        await waitBoundedQuiet(page);
        await page.getByTestId("sidebar-treso-pill").click();
        const drawer = page.getByTestId("treso-drawer");
        await expect(drawer).toBeVisible({ timeout: 10_000 });
        await drawer.getByTestId("treso-tab-guide").click();
        await expect(drawer.getByTestId(`treso-tip-${item.tipId}`)).toBeVisible({
          timeout: 10_000,
        });
        const guideText = await drawer.innerText();
        expect(RAW_I18N_KEY_RE.test(guideText)).toBe(false);
        await drawer.getByTestId("treso-drawer-close").click();
      }

      // 3. Export screen + G17 backup-restore InteractiveGuide + focus(export.restore)
      await page.goto(`${baseUrl}/export`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      await expect(page.getByTestId("export-page")).toBeVisible({
        timeout: 10_000,
      });
      await page.getByTestId("export-backup-restore-help-btn").click();
      const drawer = page.getByTestId("treso-drawer");
      const ig = drawer.getByTestId("treso-interactive-guide");
      await expect(ig).toBeVisible({ timeout: 10_000 });
      await expect(ig).toHaveAttribute("data-guide-id", "backup-restore");
      await expect(
        ig.getByTestId("treso-guide-warning-archive_vs_packs"),
      ).toBeVisible();
      await ig.getByTestId("treso-guide-focus-form-btn").click();
      await expect(page.getByTestId("restore-archive-card")).toBeVisible({
        timeout: 10_000,
      });
      await drawer.getByTestId("treso-drawer-close").click();

      // 4. Enable local mock AI (Mode B) and verify ALL 3 tabs [Akcje | Poradnik | Czat AI] coexist cleanly
      await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const res = await fetch("/api/v1/ai/settings", {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `w3-ai-enable-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            providerMode: "local_operator",
            localModelName: "llama3.2",
            consents: {
              receiptOcr: false,
              categorySuggestions: false,
              bankPdfPreview: false,
              assistant: true,
            },
          }),
        });
        if (!res.ok) throw new Error(`ai settings failed: ${res.status}`);
      });

      await page.goto(`${baseUrl}/dashboard`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      await page.getByTestId("sidebar-treso-pill").click();
      await expect(drawer).toHaveAttribute("data-mode", "mode-b", {
        timeout: 10_000,
      });

      // All 3 tabs visible simultaneously in Mode B!
      await expect(drawer.getByTestId("treso-tab-workbench")).toBeVisible();
      await expect(drawer.getByTestId("treso-tab-guide")).toBeVisible();
      await expect(drawer.getByTestId("treso-tab-chat")).toBeVisible();

      // Switch to Akcje (Mode A workbench remains usable even when Mode B is active!)
      await drawer.getByTestId("treso-tab-workbench").click();
      await expect(drawer.getByTestId("treso-local-workbench")).toBeVisible();
      await expect(drawer).toHaveAttribute("data-mode", "mode-a");

      // Switch back to Czat AI and inspect Privacy Shield clarifications
      await drawer.getByTestId("treso-tab-chat").click();
      await expect(drawer).toHaveAttribute("data-mode", "mode-b");
      await drawer.getByTestId("treso-privacy-shield-btn").click();
      await expect(
        drawer.getByTestId("treso-privacy-shield-revoke-detail"),
      ).toBeVisible();
      await expect(
        drawer.getByTestId("treso-privacy-shield-mask-note"),
      ).toBeVisible();
      await drawer.getByTestId("treso-privacy-shield-btn").click();

      // 5. Navigate to /assistant, verify receipt attachment button + send message -> ZERO duplicated editable proposals!
      await drawer.getByTestId("treso-expand-assistant").click();
      await expect(page.getByTestId("assistant-page")).toBeVisible({
        timeout: 15_000,
      });
      await waitBoundedQuiet(page);

      // Receipt attachment parity on /assistant
      await expect(page.getByTestId("treso-receipt-attach-btn")).toBeVisible();

      await page
        .getByTestId("assistant-prompt-input")
        .fill("Zaproponuj regułę dla Biedronki");
      await page.getByTestId("assistant-submit-btn").click();

      // Compact reference card appears in chat (NOT a second editable card!)
      const chatRefCard = page
        .locator('[data-testid^="assistant-chat-proposal-ref-"]')
        .first();
      await expect(chatRefCard).toBeVisible({ timeout: 15_000 });

      // Canonical single editable card lives in assistant-proposals-card below
      const proposalsSection = page.getByTestId("assistant-proposals-card");
      await expect(
        proposalsSection.locator('[data-testid^="ai-proposal-"]'),
      ).toHaveCount(1);
      // Exactly 1 editable confirm button across the entire /assistant page (ZERO duplication!)
      await expect(page.getByTestId("proposal-confirm-btn")).toHaveCount(1);

      // Verify localized Polish match field ("Odbiorca", NOT raw "payee")
      const proposalsText = await proposalsSection.innerText();
      expect(proposalsText).toContain("Odbiorca");
      expect(proposalsText).not.toMatch(/\bpayee\b/);

      // Clicking "Przejrzyj poniżej" jumps cleanly to the canonical card
      await page
        .locator('[data-testid^="assistant-jump-proposal-"]')
        .first()
        .click();

      // 6. Navigate to /suggestions via cross-link and verify actionable empty state CTAs + unified drawer pending review counter
      await page.getByTestId("assistant-goto-suggestions-btn").click();
      await expect(page.getByTestId("suggestions-screen")).toBeVisible({
        timeout: 15_000,
      });
      await waitBoundedQuiet(page);
      await expect(
        page.getByTestId("suggestions-empty-capture-cta"),
      ).toBeVisible();
      await expect(
        page.getByTestId("suggestions-empty-transactions-cta"),
      ).toBeVisible();
      await expect(
        page.getByTestId("suggestions-empty-assistant-cta"),
      ).toBeVisible();

      // Open drawer on /suggestions -> unified "Do zatwierdzenia (1)" counter reflects the pending proposal!
      await page.getByTestId("sidebar-treso-pill").click();
      await expect(
        drawer.getByTestId("treso-pending-review-counter"),
      ).toBeVisible({ timeout: 10_000 });
      await expect(
        drawer.getByTestId("treso-pending-review-counter"),
      ).toContainText("1");
      await drawer.getByTestId("treso-drawer-close").click();

      expect(consoleErrors, "Zero console errors allowed").toEqual([]);
      expect(pageErrors, "Zero page errors allowed").toEqual([]);
    });
  });
