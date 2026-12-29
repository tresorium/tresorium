import type {
  ContractDeadlinesResponseDto,
  ContractDto,
  ListContractsResponseDto,
} from "@tresorium/contracts";
import {
  addCalendarDays,
  CONTRACT_KINDS,
  type ContractKind,
  type ContractNoticeUnit,
  type Day,
  formatMinorDecimal,
  minor,
  SUPPORTED_CURRENCIES,
  type SupportedCurrency,
  validateNoticeWindow,
  type View,
  type Visibility,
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
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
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
  ArrowRight,
  Bell,
  BellRing,
  Building2,
  CalendarClock,
  Check,
  CheckCircle2,
  ExternalLink,
  FileText,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Repeat,
  Send,
  ShieldAlert,
  ShieldCheck,
  Users,
  Wallet,
  X,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { selectUrgentContracts } from "../lib/contractsUrgency.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

interface LinkOption {
  readonly id: string;
  readonly label: string;
  readonly visibility: Visibility;
}

export interface ContractsProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly workspaceTimeZone?: string | null;
  readonly view: View;
  readonly contractsEnabled: boolean;
  readonly receiptsEnabled: boolean;
  readonly subscriptionsCardsEnabled: boolean;
  readonly investmentsEnabled: boolean;
  readonly initialDocumentId?: string | null;
  readonly initialSubscriptionId?: string | null;
  readonly onOpenSetup: () => void;
  readonly onOpenDocument?: (documentId: string) => void;
  readonly onOpenSubscriptions?: () => void;
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

const NONE_OPTION = "__none__";

function todayInTimeZone(timeZone?: string | null): Day {
  const now = new Date();
  const tz = timeZone?.trim();
  if (tz) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(now);
      const y = parts.find((p) => p.type === "year")?.value;
      const m = parts.find((p) => p.type === "month")?.value;
      const d = parts.find((p) => p.type === "day")?.value;
      if (y && m && d) {
        return `${y}-${m}-${d}` as Day;
      }
    } catch {
      // Fall back to local date if browser lacks the IANA timezone
    }
  }
  const y = String(now.getFullYear()).padStart(4, "0");
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}` as Day;
}

function addMonthsIsoDay(day: Day, months: number): Day {
  const [yStr, mStr, dStr] = day.split("-");
  const y = Number(yStr);
  const m = Number(mStr) - 1 + months;
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m, 1));
  const lastDay = new Date(
    Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0),
  ).getUTCDate();
  const clamped = Math.min(d, lastDay);
  const finalDt = new Date(
    Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), clamped),
  );
  return finalDt.toISOString().slice(0, 10) as Day;
}

function createIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
  });
  if (!res.ok) throw new Error("CSRF_FETCH_FAILED");
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) throw new Error("CSRF_MISSING");
  return data.csrfToken;
}

function parseOffsetsCsv(
  raw: string,
): { readonly ok: true; readonly values: number[] } | { readonly ok: false } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, values: [] };
  }
  const tokens = trimmed.split(",").map((part) => part.trim());
  const unique = new Set<number>();
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) {
      return { ok: false };
    }
    const parsed = Number.parseInt(token, 10);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 365) {
      return { ok: false };
    }
    unique.add(parsed);
    if (unique.size > 12) {
      return { ok: false };
    }
  }
  return { ok: true, values: [...unique].sort((a, b) => b - a) };
}

function computeReminderPreviewDays(
  item: ContractDto,
  openOffsets: readonly number[],
  lastOffsets: readonly number[],
): Day[] {
  const last = item.noticeDeadline as Day | null;
  if (!item.noticeOpens && !last) {
    return [];
  }
  const opens = (
    item.noticeOpens ??
    (last !== null && last < item.startsOn ? last : item.startsOn)
  ) as Day;
  const days = new Set<Day>();
  for (const offset of openOffsets) {
    days.add(addCalendarDays(opens, -offset));
  }
  if (last !== null) {
    for (const offset of lastOffsets) {
      days.add(addCalendarDays(last, -offset));
    }
  }
  return [...days].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export interface ExpiringContractsWidgetProps {
  readonly locale: UiLocaleId;
  readonly workspaceTimeZone?: string | null;
  readonly view: View;
  readonly onOpenContracts: () => void;
}

export function ExpiringContractsWidget({
  locale,
  workspaceTimeZone,
  view,
  onOpenContracts,
}: ExpiringContractsWidgetProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);
  const [data, setData] = React.useState<ContractDeadlinesResponseDto | null>(
    null,
  );
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    const from = todayInTimeZone(workspaceTimeZone);
    const to = addCalendarDays(from, 90);
    const params = new URLSearchParams({ view, from, to });
    void fetch(`/api/v1/contracts/deadlines?${params.toString()}`, {
      credentials: "include",
      cache: "no-store",
    })
      .then(async (res) => {
        if (!active) return;
        if (!res.ok) {
          setFailed(true);
          return;
        }
        const json = (await res.json()) as ContractDeadlinesResponseDto;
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
  }, [view, workspaceTimeZone]);

  if (failed) {
    return null;
  }

  const upcomingItems = (data?.items ?? []).filter((item) => item.last !== null);

  return (
    <Card data-testid="dashboard-expiring-contracts-widget">
      <CardHeader className="mb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <CalendarClock
              className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <CardTitle>{t("contracts.widget.title")}</CardTitle>
              <CardDescription>
                {t("contracts.widget.subtitle")}
              </CardDescription>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {data ? (
              <Badge
                variant={upcomingItems.length > 0 ? "warn" : "outline"}
                className="tr-tabular"
                data-testid="dashboard-contracts-upcoming-count"
              >
                {t("contracts.widget.deadlineBadge", {
                  count: upcomingItems.length,
                })}
              </Badge>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              onClick={onOpenContracts}
              data-testid="dashboard-contracts-open-btn"
            >
              <span>{t("contracts.widget.openContracts")}</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {data === null ? (
          <div className="h-12 animate-pulse rounded-[var(--tr-radius-sm)] bg-[var(--tr-surface-2)]" />
        ) : upcomingItems.length === 0 ? (
          <p className="tr-muted text-xs">{t("contracts.widget.allClear")}</p>
        ) : (
          <ul className="space-y-2">
            {upcomingItems.slice(0, 3).map((item) => (
              <li
                key={item.contractId}
                className="tr-surface-subtle flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate font-semibold">{item.name}</span>
                    {!item.verified ? (
                      <Badge variant="warn" className="px-1.5 py-0 text-[10px]">
                        {t("contracts.widget.unverifiedBadge")}
                      </Badge>
                    ) : null}
                  </div>
                  <p className="tr-muted truncate text-[11px] tabular-nums">
                    {t("contracts.widget.deadlineOn", { date: item.last })}
                    {item.provider ? ` · ${item.provider}` : ""}
                  </p>
                </div>
                {item.renewal ? (
                  <MoneyAmount className="shrink-0 font-semibold tr-tabular">
                    {formatMoney(
                      {
                        minor: BigInt(item.renewal.minor),
                        currency: item.renewal.currency,
                      },
                      fmtLocale,
                    )}
                  </MoneyAmount>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

export function Contracts({
  locale,
  baseCurrency,
  workspaceTimeZone,
  view,
  contractsEnabled,
  receiptsEnabled,
  subscriptionsCardsEnabled,
  investmentsEnabled,
  initialDocumentId = null,
  initialSubscriptionId = null,
  onOpenSetup,
  onOpenDocument,
  onOpenSubscriptions,
}: ContractsProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);
  const getToday = React.useCallback(
    () => todayInTimeZone(workspaceTimeZone),
    [workspaceTimeZone],
  );

  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [contracts, setContracts] = React.useState<readonly ContractDto[]>([]);
  const [canWrite, setCanWrite] = React.useState(false);
  const [upcomingDeadlineCount, setUpcomingDeadlineCount] = React.useState(0);
  const [deadlinesComplete, setDeadlinesComplete] = React.useState(true);
  const [kindFilter, setKindFilter] = React.useState<"all" | ContractKind>(
    "all",
  );
  const [includeArchived, setIncludeArchived] = React.useState(false);
  const [toastMessage, setToastMessage] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);

  const contractsSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!contractsEnabled || status !== "ready") return [];
    return upcomingDeadlineCount > 0 ? ["contracts_expiring_soon"] : [];
  }, [contractsEnabled, status, upcomingDeadlineCount]);

  useTresoScreen({
    screenId: "contracts",
    subTab: includeArchived ? "archived" : "active",
    realSignals: contractsSignals,
    dataState: !contractsEnabled ? "disabled" : status,
  });

  // Optional same-scope link pickers (fetched ONLY for enabled modules!)
  const [linkOptionsLoaded, setLinkOptionsLoaded] = React.useState(false);
  const [accountOptions, setAccountOptions] = React.useState<
    readonly LinkOption[]
  >([]);
  const [assetOptions, setAssetOptions] = React.useState<readonly LinkOption[]>(
    [],
  );
  const [documentOptions, setDocumentOptions] = React.useState<
    readonly LinkOption[]
  >([]);
  const [subscriptionOptions, setSubscriptionOptions] = React.useState<
    readonly LinkOption[]
  >([]);

  // Dialog form state
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<ContractDto | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [visibility, setVisibility] = React.useState<Visibility>(
    view === "ours" ? "shared" : "private",
  );
  const [name, setName] = React.useState("");
  const [provider, setProvider] = React.useState("");
  const [policyNumber, setPolicyNumber] = React.useState("");
  const [kind, setKind] = React.useState<ContractKind>("home_insurance");
  const [startsOn, setStartsOn] = React.useState<string>(() =>
    todayInTimeZone(workspaceTimeZone),
  );
  const [endsOn, setEndsOn] = React.useState<string>(() =>
    addMonthsIsoDay(todayInTimeZone(workspaceTimeZone), 12),
  );
  const [autoRenew, setAutoRenew] = React.useState(true);
  const [renewalAmount, setRenewalAmount] = React.useState("");
  const [renewalCurrency, setRenewalCurrency] =
    React.useState<SupportedCurrency>(
      (SUPPORTED_CURRENCIES.includes(baseCurrency as SupportedCurrency)
        ? baseCurrency
        : "PLN") as SupportedCurrency,
    );
  const [noticeUnit, setNoticeUnit] =
    React.useState<ContractNoticeUnit>("months");
  const [noticeCount, setNoticeCount] = React.useState("1");
  const [noticeOpens, setNoticeOpens] = React.useState("");
  const [noticeOverride, setNoticeOverride] = React.useState("");
  const [documentId, setDocumentId] = React.useState<string>(NONE_OPTION);
  const [assetId, setAssetId] = React.useState<string>(NONE_OPTION);
  const [accountId, setAccountId] = React.useState<string>(NONE_OPTION);
  const [subscriptionId, setSubscriptionId] =
    React.useState<string>(NONE_OPTION);
  const [notes, setNotes] = React.useState("");
  const prefillConsumedRef = React.useRef<string | null>(null);

  // Per-contract reminder offsets dialog state
  const [reminderDialogOpen, setReminderDialogOpen] = React.useState(false);
  const [reminderTarget, setReminderTarget] = React.useState<ContractDto | null>(
    null,
  );
  const [reminderOpenInput, setReminderOpenInput] = React.useState("45");
  const [reminderLastInput, setReminderLastInput] = React.useState("30, 7, 0");
  const [reminderError, setReminderError] = React.useState<string | null>(null);
  const [reminderSaving, setReminderSaving] = React.useState(false);

  const translateApiError = React.useCallback(
    (code?: string): string => {
      if (code === "INVALID_NOTICE_WINDOW" || code === "INVALID_NOTICE_COUNT") {
        return t("contracts.errors.invalidWindow");
      }
      if (code === "NOTICE_SENT_REQUIRED") {
        return t("contracts.errors.noticeSentRequired");
      }
      if (code === "INVALID_RENEWAL_MONEY") {
        return t("contracts.errors.invalidRenewalMoney");
      }
      if (code === "INVALID_REMINDER_OFFSETS") {
        return t("contracts.reminders.invalidOffsets");
      }
      if (code === "REMINDER_NOT_SENT") {
        return t("contracts.errors.reminderNotSent");
      }
      if (code === "CARD_SECRET_FORBIDDEN") {
        return t("contracts.errors.cardSecretForbidden");
      }
      if (code === "REVISION_CONFLICT") {
        return t("contracts.errors.revisionConflict");
      }
      if (
        code === "NOT_FOUND" ||
        code === "DOCUMENT_NOT_FOUND" ||
        code === "ASSET_NOT_FOUND" ||
        code === "ACCOUNT_NOT_FOUND" ||
        code === "SUBSCRIPTION_NOT_FOUND"
      ) {
        return t("contracts.errors.notFound");
      }
      if (code === "FORBIDDEN" || code === "INSUFFICIENT_SCOPE") {
        return t("contracts.errors.forbidden");
      }
      return t("contracts.errors.generic");
    },
    [t],
  );

  const loadContracts = React.useCallback(async () => {
    if (!contractsEnabled) {
      setStatus("ready");
      return;
    }
    setStatus("loading");
    setActionError(null);
    try {
      const params = new URLSearchParams({ view });
      if (includeArchived) params.set("includeArchived", "true");
      if (kindFilter !== "all") params.set("kind", kindFilter);

      const currentDay = getToday();
      const dlParams = new URLSearchParams({
        view,
        from: currentDay,
        to: addMonthsIsoDay(currentDay, 12),
      });

      const [listRes, dlRes] = await Promise.all([
        fetch(`/api/v1/contracts?${params.toString()}`, {
          credentials: "include",
          cache: "no-store",
        }),
        fetch(`/api/v1/contracts/deadlines?${dlParams.toString()}`, {
          credentials: "include",
          cache: "no-store",
        }),
      ]);

      if (!listRes.ok || !dlRes.ok) {
        setStatus("error");
        return;
      }

      const listBody = (await listRes.json()) as ListContractsResponseDto;
      const dlBody = (await dlRes.json()) as ContractDeadlinesResponseDto;
      setContracts(listBody.contracts);
      setCanWrite(Boolean(listBody.canWrite));
      setDeadlinesComplete(Boolean(dlBody.report.complete));
      const uniqueUpcoming = new Set(
        dlBody.items
          .filter((item) => item.last !== null)
          .map((item) => item.contractId),
      );
      setUpcomingDeadlineCount(uniqueUpcoming.size);
      setStatus("ready");
    } catch {
      setStatus("error");
    }
  }, [contractsEnabled, getToday, includeArchived, kindFilter, view]);

  const loadLinkOptions = React.useCallback(async () => {
    if (!contractsEnabled) {
      setLinkOptionsLoaded(true);
      return;
    }
    setLinkOptionsLoaded(false);
    try {
      const fetches: Promise<void>[] = [];

      // Always-available accounts
      fetches.push(
        fetch(`/api/v1/accounts?view=${encodeURIComponent(view)}`, {
          credentials: "include",
          cache: "no-store",
        })
          .then(async (r) => {
            if (!r.ok) return;
            const data = (await r.json()) as {
              accounts?: Array<{
                id: string;
                name: string;
                visibility: Visibility;
                archivedAt: string | null;
              }>;
            };
            setAccountOptions(
              (data.accounts ?? [])
                .filter((a) => a.archivedAt === null)
                .map((a) => ({
                  id: a.id,
                  label: a.name,
                  visibility: a.visibility,
                })),
            );
          })
          .catch(() => undefined),
      );

      // Properties via /api/v1/assets/overview only when investments_net_worth is enabled
      if (investmentsEnabled) {
        fetches.push(
          fetch(`/api/v1/assets/overview?view=${encodeURIComponent(view)}`, {
            credentials: "include",
            cache: "no-store",
          })
            .then(async (r) => {
              if (!r.ok) return;
              const data = (await r.json()) as {
                properties?: Array<{
                  id: string;
                  name: string;
                  visibility: Visibility;
                  archivedAt: string | null;
                }>;
              };
              setAssetOptions(
                (data.properties ?? [])
                  .filter((p) => p.archivedAt === null)
                  .map((p) => ({
                    id: p.id,
                    label: p.name,
                    visibility: p.visibility,
                  })),
              );
            })
            .catch(() => undefined),
        );
      } else {
        setAssetOptions([]);
      }

      // Documents ONLY when receipts module is enabled
      if (receiptsEnabled) {
        fetches.push(
          fetch(
            `/api/v1/documents/search?view=${encodeURIComponent(view)}&limit=50`,
            {
              credentials: "include",
              cache: "no-store",
            },
          )
            .then(async (r) => {
              if (!r.ok) return;
              const data = (await r.json()) as {
                items?: Array<{
                  document: {
                    id: string;
                    vendorName: string | null;
                    originalFilename: string | null;
                    visibility: Visibility;
                  };
                }>;
              };
              setDocumentOptions(
                (data.items ?? []).map((hit) => ({
                  id: hit.document.id,
                  label:
                    hit.document.vendorName ||
                    hit.document.originalFilename ||
                    t("pickers.untitledDocument", {
                      defaultValue: "Document",
                    }),
                  visibility: hit.document.visibility,
                })),
              );
            })
            .catch(() => undefined),
        );
      } else {
        setDocumentOptions([]);
      }

      // Subscriptions ONLY when subscriptions_cards module is enabled
      if (subscriptionsCardsEnabled) {
        fetches.push(
          fetch(`/api/v1/subscriptions?view=${encodeURIComponent(view)}`, {
            credentials: "include",
            cache: "no-store",
          })
            .then(async (r) => {
              if (!r.ok) return;
              const data = (await r.json()) as {
                subscriptions?: Array<{
                  id: string;
                  label: string;
                  visibility: Visibility;
                  status: string;
                }>;
              };
              setSubscriptionOptions(
                (data.subscriptions ?? [])
                  .filter((s) => s.status !== "cancelled")
                  .map((s) => ({
                    id: s.id,
                    label: s.label,
                    visibility: s.visibility,
                  })),
              );
            })
            .catch(() => undefined),
        );
      } else {
        setSubscriptionOptions([]);
      }

      await Promise.all(fetches);
    } catch {
      // Optional link lists must never block standalone Contracts screen
    } finally {
      setLinkOptionsLoaded(true);
    }
  }, [
    contractsEnabled,
    investmentsEnabled,
    receiptsEnabled,
    subscriptionsCardsEnabled,
    view,
  ]);

  React.useEffect(() => {
    void loadContracts();
  }, [loadContracts]);

  React.useEffect(() => {
    void loadLinkOptions();
  }, [loadLinkOptions]);

  const openCreateDialog = React.useCallback(
    (prefill?: {
      readonly documentId?: string | null;
      readonly subscriptionId?: string | null;
      readonly visibility?: Visibility;
    }) => {
      setEditing(null);
      setFormError(null);
      setVisibility(
        prefill?.visibility ?? (view === "ours" ? "shared" : "private"),
      );
      setName("");
      setProvider("");
      setPolicyNumber("");
      const currentDay = getToday();
      setKind(prefill?.subscriptionId ? "telecom" : "home_insurance");
      setStartsOn(currentDay);
      setEndsOn(addMonthsIsoDay(currentDay, 12));
      setAutoRenew(true);
      setRenewalAmount("");
      setRenewalCurrency(
        (SUPPORTED_CURRENCIES.includes(baseCurrency as SupportedCurrency)
          ? baseCurrency
          : "PLN") as SupportedCurrency,
      );
      setNoticeUnit("months");
      setNoticeCount("1");
      setNoticeOpens("");
      setNoticeOverride("");
      setDocumentId(prefill?.documentId ?? NONE_OPTION);
      setAssetId(NONE_OPTION);
      setAccountId(NONE_OPTION);
      setSubscriptionId(prefill?.subscriptionId ?? NONE_OPTION);
      setNotes("");
      setDialogOpen(true);
    },
    [baseCurrency, getToday, view],
  );

  // Auto-open prefilled creation dialog when linked from Archive or Subscriptions
  // Wait for BOTH contracts and link options to load, and require write permission
  // so shared-item cross-links resolve exact visibility without racing.
  React.useEffect(() => {
    const token = `${initialDocumentId ?? ""}|${initialSubscriptionId ?? ""}`;
    if (
      !contractsEnabled ||
      status !== "ready" ||
      !linkOptionsLoaded ||
      !canWrite ||
      (!initialDocumentId && !initialSubscriptionId) ||
      prefillConsumedRef.current === token
    ) {
      return;
    }
    prefillConsumedRef.current = token;
    const matchedDoc = initialDocumentId
      ? documentOptions.find((d) => d.id === initialDocumentId)
      : undefined;
    const matchedSub = initialSubscriptionId
      ? subscriptionOptions.find((s) => s.id === initialSubscriptionId)
      : undefined;
    openCreateDialog({
      documentId: initialDocumentId,
      subscriptionId: initialSubscriptionId,
      visibility: matchedDoc?.visibility ?? matchedSub?.visibility,
    });
  }, [
    canWrite,
    contractsEnabled,
    documentOptions,
    initialDocumentId,
    initialSubscriptionId,
    linkOptionsLoaded,
    openCreateDialog,
    status,
    subscriptionOptions,
  ]);

  const openEditDialog = (item: ContractDto) => {
    setEditing(item);
    setFormError(null);
    setVisibility(item.visibility);
    setName(item.name);
    setProvider(item.provider ?? "");
    setPolicyNumber(item.policyNumber ?? "");
    setKind(item.kind);
    setStartsOn(item.startsOn);
    setEndsOn(item.endsOn ?? "");
    setAutoRenew(item.autoRenew);
    setRenewalAmount(
      item.renewalMinor && item.renewalCurrency
        ? formatMinorDecimal(
            BigInt(item.renewalMinor),
            item.renewalCurrency as SupportedCurrency,
          )
        : "",
    );
    setRenewalCurrency(
      (item.renewalCurrency ??
        (SUPPORTED_CURRENCIES.includes(baseCurrency as SupportedCurrency)
          ? baseCurrency
          : "PLN")) as SupportedCurrency,
    );
    setNoticeUnit(item.noticeUnit);
    setNoticeCount(item.noticeCount !== null ? String(item.noticeCount) : "1");
    setNoticeOpens(item.noticeOpens ?? "");
    setNoticeOverride(item.noticeOverride ?? "");
    setDocumentId(item.documentId ?? NONE_OPTION);
    setAssetId(item.assetId ?? NONE_OPTION);
    setAccountId(item.accountId ?? NONE_OPTION);
    setSubscriptionId(item.subscriptionId ?? NONE_OPTION);
    setNotes(item.notes ?? "");
    setDialogOpen(true);
  };

  const openRemindersDialog = (item: ContractDto) => {
    setReminderTarget(item);
    setReminderOpenInput(item.reminderOpenOffsets.join(", "));
    setReminderLastInput(item.reminderLastOffsets.join(", "));
    setReminderError(null);
    setReminderDialogOpen(true);
  };

  const reminderOffsetsPreview = React.useMemo<{
    readonly ok: boolean;
    readonly openOffsets: number[];
    readonly lastOffsets: number[];
    readonly days: Day[];
  }>(() => {
    const parsedOpen = parseOffsetsCsv(reminderOpenInput);
    const parsedLast = parseOffsetsCsv(reminderLastInput);
    if (!parsedOpen.ok || !parsedLast.ok || !reminderTarget) {
      return { ok: false, openOffsets: [], lastOffsets: [], days: [] };
    }
    return {
      ok: true,
      openOffsets: parsedOpen.values,
      lastOffsets: parsedLast.values,
      days: computeReminderPreviewDays(
        reminderTarget,
        parsedOpen.values,
        parsedLast.values,
      ),
    };
  }, [reminderLastInput, reminderOpenInput, reminderTarget]);

  const handleSaveReminders = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reminderTarget) return;
    setReminderError(null);
    if (!reminderOffsetsPreview.ok) {
      setReminderError(t("contracts.reminders.invalidOffsets"));
      return;
    }

    setReminderSaving(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/contracts/${encodeURIComponent(reminderTarget.id)}/reminders`,
        {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("contract-reminders"),
          },
          body: JSON.stringify({
            expectedRevision: reminderTarget.revision,
            openOffsets: reminderOffsetsPreview.openOffsets,
            lastOffsets: reminderOffsetsPreview.lastOffsets,
          }),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { code?: string };
        setReminderError(translateApiError(body.code));
        return;
      }
      setReminderDialogOpen(false);
      setToastMessage(t("contracts.toasts.remindersSaved"));
      await loadContracts();
    } catch {
      setReminderError(t("contracts.errors.generic"));
    } finally {
      setReminderSaving(false);
    }
  };

  const handleDismissReminder = async (
    contractId: string,
    reminderId: string,
  ) => {
    setBusyId(contractId);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/contracts/${encodeURIComponent(contractId)}/reminders/${encodeURIComponent(reminderId)}/dismiss`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("contract-reminder-dismiss"),
          },
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { code?: string };
        setActionError(translateApiError(body.code));
        return;
      }
      setToastMessage(t("contracts.toasts.reminderDismissed"));
      await loadContracts();
    } catch {
      setActionError(t("contracts.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  // Live notice deadline preview using @tresorium/core validateNoticeWindow + deadline()
  const preview = React.useMemo<{
    readonly ok: boolean;
    readonly last: Day | null;
  }>(() => {
    if (!startsOn) return { ok: false, last: null };
    try {
      const parsedCount =
        noticeUnit === "manual" ? null : Number.parseInt(noticeCount, 10);
      const validated = validateNoticeWindow({
        startsOn: startsOn as Day,
        endsOn: endsOn.trim() ? (endsOn.trim() as Day) : null,
        noticeOpens: noticeOpens.trim() ? (noticeOpens.trim() as Day) : null,
        noticeCount:
          parsedCount !== null && Number.isFinite(parsedCount)
            ? parsedCount
            : null,
        noticeUnit,
        noticeOverride: noticeOverride.trim()
          ? (noticeOverride.trim() as Day)
          : null,
      });
      return { ok: true, last: validated.last };
    } catch {
      return { ok: false, last: null };
    }
  }, [endsOn, noticeCount, noticeOpens, noticeOverride, noticeUnit, startsOn]);

  const handleVisibilityChange = (next: Visibility) => {
    setVisibility(next);
    // Clear selected links belonging to the other scope to prevent cross-scope errors
    if (
      documentId !== NONE_OPTION &&
      !documentOptions.some((o) => o.id === documentId && o.visibility === next)
    ) {
      setDocumentId(NONE_OPTION);
    }
    if (
      assetId !== NONE_OPTION &&
      !assetOptions.some((o) => o.id === assetId && o.visibility === next)
    ) {
      setAssetId(NONE_OPTION);
    }
    if (
      accountId !== NONE_OPTION &&
      !accountOptions.some((o) => o.id === accountId && o.visibility === next)
    ) {
      setAccountId(NONE_OPTION);
    }
    if (
      subscriptionId !== NONE_OPTION &&
      !subscriptionOptions.some(
        (o) => o.id === subscriptionId && o.visibility === next,
      )
    ) {
      setSubscriptionId(NONE_OPTION);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!name.trim()) {
      setFormError(t("contracts.errors.generic"));
      return;
    }
    if (!preview.ok) {
      setFormError(t("contracts.errors.invalidWindow"));
      return;
    }

    let parsedRenewalMinor: string | null = null;
    let parsedRenewalCurrency: SupportedCurrency | null = null;
    if (renewalAmount.trim().length > 0) {
      try {
        const parsedMinor = minor(
          renewalAmount.trim().replace(",", "."),
          renewalCurrency,
        );
        if (parsedMinor <= 0n) {
          setFormError(t("contracts.errors.generic"));
          return;
        }
        parsedRenewalMinor = parsedMinor.toString(10);
        parsedRenewalCurrency = renewalCurrency;
      } catch {
        setFormError(t("contracts.errors.generic"));
        return;
      }
    }

    setSubmitting(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const basePayload = {
        name: name.trim(),
        provider: provider.trim() || null,
        policyNumber: policyNumber.trim() || null,
        kind,
        startsOn,
        endsOn: endsOn.trim() || null,
        autoRenew,
        renewalMinor: parsedRenewalMinor,
        renewalCurrency: parsedRenewalCurrency,
        noticeOpens: noticeOpens.trim() || null,
        noticeCount:
          noticeUnit === "manual" ? null : Number.parseInt(noticeCount, 10),
        noticeUnit,
        noticeOverride: noticeOverride.trim() || null,
        documentId: documentId === NONE_OPTION ? null : documentId,
        assetId: assetId === NONE_OPTION ? null : assetId,
        accountId: accountId === NONE_OPTION ? null : accountId,
        subscriptionId: subscriptionId === NONE_OPTION ? null : subscriptionId,
        notes: notes.trim() || null,
      };

      const res = editing
        ? await fetch(`/api/v1/contracts/${encodeURIComponent(editing.id)}`, {
            method: "PATCH",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": createIdempotencyKey("contract-edit"),
            },
            body: JSON.stringify({
              expectedRevision: editing.revision,
              ...basePayload,
            }),
          })
        : await fetch("/api/v1/contracts", {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
              "idempotency-key": createIdempotencyKey("contract-create"),
            },
            body: JSON.stringify({
              visibility,
              ...basePayload,
            }),
          });

      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { code?: string };
        setFormError(translateApiError(body.code));
        return;
      }

      setDialogOpen(false);
      setToastMessage(
        editing ? t("contracts.toasts.updated") : t("contracts.toasts.created"),
      );
      await loadContracts();
    } catch {
      setFormError(t("contracts.errors.generic"));
    } finally {
      setSubmitting(false);
    }
  };

  const [pendingNoticeAction, setPendingNoticeAction] = React.useState<{
    readonly kind: "send_notice" | "confirm_cancel";
    readonly contract: ContractDto;
  } | null>(null);
  const [pendingNoticeDate, setPendingNoticeDate] = React.useState<string>("");

  const patchContract = async (
    item: ContractDto,
    patch: Record<string, unknown>,
    successToast: string,
  ) => {
    setBusyId(item.id);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/contracts/${encodeURIComponent(item.id)}`,
        {
          method: "PATCH",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("contract-patch"),
          },
          body: JSON.stringify({
            expectedRevision: item.revision,
            ...patch,
          }),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { code?: string };
        setActionError(translateApiError(body.code));
        return;
      }
      setToastMessage(successToast);
      await loadContracts();
    } catch {
      setActionError(t("contracts.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  const activeCount = contracts.filter((c) => c.archivedAt === null).length;
  const unverifiedCount = contracts.filter(
    (c) => c.archivedAt === null && !c.verified,
  ).length;
  const urgentContracts = React.useMemo(
    () => selectUrgentContracts(contracts, getToday()),
    [contracts, getToday],
  );
  const activeAlerts = React.useMemo(
    () =>
      contracts
        .filter((c) => c.archivedAt === null)
        .flatMap((contract) =>
          contract.reminders
            .filter((r) => r.status === "sent")
            .map((reminder) => ({ contract, reminder })),
        )
        .sort((a, b) =>
          a.reminder.remindOn < b.reminder.remindOn
            ? -1
            : a.reminder.remindOn > b.reminder.remindOn
              ? 1
              : 0,
        ),
    [contracts],
  );

  const scopedDocs = documentOptions.filter((o) => o.visibility === visibility);
  const scopedAssets = assetOptions.filter((o) => o.visibility === visibility);
  const scopedAccounts = accountOptions.filter(
    (o) => o.visibility === visibility,
  );
  const scopedSubs = subscriptionOptions.filter(
    (o) => o.visibility === visibility,
  );

  const formatMethodLabel = (item: ContractDto): string => {
    if (item.calculationMethod === "override") {
      return t("contracts.methods.override");
    }
    if (item.calculationMethod === "months" && item.noticeCount !== null) {
      return t("contracts.methods.months", { count: item.noticeCount });
    }
    if (item.calculationMethod === "days" && item.noticeCount !== null) {
      return t("contracts.methods.days", { count: item.noticeCount });
    }
    if (item.calculationMethod === "manual") {
      return t("contracts.methods.manual");
    }
    return t("contracts.methods.none");
  };

  if (!contractsEnabled) {
    return (
      <StatePanel
        state="empty"
        testId="contracts-disabled-state"
        title={t("contracts.disabledTitle")}
        description={t("contracts.disabledDescription")}
        action={
          <Button variant="primary" size="sm" onClick={onOpenSetup}>
            {t("contracts.enableModuleAction")}
          </Button>
        }
      />
    );
  }

  return (
    <section
      data-testid="contracts-page"
      className="mx-auto w-full max-w-6xl space-y-6"
    >
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight">
            {t("contracts.title")}
          </h1>
          <p className="tr-muted text-sm">{t("contracts.description")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="md"
            onClick={() => void loadContracts()}
            data-testid="contracts-refresh-btn"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            <span>{t("contracts.refreshButton")}</span>
          </Button>
          {canWrite ? (
            <Button
              type="button"
              variant="primary"
              size="md"
              onClick={() => openCreateDialog()}
              data-testid="contracts-add-btn"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{t("contracts.addButton")}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {toastMessage ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="contracts-toast"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-success)] bg-[var(--tr-success-soft)] px-4 py-2.5 text-sm text-[var(--tr-success-fg)]"
        >
          {toastMessage}
        </div>
      ) : null}

      {actionError ? (
        <div
          role="alert"
          data-testid="contracts-error-banner"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-2.5 text-sm text-[var(--tr-danger-fg)]"
        >
          {actionError}
        </div>
      ) : null}

      {/* Urgent Cancellation Deadlines Priority Alert (<= 30 days, no decision yet) */}
      {urgentContracts.length > 0 ? (
        <Card
          data-testid="contracts-urgent-deadlines-alert"
          className={
            urgentContracts[0]!.daysRemaining <= 7
              ? "border-[var(--tr-danger)] bg-[var(--tr-danger-soft)]/50"
              : "border-[var(--tr-warn)] bg-[var(--tr-warn-soft)]"
          }
        >
          <CardHeader className="pb-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <BellRing
                  className={
                    urgentContracts[0]!.daysRemaining <= 7
                      ? "h-4 w-4 text-[var(--tr-danger)]"
                      : "h-4 w-4 text-[var(--tr-warn-fg)]"
                  }
                  aria-hidden="true"
                />
                <CardTitle className="text-base">
                  {t("contracts.urgentAlert.title", {
                    count: urgentContracts.length,
                  })}
                </CardTitle>
              </div>
              <Badge
                variant={
                  urgentContracts[0]!.daysRemaining <= 7 ? "danger" : "warn"
                }
              >
                {t("contracts.urgentAlert.soonestBadge", {
                  days: urgentContracts[0]!.daysRemaining,
                })}
              </Badge>
            </div>
            <CardDescription>
              {t("contracts.urgentAlert.description")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {urgentContracts.slice(0, 3).map(({ contract, daysRemaining }) => {
              const isBusy = busyId === contract.id;
              return (
                <div
                  key={contract.id}
                  data-testid={`contract-urgent-row-${contract.id}`}
                  className="flex flex-wrap items-center justify-between gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold">
                        {contract.name}
                      </span>
                      <Badge variant={daysRemaining <= 7 ? "danger" : "warn"}>
                        {t("contracts.urgentAlert.daysLeft", {
                          days: daysRemaining,
                        })}
                      </Badge>
                    </div>
                    <p className="tr-muted text-xs tabular-nums">
                      {t("contracts.card.deadlineLabel", {
                        date: contract.noticeDeadline,
                      })}
                    </p>
                  </div>
                  {canWrite ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        disabled={isBusy}
                        data-testid={`contract-urgent-send-notice-${contract.id}`}
                        onClick={() => {
                          setPendingNoticeDate(getToday());
                          setPendingNoticeAction({
                            kind: "send_notice",
                            contract,
                          });
                        }}
                      >
                        <Send className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("contracts.actions.markNoticeSent")}</span>
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={isBusy}
                        onClick={() =>
                          void patchContract(
                            contract,
                            { decision: "keep" },
                            t("contracts.toasts.decisionSaved"),
                          )
                        }
                      >
                        <span>{t("contracts.decisions.keep")}</span>
                      </Button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </CardContent>
        </Card>
      ) : null}

      {/* Active Reminder Alerts */}
      {activeAlerts.length > 0 ? (
        <Card
          data-testid="contracts-active-alerts"
          className="border-[var(--tr-warn)] bg-[var(--tr-warn-soft)]"
        >
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <BellRing
                  className="h-4 w-4 text-[var(--tr-warn-fg)]"
                  aria-hidden="true"
                />
                <CardTitle className="text-base">
                  {t("contracts.reminders.activeAlertsTitle")}
                </CardTitle>
              </div>
              <Badge variant="warn" className="tr-tabular">
                {t("contracts.reminders.sentBadge", {
                  count: activeAlerts.length,
                })}
              </Badge>
            </div>
            <CardDescription>
              {t("contracts.reminders.activeAlertsDescription")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {activeAlerts.map(({ contract, reminder }) => {
              const alertBusy = busyId === contract.id;
              const renewalText =
                contract.renewalMinor && contract.renewalCurrency
                  ? formatMoney(
                      {
                        minor: BigInt(contract.renewalMinor),
                        currency: contract.renewalCurrency,
                      },
                      fmtLocale,
                    )
                  : null;
              return (
                <div
                  key={reminder.id}
                  data-testid={`contract-active-alert-${reminder.id}`}
                  className="flex flex-col gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold">
                        {contract.name}
                      </span>
                      <Badge variant="warn">
                        {reminder.kind === "open"
                          ? t("contracts.reminders.alertKindOpen")
                          : t("contracts.reminders.alertKindLast")}
                      </Badge>
                      {renewalText ? (
                        <Badge variant="outline" className="tr-tabular">
                          {t("contracts.card.renewalCost")}:{" "}
                          <MoneyAmount>{renewalText}</MoneyAmount>
                        </Badge>
                      ) : null}
                    </div>
                    <p className="tr-muted text-xs tabular-nums">
                      {t("contracts.reminders.alertTriggeredOn", {
                        date: reminder.remindOn,
                      })}
                      {contract.noticeDeadline
                        ? ` · ${t("contracts.card.deadlineLabel", {
                            date: contract.noticeDeadline,
                          })}`
                        : ""}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {contract.documentId && receiptsEnabled && onOpenDocument ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => onOpenDocument(contract.documentId!)}
                      >
                        <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("contracts.actions.openDocument")}</span>
                      </Button>
                    ) : null}
                    {canWrite && !contract.noticeSentOn ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={alertBusy}
                        data-testid={`contract-alert-send-notice-${reminder.id}`}
                        onClick={() => {
                          setPendingNoticeDate(getToday());
                          setPendingNoticeAction({
                            kind: "send_notice",
                            contract,
                          });
                        }}
                      >
                        <Send className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("contracts.actions.markNoticeSent")}</span>
                      </Button>
                    ) : null}
                    {canWrite ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={alertBusy}
                        data-testid={`contract-reminder-dismiss-${reminder.id}`}
                        onClick={() =>
                          void handleDismissReminder(contract.id, reminder.id)
                        }
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("contracts.actions.dismissAlert")}</span>
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      ) : null}

      {/* Summary KPIs (compact 2-col on mobile, no bare-number h2 headings) */}
      <div
        className="grid grid-cols-2 gap-3 sm:grid-cols-3"
        data-testid="contracts-kpi-strip"
      >
        <Card className="p-3.5">
          <p className="tr-muted text-xs font-medium">{t("contracts.summary.active")}</p>
          <p className="mt-1 text-xl font-bold tabular-nums">{activeCount}</p>
        </Card>
        <Card className="p-3.5">
          <p className="tr-muted text-xs font-medium">
            {t("contracts.summary.upcomingDeadlines")}
          </p>
          <p
            data-testid="contracts-upcoming-count"
            className={`mt-1 text-xl font-bold tabular-nums ${
              upcomingDeadlineCount > 0 ? "text-[var(--tr-warn)]" : ""
            }`}
          >
            {upcomingDeadlineCount}
          </p>
          {!deadlinesComplete ? (
            <p className="text-[11px] text-[var(--tr-warn-fg)]">
              {t("contracts.summary.upcomingDeadlinesIncomplete")}
            </p>
          ) : null}
        </Card>
        <Card className="col-span-2 p-3.5 sm:col-span-1">
          <p className="tr-muted text-xs font-medium">
            {t("contracts.summary.unverified")}
          </p>
          <p
            data-testid="contracts-unverified-count"
            className="mt-1 text-xl font-bold tabular-nums"
          >
            {unverifiedCount}
          </p>
        </Card>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="w-full sm:w-64">
          <Select
            value={kindFilter}
            onValueChange={(val) =>
              setKindFilter(val as "all" | ContractKind)
            }
          >
            <SelectTrigger
              data-testid="contracts-kind-filter"
              aria-label={t("contracts.dialog.kindLabel")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="all">
                  {t("contracts.filters.allKinds")}
                </SelectItem>
                {CONTRACT_KINDS.map((k) => (
                  <SelectItem key={k} value={k}>
                    {t(`contracts.kinds.${k}`)}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>

        <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-[var(--tr-fg-muted)]">
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={(e) => setIncludeArchived(e.target.checked)}
            data-testid="contracts-show-archived"
            className="h-4 w-4 rounded border-[var(--tr-border)] accent-[var(--tr-accent)]"
          />
          <span>{t("contracts.filters.showArchived")}</span>
        </label>
      </div>

      {/* Content */}
      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="contracts-loading-state"
          title={t("contracts.loadingTitle")}
          description={t("contracts.loadingDescription")}
        />
      ) : status === "error" ? (
        <StatePanel
          state="error"
          testId="contracts-error-state"
          title={t("contracts.errorTitle")}
          description={t("contracts.errorDescription")}
          action={
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => void loadContracts()}
            >
              {t("common.retry")}
            </Button>
          }
        />
      ) : contracts.length === 0 ? (
        <StatePanel
          state="empty"
          testId="contracts-empty-state"
          title={t("contracts.emptyTitle")}
          description={t("contracts.emptyDescription")}
          action={
            canWrite ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => openCreateDialog()}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{t("contracts.addButton")}</span>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-4" data-testid="contracts-list">
          {contracts.map((item) => {
            const isBusy = busyId === item.id;
            const renewalFormatted =
              item.renewalMinor && item.renewalCurrency
                ? formatMoney(
                    {
                      minor: BigInt(item.renewalMinor),
                      currency: item.renewalCurrency,
                    },
                    fmtLocale,
                  )
                : null;
            const sourceLabel =
              item.suggestionSource === "ai"
                ? t("contracts.card.suggestionSourceAi")
                : item.suggestionSource === "ocr"
                  ? t("contracts.card.suggestionSourceOcr")
                  : null;
            const documentDisplayLabel =
              item.document?.vendorName ||
              item.document?.originalFilename ||
              (item.documentId
                ? t("pickers.untitledDocument", { defaultValue: "Document" })
                : "");
            const assetDisplayLabel =
              item.asset?.name ??
              (item.assetId
                ? t("pickers.untitledAsset", { defaultValue: "Asset" })
                : "");
            const accountDisplayLabel =
              item.account?.name ??
              (item.accountId
                ? t("pickers.unknownAccount", { defaultValue: "Account" })
                : "");
            const subscriptionDisplayLabel =
              item.subscription?.label ??
              (item.subscriptionId
                ? t("pickers.untitledSubscription", {
                    defaultValue: "Subscription",
                  })
                : "");

            return (
              <Card
                key={item.id}
                data-testid={`contract-card-${item.id}`}
                className={item.archivedAt ? "opacity-75" : undefined}
              >
                <CardHeader className="pb-3">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="default">
                          {t(`contracts.kinds.${item.kind}`)}
                        </Badge>
                        <Badge
                          variant="outline"
                          className="inline-flex items-center gap-1"
                        >
                          {item.visibility === "private" ? (
                            <Lock className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            <Users className="h-3 w-3" aria-hidden="true" />
                          )}
                          <span>
                            {t(`contracts.scopes.${item.visibility}`)}
                          </span>
                        </Badge>
                        <Badge
                          variant={
                            item.decision === "cancel"
                              ? "warn"
                              : item.decision === "keep" ||
                                  item.decision === "renewed"
                                ? "accent"
                                : "outline"
                          }
                        >
                          {t(`contracts.decisions.${item.decision}`)}
                        </Badge>
                        {item.verified ? (
                          <Badge
                            variant="outline"
                            className="inline-flex items-center gap-1"
                          >
                            <ShieldCheck
                              className="h-3 w-3 text-[var(--tr-accent)]"
                              aria-hidden="true"
                            />
                            <span>{t("contracts.card.verifiedBadge")}</span>
                          </Badge>
                        ) : null}
                      </div>

                      <CardTitle className="truncate text-lg">
                        {item.name}
                      </CardTitle>

                      <CardDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                        {item.provider ? <span>{item.provider}</span> : null}
                        {item.policyNumber ? (
                          <span className="font-mono">
                            {t("contracts.card.policyNumber", {
                              number: item.policyNumber,
                            })}
                          </span>
                        ) : null}
                        <span className="tabular-nums">
                          {item.endsOn
                            ? t("contracts.card.termRange", {
                                start: item.startsOn,
                                end: item.endsOn,
                              })
                            : t("contracts.card.termOpenEnded", {
                                start: item.startsOn,
                              })}
                        </span>
                        <span>
                          {item.autoRenew
                            ? t("contracts.card.autoRenewOn")
                            : t("contracts.card.autoRenewOff")}
                        </span>
                      </CardDescription>
                    </div>

                    {renewalFormatted ? (
                      <div className="shrink-0 sm:text-right">
                        <p className="tr-muted text-[11px] uppercase tracking-wider">
                          {t("contracts.card.renewalCost")}
                        </p>
                        <MoneyAmount as="p" className="text-lg font-bold tabular-nums">
                          {renewalFormatted}
                        </MoneyAmount>
                      </div>
                    ) : null}
                  </div>
                </CardHeader>

                <CardContent className="space-y-4">
                  {/* Unverified OCR/AI or manual confirmation callout */}
                  {!item.verified ? (
                    <div
                      data-testid={`contract-unverified-${item.id}`}
                      className="flex flex-col gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] p-3 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="flex items-start gap-2.5 text-xs text-[var(--tr-warn-fg)]">
                        <AlertTriangle
                          className="mt-0.5 h-4 w-4 shrink-0"
                          aria-hidden="true"
                        />
                        <span>
                          {sourceLabel !== null
                            ? t("contracts.card.unverifiedBanner", {
                                source: sourceLabel,
                              })
                            : t("contracts.card.unverifiedBannerNeutral")}
                        </span>
                      </div>
                      {canWrite ? (
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          disabled={isBusy}
                          data-testid={`contract-confirm-dates-${item.id}`}
                          onClick={() =>
                            void patchContract(
                              item,
                              { verified: true },
                              t("contracts.toasts.verified"),
                            )
                          }
                        >
                          <CheckCircle2
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>{t("contracts.actions.confirmDates")}</span>
                        </Button>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Notice window strip */}
                  <div className="grid grid-cols-1 gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 sm:grid-cols-3">
                    <div className="space-y-1">
                      <p className="tr-muted flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider">
                        <CalendarClock
                          className="h-3.5 w-3.5"
                          aria-hidden="true"
                        />
                        <span>{t("contracts.card.noticeWindow")}</span>
                      </p>
                      <p className="text-sm font-semibold tabular-nums">
                        {item.noticeDeadline
                          ? t("contracts.card.deadlineLabel", {
                              date: item.noticeDeadline,
                            })
                          : t("contracts.card.deadlineManualUnset")}
                      </p>
                      {item.noticeOpens ? (
                        <p className="tr-muted text-xs tabular-nums">
                          {t("contracts.card.opensLabel", {
                            date: item.noticeOpens,
                          })}
                        </p>
                      ) : null}
                    </div>

                    <div className="space-y-1">
                      <p className="tr-muted text-[11px] font-medium uppercase tracking-wider">
                        {t("contracts.dialog.noticeUnitLabel")}
                      </p>
                      <div>
                        <Badge
                          variant={
                            item.calculationMethod === "override"
                              ? "accent"
                              : "default"
                          }
                        >
                          {formatMethodLabel(item)}
                        </Badge>
                      </div>
                    </div>

                    <div className="space-y-1 text-xs">
                      {item.noticeSentOn ? (
                        <p className="font-medium text-[var(--tr-fg)] tabular-nums">
                          {t("contracts.card.noticeSent", {
                            date: item.noticeSentOn,
                          })}
                        </p>
                      ) : null}
                      {item.noticeConfirmedOn ? (
                        <p className="font-medium text-[var(--tr-success-fg)] tabular-nums">
                          {t("contracts.card.noticeConfirmed", {
                            date: item.noticeConfirmedOn,
                          })}
                        </p>
                      ) : null}
                      {item.payments.length > 0 ? (
                        <p className="tr-muted tabular-nums">
                          {t("contracts.card.paymentsCount", {
                            count: item.payments.length,
                          })}
                        </p>
                      ) : null}
                      <p
                        data-testid={`contract-reminder-summary-${item.id}`}
                        className="tr-muted tabular-nums"
                      >
                        {item.reminderOpenOffsets.length > 0 ||
                        item.reminderLastOffsets.length > 0
                          ? t("contracts.reminders.summaryLabel", {
                              open:
                                item.reminderOpenOffsets.length > 0
                                  ? item.reminderOpenOffsets.join("/")
                                  : "—",
                              last:
                                item.reminderLastOffsets.length > 0
                                  ? item.reminderLastOffsets.join("/")
                                  : "—",
                            })
                          : t("contracts.reminders.summaryNone")}
                      </p>
                      {item.reminders.some((r) => r.status === "sent") ? (
                        <Badge variant="warn" className="tr-tabular">
                          {t("contracts.reminders.sentBadge", {
                            count: item.reminders.filter(
                              (r) => r.status === "sent",
                            ).length,
                          })}
                        </Badge>
                      ) : item.reminders.some(
                          (r) => r.status === "scheduled",
                        ) ? (
                        <Badge variant="outline" className="tr-tabular">
                          {t("contracts.reminders.scheduledBadge", {
                            count: item.reminders.filter(
                              (r) => r.status === "scheduled",
                            ).length,
                          })}
                        </Badge>
                      ) : null}
                    </div>
                  </div>

                  {/* Contract payment schedules */}
                  {item.payments.length > 0 ? (
                    <div
                      data-testid={`contract-payments-${item.id}`}
                      className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3"
                    >
                      <p className="tr-muted text-[11px] font-semibold uppercase tracking-wider">
                        {t("contracts.payments.heading")}
                      </p>
                      <ul className="space-y-1.5">
                        {item.payments.map((payment) => (
                          <li
                            key={payment.id}
                            className="flex flex-wrap items-center justify-between gap-2 text-xs"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate font-medium">
                                  {payment.label}
                                </span>
                                <Badge variant="outline">
                                  {t(
                                    `contracts.payments.cadences.${payment.cadence}`,
                                  )}
                                </Badge>
                                {payment.subscriptionId !== null ||
                                (payment.scheduledFlowId === null &&
                                  item.subscriptionId !== null) ? (
                                  <Badge variant="accent">
                                    {t("contracts.payments.sharedSubscription")}
                                  </Badge>
                                ) : null}
                              </div>
                              <p className="tr-muted text-[11px] tabular-nums">
                                {t("contracts.payments.nextDue", {
                                  date: payment.nextDueOn,
                                })}
                                {payment.obligationEndsOn
                                  ? ` · ${t(
                                      "contracts.payments.obligationEnds",
                                      {
                                        date: payment.obligationEndsOn,
                                      },
                                    )}`
                                  : ""}
                              </p>
                            </div>
                            <MoneyAmount className="shrink-0 font-semibold tabular-nums">
                              {formatMoney(
                                {
                                  minor: BigInt(payment.amountMinor),
                                  currency: payment.currency,
                                },
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {/* Linked entities (safe even when Receipts or Subscriptions modules are off!) */}
                  {item.documentId ||
                  item.assetId ||
                  item.accountId ||
                  item.subscriptionId ? (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      {item.documentId ? (
                        receiptsEnabled && onOpenDocument ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => onOpenDocument(item.documentId!)}
                            data-testid={`contract-open-doc-${item.id}`}
                          >
                            <FileText
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>
                              {t("contracts.card.linkedDocument", {
                                label: documentDisplayLabel,
                              })}
                            </span>
                            <ExternalLink
                              className="h-3 w-3"
                              aria-hidden="true"
                            />
                          </Button>
                        ) : (
                          <Badge
                            variant="outline"
                            className="inline-flex items-center gap-1"
                          >
                            <FileText className="h-3 w-3" aria-hidden="true" />
                            <span>
                              {t("contracts.card.linkedDocumentModuleOff")}
                            </span>
                          </Badge>
                        )
                      ) : null}

                      {item.assetId ? (
                        <Badge
                          variant="outline"
                          className="inline-flex items-center gap-1"
                        >
                          <Building2 className="h-3 w-3" aria-hidden="true" />
                          <span>
                            {t("contracts.card.linkedAsset", {
                              label: assetDisplayLabel,
                            })}
                          </span>
                        </Badge>
                      ) : null}

                      {item.accountId ? (
                        <Badge
                          variant="outline"
                          className="inline-flex items-center gap-1"
                        >
                          <Wallet className="h-3 w-3" aria-hidden="true" />
                          <span>
                            {t("contracts.card.linkedAccount", {
                              label: accountDisplayLabel,
                            })}
                          </span>
                        </Badge>
                      ) : null}

                      {item.subscriptionId ? (
                        subscriptionsCardsEnabled && onOpenSubscriptions ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={onOpenSubscriptions}
                            data-testid={`contract-open-sub-${item.id}`}
                          >
                            <Repeat
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>
                              {t("contracts.card.linkedSubscription", {
                                label: subscriptionDisplayLabel,
                              })}
                            </span>
                            <ExternalLink
                              className="h-3 w-3"
                              aria-hidden="true"
                            />
                          </Button>
                        ) : (
                          <Badge
                            variant="outline"
                            className="inline-flex items-center gap-1"
                          >
                            <Repeat className="h-3 w-3" aria-hidden="true" />
                            <span>
                              {t("contracts.card.linkedSubscriptionModuleOff")}
                            </span>
                          </Badge>
                        )
                      ) : null}
                    </div>
                  ) : null}

                  {item.notes ? (
                    <p className="tr-muted text-xs">{item.notes}</p>
                  ) : null}

                  {/* Decision & management actions */}
                  {canWrite ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tr-border)] pt-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant={
                            item.decision === "keep" ? "primary" : "secondary"
                          }
                          size="sm"
                          disabled={isBusy}
                          data-testid={`contract-keep-${item.id}`}
                          onClick={() =>
                            void patchContract(
                              item,
                              { decision: "keep" },
                              t("contracts.toasts.decisionSaved"),
                            )
                          }
                        >
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t("contracts.actions.keep")}</span>
                        </Button>

                        {!item.noticeSentOn ? (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={isBusy}
                            data-testid={`contract-send-notice-${item.id}`}
                            onClick={() => {
                              setPendingNoticeDate(getToday());
                              setPendingNoticeAction({
                                kind: "send_notice",
                                contract: item,
                              });
                            }}
                          >
                            <Send className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{t("contracts.actions.markNoticeSent")}</span>
                          </Button>
                        ) : !item.noticeConfirmedOn ? (
                          <Button
                            type="button"
                            variant="primary"
                            size="sm"
                            disabled={isBusy}
                            data-testid={`contract-confirm-cancel-${item.id}`}
                            onClick={() => {
                              setPendingNoticeDate(getToday());
                              setPendingNoticeAction({
                                kind: "confirm_cancel",
                                contract: item,
                              });
                            }}
                          >
                            <ShieldCheck
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>
                              {t("contracts.actions.confirmCancellation")}
                            </span>
                          </Button>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => openRemindersDialog(item)}
                          data-testid={`contract-reminders-btn-${item.id}`}
                        >
                          <Bell className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t("contracts.actions.reminders")}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => openEditDialog(item)}
                          data-testid={`contract-edit-${item.id}`}
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t("contracts.actions.edit")}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={isBusy}
                          onClick={() =>
                            void patchContract(
                              item,
                              { archived: item.archivedAt === null },
                              t("contracts.toasts.updated"),
                            )
                          }
                          data-testid={`contract-archive-${item.id}`}
                        >
                          <ArchiveIcon
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>
                            {item.archivedAt === null
                              ? t("contracts.actions.archive")
                              : t("contracts.actions.unarchive")}
                          </span>
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Create / Edit Contract Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {editing
                ? t("contracts.dialog.editTitle")
                : t("contracts.dialog.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {editing
                ? t("contracts.dialog.editDescription")
                : t("contracts.dialog.createDescription")}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            {formError ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs text-[var(--tr-danger-fg)]"
              >
                <ShieldAlert
                  className="mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <span>{formError}</span>
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {!editing ? (
                <div className="space-y-1">
                  <label
                    htmlFor="contract-visibility"
                    className="text-xs font-medium"
                  >
                    {t("contracts.dialog.visibilityLabel")}
                  </label>
                  <Select
                    value={visibility}
                    onValueChange={(v) =>
                      handleVisibilityChange(v as Visibility)
                    }
                  >
                    <SelectTrigger id="contract-visibility">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value="private">
                          {t("contracts.scopes.private")}
                        </SelectItem>
                        <SelectItem value="shared">
                          {t("contracts.scopes.shared")}
                        </SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              ) : null}

              <div className="space-y-1">
                <label htmlFor="contract-kind" className="text-xs font-medium">
                  {t("contracts.dialog.kindLabel")}
                </label>
                <Select
                  value={kind}
                  onValueChange={(v) => setKind(v as ContractKind)}
                >
                  <SelectTrigger id="contract-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {CONTRACT_KINDS.map((k) => (
                        <SelectItem key={k} value={k}>
                          {t(`contracts.kinds.${k}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="contract-name" className="text-xs font-medium">
                  {t("contracts.dialog.nameLabel")}
                </label>
                <input
                  id="contract-name"
                  required
                  maxLength={160}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t("contracts.dialog.namePlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="contract-provider"
                  className="text-xs font-medium"
                >
                  {t("contracts.dialog.providerLabel")}
                </label>
                <input
                  id="contract-provider"
                  maxLength={160}
                  value={provider}
                  onChange={(e) => setProvider(e.target.value)}
                  placeholder={t("contracts.dialog.providerPlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <label
                  htmlFor="contract-policy-number"
                  className="text-xs font-medium"
                >
                  {t("contracts.dialog.policyNumberLabel")}
                </label>
                <input
                  id="contract-policy-number"
                  maxLength={80}
                  value={policyNumber}
                  onChange={(e) => setPolicyNumber(e.target.value)}
                  placeholder={t("contracts.dialog.policyNumberPlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="contract-starts-on"
                  className="text-xs font-medium"
                >
                  {t("contracts.dialog.startsOnLabel")}
                </label>
                <input
                  id="contract-starts-on"
                  type="date"
                  required
                  value={startsOn}
                  onChange={(e) => setStartsOn(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="contract-ends-on"
                  className="text-xs font-medium"
                >
                  {t("contracts.dialog.endsOnLabel")}
                </label>
                <input
                  id="contract-ends-on"
                  type="date"
                  value={endsOn}
                  onChange={(e) => setEndsOn(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <label
                  htmlFor="contract-renewal-amount"
                  className="text-xs font-medium"
                >
                  {t("contracts.dialog.renewalAmountLabel")}
                </label>
                <input
                  id="contract-renewal-amount"
                  inputMode="decimal"
                  value={renewalAmount}
                  onChange={(e) => setRenewalAmount(e.target.value)}
                  placeholder="0.00"
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="contract-renewal-currency"
                  className="text-xs font-medium"
                >
                  {t("contracts.dialog.renewalCurrencyLabel")}
                </label>
                <Select
                  value={renewalCurrency}
                  onValueChange={(v) =>
                    setRenewalCurrency(v as SupportedCurrency)
                  }
                >
                  <SelectTrigger id="contract-renewal-currency">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {SUPPORTED_CURRENCIES.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="flex items-end pb-2">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
                  <input
                    type="checkbox"
                    checked={autoRenew}
                    onChange={(e) => setAutoRenew(e.target.checked)}
                    className="h-4 w-4 rounded border-[var(--tr-border)] accent-[var(--tr-accent)]"
                  />
                  <span>{t("contracts.dialog.autoRenewLabel")}</span>
                </label>
              </div>
            </div>

            {/* Notice calendar settings + live deadline preview */}
            <div className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="contract-notice-unit"
                    className="text-xs font-medium"
                  >
                    {t("contracts.dialog.noticeUnitLabel")}
                  </label>
                  <Select
                    value={noticeUnit}
                    onValueChange={(v) =>
                      setNoticeUnit(v as ContractNoticeUnit)
                    }
                  >
                    <SelectTrigger id="contract-notice-unit">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value="months">
                          {t("contracts.units.months")}
                        </SelectItem>
                        <SelectItem value="days">
                          {t("contracts.units.days")}
                        </SelectItem>
                        <SelectItem value="manual">
                          {t("contracts.units.manual")}
                        </SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>

                {noticeUnit !== "manual" ? (
                  <div className="space-y-1">
                    <label
                      htmlFor="contract-notice-count"
                      className="text-xs font-medium"
                    >
                      {t("contracts.dialog.noticeCountLabel")}
                    </label>
                    <input
                      id="contract-notice-count"
                      type="number"
                      min={1}
                      max={noticeUnit === "months" ? 120 : 3650}
                      value={noticeCount}
                      onChange={(e) => setNoticeCount(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                ) : null}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="contract-notice-opens"
                    className="text-xs font-medium"
                  >
                    {t("contracts.dialog.noticeOpensLabel")}
                  </label>
                  <input
                    id="contract-notice-opens"
                    type="date"
                    value={noticeOpens}
                    onChange={(e) => setNoticeOpens(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="contract-notice-override"
                    className="text-xs font-medium"
                  >
                    {t("contracts.dialog.noticeOverrideLabel")}
                  </label>
                  <input
                    id="contract-notice-override"
                    type="date"
                    value={noticeOverride}
                    onChange={(e) => setNoticeOverride(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
              </div>

              <div
                data-testid="contract-deadline-preview"
                className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tr-border)] pt-2 text-xs"
              >
                <span className="tr-muted font-medium">
                  {t("contracts.dialog.noticePreviewLabel")}
                </span>
                {preview.ok ? (
                  <span className="font-semibold tabular-nums">
                    {preview.last ?? t("contracts.dialog.noticePreviewUnset")}
                  </span>
                ) : (
                  <span className="font-medium text-[var(--tr-danger-fg)]">
                    {t("contracts.dialog.noticePreviewInvalid")}
                  </span>
                )}
              </div>
            </div>

            {/* Optional same-scope links */}
            <div className="space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-[var(--tr-fg-muted)]">
                {t("contracts.dialog.linksHeading")}
              </p>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="contract-link-doc"
                    className="text-xs font-medium"
                  >
                    {t("contracts.dialog.documentLabel")}
                  </label>
                  {receiptsEnabled ? (
                    <Select value={documentId} onValueChange={setDocumentId}>
                      <SelectTrigger id="contract-link-doc">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value={NONE_OPTION}>
                            {t("contracts.dialog.documentNone")}
                          </SelectItem>
                          {scopedDocs.map((o) => (
                            <SelectItem key={o.id} value={o.id}>
                              {o.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  ) : (
                    <p className="tr-muted text-xs">
                      {t("contracts.dialog.documentModuleOff")}
                    </p>
                  )}
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="contract-link-sub"
                    className="text-xs font-medium"
                  >
                    {t("contracts.dialog.subscriptionLabel")}
                  </label>
                  {subscriptionsCardsEnabled ? (
                    <Select
                      value={subscriptionId}
                      onValueChange={setSubscriptionId}
                    >
                      <SelectTrigger id="contract-link-sub">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value={NONE_OPTION}>
                            {t("contracts.dialog.subscriptionNone")}
                          </SelectItem>
                          {scopedSubs.map((o) => (
                            <SelectItem key={o.id} value={o.id}>
                              {o.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  ) : (
                    <p className="tr-muted text-xs">
                      {t("contracts.dialog.subscriptionModuleOff")}
                    </p>
                  )}
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="contract-link-account"
                    className="text-xs font-medium"
                  >
                    {t("contracts.dialog.accountLabel")}
                  </label>
                  <Select value={accountId} onValueChange={setAccountId}>
                    <SelectTrigger id="contract-link-account">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value={NONE_OPTION}>
                          {t("contracts.dialog.accountNone")}
                        </SelectItem>
                        {scopedAccounts.map((o) => (
                          <SelectItem key={o.id} value={o.id}>
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="contract-link-asset"
                    className="text-xs font-medium"
                  >
                    {t("contracts.dialog.assetLabel")}
                  </label>
                  <Select
                    value={assetId}
                    onValueChange={setAssetId}
                    disabled={scopedAssets.length === 0}
                  >
                    <SelectTrigger id="contract-link-asset">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value={NONE_OPTION}>
                          {t("contracts.dialog.assetNone")}
                        </SelectItem>
                        {scopedAssets.map((o) => (
                          <SelectItem key={o.id} value={o.id}>
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="contract-notes" className="text-xs font-medium">
                {t("contracts.dialog.notesLabel")}
              </label>
              <textarea
                id="contract-notes"
                rows={2}
                maxLength={1000}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder={t("contracts.dialog.notesPlaceholder")}
                className={INPUT_CLASS}
              />
            </div>

            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="ghost" size="md">
                  {t("contracts.dialog.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={submitting || !preview.ok}
                data-testid="contract-dialog-submit"
              >
                {submitting
                  ? t("contracts.dialog.saving")
                  : editing
                    ? t("contracts.dialog.saveEdit")
                    : t("contracts.dialog.saveCreate")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Reminder Schedule Dialog */}
      <Dialog open={reminderDialogOpen} onOpenChange={setReminderDialogOpen}>
        <DialogContent
          data-testid="contract-reminders-dialog"
          className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
        >
          <DialogHeader>
            <DialogTitle>{t("contracts.reminders.dialogTitle")}</DialogTitle>
            <DialogDescription>
              {t("contracts.reminders.dialogDescription")}
            </DialogDescription>
          </DialogHeader>

          <form
            onSubmit={(e) => void handleSaveReminders(e)}
            className="space-y-4"
          >
            {reminderError ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs text-[var(--tr-danger-fg)]"
              >
                <ShieldAlert
                  className="mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <span>{reminderError}</span>
              </div>
            ) : null}

            <div className="space-y-1">
              <label
                htmlFor="contract-reminders-open"
                className="text-xs font-medium"
              >
                {t("contracts.reminders.openOffsetsLabel")}
              </label>
              <input
                id="contract-reminders-open"
                data-testid="contract-reminders-open-input"
                value={reminderOpenInput}
                onChange={(e) => setReminderOpenInput(e.target.value)}
                placeholder={t("contracts.reminders.openOffsetsPlaceholder")}
                className={INPUT_CLASS}
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="contract-reminders-last"
                className="text-xs font-medium"
              >
                {t("contracts.reminders.lastOffsetsLabel")}
              </label>
              <input
                id="contract-reminders-last"
                data-testid="contract-reminders-last-input"
                value={reminderLastInput}
                onChange={(e) => setReminderLastInput(e.target.value)}
                placeholder={t("contracts.reminders.lastOffsetsPlaceholder")}
                className={INPUT_CLASS}
              />
              <p className="tr-muted text-[11px]">
                {t("contracts.reminders.offsetsHint")}
              </p>
            </div>

            <div
              data-testid="contract-reminders-preview"
              className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
            >
              <p className="tr-muted font-medium">
                {t("contracts.reminders.previewLabel")}
              </p>
              {!reminderOffsetsPreview.ok ? (
                <p className="font-medium text-[var(--tr-danger-fg)]">
                  {t("contracts.reminders.invalidOffsets")}
                </p>
              ) : reminderOffsetsPreview.days.length === 0 ? (
                <p className="tr-muted">
                  {t("contracts.reminders.previewEmpty")}
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {reminderOffsetsPreview.days.map((day) => (
                    <Badge key={day} variant="outline" className="tr-tabular">
                      {day}
                    </Badge>
                  ))}
                </div>
              )}
              {reminderTarget && !reminderTarget.verified ? (
                <p className="text-[11px] text-[var(--tr-warn-fg)]">
                  {t("contracts.reminders.previewUnverifiedHint")}
                </p>
              ) : null}
            </div>

            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="ghost" size="md">
                  {t("contracts.dialog.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={reminderSaving || !reminderOffsetsPreview.ok}
                data-testid="contract-reminders-save"
              >
                {reminderSaving
                  ? t("contracts.dialog.saving")
                  : t("contracts.reminders.saveButton")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDestructiveDialog
        open={pendingNoticeAction !== null}
        onOpenChange={(open) => {
          if (!open) setPendingNoticeAction(null);
        }}
        testId="contract-notice-confirm-dialog"
        confirmTestId="contract-notice-confirm-btn"
        cancelTestId="contract-notice-cancel-btn"
        variant="warn"
        title={
          pendingNoticeAction?.kind === "confirm_cancel"
            ? t("confirm.contractCancelConfirmTitle")
            : t("confirm.contractNoticeTitle")
        }
        description={
          pendingNoticeAction?.kind === "confirm_cancel"
            ? t("confirm.contractCancelConfirmDesc", {
                name: pendingNoticeAction.contract.name,
              })
            : t("confirm.contractNoticeDesc", {
                name: pendingNoticeAction?.contract.name ?? "",
              })
        }
        confirmLabel={
          pendingNoticeAction?.kind === "confirm_cancel"
            ? t("confirm.contractCancelConfirmAction")
            : t("confirm.contractNoticeAction")
        }
        confirmingLabel={t("confirm.processing")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={
          pendingNoticeAction !== null &&
          busyId === pendingNoticeAction.contract.id
        }
        confirmDisabled={!/^\d{4}-\d{2}-\d{2}$/.test(pendingNoticeDate)}
        onConfirm={async () => {
          if (!pendingNoticeAction) return;
          const { kind, contract } = pendingNoticeAction;
          const verifiedDay = pendingNoticeDate as Day;
          if (kind === "send_notice") {
            await patchContract(
              contract,
              { decision: "cancel", noticeSentOn: verifiedDay },
              t("contracts.toasts.decisionSaved"),
            );
          } else {
            await patchContract(
              contract,
              {
                decision: "cancel",
                noticeSentOn: contract.noticeSentOn ?? verifiedDay,
                noticeConfirmedOn: verifiedDay,
              },
              t("contracts.toasts.decisionSaved"),
            );
          }
          setPendingNoticeAction(null);
        }}
      >
        <div className="space-y-1.5">
          <label
            htmlFor="contract-notice-date-input"
            className="block text-xs font-semibold text-[var(--tr-fg)]"
          >
            {pendingNoticeAction?.kind === "confirm_cancel"
              ? t("confirm.contractCancelConfirmDateLabel")
              : t("confirm.contractNoticeDateLabel")}
          </label>
          <input
            id="contract-notice-date-input"
            type="date"
            required
            value={pendingNoticeDate}
            onChange={(e) => setPendingNoticeDate(e.target.value)}
            data-testid="contract-notice-date-input"
            className="min-h-[44px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-input-border)] bg-[var(--tr-input-bg)] px-3 py-2 text-sm tabular-nums text-[var(--tr-fg)]"
          />
        </div>
      </ConfirmDestructiveDialog>
    </section>
  );
}
