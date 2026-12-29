import type { ModuleKey } from "@tresorium/core";
import type { LocaleNamespace } from "./locales/manifest.js";

export type AppRouteId =
  | "dashboard"
  | "wealth"
  | "valuations"
  | "cashflow"
  | "budgets"
  | "goals"
  | "investments"
  | "net_worth"
  | "crypto"
  | "metals"
  | "property"
  | "retirement"
  | "bonds"
  | "tax_report"
  | "capture"
  | "archive"
  | "receipt"
  | "subscriptions"
  | "methods"
  | "forecast"
  | "household"
  | "settlements"
  | "transactions"
  | "import"
  | "banks"
  | "connections"
  | "accounts"
  | "rules"
  | "export"
  | "onboarding"
  | "assistant"
  | "suggestions"
  | "ai_settings"
  | "data_health"
  | "inbox"
  | "projects"
  | "personal_loans"
  | "contracts"
  | "personal_inflation"
  | "emergency_vault"
  | "family_allowances"
  | "business"
  | "accountant_pack"
  | "security";

export interface RouteMetaDefinition {
  readonly id: AppRouteId;
  readonly path: string;
  readonly aliases?: readonly string[];
  readonly namespaces: readonly LocaleNamespace[];
  readonly requiredModule?: ModuleKey;
}

export interface RouteDefinition extends RouteMetaDefinition {
  readonly load: () => Promise<unknown>;
}

export const ROUTE_META_REGISTRY: Readonly<
  Record<AppRouteId, RouteMetaDefinition>
> = {
  dashboard: { id: "dashboard", path: "/dashboard", namespaces: ["dashboard", "day0"] },
  wealth: { id: "wealth", path: "/wealth", aliases: ["/majatek"], namespaces: ["wealth", "core", "dashboard"] },
  valuations: {
    id: "valuations",
    path: "/valuations",
    aliases: ["/wealth/valuations"],
    namespaces: ["wealth", "portfolio", "core"],
  },
  cashflow: { id: "cashflow", path: "/cashflow", namespaces: ["dashboard"] },
  budgets: { id: "budgets", path: "/budgets", namespaces: ["planning"], requiredModule: "budgets" },
  goals: { id: "goals", path: "/goals", namespaces: ["planning"], requiredModule: "goals" },
  investments: {
    id: "investments",
    path: "/investments",
    aliases: ["/portfolios"],
    namespaces: ["portfolio"],
    requiredModule: "investments_net_worth",
  },
  net_worth: { id: "net_worth", path: "/net-worth", namespaces: ["wealth"], requiredModule: "investments_net_worth" },
  crypto: { id: "crypto", path: "/crypto", namespaces: ["wealth"], requiredModule: "investments_net_worth" },
  metals: { id: "metals", path: "/metals", namespaces: ["wealth"], requiredModule: "investments_net_worth" },
  property: {
    id: "property",
    path: "/property",
    aliases: ["/assets", "/debts"],
    namespaces: ["wealth"],
    requiredModule: "investments_net_worth",
  },
  retirement: {
    id: "retirement",
    path: "/retirement",
    aliases: ["/limits"],
    namespaces: ["pl"],
    requiredModule: "investments_net_worth",
  },
  bonds: { id: "bonds", path: "/bonds", namespaces: ["pl"], requiredModule: "investments_net_worth" },
  tax_report: {
    id: "tax_report",
    path: "/tax",
    aliases: ["/pit38", "/tax-report"],
    namespaces: ["pl"],
    requiredModule: "investments_net_worth",
  },
  capture: {
    id: "capture",
    path: "/capture",
    aliases: ["/receipts"],
    namespaces: ["receipts"],
    requiredModule: "receipts_invoices",
  },
  archive: { id: "archive", path: "/archive", namespaces: ["receipts"], requiredModule: "receipts_invoices" },
  receipt: { id: "receipt", path: "/receipts/:id", namespaces: ["receipts"], requiredModule: "receipts_invoices" },
  subscriptions: { id: "subscriptions", path: "/subscriptions", namespaces: ["planning"], requiredModule: "subscriptions_cards" },
  methods: {
    id: "methods",
    path: "/methods",
    aliases: ["/cards"],
    namespaces: ["planning"],
    requiredModule: "subscriptions_cards",
  },
  forecast: {
    id: "forecast",
    path: "/forecast",
    aliases: ["/forecasting"],
    namespaces: ["planning"],
    requiredModule: "subscriptions_cards",
  },
  household: { id: "household", path: "/household", namespaces: ["household"], requiredModule: "household" },
  settlements: { id: "settlements", path: "/settlements", namespaces: ["household"], requiredModule: "household" },
  transactions: { id: "transactions", path: "/transactions", namespaces: ["core"] },
  import: { id: "import", path: "/import", namespaces: ["import", "dataHealth"] },
  banks: { id: "banks", path: "/banks", aliases: ["/banks/callback"], namespaces: ["import"] },
  connections: {
    id: "connections",
    path: "/connections",
    aliases: ["/settings/connections", "/data-sources"],
    namespaces: ["wealth", "import", "ai", "core"],
  },
  accounts: { id: "accounts", path: "/accounts", namespaces: ["core", "day0"] },
  rules: { id: "rules", path: "/rules", namespaces: ["import"] },
  export: { id: "export", path: "/export", namespaces: ["import"] },
  onboarding: { id: "onboarding", path: "/onboarding", namespaces: ["core"] },
  assistant: {
    id: "assistant",
    path: "/assistant",
    aliases: ["/ai/assistant"],
    namespaces: ["ai"],
    requiredModule: "ai_assistant",
  },
  suggestions: { id: "suggestions", path: "/suggestions", aliases: ["/ai/suggestions"], namespaces: ["ai"] },
  ai_settings: { id: "ai_settings", path: "/settings/ai", aliases: ["/ai/settings"], namespaces: ["ai"] },
  data_health: { id: "data_health", path: "/data-health", namespaces: ["dataHealth"], requiredModule: "data_health" },
  inbox: { id: "inbox", path: "/inbox", namespaces: ["inbox"], requiredModule: "inbox" },
  projects: { id: "projects", path: "/projects", namespaces: ["projects"], requiredModule: "projects" },
  personal_loans: { id: "personal_loans", path: "/personal-loans", namespaces: ["personalLoans"], requiredModule: "personal_loans" },
  contracts: { id: "contracts", path: "/contracts", namespaces: ["contracts"], requiredModule: "contracts" },
  personal_inflation: {
    id: "personal_inflation",
    path: "/personal-inflation",
    namespaces: ["personalInflation"],
    requiredModule: "personal_inflation",
  },
  emergency_vault: {
    id: "emergency_vault",
    path: "/emergency-vault",
    namespaces: ["emergencyVault"],
    requiredModule: "emergency_vault",
  },
  family_allowances: {
    id: "family_allowances",
    path: "/allowances",
    aliases: ["/family-allowances"],
    namespaces: ["familyAllowances"],
    requiredModule: "family_allowances",
  },
  business: { id: "business", path: "/business", namespaces: ["business"], requiredModule: "business" },
  accountant_pack: {
    id: "accountant_pack",
    path: "/business/accountant",
    aliases: ["/accountant-pack"],
    namespaces: ["business"],
    requiredModule: "business",
  },
  security: { id: "security", path: "/security", namespaces: ["core"] },
};

export function resolveRouteIdFromPath(
  routePath: string,
  onboardingCompleted: boolean,
): AppRouteId {
  if (/^\/(?:receipts|documents)\/[^/]+$/.test(routePath)) {
    return "receipt";
  }
  for (const def of Object.values(ROUTE_META_REGISTRY)) {
    if (def.id === "receipt") continue;
    if (def.path === routePath || def.aliases?.includes(routePath)) {
      return def.id;
    }
  }
  return onboardingCompleted ? "dashboard" : "onboarding";
}

export function getRoutePath(routeId: AppRouteId): string {
  return ROUTE_META_REGISTRY[routeId].path;
}

export function createRoutePrefetcher(
  registry: Readonly<Record<AppRouteId, RouteDefinition>>,
  ensureNs: (namespaces: readonly LocaleNamespace[]) => Promise<void>,
): (routeId: AppRouteId) => void {
  const prefetched = new Set<AppRouteId>();
  return (routeId: AppRouteId) => {
    if (prefetched.has(routeId)) return;
    const def = registry[routeId];
    if (!def) return;
    prefetched.add(routeId);
    void Promise.all([
      def.load().catch(() => {
        prefetched.delete(routeId);
      }),
      def.namespaces.length > 0
        ? ensureNs(def.namespaces).catch(() => {
            prefetched.delete(routeId);
          })
        : Promise.resolve(),
    ]);
  };
}
