import { describe, expect, it, vi } from "vitest";
import {
  type LoadPreferencesOutcome,
  runGuardedWorkspaceSwitchNavigation,
  shouldNavigateAfterWorkspaceSwitch,
} from "../../apps/web/src/workspaceSwitch.js";

describe("Business workspace switch navigation guard (I8)", () => {
  it("navigates ONLY when preferences loaded cleanly for the exact expected business workspace in the current generation while signed in", () => {
    const okOutcome: LoadPreferencesOutcome = {
      ok: true,
      workspaceId: "ws-biz-1",
      workspaceKind: "business",
      generation: 4,
      fellBack: false,
    };

    expect(
      shouldNavigateAfterWorkspaceSwitch({
        outcome: okOutcome,
        expectedWorkspaceId: "ws-biz-1",
        expectedWorkspaceKind: "business",
        currentGeneration: 4,
        hasActiveSession: true,
      }),
    ).toBe(true);
  });

  it("blocks navigation when a delayed preference response resolves after a newer generation started (stale switch)", async () => {
    let generation = 1;
    let resolveDelayed!: (value: LoadPreferencesOutcome) => void;
    const delayedPromise = new Promise<LoadPreferencesOutcome>((resolve) => {
      resolveDelayed = resolve;
    });
    const navigate = vi.fn();

    const switchPromise = runGuardedWorkspaceSwitchNavigation({
      reloadPreferences: () => delayedPromise,
      getCurrentGeneration: () => generation,
      hasActiveSession: () => true,
      expectedWorkspaceId: "ws-biz-1",
      expectedWorkspaceKind: "business",
      onNavigate: navigate,
    });

    // A newer workspace switch or preference reload bumps generation before the old load resolves
    generation = 2;
    resolveDelayed({
      ok: true,
      workspaceId: "ws-biz-1",
      workspaceKind: "business",
      generation: 1,
      fellBack: false,
    });

    expect(await switchPromise).toBe(false);
    expect(navigate).not.toHaveBeenCalled();

    // Also blocks when loadPreferences itself detected staleness and returned { ok: false, reason: "stale" }
    const stalePromise = runGuardedWorkspaceSwitchNavigation({
      reloadPreferences: async () => ({
        ok: false,
        reason: "stale",
        generation: 2,
      }),
      getCurrentGeneration: () => 2,
      hasActiveSession: () => true,
      expectedWorkspaceId: "ws-biz-1",
      expectedWorkspaceKind: "business",
      onNavigate: navigate,
    });
    expect(await stalePromise).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("blocks navigation when the user logs out while preference reload is in flight", async () => {
    let signedIn = true;
    let resolveLoad!: (value: LoadPreferencesOutcome) => void;
    const loadPromise = new Promise<LoadPreferencesOutcome>((resolve) => {
      resolveLoad = resolve;
    });
    const navigate = vi.fn();

    const switchPromise = runGuardedWorkspaceSwitchNavigation({
      reloadPreferences: () => loadPromise,
      getCurrentGeneration: () => 5,
      hasActiveSession: () => signedIn,
      expectedWorkspaceId: "ws-biz-1",
      expectedWorkspaceKind: "business",
      onNavigate: navigate,
    });

    // Intervening logout occurs before reload completes
    signedIn = false;
    resolveLoad({
      ok: true,
      workspaceId: "ws-biz-1",
      workspaceKind: "business",
      generation: 5,
      fellBack: false,
    });

    expect(await switchPromise).toBe(false);
    expect(navigate).not.toHaveBeenCalled();

    // Also blocks explicit logged_out outcome
    expect(
      await runGuardedWorkspaceSwitchNavigation({
        reloadPreferences: async () => ({
          ok: false,
          reason: "logged_out",
          generation: 6,
        }),
        getCurrentGeneration: () => 6,
        hasActiveSession: () => false,
        expectedWorkspaceId: "ws-biz-1",
        expectedWorkspaceKind: "business",
        onNavigate: navigate,
      }),
    ).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("blocks navigation when loadPreferences falls back to another workspace after 403 or encounters an error", async () => {
    const navigate = vi.fn();

    // 403 revoked workspace fell back to personal workspace
    expect(
      await runGuardedWorkspaceSwitchNavigation({
        reloadPreferences: async () => ({
          ok: true,
          workspaceId: "ws-personal-fallback",
          workspaceKind: "personal",
          generation: 7,
          fellBack: true,
        }),
        getCurrentGeneration: () => 7,
        hasActiveSession: () => true,
        expectedWorkspaceId: "ws-biz-1",
        expectedWorkspaceKind: "business",
        onNavigate: navigate,
      }),
    ).toBe(false);

    // Non-fallback response for a different business workspace ID
    expect(
      await runGuardedWorkspaceSwitchNavigation({
        reloadPreferences: async () => ({
          ok: true,
          workspaceId: "ws-biz-other",
          workspaceKind: "business",
          generation: 8,
          fellBack: false,
        }),
        getCurrentGeneration: () => 8,
        hasActiveSession: () => true,
        expectedWorkspaceId: "ws-biz-1",
        expectedWorkspaceKind: "business",
        onNavigate: navigate,
      }),
    ).toBe(false);

    // Network/HTTP error during preference load
    expect(
      await runGuardedWorkspaceSwitchNavigation({
        reloadPreferences: async () => ({
          ok: false,
          reason: "error",
          generation: 9,
        }),
        getCurrentGeneration: () => 9,
        hasActiveSession: () => true,
        expectedWorkspaceId: "ws-biz-1",
        expectedWorkspaceKind: "business",
        onNavigate: navigate,
      }),
    ).toBe(false);

    expect(navigate).not.toHaveBeenCalled();
  });
});
