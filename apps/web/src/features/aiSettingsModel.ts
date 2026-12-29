export type AiProviderMode = "disabled" | "cloud_byok" | "local_operator";
export type AiCloudProvider =
  | "openai"
  | "anthropic"
  | "gemini"
  | "openai_compatible";
export type AiCloudProtocolProfile =
  | "openai_responses"
  | "openai_chat_completions"
  | "anthropic_messages"
  | "gemini_generate_content";

export type AiProviderCardId =
  | "anthropic"
  | "openai"
  | "gemini"
  | "openai_compatible"
  | "local_operator";

export interface AiLocalOperatorStatusView {
  readonly available: boolean;
  readonly host: string | null;
  readonly protocolProfile?: string | null;
}

export interface AiSettingsViewDto {
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly canWrite: boolean;
  readonly providerMode: AiProviderMode;
  readonly cloudProvider: AiCloudProvider | null;
  readonly cloudBaseUrl: string | null;
  readonly cloudProtocolProfile?: AiCloudProtocolProfile | null;
  readonly effectiveRecipientHost: string | null;
  readonly modelName: string | null;
  readonly localModelName: string | null;
  readonly hasApiKey: boolean;
  readonly apiKeyHint: string | null;
  readonly consents: {
    readonly receiptOcr: boolean;
    readonly categorySuggestions: boolean;
    readonly bankPdfPreview: boolean;
    readonly assistant: boolean;
    readonly updatedAt: string | null;
  };
  readonly localOperator: AiLocalOperatorStatusView;
  readonly disclosures: {
    readonly transmissionScopes: {
      readonly receiptOcr: string;
      readonly categorySuggestions: string;
      readonly bankPdfPreview: string;
      readonly assistant: string;
    };
    readonly costPolicy: {
      readonly cloudByok: string;
      readonly localOperator: string;
    };
  };
  readonly updatedAt: string | null;
  readonly revision: string;
}

export interface AiProviderCardDescriptor {
  readonly id: AiProviderCardId;
  readonly mode: "cloud_byok" | "local_operator";
  readonly cloudProvider: AiCloudProvider | null;
  readonly pinnedHost: string | null;
  readonly supportsNativePdf: boolean;
  readonly suggestedModels: readonly string[];
}

export const AI_PROVIDER_CARDS: readonly AiProviderCardDescriptor[] =
  Object.freeze([
    {
      id: "anthropic",
      mode: "cloud_byok",
      cloudProvider: "anthropic",
      pinnedHost: "api.anthropic.com",
      supportsNativePdf: true,
      suggestedModels: [
        "claude-sonnet-4-20250514",
        "claude-haiku-4-5-20251001",
      ],
    },
    {
      id: "openai",
      mode: "cloud_byok",
      cloudProvider: "openai",
      pinnedHost: "api.openai.com",
      supportsNativePdf: true,
      suggestedModels: ["gpt-4.1-mini", "gpt-4.1"],
    },
    {
      id: "gemini",
      mode: "cloud_byok",
      cloudProvider: "gemini",
      pinnedHost: "generativelanguage.googleapis.com",
      supportsNativePdf: true,
      suggestedModels: ["gemini-2.5-flash", "gemini-2.5-pro"],
    },
    {
      id: "openai_compatible",
      mode: "cloud_byok",
      cloudProvider: "openai_compatible",
      pinnedHost: null,
      supportsNativePdf: false,
      suggestedModels: ["qwen/qwen2.5-72b", "meta-llama/llama-3.3-70b-instruct"],
    },
    {
      id: "local_operator",
      mode: "local_operator",
      cloudProvider: null,
      pinnedHost: null,
      supportsNativePdf: false,
      suggestedModels: ["llama3.2-vision", "qwen2.5:14b"],
    },
  ]);

export function resolvePinnedHostForCloudProvider(
  cloudProvider: AiCloudProvider | null,
): string | null {
  switch (cloudProvider) {
    case "anthropic":
      return "api.anthropic.com";
    case "gemini":
      return "generativelanguage.googleapis.com";
    case "openai":
      return "api.openai.com";
    case "openai_compatible":
    case null:
      return null;
  }
}

export function resolveDefaultCloudBaseUrl(
  cloudProvider: AiCloudProvider | null,
): string | null {
  switch (cloudProvider) {
    case "anthropic":
      return "https://api.anthropic.com/v1";
    case "gemini":
      return "https://generativelanguage.googleapis.com/v1beta";
    case "openai":
      return "https://api.openai.com/v1";
    case "openai_compatible":
    case null:
      return null;
  }
}

export function resolveDefaultModelForSelection(
  providerMode: AiProviderMode,
  cloudProvider: AiCloudProvider,
): string {
  if (providerMode === "local_operator") {
    return "llama3.2-vision";
  }
  switch (cloudProvider) {
    case "anthropic":
      return "claude-sonnet-4-20250514";
    case "gemini":
      return "gemini-2.5-flash";
    case "openai":
      return "gpt-4.1-mini";
    case "openai_compatible":
      return "qwen/qwen2.5-72b";
  }
}

export function resolveProtocolProfileForSelection(
  cloudProvider: AiCloudProvider,
  currentProfile: AiCloudProtocolProfile | null | undefined,
): AiCloudProtocolProfile {
  if (cloudProvider === "anthropic") {
    return "anthropic_messages";
  }
  if (cloudProvider === "gemini") {
    return "gemini_generate_content";
  }
  if (cloudProvider === "openai_compatible") {
    return currentProfile === "openai_responses" ||
      currentProfile === "openai_chat_completions"
      ? currentProfile
      : "openai_chat_completions";
  }
  return currentProfile === "openai_chat_completions"
    ? "openai_chat_completions"
    : "openai_responses";
}

export function derivePreviewRecipientHost(
  providerMode: AiProviderMode,
  cloudProvider: AiCloudProvider,
  cloudBaseUrl: string,
  localOperator: AiLocalOperatorStatusView,
): string | null {
  if (providerMode === "disabled") return null;
  if (providerMode === "local_operator") {
    return localOperator.available ? localOperator.host : null;
  }
  if (cloudProvider === "anthropic") return "api.anthropic.com";
  if (cloudProvider === "gemini") return "generativelanguage.googleapis.com";

  const trimmed = cloudBaseUrl.trim();
  if (trimmed.length === 0) {
    return cloudProvider === "openai" ? "api.openai.com" : null;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

function canonicalRecipientSignature(
  cloudProvider: AiCloudProvider | null,
  cloudBaseUrl: string | null,
): string | null {
  if (cloudProvider === null && (!cloudBaseUrl || cloudBaseUrl.trim() === "")) {
    return null;
  }
  const effectiveProvider: AiCloudProvider = cloudProvider ?? "openai";
  const rawUrl =
    effectiveProvider === "anthropic" || effectiveProvider === "gemini"
      ? resolveDefaultCloudBaseUrl(effectiveProvider)
      : cloudBaseUrl && cloudBaseUrl.trim().length > 0
        ? cloudBaseUrl.trim()
        : resolveDefaultCloudBaseUrl(effectiveProvider);
  if (!rawUrl) {
    return `${effectiveProvider}|`;
  }
  try {
    const parsed = new URL(rawUrl);
    const cleanPath =
      parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${effectiveProvider}|${parsed.origin.toLowerCase()}${cleanPath}`;
  } catch {
    return `${effectiveProvider}|${rawUrl.toLowerCase()}`;
  }
}

export interface RecipientChangeState {
  readonly recipientChanged: boolean;
  readonly requiresKeyRotation: boolean;
  readonly previousHost: string | null;
  readonly nextHost: string | null;
}

export function computeRecipientChangeState(params: {
  readonly savedProviderMode: AiProviderMode;
  readonly savedCloudProvider: AiCloudProvider | null;
  readonly savedCloudBaseUrl: string | null;
  readonly savedHasApiKey: boolean;
  readonly nextProviderMode: AiProviderMode;
  readonly nextCloudProvider: AiCloudProvider;
  readonly nextCloudBaseUrl: string;
}): RecipientChangeState {
  if (params.nextProviderMode !== "cloud_byok") {
    return {
      recipientChanged: false,
      requiresKeyRotation: false,
      previousHost: null,
      nextHost: null,
    };
  }

  const prevSig = canonicalRecipientSignature(
    params.savedCloudProvider,
    params.savedCloudBaseUrl,
  );
  const nextSig = canonicalRecipientSignature(
    params.nextCloudProvider,
    params.nextCloudBaseUrl,
  );

  const recipientChanged =
    prevSig !== null && nextSig !== null && prevSig !== nextSig;

  const previousHost =
    params.savedCloudProvider !== null
      ? derivePreviewRecipientHost(
          "cloud_byok",
          params.savedCloudProvider,
          params.savedCloudBaseUrl ?? "",
          { available: false, host: null, protocolProfile: null },
        )
      : null;

  const nextHost = derivePreviewRecipientHost(
    "cloud_byok",
    params.nextCloudProvider,
    params.nextCloudBaseUrl,
    { available: false, host: null, protocolProfile: null },
  );

  return {
    recipientChanged,
    requiresKeyRotation: recipientChanged && params.savedHasApiKey,
    previousHost,
    nextHost,
  };
}

export function doesSelectionSupportBankPdf(
  providerMode: AiProviderMode,
  cloudProvider: AiCloudProvider,
  cloudProtocolProfile: AiCloudProtocolProfile,
  localProtocolProfile: string | null | undefined,
): boolean {
  if (providerMode === "disabled") {
    return true;
  }
  if (providerMode === "local_operator") {
    const normalized = (localProtocolProfile ?? "openai_responses_strict")
      .trim()
      .toLowerCase();
    return normalized === "openai_responses_strict";
  }
  const effectiveProfile = resolveProtocolProfileForSelection(
    cloudProvider,
    cloudProtocolProfile,
  );
  return effectiveProfile !== "openai_chat_completions";
}
