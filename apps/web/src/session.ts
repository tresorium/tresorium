import {
  emitSessionClear,
  emitSessionUserChange,
  registerSessionClearListener,
  registerSessionUserChangeListener,
  type SessionClearListener,
  type SessionClearReason,
  type SessionUserChangeListener,
} from "./sessionBus.js";

export type {
  SessionClearListener,
  SessionClearReason,
  SessionUserChangeListener,
};

const SESSION_CHANNEL_NAME = "tresorium-session";
const SHELL_CACHE_PREFIX = "tresorium-shell-";

const ALLOWED_STATIC_PATHS = new Set([
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
]);

const ALLOWED_ASSET_RE =
  /^(?:\/assets\/[a-zA-Z0-9._-]+\.(?:js|css|woff2|webp|png)|\/brand\/treso\/[a-z0-9-]+\.(?:webp|png))$/;

interface ClearSessionOptions {
  readonly broadcast?: boolean;
  readonly reason?: SessionClearReason;
}

type SessionBroadcastMessage =
  | {
      readonly type: "SESSION_CLEARED";
      readonly sourceId: string;
      readonly reason?: SessionClearReason;
    }
  | {
      readonly type: "SESSION_USER_CHANGED";
      readonly sourceId: string;
      readonly userId: string;
    };

const TAB_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2)}`;

let sessionChannel: BroadcastChannel | null = null;

function ensureBroadcastChannel(): BroadcastChannel | null {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") {
    return null;
  }
  if (!sessionChannel) {
    try {
      sessionChannel = new BroadcastChannel(SESSION_CHANNEL_NAME);
      sessionChannel.addEventListener("message", (event: MessageEvent) => {
        const payload = event.data as Partial<SessionBroadcastMessage> | null;
        if (!payload || payload.sourceId === TAB_ID) {
          return;
        }
        if (payload.type === "SESSION_CLEARED") {
          clearSessionInternal({
            broadcast: false,
            reason: "remote-tab",
          });
        } else if (
          payload.type === "SESSION_USER_CHANGED" &&
          typeof payload.userId === "string" &&
          payload.userId.length > 0
        ) {
          emitSessionUserChange(payload.userId);
        }
      });
    } catch {
      sessionChannel = null;
    }
  }
  return sessionChannel;
}

function purgeNonAllowlistedBrowserCaches(): void {
  if (typeof window === "undefined") {
    return;
  }

  // Ask active Service Worker to audit/prune Cache Storage (including old shell versions)
  if ("serviceWorker" in navigator) {
    const message = { type: "TRESORIUM_CLEAR_SESSION" };
    try {
      if (navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage(message);
      } else {
        void navigator.serviceWorker
          .getRegistration()
          .then((reg) => {
            reg?.active?.postMessage(message);
          })
          .catch(() => undefined);
      }
    } catch {
      // Ignore SW messaging failures in restricted contexts
    }
  }

  // Defense-in-depth Cache Storage verification from window context
  if ("caches" in window) {
    const origin = window.location.origin;
    void window.caches
      .keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames.map(async (name) => {
            if (!name.startsWith(SHELL_CACHE_PREFIX)) {
              await window.caches.delete(name);
              return;
            }
            const cache = await window.caches.open(name);
            const requests = await cache.keys();
            await Promise.all(
              requests.map(async (req) => {
                const url = new URL(req.url);
                const allowed =
                  url.origin === origin &&
                  url.search === "" &&
                  (ALLOWED_STATIC_PATHS.has(url.pathname) ||
                    ALLOWED_ASSET_RE.test(url.pathname));
                if (!allowed) {
                  await cache.delete(req);
                }
              }),
            );
          }),
        ),
      )
      .catch(() => undefined);
  }
}

export function broadcastSessionCleared(
  reason: SessionClearReason = "manual",
): void {
  const channel = ensureBroadcastChannel();
  if (!channel) return;
  const payload: SessionBroadcastMessage = {
    type: "SESSION_CLEARED",
    sourceId: TAB_ID,
    reason,
  };
  try {
    channel.postMessage(payload);
  } catch {
    // Ignore broadcast failures if channel was closed
  }
}

export function broadcastSessionUserChanged(userId: string): void {
  if (!userId) return;
  const channel = ensureBroadcastChannel();
  if (!channel) return;
  const payload: SessionBroadcastMessage = {
    type: "SESSION_USER_CHANGED",
    sourceId: TAB_ID,
    userId,
  };
  try {
    channel.postMessage(payload);
  } catch {
    // Ignore broadcast failures if channel was closed
  }
}

export function clearSessionInternal(options: ClearSessionOptions = {}): void {
  const broadcast = options.broadcast ?? true;
  const reason: SessionClearReason = options.reason ?? "manual";

  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.clear();
    } catch {
      // Storage may be disabled in private browsing contexts
    }
    try {
      window.localStorage.clear();
    } catch {
      // Storage may be disabled in private browsing contexts
    }
    purgeNonAllowlistedBrowserCaches();
  }

  emitSessionClear(reason);

  if (broadcast) {
    broadcastSessionCleared(reason);
  }
}

/**
 * Clears all in-memory session state, wipes browser storage, audits Cache Storage,
 * notifies the active Service Worker, and broadcasts session termination to open tabs.
 */
export function clearSession(): void {
  clearSessionInternal({ broadcast: true, reason: "manual" });
}

export function subscribeSessionClear(
  listener: SessionClearListener,
): () => void {
  ensureBroadcastChannel();
  return registerSessionClearListener(listener);
}

export function subscribeSessionUserChange(
  listener: SessionUserChangeListener,
): () => void {
  ensureBroadcastChannel();
  return registerSessionUserChangeListener(listener);
}

export function registerServiceWorker(): void {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
    return;
  }
  const doRegister = () => {
    void navigator.serviceWorker
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .catch(() => {
        // Gracefully skip if SW registration is blocked by browser policy
      });
  };
  if (document.readyState === "complete") {
    doRegister();
  } else {
    window.addEventListener("load", doRegister, { once: true });
  }
}
