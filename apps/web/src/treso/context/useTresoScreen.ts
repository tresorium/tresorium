import * as React from "react";
import {
  type TresoScreenRegistration,
  useTresoContextDispatch,
  useTresoContextState,
} from "./TresoContext.js";

/**
 * Registers the active screen's local contextual signals, sub-tab, and data state
 * into `TresoContextProvider` with zero extra network calls and identity-safe cleanup.
 *
 * Security & correctness guarantees:
 * - Only publishes when `registration.screenId` matches the active route.
 * - Cleans up only against the exact `TresoScopeIdentity` snapshot so an unmounting
 *   screen cannot clobber a newly mounted route's registration.
 * - Strictly accepts typed `TresoSignalId` tokens (never amounts, IDs, or PII).
 */
export function useTresoScreen(registration: TresoScreenRegistration): void {
  const { identity } = useTresoContextState();
  const { registerScreen, clearScreen } = useTresoContextDispatch();

  const signalsKey = (registration.realSignals ?? []).join("|");

  React.useEffect(() => {
    registerScreen(identity, registration);
  }, [
    identity,
    registerScreen,
    registration.screenId,
    registration.subTab,
    registration.periodPreset,
    registration.entityHint,
    registration.dataState,
    signalsKey,
  ]);

  React.useEffect(() => {
    const capturedIdentity = identity;
    const capturedScreenId = registration.screenId;
    return () => {
      clearScreen(capturedIdentity, capturedScreenId);
    };
  }, [identity, registration.screenId, clearScreen]);
}
