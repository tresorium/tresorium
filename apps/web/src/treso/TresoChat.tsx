import {
  type ModuleKey,
  TRESO_PROPOSAL_KINDS,
  type View,
  type Visibility,
  type WorkspaceKind,
} from "@tresorium/core";
import {
  Badge,
  Button,
  CoinGlintBurst,
  PRIVACY_MASK_TEXT,
  TechNote,
  TresoAvatar,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowRight,
  Camera,
  ChevronDown,
  ChevronUp,
  Compass,
  Eye,
  EyeOff,
  FileText,
  Paperclip,
  PowerOff,
  Send,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Trash2,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  subscribeSessionClear,
  subscribeSessionUserChange,
} from "../session.js";
import { sanitizeSafeImageDataUrl } from "./ActionPreviewCard.js";
import { resolveTresoPose, usePrivacyMode } from "./PrivacyModeContext.js";
import { readBlobAsDataUrl } from "./proposalHandoff.js";
import { rankAndFilterSkills } from "./ranking/rankSkills.js";
import type {
  AiProposalViewDto,
  AiSkillMetaViewDto,
  TresoChatMessage,
  TresoProviderPillInfo,
} from "./tresoChatStore.js";

export interface TresoChatProps {
  readonly variant: "drawer" | "full";
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view: View;
  readonly workspaceKind?: WorkspaceKind;
  readonly workspaceRole?: "owner" | "member" | "viewer";
  readonly country?: string;
  readonly enabledModules?: readonly ModuleKey[];
  readonly receiptsModuleEnabled?: boolean;
  readonly initialShowReceiptsDisabledNotice?: boolean;
  readonly screenId: string;
  readonly subTab?: string | null;
  readonly realSignals?: ReadonlySet<string> | readonly string[];
  readonly initialPrompt?: string;
  readonly messages: readonly TresoChatMessage[];
  readonly skills: readonly AiSkillMetaViewDto[];
  readonly selectedSkillId: string | null;
  readonly isSending: boolean;
  readonly isStagingReceipt?: boolean;
  readonly thinkingStage: 0 | 1 | 2;
  readonly error: string | null;
  readonly notice: string | null;
  readonly celebrating: boolean;
  readonly canQueryNow: boolean;
  readonly canWrite: boolean;
  readonly providerPill: TresoProviderPillInfo;
  readonly disablingAi: boolean;
  readonly onSelectSkill: (skillId: string | null) => void;
  readonly onSendMessage: (
    prompt: string,
    overrideSkillId?: string | null,
  ) => Promise<boolean>;
  readonly onAttachReceipt?: (params: {
    readonly file: File;
    readonly prompt: string;
    readonly visibility: Visibility;
    readonly noAi: boolean;
    readonly previewDataUrl: string | null;
  }) => Promise<boolean>;
  readonly onEnableReceiptsModule?: () => Promise<AiProposalViewDto | null>;
  readonly onClearConversation: () => void;
  readonly onDisableAi: () => Promise<boolean>;
  readonly onOpenAiSettings: () => void;
  readonly onOpenSetup?: () => void;
  readonly onRequestExpand?: () => void;
  readonly renderProposalCard?: (
    proposal: AiProposalViewDto,
  ) => React.ReactNode;
}

export const SCREEN_LABEL_KEY_BY_ID: Readonly<Record<string, string>> = {
  dashboard: "nav.start",
  wealth: "nav.wealthHub",
  valuations: "nav.valuations",
  transactions: "nav.transactionsShort",
  budgets: "nav.budgets",
  goals: "nav.goals",
  accounts: "nav.accounts",
  cashflow: "nav.cashflow",
  investments: "nav.investments",
  net_worth: "nav.netWorth",
  bonds: "nav.bonds",
  retirement: "nav.retirement",
  tax_report: "nav.taxReport",
  crypto: "nav.crypto",
  metals: "nav.metals",
  property: "nav.property",
  subscriptions: "nav.subscriptions",
  methods: "nav.methods",
  forecast: "nav.forecast",
  rules: "nav.rules",
  import: "nav.import",
  banks: "nav.banks",
  connections: "nav.connections",
  capture: "nav.capture",
  archive: "nav.archive",
  receipt: "mobileDock.receipt",
  household: "nav.household",
  settlements: "nav.settlements",
  export: "nav.export",
  assistant: "nav.assistant",
  suggestions: "nav.suggestions",
  ai_settings: "nav.aiSettings",
  security: "nav.security",
  onboarding: "nav.onboarding",
  business: "modules.business.title",
  accountant_pack: "nav.businessAccountant",
  data_health: "modules.data_health.title",
  inbox: "modules.inbox.title",
  projects: "modules.projects.title",
  personal_loans: "modules.personal_loans.title",
  contracts: "modules.contracts.title",
  personal_inflation: "modules.personal_inflation.title",
  emergency_vault: "modules.emergency_vault.title",
  family_allowances: "modules.family_allowances.title",
};

const PROPOSAL_TOOL_SET: ReadonlySet<string> = new Set(
  TRESO_PROPOSAL_KINDS,
);

const DRAWER_PRIMARY_TOPIC_LIMIT = 6;
const MAX_RECEIPT_FILE_BYTES = 20 * 1024 * 1024;

function resolveDefaultAttachmentScope(
  view: View,
  workspaceKind: WorkspaceKind,
): Visibility {
  if (view === "mine") return "private";
  if (view === "ours") return "shared";
  return workspaceKind === "household" ? "shared" : "private";
}

export function TresoChat({
  variant,
  view,
  workspaceKind = "personal",
  workspaceRole,
  country,
  enabledModules,
  receiptsModuleEnabled = true,
  initialShowReceiptsDisabledNotice = false,
  screenId,
  subTab = null,
  realSignals,
  initialPrompt = "",
  messages,
  skills,
  selectedSkillId,
  isSending,
  isStagingReceipt = false,
  thinkingStage,
  error,
  notice,
  celebrating,
  canQueryNow,
  canWrite,
  providerPill,
  disablingAi,
  onSelectSkill,
  onSendMessage,
  onAttachReceipt,
  onEnableReceiptsModule,
  onClearConversation,
  onDisableAi,
  onOpenAiSettings,
  onOpenSetup,
  onRequestExpand,
  renderProposalCard,
}: TresoChatProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked } = usePrivacyMode();
  const [prompt, setPrompt] = React.useState(initialPrompt);
  const [privacySheetOpen, setPrivacySheetOpen] = React.useState(false);
  const [showAllTopics, setShowAllTopics] = React.useState(false);
  const [drawerTopicsOpen, setDrawerTopicsOpen] = React.useState(true);

  // Unified receipt attachment state (CSP-safe data: URL preview only)
  const [pendingFile, setPendingFile] = React.useState<File | null>(null);
  const [pendingThumbDataUrl, setPendingThumbDataUrl] = React.useState<
    string | null
  >(null);
  const [pendingIsPdf, setPendingIsPdf] = React.useState(false);
  const [receiptScope, setReceiptScope] = React.useState<Visibility>(() =>
    resolveDefaultAttachmentScope(view, workspaceKind),
  );
  const [noAiReceipt, setNoAiReceipt] = React.useState(false);
  const [attachmentError, setAttachmentError] = React.useState<string | null>(
    null,
  );
  const [chatPrivacyRevealed, setChatPrivacyRevealed] = React.useState(false);
  // P1-06: Track at most one expanded proposal per multi-proposal assistant message
  const [expandedProposalByMsg, setExpandedProposalByMsg] = React.useState<
    Readonly<Record<string, string | null>>
  >({});

  React.useEffect(() => {
    setChatPrivacyRevealed(false);
  }, [masked, view]);

  const hideChatSensitive = masked && !chatPrivacyRevealed;
  const [showReceiptsDisabledNotice, setShowReceiptsDisabledNotice] =
    React.useState(initialShowReceiptsDisabledNotice);
  const [enablingReceipts, setEnablingReceipts] = React.useState(false);
  const isOwner = workspaceRole === "owner";

  const threadContainerRef = React.useRef<HTMLDivElement | null>(null);
  const messageNodeMapRef = React.useRef<Map<string, HTMLDivElement>>(
    new Map(),
  );
  const prevMessageCountRef = React.useRef<number>(messages.length);
  const receiptInputRef = React.useRef<HTMLInputElement | null>(null);
  const thumbReadGenRef = React.useRef<number>(0);
  const attachmentGenRef = React.useRef<number>(0);

  React.useEffect(() => {
    const resetReveal = () => {
      thumbReadGenRef.current += 1;
      attachmentGenRef.current += 1;
      setChatPrivacyRevealed(false);
      setExpandedProposalByMsg({});
      setPendingFile(null);
      setPendingThumbDataUrl(null);
      setPendingIsPdf(false);
      setNoAiReceipt(false);
      setAttachmentError(null);
    };
    const unsubClear = subscribeSessionClear(resetReveal);
    const unsubUser = subscribeSessionUserChange(resetReveal);
    return () => {
      thumbReadGenRef.current += 1;
      attachmentGenRef.current += 1;
      unsubClear();
      unsubUser();
    };
  }, []);

  React.useEffect(() => {
    thumbReadGenRef.current += 1;
    attachmentGenRef.current += 1;
    setReceiptScope(resolveDefaultAttachmentScope(view, workspaceKind));
    setPendingFile(null);
    setPendingThumbDataUrl(null);
    setPendingIsPdf(false);
    setNoAiReceipt(false);
    setAttachmentError(null);
    setExpandedProposalByMsg({});
  }, [view, workspaceKind]);

  React.useEffect(() => {
    if (initialPrompt.trim().length > 0) {
      setPrompt(initialPrompt);
    }
  }, [initialPrompt]);

  // Auto-collapse topic chips once conversation has messages (or proposals arrive)
  React.useEffect(() => {
    if (variant === "drawer") {
      setDrawerTopicsOpen(messages.length === 0);
      if (messages.length > 0) {
        setShowAllTopics(false);
      }
    } else if (
      messages.length > 0 &&
      messages.some((m) => (m.proposals?.length ?? 0) > 0)
    ) {
      setShowAllTopics(false);
    }
  }, [variant, messages]);

  // Scroll to the proposals header (when proposals arrive) or start of newest assistant message
  React.useEffect(() => {
    const container = threadContainerRef.current;
    const prevCount = prevMessageCountRef.current;
    prevMessageCountRef.current = messages.length;
    if (messages.length === 0 && !isSending) return;

    if (messages.length > prevCount) {
      const newest = messages[messages.length - 1];
      if (newest && newest.role === "assistant") {
        const node = messageNodeMapRef.current.get(newest.id);
        if (node) {
          const proposalAnchor =
            (node.querySelector(
              '[data-testid="treso-multi-proposal-list"]',
            ) as HTMLElement | null) ??
            (node.querySelector(
              '[data-testid="treso-inline-proposals"]',
            ) as HTMLElement | null);

          if (proposalAnchor && (newest.proposals?.length ?? 0) > 0) {
            if (variant === "drawer" && container) {
              const containerRect = container.getBoundingClientRect();
              const targetRect = proposalAnchor.getBoundingClientRect();
              const delta = targetRect.top - containerRect.top - 12;
              if (Number.isFinite(delta) && delta !== 0) {
                container.scrollTop = Math.max(0, container.scrollTop + delta);
              } else {
                container.scrollTop = Math.max(0, node.offsetTop - 12);
              }
            } else if (typeof proposalAnchor.scrollIntoView === "function") {
              proposalAnchor.scrollIntoView({
                behavior: "smooth",
                block: "start",
              });
            }
            return;
          }

          if (variant === "drawer" && container) {
            container.scrollTop = Math.max(0, node.offsetTop - 12);
            return;
          }
        }
      }
    }
    if (variant === "drawer" && container && (isSending || messages.length > prevCount)) {
      container.scrollTop = container.scrollHeight;
    }
  }, [variant, messages, isSending]);

  const screenLabel = t(SCREEN_LABEL_KEY_BY_ID[screenId] ?? "nav.start", {
    defaultValue: t("nav.start"),
  });

  const providerPillText =
    providerPill.kind === "disabled"
      ? t("assistant.providerBadgeOff")
      : t(`tresoChat.providerPills.${providerPill.kind}`);

  const recipientHostLabel =
    providerPill.host ?? t("aiSettings.disclosure.recipientNone");

  const thinkingStageText =
    thinkingStage === 0
      ? t("tresoChat.thinkingStages.stage1")
      : thinkingStage === 1
        ? t("tresoChat.thinkingStages.stage2")
        : t("tresoChat.thinkingStages.stage3");

  const FULL_PRIMARY_TOPIC_LIMIT = 4;
  const canUseOperationalSkills = canWrite && workspaceRole !== "viewer";
  const roleFilteredSkills = React.useMemo(
    () =>
      skills.filter((skill) => {
        if (skill.readOnly === false && !canUseOperationalSkills) {
          return false;
        }
        if (
          skill.name === "workspace-setup-coach" &&
          workspaceRole !== undefined &&
          workspaceRole !== "owner"
        ) {
          return false;
        }
        return true;
      }),
    [skills, canUseOperationalSkills, workspaceRole],
  );
  const rankedSkills = React.useMemo(
    () =>
      rankAndFilterSkills(roleFilteredSkills, {
        screenId,
        subTab,
        realSignals,
        workspaceKind,
        country,
        enabledModules,
        privacyMasked: masked,
      }).map((entry) => entry.skill),
    [
      roleFilteredSkills,
      screenId,
      subTab,
      realSignals,
      workspaceKind,
      country,
      enabledModules,
      masked,
    ],
  );
  const visibleSkills = showAllTopics
    ? rankedSkills
    : rankedSkills.slice(
        0,
        variant === "full"
          ? FULL_PRIMARY_TOPIC_LIMIT
          : DRAWER_PRIMARY_TOPIC_LIMIT,
      );

  const showReceiptScopePill = view === "all" && workspaceKind === "household";
  const busyNow = isSending || isStagingReceipt;

  const clearPendingAttachment = () => {
    thumbReadGenRef.current += 1;
    attachmentGenRef.current += 1;
    setPendingFile(null);
    setPendingThumbDataUrl(null);
    setPendingIsPdf(false);
    setNoAiReceipt(false);
    setAttachmentError(null);
  };

  const handleSelectTopicChip = (skillName: string | null) => {
    const nextSkill = selectedSkillId === skillName ? null : skillName;
    onSelectSkill(nextSkill);
    if (nextSkill && prompt.trim().length === 0) {
      const starter = t(`assistant.skillStarterPrompts.${nextSkill}`, {
        defaultValue: "",
      });
      if (starter.length > 0) {
        setPrompt(starter);
      }
    }
  };

  const handleFileChosen = async (file: File) => {
    setAttachmentError(null);
    setShowReceiptsDisabledNotice(false);
    if (!receiptsModuleEnabled) {
      setShowReceiptsDisabledNotice(true);
      return;
    }
    if (file.size > MAX_RECEIPT_FILE_BYTES) {
      setAttachmentError(t("tresoWorkbench.errors.fileTooLarge"));
      return;
    }
    const isPdf =
      file.type.toLowerCase().includes("pdf") ||
      file.name.toLowerCase().endsWith(".pdf");
    const readGen = ++thumbReadGenRef.current;
    attachmentGenRef.current += 1;
    setPendingFile(file);
    setPendingIsPdf(isPdf);
    setPendingThumbDataUrl(null);
    onRequestExpand?.();

    if (!isPdf && file.type.toLowerCase().startsWith("image/")) {
      try {
        const raw = await readBlobAsDataUrl(file);
        if (thumbReadGenRef.current !== readGen) return;
        setPendingThumbDataUrl(sanitizeSafeImageDataUrl(raw));
      } catch {
        if (thumbReadGenRef.current !== readGen) return;
        setPendingThumbDataUrl(null);
      }
    } else {
      setPendingThumbDataUrl(null);
    }
  };

  const handleSubmit = async (event?: React.FormEvent) => {
    if (event) {
      event.preventDefault();
    }
    if (busyNow) return;
    const trimmed = prompt.trim();

    if (pendingFile && onAttachReceipt) {
      const fileToSend = pendingFile;
      const thumbToSend = pendingThumbDataUrl;
      const attachGen = attachmentGenRef.current;
      // Fail-closed: NEVER clear `pendingFile` or `noAiReceipt` before staging succeeds!
      // If staging fails, both remain active so pressing Enter again NEVER leaks the prompt to AI chat.
      const ok = await onAttachReceipt({
        file: fileToSend,
        prompt: trimmed,
        visibility: receiptScope,
        noAi: noAiReceipt,
        previewDataUrl: thumbToSend,
      });
      if (ok && attachmentGenRef.current === attachGen) {
        clearPendingAttachment();
        setPrompt("");
      }
      return;
    }

    // Fail-closed guard: never send a prompt to external AI while `noAiReceipt` is active
    if (noAiReceipt) return;
    if (!canQueryNow || trimmed.length === 0) return;

    const sent = await onSendMessage(trimmed, selectedSkillId);
    if (sent) {
      setPrompt("");
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSubmit();
    }
  };

  const thinkingPose = resolveTresoPose("thinking", masked);
  const greetingPose = resolveTresoPose(celebrating ? "happy" : "wave", masked);

  const canSubmitComposer =
    !busyNow &&
    ((canQueryNow && prompt.trim().length > 0) ||
      (Boolean(pendingFile) && Boolean(onAttachReceipt) && canWrite));

  const composerElement = (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      data-testid="treso-chat-composer"
      className={
        variant === "drawer"
          ? "space-y-2 border-t border-[var(--tr-border)] bg-[var(--tr-surface)] px-4 py-3"
          : "space-y-2.5 rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-4 shadow-[var(--tr-elev-1)]"
      }
    >
      {showReceiptsDisabledNotice ? (
        <div
          role="status"
          data-testid="treso-receipts-disabled-notice"
          className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)]/45 bg-[var(--tr-warn-soft)] p-2.5 text-xs text-[var(--tr-warn-fg)]"
        >
          <p className="leading-relaxed">
            {isOwner
              ? t("tresoWorkbench.receiptsDisabledNotice")
              : t("tresoWorkbench.receiptsDisabledMemberNotice")}
          </p>
          {isOwner ? (
            <div className="flex flex-wrap items-center gap-2">
              {onEnableReceiptsModule ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={enablingReceipts}
                  data-testid="treso-enable-receipts-proposal-btn"
                  onClick={async () => {
                    if (enablingReceipts) return;
                    setEnablingReceipts(true);
                    try {
                      const created = await onEnableReceiptsModule();
                      if (created) {
                        setShowReceiptsDisabledNotice(false);
                      }
                    } finally {
                      setEnablingReceipts(false);
                    }
                  }}
                >
                  <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("tresoWorkbench.enableReceiptsQuickProposal")}</span>
                </Button>
              ) : null}
              {onOpenSetup ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={onOpenSetup}
                >
                  <span>{t("assistant.openSetup")}</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {error || attachmentError ? (
        <div
          role="alert"
          data-testid="assistant-query-error"
          className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)]/50 px-3 py-2 text-xs text-[var(--tr-danger)]"
        >
          <AlertTriangle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            aria-hidden="true"
          />
          <span>{attachmentError ?? error}</span>
        </div>
      ) : null}

      {pendingFile ? (
        <div
          data-testid="treso-pending-receipt-chip"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2 text-xs"
        >
          <div className="flex min-w-0 items-center gap-2">
            {hideChatSensitive ? (
              <div
                data-testid="treso-pending-thumb-masked"
                title={t("tresoPrivacy.receiptThumbnailHidden")}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)]"
              >
                <EyeOff className="h-4 w-4" aria-hidden="true" />
              </div>
            ) : pendingThumbDataUrl ? (
              <img
                src={pendingThumbDataUrl}
                alt={t("tresoAction.receipt.thumbnailAlt")}
                className="h-9 w-9 shrink-0 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] object-cover"
              />
            ) : pendingIsPdf ? (
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-accent)]">
                <FileText className="h-4 w-4" aria-hidden="true" />
              </div>
            ) : null}
            <div className="min-w-0">
              <p className="truncate font-medium text-[var(--tr-fg)]">
                {hideChatSensitive
                  ? t("tresoPrivacy.attachmentHidden")
                  : pendingFile.name}
              </p>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                {showReceiptScopePill ? (
                  <button
                    type="button"
                    data-testid="treso-receipt-scope-pill"
                    onClick={() =>
                      setReceiptScope((prev) =>
                        prev === "shared" ? "private" : "shared",
                      )
                    }
                    aria-label={t("tresoWorkbench.scopeToggleLabel")}
                    className="inline-flex min-h-[44px] items-center rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--tr-fg)] md:min-h-[26px] md:px-2 md:py-0.5 md:text-[10px]"
                  >
                    {receiptScope === "shared"
                      ? t("viewSwitcher.ours")
                      : t("viewSwitcher.mine")}
                  </button>
                ) : null}
                <button
                  type="button"
                  data-testid="treso-receipt-no-ai-toggle"
                  aria-pressed={noAiReceipt}
                  onClick={() => setNoAiReceipt((prev) => !prev)}
                  className={`inline-flex min-h-[44px] items-center gap-1 rounded-full border px-3 py-1 text-[11px] font-medium md:min-h-[26px] md:px-2 md:py-0.5 md:text-[10px] ${
                    noAiReceipt
                      ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                      : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)]"
                  }`}
                >
                  <ShieldOff className="h-3 w-3 md:h-2.5 md:w-2.5" aria-hidden="true" />
                  <span>{t("tresoWorkbench.noAiToggle")}</span>
                </button>
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={clearPendingAttachment}
            aria-label={t("common.close")}
            className="inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded text-[var(--tr-fg-subtle)] hover:text-[var(--tr-fg)] md:h-7 md:w-7"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      <div className="flex items-end gap-2">
        {onAttachReceipt ? (
          <>
            <input
              ref={receiptInputRef}
              type="file"
              accept="image/*,application/pdf,.jpg,.jpeg,.png,.webp,.pdf"
              data-testid="treso-receipt-input"
              aria-label={t("tresoWorkbench.attachReceipt")}
              className="sr-only"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void handleFileChosen(file);
              }}
            />
            <Button
              type="button"
              variant="secondary"
              size={variant === "drawer" ? "sm" : "md"}
              disabled={busyNow || !canWrite}
              data-testid="treso-receipt-attach-btn"
              aria-label={t("tresoWorkbench.attachReceipt")}
              title={t("tresoWorkbench.attachReceipt")}
              onClick={() => {
                if (!receiptsModuleEnabled) {
                  setShowReceiptsDisabledNotice(true);
                  return;
                }
                receiptInputRef.current?.click();
              }}
              className="min-h-[44px] min-w-[44px] shrink-0 px-2.5 md:min-h-[34px] md:min-w-0"
            >
              <Camera className="h-4 w-4" aria-hidden="true" />
            </Button>
          </>
        ) : null}

        <textarea
          id={
            variant === "full"
              ? "assistant-prompt-input"
              : "treso-prompt-input"
          }
          data-testid="assistant-prompt-input"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={handleKeyDown}
          disabled={(!canQueryNow && !pendingFile) || busyNow}
          maxLength={4000}
          rows={variant === "drawer" ? 2 : 3}
          placeholder={
            pendingFile
              ? t("tresoChat.receiptWithPromptPlaceholder")
              : t("tresoChat.composerPlaceholder")
          }
          aria-label={t("assistant.promptLabel")}
          className="tr-input min-w-0 flex-1 resize-none"
        />
        <Button
          type="submit"
          size={variant === "drawer" ? "sm" : "md"}
          data-testid="assistant-submit-btn"
          disabled={!canSubmitComposer}
          className="min-h-[44px] shrink-0 md:min-h-[34px]"
        >
          <Send className="h-4 w-4" aria-hidden="true" />
          <span>{t("tresoChat.sendButton")}</span>
        </Button>
      </div>
    </form>
  );

  return (
    <div
      data-testid="treso-chat"
      data-variant={variant}
      className={
        variant === "drawer"
          ? "flex min-h-0 flex-1 flex-col bg-[var(--tr-surface)]"
          : "flex flex-col gap-4"
      }
    >
      {/* Context Bar: Provider Pill + Screen Context Chip + Privacy Shield + Clear */}
      <div
        className={
          variant === "drawer"
            ? "space-y-2 border-b border-[var(--tr-border)] bg-[var(--tr-surface)] px-4 py-2.5"
            : "space-y-2.5 rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3.5 shadow-[var(--tr-elev-1)]"
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge
              variant={canQueryNow ? "accent" : "default"}
              className="gap-1 text-[11px]"
              data-testid="treso-provider-pill"
            >
              <Sparkles className="h-3 w-3" aria-hidden="true" />
              <span>{providerPillText}</span>
            </Badge>
            <Badge
              variant="outline"
              className="gap-1 text-[11px]"
              data-testid="treso-context-chip"
            >
              <Compass className="h-3 w-3" aria-hidden="true" />
              <span>
                {t("tresoChat.contextScreenLabel", { screen: screenLabel })}
              </span>
            </Badge>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant={privacySheetOpen ? "primary" : "ghost"}
              size="sm"
              onClick={() => {
                setPrivacySheetOpen((prev) => {
                  const next = !prev;
                  if (next) onRequestExpand?.();
                  return next;
                });
              }}
              aria-expanded={privacySheetOpen}
              data-testid="treso-privacy-shield-btn"
              className="min-h-[44px] px-3 text-xs md:h-7 md:min-h-0 md:px-2"
            >
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("tresoChat.privacyShieldButton")}</span>
            </Button>

            {messages.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onClearConversation}
                disabled={busyNow}
                data-testid="treso-clear-chat-btn"
                className="min-h-[44px] px-3 text-xs md:h-7 md:min-h-0 md:px-2"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("tresoChat.clearConversation")}</span>
              </Button>
            ) : null}
          </div>
        </div>

        {/* Collapsible Privacy Shield Sheet ("Co wysyłam?") — 3 concise points + expandable details */}
        {privacySheetOpen ? (
          <section
            data-testid="treso-privacy-shield-sheet"
            aria-label={t("tresoChat.privacyShieldTitle")}
            className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <p className="font-semibold text-[var(--tr-fg)]">
                  {t("tresoChat.privacyShieldTitle")}
                </p>
                <p className="text-[11px] text-[var(--tr-fg-muted)]">
                  {t("tresoChat.privacyShieldRecipient", {
                    host: recipientHostLabel,
                  })}
                </p>
              </div>
              {canWrite && providerPill.kind !== "disabled" ? (
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  disabled={disablingAi}
                  onClick={() => void onDisableAi()}
                  data-testid="treso-disable-ai-btn"
                  className="min-h-[44px] shrink-0 md:min-h-[32px]"
                >
                  <PowerOff className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {disablingAi
                      ? t("tresoChat.privacyShieldDisablingAi")
                      : t("tresoChat.privacyShieldDisableAi")}
                  </span>
                </Button>
              ) : null}
            </div>

            <ul className="list-disc space-y-1 pl-4 text-[11px] leading-snug text-[var(--tr-fg-muted)]">
              <li>{t("tresoChat.privacyShieldScope")}</li>
              <li data-testid="treso-privacy-shield-revoke-detail">
                {t("tresoChat.privacyShieldRevokeDetail")}
              </li>
              <li
                data-testid="treso-privacy-shield-mask-note"
                className="font-medium text-[var(--tr-fg)]"
              >
                {t("tresoChat.privacyShieldMaskNote")}
              </li>
            </ul>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={onOpenAiSettings}
                className="min-h-[44px] md:min-h-[32px]"
              >
                {t("assistant.openAiSettings")}
              </Button>
            </div>

            <TechNote summary={t("tresoChat.privacyShieldTechSummary")}>
              <div className="space-y-1.5">
                <p>{t("tresoChat.privacyShieldAttachmentsNote")}</p>
                <p>{t("tresoChat.privacyShieldEphemeralNote")}</p>
                <p>{t("tresoChat.privacyShieldTechBody")}</p>
              </div>
            </TechNote>
          </section>
        ) : null}
      </div>

      {/* Full-page variant: Composer right at the VERY TOP above collapsible skills */}
      {variant === "full" ? composerElement : null}

      {/* Topic Chips (compact & collapsible in both drawer and full-page variants) */}
      {rankedSkills.length > 0 ? (
        <section
          aria-label={t("tresoChat.topicsHeading")}
          className={
            variant === "drawer"
              ? "space-y-2 border-b border-[var(--tr-border)] px-4 py-2"
              : "space-y-2.5 rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3.5 shadow-[var(--tr-elev-1)]"
          }
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[var(--tr-fg-muted)]">
              {t("tresoChat.topicsHeading")}
            </span>
            <div className="flex items-center gap-2">
              {variant === "full" && selectedSkillId ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onSelectSkill(null)}
                  className="h-6 px-2 text-xs"
                >
                  {t("assistant.clearSkill")}
                </Button>
              ) : null}
              {variant === "drawer" ? (
                <button
                  type="button"
                  onClick={() => {
                    if (!drawerTopicsOpen) {
                      setDrawerTopicsOpen(true);
                      setShowAllTopics(true);
                    } else if (showAllTopics) {
                      setShowAllTopics(false);
                      if (messages.length > 0) setDrawerTopicsOpen(false);
                    } else {
                      setShowAllTopics(true);
                    }
                  }}
                  data-testid="treso-topics-toggle"
                  className="inline-flex min-h-[44px] items-center gap-1 px-2 text-xs font-medium text-[var(--tr-accent-soft-fg)] hover:underline md:min-h-[28px] md:px-1 md:text-[11px]"
                >
                  <span>
                    {drawerTopicsOpen && showAllTopics
                      ? t("tresoChat.topicsShowLess")
                      : t("tresoChat.topicsShowAll", {
                          count: rankedSkills.length,
                        })}
                  </span>
                  {drawerTopicsOpen && showAllTopics ? (
                    <ChevronUp className="h-3 w-3" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-3 w-3" aria-hidden="true" />
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowAllTopics((prev) => !prev)}
                  data-testid="assistant-skills-toggle"
                  aria-expanded={showAllTopics}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[var(--tr-accent-soft-fg)] hover:underline"
                >
                  <span>
                    {showAllTopics
                      ? t("tresoChat.topicsShowLess")
                      : t("tresoChat.topicsShowAll", {
                          count: rankedSkills.length,
                        })}
                  </span>
                  {showAllTopics ? (
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                </button>
              )}
            </div>
          </div>

          {variant === "full" || drawerTopicsOpen ? (
            <div
              className={
                variant === "drawer"
                  ? "flex max-h-[132px] flex-wrap gap-1.5 overflow-y-auto"
                  : showAllTopics
                    ? "grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3"
                    : "flex flex-wrap gap-1.5"
              }
            >
              {variant === "full" ? (
                <button
                  type="button"
                  onClick={() => handleSelectTopicChip(null)}
                  data-testid="skill-chip-general"
                  aria-pressed={selectedSkillId === null}
                  className={
                    showAllTopics
                      ? `flex flex-col items-start gap-1 rounded-[var(--tr-radius-md)] border p-3 text-left transition ${
                          selectedSkillId === null
                            ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)]/50"
                            : "border-[var(--tr-border)] bg-[var(--tr-surface)] hover:border-[var(--tr-border-strong)]"
                        }`
                      : `inline-flex min-h-[34px] items-center rounded-full border px-3 py-1 text-xs font-medium transition ${
                          selectedSkillId === null
                            ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                            : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg)] hover:border-[var(--tr-border-strong)]"
                        }`
                  }
                >
                  <span className={showAllTopics ? "text-sm font-semibold text-[var(--tr-fg)]" : ""}>
                    {t("assistant.skillGeneral")}
                  </span>
                  {showAllTopics ? (
                    <p className="text-xs leading-relaxed text-[var(--tr-fg-muted)]">
                      {t("assistant.skillGeneralDescription", {
                        count: rankedSkills.length,
                      })}
                    </p>
                  ) : null}
                </button>
              ) : null}

              {visibleSkills.map((skill) => {
                const isSelected = selectedSkillId === skill.name;
                const isOperational =
                  skill.readOnly === false && canUseOperationalSkills;
                const title = t(`assistant.skillCatalog.${skill.name}.title`, {
                  defaultValue: skill.title,
                });
                const desc = t(
                  `assistant.skillCatalog.${skill.name}.description`,
                  {
                    defaultValue: skill.description,
                  },
                );

                if (variant === "drawer" || !showAllTopics) {
                  return (
                    <button
                      key={skill.name}
                      type="button"
                      onClick={() => handleSelectTopicChip(skill.name)}
                      data-testid={`skill-chip-${skill.name}`}
                      data-skill-operational={isOperational ? "true" : "false"}
                      aria-pressed={isSelected}
                      className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition md:min-h-[34px] md:px-2.5 ${
                        isSelected
                          ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                          : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg)] hover:border-[var(--tr-border-strong)] hover:bg-[var(--tr-surface-2)]"
                      }`}
                    >
                      <span>{title}</span>
                      {isOperational ? (
                        <span
                          data-testid="skill-operational-badge"
                          className="inline-flex items-center gap-0.5 rounded-full border border-[var(--tr-accent)]/40 bg-[var(--tr-accent-soft)]/70 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-[var(--tr-accent-soft-fg)]"
                        >
                          <Zap className="h-2.5 w-2.5" aria-hidden="true" />
                          <span>{t("assistant.skillOperationalBadge")}</span>
                        </span>
                      ) : null}
                    </button>
                  );
                }

                return (
                  <button
                    key={skill.name}
                    type="button"
                    onClick={() => handleSelectTopicChip(skill.name)}
                    data-testid={`skill-chip-${skill.name}`}
                    data-skill-operational={isOperational ? "true" : "false"}
                    aria-pressed={isSelected}
                    className={`flex flex-col items-start gap-1.5 rounded-[var(--tr-radius-md)] border p-3 text-left transition ${
                      isSelected
                        ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)]/50"
                        : "border-[var(--tr-border)] bg-[var(--tr-surface)] hover:border-[var(--tr-border-strong)]"
                    }`}
                  >
                    <div className="flex w-full flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-[var(--tr-fg)]">
                        {title}
                      </span>
                      <div className="flex items-center gap-1">
                        {isOperational ? (
                          <Badge
                            variant="outline"
                            data-testid="skill-operational-badge"
                            className="gap-1 text-[10px]"
                          >
                            <Zap className="h-2.5 w-2.5" aria-hidden="true" />
                            <span>{t("assistant.skillOperationalBadge")}</span>
                          </Badge>
                        ) : null}
                        {isSelected ? (
                          <Badge variant="accent">
                            {t("assistant.skillSelectedBadge")}
                          </Badge>
                        ) : null}
                      </div>
                    </div>
                    <p className="text-xs leading-relaxed text-[var(--tr-fg-muted)]">
                      {desc}
                    </p>
                  </button>
                );
              })}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Conversation Thread */}
      <div
        ref={threadContainerRef}
        data-testid="treso-chat-thread"
        className={
          variant === "drawer"
            ? "flex-1 space-y-3 overflow-y-auto bg-[var(--tr-surface)] px-4 py-3.5"
            : "min-h-[260px] space-y-3.5 rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-4 shadow-[var(--tr-elev-1)]"
        }
      >
        {celebrating ? (
          <div className="relative flex justify-center">
            <CoinGlintBurst active={celebrating} />
          </div>
        ) : null}

        {notice ? (
          <div
            role="status"
            data-testid="treso-chat-notice"
            className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2 text-xs text-[var(--tr-fg-muted)]"
          >
            {notice}
          </div>
        ) : null}

        {messages.length === 0 && !busyNow ? (
          <div
            data-testid="treso-chat-empty"
            className="flex flex-col items-center gap-2.5 py-6 text-center"
          >
            <TresoAvatar
              pose={greetingPose}
              size={64}
              breathing={!masked}
              alt={t("treso.drawerTitle")}
            />
            <div className="max-w-sm space-y-1">
              <p className="text-sm font-semibold text-[var(--tr-fg)]">
                {t("tresoChat.emptyGreetingTitle")}
              </p>
              <p className="text-xs leading-relaxed text-[var(--tr-fg-muted)]">
                {t("tresoChat.emptyGreetingBody")}
              </p>
            </div>
          </div>
        ) : null}

        {messages.map((msg) => {
          const isUser = msg.role === "user";
          const proposals = !isUser ? (msg.proposals ?? []) : [];
          const failedProposalCount = !isUser ? (msg.failedProposalCount ?? 0) : 0;
          const hasMultipleProposals =
            proposals.length > 1 && Boolean(renderProposalCard);
          const expandedProposalId = hasMultipleProposals
            ? (expandedProposalByMsg[msg.id] ?? null)
            : null;
          const expandedProposal =
            hasMultipleProposals && expandedProposalId
              ? (proposals.find((p) => p.id === expandedProposalId) ?? null)
              : null;

          const renderProposalStatusBadge = (
            status: AiProposalViewDto["status"],
          ) => {
            if (status === "approved") {
              return (
                <Badge variant="accent" className="text-[10px]">
                  {t("tresoChat.multiProposalStatusApproved")}
                </Badge>
              );
            }
            if (status === "rejected") {
              return (
                <Badge variant="outline" className="text-[10px]">
                  {t("tresoChat.multiProposalStatusRejected")}
                </Badge>
              );
            }
            if (status === "applying") {
              return (
                <Badge variant="warn" className="text-[10px]">
                  {t("assistant.proposalStatus.applying")}
                </Badge>
              );
            }
            return (
              <Badge variant="default" className="text-[10px]">
                {t("tresoChat.multiProposalStatusPending")}
              </Badge>
            );
          };

          const partialFailureBanner =
            !isUser && failedProposalCount > 0 ? (
              <div
                role="status"
                data-testid="treso-proposal-partial-failure"
                data-saved-count={proposals.length}
                data-failed-count={failedProposalCount}
                className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)]/50 bg-[var(--tr-warn-soft)] px-2.5 py-2 text-xs text-[var(--tr-warn-fg)]"
              >
                <AlertTriangle
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--tr-warn)]"
                  aria-hidden="true"
                />
                <span>
                  {proposals.length > 0
                    ? t("tresoChat.partialProposalFailure", {
                        saved: proposals.length,
                        failed: failedProposalCount,
                      })
                    : t("tresoChat.allProposalsFailed", {
                        failed: failedProposalCount,
                      })}
                </span>
              </div>
            ) : null;

          const proposalsBlock =
            !isUser && proposals.length > 0 && renderProposalCard ? (
              hasMultipleProposals ? (
                <div
                  data-testid="treso-inline-proposals"
                  className="space-y-2.5"
                >
                  <section
                    data-testid="treso-multi-proposal-list"
                    data-proposal-count={proposals.length}
                    aria-label={t("tresoChat.multiProposalHeading", {
                      count: proposals.length,
                    })}
                    className="space-y-1.5 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5 text-xs"
                  >
                    <p className="text-[11px] font-bold uppercase tracking-wide text-[var(--tr-fg-muted)]">
                      {t("tresoChat.multiProposalHeading", {
                        count: proposals.length,
                      })}
                    </p>
                    <ul className="space-y-1.5">
                      {proposals.map((proposal, idx) => {
                        const isExpanded = expandedProposal?.id === proposal.id;
                        return (
                          <li
                            key={proposal.id}
                            data-testid={`treso-multi-proposal-item-${proposal.id}`}
                            data-expanded={isExpanded ? "true" : "false"}
                            className={`flex items-center justify-between gap-2 rounded-[var(--tr-radius-xs)] border px-2.5 py-1.5 ${
                              isExpanded
                                ? "border-[var(--tr-accent)] bg-[var(--tr-surface)]"
                                : "border-[var(--tr-border)] bg-[var(--tr-surface)]"
                            }`}
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <p className="truncate font-semibold text-[var(--tr-fg)]">
                                {hideChatSensitive
                                  ? t("tresoChat.multiProposalMaskedItem", {
                                      index: idx + 1,
                                    })
                                  : proposal.title}
                              </p>
                              <div>
                                {renderProposalStatusBadge(proposal.status)}
                              </div>
                            </div>
                            <Button
                              type="button"
                              variant={isExpanded ? "primary" : "secondary"}
                              size="sm"
                              aria-expanded={isExpanded}
                              data-testid={`treso-multi-proposal-toggle-${proposal.id}`}
                              onClick={() => {
                                setExpandedProposalByMsg((prev) => {
                                  const nextId =
                                    prev[msg.id] === proposal.id
                                      ? null
                                      : proposal.id;
                                  if (nextId !== null) onRequestExpand?.();
                                  return { ...prev, [msg.id]: nextId };
                                });
                              }}
                              className="min-h-[44px] shrink-0 px-3 text-xs md:min-h-[30px] md:px-2.5"
                            >
                              {isExpanded
                                ? t("tresoChat.multiProposalCollapse")
                                : t("tresoChat.multiProposalReview")}
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  </section>

                  {expandedProposal ? (
                    <div data-testid="treso-expanded-proposal-slot">
                      {renderProposalCard(expandedProposal)}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div
                  data-testid="treso-inline-proposals"
                  className="space-y-2.5"
                >
                  {renderProposalCard(proposals[0]!)}
                </div>
              )
            ) : null;

          return (
            <div
              key={msg.id}
              ref={(el) => {
                if (el) {
                  messageNodeMapRef.current.set(msg.id, el);
                } else {
                  messageNodeMapRef.current.delete(msg.id);
                }
              }}
              data-testid={`treso-msg-${msg.role}`}
              className={isUser ? "flex justify-end" : "space-y-2"}
            >
              <div
                className={
                  isUser ? "flex w-full justify-end" : "flex items-start gap-2.5"
                }
              >
                {!isUser ? (
                  <div className="shrink-0 pt-0.5">
                    <TresoAvatar
                      pose={resolveTresoPose(
                        celebrating ? "happy" : "calm",
                        masked,
                      )}
                      size={32}
                      alt={t("treso.drawerTitle")}
                    />
                  </div>
                ) : null}

                <div
                  className={
                    isUser
                      ? "max-w-[85%] space-y-1 rounded-[var(--tr-radius-md)] bg-[var(--tr-accent-soft)] px-3.5 py-2.5 text-sm text-[var(--tr-fg)]"
                      : "min-w-0 flex-1 space-y-2.5 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3.5 py-3 text-sm text-[var(--tr-fg)] shadow-[var(--tr-elev-1)]"
                  }
                >
                  {msg.attachmentLabel ? (
                    <div className="inline-flex items-center gap-1 rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--tr-fg-muted)]">
                      <Paperclip className="h-3 w-3" aria-hidden="true" />
                      <span className="max-w-[200px] truncate">
                        {hideChatSensitive
                          ? t("tresoPrivacy.attachmentHidden")
                          : msg.attachmentLabel}
                      </span>
                    </div>
                  ) : null}

                  {hideChatSensitive ? (
                    <div
                      data-testid="treso-chat-msg-masked"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1.5 text-xs text-[var(--tr-fg-muted)]"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <EyeOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>
                          {PRIVACY_MASK_TEXT} ·{" "}
                          {t("tresoPrivacy.chatMaskedPlaceholder")}
                        </span>
                      </span>
                      <button
                        type="button"
                        data-testid="treso-chat-privacy-toggle"
                        onClick={() => setChatPrivacyRevealed(true)}
                        className="inline-flex min-h-[44px] items-center gap-1 rounded-full border border-[var(--tr-border-strong)] bg-[var(--tr-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--tr-fg)] hover:border-[var(--tr-accent)] md:min-h-[28px] md:px-2 md:py-0.5"
                      >
                        <Eye className="h-3 w-3" aria-hidden="true" />
                        <span>{t("tresoPrivacy.chatRevealAction")}</span>
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-1">
                      {masked ? (
                        <div className="flex justify-end">
                          <button
                            type="button"
                            data-testid="treso-chat-privacy-toggle"
                            onClick={() => setChatPrivacyRevealed(false)}
                            className="inline-flex min-h-[44px] items-center gap-1 rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-1 text-[11px] font-medium text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)] md:min-h-[26px] md:px-2 md:py-0.5 md:text-[10px]"
                          >
                            <EyeOff className="h-3 w-3" aria-hidden="true" />
                            <span>{t("tresoPrivacy.chatHideAction")}</span>
                          </button>
                        </div>
                      ) : null}
                      <div className="whitespace-pre-wrap leading-relaxed">
                        {msg.content}
                      </div>
                    </div>
                  )}

                  {/* Full-page variant keeps proposal cards inside the wide assistant bubble */}
                  {variant === "full" ? partialFailureBanner : null}
                  {variant === "full" ? proposalsBlock : null}

                  {/* Collapsible deterministic tool citations */}
                  {!isUser &&
                  msg.toolCallsUsed &&
                  msg.toolCallsUsed.length > 0 ? (
                    <details
                      data-testid="treso-tool-citations"
                      className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-0.5 text-xs md:py-1.5"
                    >
                      <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-1.5 py-2 font-medium text-[var(--tr-fg-muted)] md:min-h-[28px] md:py-0.5">
                        <Wrench className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <span>
                          {t("tresoChat.citationsSummary", {
                            count: msg.toolCallsUsed.length,
                          })}
                        </span>
                      </summary>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {msg.toolCallsUsed.map((toolName, idx) => (
                          <Badge
                            key={`${toolName}-${idx}`}
                            variant={
                              PROPOSAL_TOOL_SET.has(toolName) ? "warn" : "outline"
                            }
                          >
                            <span className="font-mono text-[10px]">
                              {toolName}
                            </span>
                            <span className="ml-1 opacity-80">
                              ·{" "}
                              {PROPOSAL_TOOL_SET.has(toolName)
                                ? t("assistant.toolCitationProposal")
                                : t("assistant.toolCitationReadonly")}
                            </span>
                          </Badge>
                        ))}
                      </div>
                    </details>
                  ) : null}
                </div>
              </div>

              {/* P1-06: Drawer variant renders proposal cards at full 100% drawer width below the avatar row */}
              {variant === "drawer" ? partialFailureBanner : null}
              {variant === "drawer" ? proposalsBlock : null}
            </div>
          );
        })}

        {/* Staged Thinking / Receipt Staging Indicator */}
        {busyNow ? (
          <div
            data-testid="treso-thinking-stage"
            role="status"
            aria-live="polite"
            className="flex items-center gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3.5 py-3"
          >
            <TresoAvatar
              pose={thinkingPose}
              size={32}
              breathing={!masked}
              alt={t("treso.drawerTitle")}
            />
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="text-xs font-semibold text-[var(--tr-fg)]">
                {isStagingReceipt
                  ? t("tresoWorkbench.stagingReceiptStatus")
                  : thinkingStageText}
              </p>
              <p className="text-[11px] text-[var(--tr-fg-muted)]">
                {t("assistant.viewBadge", {
                  view: t(`viewSwitcher.${view}`, { defaultValue: view }),
                })}
              </p>
            </div>
          </div>
        ) : null}

        <div />
      </div>

      {/* Drawer variant keeps composer pinned at the bottom */}
      {variant === "drawer" ? composerElement : null}
    </div>
  );
}
