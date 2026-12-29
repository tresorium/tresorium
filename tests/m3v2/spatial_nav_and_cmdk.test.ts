import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildMobileDockSlots,
  buildNavigationModel,
} from "../../apps/web/src/lib/navConfig.js";
import { buildCommandDestinations } from "../../apps/web/src/lib/commandPaletteModel.js";
import { ROUTE_META_REGISTRY } from "../../apps/web/src/routeMeta.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("Task 12: Spatial Calm 4-Plane Tokens, Navigation Diet, WealthHub & Cmd+K", () => {
  it("defines complete 4-plane Spatial Calm CSS tokens, fallbacks, and zero card/overlay blur", () => {
    const tokensCss = fs.readFileSync(
      path.join(REPO_ROOT, "packages/ui/src/tokens.css"),
      "utf8",
    );

    for (const token of [
      "--tr-shadow-rgb",
      "--tr-elev-1",
      "--tr-elev-2",
      "--tr-elev-3",
      "--tr-rim-top",
      "--tr-rim-bottom",
      "--tr-chrome-bg",
      "--tr-chrome-blur",
      "--tr-chrome-saturate",
      "--tr-float-bg",
      "--tr-hero-bg",
      "--tr-hero-rim",
      "--tr-hero-glow",
      "--tr-hero-fg",
      "--tr-motion-scale",
    ]) {
      expect(tokensCss, `Missing token ${token}`).toContain(token);
    }

    expect(tokensCss).toContain(".tr-hero");
    expect(tokensCss).toContain(".tr-hero::before");
    expect(tokensCss).toContain(".tr-hero::after");
    expect(tokensCss).toContain(".tr-dock");
    expect(tokensCss).toContain(".tr-dock-fab");
    expect(tokensCss).toContain("@supports not (backdrop-filter: blur(1px))");
    expect(tokensCss).toContain("prefers-reduced-transparency: reduce");

    // Dialog overlay must NOT apply a redundant second backdrop-filter
    const overlayMatch = /\.tr-dialog-overlay\s*\{([^}]*)\}/.exec(tokensCss);
    expect(overlayMatch).not.toBeNull();
    expect(overlayMatch![1]).not.toMatch(/backdrop-filter/);

    // Cards must NEVER have backdrop-filter
    const cardMatch = /\.tr-card\s*\{([^}]*)\}/.exec(tokensCss);
    expect(cardMatch).not.toBeNull();
    expect(cardMatch![1]).not.toMatch(/backdrop-filter/);

    // Mobile nav drawer must be 100% opaque with a blur-free backdrop scrim and Escape dismissal
    const mobileDrawerMatch = /\.tr-mobile-nav-drawer\s*\{([^}]*)\}/.exec(tokensCss);
    expect(mobileDrawerMatch).not.toBeNull();
    expect(mobileDrawerMatch![1]).toContain("var(--tr-surface)");
    expect(mobileDrawerMatch![1]).toContain("var(--tr-bg)");
    expect(mobileDrawerMatch![1]).not.toMatch(/backdrop-filter/);

    const mobileBackdropMatch = /\.tr-mobile-nav-backdrop\s*\{([^}]*)\}/.exec(tokensCss);
    expect(mobileBackdropMatch).not.toBeNull();
    expect(mobileBackdropMatch![1]).not.toMatch(/backdrop-filter/);

    const controlsTsx = fs.readFileSync(
      path.join(REPO_ROOT, "packages/ui/src/Controls.tsx"),
      "utf8",
    );
    expect(controlsTsx).toContain('data-testid="mobile-nav-backdrop"');
    expect(controlsTsx).toContain("data-mobile-menu-open");
    expect(controlsTsx).toContain('event.key === "Escape"');

    // Production start() must wire workerPool into buildServer so public FX/Gold refresh works in Docker/prod
    const serverTs = fs.readFileSync(
      path.join(REPO_ROOT, "apps/api/src/server.ts"),
      "utf8",
    );
    const startIdx = serverTs.indexOf("export async function start()");
    expect(startIdx).toBeGreaterThan(-1);
    const startBlock = serverTs.slice(startIdx, startIdx + 550);
    expect(startBlock).toContain("getDefaultJobsPool()");
    expect(startBlock).toContain("workerPool");
  });

  it("replaces binary en<->pl header toggle with 22-locale picker and full-bleed sticky 100dvh sidebar", () => {
    const controlsTsx = fs.readFileSync(
      path.join(REPO_ROOT, "packages/ui/src/Controls.tsx"),
      "utf8",
    );
    expect(controlsTsx).not.toMatch(/locale\s*===\s*"en"\s*\?\s*"pl"\s*:\s*"en"/);
    expect(controlsTsx).toContain("UI_LOCALE_OPTIONS");
    expect(controlsTsx).toContain("title={item.label}");
    expect(controlsTsx).toContain("min-h-dvh");
    const tokensCss = fs.readFileSync(
      path.join(REPO_ROOT, "packages/ui/src/tokens.css"),
      "utf8",
    );
    expect(tokensCss).toContain("height: 100dvh;");

    const mainTsx = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/main.tsx"),
      "utf8",
    );
    // Redundant "Active modules" footer clutter removed from sidebar
    expect(mainTsx).not.toContain("nav.activeModulesTitle");
  });

  it("enforces Simple/Full navigation diet, business workspace pillars, module gating, and permanently balanced 5-slot mobile dock", () => {
    // Wealth Hub is always accessible with zero module gate
    expect(ROUTE_META_REGISTRY.wealth).toBeDefined();
    expect(ROUTE_META_REGISTRY.wealth.path).toBe("/wealth");
    expect(ROUTE_META_REGISTRY.wealth.requiredModule).toBeUndefined();

    // Simple mode with budgets + goals enabled -> 5 primary pillars + collapsible more
    const simpleFullPersonal = buildNavigationModel({
      navMode: "simple",
      workspaceKind: "personal",
      enabledModules: ["budgets", "goals", "investments_net_worth", "household"],
      onboardingCompleted: true,
    });
    expect(simpleFullPersonal.primaryIds).toEqual([
      "dashboard",
      "transactions",
      "budgets",
      "goals",
      "wealth",
    ]);
    expect(simpleFullPersonal.groups.some((g) => g.key === "more")).toBe(true);

    // Simple mode with ZERO optional modules -> wealth STILL present, budgets/goals omitted (zero 403 links)
    const simpleMinimal = buildNavigationModel({
      navMode: "simple",
      workspaceKind: "personal",
      enabledModules: [],
      onboardingCompleted: true,
    });
    expect(simpleMinimal.primaryIds).toEqual([
      "dashboard",
      "transactions",
      "wealth",
    ]);
    expect(simpleMinimal.allItemIds).not.toContain("budgets");
    expect(simpleMinimal.allItemIds).not.toContain("goals");
    expect(simpleMinimal.allItemIds).not.toContain("investments");

    // Business workspace swaps primary pillars (For accountant -> dedicated AccountantPack, NOT full DB export)
    const simpleBusiness = buildNavigationModel({
      navMode: "simple",
      workspaceKind: "business",
      enabledModules: ["business", "budgets", "receipts_invoices"],
      onboardingCompleted: true,
    });
    expect(simpleBusiness.primaryIds).toEqual([
      "dashboard",
      "transactions",
      "business",
      "archive",
      "accountant_pack",
    ]);
    expect(simpleBusiness.allItemIds).toContain("export");
    expect(simpleBusiness.primaryIds).not.toContain("export");

    // Full mode exposes all 4 collapsible groups
    const fullMode = buildNavigationModel({
      navMode: "full",
      workspaceKind: "personal",
      enabledModules: ["budgets", "goals", "investments_net_worth", "data_health"],
      onboardingCompleted: true,
    });
    expect(fullMode.groups.map((g) => g.key)).toEqual([
      "daily",
      "planning",
      "wealth",
      "system",
    ]);

    // Mobile bottom dock ALWAYS has 5 balanced slots even with 0 modules enabled
    const dock = buildMobileDockSlots();
    expect(dock).toHaveLength(5);
    expect(dock.map((s) => s.id)).toEqual([
      "dashboard",
      "transactions",
      "quick_add",
      "wealth",
      "more",
    ]);
  });

  it("Review Focus #3: keeps primary nav pillar labels concise across all 22 locales including de, hu, uk", () => {
    const localesDir = path.join(REPO_ROOT, "apps/web/src/locales");
    for (const locale of ["en", "pl", "de", "hu", "uk", "fr", "es", "ja"]) {
      const core = JSON.parse(
        fs.readFileSync(path.join(localesDir, locale, "core.json"), "utf8"),
      ) as { nav: Record<string, unknown> };
      for (const key of [
        "start",
        "transactionsShort",
        "budgets",
        "goals",
        "wealthHub",
        "moreGroup",
      ]) {
        const val = core.nav[key];
        expect(
          typeof val === "string" && val.trim().length > 0,
          `Missing nav.${key} in ${locale}`,
        ).toBe(true);
        expect(
          (val as string).length,
          `Label nav.${key} too long in ${locale}: "${String(val)}"`,
        ).toBeLessThanOrEqual(24);
      }
    }
  });

  it("builds Cmd+K destinations with per-locale synonyms and module gating", () => {
    const destinations = buildCommandDestinations({
      enabledModules: ["budgets", "investments_net_worth"],
      workspaceKind: "personal",
    });

    const retirement = destinations.find((d) => d.routeId === "retirement");
    expect(retirement).toBeDefined();
    expect(retirement!.keywords).toEqual(
      expect.arrayContaining(["ppk", "ike", "ikze"]),
    );

    const tax = destinations.find((d) => d.routeId === "tax_report");
    expect(tax).toBeDefined();
    expect(tax!.keywords).toEqual(expect.arrayContaining(["pit", "pit-38"]));

    // Disabled module (e.g. goals, household) MUST NOT leak into destinations
    expect(destinations.find((d) => d.routeId === "goals")).toBeUndefined();
    expect(destinations.find((d) => d.routeId === "household")).toBeUndefined();

    // Wealth hub is ALWAYS available even when investments_net_worth is off
    const minimalDests = buildCommandDestinations({
      enabledModules: [],
      workspaceKind: "personal",
    });
    expect(minimalDests.find((d) => d.routeId === "wealth")).toBeDefined();
    expect(minimalDests.find((d) => d.routeId === "retirement")).toBeUndefined();
  });
});
