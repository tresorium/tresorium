import { UiPrivacyProvider } from "@tresorium/ui";
import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  subscribeSessionClear,
  subscribeSessionUserChange,
} from "../session.js";
import { resolveTresoPose } from "./privacyLogic.js";

export { resolveTresoPose };

export interface PrivacyModeContextValue {
  readonly masked: boolean;
  readonly toggleMasked: () => void;
  readonly setMasked: (next: boolean) => void;
}

const PrivacyModeContext = React.createContext<PrivacyModeContextValue>({
  masked: false,
  toggleMasked: () => undefined,
  setMasked: () => undefined,
});

/**
 * Ephemeral per-tab Privacy Mode ("Ukryj kwoty").
 * Strictly in React memory — NEVER persists to web storage — and resets synchronously
 * on logout, lock, workspace switch, or account switch.
 */
export function PrivacyModeProvider({
  initialMasked = false,
  children,
}: {
  readonly initialMasked?: boolean;
  readonly children: React.ReactNode;
}): React.JSX.Element {
  const [masked, setMaskedState] = React.useState(initialMasked);
  const { t } = useTranslation();
  const hiddenLabel = t("treso.privacyAmountHidden", {
    defaultValue: "Amount hidden",
  });

  const setMasked = React.useCallback((next: boolean) => {
    setMaskedState(next);
  }, []);

  const toggleMasked = React.useCallback(() => {
    setMaskedState((prev) => !prev);
  }, []);

  React.useEffect(() => {
    if (typeof document === "undefined") return;
    if (masked) {
      document.documentElement.dataset.privacyMode = "true";
    } else {
      delete document.documentElement.dataset.privacyMode;
    }
    return () => {
      delete document.documentElement.dataset.privacyMode;
    };
  }, [masked]);

  React.useEffect(() => {
    const unsubClear = subscribeSessionClear(() => {
      setMaskedState(false);
    });
    const unsubUser = subscribeSessionUserChange(() => {
      setMaskedState(false);
    });
    return () => {
      unsubClear();
      unsubUser();
    };
  }, []);

  const value = React.useMemo<PrivacyModeContextValue>(
    () => ({ masked, toggleMasked, setMasked }),
    [masked, toggleMasked, setMasked],
  );

  return (
    <PrivacyModeContext.Provider value={value}>
      <UiPrivacyProvider masked={masked} hiddenLabel={hiddenLabel}>
        {children}
      </UiPrivacyProvider>
    </PrivacyModeContext.Provider>
  );
}

export function usePrivacyMode(): PrivacyModeContextValue {
  return React.useContext(PrivacyModeContext);
}
