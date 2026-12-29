import type { UiLocaleId } from "@tresorium/ui";
import {
  getCatalogDomainForScreen,
  hydrateLocalizedTip,
  type LocalizedDomainTipMap,
  TIP_METADATA_BY_ID,
  TIP_METADATA_LIST,
  TRESO_CATALOG_DOMAINS,
  type TresoCatalogDomain,
} from "./catalog/tipMetadata.js";
import type { TresoHelpCatalog, TresoTip } from "./selectTips.js";

/**
 * Lazy domain-split locale chunks (`22 locales × 7 domains = 154 tiny JSON chunks`).
 * Never statically imported by the app shell or entry bundle.
 */
const domainStringModules = import.meta.glob<{
  default: LocalizedDomainTipMap;
}>("./catalog/strings/*/*.json");

const domainStringsCache = new Map<string, LocalizedDomainTipMap>();
const inflightDomainLoads = new Map<string, Promise<LocalizedDomainTipMap>>();

function cacheKey(locale: string, domain: TresoCatalogDomain): string {
  return `${locale}:${domain}`;
}

export async function loadTresoDomainStrings(
  locale: UiLocaleId,
  domain: TresoCatalogDomain,
): Promise<LocalizedDomainTipMap> {
  const key = cacheKey(locale, domain);
  const cached = domainStringsCache.get(key);
  if (cached) return cached;

  const inflight = inflightDomainLoads.get(key);
  if (inflight) return inflight;

  const exactPath = `./catalog/strings/${locale}/${domain}.json`;
  const fallbackPath = `./catalog/strings/en/${domain}.json`;
  const loader =
    domainStringModules[exactPath] ?? domainStringModules[fallbackPath];
  if (!loader) {
    return {};
  }

  const promise = loader()
    .then((mod) => {
      const data = mod.default ?? {};
      domainStringsCache.set(key, data);
      inflightDomainLoads.delete(key);
      return data;
    })
    .catch((err) => {
      inflightDomainLoads.delete(key);
      throw err;
    });

  inflightDomainLoads.set(key, promise);
  return promise;
}

function hydrateDomainsForLocale(
  locale: string,
  domains: ReadonlySet<TresoCatalogDomain>,
  stringsByDomain: ReadonlyMap<TresoCatalogDomain, LocalizedDomainTipMap>,
): TresoHelpCatalog {
  const tips: TresoTip[] = [];
  for (const meta of TIP_METADATA_LIST) {
    if (!domains.has(meta.domain)) continue;
    const domainMap = stringsByDomain.get(meta.domain);
    const localized = domainMap?.[meta.id];
    if (!localized) continue;
    tips.push(hydrateLocalizedTip(meta, localized));
  }
  return {
    locale,
    version: "4",
    tips,
  };
}

export interface LoadTresoScreenCatalogOptions {
  /** Optional target tipId requested via `openTresoGuide({ tipId })` — loads its domain if different. */
  readonly extraTipId?: string | null;
  /** Also include any domains already cached in RAM for this locale (0 extra network calls). */
  readonly includeCachedDomains?: boolean;
}

/**
 * Loads ONLY `common` + the active screen's single domain chunk (plus `extraTipId`'s domain
 * when jumping directly to a cross-domain topic) for the active locale.
 */
export async function loadTresoScreenCatalog(
  locale: UiLocaleId,
  screenId: string,
  options?: LoadTresoScreenCatalogOptions,
): Promise<TresoHelpCatalog> {
  const needed = new Set<TresoCatalogDomain>(["common"]);
  const screenDomain = getCatalogDomainForScreen(screenId);
  needed.add(screenDomain);

  if (options?.extraTipId) {
    const tipMeta = TIP_METADATA_BY_ID[options.extraTipId];
    if (tipMeta) {
      needed.add(tipMeta.domain);
    }
  }

  const loadedEntries = await Promise.all(
    [...needed].map(async (domain) => {
      const data = await loadTresoDomainStrings(locale, domain);
      return [domain, data] as const;
    }),
  );

  const stringsByDomain = new Map<TresoCatalogDomain, LocalizedDomainTipMap>(
    loadedEntries,
  );
  const hydratedDomains = new Set<TresoCatalogDomain>(needed);

  if (options?.includeCachedDomains !== false) {
    for (const domain of TRESO_CATALOG_DOMAINS) {
      if (hydratedDomains.has(domain)) continue;
      const cached = domainStringsCache.get(cacheKey(locale, domain));
      if (cached) {
        stringsByDomain.set(domain, cached);
        hydratedDomains.add(domain);
      }
    }
  }

  return hydrateDomainsForLocale(locale, hydratedDomains, stringsByDomain);
}

/**
 * Loads all 7 domain chunks on demand for ONE active locale (e.g. when the user types in Search),
 * reusing any domains already cached in memory.
 */
export async function loadFullTresoCatalog(
  locale: UiLocaleId,
): Promise<TresoHelpCatalog> {
  const loadedEntries = await Promise.all(
    TRESO_CATALOG_DOMAINS.map(async (domain) => {
      const data = await loadTresoDomainStrings(locale, domain);
      return [domain, data] as const;
    }),
  );
  const stringsByDomain = new Map<TresoCatalogDomain, LocalizedDomainTipMap>(
    loadedEntries,
  );
  return hydrateDomainsForLocale(
    locale,
    new Set<TresoCatalogDomain>(TRESO_CATALOG_DOMAINS),
    stringsByDomain,
  );
}

/** Backwards-compatible alias for full single-locale catalog loading. */
export async function loadTresoCatalog(
  locale: UiLocaleId,
): Promise<TresoHelpCatalog> {
  return loadFullTresoCatalog(locale);
}

/** Returns the domains currently cached in RAM for a given locale (used by unit & lazy-load tests). */
export function getCachedTresoDomainsForLocale(
  locale: string,
): readonly TresoCatalogDomain[] {
  return TRESO_CATALOG_DOMAINS.filter((domain) =>
    domainStringsCache.has(cacheKey(locale, domain)),
  );
}

/** Clears the in-memory domain cache (for isolated tests). */
export function clearTresoCatalogCacheForTests(): void {
  domainStringsCache.clear();
  inflightDomainLoads.clear();
}
