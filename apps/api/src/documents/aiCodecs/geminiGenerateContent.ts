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

export const GEMINI_MODEL_SLUG_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export function assertValidGeminiModelSlug(rawModel: string): string {
  if (typeof rawModel !== "string") {
    throw new ValidationError("Gemini model name must be a valid slug", {
      code: "AI_URL_FORBIDDEN",
    });
  }
  const trimmed = rawModel.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== rawModel ||
    trimmed.includes("..") ||
    !GEMINI_MODEL_SLUG_RE.test(trimmed)
  ) {
    throw new ValidationError(
      "Gemini model slug failed strict allowlist validation (/^[a-zA-Z0-9._-]{1,128}$/, no '..')",
      { code: "AI_URL_FORBIDDEN" },
    );
  }
  return trimmed;
}

export const geminiGenerateContentCodec: AiProtocolCodec = {
  profile: "gemini_generate_content",
  supportsPdfOcr: true,
  supportsImageOcr: true,

  buildStructuredRequest(input: AiStructuredRequest): AiCodecWireRequest {
    const modelSlug = assertValidGeminiModelSlug(input.model);
    const parts: Array<Record<string, unknown>> = [{ text: input.promptText }];
    if (input.attachment) {
      parts.push({
        inlineData: {
          mimeType: input.attachment.mimeType,
          data: input.attachment.base64Data,
        },
      });
    }

    // Strictly zero tools, zero ?key= query string (server injects x-goog-api-key header in aiTransport.ts)
    return {
      pathSuffix: `/models/${modelSlug}:generateContent`,
      body: {
        systemInstruction: {
          parts: [{ text: input.instructions }],
        },
        contents: [
          {
            role: "user",
            parts,
          },
        ],
        generationConfig: {
          responseMimeType: "application/json",
          responseJsonSchema: input.jsonSchema,
        },
      },
    };
  },

  parseStructuredResponse(raw: unknown): unknown {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ValidationError(
        "AI response is not a valid Gemini generateContent object",
        { code: "AI_EXTRACTION_INVALID" },
      );
    }
    const obj = raw as Record<string, unknown>;
    if (obj.error !== undefined && obj.error !== null) {
      throw new ValidationError("Gemini API returned an error response", {
        code: "AI_EXTRACTION_INVALID",
      });
    }
    if (!Array.isArray(obj.candidates) || obj.candidates.length === 0) {
      throw new ValidationError(
        "Gemini response contained no candidates",
        { code: "AI_EXTRACTION_INVALID" },
      );
    }

    const first = obj.candidates[0] as Record<string, unknown> | undefined;
    const content = first?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts) ? content.parts : [];

    const texts: string[] = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      if (rec.functionCall !== undefined) {
        throw new ValidationError(
          "Unexpected Gemini functionCall rejected during structured extraction",
          { code: "AI_EXTRACTION_INVALID" },
        );
      }
      if (typeof rec.text === "string") {
        texts.push(rec.text);
      }
    }

    return parseStrictStructuredJsonText(texts.join(""), {
      allowMarkdownFence: true,
    });
  },

  buildAssistantRequest(input: AiAssistantTurnRequest): AiCodecWireRequest {
    const modelSlug = assertValidGeminiModelSlug(input.model);
    const contents: Array<{
      readonly role: "user" | "model";
      parts: Array<Record<string, unknown>>;
    }> = [];

    const appendToRole = (
      role: "user" | "model",
      part: Record<string, unknown>,
    ): void => {
      const prev = contents[contents.length - 1];
      if (prev && prev.role === role) {
        prev.parts.push(part);
      } else {
        contents.push({ role, parts: [part] });
      }
    };

    for (const item of input.history) {
      if (item.kind === "user_text") {
        appendToRole("user", { text: item.text });
      } else if (item.kind === "assistant_text") {
        appendToRole("model", { text: item.text });
      } else if (item.kind === "assistant_tool_calls") {
        if (item.text && item.text.trim().length > 0) {
          appendToRole("model", { text: item.text });
        }
        for (const call of item.calls) {
          appendToRole("model", {
            functionCall: {
              name: call.name,
              args: parseToolCallArgsAsObject(call.argumentsJson),
            },
          });
        }
      } else if (item.kind === "tool_result") {
        appendToRole("user", {
          functionResponse: {
            name: item.name,
            response: {
              output: item.output,
            },
          },
        });
      }
    }

    const body: Record<string, unknown> = {
      systemInstruction: {
        parts: [{ text: input.instructions }],
      },
      contents,
    };

    if (input.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: input.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parametersJsonSchema: tool.parameters,
          })),
        },
      ];
    }

    return {
      pathSuffix: `/models/${modelSlug}:generateContent`,
      body,
    };
  },

  parseAssistantResponse(raw: unknown): AiParsedAssistantTurn {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ValidationError(
        "AI response is not a valid Gemini generateContent object",
        { code: "AI_ASSISTANT_INVALID_RESPONSE" },
      );
    }
    const obj = raw as Record<string, unknown>;
    if (obj.error !== undefined && obj.error !== null) {
      throw new ValidationError("Gemini API returned an error response", {
        code: "AI_ASSISTANT_INVALID_RESPONSE",
      });
    }
    if (!Array.isArray(obj.candidates) || obj.candidates.length === 0) {
      throw new ValidationError(
        "Gemini response contained no candidates",
        { code: "AI_ASSISTANT_INVALID_RESPONSE" },
      );
    }

    const first = obj.candidates[0] as Record<string, unknown> | undefined;
    const content = first?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts) ? content.parts : [];

    const texts: string[] = [];
    const toolCalls: AiToolCall[] = [];
    let callCounter = 0;

    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      if (typeof rec.text === "string") {
        texts.push(rec.text);
      } else if (
        rec.functionCall &&
        typeof rec.functionCall === "object" &&
        !Array.isArray(rec.functionCall)
      ) {
        const fc = rec.functionCall as Record<string, unknown>;
        if (typeof fc.name === "string" && fc.name.length > 0) {
          callCounter += 1;
          const callId =
            typeof fc.id === "string" && fc.id.length > 0
              ? fc.id
              : `gemini_call_${callCounter}_${fc.name}`;
          const argsObj =
            fc.args && typeof fc.args === "object" && !Array.isArray(fc.args)
              ? fc.args
              : {};
          toolCalls.push({
            callId,
            name: fc.name,
            argumentsJson: JSON.stringify(argsObj),
          });
        }
      }
    }

    return {
      text: maskCardSecretsInImportedText(texts.join("\n").trim()),
      toolCalls,
    };
  },
};
