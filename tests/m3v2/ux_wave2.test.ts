import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildMobileDockSlots } from "../../apps/web/src/lib/navConfig.js";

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

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

describe("UX Audit Wave 2 (Decomposed Kombajny, JDG Workspace, Unified AI/Treso & Mobile Hierarchy)", () => {
  describe("Pillar 1: Tabs/Collapsible primitives, CSP hygiene & 6 decomposed screens", () => {
    it("exports Radix Tabs & Collapsible primitives from @tresorium/ui and defines .tr-input & .tr-tabs tokens", () => {
      const uiIndex = readRepoFile("packages/ui/src/index.ts");
      for (const sym of [
        "Tabs",
        "TabsList",
        "TabsTrigger",
        "TabsContent",
        "Collapsible",
        "CollapsibleTrigger",
        "CollapsibleContent",
      ]) {
        expect(uiIndex).toContain(sym);
      }

      const tokensCss = readRepoFile("packages/ui/src/tokens.css");
      expect(tokensCss).toContain(".tr-input");
      expect(tokensCss).toContain(".tr-tabs-list");
      expect(tokensCss).toContain(".tr-tabs-trigger");
    });

    it("enforces zero inline style={{...}} across all Wave 2 modified components (strict CSP)", () => {
      const wave2Files = [
        "packages/ui/src/Controls.tsx",
        "apps/web/src/features/NetWorth.tsx",
        "apps/web/src/features/Fire.tsx",
        "apps/web/src/features/Portfolio.tsx",
        "apps/web/src/features/BrokerSync.tsx",
        "apps/web/src/features/Rebalance.tsx",
        "apps/web/src/features/Allowances.tsx",
        "apps/web/src/features/EmergencyVault.tsx",
        "apps/web/src/features/PersonalLoans.tsx",
        "apps/web/src/features/Capture.tsx",
        "apps/web/src/features/Archive.tsx",
        "apps/web/src/features/Receipt.tsx",
        "apps/web/src/features/Business.tsx",
        "apps/web/src/features/AccountantPack.tsx",
        "apps/web/src/features/Dashboard.tsx",
        "apps/web/src/features/ViewSwitcher.tsx",
        "apps/web/src/features/Assistant.tsx",
        "apps/web/src/features/Connections.tsx",
        "apps/web/src/features/AiSettings.tsx",
        "apps/web/src/features/Suggestions.tsx",
        "apps/web/src/treso/TresoChat.tsx",
        "apps/web/src/treso/TresoLocalWorkbench.tsx",
        "apps/web/src/features/Accounts.tsx",
        "apps/web/src/features/Budgets.tsx",
        "apps/web/src/features/Goals.tsx",
        "apps/web/src/features/Contracts.tsx",
        "apps/web/src/features/Bonds.tsx",
        "apps/web/src/features/Crypto.tsx",
        "apps/web/src/features/Metals.tsx",
        "apps/web/src/features/Valuations.tsx",
        "apps/web/src/features/Property.tsx",
        "apps/web/src/features/DataHealth.tsx",
        "apps/web/src/features/Import.tsx",
      ];
      for (const rel of wave2Files) {
        const src = readRepoFile(rel);
        expect(src, `${rel} must not use inline style={{}}`).not.toMatch(
          /style=\{\{/,
        );
      }
    });

    it("decomposes NetWorth, Portfolio/BrokerSync/Rebalance, Allowances, EmergencyVault, PersonalLoans & Receipt", () => {
      const netWorth = readRepoFile("apps/web/src/features/NetWorth.tsx");
      expect(netWorth).toContain('data-testid="net-worth-tabs"');
      expect(netWorth).toContain('data-testid="net-worth-tab-fire"');
      expect(netWorth).toContain("setChartHost");

      const fire = readRepoFile("apps/web/src/features/Fire.tsx");
      expect(fire).toContain('data-testid="fire-data-origin-badge"');
      expect(fire).toContain('data-testid="fire-sample-banner"');
      expect(fire).toContain('data-testid="fire-load-actual-btn"');

      const portfolio = readRepoFile("apps/web/src/features/Portfolio.tsx");
      expect(portfolio).toContain('data-testid="portfolio-tabs"');
      expect(portfolio).toContain('data-testid="portfolio-summary-kpis"');
      expect(portfolio).toContain('t("portfolio.quantityWithUnit"');

      const brokerSync = readRepoFile("apps/web/src/features/BrokerSync.tsx");
      expect(brokerSync).toContain('data-testid="broker-file-only-notice"');

      const rebalance = readRepoFile("apps/web/src/features/Rebalance.tsx");
      expect(rebalance).toContain('data-testid="rebalance-source-prompt"');
      expect(rebalance).toContain('data-testid="rebalance-load-sample-btn"');

      const allowances = readRepoFile("apps/web/src/features/Allowances.tsx");
      expect(allowances).toContain("formatMoney");
      expect(allowances).toContain('data-testid="allowance-toggle-create-btn"');
      expect(allowances).toContain('t("familyAllowances.historyGrantWithPeriod"');

      const vault = readRepoFile("apps/web/src/features/EmergencyVault.tsx");
      expect(vault).toContain('data-testid="emergency-vault-toggle-form-btn"');
      expect(vault).toContain('t("emergencyVault.statusEmpty")');

      const loans = readRepoFile("apps/web/src/features/PersonalLoans.tsx");
      expect(loans).toContain('data-testid="pl-toggle-forms-btn"');
      expect(loans).toContain('t("personalLoans.claims.directionReceivable"');
      expect(loans).toContain('t("personalLoans.claims.directionPayable"');

      const capture = readRepoFile("apps/web/src/features/Capture.tsx");
      expect(capture).toContain('data-testid="capture-scope-private"');
      expect(capture).toContain('data-testid="capture-scope-shared"');

      const archive = readRepoFile("apps/web/src/features/Archive.tsx");
      expect(archive).toContain('data-testid="archive-warranty-toggle-btn"');
      expect(archive).toContain('data-testid="archive-limit-notice"');

      const receipt = readRepoFile("apps/web/src/features/Receipt.tsx");
      expect(receipt).toContain('data-testid="receipt-tabs"');
      expect(receipt).toContain('t("receipt.backToArchive")');

      const mainSrc = readRepoFile("apps/web/src/main.tsx");
      expect(mainSrc).toContain('onBack={() => navigate("/archive")}');
    });
  });

  describe("Pillar 2: Dedicated JDG Business Workspace, Dashboard & Mobile Dock", () => {
    it("switches mobile dock slot 4 to Business (Costs & Tax) in business workspaces while keeping Wealth Hub in personal workspaces", () => {
      const personalSlots = buildMobileDockSlots("personal");
      expect(personalSlots.map((s) => s.id)).toEqual([
        "dashboard",
        "transactions",
        "quick_add",
        "wealth",
        "more",
      ]);

      const businessSlots = buildMobileDockSlots("business");
      expect(businessSlots.map((s) => s.id)).toEqual([
        "dashboard",
        "transactions",
        "quick_add",
        "business",
        "more",
      ]);
      expect(businessSlots[1]?.labelKey).toBe("nav.businessIncome");
      expect(businessSlots[3]?.testId).toBe("mobile-dock-business");
      expect(businessSlots[3]?.labelKey).toBe("nav.businessCosts");
    });

    it("hides irrelevant Mine/Ours/All radiogroup in business workspaces and enforces safe JDG reserve & negative-cash copy", () => {
      const viewSwitcher = readRepoFile("apps/web/src/features/ViewSwitcher.tsx");
      expect(viewSwitcher).toContain('workspaceKind === "business"');
      expect(viewSwitcher).toContain('`${testIdPrefix}-business-badge`');

      const business = readRepoFile("apps/web/src/features/Business.tsx");
      expect(business).toContain('data-testid="business-tabs"');
      expect(business).toContain('data-testid="business-existing-workspaces-card"');
      expect(business).toContain('"business-switch-existing-btn"');
      expect(business).toContain('t("business.markReservePaidAction")');
      expect(business).toContain("business.costOptions.ownership.");
      expect(business).toContain('data-testid="business-calc-sample-badge"');

      const dashboard = readRepoFile("apps/web/src/features/Dashboard.tsx");
      expect(dashboard).toContain('data-testid="business-dashboard-panel"');
      expect(dashboard).toContain(
        'data-testid="dashboard-business-negative-cash-alert"',
      );
      expect(dashboard).toContain('t("dashboard.business.tresoNoteNegativeCash")');
    });
  });

  describe("Pillar 3: Unified AI & Treso Ecosystem", () => {
    it("unifies local Treso mode naming across core.json & ai.json (PL & EN)", () => {
      const plCore = JSON.parse(readRepoFile("apps/web/src/locales/pl/core.json"));
      const plAi = JSON.parse(readRepoFile("apps/web/src/locales/pl/ai.json"));
      expect(plCore.treso.modeABadge).toBe("Tryb lokalny (bez AI)");
      expect(plCore.treso.zeroAiFooter).toBe("Tryb lokalny (bez AI)");
      expect(plAi.tresoWorkbench.zeroLlmBadge).toBe("Tryb lokalny (bez AI)");

      const enCore = JSON.parse(readRepoFile("apps/web/src/locales/en/core.json"));
      const enAi = JSON.parse(readRepoFile("apps/web/src/locales/en/ai.json"));
      expect(enCore.treso.modeABadge).toBe("Local mode (no AI)");
      expect(enCore.treso.zeroAiFooter).toBe("Local mode (no AI)");
      expect(enAi.tresoWorkbench.zeroLlmBadge).toBe("Local mode (no AI)");
    });

    it("enforces Assistant top composer/collapsible MCP, Connections collapsed forms/unknown AI status, AiSettings draft separation & Suggestions draft preservation", () => {
      const assistant = readRepoFile("apps/web/src/features/Assistant.tsx");
      expect(assistant).toContain('data-testid="assistant-open-local-treso-btn"');
      expect(assistant).toContain('data-testid="assistant-mcp-toggle"');

      const connections = readRepoFile("apps/web/src/features/Connections.tsx");
      expect(connections).toContain("connection-configure-btn-");
      expect(connections).toContain('t("connections.providers.ai_byok.unknownStatus")');
      expect(connections).toContain('data-testid="connections-copy-feedback"');

      const aiSettings = readRepoFile("apps/web/src/features/AiSettings.tsx");
      expect(aiSettings).toContain('data-testid="ai-settings-unsaved-banner"');
      expect(aiSettings).toContain('data-testid="ai-settings-discard-btn"');
      expect(aiSettings).toContain('t("aiSettings.steps.step2LocalTitle")');

      const workbench = readRepoFile("apps/web/src/treso/TresoLocalWorkbench.tsx");
      expect(workbench).toContain('data-testid="treso-target-visibility-hint"');
    });
  });

  describe("Pillar 4: Mobile First-Screen Hierarchy & P1 Contracts across 11 Overview Screens", () => {
    it("defines crypto.reconciliation.status.manual_only across all 22 locales", () => {
      for (const loc of ALL_22_LOCALES) {
        const wealth = JSON.parse(
          readRepoFile(`apps/web/src/locales/${loc}/wealth.json`),
        ) as {
          crypto?: { reconciliation?: { status?: Record<string, string> } };
        };
        const val = wealth.crypto?.reconciliation?.status?.manual_only;
        expect(typeof val, `${loc} crypto.reconciliation.status.manual_only`).toBe(
          "string",
        );
        expect(val!.trim().length).toBeGreaterThan(0);
      }
    });

    it("enforces key Wave 2 P1 invariants across Accounts, Budgets, Goals, Contracts, Bonds, Crypto, Metals, Valuations, Property, DataHealth & Import", () => {
      expect(readRepoFile("apps/web/src/features/Budgets.tsx")).toContain(
        't("budgets.alerts.thresholdUsed"',
      );
      expect(readRepoFile("apps/web/src/features/Goals.tsx")).toContain(
        'data-testid="goals-kpi-shortfall"',
      );
      expect(readRepoFile("apps/web/src/features/Contracts.tsx")).toContain(
        'data-testid="contracts-urgent-deadlines-alert"',
      );
      expect(readRepoFile("apps/web/src/features/Bonds.tsx")).toContain(
        'data-testid="bonds-catalog-toggle"',
      );
      expect(readRepoFile("apps/web/src/features/Crypto.tsx")).toContain(
        't("crypto.reconciliation.manualOnlyDetail"',
      );
      expect(readRepoFile("apps/web/src/features/Metals.tsx")).toContain(
        'data-testid="metals-chart-empty-notice"',
      );
      expect(readRepoFile("apps/web/src/features/Valuations.tsx")).toContain(
        'data-testid="valuations-filter-needs-update"',
      );
      expect(readRepoFile("apps/web/src/features/Property.tsx")).toContain(
        't("assetCosts.card.toggleRealEstate")',
      );
      expect(readRepoFile("apps/web/src/features/DataHealth.tsx")).toContain(
        'data-testid="data-health-market-gaps-group"',
      );
      expect(readRepoFile("apps/web/src/features/DataHealth.tsx")).toContain(
        'data-testid="data-health-top-fix-cta"',
      );
      const importSrc = readRepoFile("apps/web/src/features/Import.tsx");
      expect(importSrc).toContain('data-testid="import-dropzone"');
      expect(importSrc).toContain('data-testid="import-target-account-reminder"');
    });
  });
});
