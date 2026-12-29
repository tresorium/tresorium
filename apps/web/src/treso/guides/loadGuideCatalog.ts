import type { UiLocaleId } from "@tresorium/ui";
import {
  INTERACTIVE_GUIDE_IDS,
  INTERACTIVE_GUIDES,
  type InteractiveGuideId,
} from "./guideRegistry.js";
import type {
  InteractiveGuideLocaleCatalog,
  LocalizedGuideCopyBox,
  LocalizedGuideExternalLink,
  LocalizedGuideFilePayload,
  LocalizedGuideIndexMap,
  LocalizedGuideStep,
  LocalizedGuideVariant,
  LocalizedGuideWarning,
  LocalizedInteractiveGuide,
} from "./guideTypes.js";

export type {
  InteractiveGuideLocaleCatalog,
  LocalizedGuideCopyBox,
  LocalizedGuideExternalLink,
  LocalizedGuideFilePayload,
  LocalizedGuideIndexEntry,
  LocalizedGuideIndexMap,
  LocalizedGuideStep,
  LocalizedGuideVariant,
  LocalizedGuideWarning,
  LocalizedInteractiveGuide,
} from "./guideTypes.js";

/**
 * Lightweight per-locale guide index (`strings/<locale>/guides/index.json`).
 * Used for Poradnik guide cards and local search without loading any full guide procedures.
 */
const guideIndexModules = import.meta.glob<{
  default: LocalizedGuideIndexMap;
}>("../catalog/strings/*/guides/index.json");

/**
 * Per-guide lazy chunks (`strings/<locale>/guides/items/<guideId>.json`).
 * Each procedure (`G01`–`G17`) is downloaded ONLY when the user opens that specific guide.
 */
const guideItemModules = import.meta.glob<{
  default: LocalizedGuideFilePayload;
}>("../catalog/strings/*/guides/items/*.json");

const guideIndexCache = new Map<string, LocalizedGuideIndexMap>();
const inflightIndexLoads = new Map<
  string,
  Promise<LocalizedGuideIndexMap | null>
>();

const guideItemCache = new Map<string, LocalizedInteractiveGuide>();
const inflightItemLoads = new Map<
  string,
  Promise<LocalizedInteractiveGuide | null>
>();

function itemCacheKey(locale: string, guideId: InteractiveGuideId): string {
  return `${locale}:${guideId}`;
}

/**
 * Hydrates a text-only per-guide JSON payload against the canonical TypeScript
 * `INTERACTIVE_GUIDES[guideId]` specification so step ordering, warning IDs, copy-box IDs,
 * variants, and links come from ONE single source of truth.
 */
export function hydrateLocalizedGuideFromPayload(
  guideId: InteractiveGuideId,
  payload: LocalizedGuideFilePayload,
): LocalizedInteractiveGuide {
  const spec = INTERACTIVE_GUIDES[guideId];

  const steps: LocalizedGuideStep[] = [];
  for (const stepId of spec.stepIds) {
    const stepText = payload.steps[stepId];
    if (stepText) {
      steps.push({
        id: stepId,
        title: stepText.title,
        body: stepText.body,
      });
    }
  }

  const copyBoxes: LocalizedGuideCopyBox[] = [];
  for (const boxMeta of spec.copyBoxes) {
    const boxText = payload.copyBoxes?.[boxMeta.id];
    if (boxText) {
      copyBoxes.push({
        id: boxMeta.id,
        label: boxText.label,
        ...(boxText.hint !== undefined ? { hint: boxText.hint } : {}),
        ...(boxText.content !== undefined ? { content: boxText.content } : {}),
      });
    }
  }

  const variants: LocalizedGuideVariant[] = [];
  for (const variantId of spec.variantIds ?? []) {
    const varText = payload.variants?.[variantId];
    if (varText) {
      variants.push({
        id: variantId,
        label: varText.label,
        body: varText.body,
      });
    }
  }

  const conditionalWarnings: LocalizedGuideWarning[] = [];
  for (const warnMeta of spec.conditionalWarnings ?? []) {
    const warnText = payload.conditionalWarnings?.[warnMeta.id];
    if (warnText) {
      conditionalWarnings.push({
        id: warnMeta.id,
        title: warnText.title,
        body: warnText.body,
      });
    }
  }

  const externalLinks: LocalizedGuideExternalLink[] = [];
  for (const linkMeta of spec.externalLinks ?? []) {
    const label = payload.externalLinks?.[linkMeta.id];
    if (label) {
      externalLinks.push({
        id: linkMeta.id,
        label,
      });
    }
  }

  return {
    title: payload.title,
    badge: payload.badge,
    summary: payload.summary,
    steps,
    ...(copyBoxes.length > 0 ? { copyBoxes } : {}),
    ...(variants.length > 0 ? { variants } : {}),
    ...(conditionalWarnings.length > 0 ? { conditionalWarnings } : {}),
    ...(externalLinks.length > 0 ? { externalLinks } : {}),
    caveat: payload.caveat,
    primaryCtaLabel: payload.primaryCtaLabel,
    keywords: payload.keywords,
  };
}

/**
 * Loads ONLY the lightweight guide index for the active locale (~2 KB).
 */
export async function loadInteractiveGuideIndex(
  locale: UiLocaleId,
): Promise<LocalizedGuideIndexMap | null> {
  const cached = guideIndexCache.get(locale);
  if (cached) return cached;

  const inflight = inflightIndexLoads.get(locale);
  if (inflight) return inflight;

  const exactKey = `../catalog/strings/${locale}/guides/index.json`;
  const loader =
    guideIndexModules[exactKey] ??
    guideIndexModules["../catalog/strings/en/guides/index.json"];
  if (!loader) {
    return null;
  }

  const promise = loader()
    .then((mod) => {
      const data = mod.default;
      guideIndexCache.set(locale, data);
      inflightIndexLoads.delete(locale);
      return data;
    })
    .catch((err) => {
      inflightIndexLoads.delete(locale);
      throw err;
    });

  inflightIndexLoads.set(locale, promise);
  return promise;
}

/**
 * Loads ONLY the single requested `InteractiveGuide` procedure (`G01`–`G17`)
 * for the active locale on demand.
 */
export async function loadInteractiveGuide(
  locale: UiLocaleId,
  guideId: InteractiveGuideId,
): Promise<LocalizedInteractiveGuide | null> {
  const key = itemCacheKey(locale, guideId);
  const cached = guideItemCache.get(key);
  if (cached) return cached;

  const inflight = inflightItemLoads.get(key);
  if (inflight) return inflight;

  const exactKey = `../catalog/strings/${locale}/guides/items/${guideId}.json`;
  const fallbackKey = `../catalog/strings/en/guides/items/${guideId}.json`;
  const loader = guideItemModules[exactKey] ?? guideItemModules[fallbackKey];
  if (!loader) {
    return null;
  }

  const promise = loader()
    .then((mod) => {
      const hydrated = hydrateLocalizedGuideFromPayload(guideId, mod.default);
      guideItemCache.set(key, hydrated);
      inflightItemLoads.delete(key);
      return hydrated;
    })
    .catch((err) => {
      inflightItemLoads.delete(key);
      throw err;
    });

  inflightItemLoads.set(key, promise);
  return promise;
}

/**
 * Loads all 17 interactive guides for a single locale (used for full-catalog tests or callers).
 */
export async function loadInteractiveGuideCatalog(
  locale: UiLocaleId,
): Promise<InteractiveGuideLocaleCatalog | null> {
  const entries = await Promise.all(
    INTERACTIVE_GUIDE_IDS.map(async (guideId) => {
      const loaded = await loadInteractiveGuide(locale, guideId);
      return [guideId, loaded] as const;
    }),
  );
  const guides = {} as Record<InteractiveGuideId, LocalizedInteractiveGuide>;
  for (const [guideId, loaded] of entries) {
    if (!loaded) return null;
    guides[guideId] = loaded;
  }
  return {
    locale,
    version: "4",
    guides,
  };
}

export function getCachedGuideIdsForLocale(
  locale: string,
): readonly InteractiveGuideId[] {
  return INTERACTIVE_GUIDE_IDS.filter((guideId) =>
    guideItemCache.has(itemCacheKey(locale, guideId)),
  );
}

export function clearInteractiveGuideCacheForTests(): void {
  guideIndexCache.clear();
  inflightIndexLoads.clear();
  guideItemCache.clear();
  inflightItemLoads.clear();
}
