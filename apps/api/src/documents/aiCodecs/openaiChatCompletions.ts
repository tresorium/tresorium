import { maskCardSecretsInImportedText, ValidationError } from "@tresorium/core";
import { AiTransportError } from "../aiTransport.js";
import {
  type AiActiveMode,
  type AiAssistantTurnRequest,
  type AiCodecWireRequest,
  type AiParsedAssistantTurn,
  type AiProtocolCodec,
  type AiStructuredRequest,
  type AiToolCall,
  parseStrictStructuredJsonText,
} from "./types.js";

function extractChatMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const entry of content) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string") {
        parts.push(rec.text);
      }
    }
    return parts.join("\n");
  }
  return "";
}

export const openaiChatCompletionsCodec: AiProtocolCodec = {
  profile: "openai_chat_completions",
  supportsPdfOcr: false,
  supportsImageOcr: true,

  buildStructuredRequest(input: AiStructuredRequest): AiCodecWireRequest {
    if (input.attachment?.mimeType === "application/pdf") {
      throw new AiTransportError(
        "Native PDF extraction is not supported by the Chat Completions protocol profile; use OpenAI Responses, Anthropic Claude, or Google Gemini.",
        {
          statusCode: 422,
          code: "AI_CAPABILITY_UNSUPPORTED",
        },
      );
    }

    const userContent: string | Array<Record<string, unknown>> =
      input.attachment?.mimeType === "image/webp"
        ? [
            { type: "text", text: input.promptText },
            {
              type: "image_url",
              image_url: {
                url: `data:image/webp;base64,${input.attachment.base64Data}`,
              },
            },
          ]
        : input.promptText;

    // Strictly zero tools, zero tool_choice during OCR / structured extraction
    return {
      pathSuffix: "/chat/completions",
      body: {
        model: input.model,
        messages: [
          { role: "system", content: input.instructions },
          { role: "user", content: userContent },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: input.schemaName,
            strict: true,
            schema: input.jsonSchema,
          },
        },
      },
    };
  },

  parseStructuredResponse(raw: unknown, providerMode: AiActiveMode): unknown {
    const invalidCode =
      providerMode === "local_operator"
        ? "AI_LOCAL_PROFILE_INCOMPATIBLE"
        : "AI_EXTRACTION_INVALID";

    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ValidationError(
        "AI response is not a valid Chat Completions object",
        { code: invalidCode },
      );
    }
    const obj = raw as Record<string, unknown>;
    if (obj.error !== undefined && obj.error !== null) {
      throw new ValidationError("Chat Completions upstream returned an error", {
        code: "AI_EXTRACTION_INVALID",
      });
    }
    if (!Array.isArray(obj.choices) || obj.choices.length === 0) {
      throw new ValidationError(
        "Chat Completions response did not include any choices",
        { code: invalidCode },
      );
    }

    const choice = obj.choices[0] as Record<string, unknown> | undefined;
    const message = choice?.message as Record<string, unknown> | undefined;
    if (!message || typeof message !== "object") {
      throw new ValidationError(
        "Chat Completions choice is missing message object",
        { code: invalidCode },
      );
    }
    if (typeof message.refusal === "string" && message.refusal.length > 0) {
      throw new ValidationError("AI model refused extraction request", {
        code: "AI_EXTRACTION_INVALID",
      });
    }
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      throw new ValidationError(
        "Unexpected tool_calls rejected during structured extraction",
        { code: "AI_EXTRACTION_INVALID" },
      );
    }

    const rawText = extractChatMessageText(message.content);
    return parseStrictStructuredJsonText(rawText, {
      allowMarkdownFence: true,
    });
  },

  buildAssistantRequest(input: AiAssistantTurnRequest): AiCodecWireRequest {
    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: input.instructions },
    ];

    for (const item of input.history) {
      if (item.kind === "user_text") {
        messages.push({ role: "user", content: item.text });
      } else if (item.kind === "assistant_text") {
        messages.push({ role: "assistant", content: item.text });
      } else if (item.kind === "assistant_tool_calls") {
        messages.push({
          role: "assistant",
          content: item.text && item.text.length > 0 ? item.text : null,
          tool_calls: item.calls.map((call) => ({
            id: call.callId,
            type: "function",
            function: {
              name: call.name,
              arguments: call.argumentsJson,
            },
          })),
        });
      } else if (item.kind === "tool_result") {
        messages.push({
          role: "tool",
          tool_call_id: item.callId,
          content: item.output,
        });
      }
    }

    const body: Record<string, unknown> = {
      model: input.model,
      messages,
    };

    if (input.tools.length > 0) {
      body.tools = input.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          strict: false,
        },
      }));
    }

    return {
      pathSuffix: "/chat/completions",
      body,
    };
  },

  parseAssistantResponse(
    raw: unknown,
    providerMode: AiActiveMode,
  ): AiParsedAssistantTurn {
    const invalidCode =
      providerMode === "local_operator"
        ? "AI_LOCAL_PROFILE_INCOMPATIBLE"
        : "AI_ASSISTANT_INVALID_RESPONSE";

    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ValidationError(
        "AI response is not a valid Chat Completions object",
        { code: invalidCode },
      );
    }
    const obj = raw as Record<string, unknown>;
    if (obj.error !== undefined && obj.error !== null) {
      throw new ValidationError("Chat Completions upstream returned an error", {
        code: "AI_ASSISTANT_INVALID_RESPONSE",
      });
    }
    if (!Array.isArray(obj.choices) || obj.choices.length === 0) {
      throw new ValidationError(
        "Chat Completions response did not include any choices",
        { code: invalidCode },
      );
    }

    const choice = obj.choices[0] as Record<string, unknown> | undefined;
    const message = choice?.message as Record<string, unknown> | undefined;
    if (!message || typeof message !== "object") {
      throw new ValidationError(
        "Chat Completions choice is missing message object",
        { code: invalidCode },
      );
    }

    const rawText = extractChatMessageText(message.content).trim();
    const toolCalls: AiToolCall[] = [];

    if (Array.isArray(message.tool_calls)) {
      for (const tc of message.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        const rec = tc as Record<string, unknown>;
        const fn = rec.function as Record<string, unknown> | undefined;
        if (
          typeof rec.id === "string" &&
          rec.id.length > 0 &&
          fn &&
          typeof fn.name === "string" &&
          fn.name.length > 0
        ) {
          const args =
            typeof fn.arguments === "string"
              ? fn.arguments
              : fn.arguments && typeof fn.arguments === "object"
                ? JSON.stringify(fn.arguments)
                : "{}";
          toolCalls.push({
            callId: rec.id,
            name: fn.name,
            argumentsJson: args,
          });
        }
      }
    }

    return {
      text: maskCardSecretsInImportedText(rawText),
      toolCalls,
    };
  },
};
