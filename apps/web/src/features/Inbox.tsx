import {
  currencyScale,
  formatMinorDecimal,
  isControlledCurrency,
  type SupportedCurrency,
} from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmDestructiveDialog,
  formatMoney,
  MoneyAmount,
  PRIVACY_MASK_TEXT,
  StatePanel,
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Inbox as InboxIcon,
  KeyRound,
  Link2,
  Pencil,
  RefreshCw,
  Share2,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

export type InboxEventState =
  | "pending"
  | "accepted"
  | "matched"
  | "review_required"
  | "rejected"
  | "expired";

export type InboxBookingReconciliationState =
  | "awaiting_bank"
  | "matched"
  | "review_required";

export interface InboxBookingSummaryDto {
  readonly id: string;
  readonly transactionId: string;
  readonly accountId: string;
  readonly visibility: "private" | "shared";
  readonly reconciliationState: InboxBookingReconciliationState;
  readonly settledOn: string | null;
  readonly sharedSettlementId: string | null;
}

export interface InboxExistingMatchDto {
  readonly transactionId: string;
  readonly accountId: string;
  readonly bookedOn: string;
  readonly occurredOn: string | null;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly source: string;
  readonly sourceId: string | null;
}

export interface InboxEventItemDto {
  readonly id: string;
  readonly aliasId: string;
  readonly accountAlias: string;
  readonly defaultAccountId: string;
  readonly defaultAccountName: string;
  readonly defaultAccountCurrency: string;
  readonly source: string;
  readonly externalEventId: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly occurredAt: string;
  readonly bookedOn: string;
  readonly merchant: string;
  readonly state: InboxEventState;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string;
  readonly suggestedCategoryId: string | null;
  readonly suggestedCategoryName: string | null;
  readonly suggestedRuleId: string | null;
  readonly booking: InboxBookingSummaryDto | null;
  readonly existingMatches: readonly InboxExistingMatchDto[];
}

export interface InboxBankReviewCandidateDto {
  readonly bookingId: string;
  readonly transactionId: string;
  readonly accountId: string;
  readonly visibility: "private" | "shared";
  readonly bookedOn: string;
  readonly occurredOn: string | null;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly reconciliationState: InboxBookingReconciliationState;
}

export interface InboxBankReviewItemDto {
  readonly confirmationId: string;
  readonly accountId: string;
  readonly accountName: string;
  readonly visibility: "private" | "shared";
  readonly source: string;
  readonly sourceRef: string;
  readonly rowRef: string;
  readonly bookedOn: string;
  readonly occurredOn: string | null;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly confirmedAt: string;
  readonly candidateBookings: readonly InboxBankReviewCandidateDto[];
}

interface ListInboxResponseDto {
  readonly events: readonly InboxEventItemDto[];
  readonly pendingCount: number;
  readonly reviewRequiredCount: number;
  readonly pendingReviews?: readonly InboxBankReviewItemDto[];
}

interface AccountOptionDto {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
  readonly visibility: "private" | "shared";
  readonly archivedAt: string | null;
}

interface CategoryOptionDto {
  readonly id: string;
  readonly name: string;
  readonly kind: "expense" | "income" | "transfer";
  readonly visibility: "private" | "shared";
  readonly archivedAt: string | null;
}

interface PostAcceptBannerState {
  readonly transactionId: string;
  readonly state: InboxEventState;
  readonly merchant: string;
}

interface EventDraft {
  readonly merchant: string;
  readonly amountText: string;
  readonly bookedOn: string;
  readonly accountId: string;
  readonly categoryChoice: string; // "__rule__" | "" | uuid
  readonly title: string;
  readonly shareToHousehold: boolean;
  readonly shareLabel: string;
}

export interface InboxProps {
  readonly locale: UiLocaleId;
  readonly inboxEnabled: boolean;
  readonly householdEnabled: boolean;
  readonly projectsEnabled?: boolean;
  readonly personalLoansEnabled?: boolean;
  readonly assetCostsEnabled?: boolean;
  readonly onNavigate: (path: string) => void;
  readonly onOpenSetup: () => void;
  readonly onOpenSecurity: () => void;
  /**
   * Contextual post-accept action slot on the returned transaction ID
   * (extensible seam for M3v2 Tasks 22, 23, and 27: projects, vehicles, reimbursements).
   */
  readonly renderPostAcceptActions?: (
    transactionId: string,
  ) => React.ReactNode;
}

export interface InboxPendingWidgetProps {
  readonly locale: UiLocaleId;
  readonly onOpenInbox: () => void;
}

type FilterState =
  | "pending"
  | "review_required"
  | "accepted"
  | "matched"
  | "rejected"
  | "expired"
  | "all";

const FILTER_STATES: readonly FilterState[] = [
  "pending",
  "review_required",
  "accepted",
  "matched",
  "rejected",
  "expired",
  "all",
];

const INPUT_CLASS =
  "w-full min-h-[38px] rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-1.5 text-sm text-[var(--tr-fg)] transition hover:border-[var(--tr-border-strong)] focus:outline-none focus:ring-2 focus:ring-[var(--tr-accent)]";

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error("CSRF token request failed");
  }
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) {
    throw new Error("Missing CSRF token");
  }
  return data.csrfToken;
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `inbox-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function parseSignedDecimalToMinor(
  rawText: string,
  currency: string,
): string | null {
  const cleaned = rawText.trim().replace(/\s+/g, "").replace(",", ".");
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    return null;
  }
  const scale = isControlledCurrency(currency)
    ? currencyScale(currency)
    : 2;
  const negative = cleaned.startsWith("-");
  const unsigned = negative ? cleaned.slice(1) : cleaned;
  const [wholePart = "0", fracPart = ""] = unsigned.split(".");
  if (fracPart.length > scale) {
    return null;
  }
  const paddedFrac = fracPart.padEnd(scale, "0");
  const minorBig = BigInt(`${wholePart}${paddedFrac}`);
  if (minorBig === 0n) {
    return null;
  }
  return (negative ? -minorBig : minorBig).toString(10);
}

function formatOccurredLabel(isoInstant: string, fmtLocale: string): string {
  const dt = new Date(isoInstant);
  if (Number.isNaN(dt.getTime())) return isoInstant;
  try {
    return new Intl.DateTimeFormat(fmtLocale, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(dt);
  } catch {
    return dt.toISOString().slice(0, 16).replace("T", " ");
  }
}

function formatMinorLabel(
  minorStr: string,
  currency: string,
  fmtLocale: string,
): string {
  try {
    return formatMoney({ minor: BigInt(minorStr), currency }, fmtLocale);
  } catch {
    return `${minorStr} ${currency}`;
  }
}

function stateBadgeVariant(
  state: InboxEventState,
): "default" | "accent" | "warn" | "danger" | "outline" {
  switch (state) {
    case "accepted":
    case "matched":
      return "accent";
    case "review_required":
      return "warn";
    case "rejected":
    case "expired":
      return "outline";
    default:
      return "default";
  }
}

function createDraftFromEvent(ev: InboxEventItemDto): EventDraft {
  const cur: SupportedCurrency = isControlledCurrency(ev.currency)
    ? ev.currency
    : "PLN";
  return {
    merchant: ev.merchant,
    amountText: formatMinorDecimal(BigInt(ev.amountMinor), cur),
    bookedOn: ev.bookedOn,
    accountId: ev.defaultAccountId,
    categoryChoice: "__rule__",
    title: "",
    shareToHousehold: false,
    shareLabel: "",
  };
}

/**
 * Compact optional Dashboard widget (`inbox_pending`).
 * Rendered and fetched ONLY when the `inbox` module is enabled.
 */
export function InboxPendingWidget({
  locale,
  onOpenInbox,
}: InboxPendingWidgetProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);
  const [data, setData] = React.useState<ListInboxResponseDto | null>(null);
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    void fetch("/api/v1/inbox?state=pending&limit=3", {
      credentials: "include",
      cache: "no-store",
    })
      .then(async (res) => {
        if (!active) return;
        if (!res.ok) {
          setFailed(true);
          return;
        }
        const json = (await res.json()) as ListInboxResponseDto;
        if (active) {
          setData(json);
          setFailed(false);
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, []);

  if (failed) {
    return null;
  }

  return (
    <Card data-testid="dashboard-inbox-pending-widget">
      <CardHeader className="mb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <InboxIcon
              className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <CardTitle>{t("inbox.widget.title")}</CardTitle>
              <CardDescription>{t("inbox.widget.subtitle")}</CardDescription>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {data ? (
              <>
                <Badge
                  variant={data.pendingCount > 0 ? "accent" : "outline"}
                  className="tr-tabular"
                  data-testid="dashboard-inbox-pending-count"
                >
                  {t("inbox.widget.pendingBadge", { count: data.pendingCount })}
                </Badge>
                {data.reviewRequiredCount > 0 ? (
                  <Badge variant="warn" className="tr-tabular">
                    {t("inbox.widget.reviewBadge", {
                      count: data.reviewRequiredCount,
                    })}
                  </Badge>
                ) : null}
              </>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              onClick={onOpenInbox}
              data-testid="dashboard-inbox-open-btn"
            >
              <span>{t("inbox.widget.openInbox")}</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {data === null ? (
          <div className="h-12 animate-pulse rounded-[var(--tr-radius-sm)] bg-[var(--tr-surface-2)]" />
        ) : data.events.length === 0 ? (
          <p className="tr-muted text-xs">{t("inbox.widget.allClear")}</p>
        ) : (
          <ul className="space-y-2">
            {data.events.map((ev) => (
              <li
                key={ev.id}
                className="tr-surface-subtle flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate font-bold text-[var(--tr-fg)]">
                    {ev.merchant}
                  </p>
                  <p className="tr-muted truncate text-[11px]">
                    {ev.accountAlias} ·{" "}
                    {ev.suggestedCategoryName ?? t("inbox.card.uncategorized")}
                  </p>
                </div>
                <MoneyAmount
                  as="span"
                  className="shrink-0 font-bold tr-tabular text-[var(--tr-fg)]"
                >
                  {formatMinorLabel(ev.amountMinor, ev.currency, fmtLocale)}
                </MoneyAmount>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function readInitialFilterState(): FilterState {
  if (typeof window === "undefined") {
    return "pending";
  }
  try {
    const param = new URLSearchParams(window.location.search).get("filter");
    if (param && (FILTER_STATES as readonly string[]).includes(param)) {
      return param as FilterState;
    }
  } catch {
    // Ignore malformed query string
  }
  return "pending";
}

export function Inbox({
  locale,
  inboxEnabled,
  householdEnabled,
  projectsEnabled = false,
  personalLoansEnabled = false,
  assetCostsEnabled = false,
  onNavigate,
  onOpenSetup,
  onOpenSecurity,
  renderPostAcceptActions,
}: InboxProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const fmtLocale = getFormattingLocale(locale);

  React.useEffect(() => {
    if (projectsEnabled) {
      void ensureNamespacesLoaded(["projects"]);
    }
  }, [projectsEnabled]);

  React.useEffect(() => {
    if (personalLoansEnabled) {
      void ensureNamespacesLoaded(["personalLoans"]);
    }
  }, [personalLoansEnabled]);

  React.useEffect(() => {
    if (assetCostsEnabled) {
      void ensureNamespacesLoaded(["assetCosts"]);
    }
  }, [assetCostsEnabled]);

  const [filterState, setFilterState] = React.useState<FilterState>(
    readInitialFilterState,
  );
  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    inboxEnabled ? "loading" : "ready",
  );
  const [events, setEvents] = React.useState<readonly InboxEventItemDto[]>([]);
  const [pendingReviews, setPendingReviews] = React.useState<
    readonly InboxBankReviewItemDto[]
  >([]);
  const [selectedReviewCandidateById, setSelectedReviewCandidateById] =
    React.useState<Record<string, string>>({});
  const [busyReviewId, setBusyReviewId] = React.useState<string | null>(null);
  const [pendingCount, setPendingCount] = React.useState(0);
  const [reviewRequiredCount, setReviewRequiredCount] = React.useState(0);
  const [accounts, setAccounts] = React.useState<readonly AccountOptionDto[]>(
    [],
  );
  const [categories, setCategories] = React.useState<
    readonly CategoryOptionDto[]
  >([]);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [drafts, setDrafts] = React.useState<Record<string, EventDraft>>({});
  const [reviewMatchesByEventId, setReviewMatchesByEventId] = React.useState<
    Record<string, readonly InboxExistingMatchDto[]>
  >({});
  const [busyEventId, setBusyEventId] = React.useState<string | null>(null);
  const [feedback, setFeedback] = React.useState<{
    readonly tone: "success" | "warn" | "error";
    readonly text: string;
  } | null>(null);
  const [postAcceptBanner, setPostAcceptBanner] =
    React.useState<PostAcceptBannerState | null>(null);

  const inboxSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!inboxEnabled || status !== "ready") return [];
    const sigs: TresoSignalId[] = [];
    if (pendingCount > 0) {
      sigs.push("inbox_unprocessed_items");
    }
    if (reviewRequiredCount > 0 || pendingReviews.length > 0) {
      sigs.push("inbox_review_required");
    }
    return sigs;
  }, [inboxEnabled, status, pendingCount, reviewRequiredCount, pendingReviews.length]);

  useTresoScreen({
    screenId: "inbox",
    subTab: filterState,
    realSignals: inboxSignals,
    entityHint: "inbox",
    dataState: !inboxEnabled
      ? "disabled"
      : status === "loading"
        ? "loading"
        : status === "error"
          ? "error"
          : "ready",
  });

  useTresoFocusTarget("inbox.pending", () => {
    setFilterState("pending");
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-testid="inbox-pending-badge"], [data-testid="inbox-view"]',
      );
      focusDomElementSafely(el);
    }, 30);
  });

  const loadInboxData = React.useCallback(async () => {
    if (!inboxEnabled) {
      setStatus("ready");
      return;
    }
    setStatus("loading");
    try {
      const [inboxRes, accRes, catRes] = await Promise.all([
        fetch(`/api/v1/inbox?state=${encodeURIComponent(filterState)}&limit=50`, {
          credentials: "include",
          cache: "no-store",
        }),
        fetch("/api/v1/accounts?view=all", {
          credentials: "include",
          cache: "no-store",
        }),
        fetch("/api/v1/categories?view=all", {
          credentials: "include",
          cache: "no-store",
        }),
      ]);

      if (!inboxRes.ok) {
        setStatus("error");
        return;
      }

      const inboxJson = (await inboxRes.json()) as ListInboxResponseDto;
      setEvents(inboxJson.events);
      setPendingReviews(inboxJson.pendingReviews ?? []);
      setPendingCount(inboxJson.pendingCount);
      setReviewRequiredCount(inboxJson.reviewRequiredCount);

      if (accRes.ok) {
        const accJson = (await accRes.json()) as {
          accounts?: AccountOptionDto[];
        };
        setAccounts(
          (accJson.accounts ?? []).filter((a) => a.archivedAt === null),
        );
      }
      if (catRes.ok) {
        const catJson = (await catRes.json()) as {
          categories?: CategoryOptionDto[];
        };
        setCategories(
          (catJson.categories ?? []).filter((c) => c.archivedAt === null),
        );
      }
      setStatus("ready");
    } catch {
      setStatus("error");
    }
  }, [filterState, inboxEnabled]);

  React.useEffect(() => {
    void loadInboxData();
  }, [loadInboxData]);

  const getDraft = (ev: InboxEventItemDto): EventDraft =>
    drafts[ev.id] ?? createDraftFromEvent(ev);

  const updateDraft = (ev: InboxEventItemDto, patch: Partial<EventDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [ev.id]: {
        ...(prev[ev.id] ?? createDraftFromEvent(ev)),
        ...patch,
      },
    }));
  };

  const handleSaveEdit = async (ev: InboxEventItemDto) => {
    const draft = getDraft(ev);
    const parsedMinor = parseSignedDecimalToMinor(draft.amountText, ev.currency);
    if (!parsedMinor || draft.merchant.trim().length === 0) {
      setFeedback({ tone: "error", text: t("inbox.feedback.actionError") });
      return;
    }

    setBusyEventId(ev.id);
    setFeedback(null);
    try {
      const csrf = await fetchCsrfToken();
      const res = await fetch(`/api/v1/inbox/${encodeURIComponent(ev.id)}`, {
        method: "PATCH",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrf,
          "idempotency-key": makeIdempotencyKey(),
        },
        body: JSON.stringify({
          revision: ev.revision,
          merchant: draft.merchant.trim(),
          amountMinor: parsedMinor,
        }),
      });
      if (!res.ok) {
        setFeedback({ tone: "error", text: t("inbox.feedback.actionError") });
        return;
      }
      setEditingId(null);
      setFeedback({ tone: "success", text: t("inbox.feedback.edited") });
      await loadInboxData();
    } catch {
      setFeedback({ tone: "error", text: t("inbox.feedback.actionError") });
    } finally {
      setBusyEventId(null);
    }
  };

  const handleAccept = async (
    ev: InboxEventItemDto,
    extra: {
      readonly linkExistingTransactionId?: string;
      readonly accountIdOverride?: string;
      readonly forcePostNew?: boolean;
    } = {},
  ) => {
    const draft = getDraft(ev);
    const parsedMinor = parseSignedDecimalToMinor(draft.amountText, ev.currency);
    if (!parsedMinor || draft.merchant.trim().length === 0) {
      setFeedback({ tone: "error", text: t("inbox.feedback.actionError") });
      return;
    }

    const effectiveAccountId = extra.accountIdOverride ?? draft.accountId;
    const selectedAccount = accounts.find((a) => a.id === effectiveAccountId);
    const canShareM2 =
      householdEnabled &&
      draft.shareToHousehold &&
      (selectedAccount?.visibility ?? "private") === "private";

    const payload: Record<string, unknown> = {
      revision: ev.revision,
      accountId: effectiveAccountId,
      bookedOn: draft.bookedOn,
      merchant: draft.merchant.trim(),
      amountMinor: parsedMinor,
      ...(draft.title.trim().length > 0 ? { title: draft.title.trim() } : {}),
      ...(draft.categoryChoice !== "__rule__"
        ? {
            categoryId:
              draft.categoryChoice === "" ? null : draft.categoryChoice,
          }
        : {}),
      ...(canShareM2
        ? {
            shareToHousehold: true,
            ...(draft.shareLabel.trim().length > 0
              ? { shareLabel: draft.shareLabel.trim() }
              : {}),
          }
        : {}),
      ...(extra.linkExistingTransactionId
        ? { linkExistingTransactionId: extra.linkExistingTransactionId }
        : {}),
      ...(extra.forcePostNew ? { forcePostNew: true } : {}),
    };

    setBusyEventId(ev.id);
    setFeedback(null);
    try {
      const csrf = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/inbox/${encodeURIComponent(ev.id)}/accept`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrf,
            "idempotency-key": makeIdempotencyKey(),
          },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        setFeedback({ tone: "error", text: t("inbox.feedback.actionError") });
        return;
      }
      const result = (await res.json()) as {
        state: InboxEventState;
        transactionId: string | null;
        ambiguousMatches?: readonly InboxExistingMatchDto[];
      };
      setEditingId(null);
      if (result.state === "review_required") {
        if (result.ambiguousMatches && result.ambiguousMatches.length > 0) {
          setReviewMatchesByEventId((prev) => ({
            ...prev,
            [ev.id]: result.ambiguousMatches!,
          }));
        }
        setFeedback({
          tone: "warn",
          text: t("inbox.feedback.reviewRequired"),
        });
        if (filterState === "pending") {
          setFilterState("review_required");
        } else {
          await loadInboxData();
        }
        return;
      }
      setReviewMatchesByEventId((prev) => {
        if (!(ev.id in prev)) return prev;
        const next = { ...prev };
        delete next[ev.id];
        return next;
      });
      if (result.transactionId) {
        setPostAcceptBanner({
          transactionId: result.transactionId,
          state: result.state,
          merchant: draft.merchant.trim(),
        });
        setFeedback({
          tone: "success",
          text:
            result.state === "matched"
              ? t("inbox.feedback.matched")
              : t("inbox.feedback.accepted"),
        });
      }
      await loadInboxData();
    } catch {
      setFeedback({ tone: "error", text: t("inbox.feedback.actionError") });
    } finally {
      setBusyEventId(null);
    }
  };

  const handleMatch = async (
    ev: InboxEventItemDto,
    match: InboxExistingMatchDto,
  ) => {
    setBusyEventId(ev.id);
    setFeedback(null);
    try {
      const csrf = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/inbox/${encodeURIComponent(ev.id)}/match`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrf,
            "idempotency-key": makeIdempotencyKey(),
          },
          body: JSON.stringify({
            revision: ev.revision,
            transactionId: match.transactionId,
          }),
        },
      );
      if (!res.ok) {
        setFeedback({ tone: "error", text: t("inbox.feedback.actionError") });
        return;
      }
      const result = (await res.json()) as {
        transactionId: string;
        state: InboxEventState;
      };
      setEditingId(null);
      setPostAcceptBanner({
        transactionId: result.transactionId,
        state: result.state,
        merchant: ev.merchant,
      });
      setFeedback({ tone: "success", text: t("inbox.feedback.matched") });
      await loadInboxData();
    } catch {
      setFeedback({ tone: "error", text: t("inbox.feedback.actionError") });
    } finally {
      setBusyEventId(null);
    }
  };

  const handleResolveBankReview = async (
    review: InboxBankReviewItemDto,
    action: "link_booking" | "post_new" | "dismiss",
    bookingId?: string,
  ) => {
    setBusyReviewId(review.confirmationId);
    setFeedback(null);
    try {
      const csrf = await fetchCsrfToken();
      const payload: Record<string, unknown> = { action };
      if (bookingId) {
        payload.bookingId = bookingId;
      }
      const res = await fetch(
        `/api/v1/inbox/reviews/${encodeURIComponent(review.confirmationId)}/resolve`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrf,
            "idempotency-key": makeIdempotencyKey(),
          },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        setFeedback({ tone: "error", text: t("inbox.feedback.actionError") });
        return;
      }
      setFeedback({
        tone: "success",
        text: t("inbox.feedback.reviewResolved"),
      });
      await loadInboxData();
    } catch {
      setFeedback({ tone: "error", text: t("inbox.feedback.actionError") });
    } finally {
      setBusyReviewId(null);
    }
  };

  const [pendingRejectEvent, setPendingRejectEvent] =
    React.useState<InboxEventItemDto | null>(null);

  const handleReject = async (ev: InboxEventItemDto) => {
    setBusyEventId(ev.id);
    setFeedback(null);
    try {
      const csrf = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/inbox/${encodeURIComponent(ev.id)}/reject`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrf,
            "idempotency-key": makeIdempotencyKey(),
          },
          body: JSON.stringify({ revision: ev.revision }),
        },
      );
      if (!res.ok) {
        setFeedback({ tone: "error", text: t("inbox.feedback.actionError") });
        return;
      }
      setEditingId(null);
      setFeedback({ tone: "success", text: t("inbox.feedback.rejected") });
      await loadInboxData();
    } catch {
      setFeedback({ tone: "error", text: t("inbox.feedback.actionError") });
    } finally {
      setBusyEventId(null);
    }
  };

  if (!inboxEnabled) {
    return (
      <div data-testid="inbox-disabled-view" className="mx-auto max-w-4xl">
        <StatePanel
          state="empty"
          testId="inbox-disabled-state"
          title={t("inbox.disabledTitle")}
          description={t("inbox.disabledDescription")}
          action={
            <Button variant="primary" size="sm" onClick={onOpenSetup}>
              <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
              <span>{t("inbox.openSetup")}</span>
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div
      data-testid="inbox-view"
      className="mx-auto max-w-4xl space-y-5 overflow-x-hidden"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="tr-heading text-xl font-bold tracking-tight sm:text-2xl">
              {t("inbox.title")}
            </h1>
            <Badge
              variant={pendingCount > 0 ? "accent" : "outline"}
              className="tr-tabular"
              data-testid="inbox-pending-badge"
            >
              {t("inbox.pendingCount", { count: pendingCount })}
            </Badge>
            {reviewRequiredCount > 0 ? (
              <Badge variant="warn" className="tr-tabular">
                {t("inbox.widget.reviewBadge", { count: reviewRequiredCount })}
              </Badge>
            ) : null}
          </div>
          <p className="tr-muted text-xs leading-relaxed">
            {t("inbox.description")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ContextHelpButton
            target={{ guideId: "inbox-automation" }}
            testId="inbox-help-btn"
          />
          <Button
            variant="secondary"
            size="sm"
            onClick={onOpenSecurity}
            data-testid="inbox-manage-tokens-btn"
          >
            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("inbox.manageTokens")}</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void loadInboxData()}
            disabled={status === "loading"}
            data-testid="inbox-refresh-btn"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("inbox.refresh")}</span>
          </Button>
        </div>
      </div>

      {/* State filter pills */}
      <div
        role="group"
        aria-label={t("inbox.filters.label")}
        className="flex flex-wrap gap-1.5"
      >
        {FILTER_STATES.map((st) => {
          const active = filterState === st;
          return (
            <button
              key={st}
              type="button"
              aria-pressed={active}
              data-testid={`inbox-filter-${st}`}
              onClick={() => setFilterState(st)}
              className={`rounded-full border px-3 py-1 text-xs font-semibold transition focus:outline-none focus:ring-2 focus:ring-[var(--tr-accent)] ${
                active
                  ? "border-[var(--tr-accent)] bg-[var(--tr-accent)] text-[var(--tr-accent-fg)]"
                  : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
              }`}
            >
              {t(`inbox.filters.${st}`)}
            </button>
          );
        })}
      </div>

      {/* Contextual post-accept banner with extensible action slot on returned transactionId */}
      {postAcceptBanner ? (
        <Card
          data-testid="inbox-post-accept-actions"
          data-transaction-id={postAcceptBanner.transactionId}
          className="border-[var(--tr-accent)]"
        >
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-1">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <CheckCircle2
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-bold text-[var(--tr-fg)]">
                  {postAcceptBanner.state === "matched"
                    ? t("inbox.postAccept.bannerMatchedTitle")
                    : t("inbox.postAccept.bannerTitle")}{" "}
                  · {postAcceptBanner.merchant}
                </p>
                <p className="tr-muted break-all text-xs tr-mono">
                  {t("inbox.postAccept.bannerDescription", {
                    transactionId: postAcceptBanner.transactionId,
                  })}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {renderPostAcceptActions
                ? renderPostAcceptActions(postAcceptBanner.transactionId)
                : null}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onNavigate("/transactions")}
                data-testid="inbox-post-accept-view-tx"
              >
                <span>{t("inbox.postAccept.viewTransaction")}</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setPostAcceptBanner(null)}
                aria-label={t("inbox.postAccept.dismiss")}
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* Feedback alert */}
      {feedback ? (
        <div
          role={feedback.tone === "error" ? "alert" : "status"}
          data-testid="inbox-feedback"
          className={`rounded-[var(--tr-radius-sm)] border px-3.5 py-2.5 text-xs font-semibold ${
            feedback.tone === "error"
              ? "border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] text-[var(--tr-danger-fg)]"
              : feedback.tone === "warn"
                ? "border-[var(--tr-warn)] bg-[var(--tr-surface-2)] text-[var(--tr-fg)]"
                : "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
          }`}
        >
          {feedback.text}
        </div>
      ) : null}

      {/* Bank-side reconciliation reviews (ambiguous multiplicity, window > 3d, reversals, scope conflicts) */}
      {status === "ready" &&
      pendingReviews.length > 0 &&
      (filterState === "review_required" ||
        filterState === "all" ||
        filterState === "pending") ? (
        <Card
          data-testid="inbox-bank-reviews"
          className="space-y-3 border-[var(--tr-warn)]"
        >
          <CardHeader className="mb-1">
            <div className="flex items-start gap-2">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <CardTitle>{t("inbox.bankReviews.sectionTitle")}</CardTitle>
                <CardDescription>
                  {t("inbox.bankReviews.sectionDescription")}
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {pendingReviews.map((review) => {
              const isReviewBusy = busyReviewId === review.confirmationId;
              return (
                <div
                  key={review.confirmationId}
                  data-testid={`inbox-bank-review-${review.confirmationId}`}
                  className="tr-surface-subtle space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-bold text-[var(--tr-fg)]">
                        {review.payee || review.title || review.sourceRef}
                      </p>
                      <p className="tr-muted text-xs">
                        {review.accountName} ·{" "}
                        {t("inbox.bankReviews.sourceMeta", {
                          bookedOn: review.bookedOn,
                          source: review.source,
                          sourceRef: review.sourceRef,
                        })}
                      </p>
                    </div>
                    <MoneyAmount
                      as="span"
                      className="shrink-0 text-sm font-bold tr-tabular text-[var(--tr-fg)]"
                    >
                      {formatMinorLabel(
                        review.amountMinor,
                        review.currency,
                        fmtLocale,
                      )}
                    </MoneyAmount>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {review.candidateBookings
                      .filter(
                        (cand) =>
                          cand.currency === review.currency &&
                          cand.amountMinor === review.amountMinor,
                      )
                      .map((cand, candIdx) => {
                        const candAmount = privacyMasked
                          ? PRIVACY_MASK_TEXT
                          : formatMinorLabel(
                              cand.amountMinor,
                              cand.currency,
                              fmtLocale,
                            );
                        const candLabel = t("inbox.bankReviews.candidateLabel", {
                          payee: cand.payee,
                          bookedOn: cand.bookedOn,
                          amount: candAmount,
                          account: review.accountName,
                          shortId: String(candIdx + 1),
                        });
                        return (
                          <Button
                            key={cand.bookingId}
                            variant="primary"
                            size="sm"
                            disabled={isReviewBusy}
                            onClick={() =>
                              void handleResolveBankReview(
                                review,
                                "link_booking",
                                cand.bookingId,
                              )
                            }
                            data-testid={`inbox-review-link-${review.confirmationId}-${cand.bookingId}`}
                          >
                            <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>
                              {isReviewBusy
                                ? t("inbox.bankReviews.resolving")
                                : `${t("inbox.bankReviews.linkBookingButton")} · ${candLabel}`}
                            </span>
                          </Button>
                        );
                      })}
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isReviewBusy}
                      onClick={() =>
                        void handleResolveBankReview(review, "post_new")
                      }
                      data-testid={`inbox-review-post-new-${review.confirmationId}`}
                    >
                      {t("inbox.bankReviews.postNewButton")}
                    </Button>
                    {review.candidateBookings.length > 0 ? (
                      <select
                        aria-label={t("inbox.bankReviews.dismissTargetLabel")}
                        data-testid={`inbox-review-dismiss-select-${review.confirmationId}`}
                        value={
                          selectedReviewCandidateById[review.confirmationId] ??
                          ""
                        }
                        onChange={(e) =>
                          setSelectedReviewCandidateById((prev) => ({
                            ...prev,
                            [review.confirmationId]: e.target.value,
                          }))
                        }
                        disabled={isReviewBusy}
                        className="h-8 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 text-xs text-[var(--tr-fg)]"
                      >
                        <option value="">
                          {t("inbox.bankReviews.dismissNoCandidateOption")}
                        </option>
                        {review.candidateBookings.map((cand, candIdx) => (
                          <option key={cand.bookingId} value={cand.bookingId}>
                            {t("inbox.bankReviews.candidateLabel", {
                              payee: cand.payee,
                              bookedOn: cand.bookedOn,
                              amount: privacyMasked
                                ? PRIVACY_MASK_TEXT
                                : formatMinorLabel(
                                    cand.amountMinor,
                                    cand.currency,
                                    fmtLocale,
                                  ),
                              account: review.accountName,
                              shortId: String(candIdx + 1),
                            })}
                          </option>
                        ))}
                      </select>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={isReviewBusy}
                      onClick={() => {
                        const selectedId =
                          selectedReviewCandidateById[review.confirmationId] ||
                          undefined;
                        void handleResolveBankReview(
                          review,
                          "dismiss",
                          selectedId,
                        );
                      }}
                      data-testid={`inbox-review-dismiss-${review.confirmationId}`}
                    >
                      {t("inbox.bankReviews.dismissButton")}
                    </Button>
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      ) : null}

      {/* Main Content */}
      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="inbox-loading-state"
          title={t("inbox.loadingTitle")}
          description={t("inbox.loadingDescription")}
        />
      ) : status === "error" ? (
        <StatePanel
          state="error"
          testId="inbox-error-state"
          title={t("inbox.errorTitle")}
          description={t("inbox.errorDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => void loadInboxData()}
            >
              {t("inbox.retry")}
            </Button>
          }
        />
      ) : events.length === 0 &&
        !(
          pendingReviews.length > 0 &&
          (filterState === "review_required" ||
            filterState === "all" ||
            filterState === "pending")
        ) ? (
        <StatePanel
          state="empty"
          testId="inbox-empty-state"
          title={t("inbox.emptyTitle")}
          description={t("inbox.emptyDescription")}
        />
      ) : (
        <div className="space-y-3" data-testid="inbox-event-list">
          {events.map((ev) => {
            const draft = getDraft(ev);
            const isEditing = editingId === ev.id;
            const isBusy = busyEventId === ev.id;
            const isReviewRequiredUnbooked =
              ev.state === "review_required" && ev.booking === null;
            const isActionable =
              ev.state === "pending" || isReviewRequiredUnbooked;
            const cachedReviewMatches = reviewMatchesByEventId[ev.id];
            const displayedMatches =
              cachedReviewMatches && cachedReviewMatches.length > 0
                ? cachedReviewMatches
                : ev.existingMatches;

            const matchingCurrencyAccounts = accounts.filter(
              (a) => a.currency === ev.currency,
            );
            const selectedAccount = matchingCurrencyAccounts.find(
              (a) => a.id === draft.accountId,
            );
            const targetVisibility = selectedAccount?.visibility ?? "private";
            const scopedCategories = categories.filter(
              (c) => c.visibility === targetVisibility,
            );

            return (
              <Card
                key={ev.id}
                as="article"
                data-testid={`inbox-card-${ev.id}`}
                className="space-y-3"
              >
                {/* Spec §6.4 concise review header */}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <h2 className="tr-heading truncate text-base font-bold text-[var(--tr-fg)]">
                        {ev.merchant}
                      </h2>
                      <MoneyAmount
                        as="span"
                        className="shrink-0 text-base font-bold tr-tabular text-[var(--tr-fg)]"
                        testId={`inbox-card-amount-${ev.id}`}
                      >
                        {formatMinorLabel(
                          ev.amountMinor,
                          ev.currency,
                          fmtLocale,
                        )}
                      </MoneyAmount>
                    </div>

                    <p className="tr-muted flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3" aria-hidden="true" />
                        {formatOccurredLabel(ev.occurredAt, fmtLocale)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-semibold text-[var(--tr-fg)]">
                        {ev.accountAlias}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {t("inbox.card.sourceLabel", { source: ev.source })}
                      </span>
                    </p>

                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <Badge variant={stateBadgeVariant(ev.state)}>
                        {t(`inbox.states.${ev.state}`)}
                      </Badge>
                      <Badge variant="outline">
                        <Sparkles
                          className="h-3 w-3"
                          aria-hidden="true"
                        />
                        <span>
                          {ev.suggestedCategoryName
                            ? t("inbox.card.suggestedCategory", {
                                category: ev.suggestedCategoryName,
                              })
                            : t("inbox.card.uncategorized")}
                        </span>
                      </Badge>
                      <Badge variant="default">
                        {targetVisibility === "shared"
                          ? t("inbox.card.sharedScope")
                          : t("inbox.card.privateScope")}
                      </Badge>
                      {ev.booking ? (
                        <Badge variant="accent">
                          {t("inbox.card.bookedInto", {
                            state: t(
                              `inbox.reconciliation.${ev.booking.reconciliationState}`,
                            ),
                          })}
                        </Badge>
                      ) : null}
                      {ev.booking?.sharedSettlementId ? (
                        <Badge variant="outline">
                          <Share2 className="h-3 w-3" aria-hidden="true" />
                          <span>{t("inbox.card.sharedSettlementBadge")}</span>
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                </div>

                {/* Pre-existing bank transaction match proposals & review_required resolution */}
                {(isActionable && displayedMatches.length > 0) ||
                isReviewRequiredUnbooked ? (
                  <div
                    data-testid={`inbox-existing-matches-${ev.id}`}
                    className="tr-surface-subtle space-y-2 border border-[var(--tr-warn)] p-3"
                  >
                    <div className="flex items-start gap-2">
                      <AlertTriangle
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                        aria-hidden="true"
                      />
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-xs font-bold text-[var(--tr-fg)]">
                          {displayedMatches.length > 0
                            ? t("inbox.card.existingMatchTitle")
                            : t("inbox.card.reviewRequiredNoCandidatesTitle")}
                        </p>
                        <p className="tr-muted text-xs">
                          {displayedMatches.length > 0
                            ? t("inbox.card.existingMatchDescription")
                            : t(
                                "inbox.card.reviewRequiredNoCandidatesDescription",
                              )}
                        </p>
                      </div>
                    </div>
                    {displayedMatches.length > 0 ? (
                      <ul className="space-y-1.5">
                        {displayedMatches.map((match) => {
                          const hasDraftOverrides =
                            isEditing ||
                            draft.shareToHousehold ||
                            draft.categoryChoice !== "__rule__" ||
                            draft.title.trim().length > 0;
                          const effectiveCurrency = ev.currency;
                          const effectiveAmountMinor = hasDraftOverrides
                            ? parseSignedDecimalToMinor(
                                draft.amountText,
                                ev.currency,
                              )
                            : ev.amountMinor;
                          const canLinkExact =
                            effectiveAmountMinor !== null &&
                            match.currency === effectiveCurrency &&
                            match.amountMinor === effectiveAmountMinor;
                          return (
                            <li
                              key={match.transactionId}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-2 text-xs"
                            >
                              <div className="min-w-0 flex-1">
                                <p className="truncate font-semibold text-[var(--tr-fg)]">
                                  {match.payee || match.title || ev.merchant}
                                </p>
                                <p className="tr-muted text-[11px] tr-tabular">
                                  {match.bookedOn} · {match.source} ·{" "}
                                  <MoneyAmount>
                                    {formatMinorLabel(
                                      match.amountMinor,
                                      match.currency,
                                      fmtLocale,
                                    )}
                                  </MoneyAmount>
                                </p>
                              </div>
                              {canLinkExact ? (
                                <Button
                                  variant="primary"
                                  size="sm"
                                  disabled={isBusy}
                                  onClick={() => {
                                    if (!hasDraftOverrides) {
                                      void handleMatch(ev, match);
                                    } else {
                                      void handleAccept(ev, {
                                        linkExistingTransactionId:
                                          match.transactionId,
                                        accountIdOverride: match.accountId,
                                      });
                                    }
                                  }}
                                  data-testid={`inbox-link-existing-${match.transactionId}`}
                                >
                                  <Link2
                                    className="h-3.5 w-3.5"
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {t("inbox.card.linkExistingButton")}
                                  </span>
                                </Button>
                              ) : (
                                <span
                                  className="tr-muted text-[11px]"
                                  data-testid={`inbox-mismatch-hint-${match.transactionId}`}
                                >
                                  {t("inbox.card.matchAmountMismatchHint")}
                                </span>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                    <div>
                      <Button
                        variant={
                          displayedMatches.length === 0 ? "primary" : "ghost"
                        }
                        size="sm"
                        disabled={isBusy}
                        onClick={() =>
                          void handleAccept(ev, { forcePostNew: true })
                        }
                        data-testid={`inbox-force-post-${ev.id}`}
                      >
                        {t("inbox.card.forcePostNewButton")}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {/* Inline edit panel */}
                {isActionable && isEditing ? (
                  <div
                    data-testid={`inbox-edit-panel-${ev.id}`}
                    className="tr-surface-subtle space-y-3 p-3.5"
                  >
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="block space-y-1 text-xs">
                        <span className="font-semibold text-[var(--tr-fg)]">
                          {t("inbox.card.merchantLabel")}
                        </span>
                        <input
                          type="text"
                          value={draft.merchant}
                          onChange={(e) =>
                            updateDraft(ev, { merchant: e.target.value })
                          }
                          maxLength={160}
                          className={INPUT_CLASS}
                        />
                      </label>

                      <label className="block space-y-1 text-xs">
                        <span className="font-semibold text-[var(--tr-fg)]">
                          {t("inbox.card.amountLabel", {
                            currency: ev.currency,
                          })}
                        </span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={draft.amountText}
                          onChange={(e) =>
                            updateDraft(ev, { amountText: e.target.value })
                          }
                          className={`${INPUT_CLASS} tr-mono`}
                        />
                      </label>

                      <label className="block space-y-1 text-xs">
                        <span className="font-semibold text-[var(--tr-fg)]">
                          {t("inbox.card.bookedOnLabel")}
                        </span>
                        <input
                          type="date"
                          value={draft.bookedOn}
                          onChange={(e) =>
                            updateDraft(ev, { bookedOn: e.target.value })
                          }
                          className={`${INPUT_CLASS} tr-mono`}
                        />
                      </label>

                      <label className="block space-y-1 text-xs">
                        <span className="font-semibold text-[var(--tr-fg)]">
                          {t("inbox.card.targetAccountLabel")}
                        </span>
                        <select
                          value={draft.accountId}
                          onChange={(e) =>
                            updateDraft(ev, {
                              accountId: e.target.value,
                              categoryChoice: "__rule__",
                            })
                          }
                          className={INPUT_CLASS}
                          data-testid={`inbox-account-select-${ev.id}`}
                        >
                          {matchingCurrencyAccounts.length === 0 ? (
                            <option value={ev.defaultAccountId}>
                              {ev.defaultAccountName} ({ev.currency})
                            </option>
                          ) : (
                            matchingCurrencyAccounts.map((acc) => (
                              <option key={acc.id} value={acc.id}>
                                {acc.name} ·{" "}
                                {acc.visibility === "shared"
                                  ? t("inbox.card.sharedScope")
                                  : t("inbox.card.privateScope")}{" "}
                                ({acc.currency})
                              </option>
                            ))
                          )}
                        </select>
                      </label>

                      <label className="block space-y-1 text-xs">
                        <span className="font-semibold text-[var(--tr-fg)]">
                          {t("inbox.card.categoryLabel")}
                        </span>
                        <select
                          value={draft.categoryChoice}
                          onChange={(e) =>
                            updateDraft(ev, { categoryChoice: e.target.value })
                          }
                          className={INPUT_CLASS}
                        >
                          <option value="__rule__">
                            {t("inbox.card.useRuleSuggestion")}
                            {ev.suggestedCategoryName
                              ? ` (${ev.suggestedCategoryName})`
                              : ""}
                          </option>
                          <option value="">{t("inbox.card.noCategory")}</option>
                          {scopedCategories.map((cat) => (
                            <option key={cat.id} value={cat.id}>
                              {cat.name}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="block space-y-1 text-xs">
                        <span className="font-semibold text-[var(--tr-fg)]">
                          {t("inbox.card.noteLabel")}
                        </span>
                        <input
                          type="text"
                          value={draft.title}
                          onChange={(e) =>
                            updateDraft(ev, { title: e.target.value })
                          }
                          placeholder={t("inbox.card.notePlaceholder")}
                          maxLength={512}
                          className={INPUT_CLASS}
                        />
                      </label>
                    </div>

                    {householdEnabled && targetVisibility === "private" ? (
                      <div className="space-y-2 border-t border-[var(--tr-border)] pt-3">
                        <label className="flex cursor-pointer items-start gap-2 text-xs">
                          <input
                            type="checkbox"
                            checked={draft.shareToHousehold}
                            onChange={(e) =>
                              updateDraft(ev, {
                                shareToHousehold: e.target.checked,
                              })
                            }
                            className="mt-0.5 h-4 w-4 rounded border-[var(--tr-border)] accent-[var(--tr-accent)]"
                            data-testid={`inbox-share-m2-${ev.id}`}
                          />
                          <span className="space-y-0.5">
                            <span className="block font-semibold text-[var(--tr-fg)]">
                              {t("inbox.card.shareM2Toggle")}
                            </span>
                            <span className="tr-muted block text-[11px]">
                              {t("inbox.card.shareM2Hint")}
                            </span>
                          </span>
                        </label>

                        {draft.shareToHousehold ? (
                          <label className="block space-y-1 text-xs">
                            <span className="font-semibold text-[var(--tr-fg)]">
                              {t("inbox.card.shareM2Label")}
                            </span>
                            <input
                              type="text"
                              value={draft.shareLabel}
                              onChange={(e) =>
                                updateDraft(ev, { shareLabel: e.target.value })
                              }
                              placeholder={t("inbox.card.shareM2Placeholder")}
                              maxLength={240}
                              className={INPUT_CLASS}
                            />
                          </label>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => void handleSaveEdit(ev)}
                        data-testid={`inbox-save-edit-${ev.id}`}
                      >
                        {isBusy
                          ? t("inbox.card.savingEdit")
                          : t("inbox.card.saveEditButton")}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {/* Action bar */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tr-border)] pt-3">
                  {isActionable ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={isBusy}
                        onClick={() =>
                          void handleAccept(
                            ev,
                            isReviewRequiredUnbooked
                              ? { forcePostNew: true }
                              : {},
                          )
                        }
                        data-testid={`inbox-accept-btn-${ev.id}`}
                      >
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          {isBusy
                            ? t("inbox.card.accepting")
                            : isReviewRequiredUnbooked
                              ? t("inbox.card.forcePostNewButton")
                              : t("inbox.card.acceptButton")}
                        </span>
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={isBusy}
                        onClick={() =>
                          setEditingId(isEditing ? null : ev.id)
                        }
                        data-testid={`inbox-edit-btn-${ev.id}`}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          {isEditing
                            ? t("inbox.card.closeEdit")
                            : t("inbox.card.editButton")}
                        </span>
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => setPendingRejectEvent(ev)}
                        data-testid={`inbox-reject-btn-${ev.id}`}
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          {isBusy
                            ? t("inbox.card.rejecting")
                            : t("inbox.card.rejectButton")}
                        </span>
                      </Button>
                    </div>
                  ) : ev.booking ? (
                    <div className="flex flex-wrap items-center gap-2">
                      {renderPostAcceptActions
                        ? renderPostAcceptActions(ev.booking.transactionId)
                        : null}
                      {projectsEnabled && !renderPostAcceptActions ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            onNavigate(
                              `/projects?assignTx=${encodeURIComponent(ev.booking!.transactionId)}`,
                            )
                          }
                          data-testid={`inbox-assign-project-${ev.id}`}
                        >
                          <span>{t("projects.assignTxButton")}</span>
                        </Button>
                      ) : null}
                      {personalLoansEnabled && !renderPostAcceptActions ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            onNavigate(
                              `/personal-loans?txId=${encodeURIComponent(ev.booking!.transactionId)}`,
                            )
                          }
                          data-testid={`inbox-assign-personal-loan-${ev.id}`}
                        >
                          <span>{t("personalLoans.quickEntry.inboxAction")}</span>
                        </Button>
                      ) : null}
                      {assetCostsEnabled && !renderPostAcceptActions ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            onNavigate(
                              `/property?assignTx=${encodeURIComponent(ev.booking!.transactionId)}`,
                            )
                          }
                          data-testid={`inbox-assign-asset-${ev.id}`}
                        >
                          <span>{t("assetCosts.inbox.assignAssetAction")}</span>
                        </Button>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => onNavigate("/transactions")}
                        data-testid={`inbox-open-tx-${ev.id}`}
                      >
                        <span>{t("inbox.card.openTransaction")}</span>
                        <ArrowRight
                          className="h-3.5 w-3.5"
                          aria-hidden="true"
                        />
                      </Button>
                    </div>
                  ) : (
                    <span className="tr-muted text-[11px]">
                      {t(`inbox.states.${ev.state}`)}
                    </span>
                  )}

                  {ev.state === "pending" ? (
                    <span className="tr-muted text-[11px]">
                      {t("inbox.card.expiresHint", {
                        date: formatOccurredLabel(ev.expiresAt, fmtLocale),
                      })}
                    </span>
                  ) : null}
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <ConfirmDestructiveDialog
        open={pendingRejectEvent !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRejectEvent(null);
        }}
        testId="inbox-reject-confirm-dialog"
        confirmTestId="inbox-reject-confirm-btn"
        cancelTestId="inbox-reject-cancel-btn"
        title={t("confirm.inboxRejectTitle")}
        description={t("confirm.inboxRejectDesc", {
          label:
            pendingRejectEvent?.merchant ||
            t("pickers.transactionUntitled"),
        })}
        confirmLabel={t("confirm.inboxRejectAction")}
        confirmingLabel={t("inbox.card.rejecting")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={
          pendingRejectEvent !== null && busyEventId === pendingRejectEvent.id
        }
        onConfirm={async () => {
          if (!pendingRejectEvent) return;
          const target = pendingRejectEvent;
          await handleReject(target);
          setPendingRejectEvent(null);
        }}
      />
    </div>
  );
}
