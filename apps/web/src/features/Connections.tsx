import type { View } from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  TechNote,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  Coins,
  Copy,
  FlaskConical,
  Globe,
  Info,
  KeyRound,
  Landmark,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  TrendingUp,
  Wallet,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { queryClient } from "../queryClient.js";
import {
  subscribeSessionClear,
  subscribeSessionUserChange,
} from "../session.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import { formatDecimalText } from "./metalsChartUtils.js";
import {
  buildEnableBankingConfigPayload,
  CONNECTION_PROVIDER_GUIDES,
  type ConnectionGuideProviderId,
  type GuideTestState,
  mapProviderTestErrorToKey,
  MARKET_BYOK_PROVIDER_IDS,
  type MarketByokProviderId,
  type MarketProviderTier,
  type ProviderTestResultEntry,
  resolveInitialBankRedirectDraft,
  resolveProviderTestMessage,
  resolveProviderTierLabelKey,
} from "./connectionsModel.js";

export interface MarketProviderStatusViewDto {
  readonly provider: MarketByokProviderId;
  readonly configured: boolean;
  readonly source: "vault" | "env" | "none";
  readonly tier: MarketProviderTier | null;
  readonly keyHint: string | null;
  readonly lastTestedAt: string | null;
  readonly lastTestOk: boolean | null;
  readonly canConfigure: boolean;
}

export interface MarketProviderTestResultDto {
  readonly provider: MarketByokProviderId;
  readonly tier: MarketProviderTier | null;
  readonly ok: boolean;
  readonly testedAt: string;
  readonly latencyMs: number;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly retryAfterSeconds: number | null;
  readonly sampleInstrument: string | null;
  readonly sampleCurrency: string | null;
  readonly samplePriceDecimal: string | null;
}

interface BankStatusDto {
  readonly provider: "enable_banking";
  readonly configured: boolean;
  readonly source: "env" | "vault" | "injected" | "none";
  readonly appIdMasked: string | null;
  readonly callbackUrl: string;
  readonly canConfigure: boolean;
}

interface FreeSourcesSummaryDto {
  readonly fxLatestDay: string | null;
  readonly fxForeignCurrencies: readonly string[];
  readonly goldPlLatestDay: string | null;
  readonly goldPlPriceDecimal: string | null;
  readonly activeWalletCount: number;
  readonly activeBondCount: number;
}

interface RefreshFreeResponseDto {
  readonly refreshedAt: string;
  readonly overallStatus: "ok" | "partial" | "error";
  readonly fx: {
    readonly status: "ok" | "partial" | "skipped" | "error";
    readonly quotesSaved: number;
    readonly latestDay: string | null;
  };
  readonly goldPl: {
    readonly status: "ok" | "skipped" | "error";
    readonly latestDay: string | null;
    readonly priceDecimal: string | null;
  };
  readonly wallets: {
    readonly status: "ok" | "partial" | "skipped" | "error";
    readonly attemptedCount: number;
    readonly refreshedCount: number;
    readonly failedCount: number;
  };
  readonly bonds: {
    readonly status: "local_computed";
    readonly activeCount: number;
  };
  readonly recomputedScopes: number;
}

interface AiSettingsBriefDto {
  readonly providerMode: "disabled" | "cloud_byok" | "local_operator";
  readonly cloudProvider: string | null;
  readonly hasApiKey: boolean;
  readonly consents: {
    readonly assistant: boolean;
  };
  readonly localOperator: {
    readonly available: boolean;
  };
}

export interface ConnectionsProps {
  readonly userId: string;
  readonly workspaceId: string;
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view: View;
  readonly focusedProvider?: ConnectionGuideProviderId | null;
  readonly onFocusedProviderHandled?: () => void;
  readonly onOpenGuide: (
    provider: ConnectionGuideProviderId,
    callbackUrl?: string | null,
  ) => void;
  readonly onGuideTestStateChange?: (
    provider: ConnectionGuideProviderId,
    state: GuideTestState,
  ) => void;
  readonly onNavigate: (path: string) => void;
}

const INPUT_CLASS = "tr-input";

const TEXTAREA_CLASS = "tr-input min-h-[112px] font-mono text-xs";

const EMPTY_MARKET_KEY_DRAFTS: Readonly<Record<MarketByokProviderId, string>> =
  {
    coingecko: "",
    twelvedata: "",
    metalpriceapi: "",
  };

const DEFAULT_MARKET_TIERS: Readonly<
  Record<MarketByokProviderId, MarketProviderTier>
> = {
  coingecko: "demo",
  twelvedata: "free",
  metalpriceapi: "free",
};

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

function formatDayDisplay(dayIso: string | null, fmtLocale: string): string {
  if (!dayIso) return "—";
  const parsed = new Date(`${dayIso.slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return dayIso;
  return new Intl.DateTimeFormat(fmtLocale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(parsed);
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

function renderMarketProviderIcon(
  provider: MarketByokProviderId,
): React.JSX.Element {
  switch (provider) {
    case "coingecko":
      return <Wallet className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />;
    case "twelvedata":
      return (
        <TrendingUp
          className="h-4 w-4 text-[var(--tr-accent)]"
          aria-hidden="true"
        />
      );
    case "metalpriceapi":
      return <Coins className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />;
  }
}

export function Connections({
  userId,
  workspaceId,
  locale,
  view,
  focusedProvider = null,
  onFocusedProviderHandled,
  onOpenGuide,
  onGuideTestStateChange,
  onNavigate,
}: ConnectionsProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [loadState, setLoadState] = React.useState<
    "loading" | "ready" | "error"
  >("loading");
  const [canConfigure, setCanConfigure] = React.useState(false);
  const [canWriteFreeRefresh, setCanWriteFreeRefresh] = React.useState(false);
  const [marketProviders, setMarketProviders] = React.useState<
    readonly MarketProviderStatusViewDto[]
  >([]);
  const [bankStatus, setBankStatus] = React.useState<BankStatusDto | null>(null);
  const [freeSummary, setFreeSummary] =
    React.useState<FreeSourcesSummaryDto | null>(null);
  const [aiStatus, setAiStatus] = React.useState<AiSettingsBriefDto | null>(
    null,
  );
  const [aiStatusState, setAiStatusState] = React.useState<
    "loading" | "ready" | "error"
  >("loading");

  // Ephemeral in-memory form drafts (never persisted; scrubbed on workspace/user/session transitions)
  const [marketKeyDrafts, setMarketKeyDrafts] = React.useState<
    Readonly<Record<MarketByokProviderId, string>>
  >(EMPTY_MARKET_KEY_DRAFTS);
  const [marketTierDrafts, setMarketTierDrafts] = React.useState<
    Readonly<Record<MarketByokProviderId, MarketProviderTier>>
  >(DEFAULT_MARKET_TIERS);
  const [expandedEditor, setExpandedEditor] =
    React.useState<ConnectionGuideProviderId | null>(null);

  const [bankAppIdDraft, setBankAppIdDraft] = React.useState("");
  const [bankPrivateKeyDraft, setBankPrivateKeyDraft] = React.useState("");
  const [bankRedirectUrlDraft, setBankRedirectUrlDraft] = React.useState("");

  const [savingProvider, setSavingProvider] =
    React.useState<ConnectionGuideProviderId | null>(null);
  const [testingProvider, setTestingProvider] =
    React.useState<MarketByokProviderId | null>(null);
  const [testResults, setTestResults] = React.useState<
    Partial<Record<MarketByokProviderId, ProviderTestResultEntry>>
  >({});

  const [deleteTarget, setDeleteTarget] = React.useState<
    "enable_banking" | MarketByokProviderId | null
  >(null);
  const [deleting, setDeleting] = React.useState(false);

  const [refreshingFree, setRefreshingFree] = React.useState(false);
  const [copyFeedback, setCopyFeedback] = React.useState<
    "copied" | "failed" | null
  >(null);

  const [notice, setNotice] = React.useState<{
    readonly tone: "success" | "error";
    readonly text: string;
  } | null>(null);

  const mountedRef = React.useRef(true);
  const sessionGenRef = React.useRef(0);
  const loadSeqRef = React.useRef(0);
  const expandedEditorRef = React.useRef<ConnectionGuideProviderId | null>(null);
  const loadControllerRef = React.useRef<AbortController | null>(null);
  const mutationControllerRef = React.useRef<AbortController | null>(null);
  const testControllerRef = React.useRef<AbortController | null>(null);
  const freeRefreshControllerRef = React.useRef<AbortController | null>(null);
  const copyTimerRef = React.useRef<number | null>(null);

  const marketInputRefs = React.useRef<
    Partial<Record<MarketByokProviderId, HTMLInputElement | null>>
  >({});
  const bankAppIdInputRef = React.useRef<HTMLInputElement | null>(null);
  const bankPrivateKeyRef = React.useRef<HTMLTextAreaElement | null>(null);
  const bankRedirectInputRef = React.useRef<HTMLInputElement | null>(null);

  const abortAllRequests = React.useCallback(() => {
    loadControllerRef.current?.abort();
    loadControllerRef.current = null;
    mutationControllerRef.current?.abort();
    mutationControllerRef.current = null;
    testControllerRef.current?.abort();
    testControllerRef.current = null;
    freeRefreshControllerRef.current?.abort();
    freeRefreshControllerRef.current = null;
  }, []);

  const scrubEnableBankingDrafts = React.useCallback(() => {
    if (bankAppIdInputRef.current) bankAppIdInputRef.current.value = "";
    if (bankPrivateKeyRef.current) bankPrivateKeyRef.current.value = "";
    if (bankRedirectInputRef.current) bankRedirectInputRef.current.value = "";
    if (mountedRef.current) {
      setBankAppIdDraft("");
      setBankPrivateKeyDraft("");
      setBankRedirectUrlDraft("");
    }
  }, []);

  const clearMarketKeyDraft = React.useCallback(
    (provider: MarketByokProviderId) => {
      const inputEl = marketInputRefs.current[provider];
      if (inputEl) inputEl.value = "";
      if (mountedRef.current) {
        setMarketKeyDrafts((prev) =>
          prev[provider] === "" ? prev : { ...prev, [provider]: "" },
        );
      }
    },
    [],
  );

  const clearMarketTestResult = React.useCallback(
    (provider: MarketByokProviderId) => {
      if (mountedRef.current) {
        setTestResults((prev) => {
          if (!(provider in prev)) return prev;
          const copy = { ...prev };
          delete copy[provider];
          return copy;
        });
      }
    },
    [],
  );

  const selectExpandedEditor = React.useCallback(
    (next: ConnectionGuideProviderId | null) => {
      const prev = expandedEditorRef.current;
      if (prev !== next) {
        if (prev === "enable_banking") {
          scrubEnableBankingDrafts();
        } else if (
          prev === "coingecko" ||
          prev === "twelvedata" ||
          prev === "metalpriceapi"
        ) {
          clearMarketKeyDraft(prev);
        }
      }
      expandedEditorRef.current = next;
      if (mountedRef.current) {
        setExpandedEditor(next);
      }
    },
    [scrubEnableBankingDrafts, clearMarketKeyDraft],
  );

  const scrubSensitiveDrafts = React.useCallback(() => {
    for (const id of MARKET_BYOK_PROVIDER_IDS) {
      const input = marketInputRefs.current[id];
      if (input) input.value = "";
    }
    scrubEnableBankingDrafts();
    expandedEditorRef.current = null;

    if (mountedRef.current) {
      setMarketKeyDrafts(EMPTY_MARKET_KEY_DRAFTS);
      setTestResults({});
      setExpandedEditor(null);
      setDeleteTarget(null);
    }
  }, [scrubEnableBankingDrafts]);

  const openEnableBankingEditor = React.useCallback(() => {
    selectExpandedEditor("enable_banking");
    setBankRedirectUrlDraft(resolveInitialBankRedirectDraft(bankStatus));
  }, [bankStatus, selectExpandedEditor]);

  const closeEnableBankingEditor = React.useCallback(() => {
    scrubEnableBankingDrafts();
    if (expandedEditorRef.current === "enable_banking") {
      selectExpandedEditor(null);
    }
  }, [scrubEnableBankingDrafts, selectExpandedEditor]);

  const loadAll = React.useCallback(async () => {
    loadControllerRef.current?.abort();
    const controller = new AbortController();
    loadControllerRef.current = controller;
    const gen = sessionGenRef.current;
    const seq = ++loadSeqRef.current;

    const isCurrentLoad = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      gen === sessionGenRef.current &&
      seq === loadSeqRef.current;

    setLoadState((prev) => (prev === "ready" ? "ready" : "loading"));
    try {
      const [providersRes, bankRes, valuationsRes, aiRes] = await Promise.all([
        fetch("/api/v1/market-providers", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
        fetch("/api/v1/banks/status", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
        fetch(`/api/v1/valuations/items?view=${encodeURIComponent(view)}`, {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
        fetch("/api/v1/ai/settings", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }).catch(() => null),
      ]);

      if (!isCurrentLoad()) {
        return;
      }

      if (!providersRes.ok || !bankRes.ok) {
        setLoadState("error");
        return;
      }

      const providersJson = (await providersRes.json()) as {
        providers: MarketProviderStatusViewDto[];
        canConfigure: boolean;
      };
      const bankJson = (await bankRes.json()) as BankStatusDto;
      const valuationsJson = valuationsRes.ok
        ? ((await valuationsRes.json()) as {
            freeSourcesSummary?: FreeSourcesSummaryDto;
            canWrite?: boolean;
          })
        : null;
      const aiJson =
        aiRes && aiRes.ok
          ? ((await aiRes.json().catch(() => null)) as AiSettingsBriefDto | null)
          : null;

      if (!isCurrentLoad()) {
        return;
      }

      const nextProviders = providersJson.providers ?? [];
      setMarketProviders(nextProviders);
      setCanConfigure(
        Boolean(providersJson.canConfigure || bankJson.canConfigure),
      );
      setBankStatus(bankJson);
      setFreeSummary(valuationsJson?.freeSourcesSummary ?? null);
      setCanWriteFreeRefresh(
        Boolean(
          valuationsJson?.canWrite ??
            providersJson.canConfigure ??
            bankJson.canConfigure,
        ),
      );
      setAiStatus(aiJson);
      setAiStatusState(aiJson ? "ready" : "error");

      setMarketTierDrafts((prev) => {
        const next: Record<MarketByokProviderId, MarketProviderTier> = {
          ...prev,
        };
        for (const p of nextProviders) {
          if (p.tier) {
            next[p.provider] = p.tier;
          }
        }
        return next;
      });
      setLoadState("ready");
    } catch {
      if (isCurrentLoad()) {
        setLoadState("error");
      }
    } finally {
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null;
      }
    }
  }, [view]);

  // Clear all unsaved key drafts immediately when userId or workspaceId transitions
  React.useEffect(() => {
    mountedRef.current = true;
    sessionGenRef.current += 1;
    abortAllRequests();
    scrubSensitiveDrafts();
    setNotice(null);
    setSavingProvider(null);
    setTestingProvider(null);
    setDeleting(false);
    setRefreshingFree(false);
    void loadAll();
    return () => {
      mountedRef.current = false;
      sessionGenRef.current += 1;
      abortAllRequests();
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [userId, workspaceId, loadAll, abortAllRequests, scrubSensitiveDrafts]);

  // Scrub in-memory key drafts on session clear, user switch, offline, pagehide, beforeunload, unmount
  React.useEffect(() => {
    const onScrub = () => {
      scrubSensitiveDrafts();
    };
    const onSessionTransition = () => {
      sessionGenRef.current += 1;
      abortAllRequests();
      scrubSensitiveDrafts();
      if (mountedRef.current) {
        setNotice(null);
        setSavingProvider(null);
        setTestingProvider(null);
        setDeleting(false);
        setRefreshingFree(false);
      }
    };
    window.addEventListener("offline", onScrub);
    window.addEventListener("pagehide", onScrub);
    window.addEventListener("beforeunload", onScrub);
    const unsubClear = subscribeSessionClear(onSessionTransition);
    const unsubUser = subscribeSessionUserChange(onSessionTransition);
    return () => {
      window.removeEventListener("offline", onScrub);
      window.removeEventListener("pagehide", onScrub);
      window.removeEventListener("beforeunload", onScrub);
      unsubClear();
      unsubUser();
      scrubSensitiveDrafts();
    };
  }, [abortAllRequests, scrubSensitiveDrafts]);

  // Focus & expand provider form when triggered from Treso ConnectionGuide
  React.useEffect(() => {
    if (!focusedProvider || loadState !== "ready") return;
    if (canConfigure && focusedProvider !== "ai_byok") {
      selectExpandedEditor(focusedProvider);
      if (focusedProvider === "enable_banking") {
        setBankRedirectUrlDraft(resolveInitialBankRedirectDraft(bankStatus));
      }
    }
    const spec = CONNECTION_PROVIDER_GUIDES[focusedProvider];
    const focusTimer = window.setTimeout(() => {
      const target =
        document.getElementById(spec.focusElementId) ??
        document.querySelector<HTMLElement>(
          `[data-connection-provider="${focusedProvider}"]`,
        );
      target?.scrollIntoView({ behavior: "smooth", block: "center" });
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLButtonElement
      ) {
        target.focus();
      }
      onFocusedProviderHandled?.();
    }, 60);
    return () => window.clearTimeout(focusTimer);
  }, [
    focusedProvider,
    loadState,
    canConfigure,
    bankStatus,
    selectExpandedEditor,
    onFocusedProviderHandled,
  ]);

  const statusByMarketProvider = React.useMemo(() => {
    const map = new Map<MarketByokProviderId, MarketProviderStatusViewDto>();
    for (const p of marketProviders) {
      map.set(p.provider, p);
    }
    return map;
  }, [marketProviders]);

  const connectionSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (loadState !== "ready") return [];
    const sigs: TresoSignalId[] = [];
    const anyTestFailed = Object.values(testResults).some((r) => r && !r.ok);
    const anyStoredError = marketProviders.some(
      (p) => p.configured && p.lastTestOk === false,
    );
    if (anyTestFailed || anyStoredError) {
      sigs.push("connection_test_failed", "connections_provider_error");
    }
    if (marketProviders.every((p) => !p.configured)) {
      sigs.push("connections_no_byok_provider");
    }
    if (aiStatusState === "ready" && aiStatus?.providerMode === "disabled") {
      sigs.push("ai_disabled_mode_a");
    }
    return sigs;
  }, [loadState, testResults, marketProviders, aiStatusState, aiStatus]);

  useTresoScreen({
    screenId: "connections",
    subTab: expandedEditor ?? "overview",
    realSignals: connectionSignals,
    entityHint: expandedEditor ?? "connections",
    dataState:
      loadState === "loading"
        ? "loading"
        : loadState === "error"
          ? "error"
          : "ready",
  });

  const handleCopyCallbackUrl = async () => {
    if (!bankStatus?.callbackUrl) return;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setCopyFeedback("failed");
      return;
    }
    try {
      await navigator.clipboard.writeText(bankStatus.callbackUrl);
      setCopyFeedback("copied");
      copyTimerRef.current = window.setTimeout(() => {
        setCopyFeedback(null);
        copyTimerRef.current = null;
      }, 2400);
    } catch {
      setCopyFeedback("failed");
      copyTimerRef.current = window.setTimeout(() => {
        setCopyFeedback(null);
        copyTimerRef.current = null;
      }, 3000);
    }
  };

  const handleRefreshFreeSources = async () => {
    if (!canWriteFreeRefresh || refreshingFree) return;
    setNotice(null);
    freeRefreshControllerRef.current?.abort();
    const controller = new AbortController();
    freeRefreshControllerRef.current = controller;
    const gen = sessionGenRef.current;
    const isCurrent = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      gen === sessionGenRef.current;

    setRefreshingFree(true);
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      if (!isCurrent()) return;
      const res = await fetch("/api/v1/valuations/refresh-free", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({}),
      });
      if (!isCurrent()) return;
      if (res.status === 429) {
        const retryHeader = res.headers.get("retry-after");
        const seconds =
          retryHeader && /^\d+$/.test(retryHeader.trim())
            ? Number(retryHeader.trim())
            : 30;
        setNotice({
          tone: "error",
          text: t("connections.free.cooldownError", { seconds }),
        });
        return;
      }
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        if (!isCurrent()) return;
        setNotice({
          tone: "error",
          text: t(mapProviderTestErrorToKey(errJson?.code)),
        });
        return;
      }
      const data = (await res.json()) as RefreshFreeResponseDto;
      if (!isCurrent()) return;
      setNotice({
        tone: data.overallStatus === "error" ? "error" : "success",
        text:
          data.overallStatus === "ok"
            ? t("connections.free.refreshedOk", {
                fxCount: data.fx.quotesSaved,
                walletsCount: data.wallets.refreshedCount,
              })
            : data.overallStatus === "partial"
              ? t("connections.free.refreshedPartial", {
                  fxCount: data.fx.quotesSaved,
                  walletsCount: data.wallets.refreshedCount,
                })
              : t("connections.errors.generic"),
      });
      void queryClient.invalidateQueries();
      await loadAll();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isCurrent()) {
        setNotice({
          tone: "error",
          text: t("connections.errors.generic"),
        });
      }
    } finally {
      if (freeRefreshControllerRef.current === controller) {
        freeRefreshControllerRef.current = null;
      }
      if (mountedRef.current && gen === sessionGenRef.current) {
        setRefreshingFree(false);
      }
    }
  };

  const handleSaveMarketProvider = async (
    event: React.FormEvent,
    provider: MarketByokProviderId,
  ) => {
    event.preventDefault();
    if (!canConfigure || savingProvider !== null) return;
    setNotice(null);

    const apiKey = marketKeyDrafts[provider].trim();
    if (apiKey.length === 0) {
      setNotice({
        tone: "error",
        text: t("connections.form.missingApiKey"),
      });
      return;
    }
    const tier = marketTierDrafts[provider];

    testControllerRef.current?.abort();
    testControllerRef.current = null;
    setTestingProvider(null);

    mutationControllerRef.current?.abort();
    const controller = new AbortController();
    mutationControllerRef.current = controller;
    const gen = sessionGenRef.current;
    const isCurrent = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      gen === sessionGenRef.current;

    setSavingProvider(provider);

    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      if (!isCurrent()) return;
      const res = await fetch(`/api/v1/market-providers/${provider}`, {
        method: "PUT",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey(`market-cfg-${provider}`),
        },
        body: JSON.stringify({ apiKey, tier }),
      });

      // Immediately clear plaintext draft in memory & DOM
      const inputEl = marketInputRefs.current[provider];
      if (inputEl) inputEl.value = "";
      if (mountedRef.current) {
        setMarketKeyDrafts((prev) => ({ ...prev, [provider]: "" }));
      }
      if (!isCurrent()) return;

      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        if (!isCurrent()) return;
        setNotice({
          tone: "error",
          text: t(mapProviderTestErrorToKey(errJson?.code)),
        });
        return;
      }

      const updated = (await res.json()) as MarketProviderStatusViewDto;
      if (!isCurrent()) return;
      setMarketProviders((prev) =>
        prev.some((p) => p.provider === provider)
          ? prev.map((p) => (p.provider === provider ? updated : p))
          : [...prev, updated],
      );
      setTestResults((prev) => {
        if (!(provider in prev)) return prev;
        const copy = { ...prev };
        delete copy[provider];
        return copy;
      });
      onGuideTestStateChange?.(provider, "idle");
      if (expandedEditorRef.current === provider) {
        selectExpandedEditor(null);
      }
      setNotice({
        tone: "success",
        text: t("connections.notices.keySaved", {
          provider: t(CONNECTION_PROVIDER_GUIDES[provider].nameKey),
        }),
      });
      void queryClient.invalidateQueries();
    } catch (err) {
      const inputEl = marketInputRefs.current[provider];
      if (inputEl) inputEl.value = "";
      if (mountedRef.current) {
        setMarketKeyDrafts((prev) => ({ ...prev, [provider]: "" }));
      }
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isCurrent()) {
        setNotice({
          tone: "error",
          text: t("connections.errors.generic"),
        });
      }
    } finally {
      if (mutationControllerRef.current === controller) {
        mutationControllerRef.current = null;
      }
      if (mountedRef.current && gen === sessionGenRef.current) {
        setSavingProvider(null);
      }
    }
  };

  const handleTestMarketProvider = async (provider: MarketByokProviderId) => {
    if (!canConfigure || testingProvider !== null) return;
    setNotice(null);

    testControllerRef.current?.abort();
    const controller = new AbortController();
    testControllerRef.current = controller;
    const gen = sessionGenRef.current;
    const isCurrent = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      gen === sessionGenRef.current;

    setTestingProvider(provider);
    onGuideTestStateChange?.(provider, "testing");

    const candidateKey = marketKeyDrafts[provider].trim();
    const testedUnsavedCandidate = candidateKey.length > 0;
    const tier = marketTierDrafts[provider];

    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      if (!isCurrent()) return;
      const bodyPayload: Record<string, unknown> = { tier };
      if (testedUnsavedCandidate) {
        bodyPayload.apiKey = candidateKey;
      }
      const res = await fetch(`/api/v1/market-providers/${provider}/test`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify(bodyPayload),
      });
      if (!isCurrent()) return;

      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        if (!isCurrent()) return;
        clearMarketTestResult(provider);
        onGuideTestStateChange?.(provider, "error");
        setNotice({
          tone: "error",
          text: t(mapProviderTestErrorToKey(errJson?.code)),
        });
        return;
      }

      const result = (await res.json()) as MarketProviderTestResultDto;
      if (!isCurrent()) return;

      const entry: ProviderTestResultEntry = {
        ok: result.ok,
        latencyMs: result.latencyMs,
        errorCode: result.errorCode,
        retryAfterSeconds: result.retryAfterSeconds,
        sampleInstrument: result.sampleInstrument,
        sampleCurrency: result.sampleCurrency,
        samplePriceDecimal: result.samplePriceDecimal,
        testedUnsavedCandidate,
      };
      setTestResults((prev) => ({ ...prev, [provider]: entry }));
      onGuideTestStateChange?.(provider, result.ok ? "ok" : "error");

      const formatted = resolveProviderTestMessage(
        t(CONNECTION_PROVIDER_GUIDES[provider].nameKey),
        entry,
      );
      setNotice({
        tone: formatted.tone,
        text: formatted.params
          ? t(formatted.key, formatted.params)
          : t(formatted.key),
      });

      // Sync persisted lastTestedAt / lastTestOk for saved vault probes regardless of result.ok
      if (!testedUnsavedCandidate) {
        await loadAll();
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isCurrent()) {
        clearMarketTestResult(provider);
        onGuideTestStateChange?.(provider, "error");
        setNotice({
          tone: "error",
          text: t("connections.errors.generic"),
        });
      }
    } finally {
      if (testControllerRef.current === controller) {
        testControllerRef.current = null;
      }
      if (mountedRef.current && gen === sessionGenRef.current) {
        setTestingProvider(null);
      }
    }
  };

  const handleSaveBankConfig = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canConfigure || savingProvider !== null) return;
    setNotice(null);

    const appId = bankAppIdDraft.trim();
    const privateKeyPem = bankPrivateKeyDraft.trim();
    if (!appId || !privateKeyPem) {
      setNotice({
        tone: "error",
        text: t("connections.form.enableMissingFields"),
      });
      return;
    }

    mutationControllerRef.current?.abort();
    const controller = new AbortController();
    mutationControllerRef.current = controller;
    const gen = sessionGenRef.current;
    const isCurrent = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      gen === sessionGenRef.current;

    setSavingProvider("enable_banking");
    onGuideTestStateChange?.("enable_banking", "testing");
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      if (!isCurrent()) return;
      const payload = buildEnableBankingConfigPayload({
        appId,
        privateKeyPem,
        redirectUrl: bankRedirectUrlDraft,
      });
      const res = await fetch("/api/v1/banks/config", {
        method: "PUT",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("connections-bank-cfg"),
        },
        body: JSON.stringify(payload),
      });

      if (bankPrivateKeyRef.current) bankPrivateKeyRef.current.value = "";
      if (mountedRef.current) {
        setBankPrivateKeyDraft("");
      }
      if (!isCurrent()) return;

      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        if (!isCurrent()) return;
        onGuideTestStateChange?.("enable_banking", "error");
        setNotice({
          tone: "error",
          text: t(mapProviderTestErrorToKey(errJson?.code)),
        });
        return;
      }

      const nextStatus = (await res.json()) as BankStatusDto;
      if (!isCurrent()) return;
      setBankStatus(nextStatus);
      scrubEnableBankingDrafts();
      if (expandedEditorRef.current === "enable_banking") {
        selectExpandedEditor(null);
      }
      onGuideTestStateChange?.("enable_banking", "ok");
      setNotice({
        tone: "success",
        text: t("connections.notices.bankConfigSaved"),
      });
      void queryClient.invalidateQueries();
    } catch (err) {
      if (bankPrivateKeyRef.current) bankPrivateKeyRef.current.value = "";
      if (mountedRef.current) {
        setBankPrivateKeyDraft("");
      }
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isCurrent()) {
        onGuideTestStateChange?.("enable_banking", "error");
        setNotice({
          tone: "error",
          text: t("connections.errors.generic"),
        });
      }
    } finally {
      if (mutationControllerRef.current === controller) {
        mutationControllerRef.current = null;
      }
      if (mountedRef.current && gen === sessionGenRef.current) {
        setSavingProvider(null);
      }
    }
  };

  const handleConfirmDelete = async () => {
    if (!canConfigure || !deleteTarget || deleting) return;
    const target = deleteTarget;
    setNotice(null);

    testControllerRef.current?.abort();
    testControllerRef.current = null;
    setTestingProvider(null);

    mutationControllerRef.current?.abort();
    const controller = new AbortController();
    mutationControllerRef.current = controller;
    const gen = sessionGenRef.current;
    const isCurrent = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      gen === sessionGenRef.current;

    setDeleting(true);
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      if (!isCurrent()) return;
      const endpoint =
        target === "enable_banking"
          ? "/api/v1/banks/config"
          : `/api/v1/market-providers/${target}`;
      const res = await fetch(endpoint, {
        method: "DELETE",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey(`conn-del-${target}`),
        },
      });
      if (!isCurrent()) return;

      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        if (!isCurrent()) return;
        setDeleteTarget(null);
        setNotice({
          tone: "error",
          text: t(mapProviderTestErrorToKey(errJson?.code)),
        });
        return;
      }

      if (target === "enable_banking") {
        const nextBank = (await res.json()) as BankStatusDto;
        if (!isCurrent()) return;
        setBankStatus(nextBank);
        scrubEnableBankingDrafts();
        if (expandedEditorRef.current === "enable_banking") {
          selectExpandedEditor(null);
        }
        onGuideTestStateChange?.("enable_banking", "idle");
        setNotice({
          tone: "success",
          text: t("connections.notices.bankConfigDeleted"),
        });
      } else {
        const nextProvider = (await res.json()) as MarketProviderStatusViewDto;
        if (!isCurrent()) return;
        setMarketProviders((prev) =>
          prev.map((p) => (p.provider === target ? nextProvider : p)),
        );
        clearMarketKeyDraft(target);
        clearMarketTestResult(target);
        if (expandedEditorRef.current === target) {
          selectExpandedEditor(null);
        }
        onGuideTestStateChange?.(target, "idle");
        setNotice({
          tone: "success",
          text: t("connections.notices.keyDeleted", {
            provider: t(CONNECTION_PROVIDER_GUIDES[target].nameKey),
          }),
        });
      }
      setDeleteTarget(null);
      void queryClient.invalidateQueries();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isCurrent()) {
        setDeleteTarget(null);
        setNotice({
          tone: "error",
          text: t("connections.errors.generic"),
        });
      }
    } finally {
      if (mutationControllerRef.current === controller) {
        mutationControllerRef.current = null;
      }
      if (mountedRef.current && gen === sessionGenRef.current) {
        setDeleting(false);
      }
    }
  };

  if (loadState === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="connections-loading-state"
        title={t("connections.loadingTitle")}
        description={t("connections.loadingDescription")}
      />
    );
  }

  if (loadState === "error") {
    return (
      <StatePanel
        state="error"
        testId="connections-error-state"
        title={t("connections.errorTitle")}
        description={t("connections.errorDescription")}
        action={
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => void loadAll()}
          >
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  const enableSpec = CONNECTION_PROVIDER_GUIDES.enable_banking;
  const aiSpec = CONNECTION_PROVIDER_GUIDES.ai_byok;
  const enableFormOpen = canConfigure && expandedEditor === "enable_banking";

  return (
    <div className="space-y-6" data-testid="connections-page">
      {/* Page Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="tr-heading text-2xl font-bold tracking-tight">
              {t("connections.title")}
            </h1>
            <Badge variant="accent" className="inline-flex items-center gap-1">
              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("connections.byokBadge")}</span>
            </Badge>
          </div>
          <p className="tr-muted max-w-3xl text-sm">
            {t("connections.subtitle")}
          </p>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="connections-refresh-status-btn"
          onClick={() => void loadAll()}
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          <span>{t("connections.refreshPage")}</span>
        </Button>
      </div>

      {/* Notice Banner */}
      {notice ? (
        <div
          role={notice.tone === "error" ? "alert" : "status"}
          data-testid="connections-notice"
          className={
            notice.tone === "error"
              ? "flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-3 text-sm text-[var(--tr-danger-fg)]"
              : "flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-success)] bg-[var(--tr-success-soft)] px-4 py-3 text-sm text-[var(--tr-success-fg)]"
          }
        >
          {notice.tone === "error" ? (
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0"
              aria-hidden="true"
            />
          ) : (
            <CheckCircle2
              className="mt-0.5 h-4 w-4 shrink-0"
              aria-hidden="true"
            />
          )}
          <span className="min-w-0 break-words">{notice.text}</span>
        </div>
      ) : null}

      {/* Read-only RBAC banner for member / viewer */}
      {!canConfigure ? (
        <div
          role="status"
          data-testid="connections-readonly-banner"
          className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-4 py-3 text-xs text-[var(--tr-fg)]"
        >
          <Lock
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
          <div className="min-w-0 space-y-0.5">
            <p className="font-semibold">
              {t("connections.readOnlyBannerTitle")}
            </p>
            <p className="tr-muted">
              {canWriteFreeRefresh
                ? t("connections.readOnlyBannerMember")
                : t("connections.readOnlyBannerViewer")}
            </p>
          </div>
        </div>
      ) : null}

      {/* Section 1: Free Zero-Key Official Sources */}
      <Card data-testid="connections-free-sources-card">
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Globe
                  className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <CardTitle>{t("connections.free.title")}</CardTitle>
                <Badge variant="accent">{t("connections.free.badge")}</Badge>
              </div>
              <CardDescription>
                {t("connections.free.description")}
              </CardDescription>
            </div>

            <div className="flex flex-col items-start gap-1.5 sm:items-end">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="connections-open-valuations-btn"
                  onClick={() => onNavigate("/valuations")}
                >
                  <TrendingUp className="h-4 w-4" aria-hidden="true" />
                  <span>{t("connections.actions.openValuations")}</span>
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={refreshingFree || !canWriteFreeRefresh}
                  data-testid="connections-refresh-free-btn"
                  onClick={() => void handleRefreshFreeSources()}
                >
                  {refreshingFree ? (
                    <Loader2
                      className="h-4 w-4 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>
                    {refreshingFree
                      ? t("connections.free.refreshing")
                      : t("connections.free.refreshButton")}
                  </span>
                </Button>
              </div>
              {!canWriteFreeRefresh ? (
                <span className="tr-muted text-[11px]">
                  {t("connections.free.viewerDisabledHint")}
                </span>
              ) : null}
            </div>
          </div>
        </CardHeader>

        <CardContent>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {/* NBP / ECB FX */}
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5 space-y-1.5">
              <div className="flex items-center gap-2">
                <Landmark
                  className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <p className="text-xs font-semibold text-[var(--tr-fg)]">
                  {t("connections.free.fxTitle")}
                </p>
              </div>
              <p className="tr-muted text-xs">
                {freeSummary?.fxLatestDay
                  ? t("connections.free.fxLatest", {
                      date: formatDayDisplay(freeSummary.fxLatestDay, fmtLocale),
                    })
                  : freeSummary && freeSummary.fxForeignCurrencies.length > 0
                    ? t("connections.free.fxCurrencies", {
                        currencies: freeSummary.fxForeignCurrencies.join(", "),
                      })
                    : t("connections.free.fxNone")}
              </p>
              {freeSummary?.fxLatestDay &&
              freeSummary.fxForeignCurrencies.length > 0 ? (
                <p className="font-mono text-[11px] tr-muted">
                  {t("connections.free.fxCurrencies", {
                    currencies: freeSummary.fxForeignCurrencies.join(", "),
                  })}
                </p>
              ) : null}
            </div>

            {/* NBP Gold PLN/g */}
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5 space-y-1.5">
              <div className="flex items-center gap-2">
                <Coins
                  className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <p className="text-xs font-semibold text-[var(--tr-fg)]">
                  {t("connections.free.goldTitle")}
                </p>
              </div>
              <p className="tr-muted text-xs">
                {freeSummary?.goldPlPriceDecimal && freeSummary.goldPlLatestDay
                  ? t("connections.free.goldLatest", {
                      price: formatDecimalText(
                        freeSummary.goldPlPriceDecimal,
                        fmtLocale,
                        2,
                      ),
                      date: formatDayDisplay(
                        freeSummary.goldPlLatestDay,
                        fmtLocale,
                      ),
                    })
                  : t("connections.free.goldPending")}
              </p>
            </div>

            {/* On-chain crypto wallets */}
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5 space-y-1.5">
              <div className="flex items-center gap-2">
                <Wallet
                  className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <p className="text-xs font-semibold text-[var(--tr-fg)]">
                  {t("connections.free.walletsTitle")}
                </p>
              </div>
              <p className="tr-muted text-xs">
                {t("connections.free.walletsCount", {
                  count: freeSummary?.activeWalletCount ?? 0,
                })}
              </p>
            </div>

            {/* PL Treasury Bonds */}
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5 space-y-1.5">
              <div className="flex items-center gap-2">
                <ShieldCheck
                  className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <p className="text-xs font-semibold text-[var(--tr-fg)]">
                  {t("connections.free.bondsTitle")}
                </p>
              </div>
              <p className="tr-muted text-xs">
                {t("connections.free.bondsCount", {
                  count: freeSummary?.activeBondCount ?? 0,
                })}
              </p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Section 2: 5 Personal BYOK Provider Cards */}
      <section className="space-y-4" aria-label={t("connections.byok.sectionTitle")}>
        <div className="space-y-1">
          <h2 className="tr-heading text-lg font-bold tracking-tight">
            {t("connections.byok.sectionTitle")}
          </h2>
          <p className="tr-muted max-w-3xl text-sm">
            {t("connections.byok.sectionDescription")}
          </p>
        </div>

        <div
          className="grid grid-cols-1 gap-4 lg:grid-cols-2"
          data-testid="connections-byok-grid"
        >
          {/* Card 1: Enable Banking (PSD2 AIS) */}
          <Card
            data-testid="connection-card-enable_banking"
            data-connection-provider="enable_banking"
            className="flex flex-col lg:col-span-2"
          >
            <CardHeader>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)]">
                    <Landmark
                      className="h-4 w-4 text-[var(--tr-accent)]"
                      aria-hidden="true"
                    />
                  </div>
                  <div className="min-w-0">
                    <CardTitle>{t(enableSpec.nameKey)}</CardTitle>
                    <p className="tr-muted text-xs">
                      {t(enableSpec.planLabelKey)}
                    </p>
                  </div>
                </div>
                <Badge
                  variant={
                    bankStatus?.configured
                      ? "accent"
                      : "default"
                  }
                  data-testid="connection-status-enable_banking"
                >
                  {bankStatus?.source === "vault"
                    ? t("connections.status.connected")
                    : bankStatus?.source === "env" ||
                        bankStatus?.source === "injected"
                      ? t("connections.status.envConnected")
                      : t("connections.status.notConfigured")}
                </Badge>
              </div>
              <CardDescription className="pt-1">
                {t(enableSpec.shortDescriptionKey)}
              </CardDescription>
            </CardHeader>

            <CardContent className="space-y-4">
              {/* Honest caveat */}
              <div className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs">
                <Info
                  className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <p className="tr-muted leading-relaxed">
                  {t(enableSpec.caveatKey)}
                </p>
              </div>

              {/* Masked status & copyable callback URL */}
              {bankStatus ? (
                <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs">
                  {bankStatus.appIdMasked ? (
                    <p className="font-mono text-[var(--tr-fg)]">
                      {t("connections.status.keyHint", {
                        hint: bankStatus.appIdMasked,
                      })}
                    </p>
                  ) : null}
                  <div className="space-y-1">
                    <p className="font-semibold text-[var(--tr-fg)]">
                      {t("connections.form.enableRedirectLabel")}
                    </p>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <code className="min-w-0 flex-1 break-all rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--tr-fg-muted)]">
                        {bankStatus.callbackUrl}
                      </code>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="shrink-0 self-start sm:self-auto"
                        data-testid="connections-enable-copy-callback"
                        onClick={() => void handleCopyCallbackUrl()}
                      >
                        {copyFeedback === "copied" ? (
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        <span>
                          {copyFeedback === "copied"
                            ? t("connections.actions.copied")
                            : t("connections.actions.copyCallbackUrl")}
                        </span>
                      </Button>
                    </div>
                    {copyFeedback ? (
                      <p
                        role="status"
                        aria-live="polite"
                        data-testid="connections-copy-feedback"
                        className={
                          copyFeedback === "failed"
                            ? "text-[11px] font-medium text-[var(--tr-danger)]"
                            : "text-[11px] font-medium text-[var(--tr-success-fg)]"
                        }
                      >
                        {copyFeedback === "copied"
                          ? t("connections.actions.copiedNotice")
                          : t("connections.actions.copyFailedNotice")}
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {/* Action triggers */}
              <div className="flex flex-wrap items-center gap-2">
                {canConfigure && !bankStatus?.configured && !enableFormOpen ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    data-testid="connection-configure-btn-enable_banking"
                    onClick={openEnableBankingEditor}
                  >
                    <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("connections.actions.configure")}</span>
                  </Button>
                ) : null}

                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="connections-guide-btn-enable_banking"
                  onClick={() =>
                    onOpenGuide(
                      "enable_banking",
                      bankStatus?.callbackUrl ?? null,
                    )
                  }
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {t("connections.actions.connectWithTreso", {
                      minutes: enableSpec.setupMinutes,
                    })}
                  </span>
                </Button>

                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="connections-open-banks-btn"
                  onClick={() => onNavigate("/banks")}
                >
                  <span>{t("connections.actions.openBanks")}</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>

                {canConfigure && bankStatus?.configured ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="connections-edit-enable_banking"
                    onClick={() => {
                      if (expandedEditor === "enable_banking") {
                        closeEnableBankingEditor();
                      } else {
                        openEnableBankingEditor();
                      }
                    }}
                  >
                    <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("connections.actions.rotateKey")}</span>
                  </Button>
                ) : null}

                {canConfigure && bankStatus?.source === "vault" ? (
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    data-testid="connection-delete-btn-enable_banking"
                    onClick={() => setDeleteTarget("enable_banking")}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("connections.actions.deleteKey")}</span>
                  </Button>
                ) : null}
              </div>

              {/* Owner-only inline Enable Banking vault form */}
              {enableFormOpen ? (
                <form
                  onSubmit={(e) => void handleSaveBankConfig(e)}
                  className="space-y-3 border-t border-[var(--tr-border)] pt-3"
                  data-testid="connection-form-enable_banking"
                >
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label
                        htmlFor="connection-enable-banking-app-id"
                        className="text-xs font-semibold text-[var(--tr-fg)]"
                      >
                        {t("connections.form.enableAppIdLabel")}
                      </label>
                      <input
                        ref={bankAppIdInputRef}
                        id="connection-enable-banking-app-id"
                        type="text"
                        value={bankAppIdDraft}
                        onChange={(e) => setBankAppIdDraft(e.target.value)}
                        placeholder={t("connections.form.enableAppIdPlaceholder")}
                        className={INPUT_CLASS}
                        autoComplete="off"
                        spellCheck={false}
                        data-testid="connection-enable-appid-input"
                      />
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="connection-enable-banking-redirect"
                        className="text-xs font-semibold text-[var(--tr-fg)]"
                      >
                        {t("banks.config.redirectOverrideLabel")}
                      </label>
                      <input
                        ref={bankRedirectInputRef}
                        id="connection-enable-banking-redirect"
                        type="url"
                        value={bankRedirectUrlDraft}
                        onChange={(e) => setBankRedirectUrlDraft(e.target.value)}
                        placeholder={bankStatus?.callbackUrl ?? ""}
                        className={INPUT_CLASS}
                        autoComplete="off"
                        spellCheck={false}
                        data-testid="connection-enable-redirect-input"
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor="connection-enable-banking-pem"
                      className="text-xs font-semibold text-[var(--tr-fg)]"
                    >
                      {t("connections.form.enablePrivateKeyLabel")}
                    </label>
                    <textarea
                      ref={bankPrivateKeyRef}
                      id="connection-enable-banking-pem"
                      value={bankPrivateKeyDraft}
                      onChange={(e) => setBankPrivateKeyDraft(e.target.value)}
                      placeholder={t(
                        "connections.form.enablePrivateKeyPlaceholder",
                      )}
                      className={TEXTAREA_CLASS}
                      spellCheck={false}
                      data-testid="connection-enable-pem-input"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      disabled={savingProvider !== null}
                      data-testid="connection-save-btn-enable_banking"
                    >
                      <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        {savingProvider === "enable_banking"
                          ? t("common.saving")
                          : t("connections.actions.saveKey")}
                      </span>
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="connection-cancel-btn-enable_banking"
                      onClick={closeEnableBankingEditor}
                    >
                      {t("common.cancel")}
                    </Button>
                  </div>
                </form>
              ) : null}
            </CardContent>
          </Card>

          {/* Cards 2–4: Market BYOK Providers (CoinGecko, Twelve Data, MetalpriceAPI) */}
          {MARKET_BYOK_PROVIDER_IDS.map((provider) => {
            const spec = CONNECTION_PROVIDER_GUIDES[provider];
            const status = statusByMarketProvider.get(provider) ?? {
              provider,
              configured: false,
              source: "none" as const,
              tier: spec.defaultTier,
              keyHint: null,
              lastTestedAt: null,
              lastTestOk: null,
              canConfigure,
            };
            const selectedTier =
              marketTierDrafts[provider] ?? spec.defaultTier ?? "free";
            const draftKey = marketKeyDrafts[provider];
            const testResult = testResults[provider] ?? null;
            const isTesting = testingProvider === provider;
            const isSaving = savingProvider === provider;
            const showForm = canConfigure && expandedEditor === provider;
            const lastTestedFormatted = formatDateTimeDisplay(
              status.lastTestedAt,
              fmtLocale,
            );

            return (
              <Card
                key={provider}
                data-testid={`connection-card-${provider}`}
                data-connection-provider={provider}
                className="flex flex-col"
              >
                <CardHeader>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)]">
                        {renderMarketProviderIcon(provider)}
                      </div>
                      <div className="min-w-0">
                        <CardTitle>{t(spec.nameKey)}</CardTitle>
                        <p className="tr-muted text-xs">
                          {t(spec.planLabelKey)}
                        </p>
                      </div>
                    </div>
                    <Badge
                      variant={status.configured ? "accent" : "default"}
                      data-testid={`connection-status-${provider}`}
                    >
                      {status.source === "vault"
                        ? t("connections.status.connected")
                        : status.source === "env"
                          ? t("connections.status.envConnected")
                          : t("connections.status.notConfigured")}
                    </Badge>
                  </div>
                  <CardDescription className="pt-1">
                    {t(spec.shortDescriptionKey)}
                  </CardDescription>
                </CardHeader>

                <CardContent className="space-y-4">
                  {/* Honest caveat */}
                  <div className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs">
                    <Info
                      className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                      aria-hidden="true"
                    />
                    <p className="tr-muted leading-relaxed">
                      {t(spec.caveatKey)}
                    </p>
                  </div>

                  {/* Masked status summary when configured */}
                  {status.configured ? (
                    <div
                      data-testid={`connection-meta-${provider}`}
                      className="space-y-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        {status.keyHint ? (
                          <span
                            className="font-mono font-medium text-[var(--tr-fg)]"
                            data-testid={`connection-key-hint-${provider}`}
                          >
                            {t("connections.status.keyHint", {
                              hint: status.keyHint,
                            })}
                          </span>
                        ) : null}
                        {status.tier ? (
                          <span className="tr-muted">
                            {t("connections.status.tierLabel", {
                              tier: t(
                                resolveProviderTierLabelKey(
                                  provider,
                                  status.tier,
                                ),
                              ),
                            })}
                          </span>
                        ) : null}
                      </div>
                      {lastTestedFormatted && status.lastTestOk !== null ? (
                        <p
                          className={
                            status.lastTestOk
                              ? "text-[var(--tr-success-fg)]"
                              : "text-[var(--tr-warn-fg)]"
                          }
                        >
                          {status.lastTestOk
                            ? t("connections.status.lastTestedOk", {
                                date: lastTestedFormatted,
                              })
                            : t("connections.status.lastTestedError", {
                                date: lastTestedFormatted,
                              })}
                        </p>
                      ) : null}
                      {status.source === "env" ? (
                        <p className="tr-muted">
                          {t("connections.form.envManagedNote")}
                        </p>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Session test result callout */}
                  {testResult ? (() => {
                    const formatted = resolveProviderTestMessage(
                      t(spec.nameKey),
                      testResult,
                    );
                    return (
                      <div
                        role={testResult.ok ? "status" : "alert"}
                        data-testid={`connection-test-result-${provider}`}
                        className={
                          testResult.ok
                            ? "flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-success)] bg-[var(--tr-success-soft)] px-3 py-2 text-xs text-[var(--tr-success-fg)]"
                            : "flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs text-[var(--tr-danger-fg)]"
                        }
                      >
                        {testResult.ok ? (
                          <CheckCircle2
                            className="mt-0.5 h-3.5 w-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        ) : (
                          <AlertTriangle
                            className="mt-0.5 h-3.5 w-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                        <span className="min-w-0 break-words">
                          {formatted.params
                            ? t(formatted.key, formatted.params)
                            : t(formatted.key)}
                        </span>
                      </div>
                    );
                  })() : null}

                  {/* Actions bar */}
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      data-testid={`connections-guide-btn-${provider}`}
                      onClick={() => onOpenGuide(provider, null)}
                    >
                      <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        {t("connections.actions.connectWithTreso", {
                          minutes: spec.setupMinutes,
                        })}
                      </span>
                    </Button>

                    {canConfigure && !status.configured && !showForm ? (
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        data-testid={`connection-configure-btn-${provider}`}
                        onClick={() => selectExpandedEditor(provider)}
                      >
                        <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("connections.actions.configure")}</span>
                      </Button>
                    ) : null}

                    {canConfigure && status.configured && !showForm ? (
                      <>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={testingProvider !== null}
                          data-testid={`connection-test-btn-${provider}`}
                          onClick={() => void handleTestMarketProvider(provider)}
                        >
                          {isTesting ? (
                            <Loader2
                              className="h-3.5 w-3.5 animate-spin"
                              aria-hidden="true"
                            />
                          ) : (
                            <FlaskConical
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                          )}
                          <span>
                            {isTesting
                              ? t("connections.actions.testing")
                              : t("connections.actions.testKey")}
                          </span>
                        </Button>

                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          data-testid={`connection-edit-btn-${provider}`}
                          onClick={() => selectExpandedEditor(provider)}
                        >
                          <KeyRound
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>{t("connections.actions.rotateKey")}</span>
                        </Button>

                        {status.source === "vault" ? (
                          <Button
                            type="button"
                            variant="danger"
                            size="sm"
                            data-testid={`connection-delete-btn-${provider}`}
                            onClick={() => setDeleteTarget(provider)}
                          >
                            <Trash2
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>{t("connections.actions.deleteKey")}</span>
                          </Button>
                        ) : null}
                      </>
                    ) : null}
                  </div>

                  {/* Owner-only inline BYOK key form */}
                  {showForm ? (
                    <form
                      onSubmit={(e) => void handleSaveMarketProvider(e, provider)}
                      className="space-y-3 border-t border-[var(--tr-border)] pt-3"
                      data-testid={`connection-form-${provider}`}
                    >
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="space-y-1">
                          <label
                            htmlFor={`connection-key-${provider}`}
                            className="text-xs font-semibold text-[var(--tr-fg)]"
                          >
                            {t("connections.form.apiKeyLabel")}
                          </label>
                          <input
                            ref={(el) => {
                              marketInputRefs.current[provider] = el;
                            }}
                            id={`connection-key-${provider}`}
                            type="password"
                            value={draftKey}
                            onChange={(e) =>
                              setMarketKeyDrafts((prev) => ({
                                ...prev,
                                [provider]: e.target.value,
                              }))
                            }
                            placeholder={t("connections.form.apiKeyPlaceholder")}
                            className={INPUT_CLASS}
                            autoComplete="new-password"
                            spellCheck={false}
                            data-testid={`connection-key-input-${provider}`}
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="text-xs font-semibold text-[var(--tr-fg)]">
                            {t("connections.form.tierSelectLabel")}
                          </label>
                          <Select
                            value={selectedTier}
                            onValueChange={(nextTier) =>
                              setMarketTierDrafts((prev) => ({
                                ...prev,
                                [provider]: nextTier as MarketProviderTier,
                              }))
                            }
                          >
                            <SelectTrigger
                              aria-label={t("connections.form.tierSelectLabel")}
                              data-testid={`connection-tier-select-${provider}`}
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                {spec.tierOptions.map((tierOption) => (
                                  <SelectItem
                                    key={tierOption}
                                    value={tierOption}
                                  >
                                    {t(
                                      resolveProviderTierLabelKey(
                                        provider,
                                        tierOption,
                                      ),
                                    )}
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="submit"
                          variant="primary"
                          size="sm"
                          disabled={
                            savingProvider !== null ||
                            draftKey.trim().length === 0
                          }
                          data-testid={`connection-save-btn-${provider}`}
                        >
                          <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>
                            {isSaving
                              ? t("common.saving")
                              : t("connections.actions.saveKey")}
                          </span>
                        </Button>

                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={
                            testingProvider !== null ||
                            (draftKey.trim().length === 0 && !status.configured)
                          }
                          data-testid={`connection-test-btn-${provider}`}
                          onClick={() => void handleTestMarketProvider(provider)}
                        >
                          {isTesting ? (
                            <Loader2
                              className="h-3.5 w-3.5 animate-spin"
                              aria-hidden="true"
                            />
                          ) : (
                            <FlaskConical
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                          )}
                          <span>
                            {isTesting
                              ? t("connections.actions.testing")
                              : t("connections.actions.testKey")}
                          </span>
                        </Button>

                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          data-testid={`connection-cancel-btn-${provider}`}
                          onClick={() => {
                            clearMarketKeyDraft(provider);
                            clearMarketTestResult(provider);
                            selectExpandedEditor(null);
                          }}
                        >
                          {t("common.cancel")}
                        </Button>
                      </div>
                    </form>
                  ) : null}
                </CardContent>
              </Card>
            );
          })}

          {/* Card 5: AI / Treso Mode B Link Card */}
          <Card
            id="connection-card-ai_byok"
            data-testid="connection-card-ai_byok"
            data-connection-provider="ai_byok"
            className="flex flex-col"
          >
            <CardHeader>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)]">
                    <Bot
                      className="h-4 w-4 text-[var(--tr-accent)]"
                      aria-hidden="true"
                    />
                  </div>
                  <div className="min-w-0">
                    <CardTitle>{t(aiSpec.nameKey)}</CardTitle>
                    <p className="tr-muted text-xs">{t(aiSpec.planLabelKey)}</p>
                  </div>
                </div>
                <Badge
                  variant={
                    aiStatusState === "error"
                      ? "warn"
                      : aiStatus && aiStatus.providerMode !== "disabled"
                        ? "accent"
                        : "default"
                  }
                  data-testid="connection-status-ai_byok"
                >
                  {aiStatusState === "error"
                    ? t("connections.providers.ai_byok.unknownStatus")
                    : aiStatus?.providerMode === "cloud_byok"
                      ? t("connections.providers.ai_byok.activeStatus")
                      : aiStatus?.providerMode === "local_operator"
                        ? t("connections.providers.ai_byok.localStatus")
                        : t("connections.providers.ai_byok.disabledStatus")}
                </Badge>
              </div>
              <CardDescription className="pt-1">
                {t(aiSpec.shortDescriptionKey)}
              </CardDescription>
            </CardHeader>

            <CardContent className="space-y-4">
              <div className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs">
                <Info
                  className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <p className="tr-muted leading-relaxed">
                  {t(aiSpec.caveatKey)}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="connections-guide-btn-ai_byok"
                  onClick={() => onOpenGuide("ai_byok", null)}
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {t("connections.actions.connectWithTreso", {
                      minutes: aiSpec.setupMinutes,
                    })}
                  </span>
                </Button>

                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  data-testid="connections-open-ai-settings-btn"
                  onClick={() => onNavigate("/settings/ai")}
                >
                  <span>{t("connections.actions.openAiSettings")}</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      </section>

      {/* Section 3: Collapsed Security & Scope Isolation TechNote */}
      <TechNote
        summary={t("connections.techNote.summary")}
        testId="connections-security-technote"
      >
        <p>{t("connections.techNote.encryptionBody")}</p>
        <p>{t("connections.techNote.isolationBody")}</p>
      </TechNote>

      {/* Delete confirmation dialog */}
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDeleteTarget(null);
          }
        }}
      >
        <DialogContent data-testid="connections-delete-dialog">
          <DialogHeader>
            <DialogTitle>
              {deleteTarget
                ? t("connections.deleteDialog.title", {
                    provider: t(
                      CONNECTION_PROVIDER_GUIDES[deleteTarget].nameKey,
                    ),
                  })
                : ""}
            </DialogTitle>
            <DialogDescription>
              {deleteTarget === "enable_banking"
                ? t("connections.deleteDialog.bankDescription")
                : t("connections.deleteDialog.marketDescription")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={deleting}
              >
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              size="sm"
              disabled={deleting}
              data-testid="connections-delete-confirm-btn"
              onClick={() => void handleConfirmDelete()}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {deleting
                  ? t("connections.actions.deleting")
                  : t("connections.deleteDialog.confirm")}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
