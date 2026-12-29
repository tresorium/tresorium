import {
  assertNoCardSecretsInText,
  type View,
  type Visibility,
} from "@tresorium/core";
import * as React from "react";
import { useTranslation } from "react-i18next";
import type { AiSettingsViewDto } from "../features/aiSettingsModel.js";
import type { PeriodPreset } from "../features/analyticsClient.js";
import {
  subscribeSessionClear,
  subscribeSessionUserChange,
} from "../session.js";
import { sanitizeSafeImageDataUrl } from "./ActionPreviewCard.js";
import { projectAssistantContext } from "./context/contextProjection.js";
import { useTresoContextState } from "./context/TresoContext.js";
import { readBlobAsDataUrl, stageTresoReceipt } from "./proposalHandoff.js";
import {
  type AiProposalViewDto,
  type AiSkillMetaViewDto,
  buildHistoryPayload,
  buildProviderSignature,
  isModeBEligible,
  type MessageDisclosure,
  resolveProviderPill,
  sharedTresoChatStore,
  type TresoChatMessage,
  type TresoProviderPillInfo,
  type TresoReceiptStageMeta,
} from "./tresoChatStore.js";

export interface UseTresoChatParams {
  readonly userId: string;
  readonly workspaceId: string;
  readonly view: View;
  readonly screenId: string;
  readonly subTab?: string | null;
  readonly periodPreset?: PeriodPreset;
  readonly aiAssistantEnabled: boolean;
  readonly active?: boolean;
  readonly externalAiSettings?: AiSettingsViewDto | null;
  readonly externalSkills?: readonly AiSkillMetaViewDto[];
  readonly externalCanWrite?: boolean;
  readonly externalCategories?: ReadonlyMap<string, string>;
  readonly onProposalsCreated?: (proposals: readonly AiProposalViewDto[]) => void;
  readonly onAiSettingsChanged?: (settings: AiSettingsViewDto) => void;
}

export interface SendMessageOptions {
  readonly stagedDocumentId?: string | null;
  readonly skipUserEcho?: boolean;
}

export interface AttachReceiptInChatParams {
  readonly file: File;
  readonly prompt?: string;
  readonly visibility?: Visibility;
  readonly noAi?: boolean;
  readonly previewDataUrl?: string | null;
}

export interface UseTresoChatResult {
  readonly messages: readonly TresoChatMessage[];
  readonly receiptMetaByProposalId: Readonly<
    Record<string, TresoReceiptStageMeta>
  >;
  readonly selectedSkillId: string | null;
  readonly isSending: boolean;
  readonly isStagingReceipt: boolean;
  readonly thinkingStage: 0 | 1 | 2;
  readonly error: string | null;
  readonly notice: string | null;
  readonly celebrating: boolean;
  readonly aiSettings: AiSettingsViewDto | null;
  readonly skills: readonly AiSkillMetaViewDto[];
  readonly categoryNameById: ReadonlyMap<string, string>;
  readonly canWrite: boolean;
  readonly loadingMeta: boolean;
  readonly modeBEligible: boolean;
  readonly providerPill: TresoProviderPillInfo;
  readonly disablingAi: boolean;
  readonly selectSkill: (skillId: string | null) => void;
  readonly sendMessage: (
    rawPrompt: string,
    overrideSkillId?: string | null,
    options?: SendMessageOptions,
  ) => Promise<boolean>;
  readonly attachReceiptInChat: (
    params: AttachReceiptInChatParams,
  ) => Promise<boolean>;
  readonly clearConversation: () => void;
  readonly disableAiOneClick: () => Promise<boolean>;
  readonly updateProposalInChat: (updated: AiProposalViewDto) => void;
  readonly triggerCelebration: () => void;
  readonly reloadMeta: () => Promise<void>;
}

interface AssistantQueryResultDto {
  readonly answer: string;
  readonly skillId: string | null;
  readonly providerMode: "cloud_byok" | "local_operator";
  readonly modelName: string;
  readonly view: View;
  readonly toolCallsUsed: readonly string[];
  readonly proposalsCreated: readonly AiProposalViewDto[];
  readonly failedProposalCount?: number;
}

function createEphemeralId(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function fetchCsrfToken(signal?: AbortSignal): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw new Error("CSRF_FETCH_FAILED");
  }
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) {
    throw new Error("CSRF_MISSING");
  }
  return data.csrfToken;
}

async function parseApiErrorCode(res: Response): Promise<string | null> {
  try {
    const json = (await res.json()) as { code?: unknown; error?: unknown };
    if (typeof json.code === "string" && json.code.length > 0) return json.code;
    if (typeof json.error === "string" && json.error.length > 0) return json.error;
    return null;
  } catch {
    return null;
  }
}

export function shouldFollowUpReceiptWithAssistant(params: {
  readonly prompt: string;
  readonly modeBEligible: boolean;
  readonly noAi: boolean;
}): boolean {
  return (
    params.prompt.trim().length > 0 && params.modeBEligible && !params.noAi
  );
}

export async function runChatReceiptAttachment(params: {
  readonly file: File;
  readonly prompt?: string;
  readonly view: View;
  readonly visibility?: Visibility;
  readonly noAi?: boolean;
  readonly previewDataUrl?: string | null;
  readonly modeBEligible: boolean;
  readonly store?: typeof sharedTresoChatStore;
  readonly expectedScopeKey?: string | null;
  readonly expectedConversationGen?: number;
  readonly t: (key: string, opts?: Record<string, unknown>) => string;
  readonly sendMessage: (
    rawPrompt: string,
    overrideSkillId?: string | null,
    options?: SendMessageOptions,
  ) => Promise<boolean>;
  readonly onProposalsCreated?: (proposals: readonly AiProposalViewDto[]) => void;
  readonly fetchFn?: typeof fetch;
}): Promise<boolean> {
  const store = params.store ?? sharedTresoChatStore;
  const trimmedPrompt = (params.prompt ?? "").trim();
  const noAi = params.noAi === true;

  // Capture conversation generation & scope key BEFORE any async thumbnail read or upload
  const snapBefore = store.getSnapshot();
  const boundKeyBefore =
    params.expectedScopeKey !== undefined
      ? params.expectedScopeKey
      : snapBefore.scopeKey;
  const genBefore =
    params.expectedConversationGen !== undefined
      ? params.expectedConversationGen
      : snapBefore.conversationGen;

  const isSameGen = (): boolean => {
    const snap = store.getSnapshot();
    return snap.scopeKey === boundKeyBefore && snap.conversationGen === genBefore;
  };

  if (trimmedPrompt.length > 0) {
    try {
      assertNoCardSecretsInText(trimmedPrompt, "prompt");
    } catch {
      store.setError(params.t("assistant.errors.cardSecretForbidden"));
      return false;
    }
  }

  store.setError(null);
  store.setNotice(null);

  let safeThumb = sanitizeSafeImageDataUrl(params.previewDataUrl);
  const isPdf =
    params.file.type.toLowerCase().includes("pdf") ||
    params.file.name.toLowerCase().endsWith(".pdf");
  if (
    !safeThumb &&
    !isPdf &&
    params.file.type.toLowerCase().startsWith("image/")
  ) {
    try {
      safeThumb = sanitizeSafeImageDataUrl(await readBlobAsDataUrl(params.file));
    } catch {
      safeThumb = null;
    }
  }

  if (!isSameGen()) {
    return false;
  }

  const stageRes = await stageTresoReceipt({
    file: params.file,
    view: params.view,
    visibility: params.visibility,
    noAi,
    aiPolicy: noAi ? "local_only" : "allow_ocr",
    ...(params.fetchFn ? { fetchFn: params.fetchFn } : {}),
  });

  if (!isSameGen()) {
    return false;
  }

  if (!stageRes.ok) {
    if (stageRes.errorCode === "MODULE_DISABLED") {
      store.setError(params.t("tresoWorkbench.receiptsDisabledNotice"));
    } else if (stageRes.errorCode === "CARD_SECRET_FORBIDDEN") {
      store.setError(params.t("assistant.errors.cardSecretForbidden"));
    } else if (stageRes.errorCode === "DOCUMENT_TOO_LARGE") {
      store.setError(params.t("tresoWorkbench.errors.fileTooLarge"));
    } else if (stageRes.errorCode === "FORBIDDEN") {
      store.setError(params.t("assistant.errors.forbidden"));
    } else {
      store.setError(params.t("tresoWorkbench.errors.generic"));
    }
    return false;
  }

  const staged = stageRes.data;
  store.setReceiptMeta(staged.proposal.id, {
    thumbnailDataUrl: safeThumb,
    mimeType: staged.document?.mimeType ?? params.file.type ?? null,
    originalFilename:
      staged.document?.originalFilename ?? params.file.name ?? null,
    candidates: staged.candidates ?? [],
    ocrUsed: staged.ocrUsed,
    ocrWarningCode: staged.ocrWarningCode,
  });

  const messageDisclosure: MessageDisclosure = noAi
    ? "local_only"
    : "assistant_allowed";

  store.appendMessage({
    id: createEphemeralId("treso-user"),
    role: "user",
    content:
      trimmedPrompt.length > 0
        ? trimmedPrompt
        : params.t("tresoChat.receiptAttachedUserMessage", {
            filename: params.file.name || params.t("pickers.untitledDocument"),
          }),
    createdAt: new Date().toISOString(),
    disclosure: messageDisclosure,
    attachmentLabel: params.file.name || params.t("pickers.untitledDocument"),
  });

  store.appendMessage({
    id: createEphemeralId("treso-receipt"),
    role: "assistant",
    content: params.t("tresoChat.receiptStagedAssistantMessage"),
    createdAt: new Date().toISOString(),
    disclosure: messageDisclosure,
    proposals: [staged.proposal],
  });

  params.onProposalsCreated?.([staged.proposal]);

  // Combined Photo + Prompt flow in Mode B: strictly skipped when "Bez AI" (noAi: true) is active!
  if (
    shouldFollowUpReceiptWithAssistant({
      prompt: trimmedPrompt,
      modeBEligible: params.modeBEligible,
      noAi,
    })
  ) {
    await params.sendMessage(trimmedPrompt, undefined, {
      stagedDocumentId: staged.stagedDocumentId,
      skipUserEcho: true,
    });
  }

  return true;
}

export function useTresoChat({
  userId,
  workspaceId,
  view,
  screenId,
  subTab,
  periodPreset,
  aiAssistantEnabled,
  active = true,
  externalAiSettings,
  externalSkills,
  externalCanWrite,
  externalCategories,
  onProposalsCreated,
  onAiSettingsChanged,
}: UseTresoChatParams): UseTresoChatResult {
  const { t } = useTranslation();
  const tresoCtx = useTresoContextState();
  const sessionEpoch = tresoCtx.identity.sessionEpoch;

  const snapshot = React.useSyncExternalStore(
    sharedTresoChatStore.subscribe,
    sharedTresoChatStore.getSnapshot,
    sharedTresoChatStore.getSnapshot,
  );

  const [fetchedSettings, setFetchedSettings] =
    React.useState<AiSettingsViewDto | null>(null);
  const [fetchedSkills, setFetchedSkills] = React.useState<
    readonly AiSkillMetaViewDto[]
  >([]);
  const [fetchedCategories, setFetchedCategories] = React.useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  const [fetchedCanWrite, setFetchedCanWrite] = React.useState<boolean>(false);
  const [loadingMeta, setLoadingMeta] = React.useState<boolean>(false);
  const [disablingAi, setDisablingAi] = React.useState<boolean>(false);
  const [isStagingReceipt, setIsStagingReceipt] = React.useState<boolean>(false);

  const metaSeqRef = React.useRef(0);
  const metaAbortRef = React.useRef<AbortController | null>(null);
  const celebrationTimerRef = React.useRef<number | null>(null);

  const aiSettings =
    externalAiSettings !== undefined ? externalAiSettings : fetchedSettings;
  const skills = externalSkills !== undefined ? externalSkills : fetchedSkills;
  const categoryNameById =
    externalCategories !== undefined ? externalCategories : fetchedCategories;
  const canWrite =
    externalCanWrite !== undefined
      ? externalCanWrite
      : (aiSettings?.canWrite ?? fetchedCanWrite);

  const modeBEligible = isModeBEligible(aiAssistantEnabled, aiSettings);
  const providerPill = React.useMemo(
    () => resolveProviderPill(aiSettings),
    [aiSettings],
  );
  const aiSettingsRevision = aiSettings?.revision ?? null;
  const providerSignature = React.useMemo(
    () => buildProviderSignature(aiSettings),
    [aiSettings],
  );

  // Single authoritative owner of non-null `scopeKey` binding:
  // binds strictly to (sessionEpoch, userId, workspaceId, view, aiSettingsRevision, providerSignature).
  // Any switch or revocation wipes in-memory messages immediately.
  React.useEffect(() => {
    if (!userId || !workspaceId) {
      sharedTresoChatStore.bindScope(null);
      return;
    }
    if (aiSettingsRevision === null) {
      return;
    }
    if (!modeBEligible) {
      sharedTresoChatStore.bindScope(null);
      return;
    }
    sharedTresoChatStore.bindScope({
      sessionEpoch,
      userId,
      workspaceId,
      view,
      aiSettingsRevision,
      providerSignature,
    });
  }, [
    sessionEpoch,
    userId,
    workspaceId,
    view,
    aiSettingsRevision,
    providerSignature,
    modeBEligible,
  ]);

  // Wipe immediately on logout/lock, user switch, or browser offline transition
  React.useEffect(() => {
    const unsubClear = subscribeSessionClear(() => {
      sharedTresoChatStore.bindScope(null);
      setFetchedSettings(null);
      setFetchedSkills([]);
      setFetchedCategories(new Map());
      setFetchedCanWrite(false);
    });
    const unsubUser = subscribeSessionUserChange(() => {
      sharedTresoChatStore.bindScope(null);
    });
    const onOffline = () => {
      sharedTresoChatStore.clearConversation(
        t("tresoChat.offlineClearedNotice"),
      );
    };
    if (typeof window !== "undefined") {
      window.addEventListener("offline", onOffline);
    }
    return () => {
      unsubClear();
      unsubUser();
      if (typeof window !== "undefined") {
        window.removeEventListener("offline", onOffline);
      }
    };
  }, [t]);

  // Staged thinking indicator progression while request is in flight
  React.useEffect(() => {
    if (!snapshot.isSending || typeof window === "undefined") {
      return;
    }
    const timer1 = window.setTimeout(() => {
      sharedTresoChatStore.setThinkingStage(1);
    }, 1300);
    const timer2 = window.setTimeout(() => {
      sharedTresoChatStore.setThinkingStage(2);
    }, 2800);
    return () => {
      window.clearTimeout(timer1);
      window.clearTimeout(timer2);
    };
  }, [snapshot.isSending]);

  React.useEffect(() => {
    return () => {
      if (
        celebrationTimerRef.current !== null &&
        typeof window !== "undefined"
      ) {
        window.clearTimeout(celebrationTimerRef.current);
      }
      metaAbortRef.current?.abort();
    };
  }, []);

  const hasExternalCategories = externalCategories !== undefined;

  const reloadMeta = React.useCallback(async () => {
    if (externalAiSettings !== undefined) {
      return;
    }
    if (!active || !aiAssistantEnabled || !userId || !workspaceId) {
      return;
    }
    metaAbortRef.current?.abort();
    const controller = new AbortController();
    metaAbortRef.current = controller;
    const seq = ++metaSeqRef.current;

    setLoadingMeta(true);
    try {
      const [settingsRes, skillsRes, catsRes] = await Promise.all([
        fetch("/api/v1/ai/settings", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
        fetch("/api/v1/assistant/skills", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
        hasExternalCategories
          ? Promise.resolve(null)
          : fetch(`/api/v1/categories?view=${encodeURIComponent(view)}`, {
              credentials: "include",
              cache: "no-store",
              signal: controller.signal,
            }).catch(() => null),
      ]);
      if (seq !== metaSeqRef.current) return;

      if (settingsRes.ok) {
        const settingsJson = (await settingsRes.json()) as AiSettingsViewDto;
        if (seq !== metaSeqRef.current) return;
        setFetchedSettings(settingsJson);
        setFetchedCanWrite(Boolean(settingsJson.canWrite));
      }
      if (skillsRes.ok) {
        const skillsJson = (await skillsRes.json()) as {
          skills?: readonly AiSkillMetaViewDto[];
        };
        if (seq !== metaSeqRef.current) return;
        setFetchedSkills(skillsJson.skills ?? []);
      }
      if (catsRes && catsRes.ok) {
        const catsJson = (await catsRes.json().catch(() => ({
          categories: [],
        }))) as { categories?: readonly { id: string; name: string }[] };
        if (seq !== metaSeqRef.current) return;
        const map = new Map<string, string>();
        for (const cat of catsJson.categories ?? []) {
          map.set(cat.id, cat.name);
        }
        setFetchedCategories(map);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
    } finally {
      if (seq === metaSeqRef.current) {
        setLoadingMeta(false);
      }
    }
  }, [
    active,
    aiAssistantEnabled,
    externalAiSettings,
    hasExternalCategories,
    userId,
    workspaceId,
    view,
  ]);

  React.useEffect(() => {
    void reloadMeta();
  }, [reloadMeta]);

  const selectSkill = React.useCallback((skillId: string | null) => {
    sharedTresoChatStore.setSelectedSkillId(skillId);
  }, []);

  const clearConversation = React.useCallback(() => {
    sharedTresoChatStore.clearConversation(null);
  }, []);

  const updateProposalInChat = React.useCallback(
    (updated: AiProposalViewDto) => {
      sharedTresoChatStore.updateProposal(updated);
    },
    [],
  );

  const triggerCelebration = React.useCallback(() => {
    sharedTresoChatStore.setCelebrating(true);
    if (typeof window !== "undefined") {
      if (celebrationTimerRef.current !== null) {
        window.clearTimeout(celebrationTimerRef.current);
      }
      celebrationTimerRef.current = window.setTimeout(() => {
        sharedTresoChatStore.setCelebrating(false);
        celebrationTimerRef.current = null;
      }, 2200);
    }
  }, []);

  const sendMessage = React.useCallback(
    async (
      rawPrompt: string,
      overrideSkillId?: string | null,
      options?: SendMessageOptions,
    ): Promise<boolean> => {
      const current = sharedTresoChatStore.getSnapshot();
      if (!modeBEligible || current.isSending || current.scopeKey === null) {
        return false;
      }
      const trimmed = rawPrompt.trim();
      if (trimmed.length === 0) {
        return false;
      }

      sharedTresoChatStore.setError(null);
      sharedTresoChatStore.setNotice(null);

      try {
        assertNoCardSecretsInText(trimmed, "prompt");
      } catch {
        sharedTresoChatStore.setError(t("assistant.errors.cardSecretForbidden"));
        return false;
      }

      const activeSkillId =
        overrideSkillId !== undefined ? overrideSkillId : current.selectedSkillId;
      const historyPayload = buildHistoryPayload(current.messages);
      const boundKeyBeforeSend = current.scopeKey;
      const genBeforeSend = current.conversationGen;

      const userMsgId = options?.skipUserEcho
        ? null
        : createEphemeralId("treso-user");
      if (userMsgId) {
        sharedTresoChatStore.appendMessage({
          id: userMsgId,
          role: "user",
          content: trimmed,
          createdAt: new Date().toISOString(),
          disclosure: "assistant_allowed",
          skillId: activeSkillId,
        });
      }
      sharedTresoChatStore.setSending(true);

      const controller = new AbortController();
      sharedTresoChatStore.registerInFlightAbort(controller);

      const isSameGeneration = (): boolean => {
        const snap = sharedTresoChatStore.getSnapshot();
        return (
          snap.scopeKey === boundKeyBeforeSend &&
          snap.conversationGen === genBeforeSend
        );
      };

      try {
        const csrfToken = await fetchCsrfToken(controller.signal);
        if (!isSameGeneration()) {
          return false;
        }

        const projectedScreenContext = projectAssistantContext({
          screenId,
          subTab,
          periodPreset,
          view,
        });

        const res = await fetch("/api/v1/assistant/query", {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({
            prompt: trimmed,
            view,
            ...(activeSkillId ? { skillId: activeSkillId } : {}),
            ...(historyPayload.length > 0 ? { history: historyPayload } : {}),
            ...(options?.stagedDocumentId
              ? { stagedDocumentId: options.stagedDocumentId }
              : {}),
            ...(projectedScreenContext
              ? { screenContext: projectedScreenContext }
              : {}),
          }),
        });

        if (!isSameGeneration()) {
          return false;
        }

        if (!res.ok) {
          const code = await parseApiErrorCode(res);
          if (!isSameGeneration()) {
            return false;
          }
          if (userMsgId) {
            sharedTresoChatStore.removeMessageById(userMsgId);
          }
          if (code === "CARD_SECRET_FORBIDDEN") {
            sharedTresoChatStore.setError(
              t("assistant.errors.cardSecretForbidden"),
            );
          } else if (code === "ASSISTANT_QUERY_IN_FLIGHT") {
            sharedTresoChatStore.setError(t("tresoChat.inFlightError"));
          } else if (code === "MODULE_DISABLED") {
            sharedTresoChatStore.setError(t("assistant.errors.moduleDisabled"));
          } else if (code === "AI_CONSENT_REQUIRED") {
            sharedTresoChatStore.setError(t("assistant.errors.consentRequired"));
          } else if (
            code === "AI_LOCAL_ENGINE_UNCONFIGURED" ||
            code === "LOCAL_AI_UNAVAILABLE"
          ) {
            sharedTresoChatStore.setError(
              t("assistant.errors.localUnavailable"),
            );
          } else if (code === "FORBIDDEN") {
            sharedTresoChatStore.setError(t("assistant.errors.forbidden"));
          } else {
            sharedTresoChatStore.setError(t("assistant.errors.queryFailed"));
          }
          return false;
        }

        const data = (await res.json()) as AssistantQueryResultDto;
        if (!isSameGeneration()) {
          return false;
        }

        sharedTresoChatStore.appendMessage({
          id: createEphemeralId("treso-ai"),
          role: "assistant",
          content: data.answer,
          createdAt: new Date().toISOString(),
          disclosure: "assistant_allowed",
          skillId: data.skillId,
          toolCallsUsed: data.toolCallsUsed,
          proposals: data.proposalsCreated,
          ...(typeof data.failedProposalCount === "number" &&
          data.failedProposalCount > 0
            ? { failedProposalCount: data.failedProposalCount }
            : {}),
          modelName: data.modelName,
          providerMode: data.providerMode,
        });

        if (data.proposalsCreated.length > 0 && onProposalsCreated) {
          onProposalsCreated(data.proposalsCreated);
        }
        return true;
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return false;
        }
        if (isSameGeneration()) {
          if (userMsgId) {
            sharedTresoChatStore.removeMessageById(userMsgId);
          }
          sharedTresoChatStore.setError(t("assistant.errors.queryFailed"));
        }
        return false;
      } finally {
        if (isSameGeneration()) {
          sharedTresoChatStore.registerInFlightAbort(null);
          sharedTresoChatStore.setSending(false);
        }
      }
    },
    [modeBEligible, onProposalsCreated, periodPreset, screenId, subTab, t, view],
  );

  const attachReceiptInChat = React.useCallback(
    async ({
      file,
      prompt = "",
      visibility,
      noAi = false,
      previewDataUrl = null,
    }: AttachReceiptInChatParams): Promise<boolean> => {
      if (isStagingReceipt) return false;
      const snapAtStart = sharedTresoChatStore.getSnapshot();
      const expectedScopeKey = snapAtStart.scopeKey;
      const expectedConversationGen = snapAtStart.conversationGen;
      setIsStagingReceipt(true);
      try {
        return await runChatReceiptAttachment({
          file,
          prompt,
          view,
          visibility,
          noAi,
          previewDataUrl,
          modeBEligible,
          expectedScopeKey,
          expectedConversationGen,
          t: (key, opts) => (opts ? String(t(key, opts)) : String(t(key))),
          sendMessage,
          onProposalsCreated,
        });
      } finally {
        setIsStagingReceipt(false);
      }
    },
    [isStagingReceipt, modeBEligible, onProposalsCreated, sendMessage, t, view],
  );

  const disableAiOneClick = React.useCallback(async (): Promise<boolean> => {
    if (disablingAi) return false;
    setDisablingAi(true);
    sharedTresoChatStore.setError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/ai/settings/revoke-consent", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createEphemeralId("treso-disable-ai"),
        },
        body: JSON.stringify({ wipeKey: false }),
      });
      if (!res.ok) {
        sharedTresoChatStore.setError(t("aiSettings.errors.generic"));
        return false;
      }
      const updated = (await res.json()) as AiSettingsViewDto;
      sharedTresoChatStore.bindScope(null);
      setFetchedSettings(updated);
      onAiSettingsChanged?.(updated);
      return true;
    } catch {
      sharedTresoChatStore.setError(t("aiSettings.errors.generic"));
      return false;
    } finally {
      setDisablingAi(false);
    }
  }, [disablingAi, onAiSettingsChanged, t]);

  return {
    messages: snapshot.messages,
    receiptMetaByProposalId: snapshot.receiptMetaByProposalId,
    selectedSkillId: snapshot.selectedSkillId,
    isSending: snapshot.isSending,
    isStagingReceipt,
    thinkingStage: snapshot.thinkingStage,
    error: snapshot.error,
    notice: snapshot.notice,
    celebrating: snapshot.celebrating,
    aiSettings,
    skills,
    categoryNameById,
    canWrite,
    loadingMeta,
    modeBEligible,
    providerPill,
    disablingAi,
    selectSkill,
    sendMessage,
    attachReceiptInChat,
    clearConversation,
    disableAiOneClick,
    updateProposalInChat,
    triggerCelebration,
    reloadMeta,
  };
}
