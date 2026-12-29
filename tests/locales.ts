import fs from "node:fs";
import path from "node:path";
import {
  LOCALE_NAMESPACES,
  type LocaleNamespace,
  SUPPORTED_LOCALES,
  type UiLocaleId,
} from "../apps/web/src/locales/manifest.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

export const BASE_LOCALE_NAMESPACES = [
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
] as const;

export const M3V2_LOCALE_NAMESPACES = [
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMergeUnique(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  namespace: string,
  prefix = "",
): void {
  for (const [key, value] of Object.entries(source)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const existing = target[key];
    if (isPlainObject(value)) {
      if (existing === undefined) {
        target[key] = {};
      } else if (!isPlainObject(existing)) {
        throw new Error(
          `Locale namespace collision at "${fullKey}" while merging "${namespace}"`,
        );
      }
      deepMergeUnique(
        target[key] as Record<string, unknown>,
        value,
        namespace,
        fullKey,
      );
    } else {
      if (existing !== undefined) {
        throw new Error(
          `Duplicate locale leaf key "${fullKey}" while merging "${namespace}"`,
        );
      }
      target[key] = value;
    }
  }
}

function flattenLocaleStrings(
  obj: Record<string, unknown>,
  prefix = "",
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(value)) {
      for (const [childKey, childVal] of flattenLocaleStrings(value, fullKey)) {
        out.set(childKey, childVal);
      }
    } else if (typeof value === "string") {
      out.set(fullKey, value);
    } else {
      throw new Error(`Unexpected non-string locale value at "${fullKey}"`);
    }
  }
  return out;
}

function extractInterpolationTokens(value: string): string[] {
  const matches = value.match(/\{\{[^}]+\}\}/g) ?? [];
  return [...new Set(matches)].sort();
}

export function loadWebLocaleNamespaces(
  locale: UiLocaleId,
): Record<LocaleNamespace, Record<string, unknown>> {
  const dir = path.join(REPO_ROOT, "apps/web/src/locales", locale);
  const out = {} as Record<LocaleNamespace, Record<string, unknown>>;
  for (const ns of LOCALE_NAMESPACES) {
    const filePath = path.join(dir, `${ns}.json`);
    out[ns] = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<
      string,
      unknown
    >;
  }
  return out;
}

export function loadWebLocaleBundle(
  locale: UiLocaleId,
): Record<string, unknown> {
  const namespaces = loadWebLocaleNamespaces(locale);
  const merged: Record<string, unknown> = {};
  for (const ns of LOCALE_NAMESPACES) {
    deepMergeUnique(merged, namespaces[ns], `${locale}/${ns}.json`);
  }
  return merged;
}

/**
 * Verifies that `LOCALE_NAMESPACES` matches the exact 10 base + 14 M3v2
 * namespaces in manifest order without introducing a second loader, and
 * validates non-empty titles/descriptions plus EN/PL key & interpolation parity.
 */
export function assertM3v2Namespaces(): void {
  const expectedNamespaces: readonly string[] = [
    ...BASE_LOCALE_NAMESPACES,
    ...M3V2_LOCALE_NAMESPACES,
  ];

  if (LOCALE_NAMESPACES.length !== expectedNamespaces.length) {
    throw new Error(
      `Expected ${expectedNamespaces.length} LOCALE_NAMESPACES, found ${LOCALE_NAMESPACES.length}`,
    );
  }

  for (let i = 0; i < expectedNamespaces.length; i += 1) {
    if (LOCALE_NAMESPACES[i] !== expectedNamespaces[i]) {
      throw new Error(
        `LOCALE_NAMESPACES mismatch at index ${i}: expected "${expectedNamespaces[i]}", found "${LOCALE_NAMESPACES[i]}"`,
      );
    }
  }

  const manifestSet = new Set<string>(LOCALE_NAMESPACES);
  for (const ns of M3V2_LOCALE_NAMESPACES) {
    if (!manifestSet.has(ns)) {
      throw new Error(`Missing M3v2 namespace "${ns}" in manifest.ts`);
    }
  }

  // Verify single loader in apps/web/src/i18n.ts registers all 14 M3v2 namespaces
  const i18nSource = fs.readFileSync(
    path.join(REPO_ROOT, "apps/web/src/i18n.ts"),
    "utf8",
  );
  const loaderMatches = i18nSource.match(/const\s+\w*LOADERS\w*\s*[:=]/g) ?? [];
  if (loaderMatches.length !== 1) {
    throw new Error(
      `Expected exactly 1 namespace loader map in apps/web/src/i18n.ts, found ${loaderMatches.length}`,
    );
  }
  for (const locale of SUPPORTED_LOCALES) {
    for (const ns of M3V2_LOCALE_NAMESPACES) {
      const importSnippet = `./locales/${locale}/${ns}.json`;
      if (!i18nSource.includes(importSnippet)) {
        throw new Error(
          `Missing dynamic import "${importSnippet}" in apps/web/src/i18n.ts`,
        );
      }
    }
  }

  // Reuse the single loadWebLocaleNamespaces / loadWebLocaleBundle loader across ALL supported locales
  const enNamespaces = loadWebLocaleNamespaces("en");
  const localeBundlesByCode = new Map<
    UiLocaleId,
    Record<LocaleNamespace, Record<string, unknown>>
  >();
  localeBundlesByCode.set("en", enNamespaces);
  for (const locale of SUPPORTED_LOCALES) {
    if (locale === "en") continue;
    localeBundlesByCode.set(locale, loadWebLocaleNamespaces(locale));
  }

  // Validate all 24 namespaces across every supported locale (100% key, non-empty,
  // interpolation token parity, and zero forbidden "OKI Tracker" labels)
  for (const ns of LOCALE_NAMESPACES) {
    const enNs = enNamespaces[ns];
    const enFlat = flattenLocaleStrings(enNs);
    const enKeys = [...enFlat.keys()].sort();
    const isM3v2Ns = (M3V2_LOCALE_NAMESPACES as readonly string[]).includes(ns);

    if (isM3v2Ns) {
      const enRoot = enNs[ns];
      if (
        !isPlainObject(enRoot) ||
        typeof enRoot.title !== "string" ||
        enRoot.title.trim().length === 0 ||
        typeof enRoot.description !== "string" ||
        enRoot.description.trim().length === 0
      ) {
        throw new Error(
          `EN M3v2 namespace "${ns}" must define non-empty title and description`,
        );
      }
    }

    for (const [k, enVal] of enFlat.entries()) {
      if (enVal.trim().length === 0) {
        throw new Error(`Empty translation in EN namespace "${ns}" at "${k}"`);
      }
      if (/OKI\s+Tracker/i.test(enVal)) {
        throw new Error(`Forbidden "OKI Tracker" label in EN namespace "${ns}" at "${k}"`);
      }
    }

    for (const locale of SUPPORTED_LOCALES) {
      if (locale === "en") continue;
      const locNs = localeBundlesByCode.get(locale)![ns];

      if (isM3v2Ns) {
        const locRoot = locNs[ns];
        if (
          !isPlainObject(locRoot) ||
          typeof locRoot.title !== "string" ||
          locRoot.title.trim().length === 0 ||
          typeof locRoot.description !== "string" ||
          locRoot.description.trim().length === 0
        ) {
          throw new Error(
            `${locale} M3v2 namespace "${ns}" must define non-empty title and description`,
          );
        }
      }

      const locFlat = flattenLocaleStrings(locNs);
      const locKeys = [...locFlat.keys()].sort();
      if (
        enKeys.length !== locKeys.length ||
        enKeys.some((k, idx) => k !== locKeys[idx])
      ) {
        throw new Error(`EN/${locale} key mismatch in namespace "${ns}"`);
      }

      for (const [k, enVal] of enFlat.entries()) {
        const locVal = locFlat.get(k);
        if (!locVal || locVal.trim().length === 0) {
          throw new Error(`Empty translation in ${locale} namespace "${ns}" at "${k}"`);
        }
        if (/OKI\s+Tracker/i.test(locVal)) {
          throw new Error(
            `Forbidden "OKI Tracker" label in ${locale} namespace "${ns}" at "${k}"`,
          );
        }
        const enTokens = extractInterpolationTokens(enVal);
        const locTokens = extractInterpolationTokens(locVal);
        if (
          enTokens.length !== locTokens.length ||
          enTokens.some((tok, idx) => tok !== locTokens[idx])
        ) {
          throw new Error(
            `Interpolation mismatch in ${locale} namespace "${ns}" at "${k}": EN=${enTokens.join(",")} ${locale}=${locTokens.join(",")}`,
          );
        }
      }
    }
  }

  // Ensure zero cross-namespace collisions across all 24 namespaces for all supported locales
  for (const locale of SUPPORTED_LOCALES) {
    loadWebLocaleBundle(locale);
  }
}
