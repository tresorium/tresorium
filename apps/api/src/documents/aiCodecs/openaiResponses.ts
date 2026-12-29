import { maskCardSecretsInImportedText, ValidationError } from "@tresorium/core";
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

function buildResponsesMediaPart(
  attachment: NonNullable<AiStructuredRequest["attachment"]>,
): Record<string, unknown> {
  if (attachment.mimeType === "application/pdf") {
    return {
      type: "input_file",
      filename: attachment.filename,
      file_data: `data:application/pdf;base64,${attachment.base64Data}`,
      detail: "auto",
    };
  }
  return {
    type: "input_image",
    detail: "auto",
    image_url: `data:image/webp;base64,${attachment.base64Data}`,
  };
}

export const openaiResponsesCodec: AiProtocolCodec = {
  profile: "openai_responses",
  supportsPdfOcr: true,
  supportsImageOcr: true,

  buildStructuredRequest(input: AiStructuredRequest): AiCodecWireRequest {
    const content: Array<Record<string, unknown>> = [
      { type: "input_text", text: input.promptText },
    ];
    if (input.attachment) {
      content.push(buildResponsesMediaPart(input.attachment));
    }

    // Strictly Responses API: store=false, zero tools, zero tool_choice, strict JSON Schema
    return {
      pathSuffix: "/responses",
      body: {
        model: input.model,
        store: false,
        instructions: input.instructions,
        input: [
          {
            role: "user",
            content,
          },
        ],
        text: {
          format: {
            type: "json_schema",
            name: input.schemaName,
            strict: true,
            schema: input.jsonSchema,
          },
        },
      },
    };
  },

  parseStructuredResponse(raw: unknown, providerMode: AiActiveMode): unknown {
    const invalidEnvelopeCode =
      providerMode === "local_operator"
        ? "AI_LOCAL_PROFILE_INCOMPATIBLE"
        : "AI_EXTRACTION_INVALID";

    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ValidationError(
        "AI response is not a valid OpenAI Responses API object",
        { code: invalidEnvelopeCode },
      );
    }

    const obj = raw as Record<string, unknown>;
    if (obj.object !== "response" || !Array.isArray(obj.output)) {
      throw new ValidationError(
        "AI response does not conform to OpenAI Responses API format (missing object='response' or output array)",
        { code: invalidEnvelopeCode },
      );
    }

    if (obj.error !== null && obj.error !== undefined) {
      throw new ValidationError("AI model returned an error response", {
        code: "AI_EXTRACTION_INVALID",
      });
    }

    if (obj.status !== undefined && obj.status !== "completed") {
      throw new ValidationError(
        `AI response did not complete cleanly (status=${String(obj.status)})`,
        { code: "AI_EXTRACTION_INVALID" },
      );
    }

    const extractedTexts: string[] = [];
    for (const item of obj.output) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (rec.type === "reasoning") {
        continue;
      }
      if (rec.type !== "message") {
        throw new ValidationError(
          `Unexpected non-message AI output item '${String(rec.type)}' rejected`,
          { code: "AI_EXTRACTION_INVALID" },
        );
      }
      if (Array.isArray(rec.content)) {
        for (const part of rec.content) {
          if (!part || typeof part !== "object") continue;
          const partRec = part as Record<string, unknown>;
          if (partRec.type === "refusal") {
            throw new ValidationError("AI model refused extraction request", {
              code: "AI_EXTRACTION_INVALID",
            });
          }
          if (partRec.type === "output_text" && typeof partRec.text === "string") {
            extractedTexts.push(partRec.text);
          }
        }
      }
    }

    const rawText =
      typeof obj.output_text === "string" && obj.output_text.trim().length > 0
        ? obj.output_text.trim()
        : extractedTexts.join("").trim();

    return parseStrictStructuredJsonText(rawText, { allowMarkdownFence: false });
  },

  buildAssistantRequest(input: AiAssistantTurnRequest): AiCodecWireRequest {
    const wireInput: Array<Record<string, unknown>> = [];
    for (const item of input.history) {
      if (item.kind === "user_text") {
        wireInput.push({
          role: "user",
          content: item.text,
        });
      } else if (item.kind === "assistant_text") {
        wireInput.push({
          role: "assistant",
          content: item.text,
        });
      } else if (item.kind === "assistant_tool_calls") {
        for (const call of item.calls) {
          wireInput.push({
            type: "function_call",
            call_id: call.callId,
            name: call.name,
            arguments: call.argumentsJson,
          });
        }
      } else if (item.kind === "tool_result") {
        wireInput.push({
          type: "function_call_output",
          call_id: item.callId,
          output: item.output,
        });
      }
    }

    return {
      pathSuffix: "/responses",
      body: {
        model: input.model,
        store: false,
        instructions: input.instructions,
        tools: input.tools.map((tool) => ({
          type: "function",
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          strict: false,
        })),
        input: wireInput,
      },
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
        "AI response is not a valid OpenAI Responses API object",
        { code: invalidCode },
      );
    }
    const obj = raw as Record<string, unknown>;
    if (obj.object !== "response" || !Array.isArray(obj.output)) {
      throw new ValidationError(
        "AI response does not conform to OpenAI Responses API format",
        { code: invalidCode },
      );
    }
    if (obj.error !== null && obj.error !== undefined) {
      throw new ValidationError("AI model returned an error response", {
        code: "AI_ASSISTANT_INVALID_RESPONSE",
      });
    }

    const texts: string[] = [];
    const toolCalls: AiToolCall[] = [];

    for (const item of obj.output) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (rec.type === "function_call") {
        if (
          typeof rec.call_id === "string" &&
          rec.call_id.length > 0 &&
          typeof rec.name === "string" &&
          rec.name.length > 0
        ) {
          toolCalls.push({
            callId: rec.call_id,
            name: rec.name,
            argumentsJson:
              typeof rec.arguments === "string" ? rec.arguments : "{}",
          });
        }
        continue;
      }
      if (rec.type === "message" && Array.isArray(rec.content)) {
        for (const part of rec.content) {
          if (!part || typeof part !== "object") continue;
          const p = part as Record<string, unknown>;
          if (p.type === "output_text" && typeof p.text === "string") {
            texts.push(p.text);
          }
        }
      }
    }

    const rawText =
      texts.length > 0
        ? texts.join("\n").trim()
        : typeof obj.output_text === "string"
          ? obj.output_text.trim()
          : "";

    return {
      text: maskCardSecretsInImportedText(rawText),
      toolCalls,
    };
  },
};
