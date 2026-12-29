import type { LocaleId } from "@tresorium/contracts";

const SUPPORTED_SET: ReadonlySet<string> = new Set<LocaleId>([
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
]);

const LOWER_TO_LOCALE: ReadonlyMap<string, LocaleId> = new Map(
  Array.from(SUPPORTED_SET).map((loc) => [loc.toLowerCase(), loc as LocaleId]),
);

function matchSingleTag(rawTag: string): LocaleId | null {
  const normalized = rawTag.trim().replace(/_/g, "-").toLowerCase();
  if (!normalized) return null;

  const exact = LOWER_TO_LOCALE.get(normalized);
  if (exact) return exact;

  if (
    normalized === "zh-hant" ||
    normalized.startsWith("zh-hant-") ||
    normalized === "zh-tw" ||
    normalized === "zh-hk" ||
    normalized === "zh-mo"
  ) {
    return "zh-TW";
  }
  if (normalized === "zh" || normalized.startsWith("zh-")) {
    return "zh-CN";
  }
  if (normalized === "pt" || normalized.startsWith("pt-")) {
    return "pt-BR";
  }

  const primary = normalized.split("-")[0];
  if (primary) {
    const primaryMatch = LOWER_TO_LOCALE.get(primary);
    if (primaryMatch) return primaryMatch;
  }
  return null;
}

/**
 * Detects the best matching supported UI locale from browser language preferences.
 * Strictly in-memory: never reads or writes any persistent client storage.
 */
export function detectBrowserLocale(
  navigatorLanguages?: readonly string[] | null,
  fallbackLanguage?: string | null,
): LocaleId {
  let candidates: readonly string[] = [];
  if (navigatorLanguages && navigatorLanguages.length > 0) {
    candidates = navigatorLanguages;
  } else if (fallbackLanguage) {
    candidates = [fallbackLanguage];
  } else if (typeof navigator !== "undefined") {
    if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
      candidates = navigator.languages;
    } else if (typeof navigator.language === "string" && navigator.language) {
      candidates = [navigator.language];
    }
  }

  for (const tag of candidates) {
    if (typeof tag !== "string") continue;
    const matched = matchSingleTag(tag);
    if (matched) return matched;
  }
  return "en";
}

/**
 * Reads the real device IANA time zone from Intl.DateTimeFormat, or returns null
 * if unavailable or non-IANA.
 */
export function detectBrowserTimezone(): string | null {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === "string" && tz.length > 0 && (tz.includes("/") || tz === "UTC")) {
      return tz;
    }
  } catch {
    // Ignore environments with restricted Intl support.
  }
  return null;
}

export type ShortcutPlatform = "mac" | "other";

export function detectShortcutPlatform(platformHint?: string | null): ShortcutPlatform {
  let source = platformHint ?? "";
  if (!source && typeof navigator !== "undefined") {
    const nav = navigator as Navigator & {
      userAgentData?: { platform?: string };
    };
    source =
      nav.userAgentData?.platform ||
      navigator.platform ||
      navigator.userAgent ||
      "";
  }
  return /mac|iphone|ipad|ipod/i.test(source) ? "mac" : "other";
}

export function formatShortcut(
  key: string,
  platform?: ShortcutPlatform,
): string {
  const resolved = platform ?? detectShortcutPlatform();
  return resolved === "mac" ? `⌘${key}` : `Ctrl+${key}`;
}
