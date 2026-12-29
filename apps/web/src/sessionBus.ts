export type SessionClearReason =
  | "logout"
  | "account-switch"
  | "workspace-switch"
  | "pagehide"
  | "bfcache"
  | "offline"
  | "remote-tab"
  | "manual";

export type SessionClearListener = (reason: SessionClearReason) => void;
export type SessionUserChangeListener = (nextUserId: string) => void;

const clearListeners = new Set<SessionClearListener>();
const userChangeListeners = new Set<SessionUserChangeListener>();

export function emitSessionClear(reason: SessionClearReason = "manual"): void {
  for (const listener of clearListeners) {
    try {
      listener(reason);
    } catch {
      // Never allow one listener failure to stop wiping remaining session state
    }
  }
}

export function emitSessionUserChange(nextUserId: string): void {
  for (const listener of userChangeListeners) {
    try {
      listener(nextUserId);
    } catch {
      // Keep notifying remaining listeners
    }
  }
}

export function registerSessionClearListener(
  listener: SessionClearListener,
): () => void {
  clearListeners.add(listener);
  return () => {
    clearListeners.delete(listener);
  };
}

export function registerSessionUserChangeListener(
  listener: SessionUserChangeListener,
): () => void {
  userChangeListeners.add(listener);
  return () => {
    userChangeListeners.delete(listener);
  };
}
