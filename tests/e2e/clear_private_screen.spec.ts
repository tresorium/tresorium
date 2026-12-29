import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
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

function parsePngDimensions(bytes: Buffer): {
  readonly validSignature: boolean;
  readonly width: number;
  readonly height: number;
} {
  const pngMagic = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(pngMagic)) {
    return { validSignature: false, width: 0, height: 0 };
  }
  return {
    validSignature: true,
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
}

async function assertNoRawTranslationKeys(page: Page): Promise<void> {
  const bodyText = await page.locator("body").innerText();
  expect(bodyText).not.toMatch(
    /\b(offline|quickEntry|accounts|onboarding|dashboard|appearance|nav|modules|states|common)\.[a-zA-Z0-9_.-]+\b/,
  );
}

test.describe.serial("M1-19 · Installable PWA, Online-Only Shell, Zero Financial Persistence & Private Screen Wipe", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let baseUrl: string;

  test.beforeAll(async () => {
    test.setTimeout(90_000);
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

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
  });

  test("serves valid standalone PWA manifest, 192/512 PNG icons, strict CSP + SW headers, and supports Android + iOS installability & reopen", async ({
    browser,
    request,
  }) => {
    // 1. Verify manifest.webmanifest endpoint & JSON schema
    const manifestRes = await request.get(`${baseUrl}/manifest.webmanifest`);
    expect(manifestRes.status()).toBe(200);
    expect(manifestRes.headers()["content-type"]).toContain(
      "application/manifest+json",
    );
    const manifest = (await manifestRes.json()) as {
      id?: string;
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      background_color: string;
      theme_color: string;
      icons: Array<{
        src: string;
        sizes: string;
        type: string;
        purpose?: string;
      }>;
    };
    expect(manifest.name).toBe("Tresorium");
    expect(manifest.short_name).toBe("Tresorium");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.background_color.toUpperCase()).toBe("#0E1714");
    expect(manifest.theme_color.toUpperCase()).toBe("#0F6B4E");

    const icon192Entries = manifest.icons.filter(
      (icon) => icon.src === "/icon-192.png" && icon.sizes === "192x192",
    );
    const icon512Entries = manifest.icons.filter(
      (icon) => icon.src === "/icon-512.png" && icon.sizes === "512x512",
    );
    expect(icon192Entries.length).toBeGreaterThanOrEqual(1);
    expect(icon512Entries.length).toBeGreaterThanOrEqual(1);
    const allPurposes = manifest.icons
      .map((icon) => icon.purpose ?? "any")
      .join(" ");
    expect(allPurposes).toContain("any");
    expect(allPurposes).toContain("maskable");

    // 2. Verify 192x192 & 512x512 PNG icons (magic signature + exact IHDR dimensions)
    const icon192Res = await request.get(`${baseUrl}/icon-192.png`);
    expect(icon192Res.status()).toBe(200);
    expect(icon192Res.headers()["content-type"]).toContain("image/png");
    const dim192 = parsePngDimensions(await icon192Res.body());
    expect(dim192).toEqual({ validSignature: true, width: 192, height: 192 });

    const icon512Res = await request.get(`${baseUrl}/icon-512.png`);
    expect(icon512Res.status()).toBe(200);
    expect(icon512Res.headers()["content-type"]).toContain("image/png");
    const dim512 = parsePngDimensions(await icon512Res.body());
    expect(dim512).toEqual({ validSignature: true, width: 512, height: 512 });

    // 3. Verify /sw.js headers, stamped build cache version & CSP on root document
    const swRes = await request.get(`${baseUrl}/sw.js`);
    expect(swRes.status()).toBe(200);
    expect(swRes.headers()["content-type"]).toContain("javascript");
    expect(swRes.headers()["service-worker-allowed"]).toBe("/");
    expect(swRes.headers()["cache-control"]).toContain("no-store");
    expect(swRes.headers()["cache-control"]).toContain("no-cache");
    const swBody = await swRes.text();
    expect(swBody).not.toContain("__TRESORIUM_CACHE_VERSION__");
    expect(swBody).toMatch(/const RAW_CACHE_VERSION = "[a-f0-9]{12}";/);

    const rootRes = await request.get(`${baseUrl}/`);
    expect(rootRes.status()).toBe(200);
    expect(rootRes.headers()["cache-control"]).toBe("no-store");
    const csp = rootRes.headers()["content-security-policy"] ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).toContain("img-src 'self' data:");

    // 4. Android standalone viewport (390x844): SW registration + manifest link + reopen flow
    const androidCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
      isMobile: true,
      hasTouch: true,
    });
    const androidPage = await androidCtx.newPage();
    const androidAudit = attachStrictCspCollectors(androidPage);

    try {
      await androidPage.goto(baseUrl);
      await expect(androidPage.locator('link[rel="manifest"]')).toHaveAttribute(
        "href",
        "/manifest.webmanifest",
      );
      await expect(
        androidPage.locator('meta[name="theme-color"]'),
      ).toHaveAttribute("content", "#0F6B4E");
      await expect(
        androidPage.locator('meta[name="mobile-web-app-capable"]'),
      ).toHaveAttribute("content", "yes");

      const swInfo = await androidPage.evaluate<{
        scope: string;
        scriptURL: string;
        state: string;
      }>(`(async () => {
        const reg = await navigator.serviceWorker.ready;
        return {
          scope: reg.scope,
          scriptURL: reg.active?.scriptURL ?? "",
          state: reg.active?.state ?? "",
        };
      })()`);
      expect(swInfo.scope).toBe(`${baseUrl}/`);
      expect(swInfo.scriptURL).toBe(`${baseUrl}/sw.js`);
      expect(["activated", "activating"]).toContain(swInfo.state);

      // Reopen standalone start_url in fresh tab (simulating launching installed Android PWA)
      await androidPage.close();
      const androidReopened = await androidCtx.newPage();
      const reopenedAudit = attachStrictCspCollectors(androidReopened);
      await androidReopened.goto(`${baseUrl}${manifest.start_url}`);
      await expect(androidReopened.getByTestId("signin-email")).toBeVisible();
      const overflowAndroid = await androidReopened.evaluate<number>(
        "document.documentElement.scrollWidth - window.innerWidth",
      );
      expect(overflowAndroid).toBeLessThanOrEqual(1);
      expect(reopenedAudit.cspViolations).toEqual([]);
      expect(reopenedAudit.pageErrors).toEqual([]);
      expect(androidAudit.cspViolations).toEqual([]);
      expect(androidAudit.pageErrors).toEqual([]);
    } finally {
      await androidCtx.close();
    }

    // 5. iOS standalone Safari tags (390x844) + apple-touch-icon + reopen flow
    const iosCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      isMobile: true,
      hasTouch: true,
    });
    const iosPage = await iosCtx.newPage();
    const iosAudit = attachStrictCspCollectors(iosPage);

    try {
      await iosPage.goto(baseUrl);
      await expect(
        iosPage.locator('link[rel="apple-touch-icon"]'),
      ).toHaveAttribute("href", "/icon-192.png");
      await expect(
        iosPage.locator('meta[name="apple-mobile-web-app-capable"]'),
      ).toHaveAttribute("content", "yes");
      await expect(
        iosPage.locator('meta[name="apple-mobile-web-app-status-bar-style"]'),
      ).toHaveAttribute("content", "black-translucent");
      await expect(
        iosPage.locator('meta[name="apple-mobile-web-app-title"]'),
      ).toHaveAttribute("content", "Tresorium");

      const appleIconOk = await iosPage.evaluate<boolean>(`(async () => {
        const href = document
          .querySelector('link[rel="apple-touch-icon"]')
          ?.getAttribute("href");
        if (!href) return false;
        const res = await fetch(href);
        return (
          res.ok &&
          (res.headers.get("content-type") ?? "").includes("image/png")
        );
      })()`);
      expect(appleIconOk).toBe(true);

      // Reopen in fresh tab (simulating launching iOS Home Screen icon)
      await iosPage.close();
      const iosReopened = await iosCtx.newPage();
      const iosReopenAudit = attachStrictCspCollectors(iosReopened);
      await iosReopened.goto(`${baseUrl}${manifest.start_url}`);
      await expect(iosReopened.getByTestId("signin-email")).toBeVisible();
      const overflowIos = await iosReopened.evaluate<number>(
        "document.documentElement.scrollWidth - window.innerWidth",
      );
      expect(overflowIos).toBeLessThanOrEqual(1);
      expect(iosReopenAudit.cspViolations).toEqual([]);
      expect(iosReopenAudit.pageErrors).toEqual([]);
      expect(iosAudit.cspViolations).toEqual([]);
      expect(iosAudit.pageErrors).toEqual([]);
    } finally {
      await iosCtx.close();
    }
  });

  test("clear_private_screen: clears Private merchant across tabs on logout, offline history back, bfcache pageshow, offline reload, zero financial persistence, pagehide & account switch", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page1 = await context.newPage();
    const audit1 = attachStrictCspCollectors(page1);

    try {
      const email1 = `pwa-u1-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password1 = `PwaPass1!-${crypto.randomBytes(6).toString("hex")}`;

      // 1. Sign up User 1, complete onboarding, ensure SW is active
      await page1.goto(baseUrl);
      await page1.getByTestId("tab-signup").click();
      await page1.getByTestId("signup-name").fill("Privacy Owner");
      await page1.getByTestId("signup-email").fill(email1);
      await page1.getByTestId("signup-password").fill(password1);
      await page1.getByTestId("signup-submit").click();
      await expect(page1.getByTestId("onboarding-form")).toBeVisible();
      await page1.getByTestId("onboarding-submit").click();
      await expect(page1.getByTestId("dashboard-view")).toBeVisible();

      const swReady = await page1.evaluate<boolean>(`(async () => {
        const reg = await navigator.serviceWorker.ready;
        return Boolean(reg.active && reg.active.scriptURL.endsWith("/sw.js"));
      })()`);
      expect(swReady).toBe(true);

      // 2. Seed an active account and navigate via app nav to /transactions (keeps real history stack)
      await page1.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const res = await fetch("/api/v1/accounts", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": `pwa-acc-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            name: "Private Vault Card",
            kind: "checking",
            currency: "PLN",
            visibility: "shared",
            openingBalanceMinor: "50000",
            openingBalanceOn: "2026-01-01",
          }),
        });
        if (!res.ok) {
          throw new Error(`Account seed failed: ${res.status}`);
        }
      });

      // Open mobile menu or click nav-transactions
      const mobileMenuBtn = page1.getByTestId("mobile-menu-toggle");
      if (await mobileMenuBtn.isVisible()) {
        await mobileMenuBtn.click();
      }
      await page1.getByTestId("nav-transactions").first().click();
      await expect(page1.getByTestId("quick-entry-form")).toBeVisible();

      // 3. Post transaction with payee "Private merchant" (-12.34)
      await page1.getByTestId("quick-entry-amount").fill("12.34");
      await page1.getByTestId("quick-entry-payee").fill("Private merchant");
      await page1.getByTestId("quick-entry-submit").click();

      await expect(page1.getByText("Private merchant")).toBeVisible();

      // Exercise SW bypass rules: /api/*, Authorization header (both API and allowlisted manifest),
      // query-string on allowlisted manifest, and /export/* download path — NONE may enter Cache Storage!
      await page1.evaluate(async () => {
        await fetch("/api/v1/transactions", { credentials: "include" });
        await fetch("/api/me", {
          credentials: "include",
          headers: { Authorization: "Bearer synthetic-never-cache-token" },
        }).catch(() => undefined);
        await fetch("/manifest.webmanifest?token=secret", {
          credentials: "include",
        }).catch(() => undefined);
        await fetch("/manifest.webmanifest", {
          headers: { Authorization: "Bearer synthetic-never-cache-token" },
        }).catch(() => undefined);
        await fetch("/export/statement.csv", {
          credentials: "include",
        }).catch(() => undefined);
      });

      // 4. Open second tab at /transactions and confirm "Private merchant" is visible there too
      const page2 = await context.newPage();
      const audit2 = attachStrictCspCollectors(page2);
      await page2.goto(`${baseUrl}/transactions`);
      await expect(page2.getByText("Private merchant")).toBeVisible();

      // 5. Logout in Tab 1 -> MUST immediately clear "Private merchant" in BOTH Tab 1 and Tab 2!
      await page1.getByTestId("signout-btn").click();
      await expect(page1.getByText("Private merchant")).toHaveCount(0);
      await expect(page1.getByTestId("signin-email")).toBeVisible();
      await expect(page2.getByText("Private merchant")).toHaveCount(0);
      await expect(page2.getByTestId("signin-email")).toBeVisible();

      // 6. Disconnect network, go back in history (to /transactions), dispatch bfcache pageshow, and reload offline!
      await context.setOffline(true);

      await page1.goBack();
      await expect(page1).toHaveURL(/\/transactions/);
      await expect(page1.getByText("Private merchant")).toHaveCount(0);
      await expect(page1.getByTestId("offline-shell")).toBeVisible();
      await assertNoRawTranslationKeys(page1);

      const offlineBackText = await page1.locator("body").innerText();
      expect(offlineBackText).not.toContain("Private merchant");
      expect(offlineBackText).not.toContain("Private Vault Card");
      expect(offlineBackText).not.toContain("12.34");
      expect(offlineBackText).not.toContain("12,34");

      // Synthetic bfcache restore while offline MUST keep private screen cleared and show offline shell
      await page1.evaluate(
        `window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))`,
      );
      await expect(page1.getByText("Private merchant")).toHaveCount(0);
      await expect(page1.getByTestId("offline-shell")).toBeVisible();

      // Full page reload while offline -> SW serves ONLY precached neutral shell -> offline-shell visible, ZERO financial data!
      await page1.reload({ waitUntil: "domcontentloaded" });
      await expect(page1.getByTestId("offline-shell")).toBeVisible();
      await expect(page1.getByText("Private merchant")).toHaveCount(0);
      await assertNoRawTranslationKeys(page1);
      const offlineReloadOverflow = await page1.evaluate<number>(
        "document.documentElement.scrollWidth - window.innerWidth",
      );
      expect(offlineReloadOverflow).toBeLessThanOrEqual(1);

      // 7. Exhaustive persistence audit: localStorage, sessionStorage, IndexedDB, AND Cache Storage
      const storageAudit = await page1.evaluate<{
        persistedFinancialKeys: string[];
        cachedPaths: string[];
        cacheNames: string[];
      }>(`(async () => {
        const sensitiveStrings = ${JSON.stringify(["Private merchant", "Private Vault Card", email1])};
        const persistedFinancialKeys = [];

        for (let i = 0; i < window.localStorage.length; i += 1) {
          const key = window.localStorage.key(i);
          if (key !== null) {
            persistedFinancialKeys.push("localStorage:" + key);
          }
        }
        for (let i = 0; i < window.sessionStorage.length; i += 1) {
          const key = window.sessionStorage.key(i);
          if (key !== null) {
            persistedFinancialKeys.push("sessionStorage:" + key);
          }
        }

        if (typeof indexedDB.databases === "function") {
          const dbs = await indexedDB.databases();
          for (const dbInfo of dbs) {
            if (dbInfo.name) {
              persistedFinancialKeys.push("indexedDB:" + dbInfo.name);
            }
          }
        }

        const allowedStatic = new Set([
          "/",
          "/index.html",
          "/manifest.webmanifest",
          "/icon-192.png",
          "/icon-512.png",
        ]);
        const allowedAssetRe =
          /^(?:\\/assets\\/[a-zA-Z0-9._-]+\\.(?:js|css|woff2|webp|png)|\\/brand\\/treso\\/[a-z0-9-]+\\.(?:webp|png))$/;
        const cachedPaths = [];

        const cacheNames = await caches.keys();
        for (const name of cacheNames) {
          const cache = await caches.open(name);
          const requests = await cache.keys();
          for (const req of requests) {
            const url = new URL(req.url);
            cachedPaths.push(url.pathname + url.search);
            const isAllowed =
              url.search === "" &&
              (allowedStatic.has(url.pathname) ||
                allowedAssetRe.test(url.pathname));
            if (!isAllowed) {
              persistedFinancialKeys.push(
                "cache:" + name + ":" + url.pathname + url.search,
              );
            }
            const res = await cache.match(req);
            if (res) {
              const ct = (res.headers.get("content-type") ?? "").toLowerCase();
              if (
                ct.includes("text/") ||
                ct.includes("json") ||
                ct.includes("javascript")
              ) {
                const body = await res.clone().text();
                for (const secret of sensitiveStrings) {
                  if (body.includes(secret)) {
                    persistedFinancialKeys.push(
                      "cache-body:" + name + ":" + url.pathname + ":" + secret,
                    );
                  }
                }
              }
            }
          }
        }

        return { persistedFinancialKeys, cachedPaths, cacheNames };
      })()`);

      const { persistedFinancialKeys } = storageAudit;
      expect(persistedFinancialKeys).toEqual([]);
      expect(storageAudit.cacheNames).toHaveLength(1);
      expect(storageAudit.cacheNames[0]).toMatch(
        /^tresorium-shell-[a-f0-9]{12}$/,
      );
      expect(storageAudit.cachedPaths).toContain("/index.html");
      expect(storageAudit.cachedPaths).toContain("/manifest.webmanifest");
      expect(storageAudit.cachedPaths).not.toContain(
        "/manifest.webmanifest?token=secret",
      );
      expect(
        storageAudit.cachedPaths.some(
          (p) => p.startsWith("/api") || p.startsWith("/export"),
        ),
      ).toBe(false);

      // 8. Verify Retry button while offline stays cleanly on offline shell, reconnect auto-recovers via 'online' event,
      //    and Retry button recovers after a network TypeError when navigator.onLine is true!
      await page1.getByTestId("offline-retry-btn").click();
      await expect(page1.getByTestId("offline-shell")).toBeVisible();
      await expect(page1.getByText("Private merchant")).toHaveCount(0);

      await context.setOffline(false);
      await expect(page1.getByTestId("signin-email")).toBeVisible();

      // Simulate transient network TypeError while online -> offline-shell shown -> Retry button recovers cleanly
      await page1.route("**/api/me", (route) => route.abort("failed"));
      await page1.reload({ waitUntil: "domcontentloaded" });
      await expect(page1.getByTestId("offline-shell")).toBeVisible();
      await page1.unroute("**/api/me");
      await page1.getByTestId("offline-retry-btn").click();
      await expect(page1.getByTestId("signin-email")).toBeVisible();

      await page1.getByTestId("signin-email").fill(email1);
      await page1.getByTestId("signin-password").fill(password1);
      await page1.getByTestId("signin-submit").click();
      await expect(page1.getByText("Private merchant")).toBeVisible();

      // 8b. Going offline WHILE authenticated MUST immediately wipe private screen and show offline-shell;
      //     reconnecting MUST re-verify session via /api/auth/get-session before restoring private data!
      await context.setOffline(true);
      await expect(page1.getByText("Private merchant")).toHaveCount(0);
      await expect(page1.getByTestId("offline-shell")).toBeVisible();

      let onlineVerifyHits = 0;
      await page1.route("**/api/auth/get-session*", async (route) => {
        onlineVerifyHits += 1;
        await new Promise((resolve) => setTimeout(resolve, 250));
        await route.continue();
      });

      await context.setOffline(false);
      await expect(page1.getByText("Private merchant")).toHaveCount(0);
      await expect(page1.getByTestId("app-loading-state")).toBeVisible();
      await expect(page1.getByText("Private merchant")).toBeVisible();
      expect(onlineVerifyHits).toBeGreaterThanOrEqual(1);
      await page1.unroute("**/api/auth/get-session*");

      // 8c. Direct bfcache pageshow { persisted: true } WITHOUT any preceding pagehide MUST
      //     synchronously wipe visible "Private merchant" and hold screen hidden until session re-verifies!
      let bfcacheVerifyHits = 0;
      await page1.route("**/api/auth/get-session*", async (route) => {
        bfcacheVerifyHits += 1;
        await new Promise((resolve) => setTimeout(resolve, 250));
        await route.continue();
      });

      const privateCountRightAfterPageshow = await page1.evaluate<number>(`(() => {
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: true }),
        );
        return document.body.innerText.includes("Private merchant") ? 1 : 0;
      })()`);
      expect(privateCountRightAfterPageshow).toBe(0);
      await expect(page1.getByText("Private merchant")).toHaveCount(0);
      await expect(page1.getByTestId("app-loading-state")).toBeVisible();

      await expect(page1.getByText("Private merchant")).toBeVisible();
      expect(bfcacheVerifyHits).toBeGreaterThanOrEqual(1);
      await page1.unroute("**/api/auth/get-session*");

      // 8d. Synthetic pagehide alone MUST also synchronously wipe private DOM before bfcache/background snapshot
      const privateCountRightAfterPagehide = await page1.evaluate<number>(`(() => {
        window.dispatchEvent(
          new PageTransitionEvent("pagehide", { persisted: true }),
        );
        return document.body.innerText.includes("Private merchant") ? 1 : 0;
      })()`);
      expect(privateCountRightAfterPagehide).toBe(0);
      await expect(page1.getByText("Private merchant")).toHaveCount(0);

      // Restore page1 via pageshow so it is clean before cross-tab account-switch check
      await page1.evaluate(
        `window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))`,
      );
      await expect(page1.getByText("Private merchant")).toBeVisible();

      // 9. Cross-tab account switch from an unauthenticated tab:
      //    Tab 2 is actively showing User 1's "Private merchant", while Tab 3 starts unauthenticated (prevUser === null)
      //    and signs up as User 2 -> Tab 2 MUST immediately clear User 1's private screen and never leak it!
      await page2.goto(`${baseUrl}/transactions`);
      await expect(page2.getByText("Private merchant")).toBeVisible();

      const page3 = await context.newPage();
      const audit3 = attachStrictCspCollectors(page3);
      await page3.route("**/api/me", async (route) => {
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ error: "Unauthorized" }),
        });
      });
      await page3.goto(baseUrl);
      await expect(page3.getByTestId("signin-email")).toBeVisible();
      await page3.unroute("**/api/me");

      // User 1 is still visible on page2 before User 2 signs in on unauthenticated page3
      await expect(page2.getByText("Private merchant")).toBeVisible();

      const email2 = `pwa-u2-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
      const password2 = `PwaPass2!-${crypto.randomBytes(6).toString("hex")}`;
      await page3.getByTestId("tab-signup").click();
      await page3.getByTestId("signup-name").fill("Second User");
      await page3.getByTestId("signup-email").fill(email2);
      await page3.getByTestId("signup-password").fill(password2);
      await page3.getByTestId("signup-submit").click();
      await expect(page3.getByTestId("onboarding-form")).toBeVisible();

      // Tab 2 (and Tab 1) MUST have immediately wiped User 1's "Private merchant"!
      await expect(page2.getByText("Private merchant")).toHaveCount(0);
      await expect(page1.getByText("Private merchant")).toHaveCount(0);

      await page3.getByTestId("onboarding-submit").click();
      await expect(page3.getByTestId("dashboard-view")).toBeVisible();

      await page3.goto(`${baseUrl}/transactions`);
      await expect(page3.getByText("Private merchant")).toHaveCount(0);
      await expect(page3.getByText("Private Vault Card")).toHaveCount(0);

      await page3.close();
      await page2.close();

      expect(audit1.cspViolations).toEqual([]);
      expect(audit1.pageErrors).toEqual([]);
      expect(audit2.cspViolations).toEqual([]);
      expect(audit2.pageErrors).toEqual([]);
      expect(audit3.cspViolations).toEqual([]);
      expect(audit3.pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
