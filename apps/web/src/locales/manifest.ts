export const SUPPORTED_LOCALES = [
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

export type UiLocaleId = (typeof SUPPORTED_LOCALES)[number];

export function isSupportedLocale(value: unknown): value is UiLocaleId {
  return (
    typeof value === "string" &&
    (SUPPORTED_LOCALES as readonly string[]).includes(value)
  );
}

export const LOCALE_NAMESPACES = [
  "core",
  "dashboard",
  "import",
  "planning",
  "receipts",
  "household",
  "ai",
  "portfolio",
  "wealth",
  "pl",
  "day0",
  "dataHealth",
  "oki",
  "inbox",
  "projects",
  "personalLoans",
  "contracts",
  "assetCosts",
  "personalInflation",
  "portfolioPlanning",
  "brokerSync",
  "emergencyVault",
  "familyAllowances",
  "business",
] as const;

export type LocaleNamespace = (typeof LOCALE_NAMESPACES)[number];
