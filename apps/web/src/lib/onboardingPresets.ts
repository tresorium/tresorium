import type { ModuleKey, WorkspaceKind } from "@tresorium/core";

export type FrontendOnboardingPresetId =
  | "simple"
  | "standard"
  | "full"
  | "custom";

const SUPPORTED_COUNTRY_PACK_CODES: ReadonlySet<string> = new Set(["pl"]);

const STANDARD_PRESET_MODULES: readonly ModuleKey[] = [
  "budgets",
  "goals",
  "subscriptions_cards",
  "receipts_invoices",
  "country_packs",
];

const FULL_PRESET_MODULES: readonly ModuleKey[] = [
  "budgets",
  "goals",
  "subscriptions_cards",
  "receipts_invoices",
  "investments_net_worth",
  "household",
  "country_packs",
];

export function hasCountryPackForCode(country: string): boolean {
  return SUPPORTED_COUNTRY_PACK_CODES.has(country.trim().toLowerCase());
}

/**
 * Mirrors backend `resolvePresetModules` in `apps/api/src/preferences.ts` so
 * Onboarding Step 3 preset cards and life-goal cards share one source of truth.
 */
export function resolveFrontendPresetModules(
  preset: Exclude<FrontendOnboardingPresetId, "custom">,
  country: string,
  workspaceKind: WorkspaceKind,
  releasedModules: ReadonlySet<ModuleKey>,
): ModuleKey[] {
  const hasPack = hasCountryPackForCode(country);
  let raw: ModuleKey[];

  if (workspaceKind === "business") {
    if (preset === "simple") {
      raw = hasPack
        ? ["business", "budgets", "country_packs"]
        : ["business", "budgets"];
    } else if (preset === "standard") {
      raw = ["business", ...STANDARD_PRESET_MODULES];
    } else {
      raw = [
        "business",
        ...FULL_PRESET_MODULES.filter((m) => m !== "household"),
      ];
    }
  } else if (preset === "simple") {
    raw = hasPack ? ["budgets", "country_packs"] : ["budgets"];
  } else if (preset === "standard") {
    raw = [...STANDARD_PRESET_MODULES];
  } else {
    raw = [...FULL_PRESET_MODULES];
  }

  return [...new Set(raw)].filter((key) => releasedModules.has(key));
}

function sameModuleSet(
  a: readonly ModuleKey[],
  b: readonly ModuleKey[],
): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

/**
 * Resolves the effective preset to display in Onboarding so revisit mode never
 * shows a preset (like "simple") that contradicts the workspace's actual
 * `enabledModules` and would silently disable active modules on save.
 */
export function resolveEffectiveOnboardingPreset(params: {
  readonly savedPreset: FrontendOnboardingPresetId | null | undefined;
  readonly enabledModules: readonly ModuleKey[];
  readonly country: string;
  readonly workspaceKind: WorkspaceKind;
  readonly releasedModules: ReadonlySet<ModuleKey>;
}): FrontendOnboardingPresetId {
  const { savedPreset, enabledModules, country, workspaceKind, releasedModules } =
    params;
  const filteredEnabled = enabledModules.filter((k) => releasedModules.has(k));

  if (filteredEnabled.length === 0) {
    return savedPreset ?? "simple";
  }

  if (savedPreset === "custom") {
    return "custom";
  }

  if (savedPreset === "simple" || savedPreset === "standard" || savedPreset === "full") {
    const presetModules = resolveFrontendPresetModules(
      savedPreset,
      country,
      workspaceKind,
      releasedModules,
    );
    if (sameModuleSet(filteredEnabled, presetModules)) {
      return savedPreset;
    }
    return "custom";
  }

  // savedPreset is null/undefined: match named preset only if identical, else custom
  for (const candidate of ["simple", "standard", "full"] as const) {
    const presetModules = resolveFrontendPresetModules(
      candidate,
      country,
      workspaceKind,
      releasedModules,
    );
    if (sameModuleSet(filteredEnabled, presetModules)) {
      return candidate;
    }
  }
  return "custom";
}

/**
 * Produces a safe `{ preset, enabledModules? }` pair for `PUT /api/v1/preferences`.
 * Guarantees that submitting a non-custom preset can NEVER silently disable modules
 * that are currently enabled in `enabledModules` unless their sets actually match.
 */
export function resolveSafeOnboardingSubmit(params: {
  readonly preset: FrontendOnboardingPresetId;
  readonly enabledModules: readonly ModuleKey[];
  readonly country: string;
  readonly workspaceKind: WorkspaceKind;
  readonly releasedModules: ReadonlySet<ModuleKey>;
}): {
  readonly preset: FrontendOnboardingPresetId;
  readonly enabledModules?: ModuleKey[];
} {
  const { preset, enabledModules, country, workspaceKind, releasedModules } =
    params;
  const filtered = [...new Set(enabledModules)].filter((k) =>
    releasedModules.has(k),
  );
  if (preset === "custom") {
    return { preset: "custom", enabledModules: filtered };
  }
  const presetModules = resolveFrontendPresetModules(
    preset,
    country,
    workspaceKind,
    releasedModules,
  );
  if (sameModuleSet(filtered, presetModules)) {
    return { preset };
  }
  return { preset: "custom", enabledModules: filtered };
}
