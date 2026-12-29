import { assertNoCardSecretsInText, type View } from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  Switch,
  TechNote,
  TresoAvatar,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Cpu,
  CreditCard,
  Globe,
  KeyRound,
  Lock,
  PowerOff,
  RotateCcw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { subscribeSessionClear } from "../session.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import {
  AI_PROVIDER_CARDS,
  type AiCloudProtocolProfile,
  type AiCloudProvider,
  type AiProviderCardDescriptor,
  type AiProviderMode,
  type AiSettingsViewDto,
  computeRecipientChangeState,
  derivePreviewRecipientHost,
  doesSelectionSupportBankPdf,
  resolveDefaultModelForSelection,
  resolvePinnedHostForCloudProvider,
  resolveProtocolProfileForSelection,
} from "./aiSettingsModel.js";

export type {
  AiCloudProtocolProfile,
  AiCloudProvider,
  AiProviderMode,
  AiSettingsViewDto,
};

export interface AiSettingsProps {
  readonly locale: UiLocaleId;
  readonly view: View;
}

const INPUT_CLASS = "tr-input";

function createIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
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

function formatDateTimeDisplay(
  iso: string | null,
  fmtLocale: string,
): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat(fmtLocale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed);
}

function renderCardIcon(card: AiProviderCardDescriptor): React.JSX.Element {
  switch (card.id) {
    case "anthropic":
      return <Sparkles className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />;
    case "openai":
      return <Bot className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />;
    case "gemini":
      return <Cpu className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />;
    case "openai_compatible":
      return <Globe className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />;
    case "local_operator":
      return <Server className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />;
  }
}

export function AiSettings({ locale }: AiSettingsProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [loadState, setLoadState] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [settings, setSettings] = React.useState<AiSettingsViewDto | null>(null);

  // Editable draft state
  const [providerMode, setProviderMode] =
    React.useState<AiProviderMode>("disabled");
  const [cloudProvider, setCloudProvider] =
    React.useState<AiCloudProvider>("anthropic");
  const [cloudProtocolProfile, setCloudProtocolProfile] =
    React.useState<AiCloudProtocolProfile>("anthropic_messages");
  const [cloudBaseUrl, setCloudBaseUrl] = React.useState("");
  const [modelName, setModelName] = React.useState("");
  const [localModelName, setLocalModelName] = React.useState("");
  const [apiKeyDraft, setApiKeyDraft] = React.useState("");
  const [recipientChangeConfirmed, setRecipientChangeConfirmed] =
    React.useState(false);

  const [consentReceiptOcr, setConsentReceiptOcr] = React.useState(false);
  const [consentCategorySuggestions, setConsentCategorySuggestions] =
    React.useState(false);
  const [consentBankPdfPreview, setConsentBankPdfPreview] =
    React.useState(false);
  const [consentAssistant, setConsentAssistant] = React.useState(false);
  const [wipeKeyOnRevoke, setWipeKeyOnRevoke] = React.useState(false);

  const [busyAction, setBusyAction] = React.useState<
    "save" | "delete-key" | "revoke" | null
  >(null);
  const [notice, setNotice] = React.useState<{
    readonly tone: "success" | "error";
    readonly text: string;
  } | null>(null);

  const aiSettingsSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (loadState !== "ready" || !settings) return [];
    const out: TresoSignalId[] = [];
    if (providerMode === "disabled") {
      out.push("ai_disabled_mode_a");
    } else if (
      !consentAssistant &&
      !consentReceiptOcr &&
      !consentCategorySuggestions &&
      !consentBankPdfPreview
    ) {
      out.push("ai_consent_missing");
    }
    if (providerMode === "local_operator" && !settings.localOperator.available) {
      out.push("ai_local_unavailable");
    }
    return out;
  }, [
    loadState,
    settings,
    providerMode,
    consentAssistant,
    consentReceiptOcr,
    consentCategorySuggestions,
    consentBankPdfPreview,
  ]);

  useTresoScreen({
    screenId: "ai_settings",
    subTab: providerMode,
    realSignals: aiSettingsSignals,
    dataState: loadState,
  });

  const apiKeyInputRef = React.useRef<HTMLInputElement | null>(null);
  const mountedRef = React.useRef(true);
  const opSeqRef = React.useRef(0);
  const activeLoadControllerRef = React.useRef<AbortController | null>(null);
  const activeMutationControllerRef = React.useRef<AbortController | null>(null);

  const scrubApiKeyDraft = React.useCallback(() => {
    if (apiKeyInputRef.current) {
      apiKeyInputRef.current.value = "";
    }
    if (mountedRef.current) {
      setApiKeyDraft("");
    }
  }, []);

  const syncDraftsFromDto = React.useCallback(
    (dto: AiSettingsViewDto) => {
      const nextCloudProvider: AiCloudProvider = dto.cloudProvider ?? "anthropic";
      setSettings(dto);
      setProviderMode(dto.providerMode);
      setCloudProvider(nextCloudProvider);
      setCloudProtocolProfile(
        resolveProtocolProfileForSelection(
          nextCloudProvider,
          dto.cloudProtocolProfile,
        ),
      );
      setCloudBaseUrl(dto.cloudBaseUrl ?? "");
      setModelName(dto.modelName ?? "");
      setLocalModelName(dto.localModelName ?? "");
      setRecipientChangeConfirmed(false);
      setConsentReceiptOcr(dto.consents.receiptOcr);
      setConsentCategorySuggestions(dto.consents.categorySuggestions);
      setConsentBankPdfPreview(dto.consents.bankPdfPreview);
      setConsentAssistant(dto.consents.assistant);
      scrubApiKeyDraft();
    },
    [scrubApiKeyDraft],
  );

  const loadSettings = React.useCallback(async () => {
    activeLoadControllerRef.current?.abort();
    const controller = new AbortController();
    activeLoadControllerRef.current = controller;
    const seq = ++opSeqRef.current;

    setLoadState((prev) => (prev === "ready" ? "ready" : "loading"));
    try {
      const res = await fetch("/api/v1/ai/settings", {
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        seq !== opSeqRef.current
      ) {
        return;
      }
      if (!res.ok) {
        setLoadState("error");
        return;
      }
      const dto = (await res.json()) as AiSettingsViewDto;
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        seq !== opSeqRef.current
      ) {
        return;
      }
      syncDraftsFromDto(dto);
      setLoadState("ready");
    } catch {
      if (
        !controller.signal.aborted &&
        mountedRef.current &&
        seq === opSeqRef.current
      ) {
        setLoadState("error");
      }
    } finally {
      if (activeLoadControllerRef.current === controller) {
        activeLoadControllerRef.current = null;
      }
    }
  }, [syncDraftsFromDto]);

  React.useEffect(() => {
    mountedRef.current = true;
    void loadSettings();
    return () => {
      mountedRef.current = false;
      opSeqRef.current += 1;
      activeLoadControllerRef.current?.abort();
      activeLoadControllerRef.current = null;
      activeMutationControllerRef.current?.abort();
      activeMutationControllerRef.current = null;
    };
  }, [loadSettings]);

  // Scrub in-memory BYOK draft on unmount, session clear, pagehide, beforeunload, and offline
  React.useEffect(() => {
    const handleClear = () => {
      scrubApiKeyDraft();
    };
    window.addEventListener("offline", handleClear);
    window.addEventListener("pagehide", handleClear);
    window.addEventListener("beforeunload", handleClear);
    const unsubscribe = subscribeSessionClear(() => {
      opSeqRef.current += 1;
      activeLoadControllerRef.current?.abort();
      activeLoadControllerRef.current = null;
      activeMutationControllerRef.current?.abort();
      activeMutationControllerRef.current = null;
      scrubApiKeyDraft();
      if (mountedRef.current) {
        setSettings(null);
        setNotice(null);
        setBusyAction(null);
      }
    });
    return () => {
      window.removeEventListener("offline", handleClear);
      window.removeEventListener("pagehide", handleClear);
      window.removeEventListener("beforeunload", handleClear);
      unsubscribe();
      scrubApiKeyDraft();
    };
  }, [scrubApiKeyDraft]);

  const mapServerError = React.useCallback(
    (code: string | undefined, status: number): string => {
      if (code === "AI_KEY_ROTATION_REQUIRED") {
        return t("aiSettings.errors.keyRotationRequired");
      }
      if (code === "AI_CAPABILITY_UNSUPPORTED") {
        return t("aiSettings.errors.capabilityUnsupported");
      }
      if (code === "AI_URL_FORBIDDEN") {
        return t("aiSettings.errors.urlForbidden");
      }
      if (code === "AI_LOCAL_ENGINE_UNCONFIGURED") {
        return t("aiSettings.errors.localUnconfigured");
      }
      if (code === "CARD_SECRET_FORBIDDEN") {
        return t("aiSettings.errors.cardSecretForbidden");
      }
      if (code === "REVISION_CONFLICT") {
        return t("aiSettings.errors.revisionConflict");
      }
      if (status === 403 || code === "FORBIDDEN") {
        return t("aiSettings.errors.forbidden");
      }
      return t("aiSettings.errors.generic");
    },
    [t],
  );

  const handleSelectProviderCard = (card: AiProviderCardDescriptor) => {
    if (!settings?.canWrite || busyAction !== null) return;
    if (card.mode === "local_operator" && !settings.localOperator.available) {
      return;
    }
    setNotice(null);
    setRecipientChangeConfirmed(false);

    if (card.mode === "local_operator") {
      setProviderMode("local_operator");
      scrubApiKeyDraft();
      if (localModelName.trim().length === 0) {
        setLocalModelName(resolveDefaultModelForSelection("local_operator", "openai"));
      }
      return;
    }

    const nextCloud = card.cloudProvider ?? "anthropic";
    const switchedProvider = nextCloud !== cloudProvider || providerMode !== "cloud_byok";
    setProviderMode("cloud_byok");
    setCloudProvider(nextCloud);
    setCloudProtocolProfile(
      resolveProtocolProfileForSelection(
        nextCloud,
        switchedProvider ? null : cloudProtocolProfile,
      ),
    );
    if (nextCloud === "anthropic" || nextCloud === "gemini") {
      setCloudBaseUrl("");
    } else if (nextCloud === "openai" && switchedProvider) {
      setCloudBaseUrl("");
    }
    if (switchedProvider) {
      const savedMatchesNext =
        settings.cloudProvider === nextCloud && settings.modelName;
      setModelName(
        savedMatchesNext
          ? settings.modelName!
          : resolveDefaultModelForSelection("cloud_byok", nextCloud),
      );
      scrubApiKeyDraft();
    }
  };

  const handleSelectDisabled = () => {
    if (!settings?.canWrite || busyAction !== null) return;
    setNotice(null);
    setProviderMode("disabled");
    setRecipientChangeConfirmed(false);
    scrubApiKeyDraft();
  };

  const recipientChange = settings
    ? computeRecipientChangeState({
        savedProviderMode: settings.providerMode,
        savedCloudProvider: settings.cloudProvider,
        savedCloudBaseUrl: settings.cloudBaseUrl,
        savedHasApiKey: settings.hasApiKey,
        nextProviderMode: providerMode,
        nextCloudProvider: cloudProvider,
        nextCloudBaseUrl: cloudBaseUrl,
      })
    : {
        recipientChanged: false,
        requiresKeyRotation: false,
        previousHost: null,
        nextHost: null,
      };

  const bankPdfSupported = settings
    ? doesSelectionSupportBankPdf(
        providerMode,
        cloudProvider,
        cloudProtocolProfile,
        settings.localOperator.protocolProfile,
      )
    : true;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settings || !settings.canWrite || busyAction !== null) return;
    setNotice(null);

    const isCloudByok = providerMode === "cloud_byok";
    const isLocalOperator = providerMode === "local_operator";
    const isPinnedNative =
      cloudProvider === "anthropic" || cloudProvider === "gemini";
    const trimmedBaseUrl =
      isCloudByok && !isPinnedNative ? cloudBaseUrl.trim() : "";
    const trimmedModelName = isCloudByok ? modelName.trim() : "";
    const trimmedLocalModelName = isLocalOperator ? localModelName.trim() : "";
    const trimmedKey = isCloudByok ? apiKeyDraft.trim() : "";

    try {
      if (isCloudByok) {
        assertNoCardSecretsInText(trimmedBaseUrl || null, "cloudBaseUrl");
        assertNoCardSecretsInText(trimmedModelName || null, "modelName");
      }
      if (isLocalOperator) {
        assertNoCardSecretsInText(
          trimmedLocalModelName || null,
          "localModelName",
        );
      }
    } catch {
      setNotice({
        tone: "error",
        text: t("aiSettings.errors.cardSecretForbidden"),
      });
      return;
    }

    if (isCloudByok) {
      if (
        !isPinnedNative &&
        trimmedBaseUrl.length > 0 &&
        !trimmedBaseUrl.startsWith("https://")
      ) {
        setNotice({
          tone: "error",
          text: t("aiSettings.errors.urlForbidden"),
        });
        return;
      }

      if (
        cloudProvider === "openai_compatible" &&
        trimmedBaseUrl.length === 0
      ) {
        setNotice({
          tone: "error",
          text: t("aiSettings.errors.urlForbidden"),
        });
        return;
      }

      if (recipientChange.requiresKeyRotation && trimmedKey.length === 0) {
        setNotice({
          tone: "error",
          text: t("aiSettings.errors.keyRotationRequired"),
        });
        return;
      }

      if (trimmedKey.length > 0 && trimmedKey.length < 8) {
        setNotice({
          tone: "error",
          text: t("aiSettings.errors.keyTooShort"),
        });
        return;
      }
    }

    activeMutationControllerRef.current?.abort();
    const controller = new AbortController();
    activeMutationControllerRef.current = controller;
    const seq = ++opSeqRef.current;
    const isCurrent = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      seq === opSeqRef.current;

    setBusyAction("save");
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      if (!isCurrent()) return;

      const effectiveBankPdfConsent = bankPdfSupported
        ? consentBankPdfPreview
        : false;

      const payload: Record<string, unknown> = {
        providerMode,
        consents: {
          receiptOcr: consentReceiptOcr,
          categorySuggestions: consentCategorySuggestions,
          bankPdfPreview: effectiveBankPdfConsent,
          assistant: consentAssistant,
        },
      };
      if (settings.revision !== "0") {
        payload.revision = settings.revision;
      }
      if (isCloudByok) {
        payload.cloudProvider = cloudProvider;
        payload.cloudProtocolProfile = resolveProtocolProfileForSelection(
          cloudProvider,
          cloudProtocolProfile,
        );
        if (!isPinnedNative) {
          payload.cloudBaseUrl =
            trimmedBaseUrl.length > 0 ? trimmedBaseUrl : null;
        }
        payload.modelName =
          trimmedModelName.length > 0 ? trimmedModelName : null;
        if (trimmedKey.length > 0) {
          payload.apiKey = trimmedKey;
        }
        if (recipientChange.recipientChanged) {
          payload.recipientChangeConfirmed = recipientChangeConfirmed;
        }
      } else if (isLocalOperator) {
        payload.localModelName =
          trimmedLocalModelName.length > 0 ? trimmedLocalModelName : null;
      }

      const res = await fetch("/api/v1/ai/settings", {
        method: "PUT",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("ai-settings-put"),
        },
        body: JSON.stringify(payload),
      });

      // Immediately scrub plaintext key draft regardless of outcome
      scrubApiKeyDraft();
      if (!isCurrent()) return;

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        if (!isCurrent()) return;
        setNotice({
          tone: "error",
          text: mapServerError(errJson.code, res.status),
        });
        return;
      }

      const updated = (await res.json()) as AiSettingsViewDto;
      if (!isCurrent()) return;
      syncDraftsFromDto(updated);
      setNotice({
        tone: "success",
        text: t("aiSettings.notices.saved"),
      });
    } catch {
      scrubApiKeyDraft();
      if (isCurrent()) {
        setNotice({
          tone: "error",
          text: t("aiSettings.errors.generic"),
        });
      }
    } finally {
      if (activeMutationControllerRef.current === controller) {
        activeMutationControllerRef.current = null;
      }
      if (mountedRef.current && seq === opSeqRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleDeleteKey = async () => {
    if (!settings || !settings.canWrite || busyAction !== null) return;
    setNotice(null);

    activeMutationControllerRef.current?.abort();
    const controller = new AbortController();
    activeMutationControllerRef.current = controller;
    const seq = ++opSeqRef.current;
    const isCurrent = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      seq === opSeqRef.current;

    setBusyAction("delete-key");
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      if (!isCurrent()) return;

      const res = await fetch("/api/v1/ai/settings/key", {
        method: "DELETE",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("ai-key-del"),
        },
      });
      scrubApiKeyDraft();
      if (!isCurrent()) return;

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        if (!isCurrent()) return;
        setNotice({
          tone: "error",
          text: mapServerError(errJson.code, res.status),
        });
        return;
      }
      const updated = (await res.json()) as AiSettingsViewDto;
      if (!isCurrent()) return;
      syncDraftsFromDto(updated);
      setNotice({
        tone: "success",
        text: t("aiSettings.notices.keyRemoved"),
      });
    } catch {
      scrubApiKeyDraft();
      if (isCurrent()) {
        setNotice({
          tone: "error",
          text: t("aiSettings.errors.generic"),
        });
      }
    } finally {
      if (activeMutationControllerRef.current === controller) {
        activeMutationControllerRef.current = null;
      }
      if (mountedRef.current && seq === opSeqRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleRevokeAllConsent = async () => {
    if (!settings || !settings.canWrite || busyAction !== null) return;
    setNotice(null);

    activeMutationControllerRef.current?.abort();
    const controller = new AbortController();
    activeMutationControllerRef.current = controller;
    const seq = ++opSeqRef.current;
    const isCurrent = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      seq === opSeqRef.current;

    setBusyAction("revoke");
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      if (!isCurrent()) return;

      const res = await fetch("/api/v1/ai/settings/revoke-consent", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("ai-consent-revoke"),
        },
        body: JSON.stringify({ wipeKey: wipeKeyOnRevoke }),
      });
      scrubApiKeyDraft();
      if (!isCurrent()) return;

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        if (!isCurrent()) return;
        setNotice({
          tone: "error",
          text: mapServerError(errJson.code, res.status),
        });
        return;
      }
      const updated = (await res.json()) as AiSettingsViewDto;
      if (!isCurrent()) return;
      syncDraftsFromDto(updated);
      setWipeKeyOnRevoke(false);
      setNotice({
        tone: "success",
        text: t("aiSettings.notices.consentRevoked"),
      });
    } catch {
      scrubApiKeyDraft();
      if (isCurrent()) {
        setNotice({
          tone: "error",
          text: t("aiSettings.errors.generic"),
        });
      }
    } finally {
      if (activeMutationControllerRef.current === controller) {
        activeMutationControllerRef.current = null;
      }
      if (mountedRef.current && seq === opSeqRef.current) {
        setBusyAction(null);
      }
    }
  };

  if (loadState === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="ai-settings-loading"
        title={t("aiSettings.loadingTitle")}
        description={t("aiSettings.loadingDescription")}
      />
    );
  }

  if (loadState === "error" || !settings) {
    return (
      <StatePanel
        state="error"
        testId="ai-settings-error"
        title={t("aiSettings.errorTitle")}
        description={t("aiSettings.errorDescription")}
        action={
          <Button
            variant="primary"
            size="sm"
            onClick={() => void loadSettings()}
          >
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  const canWrite = settings.canWrite;
  const effectiveBankPdfChecked = bankPdfSupported && consentBankPdfPreview;
  const activeConsentsCount = [
    consentReceiptOcr,
    consentCategorySuggestions,
    effectiveBankPdfChecked,
    consentAssistant,
  ].filter(Boolean).length;
  const previewRecipientHost = derivePreviewRecipientHost(
    providerMode,
    cloudProvider,
    cloudBaseUrl,
    settings.localOperator,
  );
  const updatedLabel = formatDateTimeDisplay(
    settings.consents.updatedAt,
    fmtLocale,
  );
  const activeCard =
    providerMode === "local_operator"
      ? AI_PROVIDER_CARDS.find((c) => c.id === "local_operator")
      : providerMode === "cloud_byok"
        ? AI_PROVIDER_CARDS.find((c) => c.cloudProvider === cloudProvider)
        : undefined;
  const pinnedHost =
    providerMode === "cloud_byok"
      ? resolvePinnedHostForCloudProvider(cloudProvider)
      : null;
  const isPinnedNative =
    providerMode === "cloud_byok" &&
    (cloudProvider === "anthropic" || cloudProvider === "gemini");

  const savedCloudProvider: AiCloudProvider =
    settings.cloudProvider ?? "anthropic";
  const savedProtocol = resolveProtocolProfileForSelection(
    savedCloudProvider,
    settings.cloudProtocolProfile,
  );
  const hasUnsavedChanges =
    providerMode !== settings.providerMode ||
    (providerMode === "cloud_byok" &&
      (cloudProvider !== savedCloudProvider ||
        cloudProtocolProfile !== savedProtocol ||
        cloudBaseUrl.trim() !== (settings.cloudBaseUrl ?? "").trim() ||
        modelName.trim() !== (settings.modelName ?? "").trim() ||
        apiKeyDraft.trim().length > 0)) ||
    (providerMode === "local_operator" &&
      localModelName.trim() !== (settings.localModelName ?? "").trim()) ||
    consentReceiptOcr !== settings.consents.receiptOcr ||
    consentCategorySuggestions !== settings.consents.categorySuggestions ||
    consentBankPdfPreview !== settings.consents.bankPdfPreview ||
    consentAssistant !== settings.consents.assistant;

  const savedConsentsCount = [
    settings.consents.receiptOcr,
    settings.consents.categorySuggestions,
    settings.consents.bankPdfPreview,
    settings.consents.assistant,
  ].filter(Boolean).length;
  const savedRecipientHost = derivePreviewRecipientHost(
    settings.providerMode,
    savedCloudProvider,
    settings.cloudBaseUrl ?? "",
    settings.localOperator,
  );

  const purposeItems = [
    {
      id: "receipt_ocr",
      testId: "ai-consent-receipt-ocr",
      title: t("aiSettings.consents.receiptOcr.title"),
      scope: t("aiSettings.consents.receiptOcr.scope"),
      checked: consentReceiptOcr,
      disabled: false,
      unsupportedNote: null as string | null,
      onChange: setConsentReceiptOcr,
    },
    {
      id: "category_suggestions",
      testId: "ai-consent-category-suggestions",
      title: t("aiSettings.consents.categorySuggestions.title"),
      scope: t("aiSettings.consents.categorySuggestions.scope"),
      checked: consentCategorySuggestions,
      disabled: false,
      unsupportedNote: null as string | null,
      onChange: setConsentCategorySuggestions,
    },
    {
      id: "bank_pdf_preview",
      testId: "ai-consent-bank-pdf-preview",
      title: t("aiSettings.consents.bankPdfPreview.title"),
      scope: t("aiSettings.consents.bankPdfPreview.scope"),
      checked: effectiveBankPdfChecked,
      disabled: !bankPdfSupported,
      unsupportedNote: bankPdfSupported
        ? null
        : t("aiSettings.capabilities.bankPdfUnsupportedNote"),
      onChange: setConsentBankPdfPreview,
    },
    {
      id: "assistant",
      testId: "ai-consent-assistant",
      title: t("aiSettings.consents.assistant.title"),
      scope: t("aiSettings.consents.assistant.scope"),
      checked: consentAssistant,
      disabled: false,
      unsupportedNote: null as string | null,
      onChange: setConsentAssistant,
    },
  ] as const;

  return (
    <div className="space-y-6" data-testid="ai-settings-page">
      {/* Calm Header with Treso */}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3.5">
          <TresoAvatar
            pose={settings.providerMode === "disabled" ? "calm" : "happy"}
            size={48}
            decorative
          />
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="tr-heading text-2xl font-bold tracking-tight">
                {t("aiSettings.title")}
              </h1>
              <Badge
                variant={
                  settings.providerMode === "disabled" ? "default" : "accent"
                }
                data-testid="ai-settings-status-badge"
              >
                {settings.providerMode === "disabled"
                  ? t("aiSettings.status.disabled")
                  : settings.providerMode === "cloud_byok"
                    ? t("aiSettings.status.cloudByok")
                    : t("aiSettings.status.localOperator")}
              </Badge>
              {!canWrite ? (
                <Badge variant="warn" data-testid="ai-settings-readonly-badge">
                  {t("aiSettings.viewerReadOnlyBadge")}
                </Badge>
              ) : null}
            </div>
            <p className="tr-muted max-w-3xl text-sm">
              {t("aiSettings.subtitle")}
            </p>
          </div>
        </div>
      </header>

      {notice ? (
        <div
          role={notice.tone === "error" ? "alert" : "status"}
          data-testid="ai-settings-notice"
          className={
            notice.tone === "error"
              ? "flex items-start gap-2.5 rounded-[var(--tr-radius-md)] border border-[var(--tr-danger)] bg-[var(--tr-surface)] px-4 py-3 text-sm text-[var(--tr-danger)]"
              : "flex items-start gap-2.5 rounded-[var(--tr-radius-md)] border border-[var(--tr-accent)] bg-[var(--tr-surface)] px-4 py-3 text-sm text-[var(--tr-fg)]"
          }
        >
          {notice.tone === "error" ? (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
          )}
          <span>{notice.text}</span>
        </div>
      ) : null}

      {!canWrite ? (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-muted)] px-4 py-3 text-sm text-[var(--tr-fg-muted)]"
        >
          <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t("aiSettings.viewerReadOnlyNotice")}</span>
        </div>
      ) : null}

      {/* Unsaved draft vs currently saved configuration separator */}
      {hasUnsavedChanges ? (
        <div
          role="status"
          data-testid="ai-settings-unsaved-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-4 py-3 text-sm text-[var(--tr-warn-fg)]"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="space-y-0.5">
              <p className="font-semibold">{t("aiSettings.unsavedBannerTitle")}</p>
              <p className="text-xs opacity-90">{t("aiSettings.unsavedBannerDesc")}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="ai-settings-discard-btn"
            disabled={busyAction !== null}
            onClick={() => syncDraftsFromDto(settings)}
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("aiSettings.actions.discardDraft")}</span>
          </Button>
        </div>
      ) : null}

      {/* Calm 3-Column Transparency Summary (Saved Status vs Draft Preview clearly labeled) */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p
            className="tr-muted text-xs font-semibold uppercase tracking-wide"
            data-testid="ai-settings-summary-scope-label"
          >
            {hasUnsavedChanges
              ? t("aiSettings.disclosure.previewDraftLabel")
              : t("aiSettings.disclosure.savedActiveLabel")}
          </p>
          {hasUnsavedChanges ? (
            <span
              className="tr-muted text-xs"
              data-testid="ai-settings-saved-summary-note"
            >
              {t("aiSettings.disclosure.currentlySavedSummary", {
                status:
                  settings.providerMode === "disabled"
                    ? t("aiSettings.status.disabled")
                    : settings.providerMode === "cloud_byok"
                      ? t("aiSettings.status.cloudByok")
                      : t("aiSettings.status.localOperator"),
                host:
                  savedRecipientHost ??
                  t("aiSettings.disclosure.recipientNone"),
                count: savedConsentsCount,
              })}
            </span>
          ) : null}
        </div>
      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <Globe className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
              <span>{t("aiSettings.disclosure.recipientTitle")}</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <p
              className="font-mono text-sm font-semibold text-[var(--tr-fg)] break-all"
              data-testid="ai-settings-recipient-host"
            >
              {previewRecipientHost ??
                (providerMode === "cloud_byok"
                  ? "https://…"
                  : t("aiSettings.disclosure.recipientNone"))}
            </p>
            <p className="tr-muted text-xs">
              {providerMode === "local_operator"
                ? t("aiSettings.disclosure.recipientLocalHint")
                : providerMode === "cloud_byok"
                  ? t("aiSettings.disclosure.recipientRemoteHint")
                  : t("aiSettings.disclosure.recipientDisabledHint")}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <ShieldCheck
                className="h-4 w-4 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <span>{t("aiSettings.disclosure.transmissionTitle")}</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <p className="text-sm font-semibold text-[var(--tr-fg)]">
              {t("aiSettings.disclosure.activePurposesCount", {
                count: activeConsentsCount,
              })}
            </p>
            <p className="tr-muted text-xs">
              {t("aiSettings.disclosure.transmissionZeroByDefault")}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <CreditCard
                className="h-4 w-4 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <span>{t("aiSettings.disclosure.costTitle")}</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <p className="text-xs leading-relaxed text-[var(--tr-fg)]">
              {providerMode === "local_operator"
                ? t("aiSettings.disclosure.costLocalOperator")
                : t("aiSettings.disclosure.costCloudByok")}
            </p>
          </CardContent>
        </Card>
      </div>
      </div>

      <form onSubmit={(e) => void handleSave(e)} className="space-y-6">
        {/* STEP 1 · Choose Provider Card */}
        <Card data-testid="ai-settings-step-1">
          <CardHeader>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <CardTitle>{t("aiSettings.steps.step1Title")}</CardTitle>
                <CardDescription>
                  {t("aiSettings.steps.step1Desc")}
                </CardDescription>
              </div>
              <Button
                type="button"
                variant={providerMode === "disabled" ? "primary" : "secondary"}
                size="sm"
                data-testid="ai-provider-card-disabled"
                disabled={!canWrite || busyAction !== null}
                onClick={handleSelectDisabled}
              >
                <PowerOff className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("aiSettings.cards.disabledTitle")}</span>
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            <div
              className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
              data-testid="ai-provider-cards"
            >
              {AI_PROVIDER_CARDS.map((card) => {
                const isSelected =
                  (card.mode === "local_operator" &&
                    providerMode === "local_operator") ||
                  (card.mode === "cloud_byok" &&
                    providerMode === "cloud_byok" &&
                    cloudProvider === card.cloudProvider);
                const isLocalUnavailable =
                  card.mode === "local_operator" &&
                  !settings.localOperator.available;
                const localSupportsPdf =
                  card.mode === "local_operator" &&
                  doesSelectionSupportBankPdf(
                    "local_operator",
                    "openai",
                    "openai_responses",
                    settings.localOperator.protocolProfile,
                  );
                const showPdfTag =
                  card.mode === "local_operator"
                    ? localSupportsPdf
                    : card.supportsNativePdf;

                const titleKey =
                  card.id === "anthropic"
                    ? "aiSettings.cards.anthropicTitle"
                    : card.id === "openai"
                      ? "aiSettings.cards.openaiTitle"
                      : card.id === "gemini"
                        ? "aiSettings.cards.geminiTitle"
                        : card.id === "openai_compatible"
                          ? "aiSettings.cards.openaiCompatibleTitle"
                          : "aiSettings.cards.localOperatorTitle";

                const descKey =
                  card.id === "anthropic"
                    ? "aiSettings.cards.anthropicDesc"
                    : card.id === "openai"
                      ? "aiSettings.cards.openaiDesc"
                      : card.id === "gemini"
                        ? "aiSettings.cards.geminiDesc"
                        : card.id === "openai_compatible"
                          ? "aiSettings.cards.openaiCompatibleDesc"
                          : "aiSettings.cards.localOperatorDesc";

                return (
                  <button
                    key={card.id}
                    type="button"
                    data-testid={`ai-provider-card-${card.id}`}
                    aria-pressed={isSelected}
                    disabled={!canWrite || busyAction !== null || isLocalUnavailable}
                    onClick={() => handleSelectProviderCard(card)}
                    className={
                      isSelected
                        ? "flex flex-col items-start justify-between gap-3 rounded-[var(--tr-radius-md)] border-2 border-[var(--tr-accent)] bg-[var(--tr-surface)] p-4 text-left shadow-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tr-accent)] disabled:cursor-not-allowed disabled:opacity-55"
                        : "flex flex-col items-start justify-between gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-muted)] p-4 text-left transition hover:border-[var(--tr-border-strong)] hover:bg-[var(--tr-surface)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tr-accent)] disabled:cursor-not-allowed disabled:opacity-55"
                    }
                  >
                    <div className="w-full space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--tr-fg)]">
                          {renderCardIcon(card)}
                          <span>{t(titleKey)}</span>
                        </span>
                        {isSelected ? (
                          <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--tr-accent)] text-[var(--tr-accent-fg)]">
                            <Check className="h-3 w-3" aria-hidden="true" />
                          </span>
                        ) : isLocalUnavailable ? (
                          <Badge variant="outline">
                            {t("aiSettings.cards.unavailableBadge")}
                          </Badge>
                        ) : null}
                      </div>
                      <p className="tr-muted text-xs leading-relaxed">
                        {t(descKey)}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      {!isLocalUnavailable ? (
                        <Badge variant={showPdfTag ? "accent" : "outline"}>
                          {showPdfTag
                            ? t("aiSettings.cards.pdfSupportedTag")
                            : t("aiSettings.cards.imageOnlyTag")}
                        </Badge>
                      ) : null}
                      {card.pinnedHost ? (
                        <span className="font-mono text-[11px] text-[var(--tr-fg-subtle)]">
                          {card.pinnedHost}
                        </span>
                      ) : card.mode === "local_operator" &&
                        settings.localOperator.available &&
                        settings.localOperator.host ? (
                        <span className="font-mono text-[11px] text-[var(--tr-fg-subtle)]">
                          {settings.localOperator.host}
                        </span>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          </CardContent>
        </Card>

        {/* STEP 2 · Key, Model & Connection (adapts copy when local_operator selected) */}
        <Card data-testid="ai-settings-step-2">
          <CardHeader>
            <CardTitle>
              {providerMode === "local_operator"
                ? t("aiSettings.steps.step2LocalTitle")
                : t("aiSettings.steps.step2Title")}
            </CardTitle>
            <CardDescription>
              {providerMode === "local_operator"
                ? t("aiSettings.steps.step2LocalDesc")
                : t("aiSettings.steps.step2Desc")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            {providerMode === "disabled" ? (
              <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-muted)] px-4 py-3 text-sm text-[var(--tr-fg-muted)]">
                {t("aiSettings.disabledCardHint")}
              </div>
            ) : null}

            {providerMode === "cloud_byok" ? (
              <div className="space-y-4">
                {pinnedHost ? (
                  <div className="flex flex-wrap items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-muted)] px-3.5 py-2.5 text-xs text-[var(--tr-fg-muted)]">
                    <ShieldCheck
                      className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                      aria-hidden="true"
                    />
                    <span>
                      {t("aiSettings.cards.pinnedHostBadge", {
                        host: pinnedHost,
                      })}
                    </span>
                  </div>
                ) : null}

                {!isPinnedNative ? (
                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-1.5">
                      <label
                        htmlFor="ai-cloud-base-url"
                        className="block text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]"
                      >
                        {t("aiSettings.provider.baseUrlLabel")}
                      </label>
                      <input
                        id="ai-cloud-base-url"
                        data-testid="ai-cloud-base-url-input"
                        type="url"
                        maxLength={255}
                        value={cloudBaseUrl}
                        disabled={!canWrite || busyAction !== null}
                        placeholder={
                          cloudProvider === "openai_compatible"
                            ? "https://openrouter.ai/api/v1"
                            : "https://api.openai.com/v1"
                        }
                        className={INPUT_CLASS}
                        onChange={(e) => {
                          setCloudBaseUrl(e.target.value);
                          setRecipientChangeConfirmed(false);
                        }}
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="ai-cloud-protocol"
                        className="block text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]"
                      >
                        {t("aiSettings.protocol.label")}
                      </label>
                      <Select
                        value={resolveProtocolProfileForSelection(
                          cloudProvider,
                          cloudProtocolProfile,
                        )}
                        disabled={!canWrite || busyAction !== null}
                        onValueChange={(next) =>
                          setCloudProtocolProfile(next as AiCloudProtocolProfile)
                        }
                      >
                        <SelectTrigger
                          id="ai-cloud-protocol"
                          data-testid="ai-cloud-protocol-select"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="openai_chat_completions">
                              {t("aiSettings.protocol.chatCompletions")}
                            </SelectItem>
                            <SelectItem value="openai_responses">
                              {t("aiSettings.protocol.responses")}
                            </SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                      <p className="tr-muted text-xs">
                        {t("aiSettings.protocol.hint")}
                      </p>
                    </div>
                  </div>
                ) : null}

                {/* Model Name + Suggested Chips */}
                <div className="space-y-2">
                  <label
                    htmlFor="ai-model-name"
                    className="block text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]"
                  >
                    {t("aiSettings.provider.modelLabel")}
                  </label>
                  <input
                    id="ai-model-name"
                    data-testid="ai-model-name-input"
                    type="text"
                    maxLength={128}
                    value={modelName}
                    disabled={!canWrite || busyAction !== null}
                    placeholder={resolveDefaultModelForSelection(
                      "cloud_byok",
                      cloudProvider,
                    )}
                    className={INPUT_CLASS}
                    onChange={(e) => setModelName(e.target.value)}
                  />
                  {activeCard && activeCard.suggestedModels.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <span className="tr-muted text-xs">
                        {t("aiSettings.protocol.suggestedModels")}
                      </span>
                      {activeCard.suggestedModels.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          disabled={!canWrite || busyAction !== null}
                          onClick={() => setModelName(preset)}
                          className="rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface-muted)] px-2.5 py-0.5 font-mono text-xs text-[var(--tr-fg)] transition hover:border-[var(--tr-accent)] hover:text-[var(--tr-accent)] disabled:opacity-50"
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                {/* BYOK API Key Input */}
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label
                      htmlFor="ai-byok-key"
                      className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]"
                    >
                      <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("aiSettings.provider.apiKeyLabel")}</span>
                    </label>
                    {settings.hasApiKey ? (
                      <Badge variant="accent" data-testid="ai-key-hint-badge">
                        {t("aiSettings.provider.apiKeyStored", {
                          hint: settings.apiKeyHint ?? "••••",
                        })}
                      </Badge>
                    ) : (
                      <Badge variant="outline">
                        {t("aiSettings.provider.apiKeyNotSet")}
                      </Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      ref={apiKeyInputRef}
                      id="ai-byok-key"
                      data-testid="ai-byok-key-input"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={512}
                      value={apiKeyDraft}
                      disabled={!canWrite || busyAction !== null}
                      placeholder={
                        settings.hasApiKey && !recipientChange.requiresKeyRotation
                          ? t("aiSettings.provider.apiKeyReplacePlaceholder")
                          : t("aiSettings.provider.apiKeyPlaceholder")
                      }
                      className={`${INPUT_CLASS} flex-1`}
                      onChange={(e) => setApiKeyDraft(e.target.value)}
                    />
                    {settings.hasApiKey ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="md"
                        data-testid="ai-remove-key-btn"
                        disabled={!canWrite || busyAction !== null}
                        onClick={() => void handleDeleteKey()}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                        <span>
                          {busyAction === "delete-key"
                            ? t("aiSettings.provider.removingKey")
                            : t("aiSettings.provider.removeKey")}
                        </span>
                      </Button>
                    ) : null}
                  </div>
                </div>

                {/* Atomic Recipient-Change Confirmation Box */}
                {recipientChange.recipientChanged ? (
                  <div
                    data-testid="ai-recipient-change-box"
                    className="space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)] bg-[var(--tr-surface-muted)] p-4"
                  >
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                        aria-hidden="true"
                      />
                      <div className="space-y-1">
                        <p className="text-sm font-semibold text-[var(--tr-fg)]">
                          {t("aiSettings.recipientChange.title")}
                        </p>
                        <p className="tr-muted text-xs leading-relaxed">
                          {t("aiSettings.recipientChange.description", {
                            from: recipientChange.previousHost ?? "—",
                            to: recipientChange.nextHost ?? "—",
                          })}
                        </p>
                      </div>
                    </div>
                    {recipientChange.requiresKeyRotation &&
                    apiKeyDraft.trim().length === 0 ? (
                      <p className="text-xs font-medium text-[var(--tr-warn)]">
                        {t("aiSettings.recipientChange.freshKeyRequiredHint", {
                          host: recipientChange.nextHost ?? "—",
                        })}
                      </p>
                    ) : null}
                    <div className="flex items-center justify-between gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2.5">
                      <label
                        htmlFor="ai-recipient-change-confirm"
                        className="text-xs font-medium text-[var(--tr-fg)]"
                      >
                        {t("aiSettings.recipientChange.confirmLabel", {
                          host: recipientChange.nextHost ?? "—",
                        })}
                      </label>
                      <Switch
                        id="ai-recipient-change-confirm"
                        data-testid="ai-recipient-change-confirm"
                        checked={recipientChangeConfirmed}
                        disabled={!canWrite || busyAction !== null}
                        onCheckedChange={setRecipientChangeConfirmed}
                        aria-label={t("aiSettings.recipientChange.confirmLabel", {
                          host: recipientChange.nextHost ?? "—",
                        })}
                      />
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {providerMode === "local_operator" ? (
              <div className="space-y-4">
                <div className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-muted)] p-3.5">
                  <Server
                    className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                    aria-hidden="true"
                  />
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-[var(--tr-fg)]">
                      {settings.localOperator.available
                        ? t("aiSettings.provider.localConfiguredTitle", {
                            host: settings.localOperator.host ?? "",
                          })
                        : t("aiSettings.provider.localUnconfiguredTitle")}
                    </p>
                    <p className="tr-muted text-xs">
                      {t("aiSettings.provider.localNoCloudKeyHint")}
                    </p>
                  </div>
                </div>
                <div className="space-y-2">
                  <label
                    htmlFor="ai-local-model-name"
                    className="block text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]"
                  >
                    {t("aiSettings.provider.localModelLabel")}
                  </label>
                  <input
                    id="ai-local-model-name"
                    data-testid="ai-local-model-name-input"
                    type="text"
                    maxLength={128}
                    value={localModelName}
                    disabled={!canWrite || busyAction !== null}
                    placeholder={t("aiSettings.provider.localModelPlaceholder")}
                    className={INPUT_CLASS}
                    onChange={(e) => setLocalModelName(e.target.value)}
                  />
                  {activeCard && activeCard.suggestedModels.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <span className="tr-muted text-xs">
                        {t("aiSettings.protocol.suggestedModels")}
                      </span>
                      {activeCard.suggestedModels.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          disabled={!canWrite || busyAction !== null}
                          onClick={() => setLocalModelName(preset)}
                          className="rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface-muted)] px-2.5 py-0.5 font-mono text-xs text-[var(--tr-fg)] transition hover:border-[var(--tr-accent)] hover:text-[var(--tr-accent)] disabled:opacity-50"
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </CardContent>
        </Card>

        {/* STEP 3 · Per-Purpose Toggles + Save */}
        <Card data-testid="ai-settings-step-3">
          <CardHeader>
            <CardTitle>{t("aiSettings.steps.step3Title")}</CardTitle>
            <CardDescription>{t("aiSettings.steps.step3Desc")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {purposeItems.map((item) => (
              <div
                key={item.id}
                className={
                  item.disabled
                    ? "flex items-start justify-between gap-4 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-muted)]/60 p-3.5 opacity-80"
                    : "flex items-start justify-between gap-4 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-muted)] p-3.5"
                }
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <label
                      htmlFor={item.testId}
                      className="block text-sm font-semibold text-[var(--tr-fg)]"
                    >
                      {item.title}
                    </label>
                    {item.disabled ? (
                      <Badge variant="outline">
                        {t("aiSettings.capabilities.bankPdfUnsupportedBadge")}
                      </Badge>
                    ) : null}
                  </div>
                  <p
                    id={`ai-consent-desc-${item.id}`}
                    className="tr-muted text-xs leading-relaxed"
                  >
                    {item.scope}
                  </p>
                  {item.unsupportedNote ? (
                    <p
                      data-testid="ai-bank-pdf-unsupported-note"
                      className="pt-1 text-xs font-medium text-[var(--tr-warn)]"
                    >
                      {item.unsupportedNote}
                    </p>
                  ) : null}
                </div>
                <Switch
                  id={item.testId}
                  data-testid={item.testId}
                  checked={item.checked}
                  disabled={!canWrite || busyAction !== null || item.disabled}
                  onCheckedChange={item.onChange}
                  aria-label={item.title}
                  aria-describedby={`ai-consent-desc-${item.id}`}
                />
              </div>
            ))}

            {updatedLabel ? (
              <p className="tr-muted pt-1 text-xs">
                {t("aiSettings.consents.lastUpdated", { date: updatedLabel })}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center justify-end gap-3 pt-3">
              <Button
                type="submit"
                variant="primary"
                size="md"
                data-testid="ai-settings-save-btn"
                disabled={!canWrite || busyAction !== null}
              >
                {busyAction === "save"
                  ? t("common.saving")
                  : t("aiSettings.actions.save")}
              </Button>
            </div>
          </CardContent>
        </Card>
      </form>

      {/* Progressive Technical Disclosure: Crypto / DEK / SSRF Architecture */}
      <TechNote
        summary={t("aiSettings.techNote.summary")}
        testId="ai-settings-tech-note"
      >
        <p>{t("aiSettings.techNote.encryption")}</p>
        <p>{t("aiSettings.techNote.network")}</p>
        <p>{t("aiSettings.provider.localOperatorNotice")}</p>
      </TechNote>

      {/* One-Click Revoke All AI Consent */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-[var(--tr-danger)]">
            <ShieldAlert className="h-4 w-4" aria-hidden="true" />
            <span>{t("aiSettings.revoke.heading")}</span>
          </CardTitle>
          <CardDescription>{t("aiSettings.revoke.description")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {settings.hasApiKey ? (
            <div className="flex items-center justify-between gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-muted)] p-3">
              <label
                htmlFor="ai-revoke-wipe-key"
                className="text-xs font-medium text-[var(--tr-fg)]"
              >
                {t("aiSettings.revoke.wipeKeyLabel")}
              </label>
              <Switch
                id="ai-revoke-wipe-key"
                data-testid="ai-revoke-wipe-key-switch"
                checked={wipeKeyOnRevoke}
                disabled={!canWrite || busyAction !== null}
                onCheckedChange={setWipeKeyOnRevoke}
                aria-label={t("aiSettings.revoke.wipeKeyLabel")}
              />
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="tr-muted text-xs">
              {t("aiSettings.revoke.guarantee")}
            </p>
            <Button
              type="button"
              variant="danger"
              size="md"
              data-testid="ai-revoke-all-btn"
              disabled={!canWrite || busyAction !== null}
              onClick={() => void handleRevokeAllConsent()}
            >
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              <span>
                {busyAction === "revoke"
                  ? t("aiSettings.revoke.revoking")
                  : t("aiSettings.revoke.button")}
              </span>
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
