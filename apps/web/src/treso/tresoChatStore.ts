import type {
  AppliedResourceKind,
  TresoProposalKind,
  TresoProposalSourceMode,
  TresoProposalStatus,
  View,
} from "@tresorium/core";
import type {
  AiCloudProvider,
  AiProviderMode,
} from "../features/aiSettingsModel.js";
import {
  registerSessionClearListener,
  registerSessionUserChangeListener,
} from "../sessionBus.js";

export interface AiSkillMetaViewDto {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly allowedTools: readonly string[];
  readonly readOnly: boolean;
}

export interface AiProposalRulePayloadViewDto {
  readonly pattern: string;
  readonly matchField: "payee" | "title" | "both";
  readonly categoryId: string;
  readonly priority: number;
  readonly scopeVisibility: "private" | "shared";
}

export interface AiProposalBudgetPayloadViewDto {
  readonly categoryId: string;
  readonly limitMinor: string;
  readonly currency: string;
  readonly month: string | null;
  readonly scopeVisibility: "private" | "shared";
}

export interface AiProposalGoalPayloadViewDto {
  readonly name: string;
  readonly targetMinor: string;
  readonly currency: string;
  readonly targetOn: string | null;
  readonly scopeVisibility: "private" | "shared";
  readonly notes: string | null;
}

export interface DeterministicImpactChipViewDto {
  readonly text: string;
  readonly sensitive: boolean;
}

export interface DeterministicImpactDiffRowViewDto {
  readonly field: string;
  readonly label: string;
  readonly before: string;
  readonly after: string;
  readonly sensitive?: boolean;
}

export interface DeterministicImpactSummaryViewDto {
  readonly headline: string;
  readonly chips: readonly string[];
  readonly chipItems?: readonly DeterministicImpactChipViewDto[];
  readonly diffRows?: readonly DeterministicImpactDiffRowViewDto[];
  readonly cautionLevel: "normal" | "caution";
}

export interface ReceiptMatchCandidateViewDto {
  readonly transactionId: string;
  readonly accountId: string;
  readonly bookedOn: string;
  readonly occurredOn: string | null;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly dayDistance: number;
  readonly allocatedMinor: string;
  readonly remainingUnallocatedMinor: string;
  readonly alreadyLinkedToDocument: boolean;
}

export interface TresoReceiptStageMeta {
  readonly thumbnailDataUrl?: string | null;
  readonly mimeType?: string | null;
  readonly originalFilename?: string | null;
  readonly candidates?: readonly ReceiptMatchCandidateViewDto[];
  readonly ocrUsed?: boolean;
  readonly ocrWarningCode?: string | null;
}

export interface AiProposalViewDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: "private" | "shared";
  readonly proposalKind: TresoProposalKind;
  readonly status: TresoProposalStatus;
  readonly title: string;
  readonly rationale: string;
  readonly affectedCount: number | null;
  readonly ruleProposal: AiProposalRulePayloadViewDto | null;
  readonly budgetProposal: AiProposalBudgetPayloadViewDto | null;
  readonly goalProposal: AiProposalGoalPayloadViewDto | null;
  readonly createdByUserId: string;
  readonly decidedByUserId: string | null;
  readonly decidedAt: string | null;
  readonly expiresAt: string;
  readonly appliedResourceId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string;
  readonly sourceMode?: TresoProposalSourceMode;
  readonly actionPayload?: Readonly<Record<string, unknown>> | null;
  readonly approvedOverrides?: Readonly<Record<string, unknown>> | null;
  readonly appliedResourceKind?: AppliedResourceKind | null;
  readonly appliedScopeId?: string | null;
  readonly appliedSummary?: Readonly<Record<string, unknown>> | null;
  readonly stagedDocumentId?: string | null;
  readonly deterministicSummary?: DeterministicImpactSummaryViewDto | null;
  readonly reviewPath?: string;
  readonly allowVisibilityOverride?: boolean;
  readonly destructiveHint?: boolean;
  readonly highImpact?: boolean;
}

export interface TresoChatScope {
  readonly sessionEpoch?: number;
  readonly userId: string;
  readonly workspaceId: string;
  readonly view: View;
  readonly aiSettingsRevision: string;
  readonly providerSignature: string;
}

export interface TresoChatBaseScope {
  readonly sessionEpoch?: number;
  readonly userId: string;
  readonly workspaceId: string;
  readonly view: View;
}

export type MessageDisclosure = "local_only" | "assistant_allowed";

export interface TresoChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly createdAt: string;
  readonly disclosure?: MessageDisclosure;
  readonly skillId?: string | null;
  readonly toolCallsUsed?: readonly string[];
  readonly proposals?: readonly AiProposalViewDto[];
  readonly failedProposalCount?: number;
  readonly modelName?: string;
  readonly providerMode?: "cloud_byok" | "local_operator";
  readonly attachmentLabel?: string | null;
}

export interface TresoChatSnapshot {
  readonly scopeKey: string | null;
  readonly conversationGen: number;
  readonly messages: readonly TresoChatMessage[];
  readonly receiptMetaByProposalId: Readonly<
    Record<string, TresoReceiptStageMeta>
  >;
  readonly selectedSkillId: string | null;
  readonly isSending: boolean;
  readonly thinkingStage: 0 | 1 | 2;
  readonly error: string | null;
  readonly notice: string | null;
  readonly celebrating: boolean;
}

export interface TresoAiSettingsSummary {
  readonly providerMode: AiProviderMode;
  readonly cloudProvider: AiCloudProvider | null;
  readonly effectiveRecipientHost: string | null;
  readonly modelName: string | null;
  readonly localModelName: string | null;
  readonly consents?: {
    readonly assistant: boolean;
    readonly receiptOcr?: boolean;
  };
  readonly localOperator: {
    readonly available: boolean;
    readonly host: string | null;
  };
}

export type TresoProviderPillKind =
  | "anthropic"
  | "openai"
  | "gemini"
  | "openai_compatible"
  | "local_operator"
  | "disabled";

export interface TresoProviderPillInfo {
  readonly kind: TresoProviderPillKind;
  readonly host: string | null;
  readonly model: string | null;
  readonly isLocal: boolean;
}

export const TRESO_MAX_HISTORY_MESSAGES = 12;
export const TRESO_MAX_HISTORY_MESSAGE_CHARS = 4000;
export const TRESO_MAX_HISTORY_TOTAL_CHARS = 16_000;

export function serializeTresoChatBaseScope(
  base: TresoChatBaseScope | null,
): string | null {
  if (!base || !base.userId || !base.workspaceId) {
    return null;
  }
  return [
    String(base.sessionEpoch ?? 0),
    base.userId,
    base.workspaceId,
    base.view,
  ].join("|");
}

export function serializeTresoChatScope(
  scope: TresoChatScope | null,
): string | null {
  const baseKey = serializeTresoChatBaseScope(scope);
  if (!scope || baseKey === null) {
    return null;
  }
  return [
    baseKey,
    scope.aiSettingsRevision,
    scope.providerSignature,
  ].join("|");
}

export function isModeBEligible(
  aiAssistantEnabled: boolean,
  settings: TresoAiSettingsSummary | null,
): boolean {
  if (!aiAssistantEnabled || !settings) {
    return false;
  }
  if (settings.providerMode === "disabled") {
    return false;
  }
  if (settings.consents?.assistant !== true) {
    return false;
  }
  if (
    settings.providerMode === "local_operator" &&
    !settings.localOperator.available
  ) {
    return false;
  }
  return true;
}

export function resolveProviderPill(
  settings: TresoAiSettingsSummary | null,
): TresoProviderPillInfo {
  if (!settings || settings.providerMode === "disabled") {
    return { kind: "disabled", host: null, model: null, isLocal: false };
  }
  if (settings.providerMode === "local_operator") {
    return {
      kind: "local_operator",
      host: settings.localOperator.host ?? settings.effectiveRecipientHost,
      model: settings.localModelName ?? null,
      isLocal: true,
    };
  }
  const cloud = settings.cloudProvider ?? "openai";
  return {
    kind: cloud,
    host: settings.effectiveRecipientHost,
    model: settings.modelName ?? null,
    isLocal: false,
  };
}

export function buildProviderSignature(
  settings: TresoAiSettingsSummary | null,
): string {
  if (!settings) return "none";
  return [
    settings.providerMode,
    settings.cloudProvider ?? "none",
    settings.effectiveRecipientHost ?? "none",
    settings.modelName ?? settings.localModelName ?? "none",
    String(Boolean(settings.consents?.assistant)),
  ].join(":");
}

export function buildHistoryPayload(
  messages: readonly TresoChatMessage[],
): Array<{ readonly role: "user" | "assistant"; readonly content: string }> {
  const candidates = messages
    .filter(
      (m) =>
        (m.role === "user" || m.role === "assistant") &&
        m.disclosure !== "local_only",
    )
    .slice(-TRESO_MAX_HISTORY_MESSAGES)
    .map((m) => ({
      role: m.role,
      content: m.content.trim().slice(0, TRESO_MAX_HISTORY_MESSAGE_CHARS),
    }))
    .filter((m) => m.content.length > 0);

  // Enforce total character budget by keeping the most recent messages
  const keptReversed: Array<{
    readonly role: "user" | "assistant";
    readonly content: string;
  }> = [];
  let totalChars = 0;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const entry = candidates[i]!;
    if (totalChars + entry.content.length > TRESO_MAX_HISTORY_TOTAL_CHARS) {
      break;
    }
    keptReversed.push(entry);
    totalChars += entry.content.length;
  }
  keptReversed.reverse();
  return keptReversed;
}

const EMPTY_SNAPSHOT: TresoChatSnapshot = Object.freeze({
  scopeKey: null,
  conversationGen: 0,
  messages: [],
  receiptMetaByProposalId: Object.freeze({}),
  selectedSkillId: null,
  isSending: false,
  thinkingStage: 0,
  error: null,
  notice: null,
  celebrating: false,
});

export interface TresoChatStore {
  getSnapshot(): TresoChatSnapshot;
  subscribe(listener: () => void): () => void;
  bindScope(scope: TresoChatScope | null): boolean;
  wipeIfNotMatchingBaseScope(base: TresoChatBaseScope | null): boolean;
  clearConversation(notice?: string | null): void;
  setSelectedSkillId(skillId: string | null): void;
  appendMessage(message: TresoChatMessage): void;
  removeMessageById(id: string): void;
  setReceiptMeta(proposalId: string, meta: TresoReceiptStageMeta): void;
  updateProposal(updated: AiProposalViewDto): void;
  setSending(sending: boolean): void;
  setThinkingStage(stage: 0 | 1 | 2): void;
  setError(error: string | null): void;
  setNotice(notice: string | null): void;
  setCelebrating(celebrating: boolean): void;
  registerInFlightAbort(controller: AbortController | null): void;
}

/**
 * Pure ephemeral in-memory conversation store for Treso Mode B.
 * Strictly RAM-only — NEVER reads or writes web storage — and wipes synchronously
 * on scope change, session clear, logout, offline transition, or explicit clear.
 */
export function createTresoChatStore(): TresoChatStore {
  let snapshot: TresoChatSnapshot = EMPTY_SNAPSHOT;
  let activeAbort: AbortController | null = null;
  const listeners = new Set<() => void>();

  const emit = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };

  const abortInFlight = (): void => {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
  };

  return {
    getSnapshot(): TresoChatSnapshot {
      return snapshot;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    bindScope(scope: TresoChatScope | null): boolean {
      const nextKey = serializeTresoChatScope(scope);
      // When binding a non-null scope identical to the current key, keep active conversation.
      if (nextKey !== null && nextKey === snapshot.scopeKey) {
        return false;
      }
      // `bindScope(null)` ALWAYS aborts in-flight requests, increments `conversationGen`,
      // and wipes messages/receipts/errors even when the prior `scopeKey` was already null.
      abortInFlight();
      snapshot = {
        scopeKey: nextKey,
        conversationGen: snapshot.conversationGen + 1,
        messages: [],
        receiptMetaByProposalId: {},
        selectedSkillId: null,
        isSending: false,
        thinkingStage: 0,
        error: null,
        notice: null,
        celebrating: false,
      };
      emit();
      return true;
    },

    wipeIfNotMatchingBaseScope(base: TresoChatBaseScope | null): boolean {
      const expectedBase = serializeTresoChatBaseScope(base);
      if (expectedBase === null) {
        return this.bindScope(null);
      }
      if (
        snapshot.scopeKey !== null &&
        snapshot.scopeKey.startsWith(`${expectedBase}|`)
      ) {
        return false;
      }
      return this.bindScope(null);
    },

    clearConversation(notice: string | null = null): void {
      abortInFlight();
      snapshot = {
        ...snapshot,
        conversationGen: snapshot.conversationGen + 1,
        messages: [],
        receiptMetaByProposalId: {},
        isSending: false,
        thinkingStage: 0,
        error: null,
        notice,
        celebrating: false,
      };
      emit();
    },

    setSelectedSkillId(skillId: string | null): void {
      if (snapshot.selectedSkillId === skillId) return;
      snapshot = { ...snapshot, selectedSkillId: skillId, error: null };
      emit();
    },

    appendMessage(message: TresoChatMessage): void {
      const normalized: TresoChatMessage = {
        ...message,
        disclosure: message.disclosure ?? "assistant_allowed",
      };
      snapshot = {
        ...snapshot,
        messages: [...snapshot.messages, normalized],
      };
      emit();
    },

    removeMessageById(id: string): void {
      const next = snapshot.messages.filter((m) => m.id !== id);
      if (next.length === snapshot.messages.length) return;
      snapshot = { ...snapshot, messages: next };
      emit();
    },

    setReceiptMeta(proposalId: string, meta: TresoReceiptStageMeta): void {
      snapshot = {
        ...snapshot,
        receiptMetaByProposalId: {
          ...snapshot.receiptMetaByProposalId,
          [proposalId]: meta,
        },
      };
      emit();
    },

    updateProposal(updated: AiProposalViewDto): void {
      let changed = false;
      const nextMessages = snapshot.messages.map((msg) => {
        if (!msg.proposals || msg.proposals.length === 0) return msg;
        let msgChanged = false;
        const nextProps = msg.proposals.map((p) => {
          if (p.id === updated.id) {
            msgChanged = true;
            return updated;
          }
          return p;
        });
        if (!msgChanged) return msg;
        changed = true;
        return { ...msg, proposals: nextProps };
      });
      if (!changed) return;
      snapshot = { ...snapshot, messages: nextMessages };
      emit();
    },

    setSending(isSending: boolean): void {
      if (snapshot.isSending === isSending) return;
      snapshot = {
        ...snapshot,
        isSending,
        thinkingStage: isSending ? 0 : snapshot.thinkingStage,
      };
      emit();
    },

    setThinkingStage(thinkingStage: 0 | 1 | 2): void {
      if (snapshot.thinkingStage === thinkingStage) return;
      snapshot = { ...snapshot, thinkingStage };
      emit();
    },

    setError(error: string | null): void {
      if (snapshot.error === error) return;
      snapshot = { ...snapshot, error };
      emit();
    },

    setNotice(notice: string | null): void {
      if (snapshot.notice === notice) return;
      snapshot = { ...snapshot, notice };
      emit();
    },

    setCelebrating(celebrating: boolean): void {
      if (snapshot.celebrating === celebrating) return;
      snapshot = { ...snapshot, celebrating };
      emit();
    },

    registerInFlightAbort(controller: AbortController | null): void {
      if (activeAbort && activeAbort !== controller) {
        activeAbort.abort();
      }
      activeAbort = controller;
    },
  };
}

export const sharedTresoChatStore: TresoChatStore = createTresoChatStore();

/**
 * Mount-independent global session lifecycle reset for `sharedTresoChatStore`.
 * Guarantees in-memory chat messages and staged receipt thumbnails wipe
 * immediately on logout, user switch, or offline transitions even when
 * `TresoDrawer` and `/assistant` are completely unmounted.
 */
registerSessionClearListener(() => {
  sharedTresoChatStore.bindScope(null);
});
registerSessionUserChangeListener(() => {
  sharedTresoChatStore.bindScope(null);
});
const maybeOfflineTarget = globalThis as {
  readonly addEventListener?: (type: string, listener: () => void) => void;
};
if (typeof maybeOfflineTarget.addEventListener === "function") {
  maybeOfflineTarget.addEventListener("offline", () => {
    sharedTresoChatStore.clearConversation(null);
  });
}
