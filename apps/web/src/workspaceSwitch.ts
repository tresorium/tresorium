import type { WorkspaceKind } from "@tresorium/core";

export type LoadPreferencesOutcome =
  | {
      readonly ok: true;
      readonly workspaceId: string;
      readonly workspaceKind: WorkspaceKind;
      readonly generation: number;
      readonly fellBack: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "stale" | "error" | "logged_out";
      readonly generation: number;
    };

export interface WorkspaceSwitchNavigationGuardInput {
  readonly outcome: LoadPreferencesOutcome;
  readonly expectedWorkspaceId?: string;
  readonly expectedWorkspaceKind?: WorkspaceKind;
  readonly currentGeneration: number;
  readonly hasActiveSession: boolean;
}

/**
 * Pure guard deciding whether an async workspace-switch preference reload may
 * navigate to a workspace-specific route (e.g. `/business`).
 *
 * Returns `true` ONLY when:
 * - Preferences loaded cleanly (`outcome.ok === true`) without 403 fallback,
 * - The browser session is still signed in (`hasActiveSession === true`),
 * - No newer preference load or logout superseded this load
 *   (`outcome.generation === currentGeneration`),
 * - The loaded workspace ID matches `expectedWorkspaceId` (when specified), and
 * - The loaded workspace kind matches `expectedWorkspaceKind` (when specified).
 */
export function shouldNavigateAfterWorkspaceSwitch(
  input: WorkspaceSwitchNavigationGuardInput,
): boolean {
  const {
    outcome,
    expectedWorkspaceId,
    expectedWorkspaceKind,
    currentGeneration,
    hasActiveSession,
  } = input;

  if (!hasActiveSession) return false;
  if (!outcome.ok) return false;
  if (outcome.fellBack) return false;
  if (outcome.generation !== currentGeneration) return false;
  if (
    expectedWorkspaceId !== undefined &&
    outcome.workspaceId !== expectedWorkspaceId
  ) {
    return false;
  }
  if (
    expectedWorkspaceKind !== undefined &&
    outcome.workspaceKind !== expectedWorkspaceKind
  ) {
    return false;
  }
  return true;
}

/**
 * Coordinates a workspace switch reload + guarded navigation so delayed
 * responses, intervening logouts, failed loads, or 403 workspace fallbacks can
 * never trigger a stale route transition.
 */
export async function runGuardedWorkspaceSwitchNavigation(params: {
  readonly reloadPreferences: () => Promise<LoadPreferencesOutcome>;
  readonly getCurrentGeneration: () => number;
  readonly hasActiveSession: () => boolean;
  readonly expectedWorkspaceId?: string;
  readonly expectedWorkspaceKind?: WorkspaceKind;
  readonly onNavigate: () => void;
}): Promise<boolean> {
  const outcome = await params.reloadPreferences();
  const canNavigate = shouldNavigateAfterWorkspaceSwitch({
    outcome,
    currentGeneration: params.getCurrentGeneration(),
    hasActiveSession: params.hasActiveSession(),
    ...(params.expectedWorkspaceId !== undefined
      ? { expectedWorkspaceId: params.expectedWorkspaceId }
      : {}),
    ...(params.expectedWorkspaceKind !== undefined
      ? { expectedWorkspaceKind: params.expectedWorkspaceKind }
      : {}),
  });
  if (canNavigate) {
    params.onNavigate();
  }
  return canNavigate;
}
