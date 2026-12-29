import { QueryClientProvider } from "@tanstack/react-query";
import {
  DATA_HEALTH_REPORT_KEYS,
  type DataHealthReportKey,
  isView,
  type ModuleKey,
  RELEASED_MODULES,
  type View,
} from "@tresorium/core";
import { createAuthClient } from "better-auth/react";
import {
  AppShell,
  type AppShellLabels,
  type AppShellMobileDockSlot,
  type AppShellNavItem,
  type AppShellQuickAction,
  applyDocumentAppearance,
  Badge,
  BrandMark,
  Button,
  cancelPendingThemeTransition,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  DelayedSkeleton,
  MotionProvider,
  NavActivePill,
  startRouteViewTransition,
  startThemeRevealTransition,
  StatePanel,
  TresoAvatar,
  type UiColorMode,
  type UiLayoutVariant,
  type UiLocaleId,
  type UiMotionMode,
  type UiNavMode,
  type UiThemeId,
} from "@tresorium/ui";
import {
  Activity,
  Archive as ArchiveIcon,
  ArrowDownLeft,
  ArrowRightLeft,
  ArrowUpRight,
  Bot,
  Briefcase,
  Building2,
  Camera,
  Coins,
  CreditCard,
  Download,
  Eye,
  EyeOff,
  FileText,
  FolderKanban,
  GitBranch,
  Inbox as InboxIcon,
  Landmark,
  LayoutDashboard,
  MessageSquareText,
  MoreHorizontal,
  PiggyBank,
  Plug,
  PlusCircle,
  Receipt,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Tag,
  Target,
  TrendingUp,
  Upload,
  Users,
  Wallet,
  Wand2,
  WifiOff,
} from "lucide-react";
import {
  lazy,
  StrictMode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { useTranslation } from "react-i18next";
import {
  buildTransactionsDrillDownUrl,
  type DrillDownFilterDto,
} from "./features/analyticsClient.js";
import type {
  ConnectionGuideProviderId,
  GuideTestState,
} from "./features/connectionsModel.js";
import { SecurityAuth, type SecurityUser } from "./features/SecurityAuth.js";
import { ViewSwitcher } from "./features/ViewSwitcher.js";
import {
  extractTransactionsView,
  replaceViewInTransactionsSearch,
  stripViewFromTransactionsSearch,
} from "./features/viewSync.js";
import {
  changeUiLocale,
  ensureNamespacesLoaded,
  getFormattingLocale,
} from "./i18n.js";
import {
  detectBrowserLocale,
  formatShortcut,
} from "./lib/detectBrowserLocale.js";
import {
  buildMobileDockSlots,
  buildNavigationModel,
} from "./lib/navConfig.js";
import {
  fetchUserPreferences,
  PreferencesApiError,
  type PutUserUiPreferencesInput,
  saveUserPreferences,
  saveWorkspacePreferences,
  type UserUiPreferencesDto,
  type WorkspacePreferencesDto,
} from "./preferencesClient.js";
import {
  clearFinancialQueryCache,
  queryClient,
} from "./queryClient.js";
import {
  type AppRouteId,
  getRoutePath,
  prefetchRoute,
  ROUTE_REGISTRY,
  resolveRouteIdFromPath,
} from "./routes.js";
import {
  broadcastSessionCleared,
  broadcastSessionUserChanged,
  clearSession,
  clearSessionInternal,
  registerServiceWorker,
  type SessionClearReason,
  subscribeSessionClear,
  subscribeSessionUserChange,
} from "./session.js";
import type { TresoOpenIntent } from "./treso/context/TresoContext.js";
import { isMobileDrawerViewport } from "./treso/context/focusRegistry.js";
import { TresoContextProvider } from "./treso/context/TresoContextProvider.js";
import {
  PrivacyModeProvider,
  usePrivacyMode,
} from "./treso/PrivacyModeContext.js";
import type { AiProposalViewDto } from "./treso/tresoChatStore.js";
import {
  type LoadPreferencesOutcome,
  runGuardedWorkspaceSwitchNavigation,
} from "./workspaceSwitch.js";
import "./index.css";

export { clearSession };

const Accounts = lazy(() =>
  Promise.all([
    import("./features/Accounts.js"),
    ensureNamespacesLoaded(ROUTE_REGISTRY.accounts.namespaces),
  ]).then(([mod]) => ({ default: mod.Accounts })),
);

const WealthHub = lazy(() =>
  Promise.all([
    import("./features/WealthHub.js"),
    ensureNamespacesLoaded(ROUTE_REGISTRY.wealth.namespaces),
  ]).then(([mod]) => ({ default: mod.WealthHub })),
);

const Valuations = lazy(() =>
  Promise.all([
    import("./features/Valuations.js"),
    ensureNamespacesLoaded(ROUTE_REGISTRY.valuations.namespaces),
  ]).then(([mod]) => ({ default: mod.Valuations })),
);

const CommandPalette = lazy(() =>
  import("./components/CommandPalette.js").then((mod) => ({
    default: mod.CommandPalette,
  })),
);

const TresoDrawer = lazy(() =>
  Promise.all([
    import("./treso/TresoDrawer.js"),
    ensureNamespacesLoaded(["ai", "wealth"]),
  ]).then(([mod]) => ({
    default: mod.TresoDrawer,
  })),
);

const QuickEntry = lazy(() =>
  Promise.all([
    import("./features/QuickEntry.js"),
    ensureNamespacesLoaded(ROUTE_REGISTRY.transactions.namespaces),
  ]).then(([mod]) => ({ default: mod.QuickEntry })),
);

const Onboarding = lazy(() =>
  Promise.all([
    import("./features/Onboarding.js"),
    ensureNamespacesLoaded(ROUTE_REGISTRY.onboarding.namespaces),
  ]).then(([mod]) => ({ default: mod.Onboarding })),
);

const SecurityAdmin = lazy(() =>
  Promise.all([
    import("./features/Security.js"),
    ensureNamespacesLoaded(ROUTE_REGISTRY.security.namespaces),
  ]).then(([mod]) => ({ default: mod.Security })),
);

const Dashboard = lazy(() =>
  Promise.all([
    import("./features/Dashboard.js"),
    ensureNamespacesLoaded(["dashboard"]),
  ]).then(([mod]) => ({ default: mod.Dashboard })),
);

const Cashflow = lazy(() =>
  Promise.all([
    import("./features/Cashflow.js"),
    ensureNamespacesLoaded(["dashboard"]),
  ]).then(([mod]) => ({ default: mod.Cashflow })),
);

const Budgets = lazy(() =>
  Promise.all([
    import("./features/Budgets.js"),
    ensureNamespacesLoaded(["planning"]),
  ]).then(([mod]) => ({ default: mod.Budgets })),
);

const Goals = lazy(() =>
  Promise.all([
    import("./features/Goals.js"),
    ensureNamespacesLoaded(["planning"]),
  ]).then(([mod]) => ({ default: mod.Goals })),
);

const Portfolio = lazy(() =>
  Promise.all([
    import("./features/Portfolio.js"),
    ensureNamespacesLoaded(["portfolio"]),
  ]).then(([mod]) => ({ default: mod.Portfolio })),
);
const Crypto = lazy(() =>
  Promise.all([
    import("./features/Crypto.js"),
    ensureNamespacesLoaded(["wealth"]),
  ]).then(([mod]) => ({ default: mod.Crypto })),
);
const Metals = lazy(() =>
  Promise.all([
    import("./features/Metals.js"),
    ensureNamespacesLoaded(["wealth"]),
  ]).then(([mod]) => ({ default: mod.Metals })),
);
const NetWorth = lazy(() =>
  Promise.all([
    import("./features/NetWorth.js"),
    ensureNamespacesLoaded(["wealth"]),
  ]).then(([mod]) => ({ default: mod.NetWorth })),
);
const Property = lazy(() =>
  Promise.all([
    import("./features/Property.js"),
    ensureNamespacesLoaded(["wealth"]),
  ]).then(([mod]) => ({ default: mod.Property })),
);
const Retirement = lazy(() =>
  Promise.all([
    import("./features/Retirement.js"),
    ensureNamespacesLoaded(["pl"]),
  ]).then(([mod]) => ({ default: mod.Retirement })),
);
const Bonds = lazy(() =>
  Promise.all([
    import("./features/Bonds.js"),
    ensureNamespacesLoaded(["pl"]),
  ]).then(([mod]) => ({ default: mod.Bonds })),
);
const TaxReport = lazy(() =>
  Promise.all([
    import("./features/TaxReport.js"),
    ensureNamespacesLoaded(["pl"]),
  ]).then(([mod]) => ({ default: mod.TaxReport })),
);

const Rules = lazy(() =>
  Promise.all([
    import("./features/Rules.js"),
    ensureNamespacesLoaded(["import"]),
  ]).then(([mod]) => ({ default: mod.Rules })),
);

const Import = lazy(() =>
  Promise.all([
    import("./features/Import.js"),
    ensureNamespacesLoaded(["import", "dataHealth"]),
  ]).then(([mod]) => ({ default: mod.Import })),
);

const DataHealth = lazy(() =>
  Promise.all([
    import("./features/DataHealth.js"),
    ensureNamespacesLoaded(["dataHealth"]),
  ]).then(([mod]) => ({ default: mod.DataHealth })),
);

const Export = lazy(() =>
  Promise.all([
    import("./features/Export.js"),
    ensureNamespacesLoaded(["import"]),
  ]).then(([mod]) => ({ default: mod.Export })),
);

const Household = lazy(() =>
  Promise.all([
    import("./features/Household.js"),
    ensureNamespacesLoaded(["household"]),
  ]).then(([mod]) => ({ default: mod.Household })),
);

const Settlement = lazy(() =>
  Promise.all([
    import("./features/Settlement.js"),
    ensureNamespacesLoaded(["household"]),
  ]).then(([mod]) => ({
    default: mod.Settlement,
  })),
);

const Banks = lazy(() =>
  Promise.all([
    import("./features/Banks.js"),
    ensureNamespacesLoaded(["import"]),
  ]).then(([mod]) => ({
    default: mod.Banks,
  })),
);

const Connections = lazy(() =>
  Promise.all([
    import("./features/Connections.js"),
    ensureNamespacesLoaded(ROUTE_REGISTRY.connections.namespaces),
  ]).then(([mod]) => ({
    default: mod.Connections,
  })),
);

const Methods = lazy(() =>
  Promise.all([
    import("./features/Methods.js"),
    ensureNamespacesLoaded(["planning"]),
  ]).then(([mod]) => ({
    default: mod.Methods,
  })),
);

const Subscriptions = lazy(() =>
  Promise.all([
    import("./features/Subscriptions.js"),
    ensureNamespacesLoaded(["planning"]),
  ]).then(([mod]) => ({
    default: mod.Subscriptions,
  })),
);

const Forecast = lazy(() =>
  Promise.all([
    import("./features/Forecast.js"),
    ensureNamespacesLoaded(["planning"]),
  ]).then(([mod]) => ({
    default: mod.Forecast,
  })),
);

const Capture = lazy(() =>
  Promise.all([
    import("./features/Capture.js"),
    ensureNamespacesLoaded(["receipts"]),
  ]).then(([mod]) => ({
    default: mod.Capture,
  })),
);

const Archive = lazy(() =>
  Promise.all([
    import("./features/Archive.js"),
    ensureNamespacesLoaded(["receipts"]),
  ]).then(([mod]) => ({
    default: mod.Archive,
  })),
);

const ReceiptDetail = lazy(() =>
  Promise.all([
    import("./features/Receipt.js"),
    ensureNamespacesLoaded(["receipts"]),
  ]).then(([mod]) => ({
    default: mod.Receipt,
  })),
);

const AiSettings = lazy(() =>
  Promise.all([
    import("./features/AiSettings.js"),
    ensureNamespacesLoaded(["ai"]),
  ]).then(([mod]) => ({
    default: mod.AiSettings,
  })),
);

const Suggestions = lazy(() =>
  Promise.all([
    import("./features/Suggestions.js"),
    ensureNamespacesLoaded(["ai"]),
  ]).then(([mod]) => ({
    default: mod.Suggestions,
  })),
);

const Assistant = lazy(() =>
  Promise.all([
    import("./features/Assistant.js"),
    ensureNamespacesLoaded(["ai"]),
  ]).then(([mod]) => ({
    default: mod.Assistant,
  })),
);

const Inbox = lazy(() =>
  Promise.all([
    import("./features/Inbox.js"),
    ensureNamespacesLoaded(["inbox"]),
  ]).then(([mod]) => ({
    default: mod.Inbox,
  })),
);

const Projects = lazy(() =>
  Promise.all([
    import("./features/Projects.js"),
    ensureNamespacesLoaded(["projects"]),
  ]).then(([mod]) => ({
    default: mod.Projects,
  })),
);

const PersonalLoans = lazy(() =>
  Promise.all([
    import("./features/PersonalLoans.js"),
    ensureNamespacesLoaded(["personalLoans"]),
  ]).then(([mod]) => ({
    default: mod.PersonalLoans,
  })),
);

const Contracts = lazy(() =>
  Promise.all([
    import("./features/Contracts.js"),
    ensureNamespacesLoaded(["contracts"]),
  ]).then(([mod]) => ({
    default: mod.Contracts,
  })),
);

const EmergencyVault = lazy(() =>
  Promise.all([
    import("./features/EmergencyVault.js"),
    ensureNamespacesLoaded(["emergencyVault"]),
  ]).then(([mod]) => ({
    default: mod.EmergencyVault,
  })),
);

const Allowances = lazy(() =>
  Promise.all([
    import("./features/Allowances.js"),
    ensureNamespacesLoaded(["familyAllowances"]),
  ]).then(([mod]) => ({
    default: mod.Allowances,
  })),
);

const Business = lazy(() =>
  Promise.all([
    import("./features/Business.js"),
    ensureNamespacesLoaded(["business"]),
  ]).then(([mod]) => ({
    default: mod.Business,
  })),
);

const AccountantPackPage = lazy(() =>
  Promise.all([
    import("./features/AccountantPack.js"),
    ensureNamespacesLoaded(["business"]),
  ]).then(([mod]) => ({
    default: mod.AccountantPackPage,
  })),
);

const PersonalInflation = lazy(() =>
  Promise.all([
    import("./features/PersonalInflation.js"),
    ensureNamespacesLoaded(["personalInflation"]),
  ]).then(([mod]) => ({
    default: mod.PersonalInflation,
  })),
);

// Propagate the server-issued per-request CSP style nonce to Radix / react-style-singleton
if (typeof document !== "undefined") {
  const cspNonce = document
    .querySelector('meta[name="csp-nonce"]')
    ?.getAttribute("content");
  if (cspNonce) {
    (globalThis as Record<string, unknown>).__webpack_nonce__ = cspNonce;
  }
}

const shellAuthClient = createAuthClient({
  baseURL:
    typeof window !== "undefined"
      ? window.location.origin
      : "http://localhost:3000",
});

function readLocation(): { readonly pathname: string; readonly search: string } {
  if (typeof window === "undefined") return { pathname: "/", search: "" };
  return {
    pathname: window.location.pathname || "/",
    search: window.location.search || "",
  };
}

function safeDecodePathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function extractViewFromLocation(
  pathname?: string,
  search?: string,
): View | null {
  if (typeof window === "undefined" && pathname === undefined) return null;
  const resolvedPath = pathname ?? window.location.pathname;
  const resolvedSearch = search ?? window.location.search;
  return extractTransactionsView(resolvedPath, resolvedSearch);
}

function extractInviteTokenFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  const rawHash = window.location.hash.replace(/^#/, "");
  if (rawHash) {
    const hashParams = new URLSearchParams(rawHash);
    const fromHash = hashParams.get("invite")?.trim();
    if (fromHash) return fromHash;
  }
  const searchParams = new URLSearchParams(window.location.search);
  const fromSearch = searchParams.get("invite")?.trim();
  return fromSearch || null;
}

function stripInviteTokenFromLocation(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  let changed = false;

  const rawHash = url.hash.replace(/^#/, "");
  if (rawHash) {
    const hashParams = new URLSearchParams(rawHash);
    if (hashParams.has("invite")) {
      hashParams.delete("invite");
      const nextHash = hashParams.toString();
      url.hash = nextHash ? `#${nextHash}` : "";
      changed = true;
    }
  }
  if (url.searchParams.has("invite")) {
    url.searchParams.delete("invite");
    changed = true;
  }
  if (changed) {
    window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
  }
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function OfflineShell({
  retrying,
  onRetry,
}: {
  readonly retrying: boolean;
  readonly onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <main
      data-testid="offline-shell"
      role="status"
      aria-live="polite"
      className="mx-auto flex min-h-screen w-full max-w-md items-center justify-center px-4 py-10"
    >
      <Card className="w-full">
        <CardHeader className="items-center text-center">
          <div className="mb-3 flex items-center justify-center gap-3">
            <BrandMark size={40} />
          </div>
          <Badge variant="warn" className="mb-2 inline-flex items-center gap-1.5">
            <WifiOff className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("offline.badge")}</span>
          </Badge>
          <h1 className="text-xl font-semibold tracking-tight">
            {t("offline.title")}
          </h1>
          <CardDescription className="mt-1">
            {t("offline.description")}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-center">
          <p className="tr-muted text-xs">{t("offline.privacyNote")}</p>
          <Button
            type="button"
            variant="primary"
            size="md"
            className="w-full"
            data-testid="offline-retry-btn"
            disabled={retrying}
            onClick={onRetry}
          >
            <RefreshCw
              className={retrying ? "h-4 w-4 animate-spin" : "h-4 w-4"}
              aria-hidden="true"
            />
            <span>{retrying ? t("offline.retrying") : t("offline.retry")}</span>
          </Button>
        </CardContent>
      </Card>
    </main>
  );
}

function App() {
  const { t } = useTranslation();
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [authProbed, setAuthProbed] = useState(() => isBrowserOffline());
  const [isOffline, setIsOffline] = useState(() => isBrowserOffline());
  const [retryingConnection, setRetryingConnection] = useState(false);
  const [user, setUser] = useState<SecurityUser | null>(null);
  const [prefsStatus, setPrefsStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [prefs, setPrefs] = useState<WorkspacePreferencesDto | null>(null);
  const [accountEntitlement, setAccountEntitlement] = useState<{
    readonly status?: "active" | "expired" | "suspended";
    readonly expiresAt: string | null;
    readonly graceUntil?: string | null;
  } | null>(null);
  // Active scope view (mine / ours / all) stays strictly in memory; default "all"
  // (synchronized with /transactions?view= on direct load and popstate)
  const [scopeView, setScopeView] = useState<View>(
    () => extractViewFromLocation() ?? "all",
  );
  const [routeLocation, setRouteLocation] = useState(readLocation);
  const [navTriggerSeq, setNavTriggerSeq] = useState(0);
  const leaveGuardRef = useRef<((proceed: () => void) => boolean) | null>(null);
  const registerLeaveGuard = useCallback(
    (guard: ((proceed: () => void) => boolean) | null) => {
      leaveGuardRef.current = guard;
    },
    [],
  );
  const [pendingInviteToken, setPendingInviteToken] = useState<string | null>(
    () => extractInviteTokenFromLocation(),
  );
  const routePath = routeLocation.pathname;
  const routeSearch = routeLocation.search;

  const userRef = useRef<SecurityUser | null>(null);
  const prefsWorkspaceIdRef = useRef<string | null>(null);
  const verifyGenerationRef = useRef(0);
  const prefsGenerationRef = useRef(0);
  const userPrefsMutationSeqRef = useRef(0);
  const localeChangeSeqRef = useRef(0);

  const initialDetectedLocale = useMemo(() => detectBrowserLocale(), []);
  const preAuthLocaleRef = useRef<UiLocaleId>(initialDetectedLocale);

  const [appearance, setAppearance] = useState<{
    theme: UiThemeId;
    colorMode: UiColorMode;
    layout: UiLayoutVariant;
    locale: UiLocaleId;
    motionMode: UiMotionMode;
  }>({
    theme: "emerald",
    colorMode: "system",
    layout: "sidebar",
    locale: initialDetectedLocale,
    motionMode: "full",
  });
  const [previewAppearance, setPreviewAppearance] = useState<{
    theme: UiThemeId;
    colorMode: UiColorMode;
    layout: UiLayoutVariant;
    locale: UiLocaleId;
    motionMode: UiMotionMode;
  } | null>(null);

  // Sync i18n with browser-detected locale immediately on boot (zero browser storage)
  useEffect(() => {
    if (initialDetectedLocale === "en") return;
    const bootSeq = ++localeChangeSeqRef.current;
    void changeUiLocale(
      initialDetectedLocale,
      () => bootSeq === localeChangeSeqRef.current,
    ).catch(() => {
      // Keep fallback English if lazy locale chunk fails to load on boot
    });
  }, [initialDetectedLocale]);
  const [userPrefs, setUserPrefs] = useState<UserUiPreferencesDto | null>(null);
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [tresoOpen, setTresoOpen] = useState(false);
  const [tresoQuery, setTresoQuery] = useState("");
  const [pendingAssistantPrompt, setPendingAssistantPrompt] = useState("");
  const [tresoOpenIntent, setTresoOpenIntent] =
    useState<TresoOpenIntent | null>(null);
  const [tresoGuideProvider, setTresoGuideProvider] =
    useState<ConnectionGuideProviderId | null>(null);
  const tresoGuideProviderRef = useRef<ConnectionGuideProviderId | null>(null);
  tresoGuideProviderRef.current = tresoGuideProvider;
  const [tresoGuideCallbackUrl, setTresoGuideCallbackUrl] = useState<
    string | null
  >(null);
  const [tresoGuideTestState, setTresoGuideTestState] =
    useState<GuideTestState>("idle");
  const [focusedConnectionProvider, setFocusedConnectionProvider] =
    useState<ConnectionGuideProviderId | null>(null);
  const [pendingEditProposal, setPendingEditProposal] =
    useState<AiProposalViewDto | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [mobileOpenedViaMore, setMobileOpenedViaMore] = useState(false);
  const [mobileQuickSheetOpen, setMobileQuickSheetOpen] = useState(false);
  const { masked: privacyMasked, toggleMasked: togglePrivacyMode } =
    usePrivacyMode();

  const resetTresoGuide = useCallback(() => {
    tresoGuideProviderRef.current = null;
    setTresoGuideProvider(null);
    setTresoGuideCallbackUrl(null);
    setTresoGuideTestState("idle");
  }, []);

  const openTreso = useCallback(
    (initialSearch = "") => {
      resetTresoGuide();
      setTresoOpenIntent(null);
      setTresoQuery(initialSearch);
      setTresoOpen(true);
    },
    [resetTresoGuide],
  );

  const handleTresoContextIntent = useCallback(
    (intent: TresoOpenIntent) => {
      if (intent.kind === "connection") {
        tresoGuideProviderRef.current = intent.provider;
        setTresoGuideProvider(intent.provider);
        setTresoGuideCallbackUrl(intent.callbackUrl ?? null);
        setTresoGuideTestState(intent.testState ?? "idle");
        setTresoOpenIntent(null);
        setTresoOpen(true);
        void ensureNamespacesLoaded(["wealth", "import", "ai"]);
        return;
      }
      resetTresoGuide();
      if (intent.kind === "guide") {
        setTresoQuery("");
      } else if (intent.kind === "command") {
        setTresoQuery(intent.initialCommand ?? "");
      } else if (intent.kind === "chat") {
        setTresoQuery(intent.initialPrompt ?? "");
      }
      setTresoOpenIntent(intent);
      setTresoOpen(true);
    },
    [resetTresoGuide],
  );

  const openConnectionGuide = useCallback(
    (provider: ConnectionGuideProviderId, callbackUrl?: string | null) => {
      tresoGuideProviderRef.current = provider;
      setTresoGuideProvider(provider);
      setTresoGuideCallbackUrl(callbackUrl ?? null);
      setTresoGuideTestState("idle");
      setTresoOpen(true);
      void ensureNamespacesLoaded(["wealth", "import", "ai"]);
    },
    [],
  );

  const handleGuideTestStateChange = useCallback(
    (provider: ConnectionGuideProviderId, nextState: GuideTestState) => {
      setTresoGuideTestState((prev) =>
        tresoGuideProviderRef.current === provider ? nextState : prev,
      );
    },
    [],
  );

  useEffect(() => {
    setPendingEditProposal(null);
    setPendingAssistantPrompt("");
  }, [sessionEpoch, scopeView]);

  useEffect(() => {
    resetTresoGuide();
    setFocusedConnectionProvider(null);
    setPendingAssistantPrompt("");
    setTresoQuery("");
    setTresoOpenIntent(null);
  }, [sessionEpoch, user?.id, prefs?.workspaceId, resetTresoGuide]);

  const effectiveAppearance = previewAppearance ?? appearance;
  const motionModeRef = useRef<UiMotionMode>(effectiveAppearance.motionMode);
  motionModeRef.current = effectiveAppearance.motionMode;

  useEffect(() => {
    applyDocumentAppearance(effectiveAppearance);
  }, [effectiveAppearance]);

  // Global Cmd/Ctrl+K and '/' Command Palette shortcut
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!userRef.current) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCmdkOpen((prev) => !prev);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "j") {
        event.preventDefault();
        resetTresoGuide();
        setTresoOpen((prev) => !prev);
        return;
      }
      if (
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        const target = event.target as HTMLElement | null;
        const tag = target?.tagName?.toLowerCase();
        if (
          tag === "input" ||
          tag === "textarea" ||
          tag === "select" ||
          target?.isContentEditable
        ) {
          return;
        }
        event.preventDefault();
        setCmdkOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [resetTresoGuide]);

  const resetScopeViewToAll = useCallback(() => {
    setScopeView("all");
    if (typeof window === "undefined") return;
    const pathname = window.location.pathname || "/";
    const search = window.location.search || "";
    const stripped = stripViewFromTransactionsSearch(pathname, search);
    if (stripped.changed) {
      window.history.replaceState(
        {},
        "",
        `${pathname}${stripped.search}${window.location.hash}`,
      );
      setRouteLocation({ pathname, search: stripped.search });
    }
  }, []);

  const syncScopeViewFromCurrentLocation = useCallback(() => {
    if (typeof window === "undefined") return;
    const urlView = extractViewFromLocation(
      window.location.pathname || "/",
      window.location.search || "",
    );
    setScopeView(urlView ?? "all");
  }, []);

  const verifySession = useCallback(async () => {
    const gen = ++verifyGenerationRef.current;

    if (isBrowserOffline()) {
      if (userRef.current !== null) {
        clearFinancialQueryCache();
        setSessionEpoch((n) => n + 1);
      }
      userRef.current = null;
      prefsWorkspaceIdRef.current = null;
      setUser(null);
      setPrefs(null);
      setAccountEntitlement(null);
      setPrefsStatus("idle");
      resetScopeViewToAll();
      setIsOffline(true);
      setAuthProbed(true);
      return;
    }

    try {
      const [sessionRes, meRes] = await Promise.all([
        shellAuthClient.getSession({
          query: { disableCookieCache: true },
        }),
        fetch("/api/me", { credentials: "include", cache: "no-store" }),
      ]);
      if (gen !== verifyGenerationRef.current) return;

      setIsOffline(false);
      if (!sessionRes.error && sessionRes.data?.user && meRes.ok) {
        const meJson = (await meRes.json()) as { userId?: string };
        if (gen !== verifyGenerationRef.current) return;
        const sessionUser = sessionRes.data.user as SecurityUser;
        const resolvedUser: SecurityUser = {
          id: meJson.userId ?? sessionUser.id,
          name: sessionUser.name,
          email: sessionUser.email,
          twoFactorEnabled: sessionUser.twoFactorEnabled ?? false,
        };
        const prevUser = userRef.current;
        if (prevUser && prevUser.id !== resolvedUser.id) {
          setSessionEpoch((n) => n + 1);
          setPrefs(null);
          setPrefsStatus("idle");
          resetScopeViewToAll();
          prefsWorkspaceIdRef.current = null;
          broadcastSessionCleared("account-switch");
        } else if (prevUser === null) {
          syncScopeViewFromCurrentLocation();
        }
        userRef.current = resolvedUser;
        setUser(resolvedUser);
        if (prevUser?.id !== resolvedUser.id) {
          broadcastSessionUserChanged(resolvedUser.id);
        }
      } else {
        const hadUser = userRef.current !== null;
        if (hadUser) {
          clearFinancialQueryCache();
          setSessionEpoch((n) => n + 1);
        }
        userRef.current = null;
        prefsWorkspaceIdRef.current = null;
        setUser(null);
        setPrefs(null);
        setAccountEntitlement(null);
        setPrefsStatus("idle");
        if (hadUser) {
          resetScopeViewToAll();
        } else {
          setScopeView("all");
        }
      }
    } catch {
      if (gen !== verifyGenerationRef.current) return;
      if (userRef.current !== null) {
        clearFinancialQueryCache();
        setSessionEpoch((n) => n + 1);
      }
      userRef.current = null;
      prefsWorkspaceIdRef.current = null;
      setUser(null);
      setPrefs(null);
      setAccountEntitlement(null);
      setPrefsStatus("idle");
      resetScopeViewToAll();
      setIsOffline(true);
    } finally {
      if (gen === verifyGenerationRef.current) {
        setAuthProbed(true);
      }
    }
  }, [resetScopeViewToAll, syncScopeViewFromCurrentLocation]);

  useEffect(() => {
    const handleClear = (reason: SessionClearReason) => {
      verifyGenerationRef.current += 1;
      prefsGenerationRef.current += 1;
      userRef.current = null;
      prefsWorkspaceIdRef.current = null;

      const apply = () => {
        setUser(null);
        setPrefs(null);
        setAccountEntitlement(null);
        setPrefsStatus("idle");
        resetScopeViewToAll();
        setPreviewAppearance(null);
        if (reason !== "offline") {
          setPendingInviteToken(null);
        }
        setSessionEpoch((n) => n + 1);
        if (reason === "offline") {
          setIsOffline(true);
          setAuthProbed(true);
        } else if (reason === "pagehide" || reason === "bfcache") {
          setAuthProbed(false);
        } else {
          setAuthProbed(true);
          if (isBrowserOffline()) {
            setIsOffline(true);
          }
        }
      };

      if (
        reason === "pagehide" ||
        reason === "bfcache" ||
        reason === "offline" ||
        reason === "remote-tab"
      ) {
        try {
          flushSync(apply);
        } catch {
          apply();
        }
      } else {
        apply();
      }
    };

    return subscribeSessionClear(handleClear);
  }, [resetScopeViewToAll]);

  useEffect(() => {
    return subscribeSessionUserChange((incomingUserId) => {
      const currentUser = userRef.current;
      if (currentUser !== null && currentUser.id !== incomingUserId) {
        clearSessionInternal({ broadcast: false, reason: "remote-tab" });
        setAuthProbed(false);
        void verifySession();
      }
    });
  }, [verifySession]);

  useEffect(() => {
    const captureAndScrubInvite = () => {
      const extracted = extractInviteTokenFromLocation();
      if (extracted) {
        setPendingInviteToken(extracted);
        stripInviteTokenFromLocation();
      }
      const nextLoc = readLocation();
      const urlView = extractViewFromLocation(nextLoc.pathname, nextLoc.search);
      if (urlView !== null) {
        setScopeView(urlView);
      }
      setRouteLocation(nextLoc);
    };

    captureAndScrubInvite();

    const handlePageHide = () => {
      clearSessionInternal({ broadcast: false, reason: "pagehide" });
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        clearSessionInternal({ broadcast: false, reason: "bfcache" });
        void verifySession();
      }
    };
    const handlePop = () => {
      setPreviewAppearance(null);
      captureAndScrubInvite();
      if (isBrowserOffline()) {
        clearSessionInternal({ broadcast: false, reason: "offline" });
        return;
      }
      if (userRef.current === null) {
        void verifySession();
      }
    };
    const handleHashChange = () => {
      captureAndScrubInvite();
    };
    const handleOffline = () => {
      clearSessionInternal({ broadcast: false, reason: "offline" });
    };
    const handleOnline = () => {
      setAuthProbed(false);
      setIsOffline(false);
      void verifySession();
    };

    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("popstate", handlePop);
    window.addEventListener("hashchange", handleHashChange);
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("popstate", handlePop);
      window.removeEventListener("hashchange", handleHashChange);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, [verifySession]);

  const [, startNavTransition] = useTransition();

  const performNavigate = useCallback((nextUrl: string) => {
    setPreviewAppearance(null);
    const qIdx = nextUrl.indexOf("?");
    const pathname = qIdx >= 0 ? nextUrl.slice(0, qIdx) || "/" : nextUrl || "/";
    const search = qIdx >= 0 ? nextUrl.slice(qIdx) : "";
    const urlView = extractViewFromLocation(pathname, search);
    const currentFull = `${window.location.pathname}${window.location.search}`;
    if (currentFull !== `${pathname}${search}`) {
      window.history.pushState({}, "", `${pathname}${search}`);
    }
    setNavTriggerSeq((n) => n + 1);
    if (urlView !== null) {
      // Scope view change must remain synchronous so private/shared views never linger
      clearFinancialQueryCache();
      setScopeView(urlView);
      setRouteLocation({ pathname, search });
      return;
    }
    startRouteViewTransition(() => {
      startNavTransition(() => {
        setRouteLocation({ pathname, search });
      });
    }, motionModeRef.current);
  }, []);

  const navigate = useCallback(
    (nextUrl: string) => {
      const guard = leaveGuardRef.current;
      if (guard && guard(() => performNavigate(nextUrl))) {
        return;
      }
      performNavigate(nextUrl);
    },
    [performNavigate],
  );

  const handleFocusProviderForm = useCallback(
    (provider: ConnectionGuideProviderId) => {
      const closeOnMobile = isMobileDrawerViewport();
      if (provider === "ai_byok") {
        setTresoOpen(false);
        resetTresoGuide();
        navigate("/settings/ai");
        return;
      }
      // P1-11: On mobile (<768px), automatically close the Treso drawer before focusing the
      // background form so the active input is never obscured under the 720px sheet.
      if (closeOnMobile) {
        setTresoOpen(false);
        resetTresoGuide();
      }
      if (provider === "enable_banking" && routePath === "/banks") {
        window.setTimeout(() => {
          const bankAppInput = document.getElementById("bank-cfg-app-id");
          if (bankAppInput) {
            bankAppInput.scrollIntoView({ behavior: "smooth", block: "center" });
            bankAppInput.focus();
          }
        }, closeOnMobile ? 80 : 0);
        return;
      }
      setFocusedConnectionProvider(provider);
      if (
        routePath !== "/connections" &&
        routePath !== "/settings/connections" &&
        routePath !== "/data-sources"
      ) {
        navigate("/connections");
      }
    },
    [navigate, resetTresoGuide, routePath],
  );

  const handleCloseDrawerForMobileFocus = useCallback(() => {
    setTresoOpen(false);
    resetTresoGuide();
  }, [resetTresoGuide]);

  const performScopeViewChange = useCallback((nextView: View) => {
    clearFinancialQueryCache();
    setScopeView(nextView);
    if (typeof window === "undefined") return;
    const pathname = window.location.pathname || "/";
    const search = window.location.search || "";
    const updated = replaceViewInTransactionsSearch(pathname, search, nextView);
    if (updated.changed) {
      window.history.replaceState(
        {},
        "",
        `${pathname}${updated.search}${window.location.hash}`,
      );
      setRouteLocation({ pathname, search: updated.search });
    }
  }, []);

  const handleScopeViewChange = useCallback(
    (nextView: View) => {
      if (nextView === scopeView) return;
      const guard = leaveGuardRef.current;
      if (guard && guard(() => performScopeViewChange(nextView))) {
        return;
      }
      performScopeViewChange(nextView);
    },
    [scopeView, performScopeViewChange],
  );

  const handleDrillDown = useCallback(
    (filter: DrillDownFilterDto) => {
      if (isView(filter.view)) {
        setScopeView(filter.view);
      }
      navigate(buildTransactionsDrillDownUrl(filter));
    },
    [navigate],
  );

  const loadPreferences = useCallback(
    async (preserveLocale?: UiLocaleId): Promise<LoadPreferencesOutcome> => {
    const gen = ++prefsGenerationRef.current;
    if (!userRef.current) {
      setPrefsStatus("idle");
      return { ok: false, reason: "logged_out", generation: gen };
    }
    setPrefsStatus("loading");
    try {
      let res = await fetch("/api/v1/preferences", {
        credentials: "include",
        cache: "no-store",
      });
      if (gen !== prefsGenerationRef.current) {
        return { ok: false, reason: "stale", generation: gen };
      }
      if (!userRef.current) {
        return { ok: false, reason: "logged_out", generation: gen };
      }

      // If active workspace membership was revoked, fall back cleanly to another active workspace
      let fellBackToDifferentWorkspace = false;
      if (res.status === 403) {
        const wsRes = await fetch("/api/v1/workspaces", {
          credentials: "include",
          cache: "no-store",
        });
        if (gen !== prefsGenerationRef.current) {
          return { ok: false, reason: "stale", generation: gen };
        }
        if (!userRef.current) {
          return { ok: false, reason: "logged_out", generation: gen };
        }
        if (wsRes.ok) {
          const wsData = (await wsRes.json()) as {
            workspaces?: Array<{ id: string }>;
          };
          const fallbackWsId = wsData.workspaces?.[0]?.id;
          if (fallbackWsId) {
            const csrfRes = await fetch("/api/security/csrf", {
              credentials: "include",
              cache: "no-store",
            });
            if (gen !== prefsGenerationRef.current) {
              return { ok: false, reason: "stale", generation: gen };
            }
            if (!userRef.current) {
              return { ok: false, reason: "logged_out", generation: gen };
            }
            if (csrfRes.ok) {
              const { csrfToken } = (await csrfRes.json()) as {
                csrfToken?: string;
              };
              if (csrfToken) {
                const switchRes = await fetch("/api/v1/workspaces/switch", {
                  method: "POST",
                  credentials: "include",
                  headers: {
                    "content-type": "application/json",
                    "x-csrf-token": csrfToken,
                  },
                  body: JSON.stringify({ workspaceId: fallbackWsId }),
                });
                if (gen !== prefsGenerationRef.current) {
                  return { ok: false, reason: "stale", generation: gen };
                }
                if (!userRef.current) {
                  return { ok: false, reason: "logged_out", generation: gen };
                }
                if (switchRes.ok) {
                  fellBackToDifferentWorkspace = true;
                }
                res = await fetch("/api/v1/preferences", {
                  credentials: "include",
                  cache: "no-store",
                });
                if (gen !== prefsGenerationRef.current) {
                  return { ok: false, reason: "stale", generation: gen };
                }
                if (!userRef.current) {
                  return { ok: false, reason: "logged_out", generation: gen };
                }
              }
            }
          }
        }
      }

      if (!res.ok) {
        setPrefsStatus("error");
        return { ok: false, reason: "error", generation: gen };
      }
      const data = (await res.json()) as WorkspacePreferencesDto;
      if (gen !== prefsGenerationRef.current) {
        return { ok: false, reason: "stale", generation: gen };
      }
      if (!userRef.current) {
        return { ok: false, reason: "logged_out", generation: gen };
      }
      if (
        fellBackToDifferentWorkspace ||
        (prefsWorkspaceIdRef.current !== null &&
          prefsWorkspaceIdRef.current !== data.workspaceId)
      ) {
        clearFinancialQueryCache();
        resetScopeViewToAll();
        setSessionEpoch((n) => n + 1);
        broadcastSessionCleared("workspace-switch");
      }
      prefsWorkspaceIdRef.current = data.workspaceId;
      setPrefs(data);
      const userPrefsSeqAtLoadStart = userPrefsMutationSeqRef.current;
      let loadedUserPrefs: UserUiPreferencesDto | null = null;
      try {
        loadedUserPrefs = await fetchUserPreferences();
      } catch {
        loadedUserPrefs = null;
      }
      if (gen !== prefsGenerationRef.current) {
        return { ok: false, reason: "stale", generation: gen };
      }
      if (!userRef.current) {
        return { ok: false, reason: "logged_out", generation: gen };
      }
      if (userPrefsSeqAtLoadStart === userPrefsMutationSeqRef.current) {
        setUserPrefs(loadedUserPrefs);
      }
      const shouldPreserveLocale = Boolean(
        preserveLocale &&
          preserveLocale !== "en" &&
          data.locale === "en" &&
          !data.onboardingCompleted &&
          !loadedUserPrefs?.localeOverride,
      );
      const usePreAuthLocale =
        !data.onboardingCompleted &&
        data.preset === null &&
        data.locale === "en" &&
        !loadedUserPrefs?.localeOverride;
      const resolvedLocale: UiLocaleId = shouldPreserveLocale
        ? preserveLocale!
        : usePreAuthLocale
          ? preAuthLocaleRef.current
          : (loadedUserPrefs?.locale ?? data.locale);
      if (shouldPreserveLocale && preserveLocale) {
        void saveWorkspacePreferences({ locale: preserveLocale })
          .then((saved) => {
            if (gen === prefsGenerationRef.current && userRef.current) {
              setPrefs(saved);
            }
          })
          .catch(() => {
            // Non-fatal: keep preserved UI locale in memory even if member lacks write permission
          });
      }
      const nextAppearance = {
        theme: loadedUserPrefs?.theme ?? data.theme,
        colorMode: loadedUserPrefs?.colorMode ?? data.colorMode,
        layout: loadedUserPrefs?.layout ?? data.layout,
        locale: resolvedLocale,
        motionMode: loadedUserPrefs?.motionMode ?? ("full" as UiMotionMode),
      };
      setPreviewAppearance(null);
      setAppearance(nextAppearance);
      applyDocumentAppearance(nextAppearance);
      if (gen !== prefsGenerationRef.current) {
        return { ok: false, reason: "stale", generation: gen };
      }
      if (!userRef.current) {
        return { ok: false, reason: "logged_out", generation: gen };
      }
      try {
        await changeUiLocale(
          nextAppearance.locale,
          () => gen === prefsGenerationRef.current,
        );
      } catch {
        // Keep fallback language ("en") if the lazy locale bundle fails to load
      }
      if (gen !== prefsGenerationRef.current) {
        return { ok: false, reason: "stale", generation: gen };
      }
      if (!userRef.current) {
        return { ok: false, reason: "logged_out", generation: gen };
      }
      setPrefsStatus("ready");
      return {
        ok: true,
        workspaceId: data.workspaceId,
        workspaceKind: data.workspaceKind ?? "personal",
        generation: gen,
        fellBack: fellBackToDifferentWorkspace,
      };
    } catch {
      if (gen !== prefsGenerationRef.current) {
        return { ok: false, reason: "stale", generation: gen };
      }
      setPrefsStatus("error");
      return { ok: false, reason: "error", generation: gen };
    }
  }, [resetScopeViewToAll]);

  const handleWorkspaceSwitched = useCallback(async (): Promise<void> => {
    const preservedLocale = appearance.locale;
    clearFinancialQueryCache();
    prefsWorkspaceIdRef.current = null;
    setPrefs(null);
    resetScopeViewToAll();
    setPreviewAppearance(null);
    setSessionEpoch((n) => n + 1);
    broadcastSessionCleared("workspace-switch");
    await loadPreferences(preservedLocale);
  }, [appearance.locale, loadPreferences, resetScopeViewToAll]);

  // Fetch lightweight account entitlement status for gentle expiry/grace notice (no-op in self-host)
  useEffect(() => {
    if (!user || !prefs?.workspaceId) {
      setAccountEntitlement(null);
      return;
    }
    const controller = new AbortController();
    void fetch("/api/v1/entitlements", {
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json().catch(() => null)) as {
          status?: "active" | "expired" | "suspended";
          expiresAt?: string | null;
          graceUntil?: string | null;
        } | null;
        if (!json || typeof json !== "object") return;
        setAccountEntitlement({
          status: json.status,
          expiresAt: typeof json.expiresAt === "string" ? json.expiresAt : null,
          graceUntil:
            typeof json.graceUntil === "string" ? json.graceUntil : null,
        });
      })
      .catch(() => {
        // Keep null on network abort/error
      });
    return () => {
      controller.abort();
    };
  }, [user, prefs?.workspaceId, sessionEpoch]);

  // Probe existing session once on initial boot
  useEffect(() => {
    void verifySession();
    return () => {
      verifyGenerationRef.current += 1;
    };
  }, [verifySession]);

  const userId = user?.id ?? null;
  useEffect(() => {
    if (userId) {
      void loadPreferences();
    } else {
      prefsGenerationRef.current += 1;
      prefsWorkspaceIdRef.current = null;
      setPrefs(null);
      setUserPrefs(null);
      setCmdkOpen(false);
      setTresoOpen(false);
      setTresoQuery("");
      resetTresoGuide();
      setFocusedConnectionProvider(null);
      setPrefsStatus("idle");
    }
  }, [userId, loadPreferences, resetTresoGuide]);

  const handleAuthChange = useCallback(
    (nextUser: SecurityUser | null) => {
      const prevUser = userRef.current;
      if (prevUser && !nextUser) {
        clearSessionInternal({ broadcast: true, reason: "logout" });
        navigate("/");
        return;
      }
      if (prevUser && nextUser && prevUser.id !== nextUser.id) {
        clearSessionInternal({ broadcast: true, reason: "account-switch" });
      }
      if (
        prevUser?.id === nextUser?.id &&
        prevUser?.email === nextUser?.email &&
        prevUser?.twoFactorEnabled === nextUser?.twoFactorEnabled
      ) {
        return;
      }
      if (prevUser === null && nextUser !== null) {
        syncScopeViewFromCurrentLocation();
      }
      userRef.current = nextUser;
      setIsOffline(false);
      setAuthProbed(true);
      setUser(nextUser);
      if (nextUser && prevUser?.id !== nextUser.id) {
        broadcastSessionUserChanged(nextUser.id);
      }
    },
    [navigate, syncScopeViewFromCurrentLocation],
  );

  const handleSignOut = useCallback(async () => {
    verifyGenerationRef.current += 1;
    prefsGenerationRef.current += 1;
    try {
      await shellAuthClient.signOut();
    } catch {
      // Wipe local private screen even if the network request fails
    } finally {
      clearSessionInternal({ broadcast: true, reason: "logout" });
      navigate("/");
    }
  }, [navigate]);

  const handleRetryConnection = useCallback(() => {
    setRetryingConnection(true);
    void verifySession().finally(() => {
      setRetryingConnection(false);
    });
  }, [verifySession]);

  const handleSaveUserPrefs = useCallback(
    async (patch: PutUserUiPreferencesInput): Promise<UserUiPreferencesDto | null> => {
      const seq = ++userPrefsMutationSeqRef.current;
      try {
        const saved = await saveUserPreferences(patch);
        if (seq === userPrefsMutationSeqRef.current) {
          setUserPrefs(saved);
        }
        return saved;
      } catch {
        return null;
      }
    },
    [],
  );

  const handleAppearanceSave = useCallback(
    async (next: {
      readonly theme: UiThemeId;
      readonly colorMode: UiColorMode;
      readonly layout: UiLayoutVariant;
      readonly motionMode?: UiMotionMode;
      readonly locale?: UiLocaleId;
    }) => {
      const nextMotion = next.motionMode ?? appearance.motionMode;
      const nextLocale = next.locale ?? appearance.locale;
      const localeChanged = nextLocale !== appearance.locale;
      const saveSeq = ++localeChangeSeqRef.current;
      try {
        const saved = await saveWorkspacePreferences({
          theme: next.theme,
          colorMode: next.colorMode,
          layout: next.layout,
          ...(localeChanged ? { locale: nextLocale } : {}),
        });
        setPrefs(saved);
        const savedUser = await handleSaveUserPrefs({
          motionMode: nextMotion,
          themeOverride: null,
          colorModeOverride: null,
          layoutOverride: null,
          ...(localeChanged ? { localeOverride: null } : {}),
        });
        const resolvedLocale = localeChanged
          ? saved.locale
          : (savedUser?.locale ?? saved.locale);
        const synced = {
          theme: saved.theme,
          colorMode: saved.colorMode,
          layout: saved.layout,
          locale: resolvedLocale,
          motionMode: savedUser?.motionMode ?? nextMotion,
        };
        setPreviewAppearance(null);
        setAppearance(synced);
        applyDocumentAppearance(synced);
        try {
          await changeUiLocale(
            synced.locale,
            () => saveSeq === localeChangeSeqRef.current,
          );
        } catch {
          // Keep current bundle if lazy locale load fails after save
        }
      } catch (err) {
        if (err instanceof PreferencesApiError && err.status === 403) {
          const savedUser = await saveUserPreferences({
            themeOverride: next.theme,
            colorModeOverride: next.colorMode,
            layoutOverride: next.layout,
            motionMode: nextMotion,
            ...(localeChanged ? { localeOverride: nextLocale } : {}),
          });
          setUserPrefs(savedUser);
          const synced = {
            theme: savedUser.theme,
            colorMode: savedUser.colorMode,
            layout: savedUser.layout,
            locale: savedUser.locale,
            motionMode: savedUser.motionMode,
          };
          setPreviewAppearance(null);
          setAppearance(synced);
          applyDocumentAppearance(synced);
          try {
            await changeUiLocale(
              synced.locale,
              () => saveSeq === localeChangeSeqRef.current,
            );
          } catch {
            // Keep current bundle if lazy locale load fails after save
          }
          return;
        }
        throw err;
      }
    },
    [appearance.locale, appearance.motionMode, handleSaveUserPrefs],
  );

  const handleLocaleChange = useCallback(
    async (nextLocale: UiLocaleId) => {
      const reqSeq = ++localeChangeSeqRef.current;
      preAuthLocaleRef.current = nextLocale;
      const prevLocale = appearance.locale;
      const optimistic = { ...appearance, locale: nextLocale };
      setAppearance(optimistic);
      applyDocumentAppearance(optimistic);
      let applied = false;
      try {
        applied = await changeUiLocale(
          nextLocale,
          () => reqSeq === localeChangeSeqRef.current,
        );
      } catch {
        if (reqSeq === localeChangeSeqRef.current) {
          setAppearance((curr) => {
            const reverted = { ...curr, locale: prevLocale };
            applyDocumentAppearance(reverted);
            return reverted;
          });
        }
        return;
      }
      if (!applied || reqSeq !== localeChangeSeqRef.current) {
        return;
      }
      if (user) {
        try {
          const saved = await saveWorkspacePreferences({ locale: nextLocale });
          if (reqSeq === localeChangeSeqRef.current) {
            setPrefs(saved);
            void handleSaveUserPrefs({ localeOverride: null });
          }
        } catch (err) {
          if (
            reqSeq === localeChangeSeqRef.current &&
            err instanceof PreferencesApiError &&
            err.status === 403
          ) {
            void handleSaveUserPrefs({ localeOverride: nextLocale });
          }
        }
      }
    },
    [appearance, user, handleSaveUserPrefs],
  );

  const effectiveNavMode: UiNavMode =
    userPrefs && userPrefs.revision !== "0"
      ? userPrefs.navMode
      : prefs?.preset === "full"
        ? "full"
        : "simple";

  const collapsedNavGroupSet = useMemo(() => {
    if (userPrefs && userPrefs.revision !== "0") {
      return new Set<string>(userPrefs.collapsedNavGroups);
    }
    return new Set<string>(effectiveNavMode === "simple" ? ["more"] : []);
  }, [userPrefs, effectiveNavMode]);

  const handleToggleNavGroup = useCallback(
    (groupKey: string) => {
      if (groupKey === "more" && mobileOpenedViaMore) {
        setMobileOpenedViaMore(false);
        return;
      }
      const next = new Set(collapsedNavGroupSet);
      if (next.has(groupKey)) {
        next.delete(groupKey);
      } else {
        next.add(groupKey);
      }
      const nextList = [...next];
      setUserPrefs((prev) =>
        prev
          ? {
              ...prev,
              revision: prev.revision === "0" ? "optimistic" : prev.revision,
              collapsedNavGroups: nextList,
            }
          : {
              workspaceId: prefs?.workspaceId ?? "",
              userId: user?.id ?? "",
              revision: "optimistic",
              navMode: effectiveNavMode,
              motionMode: appearance.motionMode,
              tresoMuted: false,
              collapsedNavGroups: nextList,
              dismissedTresoTips: [],
              hiddenRetirementWrappers: [],
              localeOverride: null,
              themeOverride: null,
              colorModeOverride: null,
              layoutOverride: null,
              locale: appearance.locale,
              theme: appearance.theme,
              colorMode: appearance.colorMode,
              layout: appearance.layout,
            },
      );
      void handleSaveUserPrefs({ collapsedNavGroups: nextList });
    },
    [
      appearance,
      collapsedNavGroupSet,
      effectiveNavMode,
      handleSaveUserPrefs,
      mobileOpenedViaMore,
      prefs?.workspaceId,
      user?.id,
    ],
  );

  const handleNavModeChange = useCallback(
    async (nextMode: UiNavMode) => {
      const nextCollapsed =
        nextMode === "simple"
          ? [...new Set([...collapsedNavGroupSet, "more"])]
          : [...collapsedNavGroupSet].filter((g) => g !== "more");
      setUserPrefs((prev) =>
        prev
          ? {
              ...prev,
              revision: prev.revision === "0" ? "optimistic" : prev.revision,
              navMode: nextMode,
              collapsedNavGroups: nextCollapsed,
            }
          : {
              workspaceId: prefs?.workspaceId ?? "",
              userId: user?.id ?? "",
              revision: "optimistic",
              navMode: nextMode,
              motionMode: appearance.motionMode,
              tresoMuted: false,
              collapsedNavGroups: nextCollapsed,
              dismissedTresoTips: [],
              hiddenRetirementWrappers: [],
              localeOverride: null,
              themeOverride: null,
              colorModeOverride: null,
              layoutOverride: null,
              locale: appearance.locale,
              theme: appearance.theme,
              colorMode: appearance.colorMode,
              layout: appearance.layout,
            },
      );
      await handleSaveUserPrefs({
        navMode: nextMode,
        collapsedNavGroups: nextCollapsed,
      });
    },
    [appearance, collapsedNavGroupSet, handleSaveUserPrefs, prefs?.workspaceId, user?.id],
  );

  const cmdkShortcut = useMemo(() => formatShortcut("K"), []);
  const tresoShortcut = useMemo(() => formatShortcut("J"), []);

  const shellLabels: AppShellLabels = useMemo(
    () => ({
      skipToContent: t("common.skipToContent"),
      navigationLabel: t("common.navigation"),
      menuLabel: t("common.toggleMenu"),
      appearanceButton: t("appearance.button"),
      appearanceTitle: t("appearance.title"),
      appearanceDescription: t("appearance.description"),
      themeSection: t("appearance.themeLabel"),
      modeSection: t("appearance.modeLabel"),
      layoutSection: t("appearance.layoutLabel"),
      motionSection: t("appearance.motionLabel"),
      saveAppearance: t("appearance.save"),
      savingAppearance: t("appearance.saving"),
      appearanceSaveError: t("appearance.saveError"),
      cancel: t("common.cancel"),
      close: t("common.close"),
      signOut: t("common.signOut"),
      languageToggle: t("common.switchLanguage"),
      commandPaletteButton: t("cmdk.button"),
      commandPaletteShortcut: cmdkShortcut,
      navModeSimple: t("nav.modeSimple"),
      navModeFull: t("nav.modeFull"),
      navModeSwitchLabel: t("nav.modeSwitchLabel"),
      quickAddTitle: t("mobileDock.sheetTitle"),
      quickAddDescription: t("mobileDock.sheetDescription"),
      themeLabels: {
        emerald: t("appearance.themes.emerald"),
        cobalt: t("appearance.themes.cobalt"),
        swiss: t("appearance.themes.swiss"),
        nordic: t("appearance.themes.nordic"),
        terminal: t("appearance.themes.terminal"),
        organic: t("appearance.themes.organic"),
      },
      modeLabels: {
        light: t("appearance.modes.light"),
        dark: t("appearance.modes.dark"),
        system: t("appearance.modes.system"),
      },
      layoutLabels: {
        sidebar: t("appearance.layouts.sidebar"),
        "top-nav": t("appearance.layouts.top-nav"),
      },
      motionLabels: {
        full: t("appearance.motion.full"),
        reduced: t("appearance.motion.reduced"),
        off: t("appearance.motion.off"),
      },
    }),
    [t, cmdkShortcut],
  );

  if (isOffline) {
    return (
      <OfflineShell
        retrying={retryingConnection}
        onRetry={handleRetryConnection}
      />
    );
  }

  if (!authProbed) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-4">
        <StatePanel
          state="loading"
          testId="app-loading-state"
          title={t("dashboard.loadingTitle")}
          description={t("dashboard.loadingDescription")}
          className="w-full"
        />
      </main>
    );
  }

  if (!user) {
    return (
      <SecurityAuth
        key={`auth-${sessionEpoch}`}
        locale={effectiveAppearance.locale}
        inviteToken={pendingInviteToken}
        onLocaleChange={(next) => {
          preAuthLocaleRef.current = next;
          void handleLocaleChange(next);
        }}
        onAuthChange={handleAuthChange}
      />
    );
  }

  const hasReleasedModule = (key: ModuleKey): boolean =>
    RELEASED_MODULES.has(key) && Boolean(prefs?.enabledModules.includes(key));

  const budgetsEnabled = hasReleasedModule("budgets");
  const goalsEnabled = hasReleasedModule("goals");
  const investmentsEnabled = hasReleasedModule("investments_net_worth");
  const householdEnabled = hasReleasedModule("household");
  const receiptsEnabled = hasReleasedModule("receipts_invoices");
  const subscriptionsCardsEnabled = hasReleasedModule("subscriptions_cards");
  const aiAssistantEnabled = hasReleasedModule("ai_assistant");
  const dataHealthEnabled = hasReleasedModule("data_health");
  const inboxEnabled = hasReleasedModule("inbox");
  const projectsEnabled = hasReleasedModule("projects");
  const personalLoansEnabled = hasReleasedModule("personal_loans");
  const contractsEnabled = hasReleasedModule("contracts");
  const assetCostsEnabled = hasReleasedModule("asset_costs");
  const personalInflationEnabled = hasReleasedModule("personal_inflation");
  const emergencyVaultEnabled = hasReleasedModule("emergency_vault");
  const familyAllowancesEnabled = hasReleasedModule("family_allowances");
  const businessEnabled =
    prefs?.workspaceKind === "business" && hasReleasedModule("business");

  const receiptDetailMatch = /^\/(?:receipts|documents)\/([^/]+)$/.exec(
    routePath,
  );
  const receiptDocumentId = receiptDetailMatch?.[1]
    ? safeDecodePathSegment(receiptDetailMatch[1])
    : null;

  const activeView: AppRouteId = resolveRouteIdFromPath(
    routePath,
    Boolean(prefs?.onboardingCompleted || prefs?.workspaceKind === "business"),
  );

  const navIconById: Partial<Record<AppRouteId, React.ReactNode>> = {
    dashboard: <LayoutDashboard className="h-4 w-4" aria-hidden="true" />,
    wealth: <Coins className="h-4 w-4" aria-hidden="true" />,
    valuations: <TrendingUp className="h-4 w-4" aria-hidden="true" />,
    transactions: <PlusCircle className="h-4 w-4" aria-hidden="true" />,
    inbox: <InboxIcon className="h-4 w-4" aria-hidden="true" />,
    accounts: <Wallet className="h-4 w-4" aria-hidden="true" />,
    cashflow: <GitBranch className="h-4 w-4" aria-hidden="true" />,
    import: <Upload className="h-4 w-4" aria-hidden="true" />,
    banks: <Landmark className="h-4 w-4" aria-hidden="true" />,
    connections: <Plug className="h-4 w-4" aria-hidden="true" />,
    rules: <Tag className="h-4 w-4" aria-hidden="true" />,
    budgets: <Target className="h-4 w-4" aria-hidden="true" />,
    projects: <FolderKanban className="h-4 w-4" aria-hidden="true" />,
    personal_loans: <ArrowRightLeft className="h-4 w-4" aria-hidden="true" />,
    contracts: <FileText className="h-4 w-4" aria-hidden="true" />,
    personal_inflation: <TrendingUp className="h-4 w-4" aria-hidden="true" />,
    goals: <PiggyBank className="h-4 w-4" aria-hidden="true" />,
    subscriptions: <RefreshCw className="h-4 w-4" aria-hidden="true" />,
    methods: <CreditCard className="h-4 w-4" aria-hidden="true" />,
    forecast: <TrendingUp className="h-4 w-4" aria-hidden="true" />,
    capture: <Camera className="h-4 w-4" aria-hidden="true" />,
    archive: <ArchiveIcon className="h-4 w-4" aria-hidden="true" />,
    household: <Users className="h-4 w-4" aria-hidden="true" />,
    settlements: <Receipt className="h-4 w-4" aria-hidden="true" />,
    family_allowances: <PiggyBank className="h-4 w-4" aria-hidden="true" />,
    net_worth: <TrendingUp className="h-4 w-4" aria-hidden="true" />,
    investments: <Briefcase className="h-4 w-4" aria-hidden="true" />,
    bonds: <Landmark className="h-4 w-4" aria-hidden="true" />,
    retirement: <ShieldCheck className="h-4 w-4" aria-hidden="true" />,
    tax_report: <FileText className="h-4 w-4" aria-hidden="true" />,
    crypto: <Wallet className="h-4 w-4" aria-hidden="true" />,
    metals: <Coins className="h-4 w-4" aria-hidden="true" />,
    property: <Building2 className="h-4 w-4" aria-hidden="true" />,
    data_health: <Activity className="h-4 w-4" aria-hidden="true" />,
    emergency_vault: <ShieldCheck className="h-4 w-4" aria-hidden="true" />,
    business: <Briefcase className="h-4 w-4" aria-hidden="true" />,
    accountant_pack: <FileText className="h-4 w-4" aria-hidden="true" />,
    assistant: <MessageSquareText className="h-4 w-4" aria-hidden="true" />,
    suggestions: <Wand2 className="h-4 w-4" aria-hidden="true" />,
    ai_settings: <Bot className="h-4 w-4" aria-hidden="true" />,
    export: <Download className="h-4 w-4" aria-hidden="true" />,
    onboarding: <Sparkles className="h-4 w-4" aria-hidden="true" />,
    security: <ShieldCheck className="h-4 w-4" aria-hidden="true" />,
  };

  const navModel = buildNavigationModel({
    navMode: effectiveNavMode,
    workspaceKind: prefs?.workspaceKind ?? "personal",
    enabledModules: prefs?.enabledModules ?? [],
    onboardingCompleted: Boolean(
      prefs?.onboardingCompleted || prefs?.workspaceKind === "business",
    ),
  });

  const navItems: AppShellNavItem[] = navModel.groups.flatMap((group) =>
    group.items.map((item) => ({
      id: item.id,
      label: t(item.labelKey),
      href: getRoutePath(item.id),
      icon: navIconById[item.id],
      badge: item.badge,
      testId: item.testId,
      group: group.key,
      groupLabel: group.labelKey ? t(group.labelKey) : undefined,
      groupCollapsible: group.collapsible,
      subgroup: item.subgroup,
      subgroupLabel: item.subgroupLabelKey ? t(item.subgroupLabelKey) : undefined,
    })),
  );

  const handleNavigate = (id: string) => {
    if (id in ROUTE_REGISTRY) {
      navigate(getRoutePath(id as AppRouteId));
    }
  };

  const isFirstTimeOnboarding =
    activeView === "onboarding" && !prefs?.onboardingCompleted;

  const mobileDockSlots: AppShellMobileDockSlot[] = buildMobileDockSlots(
    prefs?.workspaceKind ?? "personal",
  ).map((slot) => ({
    id: slot.id,
    label: t(slot.labelKey),
    href:
      slot.id === "dashboard"
        ? "/dashboard"
        : slot.id === "transactions"
          ? "/transactions"
          : slot.id === "wealth"
            ? "/wealth"
            : slot.id === "business"
              ? "/business"
              : undefined,
    testId: slot.testId,
    isFab: slot.isFab,
    active:
      slot.id === "dashboard"
        ? activeView === "dashboard"
        : slot.id === "transactions"
          ? activeView === "transactions"
          : slot.id === "wealth"
            ? activeView === "wealth"
            : slot.id === "business"
              ? activeView === "business" || activeView === "accountant_pack"
              : slot.id === "more"
                ? mobileMenuOpen
                : false,
    icon:
      slot.id === "dashboard" ? (
        <LayoutDashboard className="h-4 w-4" aria-hidden="true" />
      ) : slot.id === "transactions" ? (
        <PlusCircle className="h-4 w-4" aria-hidden="true" />
      ) : slot.id === "wealth" ? (
        <Coins className="h-4 w-4" aria-hidden="true" />
      ) : slot.id === "business" ? (
        <Briefcase className="h-4 w-4" aria-hidden="true" />
      ) : slot.id === "more" ? (
        <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
      ) : (
        <PlusCircle className="h-5 w-5" aria-hidden="true" />
      ),
    onClick: () => {
      if (slot.id === "quick_add") {
        setMobileQuickSheetOpen(true);
      } else if (slot.id === "more") {
        setMobileMenuOpen((v) => {
          const nextOpen = !v;
          setMobileOpenedViaMore(nextOpen);
          return nextOpen;
        });
      } else {
        setMobileMenuOpen(false);
        setMobileOpenedViaMore(false);
        handleNavigate(slot.id);
      }
    },
  }));

  const mobileQuickActions: AppShellQuickAction[] = [
    {
      id: "expense",
      label: t("mobileDock.expense"),
      icon: <ArrowUpRight className="h-4 w-4" aria-hidden="true" />,
      testId: "mobile-quick-expense",
      onSelect: () => navigate("/transactions?kind=expense"),
    },
    {
      id: "income",
      label: t("mobileDock.income"),
      icon: <ArrowDownLeft className="h-4 w-4" aria-hidden="true" />,
      testId: "mobile-quick-income",
      onSelect: () => navigate("/transactions?kind=income"),
    },
    ...(receiptsEnabled
      ? [
          {
            id: "receipt",
            label: t("mobileDock.receipt"),
            icon: <Camera className="h-4 w-4" aria-hidden="true" />,
            testId: "mobile-quick-receipt",
            onSelect: () => navigate("/capture"),
          },
        ]
      : []),
    {
      id: "import",
      label: t("mobileDock.import"),
      icon: <Upload className="h-4 w-4" aria-hidden="true" />,
      testId: "mobile-quick-import",
      onSelect: () => navigate("/import"),
    },
    {
      id: "transfer",
      label: t("mobileDock.transfer"),
      icon: <ArrowRightLeft className="h-4 w-4" aria-hidden="true" />,
      testId: "mobile-quick-transfer",
      onSelect: () => navigate("/transactions?kind=transfer"),
    },
  ];

  return (
    <MotionProvider motionMode={effectiveAppearance.motionMode}>
    <TresoContextProvider
      sessionEpoch={sessionEpoch}
      userId={user.id}
      workspaceId={prefs?.workspaceId ?? ""}
      view={scopeView}
      screenId={activeView}
      workspaceKind={prefs?.workspaceKind ?? "personal"}
      country={prefs?.country ?? ""}
      enabledModules={prefs?.enabledModules ?? []}
      onOpenIntent={handleTresoContextIntent}
      onNavigate={navigate}
      onFocusProviderForm={handleFocusProviderForm}
      onCloseDrawerForMobileFocus={handleCloseDrawerForMobileFocus}
    >
    <AppShell
      key={`session-${sessionEpoch}`}
      brandTitle={t("brand.name")}
      navItems={navItems}
      activeNavId={activeView === "receipt" ? "capture" : activeView}
      onNavigate={handleNavigate}
      onNavPrefetch={(id) => {
        if (id in ROUTE_REGISTRY) {
          prefetchRoute(id as AppRouteId);
        }
      }}
      navMode={effectiveNavMode}
      onNavModeChange={handleNavModeChange}
      collapsedGroups={
        mobileMenuOpen && mobileOpenedViaMore
          ? new Set([...collapsedNavGroupSet].filter((g) => g !== "more"))
          : collapsedNavGroupSet
      }
      onToggleGroup={handleToggleNavGroup}
      renderActiveNavPill={() => <NavActivePill layoutId="tr-nav-pill" />}
      theme={appearance.theme}
      colorMode={appearance.colorMode}
      layout={appearance.layout}
      motionMode={appearance.motionMode}
      previewLayout={previewAppearance?.layout}
      locale={appearance.locale}
      hideHeaderLocaleToggle={isFirstTimeOnboarding}
      onAppearancePreview={(next, originEvent) => {
        if (next === null) {
          cancelPendingThemeTransition();
          const prevPreviewLocale = previewAppearance?.locale;
          setPreviewAppearance(null);
          applyDocumentAppearance(appearance);
          if (prevPreviewLocale && prevPreviewLocale !== appearance.locale) {
            const revertSeq = ++localeChangeSeqRef.current;
            void changeUiLocale(
              appearance.locale,
              () => revertSeq === localeChangeSeqRef.current,
            ).catch(() => {
              // Ignore failed locale revert
            });
          }
          return;
        }
        const merged = {
          ...appearance,
          theme: next.theme,
          colorMode: next.colorMode,
          layout: next.layout,
          motionMode: next.motionMode ?? appearance.motionMode,
          locale: next.locale ?? appearance.locale,
        };
        if (merged.locale !== effectiveAppearance.locale) {
          const previewSeq = ++localeChangeSeqRef.current;
          void changeUiLocale(
            merged.locale,
            () => previewSeq === localeChangeSeqRef.current,
          ).catch(() => {
            // Ignore failed preview locale load
          });
        }
        const shouldReveal =
          merged.theme !== effectiveAppearance.theme ||
          merged.colorMode !== effectiveAppearance.colorMode;
        if (shouldReveal) {
          startThemeRevealTransition(
            originEvent ?? null,
            () => {
              setPreviewAppearance(merged);
              applyDocumentAppearance(merged);
            },
            merged.motionMode,
          );
        } else {
          cancelPendingThemeTransition();
          setPreviewAppearance(merged);
          applyDocumentAppearance(merged);
        }
      }}
      onAppearanceSave={handleAppearanceSave}
      onLocaleChange={handleLocaleChange}
      onOpenCommandPalette={() => setCmdkOpen(true)}
      userSummary={{ name: user.name, email: user.email }}
      onSignOut={handleSignOut}
      labels={shellLabels}
      mobileDockSlots={isFirstTimeOnboarding ? undefined : mobileDockSlots}
      mobileQuickActions={mobileQuickActions}
      mobileQuickSheetOpen={mobileQuickSheetOpen}
      onMobileQuickSheetOpenChange={setMobileQuickSheetOpen}
      mobileMenuOpen={mobileMenuOpen}
      onMobileMenuOpenChange={(open) => {
        setMobileMenuOpen(open);
        if (!open) {
          setMobileOpenedViaMore(false);
        }
      }}
      headerExtra={
        prefs ? (
          <div className="flex w-full items-center justify-between gap-1.5 md:w-auto md:justify-end">
            <ViewSwitcher
              value={scopeView}
              onChange={handleScopeViewChange}
              workspaceKind={prefs.workspaceKind ?? "personal"}
              compact
              testIdPrefix="header-view-switcher"
            />
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant={privacyMasked ? "primary" : "ghost"}
                size="sm"
                className="min-h-[44px] min-w-[44px] px-2.5 sm:min-h-[38px] sm:min-w-[38px] sm:px-3"
                aria-pressed={privacyMasked}
                aria-label={
                  privacyMasked ? t("treso.privacyShow") : t("treso.privacyHide")
                }
                title={
                  privacyMasked ? t("treso.privacyShow") : t("treso.privacyHide")
                }
                data-testid="privacy-mode-toggle"
                onClick={togglePrivacyMode}
              >
                {privacyMasked ? (
                  <Eye className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                )}
                <span className="hidden xl:inline">
                  {privacyMasked ? t("treso.privacyShow") : t("treso.privacyHide")}
                </span>
              </Button>
              {!userPrefs?.tresoMuted ? (
                <button
                  type="button"
                  onClick={() => {
                    resetTresoGuide();
                    setTresoOpen((prev) => !prev);
                  }}
                  aria-label={t("treso.openLabel")}
                  title={t("treso.openHintShortcut", { shortcut: tresoShortcut })}
                  data-testid="header-treso-trigger"
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full border border-[var(--tr-border)] bg-[var(--tr-surface)] transition hover:border-[var(--tr-border-strong)] lg:hidden"
                >
                  <TresoAvatar
                    pose={privacyMasked ? "in-shell" : "calm"}
                    size={32}
                    decorative
                  />
                </button>
              ) : null}
            </div>
          </div>
        ) : undefined
      }
      sidebarFooter={
        <div className="space-y-2">
          {!userPrefs?.tresoMuted ? (
            <button
              type="button"
              data-testid="sidebar-treso-pill"
              onClick={() => {
                resetTresoGuide();
                setTresoOpen((prev) => !prev);
              }}
              className="flex w-full items-center gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-2 text-left transition hover:border-[var(--tr-border-strong)] hover:bg-[var(--tr-surface-2)]"
            >
              <TresoAvatar
                pose={privacyMasked ? "in-shell" : "calm"}
                size={32}
                decorative
                testId="sidebar-treso-avatar"
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-bold">
                  {t("treso.drawerTitle")}
                </p>
                <p className="tr-muted truncate text-[11px]">
                  {privacyMasked
                    ? t("treso.privacyActiveSubtitle")
                    : t("treso.openHintShortcut", { shortcut: tresoShortcut })}
                </p>
              </div>
            </button>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start"
              data-testid="sidebar-treso-restore"
              onClick={() => {
                void handleSaveUserPrefs({ tresoMuted: false });
                resetTresoGuide();
                setTresoOpen(true);
              }}
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="truncate">{t("treso.mutedRestore")}</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="w-full justify-start"
            data-testid="sidebar-workspaces-btn"
            onClick={() => navigate("/household")}
          >
            <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="truncate">{t("nav.workspacesSwitch")}</span>
          </Button>
        </div>
      }
    >
      {(() => {
        if (!accountEntitlement) return null;
        const expiresMs = accountEntitlement.expiresAt
          ? Date.parse(accountEntitlement.expiresAt)
          : Number.NaN;
        const isSuspended = accountEntitlement.status === "suspended";
        const isExpired =
          accountEntitlement.status === "expired" ||
          (Number.isFinite(expiresMs) && expiresMs <= Date.now());
        const isExpiringSoon =
          !isSuspended &&
          !isExpired &&
          Number.isFinite(expiresMs) &&
          expiresMs - Date.now() <= 14 * 86_400_000;
        if (!isSuspended && !isExpired && !isExpiringSoon) {
          return null;
        }
        const fmt = new Intl.DateTimeFormat(
          getFormattingLocale(effectiveAppearance.locale),
          { year: "numeric", month: "short", day: "2-digit" },
        );
        const expiresLabel = Number.isFinite(expiresMs)
          ? fmt.format(new Date(expiresMs))
          : "";
        const graceMs = accountEntitlement.graceUntil
          ? Date.parse(accountEntitlement.graceUntil)
          : Number.NaN;
        const graceLabel = Number.isFinite(graceMs)
          ? fmt.format(new Date(graceMs))
          : "";
        const noticeText = isSuspended
          ? t("security.accountStatus.bannerSuspended")
          : isExpired
            ? graceLabel
              ? t("security.accountStatus.bannerGrace", { date: graceLabel })
              : t("security.accountStatus.bannerGraceNoDate")
            : t("security.accountStatus.bannerExpiringSoon", {
                date: expiresLabel,
              });
        return (
          <div
            role="status"
            data-testid="account-status-banner"
            className={`mb-4 flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-md)] border px-4 py-3 text-xs ${
              isSuspended
                ? "border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)] text-[var(--tr-danger-fg)]"
                : "border-[var(--tr-warn)]/45 bg-[var(--tr-warn-soft)] text-[var(--tr-fg)]"
            }`}
          >
            <p className="min-w-0 flex-1 font-medium leading-5">{noticeText}</p>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <a
                href="/api/v1/export"
                download="tresorium-export.zip"
                data-testid="grace-banner-export-link"
                className="tr-btn tr-btn-secondary inline-flex min-h-[36px] items-center gap-1.5 px-3 py-1.5 text-xs font-medium"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                {t("security.accountStatus.exportZipAction")}
              </a>
              <button
                type="button"
                data-testid="grace-banner-settings-link"
                onClick={() => navigate("/security")}
                className="inline-flex min-h-[36px] items-center rounded-[var(--tr-radius-sm)] px-2.5 py-1.5 text-xs font-semibold text-[var(--tr-accent)] hover:underline"
              >
                {t("security.accountStatus.bannerManageLink")}
              </button>
            </div>
          </div>
        );
      })()}
      {prefsStatus === "loading" || prefsStatus === "idle" ? (
        <StatePanel
          state="loading"
          testId="app-loading-state"
          title={t("dashboard.loadingTitle")}
          description={t("dashboard.loadingDescription")}
        />
      ) : prefsStatus === "error" || !prefs ? (
        <StatePanel
          state="error"
          testId="app-error-state"
          title={t("dashboard.errorTitle")}
          description={t("dashboard.errorDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => void loadPreferences()}
            >
              {t("common.retry")}
            </Button>
          }
        />
      ) : (
        <Suspense
          fallback={
            <div
              className="space-y-4"
              data-testid={`${activeView.replaceAll("_", "-")}-lazy-loading`}
            >
              <DelayedSkeleton delayMs={150} className="h-44 w-full" />
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <DelayedSkeleton delayMs={150} className="h-32 w-full" />
                <DelayedSkeleton delayMs={150} className="h-32 w-full" />
              </div>
            </div>
          }
        >
          {activeView === "wealth" ? (
        <WealthHub
          key={`wealth-${sessionEpoch}-${scopeView}`}
          userId={user.id}
          workspaceId={prefs.workspaceId}
          locale={effectiveAppearance.locale}
          baseCurrency={prefs.baseCurrency}
          view={scopeView}
          investmentsModuleEnabled={investmentsEnabled}
          onNavigate={(path) => navigate(path)}
          onOpenSetup={() => navigate("/onboarding")}
        />
      ) : activeView === "valuations" ? (
        <Valuations
          key={`valuations-${sessionEpoch}-${prefs.workspaceId}-${scopeView}`}
          userId={user.id}
          workspaceId={prefs.workspaceId}
          locale={effectiveAppearance.locale}
          baseCurrency={prefs.baseCurrency}
          view={scopeView}
          onNavigate={(path) => navigate(path)}
        />
      ) : activeView === "cashflow" ? (
        <Cashflow
            key={`cashflow-${sessionEpoch}-${scopeView}`}
            baseCurrency={prefs.baseCurrency}
            locale={effectiveAppearance.locale}
            view={scopeView}
            onViewChange={handleScopeViewChange}
            onDrillDown={handleDrillDown}
          />
      ) : activeView === "budgets" ? (
        budgetsEnabled ? (
          <Budgets
              key={`budgets-${sessionEpoch}-${scopeView}`}
              baseCurrency={prefs.baseCurrency}
              locale={effectiveAppearance.locale}
              view={scopeView}
              projectsEnabled={projectsEnabled}
              onViewChange={handleScopeViewChange}
              onOpenRules={() => navigate("/rules")}
              onOpenSetup={() => navigate("/onboarding")}
              onOpenProjects={() => navigate("/projects")}
              prefillProposal={
                pendingEditProposal?.proposalKind === "propose_budget"
                  ? pendingEditProposal
                  : null
              }
              onPrefillProposalConsumed={() => setPendingEditProposal(null)}
            />
        ) : (
          <StatePanel
            state="empty"
            testId="budgets-module-disabled"
            title={t("budgets.disabledTitle")}
            description={t("budgets.disabledDescription")}
            action={
              <Button
                variant="primary"
                size="sm"
                onClick={() => navigate("/onboarding")}
              >
                {t("budgets.enableModuleAction")}
              </Button>
            }
          />
        )
      ) : activeView === "goals" ? (
        <Goals
            key={`goals-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            goalsModuleEnabled={goalsEnabled}
            onOpenSetup={() => navigate("/onboarding")}
            onOpenAccounts={() => navigate("/accounts")}
            prefillProposal={
              pendingEditProposal?.proposalKind === "propose_goal"
                ? pendingEditProposal
                : null
            }
            onPrefillProposalConsumed={() => setPendingEditProposal(null)}
          />
      ) : activeView === "investments" ? (
        <Portfolio
            key={`portfolio-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            investmentsModuleEnabled={investmentsEnabled}
            portfolioPlanningEnabled={prefs.enabledModules.includes("portfolio_planning")}
            brokerSyncEnabled={prefs.enabledModules.includes("broker_sync")}
            onOpenSetup={() => navigate("/onboarding")}
            onOpenAccounts={() => navigate("/accounts")}
            onNavigate={(path) => navigate(path)}
          />
      ) : activeView === "crypto" ? (
        <Crypto
            key={`crypto-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            investmentsModuleEnabled={investmentsEnabled}
            onOpenSetup={() => navigate("/onboarding")}
            onNavigate={(path) => navigate(path)}
          />
      ) : activeView === "metals" ? (
        <Metals
            key={`metals-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            investmentsModuleEnabled={investmentsEnabled}
            onOpenSetup={() => navigate("/onboarding")}
            onNavigate={(path) => navigate(path)}
          />
      ) : activeView === "net_worth" ? (
        <NetWorth
            key={`net-worth-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            investmentsModuleEnabled={investmentsEnabled}
            portfolioPlanningEnabled={prefs.enabledModules.includes("portfolio_planning")}
            dataHealthEnabled={dataHealthEnabled}
            onOpenSetup={() => navigate("/onboarding")}
            onOpenDataHealth={(path) => navigate(path ?? "/data-health")}
            onNavigate={(path) => navigate(path)}
          />
      ) : activeView === "property" ? (
        <Property
            key={`property-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            workspaceCountry={prefs.country}
            view={scopeView}
            investmentsModuleEnabled={investmentsEnabled}
            assetCostsEnabled={assetCostsEnabled}
            initialAssignTxId={
              new URLSearchParams(routeSearch).get("assignTx") || null
            }
            onOpenSetup={() => navigate("/onboarding")}
          />
      ) : activeView === "retirement" ? (
        <Retirement
            key={`retirement-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            workspaceCountry={prefs.country}
            investmentsModuleEnabled={investmentsEnabled}
            hiddenWrappers={userPrefs?.hiddenRetirementWrappers ?? []}
            onHiddenWrappersChange={(nextHidden) => {
              void handleSaveUserPrefs({
                hiddenRetirementWrappers: [...nextHidden],
              });
            }}
            onNavigate={navigate}
            onOpenSetup={() => navigate("/onboarding")}
          />
      ) : activeView === "bonds" ? (
        <Bonds
            key={`bonds-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            investmentsModuleEnabled={investmentsEnabled}
            onOpenSetup={() => navigate("/onboarding")}
          />
      ) : activeView === "tax_report" ? (
        <TaxReport
            key={`tax-report-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            investmentsModuleEnabled={investmentsEnabled}
            dataHealthEnabled={dataHealthEnabled}
            onOpenSetup={() => navigate("/onboarding")}
            onOpenDataHealth={(path) => navigate(path ?? "/data-health")}
            onNavigate={(path) => navigate(path)}
          />
      ) : activeView === "receipt" && receiptDocumentId !== null ? (
        <ReceiptDetail
            key={`receipt-${sessionEpoch}-${scopeView}-${receiptDocumentId}`}
            documentId={receiptDocumentId}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            receiptsModuleEnabled={receiptsEnabled}
            assetCostsEnabled={assetCostsEnabled}
            personalInflationEnabled={personalInflationEnabled}
            onBack={() => navigate("/archive")}
            onOpenSetup={() => navigate("/onboarding")}
            onOpenSuggestions={(docId) =>
              navigate(
                docId
                  ? `/suggestions?documentId=${encodeURIComponent(docId)}`
                  : "/suggestions",
              )
            }
            onOpenAiSettings={() => navigate("/settings/ai")}
            onRegisterLeaveGuard={registerLeaveGuard}
          />
      ) : activeView === "archive" ? (
        <Archive
            key={`archive-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            workspaceKind={prefs.workspaceKind}
            receiptsModuleEnabled={receiptsEnabled}
            contractsEnabled={contractsEnabled}
            onOpenDocument={(docId) =>
              navigate(`/receipts/${encodeURIComponent(docId)}`)
            }
            onOpenCapture={() => navigate("/capture")}
            onOpenSetup={() => navigate("/onboarding")}
            onTrackAsContract={(docId) =>
              navigate(`/contracts?documentId=${encodeURIComponent(docId)}`)
            }
            onOpenContracts={() => navigate("/contracts")}
            onOpenBusiness={() => navigate("/business")}
          />
      ) : activeView === "capture" ? (
        <Capture
            key={`capture-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            receiptsModuleEnabled={receiptsEnabled}
            householdModuleEnabled={householdEnabled}
            onOpenSetup={() => navigate("/onboarding")}
            onOpenDocument={(docId) =>
              navigate(`/receipts/${encodeURIComponent(docId)}`)
            }
          />
      ) : activeView === "subscriptions" ? (
        <Subscriptions
            key={`subscriptions-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            initialMethodId={
              new URLSearchParams(routeSearch).get("methodId") || null
            }
            subscriptionsCardsEnabled={subscriptionsCardsEnabled}
            contractsEnabled={contractsEnabled}
            personalLoansEnabled={personalLoansEnabled}
            onOpenMethods={() => navigate("/methods")}
            onOpenSetup={() => navigate("/onboarding")}
            onTrackAsContract={(subId) =>
              navigate(`/contracts?subscriptionId=${encodeURIComponent(subId)}`)
            }
            onOpenContracts={() => navigate("/contracts")}
          />
      ) : activeView === "methods" ? (
        <Methods
            key={`methods-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            view={scopeView}
            currentUserId={user.id}
            subscriptionsCardsEnabled={subscriptionsCardsEnabled}
            onOpenAccounts={() => navigate("/accounts")}
            onOpenSetup={() => navigate("/onboarding")}
            onOpenSubscriptions={(methodId) =>
              navigate(`/subscriptions?methodId=${encodeURIComponent(methodId)}`)
            }
          />
      ) : activeView === "forecast" ? (
        <Forecast
            key={`forecast-${sessionEpoch}-${scopeView}-${routeSearch}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            subscriptionsCardsEnabled={subscriptionsCardsEnabled}
            projectsEnabled={projectsEnabled}
            personalInflationEnabled={personalInflationEnabled}
            initialInflationRate={(() => {
              const qs = new URLSearchParams(routeSearch);
              const n = qs.get("inflationN")?.trim();
              const d = qs.get("inflationD")?.trim();
              if (n && d && /^-?\d+$/.test(n) && /^[1-9]\d*$/.test(d)) {
                return { n, d };
              }
              return null;
            })()}
            onOpenSetup={() => navigate("/onboarding")}
          />
      ) : activeView === "household" ? (
        <Household
            locale={effectiveAppearance.locale}
            householdModuleEnabled={householdEnabled}
            familyAllowancesEnabled={familyAllowancesEnabled}
            onOpenAllowances={() => navigate("/allowances")}
            initialInviteToken={pendingInviteToken}
            onInviteConsumed={() => setPendingInviteToken(null)}
            onWorkspaceSwitched={handleWorkspaceSwitched}
            onOpenSetup={() => navigate("/onboarding")}
            onOpenExport={() => navigate("/export")}
          />
      ) : activeView === "settlements" ? (
        <Settlement
            key={`settlements-${sessionEpoch}`}
            locale={effectiveAppearance.locale}
            householdModuleEnabled={householdEnabled}
            onOpenSetup={() => navigate("/onboarding")}
          />
      ) : activeView === "transactions" ? (
        <QuickEntry
            key={`transactions-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            view={scopeView}
            projectsEnabled={projectsEnabled}
            personalLoansEnabled={personalLoansEnabled}
            assetCostsEnabled={assetCostsEnabled}
            filterQuery={routeSearch}
            navTriggerSeq={navTriggerSeq}
            onClearFilters={() => navigate("/transactions")}
            onOpenAccounts={() => navigate("/accounts")}
            onNavigate={(path) => navigate(path)}
          />
      ) : activeView === "import" ? (
        <Import
            key={`import-${sessionEpoch}-${scopeView}-${routeSearch}`}
            locale={effectiveAppearance.locale}
            view={scopeView}
            initialAccountId={
              new URLSearchParams(routeSearch).get("accountId") || null
            }
            initialFromDay={
              new URLSearchParams(routeSearch).get("from") || null
            }
            initialToDay={new URLSearchParams(routeSearch).get("to") || null}
            dataHealthEnabled={dataHealthEnabled}
            onOpenAccounts={() => navigate("/accounts")}
            onOpenTransactions={() => navigate("/transactions")}
            onOpenDataHealth={(path) => navigate(path ?? "/data-health")}
            onNavigate={(path) => navigate(path)}
          />
      ) : activeView === "banks" ? (
        <Banks
            key={`banks-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            workspaceCountry={prefs.country}
            view={scopeView}
            onOpenAccounts={() => navigate("/accounts")}
            onOpenConnectionGuide={(callbackUrl) =>
              openConnectionGuide("enable_banking", callbackUrl)
            }
            onOpenConnections={() => navigate("/connections")}
          />
      ) : activeView === "connections" ? (
        <Connections
            key={`connections-${sessionEpoch}-${prefs.workspaceId}-${scopeView}`}
            userId={user.id}
            workspaceId={prefs.workspaceId}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            focusedProvider={focusedConnectionProvider}
            onFocusedProviderHandled={() => setFocusedConnectionProvider(null)}
            onOpenGuide={openConnectionGuide}
            onGuideTestStateChange={handleGuideTestStateChange}
            onNavigate={(path) => navigate(path)}
          />
      ) : activeView === "accounts" ? (
        <Accounts
            key={`accounts-${sessionEpoch}-${scopeView}`}
            baseCurrency={prefs.baseCurrency}
            locale={effectiveAppearance.locale}
            view={scopeView}
            initialAccountId={
              new URLSearchParams(routeSearch).get("accountId") || null
            }
            initialCreateOpen={
              new URLSearchParams(routeSearch).get("create") === "1"
            }
            returnToPath={
              new URLSearchParams(routeSearch).get("returnTo") || null
            }
            dataHealthEnabled={dataHealthEnabled}
            onOpenDataHealth={(path) => navigate(path ?? "/data-health")}
            onNavigate={(path) => navigate(path)}
          />
      ) : activeView === "data_health" ? (
        <DataHealth
            key={`data-health-${sessionEpoch}-${scopeView}-${routeSearch}`}
            locale={effectiveAppearance.locale}
            view={scopeView}
            dataHealthEnabled={dataHealthEnabled}
            initialReport={(() => {
              const raw = new URLSearchParams(routeSearch).get("report");
              return raw &&
                (DATA_HEALTH_REPORT_KEYS as readonly string[]).includes(raw)
                ? (raw as DataHealthReportKey)
                : null;
            })()}
            initialAccountId={
              new URLSearchParams(routeSearch).get("accountId") || null
            }
            onNavigate={(path) => navigate(path)}
            onOpenSetup={() => navigate("/onboarding?module=data_health")}
          />
      ) : activeView === "rules" ? (
        <Rules
            key={`rules-${sessionEpoch}-${scopeView}`}
            baseCurrency={prefs.baseCurrency}
            locale={effectiveAppearance.locale}
            view={scopeView}
            prefillProposal={
              pendingEditProposal?.proposalKind === "propose_rule"
                ? pendingEditProposal
                : null
            }
            onPrefillProposalConsumed={() => setPendingEditProposal(null)}
          />
      ) : activeView === "export" ? (
        <Export activeView={scopeView} />
      ) : activeView === "assistant" ? (
        <Assistant
            key={`assistant-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            workspaceKind={prefs.workspaceKind ?? "personal"}
            userId={user.id}
            workspaceId={prefs.workspaceId}
            aiAssistantEnabled={aiAssistantEnabled}
            initialPrompt={pendingAssistantPrompt}
            onInitialPromptConsumed={() => setPendingAssistantPrompt("")}
            onOpenAiSettings={() => navigate("/settings/ai")}
            onOpenSecurity={() => navigate("/security")}
            onOpenSetup={() => navigate("/onboarding")}
            onOpenLocalTreso={() => openTreso("")}
            onNavigate={navigate}
            onEditProposal={(proposal) => {
              setPendingEditProposal(proposal);
              const target =
                proposal.proposalKind === "propose_rule"
                  ? "/rules"
                  : proposal.proposalKind === "propose_budget"
                    ? "/budgets"
                    : "/goals";
              navigate(target);
            }}
          />
      ) : activeView === "suggestions" ? (
        <Suggestions
            key={`suggestions-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            baseCurrency={prefs.baseCurrency}
            view={scopeView}
            initialDocumentId={
              new URLSearchParams(routeSearch).get("documentId") || null
            }
            onOpenAiSettings={() => navigate("/settings/ai")}
            onOpenDocument={(docId) =>
              navigate(`/receipts/${encodeURIComponent(docId)}`)
            }
            onOpenImport={() => navigate("/import")}
            onOpenSetup={() => navigate("/onboarding")}
            onNavigate={navigate}
          />
      ) : activeView === "ai_settings" ? (
        <AiSettings
            key={`ai-settings-${sessionEpoch}-${scopeView}`}
            locale={effectiveAppearance.locale}
            view={scopeView}
          />
      ) : activeView === "inbox" ? (
        !inboxEnabled ? (
          <StatePanel
            state="empty"
            testId="inbox-disabled-state"
            title={t("modules.inbox.title")}
            description={t("modules.inbox.description")}
            action={
              <Button
                variant="primary"
                size="sm"
                onClick={() => navigate("/onboarding")}
                data-testid="inbox-open-setup-btn"
              >
                {t("nav.onboarding")}
              </Button>
            }
          />
        ) : (
          <Inbox
              key={`inbox-${sessionEpoch}`}
              locale={effectiveAppearance.locale}
              inboxEnabled={inboxEnabled}
              householdEnabled={householdEnabled}
              projectsEnabled={projectsEnabled}
              personalLoansEnabled={personalLoansEnabled}
              assetCostsEnabled={assetCostsEnabled}
              onNavigate={(path) => navigate(path)}
              onOpenSetup={() => navigate("/onboarding")}
              onOpenSecurity={() => navigate("/security")}
              renderPostAcceptActions={
                projectsEnabled || personalLoansEnabled || assetCostsEnabled
                  ? (txId) => (
                      <>
                        {projectsEnabled ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              navigate(
                                `/projects?assignTx=${encodeURIComponent(txId)}`,
                              )
                            }
                            data-testid={`inbox-post-accept-project-${txId}`}
                          >
                            <FolderKanban
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>{t("modules.projects.title")}</span>
                          </Button>
                        ) : null}
                        {personalLoansEnabled ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              navigate(
                                `/personal-loans?txId=${encodeURIComponent(txId)}`,
                              )
                            }
                            data-testid={`inbox-post-accept-personal-loan-${txId}`}
                          >
                            <ArrowRightLeft
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>{t("modules.personal_loans.title")}</span>
                          </Button>
                        ) : null}
                        {assetCostsEnabled ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              navigate(
                                `/property?assignTx=${encodeURIComponent(txId)}`,
                              )
                            }
                            data-testid={`inbox-post-accept-asset-${txId}`}
                          >
                            <Building2
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>{t("modules.asset_costs.title")}</span>
                          </Button>
                        ) : null}
                      </>
                    )
                  : undefined
              }
            />
        )
      ) : activeView === "projects" ? (
        !projectsEnabled ? (
          <StatePanel
            state="empty"
            testId="projects-disabled-state"
            title={t("modules.projects.title")}
            description={t("modules.projects.description")}
            action={
              <Button
                variant="primary"
                size="sm"
                onClick={() => navigate("/onboarding")}
                data-testid="projects-open-setup-btn"
              >
                {t("nav.onboarding")}
              </Button>
            }
          />
        ) : (
          <Projects
              key={`projects-${sessionEpoch}-${scopeView}`}
              baseCurrency={prefs.baseCurrency}
              locale={effectiveAppearance.locale}
              view={scopeView}
              onOpenSetup={() => navigate("/onboarding")}
            />
        )
      ) : activeView === "personal_loans" ? (
        !personalLoansEnabled ? (
          <StatePanel
            state="empty"
            testId="personal-loans-disabled-state"
            title={t("modules.personal_loans.title")}
            description={t("modules.personal_loans.description")}
            action={
              <Button
                variant="primary"
                size="sm"
                onClick={() => navigate("/onboarding")}
                data-testid="personal-loans-open-setup-btn"
              >
                {t("nav.onboarding")}
              </Button>
            }
          />
        ) : (
          <PersonalLoans
              key={`personal-loans-${sessionEpoch}-${scopeView}`}
              baseCurrency={prefs.baseCurrency}
              locale={effectiveAppearance.locale}
              view={scopeView}
              onOpenSetup={() => navigate("/onboarding")}
            />
        )
      ) : activeView === "contracts" ? (
        !contractsEnabled ? (
          <StatePanel
            state="empty"
            testId="contracts-disabled-state"
            title={t("modules.contracts.title")}
            description={t("modules.contracts.description")}
            action={
              <Button
                variant="primary"
                size="sm"
                onClick={() => navigate("/onboarding")}
                data-testid="contracts-open-setup-btn"
              >
                {t("nav.onboarding")}
              </Button>
            }
          />
        ) : (
          <Contracts
              key={`contracts-${sessionEpoch}-${scopeView}`}
              baseCurrency={prefs.baseCurrency}
              workspaceTimeZone={prefs.timezone}
              locale={effectiveAppearance.locale}
              view={scopeView}
              contractsEnabled={contractsEnabled}
              receiptsEnabled={receiptsEnabled}
              subscriptionsCardsEnabled={subscriptionsCardsEnabled}
              investmentsEnabled={investmentsEnabled}
              initialDocumentId={
                new URLSearchParams(routeSearch).get("documentId") || null
              }
              initialSubscriptionId={
                new URLSearchParams(routeSearch).get("subscriptionId") || null
              }
              onOpenSetup={() => navigate("/onboarding")}
              onOpenDocument={(docId) =>
                navigate(`/receipts/${encodeURIComponent(docId)}`)
              }
              onOpenSubscriptions={() => navigate("/subscriptions")}
            />
        )
      ) : activeView === "personal_inflation" ? (
        !personalInflationEnabled ? (
          <StatePanel
            state="empty"
            testId="personal-inflation-disabled-state"
            title={t("modules.personal_inflation.title")}
            description={t("modules.personal_inflation.description")}
            action={
              <Button
                variant="primary"
                size="sm"
                onClick={() => navigate("/onboarding")}
                data-testid="personal-inflation-open-setup-btn"
              >
                {t("nav.onboarding")}
              </Button>
            }
          />
        ) : (
          <PersonalInflation
              key={`personal-inflation-${sessionEpoch}-${scopeView}`}
              baseCurrency={prefs.baseCurrency}
              locale={effectiveAppearance.locale}
              view={scopeView}
              personalInflationEnabled={personalInflationEnabled}
              receiptsModuleEnabled={receiptsEnabled}
              subscriptionsCardsEnabled={subscriptionsCardsEnabled}
              onOpenSetup={() => navigate("/onboarding")}
              onApplyInForecast={(rate) =>
                navigate(
                  `/forecast?inflationN=${encodeURIComponent(rate.n)}&inflationD=${encodeURIComponent(rate.d)}`,
                )
              }
            />
        )
      ) : activeView === "emergency_vault" ? (
        <EmergencyVault
            key={`emergency-vault-${sessionEpoch}-${scopeView}`}
            view={scopeView}
            emergencyVaultEnabled={emergencyVaultEnabled}
            onOpenSetup={() => navigate("/onboarding")}
          />
      ) : activeView === "family_allowances" ? (
        <Allowances
            key={`allowances-${sessionEpoch}`}
            familyAllowancesEnabled={familyAllowancesEnabled}
            onOpenSetup={() => navigate("/onboarding")}
          />
      ) : activeView === "business" ? (
        <Business
            key={`business-${sessionEpoch}-${prefs.workspaceId}`}
            workspaceKind={prefs.workspaceKind ?? "personal"}
            businessEnabled={Boolean(prefs.enabledModules.includes("business"))}
            onOpenSetup={() => navigate("/onboarding")}
            onWorkspaceSwitched={(targetWorkspaceId) => {
              const preservedLocale = effectiveAppearance.locale;
              clearFinancialQueryCache();
              prefsWorkspaceIdRef.current = null;
              setPrefs(null);
              resetScopeViewToAll();
              setPreviewAppearance(null);
              setSessionEpoch((n) => n + 1);
              broadcastSessionCleared("workspace-switch");
              void runGuardedWorkspaceSwitchNavigation({
                reloadPreferences: () => loadPreferences(preservedLocale),
                getCurrentGeneration: () => prefsGenerationRef.current,
                hasActiveSession: () => userRef.current !== null,
                expectedWorkspaceId: targetWorkspaceId,
                expectedWorkspaceKind: "business",
                onNavigate: () => navigate("/business"),
              });
            }}
          />
      ) : activeView === "accountant_pack" ? (
        <AccountantPackPage
          key={`accountant-pack-${sessionEpoch}-${prefs.workspaceId}`}
          workspaceKind={prefs.workspaceKind ?? "personal"}
          defaultPeriod={new Date().toISOString().slice(0, 7)}
          onOpenBusiness={() => navigate("/business")}
          onOpenExport={() => navigate("/export")}
        />
      ) : activeView === "security" ? (
        <SecurityAdmin
            embedded
            initialUser={user}
            onAuthChange={handleAuthChange}
          />
      ) : activeView === "onboarding" ? (
        <Onboarding
            initialPreferences={prefs}
            initialStep={(() => {
              const qs = new URLSearchParams(routeSearch);
              const rawStep = qs.get("step");
              if (rawStep === "1") return 1;
              if (rawStep === "2") return 2;
              if (rawStep === "3") return 3;
              if (rawStep === "4") return 4;
              const rawSection = qs.get("section");
              if (rawSection === "language") return 1;
              if (rawSection === "region") return 2;
              if (rawSection === "goals" || rawSection === "modules" || qs.has("module")) return 3;
              if (rawSection === "appearance") return 4;
              return null;
            })()}
            onLivePreview={(next) => {
              const merged = { ...next, motionMode: appearance.motionMode };
              setPreviewAppearance(merged);
              applyDocumentAppearance(merged);
            }}
            onCompleted={(saved) => {
              setPrefs(saved);
              setPreviewAppearance(null);
              setAppearance({
                theme: saved.theme,
                colorMode: saved.colorMode,
                layout: saved.layout,
                locale: saved.locale,
                motionMode: appearance.motionMode,
              });
              navigate("/dashboard");
            }}
          />
      ) : (
        <Dashboard
            key={`dashboard-${sessionEpoch}-${scopeView}`}
            prefs={prefs}
            userName={user.name ?? null}
            view={scopeView}
            investmentsModuleEnabled={investmentsEnabled}
            dataHealthEnabled={dataHealthEnabled}
            inboxModuleEnabled={inboxEnabled}
            contractsModuleEnabled={contractsEnabled}
            onViewChange={handleScopeViewChange}
            onOpenTransactions={() => navigate("/transactions")}
            onOpenCashflow={() => navigate("/cashflow")}
            onOpenAccounts={() => navigate("/accounts")}
            onOpenNetWorth={() => navigate("/net-worth")}
            onOpenDataHealth={(path) => navigate(path ?? "/data-health")}
            onOpenInbox={() => navigate("/inbox")}
            onOpenContracts={() => navigate("/contracts")}
            onOpenTreso={(topic) => openTreso(topic ?? "")}
            onNavigate={(path) => navigate(path)}
            onEditSetup={() => navigate("/onboarding")}
            onOpenSecurity={() => navigate("/security")}
            onDrillDown={handleDrillDown}
          />
        )}
        </Suspense>
      )}
    </AppShell>
    {cmdkOpen && prefs ? (
      <Suspense fallback={null}>
        <CommandPalette
          open={cmdkOpen}
          onOpenChange={setCmdkOpen}
          enabledModules={prefs.enabledModules}
          workspaceKind={prefs.workspaceKind ?? "personal"}
          view={scopeView}
          locale={effectiveAppearance.locale}
          colorMode={effectiveAppearance.colorMode}
          navMode={effectiveNavMode}
          privacyMasked={privacyMasked}
          onNavigate={(path) => navigate(path)}
          onTogglePrivacyMode={togglePrivacyMode}
          onToggleColorMode={() => {
            const nextColor: UiColorMode =
              effectiveAppearance.colorMode === "dark" ? "light" : "dark";
            startThemeRevealTransition(
              null,
              () => {
                void handleAppearanceSave({
                  theme: effectiveAppearance.theme,
                  colorMode: nextColor,
                  layout: effectiveAppearance.layout,
                  motionMode: effectiveAppearance.motionMode,
                });
              },
              effectiveAppearance.motionMode,
            );
          }}
          onToggleNavMode={() => {
            void handleNavModeChange(
              effectiveNavMode === "simple" ? "full" : "simple",
            );
          }}
          onAskTreso={(q) => {
            if (aiAssistantEnabled) {
              setPendingAssistantPrompt(q);
              navigate("/assistant");
            } else {
              openTreso(q);
            }
          }}
        />
      </Suspense>
    ) : null}
    {tresoOpen && prefs ? (
      <Suspense fallback={null}>
        <TresoDrawer
          open={tresoOpen}
          onOpenChange={(nextOpen) => {
            setTresoOpen(nextOpen);
            if (!nextOpen) {
              resetTresoGuide();
            }
          }}
          screenId={activeView}
          locale={effectiveAppearance.locale}
          userId={user.id}
          workspaceId={prefs.workspaceId}
          view={scopeView}
          baseCurrency={prefs.baseCurrency}
          aiAssistantEnabled={aiAssistantEnabled}
          enabledModules={prefs.enabledModules}
          workspaceKind={prefs.workspaceKind ?? "personal"}
          country={prefs.country ?? ""}
          workspaceTimeZone={prefs.timezone}
          initialQuery={tresoQuery}
          openIntent={tresoOpenIntent}
          onConsumeIntent={(requestId) =>
            setTresoOpenIntent((prev) =>
              prev && prev.requestId === requestId ? null : prev,
            )
          }
          activeGuideProvider={tresoGuideProvider}
          guideCallbackUrl={tresoGuideCallbackUrl}
          guideTestState={tresoGuideTestState}
          onCloseGuide={resetTresoGuide}
          onFocusProviderForm={handleFocusProviderForm}
          dismissedTipIds={userPrefs?.dismissedTresoTips ?? []}
          muted={Boolean(userPrefs?.tresoMuted)}
          onDismissTip={(tipId) => {
            const next = [
              ...new Set([...(userPrefs?.dismissedTresoTips ?? []), tipId]),
            ];
            setUserPrefs((prev) =>
              prev ? { ...prev, dismissedTresoTips: next } : prev,
            );
            void handleSaveUserPrefs({ dismissedTresoTips: next });
          }}
          onRestoreTip={(tipId) => {
            const next = (userPrefs?.dismissedTresoTips ?? []).filter(
              (id) => id !== tipId,
            );
            setUserPrefs((prev) =>
              prev ? { ...prev, dismissedTresoTips: next } : prev,
            );
            void handleSaveUserPrefs({ dismissedTresoTips: next });
          }}
          onRestoreTips={(tipIds) => {
            const removeSet = new Set(tipIds);
            const next = (userPrefs?.dismissedTresoTips ?? []).filter(
              (id) => !removeSet.has(id),
            );
            setUserPrefs((prev) =>
              prev ? { ...prev, dismissedTresoTips: next } : prev,
            );
            void handleSaveUserPrefs({ dismissedTresoTips: next });
          }}
          onResetDismissedTips={() => {
            setUserPrefs((prev) =>
              prev ? { ...prev, dismissedTresoTips: [] } : prev,
            );
            void handleSaveUserPrefs({ dismissedTresoTips: [] });
          }}
          onToggleMuted={(nextMuted) => {
            setUserPrefs((prev) =>
              prev ? { ...prev, tresoMuted: nextMuted } : prev,
            );
            void handleSaveUserPrefs({ tresoMuted: nextMuted });
          }}
          onNavigate={(path) => navigate(path)}
          onEditProposal={(proposal) => {
            setPendingEditProposal(proposal);
            setTresoOpen(false);
            const target =
              proposal.reviewPath ??
              (proposal.proposalKind === "propose_rule"
                ? "/rules"
                : proposal.proposalKind === "propose_budget"
                  ? "/budgets"
                  : proposal.proposalKind === "propose_goal"
                    ? "/goals"
                    : proposal.proposalKind === "propose_receipt_commit"
                      ? "/archive"
                      : proposal.proposalKind === "propose_refresh_free_quotes"
                        ? "/wealth"
                        : "/transactions");
            navigate(target);
          }}
        />
      </Suspense>
    ) : null}
    </TresoContextProvider>
    </MotionProvider>
  );
}

if (typeof document !== "undefined") {
  registerServiceWorker();
  const container = document.getElementById("root");
  if (container) {
    createRoot(container).render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <PrivacyModeProvider>
            <App />
          </PrivacyModeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
  }
}
