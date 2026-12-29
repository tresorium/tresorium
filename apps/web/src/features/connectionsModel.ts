export type GuideTresoPose = "pointing" | "thinking" | "happy" | "calm";

export const CONNECTION_GUIDE_PROVIDER_IDS = [
  "enable_banking",
  "coingecko",
  "twelvedata",
  "metalpriceapi",
  "ai_byok",
] as const;

export type ConnectionGuideProviderId =
  (typeof CONNECTION_GUIDE_PROVIDER_IDS)[number];

export const MARKET_BYOK_PROVIDER_IDS = [
  "coingecko",
  "twelvedata",
  "metalpriceapi",
] as const;

export type MarketByokProviderId = (typeof MARKET_BYOK_PROVIDER_IDS)[number];

export type MarketProviderTier = "free" | "demo" | "paid" | "pro";

export type GuideTestState = "idle" | "testing" | "ok" | "error";

export type ConnectionPlanKind =
  | "personal_restricted"
  | "demo_or_pro"
  | "basic_or_paid"
  | "free_quota_or_paid"
  | "byok_or_local";

export interface ConnectionGuideStep {
  readonly id: string;
  readonly titleKey: string;
  readonly bodyKey: string;
}

export interface ConnectionCaveatFlags {
  readonly restrictedPersonalMode: boolean;
  readonly bankDependentConsentWindow: boolean;
  readonly hardcodedConsentDays: number | null;
  readonly usOnlyBasicTier: boolean;
  readonly nbpGoldFreeForPln: boolean;
}

export interface ConnectionGuideSpec {
  readonly id: ConnectionGuideProviderId;
  readonly nameKey: string;
  readonly shortDescriptionKey: string;
  readonly planKind: ConnectionPlanKind;
  readonly planLabelKey: string;
  readonly setupMinutes: number;
  readonly signupUrl: string;
  readonly signupLabelKey: string;
  readonly steps: readonly [
    ConnectionGuideStep,
    ConnectionGuideStep,
    ConnectionGuideStep,
  ];
  readonly caveatKey: string;
  readonly caveatFlags: ConnectionCaveatFlags;
  readonly copyRedirectUrl: boolean;
  readonly supportsInlineMarketKey: boolean;
  readonly tierOptions: readonly MarketProviderTier[];
  readonly defaultTier: MarketProviderTier | null;
  readonly focusElementId: string;
  readonly internalRoutePath?: string;
}

export const CONNECTION_PROVIDER_GUIDES: Readonly<
  Record<ConnectionGuideProviderId, ConnectionGuideSpec>
> = Object.freeze({
  enable_banking: Object.freeze({
    id: "enable_banking",
    nameKey: "connections.providers.enable_banking.name",
    shortDescriptionKey:
      "connections.providers.enable_banking.shortDescription",
    planKind: "personal_restricted",
    planLabelKey: "connections.providers.enable_banking.planLabel",
    setupMinutes: 3,
    signupUrl: "https://enablebanking.com/sign-in/",
    signupLabelKey: "connections.providers.enable_banking.signupLabel",
    steps: Object.freeze([
      Object.freeze({
        id: "enable_banking_step_1",
        titleKey: "connections.guide.enable_banking.step1.title",
        bodyKey: "connections.guide.enable_banking.step1.body",
      }),
      Object.freeze({
        id: "enable_banking_step_2",
        titleKey: "connections.guide.enable_banking.step2.title",
        bodyKey: "connections.guide.enable_banking.step2.body",
      }),
      Object.freeze({
        id: "enable_banking_step_3",
        titleKey: "connections.guide.enable_banking.step3.title",
        bodyKey: "connections.guide.enable_banking.step3.body",
      }),
    ] as const),
    caveatKey: "connections.providers.enable_banking.caveat",
    caveatFlags: Object.freeze({
      restrictedPersonalMode: true,
      bankDependentConsentWindow: true,
      hardcodedConsentDays: null,
      usOnlyBasicTier: false,
      nbpGoldFreeForPln: false,
    }),
    copyRedirectUrl: true,
    supportsInlineMarketKey: false,
    tierOptions: Object.freeze([] as const),
    defaultTier: null,
    focusElementId: "connection-enable-banking-app-id",
    internalRoutePath: "/banks",
  }),
  coingecko: Object.freeze({
    id: "coingecko",
    nameKey: "connections.providers.coingecko.name",
    shortDescriptionKey: "connections.providers.coingecko.shortDescription",
    planKind: "demo_or_pro",
    planLabelKey: "connections.providers.coingecko.planLabel",
    setupMinutes: 2,
    signupUrl: "https://www.coingecko.com/en/developers/dashboard",
    signupLabelKey: "connections.providers.coingecko.signupLabel",
    steps: Object.freeze([
      Object.freeze({
        id: "coingecko_step_1",
        titleKey: "connections.guide.coingecko.step1.title",
        bodyKey: "connections.guide.coingecko.step1.body",
      }),
      Object.freeze({
        id: "coingecko_step_2",
        titleKey: "connections.guide.coingecko.step2.title",
        bodyKey: "connections.guide.coingecko.step2.body",
      }),
      Object.freeze({
        id: "coingecko_step_3",
        titleKey: "connections.guide.coingecko.step3.title",
        bodyKey: "connections.guide.coingecko.step3.body",
      }),
    ] as const),
    caveatKey: "connections.providers.coingecko.caveat",
    caveatFlags: Object.freeze({
      restrictedPersonalMode: false,
      bankDependentConsentWindow: false,
      hardcodedConsentDays: null,
      usOnlyBasicTier: false,
      nbpGoldFreeForPln: false,
    }),
    copyRedirectUrl: false,
    supportsInlineMarketKey: true,
    tierOptions: Object.freeze(["demo", "pro"] as const),
    defaultTier: "demo",
    focusElementId: "connection-key-coingecko",
  }),
  twelvedata: Object.freeze({
    id: "twelvedata",
    nameKey: "connections.providers.twelvedata.name",
    shortDescriptionKey: "connections.providers.twelvedata.shortDescription",
    planKind: "basic_or_paid",
    planLabelKey: "connections.providers.twelvedata.planLabel",
    setupMinutes: 2,
    signupUrl: "https://twelvedata.com/signup",
    signupLabelKey: "connections.providers.twelvedata.signupLabel",
    steps: Object.freeze([
      Object.freeze({
        id: "twelvedata_step_1",
        titleKey: "connections.guide.twelvedata.step1.title",
        bodyKey: "connections.guide.twelvedata.step1.body",
      }),
      Object.freeze({
        id: "twelvedata_step_2",
        titleKey: "connections.guide.twelvedata.step2.title",
        bodyKey: "connections.guide.twelvedata.step2.body",
      }),
      Object.freeze({
        id: "twelvedata_step_3",
        titleKey: "connections.guide.twelvedata.step3.title",
        bodyKey: "connections.guide.twelvedata.step3.body",
      }),
    ] as const),
    caveatKey: "connections.providers.twelvedata.caveat",
    caveatFlags: Object.freeze({
      restrictedPersonalMode: false,
      bankDependentConsentWindow: false,
      hardcodedConsentDays: null,
      usOnlyBasicTier: true,
      nbpGoldFreeForPln: false,
    }),
    copyRedirectUrl: false,
    supportsInlineMarketKey: true,
    tierOptions: Object.freeze(["free", "paid", "pro"] as const),
    defaultTier: "free",
    focusElementId: "connection-key-twelvedata",
  }),
  metalpriceapi: Object.freeze({
    id: "metalpriceapi",
    nameKey: "connections.providers.metalpriceapi.name",
    shortDescriptionKey: "connections.providers.metalpriceapi.shortDescription",
    planKind: "free_quota_or_paid",
    planLabelKey: "connections.providers.metalpriceapi.planLabel",
    setupMinutes: 2,
    signupUrl: "https://metalpriceapi.com/signup",
    signupLabelKey: "connections.providers.metalpriceapi.signupLabel",
    steps: Object.freeze([
      Object.freeze({
        id: "metalpriceapi_step_1",
        titleKey: "connections.guide.metalpriceapi.step1.title",
        bodyKey: "connections.guide.metalpriceapi.step1.body",
      }),
      Object.freeze({
        id: "metalpriceapi_step_2",
        titleKey: "connections.guide.metalpriceapi.step2.title",
        bodyKey: "connections.guide.metalpriceapi.step2.body",
      }),
      Object.freeze({
        id: "metalpriceapi_step_3",
        titleKey: "connections.guide.metalpriceapi.step3.title",
        bodyKey: "connections.guide.metalpriceapi.step3.body",
      }),
    ] as const),
    caveatKey: "connections.providers.metalpriceapi.caveat",
    caveatFlags: Object.freeze({
      restrictedPersonalMode: false,
      bankDependentConsentWindow: false,
      hardcodedConsentDays: null,
      usOnlyBasicTier: false,
      nbpGoldFreeForPln: true,
    }),
    copyRedirectUrl: false,
    supportsInlineMarketKey: true,
    tierOptions: Object.freeze(["free", "paid", "pro"] as const),
    defaultTier: "free",
    focusElementId: "connection-key-metalpriceapi",
  }),
  ai_byok: Object.freeze({
    id: "ai_byok",
    nameKey: "connections.providers.ai_byok.name",
    shortDescriptionKey: "connections.providers.ai_byok.shortDescription",
    planKind: "byok_or_local",
    planLabelKey: "connections.providers.ai_byok.planLabel",
    setupMinutes: 2,
    signupUrl: "https://console.anthropic.com/settings/keys",
    signupLabelKey: "connections.providers.ai_byok.signupLabel",
    steps: Object.freeze([
      Object.freeze({
        id: "ai_byok_step_1",
        titleKey: "connections.guide.ai_byok.step1.title",
        bodyKey: "connections.guide.ai_byok.step1.body",
      }),
      Object.freeze({
        id: "ai_byok_step_2",
        titleKey: "connections.guide.ai_byok.step2.title",
        bodyKey: "connections.guide.ai_byok.step2.body",
      }),
      Object.freeze({
        id: "ai_byok_step_3",
        titleKey: "connections.guide.ai_byok.step3.title",
        bodyKey: "connections.guide.ai_byok.step3.body",
      }),
    ] as const),
    caveatKey: "connections.providers.ai_byok.caveat",
    caveatFlags: Object.freeze({
      restrictedPersonalMode: false,
      bankDependentConsentWindow: false,
      hardcodedConsentDays: null,
      usOnlyBasicTier: false,
      nbpGoldFreeForPln: false,
    }),
    copyRedirectUrl: false,
    supportsInlineMarketKey: false,
    tierOptions: Object.freeze([] as const),
    defaultTier: null,
    focusElementId: "connection-card-ai_byok",
    internalRoutePath: "/settings/ai",
  }),
});

/**
 * Maps every backend provider test error code and bank-config error code to a
 * human-readable i18n key under `connections.errors.*`. Never returns raw
 * uppercase error identifiers.
 */
export function mapProviderTestErrorToKey(
  errorCode: string | null | undefined,
): string {
  switch (errorCode?.trim().toUpperCase()) {
    case "NOT_CONFIGURED":
      return "connections.errors.notConfigured";
    case "RATE_LIMITED":
    case "TOO_MANY_REQUESTS":
    case "VALUATIONS_REFRESH_COOLDOWN":
      return "connections.errors.rateLimited";
    case "INVALID_API_KEY":
      return "connections.errors.invalidApiKey";
    case "ENTITLEMENT_DENIED":
      return "connections.errors.entitlementDenied";
    case "TIMEOUT":
      return "connections.errors.timeout";
    case "PROVIDER_ERROR":
      return "connections.errors.providerError";
    case "INVALID_PROVIDER_TIER":
      return "connections.errors.invalidTier";
    case "CREDENTIAL_INTEGRITY_ERROR":
      return "connections.errors.credentialIntegrity";
    case "BANK_CONFIG_IN_USE":
      return "connections.errors.bankConfigInUse";
    case "BANK_CONFIG_CHANGED":
      return "connections.errors.bankConfigChanged";
    case "INVALID_RSA_PRIVATE_KEY":
      return "connections.errors.invalidRsaKey";
    case "INVALID_REDIRECT_URL":
      return "connections.errors.invalidRedirectUrl";
    case "FORBIDDEN":
    case "FORBIDDEN_SCOPE":
      return "connections.errors.forbidden";
    default:
      return "connections.errors.generic";
  }
}

/**
 * Resolves the Treso avatar pose for the deterministic Mode A connection guide.
 * Never returns `"happy"` on an error state.
 */
export function resolveGuidePose(testState: GuideTestState): GuideTresoPose {
  switch (testState) {
    case "testing":
      return "thinking";
    case "ok":
      return "happy";
    case "error":
      return "calm";
    case "idle":
    default:
      return "pointing";
  }
}

/**
 * Privacy & Mode B isolation guard: Treso Mode B chat MUST stay strictly
 * inactive whenever the deterministic Mode A ConnectionGuide is open — even
 * if the user has AI Mode B enabled in workspace settings.
 */
export function shouldActivateTresoChat(
  open: boolean,
  activeGuideProvider: ConnectionGuideProviderId | null | undefined,
): boolean {
  return (
    open &&
    (activeGuideProvider === null || activeGuideProvider === undefined)
  );
}

/**
 * Resolves the localized label key for a provider-specific API tier option.
 */
export function resolveProviderTierLabelKey(
  provider: MarketByokProviderId,
  tier: MarketProviderTier,
): string {
  if (provider === "coingecko" && tier === "pro") {
    return "connections.tiers.coingeckoPro";
  }
  switch (tier) {
    case "demo":
      return "connections.tiers.demo";
    case "pro":
      return "connections.tiers.pro";
    case "paid":
      return "connections.tiers.paid";
    case "free":
    default:
      return "connections.tiers.free";
  }
}

/**
 * Prevents stale async probes/saves from overwriting another provider's active
 * guide state after the user switches or closes the Treso ConnectionGuide.
 */
export function resolveNextGuideTestState(
  activeGuideProvider: ConnectionGuideProviderId | null,
  eventProvider: ConnectionGuideProviderId,
  nextState: GuideTestState,
  currentState: GuideTestState,
): GuideTestState {
  return activeGuideProvider === eventProvider ? nextState : currentState;
}

export interface ProviderTestResultEntry {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly errorCode: string | null;
  readonly retryAfterSeconds: number | null;
  readonly sampleInstrument: string | null;
  readonly sampleCurrency: string | null;
  readonly samplePriceDecimal: string | null;
  readonly testedUnsavedCandidate: boolean;
}

export interface FormattedProviderTestMessage {
  readonly tone: "success" | "error";
  readonly key: string;
  readonly params?: Readonly<Record<string, string | number>>;
}

/**
 * Formats a provider test result identically for both the page-level notice
 * and the per-provider card banner, preserving unsaved-candidate reminders
 * (`testOkUnsaved`) and rate-limit cooldown countdowns (`testRateLimited`).
 */
export function resolveProviderTestMessage(
  providerLabel: string,
  result: ProviderTestResultEntry,
): FormattedProviderTestMessage {
  if (result.ok) {
    return {
      tone: "success",
      key: result.testedUnsavedCandidate
        ? "connections.notices.testOkUnsaved"
        : "connections.notices.testOk",
      params: {
        provider: providerLabel,
        latencyMs: result.latencyMs,
        instrument: result.sampleInstrument ?? "—",
        price: result.samplePriceDecimal ?? "—",
        currency: result.sampleCurrency ?? "",
      },
    };
  }
  if (
    result.errorCode === "RATE_LIMITED" &&
    result.retryAfterSeconds !== null
  ) {
    return {
      tone: "error",
      key: "connections.notices.testRateLimited",
      params: {
        provider: providerLabel,
        seconds: result.retryAfterSeconds,
      },
    };
  }
  return {
    tone: "error",
    key: mapProviderTestErrorToKey(result.errorCode),
  };
}

/**
 * Pre-populates the Enable Banking redirect URL draft when rotating existing
 * vault credentials so a custom callback URL is never silently reset to NULL.
 */
export function resolveInitialBankRedirectDraft(
  status: {
    readonly source: "env" | "vault" | "injected" | "none";
    readonly callbackUrl: string;
  } | null,
): string {
  if (!status || status.source !== "vault") {
    return "";
  }
  return status.callbackUrl.trim();
}

/**
 * Builds the `PUT /api/v1/banks/config` request body, preserving an optional
 * custom `redirectUrl` when present and omitting it when blank.
 */
export function buildEnableBankingConfigPayload(input: {
  readonly appId: string;
  readonly privateKeyPem: string;
  readonly redirectUrl?: string;
}): {
  readonly appId: string;
  readonly privateKeyPem: string;
  readonly redirectUrl?: string;
} {
  const trimmedRedirect = input.redirectUrl?.trim() ?? "";
  return {
    appId: input.appId.trim(),
    privateKeyPem: input.privateKeyPem.trim(),
    ...(trimmedRedirect.length > 0 ? { redirectUrl: trimmedRedirect } : {}),
  };
}
