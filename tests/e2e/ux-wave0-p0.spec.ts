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
    /\b(quickEntry|accounts|onboarding|dashboard|appearance|nav|modules|states|common|wealthHub|subscriptions|personalLoans|receipt|settlements|bonds|taxReport|emergencyVault|export|business|treso)\.[a-zA-Z0-9_.-]+\b/,
  );
}

async function signUpAndOnboard(page: Page, baseUrl: string): Promise<void> {
  const email = `wave0-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
  const password = `Wave0!-${crypto.randomBytes(6).toString("hex")}`;

  await page.goto(baseUrl);
  await page.getByTestId("tab-signup").click();
  await page.getByTestId("signup-name").fill("Wave0 Tester");
  await page.getByTestId("signup-email").fill(email);
  await page.getByTestId("signup-password").fill(password);
  await page.getByTestId("signup-submit").click();
  await expect(page.getByTestId("onboarding-form")).toBeVisible({
    timeout: 15_000,
  });
  await page.getByTestId("onboarding-submit").click();
  await expect(page.getByTestId("dashboard-view")).toBeVisible({
    timeout: 15_000,
  });

  await page.evaluate(async () => {
    const csrfRes = await fetch("/api/security/csrf", {
      credentials: "include",
    });
    const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
    const putMods = await fetch("/api/v1/modules", {
      method: "PUT",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
        "idempotency-key": `w0-mods-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({
        enabledModules: [
          "budgets",
          "goals",
          "investments_net_worth",
          "household",
          "receipts_invoices",
          "subscriptions_cards",
          "personal_loans",
          "emergency_vault",
        ],
      }),
    });
    if (!putMods.ok) {
      throw new Error(`PUT /api/v1/modules failed: ${putMods.status}`);
    }
  });
}

test.describe.serial("UX Audit Wave 0 (P0-01 .. P0-15) E2E Regression Suite", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let baseUrl: string;
  let e2eTmpDir: string;

  test.beforeAll(async () => {
    test.setTimeout(90_000);
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    e2eTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-wave0-e2e-"));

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

  test("P0-01..P0-04: Global Privacy Mode masking (zero storage), ?kind=income/transfer in QuickEntry & WealthHub valuation status", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      await signUpAndOnboard(page, baseUrl);

      // Seed 2 PLN accounts with distinct recognizable balances (12,345.67 & 5,432.10)
      await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const post = async (url: string, body: Record<string, unknown>) => {
          const res = await fetch(url, {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": `w0-${crypto.randomUUID()}`,
            },
            body: JSON.stringify(body),
          });
          if (!res.ok) throw new Error(`${url} failed: ${res.status}`);
          return res.json();
        };

        await post("/api/v1/accounts", {
          name: "Primary Checking",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "1234567",
          openingBalanceOn: "2026-01-01",
        });
        await post("/api/v1/accounts", {
          name: "Savings Vault",
          kind: "savings",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "543210",
          openingBalanceOn: "2026-01-01",
        });
      });

      await page.goto(`${baseUrl}/dashboard`);
      await expect(page.getByTestId("dashboard-view")).toBeVisible();
      await assertNoRawTranslationKeys(page);

      // P0-01: Activate Privacy Mode and verify real figures vanish across Dashboard, WealthHub, Accounts & Transactions
      const privacyBtn = page.getByTestId("privacy-mode-toggle").first();
      await privacyBtn.click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-privacy-mode",
        "true",
      );

      // Must NOT persist privacy mode to localStorage or sessionStorage
      const storageCounts = await page.evaluate<{ ls: number; ss: number }>(
        "({ ls: window.localStorage.length, ss: window.sessionStorage.length })",
      );
      expect(storageCounts).toEqual({ ls: 0, ss: 0 });

      const checkMaskedOnCurrentPage = async (label: string) => {
        await expect(
          page.locator("main"),
          `${label} must render mask glyphs`,
        ).toContainText("••••••", { timeout: 15_000 });
        const text = await page.locator("main").innerText();
        expect(text, `${label} must mask 12,345`).not.toMatch(/12[ ,.\u00a0]345/);
        expect(text, `${label} must mask 5,432`).not.toMatch(/5[ ,.\u00a0]432/);
        // Verify aria-label on privacy elements does not leak real amount
        const leakedAria = await page.evaluate<string[]>(
          `Array.from(document.querySelectorAll('[data-privacy-amount="true"]'))
            .map((el) => el.getAttribute("aria-label") || "")
            .filter((lbl) => /12[ ,.\\u00a0]345|5[ ,.\\u00a0]432/.test(lbl))`,
        );
        expect(leakedAria, `${label} aria-label leak`).toEqual([]);
      };

      await checkMaskedOnCurrentPage("Dashboard");

      // Navigate via SPA to WealthHub -> check P0-04 status + P0-01 masking
      await page.getByTestId("nav-wealth").click();
      await expect(page.getByTestId("wealth-hub-page")).toBeVisible();
      await expect(page.getByTestId("wealth-hub-valuation-status")).toBeVisible();
      const valState = await page
        .getByTestId("wealth-hub-valuation-status")
        .getAttribute("data-valuation-state");
      expect(["cash_only", "complete", "partial"]).toContain(valState);
      await assertNoRawTranslationKeys(page);
      await checkMaskedOnCurrentPage("WealthHub");

      // Navigate via SPA to Accounts -> verify masking persists in-memory
      await page.getByTestId("wealth-hub-tile-accounts").click();
      await expect(page.getByTestId("accounts-summary")).toBeVisible({
        timeout: 15_000,
      });
      await checkMaskedOnCurrentPage("Accounts");

      // Disable Privacy Mode -> real balances return cleanly
      await page.getByTestId("privacy-mode-toggle").first().click();
      await expect(page.locator("html")).not.toHaveAttribute(
        "data-privacy-mode",
        "true",
      );
      await expect(page.locator("main")).toContainText(/12[ ,.\u00a0]345/);

      // P0-02: Click Dashboard "Income" shortcut -> initializes QuickEntry in income mode (?kind=income)
      await page.getByTestId("nav-dashboard").click();
      await expect(page.getByTestId("dashboard-view")).toBeVisible();
      await page.getByTestId("dashboard-quick-income").click();
      await expect(page.getByTestId("quick-entry-form")).toBeVisible();
      expect(page.url()).toContain("kind=income");
      await expect(page.getByTestId("quick-entry-sign-income")).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      await page.getByTestId("quick-entry-amount").fill("321.45");
      await page.getByTestId("quick-entry-payee").fill("Client Invoice");
      await page.getByTestId("quick-entry-submit").click();
      await expect(page.getByTestId("quick-entry-saved-notice")).toBeVisible();
      await expect(page.getByTestId("transactions-list-card")).toContainText(
        "321.45",
      );
      await expect(page.getByTestId("transactions-list-card")).not.toContainText(
        /-(?:PLN\s*)?321\.45/,
      );
      const savedTxMinor = await page.evaluate(async () => {
        const res = await fetch("/api/v1/transactions?limit=5&view=all", {
          credentials: "include",
        });
        const json = (await res.json()) as {
          transactions: Array<{ payee: string; amountMinor: string }>;
        };
        return json.transactions.find((t) => t.payee === "Client Invoice")
          ?.amountMinor;
      });
      expect(savedTxMinor).toBe("32145");

      // P0-02: Legacy ?mode=income compatibility + ?kind=transfer mode
      await page.goto(`${baseUrl}/transactions?mode=income`);
      await expect(page.getByTestId("quick-entry-sign-income")).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      await page.goto(`${baseUrl}/transactions?kind=transfer`);
      await expect(page.getByTestId("quick-entry-sign-transfer")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(page.getByTestId("quick-entry-transfer-target")).toBeVisible();
      await page.getByTestId("quick-entry-amount").fill("100.00");
      await page.getByTestId("quick-entry-submit").click();
      await expect(page.getByTestId("quick-entry-saved-notice")).toBeVisible();
      await assertNoRawTranslationKeys(page);

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("P0-05..P0-09: Subscriptions cancel warning, PersonalLoans delete confirm, Receipt dirty isolation, Settlements snapshot & Bonds stale sim", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      await signUpAndOnboard(page, baseUrl);

      // Seed account, private tx, payment method + subscription, personal loan, receipt with item, and bond position
      const seeded = await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const postJson = async (
          url: string,
          body: Record<string, unknown>,
          method = "POST",
        ) => {
          const res = await fetch(url, {
            method,
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": `w0-s2-${crypto.randomUUID()}`,
            },
            body: JSON.stringify(body),
          });
          if (!res.ok) {
            throw new Error(
              `${method} ${url} failed (${res.status}): ${await res.text()}`,
            );
          }
          return res.json();
        };

        const acc = (await postJson("/api/v1/accounts", {
          name: "Private Main",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "500000",
          openingBalanceOn: "2026-01-01",
        })) as { account: { id: string } };

        const pm = (await postJson("/api/v1/payment-methods", {
          accountId: acc.account.id,
          label: "Visa Main",
          kind: "physical",
          last4: "4242",
        })) as { paymentMethod: { id: string } };

        const sub = (await postJson("/api/v1/subscriptions", {
          paymentMethodId: pm.paymentMethod.id,
          payee: "Netflix",
          label: "Netflix 4K",
          amountMinor: "6000",
          currency: "PLN",
          cadence: "monthly",
          anchorDay: 15,
          nextDueOn: "2026-12-15",
        })) as { subscription: { id: string } };

        const loan = (await postJson("/api/v1/personal-loans", {
          kind: "lent",
          visibility: "private",
          currency: "PLN",
          totalMinor: "45000",
          occurredOn: "2026-06-01",
          splitMode: "exact",
          includeOwnShare: false,
          participants: [{ partyAlias: "Jan Kowalski", exactMinor: "45000" }],
        })) as { claims: Array<{ id: string }> };

        // Upload receipt with 1 line item
        const form = new FormData();
        const pdfBytes = new Blob(
          [
            "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj\n%%EOF\n",
          ],
          { type: "application/pdf" },
        );
        form.append("file", pdfBytes, "wave0-receipt.pdf");
        form.append("docType", "receipt");
        form.append("visibility", "private");
        form.append("capturedOn", "2026-06-15");
        form.append("currency", "PLN");
        form.append("totalMinor", "2500");
        form.append("vendorName", "Original Vendor");
        const docRes = await fetch("/api/v1/documents", {
          method: "POST",
          credentials: "include",
          headers: {
            "x-csrf-token": csrfToken,
            "idempotency-key": `w0-doc-${crypto.randomUUID()}`,
          },
          body: form,
        });
        if (!docRes.ok) {
          throw new Error(`POST /api/v1/documents failed: ${docRes.status}`);
        }
        const docJson = (await docRes.json()) as { document: { id: string } };
        await postJson(
          `/api/v1/documents/${docJson.document.id}/items`,
          {
            items: [
              {
                label: "Initial Item",
                quantityMilli: 1000,
                grossMinor: "2500",
                discountMinor: "0",
              },
            ],
          },
          "PUT",
        );

        // Two private transactions for Settlements snapshot check (inherits visibility from private account)
        const txA = (await postJson("/api/v1/transactions", {
          accountId: acc.account.id,
          bookedOn: "2026-06-10",
          amountMinor: "-12000",
          payee: "Dinner A",
          title: "Dinner A",
        })) as { transaction: { id: string } };

        const txB = (await postJson("/api/v1/transactions", {
          accountId: acc.account.id,
          bookedOn: "2026-06-11",
          amountMinor: "-24000",
          payee: "Groceries B",
          title: "Groceries B",
        })) as { transaction: { id: string } };

        // Bond position for Bonds stale-simulation check (pick a valid catalog series)
        const seriesRes = await fetch("/api/v1/bonds/series", {
          credentials: "include",
        });
        const seriesJson = (await seriesRes.json()) as {
          series: Array<{ series: string; saleStart?: string }>;
        };
        const chosenSeries = seriesJson.series[0]?.series ?? "EDO0135";
        const boughtOn = seriesJson.series[0]?.saleStart ?? "2025-01-15";
        const bond = (await postJson("/api/v1/bonds/positions", {
          series: chosenSeries,
          units: 10,
          boughtOn,
          visibility: "private",
        })) as { position: { id: string } };

        return {
          subId: sub.subscription.id,
          claimId: loan.claims[0]!.id,
          docId: docJson.document.id,
          txAId: txA.transaction.id,
          txBId: txB.transaction.id,
          bondId: bond.position.id,
        };
      });

      // P0-05: Subscriptions cancel requires confirmation with provider warning
      await page.goto(`${baseUrl}/subscriptions`);
      await expect(page.getByTestId("subscriptions-page")).toBeVisible();
      await page.getByTestId(`subscription-cancel-${seeded.subId}`).click();
      await expect(
        page.getByTestId("subscription-cancel-confirm-dialog"),
      ).toBeVisible();
      await expect(
        page.getByTestId("subscription-cancel-provider-warning"),
      ).toBeVisible();
      await page.getByTestId("subscription-cancel-confirm-btn").click();
      await expect(
        page.getByTestId("subscription-cancel-confirm-dialog"),
      ).toBeHidden();
      await assertNoRawTranslationKeys(page);

      // P0-06: PersonalLoans delete requires confirmation dialog with net-worth impact
      await page.goto(`${baseUrl}/personal-loans`);
      await expect(page.getByTestId("personal-loans-page")).toBeVisible();
      await page.getByTestId(`personal-loan-delete-${seeded.claimId}`).click();
      await expect(
        page.getByTestId("personal-loan-delete-dialog"),
      ).toBeVisible();
      await expect(
        page.getByTestId("personal-loan-delete-impact"),
      ).toBeVisible();
      await expect(
        page.getByTestId("personal-loan-delete-dialog"),
      ).toContainText("Jan Kowalski");
      await page.getByTestId("personal-loan-delete-confirm").click();
      await expect(
        page.getByTestId(`personal-loan-row-${seeded.claimId}`),
      ).toHaveCount(0);
      await assertNoRawTranslationKeys(page);

      // P0-07: Receipt dirty-state isolation across decomposed tabs — saving metadata does NOT wipe unsaved item edits
      await page.goto(`${baseUrl}/receipts/${seeded.docId}`);
      await expect(page.getByTestId("receipt-detail-screen")).toBeVisible();
      await expect(page.getByTestId("receipt-tabs")).toBeVisible();

      await page.getByTestId("receipt-tab-items").click();
      const firstItemInput = page
        .getByTestId("receipt-items-list")
        .locator('input[type="text"]')
        .first();
      await expect(firstItemInput).toHaveValue("Initial Item");
      await firstItemInput.fill("Unsaved Coffee Bean Edit");
      await expect(page.getByTestId("receipt-items-dirty")).toBeVisible();

      await page.getByTestId("receipt-tab-metadata").click();
      const vendorInput = page.locator("#receipt-vendor");
      await vendorInput.fill("Updated Vendor Name");
      await expect(page.getByTestId("receipt-metadata-dirty")).toBeVisible();
      await page.getByTestId("receipt-save-metadata-btn").click();
      await expect(page.getByTestId("receipt-metadata-dirty")).toHaveCount(0);

      // Unsaved line-item edit MUST survive both tab switching and metadata save!
      await page.getByTestId("receipt-tab-items").click();
      await expect(firstItemInput).toHaveValue("Unsaved Coffee Bean Edit");
      await expect(page.getByTestId("receipt-items-dirty")).toBeVisible();
      await assertNoRawTranslationKeys(page);

      // P0-08: Settlements preview frozen snapshot
      await page.goto(`${baseUrl}/settlements`);
      await expect(page.getByTestId("settlements-view")).toBeVisible();
      await page.getByTestId("settlement-source-select").click();
      await page.getByRole("option", { name: /Groceries B/ }).click();
      await page.getByTestId("settlement-label-input").fill("Frozen Groceries");
      await page.getByTestId("settlement-preview-btn").click();
      await expect(page.getByTestId("settlement-preview-dialog")).toBeVisible();
      await expect(page.getByTestId("settlement-preview-dialog")).toContainText(
        "Frozen Groceries",
      );
      const publishReq = page.waitForRequest(
        (req) =>
          req.url().endsWith("/api/v1/settlements") && req.method() === "POST",
      );
      await page.getByTestId("settlement-confirm-publish-btn").click();
      const sentBody = (await publishReq).postDataJSON() as {
        transactionId: string;
        label?: string;
      };
      expect(sentBody.transactionId).toBe(seeded.txBId);
      expect(sentBody.label).toBe("Frozen Groceries");
      await expect(page.getByTestId("settlement-preview-dialog")).toBeHidden();
      await assertNoRawTranslationKeys(page);

      // P0-09: Bonds stale simulation blocks redemption until recalculated
      await page.goto(`${baseUrl}/bonds`);
      await expect(page.getByTestId("bonds-feature")).toBeVisible();
      await page.getByTestId(`bonds-simulate-${seeded.bondId}`).click();
      await expect(page.getByTestId("bonds-sim-dialog")).toBeVisible();
      await expect(page.getByTestId("bonds-sim-result")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("bonds-confirm-redeem-btn")).toBeEnabled();

      // Mutate redemption date -> simulation becomes stale and confirm MUST disable
      await page.getByTestId("bonds-sim-date-input").fill("2026-07-01");
      await expect(page.getByTestId("bonds-sim-stale-notice")).toBeVisible();
      await expect(page.getByTestId("bonds-confirm-redeem-btn")).toBeDisabled();

      // Recalculate -> stale notice disappears and confirm re-enables
      await page.getByTestId("bonds-sim-recalculate-btn").click();
      await expect(page.getByTestId("bonds-sim-stale-notice")).toHaveCount(0);
      await expect(page.getByTestId("bonds-confirm-redeem-btn")).toBeEnabled();
      await assertNoRawTranslationKeys(page);

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("P0-10..P0-15: TaxReport rules status, EmergencyVault scope sync, Export docs notice, JDG AccountantPack route & Business reserves safety", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
    });
    const page = await context.newPage();
    const { cspViolations, pageErrors } = attachStrictCspCollectors(page);

    try {
      await signUpAndOnboard(page, baseUrl);

      // Seed 1 private and 1 shared Emergency Vault item
      const seeded = await page.evaluate(async () => {
        const csrfRes = await fetch("/api/security/csrf", {
          credentials: "include",
        });
        const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
        const postItem = async (label: string, visibility: "private" | "shared") => {
          const res = await fetch("/api/v1/emergency/items", {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": `w0-emg-${crypto.randomUUID()}`,
            },
            body: JSON.stringify({
              section: "banks",
              label,
              visibility,
              contact: "Support Desk",
            }),
          });
          if (!res.ok) {
            throw new Error(
              `POST /api/v1/emergency/items failed (${res.status}): ${await res.text()}`,
            );
          }
          return (await res.json()) as { item: { id: string } };
        };

        const privItem = await postItem("Private Checking Bank", "private");
        const sharedItem = await postItem("Shared Household Policy", "shared");
        return {
          privId: privItem.item.id,
          sharedId: sharedItem.item.id,
        };
      });

      // P0-10: TaxReport overarching status banner flags rules_mismatch on 2026
      await page.goto(`${baseUrl}/tax`);
      await expect(page.getByTestId("tax-report-feature")).toBeVisible();
      await page.getByTestId("tax-report-year-select").click();
      await page.getByRole("option", { name: "2026" }).click();
      await expect(page.getByTestId("tax-report-status-banner")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("tax-report-status-banner")).toHaveAttribute(
        "data-report-status",
        "rules_mismatch",
      );
      await expect(page.getByTestId("tax-kpi-partial-badge").first()).toBeVisible();
      await assertNoRawTranslationKeys(page);

      // P0-11: EmergencyVault detects checked shared entry outside exportView='mine' and blocks silent omission
      await page.goto(`${baseUrl}/emergency-vault`);
      await expect(page.getByTestId("emergency-vault-page")).toBeVisible();
      await page.getByTestId("emergency-export-view-select").selectOption("mine");
      await page
        .getByTestId(`emergency-select-item-${seeded.sharedId}`)
        .check();
      await expect(
        page.getByTestId(`emergency-item-out-of-scope-${seeded.sharedId}`),
      ).toBeVisible();
      await expect(
        page.getByTestId("emergency-export-scope-mismatch"),
      ).toBeVisible();
      await expect(page.getByTestId("emergency-export-html-btn")).toBeDisabled();
      await expect(page.getByTestId("emergency-export-age-btn")).toBeDisabled();

      // Expand scope to All resolves mismatch
      await page.getByTestId("emergency-export-expand-scope-btn").click();
      await expect(
        page.getByTestId("emergency-export-scope-mismatch"),
      ).toHaveCount(0);
      await expect(page.getByTestId("emergency-export-view-select")).toHaveValue(
        "all",
      );
      await assertNoRawTranslationKeys(page);

      // P0-12: Export archive warns about decrypted receipts/invoices (no outdated "M2" copy)
      await page.goto(`${baseUrl}/export`);
      await expect(page.getByTestId("export-page")).toBeVisible({
        timeout: 15_000,
      });
      const docsNotice = page.getByTestId("export-decrypted-docs-notice");
      await expect(docsNotice).toBeVisible();
      await expect(docsNotice).not.toContainText(/\bM2\b/);
      await assertNoRawTranslationKeys(page);

      // P0-13, P0-14, P0-15: Create Business JDG workspace and verify nav + reserve hydration + period guard
      await page.goto(`${baseUrl}/business`);
      await expect(page.getByTestId("business-boundary-view")).toBeVisible();
      await page.getByTestId("business-name-input").fill("Wave0 Studio JDG");
      await page.getByTestId("business-tax-id-input").fill("5260250995");
      await page.getByTestId("create-business-submit").click();
      await expect(page.getByTestId("business-created-banner")).toBeVisible({
        timeout: 15_000,
      });
      await page.getByTestId("switch-created-business-btn").click();
      await expect(page.getByTestId("business-workspace-view")).toBeVisible({
        timeout: 15_000,
      });

      // P0-13: 5th primary nav item "For accountant" routes directly to AccountantPack (/business/accountant)
      await expect(page.getByTestId("nav-accountant-pack")).toBeVisible();
      await page.getByTestId("nav-accountant-pack").click();
      await expect(page.getByTestId("accountant-pack-page")).toBeVisible({
        timeout: 15_000,
      });
      expect(page.url()).toContain("/business/accountant");
      await assertNoRawTranslationKeys(page);

      // Return to /business for P0-14 & P0-15
      await page.getByTestId("nav-business").click();
      await expect(page.getByTestId("business-workspace-view")).toBeVisible();

      // P0-14: Save ZUS=1500, PIT=800, VAT=400 and reload -> inputs hydrate saved values (NOT "0")
      await page.getByTestId("reserve-zus-input").fill("1500.00");
      await page.getByTestId("reserve-pit-input").fill("800.00");
      await page.getByTestId("reserve-vat-input").fill("400.00");
      await page.getByTestId("save-manual-reserves-btn").click();
      await expect(page.getByTestId("business-reserves-dirty-badge")).toHaveCount(
        0,
      );

      await page.reload();
      await expect(page.getByTestId("business-workspace-view")).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByTestId("reserve-zus-input")).toHaveValue("1500.00");
      await expect(page.getByTestId("reserve-pit-input")).toHaveValue("800.00");
      await expect(page.getByTestId("reserve-vat-input")).toHaveValue("400.00");

      // Edit ONLY PIT to 900.00 and save -> ZUS & VAT remain intact (never zeroed)
      await page.getByTestId("reserve-pit-input").fill("900.00");
      await page.getByTestId("save-manual-reserves-btn").click();
      await expect(page.getByTestId("business-reserves-dirty-badge")).toHaveCount(
        0,
      );
      await page.reload();
      await expect(page.getByTestId("reserve-zus-input")).toHaveValue("1500.00");
      await expect(page.getByTestId("reserve-pit-input")).toHaveValue("900.00");
      await expect(page.getByTestId("reserve-vat-input")).toHaveValue("400.00");

      // Lowering/zeroing existing non-zero saved reserve opens confirmation dialog
      await page.getByTestId("reserve-zus-input").fill("0");
      await page.getByTestId("save-manual-reserves-btn").click();
      await expect(
        page.getByTestId("business-reserve-reduce-dialog"),
      ).toBeVisible();
      // Cancel reduction -> restore clean edit flow
      await page.keyboard.press("Escape");
      await expect(
        page.getByTestId("business-reserve-reduce-dialog"),
      ).toBeHidden();

      // P0-15: Switching period while dirty shows confirmation & resets values for new month
      await expect(page.getByTestId("business-reserves-dirty-badge")).toBeVisible();
      const currentPeriod = await page
        .getByTestId("business-period-input")
        .inputValue();
      const targetPeriod =
        currentPeriod === "2026-01" ? "2026-02" : "2026-01";
      await page.getByTestId("business-period-input").fill(targetPeriod);
      await expect(
        page.getByTestId("business-period-switch-dialog"),
      ).toBeVisible();
      await page.getByTestId("business-period-switch-confirm").click();
      await expect(
        page.getByTestId("business-period-switch-dialog"),
      ).toBeHidden();
      // After loading clean month without reserves, previous month's 900/400 MUST NOT leak into inputs!
      await expect(page.getByTestId("reserve-pit-input")).toHaveValue("0", {
        timeout: 15_000,
      });
      await expect(page.getByTestId("reserve-vat-input")).toHaveValue("0");
      await assertNoRawTranslationKeys(page);

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
