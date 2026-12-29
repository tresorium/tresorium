import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  type AppRouteId,
  createRoutePrefetcher,
  ROUTE_META_REGISTRY,
  type RouteDefinition,
  resolveRouteIdFromPath,
} from "../../apps/web/src/routeMeta.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("Task 1: Typed Route Registry & Lazy Shell Split", () => {
  it("keeps Accounts, QuickEntry, Onboarding, and Security admin out of main.tsx static imports", () => {
    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/main.tsx"),
      "utf8",
    );

    expect(mainSrc).not.toMatch(
      /^import\s+[^;]*from\s+["']\.\/features\/Accounts\.js["'];/m,
    );
    expect(mainSrc).not.toMatch(
      /^import\s+[^;]*from\s+["']\.\/features\/QuickEntry\.js["'];/m,
    );
    expect(mainSrc).not.toMatch(
      /^import\s+[^;]*from\s+["']\.\/features\/Onboarding\.js["'];/m,
    );
    expect(mainSrc).not.toMatch(
      /^import\s+[^;]*from\s+["']\.\/features\/Security\.js["'];/m,
    );
  });

  it("registers every core and feature route with canonical paths, namespaces, and loaders", () => {
    const requiredIds: readonly AppRouteId[] = [
      "dashboard",
      "cashflow",
      "budgets",
      "goals",
      "investments",
      "net_worth",
      "crypto",
      "metals",
      "property",
      "retirement",
      "bonds",
      "tax_report",
      "capture",
      "archive",
      "receipt",
      "subscriptions",
      "methods",
      "forecast",
      "household",
      "settlements",
      "transactions",
      "import",
      "banks",
      "accounts",
      "rules",
      "export",
      "onboarding",
      "assistant",
      "suggestions",
      "ai_settings",
      "data_health",
      "inbox",
      "projects",
      "personal_loans",
      "contracts",
      "personal_inflation",
      "emergency_vault",
      "family_allowances",
      "business",
      "security",
    ];

    const routesSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/routes.ts"),
      "utf8",
    );
    for (const id of requiredIds) {
      const def = ROUTE_META_REGISTRY[id];
      expect(def, `Missing route definition for ${id}`).toBeDefined();
      expect(def.id).toBe(id);
      expect(def.path.startsWith("/")).toBe(true);
      expect(Array.isArray(def.namespaces)).toBe(true);
      expect(routesSrc).toContain(`${id}:`);
    }
  });

  it("resolves canonical and alias paths accurately", () => {
    expect(resolveRouteIdFromPath("/accounts", true)).toBe("accounts");
    expect(resolveRouteIdFromPath("/transactions", true)).toBe("transactions");
    expect(resolveRouteIdFromPath("/security", true)).toBe("security");
    expect(resolveRouteIdFromPath("/settings/ai", true)).toBe("ai_settings");
    expect(resolveRouteIdFromPath("/ai/settings", true)).toBe("ai_settings");
    expect(resolveRouteIdFromPath("/limits", true)).toBe("retirement");
    expect(resolveRouteIdFromPath("/pit38", true)).toBe("tax_report");
    expect(resolveRouteIdFromPath("/receipts/doc-123", true)).toBe("receipt");
    expect(resolveRouteIdFromPath("/", true)).toBe("dashboard");
    expect(resolveRouteIdFromPath("/", false)).toBe("onboarding");
  });

  it("deduplicates concurrent and repeated route prefetches", async () => {
    const loadSpy = vi.fn().mockResolvedValue({});
    const nsSpy = vi.fn().mockResolvedValue(undefined);
    const registry = Object.fromEntries(
      (Object.keys(ROUTE_META_REGISTRY) as AppRouteId[]).map((id) => [
        id,
        {
          ...ROUTE_META_REGISTRY[id],
          load: id === "accounts" ? loadSpy : async () => ({}),
        },
      ]),
    ) as Readonly<Record<AppRouteId, RouteDefinition>>;
    const prefetch = createRoutePrefetcher(registry, nsSpy);

    prefetch("accounts");
    prefetch("accounts");
    await Promise.resolve();

    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(nsSpy).toHaveBeenCalledTimes(1);
    expect(nsSpy).toHaveBeenCalledWith(ROUTE_META_REGISTRY.accounts.namespaces);
  });
});
