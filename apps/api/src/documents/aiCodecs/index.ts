import { ValidationError } from "@tresorium/core";
import {
  type AiCloudProtocolProfile,
  type AiCloudProvider,
  type AiPurpose,
  resolveDefaultCloudProtocolProfile,
} from "../aiTransport.js";
import { anthropicMessagesCodec } from "./anthropicMessages.js";
import {
  assertValidGeminiModelSlug,
  GEMINI_MODEL_SLUG_RE,
  geminiGenerateContentCodec,
} from "./geminiGenerateContent.js";
import { openaiChatCompletionsCodec } from "./openaiChatCompletions.js";
import { openaiResponsesCodec } from "./openaiResponses.js";
import type { AiActiveMode, AiProtocolCodec } from "./types.js";

export * from "./types.js";
export {
  anthropicMessagesCodec,
  assertValidGeminiModelSlug,
  GEMINI_MODEL_SLUG_RE,
  geminiGenerateContentCodec,
  openaiChatCompletionsCodec,
  openaiResponsesCodec,
};

const CODEC_REGISTRY: Readonly<Record<AiCloudProtocolProfile, AiProtocolCodec>> =
  Object.freeze({
    openai_responses: openaiResponsesCodec,
    openai_chat_completions: openaiChatCompletionsCodec,
    anthropic_messages: anthropicMessagesCodec,
    gemini_generate_content: geminiGenerateContentCodec,
  });

export function getAiProtocolCodec(
  profile: AiCloudProtocolProfile,
): AiProtocolCodec {
  return CODEC_REGISTRY[profile];
}

export function resolveTransportEndpointPath(
  providerMode: AiActiveMode,
  codecPathSuffix: string,
): string {
  const normalized = codecPathSuffix.startsWith("/")
    ? codecPathSuffix
    : `/${codecPathSuffix}`;
  if (providerMode === "local_operator") {
    return normalized.startsWith("/v1/") ? normalized : `/v1${normalized}`;
  }
  return normalized;
}

export function resolveEffectiveProtocolProfile(params: {
  readonly providerMode: AiActiveMode;
  readonly cloudProvider?: AiCloudProvider | null;
  readonly cloudProtocolProfile?: AiCloudProtocolProfile | null;
  readonly localAiProfile?: string;
  readonly purpose?: AiPurpose;
}): AiCloudProtocolProfile {
  if (params.providerMode === "local_operator") {
    const effective = (
      params.localAiProfile ??
      process.env.TRESORIUM_LOCAL_AI_PROFILE ??
      "openai_responses_strict"
    )
      .trim()
      .toLowerCase();

    if (effective === "openai_responses_strict") {
      return "openai_responses";
    }
    if (effective === "openai_responses_text_only") {
      if (
        params.purpose === "receipt_ocr" ||
        params.purpose === "bank_pdf_preview"
      ) {
        throw new ValidationError(
          `Local AI adapter profile '${effective}' does not support multimodal '${params.purpose}' extraction (no silent cloud fallback)`,
          { code: "AI_LOCAL_PROFILE_INCOMPATIBLE" },
        );
      }
      return "openai_responses";
    }
    if (effective === "openai_chat_completions") {
      return "openai_chat_completions";
    }
    throw new ValidationError(
      `Local AI adapter profile '${effective || "unset"}' is incompatible with Tresorium AI protocol engine (no silent cloud fallback)`,
      { code: "AI_LOCAL_PROFILE_INCOMPATIBLE" },
    );
  }

  if (params.cloudProtocolProfile) {
    return params.cloudProtocolProfile;
  }
  return (
    resolveDefaultCloudProtocolProfile(params.cloudProvider ?? "openai") ??
    "openai_responses"
  );
}

export function resolveDefaultCloudModelForProvider(
  cloudProvider: AiCloudProvider | null,
): string {
  switch (cloudProvider) {
    case "anthropic":
      return "claude-sonnet-4-20250514";
    case "gemini":
      return "gemini-2.5-flash";
    case "openai":
    case "openai_compatible":
    case null:
      return "gpt-4.1-mini";
  }
}
