import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { createDiskStorageBackend } from "../../apps/api/src/documents/store.js";
import { acceptInvite, invite } from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import type { Ctx, Day, Id } from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import {
  createOfflineMockAgent,
  upsertMarketQuote,
} from "../../packages/providers/src/fx.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const COLOR_MODES = ["light", "dark"] as const;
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

function getTodayWarsawIso(): Day {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Warsaw",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date()) as Day;
}

function enumerateDaysInclusive(fromDay: Day, toDay: Day): Day[] {
  const days: Day[] = [];
  let cursor = Temporal.PlainDate.from(fromDay);
  const end = Temporal.PlainDate.from(toDay);
  while (Temporal.PlainDate.compare(cursor, end) <= 0) {
    days.push(cursor.toString() as Day);
    cursor = cursor.add({ days: 1 });
  }
  return days;
}

function attachStrictCollectors(page: Page): {
  readonly cspViolations: string[];
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  readonly markAuthenticated: () => void;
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

async function assertZeroStorage(page: Page, label: string): Promise<void> {
  const counts = await page.evaluate<{ ls: number; ss: number }>(
    "({ ls: window.localStorage.length, ss: window.sessionStorage.length })",
  );
  expect(
    counts,
    `Expected zero localStorage/sessionStorage in ${label}`,
  ).toEqual({ ls: 0, ss: 0 });
}

async function assertCleanLayout(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate<{
    scrollWidth: number;
    clientWidth: number;
  }>(
    "({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth })",
  );
  expect(
    metrics.scrollWidth,
    `Horizontal overflow in ${label}: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
  ).toBeLessThanOrEqual(metrics.clientWidth);

  const bodyText = await page.locator("body").innerText();
  expect(bodyText, `Raw translation key leaked in ${label}`).not.toMatch(
    /\b(connections|valuations|wealthHub|crypto|metals|portfolio|treso|tresoChat|banks|nav|accounts|common)\.[a-zA-Z0-9_.-]+\b/,
  );
}

async function setThemeAndColorMode(
  page: Page,
  theme: "emerald",
  colorMode: (typeof COLOR_MODES)[number],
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
          "idempotency-key": `w5-theme-${t}-${m}-${crypto.randomUUID()}`,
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
  "Wave 5 · Connections BYOK, Mode-A Treso ConnectionGuide, Scope-Isolated Batch Valuations, Viewer RBAC & Visual QA",
  () => {
    let db: TestDatabase;
    let adminPool: TestPgPool;
    let appPool: TestPgPool;
    let workerPool: TestPgPool;
    let authPool: TestPgPool;
    let bootstrapPool: TestPgPool;
    let auditPool: TestPgPool;
    let app: Awaited<ReturnType<typeof buildServer>>;
    let mockAgent: ReturnType<typeof createOfflineMockAgent>;
    let mockAiServer: http.Server;
    let mockAiCallCount = 0;
    let baseUrl: string;
    let tmpDir: string;
    let todayDay: Day;
    let startDay: Day;

    test.beforeAll(async () => {
      test.setTimeout(90_000);
      todayDay = getTodayWarsawIso();
      startDay = Temporal.PlainDate.from(todayDay)
        .subtract({ days: 35 })
        .toString() as Day;

      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-wave5-e2e-"));

      adminPool = db.createPool(db.connectionString);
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

      // Strictly offline MockAgent so zero external internet traffic can ever fire
      mockAgent = createOfflineMockAgent();

      // Local in-process mock AI server so AI Mode B can be genuinely enabled without external calls
      mockAiServer = http.createServer((_req, res) => {
        mockAiCallCount += 1;
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: `resp_${crypto.randomBytes(4).toString("hex")}`,
            object: "response",
            created_at: Math.floor(Date.now() / 1000),
            status: "completed",
            error: null,
            output: [],
          }),
        );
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

      // Seed exact deterministic FX rates (USD/PLN = 4.00, EUR/PLN = 4.30) and NBP Gold PLN/g
      const workerClient = await workerPool.connect();
      try {
        for (const day of enumerateDaysInclusive(startDay, todayDay)) {
          await upsertMarketQuote(workerClient, {
            instrument: "USD/PLN",
            currency: "PLN",
            value: { n: 4n, d: 1n },
            at: `${day}T12:00:00.000Z`,
            source: "nbp:a",
            basis: "fixing",
            effectiveDay: day,
            tableNumber: "100/A/NBP/2026",
          });
          await upsertMarketQuote(workerClient, {
            instrument: "EUR/PLN",
            currency: "PLN",
            value: { n: 43n, d: 10n },
            at: `${day}T12:00:00.000Z`,
            source: "nbp:a",
            basis: "fixing",
            effectiveDay: day,
            tableNumber: "100/A/NBP/2026",
          });
        }
        await upsertMarketQuote(workerClient, {
          instrument: "goldPL:XAU",
          currency: "PLN",
          value: { n: 34250n, d: 100n },
          at: `${todayDay}T12:00:00.000Z`,
          source: "nbp:gold",
          basis: "fixing",
          effectiveDay: todayDay,
          tableNumber: null,
        });
      } finally {
        workerClient.release();
      }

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
        localAiOrigin,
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
      const cleanupErrors: unknown[] = [];
      const runCleanup = async (label: string, fn: () => Promise<void> | void) => {
        try {
          await fn();
        } catch (err) {
          cleanupErrors.push(new Error(`Teardown step "${label}" failed`, { cause: err }));
        }
      };

      await runCleanup("app.close", async () => {
        await app?.close();
      });
      await runCleanup("mockAgent.close", async () => {
        await mockAgent?.close();
      });
      await runCleanup("mockAiServer.close", async () => {
        if (!mockAiServer || !mockAiServer.listening) return;
        mockAiServer.closeAllConnections?.();
        await new Promise<void>((resolve, reject) => {
          mockAiServer.close((err) => (err ? reject(err) : resolve()));
        });
      });
      await runCleanup("db.cleanup", async () => {
        await db?.cleanup();
      });
      await runCleanup("tmpDir.rm", async () => {
        if (tmpDir) {
          await fs.rm(tmpDir, { recursive: true, force: true });
        }
      });

      if (cleanupErrors.length > 0) {
        throw cleanupErrors[0];
      }
    });

    test("covers Connections BYOK, Mode-A Treso ConnectionGuide under Mode B AI, Scope-Isolated Batch Valuations, Viewer RBAC, and Desktop/Mobile Light/Dark Visual QA", async ({
      browser,
    }, testInfo) => {
      test.setTimeout(240_000);
      const outDir =
        process.env.WAVE5_SCREENSHOT_DIR?.trim() || testInfo.outputDir;
      await fs.mkdir(outDir, { recursive: true });

      const shot = async (page: Page, name: string, fullPage = false) => {
        await page.screenshot({
          path: path.join(outDir, `${name}.png`),
          fullPage,
          animations: "disabled",
        });
      };

      const ownerCtx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        locale: "pl-PL",
        permissions: ["clipboard-read", "clipboard-write"],
      });
      const page = await ownerCtx.newPage();
      const ownerAudit = attachStrictCollectors(page);

      const viewerEmail = `viewer-w5-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
      const viewerPassword = "ViewerWave5!2026";
      let householdWorkspaceId = "";

      try {
        // ------------------------------------------------------------------
        // Bootstrap Owner via UI signup & PL onboarding
        // ------------------------------------------------------------------
        const ownerEmail = `owner-w5-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
        const ownerPassword = "OwnerWave5!2026";

        await page.goto(baseUrl);
        await page.getByTestId("tab-signup").click();
        await page.getByTestId("signup-name").fill("Mariusz Żurek");
        await page.getByTestId("signup-email").fill(ownerEmail);
        await page.getByTestId("signup-password").fill(ownerPassword);
        await page.getByTestId("signup-submit").click();
        await expect(page.getByTestId("onboarding-form")).toBeVisible({
          timeout: 20_000,
        });
        ownerAudit.markAuthenticated();

        await page.getByTestId("onboarding-lang-pl").click();
        await expect(page.locator("html")).toHaveAttribute("lang", "pl");
        await page.getByTestId("onboarding-next-step").click();
        await expect(page.getByTestId("onboarding-step-2")).toBeVisible();
        await page.getByTestId("onboarding-next-step").click();
        await expect(page.getByTestId("onboarding-step-3")).toBeVisible();
        await page.getByTestId("onboarding-goal-wealth").click();
        await page.getByTestId("onboarding-next-step").click();
        await expect(page.getByTestId("onboarding-step-4")).toBeVisible();
        await page.getByTestId("onboarding-submit").click();
        await expect(page.getByTestId("dashboard-day0-vault")).toBeVisible({
          timeout: 15_000,
        });

        // Create Household workspace, enable AI Mode B + Investments, and seed private & shared holdings
        const seeded = await page.evaluate(
          async ({ initialDay }) => {
            const csrfRes = await fetch("/api/security/csrf", {
              credentials: "include",
            });
            const { csrfToken } = (await csrfRes.json()) as {
              csrfToken: string;
            };
            const jsonHeaders = () => ({
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": `w5-seed-${crypto.randomUUID()}`,
            });

            // 1. Create and switch to Household workspace (PL / PLN / Europe/Warsaw)
            const wsRes = await fetch("/api/v1/workspaces", {
              method: "POST",
              credentials: "include",
              headers: jsonHeaders(),
              body: JSON.stringify({
                name: "Sejf Rodzinny Wave 5",
                baseCurrency: "PLN",
                timezone: "Europe/Warsaw",
                country: "PL",
              }),
            });
            if (!wsRes.ok) {
              throw new Error(`Create workspace failed: ${wsRes.status}`);
            }
            const wsJson = (await wsRes.json()) as {
              workspace: { id: string };
            };
            const workspaceId = wsJson.workspace.id;

            const switchRes = await fetch("/api/v1/workspaces/switch", {
              method: "POST",
              credentials: "include",
              headers: jsonHeaders(),
              body: JSON.stringify({ workspaceId }),
            });
            if (!switchRes.ok) {
              throw new Error(`Switch workspace failed: ${switchRes.status}`);
            }

            const meRes = await fetch("/api/me", { credentials: "include" });
            if (!meRes.ok) throw new Error(`/api/me failed: ${meRes.status}`);
            const meJson = (await meRes.json()) as { userId: string };

            // 2. Set Emerald Light + PL preference in the new workspace
            const prefRes = await fetch("/api/v1/preferences", {
              method: "PUT",
              credentials: "include",
              headers: jsonHeaders(),
              body: JSON.stringify({
                locale: "pl",
                theme: "emerald",
                colorMode: "light",
              }),
            });
            if (!prefRes.ok) {
              throw new Error(`Set preferences failed: ${prefRes.status}`);
            }

            // 3. Enable household, investments_net_worth, country_packs, ai_assistant
            const modRes = await fetch("/api/v1/modules", {
              method: "PUT",
              credentials: "include",
              headers: jsonHeaders(),
              body: JSON.stringify({
                enabledModules: [
                  "household",
                  "investments_net_worth",
                  "country_packs",
                  "ai_assistant",
                ],
              }),
            });
            if (!modRes.ok) {
              throw new Error(`Enable modules failed: ${modRes.status}`);
            }

            // 4. Enable AI Mode B (local_operator + assistant consent) — zero external AI traffic
            const aiRes = await fetch("/api/v1/ai/settings", {
              method: "PUT",
              credentials: "include",
              headers: jsonHeaders(),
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
            if (!aiRes.ok) {
              throw new Error(`Enable AI Mode B failed: ${aiRes.status}`);
            }

            // 5. Seed a shared checking account (10 000,00 PLN)
            const accRes = await fetch("/api/v1/accounts", {
              method: "POST",
              credentials: "include",
              headers: jsonHeaders(),
              body: JSON.stringify({
                name: "mBank eKonto",
                kind: "checking",
                currency: "PLN",
                visibility: "shared",
                openingBalanceMinor: "1000000",
                openingBalanceOn: initialDay,
                openingState: "known",
              }),
            });
            if (!accRes.ok) {
              throw new Error(`Create account failed: ${accRes.status}`);
            }

            // 6. Create private AND shared USD broker portfolios
            const privPortRes = await fetch("/api/v1/portfolios", {
              method: "POST",
              credentials: "include",
              headers: jsonHeaders(),
              body: JSON.stringify({
                name: "Prywatny IKE / XTB",
                currency: "USD",
                visibility: "private",
              }),
            });
            if (!privPortRes.ok) {
              throw new Error(
                `Create private portfolio failed: ${privPortRes.status}`,
              );
            }
            const privPortfolioId = (
              (await privPortRes.json()) as { portfolio: { id: string } }
            ).portfolio.id;

            const sharedPortRes = await fetch("/api/v1/portfolios", {
              method: "POST",
              credentials: "include",
              headers: jsonHeaders(),
              body: JSON.stringify({
                name: "Wspólny portfel rodzinny",
                currency: "USD",
                visibility: "shared",
              }),
            });
            if (!sharedPortRes.ok) {
              throw new Error(
                `Create shared portfolio failed: ${sharedPortRes.status}`,
              );
            }
            const sharedPortfolioId = (
              (await sharedPortRes.json()) as { portfolio: { id: string } }
            ).portfolio.id;

            // 7. Seed equity:XNAS:AAPL (10 shares) in BOTH private AND shared scopes
            const buyPrivAapl = await fetch("/api/v1/trades", {
              method: "POST",
              credentials: "include",
              headers: jsonHeaders(),
              body: JSON.stringify({
                portfolioId: privPortfolioId,
                instrument: {
                  symbol: "AAPL",
                  mic: "XNAS",
                  name: "Apple Inc.",
                  kind: "equity",
                  currency: "USD",
                  scale: 4,
                },
                kind: "buy",
                occurredAt: `${initialDay}T14:00:00.000Z`,
                taxDay: initialDay,
                quantity: { atoms: "100000", scale: 4 },
                gross: { minor: "200000", currency: "USD" },
              }),
            });
            if (!buyPrivAapl.ok) {
              throw new Error(`Buy priv AAPL failed: ${buyPrivAapl.status}`);
            }
            const aaplInstrumentId = (
              (await buyPrivAapl.json()) as { trade: { instrumentId: string } }
            ).trade.instrumentId;

            const buySharedAapl = await fetch("/api/v1/trades", {
              method: "POST",
              credentials: "include",
              headers: jsonHeaders(),
              body: JSON.stringify({
                portfolioId: sharedPortfolioId,
                instrumentId: aaplInstrumentId,
                kind: "buy",
                occurredAt: `${initialDay}T14:05:00.000Z`,
                taxDay: initialDay,
                quantity: { atoms: "100000", scale: 4 },
                gross: { minor: "200000", currency: "USD" },
              }),
            });
            if (!buySharedAapl.ok) {
              throw new Error(
                `Buy shared AAPL failed: ${buySharedAapl.status}`,
              );
            }

            // 8. Seed an ETF without MIC (missingMic visual check)
            const buyNoMicEtf = await fetch("/api/v1/trades", {
              method: "POST",
              credentials: "include",
              headers: jsonHeaders(),
              body: JSON.stringify({
                portfolioId: privPortfolioId,
                instrument: {
                  symbol: "EUNL",
                  name: "iShares Core MSCI World UCITS ETF",
                  kind: "etf",
                  currency: "EUR",
                  scale: 4,
                },
                kind: "buy",
                occurredAt: `${initialDay}T14:10:00.000Z`,
                taxDay: initialDay,
                quantity: { atoms: "50000", scale: 4 },
                gross: { minor: "45000", currency: "EUR" },
              }),
            });
            if (!buyNoMicEtf.ok) {
              throw new Error(`Buy EUNL failed: ${buyNoMicEtf.status}`);
            }

            // 9. Seed crypto:bitcoin in BOTH private AND shared scopes (Review Focus #2)
            for (const entry of [
              { visibility: "private", atoms: "25000000" },
              { visibility: "shared", atoms: "10000000" },
            ] as const) {
              const btcRes = await fetch("/api/v1/crypto/manual-positions", {
                method: "POST",
                credentials: "include",
                headers: jsonHeaders(),
                body: JSON.stringify({
                  visibility: entry.visibility,
                  chain: "bitcoin",
                  coingeckoId: "bitcoin",
                  symbol: "BTC",
                  tradeKind: "buy",
                  quantity: { atoms: entry.atoms, scale: 8 },
                  acquiredAt: `${initialDay}T10:00:00.000Z`,
                  taxDay: initialDay,
                }),
              });
              if (!btcRes.ok) {
                throw new Error(
                  `Create ${entry.visibility} BTC failed: ${btcRes.status}`,
                );
              }
            }

            // 10. Seed physical Gold (shared -> NBP PLN/g) + Silver XAG in BOTH private & shared scopes
            const goldRes = await fetch("/api/v1/metals/lots", {
              method: "POST",
              credentials: "include",
              headers: jsonHeaders(),
              body: JSON.stringify({
                visibility: "shared",
                metalCode: "XAU",
                name: "Krugerrand 1 oz",
                form: "coin",
                units: 1,
                grossWeight: "31.1034768",
                grossUnit: "g",
                purityPerMille: "999.9",
                acquiredOn: initialDay,
                cost: { minor: "1100000", currency: "PLN" },
              }),
            });
            if (!goldRes.ok) {
              throw new Error(`Create XAU lot failed: ${goldRes.status}`);
            }

            for (const entry of [
              {
                visibility: "private",
                name: "Sztabka srebra 10 oz (prywatna)",
                grossWeight: "10",
                costMinor: "150000",
              },
              {
                visibility: "shared",
                name: "Monety srebrne 5 oz (wspólne)",
                grossWeight: "5",
                costMinor: "80000",
              },
            ] as const) {
              const agRes = await fetch("/api/v1/metals/lots", {
                method: "POST",
                credentials: "include",
                headers: jsonHeaders(),
                body: JSON.stringify({
                  visibility: entry.visibility,
                  metalCode: "XAG",
                  name: entry.name,
                  form: "bar",
                  units: 1,
                  grossWeight: entry.grossWeight,
                  grossUnit: "oz",
                  purityPerMille: "999",
                  acquiredOn: initialDay,
                  cost: { minor: entry.costMinor, currency: "PLN" },
                }),
              });
              if (!agRes.ok) {
                throw new Error(
                  `Create ${entry.visibility} XAG lot failed: ${agRes.status}`,
                );
              }
            }

            // 11. Seed initial baseline valuations on initialDay (35 days ago -> stale >30d and >50% outlier baseline!)
            const initBatchRes = await fetch("/api/v1/valuations/batch", {
              method: "POST",
              credentials: "include",
              headers: jsonHeaders(),
              body: JSON.stringify({
                valuationDay: initialDay,
                entries: [
                  {
                    visibility: "private",
                    kind: "equity",
                    instrument: "equity:XNAS:AAPL",
                    mic: "XNAS",
                    currency: "USD",
                    priceDecimal: "200.00",
                  },
                  {
                    visibility: "shared",
                    kind: "equity",
                    instrument: "equity:XNAS:AAPL",
                    mic: "XNAS",
                    currency: "USD",
                    priceDecimal: "200.00",
                  },
                  {
                    visibility: "private",
                    kind: "crypto",
                    instrument: "crypto:bitcoin",
                    mic: "CRYPTO",
                    currency: "PLN",
                    priceDecimal: "320000.00",
                  },
                  {
                    visibility: "shared",
                    kind: "crypto",
                    instrument: "crypto:bitcoin",
                    mic: "CRYPTO",
                    currency: "PLN",
                    priceDecimal: "345000.00",
                  },
                  {
                    visibility: "private",
                    kind: "metal",
                    instrument: "metal:XAG",
                    currency: "PLN",
                    priceDecimal: "124.00",
                  },
                  {
                    visibility: "shared",
                    kind: "metal",
                    instrument: "metal:XAG",
                    currency: "PLN",
                    priceDecimal: "134.00",
                  },
                ],
              }),
            });
            if (!initBatchRes.ok) {
              const errText = await initBatchRes.text();
              throw new Error(
                `Initial batch valuations failed: ${initBatchRes.status} ${errText}`,
              );
            }

            return { workspaceId, ownerUserId: meJson.userId };
          },
          { initialDay: startDay },
        );

        householdWorkspaceId = seeded.workspaceId;

        // Seed Viewer user & invite them to the Household workspace
        const viewerSignUpRes = await app.inject({
          method: "POST",
          url: "/api/auth/sign-up/email",
          headers: { origin: baseUrl },
          payload: {
            email: viewerEmail,
            password: viewerPassword,
            name: "Kasia Podgląd",
          },
        });
        expect(viewerSignUpRes.statusCode).toBe(200);
        const viewerUserId = (
          viewerSignUpRes.json() as { user: { id: Id } }
        ).user.id;
        await adminPool.query(
          'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
          [viewerUserId],
        );

        const ownerCtxObj: Ctx = {
          user_id: seeded.ownerUserId as Id,
          workspace_id: householdWorkspaceId as Id,
          role: "owner",
        };
        const viewerInvite = await invite(ownerCtxObj, viewerEmail, "viewer", {
          pool: appPool,
          auditDb: auditPool,
        });
        await acceptInvite(viewerUserId, viewerInvite, {
          authPool,
          bootstrapDb: bootstrapPool,
          auditDb: auditPool,
        });

        // ------------------------------------------------------------------
        // FLOW 1: Navigate to /connections -> zero errors & localStorage === 0
        // ------------------------------------------------------------------
        await page.goto(`${baseUrl}/connections`);
        await expect(page.getByTestId("connections-page")).toBeVisible({
          timeout: 15_000,
        });
        await expect(
          page.getByTestId("connections-free-sources-card"),
        ).toBeVisible();
        await expect(page.getByTestId("connections-byok-grid")).toBeVisible();
        // Verify AI Mode B is genuinely configured in this workspace
        await expect(
          page.getByTestId("connection-status-ai_byok"),
        ).toContainText(/Lokalny \(Ollama\)|Local \(Ollama\)/i);

        await assertZeroStorage(page, "Flow 1 /connections");
        await assertCleanLayout(page, "Flow 1 /connections (1440px)");

        // ------------------------------------------------------------------
        // FLOW 2: Mode-A Treso ConnectionGuide even with AI Mode B enabled
        // ------------------------------------------------------------------
        // Anti-Clippy: drawer must not auto-open
        await expect(page.getByTestId("treso-drawer")).toHaveCount(0);

        // Record any /api/v1/ai/settings or /api/v1/assistant/* requests from here on
        const forbiddenGuideRequests: string[] = [];
        const onGuideRequest = (req: { url: () => string }) => {
          const url = req.url();
          if (
            url.includes("/api/v1/ai/settings") ||
            url.includes("/api/v1/assistant")
          ) {
            forbiddenGuideRequests.push(url);
          }
        };
        page.on("request", onGuideRequest);

        try {
          // 2a. Enable Banking Treso guide
          await page
            .getByTestId("connections-guide-btn-enable_banking")
            .click();
          const drawer = page.getByTestId("treso-drawer");
          await expect(drawer).toBeVisible();
          await expect(drawer).toHaveAttribute("data-mode", "mode-a");
          await expect(page.getByTestId("treso-drawer-avatar")).toHaveAttribute(
            "data-pose",
            "pointing",
          );
          await expect(page.getByTestId("treso-tab-chat")).toHaveCount(0);
          await expect(
            page.getByTestId("treso-connection-guide"),
          ).toHaveAttribute("data-guide-provider", "enable_banking");
          await expect(page.getByTestId("treso-guide-step-1")).toBeVisible();
          await expect(page.getByTestId("treso-guide-step-2")).toBeVisible();
          await expect(page.getByTestId("treso-guide-step-3")).toBeVisible();
          await expect(
            page.getByTestId("treso-guide-callback-box"),
          ).toBeVisible();
          await expect(
            page.getByTestId("treso-guide-copy-callback-btn"),
          ).toBeVisible();
          await page.getByTestId("treso-guide-copy-callback-btn").click();
          await expect(
            page.getByTestId("treso-guide-copy-callback-btn"),
          ).toContainText(/Skopiowano|Copied/i);

          // 2b. Switch to Twelve Data Treso guide
          await page.getByTestId("connections-guide-btn-twelvedata").click();
          await expect(drawer).toHaveAttribute("data-mode", "mode-a");
          await expect(page.getByTestId("treso-drawer-avatar")).toHaveAttribute(
            "data-pose",
            "pointing",
          );
          await expect(page.getByTestId("treso-tab-chat")).toHaveCount(0);
          await expect(
            page.getByTestId("treso-connection-guide"),
          ).toHaveAttribute("data-guide-provider", "twelvedata");
          await expect(page.getByTestId("treso-guide-step-1")).toBeVisible();
          await expect(page.getByTestId("treso-guide-step-2")).toBeVisible();
          await expect(page.getByTestId("treso-guide-step-3")).toBeVisible();
          await expect(
            page.getByTestId("treso-guide-callback-box"),
          ).toHaveCount(0);
          const caveatText = await page
            .getByTestId("treso-guide-caveat")
            .innerText();
          expect(caveatText).toMatch(/US|amerykańskie/i);
          expect(caveatText).toMatch(/XETR|XWAR/i);

          // Wait briefly to guarantee zero deferred Mode B metadata/chat fetches fire
          await page.waitForTimeout(300);
          expect(
            forbiddenGuideRequests,
            "Zero /api/v1/ai/settings or /api/v1/assistant/* requests allowed while ConnectionGuide is open",
          ).toEqual([]);
          expect(mockAiCallCount).toBe(0);
        } finally {
          page.off("request", onGuideRequest);
        }

        await page.getByTestId("treso-drawer-close").click();
        await expect(page.getByTestId("treso-drawer")).toHaveCount(0);

        // ------------------------------------------------------------------
        // FLOW 3: Save & delete CoinGecko BYOK key (demo tier) + zero plaintext leak
        // ------------------------------------------------------------------
        const secretCoinGeckoKey = "CG-E2E-SECRET-DEMO-9876543210-XYZW";
        await page.getByTestId("connection-configure-btn-coingecko").click();
        await page
          .getByTestId("connection-key-input-coingecko")
          .fill(secretCoinGeckoKey);
        const saveCgResp = page.waitForResponse(
          (res) =>
            res.url().includes("/api/v1/market-providers/coingecko") &&
            res.request().method() === "PUT" &&
            res.status() === 200,
        );
        await page.getByTestId("connection-save-btn-coingecko").click();
        await saveCgResp;

        await expect(page.getByTestId("connections-notice")).toBeVisible();
        await expect(
          page.getByTestId("connection-status-coingecko"),
        ).toContainText(/Podłączone|Connected/i);
        const cgHint = page.getByTestId("connection-key-hint-coingecko");
        await expect(cgHint).toBeVisible();
        await expect(cgHint).toContainText(/…|••••/);
        await expect(cgHint).toContainText("CG-…XYZW");

        // Zero plaintext key anywhere in DOM, HTML, or browser storage
        const htmlAfterSave = await page.content();
        expect(htmlAfterSave).not.toContain(secretCoinGeckoKey);
        expect(htmlAfterSave).not.toContain("CG-E2E-SECRET-DEMO");
        await assertZeroStorage(page, "Flow 3 after CoinGecko save");

        // Reload /connections and confirm vault persistence + zero plaintext leak
        await page.reload();
        await expect(page.getByTestId("connections-page")).toBeVisible({
          timeout: 15_000,
        });
        await expect(
          page.getByTestId("connection-status-coingecko"),
        ).toContainText(/Podłączone|Connected/i);
        await expect(
          page.getByTestId("connection-key-hint-coingecko"),
        ).toContainText("CG-…XYZW");
        expect(await page.content()).not.toContain(secretCoinGeckoKey);
        await assertZeroStorage(page, "Flow 3 after reload");

        // Delete CoinGecko BYOK key cleanly
        await page.getByTestId("connection-delete-btn-coingecko").click();
        await expect(
          page.getByTestId("connections-delete-dialog"),
        ).toBeVisible();
        const delCgResp = page.waitForResponse(
          (res) =>
            res.url().includes("/api/v1/market-providers/coingecko") &&
            res.request().method() === "DELETE" &&
            res.status() === 200,
        );
        await page.getByTestId("connections-delete-confirm-btn").click();
        await delCgResp;

        await expect(
          page.getByTestId("connections-delete-dialog"),
        ).toHaveCount(0);
        await expect(
          page.getByTestId("connection-status-coingecko"),
        ).toContainText(/Nie skonfigurowane|Not configured/i);
        await expect(
          page.getByTestId("connection-key-hint-coingecko"),
        ).toHaveCount(0);
        // Unconfigured form collapses cleanly after deletion; expanding shows cleared input
        await expect(
          page.getByTestId("connection-configure-btn-coingecko"),
        ).toBeVisible();
        await page.getByTestId("connection-configure-btn-coingecko").click();
        await expect(
          page.getByTestId("connection-key-input-coingecko"),
        ).toHaveValue("");

        // ------------------------------------------------------------------
        // FLOW 4: Batch Valuations (/valuations) private & shared AAPL, Polish decimals,
        //         >50% outlier confirmation reset on edit, reload persistence & /wealth NetWorth recompute
        // ------------------------------------------------------------------
        // Read baseline NetWorth before updating AAPL valuations
        const beforeNetWorth = await page.evaluate(async ({ initialDay }) => {
          const res = await fetch("/api/v1/net-worth/history?view=all", {
            credentials: "include",
            cache: "no-store",
          });
          if (!res.ok) throw new Error(`net-worth failed: ${res.status}`);
          const data = (await res.json()) as {
            days: Array<{
              day: string;
              brokerMinor: string;
              totalMinor: string;
            }>;
          };
          return {
            start: data.days.find((d) => d.day === initialDay) ?? null,
            latest: data.days.at(-1) ?? null,
          };
        }, { initialDay: startDay });
        expect(beforeNetWorth.start).not.toBeNull();
        expect(beforeNetWorth.latest).not.toBeNull();
        // On startDay: 10 priv AAPL * $200 * 4 PLN + 10 shared AAPL * $200 * 4 PLN = 16 000,00 PLN
        expect(beforeNetWorth.start!.brokerMinor).toBe("1600000");
        // On todayDay: weekday has stale-quote gap ("0"); weekend carries forward ("1600000")
        expect(["0", "1600000"]).toContain(beforeNetWorth.latest!.brokerMinor);

        await page.goto(`${baseUrl}/valuations`);
        await expect(page.getByTestId("valuations-page")).toBeVisible({
          timeout: 15_000,
        });
        await expect(
          page.getByTestId("valuations-holdings-card"),
        ).toBeVisible();

        const privAaplKey = "private:equity:XNAS:AAPL:USD";
        const sharedAaplKey = "shared:equity:XNAS:AAPL:USD";
        const missingMicKey = "private:missing_mic:EUNL:EUR";

        const privRow = page.getByTestId(`valuation-row-${privAaplKey}`);
        const sharedRow = page.getByTestId(`valuation-row-${sharedAaplKey}`);
        await expect(privRow).toBeVisible();
        await expect(sharedRow).toBeVisible();
        await expect(privRow).toHaveAttribute("data-visibility", "private");
        await expect(sharedRow).toHaveAttribute("data-visibility", "shared");
        await expect(
          page.getByTestId(`valuation-scope-badge-${privAaplKey}`),
        ).toContainText(/Prywatne|Private/i);
        await expect(
          page.getByTestId(`valuation-scope-badge-${sharedAaplKey}`),
        ).toContainText(/Wspólne|Shared/i);

        // Localized metal display names (zero hardcoded English "Gold (NBP PLN/g)" or raw ISO metal codes)
        const goldPlRow = page.getByTestId("valuation-row-shared:goldPL:XAU:PLN");
        const sharedXagRow = page.getByTestId("valuation-row-shared:metal:XAG:PLN");
        await expect(goldPlRow).toContainText("Cena złota NBP (PLN/g)");
        await expect(goldPlRow).not.toContainText("Gold (NBP PLN/g)");
        await expect(sharedXagRow).toContainText("Srebro (XAG)");

        // Missing-MIC ETF shows calm hint & disabled price input
        await expect(
          page.getByTestId(`valuation-missing-mic-${missingMicKey}`),
        ).toBeVisible();
        await expect(
          page.getByTestId(`valuation-input-${missingMicKey}`),
        ).toBeDisabled();

        // Enter Polish comma decimals triggering >50% outlier warnings vs $200.00 baseline
        const privInput = page.getByTestId(`valuation-input-${privAaplKey}`);
        const sharedInput = page.getByTestId(
          `valuation-input-${sharedAaplKey}`,
        );
        await privInput.fill("412,50");
        await sharedInput.fill("450,00");

        const privOutlierBox = page.getByTestId(
          `valuation-outlier-box-${privAaplKey}`,
        );
        const sharedOutlierBox = page.getByTestId(
          `valuation-outlier-box-${sharedAaplKey}`,
        );
        await expect(privOutlierBox).toBeVisible();
        await expect(sharedOutlierBox).toBeVisible();

        const saveBatchBtn = page.getByTestId("valuations-save-batch-btn");
        await expect(saveBatchBtn).toBeDisabled();

        // Verify editing an outlier draft immediately RESETS its confirmation checkbox
        const privOutlierCheckbox = page.getByTestId(
          `valuation-outlier-confirm-${privAaplKey}`,
        );
        const sharedOutlierCheckbox = page.getByTestId(
          `valuation-outlier-confirm-${sharedAaplKey}`,
        );
        await privOutlierCheckbox.check();
        await expect(privOutlierCheckbox).toBeChecked();

        await privInput.fill("420,00");
        await expect(privOutlierCheckbox).not.toBeChecked();

        // Restore exact 412,50, confirm both outliers, and save batch
        await privInput.fill("412,50");
        await expect(privOutlierCheckbox).not.toBeChecked();
        await privOutlierCheckbox.check();
        await sharedOutlierCheckbox.check();
        await expect(saveBatchBtn).toBeEnabled();

        const batchSaveResp = page.waitForResponse(
          (res) =>
            res.url().includes("/api/v1/valuations/batch") &&
            res.request().method() === "POST" &&
            res.status() === 200,
        );
        await saveBatchBtn.click();
        await batchSaveResp;

        await expect(page.getByTestId("valuations-notice")).toBeVisible();
        await expect(privInput).toHaveValue("");
        await expect(sharedInput).toHaveValue("");

        // Reload /valuations and verify BOTH distinct private & shared rows persisted exact prices
        await page.reload();
        await expect(page.getByTestId("valuations-rows-list")).toBeVisible({
          timeout: 15_000,
        });
        await expect(privRow).toContainText("412,50 USD");
        await expect(sharedRow).toContainText("450,00 USD");
        await assertZeroStorage(page, "Flow 4 after /valuations reload");

        // Navigate to /wealth and assert NetWorth recomputed cleanly across scopes
        await page.goto(`${baseUrl}/wealth`);
        await expect(page.getByTestId("wealth-hub-page")).toBeVisible({
          timeout: 15_000,
        });
        await expect(page.getByTestId("wealth-hub-hero")).toBeVisible();
        // Combined broker = (10 * 412.50 + 10 * 450.00) * 4.00 PLN = 34 500,00 zł
        await expect(
          page.getByTestId("wealth-hub-tile-investments"),
        ).toContainText(/34[\s\u00A0\u202F]500,00/);

        const afterNetWorth = await page.evaluate(async () => {
          const [allRes, mineRes, oursRes] = await Promise.all([
            fetch("/api/v1/net-worth/history?view=all", {
              credentials: "include",
              cache: "no-store",
            }),
            fetch("/api/v1/net-worth/history?view=mine", {
              credentials: "include",
              cache: "no-store",
            }),
            fetch("/api/v1/net-worth/history?view=ours", {
              credentials: "include",
              cache: "no-store",
            }),
          ]);
          const allJson = (await allRes.json()) as {
            days: Array<{ brokerMinor: string; totalMinor: string }>;
          };
          const mineJson = (await mineRes.json()) as {
            days: Array<{ brokerMinor: string; totalMinor: string }>;
          };
          const oursJson = (await oursRes.json()) as {
            days: Array<{ brokerMinor: string; totalMinor: string }>;
          };
          return {
            all: allJson.days.at(-1) ?? null,
            mine: mineJson.days.at(-1) ?? null,
            ours: oursJson.days.at(-1) ?? null,
          };
        });
        expect(afterNetWorth.all?.brokerMinor).toBe("3450000");
        expect(afterNetWorth.mine?.brokerMinor).toBe("1650000");
        expect(afterNetWorth.ours?.brokerMinor).toBe("1800000");
        const expectedBrokerDelta =
          3450000n - BigInt(beforeNetWorth.latest!.brokerMinor);
        expect(expectedBrokerDelta).toBeGreaterThan(0n);
        expect(
          BigInt(afterNetWorth.all!.totalMinor) -
            BigInt(beforeNetWorth.latest!.totalMinor),
        ).toBe(expectedBrokerDelta);

        // Verify Crypto & Metals scope-keyed rendering in view=all (Review Focus #2)
        await page.goto(`${baseUrl}/crypto`);
        await expect(
          page.getByTestId("crypto-price-series-private-bitcoin"),
        ).toBeVisible({ timeout: 15_000 });
        await expect(
          page.getByTestId("crypto-price-series-shared-bitcoin"),
        ).toBeVisible();
        await expect(
          page.getByTestId("crypto-price-series-private-bitcoin"),
        ).toContainText(/320[\s\u00A0\u202F]000/);
        await expect(
          page.getByTestId("crypto-price-series-shared-bitcoin"),
        ).toContainText(/345[\s\u00A0\u202F]000/);

        await page.goto(`${baseUrl}/metals`);
        await expect(page.getByTestId("metals-page")).toBeVisible({
          timeout: 15_000,
        });
        await page.getByTestId("metals-metal-select").click();
        await page.getByRole("option", { name: /Srebro|XAG/i }).click();
        await expect(
          page.getByTestId("metals-series-scope-selector"),
        ).toBeVisible();
        await expect(
          page.getByTestId("metals-series-scope-private"),
        ).toBeVisible();
        await expect(
          page.getByTestId("metals-series-scope-shared"),
        ).toBeVisible();

        // ------------------------------------------------------------------
        // FLOW 6: Visual QA screenshots at 1440×900 & 390×844 in Light & Dark
        //         for /connections, Treso ConnectionGuide, and /valuations
        // ------------------------------------------------------------------
        for (const mode of COLOR_MODES) {
          await setThemeAndColorMode(page, "emerald", mode);

          for (const vp of VIEWPORTS) {
            await page.setViewportSize({
              width: vp.width,
              height: vp.height,
            });

            // 6a. /connections
            await page.goto(`${baseUrl}/connections`);
            await expect(page.getByTestId("connections-page")).toBeVisible({
              timeout: 15_000,
            });
            await expect(
              page.getByTestId("connections-byok-grid"),
            ).toBeVisible();
            await page.evaluate("window.scrollTo(0, 0)");
            await page.waitForTimeout(100);
            await assertCleanLayout(
              page,
              `/connections ${mode} (${vp.name} ${vp.width}x${vp.height})`,
            );
            await shot(page, `connections-${mode}-${vp.name}`, true);

            // 6b. Treso ConnectionGuide drawer (fixed overlay -> viewport screenshot)
            await page
              .getByTestId("connections-guide-btn-enable_banking")
              .click();
            await expect(page.getByTestId("treso-drawer")).toBeVisible();
            await expect(page.getByTestId("treso-drawer")).toHaveAttribute(
              "data-mode",
              "mode-a",
            );
            await expect(
              page.getByTestId("treso-connection-guide"),
            ).toBeVisible();
            await page.waitForTimeout(120);
            await assertCleanLayout(
              page,
              `Treso ConnectionGuide ${mode} (${vp.name} ${vp.width}x${vp.height})`,
            );
            await shot(page, `treso-guide-${mode}-${vp.name}`, false);
            await page.getByTestId("treso-drawer-close").click();
            await expect(page.getByTestId("treso-drawer")).toHaveCount(0);

            // 6c. /valuations
            await page.goto(`${baseUrl}/valuations`);
            await expect(page.getByTestId("valuations-page")).toBeVisible({
              timeout: 15_000,
            });
            await expect(
              page.getByTestId("valuations-rows-list"),
            ).toBeVisible();
            await page.evaluate("window.scrollTo(0, 0)");
            await page.waitForTimeout(100);
            await assertCleanLayout(
              page,
              `/valuations ${mode} (${vp.name} ${vp.width}x${vp.height})`,
            );
            await shot(page, `valuations-${mode}-${vp.name}`, true);
          }
        }

        await assertZeroStorage(page, "Owner final check");
        expect(mockAiCallCount).toBe(0);
        expect(ownerAudit.cspViolations).toEqual([]);
        expect(ownerAudit.consoleErrors).toEqual([]);
        expect(ownerAudit.pageErrors).toEqual([]);
      } finally {
        await ownerCtx.close();
      }

      // ------------------------------------------------------------------
      // FLOW 5: Viewer role read-only /connections and /valuations
      // ------------------------------------------------------------------
      const viewerCtx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        locale: "pl-PL",
      });
      const viewerPage = await viewerCtx.newPage();
      const viewerAudit = attachStrictCollectors(viewerPage);

      try {
        await viewerPage.goto(baseUrl);
        await expect(viewerPage.getByTestId("signin-email")).toBeVisible({
          timeout: 15_000,
        });
        await viewerPage.getByTestId("signin-email").fill(viewerEmail);
        await viewerPage.getByTestId("signin-password").fill(viewerPassword);
        await viewerPage.getByTestId("signin-submit").click();
        await expect(viewerPage.getByTestId("signin-email")).toHaveCount(0, {
          timeout: 15_000,
        });
        viewerAudit.markAuthenticated();

        // Switch viewer's active workspace to the shared Household workspace
        await viewerPage.evaluate(
          async ({ targetWsId }) => {
            const csrfRes = await fetch("/api/security/csrf", {
              credentials: "include",
            });
            const { csrfToken } = (await csrfRes.json()) as {
              csrfToken: string;
            };
            const switchRes = await fetch("/api/v1/workspaces/switch", {
              method: "POST",
              credentials: "include",
              headers: {
                "content-type": "application/json",
                "x-csrf-token": csrfToken,
                "idempotency-key": `w5-viewer-switch-${crypto.randomUUID()}`,
              },
              body: JSON.stringify({ workspaceId: targetWsId }),
            });
            if (!switchRes.ok) {
              throw new Error(`Viewer switch failed: ${switchRes.status}`);
            }
          },
          { targetWsId: householdWorkspaceId },
        );

        // 5a. Viewer /connections is strictly read-only
        await viewerPage.goto(`${baseUrl}/connections`);
        await expect(viewerPage.getByTestId("connections-page")).toBeVisible({
          timeout: 15_000,
        });
        await expect(
          viewerPage.getByTestId("connections-readonly-banner"),
        ).toBeVisible();
        await expect(
          viewerPage.getByTestId("connections-refresh-free-btn"),
        ).toBeDisabled();
        await expect(
          viewerPage.locator('[data-testid^="connection-key-input-"]'),
        ).toHaveCount(0);
        await expect(
          viewerPage.getByTestId("connection-enable-appid-input"),
        ).toHaveCount(0);
        await expect(
          viewerPage.getByTestId("connection-enable-pem-input"),
        ).toHaveCount(0);
        await expect(
          viewerPage.locator('input[type="password"]'),
        ).toHaveCount(0);
        await expect(
          viewerPage.locator('[data-testid^="connection-save-btn-"]'),
        ).toHaveCount(0);
        await expect(
          viewerPage.locator('[data-testid^="connection-delete-btn-"]'),
        ).toHaveCount(0);
        await expect(
          viewerPage.locator('[data-testid^="connection-test-btn-"]'),
        ).toHaveCount(0);
        await assertCleanLayout(viewerPage, "Flow 5 Viewer /connections");

        // 5b. Viewer /valuations is strictly read-only & never sees owner's private holdings
        await viewerPage.goto(`${baseUrl}/valuations`);
        await expect(viewerPage.getByTestId("valuations-page")).toBeVisible({
          timeout: 15_000,
        });
        await expect(
          viewerPage.getByTestId("valuations-readonly-badge"),
        ).toBeVisible();
        await expect(
          viewerPage.getByTestId("valuations-readonly-banner"),
        ).toBeVisible();
        await expect(
          viewerPage.getByTestId("valuations-refresh-free-btn"),
        ).toBeDisabled();
        await expect(
          viewerPage.getByTestId("valuations-save-batch-btn"),
        ).toHaveCount(0);
        await expect(
          viewerPage.getByTestId("valuations-import-csv-btn"),
        ).toHaveCount(0);
        await expect(
          viewerPage.getByTestId("valuations-date-input"),
        ).toHaveCount(0);
        await expect(
          viewerPage.locator('[data-testid^="valuation-input-"]'),
        ).toHaveCount(0);

        // Shared AAPL row is visible with $450,00; owner's private AAPL row is hidden by RLS!
        await expect(
          viewerPage.getByTestId("valuation-row-shared:equity:XNAS:AAPL:USD"),
        ).toBeVisible();
        await expect(
          viewerPage.getByTestId("valuation-row-shared:equity:XNAS:AAPL:USD"),
        ).toContainText("450,00 USD");
        await expect(
          viewerPage.getByTestId("valuation-row-private:equity:XNAS:AAPL:USD"),
        ).toHaveCount(0);

        await assertCleanLayout(viewerPage, "Flow 5 Viewer /valuations");
        await assertZeroStorage(viewerPage, "Flow 5 Viewer final check");

        expect(viewerAudit.cspViolations).toEqual([]);
        expect(viewerAudit.consoleErrors).toEqual([]);
        expect(viewerAudit.pageErrors).toEqual([]);
      } finally {
        await viewerCtx.close();
      }
    });
  },
);
