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
import { MODULE_CATALOG, MODULE_KEYS } from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import { createOfflineMockAgent } from "../../packages/providers/src/fx.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const MANIFEST_OUTPUT_PATH = path.join(
  REPO_ROOT,
  "test-results/treso-wave-t4-matrix/manifest.json",
);

const RAW_I18N_KEY_RE =
  /\b(tresoWorkbench|tresoAction|tresoProposal|tresoChat|tresoGuide|treso|connections\.guide|assistant|suggestions)\.[a-zA-Z0-9_.-]+\b/;

const ALL_44_ROUTE_DEFS: ReadonlyArray<{
  readonly screenId: string;
  readonly path: string;
}> = [
  { screenId: "dashboard", path: "/dashboard" },
  { screenId: "wealth", path: "/wealth" },
  { screenId: "valuations", path: "/valuations" },
  { screenId: "cashflow", path: "/cashflow" },
  { screenId: "budgets", path: "/budgets" },
  { screenId: "goals", path: "/goals" },
  { screenId: "investments", path: "/investments" },
  { screenId: "net_worth", path: "/net-worth" },
  { screenId: "crypto", path: "/crypto" },
  { screenId: "metals", path: "/metals" },
  { screenId: "property", path: "/property" },
  { screenId: "retirement", path: "/retirement" },
  { screenId: "bonds", path: "/bonds" },
  { screenId: "tax_report", path: "/tax" },
  { screenId: "capture", path: "/capture" },
  { screenId: "archive", path: "/archive" },
  { screenId: "receipt", path: "/receipts/__RECEIPT_ID__" },
  { screenId: "subscriptions", path: "/subscriptions" },
  { screenId: "methods", path: "/methods" },
  { screenId: "forecast", path: "/forecast" },
  { screenId: "household", path: "/household" },
  { screenId: "settlements", path: "/settlements" },
  { screenId: "transactions", path: "/transactions" },
  { screenId: "import", path: "/import" },
  { screenId: "banks", path: "/banks" },
  { screenId: "connections", path: "/connections" },
  { screenId: "accounts", path: "/accounts" },
  { screenId: "rules", path: "/rules" },
  { screenId: "export", path: "/export" },
  { screenId: "onboarding", path: "/onboarding" },
  { screenId: "assistant", path: "/assistant" },
  { screenId: "suggestions", path: "/suggestions" },
  { screenId: "ai_settings", path: "/settings/ai" },
  { screenId: "data_health", path: "/data-health" },
  { screenId: "inbox", path: "/inbox" },
  { screenId: "projects", path: "/projects" },
  { screenId: "personal_loans", path: "/personal-loans" },
  { screenId: "contracts", path: "/contracts" },
  { screenId: "personal_inflation", path: "/personal-inflation" },
  { screenId: "emergency_vault", path: "/emergency-vault" },
  { screenId: "family_allowances", path: "/allowances" },
  { screenId: "business", path: "/business" },
  { screenId: "accountant_pack", path: "/business/accountant" },
  { screenId: "security", path: "/security" },
];

interface MatrixStateRecord {
  readonly screenId: string;
  readonly route: string;
  readonly viewport: "desktop-1440x900" | "mobile-390x844";
  readonly theme: "light" | "dark";
  readonly guideVisible: boolean;
  readonly hasScreenSpecificTip: boolean;
  readonly topMatchKind: string;
  readonly interactiveGuideId: string | null;
  readonly contextFetchCount: number;
  readonly aiRequestCount: number;
  readonly horizontalOverflow: number;
  readonly consoleErrors: number;
  readonly pageErrors: number;
  readonly cspViolations: number;
  readonly rawI18nKeys: number;
}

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

async function waitBoundedQuiet(page: Page, timeoutMs = 2500): Promise<void> {
  await page
    .waitForLoadState("networkidle", { timeout: timeoutMs })
    .catch(() => {});
}

function createInFlightTracker(page: Page) {
  const active = new Set<unknown>();
  let lastActivityAt = Date.now();
  const isTracked = (url: string) => url.includes("/api/");
  page.on("request", (req) => {
    if (isTracked(req.url())) {
      active.add(req);
      lastActivityAt = Date.now();
    }
  });
  const onDone = (req: unknown) => {
    if (active.delete(req)) {
      lastActivityAt = Date.now();
    }
  };
  page.on("requestfinished", onDone);
  page.on("requestfailed", onDone);

  return {
    reset(): void {
      active.clear();
      lastActivityAt = Date.now();
    },
    async waitUntilQuiet(maxMs = 2500, quietWindowMs = 260): Promise<void> {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        if (active.size === 0 && Date.now() - lastActivityAt >= quietWindowMs) {
          return;
        }
        await page.waitForTimeout(30);
      }
    },
  };
}

async function navigateSpa(
  page: Page,
  targetPath: string,
  tracker?: ReturnType<typeof createInFlightTracker>,
): Promise<void> {
  await page.evaluate((nextPath) => {
    const g = globalThis as unknown as {
      history: { pushState: (d: unknown, t: string, u: string) => void };
      dispatchEvent: (ev: unknown) => void;
      PopStateEvent: new (type: string) => unknown;
    };
    g.history.pushState({}, "", nextPath);
    g.dispatchEvent(new g.PopStateEvent("popstate"));
  }, targetPath);
  await page.waitForTimeout(60);
  if (tracker) {
    await tracker.waitUntilQuiet(2500, 180);
  } else {
    await waitBoundedQuiet(page, 2500);
  }
}

async function putPreferences(
  page: Page,
  body: Record<string, unknown>,
): Promise<void> {
  await page.evaluate(async (payload) => {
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
        "idempotency-key": `w4-pref-${crypto.randomUUID()}`,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`PUT /api/v1/preferences failed: ${res.status}`);
    }
  }, body);
}

async function openDrawerTrigger(
  page: Page,
  isMobile: boolean,
): Promise<void> {
  const trigger = isMobile
    ? page.getByTestId("header-treso-trigger")
    : page.getByTestId("sidebar-treso-pill");
  await expect(trigger).toBeVisible({ timeout: 10_000 });
  await trigger.click();
  await expect(page.getByTestId("treso-drawer")).toBeVisible({
    timeout: 10_000,
  });
}

test.describe
  .serial("Wave T4 E2E: 176-State Matrix (44 Routes × 2 Viewports × 2 Themes), Zero-Cost Poradnik & Acceptance Scenarios", () => {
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
    let seededReceiptId = "";
    let personalWorkspaceId = "";

    const ownerEmail = `treso-w4-${crypto.randomBytes(4).toString("hex")}@example.test`;
    const ownerPassword = "StrongTresoWave4Password!2026";

    test.beforeAll(async () => {
      test.setTimeout(90_000);
      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "tresorium-treso-w4-e2e-"),
      );

      appPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_app"]),
        { max: 20, connectionTimeoutMillis: 15_000 },
      );
      workerPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_worker"]),
        { max: 10, connectionTimeoutMillis: 15_000 },
      );
      authPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_auth"]),
        { max: 20, connectionTimeoutMillis: 15_000 },
      );
      bootstrapPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
        { max: 10, connectionTimeoutMillis: 15_000 },
      );
      auditPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_audit"]),
        { max: 10, connectionTimeoutMillis: 15_000 },
      );
      mockAgent = createOfflineMockAgent();

      const keyring = createKeyring({
        activeVersion: 1,
        keys: { 1: crypto.randomBytes(32) },
        authKey: crypto.randomBytes(32),
      });

      const staticDir = path.join(REPO_ROOT, "apps/web/dist");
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
      await appPool?.end().catch(() => {});
      await workerPool?.end().catch(() => {});
      await authPool?.end().catch(() => {});
      await bootstrapPool?.end().catch(() => {});
      await auditPool?.end().catch(() => {});
      await db?.cleanup().catch(() => {});
      if (tmpDir) {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    });

    test("Part 1: Full 176-State Matrix (44 routes × Desktop/Mobile × Light/Dark) + zero-cost telemetry manifest + cold direct-open Poradnik check", async ({
      browser,
    }) => {
      test.setTimeout(300_000);
      expect(ALL_44_ROUTE_DEFS).toHaveLength(44);

      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        locale: "pl-PL",
      });
      const page = await context.newPage();

      // Track CSP violations inside the page DOM
      await page.addInitScript(() => {
        const g = globalThis as unknown as {
          __w4CspViolations: string[];
          document: {
            addEventListener: (
              t: string,
              fn: (ev: {
                violatedDirective?: string;
                blockedURI?: string;
              }) => void,
            ) => void;
          };
        };
        g.__w4CspViolations = [];
        g.document.addEventListener("securitypolicyviolation", (ev) => {
          const e = ev as {
            violatedDirective?: string;
            blockedURI?: string;
            sample?: string;
            sourceFile?: string;
            lineNumber?: number;
          };
          g.__w4CspViolations.push(
            `${e.violatedDirective ?? ""}|${e.blockedURI ?? ""}|${e.sourceFile ?? ""}:${e.lineNumber ?? 0}|${e.sample ?? ""}`,
          );
        });
      });

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      // Sign up, complete PL onboarding, enable all modules, and seed 1 account + 1 receipt
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);

      await page.getByTestId("tab-signup").click();
      await page.getByTestId("signup-name").fill("Wave T4 Matrix");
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

      // Start tracking console errors once authenticated
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      const seeded = await page.evaluate(
        async (allModules: readonly string[]) => {
          const csrfRes = await fetch("/api/security/csrf", {
            credentials: "include",
          });
          const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
          const jsonHeaders = () => ({
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `w4-seed-${crypto.randomUUID()}`,
          });

          const modRes = await fetch("/api/v1/modules", {
            method: "PUT",
            credentials: "include",
            headers: jsonHeaders(),
            body: JSON.stringify({ enabledModules: [...allModules] }),
          });
          if (!modRes.ok) {
            throw new Error(`PUT /api/v1/modules failed: ${modRes.status}`);
          }

          const prefsRes = await fetch("/api/v1/preferences", {
            credentials: "include",
          });
          const prefsJson = (await prefsRes.json()) as {
            workspaceId: string;
          };

          const accRes = await fetch("/api/v1/accounts", {
            method: "POST",
            credentials: "include",
            headers: jsonHeaders(),
            body: JSON.stringify({
              name: "Konto Główne",
              kind: "checking",
              currency: "PLN",
              visibility: "private",
              openingBalanceMinor: "250000",
              openingBalanceOn: "2026-12-01",
              openingState: "known",
            }),
          });
          if (!accRes.ok) {
            throw new Error(`POST /api/v1/accounts failed: ${accRes.status}`);
          }

          const form = new FormData();
          const pdfBytes = new Blob(
            [
              "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj\n%%EOF\n",
            ],
            { type: "application/pdf" },
          );
          form.append("file", pdfBytes, "w4-matrix-receipt.pdf");
          form.append("docType", "receipt");
          form.append("visibility", "private");
          form.append("capturedOn", "2026-12-15");
          form.append("currency", "PLN");
          form.append("totalMinor", "4250");
          form.append("vendorName", "Piekarnia Matrix");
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
          const docJson = (await docRes.json()) as {
            document: { id: string };
          };
          return {
            receiptId: docJson.document.id,
            workspaceId: prefsJson.workspaceId,
          };
        },
        MODULE_KEYS.filter(
          (k) => MODULE_CATALOG[k].requiredWorkspaceKind === null,
        ),
      );
      seededReceiptId = seeded.receiptId;
      personalWorkspaceId = seeded.workspaceId;
      expect(seededReceiptId.length).toBeGreaterThan(10);
      expect(personalWorkspaceId.length).toBeGreaterThan(10);

      // Network observer strictly counting requests triggered during Poradnik opens
      const apiTracker = createInFlightTracker(page);
      let observingGuide = false;
      let stateContextFetches = 0;
      let stateContextFetchUrls: string[] = [];
      let stateAiRequests = 0;
      let stateCspDetails: string[] = [];
      page.on("request", (req) => {
        if (!observingGuide) return;
        const url = req.url();
        if (
          url.includes("/api/v1/assistant/query") ||
          url.includes("/api/v1/ai/")
        ) {
          stateAiRequests += 1;
        }
        if (url.includes("/api/v1/")) {
          stateContextFetches += 1;
          stateContextFetchUrls.push(new URL(url).pathname);
        }
      });

      const passes: ReadonlyArray<{
        readonly viewport: "desktop-1440x900" | "mobile-390x844";
        readonly width: number;
        readonly height: number;
        readonly isMobile: boolean;
        readonly theme: "light" | "dark";
      }> = [
        {
          viewport: "desktop-1440x900",
          width: 1440,
          height: 900,
          isMobile: false,
          theme: "light",
        },
        {
          viewport: "desktop-1440x900",
          width: 1440,
          height: 900,
          isMobile: false,
          theme: "dark",
        },
        {
          viewport: "mobile-390x844",
          width: 390,
          height: 844,
          isMobile: true,
          theme: "light",
        },
        {
          viewport: "mobile-390x844",
          width: 390,
          height: 844,
          isMobile: true,
          theme: "dark",
        },
      ];

      const manifestStates: MatrixStateRecord[] = [];
      const failures: string[] = [];

      for (const pass of passes) {
        await page.setViewportSize({
          width: pass.width,
          height: pass.height,
        });
        await putPreferences(page, {
          locale: "pl",
          country: "PL",
          theme: "emerald",
          colorMode: pass.theme,
        });
        apiTracker.reset();
        await page.goto(`${baseUrl}/dashboard`, {
          waitUntil: "domcontentloaded",
        });
        await waitBoundedQuiet(page);
        await apiTracker.waitUntilQuiet(2500, 240);

        for (const def of ALL_44_ROUTE_DEFS) {
          const resolvedPath = def.path.replace(
            "__RECEIPT_ID__",
            seededReceiptId,
          );
          const consoleBefore = consoleErrors.length;
          const pageErrBefore = pageErrors.length;
          const cspBefore = await page.evaluate(
            () =>
              (globalThis as unknown as { __w4CspViolations?: string[] })
                .__w4CspViolations?.length ?? 0,
          );

          await navigateSpa(page, resolvedPath, apiTracker);
          // Wait for any page-level loading shell (e.g. TaxReport loading -> lazy DataHealthInlineCard)
          // to settle before opening Poradnik so background page waterfall is not misattributed.
          await page
            .locator('[data-testid$="-loading"]')
            .first()
            .waitFor({ state: "hidden", timeout: 2500 })
            .catch(() => {});
          if (def.screenId === "tax_report") {
            await page
              .getByTestId("data-health-inline-card")
              .waitFor({ state: "visible", timeout: 2500 })
              .catch(() => {});
          }
          await apiTracker.waitUntilQuiet(2500, 260);

          // Open drawer via real UI button (Desktop sidebar pill or Mobile header trigger)
          await openDrawerTrigger(page, pass.isMobile);
          const drawer = page.getByTestId("treso-drawer");

          // Let any workbench cache-warmup settle BEFORE measuring Poradnik zero-cost switch
          await apiTracker.waitUntilQuiet(2500, 260);
          stateContextFetches = 0;
          stateContextFetchUrls = [];
          stateAiRequests = 0;
          observingGuide = true;

          // Switch to Poradnik tab (or already active) and verify dedicated screen-specific tip
          await drawer.getByTestId("treso-tab-guide").click();
          await expect(drawer.getByTestId("treso-tips-list")).toBeVisible({
            timeout: 10_000,
          });
          await expect(drawer).toHaveAttribute(
            "data-has-screen-specific-tip",
            "true",
            { timeout: 10_000 },
          );
          // Give microtasks/network 40ms to verify zero financial/AI calls fire
          await page.waitForTimeout(40);
          observingGuide = false;

          const stateMetrics = await page.evaluate(() => {
            interface DomEl {
              querySelector: (sel: string) => DomEl | null;
              getAttribute: (k: string) => string | null;
              scrollWidth: number;
              clientWidth: number;
              innerText: string;
            }
            const g = globalThis as unknown as {
              __w4CspViolations?: string[];
              document: {
                querySelector: (sel: string) => DomEl | null;
                documentElement: { scrollWidth: number; clientWidth: number };
              };
            };
            const d = g.document.querySelector('[data-testid="treso-drawer"]');
            const hasSignalsSection = Boolean(
              d?.querySelector('[data-testid="treso-guide-section-signals"]'),
            );
            const hasScreenSection = Boolean(
              d?.querySelector('[data-testid="treso-guide-section-screen"]'),
            );
            const igCard = d?.querySelector(
              '[data-testid^="treso-interactive-guide-card-"]',
            );
            const igId = igCard
              ? (igCard
                  .getAttribute("data-testid")
                  ?.replace("treso-interactive-guide-card-", "") ?? null)
              : null;
            const docOverflow = Math.max(
              0,
              g.document.documentElement.scrollWidth -
                g.document.documentElement.clientWidth,
            );
            const drawerOverflow = d
              ? Math.max(0, d.scrollWidth - d.clientWidth)
              : 0;
            const cspAll = g.__w4CspViolations ?? [];
            return {
              guideVisible: Boolean(
                d?.querySelector('[data-testid="treso-tips-list"]'),
              ),
              hasScreenSpecificTip: hasSignalsSection || hasScreenSection,
              topMatchKind: d?.getAttribute("data-top-match-kind") ?? "none",
              interactiveGuideId: igId,
              horizontalOverflow: Math.max(docOverflow, drawerOverflow),
              drawerText: d?.innerText ?? "",
              cspNow: cspAll.length,
              cspAll,
            };
          });

          const rawI18nCount = RAW_I18N_KEY_RE.test(stateMetrics.drawerText)
            ? 1
            : 0;
          const deltaConsole = consoleErrors.length - consoleBefore;
          const deltaPageErr = pageErrors.length - pageErrBefore;
          const deltaCsp = stateMetrics.cspNow - cspBefore;
          stateCspDetails = stateMetrics.cspAll.slice(cspBefore);

          const record: MatrixStateRecord = {
            screenId: def.screenId,
            route: def.path,
            viewport: pass.viewport,
            theme: pass.theme,
            guideVisible: stateMetrics.guideVisible,
            hasScreenSpecificTip: stateMetrics.hasScreenSpecificTip,
            topMatchKind: stateMetrics.topMatchKind,
            interactiveGuideId: stateMetrics.interactiveGuideId,
            contextFetchCount: stateContextFetches,
            aiRequestCount: stateAiRequests,
            horizontalOverflow: stateMetrics.horizontalOverflow,
            consoleErrors: deltaConsole,
            pageErrors: deltaPageErr,
            cspViolations: deltaCsp,
            rawI18nKeys: rawI18nCount,
          };
          manifestStates.push(record);

          if (
            !record.guideVisible ||
            !record.hasScreenSpecificTip ||
            record.contextFetchCount !== 0 ||
            record.aiRequestCount !== 0 ||
            record.horizontalOverflow !== 0 ||
            record.consoleErrors !== 0 ||
            record.pageErrors !== 0 ||
            record.cspViolations !== 0 ||
            record.rawI18nKeys !== 0
          ) {
            const stateConsoleDetails = consoleErrors.slice(consoleBefore);
            failures.push(
              JSON.stringify({
                ...record,
                ...(stateContextFetchUrls.length > 0
                  ? { contextFetchUrls: stateContextFetchUrls }
                  : {}),
                ...(stateConsoleDetails.length > 0
                  ? { consoleDetails: stateConsoleDetails }
                  : {}),
                ...(stateCspDetails.length > 0 ? { cspDetails: stateCspDetails } : {}),
              }),
            );
          }

          await drawer.getByTestId("treso-drawer-close").click();
          await expect(drawer).toBeHidden({ timeout: 5_000 });
        }
      }

      // Persist clean telemetry manifest (ZERO financial data) to gitignored test-results/
      await fs.mkdir(path.dirname(MANIFEST_OUTPUT_PATH), { recursive: true });
      await fs.writeFile(
        MANIFEST_OUTPUT_PATH,
        `${JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            totalStates: manifestStates.length,
            passedStates: manifestStates.length - failures.length,
            summary: {
              routesCovered: ALL_44_ROUTE_DEFS.length,
              viewports: ["desktop-1440x900", "mobile-390x844"],
              themes: ["light", "dark"],
              totalContextFetchesInGuide: manifestStates.reduce(
                (acc, s) => acc + s.contextFetchCount,
                0,
              ),
              totalAiRequestsInGuide: manifestStates.reduce(
                (acc, s) => acc + s.aiRequestCount,
                0,
              ),
              totalHorizontalOverflowStates: manifestStates.filter(
                (s) => s.horizontalOverflow > 0,
              ).length,
              totalConsoleErrors: manifestStates.reduce(
                (acc, s) => acc + s.consoleErrors,
                0,
              ),
              totalPageErrors: manifestStates.reduce(
                (acc, s) => acc + s.pageErrors,
                0,
              ),
              totalCspViolations: manifestStates.reduce(
                (acc, s) => acc + s.cspViolations,
                0,
              ),
              totalRawI18nKeys: manifestStates.reduce(
                (acc, s) => acc + s.rawI18nKeys,
                0,
              ),
            },
            states: manifestStates,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );

      expect(manifestStates).toHaveLength(176);
      expect(failures, `Matrix failures:\n${failures.join("\n")}`).toEqual([]);

      // Cold Direct-Open Zero-Cost Verification (§12.4):
      // Opening Poradnik / InteractiveGuide directly via ContextHelpButton (`?`) on cold pages
      // triggers ZERO `/api/v1/*` requests of ANY kind!
      await page.setViewportSize({ width: 1440, height: 900 });
      const directOpenTargets: ReadonlyArray<{
        readonly path: string;
        readonly helpBtn: string;
        readonly expectedGuideId: string;
      }> = [
        {
          path: "/tax",
          helpBtn: "tax-report-help-btn",
          expectedGuideId: "tax-pit38",
        },
        {
          path: "/export",
          helpBtn: "export-backup-restore-help-btn",
          expectedGuideId: "backup-restore",
        },
        {
          path: "/import",
          helpBtn: "import-help-btn",
          expectedGuideId: "csv-import",
        },
        {
          path: "/emergency-vault",
          helpBtn: "emergency-vault-help-btn",
          expectedGuideId: "emergency-recovery",
        },
      ];

      for (const target of directOpenTargets) {
        await page.goto(`${baseUrl}${target.path}`, {
          waitUntil: "domcontentloaded",
        });
        await waitBoundedQuiet(page);
        const btn = page.getByTestId(target.helpBtn);
        await expect(btn).toBeVisible({ timeout: 10_000 });

        const directApiRequests: string[] = [];
        const onReq = (req: { url: () => string }) => {
          const url = req.url();
          if (url.includes("/api/")) directApiRequests.push(url);
        };
        page.on("request", onReq);
        try {
          await btn.click();
          const ig = page.getByTestId("treso-interactive-guide");
          await expect(ig).toBeVisible({ timeout: 10_000 });
          await expect(ig).toHaveAttribute(
            "data-guide-id",
            target.expectedGuideId,
          );
          await page.waitForTimeout(80);
        } finally {
          page.off("request", onReq);
        }
        expect(
          directApiRequests,
          `Cold direct-open of ${target.expectedGuideId} on ${target.path} MUST trigger 0 /api/ calls`,
        ).toEqual([]);
        await page.getByTestId("treso-drawer-close").click();
      }

      await context.close();
    });

    test("Part 2: Critical Acceptance Scenarios (§12.3) — Live Country Gating (DE+pl vs PL+en/de), Business->Personal Signal Reset, Privacy Mode + Logout Wipe, Form Data Preservation, Mobile >=44px Touch Targets", async ({
      browser,
    }) => {
      test.setTimeout(120_000);
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        locale: "pl-PL",
      });
      const page = await context.newPage();

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      // Sign in as the seeded owner from Part 1
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      await page.getByTestId("signin-email").fill(ownerEmail);
      await page.getByTestId("signin-password").fill(ownerPassword);
      await page.getByTestId("signin-submit").click();
      await expect(page.getByTestId("sidebar-treso-pill")).toBeVisible({
        timeout: 15_000,
      });

      let expectedDeTax422Seen = false;
      let allowExpectedDeTax422 = false;
      page.on("response", (res) => {
        if (
          allowExpectedDeTax422 &&
          res.status() === 422 &&
          res.url().includes("/api/v1/tax/pit38")
        ) {
          expectedDeTax422Seen = true;
        }
      });
      page.on("console", (msg) => {
        if (msg.type() !== "error") return;
        const txt = msg.text();
        if (allowExpectedDeTax422 && txt.includes("422 (Unprocessable Entity)")) {
          return;
        }
        consoleErrors.push(txt);
      });

      // --- Scenario A: Live Country Gating (DE + pl hides all Polish rules; PL + en/de shows Polish rules in EN/DE) ---
      await putPreferences(page, { country: "DE", locale: "pl" });
      allowExpectedDeTax422 = true;
      await page.goto(`${baseUrl}/tax`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      allowExpectedDeTax422 = false;
      expect(
        expectedDeTax422Seen,
        "Backend /api/v1/tax/pit38 must reject country=DE with 422 UNSUPPORTED_TAX_COUNTRY",
      ).toBe(true);
      await openDrawerTrigger(page, false);
      const drawer = page.getByTestId("treso-drawer");
      await drawer.getByTestId("treso-tab-guide").click();
      await expect(
        drawer.getByTestId("treso-tip-tax-report-neutral-overview"),
      ).toBeVisible({ timeout: 10_000 });
      await expect(drawer.getByTestId("treso-tip-tax-pit38-guide")).toHaveCount(0);
      await expect(drawer.getByTestId("treso-tip-tax-oki-guide")).toHaveCount(0);
      await expect(
        drawer.getByTestId("treso-interactive-guide-card-tax-pit38"),
      ).toHaveCount(0);

      // Search in Polish UI with country=DE must return 0 PL tax/PPK/OKI/JDG tips & guides
      await drawer.getByTestId("treso-search-input").fill("pit 38");
      await page.waitForTimeout(100);
      await expect(drawer.getByTestId("treso-tip-tax-pit38-guide")).toHaveCount(0);
      await expect(
        drawer.getByTestId("treso-interactive-guide-card-tax-pit38"),
      ).toHaveCount(0);
      await drawer.getByTestId("treso-search-input").fill("ppk");
      await page.waitForTimeout(100);
      await expect(drawer.getByTestId("treso-tip-ret-ppk-calm")).toHaveCount(0);
      await expect(drawer.getByTestId("treso-tip-ret-wrappers-guide")).toHaveCount(0);
      await drawer.getByTestId("treso-drawer-close").click();

      // Switch to country=PL + locale=en -> Polish PIT-38 guide shown in English!
      await putPreferences(page, { country: "PL", locale: "en" });
      await page.goto(`${baseUrl}/tax`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      await openDrawerTrigger(page, false);
      await drawer.getByTestId("treso-tab-guide").click();
      await expect(drawer.getByTestId("treso-tip-tax-pit38-guide")).toBeVisible({
        timeout: 10_000,
      });
      await expect(
        drawer.getByTestId("treso-tip-tax-pit38-guide"),
      ).toContainText("How the PIT-38 working draft is built");
      await drawer.getByTestId("treso-drawer-close").click();

      // Switch to country=PL + locale=de -> Polish PIT-38 guide shown in German!
      await putPreferences(page, { country: "PL", locale: "de" });
      await page.goto(`${baseUrl}/tax`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      await openDrawerTrigger(page, false);
      await drawer.getByTestId("treso-tab-guide").click();
      await expect(drawer.getByTestId("treso-tip-tax-pit38-guide")).toBeVisible({
        timeout: 10_000,
      });
      await expect(
        drawer.getByTestId("treso-tip-tax-pit38-guide"),
      ).toContainText("So entsteht der PIT-38-Arbeitsentwurf");
      await drawer.getByTestId("treso-drawer-close").click();

      // Restore PL + pl
      await putPreferences(page, { country: "PL", locale: "pl" });

      // --- Scenario B: Business (JDG) -> Personal workspace switch immediately clears JDG signals ---
      const businessWorkspaceId = await page.evaluate(async () => {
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
            name: "JDG Test Wave T4",
            country: "PL",
            baseCurrency: "PLN",
          }),
        });
        if (!createRes.ok) {
          throw new Error(`create business workspace failed: ${createRes.status}`);
        }
        const created = (await createRes.json()) as {
          workspace?: { id: string };
          workspaceId?: string;
        };
        const bizId = created.workspace?.id ?? created.workspaceId ?? "";
        const swRes = await fetch("/api/v1/workspaces/switch", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({ workspaceId: bizId }),
        });
        if (!swRes.ok) {
          throw new Error(`switch to business failed: ${swRes.status}`);
        }
        return bizId;
      });
      expect(businessWorkspaceId.length).toBeGreaterThan(10);

      await page.goto(`${baseUrl}/business`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      await openDrawerTrigger(page, false);
      await drawer.getByTestId("treso-tab-guide").click();
      await expect(
        drawer.getByTestId("treso-tip-business-jdg-reserves"),
      ).toBeVisible({ timeout: 10_000 });
      await expect(
        drawer.getByTestId("treso-tip-business-workspace-boundary"),
      ).toHaveCount(0);
      await drawer.getByTestId("treso-drawer-close").click();

      // Switch back to personal workspace -> JDG signals cleared immediately!
      await page.evaluate(async (pid: string) => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const swRes = await fetch("/api/v1/workspaces/switch", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({ workspaceId: pid }),
        });
        if (!swRes.ok) throw new Error(`switch back failed: ${swRes.status}`);
      }, personalWorkspaceId);

      await page.goto(`${baseUrl}/business`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      await openDrawerTrigger(page, false);
      await drawer.getByTestId("treso-tab-guide").click();
      await expect(
        drawer.getByTestId("treso-tip-business-workspace-boundary"),
      ).toBeVisible({ timeout: 10_000 });
      await drawer.getByTestId("treso-drawer-close").click();

      // --- Scenario D: Opening & closing InteractiveGuide preserves unsaved form input ---
      await page.goto(`${baseUrl}/transactions`, {
        waitUntil: "domcontentloaded",
      });
      await waitBoundedQuiet(page);
      const amountInput = page.getByTestId("quick-entry-amount");
      await expect(amountInput).toBeVisible({ timeout: 10_000 });
      await amountInput.fill("123,45");
      await expect(amountInput).toHaveValue("123,45");

      await openDrawerTrigger(page, false);
      await drawer.getByTestId("treso-tab-guide").click();
      const openHouseholdGuideBtn = drawer.getByTestId(
        "treso-open-interactive-guide-household-privacy",
      );
      await expect(openHouseholdGuideBtn).toBeVisible({ timeout: 10_000 });
      await openHouseholdGuideBtn.click();
      await expect(
        drawer.getByTestId("treso-interactive-guide"),
      ).toBeVisible({ timeout: 10_000 });
      await drawer.getByTestId("treso-guide-back-btn").click();
      await drawer.getByTestId("treso-drawer-close").click();
      await expect(amountInput).toHaveValue("123,45");

      // --- Scenario E: Mobile (390×844) touch targets inside drawer >= 44×44 px ---
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${baseUrl}/tax`, { waitUntil: "domcontentloaded" });
      await waitBoundedQuiet(page);
      await openDrawerTrigger(page, true);
      await drawer.getByTestId("treso-tab-guide").click();
      await expect(drawer.getByTestId("treso-tips-list")).toBeVisible({
        timeout: 10_000,
      });

      const smallTouchTargets = await page.evaluate(() => {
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
      expect(
        smallTouchTargets,
        `Mobile drawer interactive controls must be >=44x44px`,
      ).toEqual([]);

      // --- Scenario C: Privacy Mode neutralizes drawer + Logout wipes context & closes drawer ---
      await page.setViewportSize({ width: 1440, height: 900 });
      await drawer.getByTestId("treso-privacy-toggle").click();
      await expect(drawer.getByTestId("treso-privacy-toggle")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(drawer.getByTestId("treso-drawer-avatar")).toHaveAttribute(
        "data-pose",
        "in-shell",
      );
      await expect(
        page.locator("html[data-privacy-mode='true']"),
      ).toHaveCount(1);

      // Close right-docked drawer so header signout button is unobstructed, then log out
      await drawer.getByTestId("treso-drawer-close").click();
      await expect(drawer).toBeHidden({ timeout: 5_000 });
      await expect(
        page.locator("html[data-privacy-mode='true']"),
      ).toHaveCount(1);

      // Logout clears context, privacy mode, and drawer state
      await page.getByTestId("signout-btn").click();
      await expect(page.getByTestId("signin-email")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("treso-drawer")).toHaveCount(0);
      await expect(
        page.locator("html[data-privacy-mode='true']"),
      ).toHaveCount(0);

      expect(consoleErrors, "Zero console errors in Part 2 scenarios").toEqual(
        [],
      );
      expect(pageErrors, "Zero page errors in Part 2 scenarios").toEqual([]);

      await context.close();
    });
  });
