import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ModuleKey } from "../../packages/core/src/index.js";
import { summarizeBondTotals } from "../../apps/web/src/lib/bondsSummary.js";
import {
  buildManualReservesSnapshot,
  detectChangedDueDates,
  filterReservesForPeriodProfile,
  isManualReservesDirty,
} from "../../apps/web/src/lib/businessReservesState.js";
import { selectUrgentContracts } from "../../apps/web/src/lib/contractsUrgency.js";
import { summarizeCryptoHoldings } from "../../apps/web/src/lib/cryptoSummary.js";
import {
  loadedViewCoversExportView,
  summarizeEmergencyExportSelection,
} from "../../apps/web/src/lib/emergencyExportSelection.js";
import {
  resolveEffectiveOnboardingPreset,
  resolveSafeOnboardingSubmit,
} from "../../apps/web/src/lib/onboardingPresets.js";
import { evaluatePortfolioRealizedKpi } from "../../apps/web/src/lib/portfolioSummary.js";
import { mergeCreatedTransactionLinks } from "../../apps/web/src/lib/receiptDraftState.js";
import {
  serializeSettlementPreviewSnapshot,
  settlementPreviewMatches,
} from "../../apps/web/src/lib/settlementSnapshot.js";
import {
  enrichPit38ExportCsv,
  enrichPit38ExportJson,
  extractTaxStatusFromWorkingPaper,
} from "../../apps/web/src/lib/taxReportStatus.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const FEATURES_DIR = path.join(REPO_ROOT, "apps/web/src/features");

describe("UX Audit Wave 4: Go-Live Stabilization Regression Suite", () => {
  describe("#1 Crypto holdings net open aggregation after sells", () => {
    it("values only the remaining 0.3 BTC after buying 1.0 BTC and selling 0.7 BTC (never 1.0 BTC)", () => {
      // 1 BTC = 400_000.00 PLN (spotQuote: 400000 / 1)
      const summary = summarizeCryptoHoldings({
        baseCurrency: "PLN",
        assetPrices: [
          {
            coingeckoId: "bitcoin",
            visibility: "private",
            currency: "PLN",
            spotQuote: { value: { n: "400000", d: "1" }, currency: "PLN" },
          },
        ],
        manualPositions: [
          {
            visibility: "private",
            tradeKind: "buy",
            chain: "bitcoin",
            coingeckoId: "bitcoin",
            symbol: "BTC",
            quantity: { atoms: "100000000", scale: 8 }, // 1.0 BTC
            valuation: { minor: "40000000", currency: "PLN" },
          },
          {
            visibility: "private",
            tradeKind: "sell",
            chain: "bitcoin",
            coingeckoId: "bitcoin",
            symbol: "BTC",
            quantity: { atoms: "70000000", scale: 8 }, // 0.7 BTC
            valuation: { minor: "28000000", currency: "PLN" },
          },
        ],
        addresses: [],
      });

      // 0.3 BTC * 400,000 PLN = 120,000.00 PLN = 12_000_000 minor
      expect(summary.manualTotalMinor).toBe(12_000_000n);
      expect(summary.manualOpenAssetCount).toBe(1);
      expect(summary.manualValuedCount).toBe(1);
      expect(summary.manualUnvaluedCount).toBe(0);
      expect(summary.manualAllClosed).toBe(false);
    });

    it("returns 0 minor and manualAllClosed=true when an entire position is sold or withdrawn", () => {
      const summary = summarizeCryptoHoldings({
        baseCurrency: "PLN",
        assetPrices: [
          {
            coingeckoId: "ethereum",
            visibility: "private",
            currency: "PLN",
            spotQuote: { value: { n: "10000", d: "1" }, currency: "PLN" },
          },
        ],
        manualPositions: [
          {
            visibility: "private",
            tradeKind: "deposit",
            chain: "ethereum",
            coingeckoId: "ethereum",
            symbol: "ETH",
            quantity: { atoms: "2000000", scale: 6 }, // 2.0 ETH
            valuation: { minor: "2000000", currency: "PLN" },
          },
          {
            visibility: "private",
            tradeKind: "fee",
            chain: "ethereum",
            coingeckoId: "ethereum",
            symbol: "ETH",
            quantity: { atoms: "10000", scale: 6 }, // fee does not add or subtract held balance
            valuation: { minor: "10000", currency: "PLN" },
          },
          {
            visibility: "private",
            tradeKind: "withdrawal",
            chain: "ethereum",
            coingeckoId: "ethereum",
            symbol: "ETH",
            quantity: { atoms: "2000000", scale: 6 }, // -2.0 ETH
            valuation: { minor: "2000000", currency: "PLN" },
          },
        ],
        addresses: [],
      });

      expect(summary.manualTotalMinor).toBe(0n);
      expect(summary.manualOpenAssetCount).toBe(0);
      expect(summary.manualAllClosed).toBe(true);
    });

    it("falls back proportionally to buy valuation when spotQuote is absent and scales atoms across precision", () => {
      const summary = summarizeCryptoHoldings({
        baseCurrency: "PLN",
        assetPrices: [],
        manualPositions: [
          {
            visibility: "private",
            tradeKind: "buy",
            chain: "bitcoin",
            coingeckoId: "bitcoin",
            symbol: "BTC",
            quantity: { atoms: "10", scale: 1 }, // 1.0 BTC
            valuation: { minor: "30000000", currency: "PLN" }, // 300,000 PLN
          },
          {
            visibility: "private",
            tradeKind: "sell",
            chain: "bitcoin",
            coingeckoId: "bitcoin",
            symbol: "BTC",
            quantity: { atoms: "75", scale: 2 }, // 0.75 BTC
            valuation: null,
          },
        ],
        addresses: [
          {
            archivedAt: null,
            valuation: { minor: "500000", currency: "PLN" },
          },
          {
            archivedAt: "2026-01-01T00:00:00Z",
            valuation: { minor: "999999", currency: "PLN" },
          },
        ],
      });

      // Remaining 0.25 BTC of 300,000 PLN = 75,000.00 PLN = 7_500_000 minor
      expect(summary.manualTotalMinor).toBe(7_500_000n);
      expect(summary.manualValuedCount).toBe(1);
      expect(summary.observedTotalMinor).toBe(500_000n);
      expect(summary.observedValuedCount).toBe(1);
    });
  });

  describe("#2 Portfolio uncomputed realized FIFO P&L", () => {
    it("never turns uncomputed realized P&L into 0,00 zł even when dividends are 0", () => {
      const kpi = evaluatePortfolioRealizedKpi({
        realized: { status: "not_computed", gainPln: null },
        dividends: { netPln: "0" },
      });
      expect(kpi.combinedGainPln).toBeNull();
      expect(kpi.realizedNotComputed).toBe(true);
      expect(kpi.dividendsNetPln).toBe("0");
    });

    it("preserves standalone net dividends while keeping combinedGainPln null when FIFO is uncomputed", () => {
      const kpi = evaluatePortfolioRealizedKpi({
        realized: { status: "not_computed", gainPln: null },
        dividends: { netPln: "14500" },
      });
      expect(kpi.combinedGainPln).toBeNull();
      expect(kpi.realizedNotComputed).toBe(true);
      expect(kpi.dividendsNetPln).toBe("14500");
    });

    it("distinguishes real computed 0,00 zł from uncomputed status", () => {
      const zeroComputed = evaluatePortfolioRealizedKpi({
        realized: { status: "computed", gainPln: "0" },
        dividends: { netPln: "0" },
      });
      expect(zeroComputed.combinedGainPln).toBe("0");
      expect(zeroComputed.realizedNotComputed).toBe(false);

      const positive = evaluatePortfolioRealizedKpi({
        realized: { status: "computed", gainPln: "25000" },
        dividends: { netPln: "5000" },
      });
      expect(positive.combinedGainPln).toBe("30000");
      expect(positive.realizedNotComputed).toBe(false);
    });
  });

  describe("#3 Bonds partial/unvalued totals", () => {
    it("marks partial valuation when some active bond positions lack valuation", () => {
      const totals = summarizeBondTotals([
        {
          position: { redeemedOn: null },
          valuation: { redemptionMinor: "1050000", accruedMinor: "50000" },
        },
        {
          position: { redeemedOn: null },
          valuation: null,
        },
        {
          position: { redeemedOn: null },
          valuation: null,
        },
        {
          position: { redeemedOn: "2026-01-15" },
          valuation: { redemptionMinor: "9999999", accruedMinor: "1111" },
        },
      ]);

      expect(totals.activeCount).toBe(3);
      expect(totals.valuedCount).toBe(1);
      expect(totals.unvaluedCount).toBe(2);
      expect(totals.isPartial).toBe(true);
      expect(totals.isAllUnvalued).toBe(false);
      expect(totals.redemptionMinor).toBe("1050000");
      expect(totals.accruedMinor).toBe("50000");
    });

    it("returns null totals and isAllUnvalued=true when active bonds have 0 valuations", () => {
      const totals = summarizeBondTotals([
        { position: { redeemedOn: null }, valuation: null },
        { position: { redeemedOn: null }, valuation: null },
      ]);

      expect(totals.activeCount).toBe(2);
      expect(totals.valuedCount).toBe(0);
      expect(totals.isAllUnvalued).toBe(true);
      expect(totals.isPartial).toBe(false);
      expect(totals.redemptionMinor).toBeNull();
      expect(totals.accruedMinor).toBeNull();
    });
  });

  describe("#4 TaxReport export status derived from exported workingPaper snapshot", () => {
    it("extracts exact year, rulesVersion, and exclusions directly from exported workingPaper", () => {
      const status = extractTaxStatusFromWorkingPaper({
        year: 2025,
        regulationsVersion: "PL-2026-v1",
        complete: true,
        missingFxItemIds: [],
        exclusions: [{ code: "PHYSICAL_METALS_EXCLUDED" }],
        warnings: [{ code: "DRAFT_NOT_FOR_FILING" }],
      });

      expect(status).not.toBeNull();
      expect(status?.reportYear).toBe(2025);
      expect(status?.rulesYearMismatch).toBe(true);
      expect(status?.status).toBe("rules_mismatch");
      expect(status?.exclusionsCount).toBe(1);

      const jsonOut = enrichPit38ExportJson({ year: 2025 }, status!);
      expect(
        (jsonOut.exportContext as { reportYear: number }).reportYear,
      ).toBe(2025);

      const csvOut = enrichPit38ExportCsv("col1,col2\nval1,val2", status!);
      expect(csvOut).toContain("meta_status,2025,PL-2026-v1,rules_mismatch");
    });

    it("returns null for malformed workingPaper", () => {
      expect(extractTaxStatusFromWorkingPaper(null)).toBeNull();
      expect(extractTaxStatusFromWorkingPaper({ year: "2025" })).toBeNull();
    });
  });

  describe("#5 Business reserves per-kind due dates and strict periodYm profile filtering", () => {
    it("preserves ZUS=20, PIT=20, VAT=25 independently and detects due-date changes", () => {
      const profile = {
        id: "prof-2026-11",
        visibility: "shared" as const,
        periodStart: "2026-11-01",
        periodEnd: "2026-12-01",
      };
      const snapshot = buildManualReservesSnapshot(
        [
          {
            id: "r1",
            profileId: "prof-2026-11",
            visibility: "shared",
            kind: "zus",
            dueOn: "2026-11-20",
            amountMinor: "150000",
            currency: "PLN",
          },
          {
            id: "r2",
            profileId: "prof-2026-11",
            visibility: "shared",
            kind: "pit",
            dueOn: "2026-11-20",
            amountMinor: "80000",
            currency: "PLN",
          },
          {
            id: "r3",
            profileId: "prof-2026-11",
            visibility: "shared",
            kind: "vat",
            dueOn: "2026-11-25",
            amountMinor: "40000",
            currency: "PLN",
          },
        ],
        "2026-11",
        "PLN",
        profile,
      );

      expect(snapshot.zusDueOn).toBe("2026-11-20");
      expect(snapshot.pitDueOn).toBe("2026-11-20");
      expect(snapshot.vatDueOn).toBe("2026-11-25");
      expect(snapshot.hasAmbiguousDuplicates).toBe(false);

      expect(
        isManualReservesDirty(snapshot, {
          zusInput: "1500.00",
          pitInput: "800.00",
          vatInput: "400.00",
          zusDueOnInput: "2026-11-20",
          pitDueOnInput: "2026-11-20",
          vatDueOnInput: "2026-11-25",
        }),
      ).toBe(false);

      // Merging VAT into 20th is detected as dirty and as a changed due date
      expect(
        isManualReservesDirty(snapshot, {
          zusInput: "1500.00",
          pitInput: "800.00",
          vatInput: "400.00",
          zusDueOnInput: "2026-11-20",
          pitDueOnInput: "2026-11-20",
          vatDueOnInput: "2026-11-20",
        }),
      ).toBe(true);

      expect(
        detectChangedDueDates(snapshot, {
          zus: "2026-11-20",
          pit: "2026-11-20",
          vat: "2026-11-20",
        }),
      ).toEqual([
        {
          kind: "vat",
          previousDueOn: "2026-11-25",
          nextDueOn: "2026-11-20",
        },
      ]);
    });

    it("excludes prior-month reserves arriving in report only via dueOn when profile is null or from another period", () => {
      const priorMonthReserves = [
        {
          id: "oct-zus",
          profileId: "prof-2026-10",
          visibility: "shared" as const,
          kind: "zus" as const,
          dueOn: "2026-11-20",
          amountMinor: "210000",
          currency: "PLN",
        },
      ];

      // No profile yet for 2026-11 -> form must NOT hydrate October's reserve
      expect(
        filterReservesForPeriodProfile(priorMonthReserves, "2026-11", null),
      ).toEqual([]);

      const emptySnap = buildManualReservesSnapshot(
        priorMonthReserves,
        "2026-11",
        "PLN",
        null,
      );
      expect(emptySnap.hasSavedReserves).toBe(false);
      expect(emptySnap.zusMinor).toBe(0n);
      expect(emptySnap.vatDueOn).toBe("2026-11-25");

      // Profile exists for 2026-11, but report also includes October reserve with prof-2026-10
      const novProfile = {
        id: "prof-2026-11",
        visibility: "shared" as const,
        periodStart: "2026-11-01",
        periodEnd: "2026-12-01",
      };
      const filtered = filterReservesForPeriodProfile(
        [
          ...priorMonthReserves,
          {
            id: "nov-vat",
            profileId: "prof-2026-11",
            visibility: "shared" as const,
            kind: "vat" as const,
            dueOn: "2026-12-25",
            amountMinor: "50000",
            currency: "PLN",
          },
        ],
        "2026-11",
        novProfile,
      );
      expect(filtered).toHaveLength(1);
      expect(filtered[0]?.id).toBe("nov-vat");
    });

    it("flags ambiguous duplicate entries of the same tax kind in the same period", () => {
      const profile = {
        id: "prof-2026-11",
        visibility: "shared" as const,
        periodStart: "2026-11-01",
        periodEnd: "2026-12-01",
      };
      const snapshot = buildManualReservesSnapshot(
        [
          {
            id: "v1",
            profileId: "prof-2026-11",
            visibility: "shared",
            kind: "vat",
            dueOn: "2026-11-15",
            amountMinor: "20000",
            currency: "PLN",
          },
          {
            id: "v2",
            profileId: "prof-2026-11",
            visibility: "shared",
            kind: "vat",
            dueOn: "2026-11-25",
            amountMinor: "30000",
            currency: "PLN",
          },
        ],
        "2026-11",
        "PLN",
        profile,
      );
      expect(snapshot.hasAmbiguousDuplicates).toBe(true);
      expect(snapshot.ambiguousDuplicateKinds).toEqual(["vat"]);
    });
  });

  describe("#6 EmergencyVault scope sync and accurate 'all' summary", () => {
    it("blocks export with needsScopeSync=true when loadedView='mine' does not cover exportView='all'", () => {
      expect(loadedViewCoversExportView("mine", "all")).toBe(false);
      expect(loadedViewCoversExportView("ours", "all")).toBe(false);
      expect(loadedViewCoversExportView("all", "mine")).toBe(true);
      expect(loadedViewCoversExportView("all", "all")).toBe(true);

      const unsynced = summarizeEmergencyExportSelection({
        items: [{ id: "p1", visibility: "private" }],
        inventoryEntries: [],
        exportView: "all",
        loadedView: "mine",
        exportSelectionMode: "all_in_view",
        selectedItemIds: [],
        selectedInventoryIds: [],
      });
      expect(unsynced.needsScopeSync).toBe(true);
      expect(unsynced.canExport).toBe(false);

      const synced = summarizeEmergencyExportSelection({
        items: [
          { id: "p1", visibility: "private" },
          { id: "s1", visibility: "shared" },
        ],
        inventoryEntries: [{ id: "inv1", visibility: "shared" }],
        exportView: "all",
        loadedView: "all",
        exportSelectionMode: "all_in_view",
        selectedItemIds: [],
        selectedInventoryIds: [],
      });
      expect(synced.needsScopeSync).toBe(false);
      expect(synced.canExport).toBe(true);
      expect(synced.totalIncludedCount).toBe(3);
    });
  });

  describe("#7 Onboarding revisit preserves all previously enabled modules", () => {
    const ALL_RELEASED = new Set<ModuleKey>([
      "budgets",
      "goals",
      "subscriptions_cards",
      "receipts_invoices",
      "investments_net_worth",
      "household",
      "country_packs",
      "ai_assistant",
      "data_health",
      "inbox",
      "projects",
      "personal_loans",
      "contracts",
      "asset_costs",
      "personal_inflation",
      "family_allowances",
      "business",
    ]);

    it("resolves to 'custom' and preserves all enabled modules when savedPreset was 'simple'", () => {
      const currentlyEnabled: ModuleKey[] = [
        "budgets",
        "goals",
        "subscriptions_cards",
        "receipts_invoices",
        "investments_net_worth",
        "household",
        "country_packs",
        "projects",
        "contracts",
        "business",
      ];

      const effective = resolveEffectiveOnboardingPreset({
        savedPreset: "simple",
        enabledModules: currentlyEnabled,
        country: "PL",
        workspaceKind: "personal",
        releasedModules: ALL_RELEASED,
      });
      expect(effective).toBe("custom");

      const submitPayload = resolveSafeOnboardingSubmit({
        preset: effective,
        enabledModules: currentlyEnabled,
        country: "PL",
        workspaceKind: "personal",
        releasedModules: ALL_RELEASED,
      });
      expect(submitPayload.preset).toBe("custom");
      expect(new Set(submitPayload.enabledModules)).toEqual(
        new Set(currentlyEnabled),
      );
    });

    it("never allows a mismatched non-custom preset submit to silently drop active modules", () => {
      const enabled: ModuleKey[] = [
        "budgets",
        "country_packs",
        "contracts",
        "projects",
      ];
      const safe = resolveSafeOnboardingSubmit({
        preset: "simple",
        enabledModules: enabled,
        country: "PL",
        workspaceKind: "personal",
        releasedModules: ALL_RELEASED,
      });
      expect(safe.preset).toBe("custom");
      expect(new Set(safe.enabledModules)).toEqual(new Set(enabled));
    });
  });

  describe("#10 Receipt unsaved link preservation & Settlement preview snapshot", () => {
    it("preserves user's unsaved manual links when a new transaction is created from Receipt", () => {
      const unsavedManual = {
        transactionId: "tx-manual-unsaved",
        allocatedDecimal: "45.00",
        bookedOn: "2026-11-10",
        payee: "Sklep A",
        title: "Część 1",
        amountMinor: "-4500",
        currency: "PLN",
      };
      const createdByServer = {
        transactionId: "tx-new-created",
        allocatedDecimal: "35.90",
        bookedOn: "2026-11-10",
        payee: "Sklep B",
        title: "Nowa",
        amountMinor: "-3590",
        currency: "PLN",
      };

      const merged = mergeCreatedTransactionLinks({
        prevRows: [unsavedManual],
        serverRows: [createdByServer],
        isLinksDirty: true,
      });
      expect(merged.map((r) => r.transactionId)).toEqual([
        "tx-manual-unsaved",
        "tx-new-created",
      ]);

      const cleanMerged = mergeCreatedTransactionLinks({
        prevRows: [unsavedManual],
        serverRows: [createdByServer],
        isLinksDirty: false,
      });
      expect(cleanMerged.map((r) => r.transactionId)).toEqual([
        "tx-new-created",
      ]);
    });

    it("deterministically serializes UTF-8 settlement preview snapshots and detects any drift", () => {
      const a = {
        day: "2026-11-15",
        amount: { minor: "12345", currency: "pln" },
        label: "Prąd i gaz — listopad",
      };
      const b = {
        day: "2026-11-15",
        amount: { minor: "12345", currency: "PLN" },
        label: "Prąd i gaz — listopad",
      };
      const mutated = {
        ...b,
        amount: { minor: "19999", currency: "PLN" },
      };

      expect(serializeSettlementPreviewSnapshot(a)).toBe(
        serializeSettlementPreviewSnapshot(b),
      );
      expect(settlementPreviewMatches(a, b)).toBe(true);
      expect(settlementPreviewMatches(b, mutated)).toBe(false);
    });
  });

  describe("#17 Contracts urgent deadline matcher", () => {
    it("matches active contracts with decision='undecided' or null within 0..30 days and excludes decided/archived/distant ones", () => {
      const urgent = selectUrgentContracts(
        [
          {
            id: "c-undecided-5d",
            archivedAt: null,
            decision: "undecided",
            noticeDeadline: "2026-11-20",
          },
          {
            id: "c-null-2d",
            archivedAt: null,
            decision: null,
            noticeDeadline: "2026-11-17",
          },
          {
            id: "c-decided-keep",
            archivedAt: null,
            decision: "keep",
            noticeDeadline: "2026-11-16",
          },
          {
            id: "c-archived",
            archivedAt: "2026-11-01T00:00:00Z",
            decision: "undecided",
            noticeDeadline: "2026-11-16",
          },
          {
            id: "c-too-far",
            archivedAt: null,
            decision: "undecided",
            noticeDeadline: "2026-12-20",
          },
        ],
        "2026-11-15",
      );

      expect(urgent.map((u) => u.contract.id)).toEqual([
        "c-null-2d",
        "c-undecided-5d",
      ]);
      expect(urgent.map((u) => u.daysRemaining)).toEqual([2, 5]);
    });
  });

  describe("Static Wave 4 architecture & CSP safety invariants", () => {
    it("enforces NetWorth attributionLogo: false, Banks multiline textarea, Forecast confirm dialog, and AccountantPack business namespace page", () => {
      const netWorthSrc = fs.readFileSync(
        path.join(FEATURES_DIR, "NetWorth.tsx"),
        "utf8",
      );
      expect(netWorthSrc).toContain("attributionLogo: false");

      const banksSrc = fs.readFileSync(
        path.join(FEATURES_DIR, "Banks.tsx"),
        "utf8",
      );
      expect(banksSrc).toContain("<textarea");
      expect(banksSrc).toContain("tr-masked-textarea");
      expect(banksSrc).not.toMatch(/id="bank-cfg-private-key"[\s\S]{0,120}<input/);

      const forecastSrc = fs.readFileSync(
        path.join(FEATURES_DIR, "Forecast.tsx"),
        "utf8",
      );
      expect(forecastSrc).toContain("ConfirmDestructiveDialog");
      expect(forecastSrc).toContain("forecast-delete-flow-dialog");

      const accountantSrc = fs.readFileSync(
        path.join(FEATURES_DIR, "AccountantPack.tsx"),
        "utf8",
      );
      expect(accountantSrc).toContain("export function AccountantPackPage");
      expect(accountantSrc).toContain("business.accountantPackPageTitle");

      const mainSrc = fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/main.tsx"),
        "utf8",
      );
      expect(mainSrc).toMatch(
        /AccountantPackPage[\s\S]{0,160}ensureNamespacesLoaded\(\["business"\]\)/,
      );
    });

    it("enforces Privacy Mode MoneyAmount coverage in Inbox, Import, Property, Cashflow, and QuickEntry splits", () => {
      for (const file of ["Inbox.tsx", "Import.tsx", "Property.tsx", "Cashflow.tsx"]) {
        const src = fs.readFileSync(path.join(FEATURES_DIR, file), "utf8");
        expect(src, `${file} must use MoneyAmount or PRIVACY_MASK_TEXT`).toMatch(
          /MoneyAmount|PRIVACY_MASK_TEXT/,
        );
      }
      const qeSrc = fs.readFileSync(
        path.join(FEATURES_DIR, "QuickEntry.tsx"),
        "utf8",
      );
      expect(qeSrc).toContain("split-privacy-gate");
      expect(qeSrc).toContain("transactions-filter-account-badge");
    });
  });
});
