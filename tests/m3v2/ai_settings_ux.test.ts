import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AI_PROVIDER_CARDS,
  computeRecipientChangeState,
  derivePreviewRecipientHost,
  doesSelectionSupportBankPdf,
  resolveDefaultModelForSelection,
  resolveProtocolProfileForSelection,
} from "../../apps/web/src/features/aiSettingsModel.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("Task 20 · Friendly 3-Step Multi-Provider AI Settings UX", () => {
  it("defines all 5 provider cards (Anthropic, OpenAI, Gemini, OpenRouter/Custom, Local Ollama) with pinned hosts & plain-language defaults", () => {
    const ids = AI_PROVIDER_CARDS.map((c) => c.id);
    expect(ids).toEqual([
      "anthropic",
      "openai",
      "gemini",
      "openai_compatible",
      "local_operator",
    ]);

    expect(
      derivePreviewRecipientHost("cloud_byok", "anthropic", "", {
        available: false,
        host: null,
        protocolProfile: null,
      }),
    ).toBe("api.anthropic.com");
    expect(
      derivePreviewRecipientHost("cloud_byok", "gemini", "", {
        available: false,
        host: null,
        protocolProfile: null,
      }),
    ).toBe("generativelanguage.googleapis.com");
    expect(
      derivePreviewRecipientHost("cloud_byok", "openai", "", {
        available: false,
        host: null,
        protocolProfile: null,
      }),
    ).toBe("api.openai.com");
    expect(
      derivePreviewRecipientHost(
        "cloud_byok",
        "openai_compatible",
        "https://openrouter.ai/api/v1",
        { available: false, host: null, protocolProfile: null },
      ),
    ).toBe("openrouter.ai");
    expect(
      derivePreviewRecipientHost("local_operator", "openai", "", {
        available: true,
        host: "127.0.0.1:11434",
        protocolProfile: "openai_chat_completions",
      }),
    ).toBe("127.0.0.1:11434");

    expect(resolveDefaultModelForSelection("cloud_byok", "anthropic")).toContain(
      "claude",
    );
    expect(resolveDefaultModelForSelection("cloud_byok", "gemini")).toContain(
      "gemini",
    );
    expect(resolveDefaultModelForSelection("cloud_byok", "openai")).toContain(
      "gpt",
    );
    expect(
      resolveProtocolProfileForSelection("anthropic", null),
    ).toBe("anthropic_messages");
    expect(
      resolveProtocolProfileForSelection("gemini", null),
    ).toBe("gemini_generate_content");
  });

  it("detects cloud recipient swaps accurately so UI prompts for fresh BYOK key + atomic confirmation", () => {
    // Switching OpenAI -> Anthropic when a key is already stored requires rotation + confirmation
    const swapProvider = computeRecipientChangeState({
      savedProviderMode: "cloud_byok",
      savedCloudProvider: "openai",
      savedCloudBaseUrl: null,
      savedHasApiKey: true,
      nextProviderMode: "cloud_byok",
      nextCloudProvider: "anthropic",
      nextCloudBaseUrl: "",
    });
    expect(swapProvider.recipientChanged).toBe(true);
    expect(swapProvider.requiresKeyRotation).toBe(true);
    expect(swapProvider.previousHost).toBe("api.openai.com");
    expect(swapProvider.nextHost).toBe("api.anthropic.com");

    // Switching OpenRouter host A -> host B requires rotation + confirmation
    const swapHost = computeRecipientChangeState({
      savedProviderMode: "cloud_byok",
      savedCloudProvider: "openai_compatible",
      savedCloudBaseUrl: "https://host-a.example.test/v1",
      savedHasApiKey: true,
      nextProviderMode: "cloud_byok",
      nextCloudProvider: "openai_compatible",
      nextCloudBaseUrl: "https://host-b.example.test/v1",
    });
    expect(swapHost.recipientChanged).toBe(true);
    expect(swapHost.requiresKeyRotation).toBe(true);

    // Staying on same provider/host requires NO key rotation
    const sameHost = computeRecipientChangeState({
      savedProviderMode: "cloud_byok",
      savedCloudProvider: "anthropic",
      savedCloudBaseUrl: null,
      savedHasApiKey: true,
      nextProviderMode: "cloud_byok",
      nextCloudProvider: "anthropic",
      nextCloudBaseUrl: "",
    });
    expect(sameHost.recipientChanged).toBe(false);
    expect(sameHost.requiresKeyRotation).toBe(false);

    // Switching to local_operator never requires cloud key rotation
    const toLocal = computeRecipientChangeState({
      savedProviderMode: "cloud_byok",
      savedCloudProvider: "openai",
      savedCloudBaseUrl: null,
      savedHasApiKey: true,
      nextProviderMode: "local_operator",
      nextCloudProvider: "openai",
      nextCloudBaseUrl: "",
    });
    expect(toLocal.recipientChanged).toBe(false);
    expect(toLocal.requiresKeyRotation).toBe(false);
  });

  it("disables Bank PDF preview cleanly under /chat/completions while enabling it for native Claude, OpenAI Responses, and Gemini", () => {
    expect(
      doesSelectionSupportBankPdf(
        "cloud_byok",
        "anthropic",
        "anthropic_messages",
        null,
      ),
    ).toBe(true);
    expect(
      doesSelectionSupportBankPdf(
        "cloud_byok",
        "gemini",
        "gemini_generate_content",
        null,
      ),
    ).toBe(true);
    expect(
      doesSelectionSupportBankPdf(
        "cloud_byok",
        "openai",
        "openai_responses",
        null,
      ),
    ).toBe(true);
    expect(
      doesSelectionSupportBankPdf(
        "cloud_byok",
        "openai_compatible",
        "openai_chat_completions",
        null,
      ),
    ).toBe(false);
    expect(
      doesSelectionSupportBankPdf(
        "local_operator",
        "openai",
        "openai_responses",
        "openai_chat_completions",
      ),
    ).toBe(false);
    expect(
      doesSelectionSupportBankPdf(
        "local_operator",
        "openai",
        "openai_responses",
        "openai_responses_strict",
      ),
    ).toBe(true);
  });

  it("implements 3-step layout, 5 provider cards, atomic recipient confirmation, TechNote progressive disclosure, and zero inline styles in AiSettings.tsx", () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/AiSettings.tsx"),
      "utf8",
    );

    expect(src).not.toContain("style={{");
    expect(src).toContain("ai-settings-page");
    expect(src).toContain("ai-settings-step-1");
    expect(src).toContain("ai-settings-step-2");
    expect(src).toContain("ai-settings-step-3");
    expect(src).toContain("ai-provider-cards");
    expect(src).toContain("ai-provider-card-");
    expect(src).toContain("ai-recipient-change-box");
    expect(src).toContain("ai-recipient-change-confirm");
    expect(src).toContain("ai-bank-pdf-unsupported-note");
    expect(src).toContain("ai-settings-tech-note");
    expect(src).toContain("TechNote");
    expect(src).toContain("recipientChangeConfirmed");
    expect(src).toContain("AI_KEY_ROTATION_REQUIRED");
    expect(src).toContain("AI_CAPABILITY_UNSUPPORTED");

    // Existing critical testIds preserved
    expect(src).toContain("ai-settings-recipient-host");
    expect(src).toContain("ai-byok-key-input");
    expect(src).toContain("ai-settings-save-btn");
    expect(src).toContain("ai-revoke-all-btn");
    expect(src).toContain("ai-consent-receipt-ocr");
    expect(src).toContain("ai-consent-bank-pdf-preview");
    expect(src).toContain("ai-consent-assistant");
  });
});
