import type { ModuleKey, WorkspaceKind } from "@tresorium/core";
import {
  type AppRouteId,
  ROUTE_META_REGISTRY,
} from "../routeMeta.js";

export interface CommandDestination {
  readonly routeId: AppRouteId;
  readonly path: string;
  readonly labelKey: string;
  readonly group: "destinations" | "settings";
  readonly keywords: readonly string[];
}

const ROUTE_LABEL_AND_SYNONYMS: readonly {
  readonly routeId: AppRouteId;
  readonly labelKey: string;
  readonly group: "destinations" | "settings";
  readonly keywords: readonly string[];
}[] = [
  { routeId: "dashboard", labelKey: "nav.start", group: "destinations", keywords: ["start", "home", "dashboard", "pulpit", "overview", "vault"] },
  { routeId: "transactions", labelKey: "nav.transactionsShort", group: "destinations", keywords: ["transactions", "transakcje", "wydatki", "przychody", "expense", "income", "quick entry", "wpis"] },
  { routeId: "wealth", labelKey: "nav.wealthHub", group: "destinations", keywords: ["wealth", "majatek", "majątek", "assets", "net worth", "aktywa"] },
  {
    routeId: "valuations",
    labelKey: "nav.valuations",
    group: "destinations",
    keywords: [
      "valuations",
      "wyceny",
      "ceny",
      "prices",
      "quotes",
      "notowania",
      "kursy",
      "manual",
      "reczne",
      "ręczne",
      "batch",
      "etf",
      "akcje",
      "krypto",
      "metale",
      "nbp",
    ],
  },
  { routeId: "accounts", labelKey: "nav.accounts", group: "destinations", keywords: ["accounts", "konta", "bank", "saldo", "balance", "cash", "gotowka"] },
  { routeId: "cashflow", labelKey: "nav.cashflow", group: "destinations", keywords: ["cashflow", "przeplywy", "przepływy", "sankey", "spending", "income"] },
  { routeId: "budgets", labelKey: "nav.budgets", group: "destinations", keywords: ["budget", "budzet", "budżet", "limits", "envelopes", "kategorie"] },
  { routeId: "goals", labelKey: "nav.goals", group: "destinations", keywords: ["goals", "cele", "savings", "oszczednosci", "poduszka", "emergency"] },
  { routeId: "investments", labelKey: "nav.investments", group: "destinations", keywords: ["investments", "inwestycje", "portfolio", "portfel", "etf", "stocks", "akcje", "makler"] },
  { routeId: "net_worth", labelKey: "nav.netWorth", group: "destinations", keywords: ["net worth", "wartosc netto", "wartość netto", "history", "twr", "xirr"] },
  { routeId: "bonds", labelKey: "nav.bonds", group: "destinations", keywords: ["bonds", "obligacje", "edo", "coi", "tos", "ror", "dor", "treasury", "skarbowe"] },
  { routeId: "retirement", labelKey: "nav.retirement", group: "destinations", keywords: ["retirement", "emerytura", "ppk", "ike", "ikze", "ppe", "oipe", "oki", "limits", "limity"] },
  { routeId: "tax_report", labelKey: "nav.taxReport", group: "destinations", keywords: ["tax", "podatki", "pit", "pit-38", "pit38", "belka", "capital gains", "dywidendy"] },
  { routeId: "crypto", labelKey: "nav.crypto", group: "destinations", keywords: ["crypto", "krypto", "btc", "bitcoin", "eth", "ethereum", "wallet"] },
  { routeId: "metals", labelKey: "nav.metals", group: "destinations", keywords: ["metals", "metale", "gold", "zloto", "złoto", "silver", "srebro", "bullion"] },
  { routeId: "property", labelKey: "nav.property", group: "destinations", keywords: ["property", "nieruchomosci", "nieruchomości", "house", "mieszkanie", "auto", "car", "debt", "kredyt", "hipoteka", "najem"] },
  { routeId: "subscriptions", labelKey: "nav.subscriptions", group: "destinations", keywords: ["subscriptions", "subskrypcje", "bills", "rachunki", "netflix", "recurring"] },
  { routeId: "methods", labelKey: "nav.methods", group: "destinations", keywords: ["cards", "karty", "payment", "metody", "visa", "mastercard", "blik"] },
  { routeId: "forecast", labelKey: "nav.forecast", group: "destinations", keywords: ["forecast", "prognoza", "fire", "projection", "cashflow"] },
  { routeId: "capture", labelKey: "nav.capture", group: "destinations", keywords: ["receipt", "paragon", "scan", "camera", "aparat", "ocr", "faktura"] },
  { routeId: "archive", labelKey: "nav.archive", group: "destinations", keywords: ["archive", "archiwum", "documents", "dokumenty", "warranty", "gwarancje"] },
  { routeId: "household", labelKey: "nav.household", group: "destinations", keywords: ["household", "gospodarstwo", "rodzina", "family", "members", "invite", "workspace"] },
  { routeId: "settlements", labelKey: "nav.settlements", group: "destinations", keywords: ["settlements", "rozliczenia", "splits", "shared", "wspolne"] },
  { routeId: "family_allowances", labelKey: "modules.family_allowances.title", group: "destinations", keywords: ["allowances", "kieszonkowe", "kids", "dzieci", "pocket money"] },
  { routeId: "inbox", labelKey: "modules.inbox.title", group: "destinations", keywords: ["inbox", "skrzynka", "pending", "oczekujace"] },
  { routeId: "projects", labelKey: "modules.projects.title", group: "destinations", keywords: ["projects", "projekty", "trip", "wakacje", "remont", "renovation"] },
  { routeId: "personal_loans", labelKey: "modules.personal_loans.title", group: "destinations", keywords: ["loans", "pozyczki", "pożyczki", "iou", "friends"] },
  { routeId: "contracts", labelKey: "modules.contracts.title", group: "destinations", keywords: ["contracts", "umowy", "renewals", "wypowiedzenie", "deadlines"] },
  { routeId: "personal_inflation", labelKey: "modules.personal_inflation.title", group: "destinations", keywords: ["inflation", "inflacja", "cpi", "gus", "koszyk"] },
  { routeId: "business", labelKey: "modules.business.title", group: "destinations", keywords: ["business", "firma", "jdg", "vat", "zus", "koszty", "faktury"] },
  { routeId: "accountant_pack", labelKey: "nav.businessAccountant", group: "destinations", keywords: ["accountant", "ksiegowa", "księgowa", "biuro rachunkowe", "paczka", "accountant pack", "jdg", "faktury"] },
  { routeId: "import", labelKey: "nav.import", group: "settings", keywords: ["import", "wyciag", "wyciąg", "csv", "xlsx", "mt940", "ofx", "bank", "rollback"] },
  { routeId: "banks", labelKey: "nav.banks", group: "settings", keywords: ["banks", "banki", "psd2", "open banking", "sync"] },
  {
    routeId: "connections",
    labelKey: "nav.connections",
    group: "settings",
    keywords: [
      "connections",
      "polaczenia",
      "połączenia",
      "data sources",
      "zrodla danych",
      "źródła danych",
      "byok",
      "api",
      "keys",
      "klucze",
      "coingecko",
      "twelvedata",
      "twelve data",
      "metalpriceapi",
      "enable banking",
      "nbp",
      "ecb",
      "kursy",
    ],
  },
  { routeId: "rules", labelKey: "nav.rules", group: "settings", keywords: ["rules", "reguly", "reguły", "categories", "kategorie", "auto"] },
  { routeId: "data_health", labelKey: "modules.data_health.title", group: "settings", keywords: ["data health", "kondycja", "zdrowie danych", "diagnostics"] },
  { routeId: "emergency_vault", labelKey: "modules.emergency_vault.title", group: "settings", keywords: ["emergency", "teczka", "sejf awaryjny", "continuity"] },
  { routeId: "assistant", labelKey: "nav.assistant", group: "settings", keywords: ["assistant", "asystent", "treso", "ai", "mcp", "chat"] },
  { routeId: "suggestions", labelKey: "nav.suggestions", group: "settings", keywords: ["suggestions", "sugestie", "proposals", "propozycje"] },
  { routeId: "ai_settings", labelKey: "nav.aiSettings", group: "settings", keywords: ["ai", "treso", "byok", "ollama", "claude", "gpt", "gemini", "zgody"] },
  { routeId: "export", labelKey: "nav.export", group: "settings", keywords: ["export", "eksport", "backup", "kopia", "zip", "restore", "api"] },
  { routeId: "onboarding", labelKey: "nav.onboarding", group: "settings", keywords: ["setup", "konfiguracja", "onboarding", "modules", "moduly", "settings", "ustawienia"] },
  { routeId: "security", labelKey: "nav.security", group: "settings", keywords: ["security", "bezpieczenstwo", "bezpieczeństwo", "passkey", "2fa", "totp", "sessions", "password"] },
];

export function buildCommandDestinations(input: {
  readonly enabledModules: readonly ModuleKey[];
  readonly workspaceKind: WorkspaceKind;
}): readonly CommandDestination[] {
  const enabledSet = new Set<ModuleKey>(input.enabledModules);
  const out: CommandDestination[] = [];

  for (const item of ROUTE_LABEL_AND_SYNONYMS) {
    const meta = ROUTE_META_REGISTRY[item.routeId];
    if (!meta) continue;
    if (
      (item.routeId === "business" || item.routeId === "accountant_pack") &&
      (input.workspaceKind !== "business" || !enabledSet.has("business"))
    ) {
      continue;
    }
    if (meta.requiredModule && !enabledSet.has(meta.requiredModule)) {
      continue;
    }
    out.push({
      routeId: item.routeId,
      path: meta.path,
      labelKey: item.labelKey,
      group: item.group,
      keywords: item.keywords,
    });
  }

  return out;
}
