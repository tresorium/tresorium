import {
  COLOR_MODES,
  type ColorMode,
  LAYOUT_VARIANTS,
  type LayoutVariant,
  LOCALE_IDS,
  type LocaleId,
  MOTION_MODES,
  type MotionMode,
  NAV_MODES,
  type NavMode,
  ONBOARDING_PRESETS,
  type OnboardingPreset,
  type PreferencesResponseDto,
  PreferencesResponseSchema,
  type PutPreferencesBodyDto,
  PutPreferencesBodySchema,
  type PutUserPreferencesBodyDto,
  PutUserPreferencesBodySchema,
  THEME_IDS,
  type ThemeId,
  type UserPreferencesResponseDto,
  UserPreferencesResponseSchema,
} from "@tresorium/contracts";
import {
  assertReleasedModules,
  enabled,
  ForbiddenError,
  isModuleKey,
  isWorkspaceKind,
  type ModuleKey,
  normalizeBlikPhone,
  NotFoundError,
  parseModuleKeys,
  resolveModuleSurface,
  validateModules,
  type WorkspaceKind,
} from "@tresorium/core";
import { getPack, hasPack } from "@tresorium/country-packs";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { syncInboxExpireSchedule } from "./jobs.js";
import { registerV1Route } from "./routes.js";

export interface StoredUiPreferences {
  readonly locale: LocaleId;
  readonly theme: ThemeId;
  readonly colorMode: ColorMode;
  readonly layout: LayoutVariant;
  readonly preset: OnboardingPreset | null;
  readonly onboardingCompleted: boolean;
}

export const DEFAULT_UI_PREFERENCES: StoredUiPreferences = Object.freeze({
  locale: "en",
  theme: "emerald",
  colorMode: "system",
  layout: "sidebar",
  preset: null,
  onboardingCompleted: false,
});

const SUPPORTED_COUNTRY_PACK_CODES: ReadonlySet<string> = new Set(["pl"]);

const STANDARD_PRESET_MODULES: readonly ModuleKey[] = Object.freeze([
  "budgets",
  "goals",
  "subscriptions_cards",
  "receipts_invoices",
  "country_packs",
]);

/**
 * Full preset activates all core financial modules while keeping `ai_assistant`
 * strictly opt-in unless explicitly selected in `custom` mode.
 */
const FULL_PRESET_MODULES: readonly ModuleKey[] = Object.freeze([
  "budgets",
  "goals",
  "subscriptions_cards",
  "receipts_invoices",
  "investments_net_worth",
  "household",
  "country_packs",
]);

export function resolveCountryPackCode(country: string): string | null {
  const lower = country.trim().toLowerCase();
  if (!/^[a-z]{2}$/.test(lower)) {
    return null;
  }
  if (hasPack(lower) || SUPPORTED_COUNTRY_PACK_CODES.has(lower)) {
    return lower;
  }
  return null;
}

export function resolvePresetModules(
  preset: Exclude<OnboardingPreset, "custom">,
  country: string,
  workspaceKind: WorkspaceKind = "personal",
): ModuleKey[] {
  if (workspaceKind === "business") {
    const base: ModuleKey[] =
      preset === "simple"
        ? resolveCountryPackCode(country) !== null
          ? ["business", "budgets", "country_packs"]
          : ["business", "budgets"]
        : preset === "standard"
          ? ["business", ...STANDARD_PRESET_MODULES]
          : [
              "business",
              ...FULL_PRESET_MODULES.filter((m) => m !== "household"),
            ];
    return [...new Set(base)];
  }
  switch (preset) {
    case "simple":
      return resolveCountryPackCode(country) !== null
        ? ["budgets", "country_packs"]
        : ["budgets"];
    case "standard":
      return [...STANDARD_PRESET_MODULES];
    case "full":
      return [...FULL_PRESET_MODULES];
  }
}

function isOneOf<T extends string>(
  list: readonly T[],
  value: unknown,
): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

function normalizeStoredUiPreferences(raw: unknown): StoredUiPreferences {
  const rec =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  return {
    locale: isOneOf(LOCALE_IDS, rec.locale)
      ? rec.locale
      : DEFAULT_UI_PREFERENCES.locale,
    theme: isOneOf(THEME_IDS, rec.theme)
      ? rec.theme
      : DEFAULT_UI_PREFERENCES.theme,
    colorMode: isOneOf(COLOR_MODES, rec.colorMode)
      ? rec.colorMode
      : DEFAULT_UI_PREFERENCES.colorMode,
    layout: isOneOf(LAYOUT_VARIANTS, rec.layout)
      ? rec.layout
      : DEFAULT_UI_PREFERENCES.layout,
    preset: isOneOf(ONBOARDING_PRESETS, rec.preset)
      ? rec.preset
      : DEFAULT_UI_PREFERENCES.preset,
    onboardingCompleted:
      typeof rec.onboardingCompleted === "boolean"
        ? rec.onboardingCompleted
        : DEFAULT_UI_PREFERENCES.onboardingCompleted,
  };
}

function normalizeStoredModules(raw: unknown): ModuleKey[] {
  if (!Array.isArray(raw)) return [];
  const unique: ModuleKey[] = [];
  const seen = new Set<ModuleKey>();
  for (const item of raw) {
    if (isModuleKey(item) && !seen.has(item)) {
      seen.add(item);
      unique.push(item);
    }
  }
  return unique;
}

interface WorkspacePreferenceRow {
  readonly id: string;
  readonly kind: string;
  readonly base_currency: string;
  readonly timezone: string;
  readonly country: string;
  readonly enabled_modules: unknown;
  readonly ui_preferences: unknown;
  readonly revision: string;
}

async function buildPreferencesResponse(
  tx: Tx,
  row: WorkspacePreferenceRow,
): Promise<PreferencesResponseDto> {
  const ui = normalizeStoredUiPreferences(row.ui_preferences);
  const enabledModules = normalizeStoredModules(row.enabled_modules);
  const workspaceKind: WorkspaceKind = isWorkspaceKind(row.kind)
    ? row.kind
    : "personal";
  const countryPacksEnabled = await enabled(tx, "country_packs");
  const countryPack = countryPacksEnabled
    ? resolveCountryPackCode(row.country)
    : null;
  const compiledCountryPack = countryPack ? getPack(countryPack) : undefined;
  const availableRulePacks = (compiledCountryPack?.rulePacks ?? []).map(
    (rp) => ({
      id: rp.id,
      version: rp.version,
    }),
  );

  return {
    workspaceId: row.id,
    workspaceKind,
    revision: String(row.revision ?? "1"),
    locale: ui.locale,
    country: row.country.toUpperCase(),
    countryPack,
    availableRulePacks,
    timezone: row.timezone,
    baseCurrency: row.base_currency.toUpperCase(),
    preset: ui.preset,
    enabledModules,
    surface: resolveModuleSurface(enabledModules),
    theme: ui.theme,
    colorMode: ui.colorMode,
    layout: ui.layout,
    onboardingCompleted: ui.onboardingCompleted,
  };
}

export async function getWorkspacePreferences(
  tx: Tx,
): Promise<PreferencesResponseDto> {
  const res = await tx.client.query<WorkspacePreferenceRow>(
    `SELECT
       id,
       kind,
       base_currency,
       timezone,
       country,
       enabled_modules,
       ui_preferences,
       revision::text AS revision
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Workspace not found in active scope");
  }
  return buildPreferencesResponse(tx, row);
}

export async function updateWorkspacePreferences(
  tx: Tx,
  input: PutPreferencesBodyDto,
): Promise<PreferencesResponseDto> {
  const currentRes = await tx.client.query<WorkspacePreferenceRow>(
    `SELECT
       id,
       kind,
       base_currency,
       timezone,
       country,
       enabled_modules,
       ui_preferences,
       revision::text AS revision
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     FOR UPDATE`,
  );
  const current = currentRes.rows[0];
  if (!current) {
    throw new NotFoundError("Workspace not found in active scope");
  }

  const workspaceKind: WorkspaceKind = isWorkspaceKind(current.kind)
    ? current.kind
    : "personal";
  const currentUi = normalizeStoredUiPreferences(current.ui_preferences);
  const currentModules = normalizeStoredModules(current.enabled_modules);

  const nextCountry = (input.country ?? current.country).toUpperCase();
  const nextTimezone = input.timezone ?? current.timezone;
  const nextCurrency = (input.baseCurrency ?? current.base_currency).toUpperCase();

  let nextPreset: OnboardingPreset | null = currentUi.preset;
  let nextModules: ModuleKey[] = currentModules;
  let modulesChanged = false;

  if (input.preset !== undefined) {
    nextPreset = input.preset;
    modulesChanged = true;
    if (input.preset === "custom") {
      nextModules = parseModuleKeys(input.enabledModules ?? []);
    } else {
      nextModules = resolvePresetModules(
        input.preset,
        nextCountry,
        workspaceKind,
      );
    }
  } else if (input.enabledModules !== undefined) {
    nextPreset = "custom";
    modulesChanged = true;
    nextModules = parseModuleKeys(input.enabledModules);
  }

  if (modulesChanged) {
    nextModules = validateModules(nextModules, workspaceKind);
    assertReleasedModules(nextModules);
  }

  const nextUi: StoredUiPreferences = {
    locale: input.locale ?? currentUi.locale,
    theme: input.theme ?? currentUi.theme,
    colorMode: input.colorMode ?? currentUi.colorMode,
    layout: input.layout ?? currentUi.layout,
    preset: nextPreset,
    onboardingCompleted:
      input.onboardingCompleted ?? currentUi.onboardingCompleted,
  };

  const updatedRes = await tx.client.query<WorkspacePreferenceRow>(
    `UPDATE public.workspaces
     SET base_currency = $1::text,
         timezone = $2::text,
         country = $3::text,
         enabled_modules = $4::jsonb,
         ui_preferences = $5::jsonb,
         revision = revision + 1
     WHERE id = app_rls.ctx_workspace_id()
     RETURNING
       id,
       kind,
       base_currency,
       timezone,
       country,
       enabled_modules,
       ui_preferences,
       revision::text AS revision`,
    [
      nextCurrency,
      nextTimezone,
      nextCountry,
      JSON.stringify(nextModules),
      JSON.stringify(nextUi),
    ],
  );

  const updated = updatedRes.rows[0];
  if (!updated) {
    throw new ForbiddenError(
      "Unable to update workspace preferences in current scope",
      { code: "FORBIDDEN" },
    );
  }

  if (modulesChanged) {
    await syncInboxExpireSchedule(tx, {
      enabled: nextModules.includes("inbox"),
      timezone: nextTimezone,
    });
  }

  return buildPreferencesResponse(tx, updated);
}

interface UserUiPreferencesRow {
  readonly workspace_id: string;
  readonly user_id: string;
  readonly nav_mode: string | null;
  readonly motion_mode: string;
  readonly treso_muted: boolean;
  readonly collapsed_nav_groups: unknown;
  readonly dismissed_treso_tips: unknown;
  readonly hidden_retirement_wrappers: unknown;
  readonly locale_override: string | null;
  readonly theme_override: string | null;
  readonly color_mode_override: string | null;
  readonly layout_override: string | null;
  readonly blik_phone: string | null;
  readonly revision: string;
}

export function deriveDefaultNavMode(preset: OnboardingPreset | null): NavMode {
  return preset === "full" || preset === "custom" ? "full" : "simple";
}

function normalizeStringArray(raw: unknown, maxLen: number, maxItemLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxItemLen || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxLen) break;
  }
  return out;
}

function buildUserPreferencesResponse(
  workspaceRow: WorkspacePreferenceRow,
  userId: string,
  row: UserUiPreferencesRow | undefined,
): UserPreferencesResponseDto {
  const wsUi = normalizeStoredUiPreferences(workspaceRow.ui_preferences);
  const derivedNavMode = deriveDefaultNavMode(wsUi.preset);
  const storedNavMode =
    row && isOneOf(NAV_MODES, row.nav_mode) ? row.nav_mode : null;
  const motionMode: MotionMode =
    row && isOneOf(MOTION_MODES, row.motion_mode) ? row.motion_mode : "full";
  const localeOverride: LocaleId | null =
    row && isOneOf(LOCALE_IDS, row.locale_override) ? row.locale_override : null;
  const themeOverride: ThemeId | null =
    row && isOneOf(THEME_IDS, row.theme_override) ? row.theme_override : null;
  const colorModeOverride: ColorMode | null =
    row && isOneOf(COLOR_MODES, row.color_mode_override)
      ? row.color_mode_override
      : null;
  const layoutOverride: LayoutVariant | null =
    row && isOneOf(LAYOUT_VARIANTS, row.layout_override)
      ? row.layout_override
      : null;

  return {
    workspaceId: workspaceRow.id,
    userId,
    revision: String(row?.revision ?? "0"),
    navMode: storedNavMode ?? derivedNavMode,
    motionMode,
    tresoMuted: Boolean(row?.treso_muted ?? false),
    collapsedNavGroups: normalizeStringArray(row?.collapsed_nav_groups, 64, 64),
    dismissedTresoTips: normalizeStringArray(row?.dismissed_treso_tips, 256, 128),
    hiddenRetirementWrappers: normalizeStringArray(
      row?.hidden_retirement_wrappers,
      16,
      32,
    ),
    localeOverride,
    themeOverride,
    colorModeOverride,
    layoutOverride,
    locale: localeOverride ?? wsUi.locale,
    theme: themeOverride ?? wsUi.theme,
    colorMode: colorModeOverride ?? wsUi.colorMode,
    layout: layoutOverride ?? wsUi.layout,
    blikPhone: row?.blik_phone ?? null,
  };
}

async function selectCurrentWorkspacePreferenceRow(
  tx: Tx,
): Promise<WorkspacePreferenceRow> {
  const res = await tx.client.query<WorkspacePreferenceRow>(
    `SELECT
       id,
       kind,
       base_currency,
       timezone,
       country,
       enabled_modules,
       ui_preferences,
       revision::text AS revision
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Workspace not found in active scope");
  }
  return row;
}

export async function getUserPreferences(
  tx: Tx,
  userId: string,
): Promise<UserPreferencesResponseDto> {
  const workspaceRow = await selectCurrentWorkspacePreferenceRow(tx);
  const userRes = await tx.client.query<UserUiPreferencesRow>(
    `SELECT
       workspace_id,
       user_id,
       nav_mode,
       motion_mode,
       treso_muted,
       collapsed_nav_groups,
       dismissed_treso_tips,
       hidden_retirement_wrappers,
       locale_override,
       theme_override,
       color_mode_override,
       layout_override,
       blik_phone,
       revision::text AS revision
     FROM public.user_ui_preferences
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND user_id = app_rls.ctx_user_id()
     LIMIT 1`,
  );
  return buildUserPreferencesResponse(
    workspaceRow,
    userId,
    userRes.rows[0],
  );
}

export async function updateUserPreferences(
  tx: Tx,
  userId: string,
  input: PutUserPreferencesBodyDto,
): Promise<UserPreferencesResponseDto> {
  const workspaceRow = await selectCurrentWorkspacePreferenceRow(tx);
  const currentRes = await tx.client.query<UserUiPreferencesRow>(
    `SELECT
       workspace_id,
       user_id,
       nav_mode,
       motion_mode,
       treso_muted,
       collapsed_nav_groups,
       dismissed_treso_tips,
       hidden_retirement_wrappers,
       locale_override,
       theme_override,
       color_mode_override,
       layout_override,
       blik_phone,
       revision::text AS revision
     FROM public.user_ui_preferences
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND user_id = app_rls.ctx_user_id()
     FOR UPDATE`,
  );
  const existing = currentRes.rows[0];

  const nextNavMode: NavMode | null =
    input.navMode !== undefined
      ? input.navMode
      : existing && isOneOf(NAV_MODES, existing.nav_mode)
        ? existing.nav_mode
        : null;
  const nextMotionMode: MotionMode =
    input.motionMode !== undefined
      ? input.motionMode
      : existing && isOneOf(MOTION_MODES, existing.motion_mode)
        ? existing.motion_mode
        : "full";
  const nextTresoMuted: boolean =
    input.tresoMuted !== undefined
      ? input.tresoMuted
      : Boolean(existing?.treso_muted ?? false);
  const nextCollapsedNavGroups =
    input.collapsedNavGroups !== undefined
      ? normalizeStringArray(input.collapsedNavGroups, 64, 64)
      : normalizeStringArray(existing?.collapsed_nav_groups, 64, 64);
  const nextDismissedTresoTips =
    input.dismissedTresoTips !== undefined
      ? normalizeStringArray(input.dismissedTresoTips, 256, 128)
      : normalizeStringArray(existing?.dismissed_treso_tips, 256, 128);
  const nextHiddenRetirementWrappers =
    input.hiddenRetirementWrappers !== undefined
      ? normalizeStringArray(input.hiddenRetirementWrappers, 16, 32)
      : normalizeStringArray(existing?.hidden_retirement_wrappers, 16, 32);
  const nextLocaleOverride: LocaleId | null =
    input.localeOverride !== undefined
      ? input.localeOverride
      : existing && isOneOf(LOCALE_IDS, existing.locale_override)
        ? existing.locale_override
        : null;
  const nextThemeOverride: ThemeId | null =
    input.themeOverride !== undefined
      ? input.themeOverride
      : existing && isOneOf(THEME_IDS, existing.theme_override)
        ? existing.theme_override
        : null;
  const nextColorModeOverride: ColorMode | null =
    input.colorModeOverride !== undefined
      ? input.colorModeOverride
      : existing && isOneOf(COLOR_MODES, existing.color_mode_override)
        ? existing.color_mode_override
        : null;
  const nextLayoutOverride: LayoutVariant | null =
    input.layoutOverride !== undefined
      ? input.layoutOverride
      : existing && isOneOf(LAYOUT_VARIANTS, existing.layout_override)
        ? existing.layout_override
        : null;
  const nextBlikPhone: string | null =
    input.blikPhone !== undefined
      ? normalizeBlikPhone(input.blikPhone)
      : (existing?.blik_phone ?? null);

  const upsertedRes = await tx.client.query<UserUiPreferencesRow>(
    `INSERT INTO public.user_ui_preferences (
       workspace_id,
       user_id,
       nav_mode,
       motion_mode,
       treso_muted,
       collapsed_nav_groups,
       dismissed_treso_tips,
       hidden_retirement_wrappers,
       locale_override,
       theme_override,
       color_mode_override,
       layout_override,
       blik_phone,
       updated_at,
       revision
     )
     VALUES (
       app_rls.ctx_workspace_id(),
       app_rls.ctx_user_id(),
       $1::text,
       $2::text,
       $3::boolean,
       $4::jsonb,
       $5::jsonb,
       $6::jsonb,
       $7::text,
       $8::text,
       $9::text,
       $10::text,
       $11::text,
       now(),
       1
     )
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET
       nav_mode = EXCLUDED.nav_mode,
       motion_mode = EXCLUDED.motion_mode,
       treso_muted = EXCLUDED.treso_muted,
       collapsed_nav_groups = EXCLUDED.collapsed_nav_groups,
       dismissed_treso_tips = EXCLUDED.dismissed_treso_tips,
       hidden_retirement_wrappers = EXCLUDED.hidden_retirement_wrappers,
       locale_override = EXCLUDED.locale_override,
       theme_override = EXCLUDED.theme_override,
       color_mode_override = EXCLUDED.color_mode_override,
       layout_override = EXCLUDED.layout_override,
       blik_phone = EXCLUDED.blik_phone,
       updated_at = now(),
       revision = public.user_ui_preferences.revision + 1
     RETURNING
       workspace_id,
       user_id,
       nav_mode,
       motion_mode,
       treso_muted,
       collapsed_nav_groups,
       dismissed_treso_tips,
       hidden_retirement_wrappers,
       locale_override,
       theme_override,
       color_mode_override,
       layout_override,
       blik_phone,
       revision::text AS revision`,
    [
      nextNavMode,
      nextMotionMode,
      nextTresoMuted,
      JSON.stringify(nextCollapsedNavGroups),
      JSON.stringify(nextDismissedTresoTips),
      JSON.stringify(nextHiddenRetirementWrappers),
      nextLocaleOverride,
      nextThemeOverride,
      nextColorModeOverride,
      nextLayoutOverride,
      nextBlikPhone,
    ],
  );

  const upserted = upsertedRes.rows[0];
  if (!upserted) {
    throw new ForbiddenError(
      "Unable to update user preferences in current scope",
      { code: "FORBIDDEN" },
    );
  }
  return buildUserPreferencesResponse(workspaceRow, userId, upserted);
}

export function registerPreferencesRoutes(app: FastifyInstance): void {
  registerV1Route(app, {
    method: "GET",
    path: "/preferences",
    scope: "read:workspace",
    summary: "Read workspace locale, country, theme, layout, and module preferences",
    tags: ["workspace", "preferences"],
    responseSchema: PreferencesResponseSchema,
    handler: async ({ withScope: runScoped }) => {
      const prefs = await runScoped((tx) => getWorkspacePreferences(tx));
      return {
        statusCode: 200,
        body: prefs,
      };
    },
  });

  registerV1Route(app, {
    method: "PUT",
    path: "/preferences",
    scope: "admin:workspace",
    summary:
      "Update workspace onboarding, locale, currency, timezone, module preset, and appearance preferences",
    tags: ["workspace", "preferences"],
    bodySchema: PutPreferencesBodySchema,
    responseSchema: PreferencesResponseSchema,
    handler: async ({ body, tx }) => {
      const prefs = await updateWorkspacePreferences(tx!, body);
      return {
        statusCode: 200,
        body: prefs,
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/user/preferences",
    scope: "read:workspace",
    summary:
      "Read caller's per-user UI preferences merged over workspace defaults",
    tags: ["workspace", "preferences"],
    responseSchema: UserPreferencesResponseSchema,
    handler: async ({ ctx, withScope: runScoped }) => {
      const prefs = await runScoped((tx) =>
        getUserPreferences(tx, ctx.user_id),
      );
      return {
        statusCode: 200,
        body: prefs,
      };
    },
  });

  registerV1Route(app, {
    method: "PUT",
    path: "/user/preferences",
    scope: "read:workspace",
    requireSessionOnly: true,
    idempotent: false,
    summary:
      "Update caller's per-user UI preferences (navigation mode, motion, Treso, personal appearance overrides)",
    tags: ["workspace", "preferences"],
    bodySchema: PutUserPreferencesBodySchema,
    responseSchema: UserPreferencesResponseSchema,
    handler: async ({ ctx, body, withScope: runScoped }) => {
      const prefs = await runScoped((tx) =>
        updateUserPreferences(tx, ctx.user_id, body),
      );
      return {
        statusCode: 200,
        body: prefs,
      };
    },
  });
}
