import type { View, Visibility } from "@tresorium/core";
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
  formatMoney,
  MoneyAmount,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  Archive as ArchiveIcon,
  Bell,
  CalendarClock,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  FileText,
  Filter,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import { subscribeSessionClear } from "../session.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

type DocType = "receipt" | "invoice" | "bill";
type DocTypeFilter = "all" | DocType;
type WarrantyFilter = "all" | "active" | "expiring_30" | "expiring_7" | "expired";
type WarrantyKind = "warranty" | "statutory";
type WarrantyAlertStatus = "active" | "acknowledged" | "cancelled";

interface ArchiveDocumentSummary {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly docType: DocType;
  readonly mimeType: "image/webp" | "application/pdf";
  readonly plainSizeBytes: number;
  readonly originalFilename: string | null;
  readonly capturedOn: string | null;
  readonly currency: string | null;
  readonly totalMinor: string | null;
  readonly vendorName: string | null;
  readonly notes: string | null;
  readonly warrantyUntil: string | null;
  readonly statutoryWarrantyUntil: string | null;
  readonly counterpartyTaxId: string | null;
  readonly createdAt: string;
}

interface ArchiveSearchHit {
  readonly document: ArchiveDocumentSummary;
  readonly rank: number;
  readonly itemCount: number;
  readonly matchedItems: readonly string[];
  readonly warrantyDaysRemaining: number | null;
  readonly statutoryWarrantyDaysRemaining: number | null;
  readonly activeAlertCount: number;
  readonly targetPath: string;
}

interface ArchiveSearchPayload {
  readonly view: View;
  readonly query: string;
  readonly asOf: string;
  readonly moduleEnabled: boolean;
  readonly canWrite: boolean;
  readonly totalCount: number;
  readonly facets: {
    readonly receipt: number;
    readonly invoice: number;
    readonly bill: number;
  };
  readonly warrantyFacets: {
    readonly active: number;
    readonly expiring30: number;
    readonly expiring7: number;
    readonly expired: number;
  };
  readonly items: readonly ArchiveSearchHit[];
}

interface WarrantyAlertItem {
  readonly id: string;
  readonly documentId: string;
  readonly visibility: Visibility;
  readonly docType: DocType;
  readonly vendorName: string | null;
  readonly originalFilename: string | null;
  readonly warrantyKind: WarrantyKind;
  readonly dueOn: string;
  readonly windowDays: 30 | 7;
  readonly daysRemaining: number;
  readonly status: WarrantyAlertStatus;
  readonly targetPath: string;
}

interface WarrantyAlertsPayload {
  readonly view: View;
  readonly asOf: string;
  readonly moduleEnabled: boolean;
  readonly canWrite: boolean;
  readonly alerts: readonly WarrantyAlertItem[];
}

export interface ArchiveProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view: View;
  readonly receiptsModuleEnabled: boolean;
  readonly contractsEnabled?: boolean;
  readonly onOpenDocument: (documentId: string) => void;
  readonly onOpenBusiness?: () => void;
  readonly workspaceKind?: "personal" | "household" | "business";
  readonly onOpenCapture: () => void;
  readonly onOpenSetup: () => void;
  readonly onTrackAsContract?: (documentId: string) => void;
  readonly onOpenContracts?: () => void;
}

const INPUT_CLASS = "tr-input w-full";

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
  if (!res.ok) throw new Error("CSRF_FETCH_FAILED");
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) throw new Error("CSRF_MISSING");
  return data.csrfToken;
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function getWarrantyBadgeVariant(
  daysRemaining: number,
): "danger" | "warn" | "accent" | "outline" {
  if (daysRemaining < 0) return "outline";
  if (daysRemaining <= 7) return "danger";
  if (daysRemaining <= 30) return "warn";
  return "accent";
}

export function Archive({
  locale,
  baseCurrency,
  view,
  receiptsModuleEnabled,
  contractsEnabled = false,
  onOpenDocument,
  onOpenBusiness,
  workspaceKind,
  onOpenCapture,
  onOpenSetup,
  onTrackAsContract,
  onOpenContracts,
}: ArchiveProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  // Filter & search state (strictly in-memory, cleared on view/session/offline change)
  const [searchInput, setSearchInput] = React.useState("");
  const [appliedQuery, setAppliedQuery] = React.useState("");
  const [docTypeFilter, setDocTypeFilter] =
    React.useState<DocTypeFilter>("all");
  const [warrantyFilter, setWarrantyFilter] =
    React.useState<WarrantyFilter>("all");
  const [fromDate, setFromDate] = React.useState("");
  const [toDate, setToDate] = React.useState("");
  const [includeAcknowledged, setIncludeAcknowledged] = React.useState(false);
  const [alertsExpanded, setAlertsExpanded] = React.useState(false);

  // Data state
  const [searchStatus, setSearchStatus] = React.useState<
    "loading" | "ready" | "error"
  >(() => (isBrowserOffline() ? "ready" : "loading"));
  const [searchData, setSearchData] =
    React.useState<ArchiveSearchPayload | null>(null);
  const [alertsData, setAlertsData] =
    React.useState<WarrantyAlertsPayload | null>(null);
  const [alertsLoading, setAlertsLoading] = React.useState(
    () => !isBrowserOffline(),
  );
  const [linkedContractsByDocId, setLinkedContractsByDocId] = React.useState<
    Readonly<Record<string, { readonly id: string; readonly name: string }>>
  >({});

  // Action feedback
  const [busyAction, setBusyAction] = React.useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = React.useState<string | null>(
    null,
  );
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);

  // Request sequencing, AbortController handles, and offline/session-clear wipe guard
  const searchSeqRef = React.useRef(0);
  const alertsSeqRef = React.useRef(0);
  const searchAbortRef = React.useRef<AbortController | null>(null);
  const alertsAbortRef = React.useRef<AbortController | null>(null);
  const wipeReasonRef = React.useRef<"none" | "offline" | "session">(
    isBrowserOffline() ? "offline" : "none",
  );

  const wipeInMemoryState = React.useCallback(
    (reason: "offline" | "session") => {
      if (reason === "session" || wipeReasonRef.current !== "session") {
        wipeReasonRef.current = reason;
      }
      searchSeqRef.current += 1;
      alertsSeqRef.current += 1;
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
      alertsAbortRef.current?.abort();
      alertsAbortRef.current = null;
      setSearchInput("");
      setAppliedQuery("");
      setDocTypeFilter("all");
      setWarrantyFilter("all");
      setFromDate("");
      setToDate("");
      setIncludeAcknowledged(false);
      setSearchData(null);
      setAlertsData(null);
      setLinkedContractsByDocId({});
      setSearchStatus("ready");
      setAlertsLoading(false);
      setBusyAction(null);
      setFeedbackMessage(null);
      setErrorMessage(null);
    },
    [],
  );

  React.useEffect(() => {
    const unsubscribe = subscribeSessionClear(() => {
      wipeInMemoryState("session");
    });
    const handleOffline = () => {
      wipeInMemoryState("offline");
    };
    window.addEventListener("offline", handleOffline);
    return () => {
      unsubscribe();
      window.removeEventListener("offline", handleOffline);
      searchSeqRef.current += 1;
      alertsSeqRef.current += 1;
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
      alertsAbortRef.current?.abort();
      alertsAbortRef.current = null;
    };
  }, [wipeInMemoryState]);

  React.useEffect(() => {
    if (!contractsEnabled || isBrowserOffline()) {
      setLinkedContractsByDocId({});
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    void (async () => {
      try {
        const [, res] = await Promise.all([
          ensureNamespacesLoaded(["contracts"]).catch(() => undefined),
          fetch(`/api/v1/contracts?view=${encodeURIComponent(view)}`, {
            credentials: "include",
            cache: "no-store",
            signal: controller.signal,
          }),
        ]);
        if (cancelled || !res.ok) return;
        const data = (await res.json()) as {
          contracts?: Array<{
            id: string;
            name: string;
            documentId: string | null;
          }>;
        };
        const map: Record<string, { id: string; name: string }> = {};
        for (const c of data.contracts ?? []) {
          if (c.documentId && !map[c.documentId]) {
            map[c.documentId] = { id: c.id, name: c.name };
          }
        }
        if (!cancelled) {
          setLinkedContractsByDocId(map);
        }
      } catch {
        // Optional cross-link fetch must never block Archive
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [contractsEnabled, view]);

  const effectiveModuleEnabled =
    (searchData?.moduleEnabled ?? receiptsModuleEnabled) &&
    receiptsModuleEnabled;
  const canWrite = Boolean(
    (searchData?.canWrite ?? alertsData?.canWrite ?? false) &&
      effectiveModuleEnabled,
  );

  const tRef = React.useRef(t);
  tRef.current = t;

  const loadSearch = React.useCallback(async () => {
    if (wipeReasonRef.current !== "none" || isBrowserOffline()) {
      return;
    }

    const trimmedFrom = fromDate.trim();
    const trimmedTo = toDate.trim();
    if (
      trimmedFrom.length > 0 &&
      trimmedTo.length > 0 &&
      trimmedFrom > trimmedTo
    ) {
      // Abort any prior in-flight search and surface inline validation instead of issuing a 422 request
      searchSeqRef.current += 1;
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
      setErrorMessage(tRef.current("archive.errors.invalidDateRange"));
      setSearchStatus((prev) => (prev === "loading" ? "ready" : prev));
      return;
    }

    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const seq = ++searchSeqRef.current;

    setSearchStatus("loading");
    setErrorMessage(null);
    try {
      const params = new URLSearchParams();
      params.set("view", view);
      if (appliedQuery.trim().length > 0) {
        params.set("q", appliedQuery.trim());
      }
      if (docTypeFilter !== "all") {
        params.set("docType", docTypeFilter);
      }
      if (warrantyFilter !== "all") {
        params.set("warrantyStatus", warrantyFilter);
      }
      if (trimmedFrom.length > 0) {
        params.set("from", trimmedFrom);
      }
      if (trimmedTo.length > 0) {
        params.set("to", trimmedTo);
      }
      params.set("limit", "50");

      const res = await fetch(
        `/api/v1/documents/search?${params.toString()}`,
        {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        },
      );
      if (seq !== searchSeqRef.current || wipeReasonRef.current !== "none") {
        return;
      }
      if (!res.ok) {
        setSearchStatus("error");
        return;
      }
      const json = (await res.json()) as ArchiveSearchPayload;
      if (seq !== searchSeqRef.current || wipeReasonRef.current !== "none") {
        return;
      }
      setSearchData(json);
      setSearchStatus("ready");
    } catch (err) {
      if (
        (err as { name?: string })?.name === "AbortError" ||
        seq !== searchSeqRef.current ||
        wipeReasonRef.current !== "none"
      ) {
        return;
      }
      setSearchStatus("error");
    } finally {
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
      }
    }
  }, [view, appliedQuery, docTypeFilter, warrantyFilter, fromDate, toDate]);

  const loadAlerts = React.useCallback(async () => {
    if (wipeReasonRef.current !== "none" || isBrowserOffline()) {
      return;
    }

    alertsAbortRef.current?.abort();
    const controller = new AbortController();
    alertsAbortRef.current = controller;
    const seq = ++alertsSeqRef.current;

    setAlertsLoading(true);
    try {
      const params = new URLSearchParams();
      params.set("view", view);
      if (includeAcknowledged) {
        params.set("includeAcknowledged", "true");
      }
      const res = await fetch(
        `/api/v1/documents/warranty-alerts?${params.toString()}`,
        {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        },
      );
      if (seq !== alertsSeqRef.current || wipeReasonRef.current !== "none") {
        return;
      }
      if (res.ok) {
        const json = (await res.json()) as WarrantyAlertsPayload;
        if (seq !== alertsSeqRef.current || wipeReasonRef.current !== "none") {
          return;
        }
        setAlertsData(json);
      }
    } catch (err) {
      if (
        (err as { name?: string })?.name === "AbortError" ||
        seq !== alertsSeqRef.current ||
        wipeReasonRef.current !== "none"
      ) {
        return;
      }
    } finally {
      if (alertsAbortRef.current === controller) {
        alertsAbortRef.current = null;
      }
      if (seq === alertsSeqRef.current) {
        setAlertsLoading(false);
      }
    }
  }, [view, includeAcknowledged]);

  React.useEffect(() => {
    const handleOnline = () => {
      if (wipeReasonRef.current === "offline" && !isBrowserOffline()) {
        wipeReasonRef.current = "none";
        void loadSearch();
        void loadAlerts();
      }
    };
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("online", handleOnline);
    };
  }, [loadSearch, loadAlerts]);

  React.useEffect(() => {
    if (wipeReasonRef.current !== "none") return;
    void loadSearch();
    return () => {
      searchSeqRef.current += 1;
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
    };
  }, [loadSearch]);

  React.useEffect(() => {
    if (wipeReasonRef.current !== "none") return;
    void loadAlerts();
    return () => {
      alertsSeqRef.current += 1;
      alertsAbortRef.current?.abort();
      alertsAbortRef.current = null;
    };
  }, [loadAlerts]);

  const resumeIfOnline = () => {
    if (wipeReasonRef.current === "offline" && !isBrowserOffline()) {
      wipeReasonRef.current = "none";
    }
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    resumeIfOnline();
    if (fromDate && toDate && fromDate > toDate) {
      setErrorMessage(t("archive.errors.invalidDateRange"));
      return;
    }
    setErrorMessage(null);
    setAppliedQuery(searchInput.trim());
  };

  const handleClearSearch = () => {
    resumeIfOnline();
    setSearchInput("");
    setAppliedQuery("");
  };

  const handleResetFilters = () => {
    resumeIfOnline();
    setSearchInput("");
    setAppliedQuery("");
    setDocTypeFilter("all");
    setWarrantyFilter("all");
    setFromDate("");
    setToDate("");
    setErrorMessage(null);
  };

  const handleEvaluateAlerts = async () => {
    if (!canWrite || wipeReasonRef.current !== "none" || isBrowserOffline()) {
      return;
    }
    setBusyAction("evaluate");
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const csrfToken = await fetchCsrfToken();
      if (wipeReasonRef.current !== "none") return;
      const res = await fetch("/api/v1/documents/warranty-alerts/evaluate", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("doc-warranty-eval"),
        },
        body: JSON.stringify({ view }),
      });
      if (wipeReasonRef.current !== "none") return;
      const body = (await res.json().catch(() => null)) as {
        insertedAlerts?: readonly unknown[];
        code?: string;
      } | null;
      if (wipeReasonRef.current !== "none") return;
      if (!res.ok) {
        setErrorMessage(
          body?.code === "MODULE_DISABLED"
            ? t("archive.errors.moduleDisabled")
            : res.status === 403
              ? t("archive.errors.forbidden")
              : t("archive.errors.generic"),
        );
        return;
      }
      const createdCount = body?.insertedAlerts?.length ?? 0;
      setFeedbackMessage(
        t("archive.alerts.evaluatedToast", { count: createdCount }),
      );
      await Promise.all([loadAlerts(), loadSearch()]);
    } catch {
      if (wipeReasonRef.current === "none") {
        setErrorMessage(t("archive.errors.generic"));
      }
    } finally {
      if (wipeReasonRef.current === "none") {
        setBusyAction(null);
      }
    }
  };

  const handleAcknowledgeAlert = async (alertId: string) => {
    if (!canWrite || wipeReasonRef.current !== "none" || isBrowserOffline()) {
      return;
    }
    setBusyAction(`ack-${alertId}`);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const csrfToken = await fetchCsrfToken();
      if (wipeReasonRef.current !== "none") return;
      const res = await fetch(
        `/api/v1/documents/warranty-alerts/${encodeURIComponent(alertId)}/acknowledge`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: {
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("doc-warranty-ack"),
          },
        },
      );
      if (wipeReasonRef.current !== "none") return;
      if (!res.ok) {
        setErrorMessage(
          res.status === 403
            ? t("archive.errors.forbidden")
            : t("archive.errors.generic"),
        );
        return;
      }
      setFeedbackMessage(t("archive.alerts.acknowledgedToast"));
      await Promise.all([loadAlerts(), loadSearch()]);
    } catch {
      if (wipeReasonRef.current === "none") {
        setErrorMessage(t("archive.errors.generic"));
      }
    } finally {
      if (wipeReasonRef.current === "none") {
        setBusyAction(null);
      }
    }
  };

  const handleDownloadDocument = async (doc: ArchiveDocumentSummary) => {
    if (wipeReasonRef.current !== "none" || isBrowserOffline()) return;
    setBusyAction(`dl-${doc.id}`);
    setErrorMessage(null);
    try {
      const csrfToken = await fetchCsrfToken();
      if (wipeReasonRef.current !== "none") return;
      const ticketRes = await fetch(
        `/api/v1/documents/${encodeURIComponent(doc.id)}/ticket`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: { "x-csrf-token": csrfToken },
        },
      );
      if (wipeReasonRef.current !== "none") return;
      if (!ticketRes.ok) {
        setErrorMessage(t("archive.errors.downloadFailed"));
        return;
      }
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      if (wipeReasonRef.current !== "none") return;

      const dlRes = await fetch(
        `/api/v1/documents/${encodeURIComponent(doc.id)}/download`,
        {
          method: "GET",
          credentials: "include",
          cache: "no-store",
          headers: { "x-download-ticket": ticket },
        },
      );
      if (wipeReasonRef.current !== "none") return;
      if (!dlRes.ok) {
        setErrorMessage(t("archive.errors.downloadFailed"));
        return;
      }
      const blob = await dlRes.blob();
      if (wipeReasonRef.current !== "none") return;
      const ext = doc.mimeType === "application/pdf" ? "pdf" : "webp";
      const downloadName = `document-${doc.id}.${ext}`;
      const blobUrl = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        a.href = blobUrl;
        a.download = downloadName;
        a.rel = "noopener noreferrer";
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      }
    } catch {
      if (wipeReasonRef.current === "none") {
        setErrorMessage(t("archive.errors.downloadFailed"));
      }
    } finally {
      if (wipeReasonRef.current === "none") {
        setBusyAction(null);
      }
    }
  };

  const formatDaysLabel = (days: number): string => {
    if (days === 0) return t("archive.warranty.today");
    if (days > 0) return t("archive.warranty.inDays", { count: days });
    return t("archive.warranty.expiredDaysAgo", { count: Math.abs(days) });
  };

  const facets = searchData?.facets ?? { receipt: 0, invoice: 0, bill: 0 };
  const warrantyFacets = searchData?.warrantyFacets ?? {
    active: 0,
    expiring30: 0,
    expiring7: 0,
    expired: 0,
  };
  const allDocFacetCount = facets.receipt + facets.invoice + facets.bill;
  const alerts = alertsData?.alerts ?? [];
  const archiveSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!receiptsModuleEnabled || searchStatus !== "ready") return [];
    const sigs: TresoSignalId[] = [];
    const expiringCount =
      (warrantyFacets.expiring7 ?? 0) + (warrantyFacets.expiring30 ?? 0);
    if (expiringCount > 0 || alerts.some((a) => a.daysRemaining >= 0)) {
      sigs.push("archive_warranty_expiring");
    }
    return sigs;
  }, [
    receiptsModuleEnabled,
    searchStatus,
    warrantyFacets.expiring7,
    warrantyFacets.expiring30,
    alerts,
  ]);

  useTresoScreen({
    screenId: "archive",
    subTab: warrantyFilter !== "all" ? warrantyFilter : docTypeFilter,
    realSignals: archiveSignals,
    entityHint: "receipt",
    dataState: !receiptsModuleEnabled
      ? "disabled"
      : searchStatus === "loading"
        ? "loading"
        : searchStatus === "error"
          ? "error"
          : "ready",
  });

  useTresoFocusTarget("archive.warranty", () => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid="archive-evaluate-alerts-btn"], [data-testid="archive-screen"]',
    );
    focusDomElementSafely(el);
  });
  const showAlertsOpen = alerts.length > 0 || alertsExpanded;
  const hasActiveFilters = Boolean(
    appliedQuery.length > 0 ||
      docTypeFilter !== "all" ||
      warrantyFilter !== "all" ||
      fromDate.length > 0 ||
      toDate.length > 0,
  );

  return (
    <section
      className="space-y-6"
      aria-labelledby="archive-heading"
      data-testid="archive-screen"
    >
      {/* Header */}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1
              id="archive-heading"
              className="text-2xl font-semibold tracking-tight"
            >
              {t("archive.title")}
            </h1>
            <Badge variant="outline" data-testid="archive-view-badge">
              {t(`viewSwitcher.${view}`)}
            </Badge>
            {!canWrite ? (
              <Badge variant="outline">{t("archive.readOnlyBadge")}</Badge>
            ) : null}
          </div>
          <p className="tr-muted max-w-2xl text-sm">{t("archive.subtitle")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canWrite ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="archive-evaluate-alerts-btn"
              disabled={busyAction !== null}
              onClick={() => void handleEvaluateAlerts()}
            >
              <RefreshCw
                className={
                  busyAction === "evaluate"
                    ? "h-4 w-4 animate-spin"
                    : "h-4 w-4"
                }
                aria-hidden="true"
              />
              <span>{t("archive.alerts.checkNow")}</span>
            </Button>
          ) : null}
          {effectiveModuleEnabled ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="archive-open-capture-btn"
              onClick={onOpenCapture}
            >
              <Camera className="h-4 w-4" aria-hidden="true" />
              <span>{t("archive.actions.captureNew")}</span>
            </Button>
          ) : null}
        </div>
      </header>

      {/* Module disabled notice (read-only archive access stays available) */}
      {!effectiveModuleEnabled ? (
        <div
          role="note"
          data-testid="archive-module-disabled-notice"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-4 py-3 text-sm text-[var(--tr-warn-fg)]"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t("archive.moduleDisabledReadonly")}</span>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onOpenSetup}
          >
            {t("archive.enableModuleAction")}
          </Button>
        </div>
      ) : null}

      {/* Feedback / Error banners */}
      {feedbackMessage ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="archive-feedback-banner"
          className="flex items-center gap-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-success)] bg-[var(--tr-success-soft)] px-4 py-2.5 text-sm text-[var(--tr-success-fg)]"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{feedbackMessage}</span>
        </div>
      ) : null}

      {errorMessage ? (
        <div
          role="alert"
          data-testid="archive-error-banner"
          className="flex items-center gap-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-2.5 text-sm text-[var(--tr-danger-fg)]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      ) : null}

      {/* Active Warranty Alerts (shown above search only when there are actionable reminders) */}
      {alerts.length > 0 ? (
        <Card data-testid="archive-warranty-alerts-card">
          <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <CardTitle className="flex items-center gap-2">
                <Bell className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
                <span>{t("archive.alerts.title")}</span>
                <Badge variant="warn">{alerts.length}</Badge>
              </CardTitle>
              <CardDescription>{t("archive.alerts.description")}</CardDescription>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="archive-toggle-acknowledged-btn"
              onClick={() => {
                resumeIfOnline();
                setIncludeAcknowledged((prev) => !prev);
              }}
            >
              {includeAcknowledged
                ? t("archive.alerts.hideAcknowledged")
                : t("archive.alerts.showAcknowledged")}
            </Button>
          </CardHeader>
          <CardContent>
            <ul
              className="divide-y divide-[var(--tr-border)]"
              data-testid="archive-alerts-list"
            >
              {alerts.map((alert) => {
                const displayTitle =
                  alert.vendorName ||
                  alert.originalFilename ||
                  t("receipt.untitled");
                return (
                  <li
                    key={alert.id}
                    data-testid={`warranty-alert-${alert.id}`}
                    className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant={alert.windowDays === 7 ? "danger" : "warn"}
                        >
                          {t("archive.alerts.windowBadge", {
                            days: alert.windowDays,
                          })}
                        </Badge>
                        <Badge variant="accent">
                          {t(`archive.warranty.kind.${alert.warrantyKind}`)}
                        </Badge>
                        <Badge variant="outline">
                          {t(`capture.docTypes.${alert.docType}`)}
                        </Badge>
                        {alert.status === "acknowledged" ? (
                          <Badge variant="outline">
                            {t("archive.alerts.acknowledgedBadge")}
                          </Badge>
                        ) : null}
                      </div>
                      <p className="truncate text-sm font-medium">
                        {displayTitle}
                      </p>
                      <p className="tr-muted flex flex-wrap items-center gap-2 text-xs">
                        <span className="inline-flex items-center gap-1">
                          <CalendarClock
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          {alert.dueOn}
                        </span>
                        <span>·</span>
                        <span>{formatDaysLabel(alert.daysRemaining)}</span>
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        data-testid={`warranty-alert-open-${alert.id}`}
                        onClick={() => onOpenDocument(alert.documentId)}
                      >
                        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("archive.actions.openDocument")}</span>
                      </Button>
                      {canWrite && alert.status === "active" ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          data-testid={`warranty-alert-ack-${alert.id}`}
                          disabled={busyAction !== null}
                          onClick={() => void handleAcknowledgeAlert(alert.id)}
                        >
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t("archive.alerts.acknowledge")}</span>
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      {/* Full-Text Search & Filters */}
      <Card data-testid="archive-search-card">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Search className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
            <span>{t("archive.search.title")}</span>
          </CardTitle>
          <CardDescription>{t("archive.search.description")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form
            role="search"
            onSubmit={handleSearchSubmit}
            className="flex flex-col gap-3 sm:flex-row"
          >
            <div className="relative flex-1">
              <label htmlFor="archive-search-input" className="sr-only">
                {t("archive.search.label")}
              </label>
              <input
                id="archive-search-input"
                type="search"
                autoComplete="off"
                spellCheck={false}
                maxLength={256}
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={t("archive.search.placeholder")}
                data-testid="archive-search-input"
                className={INPUT_CLASS}
              />
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="submit"
                variant="primary"
                size="md"
                data-testid="archive-search-submit"
              >
                <Search className="h-4 w-4" aria-hidden="true" />
                <span>{t("archive.search.submit")}</span>
              </Button>
              {searchInput.length > 0 || appliedQuery.length > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  data-testid="archive-search-clear"
                  onClick={handleClearSearch}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                  <span>{t("archive.search.clear")}</span>
                </Button>
              ) : null}
            </div>
          </form>

          {/* Doc-type facet tabs (strictly visible counts) */}
          <div
            className="flex flex-wrap items-center gap-2"
            role="group"
            aria-label={t("archive.filters.docTypeLabel")}
            data-testid="archive-doctype-filters"
          >
            {(
              [
                ["all", t("archive.filters.docTypeAll"), allDocFacetCount],
                ["receipt", t("capture.docTypes.receipt"), facets.receipt],
                ["invoice", t("capture.docTypes.invoice"), facets.invoice],
                ["bill", t("capture.docTypes.bill"), facets.bill],
              ] as const
            ).map(([value, label, count]) => (
              <Button
                key={value}
                type="button"
                variant={docTypeFilter === value ? "primary" : "secondary"}
                size="sm"
                aria-pressed={docTypeFilter === value}
                data-testid={`archive-filter-doctype-${value}`}
                onClick={() => {
                  resumeIfOnline();
                  setDocTypeFilter(value);
                }}
              >
                <span>{label}</span>
                <Badge
                  variant={docTypeFilter === value ? "default" : "outline"}
                >
                  {count}
                </Badge>
              </Button>
            ))}
          </div>

          {/* Warranty status & Date range filters */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1">
              <label
                htmlFor="archive-warranty-filter"
                className="block text-xs font-medium tr-muted"
              >
                {t("archive.filters.warrantyLabel")}
              </label>
              <Select
                value={warrantyFilter}
                onValueChange={(v) => {
                  resumeIfOnline();
                  setWarrantyFilter(v as WarrantyFilter);
                }}
              >
                <SelectTrigger
                  id="archive-warranty-filter"
                  data-testid="archive-filter-warranty"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="all">
                      {t("archive.filters.warrantyAll")}
                    </SelectItem>
                    <SelectItem value="active">
                      {t("archive.filters.warrantyActive", {
                        count: warrantyFacets.active,
                      })}
                    </SelectItem>
                    <SelectItem value="expiring_30">
                      {t("archive.filters.warrantyExpiring30", {
                        count: warrantyFacets.expiring30,
                      })}
                    </SelectItem>
                    <SelectItem value="expiring_7">
                      {t("archive.filters.warrantyExpiring7", {
                        count: warrantyFacets.expiring7,
                      })}
                    </SelectItem>
                    <SelectItem value="expired">
                      {t("archive.filters.warrantyExpired", {
                        count: warrantyFacets.expired,
                      })}
                    </SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="archive-from-date"
                className="block text-xs font-medium tr-muted"
              >
                {t("archive.filters.fromLabel")}
              </label>
              <input
                id="archive-from-date"
                type="date"
                value={fromDate}
                onChange={(e) => {
                  resumeIfOnline();
                  setFromDate(e.target.value);
                }}
                data-testid="archive-filter-from"
                className={INPUT_CLASS}
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="archive-to-date"
                className="block text-xs font-medium tr-muted"
              >
                {t("archive.filters.toLabel")}
              </label>
              <input
                id="archive-to-date"
                type="date"
                value={toDate}
                onChange={(e) => {
                  resumeIfOnline();
                  setToDate(e.target.value);
                }}
                data-testid="archive-filter-to"
                className={INPUT_CLASS}
              />
            </div>

            <div className="flex items-end">
              {hasActiveFilters ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  className="w-full"
                  data-testid="archive-reset-filters-btn"
                  onClick={handleResetFilters}
                >
                  <Filter className="h-4 w-4" aria-hidden="true" />
                  <span>{t("archive.filters.reset")}</span>
                </Button>
              ) : null}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Results List */}
      <div className="space-y-3" data-testid="archive-results-section">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <ArchiveIcon className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
            <span>
              {t("archive.results.heading", {
                count: searchData?.totalCount ?? 0,
              })}
            </span>
          </h2>
          {appliedQuery.length > 0 ? (
            <span className="tr-muted text-xs">
              {t("archive.results.queryActive", { query: appliedQuery })}
            </span>
          ) : null}
        </div>

        {searchStatus === "loading" && searchData === null ? (
          <StatePanel
            state="loading"
            testId="archive-loading-state"
            title={t("archive.loadingTitle")}
            description={t("archive.loadingDescription")}
          />
        ) : searchStatus === "error" ? (
          <StatePanel
            state="error"
            testId="archive-error-state"
            title={t("archive.errorTitle")}
            description={t("archive.errorDescription")}
            action={
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => {
                  resumeIfOnline();
                  void loadSearch();
                }}
              >
                {t("common.retry")}
              </Button>
            }
          />
        ) : !searchData || searchData.items.length === 0 ? (
          <StatePanel
            state="empty"
            testId="archive-empty-state"
            title={
              hasActiveFilters
                ? t("archive.results.noMatchTitle")
                : t("archive.results.emptyTitle")
            }
            description={
              hasActiveFilters
                ? t("archive.results.noMatchDescription")
                : t("archive.results.emptyDescription")
            }
            action={
              hasActiveFilters ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={handleResetFilters}
                >
                  {t("archive.filters.reset")}
                </Button>
              ) : effectiveModuleEnabled ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={onOpenCapture}
                >
                  {t("archive.actions.captureNew")}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="grid gap-3" data-testid="archive-results-list">
            {searchData.items.map((hit) => {
              const doc = hit.document;
              const title =
                doc.vendorName ||
                doc.originalFilename ||
                t("receipt.untitled");
              const formattedTotal =
                doc.totalMinor !== null
                  ? formatMoney(
                      {
                        minor: BigInt(doc.totalMinor),
                        currency: doc.currency ?? baseCurrency,
                      },
                      fmtLocale,
                    )
                  : null;
              const isDownloading = busyAction === `dl-${doc.id}`;
              const linkedContract = contractsEnabled
                ? linkedContractsByDocId[doc.id] ?? null
                : null;

              return (
                <Card
                  key={doc.id}
                  data-testid={`archive-hit-${doc.id}`}
                  className="transition hover:border-[var(--tr-border-strong)]"
                >
                  <CardContent className="pt-5">
                    <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 flex-1 space-y-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="default">
                            {t(`capture.docTypes.${doc.docType}`)}
                          </Badge>
                          <Badge variant="outline">
                            {t(`capture.scopes.${doc.visibility}`)}
                          </Badge>
                          <Badge variant="outline">
                            {doc.mimeType === "application/pdf"
                              ? "PDF"
                              : "WebP"}
                          </Badge>
                          {hit.activeAlertCount > 0 ? (
                            <Badge variant="warn">
                              {t("archive.results.activeAlertsBadge", {
                                count: hit.activeAlertCount,
                              })}
                            </Badge>
                          ) : null}
                          {linkedContract ? (
                            <Badge variant="accent">
                              {t("contracts.crossLinks.linkedContract", {
                                name: linkedContract.name,
                                defaultValue: linkedContract.name,
                              })}
                            </Badge>
                          ) : null}
                        </div>

                        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                          <h3 className="truncate text-base font-semibold">
                            {title}
                          </h3>
                          {formattedTotal ? (
                            <MoneyAmount className="font-mono text-sm font-semibold">
                              {formattedTotal}
                            </MoneyAmount>
                          ) : null}
                        </div>

                        <div className="tr-muted flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                          {doc.capturedOn ? (
                            <span>
                              {t("archive.results.dateLabel", {
                                date: doc.capturedOn,
                              })}
                            </span>
                          ) : null}
                          {doc.counterpartyTaxId ? (
                            <span>
                              {t("archive.results.taxIdLabel", {
                                taxId: doc.counterpartyTaxId,
                              })}
                            </span>
                          ) : null}
                          {workspaceKind === "business" &&
                          doc.docType === "invoice" &&
                          onOpenBusiness ? (
                            <button
                              type="button"
                              onClick={onOpenBusiness}
                              className="underline hover:text-[var(--tr-fg)]"
                            >
                              {t("modules.business.title")}
                            </button>
                          ) : null}
                          {hit.itemCount > 0 ? (
                            <span>
                              {t("archive.results.itemsCount", {
                                count: hit.itemCount,
                              })}
                            </span>
                          ) : null}
                        </div>

                        {/* Warranty & Statutory Rękojmia Dates */}
                        {doc.warrantyUntil || doc.statutoryWarrantyUntil ? (
                          <div className="flex flex-wrap items-center gap-2 pt-0.5">
                            {doc.warrantyUntil &&
                            hit.warrantyDaysRemaining !== null ? (
                              <Badge
                                variant={getWarrantyBadgeVariant(
                                  hit.warrantyDaysRemaining,
                                )}
                              >
                                {t("archive.warranty.warrantyDateBadge", {
                                  date: doc.warrantyUntil,
                                  remaining: formatDaysLabel(
                                    hit.warrantyDaysRemaining,
                                  ),
                                })}
                              </Badge>
                            ) : null}
                            {doc.statutoryWarrantyUntil &&
                            hit.statutoryWarrantyDaysRemaining !== null ? (
                              <Badge
                                variant={getWarrantyBadgeVariant(
                                  hit.statutoryWarrantyDaysRemaining,
                                )}
                              >
                                {t("archive.warranty.statutoryDateBadge", {
                                  date: doc.statutoryWarrantyUntil,
                                  remaining: formatDaysLabel(
                                    hit.statutoryWarrantyDaysRemaining,
                                  ),
                                })}
                              </Badge>
                            ) : null}
                          </div>
                        ) : null}

                        {/* Matched / listed receipt items */}
                        {hit.matchedItems.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            {hit.matchedItems.map((label, idx) => (
                              <span
                                key={`${doc.id}-item-${idx}`}
                                className="inline-flex items-center rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2 py-0.5 text-xs text-[var(--tr-fg-muted)]"
                              >
                                {label}
                              </span>
                            ))}
                          </div>
                        ) : null}

                        {doc.notes ? (
                          <p className="tr-muted line-clamp-2 text-xs">
                            {doc.notes}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-2 sm:flex-col sm:items-end">
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          data-testid={`archive-open-${doc.id}`}
                          onClick={() => onOpenDocument(doc.id)}
                        >
                          <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t("archive.actions.openDocument")}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          data-testid={`archive-download-${doc.id}`}
                          disabled={busyAction !== null}
                          onClick={() => void handleDownloadDocument(doc)}
                        >
                          <Download className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>
                            {isDownloading
                              ? t("receipt.actions.downloading")
                              : t("archive.actions.download")}
                          </span>
                        </Button>
                        {contractsEnabled ? (
                          linkedContract && onOpenContracts ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              data-testid={`archive-open-contract-${doc.id}`}
                              onClick={onOpenContracts}
                            >
                              <ExternalLink
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                              <span>
                                {t("contracts.crossLinks.openContracts", {
                                  defaultValue: t("modules.contracts.title"),
                                })}
                              </span>
                            </Button>
                          ) : canWrite && onTrackAsContract ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              data-testid={`archive-track-contract-${doc.id}`}
                              onClick={() => onTrackAsContract(doc.id)}
                            >
                              <CalendarClock
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                              <span>
                                {t("contracts.crossLinks.trackAsContract", {
                                  defaultValue: t("modules.contracts.title"),
                                })}
                              </span>
                            </Button>
                          ) : null
                        ) : null}
                      </div>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}

        {searchData && searchData.totalCount > searchData.items.length ? (
          <div
            role="note"
            data-testid="archive-limit-notice"
            className="flex items-start gap-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-4 py-2.5 text-xs text-[var(--tr-warn-fg)]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              {t("archive.results.limitNotice", {
                shown: searchData.items.length,
                total: searchData.totalCount,
              })}
            </span>
          </div>
        ) : null}
      </div>

      {/* Collapsed Warranty Alerts Strip when no active reminders exist */}
      {alerts.length === 0 ? (
        <Collapsible open={showAlertsOpen} onOpenChange={setAlertsExpanded}>
          <Card data-testid="archive-warranty-alerts-card">
            <CardContent className="py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs text-[var(--tr-fg-muted)]">
                  <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--tr-accent)]" aria-hidden="true" />
                  <span>{t("archive.alerts.compactEmptyTitle")}</span>
                  <Badge variant="outline">0</Badge>
                </div>
                <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="archive-warranty-toggle-btn"
                  >
                    <ChevronDown
                      className={`h-4 w-4 transition-transform ${showAlertsOpen ? "rotate-180" : ""}`}
                      aria-hidden="true"
                    />
                    <span>
                      {showAlertsOpen
                        ? t("archive.alerts.collapseToggle")
                        : t("archive.alerts.expandToggle")}
                    </span>
                  </Button>
                </CollapsibleTrigger>
              </div>
              <CollapsibleContent className="mt-3 space-y-3 border-t border-[var(--tr-border)] pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="tr-muted text-xs">{t("archive.alerts.description")}</p>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="archive-toggle-acknowledged-btn"
                    onClick={() => {
                      resumeIfOnline();
                      setIncludeAcknowledged((prev) => !prev);
                    }}
                  >
                    {includeAcknowledged
                      ? t("archive.alerts.hideAcknowledged")
                      : t("archive.alerts.showAcknowledged")}
                  </Button>
                </div>
                {alertsLoading && alertsData === null ? (
                  <p className="tr-muted text-sm">{t("archive.alerts.loading")}</p>
                ) : (
                  <div
                    data-testid="archive-alerts-empty"
                    className="flex items-center gap-2.5 rounded-[var(--tr-radius-sm)] border border-dashed border-[var(--tr-border)] px-4 py-3 text-sm tr-muted"
                  >
                    <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{t("archive.alerts.empty")}</span>
                  </div>
                )}
              </CollapsibleContent>
            </CardContent>
          </Card>
        </Collapsible>
      ) : null}
    </section>
  );
}
