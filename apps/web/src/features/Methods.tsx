import {
  assertNoCardSecretsInText,
  PAYMENT_METHOD_KINDS,
  type PaymentMethodKind,
  requiresLast4ForMethodKind,
  ValidationError,
  type View,
  type Visibility,
  validateAsciiLast4,
  validateExpiryMonth,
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
  ConfirmDestructiveDialog,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  formatMoney,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  Switch,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  Archive,
  ArchiveRestore,
  CalendarClock,
  CreditCard,
  Globe,
  Landmark,
  Link2,
  Lock,
  Pencil,
  Plus,
  Repeat,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Users,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

export interface PaymentMethodItemDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly accountId: string;
  readonly accountName: string;
  readonly accountCurrency: string;
  readonly ownerId: string;
  readonly label: string;
  readonly kind: PaymentMethodKind;
  readonly last4: string | null;
  readonly expiryMonth: string | null;
  readonly validThrough: string | null;
  readonly isExpired: boolean;
  readonly linkedTransactionCount: number;
  readonly linkedSubscriptionCount: number;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string;
}

interface ListPaymentMethodsPayload {
  readonly workspaceKind: WorkspaceKind;
  readonly day: string;
  readonly moduleEnabled: boolean;
  readonly paymentMethods: PaymentMethodItemDto[];
}

interface AccountCandidateDto {
  readonly id: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly currency: string;
  readonly archivedAt: string | null;
}

interface HouseholdMemberOptionDto {
  readonly userId: string;
  readonly name: string;
  readonly email: string | null;
  readonly role: "owner" | "member" | "viewer";
  readonly isCurrentUser: boolean;
}

interface CardLossImpactSummary {
  readonly baseCurrency: string;
  readonly valuationDate: string;
  readonly fxEffectiveDay: string;
  readonly monthlyMinor: string;
  readonly annualMinor: string;
  readonly items: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly cadence: string;
    readonly nextDueOn: string;
    readonly amountMinor: string;
    readonly currency: string;
    readonly baseMonthlyMinor: string;
    readonly baseCurrency: string;
  }>;
}

export interface MethodsProps {
  readonly locale: UiLocaleId;
  readonly view?: View;
  readonly currentUserId: string;
  readonly subscriptionsCardsEnabled: boolean;
  readonly onOpenAccounts: () => void;
  readonly onOpenSetup: () => void;
  readonly onOpenSubscriptions?: (methodId: string) => void;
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

function getMethodKindIcon(kind: PaymentMethodKind): React.JSX.Element {
  switch (kind) {
    case "physical":
    case "virtual":
      return <CreditCard className="h-4 w-4 shrink-0" aria-hidden="true" />;
    case "apple_pay":
    case "google_pay":
      return <Smartphone className="h-4 w-4 shrink-0" aria-hidden="true" />;
    case "paypal":
      return <Globe className="h-4 w-4 shrink-0" aria-hidden="true" />;
    case "standing_order":
      return <Repeat className="h-4 w-4 shrink-0" aria-hidden="true" />;
  }
}

export function Methods({
  locale,
  view = "all",
  currentUserId,
  subscriptionsCardsEnabled,
  onOpenAccounts,
  onOpenSetup,
  onOpenSubscriptions,
}: MethodsProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [workspaceKind, setWorkspaceKind] =
    React.useState<WorkspaceKind>("personal");
  const [asOfDay, setAsOfDay] = React.useState("");
  const [serverModuleEnabled, setServerModuleEnabled] = React.useState(
    subscriptionsCardsEnabled,
  );
  const [methods, setMethods] = React.useState<PaymentMethodItemDto[]>([]);
  const [accounts, setAccounts] = React.useState<AccountCandidateDto[]>([]);
  const [members, setMembers] = React.useState<HouseholdMemberOptionDto[]>([]);
  const [showArchived, setShowArchived] = React.useState(false);

  const methodsSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!subscriptionsCardsEnabled || !serverModuleEnabled || status !== "ready") {
      return [];
    }
    const out: TresoSignalId[] = [];
    if (methods.length === 0) {
      out.push("methods_missing_card");
    }
    if (methods.some((m) => m.isExpired && !m.archivedAt)) {
      out.push("expired_payment_method");
    }
    return out;
  }, [subscriptionsCardsEnabled, serverModuleEnabled, status, methods]);

  useTresoScreen({
    screenId: "methods",
    subTab: showArchived ? "archived" : "active",
    realSignals: methodsSignals,
    dataState:
      !subscriptionsCardsEnabled || !serverModuleEnabled ? "disabled" : status,
  });

  const [actionBusyId, setActionBusyId] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [toastMessage, setToastMessage] = React.useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editingMethod, setEditingMethod] =
    React.useState<PaymentMethodItemDto | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);

  const [label, setLabel] = React.useState("");
  const [kind, setKind] = React.useState<PaymentMethodKind>("physical");
  const [accountId, setAccountId] = React.useState("");
  const [ownerId, setOwnerId] = React.useState(currentUserId);
  const [last4, setLast4] = React.useState("");
  const [expiryMonth, setExpiryMonth] = React.useState("");

  const [impactMethod, setImpactMethod] =
    React.useState<PaymentMethodItemDto | null>(null);
  const [impactState, setImpactState] = React.useState<
    "idle" | "loading" | "ready" | "missing_fx" | "error"
  >("idle");
  const [impactPayload, setImpactPayload] =
    React.useState<CardLossImpactSummary | null>(null);
  const impactAbortRef = React.useRef<AbortController | null>(null);

  const openImpactDialog = React.useCallback((item: PaymentMethodItemDto) => {
    impactAbortRef.current?.abort();
    const controller = new AbortController();
    impactAbortRef.current = controller;
    setImpactMethod(item);
    setImpactPayload(null);
    setImpactState("loading");
    void fetch(`/api/v1/payment-methods/${item.id}/impact`, {
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (controller.signal.aborted) return;
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as {
            code?: string;
          };
          setImpactState(errBody.code === "MISSING_FIX" ? "missing_fx" : "error");
          return;
        }
        const data = (await res.json()) as CardLossImpactSummary;
        if (controller.signal.aborted) return;
        setImpactPayload(data);
        setImpactState("ready");
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        setImpactState("error");
      });
  }, []);

  React.useEffect(() => {
    return () => {
      impactAbortRef.current?.abort();
    };
  }, []);

  const effectiveModuleEnabled =
    subscriptionsCardsEnabled && serverModuleEnabled;

  const requestSeqRef = React.useRef(0);
  const abortRef = React.useRef<AbortController | null>(null);

  const loadData = React.useCallback(
    async (includeArchived: boolean) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;

      setStatus("loading");
      setActionError(null);
      try {
        const methodQs = new URLSearchParams({ view });
        if (includeArchived) methodQs.set("includeArchived", "true");
        const acctQs = new URLSearchParams({ view });

        const [methodsRes, accountsRes, membersRes] = await Promise.all([
          fetch(`/api/v1/payment-methods?${methodQs.toString()}`, {
            credentials: "include",
            cache: "no-store",
            signal: controller.signal,
          }),
          fetch(`/api/v1/accounts?${acctQs.toString()}`, {
            credentials: "include",
            cache: "no-store",
            signal: controller.signal,
          }),
          fetch("/api/v1/household/members", {
            credentials: "include",
            cache: "no-store",
            signal: controller.signal,
          }).catch(() => null),
        ]);
        if (seq !== requestSeqRef.current) return;
        if (!methodsRes.ok || !accountsRes.ok) {
          setStatus("error");
          return;
        }

        const methodsData =
          (await methodsRes.json()) as ListPaymentMethodsPayload;
        const accountsData = (await accountsRes.json()) as {
          accounts: AccountCandidateDto[];
        };
        let memberList: HouseholdMemberOptionDto[] = [];
        if (membersRes && membersRes.ok) {
          const membersData = (await membersRes.json()) as {
            members?: HouseholdMemberOptionDto[];
          };
          memberList = membersData.members ?? [];
        }
        if (seq !== requestSeqRef.current) return;

        setWorkspaceKind(methodsData.workspaceKind);
        setAsOfDay(methodsData.day);
        setServerModuleEnabled(methodsData.moduleEnabled);
        setMethods(methodsData.paymentMethods);
        setAccounts(
          accountsData.accounts.filter((acc) => acc.archivedAt === null),
        );
        setMembers(memberList);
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
    },
    [view],
  );

  React.useEffect(() => {
    setMethods([]);
  }, [view]);

  React.useEffect(() => {
    void loadData(showArchived);
    return () => {
      abortRef.current?.abort();
    };
  }, [loadData, showArchived]);

  const activeAccounts = accounts;

  const selectableAccounts = React.useMemo(() => {
    if (!editingMethod) return activeAccounts;
    return activeAccounts.filter(
      (acc) => acc.scopeId === editingMethod.scopeId,
    );
  }, [activeAccounts, editingMethod]);

  const selectedAccount = React.useMemo(
    () => selectableAccounts.find((acc) => acc.id === accountId) ?? null,
    [selectableAccounts, accountId],
  );

  // Enforce private scope holder consistency automatically when account changes
  React.useEffect(() => {
    if (selectedAccount?.visibility === "private") {
      setOwnerId(selectedAccount.ownerUserId);
    }
  }, [selectedAccount]);

  const memberNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    const fallback = t("pickers.householdMember", {
      defaultValue: "Household member",
    });
    for (const m of members) {
      map.set(m.userId, m.name || m.email || fallback);
    }
    return map;
  }, [members, t]);

  const translateApiError = React.useCallback(
    (code: string | undefined): string => {
      switch (code) {
        case "CARD_SECRET_FORBIDDEN":
          return t("methods.errors.cardSecretForbidden");
        case "LAST4_REQUIRED":
          return t("methods.errors.last4Required");
        case "INVALID_LAST4":
          return t("methods.errors.invalidLast4");
        case "INVALID_EXPIRY_MONTH":
          return t("methods.errors.invalidExpiryMonth");
        case "SCOPE_MISMATCH":
          return t("methods.errors.scopeMismatch");
        case "INVALID_METHOD_OWNER":
          return t("methods.errors.invalidOwner");
        case "MODULE_DISABLED":
          return t("methods.errors.moduleDisabled");
        case "ACCOUNT_ARCHIVED":
          return t("methods.errors.accountArchived");
        case "REVISION_CONFLICT":
          return t("methods.errors.revisionConflict");
        case "FORBIDDEN":
          return t("methods.errors.forbidden");
        default:
          return t("methods.errors.generic");
      }
    },
    [t],
  );

  const openCreateDialog = () => {
    const defaultAccount = activeAccounts[0] ?? null;
    setEditingMethod(null);
    setLabel("");
    setKind("physical");
    setAccountId(defaultAccount?.id ?? "");
    setOwnerId(
      defaultAccount?.visibility === "private"
        ? defaultAccount.ownerUserId
        : currentUserId,
    );
    setLast4("");
    setExpiryMonth("");
    setFormError(null);
    setDialogOpen(true);
  };

  const openEditDialog = (item: PaymentMethodItemDto) => {
    setEditingMethod(item);
    setLabel(item.label);
    setKind(item.kind);
    setAccountId(item.accountId);
    setOwnerId(item.ownerId);
    setLast4(item.last4 ?? "");
    setExpiryMonth(item.expiryMonth ?? "");
    setFormError(null);
    setDialogOpen(true);
  };

  const handleSave = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);

    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      setFormError(t("methods.errors.labelRequired"));
      return;
    }
    if (!accountId) {
      setFormError(t("methods.errors.accountRequired"));
      return;
    }

    // Immediate client-side PAN/CVV/ASCII-last4 guard before any network call
    try {
      assertNoCardSecretsInText(trimmedLabel, "label");
      const validatedLast4 = validateAsciiLast4(
        last4.trim().length > 0 ? last4.trim() : null,
        kind,
      );
      const validatedExpiry = validateExpiryMonth(
        expiryMonth.trim().length > 0 ? expiryMonth.trim() : null,
      );

      setSubmitting(true);
      const csrfToken = await fetchCsrfToken();

      const endpoint = editingMethod
        ? `/api/v1/payment-methods/${editingMethod.id}`
        : "/api/v1/payment-methods";
      const method = editingMethod ? "PATCH" : "POST";

      const payload = editingMethod
        ? {
            revision: editingMethod.revision,
            label: trimmedLabel,
            accountId,
            kind,
            ownerId,
            last4: validatedLast4,
            expiryMonth: validatedExpiry,
          }
        : {
            label: trimmedLabel,
            accountId,
            kind,
            ownerId,
            last4: validatedLast4,
            expiryMonth: validatedExpiry,
          };

      const res = await fetch(endpoint, {
        method,
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("pm-save"),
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

      setDialogOpen(false);
      setToastMessage(
        editingMethod
          ? t("methods.savedUpdatedToast")
          : t("methods.savedCreatedToast"),
      );
      await loadData(showArchived);
    } catch (err) {
      if (err instanceof ValidationError) {
        setFormError(translateApiError(err.code));
      } else {
        setFormError(t("methods.errors.generic"));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const [pendingArchiveMethod, setPendingArchiveMethod] =
    React.useState<PaymentMethodItemDto | null>(null);

  const handleToggleArchive = async (item: PaymentMethodItemDto) => {
    setActionBusyId(item.id);
    setActionError(null);
    const endpoint = item.archivedAt
      ? `/api/v1/payment-methods/${item.id}/unarchive`
      : `/api/v1/payment-methods/${item.id}/archive`;
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(endpoint, {
        method: "POST",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("pm-arch"),
        },
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setActionError(translateApiError(errBody.code));
        return;
      }
      setToastMessage(
        item.archivedAt
          ? t("methods.restoredToast")
          : t("methods.archivedToast"),
      );
      await loadData(showArchived);
    } catch {
      setActionError(t("methods.errors.generic"));
    } finally {
      setActionBusyId(null);
    }
  };

  const activeMethodsCount = methods.filter((m) => m.archivedAt === null).length;
  const expiredCount = methods.filter(
    (m) => m.archivedAt === null && m.isExpired,
  ).length;
  const last4Required = requiresLast4ForMethodKind(kind);

  return (
    <section
      data-testid="methods-page"
      className="mx-auto w-full max-w-6xl space-y-6"
    >
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-bold tracking-tight">
              {t("methods.title")}
            </h1>
            {asOfDay ? (
              <Badge variant="default">{t("methods.asOfBadge", { day: asOfDay })}</Badge>
            ) : null}
          </div>
          <p className="tr-muted text-sm">{t("methods.description")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
            <Switch
              checked={showArchived}
              onCheckedChange={setShowArchived}
              aria-label={t("methods.showArchived")}
            />
            <span>{t("methods.showArchived")}</span>
          </label>
          <Button
            type="button"
            variant="primary"
            size="md"
            data-testid="methods-add-btn"
            disabled={!effectiveModuleEnabled || activeAccounts.length === 0}
            onClick={openCreateDialog}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span>{t("methods.addButton")}</span>
          </Button>
        </div>
      </div>

      {/* Mandatory Security Banner: never enter full PAN or CVV */}
      <Card
        data-testid="methods-security-banner"
        className="border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)]"
      >
        <CardContent className="flex items-start gap-3 py-4">
          <ShieldCheck
            className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
          <div className="space-y-1 text-sm">
            <p className="font-semibold">{t("methods.securityBannerTitle")}</p>
            <p className="tr-muted text-xs leading-relaxed">
              {t("methods.securityBannerBody")}
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Disabled module callout (read & archive remain cleanly available) */}
      {!effectiveModuleEnabled ? (
        <Card
          data-testid="methods-module-disabled"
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
                  {t("methods.disabledTitle")}
                </p>
                <p className="text-xs text-[var(--tr-warn-fg)]">
                  {t("methods.disabledDescription")}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={onOpenSetup}
            >
              {t("methods.enableModuleAction")}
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
            <CardDescription>{t("methods.summaryActive")}</CardDescription>
            <p className="tr-balance-kpi mt-1 text-2xl tabular-nums">
              {activeMethodsCount}
            </p>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>{t("methods.summaryExpired")}</CardDescription>
            <p className="tr-balance-kpi mt-1 text-2xl tabular-nums">
              {expiredCount}
            </p>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>{t("methods.summaryAccounts")}</CardDescription>
            <p className="tr-balance-kpi mt-1 text-2xl tabular-nums">
              {activeAccounts.length}
            </p>
          </CardHeader>
        </Card>
      </div>

      {/* Main list states */}
      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="methods-loading-state"
          title={t("methods.loadingTitle")}
          description={t("methods.loadingDescription")}
        />
      ) : status === "error" ? (
        <StatePanel
          state="error"
          testId="methods-error-state"
          title={t("methods.errorTitle")}
          description={t("methods.errorDescription")}
          action={
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => void loadData(showArchived)}
            >
              {t("common.retry")}
            </Button>
          }
        />
      ) : activeAccounts.length === 0 && methods.length === 0 ? (
        <StatePanel
          state="empty"
          testId="methods-no-accounts-state"
          title={t("methods.noAccountsTitle")}
          description={t("methods.noAccountsDescription")}
          action={
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={onOpenAccounts}
            >
              {t("methods.openAccountsAction")}
            </Button>
          }
        />
      ) : methods.length === 0 ? (
        <StatePanel
          state="empty"
          testId="methods-empty-state"
          title={t("methods.emptyTitle")}
          description={t("methods.emptyDescription")}
          action={
            effectiveModuleEnabled ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={openCreateDialog}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{t("methods.addButton")}</span>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {methods.map((item) => {
            const isArchived = item.archivedAt !== null;
            const holderDisplay =
              memberNameById.get(item.ownerId) ??
              (item.ownerId === currentUserId
                ? t("methods.holderYou")
                : t("pickers.householdMember", {
                    defaultValue: "Household member",
                  }));
            return (
              <Card
                key={item.id}
                data-testid="payment-method-card"
                className={isArchived ? "opacity-75" : undefined}
              >
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]">
                        {getMethodKindIcon(item.kind)}
                      </div>
                      <div className="min-w-0">
                        <CardTitle className="truncate text-base">
                          {item.label}
                        </CardTitle>
                        <CardDescription className="text-xs">
                          {t(`methods.kinds.${item.kind}`)}
                        </CardDescription>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                      {item.last4 ? (
                        <Badge
                          variant="default"
                          className="font-mono tabular-nums"
                        >
                          •••• {item.last4}
                        </Badge>
                      ) : null}
                      {isArchived ? (
                        <Badge variant="default">
                          {t("methods.archivedBadge")}
                        </Badge>
                      ) : item.isExpired ? (
                        <Badge variant="danger">
                          {t("methods.expiredBadge")}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                </CardHeader>

                <CardContent className="space-y-3 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="default" className="inline-flex items-center gap-1">
                      <Landmark className="h-3 w-3" aria-hidden="true" />
                      <span>
                        {item.accountName} ({item.accountCurrency})
                      </span>
                    </Badge>

                    <Badge variant="default" className="inline-flex items-center gap-1">
                      {item.visibility === "private" ? (
                        <Lock className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <Users className="h-3 w-3" aria-hidden="true" />
                      )}
                      <span>
                        {item.visibility === "private"
                          ? t("methods.scopePrivate")
                          : t("methods.scopeShared")}
                      </span>
                    </Badge>

                    {workspaceKind === "household" ? (
                      <Badge variant="default">
                        {t("methods.holderLabel", { name: holderDisplay })}
                      </Badge>
                    ) : null}
                  </div>

                  {item.validThrough ? (
                    <div className="tr-muted flex items-center gap-1.5">
                      <CalendarClock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {item.isExpired
                          ? t("methods.expiredOn", { date: item.validThrough })
                          : t("methods.validThrough", {
                              date: item.validThrough,
                            })}
                      </span>
                    </div>
                  ) : null}

                  <div className="tr-muted flex flex-wrap items-center gap-3">
                    <span>
                      {t("methods.linkedTransactions", {
                        count: item.linkedTransactionCount,
                      })}
                    </span>
                    <span>
                      {t("methods.linkedSubscriptions", {
                        count: item.linkedSubscriptionCount,
                      })}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--tr-border)] pt-3">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="method-impact-btn"
                      onClick={() => openImpactDialog(item)}
                    >
                      <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("methods.impactButton")}</span>
                    </Button>

                    {!isArchived ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={!effectiveModuleEnabled}
                        onClick={() => openEditDialog(item)}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("methods.editRelinkButton")}</span>
                      </Button>
                    ) : null}

                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid={
                        isArchived
                          ? `method-restore-btn-${item.id}`
                          : `method-archive-btn-${item.id}`
                      }
                      disabled={
                        actionBusyId === item.id ||
                        (isArchived && !effectiveModuleEnabled)
                      }
                      onClick={() => {
                        if (isArchived) {
                          void handleToggleArchive(item);
                        } else {
                          setPendingArchiveMethod(item);
                        }
                      }}
                    >
                      {isArchived ? (
                        <>
                          <ArchiveRestore
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>{t("methods.restoreButton")}</span>
                        </>
                      ) : (
                        <>
                          <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t("methods.archiveButton")}</span>
                        </>
                      )}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Create / Edit & Re-link Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editingMethod
                ? t("methods.dialogEditTitle")
                : t("methods.dialogCreateTitle")}
            </DialogTitle>
            <DialogDescription>
              {editingMethod
                ? t("methods.dialogEditDescription")
                : t("methods.dialogCreateDescription")}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSave} className="space-y-4">
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-3 py-2 text-xs">
              <span className="font-semibold">
                {t("methods.securityReminderShort")}
              </span>
            </div>

            {formError ? (
              <div
                role="alert"
                data-testid="methods-form-error"
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs text-[var(--tr-danger-fg)]"
              >
                {formError}
              </div>
            ) : null}

            <div className="space-y-1.5">
              <label htmlFor="pm-kind" className="text-xs font-medium">
                {t("methods.fieldKind")}
              </label>
              <Select
                value={kind}
                onValueChange={(next) => setKind(next as PaymentMethodKind)}
              >
                <SelectTrigger id="pm-kind" data-testid="methods-kind-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {PAYMENT_METHOD_KINDS.map((k) => (
                      <SelectItem key={k} value={k}>
                        {t(`methods.kinds.${k}`)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="pm-label" className="text-xs font-medium">
                {t("methods.fieldLabel")}
              </label>
              <input
                id="pm-label"
                data-testid="methods-label-input"
                type="text"
                maxLength={120}
                autoComplete="off"
                className={INPUT_CLASS}
                placeholder={t("methods.fieldLabelPlaceholder")}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                required
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="pm-account" className="text-xs font-medium">
                {editingMethod
                  ? t("methods.fieldAccountRelink")
                  : t("methods.fieldAccount")}
              </label>
              <Select value={accountId} onValueChange={setAccountId}>
                <SelectTrigger
                  id="pm-account"
                  data-testid="methods-account-select"
                >
                  <SelectValue placeholder={t("methods.selectAccount")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {selectableAccounts.map((acc) => (
                      <SelectItem key={acc.id} value={acc.id}>
                        {acc.name} ({acc.currency}) ·{" "}
                        {acc.visibility === "private"
                          ? t("methods.scopePrivate")
                          : t("methods.scopeShared")}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              {editingMethod ? (
                <p className="tr-muted flex items-center gap-1.5 text-[11px]">
                  <Link2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{t("methods.relinkHistoryNote")}</span>
                </p>
              ) : null}
            </div>

            {workspaceKind === "household" &&
            selectedAccount?.visibility === "shared" &&
            members.length > 0 ? (
              <div className="space-y-1.5">
                <label htmlFor="pm-owner" className="text-xs font-medium">
                  {t("methods.fieldHolder")}
                </label>
                <Select value={ownerId} onValueChange={setOwnerId}>
                  <SelectTrigger id="pm-owner" data-testid="methods-owner-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {members.map((m) => (
                        <SelectItem key={m.userId} value={m.userId}>
                          {m.name ||
                            m.email ||
                            t("pickers.householdMember", {
                              defaultValue: "Household member",
                            })}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="pm-last4" className="text-xs font-medium">
                  {last4Required
                    ? t("methods.fieldLast4Required")
                    : t("methods.fieldLast4Optional")}
                </label>
                <input
                  id="pm-last4"
                  data-testid="methods-last4-input"
                  type="text"
                  inputMode="numeric"
                  maxLength={4}
                  pattern="[0-9]{4}"
                  autoComplete="off"
                  spellCheck={false}
                  className={`${INPUT_CLASS} font-mono tabular-nums`}
                  placeholder="0042"
                  value={last4}
                  onChange={(e) => setLast4(e.target.value)}
                  required={last4Required}
                />
                <p className="tr-muted text-[11px]">
                  {t("methods.fieldLast4Hint")}
                </p>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="pm-expiry" className="text-xs font-medium">
                  {t("methods.fieldExpiryMonth")}
                </label>
                <input
                  id="pm-expiry"
                  data-testid="methods-expiry-input"
                  type="text"
                  maxLength={7}
                  pattern="[0-9]{4}-(0[1-9]|1[0-2])"
                  autoComplete="off"
                  spellCheck={false}
                  className={`${INPUT_CLASS} font-mono tabular-nums`}
                  placeholder="2027-08"
                  value={expiryMonth}
                  onChange={(e) => setExpiryMonth(e.target.value)}
                />
                <p className="tr-muted text-[11px]">
                  {t("methods.fieldExpiryHint")}
                </p>
              </div>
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
                data-testid="methods-submit-btn"
                disabled={submitting}
              >
                {submitting ? t("common.saving") : t("common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Card-Loss Impact Dialog */}
      <Dialog
        open={impactMethod !== null}
        onOpenChange={(open) => {
          if (!open) {
            impactAbortRef.current?.abort();
            setImpactMethod(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("methods.impactDialogTitle")}</DialogTitle>
            <DialogDescription>
              {impactMethod
                ? t("methods.impactDialogDescription", {
                    label: impactMethod.label,
                    currency:
                      impactPayload?.baseCurrency ??
                      impactMethod.accountCurrency,
                  })
                : ""}
            </DialogDescription>
          </DialogHeader>

          {impactState === "loading" ? (
            <p className="tr-muted py-4 text-xs">
              {t("subscriptions.loadingDescription")}
            </p>
          ) : impactState === "missing_fx" ? (
            <div
              role="alert"
              className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3 py-2 text-xs text-[var(--tr-warn-fg)]"
            >
              {t("subscriptions.impactMissingFx", { date: asOfDay })}
            </div>
          ) : impactState === "error" ? (
            <div
              role="alert"
              className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs text-[var(--tr-danger-fg)]"
            >
              {t("subscriptions.impactLoadError")}
            </div>
          ) : impactPayload ? (
            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
                  <p className="tr-muted text-[11px]">
                    {t("subscriptions.impactMonthlyTotal")}
                  </p>
                  <p className="mt-0.5 text-base font-bold tabular-nums">
                    {formatMoney(
                      {
                        minor: BigInt(impactPayload.monthlyMinor),
                        currency: impactPayload.baseCurrency,
                      },
                      fmtLocale,
                    )}
                  </p>
                </div>
                <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
                  <p className="tr-muted text-[11px]">
                    {t("subscriptions.impactAnnualTotal")}
                  </p>
                  <p className="mt-0.5 text-base font-bold tabular-nums">
                    {formatMoney(
                      {
                        minor: BigInt(impactPayload.annualMinor),
                        currency: impactPayload.baseCurrency,
                      },
                      fmtLocale,
                    )}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <Badge variant="default">
                  {t("subscriptions.impactValuationBadge", {
                    date: impactPayload.valuationDate,
                  })}
                </Badge>
                <Badge variant="default">
                  {t("subscriptions.impactFxBadge", {
                    date: impactPayload.fxEffectiveDay,
                  })}
                </Badge>
              </div>

              {impactPayload.items.length === 0 ? (
                <p className="tr-muted">{t("subscriptions.impactEmpty")}</p>
              ) : (
                <ul className="divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
                  {impactPayload.items.map((sub) => (
                    <li
                      key={sub.id}
                      className="flex items-center justify-between gap-2 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium">{sub.label}</p>
                        <p className="tr-muted text-[11px]">
                          {t(`subscriptions.cadences.${sub.cadence}`)} ·{" "}
                          {sub.nextDueOn}
                        </p>
                      </div>
                      <span className="shrink-0 font-semibold tabular-nums">
                        {t("subscriptions.monthlyEq", {
                          amount: formatMoney(
                            {
                              minor: BigInt(sub.baseMonthlyMinor),
                              currency: sub.baseCurrency,
                            },
                            fmtLocale,
                          ),
                        })}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="ghost" size="md">
                {t("common.close")}
              </Button>
            </DialogClose>
            {onOpenSubscriptions && impactMethod ? (
              <Button
                type="button"
                variant="primary"
                size="md"
                onClick={() => {
                  const id = impactMethod.id;
                  setImpactMethod(null);
                  onOpenSubscriptions(id);
                }}
              >
                {t("methods.impactOpenSubscriptions")}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDestructiveDialog
        open={pendingArchiveMethod !== null}
        onOpenChange={(open) => {
          if (!open) setPendingArchiveMethod(null);
        }}
        testId="method-archive-confirm-dialog"
        confirmTestId="method-archive-confirm-btn"
        cancelTestId="method-archive-cancel-btn"
        variant="warn"
        title={t("confirm.methodArchiveTitle", {
          name: pendingArchiveMethod?.label ?? "",
        })}
        description={t("confirm.methodArchiveDesc")}
        consequences={
          pendingArchiveMethod && pendingArchiveMethod.linkedSubscriptionCount > 0
            ? [
                t("confirm.methodArchiveLinkedWarning", {
                  count: pendingArchiveMethod.linkedSubscriptionCount,
                }),
              ]
            : undefined
        }
        confirmLabel={t("confirm.methodArchiveAction")}
        confirmingLabel={t("confirm.archiving")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={
          pendingArchiveMethod !== null &&
          actionBusyId === pendingArchiveMethod.id
        }
        secondaryAction={
          onOpenSubscriptions &&
          pendingArchiveMethod &&
          pendingArchiveMethod.linkedSubscriptionCount > 0
            ? {
                label: t("confirm.methodArchiveViewSubs"),
                testId: "method-archive-view-subs-btn",
                onClick: () => {
                  const id = pendingArchiveMethod.id;
                  setPendingArchiveMethod(null);
                  onOpenSubscriptions(id);
                },
              }
            : undefined
        }
        onConfirm={async () => {
          if (!pendingArchiveMethod) return;
          const target = pendingArchiveMethod;
          await handleToggleArchive(target);
          setPendingArchiveMethod(null);
        }}
      />
    </section>
  );
}
