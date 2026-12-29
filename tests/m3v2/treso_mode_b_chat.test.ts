import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const ALL_22_LOCALES = [
  "en",
  "pl",
  "pt-BR",
  "cs",
  "sk",
  "hu",
  "ro",
  "uk",
  "de",
  "fr",
  "es",
  "it",
  "nl",
  "sv",
  "zh-CN",
  "zh-TW",
  "ja",
  "ko",
  "tr",
  "hi",
  "id",
  "vi",
] as const;

describe("Task 23: Shared TresoChat Mode B Controller, Ephemeral Memory Wipes & Expanded /assistant", () => {
  it("Review Focus #5: binds ephemeral chat strictly in memory and wipes synchronously on workspace/view/user/provider/revision/logout/offline/clear", async () => {
    const {
      buildHistoryPayload,
      createTresoChatStore,
      isModeBEligible,
      resolveProviderPill,
    } = await import("../../apps/web/src/treso/tresoChatStore.js");

    const store = createTresoChatStore();
    const baseScope = {
      userId: "user-1",
      workspaceId: "ws-1",
      view: "all" as const,
      aiSettingsRevision: "1",
      providerSignature: "cloud_byok:anthropic:claude-sonnet-4-20250514:true",
    };

    store.bindScope(baseScope);
    store.appendMessage({
      id: "m1",
      role: "user",
      content: "Ile wydałem w tym miesiącu?",
      createdAt: "2026-12-24T10:00:00.000Z",
    });
    store.appendMessage({
      id: "m2",
      role: "assistant",
      content: "W tym miesiącu wydatki wyniosły 1 250,00 zł.",
      createdAt: "2026-12-24T10:00:02.000Z",
    });
    expect(store.getSnapshot().messages).toHaveLength(2);

    // 1. Workspace switch wipes immediately
    store.bindScope({ ...baseScope, workspaceId: "ws-2" });
    expect(store.getSnapshot().messages).toEqual([]);

    // 2. View switch (all -> mine) wipes immediately
    store.appendMessage({
      id: "m3",
      role: "user",
      content: "Pokaż budżety",
      createdAt: "2026-12-24T10:01:00.000Z",
    });
    expect(store.getSnapshot().messages).toHaveLength(1);
    store.bindScope({ ...baseScope, workspaceId: "ws-2", view: "mine" });
    expect(store.getSnapshot().messages).toEqual([]);

    // 3. Provider / AI settings revision change wipes immediately
    store.appendMessage({
      id: "m4",
      role: "user",
      content: "Pytanie na Claude",
      createdAt: "2026-12-24T10:02:00.000Z",
    });
    store.bindScope({
      ...baseScope,
      workspaceId: "ws-2",
      view: "mine",
      aiSettingsRevision: "2",
      providerSignature: "cloud_byok:gemini:gemini-2.5-flash:true",
    });
    expect(store.getSnapshot().messages).toEqual([]);

    // 4. Logout / null scope / offline / manual clear wipes immediately
    store.appendMessage({
      id: "m5",
      role: "user",
      content: "Sekretna rozmowa",
      createdAt: "2026-12-24T10:03:00.000Z",
    });
    store.bindScope(null);
    expect(store.getSnapshot().messages).toEqual([]);

    store.bindScope(baseScope);
    store.appendMessage({
      id: "m6",
      role: "user",
      content: "Rozmowa przed wyczyszczeniem",
      createdAt: "2026-12-24T10:04:00.000Z",
    });
    store.clearConversation();
    expect(store.getSnapshot().messages).toEqual([]);

    // 5. History payload strictly enforces 12-message / 4000-char / 16000-total-char cap
    const longMessages = Array.from({ length: 16 }, (_, idx) => ({
      id: `msg-${idx}`,
      role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `Turn ${idx}: ${"x".repeat(2500)}`,
      createdAt: "2026-12-24T10:00:00.000Z",
    }));
    const bounded = buildHistoryPayload(longMessages);
    expect(bounded.length).toBeLessThanOrEqual(12);
    const totalLen = bounded.reduce((acc, m) => acc + m.content.length, 0);
    expect(totalLen).toBeLessThanOrEqual(16_000);
    for (const entry of bounded) {
      expect(["user", "assistant"]).toContain(entry.role);
      expect(entry.content.length).toBeLessThanOrEqual(4000);
      expect(Object.keys(entry).sort()).toEqual(["content", "role"]);
    }

    // 6. Mode B eligibility & provider pill resolution
    expect(
      isModeBEligible(true, {
        providerMode: "disabled",
        cloudProvider: null,
        effectiveRecipientHost: null,
        modelName: null,
        localModelName: null,
        consents: { assistant: true },
        localOperator: { available: false, host: null },
      }),
    ).toBe(false);

    expect(
      isModeBEligible(true, {
        providerMode: "cloud_byok",
        cloudProvider: "anthropic",
        effectiveRecipientHost: "api.anthropic.com",
        modelName: "claude-sonnet-4-20250514",
        localModelName: null,
        consents: { assistant: false },
        localOperator: { available: false, host: null },
      }),
    ).toBe(false);

    expect(
      isModeBEligible(true, {
        providerMode: "cloud_byok",
        cloudProvider: "anthropic",
        effectiveRecipientHost: "api.anthropic.com",
        modelName: "claude-sonnet-4-20250514",
        localModelName: null,
        consents: { assistant: true },
        localOperator: { available: false, host: null },
      }),
    ).toBe(true);

    expect(
      resolveProviderPill({
        providerMode: "cloud_byok",
        cloudProvider: "anthropic",
        effectiveRecipientHost: "api.anthropic.com",
        modelName: "claude-sonnet-4-20250514",
        localModelName: null,
        localOperator: { available: false, host: null },
      }).kind,
    ).toBe("anthropic");

    expect(
      resolveProviderPill({
        providerMode: "cloud_byok",
        cloudProvider: "openai",
        effectiveRecipientHost: "api.openai.com",
        modelName: "gpt-4.1-mini",
        localModelName: null,
        localOperator: { available: false, host: null },
      }).kind,
    ).toBe("openai");

    expect(
      resolveProviderPill({
        providerMode: "cloud_byok",
        cloudProvider: "gemini",
        effectiveRecipientHost: "generativelanguage.googleapis.com",
        modelName: "gemini-2.5-flash",
        localModelName: null,
        localOperator: { available: false, host: null },
      }).kind,
    ).toBe("gemini");

    expect(
      resolveProviderPill({
        providerMode: "local_operator",
        cloudProvider: null,
        effectiveRecipientHost: "localhost",
        modelName: null,
        localModelName: "llama3.2",
        localOperator: { available: true, host: "localhost" },
      }).kind,
    ).toBe("local_operator");
  });

  it("wires zero-storage TresoChat Mode B into both TresoDrawer and expanded /assistant without SKILL.md jargon or inline style attributes", () => {
    const storeSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/tresoChatStore.ts"),
      "utf8",
    );
    const hookSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/useTresoChat.ts"),
      "utf8",
    );
    const chatSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/TresoChat.tsx"),
      "utf8",
    );
    const drawerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/TresoDrawer.tsx"),
      "utf8",
    );
    const assistantSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Assistant.tsx"),
      "utf8",
    );

    // ZERO web storage writes anywhere in Treso Mode B stack
    for (const [label, src] of [
      ["tresoChatStore.ts", storeSrc],
      ["useTresoChat.ts", hookSrc],
      ["TresoChat.tsx", chatSrc],
      ["TresoDrawer.tsx", drawerSrc],
    ] as const) {
      expect(src, `${label} must never touch localStorage`).not.toContain(
        "localStorage",
      );
      expect(src, `${label} must never touch sessionStorage`).not.toContain(
        "sessionStorage",
      );
      expect(src, `${label} must never use inline style={{`).not.toContain(
        "style={{",
      );
    }

    // Hook subscribes to session clear, user change, and offline event
    expect(hookSrc).toContain("subscribeSessionClear");
    expect(hookSrc).toContain("subscribeSessionUserChange");
    expect(hookSrc).toContain('"offline"');
    expect(hookSrc).toContain("/api/v1/ai/settings/revoke-consent");

    // TresoChat renders provider pill, Privacy Shield with 1-click Disable AI + TechNote,
    // screen context chip, human topic chips, thinking stages, collapsible citations, clear chat
    expect(chatSrc).toContain("treso-provider-pill");
    expect(chatSrc).toContain("treso-privacy-shield-btn");
    expect(chatSrc).toContain("treso-privacy-shield-sheet");
    expect(chatSrc).toContain("treso-disable-ai-btn");
    expect(chatSrc).toContain("TechNote");
    expect(chatSrc).toContain("treso-context-chip");
    expect(chatSrc).toContain("treso-thinking-stage");
    expect(chatSrc).toContain("treso-tool-citations");
    expect(chatSrc).toContain("treso-clear-chat-btn");
    expect(chatSrc).toContain("skill-chip-");
    expect(chatSrc).not.toContain("SKILL.md");

    // Drawer auto-upgrades to Mode B while keeping Mode A guide tab reachable
    expect(drawerSrc).toContain("TresoChat");
    expect(drawerSrc).toContain("treso-tab-chat");
    expect(drawerSrc).toContain("treso-tab-guide");
    expect(drawerSrc).toContain("isModeBEligible");

    // Assistant.tsx delegates conversational UX to shared TresoChat while preserving /assistant surface
    expect(assistantSrc).toContain("TresoChat");
    expect(assistantSrc).toContain('data-testid="assistant-page"');
    expect(assistantSrc).toContain('data-testid="assistant-mcp-card"');
    expect(assistantSrc).toContain('data-testid="assistant-proposals-card"');
  });

  it("synchronizes all new Treso Mode B chat translation keys across all 22 locales", () => {
    const requiredKeys = [
      "modeBBadge",
      "modeBSubtitle",
      "tabChat",
      "tabGuide",
      "expandFullView",
      "clearConversation",
      "privacyShieldButton",
      "privacyShieldTitle",
      "privacyShieldRecipient",
      "privacyShieldScope",
      "privacyShieldEphemeralNote",
      "privacyShieldDisableAi",
      "privacyShieldDisablingAi",
      "privacyShieldTechSummary",
      "privacyShieldTechBody",
      "contextScreenLabel",
      "topicsHeading",
      "topicsShowAll",
      "topicsShowLess",
      "emptyGreetingTitle",
      "emptyGreetingBody",
      "composerPlaceholder",
      "sendButton",
      "citationsSummary",
      "inFlightError",
      "offlineClearedNotice",
    ] as const;

    for (const locale of ALL_22_LOCALES) {
      const jsonPath = path.join(
        REPO_ROOT,
        `apps/web/src/locales/${locale}/ai.json`,
      );
      const parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as {
        tresoChat?: Record<string, unknown>;
      };
      expect(parsed.tresoChat, `Missing tresoChat section in ${locale}/ai.json`).toBeDefined();
      for (const key of requiredKeys) {
        const val = parsed.tresoChat?.[key];
        expect(
          typeof val === "string" && val.trim().length > 0,
          `Missing tresoChat.${key} in ${locale}/ai.json`,
        ).toBe(true);
      }
      const pills = parsed.tresoChat?.providerPills as
        | Record<string, string>
        | undefined;
      for (const pillKey of [
        "anthropic",
        "openai",
        "gemini",
        "openai_compatible",
        "local_operator",
      ]) {
        expect(
          typeof pills?.[pillKey] === "string" && pills[pillKey]!.trim().length > 0,
          `Missing tresoChat.providerPills.${pillKey} in ${locale}/ai.json`,
        ).toBe(true);
      }
      const stages = parsed.tresoChat?.thinkingStages as
        | Record<string, string>
        | undefined;
      for (const stageKey of ["stage1", "stage2", "stage3"]) {
        expect(
          typeof stages?.[stageKey] === "string" &&
            stages[stageKey]!.trim().length > 0,
          `Missing tresoChat.thinkingStages.${stageKey} in ${locale}/ai.json`,
        ).toBe(true);
      }
    }
  });
});
