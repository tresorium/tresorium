import { maskCardSecretsInImportedText, ValidationError } from "@tresorium/core";
import {
  type AiAssistantTurnRequest,
  type AiCodecWireRequest,
  type AiParsedAssistantTurn,
  type AiProtocolCodec,
  type AiStructuredRequest,
  type AiToolCall,
  parseStrictStructuredJsonText,
  parseToolCallArgsAsObject,
} from "./types.js";

export const PINNED_ANTHROPIC_VERSION = "2023-06-01" as const;
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;

function buildAnthropicMediaBlock(
  attachment: NonNullable<AiStructuredRequest["attachment"]>,
): Record<string, unknown> {
  if (attachment.mimeType === "application/pdf") {
    return {
      type: "document",
      source: {
        type: "base64",
        media_type: "application/pdf",
        data: attachment.base64Data,
      },
    };
  }
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: "image/webp",
      data: attachment.base64Data,
    },
  };
}

export const anthropicMessagesCodec: AiProtocolCodec = {
  profile: "anthropic_messages",
  supportsPdfOcr: true,
  supportsImageOcr: true,

  buildStructuredRequest(input: AiStructuredRequest): AiCodecWireRequest {
    const content: Array<Record<string, unknown>> = [];
    if (input.attachment) {
      content.push(buildAnthropicMediaBlock(input.attachment));
    }
    content.push({ type: "text", text: input.promptText });

    // Strictly zero tools for document/category extraction; native JSON Schema output_config
    return {
      pathSuffix: "/messages",
      extraHeaders: {
        "anthropic-version": PINNED_ANTHROPIC_VERSION,
      },
      body: {
        model: input.model,
        max_tokens: DEFAULT_ANTHROPIC_MAX_TOKENS,
        system: input.instructions,
        messages: [
          {
            role: "user",
            content,
          },
        ],
        output_config: {
          format: {
            type: "json_schema",
            schema: input.jsonSchema,
          },
        },
      },
    };
  },

  parseStructuredResponse(raw: unknown): unknown {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ValidationError(
        "AI response is not a valid Anthropic Messages object",
        { code: "AI_EXTRACTION_INVALID" },
      );
    }
    const obj = raw as Record<string, unknown>;
    if (obj.type === "error") {
      throw new ValidationError("Anthropic API returned an error response", {
        code: "AI_EXTRACTION_INVALID",
      });
    }
    if (obj.type !== "message" || !Array.isArray(obj.content)) {
      throw new ValidationError(
        "AI response does not conform to Anthropic Messages format",
        { code: "AI_EXTRACTION_INVALID" },
      );
    }

    const texts: string[] = [];
    for (const block of obj.content) {
      if (!block || typeof block !== "object") continue;
      const rec = block as Record<string, unknown>;
      if (rec.type === "thinking") {
        continue;
      }
      if (rec.type === "tool_use") {
        throw new ValidationError(
          "Unexpected Anthropic tool_use block rejected during structured extraction",
          { code: "AI_EXTRACTION_INVALID" },
        );
      }
      if (rec.type === "text" && typeof rec.text === "string") {
        texts.push(rec.text);
      }
    }

    return parseStrictStructuredJsonText(texts.join(""), {
      allowMarkdownFence: true,
    });
  },

  buildAssistantRequest(input: AiAssistantTurnRequest): AiCodecWireRequest {
    const messages: Array<{
      readonly role: "user" | "assistant";
      content: Array<Record<string, unknown>>;
    }> = [];

    const appendToRole = (
      role: "user" | "assistant",
      block: Record<string, unknown>,
    ): void => {
      const prev = messages[messages.length - 1];
      if (prev && prev.role === role) {
        prev.content.push(block);
      } else {
        messages.push({ role, content: [block] });
      }
    };

    for (const item of input.history) {
      if (item.kind === "user_text") {
        appendToRole("user", { type: "text", text: item.text });
      } else if (item.kind === "assistant_text") {
        appendToRole("assistant", { type: "text", text: item.text });
      } else if (item.kind === "assistant_tool_calls") {
        const blocks: Array<Record<string, unknown>> = [];
        if (item.text && item.text.trim().length > 0) {
          blocks.push({ type: "text", text: item.text });
        }
        for (const call of item.calls) {
          blocks.push({
            type: "tool_use",
            id: call.callId,
            name: call.name,
            input: parseToolCallArgsAsObject(call.argumentsJson),
          });
        }
        for (const b of blocks) {
          appendToRole("assistant", b);
        }
      } else if (item.kind === "tool_result") {
        // Anthropic requires tool_result blocks inside a user turn
        appendToRole("user", {
          type: "tool_result",
          tool_use_id: item.callId,
          content: item.output,
        });
      }
    }

    const body: Record<string, unknown> = {
      model: input.model,
      max_tokens: DEFAULT_ANTHROPIC_MAX_TOKENS,
      system: input.instructions,
      messages,
    };

    if (input.tools.length > 0) {
      body.tools = input.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }));
    }

    return {
      pathSuffix: "/messages",
      extraHeaders: {
        "anthropic-version": PINNED_ANTHROPIC_VERSION,
      },
      body,
    };
  },

  parseAssistantResponse(raw: unknown): AiParsedAssistantTurn {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ValidationError(
        "AI response is not a valid Anthropic Messages object",
        { code: "AI_ASSISTANT_INVALID_RESPONSE" },
      );
    }
    const obj = raw as Record<string, unknown>;
    if (obj.type === "error" || obj.type !== "message" || !Array.isArray(obj.content)) {
      throw new ValidationError(
        "AI response does not conform to Anthropic Messages format",
        { code: "AI_ASSISTANT_INVALID_RESPONSE" },
      );
    }

    const texts: string[] = [];
    const toolCalls: AiToolCall[] = [];

    for (const block of obj.content) {
      if (!block || typeof block !== "object") continue;
      const rec = block as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string") {
        texts.push(rec.text);
      } else if (
        rec.type === "tool_use" &&
        typeof rec.id === "string" &&
        rec.id.length > 0 &&
        typeof rec.name === "string" &&
        rec.name.length > 0
      ) {
        const inputObj =
          rec.input && typeof rec.input === "object" && !Array.isArray(rec.input)
            ? rec.input
            : {};
        toolCalls.push({
          callId: rec.id,
          name: rec.name,
          argumentsJson: JSON.stringify(inputObj),
        });
      }
    }

    return {
      text: maskCardSecretsInImportedText(texts.join("\n").trim()),
      toolCalls,
    };
  },
};
