import {
  assertNoCardSecretsInText,
  formatMinorDecimal,
  isAllowedOkiCashKindGroup,
  minor,
  OKI_CASH_EVENT_KINDS,
  OKI_CASH_KINDS,
  OKI_STATEMENT_KINDS,
  type OkiAccountForm,
  type OkiCashEventKind,
  type OkiCashKind,
  type OkiGroup,
  type OkiStatementKind,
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
  AlertTriangle,
  Building2,
  Calendar,
  CalendarCheck2,
  CheckCircle2,
  FileCheck2,
  Info,
  Plus,
  ReceiptText,
  RefreshCw,
  Scale,
  ShieldCheck,
  UserCheck,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  getMemberDisplayName,
  useHouseholdMembers,
} from "../components/EntityPickers.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import type { TresoScreenDataState } from "../treso/context/TresoContext.js";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import { presentIssue } from "../lib/presentIssue.js";
import { extractApiErrorCode } from "./metalsChartUtils.js";
import {
  allowedOkiGroupsForTarget,
  compatibleOkiEventKindsForSignedAmount,
  defaultOkiGroupForTarget,
  deriveOkiAnnualView,
  mapOkiErrorKey,
  type OkiStatementItemPayload,
  type OkiYearSummaryPayload,
} from "./okiSummaryModel.js";

export interface OkiClassificationItemDto {
  readonly id: string;
  readonly okiAccountId: string;
  readonly instrumentId: string | null;
  readonly instrumentSymbol: string | null;
  readonly bondPositionId: string | null;
  readonly bondSeries: string | null;
  readonly cashKind: OkiCashKind | null;
  readonly validFrom: string;
  readonly validTo: string | null;
  readonly okiGroup: OkiGroup;
  readonly article: string | null;
  readonly source: string;
  readonly confirmed: boolean;
  readonly notes: string | null;
}

export interface OkiEffectiveTargetDto {
  readonly targetKey: string;
  readonly targetKind: "instrument" | "bond_position" | "cash";
  readonly instrumentId: string | null;
  readonly instrumentSymbol: string | null;
  readonly instrumentKind: string | null;
  readonly bondPositionId: string | null;
  readonly bondSeries: string | null;
  readonly cashKind: OkiCashKind | null;
  readonly effectiveGroup: OkiGroup;
  readonly conflict: boolean;
  readonly evidenceCount: number;
}

export interface OkiAccountDetailPayload {
  readonly id: string;
  readonly portfolioId: string;
  readonly portfolioName: string;
  readonly portfolioCurrency: string;
  readonly visibility: Visibility;
  readonly taxpayerId: string;
  readonly taxpayerConfirmed: boolean;
  readonly institutionName: string;
  readonly accountForm: OkiAccountForm;
  readonly openedOn: string;
  readonly closedOn: string | null;
  readonly fundException: boolean;
  readonly fundExceptionBasis: string | null;
  readonly fundExceptionSource: string | null;
  readonly notes: string | null;
  readonly revision: string;
  readonly classifications: readonly OkiClassificationItemDto[];
  readonly effectiveTargets: readonly OkiEffectiveTargetDto[];
}

export interface OkiInstrumentOption {
  readonly id: string;
  readonly symbol: string;
  readonly name: string;
}

export interface OkiDayItemDto {
  readonly portfolioId: string;
  readonly day: string;
  readonly group: OkiGroup;
  readonly minor: string | null;
  readonly sourceDay: string | null;
  readonly missing: readonly string[];
}

export interface OkiCashEventItemDto {
  readonly id: string;
  readonly okiAccountId: string;
  readonly portfolioId: string;
  readonly transactionId: string | null;
  readonly eventKind: OkiCashEventKind;
  readonly eventDay: string;
  readonly lastValuationDay: string | null;
  readonly settledOn: string | null;
  readonly cashKind: OkiCashKind;
  readonly currency: string;
  readonly amountMinor: string;
  readonly plnMinor: string | null;
  readonly fxRateDay: string | null;
  readonly confirmed: boolean;
  readonly source: string;
  readonly externalRef: string | null;
  readonly notes: string | null;
}

export interface OkiDaysPayload {
  readonly okiAccountId: string;
  readonly portfolioId: string;
  readonly year: number;
  readonly runId: string | null;
  readonly generation: number | null;
  readonly complete: boolean;
  readonly valuedCount: number;
  readonly carriedCount: number;
  readonly outageCount: number;
  readonly days: readonly OkiDayItemDto[];
  readonly events: readonly OkiCashEventItemDto[];
}

export interface OkiSettlementTransactionCandidateDto {
  readonly id: string;
  readonly accountId: string;
  readonly bookedOn: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
}

export interface OkiSettlementTransactionsPayload {
  readonly okiAccountId: string;
  readonly portfolioId: string;
  readonly settlementAccountId: string | null;
  readonly settlementAccountName: string | null;
  readonly settlementAccountCurrency: string | null;
  readonly transactions: readonly OkiSettlementTransactionCandidateDto[];
}

export interface OkiProps {
  readonly accountIdOrPortfolioId: string;
  readonly instruments?: readonly OkiInstrumentOption[];
  readonly view?: View;
  readonly canWrite?: boolean;
  readonly onUpdated?: () => void;
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

function createIdempotencyKey(prefix = "oki-cls"): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}`;
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
  });
  if (!res.ok) throw new Error("CSRF_FAILED");
  const body = (await res.json()) as { csrfToken?: string };
  if (!body.csrfToken) throw new Error("CSRF_MISSING");
  return body.csrfToken;
}

function groupBadgeVariant(
  group: OkiGroup,
  conflict: boolean,
): "default" | "accent" | "warn" | "danger" | "outline" {
  if (conflict || group === "unclassified") return "warn";
  switch (group) {
    case "savings":
      return "accent";
    case "investment":
      return "default";
    case "non_exempt":
      return "danger";
  }
}

const EVENT_CURRENCIES = ["PLN", "EUR", "USD", "GBP", "CHF"] as const;
const MAX_VISIBLE_DAILY_ROWS = 60;

export function Oki({
  accountIdOrPortfolioId,
  instruments = [],
  view,
  canWrite: canWriteProp,
  onUpdated,
}: OkiProps): React.ReactElement {
  const { t, i18n } = useTranslation();
  const fmtLocale = getFormattingLocale(i18n.language as UiLocaleId);
  const { memberMap } = useHouseholdMembers(true);
  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [account, setAccount] = React.useState<OkiAccountDetailPayload | null>(
    null,
  );
  const [canWriteApi, setCanWriteApi] = React.useState(false);
  const [errorKey, setErrorKey] = React.useState<string | null>(null);
  const [toastMessage, setToastMessage] = React.useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [targetKind, setTargetKind] = React.useState<
    "instrument" | "bond_position" | "cash"
  >("cash");
  const [selectedInstrumentId, setSelectedInstrumentId] = React.useState("");
  const [selectedBondId, setSelectedBondId] = React.useState("");
  const [selectedCashKind, setSelectedCashKind] =
    React.useState<OkiCashKind>("pln_cash");
  const [formGroup, setFormGroup] = React.useState<OkiGroup>("savings");
  const [formArticle, setFormArticle] = React.useState("art. 26 ust. 1 pkt 1");
  const [formSource, setFormSource] = React.useState("");
  const [formValidFrom, setFormValidFrom] = React.useState("2027-01-01");
  const [formValidTo, setFormValidTo] = React.useState("");
  const [formConfirmed, setFormConfirmed] = React.useState(true);
  const [formReplaceExisting, setFormReplaceExisting] = React.useState(false);
  const [formErrorKey, setFormErrorKey] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [, setOkiNsReady] = React.useState(false);

  const [selectedYear, setSelectedYear] = React.useState<number>(() =>
    new Date().getUTCFullYear(),
  );
  const [yearDraft, setYearDraft] = React.useState<string>(() =>
    String(new Date().getUTCFullYear()),
  );
  const [showOutagesOnly, setShowOutagesOnly] = React.useState(false);
  const [daysStatus, setDaysStatus] = React.useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [daysPayload, setDaysPayload] = React.useState<OkiDaysPayload | null>(
    null,
  );

  const [eventDialogOpen, setEventDialogOpen] = React.useState(false);
  const [eventCashSource, setEventCashSource] = React.useState<
    "ledger" | "external"
  >("external");
  const [settlementTxStatus, setSettlementTxStatus] = React.useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [settlementTxPayload, setSettlementTxPayload] =
    React.useState<OkiSettlementTransactionsPayload | null>(null);
  const [selectedSettlementTxId, setSelectedSettlementTxId] =
    React.useState("");
  const [eventKind, setEventKind] = React.useState<OkiCashEventKind>("deposit");
  const [eventDay, setEventDay] = React.useState("2027-01-01");
  const [eventLastValDay, setEventLastValDay] = React.useState("");
  const [eventSettledOn, setEventSettledOn] = React.useState("");
  const [eventCashKind, setEventCashKind] =
    React.useState<OkiCashKind>("pln_cash");
  const [eventCurrency, setEventCurrency] = React.useState<string>("PLN");
  const [eventAmount, setEventAmount] = React.useState("");
  const [eventSource, setEventSource] = React.useState("");
  const [eventExternalRef, setEventExternalRef] = React.useState("");
  const [eventNotes, setEventNotes] = React.useState("");
  const [eventErrorKey, setEventErrorKey] = React.useState<string | null>(null);
  const [savingEvent, setSavingEvent] = React.useState(false);

  const mountedRef = React.useRef(true);
  const activeAccountKeyRef = React.useRef(accountIdOrPortfolioId);
  const requestSeqRef = React.useRef(0);
  const loadAbortRef = React.useRef<AbortController | null>(null);
  const daysSeqRef = React.useRef(0);
  const daysAbortRef = React.useRef<AbortController | null>(null);
  const settlementTxSeqRef = React.useRef(0);
  const settlementTxAbortRef = React.useRef<AbortController | null>(null);
  const eventCashSourceTouchedRef = React.useRef(false);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      daysAbortRef.current?.abort();
      daysAbortRef.current = null;
      settlementTxAbortRef.current?.abort();
      settlementTxAbortRef.current = null;
    };
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    void ensureNamespacesLoaded(["oki"])
      .then(() => {
        if (!cancelled && mountedRef.current) {
          setOkiNsReady(true);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const canWrite = canWriteProp ?? canWriteApi;

  const loadAccount = React.useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++requestSeqRef.current;
    const targetKey = accountIdOrPortfolioId;

    const isStale = () =>
      !mountedRef.current ||
      controller.signal.aborted ||
      seq !== requestSeqRef.current ||
      activeAccountKeyRef.current !== targetKey;

    try {
      const res = await fetch(
        `/api/v1/oki/accounts/${encodeURIComponent(targetKey)}`,
        {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        },
      );
      if (isStale()) return;
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        if (isStale()) return;
        setErrorKey(mapOkiErrorKey(extractApiErrorCode(errBody), res.status));
        setStatus("error");
        return;
      }
      const json = (await res.json()) as {
        account: OkiAccountDetailPayload;
        canWrite: boolean;
      };
      if (isStale()) return;
      setAccount(json.account);
      setCanWriteApi(json.canWrite);
      setErrorKey(null);
      setStatus("ready");
      const openedYear = Number.parseInt(json.account.openedOn.slice(0, 4), 10);
      if (Number.isInteger(openedYear) && openedYear >= 1999) {
        setSelectedYear((prev) => (prev < openedYear ? openedYear : prev));
      }
    } catch {
      if (isStale()) return;
      setErrorKey("oki.errors.generic");
      setStatus("error");
    }
  }, [accountIdOrPortfolioId]);

  const loadDays = React.useCallback(
    async (okiId: string, year: number) => {
      daysAbortRef.current?.abort();
      const controller = new AbortController();
      daysAbortRef.current = controller;
      const seq = ++daysSeqRef.current;
      const targetKey = activeAccountKeyRef.current;

      const isStale = () =>
        !mountedRef.current ||
        controller.signal.aborted ||
        seq !== daysSeqRef.current ||
        activeAccountKeyRef.current !== targetKey;

      setDaysStatus("loading");
      try {
        const res = await fetch(
          `/api/v1/oki/${encodeURIComponent(okiId)}/days?year=${encodeURIComponent(String(year))}`,
          {
            credentials: "include",
            cache: "no-store",
            signal: controller.signal,
          },
        );
        if (isStale()) return;
        if (!res.ok) {
          setDaysStatus("error");
          return;
        }
        const json = (await res.json()) as OkiDaysPayload;
        if (isStale()) return;
        setDaysPayload(json);
        setDaysStatus("ready");
      } catch {
        if (isStale()) return;
        setDaysStatus("error");
      }
    },
    [],
  );

  const loadSettlementTransactions = React.useCallback(async (okiId: string) => {
    settlementTxAbortRef.current?.abort();
    const controller = new AbortController();
    settlementTxAbortRef.current = controller;
    const seq = ++settlementTxSeqRef.current;
    const targetKey = activeAccountKeyRef.current;

    const isStale = () =>
      !mountedRef.current ||
      controller.signal.aborted ||
      seq !== settlementTxSeqRef.current ||
      activeAccountKeyRef.current !== targetKey;

    setSettlementTxStatus("loading");
    try {
      const res = await fetch(
        `/api/v1/oki/${encodeURIComponent(okiId)}/settlement-transactions?limit=50`,
        {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        },
      );
      if (isStale()) return;
      if (!res.ok) {
        setSettlementTxStatus("error");
        return;
      }
      const json = (await res.json()) as OkiSettlementTransactionsPayload;
      if (isStale()) return;
      setSettlementTxPayload(json);
      setSettlementTxStatus("ready");
      if (!eventCashSourceTouchedRef.current) {
        setEventCashSource(
          json.settlementAccountId !== null ? "ledger" : "external",
        );
      }
    } catch {
      if (isStale()) return;
      setSettlementTxStatus("error");
    }
  }, []);

  React.useEffect(() => {
    activeAccountKeyRef.current = accountIdOrPortfolioId;
    setStatus("loading");
    setErrorKey(null);
    setToastMessage(null);
    setDialogOpen(false);
    setEventDialogOpen(false);
    setSettlementTxPayload(null);
    setSettlementTxStatus("idle");
    setSelectedSettlementTxId("");
    setDaysPayload(null);
    setDaysStatus("idle");
    setShowOutagesOnly(false);
    void loadAccount();
    return () => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      daysAbortRef.current?.abort();
      daysAbortRef.current = null;
      settlementTxAbortRef.current?.abort();
      settlementTxAbortRef.current = null;
    };
  }, [accountIdOrPortfolioId, loadAccount]);

  React.useEffect(() => {
    if (!eventDialogOpen) {
      settlementTxAbortRef.current?.abort();
      settlementTxAbortRef.current = null;
    }
  }, [eventDialogOpen]);

  React.useEffect(() => {
    setYearDraft(String(selectedYear));
    setShowOutagesOnly(false);
  }, [selectedYear]);

  const commitYearDraft = () => {
    const trimmed = yearDraft.trim();
    if (/^\d{4}$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (parsed >= 1999 && parsed <= 2100) {
        if (parsed !== selectedYear) {
          setSelectedYear(parsed);
        }
        return;
      }
    }
    setYearDraft(String(selectedYear));
  };

  React.useEffect(() => {
    if (!account) return;
    void loadDays(account.id, selectedYear);
  }, [account, selectedYear, loadDays]);

  const applySettlementTransaction = (
    tx: OkiSettlementTransactionCandidateDto,
  ) => {
    const signedMinor = BigInt(tx.amountMinor);
    const absMinor = signedMinor < 0n ? -signedMinor : signedMinor;
    const compatibleKinds = compatibleOkiEventKindsForSignedAmount(signedMinor);
    const nextKind: OkiCashEventKind = compatibleKinds.includes(eventKind)
      ? eventKind
      : compatibleKinds[0]!;
    setSelectedSettlementTxId(tx.id);
    setEventKind(nextKind);
    setEventDay(tx.bookedOn);
    setEventCurrency(tx.currency);
    setEventAmount(formatMinorDecimal(absMinor, tx.currency));
    setEventCashKind(
      nextKind === "receivable"
        ? "settlement_receivable"
        : tx.currency === "PLN"
          ? "pln_cash"
          : "foreign_cash",
    );
    setEventErrorKey(null);
  };

  const openEventDialog = () => {
    eventCashSourceTouchedRef.current = false;
    setEventErrorKey(null);
    setEventCashSource("ledger");
    setSelectedSettlementTxId("");
    setSettlementTxPayload(null);
    setSettlementTxStatus("idle");
    setEventKind("deposit");
    setEventDay(account?.openedOn ?? `${selectedYear}-01-01`);
    setEventLastValDay("");
    setEventSettledOn("");
    setEventCashKind("pln_cash");
    setEventCurrency("PLN");
    setEventAmount("");
    setEventSource("");
    setEventExternalRef("");
    setEventNotes("");
    setEventDialogOpen(true);
    if (account) {
      void loadSettlementTransactions(account.id);
    }
  };

  const selectedSettlementTx =
    eventCashSource === "ledger"
      ? (settlementTxPayload?.transactions.find(
          (tx) => tx.id === selectedSettlementTxId,
        ) ?? null)
      : null;
  const isLedgerTxLocked =
    eventCashSource === "ledger" && selectedSettlementTx !== null;
  const availableEventKinds: readonly OkiCashEventKind[] = selectedSettlementTx
    ? compatibleOkiEventKindsForSignedAmount(
        BigInt(selectedSettlementTx.amountMinor),
      )
    : OKI_CASH_EVENT_KINDS;
  const availableEventCurrencies = React.useMemo(
    () => [...new Set([...EVENT_CURRENCIES, eventCurrency])],
    [eventCurrency],
  );

  const handleSaveEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!account) return;
    setEventErrorKey(null);

    if (eventCashSource === "ledger" && !selectedSettlementTx) {
      setEventErrorKey("oki.errors.settlementTxRequired");
      return;
    }

    let amountMinorBigInt: bigint;
    let resolvedEventDay = eventDay;
    let resolvedCurrency = eventCurrency;
    if (eventCashSource === "ledger" && selectedSettlementTx) {
      const signedMinor = BigInt(selectedSettlementTx.amountMinor);
      amountMinorBigInt = signedMinor < 0n ? -signedMinor : signedMinor;
      resolvedEventDay = selectedSettlementTx.bookedOn;
      resolvedCurrency = selectedSettlementTx.currency;
    } else {
      try {
        amountMinorBigInt = minor(eventAmount.trim(), eventCurrency);
      } catch {
        setEventErrorKey("oki.errors.invalidAmount");
        return;
      }
      if (amountMinorBigInt <= 0n) {
        setEventErrorKey("oki.errors.invalidAmount");
        return;
      }
    }

    const trimmedSource = eventSource.trim();
    const trimmedRef = eventExternalRef.trim();
    const trimmedNotes = eventNotes.trim();
    try {
      assertNoCardSecretsInText(trimmedSource, "source");
      if (trimmedRef) assertNoCardSecretsInText(trimmedRef, "externalRef");
      if (trimmedNotes) assertNoCardSecretsInText(trimmedNotes, "notes");
    } catch (err) {
      if (err instanceof ValidationError) {
        setEventErrorKey("oki.errors.generic");
        return;
      }
      throw err;
    }

    const isTransfer =
      eventKind === "transfer_in" || eventKind === "transfer_out";
    if (isTransfer && !eventLastValDay.trim()) {
      setEventErrorKey("oki.errors.transferCutoverRequired");
      return;
    }

    const targetKey = accountIdOrPortfolioId;
    const isSaveStale = () =>
      !mountedRef.current || activeAccountKeyRef.current !== targetKey;

    setSavingEvent(true);
    try {
      const csrfToken = await fetchCsrfToken();
      if (isSaveStale()) return;
      const res = await fetch(`/api/v1/oki/${account.id}/events`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("oki-ev"),
        },
        body: JSON.stringify({
          ...(eventCashSource === "ledger" && selectedSettlementTx
            ? { transactionId: selectedSettlementTx.id }
            : {}),
          eventKind,
          eventDay: resolvedEventDay,
          lastValuationDay:
            isTransfer && eventLastValDay.trim()
              ? eventLastValDay.trim()
              : null,
          settledOn:
            eventKind === "receivable" && eventSettledOn.trim()
              ? eventSettledOn.trim()
              : null,
          cashKind: eventCashKind,
          currency: resolvedCurrency,
          amountMinor: amountMinorBigInt.toString(10),
          confirmed: true,
          source: trimmedSource,
          externalRef: trimmedRef || null,
          notes: trimmedNotes || null,
        }),
      });
      if (isSaveStale()) return;
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        if (isSaveStale()) return;
        setEventErrorKey(
          mapOkiErrorKey(extractApiErrorCode(errBody), res.status),
        );
        return;
      }
      setEventDialogOpen(false);
      setToastMessage(t("oki.events.savedToast"));
      const evYear = Number.parseInt(resolvedEventDay.slice(0, 4), 10);
      const reloadYear =
        Number.isInteger(evYear) && evYear >= 1999 ? evYear : selectedYear;
      if (reloadYear !== selectedYear) {
        setSelectedYear(reloadYear);
      } else {
        await loadDays(account.id, reloadYear);
      }
      if (isSaveStale()) return;
      onUpdated?.();
    } catch {
      if (isSaveStale()) return;
      setEventErrorKey("oki.errors.generic");
    } finally {
      if (mountedRef.current) {
        setSavingEvent(false);
      }
    }
  };

  const openClassificationDialog = (preset?: OkiEffectiveTargetDto) => {
    setFormErrorKey(null);
    if (preset) {
      const nextCashKind = preset.cashKind ?? "pln_cash";
      setTargetKind(preset.targetKind);
      if (preset.instrumentId) setSelectedInstrumentId(preset.instrumentId);
      if (preset.bondPositionId) setSelectedBondId(preset.bondPositionId);
      if (preset.cashKind) setSelectedCashKind(preset.cashKind);
      const candidateGroup: OkiGroup =
        preset.effectiveGroup === "unclassified"
          ? defaultOkiGroupForTarget(preset.targetKind, nextCashKind)
          : preset.effectiveGroup;
      const safeGroup: OkiGroup =
        preset.targetKind === "cash" &&
        !isAllowedOkiCashKindGroup(nextCashKind, candidateGroup)
          ? defaultOkiGroupForTarget("cash", nextCashKind)
          : candidateGroup;
      setFormGroup(safeGroup);
      setFormArticle(
        preset.targetKind === "cash"
          ? "art. 26 ust. 1 pkt 1"
          : "art. 26 ust. 1 pkt 2",
      );
      setFormReplaceExisting(preset.conflict);
    } else {
      const firstInst = instruments[0]?.id ?? "";
      setTargetKind(firstInst ? "instrument" : "cash");
      setSelectedInstrumentId(firstInst);
      setSelectedBondId("");
      setSelectedCashKind("pln_cash");
      setFormGroup(firstInst ? "investment" : "savings");
      setFormArticle(
        firstInst ? "art. 26 ust. 1 pkt 2" : "art. 26 ust. 1 pkt 1",
      );
      setFormReplaceExisting(false);
    }
    setFormSource("");
    setFormValidFrom(account?.openedOn ?? "2027-01-01");
    setFormValidTo("");
    setFormConfirmed(true);
    setDialogOpen(true);
  };

  const handleSaveClassification = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!account) return;
    setFormErrorKey(null);

    if (
      targetKind === "cash" &&
      !isAllowedOkiCashKindGroup(selectedCashKind, formGroup)
    ) {
      setFormErrorKey("oki.errors.invalidCashClassification");
      return;
    }

    const trimmedArticle = formArticle.trim();
    const trimmedSource = formSource.trim();
    try {
      if (trimmedArticle) assertNoCardSecretsInText(trimmedArticle, "article");
      assertNoCardSecretsInText(trimmedSource, "source");
    } catch (err) {
      if (err instanceof ValidationError) {
        setFormErrorKey("oki.errors.generic");
        return;
      }
      throw err;
    }

    let target:
      | { kind: "instrument"; instrumentId: string }
      | { kind: "bond_position"; bondPositionId: string }
      | { kind: "cash"; cashKind: OkiCashKind };
    if (targetKind === "instrument") {
      if (!selectedInstrumentId) {
        setFormErrorKey("oki.errors.notFound");
        return;
      }
      target = { kind: "instrument", instrumentId: selectedInstrumentId };
    } else if (targetKind === "bond_position") {
      if (!selectedBondId) {
        setFormErrorKey("oki.errors.notFound");
        return;
      }
      target = { kind: "bond_position", bondPositionId: selectedBondId };
    } else {
      target = { kind: "cash", cashKind: selectedCashKind };
    }

    const targetKey = accountIdOrPortfolioId;
    const isSaveStale = () =>
      !mountedRef.current || activeAccountKeyRef.current !== targetKey;

    setSaving(true);
    try {
      const csrfToken = await fetchCsrfToken();
      if (isSaveStale()) return;
      const res = await fetch(`/api/v1/oki/${account.id}/classification`, {
        method: "PUT",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey(),
        },
        body: JSON.stringify({
          target,
          group: formGroup,
          article: trimmedArticle || null,
          source: trimmedSource,
          validFrom: formValidFrom,
          validTo: formValidTo.trim() || null,
          confirmed: formConfirmed,
          replaceExisting: formReplaceExisting,
        }),
      });
      if (isSaveStale()) return;
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        if (isSaveStale()) return;
        setFormErrorKey(
          mapOkiErrorKey(extractApiErrorCode(errBody), res.status),
        );
        return;
      }
      setDialogOpen(false);
      setToastMessage(t("oki.savedToast"));
      await loadAccount();
      if (isSaveStale()) return;
      onUpdated?.();
    } catch {
      if (isSaveStale()) return;
      setFormErrorKey("oki.errors.generic");
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  if (status === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="oki-panel-loading"
        title={t("oki.loadingTitle")}
        description={t("oki.loadingDescription")}
      />
    );
  }

  if (status === "error" || !account) {
    return (
      <StatePanel
        state="error"
        testId="oki-panel-error"
        title={t("oki.errorTitle")}
        description={t(errorKey ?? "oki.errors.generic")}
        action={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void loadAccount()}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("common.retry")}</span>
          </Button>
        }
      />
    );
  }

  const bondOptions = account.effectiveTargets.filter(
    (item) => item.targetKind === "bond_position" && item.bondPositionId,
  );

  return (
    <Card data-testid="oki-account-card">
      <CardHeader className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck
              className="h-4 w-4 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <CardTitle className="text-base">{t("oki.title")}</CardTitle>
            <Badge variant="accent">{t("oki.pit38ExcludedBadge")}</Badge>
            {account.fundException ? (
              <Badge variant="outline">{t("oki.fundExceptionBadge")}</Badge>
            ) : null}
          </div>
          <CardDescription>{t("oki.description")}</CardDescription>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={t("oki.refreshButton")}
            title={t("oki.refreshButton")}
            onClick={() => void loadAccount()}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          {canWrite ? (
            <>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={openEventDialog}
                data-testid="oki-add-event-btn"
              >
                <ReceiptText className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("oki.events.addButton")}</span>
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => openClassificationDialog()}
                data-testid="oki-add-classification-btn"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("oki.addClassificationButton")}</span>
              </Button>
            </>
          ) : null}
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {/* Explicit OKI statutory rule banner: NO contribution-limit bar */}
        <div
          className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
          data-testid="oki-no-deposit-cap-notice"
        >
          <Info
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
          <div className="space-y-0.5">
            <p className="font-semibold text-[var(--tr-fg)]">
              {t("oki.noContributionLimitTitle")}
            </p>
            <p className="tr-muted">{t("oki.noContributionLimitNotice")}</p>
          </div>
        </div>

        {/* Account identity metadata */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
            <div className="tr-muted flex items-center gap-1.5 text-xs">
              <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("oki.taxpayerLabel")}</span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-semibold">
                {getMemberDisplayName(
                  memberMap.get(account.taxpayerId),
                  t("pickers.householdMember", {
                    defaultValue: "Household member",
                  }),
                )}
              </span>
              {account.taxpayerConfirmed ? (
                <Badge variant="accent">
                  <CheckCircle2 className="mr-1 h-3 w-3" aria-hidden="true" />
                  {t("oki.taxpayerConfirmedBadge")}
                </Badge>
              ) : null}
            </div>
          </div>

          <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
            <div className="tr-muted flex items-center gap-1.5 text-xs">
              <Building2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("oki.institutionLabel")}</span>
            </div>
            <p className="mt-1 text-sm font-semibold">
              {account.institutionName}
            </p>
          </div>

          <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
            <div className="tr-muted flex items-center gap-1.5 text-xs">
              <FileCheck2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("oki.accountFormLabel")}</span>
            </div>
            <p className="mt-1 text-sm font-semibold">
              {t(`oki.forms.${account.accountForm}`)}
            </p>
          </div>

          <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
            <div className="tr-muted text-xs">{t("oki.openedOnLabel")}</div>
            <p className="tr-tabular mt-1 text-sm font-semibold">
              {account.openedOn}
              {account.closedOn ? ` → ${account.closedOn}` : ""}
            </p>
          </div>
        </div>

        {toastMessage ? (
          <p
            role="status"
            className="text-xs font-medium text-[var(--tr-accent)]"
          >
            {toastMessage}
          </p>
        ) : null}

        {/* Effective Art. 26 asset qualifications */}
        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]">
            {t("oki.classificationsHeading")}
          </h3>

          {account.effectiveTargets.length === 0 ? (
            <p className="tr-muted rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3 text-xs">
              {t("oki.classificationsEmpty")}
            </p>
          ) : (
            <div className="divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
              {account.effectiveTargets.map((target) => {
                const label =
                  target.targetKind === "instrument"
                    ? (target.instrumentSymbol ?? target.instrumentId ?? "—")
                    : target.targetKind === "bond_position"
                      ? (target.bondSeries ?? target.bondPositionId ?? "—")
                      : target.cashKind
                        ? t(`oki.cashKinds.${target.cashKind}`)
                        : "—";
                return (
                  <div
                    key={target.targetKey}
                    className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs"
                    data-testid={`oki-target-${target.targetKey}`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[var(--tr-fg)]">
                          {label}
                        </span>
                        <Badge
                          variant={groupBadgeVariant(
                            target.effectiveGroup,
                            target.conflict,
                          )}
                        >
                          {t(`oki.groupBadges.${target.effectiveGroup}`)}
                        </Badge>
                        {target.conflict ? (
                          <Badge variant="warn">
                            <AlertTriangle
                              className="mr-1 h-3 w-3"
                              aria-hidden="true"
                            />
                            {t("oki.conflictBadge")}
                          </Badge>
                        ) : null}
                      </div>
                      <p className="tr-muted">
                        {t("oki.evidenceCount", {
                          count: target.evidenceCount,
                        })}
                      </p>
                    </div>

                    {canWrite ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => openClassificationDialog(target)}
                      >
                        {t("oki.addClassificationButton")}
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Recorded evidence history */}
        {account.classifications.length > 0 ? (
          <div className="space-y-1.5">
            {account.classifications.map((cls) => (
              <div
                key={cls.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-3 py-2 text-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold">
                      {cls.instrumentSymbol ??
                        cls.bondSeries ??
                        (cls.cashKind ? t(`oki.cashKinds.${cls.cashKind}`) : "—")}
                    </span>
                    <Badge variant={groupBadgeVariant(cls.okiGroup, false)}>
                      {t(`oki.groupBadges.${cls.okiGroup}`)}
                    </Badge>
                    <Badge variant={cls.confirmed ? "accent" : "outline"}>
                      {cls.confirmed
                        ? t("oki.confirmedBadge")
                        : t("oki.unconfirmedBadge")}
                    </Badge>
                  </div>
                  <p className="tr-muted">
                    {cls.article ?? "—"} · {cls.source} ·{" "}
                    {t("oki.validRange", {
                      from: cls.validFrom,
                      to: cls.validTo ?? t("oki.validOpenEnded"),
                    })}
                  </p>
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {/* Daily Art. 24 valuations & outages */}
        <div
          className="space-y-3 border-t border-[var(--tr-border)] pt-4"
          data-testid="oki-daily-section"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <Calendar
                  className="h-3.5 w-3.5 text-[var(--tr-accent)]"
                  aria-hidden="true"
                />
                <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]">
                  {t("oki.daily.heading")}
                </h3>
                {daysPayload?.generation ? (
                  <Badge variant="outline">
                    {t("oki.daily.generationBadge", {
                      generation: daysPayload.generation,
                    })}
                  </Badge>
                ) : (
                  <Badge variant="outline">{t("oki.daily.noRunBadge")}</Badge>
                )}
              </div>
              <p className="tr-muted text-xs">{t("oki.daily.description")}</p>
            </div>

            <div className="flex items-center gap-2">
              <label
                htmlFor="oki-days-year"
                className="tr-muted text-xs font-medium"
              >
                {t("oki.daily.yearLabel")}
              </label>
              <input
                id="oki-days-year"
                type="text"
                inputMode="numeric"
                maxLength={4}
                value={yearDraft}
                onChange={(e) => {
                  const raw = e.target.value.replace(/[^\d]/g, "").slice(0, 4);
                  setYearDraft(raw);
                  if (raw.length === 4) {
                    const next = Number.parseInt(raw, 10);
                    if (next >= 1999 && next <= 2100) {
                      setSelectedYear(next);
                    }
                  }
                }}
                onBlur={commitYearDraft}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitYearDraft();
                  }
                }}
                className="min-h-[34px] w-24 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs text-[var(--tr-fg)]"
              />
            </div>
          </div>

          {daysPayload ? (
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="accent">
                {t("oki.daily.valuedCount", { count: daysPayload.valuedCount })}
              </Badge>
              <Badge variant="outline">
                {t("oki.daily.carriedCount", {
                  count: daysPayload.carriedCount,
                })}
              </Badge>
              {daysPayload.outageCount > 0 ? (
                <>
                  <Badge variant="warn" data-testid="oki-outage-count-badge">
                    <AlertTriangle
                      className="mr-1 h-3 w-3"
                      aria-hidden="true"
                    />
                    {t("oki.daily.outageCount", {
                      count: daysPayload.outageCount,
                    })}
                  </Badge>
                  <Button
                    type="button"
                    variant={showOutagesOnly ? "primary" : "secondary"}
                    size="sm"
                    aria-pressed={showOutagesOnly}
                    data-testid="oki-outages-only-toggle"
                    onClick={() => setShowOutagesOnly((prev) => !prev)}
                  >
                    {t("oki.daily.outagesOnlyToggle")}
                  </Button>
                </>
              ) : null}
            </div>
          ) : null}

          {daysStatus === "loading" ? (
            <p className="tr-muted text-xs">{t("oki.daily.loading")}</p>
          ) : !daysPayload || daysPayload.days.length === 0 ? (
            <p className="tr-muted rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3 text-xs">
              {t("oki.daily.empty", { year: selectedYear })}
            </p>
          ) : (() => {
              const activeOutagesOnly =
                showOutagesOnly && daysPayload.outageCount > 0;
              const filteredDays = activeOutagesOnly
                ? daysPayload.days.filter(
                    (row) => row.minor === null || row.missing.length > 0,
                  )
                : daysPayload.days;
              const sortedDays = [...filteredDays].sort((a, b) =>
                a.day !== b.day
                  ? b.day.localeCompare(a.day)
                  : a.group.localeCompare(b.group),
              );
              const visibleDays = sortedDays.slice(0, MAX_VISIBLE_DAILY_ROWS);
              return (
                <div className="space-y-2">
                  {sortedDays.length > MAX_VISIBLE_DAILY_ROWS ? (
                    <p className="tr-muted text-xs">
                      {t("oki.daily.truncatedNotice", {
                        shown: visibleDays.length,
                        total: sortedDays.length,
                        year: selectedYear,
                      })}
                    </p>
                  ) : null}
                  {/* Mobile stacked cards (<640px) */}
                  <div className="space-y-2 sm:hidden" data-testid="oki-daily-mobile-cards">
                    {visibleDays.map((row) => {
                      const isOutage =
                        row.minor === null || row.missing.length > 0;
                      const isCarried =
                        !isOutage &&
                        row.sourceDay !== null &&
                        row.sourceDay < row.day;
                      return (
                        <div
                          key={`${row.day}-${row.group}`}
                          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-1.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="tr-tabular font-semibold">
                              {row.day}
                            </span>
                            <Badge variant={groupBadgeVariant(row.group, false)}>
                              {t(`oki.groupBadges.${row.group}`)}
                            </Badge>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="tr-tabular font-semibold">
                              {row.minor !== null ? (
                                <MoneyAmount>
                                  {formatMoney(
                                    { minor: BigInt(row.minor), currency: "PLN" },
                                    fmtLocale,
                                  )}
                                </MoneyAmount>
                              ) : (
                                <span className="text-[var(--tr-warn)]">
                                  {t("oki.daily.outageBadge")}
                                </span>
                              )}
                            </span>
                            {isOutage ? (
                              <Badge variant="warn">
                                {t("oki.daily.outageBadge")}
                              </Badge>
                            ) : isCarried ? (
                              <Badge variant="outline">
                                {t("oki.daily.carriedBadge")}
                              </Badge>
                            ) : (
                              <Badge variant="accent">
                                {t("oki.daily.okBadge")}
                              </Badge>
                            )}
                          </div>
                          {row.sourceDay ? (
                            <p className="tr-muted tr-tabular">
                              {t("oki.daily.columns.sourceDay")}: {row.sourceDay}
                            </p>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                  <div className="hidden overflow-x-auto rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] sm:block">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead className="bg-[var(--tr-surface-2)] text-[var(--tr-fg-muted)]">
                        <tr>
                          <th scope="col" className="px-3 py-2 font-semibold">
                            {t("oki.daily.columns.day")}
                          </th>
                          <th scope="col" className="px-3 py-2 font-semibold">
                            {t("oki.daily.columns.group")}
                          </th>
                          <th
                            scope="col"
                            className="px-3 py-2 text-right font-semibold"
                          >
                            {t("oki.daily.columns.value")}
                          </th>
                          <th scope="col" className="px-3 py-2 font-semibold">
                            {t("oki.daily.columns.sourceDay")}
                          </th>
                          <th scope="col" className="px-3 py-2 font-semibold">
                            {t("oki.daily.columns.status")}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--tr-border)]">
                        {visibleDays.map((row) => {
                          const isOutage =
                            row.minor === null || row.missing.length > 0;
                          const isCarried =
                            !isOutage &&
                            row.sourceDay !== null &&
                            row.sourceDay < row.day;
                          return (
                            <tr key={`${row.day}-${row.group}`}>
                              <td className="tr-tabular whitespace-nowrap px-3 py-2 font-medium">
                                {row.day}
                              </td>
                              <td className="whitespace-nowrap px-3 py-2">
                                <Badge
                                  variant={groupBadgeVariant(row.group, false)}
                                >
                                  {t(`oki.groupBadges.${row.group}`)}
                                </Badge>
                              </td>
                              <td className="tr-tabular whitespace-nowrap px-3 py-2 text-right font-semibold">
                                {row.minor !== null ? (
                                  <MoneyAmount>
                                    {formatMoney(
                                      { minor: BigInt(row.minor), currency: "PLN" },
                                      fmtLocale,
                                    )}
                                  </MoneyAmount>
                                ) : (
                                  <span className="text-[var(--tr-warn)]">
                                    {t("oki.daily.outageBadge")}
                                  </span>
                                )}
                              </td>
                              <td className="tr-tabular whitespace-nowrap px-3 py-2">
                                {row.sourceDay ?? "—"}
                              </td>
                              <td className="px-3 py-2">
                                {isOutage ? (
                                  <div className="flex flex-wrap items-center gap-1">
                                    <Badge variant="warn">
                                      {t("oki.daily.outageBadge")}
                                    </Badge>
                                    <span className="tr-muted">
                                      {row.missing.join(", ")}
                                    </span>
                                  </div>
                                ) : isCarried ? (
                                  <Badge variant="outline">
                                    {t("oki.daily.carriedBadge")}
                                  </Badge>
                                ) : (
                                  <Badge variant="accent">
                                    {t("oki.daily.okBadge")}
                                  </Badge>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })()}
        </div>

        {/* Confirmed institution events */}
        <div
          className="space-y-2 border-t border-[var(--tr-border)] pt-4"
          data-testid="oki-events-section"
        >
          <div className="space-y-0.5">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]">
              {t("oki.events.heading")}
            </h3>
            <p className="tr-muted text-xs">{t("oki.events.description")}</p>
          </div>

          {!daysPayload || daysPayload.events.length === 0 ? (
            <p className="tr-muted rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3 text-xs">
              {t("oki.events.empty", { year: selectedYear })}
            </p>
          ) : (
            <div className="divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
              {daysPayload.events.map((ev) => (
                <div
                  key={ev.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="tr-tabular font-semibold">
                        {ev.eventDay}
                      </span>
                      <Badge variant="outline">
                        {t(`oki.events.kinds.${ev.eventKind}`)}
                      </Badge>
                      <span className="tr-muted">
                        {t(`oki.cashKinds.${ev.cashKind}`)}
                      </span>
                      {ev.transactionId ? (
                        <Badge variant="accent">
                          {t("oki.events.linkedTxBadge")}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="tr-muted">
                      {ev.source}
                      {ev.lastValuationDay
                        ? ` · ${t("oki.events.lastValDayInfo", { day: ev.lastValuationDay })}`
                        : ""}
                      {ev.fxRateDay
                        ? ` · ${t("oki.events.fxInfo", { day: ev.fxRateDay })}`
                        : ""}
                    </p>
                  </div>
                  <div className="tr-tabular text-right">
                    <div className="font-semibold">
                      <MoneyAmount>
                        {formatMoney(
                          { minor: BigInt(ev.amountMinor), currency: ev.currency },
                          fmtLocale,
                        )}
                      </MoneyAmount>
                    </div>
                    {ev.currency !== "PLN" && ev.plnMinor !== null ? (
                      <div className="tr-muted">
                        <MoneyAmount>
                          {formatMoney(
                            { minor: BigInt(ev.plnMinor), currency: "PLN" },
                            fmtLocale,
                          )}
                        </MoneyAmount>
                      </div>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Annual asset-value tax summary, OKI-IN reconciliation & May 31 payment */}
        <div className="border-t border-[var(--tr-border)] pt-4">
          {view !== "ours" ? (
            <OkiAnnualSummary
              year={selectedYear}
              view={view}
              canWrite={canWrite}
              onUpdated={() => {
                void loadDays(account.id, selectedYear);
                onUpdated?.();
              }}
            />
          ) : (
            <OkiAnnualSharedHiddenNotice />
          )}
        </div>
      </CardContent>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent closeLabel={t("common.close")}>
          <DialogHeader>
            <DialogTitle>{t("oki.dialog.title")}</DialogTitle>
            <DialogDescription>{t("oki.dialog.description")}</DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveClassification} className="space-y-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="oki-target-kind"
                  className="block text-xs font-semibold"
                >
                  {t("oki.dialog.targetKindLabel")}
                </label>
                <Select
                  value={targetKind}
                  onValueChange={(v) => {
                    const nextKind = v as
                      | "instrument"
                      | "bond_position"
                      | "cash";
                    setTargetKind(nextKind);
                    if (
                      nextKind === "cash" &&
                      !isAllowedOkiCashKindGroup(selectedCashKind, formGroup)
                    ) {
                      setFormGroup(
                        defaultOkiGroupForTarget("cash", selectedCashKind),
                      );
                    }
                  }}
                >
                  <SelectTrigger id="oki-target-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="instrument">
                        {t("oki.dialog.targetKinds.instrument")}
                      </SelectItem>
                      <SelectItem value="bond_position">
                        {t("oki.dialog.targetKinds.bond_position")}
                      </SelectItem>
                      <SelectItem value="cash">
                        {t("oki.dialog.targetKinds.cash")}
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              {targetKind === "instrument" ? (
                <div className="space-y-1.5">
                  <label
                    htmlFor="oki-instrument-select"
                    className="block text-xs font-semibold"
                  >
                    {t("oki.dialog.instrumentLabel")}
                  </label>
                  <Select
                    value={selectedInstrumentId}
                    onValueChange={setSelectedInstrumentId}
                    disabled={instruments.length === 0}
                  >
                    <SelectTrigger id="oki-instrument-select">
                      <SelectValue
                        placeholder={t("oki.dialog.instrumentPlaceholder")}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {instruments.map((inst) => (
                          <SelectItem key={inst.id} value={inst.id}>
                            {inst.symbol} · {inst.name}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                  {instruments.length === 0 ? (
                    <p className="tr-muted text-[11px]">
                      {t("oki.dialog.noInstrumentsHint")}
                    </p>
                  ) : null}
                </div>
              ) : targetKind === "bond_position" ? (
                <div className="space-y-1.5">
                  <label
                    htmlFor="oki-bond-select"
                    className="block text-xs font-semibold"
                  >
                    {t("oki.dialog.bondPositionLabel")}
                  </label>
                  <Select
                    value={selectedBondId}
                    onValueChange={setSelectedBondId}
                    disabled={bondOptions.length === 0}
                  >
                    <SelectTrigger id="oki-bond-select">
                      <SelectValue
                        placeholder={t("oki.dialog.bondPositionPlaceholder")}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {bondOptions.map((bp) => (
                          <SelectItem
                            key={bp.bondPositionId!}
                            value={bp.bondPositionId!}
                          >
                            {bp.bondSeries ?? bp.bondPositionId}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                  {bondOptions.length === 0 ? (
                    <p className="tr-muted text-[11px]">
                      {t("oki.dialog.noBondsHint")}
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-1.5">
                  <label
                    htmlFor="oki-cash-kind"
                    className="block text-xs font-semibold"
                  >
                    {t("oki.dialog.cashKindLabel")}
                  </label>
                  <Select
                    value={selectedCashKind}
                    onValueChange={(v) => {
                      const nextCashKind = v as OkiCashKind;
                      setSelectedCashKind(nextCashKind);
                      if (!isAllowedOkiCashKindGroup(nextCashKind, formGroup)) {
                        setFormGroup(
                          defaultOkiGroupForTarget("cash", nextCashKind),
                        );
                      }
                    }}
                  >
                    <SelectTrigger id="oki-cash-kind">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {OKI_CASH_KINDS.map((ck) => (
                          <SelectItem key={ck} value={ck}>
                            {t(`oki.cashKinds.${ck}`)}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="oki-group-select"
                className="block text-xs font-semibold"
              >
                {t("oki.dialog.groupLabel")}
              </label>
              <Select
                value={formGroup}
                onValueChange={(v) => setFormGroup(v as OkiGroup)}
              >
                <SelectTrigger id="oki-group-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {allowedOkiGroupsForTarget(targetKind, selectedCashKind).map(
                      (g) => (
                        <SelectItem key={g} value={g}>
                          {t(`oki.groups.${g}`)}
                        </SelectItem>
                      ),
                    )}
                  </SelectGroup>
                </SelectContent>
              </Select>
              {targetKind === "cash" ? (
                <p className="tr-muted text-[11px]">
                  {t("oki.dialog.cashGroupRestrictedHint")}
                </p>
              ) : null}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="oki-article-input"
                  className="block text-xs font-semibold"
                >
                  {t("oki.dialog.articleLabel")}
                </label>
                <input
                  id="oki-article-input"
                  type="text"
                  maxLength={160}
                  value={formArticle}
                  onChange={(e) => setFormArticle(e.target.value)}
                  placeholder={t("oki.dialog.articlePlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="oki-source-input"
                  className="block text-xs font-semibold"
                >
                  {t("oki.dialog.sourceLabel")}
                </label>
                <input
                  id="oki-source-input"
                  type="text"
                  maxLength={200}
                  required
                  value={formSource}
                  onChange={(e) => setFormSource(e.target.value)}
                  placeholder={t("oki.dialog.sourcePlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="oki-valid-from"
                  className="block text-xs font-semibold"
                >
                  {t("oki.dialog.validFromLabel")}
                </label>
                <input
                  id="oki-valid-from"
                  type="date"
                  required
                  value={formValidFrom}
                  onChange={(e) => setFormValidFrom(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="oki-valid-to"
                  className="block text-xs font-semibold"
                >
                  {t("oki.dialog.validToLabel")}
                </label>
                <input
                  id="oki-valid-to"
                  type="date"
                  value={formValidTo}
                  onChange={(e) => setFormValidTo(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <label className="tr-surface-subtle flex cursor-pointer items-center justify-between gap-3 rounded-[var(--tr-radius-sm)] px-3 py-2 text-xs">
              <div>
                <span className="block font-semibold">
                  {t("oki.dialog.confirmedLabel")}
                </span>
                <span className="tr-muted block">
                  {t("oki.dialog.confirmedHint")}
                </span>
              </div>
              <Switch
                checked={formConfirmed}
                onCheckedChange={setFormConfirmed}
                aria-label={t("oki.dialog.confirmedLabel")}
              />
            </label>

            <label className="tr-surface-subtle flex cursor-pointer items-center justify-between gap-3 rounded-[var(--tr-radius-sm)] px-3 py-2 text-xs">
              <div>
                <span className="block font-semibold">
                  {t("oki.dialog.replaceExistingLabel")}
                </span>
                <span className="tr-muted block">
                  {t("oki.dialog.replaceExistingHint")}
                </span>
              </div>
              <Switch
                checked={formReplaceExisting}
                onCheckedChange={setFormReplaceExisting}
                aria-label={t("oki.dialog.replaceExistingLabel")}
              />
            </label>

            {formErrorKey ? (
              <p
                role="alert"
                className="text-xs font-medium text-[var(--tr-danger)]"
              >
                {t(formErrorKey)}
              </p>
            ) : null}

            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="secondary" size="sm">
                  {t("common.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={saving}
                data-testid="oki-classification-submit"
              >
                {saving ? t("common.saving") : t("oki.dialog.saveButton")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={eventDialogOpen} onOpenChange={setEventDialogOpen}>
        <DialogContent closeLabel={t("common.close")}>
          <DialogHeader>
            <DialogTitle>{t("oki.events.dialog.title")}</DialogTitle>
            <DialogDescription>
              {t("oki.events.dialog.description")}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveEvent} className="space-y-3">
            {/* Explicit cash attribution source: settlement ledger transaction vs external cash */}
            <fieldset className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
              <legend className="px-1 text-xs font-semibold text-[var(--tr-fg)]">
                {t("oki.events.dialog.cashSourceLabel")}
              </legend>

              {settlementTxStatus === "loading" ? (
                <p
                  className="tr-muted text-xs"
                  data-testid="oki-settlement-tx-loading"
                >
                  {t("oki.events.dialog.settlementTxLoading")}
                </p>
              ) : settlementTxStatus === "error" ? (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <p className="text-[var(--tr-danger)]">
                    {t("oki.errors.settlementTxLoadFailed")}
                  </p>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void loadSettlementTransactions(account.id)}
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("common.retry")}</span>
                  </Button>
                </div>
              ) : null}

              <div className="space-y-2">
                {settlementTxPayload?.settlementAccountId !== null ? (
                  <label className="flex cursor-pointer items-start gap-2 text-xs">
                    <input
                      type="radio"
                      name="oki-event-cash-source"
                      value="ledger"
                      checked={eventCashSource === "ledger"}
                      onChange={() => {
                        eventCashSourceTouchedRef.current = true;
                        setEventCashSource("ledger");
                        setEventErrorKey(null);
                      }}
                      data-testid="oki-event-source-ledger"
                      className="mt-0.5"
                    />
                    <span className="space-y-0.5">
                      <span className="block font-semibold text-[var(--tr-fg)]">
                        {t("oki.events.dialog.cashSourceLedger")}
                      </span>
                      {settlementTxPayload?.settlementAccountName ? (
                        <span className="tr-muted block">
                          {t("oki.events.dialog.cashSourceLedgerHint", {
                            account: settlementTxPayload.settlementAccountName,
                          })}
                        </span>
                      ) : null}
                    </span>
                  </label>
                ) : settlementTxStatus === "ready" ? (
                  <p
                    className="tr-muted text-xs"
                    data-testid="oki-no-settlement-account-hint"
                  >
                    {t("oki.events.dialog.noSettlementAccountHint")}
                  </p>
                ) : null}

                <label className="flex cursor-pointer items-start gap-2 text-xs">
                  <input
                    type="radio"
                    name="oki-event-cash-source"
                    value="external"
                    checked={eventCashSource === "external"}
                    onChange={() => {
                      eventCashSourceTouchedRef.current = true;
                      setEventCashSource("external");
                      setSelectedSettlementTxId("");
                      setEventErrorKey(null);
                    }}
                    data-testid="oki-event-source-external"
                    className="mt-0.5"
                  />
                  <span className="space-y-0.5">
                    <span className="block font-semibold text-[var(--tr-fg)]">
                      {t("oki.events.dialog.cashSourceExternal")}
                    </span>
                    <span className="tr-muted block">
                      {t("oki.events.dialog.cashSourceExternalHint")}
                    </span>
                  </span>
                </label>
              </div>

              {eventCashSource === "ledger" &&
              settlementTxStatus === "ready" &&
              settlementTxPayload !== null &&
              settlementTxPayload.settlementAccountId !== null ? (
                <div className="space-y-1.5 pt-1">
                  <label
                    htmlFor="oki-event-settlement-tx"
                    className="block text-xs font-semibold"
                  >
                    {t("oki.events.dialog.settlementTxLabel")}
                  </label>
                  {settlementTxPayload.transactions.length === 0 ? (
                    <p
                      className="tr-muted text-xs"
                      data-testid="oki-settlement-tx-empty"
                    >
                      {t("oki.events.dialog.settlementTxEmpty", {
                        account:
                          settlementTxPayload.settlementAccountName ??
                          settlementTxPayload.settlementAccountId,
                      })}
                    </p>
                  ) : (
                    <>
                      <Select
                        value={selectedSettlementTxId}
                        onValueChange={(txId) => {
                          const found = settlementTxPayload.transactions.find(
                            (item) => item.id === txId,
                          );
                          if (found) applySettlementTransaction(found);
                        }}
                      >
                        <SelectTrigger
                          id="oki-event-settlement-tx"
                          data-testid="oki-event-settlement-tx-select"
                        >
                          <SelectValue
                            placeholder={t(
                              "oki.events.dialog.settlementTxPlaceholder",
                            )}
                          />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {settlementTxPayload.transactions.map((tx) => {
                              const rawAmt = BigInt(tx.amountMinor);
                              const sign = rawAmt > 0n ? "+" : "-";
                              const absAmt = rawAmt < 0n ? -rawAmt : rawAmt;
                              const labelText = [tx.payee, tx.title]
                                .filter((part) => part.trim().length > 0)
                                .join(" · ");
                              return (
                                <SelectItem key={tx.id} value={tx.id}>
                                  {tx.bookedOn} · {sign}
                                  {formatMinorDecimal(absAmt, tx.currency)}{" "}
                                  {tx.currency}
                                  {labelText ? ` · ${labelText}` : ""}
                                </SelectItem>
                              );
                            })}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                      {isLedgerTxLocked ? (
                        <p className="tr-muted text-[11px]">
                          {t("oki.events.dialog.settlementTxLockedHint")}
                        </p>
                      ) : null}
                    </>
                  )}
                </div>
              ) : null}

              {eventCashSource === "external" &&
              settlementTxPayload?.settlementAccountId ? (
                <div
                  className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] p-2.5 text-xs text-[var(--tr-warn-fg)]"
                  data-testid="oki-event-external-warning"
                >
                  <AlertTriangle
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <div className="space-y-0.5">
                    <p className="font-semibold">
                      {t("oki.events.dialog.externalCashWarningTitle")}
                    </p>
                    <p className="opacity-90">
                      {t("oki.events.dialog.externalCashWarningDesc", {
                        account:
                          settlementTxPayload.settlementAccountName ??
                          settlementTxPayload.settlementAccountId,
                      })}
                    </p>
                  </div>
                </div>
              ) : null}
            </fieldset>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="oki-event-kind"
                  className="block text-xs font-semibold"
                >
                  {t("oki.events.dialog.eventKindLabel")}
                </label>
                <Select
                  value={eventKind}
                  onValueChange={(v) => {
                    const next = v as OkiCashEventKind;
                    setEventKind(next);
                    if (next === "receivable") {
                      setEventCashKind("settlement_receivable");
                    } else if (eventCurrency === "PLN") {
                      setEventCashKind("pln_cash");
                    } else {
                      setEventCashKind("foreign_cash");
                    }
                  }}
                >
                  <SelectTrigger id="oki-event-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {availableEventKinds.map((kind) => (
                        <SelectItem key={kind} value={kind}>
                          {t(`oki.events.kinds.${kind}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="oki-event-day"
                  className="block text-xs font-semibold"
                >
                  {t("oki.events.dialog.eventDayLabel")}
                </label>
                <input
                  id="oki-event-day"
                  type="date"
                  required
                  disabled={isLedgerTxLocked}
                  value={eventDay}
                  onChange={(e) => setEventDay(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            {eventKind === "transfer_in" || eventKind === "transfer_out" ? (
              <div className="space-y-1.5">
                <label
                  htmlFor="oki-event-last-val-day"
                  className="block text-xs font-semibold"
                >
                  {t("oki.events.dialog.lastValuationDayLabel")}
                </label>
                <input
                  id="oki-event-last-val-day"
                  type="date"
                  required
                  value={eventLastValDay}
                  onChange={(e) => setEventLastValDay(e.target.value)}
                  className={INPUT_CLASS}
                />
                <p className="tr-muted text-[11px]">
                  {t("oki.events.dialog.lastValuationDayHint")}
                </p>
              </div>
            ) : null}

            {eventKind === "receivable" ? (
              <div className="space-y-1.5">
                <label
                  htmlFor="oki-event-settled-on"
                  className="block text-xs font-semibold"
                >
                  {t("oki.events.dialog.settledOnLabel")}
                </label>
                <input
                  id="oki-event-settled-on"
                  type="date"
                  value={eventSettledOn}
                  onChange={(e) => setEventSettledOn(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="oki-event-cash-kind"
                  className="block text-xs font-semibold"
                >
                  {t("oki.events.dialog.cashKindLabel")}
                </label>
                <Select
                  value={eventCashKind}
                  onValueChange={(v) => setEventCashKind(v as OkiCashKind)}
                >
                  <SelectTrigger id="oki-event-cash-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {OKI_CASH_KINDS.filter((ck) => {
                        if (eventKind === "receivable") {
                          return ck === "settlement_receivable";
                        }
                        if (eventCurrency === "PLN") {
                          return ck === "pln_cash" || ck === "pln_deposit";
                        }
                        return ck === "foreign_cash" || ck === "foreign_deposit";
                      }).map((ck) => (
                        <SelectItem key={ck} value={ck}>
                          {t(`oki.cashKinds.${ck}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="oki-event-currency"
                  className="block text-xs font-semibold"
                >
                  {t("oki.events.dialog.currencyLabel")}
                </label>
                <Select
                  value={eventCurrency}
                  disabled={isLedgerTxLocked}
                  onValueChange={(v) => {
                    setEventCurrency(v);
                    if (eventKind !== "receivable") {
                      setEventCashKind(v === "PLN" ? "pln_cash" : "foreign_cash");
                    }
                  }}
                >
                  <SelectTrigger id="oki-event-currency">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {availableEventCurrencies.map((ccy) => (
                        <SelectItem key={ccy} value={ccy}>
                          {ccy}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="oki-event-amount"
                  className="block text-xs font-semibold"
                >
                  {t("oki.events.dialog.amountLabel")}
                </label>
                <input
                  id="oki-event-amount"
                  type="text"
                  inputMode="decimal"
                  required
                  disabled={isLedgerTxLocked}
                  value={eventAmount}
                  onChange={(e) => setEventAmount(e.target.value)}
                  placeholder={t("oki.events.dialog.amountPlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="oki-event-source"
                  className="block text-xs font-semibold"
                >
                  {t("oki.events.dialog.sourceLabel")}
                </label>
                <input
                  id="oki-event-source"
                  type="text"
                  maxLength={200}
                  required
                  value={eventSource}
                  onChange={(e) => setEventSource(e.target.value)}
                  placeholder={t("oki.events.dialog.sourcePlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="oki-event-ref"
                  className="block text-xs font-semibold"
                >
                  {t("oki.events.dialog.externalRefLabel")}
                </label>
                <input
                  id="oki-event-ref"
                  type="text"
                  maxLength={200}
                  value={eventExternalRef}
                  onChange={(e) => setEventExternalRef(e.target.value)}
                  placeholder={t("oki.events.dialog.externalRefPlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="oki-event-notes"
                className="block text-xs font-semibold"
              >
                {t("oki.events.dialog.notesLabel")}
              </label>
              <input
                id="oki-event-notes"
                type="text"
                maxLength={500}
                value={eventNotes}
                onChange={(e) => setEventNotes(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>

            {eventErrorKey ? (
              <p
                role="alert"
                className="text-xs font-medium text-[var(--tr-danger)]"
              >
                {t(eventErrorKey)}
              </p>
            ) : null}

            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="secondary" size="sm">
                  {t("common.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={
                  savingEvent ||
                  (eventCashSource === "ledger" &&
                    settlementTxStatus === "loading")
                }
                data-testid="oki-event-submit"
              >
                {savingEvent
                  ? t("common.saving")
                  : t("oki.events.dialog.saveButton")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

// =============================================================================
// M3v2-16 · Annual Asset Value Tax Summary, OKI-IN Reconciliation & May 31 Forecast
// =============================================================================

export type {
  OkiCalculationSourcePayload,
  OkiForeignDividendItemPayload,
  OkiGroupAmountsPayload,
  OkiResultPayload,
  OkiRulesSummaryPayload,
  OkiScheduledPaymentPayload,
  OkiStatementItemPayload,
  OkiSummaryReportPayload,
  OkiSummaryStatus,
  OkiSummaryValuePayload,
  OkiTodayGroupsPayload,
  OkiYearAccountBreakdownPayload,
  OkiYearSummaryPayload,
} from "./okiSummaryModel.js";
export { deriveOkiAnnualView, mapOkiErrorKey } from "./okiSummaryModel.js";

export function OkiAnnualSharedHiddenNotice(): React.ReactElement {
  const { t } = useTranslation();
  const [, setOkiNsReady] = React.useState(false);
  React.useEffect(() => {
    let active = true;
    void ensureNamespacesLoaded(["oki"]).then(() => {
      if (active) setOkiNsReady(true);
    });
    return () => {
      active = false;
    };
  }, []);
  return (
    <div
      className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
      data-testid="oki-annual-shared-hidden-notice"
    >
      <Info
        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
        aria-hidden="true"
      />
      <div className="space-y-0.5">
        <p className="font-semibold text-[var(--tr-fg)]">
          {t("oki.annualSummary.sharedViewHiddenTitle")}
        </p>
        <p className="tr-muted">
          {t("oki.annualSummary.sharedViewHiddenDesc")}
        </p>
      </div>
    </div>
  );
}

export interface OkiAnnualSummaryProps {
  readonly year: number;
  readonly view?: View;
  readonly canWrite?: boolean;
  readonly onUpdated?: () => void;
  readonly onTresoSignalsChange?: (
    signals: readonly TresoSignalId[],
    dataState: TresoScreenDataState,
  ) => void;
}

function formatPlnAmount(
  minorStr: string | null | undefined,
  fmtLocale: string,
): string {
  if (minorStr === null || minorStr === undefined) return "—";
  return formatMoney({ minor: BigInt(minorStr), currency: "PLN" }, fmtLocale);
}

function formatSignedPlnAmount(minorStr: string, fmtLocale: string): string {
  const val = BigInt(minorStr);
  if (val > 0n) {
    return `+${formatMoney({ minor: val, currency: "PLN" }, fmtLocale)}`;
  }
  return formatMoney({ minor: val, currency: "PLN" }, fmtLocale);
}

function parseNonNegativePlnMinor(raw: string): bigint | null {
  const normalized = raw.trim().replace(/\s+/g, "").replace(",", ".");
  if (!normalized) return null;
  if (normalized.startsWith("-")) return null;
  try {
    const parsed = minor(normalized, "PLN");
    return parsed >= 0n ? parsed : null;
  } catch {
    return null;
  }
}

export function OkiAnnualSummary({
  year,
  view,
  canWrite: canWriteProp,
  onUpdated,
  onTresoSignalsChange,
}: OkiAnnualSummaryProps): React.ReactElement {
  const { t, i18n } = useTranslation();
  const fmtLocale = getFormattingLocale(i18n.language as UiLocaleId);
  const [, setOkiNsReady] = React.useState(false);
  const [loadState, setLoadState] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [data, setData] = React.useState<OkiYearSummaryPayload | null>(null);
  const [errorKey, setErrorKey] = React.useState<string | null>(null);
  const [toastMessage, setToastMessage] = React.useState<string | null>(null);

  const [stmtDialogOpen, setStmtDialogOpen] = React.useState(false);
  const [stmtKind, setStmtKind] = React.useState<OkiStatementKind>("oki_in");
  const [stmtInstitutionRef, setStmtInstitutionRef] = React.useState("");
  const [stmtAccountRef, setStmtAccountRef] = React.useState("");
  const [stmtMeanS, setStmtMeanS] = React.useState("0.00");
  const [stmtMeanI, setStmtMeanI] = React.useState("0.00");
  const [stmtMeanN, setStmtMeanN] = React.useState("0.00");
  const [stmtSource, setStmtSource] = React.useState("");
  const [stmtSupersedes, setStmtSupersedes] =
    React.useState<OkiStatementItemPayload | null>(null);
  const [stmtErrorKey, setStmtErrorKey] = React.useState<string | null>(null);
  const [savingStmt, setSavingStmt] = React.useState(false);

  const [payDialogOpen, setPayDialogOpen] = React.useState(false);
  const [payConfirmed, setPayConfirmed] = React.useState(false);
  const [payErrorKey, setPayErrorKey] = React.useState<string | null>(null);
  const [savingPay, setSavingPay] = React.useState(false);

  const mountedRef = React.useRef(true);
  const activeYearRef = React.useRef(year);
  const seqRef = React.useRef(0);
  const abortRef = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  React.useEffect(() => {
    activeYearRef.current = year;
  }, [year]);

  React.useEffect(() => {
    let active = true;
    void ensureNamespacesLoaded(["oki"]).then(() => {
      if (active && mountedRef.current) setOkiNsReady(true);
    });
    return () => {
      active = false;
    };
  }, []);

  React.useEffect(() => {
    if (!onTresoSignalsChange) return;
    if (view === "ours") {
      onTresoSignalsChange([], "disabled");
      return;
    }
    if (loadState === "loading") {
      onTresoSignalsChange([], "loading");
      return;
    }
    if (loadState === "error" || !data) {
      onTresoSignalsChange([], "error");
      return;
    }
    const derivedView = deriveOkiAnnualView(data);
    const sigs: TresoSignalId[] = [];
    if (data.isSimulation || data.status === "simulation") {
      sigs.push("oki_simulation");
    }
    if (data.status === "incomplete") {
      sigs.push("oki_incomplete");
    }
    if (derivedView.warning && data.status !== "final") {
      sigs.push("oki_provisional_denominator");
    }
    if (data.status === "estimated") {
      sigs.push("oki_estimated");
    }
    if (data.status === "final") {
      sigs.push("oki_final");
    }
    if (!derivedView.complete || data.report.missing.length > 0) {
      sigs.push("oki_valuation_gap");
    }
    if ((derivedView.summary?.differencesMinor.length ?? 0) > 0) {
      sigs.push("oki_reconciliation_difference");
    }
    onTresoSignalsChange(sigs, "ready");
  }, [view, loadState, data, onTresoSignalsChange]);

  const loadSummary = React.useCallback(async () => {
    const seq = ++seqRef.current;
    abortRef.current?.abort();

    if (view === "ours") {
      abortRef.current = null;
      setData(null);
      setErrorKey(null);
      setLoadState("ready");
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;

    setLoadState("loading");
    setErrorKey(null);
    try {
      const res = await fetch(`/api/v1/oki/${year}`, {
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!mountedRef.current || seqRef.current !== seq) return;
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        if (!mountedRef.current || seqRef.current !== seq) return;
        setErrorKey(mapOkiErrorKey(extractApiErrorCode(errBody), res.status));
        setLoadState("error");
        return;
      }
      const payload = (await res.json()) as OkiYearSummaryPayload;
      if (!mountedRef.current || seqRef.current !== seq) return;
      setData(payload);
      setLoadState("ready");
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (!mountedRef.current || seqRef.current !== seq) return;
      setErrorKey("oki.annualSummary.error");
      setLoadState("error");
    }
  }, [year, view]);

  React.useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  const canWrite = canWriteProp ?? data?.canWrite ?? false;

  const openStatementDialog = (supersede?: OkiStatementItemPayload) => {
    setStmtErrorKey(null);
    if (supersede) {
      setStmtSupersedes(supersede);
      setStmtKind(supersede.statementKind);
      setStmtInstitutionRef(supersede.institutionRef);
      setStmtAccountRef(supersede.accountRef);
      setStmtMeanS(formatMinorDecimal(BigInt(supersede.meanSMinor), "PLN"));
      setStmtMeanI(formatMinorDecimal(BigInt(supersede.meanIMinor), "PLN"));
      setStmtMeanN(formatMinorDecimal(BigInt(supersede.meanNMinor), "PLN"));
      setStmtSource("");
    } else {
      const firstAcc = data?.accounts[0];
      setStmtSupersedes(null);
      setStmtKind("oki_in");
      setStmtInstitutionRef(firstAcc?.institutionName ?? "");
      setStmtAccountRef(
        firstAcc?.accountRef ??
          firstAcc?.portfolioName ??
          firstAcc?.portfolioId ??
          "",
      );
      setStmtMeanS("0.00");
      setStmtMeanI("0.00");
      setStmtMeanN("0.00");
      setStmtSource("");
    }
    setStmtDialogOpen(true);
  };

  const handleSaveStatement = async (e: React.FormEvent) => {
    e.preventDefault();
    setStmtErrorKey(null);

    const meanS = parseNonNegativePlnMinor(stmtMeanS);
    const meanI = parseNonNegativePlnMinor(stmtMeanI);
    const meanN = parseNonNegativePlnMinor(stmtMeanN);
    if (meanS === null || meanI === null || meanN === null) {
      setStmtErrorKey("oki.errors.invalidNonNegativeAmount");
      return;
    }

    const inst = stmtInstitutionRef.trim();
    const acc = stmtAccountRef.trim();
    const src = stmtSource.trim();
    if (!inst || !acc || !src) {
      setStmtErrorKey("oki.errors.invalidStatement");
      return;
    }

    try {
      assertNoCardSecretsInText(inst, "institutionRef");
      assertNoCardSecretsInText(acc, "accountRef");
      assertNoCardSecretsInText(src, "source");
    } catch (err) {
      if (err instanceof ValidationError) {
        setStmtErrorKey("oki.errors.invalidStatement");
        return;
      }
      throw err;
    }

    const targetYear = year;
    const isStale = () =>
      !mountedRef.current || activeYearRef.current !== targetYear;

    setSavingStmt(true);
    try {
      const csrfToken = await fetchCsrfToken();
      if (isStale()) return;
      const res = await fetch(`/api/v1/oki/${targetYear}/statements`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("oki-stmt"),
        },
        body: JSON.stringify({
          institutionRef: inst,
          accountRef: acc,
          statementKind: stmtKind,
          ...(stmtSupersedes ? { supersedesId: stmtSupersedes.id } : {}),
          meanSMinor: meanS.toString(10),
          meanIMinor: meanI.toString(10),
          meanNMinor: meanN.toString(10),
          source: src,
          confirmed: true,
        }),
      });
      if (isStale()) return;
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        if (isStale()) return;
        setStmtErrorKey(
          mapOkiErrorKey(extractApiErrorCode(errBody), res.status),
        );
        return;
      }
      setStmtDialogOpen(false);
      setToastMessage(t("oki.annualSummary.statementSavedToast"));
      await loadSummary();
      if (!isStale()) onUpdated?.();
    } catch {
      if (!isStale()) setStmtErrorKey("oki.errors.generic");
    } finally {
      if (mountedRef.current) setSavingStmt(false);
    }
  };

  const handleConfirmPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    setPayErrorKey(null);
    if (!payConfirmed) {
      setPayErrorKey("oki.errors.forecastConsentRequired");
      return;
    }

    const targetYear = year;
    const isStale = () =>
      !mountedRef.current || activeYearRef.current !== targetYear;

    setSavingPay(true);
    try {
      const csrfToken = await fetchCsrfToken();
      if (isStale()) return;
      const res = await fetch(`/api/v1/oki/${targetYear}/forecast`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("oki-pay"),
        },
        body: JSON.stringify({ confirm: true }),
      });
      if (isStale()) return;
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        if (isStale()) return;
        setPayErrorKey(
          mapOkiErrorKey(extractApiErrorCode(errBody), res.status),
        );
        return;
      }
      const resBody = (await res.json().catch(() => null)) as {
        action?: "created" | "updated" | "cancelled";
      } | null;
      if (isStale()) return;
      setPayDialogOpen(false);
      setPayConfirmed(false);
      setToastMessage(
        resBody?.action === "cancelled"
          ? t("oki.annualSummary.paymentCancelledToast")
          : t("oki.annualSummary.paymentSavedToast"),
      );
      await loadSummary();
      if (!isStale()) onUpdated?.();
    } catch {
      if (!isStale()) setPayErrorKey("oki.errors.generic");
    } finally {
      if (mountedRef.current) setSavingPay(false);
    }
  };

  React.useEffect(() => {
    if (!onTresoSignalsChange) return;
    if (view === "ours") {
      onTresoSignalsChange([], "disabled");
      return;
    }
    if (loadState === "loading") {
      onTresoSignalsChange([], "loading");
      return;
    }
    if (loadState === "error" || !data) {
      onTresoSignalsChange([], "error");
      return;
    }
    const derivedView = deriveOkiAnnualView(data);
    const sigs: TresoSignalId[] = [];
    if (data.isSimulation || data.status === "simulation") {
      sigs.push("oki_simulation");
    }
    if (derivedView.warning && data.status !== "final") {
      sigs.push("oki_provisional_denominator");
    }
    if (!derivedView.complete || data.report.missing.length > 0) {
      sigs.push("oki_valuation_gap");
    }
    if ((derivedView.summary?.differencesMinor.length ?? 0) > 0) {
      sigs.push("oki_reconciliation_difference");
    }
    onTresoSignalsChange(sigs, "ready");
  }, [view, loadState, data, onTresoSignalsChange]);

  if (view === "ours") {
    return <OkiAnnualSharedHiddenNotice />;
  }

  if (loadState === "loading") {
    return (
      <p className="tr-muted text-xs" data-testid="oki-annual-summary-loading">
        {t("oki.annualSummary.loading")}
      </p>
    );
  }

  if (loadState === "error" || !data) {
    return (
      <StatePanel
        state="error"
        title={t("oki.annualSummary.error")}
        description={errorKey ? t(errorKey) : undefined}
        action={
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void loadSummary()}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("common.retry")}</span>
          </Button>
        }
      />
    );
  }

  const statusBadgeVariant: "accent" | "warn" | "outline" =
    data.status === "final"
      ? "accent"
      : data.status === "provisional" || data.status === "incomplete"
        ? "warn"
        : "outline";

  const derived = deriveOkiAnnualView(data);
  const summaryVal = derived.summary;
  const annualTaxBigInt = derived.annualTaxMinor;
  const canSchedulePayment =
    canWrite &&
    !data.isSimulation &&
    derived.complete &&
    data.scheduledPayment?.state !== "paid" &&
    (annualTaxBigInt > 0n || derived.hasPlannedPaymentToCancel);

  return (
    <div className="space-y-4" data-testid="oki-annual-summary">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Scale
              className="h-4 w-4 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h3 className="text-sm font-semibold text-[var(--tr-fg)]">
              {t("oki.annualSummary.title")} ({data.year})
            </h3>
            <Badge variant={statusBadgeVariant} data-testid="oki-status-badge">
              {t(`oki.annualSummary.status.${data.status}`)}
            </Badge>
            <Badge variant="outline" className="tr-tabular">
              {t("oki.annualSummary.deadlineLabel")}: {data.paymentDeadline}
            </Badge>
          </div>
          <p className="tr-muted text-xs">{t("oki.annualSummary.subtitle")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={t("oki.refreshButton")}
            onClick={() => void loadSummary()}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          {canWrite ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => openStatementDialog()}
              data-testid="oki-add-statement-btn"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("oki.annualSummary.addStatementButton")}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {/* Simulation / partial-year warning / incomplete banners */}
      {data.isSimulation ? (
        <div
          className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
          data-testid="oki-simulation-banner"
        >
          <Info
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
          <div className="space-y-0.5">
            <p className="font-semibold text-[var(--tr-fg)]">
              {t("oki.annualSummary.simulationBannerTitle")}
            </p>
            <p className="tr-muted">
              {t("oki.annualSummary.simulationBannerDesc")}
            </p>
          </div>
        </div>
      ) : null}

      {derived.warning ? (
        <div
          className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] p-3 text-xs text-[var(--tr-warn-fg)]"
          data-testid="oki-partial-year-warning-banner"
        >
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0"
            aria-hidden="true"
          />
          <div className="space-y-0.5">
            <p className="font-semibold">
              {t("oki.annualSummary.warningBannerTitle")}
            </p>
            <p className="opacity-90">
              {t("oki.annualSummary.warningBannerDesc")}
            </p>
          </div>
        </div>
      ) : null}

      {!derived.complete ? (
        <div
          className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] p-3 text-xs"
          data-testid="oki-incomplete-banner"
        >
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
            aria-hidden="true"
          />
          <div className="space-y-0.5">
            <p className="font-semibold text-[var(--tr-fg)]">
              {t("oki.annualSummary.incompleteBannerTitle")}
            </p>
            <p className="tr-muted">
              {t("oki.annualSummary.incompleteBannerDesc")}
            </p>
            {data.report.missing.includes("AMBIGUOUS_OKI_STATEMENT_MATCH") ? (
              <p className="font-medium text-[var(--tr-warn)]">
                {t("oki.errors.ambiguousStatementMatch")}
              </p>
            ) : null}
            {data.report.missing.includes("STALE_OKI_VALUATION") ? (
              <p className="font-medium text-[var(--tr-warn)]">
                {t("oki.errors.staleValuation")}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      <p className="tr-muted text-xs">{t("oki.annualSummary.pit38SeparationNote")}</p>

      {toastMessage ? (
        <p
          role="status"
          className="text-xs font-medium text-[var(--tr-accent)]"
        >
          {toastMessage}
        </p>
      ) : null}

      {/* Core annual / held / forecast / foreign-withheld metrics */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
          <div className="tr-muted text-xs">
            {t("oki.annualSummary.annualTaxLabel")}
          </div>
          <p
            className="tr-tabular mt-1 text-base font-semibold"
            data-testid="oki-annual-tax"
          >
            <MoneyAmount>{formatPlnAmount(summaryVal?.annual.taxMinor, fmtLocale)}</MoneyAmount>
          </p>
          <p className="tr-muted tr-tabular mt-0.5 text-xs">
            {t("oki.annualSummary.taxableBaseLabel")}:{" "}
            <MoneyAmount>{formatPlnAmount(summaryVal?.annual.baseMinor, fmtLocale)}</MoneyAmount>
          </p>
        </div>

        <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
          <div className="tr-muted text-xs">
            {t("oki.annualSummary.heldTaxLabel")}
          </div>
          <p
            className="tr-tabular mt-1 text-base font-semibold"
            data-testid="oki-held-tax"
          >
            <MoneyAmount>{formatPlnAmount(summaryVal?.held.taxMinor, fmtLocale)}</MoneyAmount>
          </p>
          <p className="tr-muted tr-tabular mt-0.5 text-xs">
            {t("oki.annualSummary.taxableBaseLabel")}:{" "}
            <MoneyAmount>{formatPlnAmount(summaryVal?.held.baseMinor, fmtLocale)}</MoneyAmount>
          </p>
        </div>

        <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
          <div className="tr-muted text-xs">
            {t("oki.annualSummary.forecastTaxLabel")}
          </div>
          <p
            className="tr-tabular mt-1 text-base font-semibold"
            data-testid="oki-forecast-tax"
          >
            {summaryVal?.forecast ? (
              <MoneyAmount>
                {formatPlnAmount(summaryVal.forecast.taxMinor, fmtLocale)}
              </MoneyAmount>
            ) : (
              t("oki.annualSummary.forecastUnavailable")
            )}
          </p>
          {derived.forecastCarryFromDay ? (
            <p className="tr-muted mt-0.5 text-xs">
              {t("oki.annualSummary.forecastCarryNote", {
                day: derived.forecastCarryFromDay,
              })}
            </p>
          ) : null}
        </div>

        <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
          <div className="tr-muted text-xs">
            {t("oki.annualSummary.foreignWithheldLabel")}
          </div>
          <p
            className="tr-tabular mt-1 text-base font-semibold"
            data-testid="oki-foreign-withheld"
          >
            <MoneyAmount>
              {formatPlnAmount(summaryVal?.foreignWithheldMinor ?? "0", fmtLocale)}
            </MoneyAmount>
          </p>
          <p className="tr-muted mt-0.5 text-xs">
            {t("oki.annualSummary.foreignWithheldHint")}
          </p>
        </div>
      </div>

      {/* Limit utilization & reconciliation diffs (no contribution-limit bar) */}
      {summaryVal ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge variant="outline" className="tr-tabular">
            {t("oki.annualSummary.usedSavingsLabel")}:{" "}
            <MoneyAmount>{formatPlnAmount(summaryVal.annual.usedSavingsMinor, fmtLocale)}</MoneyAmount>
          </Badge>
          <Badge variant="outline" className="tr-tabular">
            {t("oki.annualSummary.usedInvestmentLabel")}:{" "}
            <MoneyAmount>{formatPlnAmount(summaryVal.annual.usedInvestmentMinor, fmtLocale)}</MoneyAmount>
          </Badge>
          <Badge
            variant={
              summaryVal.differencesMinor.length > 0 ? "warn" : "outline"
            }
            className="tr-tabular"
            data-testid="oki-reconciliation-diffs"
          >
            {t("oki.annualSummary.reconciliationDiffsLabel")}:{" "}
            {summaryVal.differencesMinor.length > 0 ? (
              <MoneyAmount>
                {summaryVal.differencesMinor
                  .map((m) => formatSignedPlnAmount(m, fmtLocale))
                  .join(", ")}
              </MoneyAmount>
            ) : (
              t("oki.annualSummary.noDiffs")
            )}
          </Badge>
        </div>
      ) : null}

      {/* Accounts, institutions & averages */}
      <div className="space-y-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]">
          {t("oki.annualSummary.accountsHeading")}
        </h4>
        {data.accounts.length === 0 ? (
          <p className="tr-muted rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3 text-xs">
            {t("oki.annualSummary.accountsEmpty", { year: data.year })}
          </p>
        ) : (
          <>
            <div className="space-y-2 sm:hidden" data-testid="oki-accounts-mobile-cards">
              {data.accounts.map((acc) => (
                <div
                  key={`${acc.okiAccountId ?? acc.reconciledByStatementId ?? `${acc.institutionName}:${acc.accountRef}`}`}
                  className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--tr-fg)]">
                      {acc.institutionName}
                    </span>
                    {acc.sourceKind === "external_statement" ? (
                      <Badge variant="outline">
                        {t("oki.annualSummary.sourceExternal")}
                      </Badge>
                    ) : acc.reconciledStatementVersion !== null ? (
                      <Badge variant="accent">
                        {t("oki.annualSummary.sourceReconciled", {
                          version: acc.reconciledStatementVersion,
                        })}
                      </Badge>
                    ) : (
                      <Badge variant="outline">
                        {t("oki.annualSummary.sourceProjection")}
                      </Badge>
                    )}
                  </div>
                  <p className="tr-muted">
                    {acc.accountForm
                      ? t(`oki.forms.${acc.accountForm}`)
                      : t("oki.annualSummary.sourceExternal")}
                    {acc.openedOn
                      ? ` · ${acc.openedOn}${acc.closedOn ? ` → ${acc.closedOn}` : ""}`
                      : ""}
                  </p>
                  <div className="flex flex-wrap items-baseline justify-between gap-2 tr-tabular">
                    <span className="tr-muted">{t("oki.annualSummary.accountCols.todayValue")}</span>
                    <span className="font-semibold">
                      {acc.todayValueMinor !== null ? (
                        <MoneyAmount>{formatPlnAmount(acc.todayValueMinor, fmtLocale)}</MoneyAmount>
                      ) : (
                        "—"
                      )}
                    </span>
                  </div>
                </div>
              ))}
            </div>
            <div className="hidden overflow-x-auto rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] sm:block">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--tr-border)] bg-[var(--tr-surface-2)] text-[var(--tr-fg-muted)]">
                  <tr>
                    <th scope="col" className="px-3 py-2">
                      {t("oki.annualSummary.accountCols.institution")}
                    </th>
                    <th scope="col" className="px-3 py-2">
                      {t("oki.annualSummary.accountCols.form")}
                    </th>
                    <th scope="col" className="px-3 py-2">
                      {t("oki.annualSummary.accountCols.dates")}
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      {t("oki.annualSummary.accountCols.todayValue")}
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      {t("oki.annualSummary.accountCols.averages")}
                    </th>
                    <th scope="col" className="px-3 py-2">
                      {t("oki.annualSummary.accountCols.source")}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--tr-border)]">
                  {data.accounts.map((acc) => (
                    <tr
                      key={`${acc.okiAccountId ?? acc.reconciledByStatementId ?? `${acc.institutionName}:${acc.accountRef}`}`}
                    >
                      <td className="px-3 py-2 font-medium">
                        <div>{acc.institutionName}</div>
                        {acc.portfolioName ? (
                          <div className="tr-muted">{acc.portfolioName}</div>
                        ) : acc.sourceKind === "external_statement" ? (
                          <div className="tr-muted">{acc.accountRef}</div>
                        ) : null}
                      </td>
                      <td className="px-3 py-2">
                        {acc.accountForm
                          ? t(`oki.forms.${acc.accountForm}`)
                          : t("oki.annualSummary.sourceExternal")}
                      </td>
                      <td className="tr-tabular px-3 py-2">
                        {acc.openedOn
                          ? `${acc.openedOn}${acc.closedOn ? ` → ${acc.closedOn}` : ""}`
                          : "—"}
                      </td>
                      <td className="tr-tabular px-3 py-2 text-right">
                        {acc.todayValueMinor !== null ? (
                          <div>
                            <MoneyAmount as="div">
                              {formatPlnAmount(acc.todayValueMinor, fmtLocale)}
                            </MoneyAmount>
                            {acc.todayValueDay ? (
                              <div className="tr-muted">{acc.todayValueDay}</div>
                            ) : null}
                          </div>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="tr-tabular px-3 py-2 text-right">
                        {acc.annualMeansMinor ? (
                          <MoneyAmount>
                            {`${formatPlnAmount(acc.annualMeansMinor.savingsMinor, fmtLocale)} / ${formatPlnAmount(acc.annualMeansMinor.investmentMinor, fmtLocale)} / ${formatPlnAmount(acc.annualMeansMinor.nonExemptMinor, fmtLocale)}`}
                          </MoneyAmount>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {acc.sourceKind === "external_statement" ? (
                          <Badge variant="outline">
                            {t("oki.annualSummary.sourceExternal")}
                          </Badge>
                        ) : acc.reconciledStatementVersion !== null ? (
                          <Badge variant="accent">
                            {t("oki.annualSummary.sourceReconciled", {
                              version: acc.reconciledStatementVersion,
                            })}
                          </Badge>
                        ) : (
                          <Badge variant="outline">
                            {t("oki.annualSummary.sourceProjection")}
                          </Badge>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* Private OKI-IN & external statements */}
      <div className="space-y-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]">
          {t("oki.annualSummary.statementsHeading")}
        </h4>
        {data.statements.length === 0 ? (
          <p className="tr-muted rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3 text-xs">
            {t("oki.annualSummary.statementsEmpty", { year: data.year })}
          </p>
        ) : (
          <div className="space-y-1.5">
            {data.statements.map((stmt) => (
              <div
                key={stmt.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-3 py-2 text-xs"
                data-testid={`oki-statement-${stmt.id}`}
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold">
                      {stmt.institutionRef} / {stmt.accountRef}
                    </span>
                    <Badge variant={stmt.isActive ? "accent" : "outline"}>
                      {stmt.isActive
                        ? t("oki.annualSummary.statementActiveBadge", {
                            version: stmt.version,
                          })
                        : t("oki.annualSummary.statementSupersededBadge", {
                            version: stmt.version,
                          })}
                    </Badge>
                    <Badge variant="outline">
                      {t(`oki.annualSummary.statementKinds.${stmt.statementKind}`)}
                    </Badge>
                  </div>
                  <p className="tr-muted tr-tabular">
                    S: <MoneyAmount>{formatPlnAmount(stmt.meanSMinor, fmtLocale)}</MoneyAmount> · I:{" "}
                    <MoneyAmount>{formatPlnAmount(stmt.meanIMinor, fmtLocale)}</MoneyAmount> · N:{" "}
                    <MoneyAmount>{formatPlnAmount(stmt.meanNMinor, fmtLocale)}</MoneyAmount> · {stmt.source}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {stmt.versionTaxDiffMinor !== null ? (
                      <span className="tr-tabular font-medium text-[var(--tr-warn)]">
                        {t("oki.annualSummary.statementDiffVersion", {
                          diff: formatSignedPlnAmount(stmt.versionTaxDiffMinor, fmtLocale),
                        })}
                      </span>
                    ) : null}
                    {stmt.projectionTaxDiffMinor !== null ? (
                      <span className="tr-tabular tr-muted">
                        {t("oki.annualSummary.statementDiffProjection", {
                          diff: formatSignedPlnAmount(stmt.projectionTaxDiffMinor, fmtLocale),
                        })}
                      </span>
                    ) : null}
                  </div>
                </div>
                {canWrite && stmt.isActive ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => openStatementDialog(stmt)}
                  >
                    {t("oki.annualSummary.correctStatementButton")}
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Foreign dividends inside OKI */}
      {data.foreignDividends.length > 0 ? (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]">
            {t("oki.annualSummary.foreignDividendsHeading")}
          </h4>
          <div className="divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
            {data.foreignDividends.map((div) => (
              <div
                key={div.dividendId}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div>
                  <span className="font-semibold">
                    {div.instrumentSymbol ?? "—"} ({div.country})
                  </span>{" "}
                  <span className="tr-muted">
                    · {div.institutionName} · {div.payDay}
                  </span>
                </div>
                <div className="tr-tabular font-semibold">
                  <MoneyAmount>{formatPlnAmount(div.withheldPlnMinor, fmtLocale)}</MoneyAmount>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* May 31 payment in Forecast (explicit opt-in confirmation) */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
        data-testid="oki-forecast-payment-box"
      >
        <div className="flex items-start gap-2.5">
          <CalendarCheck2
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
          <div className="space-y-0.5">
            <p className="font-semibold text-[var(--tr-fg)]">
              {t("oki.annualSummary.paymentHeading")}
            </p>
            <p className="tr-muted">
              {data.scheduledPayment
                ? data.scheduledPayment.state === "paid"
                  ? t("oki.annualSummary.paymentPaidNotice")
                  : t("oki.annualSummary.paymentScheduledNotice", {
                      amount: formatPlnAmount(data.scheduledPayment.amountMinor, fmtLocale),
                      date: data.scheduledPayment.dueOn,
                      state: t(
                        `oki.annualSummary.paymentStates.${data.scheduledPayment.state}`,
                        {
                          defaultValue: presentIssue(
                            data.scheduledPayment.state,
                            t,
                          ).title,
                        },
                      ),
                    })
                : t("oki.annualSummary.paymentNotScheduledNotice")}
            </p>
          </div>
        </div>

        {canSchedulePayment ? (
          <Button
            type="button"
            variant={derived.hasPlannedPaymentToCancel ? "secondary" : "primary"}
            size="sm"
            onClick={() => {
              setPayConfirmed(false);
              setPayErrorKey(null);
              setPayDialogOpen(true);
            }}
            data-testid="oki-schedule-payment-btn"
          >
            {derived.hasPlannedPaymentToCancel
              ? t("oki.annualSummary.cancelPaymentButton")
              : data.scheduledPayment &&
                  data.scheduledPayment.state === "planned"
                ? t("oki.annualSummary.updatePaymentButton")
                : t("oki.annualSummary.schedulePaymentButton")}
          </Button>
        ) : null}
      </div>

      {/* Record / correct private OKI-IN statement dialog */}
      <Dialog open={stmtDialogOpen} onOpenChange={setStmtDialogOpen}>
        <DialogContent closeLabel={t("common.close")}>
          <DialogHeader>
            <DialogTitle>
              {t("oki.annualSummary.statementDialog.title")}
            </DialogTitle>
            <DialogDescription>
              {t("oki.annualSummary.statementDialog.description")}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveStatement} className="space-y-3">
            {stmtSupersedes ? (
              <p className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2 text-xs">
                {t("oki.annualSummary.statementDialog.supersedesNote", {
                  version: stmtSupersedes.version,
                  institution: stmtSupersedes.institutionRef,
                  account: stmtSupersedes.accountRef,
                })}
              </p>
            ) : null}

            <div className="space-y-1.5">
              <label
                htmlFor="oki-stmt-kind"
                className="block text-xs font-semibold"
              >
                {t("oki.annualSummary.statementDialog.kindLabel")}
              </label>
              <Select
                value={stmtKind}
                onValueChange={(v) => setStmtKind(v as OkiStatementKind)}
              >
                <SelectTrigger id="oki-stmt-kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {OKI_STATEMENT_KINDS.map((kind) => (
                      <SelectItem key={kind} value={kind}>
                        {t(`oki.annualSummary.statementKinds.${kind}`)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="oki-stmt-inst"
                  className="block text-xs font-semibold"
                >
                  {t("oki.annualSummary.statementDialog.institutionRefLabel")}
                </label>
                <input
                  id="oki-stmt-inst"
                  type="text"
                  maxLength={160}
                  required
                  disabled={stmtSupersedes !== null}
                  value={stmtInstitutionRef}
                  onChange={(e) => setStmtInstitutionRef(e.target.value)}
                  placeholder={t(
                    "oki.annualSummary.statementDialog.institutionRefPlaceholder",
                  )}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="oki-stmt-acc"
                  className="block text-xs font-semibold"
                >
                  {t("oki.annualSummary.statementDialog.accountRefLabel")}
                </label>
                <input
                  id="oki-stmt-acc"
                  type="text"
                  maxLength={160}
                  required
                  disabled={stmtSupersedes !== null}
                  value={stmtAccountRef}
                  onChange={(e) => setStmtAccountRef(e.target.value)}
                  placeholder={t(
                    "oki.annualSummary.statementDialog.accountRefPlaceholder",
                  )}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="oki-stmt-mean-s"
                  className="block text-xs font-semibold"
                >
                  {t("oki.annualSummary.statementDialog.meanSLabel")}
                </label>
                <input
                  id="oki-stmt-mean-s"
                  type="text"
                  inputMode="decimal"
                  required
                  value={stmtMeanS}
                  onChange={(e) => setStmtMeanS(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="oki-stmt-mean-i"
                  className="block text-xs font-semibold"
                >
                  {t("oki.annualSummary.statementDialog.meanILabel")}
                </label>
                <input
                  id="oki-stmt-mean-i"
                  type="text"
                  inputMode="decimal"
                  required
                  value={stmtMeanI}
                  onChange={(e) => setStmtMeanI(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="oki-stmt-mean-n"
                  className="block text-xs font-semibold"
                >
                  {t("oki.annualSummary.statementDialog.meanNLabel")}
                </label>
                <input
                  id="oki-stmt-mean-n"
                  type="text"
                  inputMode="decimal"
                  required
                  value={stmtMeanN}
                  onChange={(e) => setStmtMeanN(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="oki-stmt-source"
                className="block text-xs font-semibold"
              >
                {t("oki.annualSummary.statementDialog.sourceLabel")}
              </label>
              <input
                id="oki-stmt-source"
                type="text"
                maxLength={200}
                required
                value={stmtSource}
                onChange={(e) => setStmtSource(e.target.value)}
                placeholder={t(
                  "oki.annualSummary.statementDialog.sourcePlaceholder",
                )}
                className={INPUT_CLASS}
              />
            </div>

            {stmtErrorKey ? (
              <p
                role="alert"
                className="text-xs font-medium text-[var(--tr-danger)]"
              >
                {t(stmtErrorKey)}
              </p>
            ) : null}

            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="secondary" size="sm">
                  {t("common.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={savingStmt}
                data-testid="oki-stmt-submit"
              >
                {savingStmt
                  ? t("common.saving")
                  : t("oki.annualSummary.statementDialog.saveButton")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Explicit May 31 payment confirmation dialog */}
      <Dialog open={payDialogOpen} onOpenChange={setPayDialogOpen}>
        <DialogContent closeLabel={t("common.close")}>
          <DialogHeader>
            <DialogTitle>
              {t("oki.annualSummary.paymentDialog.title")}
            </DialogTitle>
            <DialogDescription>
              {t("oki.annualSummary.paymentDialog.description", {
                date: data.paymentDeadline,
              })}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleConfirmPayment} className="space-y-3">
            <p className="tr-tabular rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs font-semibold">
              {derived.hasPlannedPaymentToCancel
                ? t("oki.annualSummary.paymentDialog.cancelSummaryLine", {
                    year: data.year,
                  })
                : t("oki.annualSummary.paymentDialog.summaryLine", {
                    amount: formatPlnAmount((-annualTaxBigInt).toString(10), fmtLocale),
                    date: data.paymentDeadline,
                    year: data.year,
                  })}
            </p>

            <label className="flex cursor-pointer items-start gap-2 text-xs">
              <input
                type="checkbox"
                checked={payConfirmed}
                onChange={(e) => setPayConfirmed(e.target.checked)}
                data-testid="oki-pay-confirm-checkbox"
              />
              <span>
                {t("oki.annualSummary.paymentDialog.confirmCheckbox")}
              </span>
            </label>

            {payErrorKey ? (
              <p
                role="alert"
                className="text-xs font-medium text-[var(--tr-danger)]"
              >
                {t(payErrorKey)}
              </p>
            ) : null}

            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="secondary" size="sm">
                  {t("common.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={savingPay || !payConfirmed}
                data-testid="oki-pay-confirm-submit"
              >
                {savingPay
                  ? t("common.saving")
                  : t("oki.annualSummary.paymentDialog.confirmButton")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
