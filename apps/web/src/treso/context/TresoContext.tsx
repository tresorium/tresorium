import type { ModuleKey, View, WorkspaceKind } from "@tresorium/core";
import * as React from "react";
import type { PeriodPreset } from "../../features/analyticsClient.js";
import type {
  ConnectionGuideProviderId,
  GuideTestState,
} from "../../features/connectionsModel.js";
import type { AppRouteId } from "../../routeMeta.js";
import type { TresoFocusId } from "./focusRegistry.js";
import type { TresoSignalId } from "./signalRegistry.js";

export type TresoScreenDataState =
  | "idle"
  | "loading"
  | "ready"
  | "empty"
  | "error"
  | "disabled";

export interface TresoScopeIdentity {
  readonly sessionEpoch: number;
  readonly userId: string;
  readonly workspaceId: string;
  readonly view: View;
  readonly screenId: AppRouteId;
  readonly navigationEpoch: number;
}

export interface TresoGuideTarget {
  readonly tipId?: string;
  readonly guideId?: string;
  readonly stepId?: string;
  readonly screenId?: AppRouteId;
  readonly subTab?: string | null;
}

export type TresoOpenIntent =
  | {
      readonly kind: "guide";
      readonly requestId: number;
      readonly target?: TresoGuideTarget;
    }
  | {
      readonly kind: "command";
      readonly requestId: number;
      readonly initialCommand?: string;
    }
  | {
      readonly kind: "chat";
      readonly requestId: number;
      readonly initialPrompt?: string;
    }
  | {
      readonly kind: "action";
      readonly requestId: number;
      readonly actionId?: string;
    }
  | {
      readonly kind: "review";
      readonly requestId: number;
      readonly proposalId?: string;
    }
  | {
      readonly kind: "connection";
      readonly requestId: number;
      readonly provider: ConnectionGuideProviderId;
      readonly callbackUrl?: string | null;
      readonly testState?: GuideTestState;
    };

export type TresoOpenIntentInput =
  | { readonly kind: "guide"; readonly target?: TresoGuideTarget }
  | { readonly kind: "command"; readonly initialCommand?: string }
  | { readonly kind: "chat"; readonly initialPrompt?: string }
  | { readonly kind: "action"; readonly actionId?: string }
  | { readonly kind: "review"; readonly proposalId?: string }
  | {
      readonly kind: "connection";
      readonly provider: ConnectionGuideProviderId;
      readonly callbackUrl?: string | null;
      readonly testState?: GuideTestState;
    };

export interface TresoScreenRegistration {
  readonly screenId: AppRouteId;
  readonly subTab?: string | null;
  readonly periodPreset?: PeriodPreset;
  readonly realSignals?: readonly TresoSignalId[];
  /** Strictly non-sensitive enum/type hint (never UUID, amount, or PII). */
  readonly entityHint?: string | null;
  readonly dataState?: TresoScreenDataState;
}

export interface TresoContextState {
  readonly identity: TresoScopeIdentity;
  readonly workspaceKind: WorkspaceKind;
  readonly country: string;
  readonly enabledModules: readonly ModuleKey[];
  readonly subTab: string | null;
  readonly periodPreset?: PeriodPreset;
  readonly realSignals: ReadonlySet<TresoSignalId>;
  readonly entityHint: string | null;
  readonly dataState: TresoScreenDataState;
  readonly openIntent: TresoOpenIntent | null;
}

export interface TresoContextDispatch {
  readonly registerScreen: (
    expectedIdentity: TresoScopeIdentity,
    registration: TresoScreenRegistration,
  ) => void;
  readonly clearScreen: (
    expectedIdentity: TresoScopeIdentity,
    screenId: AppRouteId,
  ) => void;
  readonly registerFocusTarget: (
    expectedIdentity: TresoScopeIdentity,
    targetId: TresoFocusId,
    handler: () => void,
  ) => () => void;
  readonly requestFocusTarget: (targetId: TresoFocusId) => boolean;
  readonly openTresoGuide: (target?: TresoGuideTarget) => void;
  readonly openTresoIntent: (intent: TresoOpenIntentInput) => void;
  readonly consumeOpenIntent: (requestId: number) => void;
}

const DEFAULT_IDENTITY: TresoScopeIdentity = Object.freeze({
  sessionEpoch: 0,
  userId: "",
  workspaceId: "",
  view: "all",
  screenId: "dashboard",
  navigationEpoch: 0,
});

const EMPTY_SIGNALS: ReadonlySet<TresoSignalId> = new Set();

const DEFAULT_STATE: TresoContextState = {
  identity: DEFAULT_IDENTITY,
  workspaceKind: "personal",
  country: "",
  enabledModules: [],
  subTab: null,
  periodPreset: undefined,
  realSignals: EMPTY_SIGNALS,
  entityHint: null,
  dataState: "idle",
  openIntent: null,
};

const NOOP_DISPATCH: TresoContextDispatch = {
  registerScreen: () => {},
  clearScreen: () => {},
  registerFocusTarget: () => () => {},
  requestFocusTarget: () => false,
  openTresoGuide: () => {},
  openTresoIntent: () => {},
  consumeOpenIntent: () => {},
};

export const TresoStateContext =
  React.createContext<TresoContextState>(DEFAULT_STATE);

export const TresoDispatchContext =
  React.createContext<TresoContextDispatch>(NOOP_DISPATCH);

export function useTresoContextState(): TresoContextState {
  return React.useContext(TresoStateContext);
}

export function useTresoContextDispatch(): TresoContextDispatch {
  return React.useContext(TresoDispatchContext);
}

export function useOpenTresoGuide(): (target?: TresoGuideTarget) => void {
  return React.useContext(TresoDispatchContext).openTresoGuide;
}
