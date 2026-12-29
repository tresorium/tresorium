import * as React from "react";
import type { TresoFocusId } from "./focusRegistry.js";
import { useTresoContextDispatch, useTresoContextState } from "./TresoContext.js";

/**
 * Registers a safe, read-only focus/scroll handler for the current screen inside
 * `TresoContextProvider`. Scoped strictly to the active `(sessionEpoch, userId,
 * workspaceId, view, screenId)` identity and automatically cleaned up on unmount.
 */
export function useTresoFocusTarget(
  targetId: TresoFocusId,
  handler: () => void,
  enabled = true,
): void {
  const { identity } = useTresoContextState();
  const { registerFocusTarget } = useTresoContextDispatch();
  const handlerRef = React.useRef(handler);
  handlerRef.current = handler;

  React.useEffect(() => {
    if (!enabled) return;
    return registerFocusTarget(identity, targetId, () => {
      handlerRef.current();
    });
  }, [identity, targetId, enabled, registerFocusTarget]);
}
