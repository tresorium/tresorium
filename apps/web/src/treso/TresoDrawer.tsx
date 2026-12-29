import { useQuery } from "@tanstack/react-query";
import type { ModuleKey, View, WorkspaceKind } from "@tresorium/core";
import {
  Badge,
  Button,
  TresoAvatar,
  type TresoPose,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  ArrowRight,
  Bell,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Compass,
  ExternalLink,
  Eye,
  EyeOff,
  Lock,
  Maximize2,
  MessageSquareText,
  Minimize2,
  RotateCcw,
  Search,
  Sparkles,
  Volume2,
  VolumeX,
  X,
  Zap,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  type ConnectionGuideProviderId,
  type GuideTestState,
  resolveGuidePose,
  shouldActivateTresoChat,
} from "../features/connectionsModel.js";
import { ensureNamespacesLoaded, type LocaleNamespace } from "../i18n.js";
import {
  type FinancialQueryScope,
  financialQueryKey,
  STALE_TIME_MS,
} from "../queryClient.js";
import {
  subscribeSessionClear,
  subscribeSessionUserChange,
} from "../session.js";
import type {
  TresoReferenceAccount,
  TresoReferenceAsset,
  TresoReferenceCategory,
  TresoReferenceData,
  TresoReferenceLocalParty,
  TresoReferencePaymentMethod,
  TresoReferencePortfolio,
  TresoReferenceTag,
} from "./ActionPreviewCard.js";
import { ContextGuideStrip } from "./components/ContextGuideStrip.js";
import { ConnectionGuide } from "./ConnectionGuide.js";
import { isMobileDrawerViewport } from "./context/focusRegistry.js";
import {
  type TresoOpenIntent,
  useTresoContextDispatch,
  useTresoContextState,
} from "./context/TresoContext.js";
import {
  INTERACTIVE_GUIDES,
  type InteractiveGuideId,
  type InteractiveGuideSpec,
  isGuideEligibleForContext,
  isInteractiveGuideId,
  selectInteractiveGuidesForScreen,
} from "./guides/guideRegistry.js";
import { InteractiveGuide } from "./guides/InteractiveGuide.js";
import {
  loadInteractiveGuideIndex,
  type LocalizedGuideIndexMap,
} from "./guides/loadGuideCatalog.js";
import {
  loadFullTresoCatalog,
  loadTresoScreenCatalog,
} from "./loadCatalog.js";
import { resolveTresoPose, usePrivacyMode } from "./PrivacyModeContext.js";
import { ProposalCard } from "./ProposalCard.js";
import { createTresoLocalProposal } from "./proposalHandoff.js";
import {
  resolveTresoTipActionPath,
  searchCatalogTipsAndGuides,
  selectGroupedTips,
  type TresoHelpCatalog,
  type TresoTip,
} from "./selectTips.js";
import { TresoChat } from "./TresoChat.js";
import {
  type AiProposalViewDto,
  isModeBEligible,
  sharedTresoChatStore,
} from "./tresoChatStore.js";
import { TresoLocalWorkbench } from "./TresoLocalWorkbench.js";
import { useTresoChat } from "./useTresoChat.js";

export interface TresoDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly screenId: string;
  readonly locale: UiLocaleId;
  readonly userId: string;
  readonly workspaceId: string;
  readonly view: View;
  readonly baseCurrency: string;
  readonly aiAssistantEnabled: boolean;
  readonly enabledModules?: readonly ModuleKey[];
  readonly workspaceKind?: WorkspaceKind;
  readonly workspaceRole?: "owner" | "member" | "viewer";
  readonly country?: string;
  readonly workspaceTimeZone?: string;
  readonly initialQuery?: string;
  readonly signals?: readonly string[];
  readonly openIntent?: TresoOpenIntent | null;
  readonly onConsumeIntent?: (requestId: number) => void;
  readonly dismissedTipIds: readonly string[];
  readonly muted: boolean;
  readonly onDismissTip: (tipId: string) => void;
  readonly onRestoreTip?: (tipId: string) => void;
  readonly onRestoreTips?: (tipIds: readonly string[]) => void;
  readonly onResetDismissedTips: () => void;
  readonly onToggleMuted: (nextMuted: boolean) => void;
  readonly onNavigate: (path: string) => void;
  readonly onEditProposal?: (proposal: AiProposalViewDto) => void;
  readonly activeGuideProvider?: ConnectionGuideProviderId | null;
  readonly guideCallbackUrl?: string | null;
  readonly guideTestState?: GuideTestState;
  readonly onCloseGuide?: () => void;
  readonly onFocusProviderForm?: (provider: ConnectionGuideProviderId) => void;
}

function hasOpenNestedOverlay(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector(
      '[role="listbox"], [data-radix-popper-content-wrapper], [role="dialog"][aria-modal="true"]',
    ),
  );
}

export function TresoDrawer({
  open,
  onOpenChange,
  screenId,
  locale,
  userId,
  workspaceId,
  view,
  baseCurrency,
  aiAssistantEnabled,
  enabledModules = [],
  workspaceKind = "personal",
  workspaceRole: propWorkspaceRole,
  country,
  workspaceTimeZone,
  initialQuery = "",
  signals = [],
  openIntent: propOpenIntent,
  onConsumeIntent,
  dismissedTipIds,
  muted,
  onDismissTip,
  onRestoreTip,
  onRestoreTips,
  onResetDismissedTips,
  onToggleMuted,
  onNavigate,
  onEditProposal,
  activeGuideProvider = null,
  guideCallbackUrl = null,
  guideTestState = "idle",
  onCloseGuide,
  onFocusProviderForm,
}: TresoDrawerProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const { masked, toggleMasked } = usePrivacyMode();
  const tresoCtx = useTresoContextState();
  const tresoDispatch = useTresoContextDispatch();
  const effectiveOpenIntent = propOpenIntent ?? tresoCtx.openIntent;
  const effectiveCountry = country !== undefined ? country : tresoCtx.country;
  const effectiveSubTab =
    tresoCtx.identity.screenId === screenId ? tresoCtx.subTab : null;
  const effectivePeriodPreset =
    tresoCtx.identity.screenId === screenId ? tresoCtx.periodPreset : undefined;

  const [query, setQuery] = React.useState(
    effectiveOpenIntent?.kind === "guide" ? "" : initialQuery,
  );
  const [commandDraft, setCommandDraft] = React.useState(
    effectiveOpenIntent?.kind === "command"
      ? (effectiveOpenIntent.initialCommand ?? "")
      : effectiveOpenIntent?.kind === "chat"
        ? (effectiveOpenIntent.initialPrompt ?? "")
        : effectiveOpenIntent?.kind === "guide"
          ? ""
          : initialQuery,
  );
  const [snap, setSnap] = React.useState<"half" | "full">(() => {
    const initialGuideActive =
      activeGuideProvider !== null && activeGuideProvider !== undefined;
    const initialInteractive =
      effectiveOpenIntent?.kind === "guide" &&
      isInteractiveGuideId(effectiveOpenIntent.target?.guideId);
    if (initialGuideActive || initialInteractive) return "full";
    return isMobileDrawerViewport() ? "half" : "full";
  });
  const [catalog, setCatalog] = React.useState<TresoHelpCatalog | null>(null);
  const [guideIndexState, setGuideIndexState] = React.useState<{
    readonly locale: UiLocaleId;
    readonly index: LocalizedGuideIndexMap;
  } | null>(null);
  const [loadingCatalog, setLoadingCatalog] = React.useState(false);
  const catalogReqSeqRef = React.useRef<number>(0);
  const guideIndexReqSeqRef = React.useRef<number>(0);
  const fullLocaleLoadedRef = React.useRef<string | null>(null);
  const [hiddenTipsExpanded, setHiddenTipsExpanded] = React.useState(false);
  const [activeInteractiveGuide, setActiveInteractiveGuide] = React.useState<{
    readonly guideId: InteractiveGuideId;
    readonly stepId?: string | null;
  } | null>(() => {
    if (
      effectiveOpenIntent?.kind === "guide" &&
      isInteractiveGuideId(effectiveOpenIntent.target?.guideId)
    ) {
      const spec = INTERACTIVE_GUIDES[effectiveOpenIntent.target.guideId];
      if (
        isGuideEligibleForContext(spec, {
          country: effectiveCountry,
          workspaceKind,
          enabledModules,
        })
      ) {
        return {
          guideId: effectiveOpenIntent.target.guideId,
          stepId: effectiveOpenIntent.target.stepId ?? null,
        };
      }
    }
    return null;
  });
  const [focusedTipId, setFocusedTipId] = React.useState<string | null>(() =>
    effectiveOpenIntent?.kind === "guide" &&
    !isInteractiveGuideId(effectiveOpenIntent.target?.guideId)
      ? (effectiveOpenIntent.target?.tipId ?? null)
      : null,
  );
  const [activeTab, setActiveTab] = React.useState<
    "chat" | "workbench" | "guide"
  >(() => (effectiveOpenIntent?.kind === "guide" ? "guide" : "workbench"));
  const [reviewMenuOpen, setReviewMenuOpen] = React.useState(false);
  const explicitGuideTabRef = React.useRef<boolean>(
    effectiveOpenIntent?.kind === "guide",
  );
  const userSelectedTabRef = React.useRef<boolean>(
    effectiveOpenIntent?.kind === "guide" ||
      effectiveOpenIntent?.kind === "command",
  );
  const resolvedModeBOnOpenRef = React.useRef<boolean>(false);
  const lastHandledIntentIdRef = React.useRef<number>(0);
  const prevOpenRef = React.useRef<boolean>(open);
  const dragStartYRef = React.useRef<number | null>(null);
  const dragHandledRef = React.useRef<boolean>(false);
  const workbenchTabRef = React.useRef<HTMLButtonElement | null>(null);
  const guideTabRef = React.useRef<HTMLButtonElement | null>(null);
  const chatTabRef = React.useRef<HTMLButtonElement | null>(null);
  const [, setNamespacesReadyTick] = React.useState(0);
  const prevEligibleRef = React.useRef<boolean>(false);
  const prevScopeRef = React.useRef<{
    readonly userId: string;
    readonly workspaceId: string;
  }>({
    userId,
    workspaceId,
  });
  const searchInputRef = React.useRef<HTMLInputElement | null>(null);

  const expandDrawerToFull = React.useCallback(() => {
    setSnap("full");
  }, []);

  const isTouchDevice = React.useMemo(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    try {
      return window.matchMedia("(pointer: coarse)").matches;
    } catch {
      return false;
    }
  }, []);

  const guideActive =
    activeGuideProvider !== null && activeGuideProvider !== undefined;
  const interactiveGuideActive = !guideActive && activeInteractiveGuide !== null;
  const anyStepGuideActive = guideActive || interactiveGuideActive;
  const queryScope: FinancialQueryScope = React.useMemo(
    () => ({ userId, workspaceId, view }),
    [userId, workspaceId, view],
  );
  // Decouple Guide & InteractiveGuide from financial & AI requests: 0 financial/AI fetches!
  const isPendingGuideIntent =
    effectiveOpenIntent?.kind === "guide" &&
    effectiveOpenIntent.requestId !== lastHandledIntentIdRef.current;
  const canLoadDrawerData =
    open &&
    !anyStepGuideActive &&
    !isPendingGuideIntent &&
    activeTab !== "guide" &&
    Boolean(userId) &&
    Boolean(workspaceId);

  // Lazy reference data via TanStack Query sharing financialQueryKey (0 extra calls on warm drawer opens)
  const accountsQuery = useQuery({
    queryKey: financialQueryKey(queryScope, "accounts"),
    enabled: canLoadDrawerData,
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
    enabled: canLoadDrawerData,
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
    enabled: canLoadDrawerData,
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

  // Wave 2-3 reference lists: lazily loaded ONLY while drawer is open AND corresponding module is enabled (0 403 noise!)
  const subsModuleEnabled = enabledModules.includes("subscriptions_cards");
  const personalLoansModuleEnabled = enabledModules.includes("personal_loans");
  const wealthModuleEnabled = enabledModules.includes("investments_net_worth");

  const paymentMethodsQuery = useQuery({
    queryKey: financialQueryKey(queryScope, "paymentMethods"),
    enabled: canLoadDrawerData && subsModuleEnabled,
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
    enabled: canLoadDrawerData && personalLoansModuleEnabled,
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
    enabled: canLoadDrawerData && wealthModuleEnabled,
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
    enabled: canLoadDrawerData && wealthModuleEnabled,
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
    enabled: canLoadDrawerData && propWorkspaceRole === undefined,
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
      const active = json.workspaces?.find((w) => w.id === workspaceId);
      return active?.role;
    },
  });

  const resolvedWorkspaceRole: "owner" | "member" | "viewer" | undefined =
    propWorkspaceRole ?? workspaceRoleQuery.data;

  const pendingProposalsQuery = useQuery({
    queryKey: financialQueryKey(queryScope, "assistantProposals", {
      status: "active",
    }),
    enabled: canLoadDrawerData,
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/assistant/proposals?view=${encodeURIComponent(view)}&status=active&limit=20`,
        { credentials: "include", cache: "no-store", signal },
      );
      if (!res.ok) {
        return {
          canWrite: false,
          proposals: [] as readonly AiProposalViewDto[],
          pendingTotalCount: 0,
        };
      }
      const json = (await res.json()) as {
        canWrite?: boolean;
        proposals?: readonly AiProposalViewDto[];
        pendingTotalCount?: number;
      };
      const proposals = json.proposals ?? [];
      const now = Date.now();
      const fallbackActive = proposals.filter((p) => {
        if (p.status === "applying") return true;
        if (p.status !== "pending") return false;
        const exp = Date.parse(p.expiresAt);
        return Number.isNaN(exp) || exp > now;
      }).length;
      return {
        canWrite: json.canWrite === true,
        proposals,
        pendingTotalCount:
          typeof json.pendingTotalCount === "number"
            ? json.pendingTotalCount
            : fallbackActive,
      };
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

  const chat = useTresoChat({
    userId,
    workspaceId,
    view,
    screenId,
    subTab: effectiveSubTab,
    periodPreset: effectivePeriodPreset,
    aiAssistantEnabled,
    active:
      shouldActivateTresoChat(open, activeGuideProvider) &&
      !interactiveGuideActive &&
      !isPendingGuideIntent &&
      activeTab !== "guide",
    externalCategories: categoryNameById,
    onProposalsCreated: () => {
      void pendingProposalsQuery.refetch();
    },
  });

  const modeBActive =
    !anyStepGuideActive && isModeBEligible(aiAssistantEnabled, chat.aiSettings);

  // Fail closed: default to false until server permissions resolve
  const effectiveCanWrite =
    pendingProposalsQuery.isError || pendingProposalsQuery.failureCount > 0
      ? false
      : (pendingProposalsQuery.data?.canWrite ??
        (chat.aiSettings ? chat.canWrite : false));

  const receiptsModuleEnabled = enabledModules.includes("receipts_invoices");

  const handleEnableReceiptsModuleInChat = React.useCallback(async () => {
    const res = await createTresoLocalProposal({
      proposalKind: "propose_workspace_modules",
      view,
      args: {
        title: t("tresoWorkbench.enableReceiptsProposalTitle"),
        rationale: t("tresoWorkbench.enableReceiptsProposalRationale"),
        enableModules: ["receipts_invoices"],
      },
    });
    if (!res.ok || !res.proposal) {
      return null;
    }
    sharedTresoChatStore.appendMessage({
      id: `treso-mod-${Date.now()}`,
      role: "assistant",
      content: t("tresoWorkbench.enableReceiptsProposalChatMessage"),
      createdAt: new Date().toISOString(),
      disclosure: "local_only",
      proposals: [res.proposal],
    });
    void pendingProposalsQuery.refetch();
    expandDrawerToFull();
    return res.proposal;
  }, [expandDrawerToFull, pendingProposalsQuery, t, view]);

  const pendingDraftsQuery = useQuery({
    queryKey: financialQueryKey(queryScope, "aiDraftsPendingCount"),
    enabled:
      canLoadDrawerData && (receiptsModuleEnabled || aiAssistantEnabled),
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/ai/drafts?view=${encodeURIComponent(view)}&status=pending&limit=20`,
        { credentials: "include", cache: "no-store", signal },
      );
      if (!res.ok) return 0;
      const json = (await res.json()) as {
        drafts?: readonly { readonly status?: string; readonly expiresAt?: string }[];
        pendingTotalCount?: number;
      };
      if (typeof json.pendingTotalCount === "number") {
        return json.pendingTotalCount;
      }
      const now = Date.now();
      return (json.drafts ?? []).filter((d) => {
        if (d.status !== "pending") return false;
        if (!d.expiresAt) return true;
        const exp = Date.parse(d.expiresAt);
        return Number.isNaN(exp) || exp > now;
      }).length;
    },
  });

  const pendingProposalsCount = pendingProposalsQuery.data?.pendingTotalCount ?? 0;

  const pendingDraftsCount = pendingDraftsQuery.data ?? 0;
  const totalPendingReviewCount = pendingProposalsCount + pendingDraftsCount;
  const pendingReviewSplitSummary =
    pendingProposalsCount > 0 && pendingDraftsCount > 0
      ? t("treso.pendingReviewSplitBoth", {
          ops: pendingProposalsCount,
          drafts: pendingDraftsCount,
        })
      : pendingProposalsCount > 0
        ? t("treso.pendingReviewSplitOps", {
            count: pendingProposalsCount,
          })
        : t("treso.pendingReviewSplitDrafts", {
            count: pendingDraftsCount,
          });
  const searchPlaceholder =
    effectiveCountry.trim().toUpperCase() === "PL"
      ? t("treso.searchPlaceholder")
      : t("treso.searchPlaceholderGlobal");

  React.useEffect(() => {
    if (!open) return;
    let active = true;
    const neededNamespaces: readonly LocaleNamespace[] = anyStepGuideActive
      ? ["ai", "wealth", "import"]
      : ["ai"];
    void ensureNamespacesLoaded(neededNamespaces).then(() => {
      if (active) {
        setNamespacesReadyTick((n) => n + 1);
      }
    });
    return () => {
      active = false;
    };
  }, [open, locale, anyStepGuideActive]);

  // P1-05: On mobile open, default to "half" unless opening directly into a full-height guide;
  // auto-expand to "full" whenever a step-by-step guide activates.
  React.useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!wasOpen && open) {
      resolvedModeBOnOpenRef.current = false;
      userSelectedTabRef.current =
        effectiveOpenIntent?.kind === "guide" ||
        effectiveOpenIntent?.kind === "command";
      setReviewMenuOpen(false);
      const openingGuide =
        guideActive ||
        interactiveGuideActive ||
        (effectiveOpenIntent?.kind === "guide" &&
          isInteractiveGuideId(effectiveOpenIntent.target?.guideId));
      setSnap(openingGuide || !isMobileDrawerViewport() ? "full" : "half");
    }
  }, [open, guideActive, interactiveGuideActive, effectiveOpenIntent]);

  React.useEffect(() => {
    if (open && anyStepGuideActive) {
      setSnap("full");
    }
  }, [open, anyStepGuideActive]);

  // Reset active ConnectionGuide & InteractiveGuide immediately on workspace/user/session transitions
  React.useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.userId !== userId || prev.workspaceId !== workspaceId) {
      prevScopeRef.current = { userId, workspaceId };
      setActiveInteractiveGuide(null);
      setHiddenTipsExpanded(false);
      if (guideActive) {
        onCloseGuide?.();
      }
    }
  }, [userId, workspaceId, guideActive, onCloseGuide]);

  React.useEffect(() => {
    const resetGuides = () => {
      setActiveInteractiveGuide(null);
      setHiddenTipsExpanded(false);
      onCloseGuide?.();
    };
    const unsubClear = subscribeSessionClear(resetGuides);
    const unsubUser = subscribeSessionUserChange(resetGuides);
    return () => {
      unsubClear();
      unsubUser();
    };
  }, [onCloseGuide]);

  // Handle explicit one-shot TresoOpenIntent triggers cleanly without pasting topics into inputs
  React.useEffect(() => {
    if (!open || !effectiveOpenIntent) return;
    if (effectiveOpenIntent.requestId === lastHandledIntentIdRef.current) {
      return;
    }
    lastHandledIntentIdRef.current = effectiveOpenIntent.requestId;

    if (effectiveOpenIntent.kind === "guide") {
      explicitGuideTabRef.current = true;
      userSelectedTabRef.current = true;
      setActiveTab("guide");
      setQuery("");
      setCommandDraft("");
      setSnap("full");
      const requestedGuideId = effectiveOpenIntent.target?.guideId;
      if (isInteractiveGuideId(requestedGuideId)) {
        const spec = INTERACTIVE_GUIDES[requestedGuideId];
        if (
          isGuideEligibleForContext(spec, {
            country: effectiveCountry,
            workspaceKind,
            enabledModules,
          })
        ) {
          setActiveInteractiveGuide({
            guideId: requestedGuideId,
            stepId: effectiveOpenIntent.target?.stepId ?? null,
          });
          setFocusedTipId(null);
        } else {
          setActiveInteractiveGuide(null);
          setFocusedTipId(effectiveOpenIntent.target?.tipId ?? null);
        }
      } else {
        setActiveInteractiveGuide(null);
        setFocusedTipId(effectiveOpenIntent.target?.tipId ?? null);
      }
    } else if (effectiveOpenIntent.kind === "command") {
      explicitGuideTabRef.current = false;
      userSelectedTabRef.current = true;
      setActiveInteractiveGuide(null);
      setFocusedTipId(null);
      setActiveTab("workbench");
      setCommandDraft(effectiveOpenIntent.initialCommand ?? "");
    } else if (effectiveOpenIntent.kind === "chat") {
      explicitGuideTabRef.current = false;
      userSelectedTabRef.current = true;
      setActiveInteractiveGuide(null);
      setFocusedTipId(null);
      setActiveTab(modeBActive ? "chat" : "workbench");
      setCommandDraft(effectiveOpenIntent.initialPrompt ?? "");
    } else if (
      effectiveOpenIntent.kind === "action" ||
      effectiveOpenIntent.kind === "review"
    ) {
      explicitGuideTabRef.current = false;
      userSelectedTabRef.current = true;
      setActiveInteractiveGuide(null);
      setFocusedTipId(null);
      setActiveTab(modeBActive ? "chat" : "workbench");
    }

    if (onConsumeIntent) {
      onConsumeIntent(effectiveOpenIntent.requestId);
    } else {
      tresoDispatch.consumeOpenIntent(effectiveOpenIntent.requestId);
    }
  }, [
    open,
    effectiveOpenIntent,
    effectiveCountry,
    workspaceKind,
    enabledModules,
    modeBActive,
    onConsumeIntent,
    tresoDispatch,
  ]);

  // P1-01 / A2-15: Never hijack the active tab while the user is working in Akcje or Poradnik.
  // Only select Czat AI on initial drawer open when AI is already active AND the user has not
  // manually picked a tab or opened via Guide/Command intent; if AI is revoked while on Czat AI,
  // gracefully return to Akcje.
  React.useEffect(() => {
    if (!open || anyStepGuideActive) return;
    if (chat.aiSettings !== null && !resolvedModeBOnOpenRef.current) {
      resolvedModeBOnOpenRef.current = true;
      if (
        modeBActive &&
        !explicitGuideTabRef.current &&
        !userSelectedTabRef.current &&
        activeTab === "workbench"
      ) {
        setActiveTab("chat");
      }
    }
    if (!modeBActive && prevEligibleRef.current && activeTab === "chat") {
      setActiveTab("workbench");
    }
    prevEligibleRef.current = modeBActive;
  }, [open, anyStepGuideActive, chat.aiSettings, modeBActive, activeTab]);

  React.useEffect(() => {
    if (open && initialQuery && !explicitGuideTabRef.current) {
      setQuery(initialQuery);
      setCommandDraft(initialQuery);
    }
  }, [open, initialQuery]);

  // Lazy domain-split catalog loader:
  // - Initial open fetches ONLY `common` + the active screen's single domain chunk in `locale`.
  // - Typing in Search loads all 7 domains on demand for the SINGLE active `locale`.
  // - Monotonic request sequence guards against race conditions on rapid locale switching.
  const isSearching = query.trim().length > 0;
  React.useEffect(() => {
    if (!open) return;
    const seq = ++catalogReqSeqRef.current;
    let active = true;
    const localeChanged = catalog !== null && catalog.locale !== locale;
    if (localeChanged) {
      setCatalog(null);
      fullLocaleLoadedRef.current = null;
    }
    setLoadingCatalog(true);

    const loadPromise = isSearching
      ? loadFullTresoCatalog(locale).then((loaded) => {
          fullLocaleLoadedRef.current = locale;
          return loaded;
        })
      : fullLocaleLoadedRef.current === locale
        ? loadFullTresoCatalog(locale)
        : loadTresoScreenCatalog(locale, screenId, {
            extraTipId: focusedTipId,
          });

    void loadPromise
      .then((loadedTips) => {
        if (!active || catalogReqSeqRef.current !== seq) return;
        setCatalog(loadedTips);
        setLoadingCatalog(false);
      })
      .catch(() => {
        if (!active || catalogReqSeqRef.current !== seq) return;
        setLoadingCatalog(false);
      });

    return () => {
      active = false;
    };
  }, [open, locale, screenId, focusedTipId, isSearching]);

  const screenInteractiveGuides: readonly InteractiveGuideSpec[] =
    React.useMemo(
      () =>
        selectInteractiveGuidesForScreen(screenId, {
          subTab: effectiveSubTab,
          country: effectiveCountry,
          workspaceKind,
          enabledModules,
        }),
      [screenId, effectiveSubTab, effectiveCountry, workspaceKind, enabledModules],
    );

  // Lazy lightweight guide index loader (`guides/index.json` ~2 KB) for guide cards & search.
  // Individual `InteractiveGuide` bodies (`G01`–`G17`) are NEVER loaded until opened!
  const needsGuideIndex =
    open &&
    !anyStepGuideActive &&
    (isSearching ||
      (activeTab === "guide" && screenInteractiveGuides.length > 0));
  React.useEffect(() => {
    if (!needsGuideIndex) return;
    if (guideIndexState && guideIndexState.locale === locale) return;
    const seq = ++guideIndexReqSeqRef.current;
    let active = true;
    void loadInteractiveGuideIndex(locale)
      .then((loadedIndex) => {
        if (!active || guideIndexReqSeqRef.current !== seq || !loadedIndex) {
          return;
        }
        setGuideIndexState({ locale, index: loadedIndex });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [needsGuideIndex, locale, guideIndexState]);

  const activeGuideIndex: LocalizedGuideIndexMap | null =
    guideIndexState && guideIndexState.locale === locale
      ? guideIndexState.index
      : null;

  // P2-09: Safe Escape order — never steal Escape from open Select/Dialog/Popover;
  // close InteractiveGuide / ConnectionGuide before closing the entire drawer.
  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (hasOpenNestedOverlay()) return;
      if (activeInteractiveGuide) {
        event.preventDefault();
        setActiveInteractiveGuide(null);
        return;
      }
      if (guideActive && onCloseGuide) {
        event.preventDefault();
        onCloseGuide();
        return;
      }
      event.preventDefault();
      onOpenChange(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, activeInteractiveGuide, guideActive, onCloseGuide, onOpenChange]);

  const dismissedSet = React.useMemo(
    () => new Set<string>(dismissedTipIds),
    [dismissedTipIds],
  );

  const signalSet = React.useMemo(() => {
    const merged = new Set<string>(signals);
    if (tresoCtx.identity.screenId === screenId) {
      for (const sig of tresoCtx.realSignals) {
        merged.add(sig);
      }
    }
    return merged;
  }, [signals, tresoCtx.identity.screenId, tresoCtx.realSignals, screenId]);

  const tipSelectOptions = React.useMemo(
    () => ({
      subTab: effectiveSubTab,
      isTouchDevice,
      country: effectiveCountry,
      workspaceKind,
      enabledModules,
      canWrite: effectiveCanWrite,
      privacyMasked: masked,
      includeTipId: focusedTipId,
    }),
    [
      effectiveSubTab,
      isTouchDevice,
      effectiveCountry,
      workspaceKind,
      enabledModules,
      effectiveCanWrite,
      masked,
      focusedTipId,
    ],
  );

  const activeCatalog =
    catalog && catalog.locale === locale ? catalog : null;

  const groupedTips = React.useMemo(() => {
    if (!activeCatalog) {
      return {
        activeSignals: [] as readonly TresoTip[],
        forScreen: [] as readonly TresoTip[],
        related: [] as readonly TresoTip[],
        general: [] as readonly TresoTip[],
        all: [] as readonly TresoTip[],
        hiddenForScreen: [] as readonly TresoTip[],
        hiddenAll: [] as readonly TresoTip[],
      };
    }
    return selectGroupedTips(
      screenId,
      signalSet,
      activeCatalog,
      dismissedSet,
      tipSelectOptions,
    );
  }, [activeCatalog, screenId, signalSet, dismissedSet, tipSelectOptions]);

  const searchResults = React.useMemo(() => {
    if (!activeCatalog || query.trim().length === 0) return null;
    return searchCatalogTipsAndGuides(
      query,
      activeCatalog,
      activeGuideIndex,
      dismissedSet,
      {
        ...tipSelectOptions,
        screenId,
      },
    );
  }, [activeCatalog, activeGuideIndex, query, dismissedSet, tipSelectOptions, screenId]);

  const hasScreenSpecificTip =
    groupedTips.activeSignals.length > 0 || groupedTips.forScreen.length > 0;
  const topMatchKind:
    | "signal"
    | "subtab"
    | "screen"
    | "related"
    | "global"
    | "none" = React.useMemo(() => {
    const top = groupedTips.all[0];
    if (!top) return "none";
    if (groupedTips.activeSignals.length > 0) return "signal";
    if (groupedTips.forScreen.length > 0) {
      if (
        effectiveSubTab &&
        Array.isArray(top.subTabs) &&
        top.subTabs.includes(effectiveSubTab)
      ) {
        return "subtab";
      }
      return "screen";
    }
    if (groupedTips.related.length > 0) return "related";
    return "global";
  }, [groupedTips, effectiveSubTab]);

  const visibleTips: readonly TresoTip[] = searchResults
    ? searchResults.tips
    : groupedTips.all;

  const contextStripTip = groupedTips.all[0] ?? null;

  const openInteractiveGuideInDrawer = React.useCallback(
    (guideId: InteractiveGuideId, stepId?: string | null) => {
      const spec = INTERACTIVE_GUIDES[guideId];
      if (
        !isGuideEligibleForContext(spec, {
          country: effectiveCountry,
          workspaceKind,
          enabledModules,
        })
      ) {
        return;
      }
      explicitGuideTabRef.current = true;
      setActiveTab("guide");
      setActiveInteractiveGuide({ guideId, stepId: stepId ?? null });
      setSnap("full");
    },
    [effectiveCountry, workspaceKind, enabledModules],
  );

  const openGuideTopicFromStrip = React.useCallback((tipId: string) => {
    explicitGuideTabRef.current = true;
    setActiveInteractiveGuide(null);
    setFocusedTipId(tipId);
    setQuery("");
    setActiveTab("guide");
    setSnap("full");
  }, []);

  if (!open) {
    return null;
  }

  const showingChat = !anyStepGuideActive && modeBActive && activeTab === "chat";
  const showingWorkbench = !anyStepGuideActive && activeTab === "workbench";

  const basePose: TresoPose = guideActive
    ? resolveGuidePose(guideTestState)
    : interactiveGuideActive
      ? "pointing"
      : showingChat
        ? chat.isSending || chat.isStagingReceipt
          ? "thinking"
          : chat.celebrating
            ? "happy"
            : "calm"
        : query.trim().length > 0
          ? "thinking"
          : (visibleTips[0]?.pose ?? "calm");
  const effectivePose = resolveTresoPose(basePose, masked);

  const navigateAndClose = (path: string) => {
    onNavigate(path);
    onOpenChange(false);
  };

  const handleTipActionClick = (tip: TresoTip) => {
    const action = tip.action;
    if (!action) return;
    if (action.guideId && isInteractiveGuideId(action.guideId)) {
      openInteractiveGuideInDrawer(action.guideId, action.stepId ?? null);
      return;
    }
    if (action.focusTarget) {
      tresoDispatch.requestFocusTarget(action.focusTarget);
      return;
    }
    const actionPath = resolveTresoTipActionPath(action);
    if (actionPath) {
      navigateAndClose(actionPath);
    }
  };

  const handleTabListKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>,
  ) => {
    if (
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    event.preventDefault();
    const visibleTabs: readonly ("workbench" | "guide" | "chat")[] = modeBActive
      ? ["workbench", "guide", "chat"]
      : ["workbench", "guide"];
    const currentIdx = Math.max(0, visibleTabs.indexOf(activeTab));
    let nextIdx = currentIdx;
    if (event.key === "Home") {
      nextIdx = 0;
    } else if (event.key === "End") {
      nextIdx = visibleTabs.length - 1;
    } else if (event.key === "ArrowRight") {
      nextIdx = (currentIdx + 1) % visibleTabs.length;
    } else {
      nextIdx = (currentIdx - 1 + visibleTabs.length) % visibleTabs.length;
    }
    const nextTab = visibleTabs[nextIdx] ?? "workbench";
    userSelectedTabRef.current = true;
    explicitGuideTabRef.current = nextTab === "guide";
    if (nextTab !== "guide") setFocusedTipId(null);
    setActiveTab(nextTab);
    if (nextTab === "workbench") workbenchTabRef.current?.focus();
    else if (nextTab === "guide") guideTabRef.current?.focus();
    else chatTabRef.current?.focus();
  };

  const renderInteractiveGuideCard = (
    spec: InteractiveGuideSpec,
    titleOverride?: string,
    summaryOverride?: string,
  ) => {
    const locEntry = activeGuideIndex?.[spec.id];
    const title = titleOverride ?? locEntry?.title ?? spec.code;
    const summary = summaryOverride ?? locEntry?.summary ?? "";
    return (
      <article
        key={`ig-${spec.id}`}
        data-testid={`treso-interactive-guide-card-${spec.id}`}
        className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] p-3"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="accent" className="text-[10px]">
                {t("tresoGuide.interactiveBadge")}
              </Badge>
              <span className="tr-muted text-[11px]">
                {t("connections.guide.estimatedTime", {
                  minutes: spec.estimatedMinutes,
                })}
              </span>
            </div>
            <h4 className="text-xs font-bold leading-snug text-[var(--tr-fg)]">
              {title}
            </h4>
          </div>
        </div>
        {summary ? (
          <p className="tr-muted text-xs leading-relaxed">{summary}</p>
        ) : null}
        <Button
          type="button"
          variant="secondary"
          size="sm"
          data-testid={`treso-open-interactive-guide-${spec.id}`}
          onClick={() => openInteractiveGuideInDrawer(spec.id)}
          className="min-h-[44px] w-full justify-between md:min-h-[34px]"
        >
          <span className="inline-flex items-center gap-1.5">
            <Compass className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("tresoGuide.openInteractiveGuide")}</span>
          </span>
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </article>
    );
  };

  const renderTipCard = (tip: TresoTip) => {
    const isFocused = focusedTipId === tip.id;
    const actionPath = resolveTresoTipActionPath(tip.action);
    const hasRunnableAction = Boolean(
      tip.action &&
        (tip.action.guideId || tip.action.focusTarget || actionPath),
    );
    return (
      <article
        key={tip.id}
        data-testid={`treso-tip-${tip.id}`}
        data-focused={isFocused ? "true" : undefined}
        className={`space-y-2 rounded-[var(--tr-radius-sm)] border bg-[var(--tr-surface-2)] p-3.5 ${
          isFocused
            ? "border-[var(--tr-accent)] ring-1 ring-[var(--tr-accent)]/40"
            : "border-[var(--tr-border)]"
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            {isFocused ? (
              <Badge
                variant="accent"
                data-testid="treso-focused-tip-badge"
                className="text-[10px]"
              >
                {t("tresoGuide.focusedTopicBadge")}
              </Badge>
            ) : null}
            <h3 className="text-sm font-bold leading-snug text-[var(--tr-fg)]">
              {tip.title}
            </h3>
          </div>
          <button
            type="button"
            onClick={() => onDismissTip(tip.id)}
            aria-label={t("treso.dismissTip")}
            data-testid={`treso-dismiss-${tip.id}`}
            className="inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded text-[var(--tr-fg-subtle)] transition hover:bg-[var(--tr-surface)] hover:text-[var(--tr-fg)] md:h-7 md:w-7"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
        <p className="tr-muted text-xs leading-relaxed">{tip.body}</p>
        {hasRunnableAction && tip.action ? (
          <div className="pt-0.5">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => handleTipActionClick(tip)}
              className="min-h-[44px] md:min-h-[32px]"
            >
              <span>{tip.action.label}</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        ) : null}
      </article>
    );
  };

  return (
    <aside
      role="dialog"
      aria-modal="false"
      aria-label={t("treso.drawerTitle")}
      data-testid="treso-drawer"
      data-mode={showingChat ? "mode-b" : "mode-a"}
      data-active-tab={activeTab}
      data-catalog-locale={activeCatalog?.locale ?? ""}
      data-has-screen-specific-tip={hasScreenSpecificTip ? "true" : "false"}
      data-top-match-kind={topMatchKind}
      data-snap={snap}
      className="tr-treso-drawer"
    >
      {/* P1-05: Mobile Drag Handle (swipe up/down or tap to toggle half <-> full) */}
      <button
        type="button"
        data-testid="treso-drawer-drag-handle"
        aria-label={t("tresoGuide.dragHandleLabel")}
        aria-expanded={snap === "full"}
        onPointerDown={(e) => {
          dragStartYRef.current = e.clientY;
          dragHandledRef.current = false;
        }}
        onPointerUp={(e) => {
          const startY = dragStartYRef.current;
          dragStartYRef.current = null;
          if (startY === null) return;
          const delta = e.clientY - startY;
          if (delta > 140) {
            dragHandledRef.current = true;
            onOpenChange(false);
          } else if (delta > 36) {
            dragHandledRef.current = true;
            setSnap("half");
          } else if (delta < -36) {
            dragHandledRef.current = true;
            setSnap("full");
          }
        }}
        onClick={() => {
          if (dragHandledRef.current) {
            dragHandledRef.current = false;
            return;
          }
          setSnap((s) => (s === "full" ? "half" : "full"));
        }}
        className="tr-treso-drag-handle-bar shrink-0"
      >
        <span
          aria-hidden="true"
          className="h-1.5 w-11 rounded-full bg-[var(--tr-border-strong)]"
        />
      </button>

      {/* Header (clean title + mode badge row; pending queue sits in its own compact bar below so nothing clips at 390px) */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--tr-border)] bg-[var(--tr-surface)] px-4 py-2.5 md:py-3">
        <div className="flex min-w-0 flex-1 items-center gap-2.5 md:gap-3">
          <TresoAvatar
            pose={effectivePose}
            size={48}
            breathing={!masked}
            testId="treso-drawer-avatar"
            alt={t("treso.drawerTitle")}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2
                data-testid="treso-drawer-title"
                className="tr-heading shrink-0 text-sm font-bold"
              >
                {t("treso.drawerTitle")}
              </h2>
              <Badge
                variant="accent"
                data-testid="treso-drawer-mode-badge"
                className="shrink-0 whitespace-nowrap text-[10px]"
              >
                {showingChat
                  ? t("tresoChat.modeBBadge")
                  : t("treso.modeABadge")}
              </Badge>
            </div>
            <p className="tr-muted truncate text-xs">
              {masked
                ? t("treso.privacyActiveSubtitle")
                : anyStepGuideActive
                  ? t("connections.guide.subtitle")
                  : showingChat
                    ? t("tresoChat.modeBSubtitle")
                    : t("treso.modeASubtitle")}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {modeBActive ? (
            <button
              type="button"
              onClick={() => navigateAndClose("/assistant")}
              aria-label={t("tresoChat.expandFullView")}
              title={t("tresoChat.expandFullView")}
              data-testid="treso-expand-assistant"
              className="inline-flex h-[44px] w-[44px] items-center justify-center rounded-[var(--tr-radius-sm)] text-[var(--tr-fg-muted)] transition hover:bg-[var(--tr-surface-2)] hover:text-[var(--tr-fg)] md:h-8 md:w-8"
            >
              <ExternalLink className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            data-testid="treso-drawer-snap-btn"
            onClick={() => setSnap((s) => (s === "full" ? "half" : "full"))}
            aria-label={
              snap === "full" ? t("treso.snapHalf") : t("treso.snapFull")
            }
            aria-expanded={snap === "full"}
            className="inline-flex h-[44px] w-[44px] items-center justify-center rounded-[var(--tr-radius-sm)] text-[var(--tr-fg-muted)] transition hover:bg-[var(--tr-surface-2)] hover:text-[var(--tr-fg)] md:hidden"
          >
            {snap === "full" ? (
              <Minimize2 className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Maximize2 className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            aria-label={t("common.close")}
            data-testid="treso-drawer-close"
            className="inline-flex h-[44px] w-[44px] items-center justify-center rounded-[var(--tr-radius-sm)] text-[var(--tr-fg-muted)] transition hover:bg-[var(--tr-surface-2)] hover:text-[var(--tr-fg)] md:h-8 md:w-8"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Dedicated Pending Review Strip (splits Operacje vs Dokumenty i sugestie without colliding with header) */}
      {totalPendingReviewCount > 0 ? (
        <div className="border-b border-[var(--tr-border)] bg-[var(--tr-warn-soft)]/55 px-4 py-1.5">
          <button
            type="button"
            data-testid="treso-pending-review-counter"
            aria-expanded={reviewMenuOpen}
            onClick={() => setReviewMenuOpen((prev) => !prev)}
            className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)]/55 bg-[var(--tr-surface)] px-3 py-1.5 text-left text-xs font-semibold text-[var(--tr-warn-fg)] transition hover:border-[var(--tr-warn)] md:min-h-[32px] md:px-2.5 md:py-1 md:text-[11px]"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Bell className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{pendingReviewSplitSummary}</span>
            </span>
            {reviewMenuOpen ? (
              <ChevronUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
          </button>
        </div>
      ) : null}

      {/* Unified Pending Review Queue Breakdown (/assistant + /suggestions) */}
      {reviewMenuOpen && totalPendingReviewCount > 0 ? (
        <section
          data-testid="treso-pending-review-panel"
          aria-label={t("treso.pendingReviewTitle")}
          className="space-y-2 border-b border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-4 py-2.5 text-xs"
        >
          <p className="font-semibold text-[var(--tr-fg)]">
            {t("treso.pendingReviewTitle")}
          </p>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            <button
              type="button"
              data-testid="treso-pending-goto-assistant"
              onClick={() => navigateAndClose("/assistant")}
              className="flex min-h-[44px] items-center justify-between gap-2 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-2 text-left transition hover:border-[var(--tr-accent)]"
            >
              <span className="min-w-0">
                <span className="block truncate font-semibold text-[var(--tr-fg)]">
                  {t("treso.pendingProposalsLabel")}
                </span>
                <span className="tr-muted block truncate text-[11px]">
                  {t("treso.pendingProposalsHint")}
                </span>
              </span>
              <Badge variant={pendingProposalsCount > 0 ? "warn" : "outline"}>
                {pendingProposalsCount}
              </Badge>
            </button>
            <button
              type="button"
              data-testid="treso-pending-goto-suggestions"
              onClick={() => navigateAndClose("/suggestions")}
              className="flex min-h-[44px] items-center justify-between gap-2 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-2 text-left transition hover:border-[var(--tr-accent)]"
            >
              <span className="min-w-0">
                <span className="block truncate font-semibold text-[var(--tr-fg)]">
                  {t("treso.pendingDraftsLabel")}
                </span>
                <span className="tr-muted block truncate text-[11px]">
                  {t("treso.pendingDraftsHint")}
                </span>
              </span>
              <Badge variant={pendingDraftsCount > 0 ? "warn" : "outline"}>
                {pendingDraftsCount}
              </Badge>
            </button>
          </div>
        </section>
      ) : null}

      {/* Unified Tab Bar (WAI-ARIA Tabs: [Akcje | Poradnik] in Mode A, [Akcje | Poradnik | Czat AI] in Mode B) */}
      {!anyStepGuideActive ? (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--tr-border)] bg-[var(--tr-surface)] px-4 py-2">
          <div
            role="tablist"
            aria-label={t("treso.drawerTitle")}
            onKeyDown={handleTabListKeyDown}
            className="inline-flex flex-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-0.5"
          >
            <button
              ref={workbenchTabRef}
              id="treso-tab-workbench-btn"
              type="button"
              role="tab"
              tabIndex={activeTab === "workbench" ? 0 : -1}
              aria-selected={activeTab === "workbench"}
              aria-controls="treso-drawer-tabpanel"
              onClick={() => {
                userSelectedTabRef.current = true;
                explicitGuideTabRef.current = false;
                setFocusedTipId(null);
                setActiveTab("workbench");
              }}
              data-testid="treso-tab-workbench"
              className={`flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-[var(--tr-radius-xs)] px-2 py-1.5 text-xs font-semibold transition md:min-h-[34px] ${
                activeTab === "workbench"
                  ? "tr-treso-tab-active"
                  : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
              }`}
            >
              <Zap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{t("tresoWorkbench.tabWorkbench")}</span>
            </button>
            <button
              ref={guideTabRef}
              id="treso-tab-guide-btn"
              type="button"
              role="tab"
              tabIndex={activeTab === "guide" ? 0 : -1}
              aria-selected={activeTab === "guide"}
              aria-controls="treso-drawer-tabpanel"
              onClick={() => {
                userSelectedTabRef.current = true;
                explicitGuideTabRef.current = true;
                setActiveTab("guide");
              }}
              data-testid="treso-tab-guide"
              className={`flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-[var(--tr-radius-xs)] px-2 py-1.5 text-xs font-semibold transition md:min-h-[34px] ${
                activeTab === "guide"
                  ? "tr-treso-tab-active"
                  : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
              }`}
            >
              <BookOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{t("tresoChat.tabGuide")}</span>
            </button>
            {modeBActive ? (
              <button
                ref={chatTabRef}
                id="treso-tab-chat-btn"
                type="button"
                role="tab"
                tabIndex={activeTab === "chat" ? 0 : -1}
                aria-selected={activeTab === "chat"}
                aria-controls="treso-drawer-tabpanel"
                onClick={() => {
                  userSelectedTabRef.current = true;
                  explicitGuideTabRef.current = false;
                  setFocusedTipId(null);
                  setActiveTab("chat");
                }}
                data-testid="treso-tab-chat"
                className={`flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-[var(--tr-radius-xs)] px-2 py-1.5 text-xs font-semibold transition md:min-h-[34px] ${
                  activeTab === "chat"
                    ? "tr-treso-tab-active"
                    : "text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                }`}
              >
                <MessageSquareText
                  className="h-3.5 w-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span className="truncate">{t("tresoChat.tabChat")}</span>
              </button>
            ) : null}
          </div>

          <Button
            type="button"
            variant={masked ? "primary" : "secondary"}
            size="sm"
            onClick={toggleMasked}
            data-testid="treso-privacy-toggle"
            aria-label={t("treso.privacyToggle")}
            aria-pressed={masked}
            className="min-h-[44px] min-w-[44px] shrink-0 md:min-h-[34px] md:min-w-[34px]"
          >
            {masked ? (
              <Eye className="h-4 w-4 md:h-3.5 md:w-3.5" aria-hidden="true" />
            ) : (
              <EyeOff
                className="h-4 w-4 md:h-3.5 md:w-3.5"
                aria-hidden="true"
              />
            )}
          </Button>
        </div>
      ) : null}

      {/* Compact Contextual Guide Strip ("Poradnik dla tej karty") visible in Actions & AI Chat */}
      {!anyStepGuideActive && activeTab !== "guide" ? (
        <ContextGuideStrip
          topTip={contextStripTip}
          onOpenGuideTopic={openGuideTopicFromStrip}
        />
      ) : null}

      {/* Body: ConnectionGuide OR InteractiveGuide OR Mode B Chat OR Mode A Local Workbench OR Mode A Guide */}
      {guideActive && activeGuideProvider ? (
        <ConnectionGuide
          provider={activeGuideProvider}
          callbackUrl={guideCallbackUrl}
          testState={guideTestState}
          onCloseGuide={onCloseGuide}
          onFocusProviderForm={onFocusProviderForm}
          onNavigate={navigateAndClose}
        />
      ) : interactiveGuideActive && activeInteractiveGuide ? (
        <InteractiveGuide
          guideId={activeInteractiveGuide.guideId}
          locale={locale}
          initialStepId={activeInteractiveGuide.stepId}
          activeSignals={signalSet}
          callbackUrl={guideCallbackUrl}
          testState={guideTestState}
          onCloseGuide={() => setActiveInteractiveGuide(null)}
          onFocusTarget={(targetId) =>
            tresoDispatch.requestFocusTarget(targetId)
          }
          onFocusProviderForm={onFocusProviderForm}
          onNavigate={navigateAndClose}
        />
      ) : (
        <div
          id="treso-drawer-tabpanel"
          role="tabpanel"
          aria-labelledby={
            activeTab === "guide"
              ? "treso-tab-guide-btn"
              : activeTab === "chat"
                ? "treso-tab-chat-btn"
                : "treso-tab-workbench-btn"
          }
          className="flex min-h-0 flex-1 flex-col bg-[var(--tr-surface)]"
        >
          {showingChat ? (
            <TresoChat
              key={`${userId}:${workspaceId}:${view}`}
              variant="drawer"
              locale={locale}
              baseCurrency={baseCurrency}
              view={view}
              workspaceKind={workspaceKind}
              workspaceRole={resolvedWorkspaceRole}
              country={effectiveCountry}
              enabledModules={enabledModules}
              receiptsModuleEnabled={receiptsModuleEnabled}
              screenId={screenId}
              subTab={effectiveSubTab}
              realSignals={signalSet}
              initialPrompt={commandDraft}
              messages={chat.messages}
              skills={chat.skills}
              selectedSkillId={chat.selectedSkillId}
              isSending={chat.isSending}
              isStagingReceipt={chat.isStagingReceipt}
              thinkingStage={chat.thinkingStage}
              error={chat.error}
              notice={chat.notice}
              celebrating={chat.celebrating}
              canQueryNow={modeBActive}
              canWrite={effectiveCanWrite}
              providerPill={chat.providerPill}
              disablingAi={chat.disablingAi}
              onSelectSkill={chat.selectSkill}
              onSendMessage={chat.sendMessage}
              onAttachReceipt={chat.attachReceiptInChat}
              onEnableReceiptsModule={handleEnableReceiptsModuleInChat}
              onClearConversation={chat.clearConversation}
              onDisableAi={chat.disableAiOneClick}
              onOpenAiSettings={() => navigateAndClose("/settings/ai")}
              onOpenSetup={() => navigateAndClose("/onboarding")}
              onRequestExpand={expandDrawerToFull}
              renderProposalCard={(proposal) => (
                <ProposalCard
                  proposal={proposal}
                  locale={locale}
                  baseCurrency={baseCurrency}
                  view={view}
                  workspaceKind={workspaceKind}
                  canWrite={effectiveCanWrite}
                  compact={true}
                  referenceData={referenceData}
                  categoryNameById={categoryNameById}
                  receiptMeta={chat.receiptMetaByProposalId[proposal.id] ?? null}
                  onApproved={(updated) => {
                    chat.updateProposalInChat(updated);
                    chat.triggerCelebration();
                  }}
                  onRejected={(updated) => {
                    chat.updateProposalInChat(updated);
                  }}
                  onEdit={
                    onEditProposal
                      ? (prop) => {
                          onEditProposal(prop);
                          onOpenChange(false);
                        }
                      : undefined
                  }
                  onBeginEdit={expandDrawerToFull}
                  onNavigate={navigateAndClose}
                  onRefresh={() => {
                    void pendingProposalsQuery.refetch();
                  }}
                />
              )}
            />
          ) : showingWorkbench ? (
            <TresoLocalWorkbench
              key={`${userId}:${workspaceId}:${view}`}
              locale={locale}
              baseCurrency={baseCurrency}
              view={view}
              workspaceKind={workspaceKind}
              workspaceRole={resolvedWorkspaceRole}
              workspaceTimeZone={workspaceTimeZone}
              enabledModules={enabledModules}
              canWrite={effectiveCanWrite}
              screenId={screenId}
              realSignals={signalSet}
              modeBActive={modeBActive}
              initialCommand={commandDraft}
              referenceData={referenceData}
              persistedProposals={pendingProposalsQuery.data?.proposals ?? []}
              onNavigate={navigateAndClose}
              onOpenGuide={() => {
                userSelectedTabRef.current = true;
                explicitGuideTabRef.current = true;
                setActiveTab("guide");
              }}
              onUserInteracted={() => {
                userSelectedTabRef.current = true;
              }}
              onRequestExpand={expandDrawerToFull}
              onEditProposal={
                onEditProposal
                  ? (prop) => {
                      onEditProposal(prop);
                      onOpenChange(false);
                    }
                  : undefined
              }
              onProposalUpdated={() => {
                void pendingProposalsQuery.refetch();
              }}
              onRefreshProposals={() => {
                void pendingProposalsQuery.refetch();
              }}
            />
          ) : (
            <>
              {/* Local Search Bar (diacritic-free PL/EN search across Tips + InteractiveGuide) */}
              <div className="space-y-2.5 border-b border-[var(--tr-border)] bg-[var(--tr-surface)] px-4 py-3">
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 tr-muted"
                    aria-hidden="true"
                  />
                  <input
                    ref={searchInputRef}
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={searchPlaceholder}
                    aria-label={searchPlaceholder}
                    data-testid="treso-search-input"
                    className="min-h-[44px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] py-1.5 pl-9 pr-3 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] md:min-h-[38px]"
                  />
                </div>
              </div>

              {/* Contextual Mode A Guide Content */}
              <div
                data-testid="treso-tips-list"
                className="flex-1 space-y-4 overflow-y-auto bg-[var(--tr-surface)] px-4 py-4"
              >
                {/* Safe Fallback for Disabled Optional Modules */}
                {tresoCtx.identity.screenId === screenId &&
                tresoCtx.dataState === "disabled" ? (
                  <section
                    data-testid="treso-guide-module-disabled-fallback"
                    className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] p-3 text-xs"
                  >
                    <p className="font-semibold text-[var(--tr-fg)]">
                      {t("tresoGuide.moduleDisabledTitle")}
                    </p>
                    <p className="tr-muted leading-relaxed">
                      {t("tresoGuide.moduleDisabledBody")}
                    </p>
                    {effectiveCanWrite ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => navigateAndClose("/onboarding")}
                        className="min-h-[44px] md:min-h-[32px]"
                      >
                        <span>{t("assistant.openSetup")}</span>
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    ) : null}
                  </section>
                ) : null}

                {/* Safe Fallback for Read-Only Viewer Role */}
                {!effectiveCanWrite &&
                (pendingProposalsQuery.isSuccess || chat.aiSettings !== null) ? (
                  <section
                    data-testid="treso-guide-readonly-fallback"
                    className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs text-[var(--tr-fg-muted)]"
                  >
                    <Lock
                      className="mt-0.5 h-3.5 w-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>{t("tresoGuide.readOnlyFallbackNote")}</span>
                  </section>
                ) : null}

                {loadingCatalog && !activeCatalog ? (
                  <div className="space-y-2.5">
                    <div className="tr-skeleton h-20 rounded-[var(--tr-radius-sm)]" />
                    <div className="tr-skeleton h-20 rounded-[var(--tr-radius-sm)]" />
                  </div>
                ) : searchResults ? (
                  searchResults.guides.length === 0 &&
                  searchResults.tips.length === 0 ? (
                    <div className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-4 text-center">
                      <p className="text-sm font-semibold">
                        {t("treso.noTipsTitle")}
                      </p>
                      <p className="tr-muted text-xs">
                        {t("treso.noTipsDescription")}
                      </p>
                    </div>
                  ) : (
                    <>
                      {searchResults.guides.length > 0 ? (
                        <section
                          data-testid="treso-search-guides"
                          className="space-y-2"
                        >
                          <p className="tr-muted text-[11px] font-bold uppercase tracking-wider">
                            {t("tresoGuide.sectionInteractiveGuides")}
                          </p>
                          <div className="space-y-2">
                            {searchResults.guides.map((hit) =>
                              renderInteractiveGuideCard(
                                INTERACTIVE_GUIDES[hit.guideId],
                                hit.title,
                                hit.summary,
                              ),
                            )}
                          </div>
                        </section>
                      ) : null}

                      {searchResults.tips.length > 0 ? (
                        <section
                          data-testid="treso-search-tips"
                          className="space-y-2"
                        >
                          {searchResults.tips.map((tip) => renderTipCard(tip))}
                        </section>
                      ) : null}
                    </>
                  )
                ) : groupedTips.all.length === 0 &&
                  screenInteractiveGuides.length === 0 ? (
                  <div className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-4 text-center">
                    <p className="text-sm font-semibold">
                      {t("treso.noTipsTitle")}
                    </p>
                    <p className="tr-muted text-xs">
                      {t("treso.noTipsDescription")}
                    </p>
                  </div>
                ) : (
                  <>
                    {/* 1. Active Signal Tips */}
                    {groupedTips.activeSignals.length > 0 ? (
                      <section
                        data-testid="treso-guide-section-signals"
                        className="space-y-2"
                      >
                        <p className="tr-muted text-[11px] font-bold uppercase tracking-wider">
                          {t("tresoGuide.sectionActiveSignals")}
                        </p>
                        <div className="space-y-2.5">
                          {groupedTips.activeSignals.map((tip) =>
                            renderTipCard(tip),
                          )}
                        </div>
                      </section>
                    ) : null}

                    {/* 2. For This Screen (+ matching InteractiveGuides) */}
                    {groupedTips.forScreen.length > 0 ||
                    screenInteractiveGuides.length > 0 ? (
                      <section
                        data-testid="treso-guide-section-screen"
                        className="space-y-2.5"
                      >
                        <p className="tr-muted text-[11px] font-bold uppercase tracking-wider">
                          {t("tresoGuide.sectionForScreen")}
                        </p>
                        {screenInteractiveGuides.length > 0 ? (
                          <div className="space-y-2">
                            {screenInteractiveGuides.map((spec) =>
                              renderInteractiveGuideCard(spec),
                            )}
                          </div>
                        ) : null}
                        {groupedTips.forScreen.length > 0 ? (
                          <div className="space-y-2.5">
                            {groupedTips.forScreen.map((tip) =>
                              renderTipCard(tip),
                            )}
                          </div>
                        ) : null}
                      </section>
                    ) : null}

                    {/* 3. Related Topics */}
                    {groupedTips.related.length > 0 ? (
                      <section
                        data-testid="treso-guide-section-related"
                        className="space-y-2"
                      >
                        <p className="tr-muted text-[11px] font-bold uppercase tracking-wider">
                          {t("tresoGuide.sectionRelated")}
                        </p>
                        <div className="space-y-2.5">
                          {groupedTips.related.map((tip) => renderTipCard(tip))}
                        </div>
                      </section>
                    ) : null}

                    {/* 4. General Tips */}
                    {groupedTips.general.length > 0 ? (
                      <section
                        data-testid="treso-guide-section-general"
                        className="space-y-2"
                      >
                        <p className="tr-muted text-[11px] font-bold uppercase tracking-wider">
                          {t("tresoGuide.sectionGeneral")}
                        </p>
                        <div className="space-y-2.5">
                          {groupedTips.general.map((tip) => renderTipCard(tip))}
                        </div>
                      </section>
                    ) : null}
                  </>
                )}

                {/* Collapsible Hidden / Dismissed Tips with 1-Click Restore */}
                {dismissedTipIds.length > 0 ? (
                  <section
                    data-testid="treso-hidden-tips-section"
                    className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        data-testid="treso-hidden-tips-toggle"
                        aria-expanded={hiddenTipsExpanded}
                        onClick={() =>
                          setHiddenTipsExpanded((prev) => !prev)
                        }
                        className="inline-flex min-h-[44px] flex-1 items-center justify-between gap-2 text-left text-xs font-semibold text-[var(--tr-fg)] md:min-h-[32px]"
                      >
                        <span>
                          {t("tresoGuide.hiddenTipsHeading", {
                            count:
                              groupedTips.hiddenAll.length ||
                              dismissedTipIds.length,
                          })}
                        </span>
                        {hiddenTipsExpanded ? (
                          <ChevronUp
                            className="h-4 w-4 shrink-0 text-[var(--tr-fg-muted)]"
                            aria-hidden="true"
                          />
                        ) : (
                          <ChevronDown
                            className="h-4 w-4 shrink-0 text-[var(--tr-fg-muted)]"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {groupedTips.hiddenForScreen.length > 0 &&
                      onRestoreTips ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          data-testid="treso-restore-screen-tips"
                          onClick={() =>
                            onRestoreTips(
                              groupedTips.hiddenForScreen.map((x) => x.id),
                            )
                          }
                          className="min-h-[44px] md:min-h-[32px]"
                        >
                          <RotateCcw
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>{t("tresoGuide.restoreScreenTips")}</span>
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={onResetDismissedTips}
                        data-testid="treso-reset-tips"
                        className="min-h-[44px] md:min-h-[32px]"
                      >
                        <RotateCcw
                          className="h-3.5 w-3.5"
                          aria-hidden="true"
                        />
                        <span>{t("treso.restoreTips")}</span>
                      </Button>
                    </div>

                    {hiddenTipsExpanded && groupedTips.hiddenAll.length > 0 ? (
                      <ul
                        data-testid="treso-hidden-tips-list"
                        className="space-y-1.5 pt-1"
                      >
                        {groupedTips.hiddenAll.map((tip) => (
                          <li
                            key={tip.id}
                            className="flex items-center justify-between gap-2 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1.5 text-xs"
                          >
                            <span className="min-w-0 truncate font-medium text-[var(--tr-fg)]">
                              {tip.title}
                            </span>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              data-testid={`treso-restore-tip-${tip.id}`}
                              onClick={() => {
                                if (onRestoreTip) {
                                  onRestoreTip(tip.id);
                                } else {
                                  onResetDismissedTips();
                                }
                              }}
                              className="min-h-[44px] shrink-0 md:min-h-[30px]"
                            >
                              {t("tresoGuide.restoreSingleTip")}
                            </Button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </section>
                ) : null}

                {/* Honest BYOK / Local Ollama Upgrade Card (shown when Mode B is not yet active) */}
                {!modeBActive ? (
                  <section
                    data-testid="treso-upgrade-card"
                    className="space-y-2 rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-4 shadow-[var(--tr-elev-1)]"
                  >
                    <div className="flex items-center gap-2">
                      <Sparkles
                        className="h-4 w-4 text-[var(--tr-accent)]"
                        aria-hidden="true"
                      />
                      <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--tr-accent-soft-fg)]">
                        {t("treso.upgradeTitle")}
                      </h3>
                    </div>
                    <p className="tr-muted text-xs leading-relaxed">
                      {t("treso.upgradeDescription")}
                    </p>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => navigateAndClose("/settings/ai")}
                      data-testid="treso-upgrade-cta"
                      className="min-h-[44px] md:min-h-[34px]"
                    >
                      <span>{t("treso.upgradeCta")}</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </section>
                ) : null}
              </div>
            </>
          )}
        </div>
      )}

      {/* Footer: Concise non-clipping trust hint on mobile + full hint on desktop + Mute toggle */}
      <div className="flex items-center justify-between gap-2 border-t border-[var(--tr-border)] bg-[var(--tr-surface)] px-4 py-2">
        <span className="tr-muted min-w-0 text-[11px] leading-snug">
          <span className="md:hidden">{t("treso.footerHintMobile")}</span>
          <span className="hidden truncate md:inline">
            {showingChat ? t("tresoChat.modeBSubtitle") : t("treso.footerHint")}
          </span>
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => onToggleMuted(!muted)}
          data-testid="treso-mute-toggle"
          className="min-h-[44px] shrink-0 whitespace-nowrap md:min-h-[34px]"
        >
          {muted ? (
            <>
              <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("treso.unmuteCta")}</span>
            </>
          ) : (
            <>
              <VolumeX className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("treso.muteCta")}</span>
            </>
          )}
        </Button>
      </div>
    </aside>
  );
}
