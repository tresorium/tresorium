import { useQuery } from "@tanstack/react-query";
import type { View, Visibility } from "@tresorium/core";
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
  getLocaleDecimalSeparator,
  MoneyAmount,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  TresoAvatar,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowRight,
  Calendar,
  CheckCircle2,
  Coins,
  FileSpreadsheet,
  Globe,
  Info,
  KeyRound,
  Landmark,
  Loader2,
  Lock,
  Plug,
  RefreshCw,
  Save,
  ShieldCheck,
  TrendingUp,
  Wallet,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import {
  financialQueryKey,
  queryClient,
  STALE_TIME_MS,
} from "../queryClient.js";
import {
  subscribeSessionClear,
  subscribeSessionUserChange,
} from "../session.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import { formatDecimalText } from "./metalsChartUtils.js";
import {
  buildBatchValuationPayload,
  detectPriceOutlier,
  type GetValuationItemsResponseViewDto,
  isValidCalendarIsoDay,
  mapByokItemStatusToKey,
  mapValuationErrorToKey,
  parseValuationDecimalInput,
  type PostValuationsBatchResponseViewDto,
  type RefreshByokItemResultViewDto,
  type RefreshByokValuationsResponseViewDto,
  type RefreshFreeValuationsResponseViewDto,
  resolveBatchValidationErrorKey,
  resolveValuationItemDisplayName,
  resolveValuationSourceLabelKey,
  shouldInvalidateValuationQueryKey,
  updateValuationDraft,
  type ValuationItemViewDto,
  type ValuationKind,
} from "./valuationsModel.js";

export interface ValuationsProps {
  readonly userId: string;
  readonly workspaceId: string;
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view: View;
  readonly onNavigate: (path: string) => void;
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)] disabled:cursor-not-allowed disabled:opacity-60";

const TEXTAREA_CLASS =
  "min-h-[140px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 font-mono text-xs text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)] disabled:cursor-not-allowed disabled:opacity-60";

const CSV_QUOTES_SAMPLE = [
  "day,instrument,currency,price,basis",
  "2026-06-15,equity:XETR:VWCE,EUR,124.50,raw",
  "2026-06-15,crypto:bitcoin,PLN,360000.00,raw",
].join("\n");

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

function renderKindIcon(kind: ValuationKind): React.JSX.Element {
  switch (kind) {
    case "equity":
      return (
        <TrendingUp
          className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
          aria-hidden="true"
        />
      );
    case "crypto":
      return (
        <Wallet
          className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
          aria-hidden="true"
        />
      );
    case "metal":
      return (
        <Coins
          className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
          aria-hidden="true"
        />
      );
  }
}

async function invalidateAllValuationDomains(): Promise<void> {
  await queryClient.invalidateQueries({
    predicate: (query) => shouldInvalidateValuationQueryKey(query.queryKey),
  });
}

export function Valuations({
  userId,
  workspaceId,
  locale,
  view,
  onNavigate,
}: ValuationsProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);
  const decimalSep = getLocaleDecimalSeparator(fmtLocale);

  const resolvePricePlaceholder = (item: ValuationItemViewDto): string => {
    const fmt = (whole: string, frac: string) => `${whole}${decimalSep}${frac}`;
    if (item.kind === "crypto") {
      if (item.symbol.toUpperCase() === "BTC") return fmt("350000", "00");
      if (item.symbol.toUpperCase() === "ETH") return fmt("11500", "00");
      return fmt("250", "00");
    }
    if (item.kind === "metal") {
      if (item.unit === "gram") return fmt("415", "00");
      return fmt("12800", "00");
    }
    return fmt("145", "50");
  };

  const scope = React.useMemo(
    () => ({ userId, workspaceId, view }),
    [userId, workspaceId, view],
  );

  const itemsQuery = useQuery<GetValuationItemsResponseViewDto>({
    queryKey: financialQueryKey(scope, "valuations-items"),
    staleTime: STALE_TIME_MS.summary,
    queryFn: async ({ signal }) => {
      const res = await fetch(
        `/api/v1/valuations/items?view=${encodeURIComponent(view)}`,
        {
          credentials: "include",
          cache: "no-store",
          signal,
        },
      );
      if (!res.ok) {
        throw new Error(`HTTP_${res.status}`);
      }
      return (await res.json()) as GetValuationItemsResponseViewDto;
    },
  });

  const data = itemsQuery.data ?? null;
  const todayIso = data?.today ?? new Date().toISOString().slice(0, 10);
  const canWrite = data?.canWrite ?? false;

  const [valuationDay, setValuationDay] = React.useState<string>("");
  const [kindFilter, setKindFilter] = React.useState<"all" | ValuationKind>(
    "all",
  );
  const [drafts, setDrafts] = React.useState<Readonly<Record<string, string>>>(
    {},
  );
  const [confirmedOutliers, setConfirmedOutliers] = React.useState<
    Readonly<Record<string, string>>
  >({});
  const [byokResultsByKey, setByokResultsByKey] = React.useState<
    Readonly<Record<string, RefreshByokItemResultViewDto>>
  >({});

  const [savingBatch, setSavingBatch] = React.useState(false);
  const [refreshingFree, setRefreshingFree] = React.useState(false);
  const [refreshingByok, setRefreshingByok] = React.useState(false);

  const [csvDialogOpen, setCsvDialogOpen] = React.useState(false);
  const [csvVisibility, setCsvVisibility] = React.useState<Visibility>(
    view === "mine" ? "private" : "shared",
  );
  const [csvText, setCsvText] = React.useState("");
  const [importingCsv, setImportingCsv] = React.useState(false);
  const [csvError, setCsvError] = React.useState<string | null>(null);

  const [notice, setNotice] = React.useState<{
    readonly tone: "success" | "error";
    readonly text: string;
  } | null>(null);

  const mountedRef = React.useRef(true);
  const sessionGenRef = React.useRef(0);
  const saveControllerRef = React.useRef<AbortController | null>(null);
  const refreshFreeControllerRef = React.useRef<AbortController | null>(null);
  const refreshByokControllerRef = React.useRef<AbortController | null>(null);
  const csvControllerRef = React.useRef<AbortController | null>(null);

  const abortActiveMutations = React.useCallback(() => {
    saveControllerRef.current?.abort();
    saveControllerRef.current = null;
    refreshFreeControllerRef.current?.abort();
    refreshFreeControllerRef.current = null;
    refreshByokControllerRef.current?.abort();
    refreshByokControllerRef.current = null;
    csvControllerRef.current?.abort();
    csvControllerRef.current = null;
  }, []);

  const scrubEphemeralState = React.useCallback(() => {
    if (!mountedRef.current) return;
    setDrafts({});
    setConfirmedOutliers({});
    setByokResultsByKey({});
    setCsvText("");
    setCsvError(null);
    setCsvDialogOpen(false);
    setNotice(null);
    setSavingBatch(false);
    setRefreshingFree(false);
    setRefreshingByok(false);
    setImportingCsv(false);
  }, []);

  // Initialize valuationDay to server workspace today when loaded
  React.useEffect(() => {
    if (data?.today && !valuationDay) {
      setValuationDay(data.today);
    }
  }, [data?.today, valuationDay]);

  // Scrub unsaved drafts & abort in-flight mutations on workspace/user/view/session transitions
  React.useEffect(() => {
    mountedRef.current = true;
    sessionGenRef.current += 1;
    abortActiveMutations();
    scrubEphemeralState();
    setValuationDay("");
    setKindFilter("all");
    setNeedsUpdateOnly(false);
    setCsvVisibility(view === "mine" ? "private" : "shared");
  }, [userId, workspaceId, view, abortActiveMutations, scrubEphemeralState]);

  React.useEffect(() => {
    mountedRef.current = true;
    const onScrub = () => {
      sessionGenRef.current += 1;
      abortActiveMutations();
      scrubEphemeralState();
    };
    const unsubClear = subscribeSessionClear(onScrub);
    const unsubUser = subscribeSessionUserChange(onScrub);
    if (typeof window !== "undefined") {
      window.addEventListener("offline", onScrub);
      window.addEventListener("pagehide", onScrub);
      window.addEventListener("beforeunload", onScrub);
    }
    return () => {
      mountedRef.current = false;
      sessionGenRef.current += 1;
      abortActiveMutations();
      unsubClear();
      unsubUser();
      if (typeof window !== "undefined") {
        window.removeEventListener("offline", onScrub);
        window.removeEventListener("pagehide", onScrub);
        window.removeEventListener("beforeunload", onScrub);
      }
    };
  }, [abortActiveMutations, scrubEphemeralState]);

  const effectiveValuationDay = valuationDay || todayIso;
  const items = data?.items ?? [];

  const availableKinds = React.useMemo(() => {
    const present = new Set<ValuationKind>();
    for (const item of items) present.add(item.kind);
    return present;
  }, [items]);

  const [needsUpdateOnly, setNeedsUpdateOnly] = React.useState(false);

  const visibleItems = React.useMemo(() => {
    return items.filter((item) => {
      if (kindFilter !== "all" && item.kind !== kindFilter) return false;
      if (needsUpdateOnly && !(item.stale || item.latestPriceDecimal === null)) {
        return false;
      }
      return true;
    });
  }, [items, kindFilter, needsUpdateOnly]);

  const staleCount = React.useMemo(
    () =>
      items.filter((item) => item.stale || item.latestPriceDecimal === null)
        .length,
    [items],
  );

  const valuationSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!itemsQuery.isSuccess || data === null) return [];
    const sigs: TresoSignalId[] = [];
    if (items.some((item) => item.latestPriceDecimal === null)) {
      sigs.push("missing_valuations");
    }
    if (items.some((item) => item.latestPriceDecimal !== null && item.stale)) {
      sigs.push("stale_valuations");
    }
    if (items.some((item) => item.missingMic)) {
      sigs.push("valuation_missing_mic");
    }
    return sigs;
  }, [itemsQuery.isSuccess, data, items]);

  useTresoScreen({
    screenId: "valuations",
    subTab: needsUpdateOnly ? "needs_update" : kindFilter,
    realSignals: valuationSignals,
    dataState: itemsQuery.isError
      ? "error"
      : itemsQuery.isPending
        ? "loading"
        : items.length === 0
          ? "empty"
          : "ready",
  });

  const nonEmptyDraftCount = React.useMemo(() => {
    let count = 0;
    for (const item of items) {
      if ((drafts[item.itemKey] ?? "").trim().length > 0) {
        count += 1;
      }
    }
    return count;
  }, [items, drafts]);

  const batchValidation = React.useMemo(
    () =>
      buildBatchValuationPayload(
        items,
        drafts,
        confirmedOutliers,
        effectiveValuationDay,
        todayIso,
      ),
    [items, drafts, confirmedOutliers, effectiveValuationDay, todayIso],
  );

  const dateInvalid = !isValidCalendarIsoDay(effectiveValuationDay);
  const dateInFuture =
    !dateInvalid &&
    isValidCalendarIsoDay(todayIso) &&
    effectiveValuationDay > todayIso;

  const handleDraftChange = (itemKey: string, nextRaw: string) => {
    const next = updateValuationDraft(drafts, confirmedOutliers, itemKey, nextRaw);
    setDrafts(next.drafts);
    setConfirmedOutliers(next.confirmedOutliers);
  };

  const handleOutlierConfirmToggle = (
    itemKey: string,
    normalizedPrice: string,
    checked: boolean,
  ) => {
    setConfirmedOutliers((prev) => {
      const next: Record<string, string> = { ...prev };
      if (checked) {
        next[itemKey] = normalizedPrice;
      } else {
        delete next[itemKey];
      }
      return next;
    });
  };

  const handleSaveBatch = async () => {
    if (!canWrite || savingBatch) return;
    setNotice(null);

    const validation = buildBatchValuationPayload(
      items,
      drafts,
      confirmedOutliers,
      effectiveValuationDay,
      todayIso,
    );
    if (!validation.ok) {
      const reasonKeyMap: Record<typeof validation.reason, string> = {
        invalid_date: "valuations.errors.invalidDate",
        future_date: "valuations.errors.futureDate",
        invalid_rows: "valuations.errors.invalidRows",
        duplicate_entries: "valuations.errors.duplicateEntries",
        unconfirmed_outliers: "valuations.errors.confirmOutliersFirst",
        no_entries: "valuations.errors.noEntries",
        too_many_entries: "valuations.errors.invalidBatchSize",
      };
      setNotice({ tone: "error", text: t(reasonKeyMap[validation.reason]) });
      return;
    }

    saveControllerRef.current?.abort();
    const controller = new AbortController();
    saveControllerRef.current = controller;
    const gen = sessionGenRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      gen === sessionGenRef.current &&
      !controller.signal.aborted;

    setSavingBatch(true);
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      const res = await fetch("/api/v1/valuations/batch", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("valuations-batch"),
        },
        body: JSON.stringify(validation.payload),
      });
      if (!isCurrent()) return;

      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        if (!isCurrent()) return;
        setNotice({
          tone: "error",
          text: t(mapValuationErrorToKey(errJson?.code, res.status)),
        });
        return;
      }

      const body = (await res.json()) as PostValuationsBatchResponseViewDto;
      if (!isCurrent()) return;

      setDrafts({});
      setConfirmedOutliers({});
      setNotice({
        tone: "success",
        text: t("valuations.notices.batchSaved", {
          saved: body.savedCount,
          unchanged: body.unchangedCount,
          day: formatDayDisplay(body.valuationDay, fmtLocale),
        }),
      });
      await invalidateAllValuationDomains();
      await itemsQuery.refetch();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isCurrent()) {
        setNotice({ tone: "error", text: t("valuations.errors.generic") });
      }
    } finally {
      if (saveControllerRef.current === controller) {
        saveControllerRef.current = null;
      }
      if (mountedRef.current && gen === sessionGenRef.current) {
        setSavingBatch(false);
      }
    }
  };

  const handleRefreshFree = async () => {
    if (!canWrite || refreshingFree) return;
    setNotice(null);

    refreshFreeControllerRef.current?.abort();
    const controller = new AbortController();
    refreshFreeControllerRef.current = controller;
    const gen = sessionGenRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      gen === sessionGenRef.current &&
      !controller.signal.aborted;

    setRefreshingFree(true);
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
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
        const seconds = Math.max(1, Number.parseInt(retryHeader ?? "30", 10) || 30);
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
          text: t(mapValuationErrorToKey(errJson?.code, res.status)),
        });
        return;
      }

      const body = (await res.json()) as RefreshFreeValuationsResponseViewDto;
      if (!isCurrent()) return;

      setNotice({
        tone: body.overallStatus === "error" ? "error" : "success",
        text:
          body.overallStatus === "ok"
            ? t("connections.free.refreshedOk", {
                fxCount: body.fx.quotesSaved,
                walletsCount: body.wallets.refreshedCount,
              })
            : body.overallStatus === "partial"
              ? t("connections.free.refreshedPartial", {
                  fxCount: body.fx.quotesSaved,
                  walletsCount: body.wallets.refreshedCount,
                })
              : t("valuations.errors.generic"),
      });
      await invalidateAllValuationDomains();
      await itemsQuery.refetch();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isCurrent()) {
        setNotice({ tone: "error", text: t("valuations.errors.generic") });
      }
    } finally {
      if (refreshFreeControllerRef.current === controller) {
        refreshFreeControllerRef.current = null;
      }
      if (mountedRef.current && gen === sessionGenRef.current) {
        setRefreshingFree(false);
      }
    }
  };

  const handleRefreshByok = async () => {
    if (!canWrite || refreshingByok) return;
    setNotice(null);

    refreshByokControllerRef.current?.abort();
    const controller = new AbortController();
    refreshByokControllerRef.current = controller;
    const gen = sessionGenRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      gen === sessionGenRef.current &&
      !controller.signal.aborted;

    setRefreshingByok(true);
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      const res = await fetch("/api/v1/valuations/refresh-byok", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({ view }),
      });
      if (!isCurrent()) return;

      if (res.status === 429) {
        const retryHeader = res.headers.get("retry-after");
        const seconds = Math.max(1, Number.parseInt(retryHeader ?? "60", 10) || 60);
        setNotice({
          tone: "error",
          text: t("valuations.notices.byokCooldownError", { seconds }),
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
          text: t(mapValuationErrorToKey(errJson?.code, res.status)),
        });
        return;
      }

      const body = (await res.json()) as RefreshByokValuationsResponseViewDto;
      if (!isCurrent()) return;

      const byKey: Record<string, RefreshByokItemResultViewDto> = {};
      for (const r of body.results) {
        byKey[r.itemKey] = r;
      }
      setByokResultsByKey(byKey);

      const hasIssues =
        body.entitlementLimitedCount > 0 ||
        body.rateLimitedCount > 0 ||
        body.failedCount > 0;
      setNotice({
        tone: body.refreshedCount === 0 && hasIssues ? "error" : "success",
        text: t(
          hasIssues
            ? "valuations.notices.byokRefreshedPartial"
            : "valuations.notices.byokRefreshedOk",
          {
            refreshed: body.refreshedCount,
            limited: body.entitlementLimitedCount,
            failed: body.failedCount + body.rateLimitedCount,
          },
        ),
      });
      await invalidateAllValuationDomains();
      await itemsQuery.refetch();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isCurrent()) {
        setNotice({ tone: "error", text: t("valuations.errors.generic") });
      }
    } finally {
      if (refreshByokControllerRef.current === controller) {
        refreshByokControllerRef.current = null;
      }
      if (mountedRef.current && gen === sessionGenRef.current) {
        setRefreshingByok(false);
      }
    }
  };

  const handleImportCsvQuotes = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite || importingCsv) return;
    setCsvError(null);

    const trimmed = csvText.trim();
    if (!trimmed) {
      setCsvError(t("valuations.csvDialog.emptyError"));
      return;
    }

    csvControllerRef.current?.abort();
    const controller = new AbortController();
    csvControllerRef.current = controller;
    const gen = sessionGenRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      gen === sessionGenRef.current &&
      !controller.signal.aborted;

    setImportingCsv(true);
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      const res = await fetch("/api/v1/quotes/import-csv", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("valuations-csv"),
        },
        body: JSON.stringify({
          csvText: trimmed,
          visibility: csvVisibility,
        }),
      });
      if (!isCurrent()) return;

      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        if (!isCurrent()) return;
        setCsvError(t(mapValuationErrorToKey(errJson?.code, res.status)));
        return;
      }

      const body = (await res.json()) as {
        importedCount?: number;
        unchangedCount?: number;
      };
      if (!isCurrent()) return;

      setCsvDialogOpen(false);
      setCsvText("");
      setCsvError(null);
      setNotice({
        tone: "success",
        text: t("valuations.notices.csvImported", {
          imported: body.importedCount ?? 0,
          unchanged: body.unchangedCount ?? 0,
        }),
      });
      await invalidateAllValuationDomains();
      await itemsQuery.refetch();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isCurrent()) {
        setCsvError(t("valuations.errors.generic"));
      }
    } finally {
      if (csvControllerRef.current === controller) {
        csvControllerRef.current = null;
      }
      if (mountedRef.current && gen === sessionGenRef.current) {
        setImportingCsv(false);
      }
    }
  };

  if (itemsQuery.isPending) {
    return (
      <StatePanel
        state="loading"
        testId="valuations-loading-state"
        title={t("valuations.loadingTitle")}
        description={t("valuations.loadingDescription")}
      />
    );
  }

  if (itemsQuery.isError || !data) {
    return (
      <StatePanel
        state="error"
        testId="valuations-error-state"
        title={t("valuations.errorTitle")}
        description={t("valuations.errorDescription")}
        action={
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => void itemsQuery.refetch()}
          >
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  const hasByokProviders = data.configuredByokProviders.length > 0;
  const freeSummary = data.freeSourcesSummary;

  const formatUnitLabel = (item: ValuationItemViewDto): string => {
    if (item.unit === "troy_oz") return t("valuations.units.troyOz");
    if (item.unit === "gram") return t("valuations.units.nbpGram");
    return t("valuations.units.perUnit");
  };

  const formatQtyUnit = (item: ValuationItemViewDto): string => {
    if (item.unit === "troy_oz") return "t oz";
    if (item.unit === "gram") return "g";
    return item.symbol;
  };

  return (
    <div className="space-y-6" data-testid="valuations-page">
      {/* Header & Top Action Bar */}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="tr-heading text-2xl font-bold tracking-tight">
              {t("valuations.title")}
            </h1>
            {!canWrite ? (
              <Badge variant="outline" data-testid="valuations-readonly-badge">
                <Lock className="h-3 w-3" aria-hidden="true" />
                <span>{t("valuations.readOnlyBadge")}</span>
              </Badge>
            ) : null}
          </div>
          <p className="tr-muted max-w-3xl text-sm">
            {t("valuations.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!canWrite || refreshingFree || refreshingByok}
            data-testid="valuations-refresh-free-btn"
            onClick={() => void handleRefreshFree()}
          >
            {refreshingFree ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Globe className="h-4 w-4" aria-hidden="true" />
            )}
            <span>
              {refreshingFree
                ? t("connections.free.refreshing")
                : t("valuations.actions.refreshFree")}
            </span>
          </Button>

          {hasByokProviders ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={
                !canWrite ||
                refreshingByok ||
                refreshingFree ||
                items.length === 0
              }
              data-testid="valuations-refresh-byok-btn"
              onClick={() => void handleRefreshByok()}
            >
              {refreshingByok ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <KeyRound className="h-4 w-4" aria-hidden="true" />
              )}
              <span>
                {refreshingByok
                  ? t("valuations.actions.refreshingByok")
                  : t("valuations.actions.refreshByok")}
              </span>
            </Button>
          ) : null}

          {canWrite ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="valuations-import-csv-btn"
              onClick={() => {
                setCsvError(null);
                setCsvDialogOpen(true);
              }}
            >
              <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
              <span>{t("valuations.actions.importCsv")}</span>
            </Button>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="valuations-open-connections-btn"
            onClick={() => onNavigate("/connections")}
          >
            <Plug className="h-4 w-4" aria-hidden="true" />
            <span>{t("valuations.actions.openConnections")}</span>
          </Button>
        </div>
      </header>

      {/* Notice Banner */}
      {notice ? (
        <div
          role={notice.tone === "error" ? "alert" : "status"}
          aria-live="polite"
          data-testid="valuations-notice"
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

      {/* Read-only Banner for viewer role */}
      {!canWrite ? (
        <div
          role="status"
          data-testid="valuations-readonly-banner"
          className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-4 py-3 text-xs text-[var(--tr-fg)]"
        >
          <Lock
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
          <div className="min-w-0 space-y-0.5">
            <p className="font-semibold">{t("valuations.readOnlyTitle")}</p>
            <p className="tr-muted">{t("valuations.readOnlyDescription")}</p>
          </div>
        </div>
      ) : null}

      {/* Compact Free Official Feeds Summary & Valuation Day Controls */}
      <Card data-testid="valuations-controls-card">
        <CardContent className="space-y-4 pt-5">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
            <div className="flex flex-wrap items-end gap-4">
              {canWrite ? (
                <div className="w-full space-y-1.5 sm:w-56">
                  <label
                    htmlFor="valuations-date-input"
                    className="flex items-center gap-1.5 text-xs font-semibold text-[var(--tr-fg-muted)]"
                  >
                    <Calendar className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("valuations.valuationDayLabel")}</span>
                  </label>
                  <input
                    id="valuations-date-input"
                    type="date"
                    max={todayIso}
                    value={effectiveValuationDay}
                    onChange={(e) => setValuationDay(e.target.value)}
                    disabled={savingBatch}
                    data-testid="valuations-date-input"
                    className={INPUT_CLASS}
                  />
                  {dateInFuture || dateInvalid ? (
                    <p
                      role="alert"
                      data-testid="valuations-date-error"
                      className="text-xs text-[var(--tr-danger)]"
                    >
                      {dateInFuture
                        ? t("valuations.errors.futureDate")
                        : t("valuations.errors.invalidDate")}
                    </p>
                  ) : null}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" data-testid="valuations-total-badge">
                  {t("valuations.summary.holdingsCount", {
                    count: items.length,
                  })}
                </Badge>
                {staleCount > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant={needsUpdateOnly ? "primary" : "secondary"}
                    aria-pressed={needsUpdateOnly}
                    data-testid="valuations-filter-needs-update"
                    onClick={() => setNeedsUpdateOnly((prev) => !prev)}
                  >
                    <span data-testid="valuations-stale-badge">
                      {t("valuations.summary.staleCount", {
                        count: staleCount,
                      })}
                    </span>
                  </Button>
                ) : null}
                {data.skippedItemsCount > 0 ? (
                  <Badge
                    variant="outline"
                    data-testid="valuations-skipped-chip"
                  >
                    <Info className="h-3 w-3" aria-hidden="true" />
                    <span>
                      {t("valuations.summary.skippedCount", {
                        count: data.skippedItemsCount,
                      })}
                    </span>
                  </Badge>
                ) : null}
              </div>
            </div>

            {availableKinds.size > 1 ? (
              <div
                className="flex flex-wrap items-center gap-1.5"
                role="group"
                aria-label={t("valuations.filters.label")}
              >
                {(["all", "equity", "crypto", "metal"] as const).map((kind) => {
                  if (kind !== "all" && !availableKinds.has(kind)) return null;
                  return (
                    <Button
                      key={kind}
                      type="button"
                      size="sm"
                      variant={kindFilter === kind ? "primary" : "ghost"}
                      aria-pressed={kindFilter === kind}
                      data-testid={`valuations-filter-${kind}`}
                      onClick={() => setKindFilter(kind)}
                    >
                      {t(`valuations.filters.${kind}`)}
                    </Button>
                  );
                })}
              </div>
            ) : null}
          </div>

          {/* Free Zero-Key Official Sources Health Strip (compact 2-col on mobile) */}
          <div className="grid grid-cols-2 gap-2.5 border-t border-[var(--tr-border)] pt-3.5 text-xs lg:grid-cols-4">
            <div className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] bg-[var(--tr-surface-2)] px-3 py-2">
              <Landmark
                className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <span className="min-w-0 truncate tr-muted">
                {freeSummary.fxLatestDay
                  ? t("connections.free.fxLatest", {
                      date: formatDayDisplay(freeSummary.fxLatestDay, fmtLocale),
                    })
                  : freeSummary.fxForeignCurrencies.length > 0
                    ? t("connections.free.fxCurrencies", {
                        currencies: freeSummary.fxForeignCurrencies.join(", "),
                      })
                    : t("connections.free.fxNone")}
              </span>
            </div>
            <div className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] bg-[var(--tr-surface-2)] px-3 py-2">
              <Coins
                className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <span className="min-w-0 truncate tr-muted">
                {freeSummary.goldPlPriceDecimal && freeSummary.goldPlLatestDay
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
              </span>
            </div>
            <div className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] bg-[var(--tr-surface-2)] px-3 py-2">
              <Wallet
                className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <span className="min-w-0 truncate tr-muted">
                {t("connections.free.walletsCount", {
                  count: freeSummary.activeWalletCount,
                })}
              </span>
            </div>
            <div className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] bg-[var(--tr-surface-2)] px-3 py-2">
              <ShieldCheck
                className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <span className="min-w-0 truncate tr-muted">
                {t("connections.free.bondsCount", {
                  count: freeSummary.activeBondCount,
                })}
              </span>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Holdings List or Calm Empty State */}
      {items.length === 0 ? (
        <StatePanel
          state="empty"
          testId="valuations-empty-state"
          illustration={<TresoAvatar pose="calm" size={72} decorative />}
          title={t("valuations.empty.title")}
          description={t("valuations.empty.description")}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => onNavigate("/investments")}
              >
                <span>{t("valuations.empty.openInvestments")}</span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => onNavigate("/connections")}
              >
                <Plug className="h-4 w-4" aria-hidden="true" />
                <span>{t("valuations.actions.openConnections")}</span>
              </Button>
            </div>
          }
        />
      ) : (
        <Card data-testid="valuations-holdings-card">
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle>{t("valuations.list.title")}</CardTitle>
                <CardDescription>
                  {t("valuations.list.description")}
                </CardDescription>
              </div>
              {canWrite && nonEmptyDraftCount > 0 ? (
                <Badge variant="accent" data-testid="valuations-pending-count">
                  {t("valuations.summary.pendingEdits", {
                    count: nonEmptyDraftCount,
                  })}
                </Badge>
              ) : null}
            </div>
          </CardHeader>

          <CardContent className="space-y-3">
            {/* Desktop Column Header Bar (hidden on mobile < md) */}
            <div
              aria-hidden="true"
              className="hidden md:grid md:grid-cols-[minmax(0,2.2fr)_minmax(0,1.05fr)_minmax(0,1.25fr)_minmax(0,1.7fr)] md:gap-4 rounded-[var(--tr-radius-sm)] bg-[var(--tr-surface-2)] px-4 py-2 text-xs font-semibold text-[var(--tr-fg-muted)]"
            >
              <span>{t("valuations.columns.asset")}</span>
              <span>{t("valuations.columns.holding")}</span>
              <span>{t("valuations.columns.lastPrice")}</span>
              <span>
                {canWrite
                  ? t("valuations.columns.newPrice")
                  : t("valuations.columns.status")}
              </span>
            </div>

            {/* Unified Responsive Holding Rows (single DOM input per holding: desktop row / mobile stacked card) */}
            {visibleItems.length === 0 ? (
              <div
                className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-4 py-3 text-sm"
                data-testid="valuations-filtered-empty"
              >
                <span className="tr-muted">
                  {t("valuations.filters.emptyFiltered")}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid="valuations-clear-filter-btn"
                  onClick={() => {
                    setKindFilter("all");
                    setNeedsUpdateOnly(false);
                  }}
                >
                  {t("valuations.filters.clearFilter")}
                </Button>
              </div>
            ) : (
            <div className="space-y-3" data-testid="valuations-rows-list">
              {visibleItems.map((item) => {
                const draftRaw = drafts[item.itemKey] ?? "";
                const parsed = parseValuationDecimalInput(draftRaw);
                const hasNonEmptyDraft = draftRaw.trim().length > 0;
                const rowError =
                  hasNonEmptyDraft && !parsed.ok ? parsed.reason : null;
                const outlier =
                  parsed.ok && !item.missingMic
                    ? detectPriceOutlier(
                        item.latestPriceDecimal,
                        parsed.normalized,
                      )
                    : { isOutlier: false, percentDiff: null };
                const outlierConfirmed =
                  parsed.ok &&
                  confirmedOutliers[item.itemKey] === parsed.normalized;
                const byokResult = byokResultsByKey[item.itemKey] ?? null;
                const inputId = `valuation-price-${item.itemKey.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
                const displayName = resolveValuationItemDisplayName(item, t);

                return (
                  <div
                    key={item.itemKey}
                    data-testid={`valuation-row-${item.itemKey}`}
                    data-visibility={item.visibility}
                    className="grid grid-cols-1 gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3.5 transition hover:border-[var(--tr-border-strong)] md:grid-cols-[minmax(0,2.2fr)_minmax(0,1.05fr)_minmax(0,1.25fr)_minmax(0,1.7fr)] md:items-start md:gap-4 md:px-4 md:py-3.5"
                  >
                    {/* Column 1: Asset, Scope Badge, Canonical Identifier & MIC */}
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {renderKindIcon(item.kind)}
                        <span className="truncate text-sm font-semibold text-[var(--tr-fg)]">
                          {displayName}
                        </span>
                        <Badge
                          variant={
                            item.visibility === "private" ? "outline" : "accent"
                          }
                          data-testid={`valuation-scope-badge-${item.itemKey}`}
                        >
                          {t(`accounts.scopes.${item.visibility}`)}
                        </Badge>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="rounded bg-[var(--tr-surface-2)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--tr-fg-muted)]">
                          {item.instrument}
                        </span>
                        {item.mic ? (
                          <Badge variant="outline">{item.mic}</Badge>
                        ) : null}
                        <Badge variant="outline">{item.currency}</Badge>
                        {item.currency !== item.baseCurrency ? (
                          <span className="tr-muted text-[11px]">
                            {t("valuations.currencyVsBase", {
                              listing: item.currency,
                              base: item.baseCurrency,
                            })}
                          </span>
                        ) : null}
                      </div>

                      {item.missingMic ? (
                        <div
                          className="flex flex-wrap items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-surface-2)] px-2.5 py-1.5 text-xs text-[var(--tr-warn)]"
                          data-testid={`valuation-missing-mic-${item.itemKey}`}
                        >
                          <AlertTriangle
                            className="h-3.5 w-3.5 shrink-0"
                            aria-hidden="true"
                          />
                          <span>{t("valuations.missingMicHint")}</span>
                          <button
                            type="button"
                            onClick={() => onNavigate("/investments")}
                            className="font-semibold underline hover:opacity-80"
                          >
                            {t("valuations.fixMicAction")}
                          </button>
                        </div>
                      ) : null}
                    </div>

                    {/* Column 2: Open Quantity & Unit */}
                    <div className="flex items-baseline justify-between gap-2 md:block md:space-y-1">
                      <span className="text-xs font-medium text-[var(--tr-fg-muted)] md:hidden">
                        {t("valuations.columns.holding")}
                      </span>
                      <div className="text-right md:text-left">
                        <MoneyAmount
                          as="p"
                          className="tr-mono tr-tabular text-sm font-medium text-[var(--tr-fg)]"
                        >
                          {formatDecimalText(item.openQtyDecimal, fmtLocale, 0)}{" "}
                          {formatQtyUnit(item)}
                        </MoneyAmount>
                        <p className="tr-muted text-[11px]">
                          {formatUnitLabel(item)}
                        </p>
                      </div>
                    </div>

                    {/* Column 3: Last Known Price, Provenance & Staleness */}
                    <div className="flex items-start justify-between gap-2 md:block md:space-y-1">
                      <span className="text-xs font-medium text-[var(--tr-fg-muted)] md:hidden">
                        {t("valuations.columns.lastPrice")}
                      </span>
                      <div className="space-y-1 text-right md:text-left">
                        <MoneyAmount
                          as="p"
                          className="tr-mono tr-tabular text-sm font-medium text-[var(--tr-fg)]"
                        >
                          {item.latestPriceDecimal
                            ? `${formatDecimalText(item.latestPriceDecimal, fmtLocale, 2)} ${item.currency}`
                            : "—"}
                        </MoneyAmount>
                        <div className="flex flex-wrap items-center justify-end gap-1.5 text-[11px] md:justify-start">
                          {item.latestPriceDay ? (
                            <span className="tr-muted">
                              {formatDayDisplay(item.latestPriceDay, fmtLocale)}
                            </span>
                          ) : null}
                          <span className="tr-muted">
                            {t(resolveValuationSourceLabelKey(item.latestSource))}
                          </span>
                          {item.stale ? (
                            <Badge
                              variant="warn"
                              data-testid={`valuation-stale-badge-${item.itemKey}`}
                            >
                              {item.daysSinceUpdate !== null
                                ? t("valuations.staleDays", {
                                    days: item.daysSinceUpdate,
                                  })
                                : t("valuations.staleNever")}
                            </Badge>
                          ) : null}
                        </div>
                      </div>
                    </div>

                    {/* Column 4: Price Input & >50% Outlier Confirmation (writers) or Status (viewer) */}
                    <div className="min-w-0 space-y-2">
                      {canWrite ? (
                        <>
                          <div className="space-y-1">
                            <label
                              htmlFor={inputId}
                              className="block text-xs font-medium text-[var(--tr-fg-muted)] md:sr-only"
                            >
                              {t("valuations.inputLabelWithScope", {
                                name: displayName,
                                scope: t(`accounts.scopes.${item.visibility}`),
                                currency: item.currency,
                                unit: formatUnitLabel(item),
                              })}
                            </label>
                            <div className="relative">
                              <input
                                id={inputId}
                                type="text"
                                inputMode="decimal"
                                autoComplete="off"
                                spellCheck={false}
                                disabled={savingBatch || item.missingMic}
                                value={draftRaw}
                                placeholder={resolvePricePlaceholder(item)}
                                onChange={(e) =>
                                  handleDraftChange(item.itemKey, e.target.value)
                                }
                                data-testid={`valuation-input-${item.itemKey}`}
                                aria-invalid={rowError !== null}
                                aria-describedby={
                                  rowError ? `${inputId}-error` : undefined
                                }
                                className={`${INPUT_CLASS} tr-mono pr-14`}
                              />
                              <span
                                aria-hidden="true"
                                className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs font-semibold text-[var(--tr-fg-muted)]"
                              >
                                {item.currency}
                              </span>
                            </div>
                          </div>

                          {rowError ? (
                            <p
                              id={`${inputId}-error`}
                              role="alert"
                              data-testid={`valuation-row-error-${item.itemKey}`}
                              className="text-xs text-[var(--tr-danger)]"
                            >
                              {rowError === "non_positive"
                                ? t("valuations.errors.nonPositive")
                                : t("valuations.errors.invalidDecimal")}
                            </p>
                          ) : null}

                          {outlier.isOutlier && parsed.ok ? (
                            <label
                              data-testid={`valuation-outlier-box-${item.itemKey}`}
                              className="flex cursor-pointer items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-surface-2)] px-2.5 py-2 text-xs text-[var(--tr-fg)]"
                            >
                              <input
                                type="checkbox"
                                checked={outlierConfirmed}
                                onChange={(e) =>
                                  handleOutlierConfirmToggle(
                                    item.itemKey,
                                    parsed.normalized,
                                    e.target.checked,
                                  )
                                }
                                data-testid={`valuation-outlier-confirm-${item.itemKey}`}
                                className="mt-0.5 h-4 w-4 shrink-0 rounded border-[var(--tr-border)]"
                              />
                              <span className="min-w-0 leading-snug">
                                {t("valuations.outlierConfirmLabel", {
                                  percent: `${outlier.percentDiff !== null && outlier.percentDiff > 0 ? "+" : ""}${outlier.percentDiff ?? ""}%`,
                                })}
                              </span>
                            </label>
                          ) : null}
                        </>
                      ) : (
                        <div className="flex flex-wrap items-center gap-1.5 text-xs tr-muted">
                          <Badge variant="outline">
                            {item.autoAvailable
                              ? t("valuations.autoAvailableBadge")
                              : t("valuations.manualOnlyBadge")}
                          </Badge>
                        </div>
                      )}

                      {byokResult ? (
                        <div
                          data-testid={`valuation-byok-result-${item.itemKey}`}
                          className="flex flex-wrap items-center gap-1.5 text-xs"
                        >
                          <Badge
                            variant={
                              byokResult.status === "refreshed"
                                ? "accent"
                                : byokResult.status === "entitlement_not_in_plan" ||
                                    byokResult.status === "rate_limited"
                                  ? "warn"
                                  : "outline"
                            }
                          >
                            {t(mapByokItemStatusToKey(byokResult.status))}
                          </Badge>
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
            )}

            {/* Bottom Action Bar (writers only) */}
            {canWrite ? (
              <div className="flex flex-col gap-3 border-t border-[var(--tr-border)] pt-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 text-xs tr-muted">
                  {batchValidation.ok ? (
                    <span>
                      {t("valuations.saveBar.readySummary", {
                        count: batchValidation.payload.entries.length,
                        day: formatDayDisplay(effectiveValuationDay, fmtLocale),
                      })}
                    </span>
                  ) : batchValidation.reason !== "no_entries" ? (() => {
                    const validationErr = resolveBatchValidationErrorKey(
                      batchValidation.reason,
                    );
                    return (
                      <span
                        data-testid="valuations-savebar-error"
                        className={
                          validationErr.tone === "warn"
                            ? "text-[var(--tr-warn)]"
                            : "text-[var(--tr-danger)]"
                        }
                      >
                        {t(validationErr.key)}
                      </span>
                    );
                  })() : (
                    <span>{t("valuations.saveBar.idleHint")}</span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {nonEmptyDraftCount > 0 ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={savingBatch}
                      data-testid="valuations-clear-drafts-btn"
                      onClick={() => {
                        setDrafts({});
                        setConfirmedOutliers({});
                      }}
                    >
                      {t("valuations.actions.clearDrafts")}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="primary"
                    size="md"
                    disabled={savingBatch || !batchValidation.ok}
                    data-testid="valuations-save-batch-btn"
                    onClick={() => void handleSaveBatch()}
                  >
                    {savingBatch ? (
                      <Loader2
                        className="h-4 w-4 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Save className="h-4 w-4" aria-hidden="true" />
                    )}
                    <span>
                      {savingBatch
                        ? t("common.saving")
                        : t("valuations.actions.saveBatch")}
                    </span>
                  </Button>
                </div>
              </div>
            ) : null}
          </CardContent>
        </Card>
      )}

      {/* CSV Quotes Import Dialog (POST /api/v1/quotes/import-csv) */}
      <Dialog
        open={csvDialogOpen}
        onOpenChange={(nextOpen) => {
          setCsvDialogOpen(nextOpen);
          if (!nextOpen) {
            setCsvText("");
            setCsvError(null);
          }
        }}
      >
        <DialogContent data-testid="valuations-csv-dialog">
          <form onSubmit={(e) => void handleImportCsvQuotes(e)} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{t("valuations.csvDialog.title")}</DialogTitle>
              <DialogDescription>
                {t("valuations.csvDialog.description")}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="valuations-csv-visibility"
                  className="text-xs font-semibold text-[var(--tr-fg-muted)]"
                >
                  {t("valuations.csvDialog.visibilityLabel")}
                </label>
                <Select
                  value={csvVisibility}
                  onValueChange={(v) => setCsvVisibility(v as Visibility)}
                >
                  <SelectTrigger
                    id="valuations-csv-visibility"
                    data-testid="valuations-csv-visibility-select"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="shared">
                        {t("accounts.scopes.shared")}
                      </SelectItem>
                      <SelectItem value="private">
                        {t("accounts.scopes.private")}
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="valuations-csv-textarea"
                    className="text-xs font-semibold text-[var(--tr-fg-muted)]"
                  >
                    {t("valuations.csvDialog.csvLabel")}
                  </label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="valuations-csv-sample-btn"
                    onClick={() => setCsvText(CSV_QUOTES_SAMPLE)}
                  >
                    {t("valuations.csvDialog.fillSample")}
                  </Button>
                </div>
                <textarea
                  id="valuations-csv-textarea"
                  value={csvText}
                  onChange={(e) => setCsvText(e.target.value)}
                  placeholder={t("valuations.csvDialog.placeholder")}
                  data-testid="valuations-csv-textarea"
                  className={TEXTAREA_CLASS}
                />
              </div>

              {csvError ? (
                <p role="alert" className="text-xs text-[var(--tr-danger)]">
                  {csvError}
                </p>
              ) : null}
            </div>

            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="ghost" size="sm">
                  {t("common.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={importingCsv}
                data-testid="valuations-csv-submit-btn"
              >
                {importingCsv ? (
                  <RefreshCw
                    className="h-4 w-4 animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
                )}
                <span>
                  {importingCsv
                    ? t("common.saving")
                    : t("valuations.csvDialog.submit")}
                </span>
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
