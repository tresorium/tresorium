import type { UiLocaleId } from "@tresorium/ui";
import type * as React from "react";
import { useTranslation } from "react-i18next";
import {
  CONNECTION_PROVIDER_GUIDES,
  type ConnectionGuideProviderId,
  type GuideTestState,
  resolveGuidePose,
} from "../features/connectionsModel.js";
import { CONNECTION_PROVIDER_TO_GUIDE_ID } from "./guides/guideRegistry.js";
import { InteractiveGuide } from "./guides/InteractiveGuide.js";

export interface ConnectionGuideProps {
  readonly provider: ConnectionGuideProviderId;
  readonly locale?: UiLocaleId;
  readonly callbackUrl?: string | null;
  readonly testState?: GuideTestState;
  readonly onCloseGuide?: () => void;
  readonly onFocusProviderForm?: (provider: ConnectionGuideProviderId) => void;
  readonly onNavigate?: (path: string) => void;
}

/**
 * Backward-compatible Mode A (without AI) wrapper around `InteractiveGuide` for
 * the 5 connection providers (`G12`–`G16`). Preserves all existing DOM testIds,
 * `CONNECTION_PROVIDER_GUIDES` metadata, and `resolveGuidePose` contracts.
 */
export function ConnectionGuide({
  provider,
  locale,
  callbackUrl = null,
  testState = "idle",
  onCloseGuide,
  onFocusProviderForm,
  onNavigate,
}: ConnectionGuideProps): React.JSX.Element {
  const { i18n } = useTranslation();
  const spec = CONNECTION_PROVIDER_GUIDES[provider];
  const pose = resolveGuidePose(testState);
  const guideId = CONNECTION_PROVIDER_TO_GUIDE_ID[spec.id];
  const resolvedLocale = (locale ?? (i18n.language as UiLocaleId) ?? "en") as UiLocaleId;

  return (
    <InteractiveGuide
      guideId={guideId}
      locale={resolvedLocale}
      callbackUrl={spec.copyRedirectUrl ? callbackUrl : null}
      testState={pose ? testState : "idle"}
      onCloseGuide={onCloseGuide}
      onFocusProviderForm={onFocusProviderForm}
      onNavigate={onNavigate}
      rootTestId="treso-connection-guide"
      backButtonTestId="treso-guide-back-btn"
    />
  );
}
