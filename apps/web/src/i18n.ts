import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import enCore from "./locales/en/core.json";
import {
  isSupportedLocale,
  LOCALE_NAMESPACES,
  type LocaleNamespace,
  SUPPORTED_LOCALES,
  type UiLocaleId,
} from "./locales/manifest.js";

export { isSupportedLocale, LOCALE_NAMESPACES, SUPPORTED_LOCALES };
export type { LocaleNamespace, UiLocaleId };

export const RESOURCES = {
  en: { translation: enCore },
} as const;

const FORMATTING_LOCALE_MAP: Readonly<Record<UiLocaleId, string>> = {
  en: "en-US",
  pl: "pl-PL",
  "pt-BR": "pt-BR",
  cs: "cs-CZ",
  sk: "sk-SK",
  hu: "hu-HU",
  ro: "ro-RO",
  uk: "uk-UA",
  de: "de-DE",
  fr: "fr-FR",
  es: "es-ES",
  it: "it-IT",
  nl: "nl-NL",
  sv: "sv-SE",
  "zh-CN": "zh-CN",
  "zh-TW": "zh-TW",
  ja: "ja-JP",
  ko: "ko-KR",
  tr: "tr-TR",
  hi: "hi-IN",
  id: "id-ID",
  vi: "vi-VN",
};

export function getFormattingLocale(locale: UiLocaleId): string {
  return FORMATTING_LOCALE_MAP[locale] ?? "en-US";
}

type LocaleBundleLoader = () => Promise<{ default: Record<string, unknown> }>;

const NAMESPACE_LOADERS: Readonly<
  Record<UiLocaleId, Readonly<Record<LocaleNamespace, LocaleBundleLoader>>>
> = {
  en: {
    core: () => Promise.resolve({ default: enCore }),
    dashboard: () => import("./locales/en/dashboard.json"),
    import: () => import("./locales/en/import.json"),
    planning: () => import("./locales/en/planning.json"),
    receipts: () => import("./locales/en/receipts.json"),
    household: () => import("./locales/en/household.json"),
    ai: () => import("./locales/en/ai.json"),
    portfolio: () => import("./locales/en/portfolio.json"),
    wealth: () => import("./locales/en/wealth.json"),
    pl: () => import("./locales/en/pl.json"),
    day0: () => import("./locales/en/day0.json"),
    dataHealth: () => import("./locales/en/dataHealth.json"),
    oki: () => import("./locales/en/oki.json"),
    inbox: () => import("./locales/en/inbox.json"),
    projects: () => import("./locales/en/projects.json"),
    personalLoans: () => import("./locales/en/personalLoans.json"),
    contracts: () => import("./locales/en/contracts.json"),
    assetCosts: () => import("./locales/en/assetCosts.json"),
    personalInflation: () => import("./locales/en/personalInflation.json"),
    portfolioPlanning: () => import("./locales/en/portfolioPlanning.json"),
    brokerSync: () => import("./locales/en/brokerSync.json"),
    emergencyVault: () => import("./locales/en/emergencyVault.json"),
    familyAllowances: () => import("./locales/en/familyAllowances.json"),
    business: () => import("./locales/en/business.json"),
  },
  pl: {
    core: () => import("./locales/pl/core.json"),
    dashboard: () => import("./locales/pl/dashboard.json"),
    import: () => import("./locales/pl/import.json"),
    planning: () => import("./locales/pl/planning.json"),
    receipts: () => import("./locales/pl/receipts.json"),
    household: () => import("./locales/pl/household.json"),
    ai: () => import("./locales/pl/ai.json"),
    portfolio: () => import("./locales/pl/portfolio.json"),
    wealth: () => import("./locales/pl/wealth.json"),
    pl: () => import("./locales/pl/pl.json"),
    day0: () => import("./locales/pl/day0.json"),
    dataHealth: () => import("./locales/pl/dataHealth.json"),
    oki: () => import("./locales/pl/oki.json"),
    inbox: () => import("./locales/pl/inbox.json"),
    projects: () => import("./locales/pl/projects.json"),
    personalLoans: () => import("./locales/pl/personalLoans.json"),
    contracts: () => import("./locales/pl/contracts.json"),
    assetCosts: () => import("./locales/pl/assetCosts.json"),
    personalInflation: () => import("./locales/pl/personalInflation.json"),
    portfolioPlanning: () => import("./locales/pl/portfolioPlanning.json"),
    brokerSync: () => import("./locales/pl/brokerSync.json"),
    emergencyVault: () => import("./locales/pl/emergencyVault.json"),
    familyAllowances: () => import("./locales/pl/familyAllowances.json"),
    business: () => import("./locales/pl/business.json"),
  },
  "pt-BR": {
    core: () => import("./locales/pt-BR/core.json"),
    dashboard: () => import("./locales/pt-BR/dashboard.json"),
    import: () => import("./locales/pt-BR/import.json"),
    planning: () => import("./locales/pt-BR/planning.json"),
    receipts: () => import("./locales/pt-BR/receipts.json"),
    household: () => import("./locales/pt-BR/household.json"),
    ai: () => import("./locales/pt-BR/ai.json"),
    portfolio: () => import("./locales/pt-BR/portfolio.json"),
    wealth: () => import("./locales/pt-BR/wealth.json"),
    pl: () => import("./locales/pt-BR/pl.json"),
    day0: () => import("./locales/pt-BR/day0.json"),
    dataHealth: () => import("./locales/pt-BR/dataHealth.json"),
    oki: () => import("./locales/pt-BR/oki.json"),
    inbox: () => import("./locales/pt-BR/inbox.json"),
    projects: () => import("./locales/pt-BR/projects.json"),
    personalLoans: () => import("./locales/pt-BR/personalLoans.json"),
    contracts: () => import("./locales/pt-BR/contracts.json"),
    assetCosts: () => import("./locales/pt-BR/assetCosts.json"),
    personalInflation: () => import("./locales/pt-BR/personalInflation.json"),
    portfolioPlanning: () => import("./locales/pt-BR/portfolioPlanning.json"),
    brokerSync: () => import("./locales/pt-BR/brokerSync.json"),
    emergencyVault: () => import("./locales/pt-BR/emergencyVault.json"),
    familyAllowances: () => import("./locales/pt-BR/familyAllowances.json"),
    business: () => import("./locales/pt-BR/business.json"),
  },
  cs: {
    core: () => import("./locales/cs/core.json"),
    dashboard: () => import("./locales/cs/dashboard.json"),
    import: () => import("./locales/cs/import.json"),
    planning: () => import("./locales/cs/planning.json"),
    receipts: () => import("./locales/cs/receipts.json"),
    household: () => import("./locales/cs/household.json"),
    ai: () => import("./locales/cs/ai.json"),
    portfolio: () => import("./locales/cs/portfolio.json"),
    wealth: () => import("./locales/cs/wealth.json"),
    pl: () => import("./locales/cs/pl.json"),
    day0: () => import("./locales/cs/day0.json"),
    dataHealth: () => import("./locales/cs/dataHealth.json"),
    oki: () => import("./locales/cs/oki.json"),
    inbox: () => import("./locales/cs/inbox.json"),
    projects: () => import("./locales/cs/projects.json"),
    personalLoans: () => import("./locales/cs/personalLoans.json"),
    contracts: () => import("./locales/cs/contracts.json"),
    assetCosts: () => import("./locales/cs/assetCosts.json"),
    personalInflation: () => import("./locales/cs/personalInflation.json"),
    portfolioPlanning: () => import("./locales/cs/portfolioPlanning.json"),
    brokerSync: () => import("./locales/cs/brokerSync.json"),
    emergencyVault: () => import("./locales/cs/emergencyVault.json"),
    familyAllowances: () => import("./locales/cs/familyAllowances.json"),
    business: () => import("./locales/cs/business.json"),
  },
  sk: {
    core: () => import("./locales/sk/core.json"),
    dashboard: () => import("./locales/sk/dashboard.json"),
    import: () => import("./locales/sk/import.json"),
    planning: () => import("./locales/sk/planning.json"),
    receipts: () => import("./locales/sk/receipts.json"),
    household: () => import("./locales/sk/household.json"),
    ai: () => import("./locales/sk/ai.json"),
    portfolio: () => import("./locales/sk/portfolio.json"),
    wealth: () => import("./locales/sk/wealth.json"),
    pl: () => import("./locales/sk/pl.json"),
    day0: () => import("./locales/sk/day0.json"),
    dataHealth: () => import("./locales/sk/dataHealth.json"),
    oki: () => import("./locales/sk/oki.json"),
    inbox: () => import("./locales/sk/inbox.json"),
    projects: () => import("./locales/sk/projects.json"),
    personalLoans: () => import("./locales/sk/personalLoans.json"),
    contracts: () => import("./locales/sk/contracts.json"),
    assetCosts: () => import("./locales/sk/assetCosts.json"),
    personalInflation: () => import("./locales/sk/personalInflation.json"),
    portfolioPlanning: () => import("./locales/sk/portfolioPlanning.json"),
    brokerSync: () => import("./locales/sk/brokerSync.json"),
    emergencyVault: () => import("./locales/sk/emergencyVault.json"),
    familyAllowances: () => import("./locales/sk/familyAllowances.json"),
    business: () => import("./locales/sk/business.json"),
  },
  hu: {
    core: () => import("./locales/hu/core.json"),
    dashboard: () => import("./locales/hu/dashboard.json"),
    import: () => import("./locales/hu/import.json"),
    planning: () => import("./locales/hu/planning.json"),
    receipts: () => import("./locales/hu/receipts.json"),
    household: () => import("./locales/hu/household.json"),
    ai: () => import("./locales/hu/ai.json"),
    portfolio: () => import("./locales/hu/portfolio.json"),
    wealth: () => import("./locales/hu/wealth.json"),
    pl: () => import("./locales/hu/pl.json"),
    day0: () => import("./locales/hu/day0.json"),
    dataHealth: () => import("./locales/hu/dataHealth.json"),
    oki: () => import("./locales/hu/oki.json"),
    inbox: () => import("./locales/hu/inbox.json"),
    projects: () => import("./locales/hu/projects.json"),
    personalLoans: () => import("./locales/hu/personalLoans.json"),
    contracts: () => import("./locales/hu/contracts.json"),
    assetCosts: () => import("./locales/hu/assetCosts.json"),
    personalInflation: () => import("./locales/hu/personalInflation.json"),
    portfolioPlanning: () => import("./locales/hu/portfolioPlanning.json"),
    brokerSync: () => import("./locales/hu/brokerSync.json"),
    emergencyVault: () => import("./locales/hu/emergencyVault.json"),
    familyAllowances: () => import("./locales/hu/familyAllowances.json"),
    business: () => import("./locales/hu/business.json"),
  },
  ro: {
    core: () => import("./locales/ro/core.json"),
    dashboard: () => import("./locales/ro/dashboard.json"),
    import: () => import("./locales/ro/import.json"),
    planning: () => import("./locales/ro/planning.json"),
    receipts: () => import("./locales/ro/receipts.json"),
    household: () => import("./locales/ro/household.json"),
    ai: () => import("./locales/ro/ai.json"),
    portfolio: () => import("./locales/ro/portfolio.json"),
    wealth: () => import("./locales/ro/wealth.json"),
    pl: () => import("./locales/ro/pl.json"),
    day0: () => import("./locales/ro/day0.json"),
    dataHealth: () => import("./locales/ro/dataHealth.json"),
    oki: () => import("./locales/ro/oki.json"),
    inbox: () => import("./locales/ro/inbox.json"),
    projects: () => import("./locales/ro/projects.json"),
    personalLoans: () => import("./locales/ro/personalLoans.json"),
    contracts: () => import("./locales/ro/contracts.json"),
    assetCosts: () => import("./locales/ro/assetCosts.json"),
    personalInflation: () => import("./locales/ro/personalInflation.json"),
    portfolioPlanning: () => import("./locales/ro/portfolioPlanning.json"),
    brokerSync: () => import("./locales/ro/brokerSync.json"),
    emergencyVault: () => import("./locales/ro/emergencyVault.json"),
    familyAllowances: () => import("./locales/ro/familyAllowances.json"),
    business: () => import("./locales/ro/business.json"),
  },
  uk: {
    core: () => import("./locales/uk/core.json"),
    dashboard: () => import("./locales/uk/dashboard.json"),
    import: () => import("./locales/uk/import.json"),
    planning: () => import("./locales/uk/planning.json"),
    receipts: () => import("./locales/uk/receipts.json"),
    household: () => import("./locales/uk/household.json"),
    ai: () => import("./locales/uk/ai.json"),
    portfolio: () => import("./locales/uk/portfolio.json"),
    wealth: () => import("./locales/uk/wealth.json"),
    pl: () => import("./locales/uk/pl.json"),
    day0: () => import("./locales/uk/day0.json"),
    dataHealth: () => import("./locales/uk/dataHealth.json"),
    oki: () => import("./locales/uk/oki.json"),
    inbox: () => import("./locales/uk/inbox.json"),
    projects: () => import("./locales/uk/projects.json"),
    personalLoans: () => import("./locales/uk/personalLoans.json"),
    contracts: () => import("./locales/uk/contracts.json"),
    assetCosts: () => import("./locales/uk/assetCosts.json"),
    personalInflation: () => import("./locales/uk/personalInflation.json"),
    portfolioPlanning: () => import("./locales/uk/portfolioPlanning.json"),
    brokerSync: () => import("./locales/uk/brokerSync.json"),
    emergencyVault: () => import("./locales/uk/emergencyVault.json"),
    familyAllowances: () => import("./locales/uk/familyAllowances.json"),
    business: () => import("./locales/uk/business.json"),
  },
  de: {
    core: () => import("./locales/de/core.json"),
    dashboard: () => import("./locales/de/dashboard.json"),
    import: () => import("./locales/de/import.json"),
    planning: () => import("./locales/de/planning.json"),
    receipts: () => import("./locales/de/receipts.json"),
    household: () => import("./locales/de/household.json"),
    ai: () => import("./locales/de/ai.json"),
    portfolio: () => import("./locales/de/portfolio.json"),
    wealth: () => import("./locales/de/wealth.json"),
    pl: () => import("./locales/de/pl.json"),
    day0: () => import("./locales/de/day0.json"),
    dataHealth: () => import("./locales/de/dataHealth.json"),
    oki: () => import("./locales/de/oki.json"),
    inbox: () => import("./locales/de/inbox.json"),
    projects: () => import("./locales/de/projects.json"),
    personalLoans: () => import("./locales/de/personalLoans.json"),
    contracts: () => import("./locales/de/contracts.json"),
    assetCosts: () => import("./locales/de/assetCosts.json"),
    personalInflation: () => import("./locales/de/personalInflation.json"),
    portfolioPlanning: () => import("./locales/de/portfolioPlanning.json"),
    brokerSync: () => import("./locales/de/brokerSync.json"),
    emergencyVault: () => import("./locales/de/emergencyVault.json"),
    familyAllowances: () => import("./locales/de/familyAllowances.json"),
    business: () => import("./locales/de/business.json"),
  },
  fr: {
    core: () => import("./locales/fr/core.json"),
    dashboard: () => import("./locales/fr/dashboard.json"),
    import: () => import("./locales/fr/import.json"),
    planning: () => import("./locales/fr/planning.json"),
    receipts: () => import("./locales/fr/receipts.json"),
    household: () => import("./locales/fr/household.json"),
    ai: () => import("./locales/fr/ai.json"),
    portfolio: () => import("./locales/fr/portfolio.json"),
    wealth: () => import("./locales/fr/wealth.json"),
    pl: () => import("./locales/fr/pl.json"),
    day0: () => import("./locales/fr/day0.json"),
    dataHealth: () => import("./locales/fr/dataHealth.json"),
    oki: () => import("./locales/fr/oki.json"),
    inbox: () => import("./locales/fr/inbox.json"),
    projects: () => import("./locales/fr/projects.json"),
    personalLoans: () => import("./locales/fr/personalLoans.json"),
    contracts: () => import("./locales/fr/contracts.json"),
    assetCosts: () => import("./locales/fr/assetCosts.json"),
    personalInflation: () => import("./locales/fr/personalInflation.json"),
    portfolioPlanning: () => import("./locales/fr/portfolioPlanning.json"),
    brokerSync: () => import("./locales/fr/brokerSync.json"),
    emergencyVault: () => import("./locales/fr/emergencyVault.json"),
    familyAllowances: () => import("./locales/fr/familyAllowances.json"),
    business: () => import("./locales/fr/business.json"),
  },
  es: {
    core: () => import("./locales/es/core.json"),
    dashboard: () => import("./locales/es/dashboard.json"),
    import: () => import("./locales/es/import.json"),
    planning: () => import("./locales/es/planning.json"),
    receipts: () => import("./locales/es/receipts.json"),
    household: () => import("./locales/es/household.json"),
    ai: () => import("./locales/es/ai.json"),
    portfolio: () => import("./locales/es/portfolio.json"),
    wealth: () => import("./locales/es/wealth.json"),
    pl: () => import("./locales/es/pl.json"),
    day0: () => import("./locales/es/day0.json"),
    dataHealth: () => import("./locales/es/dataHealth.json"),
    oki: () => import("./locales/es/oki.json"),
    inbox: () => import("./locales/es/inbox.json"),
    projects: () => import("./locales/es/projects.json"),
    personalLoans: () => import("./locales/es/personalLoans.json"),
    contracts: () => import("./locales/es/contracts.json"),
    assetCosts: () => import("./locales/es/assetCosts.json"),
    personalInflation: () => import("./locales/es/personalInflation.json"),
    portfolioPlanning: () => import("./locales/es/portfolioPlanning.json"),
    brokerSync: () => import("./locales/es/brokerSync.json"),
    emergencyVault: () => import("./locales/es/emergencyVault.json"),
    familyAllowances: () => import("./locales/es/familyAllowances.json"),
    business: () => import("./locales/es/business.json"),
  },
  it: {
    core: () => import("./locales/it/core.json"),
    dashboard: () => import("./locales/it/dashboard.json"),
    import: () => import("./locales/it/import.json"),
    planning: () => import("./locales/it/planning.json"),
    receipts: () => import("./locales/it/receipts.json"),
    household: () => import("./locales/it/household.json"),
    ai: () => import("./locales/it/ai.json"),
    portfolio: () => import("./locales/it/portfolio.json"),
    wealth: () => import("./locales/it/wealth.json"),
    pl: () => import("./locales/it/pl.json"),
    day0: () => import("./locales/it/day0.json"),
    dataHealth: () => import("./locales/it/dataHealth.json"),
    oki: () => import("./locales/it/oki.json"),
    inbox: () => import("./locales/it/inbox.json"),
    projects: () => import("./locales/it/projects.json"),
    personalLoans: () => import("./locales/it/personalLoans.json"),
    contracts: () => import("./locales/it/contracts.json"),
    assetCosts: () => import("./locales/it/assetCosts.json"),
    personalInflation: () => import("./locales/it/personalInflation.json"),
    portfolioPlanning: () => import("./locales/it/portfolioPlanning.json"),
    brokerSync: () => import("./locales/it/brokerSync.json"),
    emergencyVault: () => import("./locales/it/emergencyVault.json"),
    familyAllowances: () => import("./locales/it/familyAllowances.json"),
    business: () => import("./locales/it/business.json"),
  },
  nl: {
    core: () => import("./locales/nl/core.json"),
    dashboard: () => import("./locales/nl/dashboard.json"),
    import: () => import("./locales/nl/import.json"),
    planning: () => import("./locales/nl/planning.json"),
    receipts: () => import("./locales/nl/receipts.json"),
    household: () => import("./locales/nl/household.json"),
    ai: () => import("./locales/nl/ai.json"),
    portfolio: () => import("./locales/nl/portfolio.json"),
    wealth: () => import("./locales/nl/wealth.json"),
    pl: () => import("./locales/nl/pl.json"),
    day0: () => import("./locales/nl/day0.json"),
    dataHealth: () => import("./locales/nl/dataHealth.json"),
    oki: () => import("./locales/nl/oki.json"),
    inbox: () => import("./locales/nl/inbox.json"),
    projects: () => import("./locales/nl/projects.json"),
    personalLoans: () => import("./locales/nl/personalLoans.json"),
    contracts: () => import("./locales/nl/contracts.json"),
    assetCosts: () => import("./locales/nl/assetCosts.json"),
    personalInflation: () => import("./locales/nl/personalInflation.json"),
    portfolioPlanning: () => import("./locales/nl/portfolioPlanning.json"),
    brokerSync: () => import("./locales/nl/brokerSync.json"),
    emergencyVault: () => import("./locales/nl/emergencyVault.json"),
    familyAllowances: () => import("./locales/nl/familyAllowances.json"),
    business: () => import("./locales/nl/business.json"),
  },
  sv: {
    core: () => import("./locales/sv/core.json"),
    dashboard: () => import("./locales/sv/dashboard.json"),
    import: () => import("./locales/sv/import.json"),
    planning: () => import("./locales/sv/planning.json"),
    receipts: () => import("./locales/sv/receipts.json"),
    household: () => import("./locales/sv/household.json"),
    ai: () => import("./locales/sv/ai.json"),
    portfolio: () => import("./locales/sv/portfolio.json"),
    wealth: () => import("./locales/sv/wealth.json"),
    pl: () => import("./locales/sv/pl.json"),
    day0: () => import("./locales/sv/day0.json"),
    dataHealth: () => import("./locales/sv/dataHealth.json"),
    oki: () => import("./locales/sv/oki.json"),
    inbox: () => import("./locales/sv/inbox.json"),
    projects: () => import("./locales/sv/projects.json"),
    personalLoans: () => import("./locales/sv/personalLoans.json"),
    contracts: () => import("./locales/sv/contracts.json"),
    assetCosts: () => import("./locales/sv/assetCosts.json"),
    personalInflation: () => import("./locales/sv/personalInflation.json"),
    portfolioPlanning: () => import("./locales/sv/portfolioPlanning.json"),
    brokerSync: () => import("./locales/sv/brokerSync.json"),
    emergencyVault: () => import("./locales/sv/emergencyVault.json"),
    familyAllowances: () => import("./locales/sv/familyAllowances.json"),
    business: () => import("./locales/sv/business.json"),
  },
  "zh-CN": {
    core: () => import("./locales/zh-CN/core.json"),
    dashboard: () => import("./locales/zh-CN/dashboard.json"),
    import: () => import("./locales/zh-CN/import.json"),
    planning: () => import("./locales/zh-CN/planning.json"),
    receipts: () => import("./locales/zh-CN/receipts.json"),
    household: () => import("./locales/zh-CN/household.json"),
    ai: () => import("./locales/zh-CN/ai.json"),
    portfolio: () => import("./locales/zh-CN/portfolio.json"),
    wealth: () => import("./locales/zh-CN/wealth.json"),
    pl: () => import("./locales/zh-CN/pl.json"),
    day0: () => import("./locales/zh-CN/day0.json"),
    dataHealth: () => import("./locales/zh-CN/dataHealth.json"),
    oki: () => import("./locales/zh-CN/oki.json"),
    inbox: () => import("./locales/zh-CN/inbox.json"),
    projects: () => import("./locales/zh-CN/projects.json"),
    personalLoans: () => import("./locales/zh-CN/personalLoans.json"),
    contracts: () => import("./locales/zh-CN/contracts.json"),
    assetCosts: () => import("./locales/zh-CN/assetCosts.json"),
    personalInflation: () => import("./locales/zh-CN/personalInflation.json"),
    portfolioPlanning: () => import("./locales/zh-CN/portfolioPlanning.json"),
    brokerSync: () => import("./locales/zh-CN/brokerSync.json"),
    emergencyVault: () => import("./locales/zh-CN/emergencyVault.json"),
    familyAllowances: () => import("./locales/zh-CN/familyAllowances.json"),
    business: () => import("./locales/zh-CN/business.json"),
  },
  "zh-TW": {
    core: () => import("./locales/zh-TW/core.json"),
    dashboard: () => import("./locales/zh-TW/dashboard.json"),
    import: () => import("./locales/zh-TW/import.json"),
    planning: () => import("./locales/zh-TW/planning.json"),
    receipts: () => import("./locales/zh-TW/receipts.json"),
    household: () => import("./locales/zh-TW/household.json"),
    ai: () => import("./locales/zh-TW/ai.json"),
    portfolio: () => import("./locales/zh-TW/portfolio.json"),
    wealth: () => import("./locales/zh-TW/wealth.json"),
    pl: () => import("./locales/zh-TW/pl.json"),
    day0: () => import("./locales/zh-TW/day0.json"),
    dataHealth: () => import("./locales/zh-TW/dataHealth.json"),
    oki: () => import("./locales/zh-TW/oki.json"),
    inbox: () => import("./locales/zh-TW/inbox.json"),
    projects: () => import("./locales/zh-TW/projects.json"),
    personalLoans: () => import("./locales/zh-TW/personalLoans.json"),
    contracts: () => import("./locales/zh-TW/contracts.json"),
    assetCosts: () => import("./locales/zh-TW/assetCosts.json"),
    personalInflation: () => import("./locales/zh-TW/personalInflation.json"),
    portfolioPlanning: () => import("./locales/zh-TW/portfolioPlanning.json"),
    brokerSync: () => import("./locales/zh-TW/brokerSync.json"),
    emergencyVault: () => import("./locales/zh-TW/emergencyVault.json"),
    familyAllowances: () => import("./locales/zh-TW/familyAllowances.json"),
    business: () => import("./locales/zh-TW/business.json"),
  },
  ja: {
    core: () => import("./locales/ja/core.json"),
    dashboard: () => import("./locales/ja/dashboard.json"),
    import: () => import("./locales/ja/import.json"),
    planning: () => import("./locales/ja/planning.json"),
    receipts: () => import("./locales/ja/receipts.json"),
    household: () => import("./locales/ja/household.json"),
    ai: () => import("./locales/ja/ai.json"),
    portfolio: () => import("./locales/ja/portfolio.json"),
    wealth: () => import("./locales/ja/wealth.json"),
    pl: () => import("./locales/ja/pl.json"),
    day0: () => import("./locales/ja/day0.json"),
    dataHealth: () => import("./locales/ja/dataHealth.json"),
    oki: () => import("./locales/ja/oki.json"),
    inbox: () => import("./locales/ja/inbox.json"),
    projects: () => import("./locales/ja/projects.json"),
    personalLoans: () => import("./locales/ja/personalLoans.json"),
    contracts: () => import("./locales/ja/contracts.json"),
    assetCosts: () => import("./locales/ja/assetCosts.json"),
    personalInflation: () => import("./locales/ja/personalInflation.json"),
    portfolioPlanning: () => import("./locales/ja/portfolioPlanning.json"),
    brokerSync: () => import("./locales/ja/brokerSync.json"),
    emergencyVault: () => import("./locales/ja/emergencyVault.json"),
    familyAllowances: () => import("./locales/ja/familyAllowances.json"),
    business: () => import("./locales/ja/business.json"),
  },
  ko: {
    core: () => import("./locales/ko/core.json"),
    dashboard: () => import("./locales/ko/dashboard.json"),
    import: () => import("./locales/ko/import.json"),
    planning: () => import("./locales/ko/planning.json"),
    receipts: () => import("./locales/ko/receipts.json"),
    household: () => import("./locales/ko/household.json"),
    ai: () => import("./locales/ko/ai.json"),
    portfolio: () => import("./locales/ko/portfolio.json"),
    wealth: () => import("./locales/ko/wealth.json"),
    pl: () => import("./locales/ko/pl.json"),
    day0: () => import("./locales/ko/day0.json"),
    dataHealth: () => import("./locales/ko/dataHealth.json"),
    oki: () => import("./locales/ko/oki.json"),
    inbox: () => import("./locales/ko/inbox.json"),
    projects: () => import("./locales/ko/projects.json"),
    personalLoans: () => import("./locales/ko/personalLoans.json"),
    contracts: () => import("./locales/ko/contracts.json"),
    assetCosts: () => import("./locales/ko/assetCosts.json"),
    personalInflation: () => import("./locales/ko/personalInflation.json"),
    portfolioPlanning: () => import("./locales/ko/portfolioPlanning.json"),
    brokerSync: () => import("./locales/ko/brokerSync.json"),
    emergencyVault: () => import("./locales/ko/emergencyVault.json"),
    familyAllowances: () => import("./locales/ko/familyAllowances.json"),
    business: () => import("./locales/ko/business.json"),
  },
  tr: {
    core: () => import("./locales/tr/core.json"),
    dashboard: () => import("./locales/tr/dashboard.json"),
    import: () => import("./locales/tr/import.json"),
    planning: () => import("./locales/tr/planning.json"),
    receipts: () => import("./locales/tr/receipts.json"),
    household: () => import("./locales/tr/household.json"),
    ai: () => import("./locales/tr/ai.json"),
    portfolio: () => import("./locales/tr/portfolio.json"),
    wealth: () => import("./locales/tr/wealth.json"),
    pl: () => import("./locales/tr/pl.json"),
    day0: () => import("./locales/tr/day0.json"),
    dataHealth: () => import("./locales/tr/dataHealth.json"),
    oki: () => import("./locales/tr/oki.json"),
    inbox: () => import("./locales/tr/inbox.json"),
    projects: () => import("./locales/tr/projects.json"),
    personalLoans: () => import("./locales/tr/personalLoans.json"),
    contracts: () => import("./locales/tr/contracts.json"),
    assetCosts: () => import("./locales/tr/assetCosts.json"),
    personalInflation: () => import("./locales/tr/personalInflation.json"),
    portfolioPlanning: () => import("./locales/tr/portfolioPlanning.json"),
    brokerSync: () => import("./locales/tr/brokerSync.json"),
    emergencyVault: () => import("./locales/tr/emergencyVault.json"),
    familyAllowances: () => import("./locales/tr/familyAllowances.json"),
    business: () => import("./locales/tr/business.json"),
  },
  hi: {
    core: () => import("./locales/hi/core.json"),
    dashboard: () => import("./locales/hi/dashboard.json"),
    import: () => import("./locales/hi/import.json"),
    planning: () => import("./locales/hi/planning.json"),
    receipts: () => import("./locales/hi/receipts.json"),
    household: () => import("./locales/hi/household.json"),
    ai: () => import("./locales/hi/ai.json"),
    portfolio: () => import("./locales/hi/portfolio.json"),
    wealth: () => import("./locales/hi/wealth.json"),
    pl: () => import("./locales/hi/pl.json"),
    day0: () => import("./locales/hi/day0.json"),
    dataHealth: () => import("./locales/hi/dataHealth.json"),
    oki: () => import("./locales/hi/oki.json"),
    inbox: () => import("./locales/hi/inbox.json"),
    projects: () => import("./locales/hi/projects.json"),
    personalLoans: () => import("./locales/hi/personalLoans.json"),
    contracts: () => import("./locales/hi/contracts.json"),
    assetCosts: () => import("./locales/hi/assetCosts.json"),
    personalInflation: () => import("./locales/hi/personalInflation.json"),
    portfolioPlanning: () => import("./locales/hi/portfolioPlanning.json"),
    brokerSync: () => import("./locales/hi/brokerSync.json"),
    emergencyVault: () => import("./locales/hi/emergencyVault.json"),
    familyAllowances: () => import("./locales/hi/familyAllowances.json"),
    business: () => import("./locales/hi/business.json"),
  },
  id: {
    core: () => import("./locales/id/core.json"),
    dashboard: () => import("./locales/id/dashboard.json"),
    import: () => import("./locales/id/import.json"),
    planning: () => import("./locales/id/planning.json"),
    receipts: () => import("./locales/id/receipts.json"),
    household: () => import("./locales/id/household.json"),
    ai: () => import("./locales/id/ai.json"),
    portfolio: () => import("./locales/id/portfolio.json"),
    wealth: () => import("./locales/id/wealth.json"),
    pl: () => import("./locales/id/pl.json"),
    day0: () => import("./locales/id/day0.json"),
    dataHealth: () => import("./locales/id/dataHealth.json"),
    oki: () => import("./locales/id/oki.json"),
    inbox: () => import("./locales/id/inbox.json"),
    projects: () => import("./locales/id/projects.json"),
    personalLoans: () => import("./locales/id/personalLoans.json"),
    contracts: () => import("./locales/id/contracts.json"),
    assetCosts: () => import("./locales/id/assetCosts.json"),
    personalInflation: () => import("./locales/id/personalInflation.json"),
    portfolioPlanning: () => import("./locales/id/portfolioPlanning.json"),
    brokerSync: () => import("./locales/id/brokerSync.json"),
    emergencyVault: () => import("./locales/id/emergencyVault.json"),
    familyAllowances: () => import("./locales/id/familyAllowances.json"),
    business: () => import("./locales/id/business.json"),
  },
  vi: {
    core: () => import("./locales/vi/core.json"),
    dashboard: () => import("./locales/vi/dashboard.json"),
    import: () => import("./locales/vi/import.json"),
    planning: () => import("./locales/vi/planning.json"),
    receipts: () => import("./locales/vi/receipts.json"),
    household: () => import("./locales/vi/household.json"),
    ai: () => import("./locales/vi/ai.json"),
    portfolio: () => import("./locales/vi/portfolio.json"),
    wealth: () => import("./locales/vi/wealth.json"),
    pl: () => import("./locales/vi/pl.json"),
    day0: () => import("./locales/vi/day0.json"),
    dataHealth: () => import("./locales/vi/dataHealth.json"),
    oki: () => import("./locales/vi/oki.json"),
    inbox: () => import("./locales/vi/inbox.json"),
    projects: () => import("./locales/vi/projects.json"),
    personalLoans: () => import("./locales/vi/personalLoans.json"),
    contracts: () => import("./locales/vi/contracts.json"),
    assetCosts: () => import("./locales/vi/assetCosts.json"),
    personalInflation: () => import("./locales/vi/personalInflation.json"),
    portfolioPlanning: () => import("./locales/vi/portfolioPlanning.json"),
    brokerSync: () => import("./locales/vi/brokerSync.json"),
    emergencyVault: () => import("./locales/vi/emergencyVault.json"),
    familyAllowances: () => import("./locales/vi/familyAllowances.json"),
    business: () => import("./locales/vi/business.json"),
  },
};

const activatedNamespaces = new Set<LocaleNamespace>(["core"]);
const loadedPairs = new Set<string>(["en:core"]);
const inflightPairs = new Map<string, Promise<void>>();

let plBundleLoaderOverride: LocaleBundleLoader | null = null;
let plOverrideLoadPromise: Promise<void> | null = null;
let activeLocaleSeq = 0;
let pendingLocale: UiLocaleId | null = null;

function clearLoadedPairsForLocale(locale: UiLocaleId): void {
  for (const key of [...loadedPairs]) {
    if (key.startsWith(`${locale}:`)) {
      loadedPairs.delete(key);
    }
  }
}

/**
 * Test seam for verifying lazy chunk retry-on-failure and rapid locale-switch
 * race protection deterministically in unit tests.
 */
export function __setPlBundleLoaderForTest(
  loader: LocaleBundleLoader | null,
): void {
  plBundleLoaderOverride = loader;
  plOverrideLoadPromise = null;
  clearLoadedPairsForLocale("pl");
  for (const key of [...inflightPairs.keys()]) {
    if (key.startsWith("pl:")) {
      inflightPairs.delete(key);
    }
  }
}

async function loadNamespacePair(
  locale: UiLocaleId,
  namespace: LocaleNamespace,
): Promise<void> {
  if (!i18n.hasResourceBundle(locale, "translation")) {
    clearLoadedPairsForLocale(locale);
  }
  const pairKey = `${locale}:${namespace}`;
  if (loadedPairs.has(pairKey)) {
    return;
  }
  let promise = inflightPairs.get(pairKey);
  if (!promise) {
    promise = NAMESPACE_LOADERS[locale][namespace]()
      .then((mod) => {
        i18n.addResourceBundle(locale, "translation", mod.default, true, true);
        loadedPairs.add(pairKey);
      })
      .finally(() => {
        inflightPairs.delete(pairKey);
      });
    inflightPairs.set(pairKey, promise);
  }
  await promise;
}

/**
 * Lazily loads one or more feature translation namespaces into i18next so the
 * initial SPA entry chunk bundles only the tiny `en/core.json` shell strings
 * while feature views resolve zero raw keys on first render.
 */
export async function ensureNamespacesLoaded(
  namespaces: readonly LocaleNamespace[],
): Promise<void> {
  for (const ns of namespaces) {
    activatedNamespaces.add(ns);
  }
  const targetLocales = new Set<UiLocaleId>(["en"]);
  if (isSupportedLocale(i18n.language)) {
    targetLocales.add(i18n.language);
  }
  if (pendingLocale !== null) {
    targetLocales.add(pendingLocale);
  }
  const tasks: Promise<void>[] = [];
  for (const locale of targetLocales) {
    if (locale === "pl" && plBundleLoaderOverride !== null) {
      tasks.push(ensureLocaleLoaded("pl"));
      continue;
    }
    for (const ns of namespaces) {
      tasks.push(loadNamespacePair(locale, ns));
    }
  }
  await Promise.all(tasks);
}

/**
 * Lazily loads all activated translation namespaces for the requested locale on
 * demand so the initial SPA entry chunk stays well under the 250 KiB gzipped
 * budget while avoiding any flash of untranslated keys before
 * `i18n.changeLanguage()`. Clears in-flight promises on failure so retries succeed.
 */
export async function ensureLocaleLoaded(locale: UiLocaleId): Promise<void> {
  if (locale === "pl" && plBundleLoaderOverride !== null) {
    if (i18n.hasResourceBundle("pl", "translation")) {
      return;
    }
    if (!plOverrideLoadPromise) {
      const loader = plBundleLoaderOverride;
      plOverrideLoadPromise = loader()
        .then((mod) => {
          i18n.addResourceBundle("pl", "translation", mod.default, true, true);
        })
        .catch((err) => {
          plOverrideLoadPromise = null;
          throw err;
        });
    }
    await plOverrideLoadPromise;
    return;
  }

  if (!i18n.hasResourceBundle(locale, "translation")) {
    clearLoadedPairsForLocale(locale);
  }

  // Loop in case a lazy view activates an additional namespace while loading.
  while (true) {
    const missing = [...activatedNamespaces].filter(
      (ns) => !loadedPairs.has(`${locale}:${ns}`),
    );
    if (missing.length === 0) {
      return;
    }
    await Promise.all(missing.map((ns) => loadNamespacePair(locale, ns)));
  }
}

/**
 * Generation-guarded locale switcher that prevents rapid switching races
 * (e.g. `en -> pl (slow chunk) -> en`) from letting an older slow locale load
 * overwrite a newer choice.
 *
 * Returns `true` if `locale` was applied and remains the latest request;
 * returns `false` (without calling `i18n.changeLanguage`) if superseded while
 * loading or if `isStillCurrent?.()` returned `false`.
 */
export async function changeUiLocale(
  locale: UiLocaleId,
  isStillCurrent?: () => boolean,
): Promise<boolean> {
  const seq = ++activeLocaleSeq;
  pendingLocale = locale;
  try {
    await ensureLocaleLoaded(locale);
  } catch (err) {
    if (seq === activeLocaleSeq) {
      pendingLocale = null;
    }
    if (seq !== activeLocaleSeq || (isStillCurrent && !isStillCurrent())) {
      return false;
    }
    throw err;
  }
  if (seq !== activeLocaleSeq || (isStillCurrent && !isStillCurrent())) {
    return false;
  }
  await i18n.changeLanguage(locale);
  const doc = (
    globalThis as {
      document?: {
        documentElement?: { setAttribute(name: string, value: string): void };
      };
    }
  ).document;
  doc?.documentElement?.setAttribute("lang", locale);
  if (seq === activeLocaleSeq) {
    pendingLocale = null;
  }
  return seq === activeLocaleSeq && (!isStillCurrent || isStillCurrent());
}

if (!i18n.isInitialized) {
  void i18n.use(initReactI18next).init({
    resources: RESOURCES,
    lng: "en",
    fallbackLng: "en",
    supportedLngs: [...SUPPORTED_LOCALES],
    partialBundledLanguages: true,
    interpolation: {
      escapeValue: false,
    },
    react: {
      bindI18n: "languageChanged loaded",
      bindI18nStore: "added",
    },
    returnEmptyString: false,
    returnNull: false,
  });
}

export { i18n };
export default i18n;
