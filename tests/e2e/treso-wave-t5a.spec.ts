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

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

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

async function collectSmallTouchTargetsInDrawer(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    interface MeasureEl {
      tagName: string;
      textContent: string | null;
      getAttribute: (k: string) => string | null;
      getBoundingClientRect: () => { width: number; height: number };
    }
    const g = globalThis as unknown as {
      document: {
        querySelector: (sel: string) => {
          querySelectorAll: (s: string) => Iterable<MeasureEl>;
        } | null;
      };
      getComputedStyle: (el: MeasureEl) => {
        display: string;
        visibility: string;
        opacity: string;
      };
    };
    const d = g.document.querySelector('[data-testid="treso-drawer"]');
    if (!d) return ["missing-drawer"];
    const issues: string[] = [];
    const controls = d.querySelectorAll("button, a[href], input, summary");
    for (const el of controls) {
      const cls = el.getAttribute("class") ?? "";
      if (/\bsr-only\b/.test(cls)) continue;
      const style = g.getComputedStyle(el);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.opacity === "0"
      ) {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.height < 43.5 || rect.width < 43.5) {
        issues.push(
          `${el.tagName}:${el.getAttribute("data-testid") ?? el.textContent?.trim().slice(0, 24)}=${Math.round(rect.width)}x${Math.round(rect.height)}`,
        );
      }
    }
    return issues;
  });
}

test.describe
  .serial("Wave T5a E2E: Mobile UX (>=44px zero-exception tap targets, header collision-free, auto-collapse/scroll), /assistant Pending vs History Queue, /suggestions Unmasked Privacy Regression & DE Neutral /retirement", () => {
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
    let seededCategoryId = "";
    let mockAiStep = 0;

    const ownerEmail = `treso-w5a-${crypto.randomBytes(4).toString("hex")}@example.test`;
    const ownerPassword = "StrongTresoWave5aPassword!2026";

    test.beforeAll(async () => {
      test.setTimeout(90_000);
      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "tresorium-treso-w5a-e2e-"),
      );

      // Local mock OpenAI Responses server that invokes a read tool + propose_rule
      mockAiServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            input?: Array<{ type?: string }>;
          };
          const hasToolOut = Array.isArray(parsed.input)
            ? parsed.input.some((i) => i.type === "function_call_output")
            : false;

          mockAiStep += 1;
          let output: unknown[];
          if (!hasToolOut && seededCategoryId) {
            output = [
              {
                id: `fc_read_${mockAiStep}`,
                type: "function_call",
                status: "completed",
                call_id: `call_read_${mockAiStep}`,
                name: "list_accounts",
                arguments: JSON.stringify({}),
              },
              {
                id: `fc_prop_${mockAiStep}`,
                type: "function_call",
                status: "completed",
                call_id: `call_prop_${mockAiStep}`,
                name: "propose_rule",
                arguments: JSON.stringify({
                  title: "Reguła T5a: Lidl",
                  rationale: "Kategoryzacja zakupów z Lidla.",
                  pattern: "Lidl",
                  matchField: "payee",
                  categoryId: seededCategoryId,
                  priority: 100,
                  scopeVisibility: "private",
                }),
              },
            ];
          } else {
            output = [
              {
                id: `msg_${mockAiStep}`,
                type: "message",
                status: "completed",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: "Sprawdziłem konta i przygotowałem propozycję reguły dla Lidla.",
                    annotations: [],
                  },
                ],
              },
            ];
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `resp_${mockAiStep}`,
              object: "response",
              created_at: Math.floor(Date.now() / 1000),
              status: "completed",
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

      const freePort = await findFreePort();
      baseUrl = `http://localhost:${freePort}`;

      app = await buildServer({
        logger: false,
        staticDir: path.join(REPO_ROOT, "apps/web/dist"),
        pool: appPool,
        workerPool,
        verifyMigrations: false,
        rateLimit: false,
        keyring,
        documentStorage: createDiskStorageBackend(path.join(tmpDir, "docs")),
        documentBufferDir: path.join(tmpDir, "buf"),
        localAiOrigin: `http://127.0.0.1:${mockAiPort}`,
        localAiProfile: "openai_responses_strict",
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
      await new Promise<void>((r) =>
        mockAiServer ? mockAiServer.close(() => r()) : r(),
      );
      await mockAgent?.close().catch(() => {});
      await appPool?.end().catch(() => {});
      await workerPool?.end().catch(() => {});
      await authPool?.end().catch(() => {});
      await bootstrapPool?.end().catch(() => {});
      await auditPool?.end().catch(() => {});
      await db?.cleanup().catch(() => {});
      if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    test("verifies mobile >=44px tap targets (0 exceptions), collision-free header, Mode A/B auto-collapse & scroll, /assistant pending vs history, unmasked /suggestions, and neutral DE /retirement", async ({
      browser,
    }) => {
      test.setTimeout(120_000);
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        locale: "pl-PL",
      });
      const page = await context.newPage();

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));

      // 1. Sign up and complete PL onboarding
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Wave T5a Tester");
      await page.getByTestId("signup-email").fill(ownerEmail);
      await page.getByTestId("signup-password").fill(ownerPassword);
      await page.getByTestId("signup-submit").click();
      await expect(page.getByTestId("onboarding-form")).toBeVisible({
        timeout: 20_000,
      });
      await page.getByTestId("onboarding-lang-pl").click();
      await page.getByTestId("onboarding-next-step").click();
      await page.getByTestId("onboarding-next-step").click();
      await page.getByTestId("onboarding-next-step").click();
      await page.getByTestId("onboarding-submit").click();
      await expect(page.getByTestId("dashboard-day0-vault")).toBeVisible({
        timeout: 15_000,
      });

      // Start tracking console errors once authenticated (matches treso-wave-t4-matrix)
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      // Seed account + category + enable investments_net_worth + ai_assistant
      seededCategoryId = await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const hdrs = () => ({
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": `w5a-${crypto.randomUUID()}`,
        });
        await fetch("/api/v1/modules", {
          method: "PUT",
          credentials: "include",
          headers: hdrs(),
          body: JSON.stringify({
            enabledModules: [
              "budgets",
              "goals",
              "investments_net_worth",
              "receipts_invoices",
              "ai_assistant",
            ],
          }),
        });
        await fetch("/api/v1/accounts", {
          method: "POST",
          credentials: "include",
          headers: hdrs(),
          body: JSON.stringify({
            name: "Konto Bieżące",
            kind: "checking",
            currency: "PLN",
            visibility: "private",
            openingBalanceMinor: "500000",
            openingBalanceOn: "2026-12-01",
            openingState: "known",
          }),
        });
        const catRes = await fetch("/api/v1/categories", {
          method: "POST",
          credentials: "include",
          headers: hdrs(),
          body: JSON.stringify({
            name: "Zakupy T5a",
            kind: "expense",
            visibility: "private",
          }),
        });
        const catJson = (await catRes.json()) as { category: { id: string } };
        return catJson.category.id;
      });
      expect(seededCategoryId.length).toBeGreaterThan(10);

      // 2. Mobile 390x844 Mode A: check >=44px tap targets (including drag handle & upgrade CTA),
      //    quick action auto-collapse + scroll to amount input, and collision-free header with pending counter!
      await page.goto(`${baseUrl}/dashboard`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      await page.getByTestId("header-treso-trigger").click();
      const drawer = page.getByTestId("treso-drawer");
      await expect(drawer).toBeVisible({ timeout: 10_000 });
      await drawer.getByTestId("treso-tab-workbench").click();
      await expect(drawer.getByTestId("treso-local-workbench")).toBeVisible({
        timeout: 10_000,
      });
      await waitBoundedQuiet(page);

      const modeASmallTargets = await collectSmallTouchTargetsInDrawer(page);
      expect(
        modeASmallTargets,
        "Mobile Mode A drawer must have 0 tap targets < 44px (including drag handle & upgrade CTA)",
      ).toEqual([]);

      // Click quick action on mobile -> quick action catalog collapses & amount input is ready!
      await drawer.getByTestId("treso-quick-action-new_expense").click();
      await expect(
        drawer.getByTestId("treso-quick-actions-mobile-toggle"),
      ).toBeVisible({ timeout: 5_000 });
      const quickAmount = drawer.getByTestId("treso-quick-form-amount");
      await expect(quickAmount).toBeVisible({ timeout: 5_000 });
      await quickAmount.fill("88,50");
      await drawer.getByTestId("treso-quick-form-title").fill("Kawiarnia T5a");
      await drawer.getByTestId("treso-quick-form-submit").click();

      // Pending counter strip appears BELOW header with split "Operacje (1)" and ZERO clipping on Treso title/badge!
      const counter = drawer.getByTestId("treso-pending-review-counter");
      await expect(counter).toBeVisible({ timeout: 10_000 });
      await expect(counter).toContainText("Operacje (1)");

      const headerClipCheck = await page.evaluate(() => {
        interface TextMeasureEl {
          innerText: string;
          scrollWidth: number;
          clientWidth: number;
        }
        const doc = (
          globalThis as unknown as {
            document: { querySelector: (s: string) => TextMeasureEl | null };
          }
        ).document;
        const title = doc.querySelector('[data-testid="treso-drawer-title"]');
        const badge = doc.querySelector(
          '[data-testid="treso-drawer-mode-badge"]',
        );
        return {
          titleText: title?.innerText.trim() ?? "",
          titleClipped: title ? title.scrollWidth > title.clientWidth + 1 : true,
          badgeText: badge?.innerText.trim() ?? "",
          badgeClipped: badge ? badge.scrollWidth > badge.clientWidth + 1 : true,
        };
      });
      expect(headerClipCheck.titleText).toBe("Treso");
      expect(headerClipCheck.titleClipped).toBe(false);
      expect(headerClipCheck.badgeText.length).toBeGreaterThan(4);
      expect(headerClipCheck.badgeClipped).toBe(false);

      // 3. Enable Mode B (assistant=true, OCR/categories/PDF=false) and verify Mode B mobile tap targets
      //    (including treso-tool-citations <summary> & Privacy Shield <summary>) + topics auto-collapse on proposal!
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
            "idempotency-key": `w5a-ai-${crypto.randomUUID()}`,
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
        if (!res.ok) throw new Error(`PUT ai/settings failed: ${res.status}`);
      });

      await page.goto(`${baseUrl}/dashboard`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      await page.getByTestId("header-treso-trigger").click();
      await expect(drawer).toHaveAttribute("data-mode", "mode-b", {
        timeout: 10_000,
      });

      // Expand Privacy Shield and verify 0 small targets (including TechNote <summary>)
      await drawer.getByTestId("treso-privacy-shield-btn").click();
      const modeBShieldSmall = await collectSmallTouchTargetsInDrawer(page);
      expect(
        modeBShieldSmall,
        "Mobile Mode B Privacy Shield must have 0 tap targets < 44px",
      ).toEqual([]);
      await drawer.getByTestId("treso-privacy-shield-btn").click();

      // Send chat message -> triggers read tool citation + propose_rule
      await drawer
        .getByTestId("assistant-prompt-input")
        .fill("Utwórz regułę dla Lidla");
      await drawer.getByTestId("assistant-submit-btn").click();
      await expect(drawer.getByTestId("treso-tool-citations")).toBeVisible({
        timeout: 15_000,
      });
      await expect(drawer.getByTestId("treso-inline-proposals")).toBeVisible({
        timeout: 15_000,
      });

      // Verify treso-tool-citations <summary> AND all controls in open Mode B drawer are >= 44px!
      const modeBAfterProposalSmall =
        await collectSmallTouchTargetsInDrawer(page);
      expect(
        modeBAfterProposalSmall,
        "Mobile Mode B drawer with tool citations & proposals must have 0 tap targets < 44px",
      ).toEqual([]);

      // Close drawer
      await drawer.getByTestId("treso-drawer-close").click();

      // 4. Navigate to /assistant -> reject 1 proposal -> verify rejected proposal disappears from pending section
      //    and appears ONLY inside collapsible assistant-proposals-history!
      await page.goto(`${baseUrl}/assistant`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      const pendingSection = page.getByTestId("assistant-proposals-card");
      await expect(pendingSection).toBeVisible({ timeout: 15_000 });
      const initialPendingCards = pendingSection.locator(
        '[data-testid^="ai-proposal-"]',
      );
      await expect(initialPendingCards).toHaveCount(2, { timeout: 10_000 });

      // Reject the first pending proposal
      await pendingSection.getByTestId("proposal-reject-btn").first().click();
      await expect(initialPendingCards).toHaveCount(1, { timeout: 10_000 });

      // History section exists, is collapsed by default, and reveals the rejected proposal when opened
      const historySection = page.getByTestId("assistant-proposals-history");
      await expect(historySection).toBeVisible({ timeout: 10_000 });
      await expect(
        historySection.locator('[data-testid^="ai-proposal-"]'),
      ).toHaveCount(0);
      await page.getByTestId("assistant-proposals-history-toggle").click();
      await expect(
        historySection.locator('[data-testid^="ai-proposal-"]'),
      ).toHaveCount(1);

      // 5. Navigate to /suggestions with Privacy Mode OFF -> accurate banner (not "w 100% bez AI" while Chat AI is active)
      //    and zero privacy masking active!
      await page.goto(`${baseUrl}/suggestions`, {
        waitUntil: "domcontentloaded",
      });
      await waitBoundedQuiet(page);
      const suggestionsScreen = page.getByTestId("suggestions-screen");
      await expect(suggestionsScreen).toBeVisible({ timeout: 15_000 });
      const suggestionsText = await suggestionsScreen.innerText();
      expect(suggestionsText).not.toContain("w 100% bez AI");
      expect(suggestionsText).toContain("Czat AI pozostaje aktywny");
      await expect(
        page.locator("html[data-privacy-mode='true']"),
      ).toHaveCount(0);

      // 6. Switch country to "DE" (keeping UI locale "pl") -> /retirement shows neutral view (ZERO IKE/IKZE/PPE/PPK)
      //    and Poradnik search placeholder does NOT suggest "PPK"!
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
            "idempotency-key": `w5a-de-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({ country: "DE", locale: "pl" }),
        });
        if (!res.ok) throw new Error(`PUT preferences failed: ${res.status}`);
      });

      await page.goto(`${baseUrl}/retirement`, {
        waitUntil: "domcontentloaded",
      });
      await waitBoundedQuiet(page);
      const neutralRet = page.getByTestId("retirement-non-pl-view");
      await expect(neutralRet).toBeVisible({ timeout: 15_000 });
      const retText = await neutralRet.innerText();
      expect(retText).not.toMatch(/\b(IKE|IKZE|PPE|PPK|OIPE)\b/);

      await page.getByTestId("header-treso-trigger").click();
      await expect(drawer).toBeVisible({ timeout: 10_000 });
      await drawer.getByTestId("treso-tab-guide").click();
      const searchPlaceholder = await drawer
        .getByTestId("treso-search-input")
        .getAttribute("placeholder");
      expect(searchPlaceholder ?? "").not.toMatch(/\bPPK\b/i);

      expect(consoleErrors, "Zero console errors in Wave T5a E2E").toEqual([]);
      expect(pageErrors, "Zero page errors in Wave T5a E2E").toEqual([]);
      await context.close();
    });
  });
