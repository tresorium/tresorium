import {
  assertNoForbiddenCardKeys,
  ValidationError,
} from "@tresorium/core";
import type { AiCloudProtocolProfile } from "../aiTransport.js";

export type AiActiveMode = "cloud_byok" | "local_operator";

export interface AiDocumentAttachment {
  readonly mimeType: "image/webp" | "application/pdf";
  readonly filename: string;
  readonly base64Data: string;
}

export interface AiToolDef {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface AiToolCall {
  readonly callId: string;
  readonly name: string;
  readonly argumentsJson: string;
}

export type AiConversationTurnItem =
  | {
      readonly kind: "user_text";
      readonly text: string;
    }
  | {
      readonly kind: "assistant_text";
      readonly text: string;
    }
  | {
      readonly kind: "assistant_tool_calls";
      readonly text?: string;
      readonly calls: readonly AiToolCall[];
    }
  | {
      readonly kind: "tool_result";
      readonly callId: string;
      readonly name: string;
      readonly output: string;
    };

export interface AiStructuredRequest {
  readonly model: string;
  readonly instructions: string;
  readonly promptText: string;
  readonly attachment?: AiDocumentAttachment;
  readonly schemaName: string;
  readonly jsonSchema: Record<string, unknown>;
  readonly providerMode: AiActiveMode;
}

export interface AiAssistantTurnRequest {
  readonly model: string;
  readonly instructions: string;
  readonly tools: readonly AiToolDef[];
  readonly history: readonly AiConversationTurnItem[];
  readonly providerMode: AiActiveMode;
}

/**
 * Pure wire payload emitted by a narrow protocol codec.
 *
 * SECURITY INVARIANT: Codecs NEVER receive raw decrypted API keys and NEVER
 * emit authentication headers (`authorization`, `x-api-key`, `x-goog-api-key`)
 * or `?key=` query parameters. Server-owned auth injection happens exclusively
 * inside `aiTransport.ts` after SSRF pinning.
 */
export interface AiCodecWireRequest {
  readonly pathSuffix: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
}

export interface AiParsedAssistantTurn {
  readonly text: string;
  readonly toolCalls: readonly AiToolCall[];
}

export interface AiProtocolCodec {
  readonly profile: AiCloudProtocolProfile;
  readonly supportsPdfOcr: boolean;
  readonly supportsImageOcr: boolean;
  buildStructuredRequest(input: AiStructuredRequest): AiCodecWireRequest;
  parseStructuredResponse(raw: unknown, providerMode: AiActiveMode): unknown;
  buildAssistantRequest(input: AiAssistantTurnRequest): AiCodecWireRequest;
  parseAssistantResponse(
    raw: unknown,
    providerMode: AiActiveMode,
  ): AiParsedAssistantTurn;
}

export function stripOptionalMarkdownJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  return fenced ? fenced[1]!.trim() : trimmed;
}

export function parseStrictStructuredJsonText(
  rawText: string,
  options: { readonly allowMarkdownFence?: boolean } = {},
): unknown {
  const cleaned = options.allowMarkdownFence
    ? stripOptionalMarkdownJsonFence(rawText)
    : rawText.trim();
  if (cleaned.length === 0) {
    throw new ValidationError("AI response contained empty structured output", {
      code: "AI_EXTRACTION_INVALID",
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new ValidationError("AI structured output is not valid JSON", {
      code: "AI_EXTRACTION_INVALID",
      cause: err,
    });
  }
  assertNoForbiddenCardKeys(parsed);
  return parsed;
}

export function parseToolCallArgsAsObject(argumentsJson: string): Record<string, unknown> {
  if (argumentsJson.trim().length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}
