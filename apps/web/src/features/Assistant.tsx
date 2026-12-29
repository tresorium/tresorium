import { useQuery } from "@tanstack/react-query";
import {
  isRegisteredProposalKind,
  READONLY_AI_TOOL_NAMES,
  type View,
  type WorkspaceKind,
} from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  MoneyAmount,
  StatePanel,
  TechNote,
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Pencil,
  RefreshCw,
  Server,
  Sparkles,
  Terminal,
  XCircle,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import {
  type FinancialQueryScope,
  financialQueryKey,
  STALE_TIME_MS,
} from "../queryClient.js";
import { subscribeSessionClear } from "../session.js";
import {
  ActionPreviewCard,
  formatShortDayDisplay,
  isMonetaryProposalKind,
  mapProposalActionError,
  redactMonetaryTextForPrivacy,
  type TresoReferenceAccount,
  type TresoReferenceAsset,
  type TresoReferenceCategory,
  type TresoReferenceData,
  type TresoReferenceLocalParty,
  type TresoReferencePaymentMethod,
  type TresoReferencePortfolio,
  type TresoReferenceTag,
} from "../treso/ActionPreviewCard.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import { useTresoContextState } from "../treso/context/TresoContext.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import {
  approveProposalAndInvalidate,
  createTresoLocalProposal,
  rejectProposalAction,
} from "../treso/proposalHandoff.js";
import { rankAndFilterSkills } from "../treso/ranking/rankSkills.js";
import { TresoChat } from "../treso/TresoChat.js";
import type {
  AiProposalBudgetPayloadViewDto,
  AiProposalGoalPayloadViewDto,
  AiProposalRulePayloadViewDto,
  AiProposalViewDto,
  AiSkillMetaViewDto,
} from "../treso/tresoChatStore.js";
import { useTresoChat } from "../treso/useTresoChat.js";
import type { AiSettingsViewDto } from "./AiSettings.js";

export type {
  AiProposalBudgetPayloadViewDto,
  AiProposalGoalPayloadViewDto,
  AiProposalRulePayloadViewDto,
  AiProposalViewDto,
  AiSkillMetaViewDto,
};

interface ListAiProposalsResultDto {
  readonly view: View;
  readonly moduleEnabled: boolean;
  readonly canWrite: boolean;
  readonly proposals: readonly AiProposalViewDto[];
}

interface ListAssistantSkillsResultDto {
  readonly skills: readonly AiSkillMetaViewDto[];
}

export interface AssistantProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view: View;
  readonly workspaceKind?: WorkspaceKind;
  readonly userId: string;
  readonly workspaceId: string;
  readonly aiAssistantEnabled: boolean;
  readonly initialPrompt?: string;
  readonly onInitialPromptConsumed?: () => void;
  readonly onOpenAiSettings: () => void;
  readonly onOpenSecurity: () => void;
  readonly onOpenSetup: () => void;
  readonly onOpenLocalTreso?: () => void;
  readonly onNavigate?: (path: string) => void;
  readonly onEditProposal?: (proposal: AiProposalViewDto) => void;
}

const READONLY_MCP_TOOLS = READONLY_AI_TOOL_NAMES;

export function isProposalDecidableForSourceMode(
  proposal: AiProposalViewDto,
  canWrite: boolean,
  aiAssistantModuleEnabled: boolean,
): boolean {
  if (!canWrite) return false;
  const sourceMode = proposal.sourceMode ?? "assistant_llm";
  if (sourceMode === "assistant_llm" && !aiAssistantModuleEnabled) {
    return false;
  }
  return true;
}

function formatDateTimeDisplay(iso: string | null, fmtLocale: string): string {
  if (!iso) return "—";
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

function isProposalExpired(proposal: AiProposalViewDto): boolean {
  if (proposal.status !== "pending") return false;
  const expiresMs = Date.parse(proposal.expiresAt);
  return !Number.isNaN(expiresMs) && expiresMs <= Date.now();
}

export function Assistant({
  locale,
  baseCurrency,
  view,
  workspaceKind = "personal",
  userId,
  workspaceId,
  aiAssistantEnabled,
  initialPrompt = "",
  onInitialPromptConsumed,
  onOpenAiSettings,
  onOpenSecurity,
  onOpenSetup,
  onOpenLocalTreso,
  onNavigate,
  onEditProposal,
}: AssistantProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked: isPrivacyMasked } = useUiPrivacyMask();
  const tresoCtx = useTresoContextState();
  const [capturedInitialPrompt] = React.useState(initialPrompt);
  const [highlightedProposalId, setHighlightedProposalId] = React.useState<
    string | null
  >(null);
  const [revealedLegacyIds, setRevealedLegacyIds] = React.useState<
    ReadonlySet<string>
  >(() => new Set());
  React.useEffect(() => {
    setRevealedLegacyIds(new Set());
  }, [isPrivacyMasked, view, workspaceId]);
  React.useEffect(() => {
    if (initialPrompt && initialPrompt.trim().length > 0) {
      onInitialPromptConsumed?.();
    }
  }, [initialPrompt, onInitialPromptConsumed]);
  const fmtLocale = getFormattingLocale(locale);

  const [loadState, setLoadState] = React.useState<
    "loading" | "ready" | "error"
  >("loading");
  const [aiSettings, setAiSettings] = React.useState<AiSettingsViewDto | null>(
    null,
  );
  const [skills, setSkills] = React.useState<readonly AiSkillMetaViewDto[]>([]);
  const [proposals, setProposals] = React.useState<
    readonly AiProposalViewDto[]
  >([]);
  const [serverModuleEnabled, setServerModuleEnabled] =
    React.useState<boolean>(aiAssistantEnabled);
  const [canWrite, setCanWrite] = React.useState<boolean>(false);

  const queryScope: FinancialQueryScope = React.useMemo(
    () => ({ userId, workspaceId, view }),
    [userId, workspaceId, view],
  );
  const canLoadRefData = Boolean(userId) && Boolean(workspaceId);

  const accountsQuery = useQuery({
    queryKey: financialQueryKey(queryScope, "accounts"),
    enabled: canLoadRefData,
    staleTime: STALE_TIME_MS.reference,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/accounts?view=${encodeURIComponent(view)}`,
        { credentials: "include", cache: "no-store", signal },
      );
      if (!res.ok) return [] as TresoReferenceAccount[];
      const json = (await res.json()) as {
        accounts?: readonly TresoReferenceAccount[];
      };
      return json.accounts ?? [];
    },
  });

  const categoriesQuery = useQuery({
    queryKey: financialQueryKey(queryScope, "categories"),
    enabled: canLoadRefData,
    staleTime: STALE_TIME_MS.reference,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/categories?view=${encodeURIComponent(view)}`,
        { credentials: "include", cache: "no-store", signal },
      );
      if (!res.ok) return [] as TresoReferenceCategory[];
      const json = (await res.json()) as {
        categories?: readonly TresoReferenceCategory[];
      };
      return json.categories ?? [];
    },
  });

  const tagsQuery = useQuery({
    queryKey: financialQueryKey(queryScope, "tags"),
    enabled: canLoadRefData,
    staleTime: STALE_TIME_MS.reference,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/tags?view=${encodeURIComponent(view)}`,
        { credentials: "include", cache: "no-store", signal },
      );
      if (!res.ok) return [] as TresoReferenceTag[];
      const json = (await res.json()) as {
        tags?: readonly TresoReferenceTag[];
      };
      return json.tags ?? [];
    },
  });

  const enabledModulesSet = React.useMemo(
    () => new Set(tresoCtx.enabledModules ?? []),
    [tresoCtx.enabledModules],
  );

  const paymentMethodsQuery = useQuery({
    queryKey: financialQueryKey(queryScope, "paymentMethods"),
    enabled: canLoadRefData && enabledModulesSet.has("subscriptions_cards"),
    staleTime: STALE_TIME_MS.reference,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/payment-methods?view=${encodeURIComponent(view)}`,
        { credentials: "include", cache: "no-store", signal },
      );
      if (!res.ok) return [] as TresoReferencePaymentMethod[];
      const json = (await res.json()) as {
        paymentMethods?: readonly TresoReferencePaymentMethod[];
      };
      return json.paymentMethods ?? [];
    },
  });

  const localPartiesQuery = useQuery({
    queryKey: financialQueryKey(queryScope, "localParties"),
    enabled: canLoadRefData && enabledModulesSet.has("personal_loans"),
    staleTime: STALE_TIME_MS.reference,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/local-parties?view=${encodeURIComponent(view)}`,
        { credentials: "include", cache: "no-store", signal },
      );
      if (!res.ok) return [] as TresoReferenceLocalParty[];
      const json = (await res.json()) as {
        parties?: readonly TresoReferenceLocalParty[];
      };
      return json.parties ?? [];
    },
  });

  const portfoliosQuery = useQuery({
    queryKey: financialQueryKey(queryScope, "portfolios"),
    enabled: canLoadRefData && enabledModulesSet.has("investments_net_worth"),
    staleTime: STALE_TIME_MS.reference,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/portfolios?view=${encodeURIComponent(view)}`,
        { credentials: "include", cache: "no-store", signal },
      );
      if (!res.ok) return [] as TresoReferencePortfolio[];
      const json = (await res.json()) as {
        portfolios?: readonly TresoReferencePortfolio[];
      };
      return json.portfolios ?? [];
    },
  });

  const assetsQuery = useQuery({
    queryKey: financialQueryKey(queryScope, "assets"),
    enabled: canLoadRefData && enabledModulesSet.has("investments_net_worth"),
    staleTime: STALE_TIME_MS.reference,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/assets/overview?view=${encodeURIComponent(view)}`,
        { credentials: "include", cache: "no-store", signal },
      );
      if (!res.ok) return [] as TresoReferenceAsset[];
      const json = (await res.json()) as {
        properties?: readonly TresoReferenceAsset[];
      };
      return json.properties ?? [];
    },
  });

  const workspaceRoleQuery = useQuery({
    queryKey: financialQueryKey(queryScope, "workspaceRole"),
    enabled: canLoadRefData,
    staleTime: STALE_TIME_MS.reference,
    queryFn: async ({ signal }) => {
      const res = await fetch("/api/v1/workspaces", {
        credentials: "include",
        cache: "no-store",
        signal,
      });
      if (!res.ok) return undefined;
      const json = (await res.json()) as {
        workspaces?: readonly {
          readonly id: string;
          readonly role?: "owner" | "member" | "viewer";
        }[];
      };
      return json.workspaces?.find((w) => w.id === workspaceId)?.role;
    },
  });

  const referenceData: TresoReferenceData = React.useMemo(
    () => ({
      accounts: accountsQuery.data ?? [],
      categories: categoriesQuery.data ?? [],
      tags: tagsQuery.data ?? [],
      paymentMethods: paymentMethodsQuery.data ?? [],
      localParties: localPartiesQuery.data ?? [],
      portfolios: portfoliosQuery.data ?? [],
      assets: assetsQuery.data ?? [],
    }),
    [
      accountsQuery.data,
      categoriesQuery.data,
      tagsQuery.data,
      paymentMethodsQuery.data,
      localPartiesQuery.data,
      portfoliosQuery.data,
      assetsQuery.data,
    ],
  );

  const categoryNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const cat of referenceData.categories) {
      map.set(cat.id, cat.name);
    }
    return map;
  }, [referenceData.categories]);

  const [decidingId, setDecidingId] = React.useState<string | null>(null);
  const [decidingAction, setDecidingAction] = React.useState<
    "approve" | "reject" | null
  >(null);
  const [feedbackMessage, setFeedbackMessage] = React.useState<string | null>(
    null,
  );
  const [decisionError, setDecisionError] = React.useState<string | null>(null);
  const [copiedMcpUrl, setCopiedMcpUrl] = React.useState<boolean>(false);
  const [mcpOpen, setMcpOpen] = React.useState<boolean>(false);
  const [disabledSkillsOpen, setDisabledSkillsOpen] = React.useState<boolean>(false);
  const [historyOpen, setHistoryOpen] = React.useState<boolean>(false);

  const loadSeqRef = React.useRef<number>(0);
  const loadAbortRef = React.useRef<AbortController | null>(null);
  const decisionSeqRef = React.useRef<number>(0);
  const decisionAbortRef = React.useRef<AbortController | null>(null);

  const wipeLocalState = React.useCallback(() => {
    loadSeqRef.current += 1;
    decisionSeqRef.current += 1;
    loadAbortRef.current?.abort();
    decisionAbortRef.current?.abort();
    setAiSettings(null);
    setSkills([]);
    setProposals([]);
    setCanWrite(false);
    setFeedbackMessage(null);
    setDecisionError(null);
    setDecidingId(null);
    setDecidingAction(null);
  }, []);

  React.useEffect(() => {
    const unsubscribe = subscribeSessionClear(() => {
      wipeLocalState();
    });
    return () => {
      unsubscribe();
      loadSeqRef.current += 1;
      decisionSeqRef.current += 1;
      loadAbortRef.current?.abort();
      decisionAbortRef.current?.abort();
    };
  }, [wipeLocalState]);

  const loadWorkspaceData = React.useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;

    setLoadState("loading");
    setDecisionError(null);
    try {
      const [settingsRes, skillsRes, proposalsRes] = await Promise.all([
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
        fetch(
          `/api/v1/assistant/proposals?view=${encodeURIComponent(view)}&limit=50`,
          {
            credentials: "include",
            cache: "no-store",
            signal: controller.signal,
          },
        ),
      ]);

      if (seq !== loadSeqRef.current) return;
      if (!settingsRes.ok || !skillsRes.ok || !proposalsRes.ok) {
        setLoadState("error");
        return;
      }

      const [settingsJson, skillsJson, proposalsJson] = (await Promise.all([
        settingsRes.json(),
        skillsRes.json(),
        proposalsRes.json(),
      ])) as [
        AiSettingsViewDto,
        ListAssistantSkillsResultDto,
        ListAiProposalsResultDto,
      ];

      if (seq !== loadSeqRef.current) return;
      setAiSettings(settingsJson);
      setSkills(skillsJson.skills);
      setProposals(proposalsJson.proposals);
      setServerModuleEnabled(proposalsJson.moduleEnabled);
      setCanWrite(proposalsJson.canWrite);
      setLoadState("ready");
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (seq !== loadSeqRef.current) return;
      setLoadState("error");
    }
  }, [view]);

  React.useEffect(() => {
    void loadWorkspaceData();
  }, [loadWorkspaceData]);

  const effectiveModuleEnabled = aiAssistantEnabled && serverModuleEnabled;

  const handleProposalsCreated = React.useCallback(
    (created: readonly AiProposalViewDto[]) => {
      setProposals((prev) => {
        const createdIds = new Set(created.map((p) => p.id));
        return [...created, ...prev.filter((p) => !createdIds.has(p.id))];
      });
    },
    [],
  );

  const rankedSkills = React.useMemo(
    () =>
      rankAndFilterSkills(skills, {
        screenId: "assistant",
        subTab: tresoCtx.subTab,
        realSignals: tresoCtx.realSignals,
        workspaceKind,
        country: tresoCtx.country,
        enabledModules: tresoCtx.enabledModules,
        privacyMasked: isPrivacyMasked,
      }).map((entry) => entry.skill),
    [
      skills,
      tresoCtx.subTab,
      tresoCtx.realSignals,
      workspaceKind,
      tresoCtx.country,
      tresoCtx.enabledModules,
      isPrivacyMasked,
    ],
  );

  const chat = useTresoChat({
    userId,
    workspaceId,
    view,
    screenId: "assistant",
    subTab: tresoCtx.subTab,
    aiAssistantEnabled: effectiveModuleEnabled,
    active: loadState === "ready",
    externalAiSettings: aiSettings,
    externalSkills: skills,
    externalCanWrite: canWrite,
    externalCategories: categoryNameById,
    onProposalsCreated: handleProposalsCreated,
    onAiSettingsChanged: (updated) => setAiSettings(updated),
  });

  const hasAssistantConsent = Boolean(
    aiSettings &&
      aiSettings.providerMode !== "disabled" &&
      aiSettings.consents.assistant,
  );
  const localEngineMissing = Boolean(
    aiSettings &&
      aiSettings.providerMode === "local_operator" &&
      !aiSettings.localOperator.available,
  );
  const canQueryNow =
    effectiveModuleEnabled && hasAssistantConsent && !localEngineMissing;

  const assistantSubTab = !effectiveModuleEnabled
    ? "disabled"
    : !hasAssistantConsent
      ? "opt_in"
      : localEngineMissing
        ? "local_unavailable"
        : "chat";

  const assistantSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (loadState !== "ready") return [];
    const out: TresoSignalId[] = [];
    if (!effectiveModuleEnabled || aiSettings?.providerMode === "disabled") {
      out.push("ai_disabled_mode_a");
    } else if (!hasAssistantConsent) {
      out.push("ai_consent_missing");
    }
    if (localEngineMissing) {
      out.push("ai_local_unavailable");
    }
    if (
      proposals.some(
        (p) =>
          (p.status === "pending" && !isProposalExpired(p)) ||
          p.status === "applying",
      )
    ) {
      out.push("ai_pending_proposals");
    }
    return out;
  }, [
    loadState,
    effectiveModuleEnabled,
    aiSettings?.providerMode,
    hasAssistantConsent,
    localEngineMissing,
    proposals,
  ]);

  useTresoScreen({
    screenId: "assistant",
    subTab: assistantSubTab,
    realSignals: assistantSignals,
    dataState: !effectiveModuleEnabled ? "disabled" : loadState,
  });

  const mcpEndpointUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/v1/mcp`
      : "/api/v1/mcp";

  const handleProposalDecision = async (
    proposal: AiProposalViewDto,
    action: "approve" | "reject",
  ) => {
    if (
      action === "approve" &&
      isPrivacyMasked &&
      Boolean(proposal.budgetProposal || proposal.goalProposal) &&
      !revealedLegacyIds.has(proposal.id)
    ) {
      return;
    }
    if (
      !isProposalDecidableForSourceMode(
        proposal,
        canWrite,
        effectiveModuleEnabled,
      ) ||
      decidingId !== null
    ) {
      return;
    }
    decisionAbortRef.current?.abort();
    const controller = new AbortController();
    decisionAbortRef.current = controller;
    const seq = ++decisionSeqRef.current;

    setDecisionError(null);
    setFeedbackMessage(null);
    setDecidingId(proposal.id);
    setDecidingAction(action);

    try {
      const result =
        action === "approve"
          ? await approveProposalAndInvalidate(proposal, {
              view,
              signal: controller.signal,
            })
          : await rejectProposalAction(proposal, {
              signal: controller.signal,
            });
      if (seq !== decisionSeqRef.current) return;

      if (!result.ok || !result.proposal) {
        setDecisionError(
          mapProposalActionError(result, (key, opts) =>
            opts ? String(t(key, opts)) : String(t(key)),
          ).message,
        );
        return;
      }

      const updated = result.proposal;
      setProposals((prev) =>
        prev.map((item) => (item.id === proposal.id ? updated : item)),
      );
      chat.updateProposalInChat(updated);
      if (action === "approve") {
        chat.triggerCelebration();
      }
      setFeedbackMessage(
        action === "approve"
          ? t("assistant.feedback.approved")
          : t("assistant.feedback.rejected"),
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (seq !== decisionSeqRef.current) return;
      setDecisionError(t("assistant.errors.decisionFailed"));
    } finally {
      if (seq === decisionSeqRef.current) {
        setDecidingId(null);
        setDecidingAction(null);
      }
    }
  };

  const handleCopyMcpUrl = async () => {
    try {
      await navigator.clipboard.writeText(mcpEndpointUrl);
      setCopiedMcpUrl(true);
      window.setTimeout(() => setCopiedMcpUrl(false), 1800);
    } catch {
      setCopiedMcpUrl(false);
    }
  };

  const sortedProposals = React.useMemo(() => {
    const rank = (p: AiProposalViewDto): number => {
      if (p.status === "applying") return 0;
      if (p.status === "pending" && !isProposalExpired(p)) return 1;
      if (p.status === "pending") return 2;
      return 3;
    };
    return [...proposals].sort((a, b) => rank(a) - rank(b));
  }, [proposals]);

  const activeProposals = React.useMemo(
    () =>
      sortedProposals.filter(
        (p) =>
          p.status === "applying" ||
          (p.status === "pending" && !isProposalExpired(p)),
      ),
    [sortedProposals],
  );

  const historyProposals = React.useMemo(
    () =>
      sortedProposals.filter(
        (p) =>
          p.status !== "applying" &&
          !(p.status === "pending" && !isProposalExpired(p)),
      ),
    [sortedProposals],
  );

  const proposalsById = React.useMemo(() => {
    const map = new Map<string, AiProposalViewDto>();
    for (const p of proposals) {
      map.set(p.id, p);
    }
    return map;
  }, [proposals]);

  const focusProposalInQueue = React.useCallback(
    (proposalId: string) => {
      setHighlightedProposalId(proposalId);
      const isInHistory = historyProposals.some((p) => p.id === proposalId);
      if (isInHistory) {
        setHistoryOpen(true);
      }
      const scrollToTarget = () => {
        if (typeof document === "undefined") return;
        const target = document.getElementById(
          `assistant-proposal-${proposalId}`,
        );
        if (target) {
          focusDomElementSafely(target);
        }
      };
      if (isInHistory && typeof window !== "undefined") {
        window.setTimeout(scrollToTarget, 60);
      } else {
        scrollToTarget();
      }
      window.setTimeout(() => {
        setHighlightedProposalId((prev) => (prev === proposalId ? null : prev));
      }, 2400);
    },
    [historyProposals],
  );

  const receiptsModuleEnabled = tresoCtx.enabledModules.includes(
    "receipts_invoices",
  );

  if (loadState === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="assistant-loading-state"
        title={t("assistant.loadingTitle")}
        description={t("assistant.loadingDescription")}
      />
    );
  }

  if (loadState === "error") {
    return (
      <StatePanel
        state="error"
        testId="assistant-error-state"
        title={t("assistant.loadErrorTitle")}
        description={t("assistant.loadErrorDescription")}
        action={
          <Button
            type="button"
            variant="secondary"
            onClick={() => void loadWorkspaceData()}
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            {t("assistant.retry")}
          </Button>
        }
      />
    );
  }

  return (
    <div
      className="mx-auto flex w-full max-w-5xl flex-col gap-6"
      data-testid="assistant-page"
    >
      {/* Header */}
      <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <h1 className="text-2xl font-semibold tracking-tight text-[var(--tr-fg)]">
            {t("assistant.title")}
          </h1>
          <p className="max-w-2xl text-sm text-[var(--tr-fg-muted)]">
            {t("assistant.subtitle")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">
            {t("assistant.viewBadge", {
              view: t(`viewSwitcher.${view}`, { defaultValue: view }),
            })}
          </Badge>
        </div>
      </header>

      {/* Module Disabled / Opt-in Consent Banners (zero outbound calls!) */}
      {!effectiveModuleEnabled ? (
        <Card
          className="border-[var(--tr-warning)]/40 bg-[var(--tr-surface)]"
          data-testid="assistant-module-disabled-banner"
        >
          <CardContent className="flex flex-col gap-4 py-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <AlertTriangle
                className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tr-warning)]"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-[var(--tr-fg)]">
                  {t("assistant.moduleDisabledTitle")}
                </p>
                <p className="text-sm text-[var(--tr-fg-muted)]">
                  {t("assistant.moduleDisabledDescription")}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {onOpenLocalTreso ? (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={onOpenLocalTreso}
                  data-testid="assistant-open-local-treso-btn"
                >
                  <Sparkles className="h-4 w-4" aria-hidden="true" />
                  <span>{t("assistant.openLocalTreso")}</span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="primary"
                onClick={onOpenSetup}
              >
                {t("assistant.openSetup")}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : !hasAssistantConsent ? (
        <Card
          className="border-[var(--tr-accent)]/40 bg-[var(--tr-surface)]"
          data-testid="assistant-optin-banner"
        >
          <CardContent className="flex flex-col gap-4 py-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <Lock
                className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-[var(--tr-fg)]">
                  {t("assistant.optInRequiredTitle")}
                </p>
                <p className="text-sm text-[var(--tr-fg-muted)]">
                  {t("assistant.optInRequiredDescription")}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {onOpenLocalTreso ? (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={onOpenLocalTreso}
                  data-testid="assistant-open-local-treso-btn"
                >
                  <Sparkles className="h-4 w-4" aria-hidden="true" />
                  <span>{t("assistant.openLocalTreso")}</span>
                </Button>
              ) : null}
              <Button
                type="button"
                onClick={onOpenAiSettings}
                data-testid="assistant-open-ai-settings-btn"
              >
                {t("assistant.openAiSettings")}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : localEngineMissing ? (
        <Card
          className="border-[var(--tr-warning)]/40 bg-[var(--tr-surface)]"
          data-testid="assistant-local-unavailable-banner"
        >
          <CardContent className="flex flex-col gap-4 py-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <Server
                className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tr-warning)]"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-[var(--tr-fg)]">
                  {t("assistant.localUnavailableTitle")}
                </p>
                <p className="text-sm text-[var(--tr-fg-muted)]">
                  {t("assistant.localUnavailableDescription")}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {onOpenLocalTreso ? (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={onOpenLocalTreso}
                  data-testid="assistant-open-local-treso-btn"
                >
                  <Sparkles className="h-4 w-4" aria-hidden="true" />
                  <span>{t("assistant.openLocalTreso")}</span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="secondary"
                onClick={onOpenAiSettings}
              >
                {t("assistant.openAiSettings")}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* When AI is disabled: compact preview of available skills instead of heavy disabled chat chrome */}
      {!canQueryNow ? (
        rankedSkills.length > 0 ? (
          <Collapsible
            open={disabledSkillsOpen}
            onOpenChange={setDisabledSkillsOpen}
          >
            <Card data-testid="assistant-disabled-skills-card">
              <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 py-4">
                <div className="space-y-0.5">
                  <CardTitle className="text-base">
                    {t("tresoChat.topicsHeading")}
                  </CardTitle>
                  <CardDescription>
                    {t("assistant.disabledSkillsHint", {
                      count: rankedSkills.length,
                    })}
                  </CardDescription>
                </div>
                <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="assistant-skills-toggle"
                  >
                    <ChevronDown
                      className={`h-4 w-4 transition-transform ${disabledSkillsOpen ? "rotate-180" : ""}`}
                      aria-hidden="true"
                    />
                    <span>
                      {disabledSkillsOpen
                        ? t("tresoChat.topicsShowLess")
                        : t("tresoChat.topicsShowAll", {
                            count: rankedSkills.length,
                          })}
                    </span>
                  </Button>
                </CollapsibleTrigger>
              </CardHeader>
              <CollapsibleContent>
                <CardContent className="pt-0">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {rankedSkills.map((skill) => {
                      const title = t(
                        `assistant.skillCatalog.${skill.name}.title`,
                        { defaultValue: skill.title },
                      );
                      const desc = t(
                        `assistant.skillCatalog.${skill.name}.description`,
                        { defaultValue: skill.description },
                      );
                      return (
                        <div
                          key={skill.name}
                          data-testid={`skill-chip-${skill.name}`}
                          className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-left"
                        >
                          <p className="text-sm font-semibold text-[var(--tr-fg)]">
                            {title}
                          </p>
                          <p className="mt-1 text-xs leading-relaxed text-[var(--tr-fg-muted)]">
                            {desc}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </CardContent>
              </CollapsibleContent>
            </Card>
          </Collapsible>
        ) : null
      ) : (
      /* Shared Multi-Turn TresoChat Host (Expanded Full-Width Variant with Composer at top) */
      <TresoChat
        variant="full"
        locale={locale}
        baseCurrency={baseCurrency}
        view={view}
        screenId="assistant"
        subTab={tresoCtx.subTab}
        realSignals={tresoCtx.realSignals}
        workspaceKind={workspaceKind}
        workspaceRole={workspaceRoleQuery.data}
        country={tresoCtx.country}
        enabledModules={tresoCtx.enabledModules}
        receiptsModuleEnabled={receiptsModuleEnabled}
        initialPrompt={capturedInitialPrompt || initialPrompt}
        messages={chat.messages}
        skills={skills}
        selectedSkillId={chat.selectedSkillId}
        isSending={chat.isSending}
        isStagingReceipt={chat.isStagingReceipt}
        thinkingStage={chat.thinkingStage}
        error={chat.error}
        notice={chat.notice}
        celebrating={chat.celebrating}
        canQueryNow={canQueryNow}
        canWrite={canWrite}
        providerPill={chat.providerPill}
        disablingAi={chat.disablingAi}
        onSelectSkill={chat.selectSkill}
        onSendMessage={chat.sendMessage}
        onAttachReceipt={chat.attachReceiptInChat}
        onEnableReceiptsModule={async () => {
          const res = await createTresoLocalProposal({
            proposalKind: "propose_workspace_modules",
            view,
            args: {
              title: t("tresoWorkbench.enableReceiptsProposalTitle"),
              rationale: t("tresoWorkbench.enableReceiptsProposalRationale"),
              enableModules: ["receipts_invoices"],
            },
          });
          if (!res.ok || !res.proposal) return null;
          setProposals((prev) => [
            res.proposal!,
            ...prev.filter((p) => p.id !== res.proposal!.id),
          ]);
          return res.proposal;
        }}
        onClearConversation={chat.clearConversation}
        onDisableAi={chat.disableAiOneClick}
        onOpenAiSettings={onOpenAiSettings}
        onOpenSetup={onOpenSetup}
        renderProposalCard={(proposal) => {
          const live = proposalsById.get(proposal.id) ?? proposal;
          const expired = isProposalExpired(live);
          const statusKey = expired ? "expired" : live.status;
          const badgeVariant: "default" | "accent" | "warn" | "outline" =
            statusKey === "approved"
              ? "accent"
              : statusKey === "rejected" || statusKey === "expired"
                ? "default"
                : "warn";
          const displayTitle =
            isPrivacyMasked && isMonetaryProposalKind(live.proposalKind)
              ? redactMonetaryTextForPrivacy(live.title)
              : live.title;
          return (
            <div
              data-testid={`assistant-chat-proposal-ref-${live.id}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2.5 text-xs"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="accent" className="text-[10px]">
                    {t(`assistant.proposalKinds.${live.proposalKind}`, {
                      defaultValue: live.proposalKind,
                    })}
                  </Badge>
                  <Badge variant={badgeVariant} className="text-[10px]">
                    {t(`assistant.proposalStatus.${statusKey}`, {
                      defaultValue: statusKey,
                    })}
                  </Badge>
                </div>
                <p className="truncate font-semibold text-[var(--tr-fg)]">
                  {displayTitle}
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid={`assistant-jump-proposal-${live.id}`}
                onClick={() => focusProposalInQueue(live.id)}
                className="min-h-[44px] shrink-0 md:min-h-[32px]"
              >
                <span>{t("assistant.reviewInQueueBelow")}</span>
                <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          );
        }}
      />
      )}

      {/* Pending Proposals List (shown when AI active OR when proposals exist) */}
      {canQueryNow || sortedProposals.length > 0 ? (
      <Card data-testid="assistant-proposals-card">
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <div className="space-y-1">
              <CardTitle>{t("assistant.proposalsTitle")}</CardTitle>
              <CardDescription>
                {t("assistant.proposalsDescription")}
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {onNavigate ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="assistant-goto-suggestions-btn"
                  onClick={() => onNavigate("/suggestions")}
                >
                  <span>{t("assistant.openSuggestionsQueue")}</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void loadWorkspaceData()}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                {t("assistant.refreshProposals")}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {!canWrite ? (
            <div
              data-testid="assistant-viewer-readonly-note"
              className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-bg-subtle)] px-3 py-2 text-xs text-[var(--tr-fg-muted)]"
            >
              <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t("assistant.viewerReadOnlyNote")}</span>
            </div>
          ) : null}

          {feedbackMessage ? (
            <div
              role="status"
              data-testid="assistant-proposal-feedback"
              className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-positive)]/40 bg-[var(--tr-positive-soft)]/50 px-3 py-2 text-xs font-medium text-[var(--tr-positive)]"
            >
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{feedbackMessage}</span>
            </div>
          ) : null}

          {decisionError ? (
            <div
              role="alert"
              data-testid="assistant-proposal-error"
              className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)]/50 px-3 py-2 text-xs text-[var(--tr-danger)]"
            >
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{decisionError}</span>
            </div>
          ) : null}

          {activeProposals.length === 0 ? (
            <StatePanel
              state="empty"
              testId="assistant-proposals-empty"
              title={t("assistant.proposalsEmptyTitle")}
              description={t("assistant.proposalsEmptyDescription")}
            />
          ) : (
            <div className="space-y-3">
              {activeProposals.map((proposal) => {
                const proposalCanWrite = isProposalDecidableForSourceMode(
                  proposal,
                  canWrite,
                  effectiveModuleEnabled,
                );
                if (isRegisteredProposalKind(proposal.proposalKind)) {
                  const isHighlighted = highlightedProposalId === proposal.id;
                  return (
                    <div
                      key={proposal.id}
                      id={`assistant-proposal-${proposal.id}`}
                      data-testid={`ai-proposal-${proposal.id}`}
                      className={
                        isHighlighted
                          ? "rounded-[var(--tr-radius-md)] ring-2 ring-[var(--tr-accent)] ring-offset-2 ring-offset-[var(--tr-surface)] transition"
                          : undefined
                      }
                    >
                      <ActionPreviewCard
                        proposal={proposal}
                        locale={locale}
                        baseCurrency={baseCurrency}
                        view={view}
                        workspaceKind={workspaceKind}
                        canWrite={proposalCanWrite}
                        referenceData={referenceData}
                        categoryNameById={categoryNameById}
                        receiptMeta={
                          chat.receiptMetaByProposalId[proposal.id] ?? null
                        }
                        onApproved={(updated) => {
                          setProposals((prev) =>
                            prev.map((item) =>
                              item.id === updated.id ? updated : item,
                            ),
                          );
                          chat.updateProposalInChat(updated);
                          chat.triggerCelebration();
                          setFeedbackMessage(t("assistant.feedback.approved"));
                          setDecisionError(null);
                        }}
                        onRejected={(updated) => {
                          setProposals((prev) =>
                            prev.map((item) =>
                              item.id === updated.id ? updated : item,
                            ),
                          );
                          chat.updateProposalInChat(updated);
                          setFeedbackMessage(t("assistant.feedback.rejected"));
                          setDecisionError(null);
                        }}
                        onEdit={onEditProposal}
                        onNavigate={onNavigate}
                        onRefresh={() => void loadWorkspaceData()}
                      />
                    </div>
                  );
                }

                const expired = isProposalExpired(proposal);
                const statusKey = expired ? "expired" : proposal.status;
                const badgeVariant: "default" | "accent" | "warn" | "outline" =
                  statusKey === "approved"
                    ? "accent"
                    : statusKey === "rejected" || statusKey === "expired"
                      ? "default"
                      : "warn";
                const isBusy = decidingId === proposal.id;
                const canDecide =
                  proposalCanWrite &&
                  proposal.status === "pending" &&
                  !expired;

                return (
                  <article
                    key={proposal.id}
                    id={`assistant-proposal-${proposal.id}`}
                    data-testid={`ai-proposal-${proposal.id}`}
                    className={`space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-4 ${
                      highlightedProposalId === proposal.id
                        ? "ring-2 ring-[var(--tr-accent)] ring-offset-2 ring-offset-[var(--tr-surface)]"
                        : ""
                    }`}
                  >
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="accent">
                            {t(
                              `assistant.proposalKinds.${String(proposal.proposalKind)}`,
                              { defaultValue: String(proposal.proposalKind) },
                            )}
                          </Badge>
                          <Badge variant={badgeVariant}>
                            {t(`assistant.proposalStatus.${statusKey}`)}
                          </Badge>
                          <Badge variant="outline">
                            {proposal.visibility === "shared"
                              ? t("assistant.proposalFields.scopeShared")
                              : t("assistant.proposalFields.scopePrivate")}
                          </Badge>
                        </div>
                        <h3 className="text-sm font-semibold text-[var(--tr-fg)]">
                          {proposal.title}
                        </h3>
                      </div>
                      <span className="flex items-center gap-1 text-xs text-[var(--tr-fg-muted)]">
                        <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                        {t("assistant.proposalFields.expiresAt", {
                          time: formatDateTimeDisplay(
                            proposal.expiresAt,
                            fmtLocale,
                          ),
                        })}
                      </span>
                    </div>

                    <p className="text-xs leading-relaxed text-[var(--tr-fg-muted)]">
                      <span className="font-medium text-[var(--tr-fg)]">
                        {t("assistant.proposalFields.rationale")}:
                      </span>{" "}
                      {proposal.rationale}
                    </p>

                    {proposal.affectedCount !== null &&
                    proposal.affectedCount !== undefined ? (
                      <p className="inline-flex items-center gap-1.5 rounded-[var(--tr-radius-xs)] bg-[var(--tr-accent-soft)]/60 px-2 py-1 text-xs font-semibold text-[var(--tr-accent-soft-fg)]">
                        {t("tresoProposal.affectedCount", {
                          count: proposal.affectedCount,
                        })}
                      </p>
                    ) : null}

                    {proposal.ruleProposal ? (
                      <dl className="grid grid-cols-1 gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-bg-subtle)] p-3 text-xs sm:grid-cols-3">
                        <div>
                          <dt className="text-[var(--tr-fg-subtle)]">
                            {t("assistant.proposalFields.pattern")}
                          </dt>
                          <dd className="mt-0.5 font-mono font-medium text-[var(--tr-fg)]">
                            {proposal.ruleProposal.pattern}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[var(--tr-fg-subtle)]">
                            {t("assistant.proposalFields.matchField")}
                          </dt>
                          <dd className="mt-0.5 font-medium text-[var(--tr-fg)]">
                            {t(
                              `assistant.proposalFields.matchFieldValues.${proposal.ruleProposal.matchField}`,
                              { defaultValue: proposal.ruleProposal.matchField },
                            )}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[var(--tr-fg-subtle)]">
                            {t("assistant.proposalFields.priority")}
                          </dt>
                          <dd className="mt-0.5 font-mono font-medium text-[var(--tr-fg)]">
                            {proposal.ruleProposal.priority}
                          </dd>
                        </div>
                      </dl>
                    ) : null}

                    {proposal.budgetProposal || proposal.goalProposal ? (
                      isPrivacyMasked ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-2.5 py-1.5 text-xs">
                          <span className="text-[var(--tr-fg-muted)]">
                            {revealedLegacyIds.has(proposal.id)
                              ? t("tresoPrivacy.maskedNotice")
                              : t("tresoPrivacy.confirmBlockedHint")}
                          </span>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            data-testid={`legacy-proposal-reveal-${proposal.id}`}
                            onClick={() =>
                              setRevealedLegacyIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(proposal.id)) {
                                  next.delete(proposal.id);
                                } else {
                                  next.add(proposal.id);
                                }
                                return next;
                              })
                            }
                          >
                            {revealedLegacyIds.has(proposal.id) ? (
                              <>
                                <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{t("tresoPrivacy.hideAction")}</span>
                              </>
                            ) : (
                              <>
                                <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{t("tresoPrivacy.revealAction")}</span>
                              </>
                            )}
                          </Button>
                        </div>
                      ) : null
                    ) : null}

                    {proposal.budgetProposal ? (
                      <dl className="grid grid-cols-1 gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-bg-subtle)] p-3 text-xs sm:grid-cols-3">
                        <div>
                          <dt className="text-[var(--tr-fg-subtle)]">
                            {t("assistant.proposalFields.limit")}
                          </dt>
                          <dd className="mt-0.5 font-mono font-semibold text-[var(--tr-fg)]">
                            <MoneyAmount
                              minor={BigInt(proposal.budgetProposal.limitMinor)}
                              currency={
                                proposal.budgetProposal.currency || baseCurrency
                              }
                              locale={fmtLocale}
                              privacyMasked={
                                isPrivacyMasked &&
                                !revealedLegacyIds.has(proposal.id)
                              }
                            />
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[var(--tr-fg-subtle)]">
                            {t("assistant.proposalFields.month")}
                          </dt>
                          <dd className="mt-0.5 font-mono font-medium text-[var(--tr-fg)]">
                            {proposal.budgetProposal.month ?? "—"}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[var(--tr-fg-subtle)]">
                            {t("tresoProposal.categoryLabel")}
                          </dt>
                          <dd className="mt-0.5 truncate text-xs font-medium text-[var(--tr-fg)]">
                            {categoryNameById.get(
                              proposal.budgetProposal.categoryId,
                            ) ??
                              t("pickers.selectedCategory", {
                                defaultValue: "Selected category",
                              })}
                          </dd>
                        </div>
                      </dl>
                    ) : null}

                    {proposal.goalProposal ? (
                      <dl className="grid grid-cols-1 gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-bg-subtle)] p-3 text-xs sm:grid-cols-3">
                        <div>
                          <dt className="text-[var(--tr-fg-subtle)]">
                            {t("assistant.proposalFields.goalName")}
                          </dt>
                          <dd className="mt-0.5 font-medium text-[var(--tr-fg)]">
                            {proposal.goalProposal.name}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[var(--tr-fg-subtle)]">
                            {t("assistant.proposalFields.target")}
                          </dt>
                          <dd className="mt-0.5 font-mono font-semibold text-[var(--tr-fg)]">
                            <MoneyAmount
                              minor={BigInt(proposal.goalProposal.targetMinor)}
                              currency={
                                proposal.goalProposal.currency || baseCurrency
                              }
                              locale={fmtLocale}
                              privacyMasked={
                                isPrivacyMasked &&
                                !revealedLegacyIds.has(proposal.id)
                              }
                            />
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[var(--tr-fg-subtle)]">
                            {t("assistant.proposalFields.targetDate")}
                          </dt>
                          <dd className="mt-0.5 font-mono font-medium text-[var(--tr-fg)]">
                            {formatShortDayDisplay(
                              proposal.goalProposal.targetOn,
                              fmtLocale,
                            )}
                          </dd>
                        </div>
                      </dl>
                    ) : null}

                    {statusKey === "applying" ? (
                      <div
                        role="status"
                        data-testid={`proposal-applying-banner-${proposal.id}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)]/45 bg-[var(--tr-warn-soft)]/50 px-3 py-2 text-xs text-[var(--tr-warn-fg)]"
                      >
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <RefreshCw
                            className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                            aria-hidden="true"
                          />
                          <span>{t("tresoAction.applyingBanner")}</span>
                        </span>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          data-testid={`proposal-applying-refresh-${proposal.id}`}
                          onClick={() => void loadWorkspaceData()}
                        >
                          <RefreshCw className="h-3 w-3" aria-hidden="true" />
                          <span>{t("tresoAction.applyingRefreshAction")}</span>
                        </Button>
                      </div>
                    ) : canDecide ? (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <Button
                          type="button"
                          size="sm"
                          data-testid={`approve-proposal-${proposal.id}`}
                          disabled={
                            decidingId !== null ||
                            (isPrivacyMasked &&
                              Boolean(
                                proposal.budgetProposal ||
                                  proposal.goalProposal,
                              ) &&
                              !revealedLegacyIds.has(proposal.id))
                          }
                          onClick={() =>
                            void handleProposalDecision(proposal, "approve")
                          }
                        >
                          <CheckCircle2
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          {isBusy && decidingAction === "approve"
                            ? t("assistant.approvingButton")
                            : t("assistant.approveButton")}
                        </Button>
                        {onEditProposal ? (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={decidingId !== null}
                            onClick={() => onEditProposal(proposal)}
                          >
                            <Pencil
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            {t("tresoProposal.editAction")}
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          data-testid={`reject-proposal-${proposal.id}`}
                          disabled={decidingId !== null}
                          onClick={() =>
                            void handleProposalDecision(proposal, "reject")
                          }
                        >
                          <XCircle
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          {isBusy && decidingAction === "reject"
                            ? t("assistant.rejectingButton")
                            : t("assistant.rejectButton")}
                        </Button>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}

          {/* Collapsible History (approved / rejected / expired proposals stay separate from Pending) */}
          {historyProposals.length > 0 ? (
            <Collapsible open={historyOpen} onOpenChange={setHistoryOpen}>
              <div
                data-testid="assistant-proposals-history"
                className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)]/60"
              >
                <div className="flex items-center justify-between gap-2 px-3 py-2">
                  <span className="text-xs font-semibold text-[var(--tr-fg-muted)]">
                    {t("assistant.proposalsHistoryTitle", {
                      count: historyProposals.length,
                    })}
                  </span>
                  <CollapsibleTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="assistant-proposals-history-toggle"
                      className="min-h-[44px] md:min-h-[30px]"
                    >
                      <ChevronDown
                        className={`h-4 w-4 transition-transform ${historyOpen ? "rotate-180" : ""}`}
                        aria-hidden="true"
                      />
                      <span>
                        {historyOpen
                          ? t("assistant.proposalsHistoryHide")
                          : t("assistant.proposalsHistoryShow")}
                      </span>
                    </Button>
                  </CollapsibleTrigger>
                </div>
                <CollapsibleContent>
                  <div className="space-y-2.5 border-t border-[var(--tr-border)] p-3">
                    {historyProposals.map((proposal) => {
                      const isHighlighted = highlightedProposalId === proposal.id;
                      if (isRegisteredProposalKind(proposal.proposalKind)) {
                        return (
                          <div
                            key={proposal.id}
                            id={`assistant-proposal-${proposal.id}`}
                            data-testid={`ai-proposal-${proposal.id}`}
                            className={
                              isHighlighted
                                ? "rounded-[var(--tr-radius-md)] ring-2 ring-[var(--tr-accent)] ring-offset-2 ring-offset-[var(--tr-surface)] transition"
                                : undefined
                            }
                          >
                            <ActionPreviewCard
                              proposal={proposal}
                              locale={locale}
                              baseCurrency={baseCurrency}
                              view={view}
                              workspaceKind={workspaceKind}
                              canWrite={false}
                              referenceData={referenceData}
                              categoryNameById={categoryNameById}
                              receiptMeta={
                                chat.receiptMetaByProposalId[proposal.id] ?? null
                              }
                              onNavigate={onNavigate}
                              onRefresh={() => void loadWorkspaceData()}
                            />
                          </div>
                        );
                      }
                      const expired = isProposalExpired(proposal);
                      const statusKey = expired ? "expired" : proposal.status;
                      return (
                        <article
                          key={proposal.id}
                          id={`assistant-proposal-${proposal.id}`}
                          data-testid={`ai-proposal-${proposal.id}`}
                          className={`space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 text-xs ${
                            isHighlighted
                              ? "ring-2 ring-[var(--tr-accent)] ring-offset-2 ring-offset-[var(--tr-surface)]"
                              : ""
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="outline">
                                {t(
                                  `assistant.proposalKinds.${String(proposal.proposalKind)}`,
                                  { defaultValue: String(proposal.proposalKind) },
                                )}
                              </Badge>
                              <Badge
                                variant={
                                  statusKey === "approved" ? "accent" : "default"
                                }
                              >
                                {t(`assistant.proposalStatus.${statusKey}`)}
                              </Badge>
                            </div>
                            <span className="text-[11px] text-[var(--tr-fg-muted)]">
                              {formatDateTimeDisplay(
                                proposal.decidedAt ?? proposal.updatedAt,
                                fmtLocale,
                              )}
                            </span>
                          </div>
                          <p className="font-semibold text-[var(--tr-fg)]">
                            {isPrivacyMasked &&
                            isMonetaryProposalKind(proposal.proposalKind)
                              ? redactMonetaryTextForPrivacy(proposal.title)
                              : proposal.title}
                          </p>
                        </article>
                      );
                    })}
                  </div>
                </CollapsibleContent>
              </div>
            </Collapsible>
          ) : null}
        </CardContent>
      </Card>
      ) : null}

      {/* Built-in Read-Only MCP Endpoint Info (Collapsed under "For advanced users (MCP)") */}
      <Collapsible open={mcpOpen} onOpenChange={setMcpOpen}>
        <Card data-testid="assistant-mcp-card">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Terminal
                  className="h-4 w-4 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <CardTitle>{t("assistant.mcpAdvancedTitle")}</CardTitle>
              </div>
              <CardDescription>{t("assistant.mcpDescription")}</CardDescription>
            </div>
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="assistant-mcp-toggle"
              >
                <ChevronDown
                  className={`h-4 w-4 transition-transform ${mcpOpen ? "rotate-180" : ""}`}
                  aria-hidden="true"
                />
                <span>
                  {mcpOpen
                    ? t("assistant.mcpCollapseToggle")
                    : t("assistant.mcpExpandToggle")}
                </span>
              </Button>
            </CollapsibleTrigger>
          </CardHeader>
          <CollapsibleContent>
            <CardContent className="space-y-4">
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("assistant.mcpEndpointLabel")}
                </p>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <code
                    data-testid="assistant-mcp-url"
                    className="flex-1 overflow-x-auto rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-bg-subtle)] px-3 py-2 font-mono text-xs text-[var(--tr-fg)]"
                  >
                    POST {mcpEndpointUrl}
                  </code>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void handleCopyMcpUrl()}
                  >
                    {copiedMcpUrl ? (
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {copiedMcpUrl
                      ? t("assistant.mcpCopiedEndpoint")
                      : t("assistant.mcpCopyEndpoint")}
                  </Button>
                </div>
                <p className="text-xs text-[var(--tr-fg-muted)]">
                  {t("assistant.mcpAuthRequirement")}
                </p>
              </div>

              <TechNote
                summary={t("assistant.mcpToolsHeading", {
                  count: READONLY_MCP_TOOLS.length,
                })}
              >
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {READONLY_MCP_TOOLS.map((toolName) => (
                    <Badge key={toolName} variant="outline">
                      <span className="font-mono text-[11px]">{toolName}</span>
                    </Badge>
                  ))}
                </div>
              </TechNote>

              <div className="pt-1">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={onOpenSecurity}
                  data-testid="assistant-open-security-btn"
                >
                  <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                  {t("assistant.mcpCreatePatButton")}
                </Button>
              </div>
            </CardContent>
          </CollapsibleContent>
        </Card>
      </Collapsible>
    </div>
  );
}
