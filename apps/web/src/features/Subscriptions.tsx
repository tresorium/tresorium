import {
  assertNoCardSecretsInText,
  formatMinorDecimal,
  minor,
  type PaymentMethodKind,
  SUBSCRIPTION_CADENCES,
  type SubscriptionCadence,
  type SubscriptionSource,
  type SubscriptionStatus,
  SUPPORTED_CURRENCIES,
  ValidationError,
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
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  Bell,
  CalendarClock,
  CalendarPlus,
  Check,
  CreditCard,
  Lock,
  Pencil,
  Plus,
  Repeat,
  ShieldAlert,
  Sparkles,
  Users,
  X,
  XCircle,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  type SplitLocalPartyOption,
  SubscriptionSplitModal,
} from "../components/SubscriptionSplitModal.js";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import {
  accrueSubscriptionSplit,
  ApiClientError,
  listLocalParties,
  listSubscriptionSplits,
  type SubscriptionSplitDto,
} from "../lib/api.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

export interface SubscriptionItemDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly paymentMethodId: string;
  readonly paymentMethodLabel: string;
  readonly paymentMethodKind: PaymentMethodKind;
  readonly paymentMethodLast4: string | null;
  readonly paymentMethodExpiryMonth: string | null;
  readonly paymentMethodArchivedAt: string | null;
  readonly payee: string;
  readonly label: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly monthlyMinor: string;
  readonly annualMinor: string;
  readonly cadence: SubscriptionCadence;
  readonly anchorDay: number;
  readonly anchorMonth: number | null;
  readonly nextDueOn: string;
  readonly status: SubscriptionStatus;
  readonly source: SubscriptionSource;
  readonly notes: string | null;
  readonly cancelledAt: string | null;
  readonly revision: string;
}

export interface RecurringProposalItemDto {
  readonly key: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly payee: string;
  readonly currency: string;
  readonly amountMinor: string;
  readonly cadence: SubscriptionCadence;
  readonly anchorDay: number;
  readonly anchorMonth: number | null;
  readonly lastOccurredOn: string;
  readonly nextDueOn: string;
  readonly occurrenceCount: number;
  readonly transactionIds: string[];
  readonly suggestedPaymentMethodId: string | null;
}

export interface UpcomingAlertItemDto {
  readonly alertKind: "subscription_renewal" | "card_expiry";
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly subscriptionId: string | null;
  readonly subscriptionLabel: string | null;
  readonly subscriptionCadence: SubscriptionCadence | null;
  readonly paymentMethodId: string | null;
  readonly paymentMethodLabel: string | null;
  readonly paymentMethodLast4: string | null;
  readonly targetDate: string;
  readonly windowDays: 30 | 7 | 1;
  readonly daysUntil: number;
}

export interface PaymentMethodSummaryOption {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly label: string;
  readonly kind: PaymentMethodKind;
  readonly last4: string | null;
  readonly expiryMonth: string | null;
  readonly archivedAt: string | null;
}

export interface CardImpactItemPayload {
  readonly id: string;
  readonly payee: string;
  readonly label: string;
  readonly cadence: SubscriptionCadence;
  readonly nextDueOn: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly baseAmountMinor: string;
  readonly baseMonthlyMinor: string;
  readonly baseAnnualMinor: string;
  readonly baseCurrency: string;
  readonly fxEffectiveDay: string;
  readonly fxSource: string;
}

export interface CardImpactPayload {
  readonly paymentMethod: PaymentMethodSummaryOption;
  readonly baseCurrency: string;
  readonly valuationDate: string;
  readonly fxEffectiveDay: string;
  readonly monthlyMinor: string;
  readonly annualMinor: string;
  readonly activeIds: string[];
  readonly items: CardImpactItemPayload[];
}

export interface SubscriptionsProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view?: View;
  readonly initialMethodId?: string | null;
  readonly subscriptionsCardsEnabled: boolean;
  readonly contractsEnabled?: boolean;
  readonly personalLoansEnabled?: boolean;
  readonly onOpenMethods: () => void;
  readonly onOpenSetup: () => void;
  readonly onTrackAsContract?: (subscriptionId: string) => void;
  readonly onOpenContracts?: () => void;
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
  if (!res.ok) throw new Error("CSRF_FETCH_FAILED");
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) throw new Error("CSRF_MISSING");
  return data.csrfToken;
}

export function Subscriptions({
  locale,
  baseCurrency,
  view = "all",
  initialMethodId = null,
  subscriptionsCardsEnabled,
  contractsEnabled = false,
  personalLoansEnabled = false,
  onOpenMethods,
  onOpenSetup,
  onTrackAsContract,
  onOpenContracts,
}: SubscriptionsProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const fmtLocale = getFormattingLocale(locale);

  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [serverModuleEnabled, setServerModuleEnabled] = React.useState(
    subscriptionsCardsEnabled,
  );
  const [todayDay, setTodayDay] = React.useState("");
  const [subscriptions, setSubscriptions] = React.useState<
    SubscriptionItemDto[]
  >([]);
  const [proposals, setProposals] = React.useState<RecurringProposalItemDto[]>(
    [],
  );
  const [dismissedKeys, setDismissedKeys] = React.useState<Set<string>>(
    () => new Set(),
  );
  const [upcomingAlerts, setUpcomingAlerts] = React.useState<
    UpcomingAlertItemDto[]
  >([]);
  const [methods, setMethods] = React.useState<PaymentMethodSummaryOption[]>(
    [],
  );
  const [statusFilter, setStatusFilter] = React.useState<
    "all" | SubscriptionStatus
  >("all");
  const [linkedContractsBySubId, setLinkedContractsBySubId] = React.useState<
    Readonly<Record<string, { readonly id: string; readonly name: string }>>
  >({});
  const [contractsCanWrite, setContractsCanWrite] = React.useState(false);
  const [canWrite, setCanWrite] = React.useState(true);
  const [splitsBySubId, setSplitsBySubId] = React.useState<
    Readonly<Record<string, SubscriptionSplitDto>>
  >({});
  const [splitsLoadError, setSplitsLoadError] = React.useState(false);
  const [localParties, setLocalParties] = React.useState<
    readonly SplitLocalPartyOption[]
  >([]);
  const [splitModalTarget, setSplitModalTarget] =
    React.useState<SubscriptionItemDto | null>(null);
  const [accruingSubId, setAccruingSubId] = React.useState<string | null>(null);

  const subscriptionSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!subscriptionsCardsEnabled || !serverModuleEnabled || status !== "ready") {
      return [];
    }
    const out: TresoSignalId[] = [];
    if (subscriptions.length === 0) {
      out.push("subscriptions_none_configured");
    }
    if (upcomingAlerts.some((a) => a.alertKind === "subscription_renewal")) {
      out.push("subscriptions_upcoming_renewal");
    }
    if (upcomingAlerts.some((a) => a.alertKind === "card_expiry")) {
      out.push("expired_payment_method");
    }
    return out;
  }, [
    subscriptionsCardsEnabled,
    serverModuleEnabled,
    status,
    subscriptions.length,
    upcomingAlerts,
  ]);

  useTresoScreen({
    screenId: "subscriptions",
    subTab: statusFilter,
    realSignals: subscriptionSignals,
    dataState:
      !subscriptionsCardsEnabled || !serverModuleEnabled ? "disabled" : status,
  });

  React.useEffect(() => {
    if (!contractsEnabled) {
      setLinkedContractsBySubId({});
      setContractsCanWrite(false);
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
          canWrite?: boolean;
          contracts?: Array<{
            id: string;
            name: string;
            subscriptionId: string | null;
          }>;
        };
        const map: Record<string, { id: string; name: string }> = {};
        for (const c of data.contracts ?? []) {
          if (c.subscriptionId && !map[c.subscriptionId]) {
            map[c.subscriptionId] = { id: c.id, name: c.name };
          }
        }
        if (!cancelled) {
          setLinkedContractsBySubId(map);
          setContractsCanWrite(Boolean(data.canWrite));
        }
      } catch {
        // Optional cross-link fetch must never block Subscriptions
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [contractsEnabled, view]);

  // Card-loss impact state
  const [selectedImpactMethodId, setSelectedImpactMethodId] =
    React.useState<string>(initialMethodId ?? "");
  const [impactAsOf, setImpactAsOf] = React.useState("");
  const [impactStatus, setImpactStatus] = React.useState<
    "idle" | "loading" | "ready" | "missing_fx" | "error"
  >("idle");
  const [impactData, setImpactData] = React.useState<CardImpactPayload | null>(
    null,
  );

  // Action feedback
  const [actionBusyId, setActionBusyId] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [toastMessage, setToastMessage] = React.useState<string | null>(null);
  const [cancelConfirmTarget, setCancelConfirmTarget] =
    React.useState<SubscriptionItemDto | null>(null);

  // Create / Confirm / Edit dialog state
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editingSub, setEditingSub] =
    React.useState<SubscriptionItemDto | null>(null);
  const [confirmingProposal, setConfirmingProposal] =
    React.useState<RecurringProposalItemDto | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);

  const [payee, setPayee] = React.useState("");
  const [label, setLabel] = React.useState("");
  const [amountInput, setAmountInput] = React.useState("");
  const [currency, setCurrency] = React.useState(baseCurrency);
  const [cadence, setCadence] = React.useState<SubscriptionCadence>("monthly");
  const [nextDueOn, setNextDueOn] = React.useState("");
  const [anchorDay, setAnchorDay] = React.useState("1");
  const [paymentMethodId, setPaymentMethodId] = React.useState("");
  const [subStatus, setSubStatus] = React.useState<SubscriptionStatus>("active");
  const [notes, setNotes] = React.useState("");

  const effectiveModuleEnabled =
    subscriptionsCardsEnabled && serverModuleEnabled;

  const requestSeqRef = React.useRef(0);
  const abortRef = React.useRef<AbortController | null>(null);
  const impactSeqRef = React.useRef(0);
  const impactAbortRef = React.useRef<AbortController | null>(null);

  const loadAll = React.useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setStatus("loading");
    setActionError(null);
    try {
      const qs = new URLSearchParams({ view }).toString();
      const [
        subsRes,
        suggRes,
        alertsRes,
        methodsRes,
        workspacesRes,
        splitsData,
        partiesData,
      ] = await Promise.all([
        fetch(`/api/v1/subscriptions?${qs}`, {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
        fetch(`/api/v1/subscriptions/suggestions?${qs}`, {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
        fetch(`/api/v1/subscriptions/alerts?${qs}`, {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
        fetch(`/api/v1/payment-methods?${qs}`, {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
        fetch("/api/v1/workspaces", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }).catch(() => null),
        personalLoansEnabled
          ? listSubscriptionSplits(view, controller.signal).then(
              (data) => ({ ok: true as const, data }),
              () => ({ ok: false as const, data: null }),
            )
          : Promise.resolve({ ok: true as const, data: null }),
        personalLoansEnabled
          ? listLocalParties(view, controller.signal).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (seq !== requestSeqRef.current) return;
      if (!subsRes.ok || !suggRes.ok || !alertsRes.ok || !methodsRes.ok) {
        setStatus("error");
        return;
      }

      const subsData = (await subsRes.json()) as {
        day: string;
        moduleEnabled: boolean;
        subscriptions: SubscriptionItemDto[];
      };
      const suggData = (await suggRes.json()) as {
        proposals: RecurringProposalItemDto[];
      };
      const alertsData = (await alertsRes.json()) as {
        upcoming: UpcomingAlertItemDto[];
      };
      const methodsData = (await methodsRes.json()) as {
        paymentMethods: PaymentMethodSummaryOption[];
      };
      let nextCanWrite = true;
      if (workspacesRes?.ok) {
        const wsJson = (await workspacesRes.json().catch(() => null)) as {
          activeWorkspaceId?: string;
          workspaces?: Array<{ id: string; role: string }>;
        } | null;
        if (wsJson && Array.isArray(wsJson.workspaces)) {
          const activeWs =
            wsJson.workspaces.find((w) => w.id === wsJson.activeWorkspaceId) ??
            wsJson.workspaces[0];
          if (activeWs && activeWs.role === "viewer") {
            nextCanWrite = false;
          }
        }
      }
      if (seq !== requestSeqRef.current) return;

      setCanWrite(nextCanWrite);
      if (!personalLoansEnabled) {
        setSplitsLoadError(false);
        setSplitsBySubId({});
      } else if (splitsData.ok && splitsData.data) {
        const map: Record<string, SubscriptionSplitDto> = {};
        for (const sp of splitsData.data.splits) {
          map[sp.subscriptionId] = sp;
        }
        setSplitsLoadError(false);
        setSplitsBySubId(map);
      } else if (!splitsData.ok) {
        // Keep load error distinct from an empty split map so existing rules cannot be silently overwritten.
        setSplitsLoadError(true);
      }
      if (partiesData) {
        setLocalParties(
          partiesData.parties.map((p) => ({
            id: p.id,
            scopeId: p.scopeId,
            alias: p.alias,
          })),
        );
      } else {
        setLocalParties([]);
      }
      setServerModuleEnabled(subsData.moduleEnabled);
      setTodayDay(subsData.day);
      setSubscriptions(subsData.subscriptions);
      setProposals(suggData.proposals);
      setUpcomingAlerts(alertsData.upcoming);
      setMethods(methodsData.paymentMethods);
      setImpactAsOf((prev) => prev || subsData.day);
      setSelectedImpactMethodId((prev) => {
        if (
          prev &&
          methodsData.paymentMethods.some((m) => m.id === prev)
        ) {
          return prev;
        }
        if (
          initialMethodId &&
          methodsData.paymentMethods.some((m) => m.id === initialMethodId)
        ) {
          return initialMethodId;
        }
        return methodsData.paymentMethods[0]?.id ?? "";
      });
      setStatus("ready");
    } catch (err) {
      if (
        seq !== requestSeqRef.current ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      setStatus("error");
    }
  }, [view, initialMethodId, personalLoansEnabled]);

  React.useEffect(() => {
    setSubscriptions([]);
    setProposals([]);
    setUpcomingAlerts([]);
    setImpactData(null);
  }, [view]);

  React.useEffect(() => {
    void loadAll();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadAll]);

  const loadImpact = React.useCallback(
    async (methodId: string, asOfDate: string) => {
      if (!methodId) {
        setImpactStatus("idle");
        setImpactData(null);
        return;
      }
      impactAbortRef.current?.abort();
      const controller = new AbortController();
      impactAbortRef.current = controller;
      const seq = ++impactSeqRef.current;

      setImpactStatus("loading");
      try {
        const qs = asOfDate
          ? `?${new URLSearchParams({ asOf: asOfDate }).toString()}`
          : "";
        const res = await fetch(`/api/v1/payment-methods/${methodId}/impact${qs}`, {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        });
        if (seq !== impactSeqRef.current) return;
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as {
            code?: string;
          };
          setImpactData(null);
          setImpactStatus(
            errBody.code === "MISSING_FIX" ? "missing_fx" : "error",
          );
          return;
        }
        const data = (await res.json()) as CardImpactPayload;
        if (seq !== impactSeqRef.current) return;
        setImpactData(data);
        setImpactStatus("ready");
      } catch (err) {
        if (
          seq !== impactSeqRef.current ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        setImpactStatus("error");
      }
    },
    [],
  );

  React.useEffect(() => {
    if (status === "ready" && selectedImpactMethodId) {
      void loadImpact(selectedImpactMethodId, impactAsOf);
    }
    return () => {
      impactAbortRef.current?.abort();
    };
  }, [status, selectedImpactMethodId, impactAsOf, loadImpact, subscriptions]);

  const activeMethods = React.useMemo(
    () => methods.filter((m) => m.archivedAt === null),
    [methods],
  );

  const selectableMethods = React.useMemo(() => {
    if (editingSub) {
      return activeMethods.filter((m) => m.scopeId === editingSub.scopeId);
    }
    if (confirmingProposal) {
      return activeMethods.filter(
        (m) => m.scopeId === confirmingProposal.scopeId,
      );
    }
    return activeMethods;
  }, [activeMethods, editingSub, confirmingProposal]);

  const translateApiError = React.useCallback(
    (code: string | undefined): string => {
      switch (code) {
        case "CARD_SECRET_FORBIDDEN":
          return t("subscriptions.errors.cardSecretForbidden");
        case "PAYMENT_METHOD_ARCHIVED":
          return t("subscriptions.errors.methodArchived");
        case "SCOPE_MISMATCH":
          return t("subscriptions.errors.scopeMismatch");
        case "MODULE_DISABLED":
          return t("subscriptions.errors.moduleDisabled");
        case "REVISION_CONFLICT":
          return t("subscriptions.errors.revisionConflict");
        case "FORBIDDEN":
          return t("subscriptions.errors.forbidden");
        case "INVALID_AMOUNT":
        case "INVALID_MONEY_FORMAT":
        case "EXCESS_FRACTION_DIGITS":
          return t("subscriptions.errors.invalidAmount");
        default:
          return t("subscriptions.errors.generic");
      }
    },
    [t],
  );

  const openCreateDialog = () => {
    const defaultMethod = activeMethods[0] ?? null;
    const defaultDate = todayDay || new Date().toISOString().slice(0, 10);
    setEditingSub(null);
    setConfirmingProposal(null);
    setPayee("");
    setLabel("");
    setAmountInput("");
    setCurrency(baseCurrency);
    setCadence("monthly");
    setNextDueOn(defaultDate);
    setAnchorDay(String(Number.parseInt(defaultDate.slice(8, 10), 10) || 1));
    setPaymentMethodId(defaultMethod?.id ?? "");
    setSubStatus("active");
    setNotes("");
    setFormError(null);
    setDialogOpen(true);
  };

  const openConfirmProposalDialog = (proposal: RecurringProposalItemDto) => {
    const sameScopeMethods = activeMethods.filter(
      (m) => m.scopeId === proposal.scopeId,
    );
    const preferred =
      sameScopeMethods.find((m) => m.id === proposal.suggestedPaymentMethodId) ??
      sameScopeMethods[0] ??
      null;
    setEditingSub(null);
    setConfirmingProposal(proposal);
    setPayee(proposal.payee);
    setLabel(proposal.payee.slice(0, 120));
    setAmountInput(
      formatMinorDecimal(BigInt(proposal.amountMinor), proposal.currency),
    );
    setCurrency(proposal.currency);
    setCadence(proposal.cadence);
    setNextDueOn(proposal.nextDueOn);
    setAnchorDay(String(proposal.anchorDay));
    setPaymentMethodId(preferred?.id ?? "");
    setSubStatus("active");
    setNotes("");
    setFormError(null);
    setDialogOpen(true);
  };

  const openEditDialog = (sub: SubscriptionItemDto) => {
    setEditingSub(sub);
    setConfirmingProposal(null);
    setPayee(sub.payee);
    setLabel(sub.label);
    setAmountInput(formatMinorDecimal(BigInt(sub.amountMinor), sub.currency));
    setCurrency(sub.currency);
    setCadence(sub.cadence);
    setNextDueOn(sub.nextDueOn);
    setAnchorDay(String(sub.anchorDay));
    setPaymentMethodId(sub.paymentMethodId);
    setSubStatus(sub.status);
    setNotes(sub.notes ?? "");
    setFormError(null);
    setDialogOpen(true);
  };

  const handleSave = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);

    const trimmedPayee = payee.trim();
    const trimmedLabel = (label.trim() || trimmedPayee).slice(0, 120);
    const trimmedNotes = notes.trim();
    if (!trimmedPayee || !amountInput.trim() || !nextDueOn || !paymentMethodId) {
      setFormError(t("subscriptions.errors.required"));
      return;
    }

    try {
      assertNoCardSecretsInText(trimmedPayee, "payee");
      assertNoCardSecretsInText(trimmedLabel, "label");
      if (trimmedNotes) assertNoCardSecretsInText(trimmedNotes, "notes");

      const parsedMinor = minor(amountInput.trim(), currency);
      if (parsedMinor <= 0n) {
        setFormError(t("subscriptions.errors.invalidAmount"));
        return;
      }

      const parsedAnchorDay = Number.parseInt(anchorDay, 10);
      if (
        !Number.isInteger(parsedAnchorDay) ||
        parsedAnchorDay < 1 ||
        parsedAnchorDay > 31
      ) {
        setFormError(t("subscriptions.errors.required"));
        return;
      }

      setSubmitting(true);
      const csrfToken = await fetchCsrfToken();

      const endpoint = editingSub
        ? `/api/v1/subscriptions/${editingSub.id}`
        : "/api/v1/subscriptions";
      const method = editingSub ? "PATCH" : "POST";

      const payload = editingSub
        ? {
            revision: editingSub.revision,
            paymentMethodId,
            payee: trimmedPayee,
            label: trimmedLabel,
            amountMinor: parsedMinor.toString(10),
            currency,
            cadence,
            anchorDay: parsedAnchorDay,
            anchorMonth:
              cadence === "yearly"
                ? Number.parseInt(nextDueOn.slice(5, 7), 10)
                : null,
            nextDueOn,
            status: subStatus,
            notes: trimmedNotes || null,
          }
        : {
            paymentMethodId,
            payee: trimmedPayee,
            label: trimmedLabel,
            amountMinor: parsedMinor.toString(10),
            currency,
            cadence,
            anchorDay: parsedAnchorDay,
            anchorMonth:
              cadence === "yearly"
                ? Number.parseInt(nextDueOn.slice(5, 7), 10)
                : null,
            nextDueOn,
            status: subStatus === "paused" ? "paused" : "active",
            source: confirmingProposal ? "detected" : "manual",
            notes: trimmedNotes || null,
          };

      const res = await fetch(endpoint, {
        method,
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("sub-save"),
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setFormError(translateApiError(errBody.code));
        return;
      }

      const transitionedToCancelled =
        Boolean(editingSub) &&
        editingSub!.status !== "cancelled" &&
        subStatus === "cancelled";
      setDialogOpen(false);
      setToastMessage(
        transitionedToCancelled
          ? t("subscriptions.cancelledToast")
          : editingSub
            ? t("subscriptions.updatedToast")
            : t("subscriptions.createdToast"),
      );
      await loadAll();
    } catch (err) {
      if (err instanceof ValidationError) {
        setFormError(translateApiError(err.code));
      } else {
        setFormError(t("subscriptions.errors.generic"));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelSubscription = async (sub: SubscriptionItemDto) => {
    setActionBusyId(sub.id);
    setActionError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/subscriptions/${sub.id}/cancel`, {
        method: "POST",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("sub-cancel"),
        },
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setActionError(translateApiError(errBody.code));
        return;
      }
      setCancelConfirmTarget(null);
      setToastMessage(t("subscriptions.cancelledToast"));
      await loadAll();
    } catch {
      setActionError(t("subscriptions.errors.generic"));
    } finally {
      setActionBusyId(null);
    }
  };

  const translateSplitAccrualError = React.useCallback(
    (code: string | undefined): string => {
      switch (code) {
        case "MODULE_DISABLED":
          return t("subscriptions.split.errors.moduleDisabled");
        case "FORBIDDEN":
        case "FORBIDDEN_ROLE":
          return t("subscriptions.errors.forbidden");
        case "SCOPE_MISMATCH":
          return t("subscriptions.errors.scopeMismatch");
        case "REVISION_CONFLICT":
          return t("subscriptions.errors.revisionConflict");
        default:
          return t("subscriptions.split.errors.generic");
      }
    },
    [t],
  );

  const handleAccrueSplitPeriod = async (sub: SubscriptionItemDto) => {
    if (!canWrite) return;
    setAccruingSubId(sub.id);
    setActionError(null);
    setToastMessage(null);
    try {
      const res = await accrueSubscriptionSplit(sub.id, {
        periodKey: sub.nextDueOn,
        occurredOn: sub.nextDueOn,
      });
      setToastMessage(
        res.alreadyAccrued
          ? t("subscriptions.split.alreadyAccruedToast", {
              period: res.accrual.periodKey,
            })
          : t("subscriptions.split.accruedToast", {
              period: res.accrual.periodKey,
              count: res.claims.length,
            }),
      );
      await loadAll();
    } catch (err) {
      if (err instanceof ApiClientError) {
        setActionError(translateSplitAccrualError(err.code));
      } else {
        setActionError(t("subscriptions.split.errors.generic"));
      }
    } finally {
      setAccruingSubId(null);
    }
  };

  const visibleProposals = proposals.filter((p) => !dismissedKeys.has(p.key));
  const activeSubsCount = subscriptions.filter(
    (s) => s.status === "active",
  ).length;
  const filteredSubscriptions =
    statusFilter === "all"
      ? subscriptions
      : subscriptions.filter((s) => s.status === statusFilter);

  return (
    <section
      data-testid="subscriptions-page"
      className="mx-auto w-full max-w-6xl space-y-6"
    >
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight">
            {t("subscriptions.title")}
          </h1>
          <p className="tr-muted text-sm">{t("subscriptions.description")}</p>
        </div>

        <Button
          type="button"
          variant="primary"
          size="md"
          data-testid="subscriptions-add-btn"
          disabled={
            !canWrite || !effectiveModuleEnabled || activeMethods.length === 0
          }
          onClick={openCreateDialog}
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span>{t("subscriptions.addButton")}</span>
        </Button>
      </div>

      {/* Disabled module callout */}
      {!effectiveModuleEnabled ? (
        <Card
          data-testid="subscriptions-module-disabled"
          className="border-[var(--tr-warn)] bg-[var(--tr-warn-soft)]"
        >
          <CardContent className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <ShieldAlert
                className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tr-warn-fg)]"
                aria-hidden="true"
              />
              <div className="space-y-0.5">
                <p className="text-sm font-semibold text-[var(--tr-warn-fg)]">
                  {t("subscriptions.disabledTitle")}
                </p>
                <p className="text-xs text-[var(--tr-warn-fg)]">
                  {t("subscriptions.disabledDescription")}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={onOpenSetup}
            >
              {t("subscriptions.enableModuleAction")}
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {toastMessage ? (
        <div
          role="status"
          aria-live="polite"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-success)] bg-[var(--tr-success-soft)] px-4 py-2.5 text-sm text-[var(--tr-success-fg)]"
        >
          {toastMessage}
        </div>
      ) : null}

      {actionError ? (
        <div
          role="alert"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-2.5 text-sm text-[var(--tr-danger-fg)]"
        >
          {actionError}
        </div>
      ) : null}

      {/* Summary strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>{t("subscriptions.summaryActive")}</CardDescription>
            <p className="tr-balance-kpi mt-1 text-2xl tabular-nums">
              {activeSubsCount}
            </p>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>
              {t("subscriptions.summaryProposals")}
            </CardDescription>
            <p className="tr-balance-kpi mt-1 text-2xl tabular-nums">
              {visibleProposals.length}
            </p>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>{t("subscriptions.summaryAlerts")}</CardDescription>
            <p className="tr-balance-kpi mt-1 text-2xl tabular-nums">
              {upcomingAlerts.length}
            </p>
          </CardHeader>
        </Card>
      </div>

      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="subscriptions-loading-state"
          title={t("subscriptions.loadingTitle")}
          description={t("subscriptions.loadingDescription")}
        />
      ) : status === "error" ? (
        <StatePanel
          state="error"
          testId="subscriptions-error-state"
          title={t("subscriptions.errorTitle")}
          description={t("subscriptions.errorDescription")}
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
      ) : (
        <>
          {personalLoansEnabled && splitsLoadError ? (
            <div
              role="alert"
              data-testid="subscriptions-splits-load-error"
              className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3 py-2 text-xs text-[var(--tr-warn-fg)]"
            >
              <span>{t("subscriptions.split.errors.loadFailed")}</span>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void loadAll()}
              >
                {t("common.retry")}
              </Button>
            </div>
          ) : null}

          {/* Detected Recurring Proposals (proposal-only) */}
          {visibleProposals.length > 0 ? (
            <Card data-testid="subscriptions-proposals-card">
              <CardHeader className="pb-3">
                <div className="flex items-center gap-2">
                  <Sparkles
                    className="h-4 w-4 text-[var(--tr-accent)]"
                    aria-hidden="true"
                  />
                  <CardTitle className="text-base">
                    {t("subscriptions.proposalsTitle")}
                  </CardTitle>
                </div>
                <CardDescription>
                  {t("subscriptions.proposalsDescription")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {visibleProposals.map((prop) => (
                  <div
                    key={prop.key}
                    data-testid="subscription-proposal-item"
                    className="flex flex-col gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate font-semibold text-sm">
                          {prop.payee}
                        </span>
                        <Badge variant="default">
                          {t(`subscriptions.cadences.${prop.cadence}`)}
                        </Badge>
                        <MoneyAmount className="font-mono text-sm font-semibold tabular-nums">
                          {formatMoney(
                            {
                              minor: BigInt(prop.amountMinor),
                              currency: prop.currency,
                            },
                            fmtLocale,
                          )}
                        </MoneyAmount>
                      </div>
                      <div className="tr-muted flex flex-wrap gap-3 text-xs">
                        <span>
                          {t("subscriptions.proposalOccurrences", {
                            count: prop.occurrenceCount,
                            date: prop.lastOccurredOn,
                          })}
                        </span>
                        <span>
                          {t("subscriptions.proposalNextDue", {
                            date: prop.nextDueOn,
                            day: prop.anchorDay,
                          })}
                        </span>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        data-testid="proposal-confirm-btn"
                        disabled={
                          !canWrite ||
                          !effectiveModuleEnabled ||
                          !activeMethods.some((m) => m.scopeId === prop.scopeId)
                        }
                        onClick={() => openConfirmProposalDialog(prop)}
                      >
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("subscriptions.confirmProposal")}</span>
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="proposal-dismiss-btn"
                        onClick={() =>
                          setDismissedKeys((prev) => new Set(prev).add(prop.key))
                        }
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("subscriptions.dismissProposal")}</span>
                      </Button>
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          ) : null}

          {/* Two-column layout: Card-Loss Impact + Alerts */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {/* Card-Loss Impact Panel */}
            <Card data-testid="card-loss-impact-panel">
              <CardHeader className="pb-3">
                <div className="flex items-center gap-2">
                  <ShieldAlert
                    className="h-4 w-4 text-[var(--tr-accent)]"
                    aria-hidden="true"
                  />
                  <CardTitle className="text-base">
                    {t("subscriptions.impactTitle")}
                  </CardTitle>
                </div>
                <CardDescription>
                  {t("subscriptions.impactDescription")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {methods.length === 0 ? (
                  <p className="tr-muted text-xs">
                    {t("subscriptions.noMethodsDescription")}
                  </p>
                ) : (
                  <>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label
                          htmlFor="impact-method"
                          className="text-xs font-medium"
                        >
                          {t("subscriptions.impactSelectCard")}
                        </label>
                        <Select
                          value={selectedImpactMethodId}
                          onValueChange={setSelectedImpactMethodId}
                        >
                          <SelectTrigger
                            id="impact-method"
                            data-testid="impact-method-select"
                          >
                            <SelectValue
                              placeholder={t("subscriptions.impactSelectCard")}
                            />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              {methods.map((m) => (
                                <SelectItem key={m.id} value={m.id}>
                                  {m.label}
                                  {m.last4 ? ` •••• ${m.last4}` : ""}
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="space-y-1">
                        <label
                          htmlFor="impact-as-of"
                          className="text-xs font-medium"
                        >
                          {t("subscriptions.impactAsOfLabel")}
                        </label>
                        <input
                          id="impact-as-of"
                          type="date"
                          className={INPUT_CLASS}
                          value={impactAsOf}
                          onChange={(e) => setImpactAsOf(e.target.value)}
                        />
                      </div>
                    </div>

                    {impactStatus === "missing_fx" ? (
                      <div
                        role="alert"
                        className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3 py-2 text-xs text-[var(--tr-warn-fg)]"
                      >
                        {t("subscriptions.impactMissingFx", {
                          date: impactAsOf || todayDay,
                        })}
                      </div>
                    ) : impactStatus === "error" ? (
                      <div
                        role="alert"
                        className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs text-[var(--tr-danger-fg)]"
                      >
                        {t("subscriptions.impactLoadError")}
                      </div>
                    ) : impactData ? (
                      <div className="space-y-3">
                        <div className="grid grid-cols-2 gap-3">
                          <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
                            <p className="tr-muted text-[11px]">
                              {t("subscriptions.impactMonthlyTotal")}
                            </p>
                            <MoneyAmount
                              as="p"
                              data-testid="impact-monthly-total"
                              className="mt-0.5 text-lg font-bold tabular-nums"
                            >
                              {formatMoney(
                                {
                                  minor: BigInt(impactData.monthlyMinor),
                                  currency: impactData.baseCurrency,
                                },
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          </div>
                          <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
                            <p className="tr-muted text-[11px]">
                              {t("subscriptions.impactAnnualTotal")}
                            </p>
                            <MoneyAmount
                              as="p"
                              data-testid="impact-annual-total"
                              className="mt-0.5 text-lg font-bold tabular-nums"
                            >
                              {formatMoney(
                                {
                                  minor: BigInt(impactData.annualMinor),
                                  currency: impactData.baseCurrency,
                                },
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-2">
                          <Badge variant="default">
                            {t("subscriptions.impactValuationBadge", {
                              date: impactData.valuationDate,
                            })}
                          </Badge>
                          <Badge variant="default">
                            {t("subscriptions.impactFxBadge", {
                              date: impactData.fxEffectiveDay,
                            })}
                          </Badge>
                        </div>

                        {impactData.items.length === 0 ? (
                          <p className="tr-muted text-xs">
                            {t("subscriptions.impactEmpty")}
                          </p>
                        ) : (
                          <ul className="divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
                            {impactData.items.map((item) => (
                              <li
                                key={item.id}
                                className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                              >
                                <div className="min-w-0">
                                  <p className="truncate font-medium">
                                    {item.label}
                                  </p>
                                  <p className="tr-muted text-[11px]">
                                    {t(`subscriptions.cadences.${item.cadence}`)}{" "}
                                    · {item.nextDueOn}
                                  </p>
                                </div>
                                <div className="shrink-0 text-right tabular-nums">
                                  <p className="font-semibold">
                                    {t("subscriptions.monthlyEq", {
                                      amount: privacyMasked
                                        ? PRIVACY_MASK_TEXT
                                        : formatMoney(
                                            {
                                              minor: BigInt(item.baseMonthlyMinor),
                                              currency: item.baseCurrency,
                                            },
                                            fmtLocale,
                                          ),
                                    })}
                                  </p>
                                  {item.currency !== item.baseCurrency ? (
                                    <MoneyAmount as="p" className="tr-muted text-[11px]">
                                      {formatMoney(
                                        {
                                          minor: BigInt(item.amountMinor),
                                          currency: item.currency,
                                        },
                                        fmtLocale,
                                      )}
                                    </MoneyAmount>
                                  ) : null}
                                </div>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ) : null}
                  </>
                )}
              </CardContent>
            </Card>

            {/* Alerts Panel */}
            <Card data-testid="subscriptions-alerts-panel">
              <CardHeader className="pb-3">
                <div className="flex items-center gap-2">
                  <Bell
                    className="h-4 w-4 text-[var(--tr-accent)]"
                    aria-hidden="true"
                  />
                  <CardTitle className="text-base">
                    {t("subscriptions.alertsTitle")}
                  </CardTitle>
                </div>
                <CardDescription>
                  {t("subscriptions.alertsDescription")}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {upcomingAlerts.length === 0 ? (
                  <p className="tr-muted text-xs">
                    {t("subscriptions.alertsEmpty")}
                  </p>
                ) : (
                  <ul className="space-y-2.5">
                    {upcomingAlerts.map((alert) => {
                      const key = `${alert.alertKind}-${alert.subscriptionId ?? alert.paymentMethodId}-${alert.targetDate}-${alert.windowDays}`;
                      return (
                        <li
                          key={key}
                          data-testid="subscription-alert-item"
                          className="flex items-start justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
                        >
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge
                                variant={
                                  alert.windowDays === 1 ? "danger" : "warn"
                                }
                              >
                                {alert.alertKind === "card_expiry"
                                  ? t("subscriptions.alertCardExpiry")
                                  : t("subscriptions.alertRenewal")}
                              </Badge>
                              <span className="truncate font-semibold">
                                {alert.alertKind === "card_expiry"
                                  ? `${alert.paymentMethodLabel ?? ""}${alert.paymentMethodLast4 ? ` •••• ${alert.paymentMethodLast4}` : ""}`
                                  : alert.subscriptionLabel ?? ""}
                              </span>
                            </div>
                            <p className="tr-muted">
                              {alert.daysUntil === 0
                                ? t("subscriptions.alertDueToday", {
                                    date: alert.targetDate,
                                  })
                                : t("subscriptions.alertDaysUntil", {
                                    days: alert.daysUntil,
                                    date: alert.targetDate,
                                  })}
                            </p>
                          </div>
                          <Badge variant="default" className="shrink-0">
                            {t("subscriptions.alertWindowBadge", {
                              days: alert.windowDays,
                            })}
                          </Badge>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Subscriptions List */}
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              {(["all", "active", "paused", "cancelled"] as const).map((st) => (
                <Button
                  key={st}
                  type="button"
                  size="sm"
                  variant={statusFilter === st ? "primary" : "ghost"}
                  onClick={() => setStatusFilter(st)}
                >
                  {st === "all"
                    ? t("subscriptions.filterAll")
                    : t(`subscriptions.statuses.${st}`)}
                </Button>
              ))}
            </div>

            {activeMethods.length === 0 && subscriptions.length === 0 ? (
              <StatePanel
                state="empty"
                testId="subscriptions-no-methods-state"
                title={t("subscriptions.noMethodsTitle")}
                description={t("subscriptions.noMethodsDescription")}
                action={
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={onOpenMethods}
                  >
                    {t("subscriptions.openMethodsAction")}
                  </Button>
                }
              />
            ) : filteredSubscriptions.length === 0 ? (
              <StatePanel
                state="empty"
                testId="subscriptions-empty-state"
                title={t("subscriptions.emptyTitle")}
                description={t("subscriptions.emptyDescription")}
                action={
                  effectiveModuleEnabled && activeMethods.length > 0 ? (
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      onClick={openCreateDialog}
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      <span>{t("subscriptions.addButton")}</span>
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {filteredSubscriptions.map((sub) => (
                  <Card
                    key={sub.id}
                    data-testid="subscription-card"
                    className={
                      sub.status === "cancelled" ? "opacity-75" : undefined
                    }
                  >
                    <CardHeader className="pb-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]">
                            <Repeat className="h-4 w-4" aria-hidden="true" />
                          </div>
                          <div className="min-w-0">
                            <CardTitle className="truncate text-base">
                              {sub.label}
                            </CardTitle>
                            <CardDescription className="truncate text-xs">
                              {sub.payee}
                            </CardDescription>
                          </div>
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                          <Badge
                            variant={
                              sub.status === "active"
                                ? "accent"
                                : sub.status === "paused"
                                  ? "warn"
                                  : "default"
                            }
                          >
                            {t(`subscriptions.statuses.${sub.status}`)}
                          </Badge>
                          <Badge variant="default">
                            {t(`subscriptions.cadences.${sub.cadence}`)}
                          </Badge>
                        </div>
                      </div>
                    </CardHeader>

                    <CardContent className="space-y-3 text-xs">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <MoneyAmount className="text-lg font-bold tabular-nums">
                          {formatMoney(
                            {
                              minor: BigInt(sub.amountMinor),
                              currency: sub.currency,
                            },
                            fmtLocale,
                          )}
                        </MoneyAmount>
                        <span className="tr-muted tabular-nums">
                          {t("subscriptions.monthlyEq", {
                            amount: privacyMasked
                              ? PRIVACY_MASK_TEXT
                              : formatMoney(
                                  {
                                    minor: BigInt(sub.monthlyMinor),
                                    currency: sub.currency,
                                  },
                                  fmtLocale,
                                ),
                          })}{" "}
                          ·{" "}
                          {t("subscriptions.annualEq", {
                            amount: privacyMasked
                              ? PRIVACY_MASK_TEXT
                              : formatMoney(
                                  {
                                    minor: BigInt(sub.annualMinor),
                                    currency: sub.currency,
                                  },
                                  fmtLocale,
                                ),
                          })}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <Badge
                          variant="default"
                          className="inline-flex items-center gap-1"
                        >
                          <CreditCard className="h-3 w-3" aria-hidden="true" />
                          <span>
                            {sub.paymentMethodLabel}
                            {sub.paymentMethodLast4
                              ? ` •••• ${sub.paymentMethodLast4}`
                              : ""}
                          </span>
                        </Badge>
                        <Badge
                          variant="default"
                          className="inline-flex items-center gap-1"
                        >
                          {sub.visibility === "private" ? (
                            <Lock className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            <Users className="h-3 w-3" aria-hidden="true" />
                          )}
                          <span>
                            {sub.visibility === "private"
                              ? t("methods.scopePrivate")
                              : t("methods.scopeShared")}
                          </span>
                        </Badge>
                        {sub.source === "detected" ? (
                          <Badge variant="default">
                            {t("subscriptions.sourceDetected")}
                          </Badge>
                        ) : null}
                        {contractsEnabled && linkedContractsBySubId[sub.id] ? (
                          <Badge variant="accent">
                            {t("contracts.crossLinks.linkedContract", {
                              name: linkedContractsBySubId[sub.id]!.name,
                              defaultValue:
                                linkedContractsBySubId[sub.id]!.name,
                            })}
                          </Badge>
                        ) : null}
                        {personalLoansEnabled && splitsBySubId[sub.id] ? (
                          <Badge
                            variant={
                              splitsBySubId[sub.id]!.enabled
                                ? "accent"
                                : "default"
                            }
                            data-testid={`subscription-split-badge-${sub.id}`}
                            className="inline-flex items-center gap-1"
                          >
                            <Users className="h-3 w-3" aria-hidden="true" />
                            <span>
                              {t("subscriptions.split.activeBadge", {
                                count:
                                  splitsBySubId[sub.id]!.participants.length +
                                  (splitsBySubId[sub.id]!.ownerIncluded
                                    ? 1
                                    : 0),
                              })}
                            </span>
                          </Badge>
                        ) : null}
                      </div>

                      {personalLoansEnabled && splitsBySubId[sub.id] ? (
                        <div className="tr-muted flex flex-wrap items-center gap-3 text-[11px] tabular-nums">
                          <span>
                            {t("subscriptions.split.ownShareInline", {
                              amount: privacyMasked
                                ? PRIVACY_MASK_TEXT
                                : formatMoney(
                                    {
                                      minor: BigInt(
                                        splitsBySubId[sub.id]!.ownMinor,
                                      ),
                                      currency:
                                        splitsBySubId[sub.id]!.currency,
                                    },
                                    fmtLocale,
                                  ),
                            })}
                          </span>
                          <span>
                            {t("subscriptions.split.receivableInline", {
                              amount: privacyMasked
                                ? PRIVACY_MASK_TEXT
                                : formatMoney(
                                    {
                                      minor: BigInt(
                                        splitsBySubId[sub.id]!.receivableMinor,
                                      ),
                                      currency:
                                        splitsBySubId[sub.id]!.currency,
                                    },
                                    fmtLocale,
                                  ),
                            })}
                          </span>
                        </div>
                      ) : null}

                      <div className="tr-muted flex items-center gap-1.5">
                        <CalendarClock
                          className="h-3.5 w-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span>
                          {t("subscriptions.nextDueLabel", {
                            date: sub.nextDueOn,
                            day: sub.anchorDay,
                          })}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--tr-border)] pt-3">
                        {personalLoansEnabled &&
                        effectiveModuleEnabled &&
                        canWrite &&
                        sub.status !== "cancelled" ? (
                          <>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              data-testid={`subscription-split-btn-${sub.id}`}
                              onClick={() => setSplitModalTarget(sub)}
                            >
                              <Users
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                              <span>
                                {splitsBySubId[sub.id]
                                  ? t("subscriptions.split.editSplitButton")
                                  : t("subscriptions.split.splitCostButton")}
                              </span>
                            </Button>
                            {splitsBySubId[sub.id]?.enabled ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                data-testid={`subscription-accrue-btn-${sub.id}`}
                                disabled={accruingSubId === sub.id}
                                onClick={() =>
                                  void handleAccrueSplitPeriod(sub)
                                }
                              >
                                <CalendarPlus
                                  className="h-3.5 w-3.5"
                                  aria-hidden="true"
                                />
                                <span>
                                  {accruingSubId === sub.id
                                    ? t("common.saving")
                                    : t("subscriptions.split.accrueNowButton")}
                                </span>
                              </Button>
                            ) : null}
                          </>
                        ) : null}
                        {contractsEnabled ? (
                          linkedContractsBySubId[sub.id] && onOpenContracts ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              data-testid={`subscription-open-contract-${sub.id}`}
                              onClick={onOpenContracts}
                            >
                              <CalendarClock
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                              <span>
                                {t("contracts.crossLinks.openContracts", {
                                  defaultValue: t("modules.contracts.title"),
                                })}
                              </span>
                            </Button>
                          ) : contractsCanWrite &&
                            sub.status !== "cancelled" &&
                            onTrackAsContract ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              data-testid={`subscription-track-contract-${sub.id}`}
                              onClick={() => onTrackAsContract(sub.id)}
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
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={!canWrite || !effectiveModuleEnabled}
                          onClick={() => openEditDialog(sub)}
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t("subscriptions.editReassignButton")}</span>
                        </Button>
                        {sub.status !== "cancelled" && canWrite ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            data-testid={`subscription-cancel-${sub.id}`}
                            disabled={actionBusyId === sub.id}
                            onClick={() => setCancelConfirmTarget(sub)}
                          >
                            <XCircle
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            <span>{t("subscriptions.cancelButton")}</span>
                          </Button>
                        ) : null}
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {/* Create / Confirm / Edit Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editingSub
                ? t("subscriptions.dialogEditTitle")
                : confirmingProposal
                  ? t("subscriptions.dialogConfirmTitle")
                  : t("subscriptions.dialogCreateTitle")}
            </DialogTitle>
            <DialogDescription>
              {t("subscriptions.dialogDescription")}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSave} className="space-y-4">
            {formError ? (
              <div
                role="alert"
                data-testid="subscriptions-form-error"
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs text-[var(--tr-danger-fg)]"
              >
                {formError}
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="sub-payee" className="text-xs font-medium">
                  {t("subscriptions.fieldPayee")}
                </label>
                <input
                  id="sub-payee"
                  type="text"
                  maxLength={240}
                  autoComplete="off"
                  className={INPUT_CLASS}
                  value={payee}
                  onChange={(e) => setPayee(e.target.value)}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="sub-label" className="text-xs font-medium">
                  {t("subscriptions.fieldLabel")}
                </label>
                <input
                  id="sub-label"
                  type="text"
                  maxLength={120}
                  autoComplete="off"
                  className={INPUT_CLASS}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <label htmlFor="sub-amount" className="text-xs font-medium">
                  {t("subscriptions.fieldAmount")}
                </label>
                <input
                  id="sub-amount"
                  type="text"
                  inputMode="decimal"
                  className={`${INPUT_CLASS} font-mono tabular-nums`}
                  placeholder="49.99"
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="sub-currency" className="text-xs font-medium">
                  {t("subscriptions.fieldCurrency")}
                </label>
                <Select value={currency} onValueChange={setCurrency}>
                  <SelectTrigger id="sub-currency">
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

              <div className="space-y-1.5">
                <label htmlFor="sub-cadence" className="text-xs font-medium">
                  {t("subscriptions.fieldCadence")}
                </label>
                <Select
                  value={cadence}
                  onValueChange={(v) => setCadence(v as SubscriptionCadence)}
                >
                  <SelectTrigger id="sub-cadence">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {SUBSCRIPTION_CADENCES.map((c) => (
                        <SelectItem key={c} value={c}>
                          {t(`subscriptions.cadences.${c}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="sub-next-due" className="text-xs font-medium">
                  {t("subscriptions.fieldNextDueOn")}
                </label>
                <input
                  id="sub-next-due"
                  type="date"
                  className={INPUT_CLASS}
                  value={nextDueOn}
                  onChange={(e) => setNextDueOn(e.target.value)}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="sub-anchor-day" className="text-xs font-medium">
                  {t("subscriptions.fieldAnchorDay")}
                </label>
                <input
                  id="sub-anchor-day"
                  type="number"
                  min={1}
                  max={31}
                  className={`${INPUT_CLASS} tabular-nums`}
                  value={anchorDay}
                  onChange={(e) => setAnchorDay(e.target.value)}
                  required
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="sub-method" className="text-xs font-medium">
                {t("subscriptions.fieldPaymentMethod")}
              </label>
              <Select value={paymentMethodId} onValueChange={setPaymentMethodId}>
                <SelectTrigger id="sub-method" data-testid="sub-method-select">
                  <SelectValue placeholder={t("subscriptions.selectMethod")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {selectableMethods.map((m) => (
                      <SelectItem key={m.id} value={m.id}>
                        {m.label}
                        {m.last4 ? ` •••• ${m.last4}` : ""} ·{" "}
                        {m.visibility === "private"
                          ? t("methods.scopePrivate")
                          : t("methods.scopeShared")}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            {editingSub ? (
              <div className="space-y-1.5">
                <label htmlFor="sub-status" className="text-xs font-medium">
                  {t("subscriptions.fieldStatus")}
                </label>
                <Select
                  value={subStatus}
                  onValueChange={(v) => setSubStatus(v as SubscriptionStatus)}
                >
                  <SelectTrigger id="sub-status">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {(["active", "paused", "cancelled"] as const).map((s) => (
                        <SelectItem key={s} value={s}>
                          {t(`subscriptions.statuses.${s}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                {subStatus === "cancelled" &&
                editingSub.status !== "cancelled" ? (
                  <p
                    role="alert"
                    data-testid="subscription-edit-cancel-warning"
                    className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3 py-2 text-xs font-medium text-[var(--tr-warn-fg)]"
                  >
                    {t("subscriptions.cancelDialog.providerWarning")}
                  </p>
                ) : null}
              </div>
            ) : null}

            <div className="space-y-1.5">
              <label htmlFor="sub-notes" className="text-xs font-medium">
                {t("subscriptions.fieldNotes")}
              </label>
              <input
                id="sub-notes"
                type="text"
                maxLength={500}
                autoComplete="off"
                className={INPUT_CLASS}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>

            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="ghost" size="md">
                  {t("common.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="md"
                data-testid="subscriptions-submit-btn"
                disabled={submitting}
              >
                {submitting ? t("common.saving") : t("common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Mark-as-Cancelled Confirmation Dialog (clarifies provider contract is NOT cancelled) */}
      <Dialog
        open={cancelConfirmTarget !== null}
        onOpenChange={(open) => {
          if (!open && !actionBusyId) {
            setCancelConfirmTarget(null);
          }
        }}
      >
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="subscription-cancel-confirm-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("subscriptions.cancelDialog.title")}</DialogTitle>
            <DialogDescription>
              {cancelConfirmTarget
                ? t("subscriptions.cancelDialog.description", {
                    name: cancelConfirmTarget.label,
                    payee: cancelConfirmTarget.payee,
                  })
                : ""}
            </DialogDescription>
          </DialogHeader>

          <div
            role="note"
            data-testid="subscription-cancel-provider-warning"
            className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3.5 py-3 text-xs leading-relaxed text-[var(--tr-warn-fg)]"
          >
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t("subscriptions.cancelDialog.providerWarning")}</span>
          </div>

          <DialogFooter>
            <DialogClose asChild>
              <Button
                type="button"
                variant="ghost"
                size="md"
                disabled={Boolean(actionBusyId)}
              >
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              size="md"
              data-testid="subscription-cancel-confirm-btn"
              disabled={!cancelConfirmTarget || Boolean(actionBusyId)}
              onClick={() => {
                if (cancelConfirmTarget) {
                  void handleCancelSubscription(cancelConfirmTarget);
                }
              }}
            >
              {actionBusyId
                ? t("common.saving")
                : t("subscriptions.cancelDialog.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Recurring Subscription Cost-Split Modal */}
      {personalLoansEnabled ? (
        <SubscriptionSplitModal
          open={splitModalTarget !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setSplitModalTarget(null);
            }
          }}
          subscription={splitModalTarget}
          existingSplit={
            splitModalTarget
              ? (splitsBySubId[splitModalTarget.id] ?? null)
              : null
          }
          localParties={localParties}
          locale={locale}
          canWrite={canWrite && effectiveModuleEnabled}
          onSaved={(savedSplit) => {
            setSplitsBySubId((prev) => ({
              ...prev,
              [savedSplit.subscriptionId]: savedSplit,
            }));
            setToastMessage(t("subscriptions.split.savedToast"));
            void loadAll();
          }}
          onDeleted={(subscriptionId) => {
            setSplitsBySubId((prev) => {
              const copy = { ...prev };
              delete copy[subscriptionId];
              return copy;
            });
            setToastMessage(t("subscriptions.split.deletedToast"));
            void loadAll();
          }}
        />
      ) : null}
    </section>
  );
}
