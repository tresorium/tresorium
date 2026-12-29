import type { ModuleKey, WorkspaceKind } from "@tresorium/core";
import type {
  UiColorMode,
  UiLayoutVariant,
  UiLocaleId,
  UiThemeId,
} from "@tresorium/ui";

export type OnboardingPresetId = "simple" | "standard" | "full" | "custom";
export type UiNavMode = "simple" | "full";
export type UiMotionMode = "full" | "reduced" | "off";

export interface UserUiPreferencesDto {
  readonly workspaceId: string;
  readonly userId: string;
  readonly revision: string;
  readonly navMode: UiNavMode;
  readonly motionMode: UiMotionMode;
  readonly tresoMuted: boolean;
  readonly collapsedNavGroups: readonly string[];
  readonly dismissedTresoTips: readonly string[];
  readonly hiddenRetirementWrappers: readonly string[];
  readonly localeOverride: UiLocaleId | null;
  readonly themeOverride: UiThemeId | null;
  readonly colorModeOverride: UiColorMode | null;
  readonly layoutOverride: UiLayoutVariant | null;
  readonly blikPhone?: string | null;
  readonly locale: UiLocaleId;
  readonly theme: UiThemeId;
  readonly colorMode: UiColorMode;
  readonly layout: UiLayoutVariant;
}

export interface PutUserUiPreferencesInput {
  readonly navMode?: UiNavMode;
  readonly motionMode?: UiMotionMode;
  readonly tresoMuted?: boolean;
  readonly collapsedNavGroups?: readonly string[];
  readonly dismissedTresoTips?: readonly string[];
  readonly hiddenRetirementWrappers?: readonly string[];
  readonly localeOverride?: UiLocaleId | null;
  readonly themeOverride?: UiThemeId | null;
  readonly colorModeOverride?: UiColorMode | null;
  readonly layoutOverride?: UiLayoutVariant | null;
  readonly blikPhone?: string | null;
}

export interface WorkspacePreferencesDto {
  readonly workspaceId: string;
  readonly workspaceKind?: WorkspaceKind;
  readonly revision: string;
  readonly locale: UiLocaleId;
  readonly country: string;
  readonly countryPack: string | null;
  readonly availableRulePacks?: readonly {
    readonly id: string;
    readonly version: string;
  }[];
  readonly timezone: string;
  readonly baseCurrency: string;
  readonly preset: OnboardingPresetId | null;
  readonly enabledModules: ModuleKey[];
  readonly surface: {
    readonly nav: string[];
    readonly widgets: string[];
    readonly formFields: string[];
    readonly activeWorkers: string[];
    readonly alwaysAvailable: string[];
  };
  readonly theme: UiThemeId;
  readonly colorMode: UiColorMode;
  readonly layout: UiLayoutVariant;
  readonly onboardingCompleted: boolean;
}

export class PreferencesApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "PreferencesApiError";
    this.status = status;
    this.code = code;
  }
}

function createIdempotencyKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `pref-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", { credentials: "include" });
  if (!res.ok) {
    throw new Error("Could not fetch CSRF token");
  }
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) {
    throw new Error("Missing CSRF token");
  }
  return data.csrfToken;
}

export async function saveWorkspacePreferences(
  payload: Record<string, unknown>,
): Promise<WorkspacePreferencesDto> {
  const csrfToken = await fetchCsrfToken();
  const res = await fetch("/api/v1/preferences", {
    method: "PUT",
    credentials: "include",
    headers: {
      "content-type": "application/json",
      "x-csrf-token": csrfToken,
      "idempotency-key": createIdempotencyKey(),
    },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof data.code === "string" ? data.code : `HTTP_${res.status}`;
    const msg =
      typeof data.message === "string"
        ? data.message
        : `Request failed (${code})`;
    throw new PreferencesApiError(res.status, code, msg);
  }
  return data as unknown as WorkspacePreferencesDto;
}

export async function fetchUserPreferences(): Promise<UserUiPreferencesDto | null> {
  const res = await fetch("/api/v1/user/preferences", {
    credentials: "include",
  });
  if (!res.ok) return null;
  return (await res.json()) as UserUiPreferencesDto;
}

export async function saveUserPreferences(
  payload: PutUserUiPreferencesInput,
): Promise<UserUiPreferencesDto> {
  const csrfToken = await fetchCsrfToken();
  const res = await fetch("/api/v1/user/preferences", {
    method: "PUT",
    credentials: "include",
    headers: {
      "content-type": "application/json",
      "x-csrf-token": csrfToken,
    },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof data.code === "string" ? data.code : `HTTP_${res.status}`;
    const msg =
      typeof data.message === "string"
        ? data.message
        : `Request failed (${code})`;
    throw new PreferencesApiError(res.status, code, msg);
  }
  return data as unknown as UserUiPreferencesDto;
}
