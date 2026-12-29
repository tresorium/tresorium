import {
  ACCOUNT_KINDS,
  type AccountKind,
  beginOpeningAnchorPreview,
  canSubmitWithOpeningFlow,
  createInitialOpeningFlowState,
  createOpeningPreviewGuard,
  currencyScale,
  failOpeningAnchorPreview,
  formatMinorDecimal,
  markOpeningAnchorDirty,
  MoneyOverflowError,
  minor,
  type OpeningAnchorFlowState,
  type OpeningPreviewRaceGuard,
  resetOpeningAnchorFlow,
  SUPPORTED_CURRENCIES,
  succeedOpeningAnchorPreview,
  type View,
  type Visibility,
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
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  Archive,
  ArchiveRestore,
  Banknote,
  CornerDownRight,
  CreditCard,
  Landmark,
  Lock,
  Pencil,
  PiggyBank,
  Plus,
  Scale,
  Smartphone,
  Users,
} from "lucide-react";
import * as React from "react";
import { Controller, useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import type {
  ImportOpeningPreviewData,
  OpeningAnchorPayload,
} from "./OpeningBalance.js";

const OpeningBalance = React.lazy(() =>
  Promise.all([
    import("./OpeningBalance.js"),
    ensureNamespacesLoaded(["day0"]),
  ]).then(([mod]) => ({ default: mod.OpeningBalance })),
);

const DataHealthInlineCard = React.lazy(() =>
  Promise.all([
    import("./DataHealth.js"),
    ensureNamespacesLoaded(["dataHealth"]),
  ]).then(([mod]) => ({ default: mod.DataHealthInlineCard })),
);

export interface AccountItemDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly kind: AccountKind;
  readonly currency: string;
  readonly parentAccountId: string | null;
  readonly openingState: "known" | "unknown";
  readonly openingBalanceMinor: string | null;
  readonly openingBalanceOn: string;
  readonly balanceMinor: string | null;
  readonly balanceAsOf: string;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly revision: string;
}

interface ListAccountsApiPayload {
  readonly workspaceKind: WorkspaceKind;
  readonly day: string;
  readonly accounts: AccountItemDto[];
}

interface BalanceAdjustmentPreviewData {
  readonly accountId: string;
  readonly accountRevision: string;
  readonly day: string;
  readonly currency: string;
  readonly beforeMinor: string;
  readonly deltaMinor: string;
  readonly afterMinor: string;
}

export interface AccountsProps {
  readonly baseCurrency: string;
  readonly locale: UiLocaleId;
  readonly view?: View;
  readonly initialAccountId?: string | null;
  readonly initialCreateOpen?: boolean;
  readonly returnToPath?: string | null;
  readonly dataHealthEnabled?: boolean;
  readonly onOpenDataHealth?: (path?: string) => void;
  readonly onNavigate?: (path: string) => void;
}

interface AccountFormValues {
  name: string;
  kind: AccountKind;
  currency: string;
  visibility: Visibility;
  parentAccountId: string;
  openingUnknown: boolean;
  openingBalanceText: string;
  openingBalanceOn: string;
}

const NO_PARENT_VALUE = "__none__";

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
    signal,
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

function getKindIcon(kind: AccountKind): React.JSX.Element {
  switch (kind) {
    case "checking":
      return <Landmark className="h-4 w-4 shrink-0" aria-hidden="true" />;
    case "savings":
      return <PiggyBank className="h-4 w-4 shrink-0" aria-hidden="true" />;
    case "cash":
      return <Banknote className="h-4 w-4 shrink-0" aria-hidden="true" />;
    case "credit":
      return <CreditCard className="h-4 w-4 shrink-0" aria-hidden="true" />;
    case "payment":
      return <Smartphone className="h-4 w-4 shrink-0" aria-hidden="true" />;
    case "subaccount":
      return (
        <CornerDownRight className="h-4 w-4 shrink-0" aria-hidden="true" />
      );
  }
}

function collectDescendantIds(
  rootId: string,
  allAccounts: readonly AccountItemDto[],
): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const acc of allAccounts) {
    if (!acc.parentAccountId) continue;
    const list = childrenByParent.get(acc.parentAccountId) ?? [];
    list.push(acc.id);
    childrenByParent.set(acc.parentAccountId, list);
  }
  const visited = new Set<string>([rootId]);
  const stack = [rootId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const childId of childrenByParent.get(current) ?? []) {
      if (!visited.has(childId)) {
        visited.add(childId);
        stack.push(childId);
      }
    }
  }
  return visited;
}

export function Accounts({
  baseCurrency,
  locale,
  view = "all",
  initialAccountId = null,
  initialCreateOpen = false,
  returnToPath = null,
  dataHealthEnabled = false,
  onOpenDataHealth,
  onNavigate,
}: AccountsProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const fmtLocale = getFormattingLocale(locale);

  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [workspaceKind, setWorkspaceKind] =
    React.useState<WorkspaceKind>("personal");
  const [asOfDay, setAsOfDay] = React.useState<string>("");
  const [accounts, setAccounts] = React.useState<AccountItemDto[]>([]);
  const [showArchived, setShowArchived] = React.useState(false);
  const [actionBusyId, setActionBusyId] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [pendingArchiveAccount, setPendingArchiveAccount] =
    React.useState<AccountItemDto | null>(null);
  const didAutoOpenCreateRef = React.useRef(false);

  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editingAccount, setEditingAccount] =
    React.useState<AccountItemDto | null>(null);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [editOpeningFlow, setEditOpeningFlow] = React.useState<
    OpeningAnchorFlowState<OpeningAnchorPayload>
  >(() => createInitialOpeningFlowState());
  const [editOpeningPreview, setEditOpeningPreview] =
    React.useState<ImportOpeningPreviewData | null>(null);
  const [editOpeningBusy, setEditOpeningBusy] = React.useState(false);
  const editOpeningGuardRef = React.useRef<OpeningPreviewRaceGuard | null>(null);
  const [day0Ready, setDay0Ready] = React.useState(false);

  const [adjustAccount, setAdjustAccount] =
    React.useState<AccountItemDto | null>(null);
  const [adjustDay, setAdjustDay] = React.useState<string>("");
  const [adjustDeltaText, setAdjustDeltaText] = React.useState<string>("");
  const [adjustReason, setAdjustReason] = React.useState<string>("");
  const [adjustPreview, setAdjustPreview] =
    React.useState<BalanceAdjustmentPreviewData | null>(null);
  const [adjustPreviewBusy, setAdjustPreviewBusy] = React.useState(false);
  const [adjustConfirmed, setAdjustConfirmed] = React.useState(false);
  const [adjustSubmitting, setAdjustSubmitting] = React.useState(false);
  const [adjustError, setAdjustError] = React.useState<string | null>(null);
  const adjustPreviewSeqRef = React.useRef(0);
  const adjustPreviewAbortRef = React.useRef<AbortController | null>(null);

  const cancelEditOpeningPreview = React.useCallback(() => {
    editOpeningGuardRef.current?.cancel();
    setEditOpeningBusy(false);
  }, []);

  const cancelAdjustPreview = React.useCallback(() => {
    adjustPreviewSeqRef.current += 1;
    adjustPreviewAbortRef.current?.abort();
    adjustPreviewAbortRef.current = null;
    setAdjustPreviewBusy(false);
  }, []);

  React.useEffect(() => {
    let active = true;
    void ensureNamespacesLoaded(["day0"]).then(() => {
      if (active) setDay0Ready(true);
    });
    return () => {
      active = false;
      editOpeningGuardRef.current?.cancel();
      adjustPreviewAbortRef.current?.abort();
    };
  }, []);

  // B2B fields (tax_deductible_pct_bps, cost_center) remain strictly hidden in personal/household modes
  const isBusinessWorkspace = workspaceKind === "business";
  void isBusinessWorkspace;

  const requestSeqRef = React.useRef(0);
  const abortControllerRef = React.useRef<AbortController | null>(null);

  const loadAccounts = React.useCallback(
    async (includeArchived: boolean) => {
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const seq = ++requestSeqRef.current;

      setStatus("loading");
      setActionError(null);
      try {
        const qs = new URLSearchParams({ view });
        if (includeArchived) qs.set("includeArchived", "true");
        const res = await fetch(`/api/v1/accounts?${qs.toString()}`, {
          credentials: "include",
          signal: controller.signal,
        });
        if (seq !== requestSeqRef.current) return;
        if (!res.ok) {
          setStatus("error");
          return;
        }
        const data = (await res.json()) as ListAccountsApiPayload;
        if (seq !== requestSeqRef.current) return;
        setWorkspaceKind(data.workspaceKind);
        setAsOfDay(data.day);
        setAccounts(data.accounts);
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

  // Immediately clear stale accounts when active scope view changes
  React.useEffect(() => {
    setAccounts([]);
  }, [view]);

  React.useEffect(() => {
    void loadAccounts(showArchived);
    return () => {
      abortControllerRef.current?.abort();
    };
  }, [loadAccounts, showArchived]);

  const {
    register,
    control,
    handleSubmit,
    watch,
    reset,
    setValue,
    formState: { isSubmitting },
  } = useForm<AccountFormValues>({
    defaultValues: {
      name: "",
      kind: "checking",
      currency: SUPPORTED_CURRENCIES.includes(
        baseCurrency as (typeof SUPPORTED_CURRENCIES)[number],
      )
        ? baseCurrency
        : "PLN",
      visibility: "shared",
      parentAccountId: NO_PARENT_VALUE,
      openingBalanceText: "0.00",
      openingBalanceOn: asOfDay || new Date().toISOString().slice(0, 10),
    },
  });

  const selectedCurrency = watch("currency");
  const selectedVisibility = watch("visibility");
  const selectedParentId = watch("parentAccountId");
  const currentOpeningText = watch("openingBalanceText");
  const isOpeningUnknown = watch("openingUnknown");

  const activeCurrencyScale = React.useMemo(() => {
    try {
      return currencyScale(selectedCurrency);
    } catch {
      return 2;
    }
  }, [selectedCurrency]);

  const eligibleParents = React.useMemo(() => {
    const excluded = editingAccount
      ? collectDescendantIds(editingAccount.id, accounts)
      : new Set<string>();
    return accounts.filter(
      (acc) =>
        acc.archivedAt === null &&
        acc.visibility === selectedVisibility &&
        !excluded.has(acc.id),
    );
  }, [accounts, editingAccount, selectedVisibility]);

  React.useEffect(() => {
    if (editingAccount) return;
    if (
      selectedParentId !== NO_PARENT_VALUE &&
      !eligibleParents.some((p) => p.id === selectedParentId)
    ) {
      setValue("parentAccountId", NO_PARENT_VALUE);
    }
  }, [editingAccount, eligibleParents, selectedParentId, setValue]);

  const handleCurrencyChange = (nextCurrency: string) => {
    setValue("currency", nextCurrency, { shouldDirty: true });
    if (editingAccount) {
      cancelEditOpeningPreview();
      setEditOpeningPreview(null);
      setEditOpeningFlow(resetOpeningAnchorFlow());
    }
    if (/^[+-]?0(?:\.0+)?$/.test(currentOpeningText.trim())) {
      try {
        setValue("openingBalanceText", formatMinorDecimal(0n, nextCurrency), {
          shouldDirty: true,
        });
      } catch {
        // Keep user input if currency scale lookup fails
      }
    }
  };

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      cancelEditOpeningPreview();
      setEditOpeningPreview(null);
      setEditOpeningFlow(resetOpeningAnchorFlow());
      setEditingAccount(null);
      setFormError(null);
    }
    setDialogOpen(nextOpen);
  };

  const openCreateDialog = () => {
    const defaultCurrency = SUPPORTED_CURRENCIES.includes(
      baseCurrency as (typeof SUPPORTED_CURRENCIES)[number],
    )
      ? baseCurrency
      : "PLN";
    const defaultDay = asOfDay || new Date().toISOString().slice(0, 10);
    cancelEditOpeningPreview();
    setEditingAccount(null);
    setEditOpeningFlow(resetOpeningAnchorFlow());
    setEditOpeningPreview(null);
    setFormError(null);
    reset({
      name: "",
      kind: "checking",
      currency: defaultCurrency,
      visibility: view === "mine" ? "private" : "shared",
      parentAccountId: NO_PARENT_VALUE,
      openingUnknown: false,
      openingBalanceText: formatMinorDecimal(0n, defaultCurrency),
      openingBalanceOn: defaultDay,
    });
    setDialogOpen(true);
  };

  const openEditDialog = (acc: AccountItemDto) => {
    cancelEditOpeningPreview();
    setEditingAccount(acc);
    setEditOpeningFlow(resetOpeningAnchorFlow());
    setEditOpeningPreview(null);
    setFormError(null);
    reset({
      name: acc.name,
      kind: acc.kind,
      currency: acc.currency,
      visibility: acc.visibility,
      parentAccountId: acc.parentAccountId ?? NO_PARENT_VALUE,
      openingUnknown: acc.openingState === "unknown",
      openingBalanceText:
        acc.openingBalanceMinor !== null
          ? formatMinorDecimal(BigInt(acc.openingBalanceMinor), acc.currency)
          : formatMinorDecimal(0n, acc.currency),
      openingBalanceOn: acc.openingBalanceOn,
    });
    setDialogOpen(true);
  };

  const handlePreviewAccountOpening = async (
    anchor: OpeningAnchorPayload | undefined,
  ) => {
    if (!editingAccount || anchor === undefined) {
      cancelEditOpeningPreview();
      setEditOpeningPreview(null);
      setEditOpeningFlow((prev) => succeedOpeningAnchorPreview(prev, undefined));
      return;
    }

    const guard = (editOpeningGuardRef.current ??= createOpeningPreviewGuard());
    const { seq, signal } = guard.nextToken();
    const targetAccountId = editingAccount.id;

    setEditOpeningFlow((prev) => beginOpeningAnchorPreview(prev));
    setEditOpeningBusy(true);
    try {
      const csrfToken = await fetchCsrfToken(signal);
      if (!guard.isCurrent(seq, signal)) {
        return;
      }
      const res = await fetch(
        `/api/v1/accounts/${targetAccountId}/opening-preview`,
        {
          method: "POST",
          credentials: "include",
          signal,
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({ anchor }),
        },
      );
      if (!guard.isCurrent(seq, signal)) {
        return;
      }
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        if (!guard.isCurrent(seq, signal)) {
          return;
        }
        setEditOpeningPreview(null);
        setEditOpeningFlow((prev) =>
          failOpeningAnchorPreview(prev, mapApiError(res.status, errJson.code)),
        );
        return;
      }
      const data = (await res.json()) as { opening: ImportOpeningPreviewData };
      if (!guard.isCurrent(seq, signal)) {
        return;
      }
      setEditOpeningPreview(data.opening);
      setEditOpeningFlow((prev) => succeedOpeningAnchorPreview(prev, anchor));
    } catch (err) {
      if (
        !guard.isCurrent(seq, signal) ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      setEditOpeningPreview(null);
      setEditOpeningFlow((prev) =>
        failOpeningAnchorPreview(prev, t("day0.opening.errors.generic")),
      );
    } finally {
      if (guard.isCurrent(seq, signal)) {
        setEditOpeningBusy(false);
      }
    }
  };

  const mapApiError = React.useCallback(
    (statusCode: number, code?: string): string => {
      if (statusCode === 403) return t("accounts.dialog.errors.forbidden");
      if (code === "REVISION_CONFLICT") {
        return t("accounts.dialog.errors.revisionConflict");
      }
      if (code === "ANCHOR_BEFORE_AFTER_FIRST") {
        return t("day0.opening.errors.beforeAfterFirst");
      }
      if (code === "OPENING_DATE_AFTER_FIRST_TX") {
        return t("day0.opening.errors.dateAfterFirstTx");
      }
      if (
        code === "ACCOUNT_CURRENCY_IMMUTABLE" ||
        code === "CURRENCY_CHANGE_CONFLICT"
      ) {
        return t("accounts.dialog.errors.currencyConflict");
      }
      if (code === "MONEY_OVERFLOW") {
        return t("accounts.dialog.errors.overflow");
      }
      return t("accounts.dialog.errors.generic");
    },
    [t],
  );

  const onSubmit = async (values: AccountFormValues) => {
    setFormError(null);
    const trimmedName = values.name.trim();
    if (trimmedName.length < 1 || trimmedName.length > 120) {
      setFormError(t("accounts.dialog.errors.nameRequired"));
      return;
    }

    let parsedMinor: bigint = 0n;
    if (!editingAccount) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(values.openingBalanceOn)) {
        setFormError(t("accounts.dialog.errors.dateRequired"));
        return;
      }
      if (!values.openingUnknown) {
        try {
          parsedMinor = minor(values.openingBalanceText, values.currency);
        } catch (err) {
          if (err instanceof MoneyOverflowError) {
            setFormError(t("accounts.dialog.errors.overflow"));
          } else {
            setFormError(
              t("accounts.dialog.errors.invalidAmount", {
                currency: values.currency,
                scale: activeCurrencyScale,
              }),
            );
          }
          return;
        }
      }
    }

    const parentAccountId =
      values.parentAccountId === NO_PARENT_VALUE
        ? null
        : values.parentAccountId;

    if (
      editingAccount &&
      !canSubmitWithOpeningFlow({
        state: editOpeningFlow,
        busy: editOpeningBusy,
        requiresAcceptance: false,
      })
    ) {
      return;
    }

    try {
      const csrfToken = await fetchCsrfToken();
      if (editingAccount) {
        const patchPayload: Record<string, unknown> = {
          revision: editingAccount.revision,
          name: trimmedName,
          kind: values.kind,
          currency: values.currency,
        };
        if (editOpeningFlow.appliedAnchor !== undefined) {
          patchPayload.openingAnchor = editOpeningFlow.appliedAnchor;
        }
        if (parentAccountId !== editingAccount.parentAccountId) {
          patchPayload.parentAccountId = parentAccountId;
        }
        const res = await fetch(`/api/v1/accounts/${editingAccount.id}`, {
          method: "PATCH",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("acct-edit"),
          },
          body: JSON.stringify(patchPayload),
        });
        if (!res.ok) {
          const errJson = (await res.json().catch(() => ({}))) as {
            code?: string;
          };
          setFormError(mapApiError(res.status, errJson.code));
          return;
        }
      } else {
        const createBody: Record<string, unknown> = {
          name: trimmedName,
          kind: values.kind,
          currency: values.currency,
          visibility: values.visibility,
          parentAccountId,
          openingBalanceOn: values.openingBalanceOn,
          openingState: values.openingUnknown ? "unknown" : "known",
        };
        if (!values.openingUnknown) {
          createBody.openingBalanceMinor = parsedMinor.toString();
        }
        const res = await fetch("/api/v1/accounts", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("acct-create"),
          },
          body: JSON.stringify(createBody),
        });
        if (!res.ok) {
          const errJson = (await res.json().catch(() => ({}))) as {
            code?: string;
          };
          setFormError(mapApiError(res.status, errJson.code));
          return;
        }
        const createdJson = (await res.json().catch(() => ({}))) as {
          account?: { id?: string };
        };
        const createdAccountId = createdJson.account?.id;
        if (
          returnToPath &&
          returnToPath.startsWith("/") &&
          !returnToPath.startsWith("//") &&
          onNavigate
        ) {
          handleDialogOpenChange(false);
          const url = new URL(returnToPath, "http://tresorium.local");
          if (createdAccountId) {
            url.searchParams.set("accountId", createdAccountId);
          }
          onNavigate(`${url.pathname}${url.search}`);
          return;
        }
      }

      handleDialogOpenChange(false);
      await loadAccounts(showArchived);
    } catch {
      setFormError(t("accounts.dialog.errors.generic"));
    }
  };

  const handleToggleArchive = async (acc: AccountItemDto) => {
    setActionBusyId(acc.id);
    setActionError(null);
    const endpoint = acc.archivedAt
      ? `/api/v1/accounts/${acc.id}/unarchive`
      : `/api/v1/accounts/${acc.id}/archive`;
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(endpoint, {
        method: "POST",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("acct-arch"),
        },
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setActionError(mapApiError(res.status, errJson.code));
        return;
      }
      await loadAccounts(showArchived);
    } catch {
      setActionError(t("accounts.dialog.errors.generic"));
    } finally {
      setActionBusyId(null);
    }
  };

  const openAdjustDialog = (acc: AccountItemDto) => {
    cancelAdjustPreview();
    const defaultDay =
      asOfDay && asOfDay >= acc.openingBalanceOn
        ? asOfDay
        : acc.openingBalanceOn;
    setAdjustAccount(acc);
    setAdjustDay(defaultDay);
    setAdjustDeltaText("");
    setAdjustReason("");
    setAdjustPreview(null);
    setAdjustConfirmed(false);
    setAdjustError(null);
  };

  const handleAdjustDialogOpenChange = (open: boolean) => {
    if (!open) {
      cancelAdjustPreview();
      setAdjustAccount(null);
      setAdjustPreview(null);
      setAdjustConfirmed(false);
      setAdjustError(null);
    }
  };

  const invalidateAdjustPreview = () => {
    cancelAdjustPreview();
    setAdjustPreview(null);
    setAdjustConfirmed(false);
    setAdjustError(null);
  };

  const mapAdjustApiError = (
    statusCode: number,
    code: string | undefined,
    acc: AccountItemDto,
  ): string => {
    if (statusCode === 403) return t("day0.adjustment.errors.forbidden");
    if (code === "ZERO_ADJUSTMENT_DELTA") {
      return t("day0.adjustment.errors.zeroDelta");
    }
    if (code === "CURRENCY_MISMATCH") {
      return t("day0.adjustment.errors.currencyMismatch");
    }
    if (code === "ADJUSTMENT_BEFORE_OPENING") {
      return t("day0.adjustment.errors.beforeOpening", {
        day: acc.openingBalanceOn,
      });
    }
    if (code === "UNKNOWN_OPENING_BALANCE") {
      return t("day0.adjustment.errors.unknownOpening");
    }
    if (code === "ADJUSTMENT_REASON_REQUIRED") {
      return t("day0.adjustment.errors.reasonRequired");
    }
    if (code === "ADJUSTMENT_CONFIRMATION_REQUIRED") {
      return t("day0.adjustment.errors.confirmRequired");
    }
    if (code === "REVISION_CONFLICT" || code === "BALANCE_DRIFT_CONFLICT") {
      return t("day0.adjustment.errors.revisionConflict");
    }
    if (code === "MONEY_OVERFLOW") {
      return t("day0.adjustment.errors.overflow");
    }
    return t("day0.adjustment.errors.generic");
  };

  const handlePreviewAdjustment = async () => {
    if (!adjustAccount) return;
    setAdjustError(null);
    setAdjustConfirmed(false);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(adjustDay)) {
      setAdjustError(t("day0.adjustment.errors.dateRequired"));
      return;
    }
    if (adjustDay < adjustAccount.openingBalanceOn) {
      setAdjustError(
        t("day0.adjustment.errors.beforeOpening", {
          day: adjustAccount.openingBalanceOn,
        }),
      );
      return;
    }
    const scale = currencyScale(adjustAccount.currency);
    let parsedDelta: bigint;
    try {
      parsedDelta = minor(adjustDeltaText, adjustAccount.currency);
    } catch (err) {
      if (err instanceof MoneyOverflowError) {
        setAdjustError(t("day0.adjustment.errors.overflow"));
      } else {
        setAdjustError(
          t("day0.adjustment.errors.invalidDelta", {
            currency: adjustAccount.currency,
            scale,
          }),
        );
      }
      return;
    }
    if (parsedDelta === 0n) {
      setAdjustError(t("day0.adjustment.errors.zeroDelta"));
      return;
    }

    const trimmedReason = adjustReason.trim();
    if (trimmedReason.length === 0) {
      setAdjustError(t("day0.adjustment.errors.reasonRequired"));
      return;
    }

    adjustPreviewAbortRef.current?.abort();
    const controller = new AbortController();
    adjustPreviewAbortRef.current = controller;
    const seq = ++adjustPreviewSeqRef.current;
    setAdjustPreviewBusy(true);
    setAdjustPreview(null);

    try {
      const csrfToken = await fetchCsrfToken();
      if (seq !== adjustPreviewSeqRef.current || controller.signal.aborted) {
        return;
      }
      const res = await fetch(
        `/api/v1/accounts/${adjustAccount.id}/adjustments/preview`,
        {
          method: "POST",
          credentials: "include",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({
            day: adjustDay,
            deltaMinor: parsedDelta.toString(),
            currency: adjustAccount.currency,
            reason: trimmedReason,
          }),
        },
      );
      if (seq !== adjustPreviewSeqRef.current || controller.signal.aborted) {
        return;
      }
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setAdjustError(mapAdjustApiError(res.status, errJson.code, adjustAccount));
        return;
      }
      const data = (await res.json()) as {
        preview: BalanceAdjustmentPreviewData;
      };
      if (seq !== adjustPreviewSeqRef.current || controller.signal.aborted) {
        return;
      }
      setAdjustPreview(data.preview);
    } catch (err) {
      if (
        seq !== adjustPreviewSeqRef.current ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      setAdjustError(t("day0.adjustment.errors.generic"));
    } finally {
      if (seq === adjustPreviewSeqRef.current) {
        setAdjustPreviewBusy(false);
      }
    }
  };

  const handleSubmitAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustAccount || !adjustPreview) return;
    const trimmedReason = adjustReason.trim();
    if (trimmedReason.length === 0) {
      setAdjustError(t("day0.adjustment.errors.reasonRequired"));
      return;
    }
    if (!adjustConfirmed) {
      setAdjustError(t("day0.adjustment.errors.confirmRequired"));
      return;
    }

    setAdjustSubmitting(true);
    setAdjustError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/accounts/${adjustAccount.id}/adjustments`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("acct-adjust"),
          },
          body: JSON.stringify({
            revision: adjustPreview.accountRevision,
            day: adjustPreview.day,
            deltaMinor: adjustPreview.deltaMinor,
            currency: adjustPreview.currency,
            reason: trimmedReason,
            expectedBeforeMinor: adjustPreview.beforeMinor,
            confirm: true,
          }),
        },
      );
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        if (
          errJson.code === "REVISION_CONFLICT" ||
          errJson.code === "BALANCE_DRIFT_CONFLICT"
        ) {
          setAdjustPreview(null);
          setAdjustConfirmed(false);
        }
        setAdjustError(mapAdjustApiError(res.status, errJson.code, adjustAccount));
        return;
      }
      handleAdjustDialogOpenChange(false);
      await loadAccounts(showArchived);
    } catch {
      setAdjustError(t("day0.adjustment.errors.generic"));
    } finally {
      setAdjustSubmitting(false);
    }
  };

  const activeAccounts = React.useMemo(
    () => accounts.filter((a) => a.archivedAt === null),
    [accounts],
  );

  // Exact minor-unit totals grouped strictly per currency (never mixed without FX, excluding unknown opening balances)
  const { totalsByCurrency, unknownActiveCount } = React.useMemo(() => {
    const totals = new Map<string, bigint>();
    let unknownCount = 0;
    for (const acc of activeAccounts) {
      if (acc.openingState === "unknown" || acc.balanceMinor === null) {
        unknownCount += 1;
        continue;
      }
      const prev = totals.get(acc.currency) ?? 0n;
      totals.set(acc.currency, prev + BigInt(acc.balanceMinor));
    }
    return {
      totalsByCurrency: [...totals.entries()],
      unknownActiveCount: unknownCount,
    };
  }, [activeAccounts]);

  const { roots, childrenByParent, accountById } = React.useMemo(() => {
    const byId = new Map<string, AccountItemDto>(
      accounts.map((a) => [a.id, a]),
    );
    const childrenMap = new Map<string, AccountItemDto[]>();
    const rootList: AccountItemDto[] = [];

    for (const acc of accounts) {
      if (acc.parentAccountId && byId.has(acc.parentAccountId)) {
        const list = childrenMap.get(acc.parentAccountId) ?? [];
        list.push(acc);
        childrenMap.set(acc.parentAccountId, list);
      } else {
        rootList.push(acc);
      }
    }
    return {
      roots: rootList,
      childrenByParent: childrenMap,
      accountById: byId,
    };
  }, [accounts]);

  const renderAccountNode = (
    acc: AccountItemDto,
    depth: number,
    visited: Set<string>,
  ): React.JSX.Element | null => {
    if (visited.has(acc.id)) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(acc.id);

    const children = childrenByParent.get(acc.id) ?? [];
    const isUnknown =
      acc.openingState === "unknown" || acc.balanceMinor === null;
    const balMinor = !isUnknown ? BigInt(acc.balanceMinor!) : null;
    const openMinor =
      acc.openingState !== "unknown" && acc.openingBalanceMinor !== null
        ? BigInt(acc.openingBalanceMinor)
        : null;
    const isArchived = acc.archivedAt !== null;
    const isBusy = actionBusyId === acc.id;
    const parentAcc = acc.parentAccountId
      ? accountById.get(acc.parentAccountId)
      : undefined;

    return (
      <div key={acc.id} className="space-y-2">
        <div
          data-testid={`account-row-${acc.id}`}
          className={`flex flex-col gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3.5 transition sm:flex-row sm:items-center sm:justify-between ${
            isArchived ? "opacity-75" : ""
          }`}
        >
          <div className="flex min-w-0 items-start gap-3">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-surface-2)] text-[var(--tr-accent-soft-fg)]">
              {getKindIcon(acc.kind)}
            </div>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-sm font-bold text-[var(--tr-fg)]">
                  {acc.name}
                </span>
                <Badge variant="default" className="px-2 py-0.5 text-[11px]">
                  {t(`accounts.kinds.${acc.kind}`)}
                </Badge>
                <Badge
                  variant={acc.visibility === "shared" ? "accent" : "outline"}
                  data-testid={`account-scope-${acc.id}`}
                  className="px-2 py-0.5 text-[11px]"
                >
                  {acc.visibility === "shared" ? (
                    <Users className="h-3 w-3" aria-hidden="true" />
                  ) : (
                    <Lock className="h-3 w-3" aria-hidden="true" />
                  )}
                  {t(`accounts.scopes.${acc.visibility}`)}
                </Badge>
                {isUnknown && day0Ready ? (
                  <Badge variant="warn" className="px-2 py-0.5 text-[11px]">
                    {t("day0.opening.unknownBadge")}
                  </Badge>
                ) : null}
                {isArchived ? (
                  <Badge variant="warn" className="px-2 py-0.5 text-[11px]">
                    {t("accounts.archivedBadge")}
                  </Badge>
                ) : null}
              </div>
              <p className="tr-muted tr-tabular text-xs">
                {openMinor !== null ? (
                  <MoneyAmount>
                    {t("accounts.openingInfo", {
                      amount: formatMoney(
                        { minor: openMinor, currency: acc.currency },
                        fmtLocale,
                      ),
                      day: acc.openingBalanceOn,
                    })}
                  </MoneyAmount>
                ) : (
                  t("accounts.openingInfo", {
                    amount: day0Ready
                      ? t("day0.opening.unknownBadge")
                      : "—",
                    day: acc.openingBalanceOn,
                  })
                )}
                {parentAcc
                  ? ` · ${t("accounts.parentInfo", { parent: parentAcc.name })}`
                  : ""}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 sm:justify-end">
            <div className="text-left sm:text-right">
              <MoneyAmount
                as="p"
                testId={`account-balance-${acc.id}`}
                className={`tr-balance-kpi ${
                  balMinor !== null && balMinor < 0n
                    ? "text-[var(--tr-danger)]"
                    : ""
                }`}
              >
                {balMinor !== null
                  ? formatMoney(
                      { minor: balMinor, currency: acc.currency },
                      fmtLocale,
                    )
                  : "—"}
              </MoneyAmount>
              <p className="tr-muted tr-mono text-[11px]">{acc.currency}</p>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {onNavigate && !isArchived ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    onNavigate(
                      `/transactions?accountId=${encodeURIComponent(acc.id)}`,
                    )
                  }
                  data-testid={`account-transactions-${acc.id}`}
                >
                  <span>{t("nav.transactionsShort")}</span>
                </Button>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => openEditDialog(acc)}
                disabled={isBusy}
                data-testid={`account-edit-${acc.id}`}
                aria-label={`${t("accounts.edit")} ${acc.name}`}
              >
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("accounts.edit")}</span>
              </Button>
              {!isArchived && !isUnknown && day0Ready ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => openAdjustDialog(acc)}
                  disabled={isBusy}
                  data-testid={`account-adjust-${acc.id}`}
                  aria-label={`${t("day0.adjustment.actionButton")} ${acc.name}`}
                >
                  <Scale className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("day0.adjustment.actionButton")}</span>
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  if (isArchived) {
                    void handleToggleArchive(acc);
                  } else {
                    setPendingArchiveAccount(acc);
                  }
                }}
                disabled={isBusy}
                data-testid={
                  isArchived
                    ? `account-unarchive-${acc.id}`
                    : `account-archive-${acc.id}`
                }
                aria-label={`${t(
                  isArchived ? "accounts.unarchive" : "accounts.archive",
                )} ${acc.name}`}
              >
                {isArchived ? (
                  <ArchiveRestore className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {t(isArchived ? "accounts.unarchive" : "accounts.archive")}
                </span>
              </Button>
            </div>
          </div>
        </div>

        {children.length > 0 && depth < 8 ? (
          <div className="ml-4 space-y-2 border-l-2 border-[var(--tr-border)] pl-3 sm:ml-7 sm:pl-4">
            {children.map((child) =>
              renderAccountNode(child, depth + 1, nextVisited),
            )}
          </div>
        ) : null}
      </div>
    );
  };

  React.useEffect(() => {
    if (
      initialCreateOpen &&
      status === "ready" &&
      !didAutoOpenCreateRef.current
    ) {
      didAutoOpenCreateRef.current = true;
      openCreateDialog();
    }
  }, [initialCreateOpen, status]);

  const isEmptyDay0 =
    status === "ready" && accounts.length === 0 && !showArchived;

  const accountSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (status !== "ready") return [];
    const sigs: TresoSignalId[] = [];
    const active = accounts.filter((a) => !a.archivedAt);
    if (!showArchived && active.length === 0) {
      sigs.push("day0_no_accounts");
    }
    if (active.some((a) => a.openingState === "unknown")) {
      sigs.push("opening_balance_unknown");
    }
    return sigs;
  }, [status, accounts, showArchived]);

  useTresoScreen({
    screenId: "accounts",
    subTab: showArchived
      ? "archived"
      : dialogOpen
        ? editingAccount
          ? "edit"
          : "create"
        : "list",
    realSignals: accountSignals,
    entityHint: "account",
    dataState:
      status === "loading" ? "loading" : status === "error" ? "error" : "ready",
  });

  useTresoFocusTarget("account.opening", () => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid^="account-row-"], [data-testid="accounts-create-btn"], [data-testid="accounts-view"]',
    );
    focusDomElementSafely(el);
  });

  return (
    <div data-testid="accounts-view" className="mx-auto max-w-5xl space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h1 className="tr-heading text-xl font-bold tracking-tight sm:text-2xl">
            {t("accounts.title")}
          </h1>
          <p className="tr-muted text-sm">{t("accounts.subtitle")}</p>
        </div>

        {!isEmptyDay0 ? (
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-1.5">
              <Switch
                id="accounts-show-archived"
                checked={showArchived}
                onCheckedChange={setShowArchived}
                aria-label={t("accounts.showArchived")}
                data-testid="accounts-show-archived"
              />
              <label
                htmlFor="accounts-show-archived"
                className="cursor-pointer text-xs font-semibold"
              >
                {t("accounts.showArchived")}
              </label>
            </div>

            <Button
              variant="primary"
              size="md"
              onClick={openCreateDialog}
              data-testid="accounts-create-btn"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{t("accounts.addAccount")}</span>
            </Button>
          </div>
        ) : null}
      </div>

      {dataHealthEnabled && onOpenDataHealth ? (
        <React.Suspense fallback={null}>
          <DataHealthInlineCard
            view={view}
            report="accounts"
            accountId={initialAccountId ?? undefined}
            onOpenDataHealth={onOpenDataHealth}
            onNavigate={onNavigate}
          />
        </React.Suspense>
      ) : null}

      {actionError ? (
        <StatePanel
          state="error"
          testId="accounts-action-error"
          title={t("accounts.errorTitle")}
          description={actionError}
          className="py-4"
        />
      ) : null}

      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="accounts-loading-state"
          title={t("accounts.loadingTitle")}
          description={t("accounts.loadingDescription")}
        />
      ) : status === "error" ? (
        <StatePanel
          state="error"
          testId="accounts-error-state"
          title={t("accounts.errorTitle")}
          description={t("accounts.errorDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => void loadAccounts(showArchived)}
            >
              {t("common.retry")}
            </Button>
          }
        />
      ) : accounts.length === 0 ? (
        <StatePanel
          state="empty"
          testId="accounts-empty-state"
          title={t("accounts.emptyTitle")}
          description={t("accounts.emptyDescription")}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                variant="primary"
                size="md"
                onClick={openCreateDialog}
                data-testid={
                  isEmptyDay0 ? "accounts-create-btn" : "accounts-empty-create-btn"
                }
                className="min-h-[44px]"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{t("accounts.createFirst")}</span>
              </Button>
              {onNavigate ? (
                <Button
                  variant="secondary"
                  size="md"
                  onClick={() => onNavigate("/import")}
                  data-testid="accounts-day0-import-btn"
                  className="min-h-[44px]"
                >
                  <span>{t("nav.import")}</span>
                </Button>
              ) : null}
            </div>
          }
        />
      ) : (
        <>
          {totalsByCurrency.length > 0 || unknownActiveCount > 0 ? (
            <Card data-testid="accounts-summary">
              <CardContent className="space-y-2.5 py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold">{t("accounts.summaryTitle")}</h2>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="accent" className="tr-tabular">
                      {t("accounts.activeCount", {
                        count: activeAccounts.length,
                      })}
                    </Badge>
                    {asOfDay ? (
                      <Badge variant="outline" className="tr-mono">
                        {t("accounts.asOfDate", { day: asOfDay })}
                      </Badge>
                    ) : null}
                  </div>
                </div>
                {totalsByCurrency.length > 0 ? (
                  <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3">
                    {totalsByCurrency.map(([currency, totalMinor]) => (
                      <div
                        key={currency}
                        className="tr-surface-subtle space-y-0.5 p-2.5"
                      >
                        <p className="tr-muted tr-mono text-[11px] font-semibold">
                          {currency}
                        </p>
                        <MoneyAmount
                          as="p"
                          className="tr-balance-kpi break-words text-base sm:text-lg"
                          minor={totalMinor}
                          currency={currency}
                          locale={fmtLocale}
                        />
                      </div>
                    ))}
                  </div>
                ) : null}
                {unknownActiveCount > 0 && day0Ready ? (
                  <p
                    data-testid="accounts-unknown-summary-note"
                    className="tr-muted text-xs"
                  >
                    {t("day0.opening.unknownAccountSummaryNote", {
                      count: unknownActiveCount,
                    })}
                  </p>
                ) : null}
              </CardContent>
            </Card>
          ) : null}

          <section aria-label={t("accounts.title")} className="space-y-2.5">
            {roots.map((acc) => renderAccountNode(acc, 0, new Set()))}
          </section>

          <p className="tr-muted text-xs">{t("accounts.archiveHistoryHint")}</p>
        </>
      )}

      <Dialog open={dialogOpen} onOpenChange={handleDialogOpenChange}>
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="account-form-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {editingAccount
                ? t("accounts.dialog.editTitle")
                : t("accounts.dialog.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {editingAccount
                ? t("accounts.dialog.editDescription")
                : t("accounts.dialog.createDescription")}
            </DialogDescription>
          </DialogHeader>

          <form
            onSubmit={handleSubmit(onSubmit)}
            noValidate
            className="space-y-4"
            data-testid="account-form"
          >
            {formError ? (
              <div
                role="alert"
                data-testid="account-form-error"
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
              >
                {formError}
              </div>
            ) : null}

            <div className="space-y-1.5">
              <label
                htmlFor="account-form-name"
                className="block text-xs font-semibold"
              >
                {t("accounts.dialog.nameLabel")}
              </label>
              <input
                id="account-form-name"
                type="text"
                maxLength={120}
                placeholder={t("accounts.dialog.namePlaceholder")}
                data-testid="account-form-name"
                className={INPUT_CLASS}
                {...register("name")}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="account-form-kind"
                  className="block text-xs font-semibold"
                >
                  {t("accounts.dialog.kindLabel")}
                </label>
                <Controller
                  control={control}
                  name="kind"
                  render={({ field }) => (
                    <Select
                      value={field.value}
                      onValueChange={(v) => field.onChange(v as AccountKind)}
                    >
                      <SelectTrigger
                        id="account-form-kind"
                        data-testid="account-form-kind"
                        aria-label={t("accounts.dialog.kindLabel")}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {ACCOUNT_KINDS.map((kind) => (
                            <SelectItem key={kind} value={kind}>
                              {t(`accounts.kinds.${kind}`)}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  )}
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="account-form-currency"
                  className="block text-xs font-semibold"
                >
                  {t("accounts.dialog.currencyLabel")}
                </label>
                <Controller
                  control={control}
                  name="currency"
                  render={({ field }) => (
                    <Select
                      value={field.value}
                      onValueChange={handleCurrencyChange}
                    >
                      <SelectTrigger
                        id="account-form-currency"
                        data-testid="account-form-currency"
                        aria-label={t("accounts.dialog.currencyLabel")}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {SUPPORTED_CURRENCIES.map((cur) => (
                            <SelectItem key={cur} value={cur}>
                              {cur}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  )}
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="account-form-visibility"
                  className="block text-xs font-semibold"
                >
                  {t("accounts.dialog.scopeLabel")}
                </label>
                {editingAccount ? (
                  <div className="space-y-1 pt-1">
                    <Badge
                      variant={
                        editingAccount.visibility === "shared"
                          ? "accent"
                          : "outline"
                      }
                    >
                      {t(`accounts.scopes.${editingAccount.visibility}`)}
                    </Badge>
                    <p className="tr-muted text-[11px]">
                      {t("accounts.dialog.scopeImmutableHint")}
                    </p>
                  </div>
                ) : (
                  <Controller
                    control={control}
                    name="visibility"
                    render={({ field }) => (
                      <Select
                        value={field.value}
                        onValueChange={(v) => field.onChange(v as Visibility)}
                      >
                        <SelectTrigger
                          id="account-form-visibility"
                          data-testid="account-form-visibility"
                          aria-label={t("accounts.dialog.scopeLabel")}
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
                    )}
                  />
                )}
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="account-form-parent"
                  className="block text-xs font-semibold"
                >
                  {t("accounts.dialog.parentLabel")}
                </label>
                <Controller
                  control={control}
                  name="parentAccountId"
                  render={({ field }) => (
                    <Select value={field.value} onValueChange={field.onChange}>
                      <SelectTrigger
                        id="account-form-parent"
                        data-testid="account-form-parent"
                        aria-label={t("accounts.dialog.parentLabel")}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value={NO_PARENT_VALUE}>
                            {t("accounts.dialog.parentNone")}
                          </SelectItem>
                          {editingAccount?.parentAccountId &&
                          !eligibleParents.some(
                            (p) => p.id === editingAccount.parentAccountId,
                          ) ? (
                            <SelectItem value={editingAccount.parentAccountId}>
                              {accountById.get(editingAccount.parentAccountId)
                                ?.name ?? t("accounts.archivedBadge")}
                            </SelectItem>
                          ) : null}
                          {eligibleParents.map((parent) => (
                            <SelectItem key={parent.id} value={parent.id}>
                              {parent.name} ({parent.currency})
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  )}
                />
              </div>
            </div>

            {editingAccount ? (
              <React.Suspense fallback={null}>
                <OpeningBalance
                  key={`${editingAccount.id}:${selectedCurrency}`}
                  context="account"
                  currency={selectedCurrency}
                  locale={locale}
                  preview={editOpeningPreview}
                  allowKeep
                  busy={editOpeningBusy}
                  isDirty={editOpeningFlow.dirty || editOpeningFlow.failed}
                  defaultFirstDay={editingAccount.openingBalanceOn}
                  defaultLastDay={asOfDay || editingAccount.openingBalanceOn}
                  defaultInitialMinor={editingAccount.openingBalanceMinor}
                  externalError={editOpeningFlow.error}
                  onDirtyChange={() => {
                    cancelEditOpeningPreview();
                    setEditOpeningPreview(null);
                    setEditOpeningFlow((prev) => markOpeningAnchorDirty(prev));
                  }}
                  onApplyAnchor={handlePreviewAccountOpening}
                />
              </React.Suspense>
            ) : (
              <div className="space-y-3">
                {day0Ready ? (
                  <div className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
                    <Controller
                      control={control}
                      name="openingUnknown"
                      render={({ field }) => (
                        <Switch
                          id="account-form-opening-unknown"
                          checked={field.value}
                          onCheckedChange={field.onChange}
                          data-testid="account-form-opening-unknown"
                        />
                      )}
                    />
                    <label
                      htmlFor="account-form-opening-unknown"
                      className="cursor-pointer space-y-0.5 text-xs"
                    >
                      <span className="block font-semibold text-[var(--tr-fg)]">
                        {t("day0.opening.paths.unknown")}
                      </span>
                      <span className="tr-muted block text-[11px]">
                        {t("day0.opening.paths.unknownHint")}
                      </span>
                    </label>
                  </div>
                ) : null}

                <div className="grid gap-3 sm:grid-cols-2">
                  {!isOpeningUnknown ? (
                    <div className="space-y-1.5">
                      <label
                        htmlFor="account-form-opening-balance"
                        className="block text-xs font-semibold"
                      >
                        {t("accounts.dialog.openingBalanceLabel")}
                      </label>
                      <input
                        id="account-form-opening-balance"
                        type="text"
                        inputMode="decimal"
                        data-testid="account-form-opening-balance"
                        className={`${INPUT_CLASS} tr-mono`}
                        {...register("openingBalanceText")}
                      />
                      <p className="tr-muted text-[11px]">
                        {t("accounts.dialog.openingBalanceHint", {
                          scale: activeCurrencyScale,
                          currency: selectedCurrency,
                        })}
                      </p>
                    </div>
                  ) : null}

                  <div className="space-y-1.5">
                    <label
                      htmlFor="account-form-opening-date"
                      className="block text-xs font-semibold"
                    >
                      {t("accounts.dialog.openingDateLabel")}
                    </label>
                    <input
                      id="account-form-opening-date"
                      type="date"
                      data-testid="account-form-opening-date"
                      className={`${INPUT_CLASS} tr-mono`}
                      {...register("openingBalanceOn")}
                    />
                  </div>
                </div>
              </div>
            )}

            <DialogFooter>
              <DialogClose asChild>
                <Button variant="secondary" size="md">
                  {t("common.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={
                  isSubmitting ||
                  (editingAccount !== null &&
                    !canSubmitWithOpeningFlow({
                      state: editOpeningFlow,
                      busy: editOpeningBusy,
                      requiresAcceptance: false,
                    }))
                }
                data-testid="account-form-submit"
              >
                {isSubmitting
                  ? t("accounts.dialog.submitting")
                  : editingAccount
                    ? t("accounts.dialog.submitEdit")
                    : t("accounts.dialog.submitCreate")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={adjustAccount !== null}
        onOpenChange={handleAdjustDialogOpenChange}
      >
        <DialogContent data-testid="balance-adjustment-dialog">
          {adjustAccount && day0Ready ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {t("day0.adjustment.title", { account: adjustAccount.name })}
                </DialogTitle>
                <DialogDescription>
                  {t("day0.adjustment.description", {
                    currency: adjustAccount.currency,
                  })}
                </DialogDescription>
              </DialogHeader>

              <form
                onSubmit={(e) => void handleSubmitAdjustment(e)}
                className="space-y-4"
                noValidate
              >
                {adjustError ? (
                  <div
                    role="alert"
                    data-testid="adjustment-form-error"
                    className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-surface-2)] px-3 py-2 text-xs text-[var(--tr-danger)]"
                  >
                    {adjustError}
                  </div>
                ) : null}

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="adjust-form-day"
                      className="block text-xs font-semibold"
                    >
                      {t("day0.adjustment.dayLabel")}
                    </label>
                    <input
                      id="adjust-form-day"
                      type="date"
                      min={adjustAccount.openingBalanceOn}
                      value={adjustDay}
                      disabled={adjustSubmitting}
                      onChange={(e) => {
                        setAdjustDay(e.target.value);
                        invalidateAdjustPreview();
                      }}
                      data-testid="adjustment-form-day"
                      className={`${INPUT_CLASS} tr-mono`}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="adjust-form-delta"
                      className="block text-xs font-semibold"
                    >
                      {t("day0.adjustment.deltaLabel", {
                        currency: adjustAccount.currency,
                      })}
                    </label>
                    <input
                      id="adjust-form-delta"
                      type="text"
                      inputMode="decimal"
                      value={adjustDeltaText}
                      disabled={adjustSubmitting}
                      onChange={(e) => {
                        setAdjustDeltaText(e.target.value);
                        invalidateAdjustPreview();
                      }}
                      placeholder="-15.00"
                      data-testid="adjustment-form-delta"
                      className={`${INPUT_CLASS} tr-mono`}
                    />
                    <p className="tr-muted text-[11px]">
                      {t("day0.adjustment.deltaHint", {
                        currency: adjustAccount.currency,
                        scale: currencyScale(adjustAccount.currency),
                      })}
                    </p>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="adjust-form-reason"
                    className="block text-xs font-semibold"
                  >
                    {t("day0.adjustment.reasonLabel")}
                  </label>
                  <textarea
                    id="adjust-form-reason"
                    rows={2}
                    maxLength={500}
                    value={adjustReason}
                    disabled={adjustSubmitting}
                    onChange={(e) => {
                      setAdjustReason(e.target.value);
                      invalidateAdjustPreview();
                    }}
                    placeholder={t("day0.adjustment.reasonPlaceholder")}
                    data-testid="adjustment-form-reason"
                    className={INPUT_CLASS}
                  />
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void handlePreviewAdjustment()}
                    disabled={adjustPreviewBusy || adjustSubmitting}
                    data-testid="adjustment-preview-button"
                  >
                    {adjustPreviewBusy
                      ? t("day0.adjustment.previewing")
                      : t("day0.adjustment.previewButton")}
                  </Button>
                </div>

                {adjustPreview ? (
                  <div
                    data-testid="adjustment-preview-panel"
                    className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5"
                  >
                    <p className="text-xs font-semibold text-[var(--tr-fg)]">
                      {t("day0.adjustment.previewTitle", {
                        day: adjustPreview.day,
                      })}
                    </p>
                    <dl className="grid grid-cols-2 gap-y-1.5 text-xs">
                      <dt className="tr-muted">
                        {t("day0.adjustment.beforeLabel")}
                      </dt>
                      <MoneyAmount
                        as="dd"
                        className="tr-tabular text-right font-semibold text-[var(--tr-fg)]"
                      >
                        {formatMoney(
                          {
                            minor: BigInt(adjustPreview.beforeMinor),
                            currency: adjustPreview.currency,
                          },
                          fmtLocale,
                        )}
                      </MoneyAmount>
                      <dt className="tr-muted">
                        {t("day0.adjustment.deltaRowLabel")}
                      </dt>
                      <MoneyAmount
                        as="dd"
                        className="tr-tabular text-right font-semibold text-[var(--tr-fg)]"
                      >
                        {formatMoney(
                          {
                            minor: BigInt(adjustPreview.deltaMinor),
                            currency: adjustPreview.currency,
                          },
                          fmtLocale,
                        )}
                      </MoneyAmount>
                      <dt className="font-semibold text-[var(--tr-fg)]">
                        {t("day0.adjustment.afterLabel")}
                      </dt>
                      <MoneyAmount
                        as="dd"
                        testId="adjustment-preview-after"
                        className="tr-tabular text-right font-bold text-[var(--tr-fg)]"
                      >
                        {formatMoney(
                          {
                            minor: BigInt(adjustPreview.afterMinor),
                            currency: adjustPreview.currency,
                          },
                          fmtLocale,
                        )}
                      </MoneyAmount>
                    </dl>
                    <p className="tr-muted text-[11px]">
                      {t("day0.adjustment.isolationNote", {
                        day: adjustPreview.day,
                      })}
                    </p>

                    <div className="flex items-start gap-2.5 border-t border-[var(--tr-border)] pt-2.5">
                      <Switch
                        id="adjust-form-confirm"
                        checked={adjustConfirmed}
                        disabled={adjustSubmitting}
                        onCheckedChange={setAdjustConfirmed}
                        data-testid="adjustment-form-confirm"
                      />
                      <label
                        htmlFor="adjust-form-confirm"
                        className="cursor-pointer text-xs font-medium text-[var(--tr-fg)]"
                      >
                        {t("day0.adjustment.confirmLabel", {
                          before: privacyMasked
                            ? PRIVACY_MASK_TEXT
                            : formatMoney(
                                {
                                  minor: BigInt(adjustPreview.beforeMinor),
                                  currency: adjustPreview.currency,
                                },
                                fmtLocale,
                              ),
                          after: privacyMasked
                            ? PRIVACY_MASK_TEXT
                            : formatMoney(
                                {
                                  minor: BigInt(adjustPreview.afterMinor),
                                  currency: adjustPreview.currency,
                                },
                                fmtLocale,
                              ),
                          day: adjustPreview.day,
                        })}
                      </label>
                    </div>
                  </div>
                ) : null}

                <DialogFooter>
                  <DialogClose asChild>
                    <Button variant="secondary" size="md">
                      {t("common.cancel")}
                    </Button>
                  </DialogClose>
                  <Button
                    type="submit"
                    variant="primary"
                    size="md"
                    disabled={
                      adjustSubmitting ||
                      adjustPreviewBusy ||
                      adjustPreview === null ||
                      !adjustConfirmed
                    }
                    data-testid="adjustment-form-submit"
                  >
                    {adjustSubmitting
                      ? t("day0.adjustment.submitting")
                      : t("day0.adjustment.submitButton")}
                  </Button>
                </DialogFooter>
              </form>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      <ConfirmDestructiveDialog
        open={pendingArchiveAccount !== null}
        onOpenChange={(open) => {
          if (!open) setPendingArchiveAccount(null);
        }}
        testId="account-archive-confirm-dialog"
        confirmTestId="account-archive-confirm"
        cancelTestId="account-archive-cancel"
        variant="warn"
        title={t("confirm.accountArchiveTitle", {
          name: pendingArchiveAccount?.name ?? "",
        })}
        description={t("confirm.accountArchiveDesc")}
        confirmLabel={t("confirm.accountArchiveAction")}
        confirmingLabel={t("confirm.archiving")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={
          pendingArchiveAccount !== null &&
          actionBusyId === pendingArchiveAccount.id
        }
        onConfirm={async () => {
          if (!pendingArchiveAccount) return;
          const target = pendingArchiveAccount;
          await handleToggleArchive(target);
          setPendingArchiveAccount(null);
        }}
      />
    </div>
  );
}
