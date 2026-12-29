import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const FEATURES_DIR = path.join(REPO_ROOT, "apps/web/src/features");
const TOKENS_CSS = path.join(REPO_ROOT, "packages/ui/src/tokens.css");

function readFeature(rel: string): string {
  return fs.readFileSync(path.join(FEATURES_DIR, rel), "utf8");
}

function listAllFeatureTsx(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listAllFeatureTsx(full));
    } else if (entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out.sort();
}

describe("UX Audit Wave 3 — Copy Hygiene, Sankey, Mobile Cards, WCAG & Dark Mode", () => {
  it("enforces strict CSP: zero inline style={{...}} props across all feature TSX files", () => {
    const violations: string[] = [];
    for (const file of listAllFeatureTsx(FEATURES_DIR)) {
      const src = fs.readFileSync(file, "utf8");
      if (/style=\{\{/.test(src)) {
        violations.push(path.relative(REPO_ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });

  it("completes <MoneyAmount> privacy masking migration across all remaining Wave 3 monetary screens", () => {
    const requiredScreens = [
      "Contracts.tsx",
      "Projects.tsx",
      "Property.tsx",
      "PropertyCosts.tsx",
      "Rental.tsx",
      "VehicleTco.tsx",
      "EnergyLog.tsx",
      "Crypto.tsx",
      "Metals.tsx",
      "Valuations.tsx",
      "Forecast.tsx",
      "Oki.tsx",
      "PersonalInflation.tsx",
      "PersonalLoans.tsx",
      "TaxReport.tsx",
      "Banks.tsx",
      "Cashflow.tsx",
      "Bonds.tsx",
      "NetWorth.tsx",
      "portfolio/PortfolioTradesPanel.tsx",
    ];
    for (const file of requiredScreens) {
      const src = readFeature(file);
      expect(src, `${file} must import and render <MoneyAmount>`).toContain(
        "<MoneyAmount",
      );
    }
  });

  it("removes bare-number <CardTitle> KPI values and separates status <Badge> from <CardTitle>", () => {
    for (const file of [
      "Subscriptions.tsx",
      "Methods.tsx",
      "Contracts.tsx",
      "Forecast.tsx",
      "PersonalInflation.tsx",
      "TaxReport.tsx",
    ]) {
      const src = readFeature(file);
      expect(
        src,
        `${file} must not render bare KPI counts/amounts inside <CardTitle>`,
      ).not.toMatch(
        /<CardTitle[^>]*>\s*\{[^}]*(?:Count|Minor|Total|Balance|formatMoney|pct|index|fmtOptPln)/,
      );
    }

    for (const file of ["Budgets.tsx", "Projects.tsx", "PersonalLoans.tsx"]) {
      const src = readFeature(file);
      expect(
        src,
        `${file} must not nest <Badge> directly inside <CardTitle>`,
      ).not.toMatch(/<CardTitle[^>]*>(?:(?!<\/CardTitle>)[\s\S])*<Badge\b/);
    }
  });

  it("uses accessible Radix Tabs across Rules, Projects, PersonalInflation, and TaxReport", () => {
    for (const file of [
      "Rules.tsx",
      "Projects.tsx",
      "PersonalInflation.tsx",
      "TaxReport.tsx",
    ]) {
      const src = readFeature(file);
      expect(src, `${file} should use Radix TabsList`).toContain("<TabsList");
      expect(src, `${file} should use Radix TabsTrigger`).toContain(
        "<TabsTrigger",
      );
    }
  });

  it("provides responsive mobile card views (sm:hidden) for wide tables and vertical mobile bars for Cashflow Sankey", () => {
    const cashflow = readFeature("Cashflow.tsx");
    expect(cashflow).toContain('data-testid="cashflow-mobile-flows"');
    expect(cashflow).toContain('data-testid="cashflow-mobile-view-bars"');
    expect(cashflow).toContain('data-testid="cashflow-mobile-view-sankey"');
    expect(cashflow).toContain('data-testid="cashflow-kpi-savings-rate"');

    const cardBackedTables = [
      "Bonds.tsx",
      "Portfolio.tsx",
      "portfolio/PortfolioTradesPanel.tsx",
      "NetWorth.tsx",
      "DataHealth.tsx",
      "PropertyCosts.tsx",
      "Rental.tsx",
      "VehicleTco.tsx",
      "Forecast.tsx",
      "TaxReport.tsx",
      "Oki.tsx",
      "Projects.tsx",
      "Property.tsx",
      "PersonalLoans.tsx",
    ];
    for (const file of cardBackedTables) {
      const src = readFeature(file);
      expect(src, `${file} must include sm:hidden mobile cards`).toContain(
        "sm:hidden",
      );
    }
  });

  it("secures Banks private key masking, Security autocomplete & UA parsing, Valuations asset-class examples, and Dark Mode danger button tokens", () => {
    const banks = readFeature("Banks.tsx");
    expect(banks).toContain("tr-masked-textarea");
    expect(banks).toContain("data-masked=");
    expect(banks).toContain('data-testid="banks-toggle-key-visibility"');
    expect(banks).toContain('data-testid="banks-tech-details-toggle"');

    const security = readFeature("Security.tsx");
    expect(security).toContain('autoComplete="current-password"');
    expect(security).toContain("parseUserAgentLabel");
    expect(security).toContain('data-testid="session-device-label"');

    const valuations = readFeature("Valuations.tsx");
    expect(valuations).toContain("resolvePricePlaceholder");
    expect(valuations).toContain("valuations.inputLabelWithScope");

    const forecast = readFeature("Forecast.tsx");
    expect(forecast).toContain('data-testid="forecast-partial-badge"');
    expect(forecast).toContain('data-testid="forecast-chart-summary"');

    const household = readFeature("Household.tsx");
    expect(household).toContain('data-testid="header-invite-member-btn"');
    expect(household).toContain('data-testid="household-privacy-card"');

    const tokensCss = fs.readFileSync(TOKENS_CSS, "utf8");
    const solidBgMatches = tokensCss.match(/--tr-danger-solid-bg:/g) ?? [];
    const solidFgMatches = tokensCss.match(/--tr-danger-solid-fg:/g) ?? [];
    expect(solidBgMatches.length).toBeGreaterThanOrEqual(6);
    expect(solidFgMatches.length).toBeGreaterThanOrEqual(6);

    const quickEntry = readFeature("QuickEntry.tsx");
    expect(quickEntry).toContain("--tr-danger-solid-bg");
    expect(quickEntry).toContain("--tr-danger-solid-fg");
  });
});
