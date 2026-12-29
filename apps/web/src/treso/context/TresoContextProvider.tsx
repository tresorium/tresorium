import type { ModuleKey, View, WorkspaceKind } from "@tresorium/core";
import * as React from "react";
import type { PeriodPreset } from "../../features/analyticsClient.js";
import type { ConnectionGuideProviderId } from "../../features/connectionsModel.js";
import type { AppRouteId } from "../../routeMeta.js";
import {
  subscribeSessionClear,
  subscribeSessionUserChange,
} from "../../session.js";
import { sharedTresoChatStore } from "../tresoChatStore.js";
import {
  focusFallbackSelectorForTarget,
  isMobileDrawerViewport,
  TRESO_FOCUS_TARGETS,
  type TresoFocusId,
} from "./focusRegistry.js";
import { isTresoSignalId, type TresoSignalId } from "./signalRegistry.js";
import {
  type TresoContextDispatch,
  type TresoContextState,
  TresoDispatchContext,
  type TresoGuideTarget,
  type TresoOpenIntent,
  type TresoOpenIntentInput,
  type TresoScopeIdentity,
  type TresoScreenDataState,
  type TresoScreenRegistration,
  TresoStateContext,
} from "./TresoContext.js";

export interface TresoContextProviderProps {
  readonly sessionEpoch: number;
  readonly userId: string;
  readonly workspaceId: string;
  readonly view: View;
  readonly screenId: AppRouteId;
  readonly workspaceKind?: WorkspaceKind;
  readonly country?: string;
  readonly enabledModules?: readonly ModuleKey[];
  readonly onOpenIntent?: (intent: TresoOpenIntent) => void;
  /** Route navigation callback wired to `main.tsx` `navigate` (respects `leaveGuard`!). */
  readonly onNavigate?: (path: string) => void;
  /** Optional connection provider form focus callback wired to `main.tsx`. */
  readonly onFocusProviderForm?: (provider: ConnectionGuideProviderId) => void;
  /** Called before focusing a form target on mobile (<768px) so the drawer never covers the input (P1-11). */
  readonly onCloseDrawerForMobileFocus?: () => void;
  readonly children: React.ReactNode;
}

interface ScreenOverlayState {
  readonly scopeKey: string;
  readonly screenId: AppRouteId | null;
  readonly subTab: string | null;
  readonly periodPreset?: PeriodPreset;
  readonly realSignals: ReadonlySet<TresoSignalId>;
  readonly entityHint: string | null;
  readonly dataState: TresoScreenDataState;
}

interface FocusRegistrationEntry {
  readonly identity: TresoScopeIdentity;
  readonly handler: () => void;
}

interface PendingFocusRequest {
  readonly targetId: TresoFocusId;
  readonly scopeKey: string;
}

const EMPTY_SIGNAL_SET: ReadonlySet<TresoSignalId> = new Set();

const EMPTY_OVERLAY: ScreenOverlayState = {
  scopeKey: "",
  screenId: null,
  subTab: null,
  periodPreset: undefined,
  realSignals: EMPTY_SIGNAL_SET,
  entityHint: null,
  dataState: "idle",
};

const EMPTY_STATE_SIGNALS: ReadonlySet<TresoSignalId> = new Set([
  "day0_no_accounts",
  "day0_no_transactions",
  "allowances_no_programs",
  "portfolio_no_positions",
  "inbox_no_aliases",
  "emergency_vault_not_configured",
  "rules_no_active_rules",
  "budgets_none_configured",
  "goals_none_configured",
  "subscriptions_none_configured",
  "methods_missing_card",
  "bonds_no_positions",
  "crypto_no_wallets",
  "metals_no_lots",
]);

const SAFE_HINT_RE = /^[a-z0-9_.:-]{1,48}$/i;

function isSameScopeIdentity(
  a: TresoScopeIdentity,
  b: TresoScopeIdentity,
): boolean {
  return (
    a.sessionEpoch === b.sessionEpoch &&
    a.userId === b.userId &&
    a.workspaceId === b.workspaceId &&
    a.view === b.view &&
    a.screenId === b.screenId &&
    a.navigationEpoch === b.navigationEpoch
  );
}

export function sanitizeSignals(
  rawSignals: readonly TresoSignalId[] | undefined,
  dataState: TresoScreenDataState,
): ReadonlySet<TresoSignalId> {
  if (!rawSignals || rawSignals.length === 0) {
    return EMPTY_SIGNAL_SET;
  }
  const out = new Set<TresoSignalId>();
  const dataUnready =
    dataState === "error" || dataState === "loading" || dataState === "idle";
  for (const sig of rawSignals) {
    if (!isTresoSignalId(sig)) continue;
    // Security & UX invariant: API error/loading/idle MUST NEVER emit false empty-state signals
    if (dataUnready && EMPTY_STATE_SIGNALS.has(sig)) {
      continue;
    }
    out.add(sig);
  }
  return out;
}

export function sanitizeSafeToken(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_HINT_RE.test(trimmed)) return null;
  return trimmed;
}

function setsEqual(
  a: ReadonlySet<TresoSignalId>,
  b: ReadonlySet<TresoSignalId>,
): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/**
 * Lightweight, zero-network contextual provider tracking the active screen's
 * non-sensitive signals, sub-tab, safe focus targets, and one-shot `TresoOpenIntent` triggers.
 *
 * Resets synchronously on any session, user, workspace, view, or route change,
 * cancels pending cross-route focus requests on workspace transitions, and
 * ensures `sharedTresoChatStore` wipes on scope transitions even when
 * `TresoDrawer` and `/assistant` are unmounted.
 */
export function TresoContextProvider({
  sessionEpoch,
  userId,
  workspaceId,
  view,
  screenId,
  workspaceKind = "personal",
  country = "",
  enabledModules = [],
  onOpenIntent,
  onNavigate,
  onFocusProviderForm,
  onCloseDrawerForMobileFocus,
  children,
}: TresoContextProviderProps): React.JSX.Element {
  const navEpochRef = React.useRef(0);
  const prevScopeKeyRef = React.useRef<string>(
    `${sessionEpoch}|${userId}|${workspaceId}|${view}|${screenId}`,
  );
  const prevChatScopeRef = React.useRef<string>(
    `${sessionEpoch}|${userId}|${workspaceId}|${view}`,
  );
  const intentSeqRef = React.useRef(0);
  const focusHandlersRef = React.useRef<Map<TresoFocusId, FocusRegistrationEntry>>(
    new Map(),
  );
  const pendingFocusRef = React.useRef<PendingFocusRequest | null>(null);
  const focusTimerRef = React.useRef<number | null>(null);

  const currentScopeKey = `${sessionEpoch}|${userId}|${workspaceId}|${view}|${screenId}`;
  const currentChatScope = `${sessionEpoch}|${userId}|${workspaceId}|${view}`;
  if (prevScopeKeyRef.current !== currentScopeKey) {
    prevScopeKeyRef.current = currentScopeKey;
    navEpochRef.current += 1;
  }

  const identity: TresoScopeIdentity = React.useMemo(
    () => ({
      sessionEpoch,
      userId,
      workspaceId,
      view,
      screenId,
      navigationEpoch: navEpochRef.current,
    }),
    [sessionEpoch, userId, workspaceId, view, screenId],
  );

  const identityRef = React.useRef<TresoScopeIdentity>(identity);
  identityRef.current = identity;
  const chatScopeRef = React.useRef<string>(currentChatScope);
  chatScopeRef.current = currentChatScope;

  const onOpenIntentRef = React.useRef(onOpenIntent);
  onOpenIntentRef.current = onOpenIntent;
  const onNavigateRef = React.useRef(onNavigate);
  onNavigateRef.current = onNavigate;
  const onFocusProviderFormRef = React.useRef(onFocusProviderForm);
  onFocusProviderFormRef.current = onFocusProviderForm;
  const onCloseDrawerForMobileFocusRef = React.useRef(
    onCloseDrawerForMobileFocus,
  );
  onCloseDrawerForMobileFocusRef.current = onCloseDrawerForMobileFocus;

  const [overlay, setOverlay] = React.useState<ScreenOverlayState>(EMPTY_OVERLAY);
  const [openIntent, setOpenIntent] = React.useState<TresoOpenIntent | null>(
    null,
  );

  const clearPendingFocusTimer = React.useCallback(() => {
    if (focusTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
  }, []);

  const executeFocusAfterDrawerClose = React.useCallback(
    (run: () => void) => {
      clearPendingFocusTimer();
      const delayMs = isMobileDrawerViewport() ? 80 : 20;
      if (typeof window === "undefined") {
        run();
        return;
      }
      focusTimerRef.current = window.setTimeout(() => {
        focusTimerRef.current = null;
        run();
      }, delayMs);
    },
    [clearPendingFocusTimer],
  );

  // Wipe stale overlay from a prior session/workspace/view/route without ever clobbering
  // a newly mounted child's registration that already ran for `currentScopeKey`
  // (React runs child effects before parent effects, including under React.StrictMode!).
  React.useEffect(() => {
    setOverlay((prev) =>
      prev.scopeKey === currentScopeKey ? prev : EMPTY_OVERLAY,
    );
  }, [currentScopeKey]);

  // Execute pending cross-route focus once destination screen becomes active
  React.useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    if (pending.scopeKey !== currentChatScope) {
      pendingFocusRef.current = null;
      return;
    }
    const meta = TRESO_FOCUS_TARGETS[pending.targetId];
    const matchesScreen =
      meta.screenId === screenId ||
      Boolean(meta.alternateScreens?.includes(screenId));
    if (!matchesScreen) return;

    const targetId = pending.targetId;
    pendingFocusRef.current = null;
    executeFocusAfterDrawerClose(() => {
      const reg = focusHandlersRef.current.get(targetId);
      if (reg && reg.identity.screenId === identityRef.current.screenId) {
        reg.handler();
      } else {
        focusFallbackSelectorForTarget(targetId);
      }
    });
  }, [screenId, currentChatScope, executeFocusAfterDrawerClose]);

  // Wipe stale chat RAM store (without clobbering a child `useTresoChat` that already rebound
  // to the new scope!), focus handlers, and pending intents whenever user/workspace/view/session changes
  React.useEffect(() => {
    const nextChatScope = `${sessionEpoch}|${userId}|${workspaceId}|${view}`;
    if (prevChatScopeRef.current !== nextChatScope) {
      prevChatScopeRef.current = nextChatScope;
      sharedTresoChatStore.wipeIfNotMatchingBaseScope({
        sessionEpoch,
        userId,
        workspaceId,
        view,
      });
      setOpenIntent(null);
      focusHandlersRef.current.clear();
      pendingFocusRef.current = null;
      clearPendingFocusTimer();
    }
  }, [sessionEpoch, userId, workspaceId, view, clearPendingFocusTimer]);

  // Immediate wipe on global logout / session clear / user change
  React.useEffect(() => {
    const wipe = () => {
      navEpochRef.current += 1;
      setOverlay(EMPTY_OVERLAY);
      setOpenIntent(null);
      focusHandlersRef.current.clear();
      pendingFocusRef.current = null;
      clearPendingFocusTimer();
      sharedTresoChatStore.bindScope(null);
    };
    const unsubClear = subscribeSessionClear(wipe);
    const unsubUser = subscribeSessionUserChange(wipe);
    return () => {
      unsubClear();
      unsubUser();
      clearPendingFocusTimer();
    };
  }, [clearPendingFocusTimer]);

  const dispatch: TresoContextDispatch = React.useMemo(
    () => ({
      registerScreen(expectedIdentity, registration) {
        if (!isSameScopeIdentity(identityRef.current, expectedIdentity)) {
          return;
        }
        if (registration.screenId !== identityRef.current.screenId) {
          return;
        }
        const dataState: TresoScreenDataState = registration.dataState ?? "ready";
        const nextSignals = sanitizeSignals(
          registration.realSignals,
          dataState,
        );
        const nextSubTab = sanitizeSafeToken(registration.subTab);
        const nextEntityHint = sanitizeSafeToken(registration.entityHint);

        const regScopeKey = `${expectedIdentity.sessionEpoch}|${expectedIdentity.userId}|${expectedIdentity.workspaceId}|${expectedIdentity.view}|${expectedIdentity.screenId}`;
        setOverlay((prev) => {
          if (
            prev.scopeKey === regScopeKey &&
            prev.screenId === registration.screenId &&
            prev.subTab === nextSubTab &&
            prev.periodPreset === registration.periodPreset &&
            prev.entityHint === nextEntityHint &&
            prev.dataState === dataState &&
            setsEqual(prev.realSignals, nextSignals)
          ) {
            return prev;
          }
          return {
            scopeKey: regScopeKey,
            screenId: registration.screenId,
            subTab: nextSubTab,
            periodPreset: registration.periodPreset,
            realSignals: nextSignals,
            entityHint: nextEntityHint,
            dataState,
          };
        });
      },

      clearScreen(expectedIdentity, targetScreenId) {
        if (!isSameScopeIdentity(identityRef.current, expectedIdentity)) {
          return;
        }
        setOverlay((prev) =>
          prev.screenId === targetScreenId ? EMPTY_OVERLAY : prev,
        );
      },

      registerFocusTarget(expectedIdentity, targetId, handler) {
        const entry: FocusRegistrationEntry = {
          identity: expectedIdentity,
          handler,
        };
        if (isSameScopeIdentity(identityRef.current, expectedIdentity)) {
          focusHandlersRef.current.set(targetId, entry);
          const pending = pendingFocusRef.current;
          if (
            pending &&
            pending.targetId === targetId &&
            pending.scopeKey === chatScopeRef.current
          ) {
            pendingFocusRef.current = null;
            executeFocusAfterDrawerClose(() => {
              const latest = focusHandlersRef.current.get(targetId);
              if (latest === entry) {
                latest.handler();
              }
            });
          }
        }
        return () => {
          if (focusHandlersRef.current.get(targetId) === entry) {
            focusHandlersRef.current.delete(targetId);
          }
        };
      },

      requestFocusTarget(targetId) {
        const meta = TRESO_FOCUS_TARGETS[targetId];
        if (!meta) return false;

        // P1-11: Always close/collapse mobile drawer BEFORE focusing any background form!
        if (isMobileDrawerViewport()) {
          onCloseDrawerForMobileFocusRef.current?.();
        }

        if (meta.connectionProvider && onFocusProviderFormRef.current) {
          onFocusProviderFormRef.current(meta.connectionProvider);
          return true;
        }

        const activeScreen = identityRef.current.screenId;
        const alreadyOnTargetScreen =
          meta.screenId === activeScreen ||
          Boolean(meta.alternateScreens?.includes(activeScreen));

        if (alreadyOnTargetScreen) {
          const reg = focusHandlersRef.current.get(targetId);
          executeFocusAfterDrawerClose(() => {
            if (reg && reg.identity.screenId === identityRef.current.screenId) {
              reg.handler();
            } else {
              focusFallbackSelectorForTarget(targetId);
            }
          });
          return true;
        }

        // Cross-route focus: store pending target scoped to current workspace/view and delegate
        // through `navigate(...)` so `leaveGuard` protects unsaved forms!
        pendingFocusRef.current = {
          targetId,
          scopeKey: chatScopeRef.current,
        };
        if (onNavigateRef.current) {
          onNavigateRef.current(meta.routeUrl);
          return true;
        }
        return false;
      },

      openTresoIntent(input: TresoOpenIntentInput) {
        intentSeqRef.current += 1;
        const intent: TresoOpenIntent = {
          ...input,
          requestId: intentSeqRef.current,
        };
        setOpenIntent(intent);
        onOpenIntentRef.current?.(intent);
      },

      openTresoGuide(target?: TresoGuideTarget) {
        intentSeqRef.current += 1;
        const intent: TresoOpenIntent = {
          kind: "guide",
          requestId: intentSeqRef.current,
          ...(target ? { target } : {}),
        };
        setOpenIntent(intent);
        onOpenIntentRef.current?.(intent);
      },

      consumeOpenIntent(requestId: number) {
        setOpenIntent((prev) =>
          prev && prev.requestId === requestId ? null : prev,
        );
      },
    }),
    [executeFocusAfterDrawerClose],
  );

  // Only expose overlay matching the active scopeKey & screenId (prevents stale 1-frame flash on route/workspace change)
  const activeOverlay =
    overlay.scopeKey === currentScopeKey && overlay.screenId === screenId
      ? overlay
      : EMPTY_OVERLAY;

  const state: TresoContextState = React.useMemo(
    () => ({
      identity,
      workspaceKind,
      country,
      enabledModules,
      subTab: activeOverlay.subTab,
      periodPreset: activeOverlay.periodPreset,
      realSignals: activeOverlay.realSignals,
      entityHint: activeOverlay.entityHint,
      dataState: activeOverlay.dataState,
      openIntent,
    }),
    [
      identity,
      workspaceKind,
      country,
      enabledModules,
      activeOverlay,
      openIntent,
    ],
  );

  return (
    <TresoDispatchContext.Provider value={dispatch}>
      <TresoStateContext.Provider value={state}>
        {children}
      </TresoStateContext.Provider>
    </TresoDispatchContext.Provider>
  );
}
