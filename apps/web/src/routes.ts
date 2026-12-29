import { ensureNamespacesLoaded } from "./i18n.js";
import {
  type AppRouteId,
  createRoutePrefetcher as createRoutePrefetcherBase,
  getRoutePath,
  ROUTE_META_REGISTRY,
  type RouteDefinition,
  type RouteMetaDefinition,
  resolveRouteIdFromPath,
} from "./routeMeta.js";

export {
  type AppRouteId,
  getRoutePath,
  ROUTE_META_REGISTRY,
  type RouteDefinition,
  type RouteMetaDefinition,
  resolveRouteIdFromPath,
};

const ROUTE_LOADERS: Readonly<Record<AppRouteId, () => Promise<unknown>>> = {
  dashboard: () => import("./features/Dashboard.js"),
  wealth: () => import("./features/WealthHub.js"),
  valuations: () => import("./features/Valuations.js"),
  cashflow: () => import("./features/Cashflow.js"),
  budgets: () => import("./features/Budgets.js"),
  goals: () => import("./features/Goals.js"),
  investments: () => import("./features/Portfolio.js"),
  net_worth: () => import("./features/NetWorth.js"),
  crypto: () => import("./features/Crypto.js"),
  metals: () => import("./features/Metals.js"),
  property: () => import("./features/Property.js"),
  retirement: () => import("./features/Retirement.js"),
  bonds: () => import("./features/Bonds.js"),
  tax_report: () => import("./features/TaxReport.js"),
  capture: () => import("./features/Capture.js"),
  archive: () => import("./features/Archive.js"),
  receipt: () => import("./features/Receipt.js"),
  subscriptions: () => import("./features/Subscriptions.js"),
  methods: () => import("./features/Methods.js"),
  forecast: () => import("./features/Forecast.js"),
  household: () => import("./features/Household.js"),
  settlements: () => import("./features/Settlement.js"),
  transactions: () => import("./features/QuickEntry.js"),
  import: () => import("./features/Import.js"),
  banks: () => import("./features/Banks.js"),
  connections: () => import("./features/Connections.js"),
  accounts: () => import("./features/Accounts.js"),
  rules: () => import("./features/Rules.js"),
  export: () => import("./features/Export.js"),
  onboarding: () => import("./features/Onboarding.js"),
  assistant: () => import("./features/Assistant.js"),
  suggestions: () => import("./features/Suggestions.js"),
  ai_settings: () => import("./features/AiSettings.js"),
  data_health: () => import("./features/DataHealth.js"),
  inbox: () => import("./features/Inbox.js"),
  projects: () => import("./features/Projects.js"),
  personal_loans: () => import("./features/PersonalLoans.js"),
  contracts: () => import("./features/Contracts.js"),
  personal_inflation: () => import("./features/PersonalInflation.js"),
  emergency_vault: () => import("./features/EmergencyVault.js"),
  family_allowances: () => import("./features/Allowances.js"),
  business: () => import("./features/Business.js"),
  accountant_pack: () => import("./features/AccountantPack.js"),
  security: () => import("./features/Security.js"),
};

export const ROUTE_REGISTRY: Readonly<Record<AppRouteId, RouteDefinition>> =
  Object.fromEntries(
    (Object.keys(ROUTE_META_REGISTRY) as AppRouteId[]).map((id) => [
      id,
      {
        ...ROUTE_META_REGISTRY[id],
        load: ROUTE_LOADERS[id],
      },
    ]),
  ) as Readonly<Record<AppRouteId, RouteDefinition>>;

export function createRoutePrefetcher(
  registry: Readonly<Record<AppRouteId, RouteDefinition>> = ROUTE_REGISTRY,
  ensureNs = ensureNamespacesLoaded,
): (routeId: AppRouteId) => void {
  return createRoutePrefetcherBase(registry, ensureNs);
}

export const prefetchRoute = createRoutePrefetcher();
