import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { createDiskStorageBackend } from "../../apps/api/src/documents/store.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import type { Day } from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import { createOfflineMockAgent } from "../../packages/providers/src/fx.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const RAW_UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const RAW_I18N_KEY_RE =
  /\b(tresoWorkbench|tresoAction|tresoProposal|tresoChat|treso|archive|quickEntry|assistant|nav|accounts|common|states|modules)\.[a-zA-Z0-9_.-]+\b/;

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

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Generates a real, static 8-bit RGB PNG buffer with valid IHDR/IDAT/IEND chunks
 * that passes both sharp/libvips sanitization and browser <img> decoding.
 */
function createValidStaticPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): Buffer {
  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: Truecolour RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter type 0 (None)
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = (rgb[0] + ((x + y) % 17)) & 0xff;
      raw[px + 1] = rgb[1];
      raw[px + 2] = rgb[2];
    }
  }

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function countFilesRecursively(dir: string): Promise<number> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await countFilesRecursively(fullPath);
    } else if (entry.isFile()) {
      total += 1;
    }
  }
  return total;
}

interface StrictPageAudit {
  readonly cspViolations: string[];
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  readonly assistantQueryRequests: string[];
  readonly markAuthenticated: () => void;
  readonly assertClean: (label: string) => Promise<void>;
}

async function attachStrictAudit(page: Page): Promise<StrictPageAudit> {
  const cspViolations: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const assistantQueryRequests: string[] = [];
  let authenticated = false;

  // Capture DOM-level CSP securitypolicyviolation events in addition to console errors
  await page.addInitScript(() => {
    const g = globalThis as unknown as {
      __tresoCspViolations?: Array<{
        directive: string;
        blockedURI: string;
        sourceFile: string;
      }>;
      document: {
        addEventListener: (
          type: string,
          listener: (ev: {
            effectiveDirective?: string;
            violatedDirective?: string;
            blockedURI?: string;
            sourceFile?: string;
          }) => void,
        ) => void;
      };
    };
    g.__tresoCspViolations = [];
    g.document.addEventListener("securitypolicyviolation", (ev) => {
      g.__tresoCspViolations?.push({
        directive: ev.effectiveDirective ?? ev.violatedDirective ?? "unknown",
        blockedURI: ev.blockedURI ?? "",
        sourceFile: ev.sourceFile ?? "",
      });
    });
  });

  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("request", (req) => {
    const url = req.url();
    if (url.includes("/api/v1/assistant/query")) {
      assistantQueryRequests.push(`${req.method()} ${url}`);
    }
  });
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
    assistantQueryRequests,
    markAuthenticated: () => {
      authenticated = true;
    },
    assertClean: async (label: string) => {
      const domViolations = await page.evaluate(() => {
        const g = globalThis as unknown as {
          __tresoCspViolations?: Array<{
            directive: string;
            blockedURI: string;
            sourceFile: string;
          }>;
        };
        return Array.isArray(g.__tresoCspViolations)
          ? g.__tresoCspViolations
          : [];
      });
      expect(
        [
          ...cspViolations,
          ...domViolations.map(
            (v) => `${v.directive} :: ${v.blockedURI} (${v.sourceFile})`,
          ),
        ],
        `Expected zero CSP violations across ALL directives in ${label}`,
      ).toEqual([]);
      expect(consoleErrors, `Expected zero console errors in ${label}`).toEqual(
        [],
      );
      expect(
        pageErrors,
        `Expected zero uncaught page errors in ${label}`,
      ).toEqual([]);
      expect(
        assistantQueryRequests,
        `Expected zero /api/v1/assistant/query calls in Mode A (${label})`,
      ).toEqual([]);
    },
  };
}

async function assertZeroStorage(page: Page, label: string): Promise<void> {
  const counts = await page.evaluate(() => {
    const win = globalThis as unknown as {
      localStorage: { length: number };
      sessionStorage: { length: number };
    };
    return {
      ls: win.localStorage.length,
      ss: win.sessionStorage.length,
    };
  });
  expect(
    counts,
    `Expected zero localStorage/sessionStorage in ${label}`,
  ).toEqual({ ls: 0, ss: 0 });
}

async function assertCleanLayout(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => {
    const win = globalThis as unknown as {
      innerWidth: number;
      document: {
        documentElement: {
          scrollWidth: number;
          clientWidth: number;
        };
      };
    };
    return {
      scrollWidth: win.document.documentElement.scrollWidth,
      innerWidth: win.innerWidth,
      clientWidth: win.document.documentElement.clientWidth,
    };
  });
  expect(
    metrics.scrollWidth,
    `Horizontal overflow in ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth);
  expect(
    metrics.scrollWidth,
    `Horizontal overflow in ${label}: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
  ).toBeLessThanOrEqual(metrics.clientWidth);

  const bodyText = await page.locator("body").innerText();
  expect(bodyText, `Raw translation key leaked in ${label}`).not.toMatch(
    RAW_I18N_KEY_RE,
  );
}

async function assertDrawerNoHorizontalClipping(
  page: Page,
  drawer: Locator,
  card: Locator,
  label: string,
): Promise<void> {
  await expect(drawer).toBeVisible();
  await expect(card).toBeVisible();

  const metrics = await page.evaluate(() => {
    type ElLike = {
      scrollWidth: number;
      clientWidth: number;
      getBoundingClientRect: () => { left: number; right: number };
    };
    const win = globalThis as unknown as {
      innerWidth: number;
      document: {
        documentElement: { scrollWidth: number };
        querySelector: (sel: string) => ElLike | null;
      };
    };
    const drawerEl = win.document.querySelector('[data-testid="treso-drawer"]');
    const cardEl = win.document.querySelector(
      '[data-testid^="proposal-card-"][data-status="pending"]',
    );
    if (!drawerEl || !cardEl) {
      throw new Error("Expected treso-drawer and pending proposal-card in DOM");
    }
    const drawerRect = drawerEl.getBoundingClientRect();
    const cardRect = cardEl.getBoundingClientRect();
    return {
      viewportWidth: win.innerWidth,
      docScrollWidth: win.document.documentElement.scrollWidth,
      drawerScrollWidth: drawerEl.scrollWidth,
      drawerClientWidth: drawerEl.clientWidth,
      drawerLeft: drawerRect.left,
      drawerRight: drawerRect.right,
      cardScrollWidth: cardEl.scrollWidth,
      cardClientWidth: cardEl.clientWidth,
      cardLeft: cardRect.left,
      cardRight: cardRect.right,
    };
  });

  expect(
    metrics.docScrollWidth,
    `Document horizontal overflow in ${label}`,
  ).toBeLessThanOrEqual(metrics.viewportWidth);
  expect(
    metrics.drawerScrollWidth,
    `Drawer internal horizontal overflow in ${label}`,
  ).toBeLessThanOrEqual(metrics.drawerClientWidth + 1);
  expect(
    metrics.drawerLeft,
    `Drawer left edge clipped in ${label}`,
  ).toBeGreaterThanOrEqual(-1);
  expect(
    metrics.drawerRight,
    `Drawer right edge overflows viewport in ${label}`,
  ).toBeLessThanOrEqual(metrics.viewportWidth + 1);
  expect(
    metrics.cardScrollWidth,
    `Proposal card internal horizontal overflow in ${label}`,
  ).toBeLessThanOrEqual(metrics.cardClientWidth + 1);
  expect(
    metrics.cardLeft,
    `Proposal card left edge clipped by drawer in ${label}`,
  ).toBeGreaterThanOrEqual(metrics.drawerLeft - 1);
  expect(
    metrics.cardRight,
    `Proposal card right edge clipped by drawer in ${label}`,
  ).toBeLessThanOrEqual(metrics.drawerRight + 1);
}

async function signInWithPassword(
  page: Page,
  baseUrl: string,
  email: string,
  password: string,
  audit: StrictPageAudit,
): Promise<void> {
  await page.goto(baseUrl);
  await page.getByTestId("tab-signin").click();
  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(password);
  await page.getByTestId("signin-submit").click();
  await expect(page.getByTestId("dashboard-view")).toBeVisible({
    timeout: 20_000,
  });
  audit.markAuthenticated();
}

test.describe.serial(
  "Treso Wave 1 · Hybrid Mode A Local Workbench, Receipt-in-Chat (Mobile 390px) & Instant 0-LLM Report",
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
    let baseUrl: string;
    let tmpDir: string;
    let docsDir: string;
    let todayDay: Day;

    const ownerEmail = `treso-w1-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const ownerPassword = "TresoWave1!2026";

    test.beforeAll(async () => {
      test.setTimeout(90_000);
      todayDay = getTodayWarsawIso();

      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "tresorium-treso-w1-e2e-"),
      );
      docsDir = path.join(tmpDir, "docs");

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
        documentStorage: createDiskStorageBackend(docsDir),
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
      const cleanupErrors: unknown[] = [];
      const runCleanup = async (
        label: string,
        fn: () => Promise<void> | void,
      ) => {
        try {
          await fn();
        } catch (err) {
          cleanupErrors.push(
            new Error(`Teardown step "${label}" failed`, { cause: err }),
          );
        }
      };

      await runCleanup("app.close", async () => {
        await app?.close();
      });
      await runCleanup("mockAgent.close", async () => {
        await mockAgent?.close();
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

    test("Scenario 1 (Desktop 1440×900): Mode A local command, deterministic impact above rationale, inline edit & confirm persisted on /transactions", async ({
      browser,
    }) => {
      test.setTimeout(90_000);
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        locale: "pl-PL",
      });
      const page = await context.newPage();
      const audit = await attachStrictAudit(page);

      try {
        // 1. Sign up & complete PL onboarding
        await page.goto(baseUrl);
        await page.getByTestId("tab-signup").click();
        await page.getByTestId("signup-name").fill("Mariusz Żurek");
        await page.getByTestId("signup-email").fill(ownerEmail);
        await page.getByTestId("signup-password").fill(ownerPassword);
        await page.getByTestId("signup-submit").click();
        await expect(page.getByTestId("onboarding-form")).toBeVisible({
          timeout: 20_000,
        });
        audit.markAuthenticated();

        await page.getByTestId("onboarding-lang-pl").click();
        await expect(page.locator("html")).toHaveAttribute("lang", "pl");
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

        // 2. Explicitly ensure ai_assistant is OFF and seed checking account + expense categories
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
              "idempotency-key": `treso-w1-seed-${crypto.randomUUID()}`,
            });

            const prefRes = await fetch("/api/v1/preferences", {
              method: "PUT",
              credentials: "include",
              headers: headers(),
              body: JSON.stringify({
                locale: "pl",
                theme: "emerald",
                colorMode: "light",
              }),
            });
            if (!prefRes.ok) {
              throw new Error(`Set preferences failed: ${prefRes.status}`);
            }

            const modRes = await fetch("/api/v1/modules", {
              method: "PUT",
              credentials: "include",
              headers: headers(),
              body: JSON.stringify({
                enabledModules: [],
              }),
            });
            if (!modRes.ok) {
              throw new Error(`Disable ai_assistant failed: ${modRes.status}`);
            }

            const accRes = await fetch("/api/v1/accounts", {
              method: "POST",
              credentials: "include",
              headers: headers(),
              body: JSON.stringify({
                name: "mBank eKonto",
                kind: "checking",
                currency: "PLN",
                visibility: "private",
                openingBalanceMinor: "1000000",
                openingBalanceOn: initialDay,
                openingState: "known",
              }),
            });
            if (!accRes.ok) {
              throw new Error(`Create account failed: ${accRes.status}`);
            }

            for (const catName of ["Zakupy spożywcze", "Zdrowie"] as const) {
              const catRes = await fetch("/api/v1/categories", {
                method: "POST",
                credentials: "include",
                headers: headers(),
                body: JSON.stringify({
                  name: catName,
                  kind: "expense",
                  visibility: "private",
                }),
              });
              if (!catRes.ok) {
                throw new Error(
                  `Create category ${catName} failed: ${catRes.status}`,
                );
              }
            }
          },
          { initialDay: todayDay },
        );

        // Reload so active workspace state & accounts/categories reflect fresh seed
        await page.goto(baseUrl);
        await expect(page.getByTestId("dashboard-view")).toBeVisible({
          timeout: 15_000,
        });
        await assertCleanLayout(page, "desktop-dashboard-before-treso");

        // 3. Open Treso Drawer in Mode A (ai_assistant OFF)
        await page.getByTestId("sidebar-treso-pill").click();
        const drawer = page.getByTestId("treso-drawer");
        await expect(drawer).toBeVisible();
        await expect(drawer).toHaveAttribute("data-mode", "mode-a");
        await expect(page.getByTestId("treso-local-workbench")).toBeVisible();
        await expect(page.getByTestId("treso-upgrade-card")).toBeVisible();

        // 4. Submit local deterministic command "48,20 Biedronka"
        await page.getByTestId("treso-command-input").fill("48,20 Biedronka");
        await page.getByTestId("treso-command-submit").click();

        const pendingCard = drawer.locator(
          '[data-testid^="proposal-card-"][data-proposal-kind="propose_transaction"][data-status="pending"]',
        );
        await expect(pendingCard).toBeVisible({ timeout: 10_000 });

        // 5. Verify OWASP ASI09 deterministic impact renders strictly ABOVE rationale with zero raw UUIDs
        const impactEl = pendingCard.getByTestId(
          "proposal-deterministic-impact",
        );
        const rationaleEl = pendingCard.getByTestId("proposal-rationale");
        await expect(impactEl).toBeVisible();
        await expect(rationaleEl).toBeVisible();

        const impactText = await impactEl.innerText();
        expect(impactText).toMatch(/48,20/);
        expect(impactText).not.toMatch(RAW_UUID_RE);

        const cardText = await pendingCard.innerText();
        expect(cardText, "Proposal card must never expose raw UUIDs").not.toMatch(
          RAW_UUID_RE,
        );

        const impactBox = await impactEl.boundingBox();
        const rationaleBox = await rationaleEl.boundingBox();
        expect(impactBox).not.toBeNull();
        expect(rationaleBox).not.toBeNull();
        expect(
          impactBox!.y + impactBox!.height,
          "proposal-deterministic-impact must render visually above proposal-rationale",
        ).toBeLessThanOrEqual(rationaleBox!.y + 2);

        const impactPrecedesInDom = await pendingCard.evaluate((cardEl) => {
          type NodeLike = {
            compareDocumentPosition: (other: NodeLike) => number;
          };
          type ContainerLike = {
            querySelector: (sel: string) => NodeLike | null;
          };
          const container = cardEl as unknown as ContainerLike;
          const impact = container.querySelector(
            '[data-testid="proposal-deterministic-impact"]',
          );
          const rationale = container.querySelector(
            '[data-testid="proposal-rationale"]',
          );
          if (!impact || !rationale) return false;
          return Boolean(impact.compareDocumentPosition(rationale) & 4);
        });
        expect(impactPrecedesInDom).toBe(true);

        // 6. Edit payee AND category inline on the ActionPreviewCard
        const payeeInput = pendingCard.getByTestId("proposal-input-payee");
        await expect(payeeInput).toHaveValue("Biedronka");
        await payeeInput.fill("Biedronka Mokotów");
        await expect(payeeInput).toHaveValue("Biedronka Mokotów");

        await pendingCard.getByTestId("proposal-select-category").click();
        await page
          .getByRole("option", { name: "Zakupy spożywcze", exact: true })
          .click();
        await expect(
          pendingCard.getByTestId("proposal-select-category"),
        ).toContainText("Zakupy spożywcze");

        // 7. Click Confirm -> wait for approved state -> navigate to /transactions
        await pendingCard.getByTestId("proposal-confirm-btn").click();
        const approvedCard = drawer.locator(
          '[data-testid^="proposal-card-"][data-proposal-kind="propose_transaction"][data-status="approved"]',
        );
        await expect(approvedCard).toBeVisible({ timeout: 10_000 });
        await expect(
          approvedCard.locator('[data-testid^="proposal-approved-banner-"]'),
        ).toBeVisible();

        await approvedCard.getByTestId("proposal-review-link").click();
        await expect(page).toHaveURL(/\/transactions/);
        await expect(page.getByTestId("quick-entry-view")).toBeVisible({
          timeout: 15_000,
        });

        const txRows = page.locator('[data-testid^="transaction-row-"]');
        await expect(txRows).toHaveCount(1, { timeout: 10_000 });
        await expect(txRows.first()).toContainText("Biedronka Mokotów");
        await expect(txRows.first()).toContainText("Zakupy spożywcze");
        await expect(txRows.first()).toContainText(/-48,20\s*zł/);

        await assertCleanLayout(page, "desktop-transactions-after-confirm");
        await assertZeroStorage(page, "desktop-scenario-1");
        await audit.assertClean("desktop-scenario-1");
      } finally {
        await context.close();
      }
    });

    test("Scenario 2 (Mobile 390×844): Receipt-in-chat PNG staging (data: URL, 0 overflow, hidden from /archive while pending), confirm & reject cleanup", async ({
      browser,
    }) => {
      test.setTimeout(120_000);
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        locale: "pl-PL",
      });
      const page = await context.newPage();
      const audit = await attachStrictAudit(page);

      const receiptPng1 = createValidStaticPng(48, 64, [24, 150, 96]);
      const receiptPng2 = createValidStaticPng(48, 64, [180, 64, 48]);

      try {
        await signInWithPassword(page, baseUrl, ownerEmail, ownerPassword, audit);

        // Enable receipts_invoices while keeping ai_assistant strictly OFF
        await page.evaluate(async () => {
          const csrfRes = await fetch("/api/security/csrf", {
            credentials: "include",
          });
          const { csrfToken } = (await csrfRes.json()) as {
            csrfToken: string;
          };
          const modRes = await fetch("/api/v1/modules", {
            method: "PUT",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": `treso-w1-receipts-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              enabledModules: ["receipts_invoices"],
            }),
          });
          if (!modRes.ok) {
            throw new Error(
              `Enable receipts_invoices failed: ${modRes.status}`,
            );
          }
        });

        await page.goto(baseUrl);
        await expect(page.getByTestId("dashboard-view")).toBeVisible({
          timeout: 15_000,
        });

        // 1. Open Treso Drawer on Mobile 390×844 via header trigger
        await page.getByTestId("header-treso-trigger").click();
        const drawer = page.getByTestId("treso-drawer");
        await expect(drawer).toBeVisible();
        await expect(drawer).toHaveAttribute("data-mode", "mode-a");
        await expect(page.getByTestId("treso-local-workbench")).toBeVisible();
        await expect(
          page.getByTestId("treso-receipt-attach-btn"),
        ).toBeEnabled({ timeout: 10_000 });

        // 2. Attach real static PNG #1 via treso-receipt-input
        await page.getByTestId("treso-receipt-input").setInputFiles({
          name: "paragon-apteka.png",
          mimeType: "image/png",
          buffer: receiptPng1,
        });

        const pendingReceiptCard = drawer.locator(
          '[data-testid^="proposal-card-"][data-proposal-kind="propose_receipt_commit"][data-status="pending"]',
        );
        await expect(pendingReceiptCard).toBeVisible({ timeout: 15_000 });

        // 3. Verify CSP-safe data: URL thumbnail (NEVER blob:) & valid decoded image
        const thumb = pendingReceiptCard.getByTestId("receipt-thumbnail");
        await expect(thumb).toBeVisible();
        const thumbInfo = await thumb.evaluate((img) => {
          const el = img as unknown as {
            src: string;
            complete: boolean;
            naturalWidth: number;
          };
          return {
            src: el.src,
            complete: el.complete,
            naturalWidth: el.naturalWidth,
          };
        });
        expect(thumbInfo.src.startsWith("data:image/")).toBe(true);
        expect(thumbInfo.src.startsWith("blob:")).toBe(false);
        expect(thumbInfo.complete).toBe(true);
        expect(thumbInfo.naturalWidth).toBeGreaterThan(0);

        // Verify zero raw UUIDs & zero horizontal overflow at 390×844 (page + drawer + card)
        const pendingCardText = await pendingReceiptCard.innerText();
        expect(pendingCardText).not.toMatch(RAW_UUID_RE);
        await assertDrawerNoHorizontalClipping(
          page,
          drawer,
          pendingReceiptCard,
          "mobile-390-staged-receipt-card",
        );

        // 4. Verify staged file is NOT listed in GET /api/v1/documents OR /archive UI while pending
        const docsWhilePending = await page.evaluate(async () => {
          const res = await fetch("/api/v1/documents?view=all", {
            credentials: "include",
            cache: "no-store",
          });
          if (!res.ok) {
            throw new Error(`GET /api/v1/documents failed: ${res.status}`);
          }
          const json = (await res.json()) as { documents: unknown[] };
          return json.documents;
        });
        expect(docsWhilePending).toHaveLength(0);

        const dbPendingCounts = await adminPool.query<{
          committed: number;
          staged: number;
        }>(
          `SELECT
             COUNT(*) FILTER (WHERE staging_state = 'committed' AND status = 'ready' AND deleted_at IS NULL)::int AS committed,
             COUNT(*) FILTER (WHERE staging_state = 'staged' AND status = 'ready' AND deleted_at IS NULL)::int AS staged
           FROM public.documents`,
        );
        expect(dbPendingCounts.rows[0]).toEqual({ committed: 0, staged: 1 });

        // Visit /archive while staged proposal is pending -> must show empty state!
        await page.getByTestId("treso-drawer-close").click();
        await expect(drawer).toHaveCount(0);
        await page.goto(`${baseUrl}/archive`);
        await expect(page.getByTestId("archive-screen")).toBeVisible({
          timeout: 15_000,
        });
        await expect(page.getByTestId("archive-empty-state")).toBeVisible({
          timeout: 10_000,
        });
        await expect(page.locator('[data-testid^="archive-hit-"]')).toHaveCount(
          0,
        );

        // 5. Reopen Treso on mobile: persisted pending receipt card reloads thumbnail via ticket+download as data: URL!
        await page.getByTestId("header-treso-trigger").click();
        await expect(drawer).toBeVisible();
        await expect(pendingReceiptCard).toBeVisible({ timeout: 15_000 });
        const reloadedThumb =
          pendingReceiptCard.getByTestId("receipt-thumbnail");
        await expect(reloadedThumb).toBeVisible({ timeout: 15_000 });
        await expect
          .poll(
            () =>
              reloadedThumb.evaluate((img) => {
                const el = img as unknown as {
                  src: string;
                  complete: boolean;
                  naturalWidth: number;
                };
                return {
                  isDataImage: el.src.startsWith("data:image/"),
                  isBlob: el.src.startsWith("blob:"),
                  complete: el.complete,
                  naturalWidth: el.naturalWidth,
                };
              }),
            { timeout: 10_000 },
          )
          .toMatchObject({
            isDataImage: true,
            isBlob: false,
            complete: true,
          });
        const reloadedNaturalWidth = await reloadedThumb.evaluate(
          (img) => (img as unknown as { naturalWidth: number }).naturalWidth,
        );
        expect(reloadedNaturalWidth).toBeGreaterThan(0);

        await assertDrawerNoHorizontalClipping(
          page,
          drawer,
          pendingReceiptCard,
          "mobile-390-reloaded-staged-receipt-card",
        );

        // 6. Confirm in create_transaction mode with vendor, amount & category
        await pendingReceiptCard
          .getByTestId("receipt-commit-mode-create_transaction")
          .click();
        await expect(
          pendingReceiptCard.getByTestId(
            "receipt-commit-mode-create_transaction",
          ),
        ).toHaveAttribute("aria-pressed", "true");

        await pendingReceiptCard
          .getByTestId("proposal-input-vendor")
          .fill("Apteka Zdrowie");
        await pendingReceiptCard
          .getByTestId("proposal-input-total")
          .fill("37,50");

        const accountTrigger = pendingReceiptCard.getByTestId(
          "proposal-select-account",
        );
        const currentAccountText = await accountTrigger.innerText();
        if (!currentAccountText.includes("mBank eKonto")) {
          await accountTrigger.click();
          await page.getByRole("option", { name: /mBank eKonto/ }).click();
        }

        await pendingReceiptCard
          .getByTestId("proposal-select-category")
          .click();
        await page
          .getByRole("option", { name: "Zdrowie", exact: true })
          .click();

        await pendingReceiptCard.getByTestId("proposal-confirm-btn").click();
        const approvedReceiptCard = drawer.locator(
          '[data-testid^="proposal-card-"][data-proposal-kind="propose_receipt_commit"][data-status="approved"]',
        );
        await expect(approvedReceiptCard).toBeVisible({ timeout: 15_000 });
        await expect(
          approvedReceiptCard.locator(
            '[data-testid^="proposal-approved-banner-"]',
          ),
        ).toBeVisible();

        // 7. Verify BOTH archive document AND ledger transaction now exist
        const docsAfterConfirm = await page.evaluate(async () => {
          const res = await fetch("/api/v1/documents?view=all", {
            credentials: "include",
            cache: "no-store",
          });
          if (!res.ok) {
            throw new Error(`GET /api/v1/documents failed: ${res.status}`);
          }
          const json = (await res.json()) as {
            documents: Array<{
              id: string;
              vendorName: string | null;
              totalMinor: string | null;
            }>;
          };
          return json.documents;
        });
        expect(docsAfterConfirm).toHaveLength(1);
        expect(docsAfterConfirm[0]?.vendorName).toBe("Apteka Zdrowie");
        expect(docsAfterConfirm[0]?.totalMinor).toBe("3750");

        await page.getByTestId("treso-drawer-close").click();
        await expect(drawer).toHaveCount(0);

        await page.goto(`${baseUrl}/archive`);
        await expect(page.getByTestId("archive-screen")).toBeVisible({
          timeout: 15_000,
        });
        const archiveHits = page.locator('[data-testid^="archive-hit-"]');
        await expect(archiveHits).toHaveCount(1, { timeout: 10_000 });
        await expect(archiveHits.first()).toContainText("Apteka Zdrowie");
        await expect(archiveHits.first()).toContainText(/37,50/);
        await assertCleanLayout(page, "mobile-390-archive-after-confirm");

        await page.goto(`${baseUrl}/transactions`);
        await expect(page.getByTestId("quick-entry-view")).toBeVisible({
          timeout: 15_000,
        });
        const txRows = page.locator('[data-testid^="transaction-row-"]');
        await expect(txRows).toHaveCount(2, { timeout: 10_000 });
        const receiptTxRow = txRows.filter({ hasText: "Apteka Zdrowie" });
        await expect(receiptTxRow).toHaveCount(1);
        await expect(receiptTxRow.first()).toContainText("Zdrowie");
        await expect(receiptTxRow.first()).toContainText(/-37,50\s*zł/);

        const dbCountsAfterConfirm = await adminPool.query<{
          activeTotal: number;
          committed: number;
          staged: number;
        }>(
          `SELECT
             COUNT(*) FILTER (WHERE status <> 'deleted' AND deleted_at IS NULL)::int AS "activeTotal",
             COUNT(*) FILTER (WHERE staging_state = 'committed' AND status = 'ready' AND deleted_at IS NULL)::int AS committed,
             COUNT(*) FILTER (WHERE staging_state = 'staged' AND status = 'ready' AND deleted_at IS NULL)::int AS staged
           FROM public.documents`,
        );
        expect(dbCountsAfterConfirm.rows[0]).toEqual({
          activeTotal: 1,
          committed: 1,
          staged: 0,
        });
        const blobCountAfterConfirm = await countFilesRecursively(docsDir);
        expect(blobCountAfterConfirm).toBe(1);

        // 8. Attach a 2nd real PNG image -> Reject -> verify archive, DB & storage cleanup
        await page.getByTestId("header-treso-trigger").click();
        await expect(drawer).toBeVisible();
        await expect(
          page.getByTestId("treso-receipt-attach-btn"),
        ).toBeEnabled({ timeout: 10_000 });
        await page.getByTestId("treso-receipt-input").setInputFiles({
          name: "paragon-do-odrzucenia.png",
          mimeType: "image/png",
          buffer: receiptPng2,
        });

        const secondPendingCard = drawer.locator(
          '[data-testid^="proposal-card-"][data-proposal-kind="propose_receipt_commit"][data-status="pending"]',
        );
        await expect(secondPendingCard).toBeVisible({ timeout: 15_000 });
        const secondThumb = secondPendingCard.getByTestId("receipt-thumbnail");
        await expect(secondThumb).toBeVisible();
        await expect
          .poll(
            () =>
              secondThumb.evaluate((img) => {
                const el = img as unknown as {
                  src: string;
                  complete: boolean;
                  naturalWidth: number;
                };
                return {
                  isDataImage: el.src.startsWith("data:image/"),
                  isBlob: el.src.startsWith("blob:"),
                  complete: el.complete,
                  naturalWidth: el.naturalWidth,
                };
              }),
            { timeout: 10_000 },
          )
          .toMatchObject({
            isDataImage: true,
            isBlob: false,
            complete: true,
          });
        const secondNaturalWidth = await secondThumb.evaluate(
          (img) => (img as unknown as { naturalWidth: number }).naturalWidth,
        );
        expect(secondNaturalWidth).toBeGreaterThan(0);

        await secondPendingCard.getByTestId("proposal-reject-btn").click();
        const rejectedCard = drawer.locator(
          '[data-testid^="proposal-card-"][data-proposal-kind="propose_receipt_commit"][data-status="rejected"]',
        );
        await expect(rejectedCard).toBeVisible({ timeout: 15_000 });
        await expect(
          rejectedCard.locator('[data-testid^="proposal-rejected-banner-"]'),
        ).toBeVisible();

        // Verify GET /api/v1/documents, DB counts, disk storage & /archive UI are completely unchanged
        const docsAfterReject = await page.evaluate(async () => {
          const res = await fetch("/api/v1/documents?view=all", {
            credentials: "include",
            cache: "no-store",
          });
          if (!res.ok) {
            throw new Error(`GET /api/v1/documents failed: ${res.status}`);
          }
          const json = (await res.json()) as { documents: unknown[] };
          return json.documents;
        });
        expect(docsAfterReject).toHaveLength(1);

        const dbCountsAfterReject = await adminPool.query<{
          activeTotal: number;
          committed: number;
          staged: number;
          deleted: number;
        }>(
          `SELECT
             COUNT(*) FILTER (WHERE status <> 'deleted' AND deleted_at IS NULL)::int AS "activeTotal",
             COUNT(*) FILTER (WHERE staging_state = 'committed' AND status = 'ready' AND deleted_at IS NULL)::int AS committed,
             COUNT(*) FILTER (WHERE staging_state = 'staged' AND status = 'ready' AND deleted_at IS NULL)::int AS staged,
             COUNT(*) FILTER (WHERE status = 'deleted' AND deleted_at IS NOT NULL)::int AS deleted
           FROM public.documents`,
        );
        expect(dbCountsAfterReject.rows[0]).toEqual({
          activeTotal: 1,
          committed: 1,
          staged: 0,
          deleted: 1,
        });

        await expect
          .poll(() => countFilesRecursively(docsDir), { timeout: 5_000 })
          .toBe(blobCountAfterConfirm);

        await page.getByTestId("treso-drawer-close").click();
        await page.goto(`${baseUrl}/archive`);
        await expect(page.getByTestId("archive-screen")).toBeVisible({
          timeout: 15_000,
        });
        await expect(
          page.locator('[data-testid^="archive-hit-"]'),
        ).toHaveCount(1, { timeout: 10_000 });

        await assertCleanLayout(page, "mobile-390-archive-after-reject");
        await assertZeroStorage(page, "mobile-scenario-2");
        await audit.assertClean("mobile-scenario-2");
      } finally {
        await context.close();
      }
    });

    test("Scenario 3 (Mode A Instant Report Chip): monthly spending summary renders immediately with real persisted numbers and ZERO /api/v1/assistant/query calls", async ({
      browser,
    }) => {
      test.setTimeout(90_000);
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        locale: "pl-PL",
      });
      const page = await context.newPage();
      const audit = await attachStrictAudit(page);

      try {
        await signInWithPassword(page, baseUrl, ownerEmail, ownerPassword, audit);

        // Confirm ai_assistant is strictly OFF in this workspace
        const enabledModules = await page.evaluate(async () => {
          const res = await fetch("/api/v1/modules", {
            credentials: "include",
            cache: "no-store",
          });
          if (!res.ok) {
            throw new Error(`GET /api/v1/modules failed: ${res.status}`);
          }
          const json = (await res.json()) as { enabledModules: string[] };
          return json.enabledModules;
        });
        expect(enabledModules).not.toContain("ai_assistant");

        // Open Treso drawer in Mode A and click the monthly spending summary chip
        await page.getByTestId("sidebar-treso-pill").click();
        const drawer = page.getByTestId("treso-drawer");
        await expect(drawer).toBeVisible();
        await expect(drawer).toHaveAttribute("data-mode", "mode-a");
        await expect(page.getByTestId("treso-local-workbench")).toBeVisible();

        const reportChip = page.getByTestId(
          "treso-quick-action-report_spending",
        );
        await expect(reportChip).toBeVisible();
        await reportChip.click();

        const reportCard = page.getByTestId("treso-report-card");
        await expect(reportCard).toBeVisible({ timeout: 10_000 });
        await expect(reportCard).toHaveAttribute(
          "data-report-tool",
          "get_spending_breakdown",
        );

        // Real persisted sum: 48,20 (Biedronka Mokotów) + 37,50 (Apteka Zdrowie) = 85,70 zł
        const reportText = await reportCard.innerText();
        expect(
          reportText,
          "Instant report card must show real formatted numbers, never placeholder dashes",
        ).not.toContain("—");
        expect(reportText).not.toMatch(RAW_UUID_RE);
        expect(reportText).toMatch(/85,70\s*zł/);
        expect(reportText).toMatch(/0,00\s*zł/);
        expect(reportText).toContain("Zakupy spożywcze");
        expect(reportText).toMatch(/48,20\s*zł/);
        expect(reportText).toContain("Zdrowie");
        expect(reportText).toMatch(/37,50\s*zł/);

        await assertCleanLayout(page, "desktop-instant-report-card");
        await assertZeroStorage(page, "desktop-scenario-3");
        await audit.assertClean("desktop-scenario-3");
      } finally {
        await context.close();
      }
    });

    test("Scenario 4 (Wave T1 E2E): Privacy Mode reveal gate & blind-confirm block, live deterministic summary sync, ContextGuideStrip, and Retirement Guide intent (0 financial/AI calls)", async ({
      browser,
    }) => {
      test.setTimeout(90_000);
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        locale: "pl-PL",
      });
      const page = await context.newPage();
      const audit = await attachStrictAudit(page);

      try {
        await signInWithPassword(page, baseUrl, ownerEmail, ownerPassword, audit);

        // Enable receipts_invoices + investments_net_worth (required for /retirement) while keeping ai_assistant strictly OFF
        await page.evaluate(async () => {
          const csrfRes = await fetch("/api/security/csrf", {
            credentials: "include",
          });
          const { csrfToken } = (await csrfRes.json()) as {
            csrfToken: string;
          };
          const modRes = await fetch("/api/v1/modules", {
            method: "PUT",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": `treso-w1-t1-mods-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              enabledModules: ["receipts_invoices", "investments_net_worth"],
            }),
          });
          if (!modRes.ok) {
            throw new Error(`Enable modules failed: ${modRes.status}`);
          }
        });
        await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
        await expect(page.getByTestId("dashboard-view")).toBeVisible({
          timeout: 15_000,
        });

        // Open Treso drawer in Mode A and verify ContextGuideStrip + strict local-only badge
        await page.getByTestId("sidebar-treso-pill").click();
        const drawer = page.getByTestId("treso-drawer");
        await expect(drawer).toBeVisible();
        await expect(drawer.getByTestId("treso-receipt-local-only-badge")).toBeVisible();
        await expect(drawer.getByTestId("treso-context-guide-strip")).toBeVisible();
        await expect(
          drawer.getByTestId("treso-quick-action-new_expense"),
        ).toBeVisible({ timeout: 10_000 });

        // Create a local command proposal to test P0-2 live summary & P0-1 Privacy Mode gate
        await drawer.getByTestId("treso-command-input").fill("42,50 Piekarz");
        await drawer.getByTestId("treso-command-submit").click();

        const pendingCard = drawer
          .locator('[data-testid^="proposal-card-"][data-status="pending"]')
          .first();
        await expect(pendingCard).toBeVisible({ timeout: 15_000 });
        await expect(pendingCard.getByTestId("proposal-impact-headline")).toContainText(
          "42,50",
        );

        // P0-2: Live deterministic summary recalculates on inline edit & shows modified badge
        const amountInput = pendingCard.getByTestId("proposal-input-amount");
        await amountInput.fill("123,45");
        await expect(pendingCard.getByTestId("proposal-modified-badge")).toBeVisible();
        await expect(pendingCard.getByTestId("proposal-impact-headline")).toContainText(
          "123,45",
        );

        // Invalid amount disables Confirm and shows invalid summary banner
        await amountInput.fill("0");
        await expect(pendingCard.getByTestId("proposal-impact-invalid")).toBeVisible();
        await expect(pendingCard.getByTestId("proposal-confirm-btn")).toBeDisabled();

        // Restore valid amount before testing Privacy Mode
        await amountInput.fill("123,45");
        await expect(pendingCard.getByTestId("proposal-confirm-btn")).toBeEnabled();

        // P0-1: Toggle Privacy Mode -> amounts masked, Confirm disabled until explicit Reveal
        await drawer.getByTestId("treso-privacy-toggle").click();
        await expect(pendingCard.getByTestId("proposal-privacy-gate")).toBeVisible();
        await expect(pendingCard.getByTestId("proposal-impact-masked")).toBeVisible();
        await expect(pendingCard.getByTestId("proposal-masked-amount")).toBeVisible();
        await expect(pendingCard.getByTestId("proposal-confirm-btn")).toBeDisabled();

        // Conscious Reveal unlocks amount & Confirm button
        await pendingCard.getByTestId("proposal-privacy-reveal-btn").click();
        await expect(pendingCard.getByTestId("proposal-impact-headline")).toContainText(
          "123,45",
        );
        await expect(pendingCard.getByTestId("proposal-confirm-btn")).toBeEnabled();

        // Clean up pending proposal & turn off Privacy Mode
        await pendingCard.getByTestId("proposal-reject-btn").click();
        await drawer.getByTestId("treso-privacy-toggle").click();

        // ContextGuideStrip 1-click opens Poradnik tab directly
        await drawer.getByTestId("treso-context-guide-open-btn").click();
        await expect(drawer.getByTestId("treso-tips-list")).toBeVisible();
        await drawer.getByTestId("treso-drawer-close").click();

        // Navigate to /retirement and verify openTresoGuide opens Poradnik directly with 0 financial/AI fetches
        await page.goto(`${baseUrl}/retirement`, {
          waitUntil: "domcontentloaded",
        });
        await page
          .waitForLoadState("networkidle", { timeout: 2500 })
          .catch(() => {});

        const explainBtn = page.getByTestId("retirement-explain-wrappers");
        await expect(explainBtn).toBeVisible({ timeout: 15_000 });
        const guideOpenRequests: string[] = [];
        const onRequest = (req: { url(): string }) => {
          const url = req.url();
          if (
            url.includes("/api/v1/accounts") ||
            url.includes("/api/v1/categories") ||
            url.includes("/api/v1/tags") ||
            url.includes("/api/v1/assistant/proposals") ||
            url.includes("/api/v1/ai/settings") ||
            url.includes("/api/v1/assistant/skills")
          ) {
            guideOpenRequests.push(url);
          }
        };
        page.on("request", onRequest);
        try {
          await explainBtn.click();
          await expect(page.getByTestId("treso-tips-list")).toBeVisible({
            timeout: 10_000,
          });
          await expect(page.getByTestId("treso-search-input")).toHaveValue("");
          await expect(
            page.getByTestId("treso-tip-ret-wrappers-guide"),
          ).toHaveAttribute("data-focused", "true");
          await page.waitForTimeout(300);
        } finally {
          page.off("request", onRequest);
        }
        expect(guideOpenRequests).toEqual([]);

        await assertZeroStorage(page, "desktop-scenario-4-t1");
        await audit.assertClean("desktop-scenario-4-t1");
      } finally {
        await context.close();
      }
    });
  },
);
