import type { ModuleKey, WorkspaceKind } from "@tresorium/core";
import { isTresoFocusId, type TresoFocusId } from "./context/focusRegistry.js";
import {
  resolveTresoNavigationTarget,
  type TresoNavigationTarget,
} from "./context/screenRegistry.js";
import {
  isTresoSignalId,
  SENSITIVE_PRIVACY_SIGNALS,
} from "./context/signalRegistry.js";
import {
  INTERACTIVE_GUIDES,
  type InteractiveGuideId,
  isGuideEligibleForContext,
  isInteractiveGuideId,
} from "./guides/guideRegistry.js";
import type {
  InteractiveGuideLocaleCatalog,
  LocalizedGuideIndexMap,
} from "./guides/guideTypes.js";
import {
  type InteractiveGuideSearchHit,
  searchTipsAndGuides,
  type UnifiedGuideSearchResult,
} from "./ranking/searchTips.js";

export type { InteractiveGuideSearchHit, UnifiedGuideSearchResult };

export type TresoCatalogPose =
  | "calm"
  | "wave"
  | "happy"
  | "thinking"
  | "pointing"
  | "in-shell";

export interface TresoActionLink {
  readonly label: string;
  readonly path?: string;
  readonly target?: TresoNavigationTarget;
  readonly guideId?: InteractiveGuideId;
  readonly stepId?: string;
  readonly focusTarget?: TresoFocusId;
}

export interface TresoTip {
  readonly id: string;
  readonly screenIds: readonly string[];
  readonly subTabs?: readonly string[];
  readonly relatedScreens?: readonly string[];
  readonly requiredSignals?: readonly string[];
  readonly excludeSignals?: readonly string[];
  readonly countries?: readonly string[];
  readonly excludeCountries?: readonly string[];
  readonly workspaceKinds?: readonly WorkspaceKind[];
  readonly requiredModules?: readonly ModuleKey[];
  readonly requiresWrite?: boolean;
  readonly desktopOnly?: boolean;
  readonly priority?: number;
  readonly title: string;
  readonly body: string;
  readonly pose?: TresoCatalogPose;
  readonly action?: TresoActionLink;
  readonly keywords?: readonly string[];
}

export interface TresoHelpCatalog {
  readonly locale: string;
  readonly version: string;
  readonly tips: readonly TresoTip[];
}

export interface SelectTipsOptions {
  readonly subTab?: string | null;
  readonly isTouchDevice?: boolean;
  readonly country?: string | null;
  readonly workspaceKind?: WorkspaceKind | null;
  readonly enabledModules?: ReadonlySet<string> | readonly string[];
  readonly canWrite?: boolean;
  readonly privacyMasked?: boolean;
  /** Explicit tip ID requested via `openTresoGuide({ tipId })` — surfaced even if dismissed. */
  readonly includeTipId?: string | null;
}

export interface GroupedTresoTips {
  readonly activeSignals: readonly TresoTip[];
  readonly forScreen: readonly TresoTip[];
  readonly related: readonly TresoTip[];
  readonly general: readonly TresoTip[];
  readonly all: readonly TresoTip[];
  readonly hiddenForScreen: readonly TresoTip[];
  readonly hiddenAll: readonly TresoTip[];
}

const INTERNAL_SAFE_PATH_RE = /^\/[a-z0-9/_-]*(\?[a-zA-Z0-9_=&%-]*)?$/;

const DESKTOP_ONLY_TIP_IDS: ReadonlySet<string> = new Set(["global-shortcuts"]);

/**
 * Validates that an internal SPA navigation path from a Treso tip is strictly safe:
 * - Allows safe SPA routes including `/export` (the backup/export UI page).
 * - Blocks protocol-relative (`//`), external URLs, `javascript:`, `/api/*`,
 *   `/auth/*`, direct download subpaths `/export/*`, and `returnUrl=` redirects.
 */
export function isAllowlistedTresoPath(path: string): boolean {
  if (!path || typeof path !== "string") return false;
  if (path.startsWith("//")) return false;
  if (!INTERNAL_SAFE_PATH_RE.test(path)) return false;

  const qIdx = path.indexOf("?");
  const pathname = qIdx === -1 ? path : path.slice(0, qIdx);
  const query = qIdx === -1 ? "" : path.slice(qIdx + 1);

  if (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/auth" ||
    pathname.startsWith("/auth/") ||
    pathname.startsWith("/export/")
  ) {
    return false;
  }

  if (query.length > 0 && /(?:^|&)returnUrl=/i.test(query)) {
    return false;
  }

  return true;
}

export function resolveTresoTipActionPath(
  action: TresoActionLink | undefined,
): string | null {
  if (!action) return null;
  const candidate = action.target
    ? resolveTresoNavigationTarget(action.target)
    : (action.path ?? null);
  if (!candidate) return null;
  return isAllowlistedTresoPath(candidate) ? candidate : null;
}

function hasValidAction(tip: TresoTip): boolean {
  if (!tip.action) return true;
  if (tip.action.guideId !== undefined) {
    return isInteractiveGuideId(tip.action.guideId);
  }
  if (tip.action.focusTarget !== undefined) {
    return isTresoFocusId(tip.action.focusTarget);
  }
  return resolveTresoTipActionPath(tip.action) !== null;
}

function tipHasSensitiveSignal(tip: TresoTip): boolean {
  const reqSignals = tip.requiredSignals ?? [];
  return reqSignals.some(
    (s) => isTresoSignalId(s) && SENSITIVE_PRIVACY_SIGNALS.has(s),
  );
}

function isTipCountryEligible(
  tip: TresoTip,
  options?: SelectTipsOptions,
): boolean {
  const country = options?.country?.trim().toUpperCase() ?? "";
  if (tip.countries && tip.countries.length > 0) {
    // Strict country gating: empty/unknown/other country NEVER unlocks country-specific rules!
    if (!country || !tip.countries.some((c) => c.toUpperCase() === country)) {
      return false;
    }
  }
  if (tip.excludeCountries && tip.excludeCountries.length > 0) {
    if (
      country &&
      tip.excludeCountries.some((c) => c.toUpperCase() === country)
    ) {
      return false;
    }
  }
  return true;
}

function isTipEnvironmentEligible(
  tip: TresoTip,
  options?: SelectTipsOptions,
): boolean {
  if (!hasValidAction(tip)) return false;
  if (!isTipCountryEligible(tip, options)) return false;

  if (tip.action?.guideId && isInteractiveGuideId(tip.action.guideId)) {
    const guideSpec = INTERACTIVE_GUIDES[tip.action.guideId];
    if (
      !isGuideEligibleForContext(guideSpec, {
        country: options?.country,
        workspaceKind: options?.workspaceKind,
        enabledModules: options?.enabledModules,
      })
    ) {
      return false;
    }
  }

  const isTouchDevice = options?.isTouchDevice === true;
  if (
    isTouchDevice &&
    (tip.desktopOnly === true || DESKTOP_ONLY_TIP_IDS.has(tip.id))
  ) {
    return false;
  }

  const workspaceKind = options?.workspaceKind ?? null;
  if (
    workspaceKind &&
    tip.workspaceKinds &&
    tip.workspaceKinds.length > 0 &&
    !tip.workspaceKinds.includes(workspaceKind)
  ) {
    return false;
  }

  const moduleSet: ReadonlySet<string> | null =
    options?.enabledModules !== undefined
      ? options.enabledModules instanceof Set
        ? options.enabledModules
        : new Set(options.enabledModules)
      : null;
  if (
    moduleSet !== null &&
    tip.requiredModules &&
    tip.requiredModules.length > 0 &&
    !tip.requiredModules.every((m) => moduleSet.has(m))
  ) {
    return false;
  }

  if (options?.canWrite === false && tip.requiresWrite === true) {
    return false;
  }

  if (options?.privacyMasked === true && tipHasSensitiveSignal(tip)) {
    return false;
  }

  return true;
}

interface ScoredTip {
  readonly tip: TresoTip;
  readonly forced: number;
  readonly tier: number;
  readonly priority: number;
  readonly index: number;
}

function scoreCatalogTipsForScreen(
  screenId: string,
  signals: ReadonlySet<string>,
  catalog: TresoHelpCatalog,
  dismissedTipIds: ReadonlySet<string>,
  options?: SelectTipsOptions,
): readonly ScoredTip[] {
  const activeSubTab = options?.subTab ?? null;
  const includeTipId = options?.includeTipId ?? null;
  const scored: ScoredTip[] = [];

  for (let index = 0; index < catalog.tips.length; index += 1) {
    const tip = catalog.tips[index]!;
    const isForced = includeTipId !== null && tip.id === includeTipId;

    if (!isForced && dismissedTipIds.has(tip.id)) continue;
    if (!hasValidAction(tip)) continue;
    // Country gating is an absolute regulatory/domain boundary even on explicit tipId opens
    if (!isTipCountryEligible(tip, options)) continue;
    if (!isForced && !isTipEnvironmentEligible(tip, options)) continue;

    const exactScreen = tip.screenIds.includes(screenId);
    const relatedScreen =
      !exactScreen &&
      Array.isArray(tip.relatedScreens) &&
      tip.relatedScreens.includes(screenId);
    const globalScreen = tip.screenIds.includes("*");

    if (!isForced && !exactScreen && !relatedScreen && !globalScreen) {
      continue;
    }

    const tipSubTabs = tip.subTabs ?? [];
    const exactSubTab =
      activeSubTab !== null &&
      tipSubTabs.length > 0 &&
      tipSubTabs.includes(activeSubTab);

    // If a screen-specific tip targets specific subTabs and another subTab is active, skip it
    if (
      !isForced &&
      exactScreen &&
      activeSubTab !== null &&
      tipSubTabs.length > 0 &&
      !exactSubTab
    ) {
      continue;
    }

    const reqSignals = tip.requiredSignals ?? [];
    const hasRequiredSignals = reqSignals.length > 0;
    if (
      !isForced &&
      hasRequiredSignals &&
      !reqSignals.every((s) => signals.has(s))
    ) {
      continue;
    }

    const exclSignals = tip.excludeSignals ?? [];
    if (
      !isForced &&
      exclSignals.length > 0 &&
      exclSignals.some((s) => signals.has(s))
    ) {
      continue;
    }

    let tier = 0;
    if (hasRequiredSignals && exactScreen && exactSubTab) {
      tier = 5;
    } else if (hasRequiredSignals && exactScreen) {
      tier = 4;
    } else if (exactScreen && exactSubTab) {
      tier = 3;
    } else if (exactScreen) {
      tier = 2;
    } else if (relatedScreen) {
      tier = 1;
    } else {
      tier = 0;
    }

    scored.push({
      tip,
      forced: isForced ? 1 : 0,
      tier,
      priority: tip.priority ?? 0,
      index,
    });
  }

  scored.sort(
    (a, b) =>
      b.forced - a.forced ||
      b.tier - a.tier ||
      b.priority - a.priority ||
      a.index - b.index ||
      a.tip.id.localeCompare(b.tip.id),
  );

  return scored;
}

/**
 * Pure, deterministic Mode A (without AI) contextual tip selector (v2).
 *
 * Deterministic 6-tier ranking:
 * - Tier 5: realSignal match on exact `screenId + subTab`
 * - Tier 4: realSignal match on exact `screenId`
 * - Tier 3: exact `screenId + subTab`
 * - Tier 2: exact `screenId`
 * - Tier 1: `relatedScreens` match
 * - Tier 0: global `"*"` tip
 *
 * Tie-breakers: `priority` descending -> catalog index ascending -> `id` ascending.
 */
export function selectTips(
  screenId: string,
  signals: ReadonlySet<string>,
  catalog: TresoHelpCatalog,
  dismissedTipIds: ReadonlySet<string>,
  options?: SelectTipsOptions,
): readonly TresoTip[] {
  return scoreCatalogTipsForScreen(
    screenId,
    signals,
    catalog,
    dismissedTipIds,
    options,
  ).map((entry) => entry.tip);
}

/**
 * Groups ranked contextual tips into structured Poradnik sections plus
 * dismissed/hidden tips for 1-click restore.
 */
export function selectGroupedTips(
  screenId: string,
  signals: ReadonlySet<string>,
  catalog: TresoHelpCatalog,
  dismissedTipIds: ReadonlySet<string>,
  options?: SelectTipsOptions,
): GroupedTresoTips {
  const scored = scoreCatalogTipsForScreen(
    screenId,
    signals,
    catalog,
    dismissedTipIds,
    options,
  );

  const activeSignals: TresoTip[] = [];
  const forScreen: TresoTip[] = [];
  const related: TresoTip[] = [];
  const general: TresoTip[] = [];

  for (const entry of scored) {
    if (entry.forced === 1 || entry.tier >= 4) {
      activeSignals.push(entry.tip);
    } else if (entry.tier >= 2) {
      forScreen.push(entry.tip);
    } else if (entry.tier === 1) {
      related.push(entry.tip);
    } else {
      general.push(entry.tip);
    }
  }

  const hiddenForScreen: TresoTip[] = [];
  const hiddenAll: TresoTip[] = [];
  if (dismissedTipIds.size > 0) {
    for (const tip of catalog.tips) {
      if (!dismissedTipIds.has(tip.id)) continue;
      if (!isTipEnvironmentEligible(tip, options)) continue;
      hiddenAll.push(tip);
      if (
        tip.screenIds.includes(screenId) ||
        tip.screenIds.includes("*") ||
        tip.relatedScreens?.includes(screenId)
      ) {
        hiddenForScreen.push(tip);
      }
    }
  }

  return {
    activeSignals,
    forScreen,
    related,
    general,
    all: scored.map((e) => e.tip),
    hiddenForScreen,
    hiddenAll,
  };
}

/**
 * Local without-AI diacritic-insensitive search with PL/EN synonym & inflection
 * expansion across all catalog tips.
 */
export function searchCatalogTips(
  query: string,
  catalog: TresoHelpCatalog,
  dismissedTipIds: ReadonlySet<string>,
  options?: Pick<
    SelectTipsOptions,
    | "isTouchDevice"
    | "privacyMasked"
    | "country"
    | "workspaceKind"
    | "enabledModules"
    | "canWrite"
  > & { readonly screenId?: string | null },
): readonly TresoTip[] {
  return searchTipsAndGuides(
    query,
    catalog,
    null,
    dismissedTipIds,
    (tip) => isTipEnvironmentEligible(tip, options),
    options,
  ).tips;
}

/**
 * Unified local search across both catalog tips AND interactive step-by-step guides (`G01`–`G17`).
 */
export function searchCatalogTipsAndGuides(
  query: string,
  catalog: TresoHelpCatalog,
  guideCatalog: InteractiveGuideLocaleCatalog | LocalizedGuideIndexMap | null,
  dismissedTipIds: ReadonlySet<string>,
  options?: SelectTipsOptions & { readonly screenId?: string | null },
): UnifiedGuideSearchResult {
  return searchTipsAndGuides(
    query,
    catalog,
    guideCatalog,
    dismissedTipIds,
    (tip) => isTipEnvironmentEligible(tip, options),
    options,
  );
}
