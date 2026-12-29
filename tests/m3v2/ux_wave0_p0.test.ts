import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseTransactionsFilter } from "../../apps/web/src/lib/quickEntryFilter.js";
import {
  computeDashboardWealthBreakdown,
  evaluateWealthHubStatus,
} from "../../apps/web/src/lib/wealthBreakdown.js";
import {
  enrichPit38ExportCsv,
  enrichPit38ExportJson,
  evaluateTaxReportStatus,
  extractRegulationsYear,
} from "../../apps/web/src/lib/taxReportStatus.js";
import {
  scopeMatchesExportView,
  summarizeEmergencyExportSelection,
} from "../../apps/web/src/lib/emergencyExportSelection.js";
import {
  buildManualReservesSnapshot,
  DEFAULT_CALC_PROFILE_INPUTS,
  detectReducedReserves,
  isCalcProfileDirty,
  isManualReservesDirty,
} from "../../apps/web/src/lib/businessReservesState.js";
import { buildNavigationModel } from "../../apps/web/src/lib/navConfig.js";
import { buildCommandDestinations } from "../../apps/web/src/lib/commandPaletteModel.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const ALL_22_LOCALES = [
  "en",
  "pl",
  "pt-BR",
  "cs",
  "sk",
  "hu",
  "ro",
  "uk",
  "de",
  "fr",
  "es",
  "it",
  "nl",
  "sv",
  "zh-CN",
  "zh-TW",
  "ja",
  "ko",
  "tr",
  "hi",
  "id",
  "vi",
] as const;

describe("UX Audit Wave 0 (P0-01 .. P0-15) Regression Tests", () => {
  describe("P0-01: Unified Privacy Mode masking (DOM text, aria-label, CSS, zero storage)", () => {
    it("unifies .tr-amount and [data-privacy-amount='true'] rules, masks AnimatedMoney/MoneyAmount text & aria-label, and keeps PrivacyModeContext storage-free", () => {
      const tokensCss = fs.readFileSync(
        path.join(REPO_ROOT, "packages/ui/src/tokens.css"),
        "utf8",
      );
      expect(tokensCss).toContain(
        'html[data-privacy-mode="true"] .tr-amount:not([data-privacy-masked="true"])',
      );
      expect(tokensCss).toContain(
        'html[data-privacy-mode="true"] [data-privacy-amount="true"]:not([data-privacy-masked="true"])',
      );
      expect(tokensCss).toContain(
        'html[data-privacy-mode="true"] [data-privacy-masked="true"]',
      );

      const privacyTsx = fs.readFileSync(
        path.join(REPO_ROOT, "packages/ui/src/privacy.tsx"),
        "utf8",
      );
      expect(privacyTsx).toContain('PRIVACY_MASK_TEXT = "••••••"');
      expect(privacyTsx).toContain('data-privacy-amount="true"');
      expect(privacyTsx).toContain("data-privacy-masked={effectiveMasked");
      expect(privacyTsx).toContain("aria-label={effectiveMasked ? hiddenLabel : undefined}");
      expect(privacyTsx).not.toMatch(/style=\{\{/);
      expect(privacyTsx).not.toMatch(/\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/i);

      const motionTsx = fs.readFileSync(
        path.join(REPO_ROOT, "packages/ui/src/motion.tsx"),
        "utf8",
      );
      expect(motionTsx).toContain("useUiPrivacyMask");
      expect(motionTsx).toContain("PRIVACY_MASK_TEXT");
      expect(motionTsx).toContain(
        "aria-label={effectiveMasked ? hiddenLabel : exactFormatted}",
      );
      expect(motionTsx).not.toMatch(/style=\{\{/);

      const ctxSrc = fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/treso/PrivacyModeContext.tsx"),
        "utf8",
      );
      expect(ctxSrc).not.toMatch(/\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/i);
      expect(ctxSrc).toContain("UiPrivacyProvider");

      // Key financial views must import privacy primitives from @tresorium/ui
      const maskedScreens = [
        "apps/web/src/features/Dashboard.tsx",
        "apps/web/src/features/WealthHub.tsx",
        "apps/web/src/features/QuickEntry.tsx",
        "apps/web/src/features/Accounts.tsx",
        "apps/web/src/features/Cashflow.tsx",
        "apps/web/src/features/Budgets.tsx",
        "apps/web/src/features/Goals.tsx",
        "apps/web/src/features/Portfolio.tsx",
        "apps/web/src/features/NetWorth.tsx",
        "apps/web/src/features/Archive.tsx",
        "apps/web/src/features/Receipt.tsx",
        "apps/web/src/features/Allowances.tsx",
        "apps/web/src/features/Business.tsx",
      ];
      for (const rel of maskedScreens) {
        const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
        expect(src, `${rel} must use MoneyAmount or useUiPrivacyMask`).toMatch(
          /MoneyAmount|useUiPrivacyMask/,
        );
      }
    });
  });

  describe("P0-02: Unified /transactions entry kind query parsing (?kind= & legacy ?mode=)", () => {
    it("parses ?kind=income|expense|transfer and supports backward-compatible ?mode=", () => {
      expect(parseTransactionsFilter("?kind=income").entryKind).toBe("income");
      expect(parseTransactionsFilter("?kind=expense").entryKind).toBe("expense");
      expect(parseTransactionsFilter("?kind=transfer").entryKind).toBe("transfer");
      expect(parseTransactionsFilter("?mode=income").entryKind).toBe("income");
      expect(parseTransactionsFilter("?mode=transfer").entryKind).toBe("transfer");
      // Canonical ?kind= wins over legacy ?mode=
      expect(parseTransactionsFilter("?kind=income&mode=expense").entryKind).toBe(
        "income",
      );
      expect(parseTransactionsFilter("?kind=unknown").entryKind).toBeNull();

      // Verify Dashboard, main.tsx (Mobile Dock), and CommandPalette use canonical ?kind=
      const mainSrc = fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/main.tsx"),
        "utf8",
      );
      expect(mainSrc).toContain("/transactions?kind=income");
      expect(mainSrc).toContain("/transactions?kind=expense");
      expect(mainSrc).toContain("/transactions?kind=transfer");
      expect(mainSrc).not.toContain("/transactions?mode=");

      const cmdkSrc = fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/components/CommandPalette.tsx"),
        "utf8",
      );
      expect(cmdkSrc).toContain("/transactions?kind=income");
      expect(cmdkSrc).toContain("/transactions?kind=expense");
      expect(cmdkSrc).not.toContain("/transactions?mode=");
    });
  });

  describe("P0-03 & P0-04: Dashboard Net Worth receivables reconciliation & WealthHub valuation status", () => {
    it("reconciles liquid + invested + illiquid + receivables - liabilities === reported total", () => {
      const result = computeDashboardWealthBreakdown({
        cashMinor: "1000000",
        brokerMinor: "500000",
        walletMinor: "25000",
        manualCryptoMinor: "50000",
        metalsMinor: "100000",
        bondsMinor: "200000",
        propertyMinor: "40000000",
        receivablesMinor: "350000",
        liabilitiesMinor: "15000000",
        totalMinor: "27225000",
      });

      expect(result.liquidMinor).toBe(1000000n);
      expect(result.investedMinor).toBe(875000n);
      expect(result.illiquidMinor).toBe(40000000n);
      expect(result.receivablesMinor).toBe(350000n);
      expect(result.liabilitiesMinor).toBe(15000000n);
      expect(result.computedTotalMinor).toBe(27225000n);
      expect(result.discrepancyMinor).toBe(0n);
    });

    it("distinguishes complete, partial, cash_only, error, and tile unvalued vs valued 0", () => {
      const partial = evaluateWealthHubStatus({
        latestDay: {
          day: "2026-12-26",
          cashMinor: "500000",
          brokerMinor: "0",
          walletMinor: "0",
          manualCryptoMinor: "120000",
          metalsMinor: "0",
          propertyMinor: "0",
          bondsMinor: "0",
          receivablesMinor: "0",
          liabilitiesMinor: "0",
          totalMinor: "620000",
          isComplete: false,
          missing: [
            { kind: "broker_quote", instrument: "BROKER:VWCE" },
            { kind: "crypto_quote", instrument: "CRYPTO:ETH" },
          ],
        },
        sameCurrencyCashTotal: 500000n,
        investmentsModuleEnabled: true,
        netWorthError: false,
      });

      expect(partial.mode).toBe("partial");
      expect(partial.asOfDay).toBe("2026-12-26");
      expect(partial.missingCount).toBe(2);
      // Zero with a missing quote is "unvalued", NOT a genuine 0.00!
      expect(partial.tileStates.investments).toBe("unvalued");
      // Non-zero with a missing quote is "partial"
      expect(partial.tileStates.crypto).toBe("partial");
      // Zero without missing quotes is genuinely "valued"
      expect(partial.tileStates.metals).toBe("valued");
      expect(partial.tileStates.accounts).toBe("valued");

      const cashOnly = evaluateWealthHubStatus({
        latestDay: null,
        sameCurrencyCashTotal: 250000n,
        investmentsModuleEnabled: false,
        netWorthError: false,
      });
      expect(cashOnly.mode).toBe("cash_only");
      expect(cashOnly.tileStates.investments).toBe("unvalued");

      const err = evaluateWealthHubStatus({
        latestDay: null,
        sameCurrencyCashTotal: 250000n,
        investmentsModuleEnabled: true,
        netWorthError: true,
      });
      expect(err.mode).toBe("error");
    });
  });

  describe("P0-06, P0-07, P0-08, P0-09: Safety dialogs, dirty isolation & stale-preview guards", () => {
    it("guards destructive/financial mutations in PersonalLoans, Receipt, Settlement, and Bonds", () => {
      const loansSrc = fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/features/PersonalLoans.tsx"),
        "utf8",
      );
      expect(loansSrc).toContain("personal-loan-delete-dialog");
      expect(loansSrc).toContain("personal-loan-delete-impact");
      expect(loansSrc).toContain("personal-loan-delete-confirm");

      const receiptSrc = fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/features/Receipt.tsx"),
        "utf8",
      );
      expect(receiptSrc).toContain("syncMetadataFromDetail");
      expect(receiptSrc).toContain("syncLinksFromDetail");
      expect(receiptSrc).toContain("syncItemsFromDetail");
      expect(receiptSrc).toContain("receipt-metadata-dirty");
      expect(receiptSrc).toContain("receipt-links-dirty");
      expect(receiptSrc).toContain("receipt-items-dirty");

      const settlementSrc = fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/features/Settlement.tsx"),
        "utf8",
      );
      expect(settlementSrc).toContain("FrozenSettlementPreview");
      expect(settlementSrc).toContain("previewReqSeqRef");
      expect(settlementSrc).toContain("transactionId: approvedTxId");
      expect(settlementSrc).toContain("label: approvedLabel");

      const bondsSrc = fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/features/Bonds.tsx"),
        "utf8",
      );
      expect(bondsSrc).toContain("simCalculatedFor");
      expect(bondsSrc).toContain("isSimulationCurrent");
      expect(bondsSrc).toContain("bonds-sim-stale-notice");
      expect(bondsSrc).toContain("bonds-confirm-redeem-btn");
    });
  });

  describe("P0-10: TaxReport overarching status & export metadata enrichment", () => {
    it("flags rules_mismatch when report year differs from regulations version year", () => {
      expect(extractRegulationsYear("PL-PIT-38-2025-MF-v1")).toBe(2025);

      const mismatch = evaluateTaxReportStatus({
        year: 2026,
        regulationsVersion: "PL-PIT-38-2025-MF-v1",
        complete: true,
        missingFxItemIds: [],
        exclusions: [{ code: "IKE_EXEMPT" }],
        warnings: [{ code: "DRAFT_NOT_FOR_FILING" }],
      });
      expect(mismatch.status).toBe("rules_mismatch");
      expect(mismatch.rulesYearMismatch).toBe(true);
      expect(mismatch.isPartialOrUnverified).toBe(true);

      const incomplete = evaluateTaxReportStatus({
        year: 2025,
        regulationsVersion: "PL-PIT-38-2025-MF-v1",
        complete: false,
        missingFxItemIds: ["evt-1"],
        exclusions: [],
        warnings: [],
      });
      expect(incomplete.status).toBe("incomplete");

      const partialExcl = evaluateTaxReportStatus({
        year: 2025,
        regulationsVersion: "PL-PIT-38-2025-MF-v1",
        complete: true,
        missingFxItemIds: [],
        exclusions: [{ code: "CRYPTO_EXCLUDED" }],
        warnings: [],
      });
      expect(partialExcl.status).toBe("partial_exclusions");

      const json = enrichPit38ExportJson({ year: 2026, rows: [] }, mismatch);
      expect(json.exportContext).toMatchObject({
        reportStatus: "rules_mismatch",
        reportYear: 2026,
        regulationsVersion: "PL-PIT-38-2025-MF-v1",
        regulationsYear: 2025,
        rulesYearMismatch: true,
        exclusionsCount: 1,
        draftOnly: true,
        filingSupported: false,
      });

      const csv = enrichPit38ExportCsv("col1,col2,col3\nval1,val2,val3", mismatch);
      const lines = csv.split("\n");
      expect(lines[0]).toBe("col1,col2,col3");
      expect(lines[1]).toContain(
        "meta_status,2026,PL-PIT-38-2025-MF-v1,rules_mismatch,RULES_YEAR_MISMATCH",
      );
      expect(lines[2]).toBe("val1,val2,val3");
    });
  });

  describe("P0-11: EmergencyVault export scope vs checked selection synchronization", () => {
    it("blocks silent omission when checked shared entries are outside exportView='mine'", () => {
      expect(scopeMatchesExportView("private", "mine")).toBe(true);
      expect(scopeMatchesExportView("shared", "mine")).toBe(false);
      expect(scopeMatchesExportView("shared", "all")).toBe(true);

      const items = [
        { id: "i1", visibility: "private" as const },
        { id: "i2", visibility: "shared" as const },
      ];
      const inventory = [{ id: "inv1", visibility: "shared" as const }];

      const mismatch = summarizeEmergencyExportSelection({
        items,
        inventoryEntries: inventory,
        exportView: "mine",
        exportSelectionMode: "explicit",
        selectedItemIds: ["i1", "i2"],
        selectedInventoryIds: ["inv1"],
      });

      expect(mismatch.includedItemIds).toEqual(["i1"]);
      expect(mismatch.excludedItemIds).toEqual(["i2"]);
      expect(mismatch.excludedInventoryIds).toEqual(["inv1"]);
      expect(mismatch.totalIncludedCount).toBe(1);
      expect(mismatch.totalExcludedCount).toBe(2);
      expect(mismatch.hasScopeMismatch).toBe(true);
      expect(mismatch.canExport).toBe(false);

      const widened = summarizeEmergencyExportSelection({
        items,
        inventoryEntries: inventory,
        exportView: "all",
        exportSelectionMode: "explicit",
        selectedItemIds: ["i1", "i2"],
        selectedInventoryIds: ["inv1"],
      });
      expect(widened.hasScopeMismatch).toBe(false);
      expect(widened.totalIncludedCount).toBe(3);
      expect(widened.canExport).toBe(true);
    });
  });

  describe("P0-12 & P0-05: Accurate Export & Subscription copy across all 22 locales", () => {
    it("never claims receipt/invoice ZIP inclusion is postponed to M2 in any of the 22 locales", () => {
      for (const locale of ALL_22_LOCALES) {
        const importJson = JSON.parse(
          fs.readFileSync(
            path.join(REPO_ROOT, "apps/web/src/locales", locale, "import.json"),
            "utf8",
          ),
        ) as { export: { archive: { documentsM2Note: string } } };
        const note = importJson.export.archive.documentsM2Note;
        expect(note, `${locale} export.archive.documentsM2Note`).not.toMatch(/\bM2\b/);
        expect(note.length).toBeGreaterThan(20);
      }
    });

    it("provides explicit provider-cancellation warning copy for Subscriptions in all 22 locales", () => {
      for (const locale of ALL_22_LOCALES) {
        const planningJson = JSON.parse(
          fs.readFileSync(
            path.join(REPO_ROOT, "apps/web/src/locales", locale, "planning.json"),
            "utf8",
          ),
        ) as {
          subscriptions: {
            cancelButton: string;
            cancelDialog: { providerWarning: string; confirm: string };
          };
        };
        expect(
          planningJson.subscriptions.cancelDialog.providerWarning.length,
        ).toBeGreaterThan(25);
        expect(planningJson.subscriptions.cancelDialog.confirm.length).toBeGreaterThan(
          3,
        );
      }
    });
  });

  describe("P0-13: JDG navigation 'For accountant' routes to AccountantPack (not full DB export)", () => {
    it("places accountant_pack as the 5th JDG pillar and maps accountant command keywords to /business/accountant", () => {
      const nav = buildNavigationModel({
        navMode: "simple",
        workspaceKind: "business",
        enabledModules: ["business", "receipts_invoices"],
        onboardingCompleted: true,
      });
      expect(nav.primaryIds).toContain("accountant_pack");
      expect(nav.primaryIds).not.toContain("export");
      expect(nav.allItemIds).toContain("export");

      const destinations = buildCommandDestinations({
        enabledModules: ["business", "receipts_invoices"],
        workspaceKind: "business",
      });
      const accDest = destinations.find((d) => d.routeId === "accountant_pack");
      expect(accDest).toBeDefined();
      expect(accDest?.path).toBe("/business/accountant");
      expect(accDest?.keywords).toContain("ksiegowa");
    });
  });

  describe("P0-14 & P0-15: Business JDG reserves hydration, anti-zeroing guard & period dirty tracking", () => {
    it("hydrates existing saved reserves instead of defaulting to 0 and detects unintended reductions", () => {
      const baseline = buildManualReservesSnapshot(
        [
          { kind: "zus", dueOn: "2026-11-20", amountMinor: "150000", currency: "PLN" },
          { kind: "pit", dueOn: "2026-11-20", amountMinor: "80000", currency: "PLN" },
          { kind: "vat", dueOn: "2026-11-25", amountMinor: "40000", currency: "PLN" },
        ],
        "2026-11",
        "PLN",
      );

      expect(baseline.zusText).toBe("1500.00");
      expect(baseline.pitText).toBe("800.00");
      expect(baseline.vatText).toBe("400.00");
      expect(baseline.zusDueOn).toBe("2026-11-20");
      expect(baseline.pitDueOn).toBe("2026-11-20");
      expect(baseline.vatDueOn).toBe("2026-11-25");
      expect(baseline.hasSavedReserves).toBe(true);

      // Clean state right after hydration (each tax kind retains its own due date)
      expect(
        isManualReservesDirty(baseline, {
          zusInput: "1500.00",
          pitInput: "800.00",
          vatInput: "400.00",
          zusDueOnInput: "2026-11-20",
          pitDueOnInput: "2026-11-20",
          vatDueOnInput: "2026-11-25",
        }),
      ).toBe(false);

      // Increasing PIT while keeping ZUS and VAT intact triggers NO reduction warning
      expect(
        isManualReservesDirty(baseline, {
          zusInput: "1500.00",
          pitInput: "950.00",
          vatInput: "400.00",
          zusDueOnInput: "2026-11-20",
          pitDueOnInput: "2026-11-20",
          vatDueOnInput: "2026-11-25",
        }),
      ).toBe(true);
      expect(
        detectReducedReserves(baseline, {
          zus: 150000n,
          pit: 95000n,
          vat: 40000n,
        }),
      ).toEqual([]);

      // Accidentally zeroing ZUS is flagged before overwrite
      const reduced = detectReducedReserves(baseline, {
        zus: 0n,
        pit: 80000n,
        vat: 40000n,
      });
      expect(reduced).toEqual([
        { kind: "zus", previousMinor: 150000n, nextMinor: 0n },
      ]);

      // Calc profile dirty detection
      expect(isCalcProfileDirty(DEFAULT_CALC_PROFILE_INPUTS)).toBe(false);
      expect(
        isCalcProfileDirty({ ...DEFAULT_CALC_PROFILE_INPUTS, revenue: "12000" }),
      ).toBe(true);
    });
  });
});
