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
  formatMoney,
  MoneyAmount,
  PRIVACY_MASK_TEXT,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  Switch,
  TechNote,
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  Eye,
  FileText,
  Lock,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { serializeSettlementPreviewSnapshot } from "../lib/settlementSnapshot.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

export interface SharedSettlementAmountItemDto {
  readonly minor: string;
  readonly currency: string;
}

export interface SharedSettlementItemViewDto {
  readonly id: string;
  readonly day: string;
  readonly amount: SharedSettlementAmountItemDto;
  readonly label: string;
}

export interface MySettlementLinkItemDto {
  readonly shareId: string;
  readonly sourceTransactionId: string;
  readonly publishedSourceRevision: string;
  readonly currentSourceRevision: string | null;
  readonly sourceVoided: boolean;
  readonly sourceDeleted: boolean;
  readonly outdated: boolean;
  readonly publishedAt: string;
}

interface SettlementPreviewPayloadDto {
  readonly preview: {
    readonly id: string | null;
    readonly day: string;
    readonly amount: SharedSettlementAmountItemDto;
    readonly label: string;
  };
  readonly includeReceipt: boolean;
  readonly receiptSupported: boolean;
  readonly alreadyShared: boolean;
  readonly existingShareId: string | null;
}

interface PrivateTransactionCandidateDto {
  readonly id: string;
  readonly visibility: "private" | "shared";
  readonly bookedOn: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly status: "posted" | "voided";
}

export interface SettlementProps {
  readonly locale: UiLocaleId;
  readonly householdModuleEnabled: boolean;
  readonly onOpenSetup: () => void;
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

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

function formatTransactionCandidateLabel(
  tx: PrivateTransactionCandidateDto,
  fmtLocale: string,
  privacyMasked = false,
): string {
  const nameParts = [tx.payee.trim(), tx.title.trim()].filter(
    (part) => part.length > 0,
  );
  const caption =
    nameParts.length > 0 ? nameParts.join(" — ").slice(0, 80) : tx.bookedOn;
  const formattedAmount = privacyMasked
    ? PRIVACY_MASK_TEXT
    : formatMoney(
        { minor: BigInt(tx.amountMinor), currency: tx.currency },
        fmtLocale,
      );
  return `${tx.bookedOn} · ${caption} · ${formattedAmount}`;
}

interface FrozenSettlementPreview {
  readonly transactionId: string;
  readonly customLabel: string;
  readonly payload: SettlementPreviewPayloadDto;
}

export function Settlement({
  locale,
  householdModuleEnabled,
  onOpenSetup,
}: SettlementProps) {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const fmtLocale = getFormattingLocale(locale);

  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [settlements, setSettlements] = React.useState<
    readonly SharedSettlementItemViewDto[]
  >([]);
  const [myLinks, setMyLinks] = React.useState<
    readonly MySettlementLinkItemDto[]
  >([]);
  const [privateTransactions, setPrivateTransactions] = React.useState<
    readonly PrivateTransactionCandidateDto[]
  >([]);

  const [selectedTxId, setSelectedTxId] = React.useState<string>("");
  const [customLabel, setCustomLabel] = React.useState<string>("");
  const [previewLoading, setPreviewLoading] = React.useState(false);
  const [frozenPreview, setFrozenPreview] =
    React.useState<FrozenSettlementPreview | null>(null);
  const [previewDialogOpen, setPreviewDialogOpen] = React.useState(false);
  const [publishDialogError, setPublishDialogError] = React.useState<
    string | null
  >(null);
  const [publishing, setPublishing] = React.useState(false);
  const previewReqSeqRef = React.useRef(0);

  const [republishLoadingId, setRepublishLoadingId] = React.useState<
    string | null
  >(null);
  const [republishTarget, setRepublishTarget] = React.useState<{
    readonly item: SharedSettlementItemViewDto;
    readonly myLink: MySettlementLinkItemDto;
    readonly preview: SettlementPreviewPayloadDto;
  } | null>(null);
  const [republishLabel, setRepublishLabel] = React.useState<string>("");
  const [republishing, setRepublishing] = React.useState(false);
  const [revokeTarget, setRevokeTarget] =
    React.useState<SharedSettlementItemViewDto | null>(null);
  const [revoking, setRevoking] = React.useState(false);

  const [notice, setNotice] = React.useState<{
    readonly tone: "success" | "error";
    readonly text: string;
  } | null>(null);

  const settlementSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!householdModuleEnabled || status !== "ready") return [];
    const out: TresoSignalId[] = [];
    if (myLinks.some((l) => l.outdated || l.sourceVoided || l.sourceDeleted)) {
      out.push("settlement_outdated");
    }
    if (settlements.length > 0) {
      out.push("settlements_unsettled_balance");
    }
    return out;
  }, [householdModuleEnabled, status, myLinks, settlements.length]);

  useTresoScreen({
    screenId: "settlements",
    subTab: previewDialogOpen
      ? "preview"
      : myLinks.length > 0
        ? "published"
        : "share",
    realSignals: settlementSignals,
    dataState: !householdModuleEnabled ? "disabled" : status,
  });

  const loadData = React.useCallback(async (signal?: AbortSignal) => {
    setStatus((prev) => (prev === "ready" ? "ready" : "loading"));
    try {
      const [settlementsRes, txRes] = await Promise.all([
        fetch("/api/v1/settlements", {
          credentials: "include",
          cache: "no-store",
          ...(signal ? { signal } : {}),
        }),
        fetch("/api/v1/transactions?view=mine&limit=100", {
          credentials: "include",
          cache: "no-store",
          ...(signal ? { signal } : {}),
        }),
      ]);
      if (signal?.aborted) return;
      if (!settlementsRes.ok) {
        setStatus("error");
        return;
      }

      const settlementsJson = (await settlementsRes.json()) as {
        settlements: SharedSettlementItemViewDto[];
        myLinks: MySettlementLinkItemDto[];
      };
      setSettlements(settlementsJson.settlements ?? []);
      setMyLinks(settlementsJson.myLinks ?? []);

      if (txRes.ok) {
        const txJson = (await txRes.json()) as {
          transactions?: PrivateTransactionCandidateDto[];
        };
        const candidates = (txJson.transactions ?? []).filter(
          (tx) => tx.visibility === "private" && tx.status === "posted",
        );
        setPrivateTransactions(candidates);
      } else {
        setPrivateTransactions([]);
      }

      setStatus("ready");
    } catch {
      if (signal?.aborted) return;
      setStatus("error");
    }
  }, []);

  React.useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

  const myLinkByShareId = React.useMemo(() => {
    const map = new Map<string, MySettlementLinkItemDto>();
    for (const link of myLinks) {
      map.set(link.shareId, link);
    }
    return map;
  }, [myLinks]);

  const sharedSourceTxIds = React.useMemo(
    () => new Set(myLinks.map((link) => link.sourceTransactionId)),
    [myLinks],
  );

  const shareableTransactions = React.useMemo(
    () =>
      privateTransactions.filter((tx) => !sharedSourceTxIds.has(tx.id)),
    [privateTransactions, sharedSourceTxIds],
  );

  const mapErrorCode = React.useCallback(
    (code?: string): string => {
      switch (code) {
        case "MODULE_DISABLED":
          return t("settlements.errors.moduleDisabled");
        case "RECEIPT_SHARING_NOT_AVAILABLE":
          return t("settlements.errors.receiptNotAvailable");
        case "ALREADY_SHARED":
          return t("settlements.errors.alreadyShared");
        case "PRIVATE_TRANSACTION_REQUIRED":
          return t("settlements.errors.privateRequired");
        case "TRANSACTION_VOIDED":
          return t("settlements.errors.transactionVoided");
        case "SETTLEMENT_PREVIEW_STALE":
          return t("settlements.errors.previewStale");
        case "FORBIDDEN_SETTLEMENT_OWNER":
        case "FORBIDDEN":
          return t("settlements.errors.forbidden");
        case "NOT_FOUND":
          return t("settlements.errors.notFound");
        default:
          return t("settlements.errors.generic");
      }
    },
    [t],
  );

  const invalidatePreview = React.useCallback(() => {
    previewReqSeqRef.current += 1;
    setFrozenPreview(null);
    setPreviewDialogOpen(false);
    setPublishDialogError(null);
  }, []);

  const handleOpenPreview = async (event: React.FormEvent) => {
    event.preventDefault();
    const txIdSnapshot = selectedTxId;
    const labelSnapshot = customLabel.trim();
    if (!txIdSnapshot) {
      setNotice({
        tone: "error",
        text: t("settlements.shareForm.selectRequired"),
      });
      return;
    }

    const reqSeq = ++previewReqSeqRef.current;
    setPreviewLoading(true);
    setFrozenPreview(null);
    setPublishDialogError(null);
    setNotice(null);
    try {
      const csrfToken = await fetchCsrfToken();
      if (reqSeq !== previewReqSeqRef.current) return;
      const res = await fetch("/api/v1/settlements/preview", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({
          transactionId: txIdSnapshot,
          includeReceipt: false,
          ...(labelSnapshot.length > 0 ? { label: labelSnapshot } : {}),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as
        | SettlementPreviewPayloadDto
        | { code?: string };
      if (reqSeq !== previewReqSeqRef.current) return;
      if (!res.ok) {
        setNotice({
          tone: "error",
          text: mapErrorCode((json as { code?: string }).code),
        });
        return;
      }
      setFrozenPreview({
        transactionId: txIdSnapshot,
        customLabel: labelSnapshot,
        payload: json as SettlementPreviewPayloadDto,
      });
      setPreviewDialogOpen(true);
    } catch {
      if (reqSeq !== previewReqSeqRef.current) return;
      setNotice({ tone: "error", text: t("settlements.errors.generic") });
    } finally {
      if (reqSeq === previewReqSeqRef.current) {
        setPreviewLoading(false);
      }
    }
  };

  const [republishDialogError, setRepublishDialogError] = React.useState<
    string | null
  >(null);

  const handleConfirmPublish = async () => {
    if (!frozenPreview) return;
    const {
      transactionId: approvedTxId,
      customLabel: approvedLabel,
      payload: approvedPayload,
    } = frozenPreview;
    setPublishing(true);
    setPublishDialogError(null);
    setNotice(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const snapshotHeader = serializeSettlementPreviewSnapshot(
        approvedPayload.preview,
      );
      const res = await fetch("/api/v1/settlements", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("settlement-share"),
          "x-settlement-preview-snapshot": snapshotHeader,
        },
        body: JSON.stringify({
          transactionId: approvedTxId,
          includeReceipt: false,
          ...(approvedLabel.length > 0 ? { label: approvedLabel } : {}),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { code?: string };
      if (!res.ok) {
        if (json.code === "SETTLEMENT_PREVIEW_STALE") {
          // Immediately refresh the preview inside the open dialog so the user can review the updated amount/date/label
          const refreshRes = await fetch("/api/v1/settlements/preview", {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
            },
            body: JSON.stringify({
              transactionId: approvedTxId,
              includeReceipt: false,
              ...(approvedLabel.length > 0 ? { label: approvedLabel } : {}),
            }),
          });
          if (refreshRes.ok) {
            const refreshed =
              (await refreshRes.json()) as SettlementPreviewPayloadDto;
            setFrozenPreview({
              transactionId: approvedTxId,
              customLabel: approvedLabel,
              payload: refreshed,
            });
          }
        }
        const msg = mapErrorCode(json.code);
        setPublishDialogError(msg);
        setNotice({ tone: "error", text: msg });
        return;
      }
      previewReqSeqRef.current += 1;
      setPreviewDialogOpen(false);
      setFrozenPreview(null);
      setPublishDialogError(null);
      setSelectedTxId("");
      setCustomLabel("");
      setNotice({
        tone: "success",
        text: t("settlements.shareForm.publishedToast"),
      });
      await loadData();
    } catch {
      const msg = t("settlements.errors.generic");
      setPublishDialogError(msg);
      setNotice({ tone: "error", text: msg });
    } finally {
      setPublishing(false);
    }
  };

  const handleOpenRepublishPreview = async (
    item: SharedSettlementItemViewDto,
    myLink: MySettlementLinkItemDto,
  ) => {
    setRepublishLoadingId(item.id);
    setNotice(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/settlements/preview", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({
          transactionId: myLink.sourceTransactionId,
          includeReceipt: false,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as
        | SettlementPreviewPayloadDto
        | { code?: string };
      if (!res.ok) {
        setNotice({
          tone: "error",
          text: mapErrorCode((json as { code?: string }).code),
        });
        return;
      }
      const preview = json as SettlementPreviewPayloadDto;
      setRepublishTarget({ item, myLink, preview });
      setRepublishLabel(preview.preview.label);
    } catch {
      setNotice({ tone: "error", text: t("settlements.errors.generic") });
    } finally {
      setRepublishLoadingId(null);
    }
  };

  const handleConfirmRepublish = async () => {
    if (!republishTarget) return;
    const trimmedLabel = republishLabel.trim();
    if (trimmedLabel.length === 0) {
      setNotice({
        tone: "error",
        text: t("settlements.republishDialog.labelRequired"),
      });
      return;
    }

    setRepublishing(true);
    setNotice(null);
    try {
      setRepublishDialogError(null);
      const csrfToken = await fetchCsrfToken();
      const sendExplicitLabel =
        trimmedLabel !== republishTarget.preview.preview.label;
      const expectedRepublishSnapshot = {
        ...republishTarget.preview.preview,
        label: sendExplicitLabel
          ? trimmedLabel
          : republishTarget.preview.preview.label,
      };
      const snapshotHeader = serializeSettlementPreviewSnapshot(
        expectedRepublishSnapshot,
      );
      const res = await fetch(
        `/api/v1/settlements/${republishTarget.item.id}/republish`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("settlement-republish"),
            "x-settlement-preview-snapshot": snapshotHeader,
          },
          body: JSON.stringify({
            includeReceipt: false,
            ...(sendExplicitLabel ? { label: trimmedLabel } : {}),
          }),
        },
      );
      const json = (await res.json().catch(() => ({}))) as { code?: string };
      if (!res.ok) {
        if (json.code === "SETTLEMENT_PREVIEW_STALE") {
          const sourceTxId = republishTarget.myLink.sourceTransactionId;
          if (sourceTxId) {
            const refreshRes = await fetch("/api/v1/settlements/preview", {
              method: "POST",
              credentials: "include",
              headers: {
                "content-type": "application/json",
                "x-csrf-token": csrfToken,
              },
              body: JSON.stringify({
                transactionId: sourceTxId,
                includeReceipt: false,
              }),
            });
            if (refreshRes.ok) {
              const refreshed =
                (await refreshRes.json()) as SettlementPreviewPayloadDto;
              setRepublishTarget({
                ...republishTarget,
                preview: refreshed,
              });
              setRepublishLabel(refreshed.preview.label);
            }
          }
        }
        const msg = mapErrorCode(json.code);
        setRepublishDialogError(msg);
        setNotice({ tone: "error", text: msg });
        return;
      }
      setRepublishTarget(null);
      setRepublishLabel("");
      setRepublishDialogError(null);
      setNotice({
        tone: "success",
        text: t("settlements.list.republishedToast"),
      });
      await loadData();
    } catch {
      const msg = t("settlements.errors.generic");
      setRepublishDialogError(msg);
      setNotice({ tone: "error", text: msg });
    } finally {
      setRepublishing(false);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget) return;
    setRevoking(true);
    setNotice(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/settlements/${revokeTarget.id}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("settlement-revoke"),
        },
      });
      if (!res.ok && res.status !== 204) {
        const json = (await res.json().catch(() => ({}))) as { code?: string };
        setNotice({ tone: "error", text: mapErrorCode(json.code) });
        return;
      }
      setRevokeTarget(null);
      setNotice({
        tone: "success",
        text: t("settlements.revokeDialog.revokedToast"),
      });
      await loadData();
    } catch {
      setNotice({ tone: "error", text: t("settlements.errors.generic") });
    } finally {
      setRevoking(false);
    }
  };

  if (status === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="settlements-loading-state"
        title={t("settlements.loadingTitle")}
        description={t("settlements.loadingDescription")}
      />
    );
  }

  if (status === "error") {
    return (
      <StatePanel
        state="error"
        testId="settlements-error-state"
        title={t("settlements.errorTitle")}
        description={t("settlements.errorDescription")}
        action={
          <Button
            variant="primary"
            size="sm"
            onClick={() => void loadData()}
          >
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-6" data-testid="settlements-view">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold tracking-tight">
              {t("settlements.title")}
            </h1>
            <Badge variant="default" className="inline-flex items-center gap-1">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("settlements.isolationBadge")}</span>
            </Badge>
          </div>
          <p className="tr-muted max-w-3xl text-sm">
            {t("settlements.subtitle")}
          </p>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => void loadData()}
          data-testid="settlements-refresh-btn"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("settlements.refresh")}</span>
        </Button>
      </div>

      {notice ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="settlements-notice"
          className={
            notice.tone === "success"
              ? "flex items-center gap-2 rounded-[var(--tr-radius-md)] border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-[var(--tr-fg)]"
              : "flex items-center gap-2 rounded-[var(--tr-radius-md)] border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-[var(--tr-fg)]"
          }
        >
          {notice.tone === "success" ? (
            <CheckCircle2
              className="h-4 w-4 shrink-0 text-emerald-500"
              aria-hidden="true"
            />
          ) : (
            <AlertTriangle
              className="h-4 w-4 shrink-0 text-rose-500"
              aria-hidden="true"
            />
          )}
          <span>{notice.text}</span>
        </div>
      ) : null}

      {!householdModuleEnabled ? (
        <Card data-testid="settlements-module-disabled-notice">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <CardTitle className="flex items-center gap-2 text-base">
                  <ShieldAlert className="h-4 w-4" aria-hidden="true" />
                  <span>{t("settlements.disabledNotice.title")}</span>
                </CardTitle>
                <CardDescription>
                  {t("settlements.disabledNotice.description")}
                </CardDescription>
              </div>
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={onOpenSetup}
              >
                {t("settlements.disabledNotice.openSetup")}
              </Button>
            </div>
          </CardHeader>
        </Card>
      ) : (
        <Card data-testid="settlements-share-card">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Send className="h-4 w-4" aria-hidden="true" />
              <span>{t("settlements.shareForm.title")}</span>
            </CardTitle>
            <CardDescription>
              {t("settlements.shareForm.description")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleOpenPreview} className="space-y-4">
              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor="settlement-source-tx"
                    className="block text-xs font-medium uppercase tracking-wide tr-muted"
                  >
                    {t("settlements.shareForm.transactionLabel")}
                  </label>
                  <Select
                    value={selectedTxId}
                    onValueChange={(value) => {
                      invalidatePreview();
                      setSelectedTxId(value);
                    }}
                    disabled={
                      shareableTransactions.length === 0 ||
                      previewLoading ||
                      publishing
                    }
                  >
                    <SelectTrigger
                      id="settlement-source-tx"
                      data-testid="settlement-source-select"
                    >
                      <SelectValue
                        placeholder={
                          shareableTransactions.length === 0
                            ? t("settlements.shareForm.noPrivateTransactions")
                            : t("settlements.shareForm.transactionPlaceholder")
                        }
                      />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {shareableTransactions.map((tx) => (
                          <SelectItem key={tx.id} value={tx.id}>
                            {formatTransactionCandidateLabel(
                              tx,
                              fmtLocale,
                              privacyMasked,
                            )}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="settlement-custom-label"
                    className="block text-xs font-medium uppercase tracking-wide tr-muted"
                  >
                    {t("settlements.shareForm.labelOverride")}
                  </label>
                  <input
                    id="settlement-custom-label"
                    type="text"
                    maxLength={240}
                    disabled={previewLoading || publishing}
                    value={customLabel}
                    onChange={(e) => {
                      invalidatePreview();
                      setCustomLabel(e.target.value);
                    }}
                    placeholder={t("settlements.shareForm.labelPlaceholder")}
                    className={INPUT_CLASS}
                    data-testid="settlement-label-input"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] px-3.5 py-3">
                <div className="flex items-start gap-2.5">
                  <FileText
                    className="mt-0.5 h-4 w-4 shrink-0 tr-muted"
                    aria-hidden="true"
                  />
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">
                        {t("settlements.shareForm.receiptLabel")}
                      </span>
                      <Badge variant="default">
                        {t("settlements.shareForm.receiptOffBadge")}
                      </Badge>
                    </div>
                    <p className="tr-muted text-xs">
                      {t("settlements.shareForm.receiptUnavailableHint")}
                    </p>
                  </div>
                </div>
                <Switch
                  checked={false}
                  disabled
                  aria-label={t("settlements.shareForm.receiptLabel")}
                  data-testid="settlement-receipt-switch"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <p className="tr-muted flex items-center gap-1.5 text-xs">
                    <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{t("settlements.shareForm.privacyGuarantee")}</span>
                  </p>
                  <p
                    className="tr-muted text-xs"
                    data-testid="settlement-personal-loan-share-hint"
                  >
                    {t("settlements.shareForm.personalLoanShareHint")}
                  </p>
                </div>
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  disabled={
                    previewLoading ||
                    !selectedTxId ||
                    shareableTransactions.length === 0
                  }
                  data-testid="settlement-preview-btn"
                >
                  <Eye className="h-4 w-4" aria-hidden="true" />
                  <span>
                    {previewLoading
                      ? t("settlements.shareForm.previewing")
                      : t("settlements.shareForm.previewButton")}
                  </span>
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      <Card data-testid="settlements-list-card">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base">
                {t("settlements.list.title")}
              </CardTitle>
              <CardDescription>
                {t("settlements.list.description")}
              </CardDescription>
            </div>
            <Badge variant="default">
              {t("settlements.list.count", { count: settlements.length })}
            </Badge>
          </div>
        </CardHeader>
        <CardContent>
          {settlements.length === 0 ? (
            <StatePanel
              state="empty"
              testId="settlements-empty-state"
              title={t("settlements.list.emptyTitle")}
              description={t("settlements.list.emptyDescription")}
            />
          ) : (
            <div className="space-y-3" data-testid="settlements-cards">
              {settlements.map((item) => {
                const myLink = myLinkByShareId.get(item.id);
                const formattedAmount = formatMoney(
                  {
                    minor: BigInt(item.amount.minor),
                    currency: item.amount.currency,
                  },
                  fmtLocale,
                );
                return (
                  <article
                    key={item.id}
                    data-testid={`settlement-card-${item.id}`}
                    className="flex flex-wrap items-center justify-between gap-4 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-4 py-3.5"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="truncate text-sm font-semibold">
                          {item.label}
                        </h3>
                        {myLink ? (
                          <Badge variant="default">
                            {t("settlements.list.sharedByYou")}
                          </Badge>
                        ) : null}
                        {myLink?.outdated ? (
                          <Badge
                            variant="warn"
                            data-testid={`settlement-outdated-${item.id}`}
                          >
                            {myLink.sourceVoided
                              ? t("settlements.list.sourceVoidedBadge")
                              : t("settlements.list.outdatedBadge")}
                          </Badge>
                        ) : null}
                      </div>
                      <div className="tr-muted flex flex-wrap items-center gap-3 text-xs">
                        <span className="inline-flex items-center gap-1">
                          <Calendar
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>{item.day}</span>
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      <MoneyAmount className="font-mono text-base font-semibold tabular-nums">
                        {formattedAmount}
                      </MoneyAmount>

                      {myLink ? (
                        <div className="flex items-center gap-2">
                          {myLink.outdated &&
                          !myLink.sourceVoided &&
                          !myLink.sourceDeleted &&
                          householdModuleEnabled ? (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={republishLoadingId === item.id}
                              onClick={() =>
                                void handleOpenRepublishPreview(item, myLink)
                              }
                              data-testid={`settlement-republish-${item.id}`}
                            >
                              <Sparkles
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                              <span>
                                {republishLoadingId === item.id
                                  ? t("settlements.shareForm.previewing")
                                  : t("settlements.list.republish")}
                              </span>
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            variant="danger"
                            size="sm"
                            onClick={() => setRevokeTarget(item)}
                            data-testid={`settlement-revoke-${item.id}`}
                          >
                            <Trash2
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>{t("settlements.list.revoke")}</span>
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog
        open={previewDialogOpen}
        onOpenChange={(open) => {
          if (!publishing) {
            setPreviewDialogOpen(open);
            if (!open) {
              setPublishDialogError(null);
            }
          }
        }}
      >
        <DialogContent data-testid="settlement-preview-dialog">
          <DialogHeader>
            <DialogTitle>{t("settlements.previewDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("settlements.previewDialog.description")}
            </DialogDescription>
          </DialogHeader>

          {publishDialogError ? (
            <div
              role="alert"
              data-testid="settlement-preview-error"
              className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs text-[var(--tr-danger-fg)]"
            >
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{publishDialogError}</span>
            </div>
          ) : null}

          {frozenPreview ? (
            <div className="space-y-4">
              <dl className="divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] text-sm">
                <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                  <dt className="tr-muted font-medium">
                    {t("settlements.previewDialog.fieldLabel")}
                  </dt>
                  <dd className="text-right font-medium">
                    {frozenPreview.payload.preview.label}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                  <dt className="tr-muted font-medium">
                    {t("settlements.previewDialog.fieldDay")}
                  </dt>
                  <dd className="font-mono">
                    {frozenPreview.payload.preview.day}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                  <dt className="tr-muted font-medium">
                    {t("settlements.previewDialog.fieldAmount")}
                  </dt>
                  <dd className="font-mono font-semibold tabular-nums">
                    <MoneyAmount>
                      {formatMoney(
                        {
                          minor: BigInt(
                            frozenPreview.payload.preview.amount.minor,
                          ),
                          currency:
                            frozenPreview.payload.preview.amount.currency,
                        },
                        fmtLocale,
                      )}
                    </MoneyAmount>
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                  <dt className="tr-muted font-medium">
                    {t("settlements.previewDialog.fieldId")}
                  </dt>
                  <dd className="tr-muted text-xs">
                    {t("settlements.previewDialog.newIdAssigned")}
                  </dd>
                </div>
              </dl>

              <div className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 text-xs tr-muted">
                <p>{t("settlements.previewDialog.receiptOffNote")}</p>
                <p>{t("settlements.previewDialog.noAutoSyncNote")}</p>
                <p>{t("settlements.previewDialog.downloadedCopyCaveat")}</p>
              </div>
            </div>
          ) : null}

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={publishing}>
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="primary"
              disabled={
                publishing ||
                !frozenPreview ||
                frozenPreview.payload.alreadyShared
              }
              onClick={() => void handleConfirmPublish()}
              data-testid="settlement-confirm-publish-btn"
            >
              <Send className="h-4 w-4" aria-hidden="true" />
              <span>
                {publishing
                  ? t("settlements.previewDialog.publishing")
                  : t("settlements.previewDialog.confirmPublish")}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={republishTarget !== null}
        onOpenChange={(open) => {
          if (!open && !republishing) {
            setRepublishTarget(null);
            setRepublishLabel("");
            setRepublishDialogError(null);
          }
        }}
      >
        <DialogContent data-testid="settlement-republish-dialog">
          <DialogHeader>
            <DialogTitle>{t("settlements.republishDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("settlements.republishDialog.description")}
            </DialogDescription>
          </DialogHeader>

          {republishDialogError ? (
            <div
              role="alert"
              data-testid="settlement-republish-error"
              className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs text-[var(--tr-danger-fg)]"
            >
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{republishDialogError}</span>
            </div>
          ) : null}

          {republishTarget ? (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="settlement-republish-label"
                    className="block text-xs font-medium uppercase tracking-wide tr-muted"
                  >
                    {t("settlements.republishDialog.labelInputLabel")}
                  </label>
                  {republishLabel.trim() !== republishTarget.item.label ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={republishing}
                      onClick={() =>
                        setRepublishLabel(republishTarget.item.label)
                      }
                      data-testid="settlement-republish-keep-label-btn"
                    >
                      {t("settlements.republishDialog.keepCurrentLabel")}
                    </Button>
                  ) : null}
                </div>
                <input
                  id="settlement-republish-label"
                  type="text"
                  maxLength={240}
                  value={republishLabel}
                  onChange={(e) => setRepublishLabel(e.target.value)}
                  disabled={republishing}
                  className={INPUT_CLASS}
                  data-testid="settlement-republish-label-input"
                />
              </div>

              <dl className="divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] text-sm">
                <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                  <dt className="tr-muted font-medium">
                    {t("settlements.previewDialog.fieldLabel")}
                  </dt>
                  <dd className="text-right font-medium">
                    {republishLabel.trim() || "—"}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                  <dt className="tr-muted font-medium">
                    {t("settlements.previewDialog.fieldDay")}
                  </dt>
                  <dd className="font-mono">
                    {republishTarget.preview.preview.day}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                  <dt className="tr-muted font-medium">
                    {t("settlements.previewDialog.fieldAmount")}
                  </dt>
                  <dd className="font-mono font-semibold tabular-nums">
                    <MoneyAmount>
                      {formatMoney(
                        {
                          minor: BigInt(
                            republishTarget.preview.preview.amount.minor,
                          ),
                          currency:
                            republishTarget.preview.preview.amount.currency,
                        },
                        fmtLocale,
                      )}
                    </MoneyAmount>
                  </dd>
                </div>
                <div className="px-3.5 py-2.5">
                  <TechNote summary={t("settlements.previewDialog.fieldId")}>
                    <code className="font-mono text-[11px]">
                      {republishTarget.item.id}
                    </code>
                  </TechNote>
                </div>
              </dl>

              <div className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 text-xs tr-muted">
                <p>{t("settlements.republishDialog.customLabelPreservedNote")}</p>
                <p>{t("settlements.previewDialog.downloadedCopyCaveat")}</p>
              </div>
            </div>
          ) : null}

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={republishing}>
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="primary"
              disabled={
                republishing ||
                !republishTarget ||
                republishLabel.trim().length === 0
              }
              onClick={() => void handleConfirmRepublish()}
              data-testid="settlement-confirm-republish-btn"
            >
              <Sparkles className="h-4 w-4" aria-hidden="true" />
              <span>
                {republishing
                  ? t("settlements.list.republishing")
                  : t("settlements.republishDialog.confirmRepublish")}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !revoking) {
            setRevokeTarget(null);
          }
        }}
      >
        <DialogContent data-testid="settlement-revoke-dialog">
          <DialogHeader>
            <DialogTitle>{t("settlements.revokeDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("settlements.revokeDialog.description", {
                label: revokeTarget?.label ?? "",
              })}
            </DialogDescription>
          </DialogHeader>

          <p className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3 text-xs tr-muted">
            {t("settlements.revokeDialog.downloadedCopyCaveat")}
          </p>

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={revoking}>
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              disabled={revoking}
              onClick={() => void handleConfirmRevoke()}
              data-testid="settlement-confirm-revoke-btn"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
              <span>
                {revoking
                  ? t("settlements.revokeDialog.revoking")
                  : t("settlements.revokeDialog.confirm")}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
