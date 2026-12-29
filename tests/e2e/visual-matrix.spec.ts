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
import { createTestDatabase, type TestDatabase } from "../pg.js";

const THEMES = [
  "emerald",
  "cobalt",
  "swiss",
  "nordic",
  "terminal",
  "organic",
] as const;

const MODES = ["light", "dark"] as const;

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
] as const;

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

function attachStrictCollectors(page: Page): {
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

async function assertCleanLayout(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate<number>(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  );
  expect(
    overflow,
    `Horizontal overflow in ${label} (${overflow}px)`,
  ).toBeLessThanOrEqual(1);

  const bodyText = await page.locator("body").innerText();
  expect(bodyText, `Raw translation key leaked in ${label}`).not.toMatch(
    /\b(dashboard|retirement|onboarding|wealthHub|treso|tresoChat|tresoProposal|cmdk|mobileDock|appearance|nav|aiSettings)\.[a-zA-Z0-9_.-]+\b/,
  );
}

async function installClsObserver(page: Page): Promise<void> {
  await page.addInitScript(`(() => {
    window.__trCls = 0;
    window.__trClsLog = [];
    if (typeof PerformanceObserver !== "undefined") {
      try {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (!entry.hadRecentInput && typeof entry.value === "number") {
              window.__trCls += entry.value;
              const nodes = (entry.sources || []).map((s) => {
                const el = s.node;
                if (!el || !el.tagName) return "text";
                const tid = el.getAttribute && el.getAttribute("data-testid");
                return tid
                  ? el.tagName.toLowerCase() + "[data-testid=" + tid + "]"
                  : el.tagName.toLowerCase() + "." + String(el.className || "").slice(0, 32);
              });
              window.__trClsLog.push({ value: entry.value, nodes });
            }
          }
        });
        obs.observe({ type: "layout-shift", buffered: true });
      } catch {
        // Ignore if layout-shift entryType is unsupported
      }
    }
  })()`);
}

async function setThemeAndMode(
  page: Page,
  theme: (typeof THEMES)[number],
  colorMode: (typeof MODES)[number],
): Promise<void> {
  await page.emulateMedia({ colorScheme: colorMode });
  await page.evaluate(
    async ({ t, m }) => {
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
          "idempotency-key": `vm-${t}-${m}-${crypto.randomUUID()}`,
        },
        body: JSON.stringify({ theme: t, colorMode: m }),
      });
      if (!res.ok) throw new Error(`Set theme failed: ${res.status}`);
      const doc = (
        globalThis as unknown as {
          document: { documentElement: { dataset: Record<string, string> } };
        }
      ).document;
      doc.documentElement.dataset.theme = t;
      doc.documentElement.dataset.colorMode = m;
      doc.documentElement.dataset.resolvedColorMode = m;
    },
    { t: theme, m: colorMode },
  );
  await page.waitForTimeout(120);
}

test.describe.serial(
  "Tresorium Studio v0.1 Visual Matrix · 6 Themes × Light/Dark × 1440×900 & 390×844 across Flagship Screens, AI Settings, Treso Mode A & Mode B Chat, Inline ProposalCard, Privacy Mode (in-shell) & Cmd+K",
  () => {
    let db: TestDatabase;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let baseUrl: string;
    let tmpDir: string;
    let mockAiServer: http.Server;
    let mockAiCategoryId = "";
    let mockAiCallCount = 0;
    let mockAiSawHistory = false;

    test.beforeAll(async () => {
      test.setTimeout(90_000);
      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "tresorium-visual-matrix-"),
      );

      // In-process zero-network local OpenAI Responses mock server for Treso Mode B visual QA
      mockAiServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          mockAiCallCount += 1;
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed: { input?: unknown[] } = {};
          try {
            parsed = JSON.parse(raw) as { input?: unknown[] };
          } catch {
            parsed = {};
          }
          if (raw.includes("BEGIN_UNTRUSTED_CONVERSATION_HISTORY")) {
            mockAiSawHistory = true;
          }
          const alreadyHasToolOutput = Array.isArray(parsed.input)
            ? parsed.input.some(
                (item) =>
                  item &&
                  typeof item === "object" &&
                  (item as { type?: string }).type === "function_call_output",
              )
            : false;

          let output: unknown[];
          if (
            mockAiCallCount === 1 &&
            !alreadyHasToolOutput &&
            mockAiCategoryId.length > 0
          ) {
            output = [
              {
                id: `fc_${crypto.randomBytes(4).toString("hex")}`,
                type: "function_call",
                status: "completed",
                call_id: "call_rule_vm_1",
                name: "propose_rule",
                arguments: JSON.stringify({
                  title: "Reguła: Biedronka -> Zakupy spożywcze",
                  rationale:
                    "Wykryłem powtarzające się płatności w sklepach Biedronka bez przypisanej kategorii.",
                  pattern: "Biedronka",
                  matchField: "payee",
                  categoryId: mockAiCategoryId,
                  priority: 100,
                  scopeVisibility: "shared",
                }),
              },
              {
                id: `fc_${crypto.randomBytes(4).toString("hex")}`,
                type: "function_call",
                status: "completed",
                call_id: "call_budget_vm_1",
                name: "propose_budget",
                arguments: JSON.stringify({
                  title: "Budżet miesięczny: Zakupy spożywcze",
                  rationale:
                    "Na podstawie bieżących wydatków proponuję bezpieczny limit 2 000 zł miesięcznie.",
                  categoryId: mockAiCategoryId,
                  limitMinor: "200000",
                  currency: "PLN",
                  month: new Date().toISOString().slice(0, 7),
                  scopeVisibility: "shared",
                }),
              },
            ];
          } else if (alreadyHasToolOutput) {
            output = [
              {
                id: `msg_${crypto.randomBytes(4).toString("hex")}`,
                type: "message",
                status: "completed",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: "Sprawdziłem Twoje transakcje w tym miesiącu. Przygotowałem dwie propozycje do akceptacji jednym kliknięciem: automatyczną regułę dla Biedronki oraz miesięczny budżet na zakupy spożywcze.",
                    annotations: [],
                  },
                ],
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
                    text: "Kontynuuję analizę na podstawie naszej rozmowy: przy obecnym tempie wydatków zostaje Ci ponad 12 600 zł nadwyżki w tym miesiącu.",
                    annotations: [],
                  },
                ],
              },
            ];
          }

          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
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
            reject(new Error("Expected numeric port for mock AI server"));
            return;
          }
          resolve(addr.port);
        });
      });
      const localAiOrigin = `http://127.0.0.1:${mockAiPort}`;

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
        documentStorage: createDiskStorageBackend(path.join(tmpDir, "docs")),
        documentBufferDir: path.join(tmpDir, "buf"),
        localAiOrigin,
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
      await new Promise<void>((resolve) => {
        if (!mockAiServer) return resolve();
        mockAiServer.close(() => resolve());
      });
      await db?.cleanup();
      if (tmpDir) {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });

    test("captures full 6-theme × Light/Dark × Desktop/Mobile matrix with zero overflow, zero CSP/console errors, CLS < 0.02, Treso Mode A, Privacy Mode in-shell, and reduced-motion/transparency checks", async ({
      browser,
    }, testInfo) => {
      test.setTimeout(240_000);
      const outDir =
        process.env.TRESORIUM_VISUAL_MATRIX_DIR?.trim() || testInfo.outputDir;
      await fs.mkdir(outDir, { recursive: true });

      const shot = async (page: Page, name: string, fullPage = false) => {
        await page.screenshot({
          path: path.join(outDir, `${name}.png`),
          fullPage,
          animations: "disabled",
        });
      };

      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        locale: "pl-PL",
      });
      const page = await context.newPage();
      await installClsObserver(page);
      const { cspViolations, consoleErrors, pageErrors, markAuthenticated } =
        attachStrictCollectors(page);

      try {
        const email = `visual-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
        const password = "VisualMatrix!2026";

        // 1. Sign up & walk 4-step Onboarding in Polish
        await page.goto(baseUrl);
        await page.getByTestId("tab-signup").click();
        await page.getByTestId("signup-name").fill("Mariusz Żurek");
        await page.getByTestId("signup-email").fill(email);
        await page.getByTestId("signup-password").fill(password);
        await page.getByTestId("signup-submit").click();
        await expect(page.getByTestId("onboarding-form")).toBeVisible({
          timeout: 20_000,
        });
        markAuthenticated();

        // Step 1: pick Polish
        await page.getByTestId("onboarding-lang-pl").click();
        await expect(page.locator("html")).toHaveAttribute("lang", "pl");
        await assertCleanLayout(page, "Onboarding Step 1 (1440px)");
        await shot(page, "onboarding-step1-desktop");

        // Step 2: Country & Currency (timezone tucked behind disclosure)
        await page.getByTestId("onboarding-next-step").click();
        await expect(page.getByTestId("onboarding-step-2")).toBeVisible();
        await assertCleanLayout(page, "Onboarding Step 2 (1440px)");
        await shot(page, "onboarding-step2-desktop");

        // Step 3: 6 plain life-goal tiles
        await page.getByTestId("onboarding-next-step").click();
        await expect(page.getByTestId("onboarding-step-3")).toBeVisible();
        await page.getByTestId("onboarding-goal-wealth").click();
        await page.getByTestId("onboarding-goal-savings").click();
        await assertCleanLayout(page, "Onboarding Step 3 (1440px)");
        await shot(page, "onboarding-step3-desktop");

        // Step 4: Live Appearance Studio Preview
        await page.getByTestId("onboarding-next-step").click();
        await expect(page.getByTestId("onboarding-step-4")).toBeVisible();
        await assertCleanLayout(page, "Onboarding Step 4 (1440px)");
        await shot(page, "onboarding-step4-desktop");

        // Finish onboarding -> lands on Day-0 Dashboard Startowy Sejf
        await page.getByTestId("onboarding-submit").click();
        await expect(page.getByTestId("dashboard-day0-vault")).toBeVisible({
          timeout: 15_000,
        });
        await assertCleanLayout(page, "Dashboard Day-0 (1440px)");
        await shot(page, "dashboard-day0-desktop");

        await page.setViewportSize({ width: 390, height: 844 });
        await assertCleanLayout(page, "Dashboard Day-0 (390px)");
        await shot(page, "dashboard-day0-mobile");

        // 2. Seed realistic active Polish workspace data via authenticated API
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.evaluate(async () => {
          const csrfRes = await fetch("/api/security/csrf", {
            credentials: "include",
          });
          const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
          const headers = {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          };

          const modRes = await fetch("/api/v1/modules", {
            method: "PUT",
            credentials: "include",
            headers: {
              ...headers,
              "idempotency-key": `vm-mods-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              enabledModules: [
                "budgets",
                "goals",
                "subscriptions_cards",
                "receipts_invoices",
                "investments_net_worth",
                "country_packs",
                "ai_assistant",
              ],
            }),
          });
          if (!modRes.ok) throw new Error(`Modules failed: ${modRes.status}`);

          const catRes = await fetch("/api/v1/categories", {
            method: "POST",
            credentials: "include",
            headers: {
              ...headers,
              "idempotency-key": `vm-cat1-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              name: "Zakupy spożywcze",
              kind: "expense",
              visibility: "shared",
            }),
          });
          if (!catRes.ok) throw new Error(`cat failed: ${catRes.status}`);
          const catJson = (await catRes.json()) as { category: { id: string } };
          (
            globalThis as unknown as { __vmCategoryId?: string }
          ).__vmCategoryId = catJson.category.id;

          const acc1Res = await fetch("/api/v1/accounts", {
            method: "POST",
            credentials: "include",
            headers: {
              ...headers,
              "idempotency-key": `vm-acc1-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              name: "mBank eKonto",
              kind: "checking",
              currency: "PLN",
              visibility: "shared",
              openingBalanceMinor: "1845000",
              openingBalanceOn: "2026-01-01",
              openingState: "known",
            }),
          });
          const acc1Json = (await acc1Res.json()) as { account: { id: string } };
          const acc1 = acc1Json.account;

          await fetch("/api/v1/accounts", {
            method: "POST",
            credentials: "include",
            headers: {
              ...headers,
              "idempotency-key": `vm-acc2-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              name: "Poduszka oszczędnościowa",
              kind: "savings",
              currency: "PLN",
              visibility: "shared",
              openingBalanceMinor: "6400000",
              openingBalanceOn: "2026-01-01",
              openingState: "known",
            }),
          });

          const today = new Date().toISOString().slice(0, 10);
          const tx1Res = await fetch("/api/v1/transactions", {
            method: "POST",
            credentials: "include",
            headers: {
              ...headers,
              "idempotency-key": `vm-tx1-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              accountId: acc1.id,
              bookedOn: today,
              amountMinor: "1450000",
              payee: "Wynagrodzenie",
              title: "Przelew miesięczny",
            }),
          });
          if (!tx1Res.ok) throw new Error(`tx1 failed: ${tx1Res.status}`);

          const tx2Res = await fetch("/api/v1/transactions", {
            method: "POST",
            credentials: "include",
            headers: {
              ...headers,
              "idempotency-key": `vm-tx2-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              accountId: acc1.id,
              bookedOn: today,
              amountMinor: "-184500",
              payee: "Biedronka 102 Warszawa",
              title: "Miesięczne zakupy",
            }),
          });
          if (!tx2Res.ok) throw new Error(`tx2 failed: ${tx2Res.status}`);

          const tx3Res = await fetch("/api/v1/transactions", {
            method: "POST",
            credentials: "include",
            headers: {
              ...headers,
              "idempotency-key": `vm-tx3-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              accountId: acc1.id,
              bookedOn: today,
              amountMinor: "-14200",
              payee: "Biedronka Sklep 44",
              title: "Zakupy codzienne",
            }),
          });
          if (!tx3Res.ok) throw new Error(`tx3 failed: ${tx3Res.status}`);

          const goalRes = await fetch("/api/v1/goals", {
            method: "POST",
            credentials: "include",
            headers: {
              ...headers,
              "idempotency-key": `vm-goal1-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              name: "Poduszka 6 miesięcy",
              targetMinor: "7500000",
              currency: "PLN",
              visibility: "shared",
              fundingMode: "dedicated_account",
              dedicatedAccountId: acc1.id,
            }),
          });
          if (!goalRes.ok) throw new Error(`goal failed: ${goalRes.status}`);
        });

        mockAiCategoryId = await page.evaluate<string>(
          "String(window.__vmCategoryId || '')",
        );

        await page.goto(`${baseUrl}/dashboard`);
        await expect(page.getByTestId("dashboard-vault-hero")).toBeVisible({
          timeout: 15_000,
        });
        await expect(page.getByTestId("dashboard-account-balances")).toBeVisible();

        // Check CLS on active Dashboard load
        const clsDiag = await page.evaluate<{
          score: number;
          log: Array<{ value: number; nodes: string[] }>;
        }>(
          "({ score: Number(window.__trCls || 0), log: window.__trClsLog || [] })",
        );
        expect(
          clsDiag.score,
          `CLS must stay < 0.02 (got ${clsDiag.score}, shifts=${JSON.stringify(clsDiag.log)})`,
        ).toBeLessThan(0.02);

        // 3. Full 6 themes × Light/Dark × Desktop(1440×900) & Mobile(390×844) Matrix
        for (const theme of THEMES) {
          for (const mode of MODES) {
            await setThemeAndMode(page, theme, mode);
            for (const vp of VIEWPORTS) {
              await page.setViewportSize({
                width: vp.width,
                height: vp.height,
              });
              await page.waitForTimeout(80);
              await assertCleanLayout(
                page,
                `Dashboard ${theme}/${mode} (${vp.name})`,
              );
              await shot(page, `dashboard-${theme}-${mode}-${vp.name}`);
            }
          }
        }

        // Reset to Emerald Light for feature & overlay captures
        await setThemeAndMode(page, "emerald", "light");
        await page.setViewportSize({ width: 1440, height: 900 });

        // 4. Majątek Hub (/wealth) — Desktop & Mobile
        await page.goto(`${baseUrl}/wealth`);
        await expect(page.getByTestId("wealth-hub-page")).toBeVisible({
          timeout: 15_000,
        });
        await assertCleanLayout(page, "WealthHub (1440px)");
        await shot(page, "wealth-emerald-light-desktop");

        await page.setViewportSize({ width: 390, height: 844 });
        await assertCleanLayout(page, "WealthHub (390px)");
        await shot(page, "wealth-emerald-light-mobile");

        // 5. Retirement / PPK (/retirement) — Desktop & Mobile (verify calm optional PPK)
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(`${baseUrl}/retirement`);
        await expect(page.getByTestId("retirement-view")).toBeVisible({
          timeout: 15_000,
        });
        await expect(page.getByTestId("retirement-hero")).toBeVisible();
        await expect(page.getByTestId("retirement-wrapper-picker")).toBeVisible();
        await assertCleanLayout(page, "Retirement (1440px)");
        await shot(page, "retirement-emerald-light-desktop");

        await page.setViewportSize({ width: 390, height: 844 });
        await assertCleanLayout(page, "Retirement (390px)");
        await shot(page, "retirement-emerald-light-mobile");

        // 6. Treso Mode A Drawer & Privacy Mode (in-shell) + zero browser storage
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(`${baseUrl}/dashboard`);
        await expect(page.getByTestId("dashboard-vault-hero")).toBeVisible();

        // Anti-Clippy: Treso drawer must NOT auto-open
        await expect(page.getByTestId("treso-drawer")).toHaveCount(0);

        // Open Treso via sidebar pill
        await page.getByTestId("sidebar-treso-pill").click();
        await expect(page.getByTestId("treso-drawer")).toBeVisible();
        await expect(page.getByTestId("treso-upgrade-card")).toBeVisible();
        await assertCleanLayout(page, "Treso Mode A Drawer (1440px)");
        await shot(page, "treso-mode-a-desktop");

        // Toggle Privacy Mode -> amounts blur, Treso switches to in-shell, ZERO storage!
        await page.getByTestId("privacy-mode-toggle").click();
        await expect(page.locator("html")).toHaveAttribute(
          "data-privacy-mode",
          "true",
        );
        await expect(page.getByTestId("treso-drawer-avatar")).toHaveAttribute(
          "data-pose",
          "in-shell",
        );
        const storageCounts = await page.evaluate<{ ls: number; ss: number }>(
          "({ ls: window.localStorage.length, ss: window.sessionStorage.length })",
        );
        expect(storageCounts).toEqual({ ls: 0, ss: 0 });
        await shot(page, "treso-privacy-inshell-desktop");

        // Close Treso with Escape & restore amounts
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("treso-drawer")).toHaveCount(0);
        await page.getByTestId("privacy-mode-toggle").click();

        // 7. Cmd+K Command Palette
        await page.keyboard.press("Control+k");
        await expect(page.getByTestId("command-palette-dialog")).toBeVisible();
        await assertCleanLayout(page, "Command Palette (1440px)");
        await shot(page, "cmdk-emerald-light-desktop");
        await page.keyboard.press("Escape");

        // 8. Reduced Motion & Reduced Transparency checks (Cobalt Glass dark fallback)
        await setThemeAndMode(page, "cobalt", "dark");
        await page.emulateMedia({
          colorScheme: "dark",
          reducedMotion: "reduce",
        });
        await assertCleanLayout(page, "Cobalt Dark reduced-motion (1440px)");
        await shot(page, "cobalt-dark-reduced-motion-desktop");

        // 9. Wave 3 · 3-Step Multi-Provider AI Settings (/settings/ai) — Desktop & Mobile, Light & Dark
        await page.emulateMedia({
          colorScheme: "light",
          reducedMotion: "no-preference",
        });
        await setThemeAndMode(page, "emerald", "light");
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(`${baseUrl}/settings/ai`);
        await expect(page.getByTestId("ai-settings-page")).toBeVisible({
          timeout: 15_000,
        });
        await expect(page.getByTestId("ai-settings-step-1")).toBeVisible();
        await expect(page.getByTestId("ai-settings-step-2")).toBeVisible();
        await expect(page.getByTestId("ai-settings-step-3")).toBeVisible();
        await expect(page.getByTestId("ai-settings-tech-note")).toBeVisible();

        // Select Anthropic Claude card -> pinned api.anthropic.com, PDF supported
        await page.getByTestId("ai-provider-card-anthropic").click();
        await expect(page.getByTestId("ai-settings-recipient-host")).toContainText(
          "api.anthropic.com",
        );
        await expect(page.getByTestId("ai-consent-bank-pdf-preview")).toBeEnabled();
        await assertCleanLayout(page, "AI Settings Anthropic Light (1440px)");
        await page.evaluate("window.scrollTo(0, 0)");
        await shot(page, "ai-settings-emerald-light-desktop", true);

        // Select OpenRouter / custom server -> defaults to Chat Completions -> Bank PDF preview disabled with plain note
        await page.getByTestId("ai-provider-card-openai_compatible").click();
        await expect(
          page.getByTestId("ai-bank-pdf-unsupported-note"),
        ).toBeVisible();
        await expect(
          page.getByTestId("ai-consent-bank-pdf-preview"),
        ).toBeDisabled();
        await assertCleanLayout(page, "AI Settings OpenRouter Light (1440px)");
        await page.evaluate("window.scrollTo(0, 0)");
        await shot(page, "ai-settings-openrouter-pdf-disabled-desktop", true);

        // Save Anthropic with a test key, then switch to Gemini -> verify atomic recipient-change confirmation box in Cobalt Dark
        await page.getByTestId("ai-provider-card-anthropic").click();
        await page
          .getByTestId("ai-byok-key-input")
          .fill("sk-ant-visual-qa-key-1234567890");
        await page.getByTestId("ai-settings-save-btn").click();
        await expect(page.getByTestId("ai-key-hint-badge")).toBeVisible({
          timeout: 10_000,
        });
        await setThemeAndMode(page, "cobalt", "dark");
        await page.getByTestId("ai-provider-card-gemini").click();
        await expect(page.getByTestId("ai-recipient-change-box")).toBeVisible();
        await expect(page.getByTestId("ai-settings-recipient-host")).toContainText(
          "generativelanguage.googleapis.com",
        );
        await assertCleanLayout(page, "AI Settings Recipient Swap Dark (1440px)");
        await page.evaluate("window.scrollTo(0, 0)");
        await shot(page, "ai-settings-cobalt-dark-desktop", true);

        // Mobile 390px visual check (Emerald Light)
        await setThemeAndMode(page, "emerald", "light");
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate("window.scrollTo(0, 0)");
        await assertCleanLayout(page, "AI Settings Mobile (390px)");
        await shot(page, "ai-settings-emerald-light-mobile", false);

        // 10. Wave 4 · Conversational Treso Mode B Chat, Privacy Shield, Inline ProposalCard & [Edytuj] Handoff
        await page.setViewportSize({ width: 1440, height: 900 });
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
              "idempotency-key": `vm-modeb-ai-${crypto.randomUUID()}`,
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
          if (!res.ok) throw new Error(`Enable local AI failed: ${res.status}`);
        });

        await page.goto(`${baseUrl}/dashboard`);
        await expect(page.getByTestId("dashboard-vault-hero")).toBeVisible({
          timeout: 15_000,
        });

        // Open Treso Drawer -> automatically upgrades to Mode B Chat!
        await page.getByTestId("sidebar-treso-pill").click();
        await expect(page.getByTestId("treso-drawer")).toHaveAttribute(
          "data-mode",
          "mode-b",
          { timeout: 10_000 },
        );
        await expect(page.getByTestId("treso-provider-pill")).toBeVisible();
        await expect(page.getByTestId("treso-context-chip")).toBeVisible();

        // Inspect Privacy Shield ("Co wysyłam?") with 1-click [Wyłącz AI] + TechNote
        await page.getByTestId("treso-privacy-shield-btn").click();
        await expect(
          page.getByTestId("treso-privacy-shield-sheet"),
        ).toBeVisible();
        await expect(page.getByTestId("treso-disable-ai-btn")).toBeVisible();
        await assertCleanLayout(page, "Treso Mode B Privacy Shield (1440px)");
        await shot(page, "treso-mode-b-privacy-shield-desktop");
        await page.getByTestId("treso-privacy-shield-btn").click();

        // Turn 1: send message producing inline rule ProposalCard (affectedCount=2) + budget ProposalCard (affectedCount=null)
        await page
          .getByTestId("assistant-prompt-input")
          .fill("Zaproponuj regułę dla Biedronki i budżet na zakupy");
        await page.getByTestId("assistant-submit-btn").click();
        await expect(page.getByTestId("treso-inline-proposals")).toBeVisible({
          timeout: 15_000,
        });
        // Exactly 1 affected-count badge rendered (rule has 2; budget has null -> omitted!)
        await expect(page.getByTestId("proposal-affected-count")).toHaveCount(1);
        await expect(page.getByTestId("proposal-affected-count")).toContainText(
          "2",
        );
        await assertCleanLayout(
          page,
          "Treso Mode B Chat + Inline ProposalCard Light (1440px)",
        );
        await shot(page, "treso-mode-b-chat-emerald-light-desktop");

        // Cobalt Dark Mode B drawer screenshot
        await setThemeAndMode(page, "cobalt", "dark");
        await assertCleanLayout(
          page,
          "Treso Mode B Chat + Inline ProposalCard Cobalt Dark (1440px)",
        );
        await shot(page, "treso-mode-b-chat-cobalt-dark-desktop");

        // Mobile 390px Mode B drawer screenshot (Emerald Light)
        await setThemeAndMode(page, "emerald", "light");
        await page.setViewportSize({ width: 390, height: 844 });
        await assertCleanLayout(
          page,
          "Treso Mode B Chat + Inline ProposalCard Mobile (390px)",
        );
        await shot(page, "treso-mode-b-chat-emerald-light-mobile");

        // Turn 2 (multi-turn follow-up!) + inline Approve + [Edytuj] handoff
        await page.setViewportSize({ width: 1440, height: 900 });
        await page
          .getByTestId("assistant-prompt-input")
          .fill("A ile zostaje mi nadwyżki w tym miesiącu?");
        await page.getByTestId("assistant-submit-btn").click();
        await expect(page.getByTestId("treso-msg-assistant")).toHaveCount(2, {
          timeout: 15_000,
        });
        expect(mockAiSawHistory).toBe(true);

        // Approve the first inline ProposalCard (rule) -> morphs to approved success state!
        const firstApproveBtn = page
          .locator('[data-testid^="proposal-approve-"]')
          .first();
        await firstApproveBtn.click();
        await expect(
          page.locator('[data-testid^="proposal-approved-banner-"]').first(),
        ).toBeVisible({ timeout: 10_000 });
        await shot(page, "treso-mode-b-proposal-approved-desktop");

        // Click [Edytuj] on the second inline ProposalCard (budget) -> opens prefilled Budgets dialog!
        const editBtn = page
          .locator('[data-testid^="proposal-edit-"]')
          .first();
        await editBtn.click();
        await expect(page).toHaveURL(/\/budgets$/);
        await expect(page.getByRole("dialog")).toBeVisible({ timeout: 10_000 });
        await page.keyboard.press("Escape");

        // Expanded /assistant full-width host shares the same ephemeral in-memory thread via SPA navigation
        await page.getByTestId("sidebar-treso-pill").click();
        await expect(page.getByTestId("treso-expand-assistant")).toBeVisible({
          timeout: 10_000,
        });
        await page.getByTestId("treso-expand-assistant").click();
        await expect(page.getByTestId("assistant-page")).toBeVisible({
          timeout: 15_000,
        });
        await expect(page.getByTestId("treso-msg-assistant")).toHaveCount(2);
        await page.evaluate("window.scrollTo(0, 0)");
        await assertCleanLayout(page, "Expanded /assistant Mode B Light (1440px)");
        await shot(page, "assistant-mode-b-emerald-light-desktop", true);

        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate("window.scrollTo(0, 0)");
        await assertCleanLayout(page, "Expanded /assistant Mode B Mobile (390px)");
        await shot(page, "assistant-mode-b-emerald-light-mobile");

        // Verify ZERO web storage persisted across entire Mode B session
        const modeBStorage = await page.evaluate<{ ls: number; ss: number }>(
          "({ ls: window.localStorage.length, ss: window.sessionStorage.length })",
        );
        expect(modeBStorage).toEqual({ ls: 0, ss: 0 });

        expect(cspViolations, "Zero CSP violations allowed").toEqual([]);
        expect(consoleErrors, "Zero console errors allowed").toEqual([]);
        expect(pageErrors, "Zero uncaught page errors allowed").toEqual([]);
      } finally {
        await context.close();
      }
    });
  },
);
