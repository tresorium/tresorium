import {
  type AppRouteId,
  getRoutePath,
  ROUTE_META_REGISTRY,
} from "../../routeMeta.js";

export type TresoNavigationTarget =
  | {
      readonly kind: "screen";
      readonly screenId: AppRouteId;
      readonly query?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "tax_tab";
      readonly tab: "pit38" | "oki";
    }
  | {
      readonly kind: "business_tab";
      readonly tab: "reserves" | "costs" | "profile" | "accountant";
    }
  | {
      readonly kind: "onboarding_step";
      readonly step: string;
    }
  | {
      readonly kind: "focus";
      readonly screenId: AppRouteId;
      readonly anchor: string;
    };

export type TresoScreenDomain =
  | "daily"
  | "planning"
  | "wealth"
  | "tax_retirement"
  | "receipts"
  | "household"
  | "business"
  | "system";

export interface TresoScreenMetadata {
  readonly id: AppRouteId;
  readonly domain: TresoScreenDomain;
  readonly relatedScreens: readonly AppRouteId[];
}

export const TRESO_SCREEN_METADATA: Readonly<
  Record<AppRouteId, TresoScreenMetadata>
> = {
  dashboard: { id: "dashboard", domain: "daily", relatedScreens: ["accounts", "transactions", "wealth"] },
  wealth: { id: "wealth", domain: "wealth", relatedScreens: ["valuations", "investments", "net_worth", "bonds"] },
  valuations: { id: "valuations", domain: "wealth", relatedScreens: ["wealth", "connections", "investments", "metals"] },
  cashflow: { id: "cashflow", domain: "daily", relatedScreens: ["dashboard", "transactions", "budgets"] },
  budgets: { id: "budgets", domain: "planning", relatedScreens: ["transactions", "rules", "cashflow"] },
  goals: { id: "goals", domain: "planning", relatedScreens: ["accounts", "wealth", "budgets"] },
  investments: { id: "investments", domain: "wealth", relatedScreens: ["valuations", "wealth", "tax_report", "retirement"] },
  net_worth: { id: "net_worth", domain: "wealth", relatedScreens: ["wealth", "valuations", "property"] },
  crypto: { id: "crypto", domain: "wealth", relatedScreens: ["valuations", "connections", "wealth"] },
  metals: { id: "metals", domain: "wealth", relatedScreens: ["valuations", "wealth", "net_worth"] },
  property: { id: "property", domain: "wealth", relatedScreens: ["wealth", "net_worth", "contracts"] },
  retirement: { id: "retirement", domain: "tax_retirement", relatedScreens: ["investments", "bonds", "tax_report"] },
  bonds: { id: "bonds", domain: "wealth", relatedScreens: ["wealth", "valuations", "retirement"] },
  tax_report: { id: "tax_report", domain: "tax_retirement", relatedScreens: ["investments", "valuations", "data_health"] },
  capture: { id: "capture", domain: "receipts", relatedScreens: ["archive", "transactions", "suggestions"] },
  archive: { id: "archive", domain: "receipts", relatedScreens: ["capture", "transactions", "contracts"] },
  receipt: { id: "receipt", domain: "receipts", relatedScreens: ["archive", "capture", "transactions"] },
  subscriptions: { id: "subscriptions", domain: "planning", relatedScreens: ["methods", "forecast", "contracts"] },
  methods: { id: "methods", domain: "planning", relatedScreens: ["subscriptions", "accounts"] },
  forecast: { id: "forecast", domain: "planning", relatedScreens: ["subscriptions", "budgets", "cashflow"] },
  household: { id: "household", domain: "household", relatedScreens: ["settlements", "accounts", "family_allowances"] },
  settlements: { id: "settlements", domain: "household", relatedScreens: ["household", "transactions"] },
  transactions: { id: "transactions", domain: "daily", relatedScreens: ["accounts", "rules", "import", "capture"] },
  import: { id: "import", domain: "daily", relatedScreens: ["transactions", "rules", "banks", "data_health"] },
  banks: { id: "banks", domain: "daily", relatedScreens: ["connections", "import", "accounts"] },
  connections: { id: "connections", domain: "system", relatedScreens: ["valuations", "banks", "ai_settings"] },
  accounts: { id: "accounts", domain: "daily", relatedScreens: ["transactions", "dashboard", "wealth"] },
  rules: { id: "rules", domain: "daily", relatedScreens: ["transactions", "import", "budgets"] },
  export: { id: "export", domain: "system", relatedScreens: ["security", "data_health", "accountant_pack"] },
  onboarding: { id: "onboarding", domain: "system", relatedScreens: ["dashboard", "accounts", "import"] },
  assistant: { id: "assistant", domain: "system", relatedScreens: ["ai_settings", "suggestions"] },
  suggestions: { id: "suggestions", domain: "system", relatedScreens: ["assistant", "capture", "import"] },
  ai_settings: { id: "ai_settings", domain: "system", relatedScreens: ["assistant", "connections", "security"] },
  data_health: { id: "data_health", domain: "daily", relatedScreens: ["import", "tax_report", "transactions"] },
  inbox: { id: "inbox", domain: "daily", relatedScreens: ["transactions", "capture", "suggestions"] },
  projects: { id: "projects", domain: "planning", relatedScreens: ["transactions", "budgets", "goals"] },
  personal_loans: { id: "personal_loans", domain: "household", relatedScreens: ["settlements", "transactions", "contracts"] },
  contracts: { id: "contracts", domain: "planning", relatedScreens: ["subscriptions", "archive", "property"] },
  personal_inflation: { id: "personal_inflation", domain: "planning", relatedScreens: ["cashflow", "budgets", "transactions"] },
  emergency_vault: { id: "emergency_vault", domain: "household", relatedScreens: ["security", "export", "household"] },
  family_allowances: { id: "family_allowances", domain: "household", relatedScreens: ["household", "accounts", "goals"] },
  business: { id: "business", domain: "business", relatedScreens: ["accountant_pack", "archive", "transactions"] },
  accountant_pack: { id: "accountant_pack", domain: "business", relatedScreens: ["business", "archive", "export"] },
  security: { id: "security", domain: "system", relatedScreens: ["export", "emergency_vault", "ai_settings"] },
};

const SAFE_QUERY_KEY_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const SAFE_QUERY_VAL_RE = /^[a-zA-Z0-9._-]{1,64}$/;

/**
 * Resolves a typed `TresoNavigationTarget` strictly against `ROUTE_META_REGISTRY`.
 * Never produces `/api/*`, `/auth/*`, external URLs, or unsafe query parameters.
 */
export function resolveTresoNavigationTarget(
  target: TresoNavigationTarget,
): string | null {
  switch (target.kind) {
    case "screen": {
      if (!(target.screenId in ROUTE_META_REGISTRY)) return null;
      if (target.screenId === "receipt") return null;
      const basePath = getRoutePath(target.screenId);
      if (!target.query) return basePath;
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(target.query)) {
        if (
          k.toLowerCase() === "returnurl" ||
          !SAFE_QUERY_KEY_RE.test(k) ||
          !SAFE_QUERY_VAL_RE.test(v)
        ) {
          return null;
        }
        params.set(k, v);
      }
      const qs = params.toString();
      return qs ? `${basePath}?${qs}` : basePath;
    }
    case "tax_tab":
      return target.tab === "oki" ? "/tax?tab=oki" : "/tax?tab=pit38";
    case "business_tab":
      return target.tab === "accountant"
        ? "/business/accountant"
        : `/business?tab=${target.tab}`;
    case "onboarding_step": {
      if (!SAFE_QUERY_VAL_RE.test(target.step)) return null;
      return `/onboarding?step=${encodeURIComponent(target.step)}`;
    }
    case "focus": {
      if (!(target.screenId in ROUTE_META_REGISTRY)) return null;
      if (target.screenId === "receipt") return null;
      if (!SAFE_QUERY_VAL_RE.test(target.anchor)) return null;
      return `${getRoutePath(target.screenId)}?focus=${encodeURIComponent(target.anchor)}`;
    }
  }
}
