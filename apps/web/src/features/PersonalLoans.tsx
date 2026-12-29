import {
  diffCalendarDays,
  formatMinorDecimal,
  minor,
  type PersonalLoanKind,
  type PersonalLoanSplitMode,
  type PersonalSettlementKind,
  type PersonalSettlementSurplusAction,
  splitPersonalExpense,
  SUPPORTED_CURRENCIES,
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
  StatePanel,
  Switch,
  type UiLocaleId,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  ArrowRightLeft,
  Bell,
  CheckCircle2,
  Plus,
  Scale,
  Send,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  ReminderComposerModal,
  type ReminderComposerTarget,
} from "../components/ReminderComposerModal.js";
import { getFormattingLocale } from "../i18n.js";
import {
  listPersonalLoanReminders,
  type PersonalLoanReminderItemDto,
  type PersonalLoanRemindersResponseDto,
} from "../lib/api.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

interface LocalPartyDto {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly alias: string;
  readonly note: string | null;
}

interface PersonalLoanDto {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly partyId: string;
  readonly partyAlias: string;
  readonly kind: PersonalLoanKind;
  readonly principalMinor: string;
  readonly currency: string;
  readonly dueOn: string | null;
  readonly transactionId: string | null;
  readonly splitId: string | null;
  readonly ownMinor: string;
  readonly occurredOn: string;
  readonly note: string | null;
}

interface PersonalLoanPerspectiveDto {
  readonly transactionId: string;
  readonly splitId: string | null;
  readonly currency: string;
  readonly bookedOn: string;
  readonly payee: string;
  readonly cashflowMinor: string;
  readonly ownMinor: string;
  readonly ownStandardMinor: string;
  readonly ownCautiousMinor: string;
  readonly receivableMinor: string;
  readonly payableMinor: string;
  readonly incomeMinor: string;
  readonly claimIds: readonly string[];
}

interface PersonalLoanCurrencyTotalDto {
  readonly currency: string;
  readonly receivableMinor: string;
  readonly payableMinor: string;
  readonly expenseReceivableMinor: string;
  readonly lentMinor: string;
  readonly borrowedMinor: string;
  readonly ownStandardMinor: string;
  readonly ownCautiousMinor: string;
  readonly ownMinor: string;
  readonly openCount: number;
}

interface ClaimBalanceItemDto {
  readonly id: string;
  readonly open: { readonly minor: string; readonly currency: string };
  readonly recoverable: { readonly minor: string; readonly currency: string };
}

interface PersonalSettlementItemDto {
  readonly id: string;
  readonly claimId: string;
  readonly counterClaimId: string | null;
  readonly kind: PersonalSettlementKind;
  readonly settledOn: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly settledClaimMinor: string;
  readonly surplusAction: PersonalSettlementSurplusAction | null;
  readonly note: string | null;
}

interface ClaimValuationItemDto {
  readonly id: string;
  readonly claimId: string;
  readonly asOf: string;
  readonly recoverableMinor: string;
  readonly note: string | null;
  readonly revision?: string;
}

interface ListPersonalLoansPayload {
  readonly view: View;
  readonly asOf: string;
  readonly cautious: boolean;
  readonly baseCurrency: string;
  readonly parties: readonly LocalPartyDto[];
  readonly claims: readonly PersonalLoanDto[];
  readonly settlements?: readonly PersonalSettlementItemDto[];
  readonly valuations?: readonly ClaimValuationItemDto[];
  readonly report?: {
    readonly value: readonly ClaimBalanceItemDto[] | null;
  };
  readonly perspectives: readonly PersonalLoanPerspectiveDto[];
  readonly totalsByCurrency: readonly PersonalLoanCurrencyTotalDto[];
}

interface LedgerTxOption {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly bookedOn: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly status: string;
  readonly voidedAt: string | null;
  readonly postingKind?: string;
}

interface CashAccountOption {
  readonly id: string;
  readonly scopeId: string;
  readonly name: string;
  readonly kind: string;
  readonly currency: string;
  readonly archivedAt: string | null;
}

interface ParticipantDraft {
  readonly key: string;
  readonly partyAlias: string;
  readonly weightText: string;
  readonly exactText: string;
}

export interface PersonalLoansProps {
  readonly baseCurrency: string;
  readonly locale: UiLocaleId;
  readonly view?: View;
  readonly onOpenSetup?: () => void;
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
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", { credentials: "include" });
  if (!res.ok) throw new Error("CSRF_FAILED");
  const json = (await res.json()) as { csrfToken: string };
  return json.csrfToken;
}

function getTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function readTxIdFromLocation(): string {
  if (typeof window === "undefined") return "";
  const params = new URLSearchParams(window.location.search);
  return params.get("txId")?.trim() ?? "";
}

function parseOptionalMinor(text: string, currency: string): bigint | null {
  const cleaned = text.trim().replace(",", ".");
  if (!cleaned) return null;
  try {
    const val = minor(cleaned, currency);
    return val >= 0n ? val : null;
  } catch {
    return null;
  }
}

function parsePositiveBigIntWeight(text: string): bigint | null {
  const cleaned = text.trim();
  if (!/^[1-9]\d*$/.test(cleaned)) return null;
  try {
    const val = BigInt(cleaned);
    return val > 0n ? val : null;
  } catch {
    return null;
  }
}

function parsePositiveDecimalRatio(
  text: string,
): { readonly n: string; readonly d: string } | null {
  const cleaned = text.trim().replace(",", ".");
  if (!/^\d+(?:\.\d{1,8})?$/.test(cleaned)) return null;
  const parts = cleaned.split(".");
  const whole = parts[0] ?? "0";
  const frac = parts[1] ?? "";
  const n = BigInt(`${whole}${frac}`);
  if (n <= 0n) return null;
  const d = 10n ** BigInt(frac.length);
  return { n: n.toString(10), d: d.toString(10) };
}

export function PersonalLoans({
  baseCurrency,
  locale,
  view = "all",
}: PersonalLoansProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const fmtLocale = getFormattingLocale(locale);
  const fmt = React.useCallback(
    (minorVal: bigint | string, ccy: string) =>
      formatMoney(
        {
          minor: typeof minorVal === "bigint" ? minorVal : BigInt(minorVal),
          currency: ccy,
        },
        fmtLocale,
      ),
    [fmtLocale],
  );

  const [cautious, setCautious] = React.useState(false);
  const [data, setData] = React.useState<ListPersonalLoansPayload | null>(null);
  const [transactions, setTransactions] = React.useState<
    readonly LedgerTxOption[]
  >([]);
  const [cashAccounts, setCashAccounts] = React.useState<
    readonly CashAccountOption[]
  >([]);
  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [savedNotice, setSavedNotice] = React.useState<string | null>(null);
  const [showForms, setShowForms] = React.useState(false);
  const [remindersData, setRemindersData] =
    React.useState<PersonalLoanRemindersResponseDto | null>(null);
  const [userBlikPhone, setUserBlikPhone] = React.useState<string | null>(null);
  const [reminderTarget, setReminderTarget] =
    React.useState<ReminderComposerTarget | null>(null);

  const personalLoansSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (status !== "ready" || !data) return [];
    const out: TresoSignalId[] = [];
    const openByClaimId = new Map<string, bigint>();
    for (const bal of data.report?.value ?? []) {
      try {
        openByClaimId.set(bal.id, BigInt(bal.open.minor));
      } catch {
        // ignore invalid balance
      }
    }
    if (data.totalsByCurrency.some((row) => row.openCount > 0)) {
      out.push("personal_loans_open");
    }
    if (
      data.claims.some((claim) => {
        if (!claim.dueOn || claim.dueOn >= data.asOf) return false;
        const open = openByClaimId.get(claim.id);
        return open === undefined ? true : open > 0n;
      })
    ) {
      out.push("personal_loans_overdue");
    }
    return out;
  }, [status, data]);

  // New local pseudonym state (strictly local nickname — no email/phone/account)
  const [newPartyAlias, setNewPartyAlias] = React.useState("");
  const [newPartyNote, setNewPartyNote] = React.useState("");
  const [newPartyVisibility, setNewPartyVisibility] =
    React.useState<Visibility>("private");
  const [savingParty, setSavingParty] = React.useState(false);

  // Claim / split creation form state
  const initialPrefillTxIdRef = React.useRef<string>(readTxIdFromLocation());
  const prefillAppliedRef = React.useRef(false);
  const [kind, setKind] = React.useState<PersonalLoanKind>("expense");

  useTresoScreen({
    screenId: "personal_loans",
    subTab: showForms ? kind : "claims",
    realSignals: personalLoansSignals,
    dataState: status,
  });
  const [visibility, setVisibility] = React.useState<Visibility>("private");
  const [selectedTxId, setSelectedTxId] = React.useState<string>(
    () => initialPrefillTxIdRef.current,
  );
  const [splitMode, setSplitMode] =
    React.useState<PersonalLoanSplitMode>("equal");
  const [includeOwnShare, setIncludeOwnShare] = React.useState(true);
  const [ownWeightText, setOwnWeightText] = React.useState("1");
  const [ownExactText, setOwnExactText] = React.useState("");
  const [totalAmountText, setTotalAmountText] = React.useState("");
  const [currency, setCurrency] = React.useState(baseCurrency);
  const [occurredOn, setOccurredOn] = React.useState(getTodayIso);
  const [dueOn, setDueOn] = React.useState("");
  const [note, setNote] = React.useState("");
  const [participants, setParticipants] = React.useState<
    readonly ParticipantDraft[]
  >([
    {
      key: "p-1",
      partyAlias: "",
      weightText: "1",
      exactText: "",
    },
  ]);
  const [submitting, setSubmitting] = React.useState(false);
  const [deletingId, setDeletingId] = React.useState<string | null>(null);
  const [deleteConfirmTarget, setDeleteConfirmTarget] = React.useState<{
    readonly claim: PersonalLoanDto;
    readonly openMinor: bigint;
    readonly isReceivable: boolean;
    readonly isSettled: boolean;
  } | null>(null);

  // Inline settlement / valuation / M2 selective share panel state
  const [activeAction, setActiveAction] = React.useState<{
    readonly claimId: string;
    readonly mode: "settle" | "valuation" | "share";
  } | null>(null);
  const [settleKind, setSettleKind] =
    React.useState<PersonalSettlementKind>("bank");
  const [settleDay, setSettleDay] = React.useState(getTodayIso);
  const [settleAmountText, setSettleAmountText] = React.useState("");
  const [settleCurrency, setSettleCurrency] = React.useState(baseCurrency);
  const [settleTxId, setSettleTxId] = React.useState("");
  const [settleCashAccountId, setSettleCashAccountId] = React.useState("");
  const [settleCounterClaimId, setSettleCounterClaimId] = React.useState("");
  const [settleFxRateText, setSettleFxRateText] = React.useState("");
  const [settleNote, setSettleNote] = React.useState("");
  const [surplusRequired, setSurplusRequired] = React.useState(false);
  const [surplusAction, setSurplusAction] =
    React.useState<PersonalSettlementSurplusAction>("return");
  const [savingAction, setSavingAction] = React.useState(false);

  const [valAsOf, setValAsOf] = React.useState(getTodayIso);
  const [valRecoverableText, setValRecoverableText] = React.useState("");
  const [valNote, setValNote] = React.useState("");

  const [shareLabel, setShareLabel] = React.useState("");
  const [shareAmountText, setShareAmountText] = React.useState("");

  const mapError = React.useCallback(
    (httpStatus: number, code?: string): string => {
      if (code === "OVERPAYMENT_REQUIRES_DECISION") {
        return t("personalLoans.errors.overpaymentRequiresDecision");
      }
      if (code === "UNREPRESENTABLE_SURPLUS_SPLIT") {
        return t("personalLoans.errors.unrepresentableSurplusSplit");
      }
      if (code === "OFFSET_PARTY_MISMATCH") {
        return t("personalLoans.errors.offsetPartyMismatch");
      }
      if (code === "SETTLEMENT_BEFORE_CLAIM") {
        return t("personalLoans.errors.settlementBeforeClaim");
      }
      if (code === "SETTLEMENT_DATE_MISMATCH") {
        return t("personalLoans.errors.settlementDateMismatch");
      }
      if (code === "REVISION_CONFLICT") {
        return t("personalLoans.errors.revisionConflict");
      }
      if (code === "CLAIM_ALREADY_SETTLED") {
        return t("personalLoans.errors.claimAlreadySettled");
      }
      if (code === "SETTLEMENT_EXCEEDS_OPEN_BALANCE") {
        return t("personalLoans.errors.exceedsOpenBalance");
      }
      if (code === "CASH_ACCOUNT_REQUIRED" || code === "CASH_ACCOUNT_AMBIGUOUS") {
        return t("personalLoans.errors.cashAccountRequired");
      }
      if (code === "FX_REQUIRED" || code === "FX_MISMATCH") {
        return t("personalLoans.errors.fxRequired");
      }
      if (code === "MODULE_DISABLED") {
        return t("personalLoans.errors.householdModuleDisabled");
      }
      if (code === "ALREADY_SHARED") {
        return t("personalLoans.errors.alreadyShared");
      }
      if (
        code === "PRIVATE_TRANSACTION_REQUIRED" ||
        code === "PRIVATE_CLAIM_REQUIRED"
      ) {
        return t("personalLoans.errors.privateTxRequired");
      }
      if (httpStatus === 403) return t("personalLoans.errors.forbidden");
      if (httpStatus === 404) return t("personalLoans.errors.notFound");
      if (
        code === "PERSONAL_LOAN_OVER_ALLOCATION" ||
        code === "PERSONAL_SETTLEMENT_OVER_ALLOCATION"
      ) {
        return t("personalLoans.errors.overAllocation");
      }
      if (
        code === "PERSONAL_LOAN_SIGN_MISMATCH" ||
        code === "PERSONAL_SETTLEMENT_SIGN_MISMATCH"
      ) {
        return t("personalLoans.errors.signMismatch");
      }
      if (code === "DUPLICATE_LOCAL_PARTY_ALIAS") {
        return t("personalLoans.errors.duplicateAlias");
      }
      return t("personalLoans.errors.generic");
    },
    [t],
  );

  const loadData = React.useCallback(
    async (cautiousMode: boolean) => {
      setStatus("loading");
      setErrorMessage(null);
      try {
        const [loansRes, txRes, accRes, remindersRes] = await Promise.all([
          fetch(
            `/api/v1/personal-loans?view=${encodeURIComponent(view)}&cautious=${cautiousMode ? "true" : "false"}`,
            { credentials: "include" },
          ),
          fetch(
            `/api/v1/transactions?view=${encodeURIComponent(view)}&limit=50`,
            { credentials: "include" },
          ),
          fetch(`/api/v1/accounts?view=${encodeURIComponent(view)}`, {
            credentials: "include",
          }),
          listPersonalLoanReminders({ view }).catch(() => null),
        ]);
        if (!loansRes.ok) {
          setStatus("error");
          return;
        }
        const loansJson = (await loansRes.json()) as ListPersonalLoansPayload;
        setData(loansJson);
        setRemindersData(remindersRes);
        if (remindersRes) {
          setUserBlikPhone(remindersRes.blikPhone ?? null);
        }
        if (accRes.ok) {
          const accJson = (await accRes.json()) as {
            accounts?: CashAccountOption[];
          };
          setCashAccounts(
            (accJson.accounts ?? []).filter(
              (a) => a.kind === "cash" && a.archivedAt === null,
            ),
          );
        }
        if (txRes.ok) {
          const txJson = (await txRes.json()) as {
            transactions?: LedgerTxOption[];
          };
          const isEligibleTx = (tx: LedgerTxOption): boolean =>
            tx.status === "posted" &&
            tx.voidedAt === null &&
            tx.postingKind !== "balance_adjustment";
          const eligible = (txJson.transactions ?? []).filter(isEligibleTx);

          const deepLinkTxId = initialPrefillTxIdRef.current;
          if (
            deepLinkTxId &&
            !eligible.some((tx) => tx.id === deepLinkTxId)
          ) {
            const singleRes = await fetch(
              `/api/v1/transactions?view=${encodeURIComponent(view)}&id=${encodeURIComponent(deepLinkTxId)}&limit=1`,
              { credentials: "include" },
            );
            if (singleRes.ok) {
              const singleJson = (await singleRes.json()) as {
                transactions?: LedgerTxOption[];
              };
              const found = (singleJson.transactions ?? []).find(isEligibleTx);
              if (found) {
                eligible.unshift(found);
              }
            }
          }

          setTransactions(eligible);

          if (deepLinkTxId && !prefillAppliedRef.current) {
            prefillAppliedRef.current = true;
            const matched = eligible.find((tx) => tx.id === deepLinkTxId);
            if (!matched) {
              setSelectedTxId("");
              setErrorMessage(t("personalLoans.errors.notFound"));
            } else {
              setSelectedTxId(matched.id);
              const amt = BigInt(matched.amountMinor);
              if (amt > 0n) {
                setKind("borrowed");
                setIncludeOwnShare(false);
              } else {
                setKind("expense");
              }
            }
          }
        }
        setStatus("ready");
      } catch {
        setStatus("error");
      }
    },
    [view, t],
  );

  React.useEffect(() => {
    void loadData(cautious);
  }, [loadData, cautious]);

  const selectedTx = React.useMemo(
    () => transactions.find((tx) => tx.id === selectedTxId) ?? null,
    [transactions, selectedTxId],
  );

  const activeFormScopeKey = selectedTx
    ? `scope:${selectedTx.scopeId}`
    : `visibility:${visibility}`;

  const resetParticipantDrafts = React.useCallback(() => {
    setParticipants([
      { key: "p-1", partyAlias: "", weightText: "1", exactText: "" },
    ]);
  }, []);

  // Clear participant draft aliases & party selections whenever the active target scope changes
  // so a private pseudonym can NEVER be accidentally submitted into shared scope!
  const prevFormScopeKeyRef = React.useRef<string>(activeFormScopeKey);
  React.useEffect(() => {
    if (prevFormScopeKeyRef.current !== activeFormScopeKey) {
      prevFormScopeKeyRef.current = activeFormScopeKey;
      resetParticipantDrafts();
    }
  }, [activeFormScopeKey, resetParticipantDrafts]);

  const handleSelectedTxChange = React.useCallback(
    (nextTxId: string) => {
      const nextTx = transactions.find((tx) => tx.id === nextTxId) ?? null;
      const nextScopeKey = nextTx
        ? `scope:${nextTx.scopeId}`
        : `visibility:${visibility}`;
      if (nextScopeKey !== activeFormScopeKey) {
        prevFormScopeKeyRef.current = nextScopeKey;
        resetParticipantDrafts();
      }
      setSelectedTxId(nextTxId);
    },
    [transactions, visibility, activeFormScopeKey, resetParticipantDrafts],
  );

  const handleVisibilityChange = React.useCallback(
    (nextVisibility: Visibility) => {
      const nextScopeKey = selectedTx
        ? `scope:${selectedTx.scopeId}`
        : `visibility:${nextVisibility}`;
      if (nextScopeKey !== activeFormScopeKey) {
        prevFormScopeKeyRef.current = nextScopeKey;
        resetParticipantDrafts();
      }
      setVisibility(nextVisibility);
    },
    [selectedTx, activeFormScopeKey, resetParticipantDrafts],
  );

  const scopedParties = React.useMemo(() => {
    const allParties = data?.parties ?? [];
    if (selectedTx) {
      return allParties.filter((p) => p.scopeId === selectedTx.scopeId);
    }
    return allParties.filter((p) => p.visibility === visibility);
  }, [data?.parties, selectedTx, visibility]);

  const effectiveCurrency = selectedTx ? selectedTx.currency : currency;

  const eligibleTransactions = React.useMemo(() => {
    return transactions.filter((tx) => {
      const amt = BigInt(tx.amountMinor);
      if (kind === "borrowed") return amt > 0n;
      return amt < 0n;
    });
  }, [transactions, kind]);

  // Live deterministic exact-bigint split preview
  const splitPreview = React.useMemo(() => {
    const validParticipants = participants.filter(
      (p) => p.partyAlias.trim().length > 0,
    );
    if (validParticipants.length === 0) return null;

    const effectiveIncludeOwn = kind === "expense" && includeOwnShare;
    let totalMinor: bigint | null = null;
    if (selectedTx) {
      const raw = BigInt(selectedTx.amountMinor);
      totalMinor = raw < 0n ? -raw : raw;
    } else if (splitMode === "exact") {
      let sum = 0n;
      if (effectiveIncludeOwn) {
        const ownVal = ownExactText.trim()
          ? parseOptionalMinor(ownExactText, effectiveCurrency)
          : 0n;
        if (ownVal === null) return null;
        sum += ownVal;
      }
      for (const p of validParticipants) {
        const val = parseOptionalMinor(p.exactText, effectiveCurrency);
        if (val === null || val <= 0n) return null;
        sum += val;
      }
      totalMinor = sum > 0n ? sum : null;
    } else {
      totalMinor = parseOptionalMinor(totalAmountText, effectiveCurrency);
    }
    if (totalMinor === null || totalMinor <= 0n) return null;

    const splitInputs: Array<{
      readonly id: string;
      readonly isOwn?: boolean;
      readonly weight?: bigint;
      readonly exactMinor?: bigint;
    }> = [];

    if (effectiveIncludeOwn) {
      if (splitMode === "percentage") {
        const w = ownWeightText.trim() === "0" ? 0n : parsePositiveBigIntWeight(ownWeightText);
        if (w === null) return null;
        splitInputs.push({ id: "__self__", isOwn: true, weight: w });
      } else if (splitMode === "exact") {
        const val = ownExactText.trim()
          ? parseOptionalMinor(ownExactText, effectiveCurrency)
          : 0n;
        if (val === null) return null;
        splitInputs.push({ id: "__self__", isOwn: true, exactMinor: val });
      } else {
        splitInputs.push({ id: "__self__", isOwn: true });
      }
    }

    for (const p of validParticipants) {
      if (splitMode === "percentage") {
        const w = parsePositiveBigIntWeight(p.weightText);
        if (w === null) return null;
        splitInputs.push({ id: p.partyAlias.trim(), isOwn: false, weight: w });
      } else if (splitMode === "exact") {
        const val = parseOptionalMinor(p.exactText, effectiveCurrency);
        if (val === null || val <= 0n) return null;
        splitInputs.push({
          id: p.partyAlias.trim(),
          isOwn: false,
          exactMinor: val,
        });
      } else {
        splitInputs.push({ id: p.partyAlias.trim(), isOwn: false });
      }
    }

    try {
      return splitPersonalExpense({
        totalMinor,
        mode: splitMode,
        participants: splitInputs,
      });
    } catch {
      return null;
    }
  }, [
    participants,
    kind,
    includeOwnShare,
    selectedTx,
    splitMode,
    ownExactText,
    ownWeightText,
    totalAmountText,
    effectiveCurrency,
  ]);

  const handleAddParty = async (e: React.FormEvent) => {
    e.preventDefault();
    const alias = newPartyAlias.trim();
    if (!alias) return;
    setSavingParty(true);
    setErrorMessage(null);
    setSavedNotice(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/local-parties", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("local-party"),
        },
        body: JSON.stringify({
          visibility: newPartyVisibility,
          alias,
          note: newPartyNote.trim() || null,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { code?: string };
        setErrorMessage(mapError(res.status, err.code));
        return;
      }
      setNewPartyAlias("");
      setNewPartyNote("");
      await loadData(cautious);
    } catch {
      setErrorMessage(t("personalLoans.errors.generic"));
    } finally {
      setSavingParty(false);
    }
  };

  const handleAddParticipantRow = () => {
    setParticipants((prev) => [
      ...prev,
      {
        key: `p-${Date.now()}-${prev.length + 1}`,
        partyAlias: "",
        weightText: "1",
        exactText: "",
      },
    ]);
  };

  const handleRemoveParticipantRow = (key: string) => {
    setParticipants((prev) =>
      prev.length > 1 ? prev.filter((item) => item.key !== key) : prev,
    );
  };

  const handleSubmitClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setSavedNotice(null);

    const validParticipants = participants.filter(
      (p) => p.partyAlias.trim().length > 0,
    );
    if (validParticipants.length === 0) {
      setErrorMessage(t("personalLoans.errors.participantRequired"));
      return;
    }

    const effectiveIncludeOwn = kind === "expense" && includeOwnShare;
    const body: Record<string, unknown> = {
      kind,
      splitMode,
      ...(selectedTx
        ? { transactionId: selectedTx.id }
        : {
            visibility,
            currency: effectiveCurrency,
            occurredOn,
          }),
      ...(dueOn ? { dueOn } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(effectiveIncludeOwn ? { includeOwnShare: true } : {}),
    };

    if (!selectedTx && splitMode !== "exact") {
      const parsedTotal = parseOptionalMinor(totalAmountText, effectiveCurrency);
      if (parsedTotal === null || parsedTotal <= 0n) {
        setErrorMessage(t("personalLoans.errors.invalidAmount"));
        return;
      }
      body.totalMinor = parsedTotal.toString(10);
    }

    if (effectiveIncludeOwn && splitMode === "percentage") {
      const ownW =
        ownWeightText.trim() === "0"
          ? 0n
          : parsePositiveBigIntWeight(ownWeightText);
      if (ownW === null) {
        setErrorMessage(t("personalLoans.errors.invalidAmount"));
        return;
      }
      body.ownWeight = ownW.toString(10);
    }

    if (effectiveIncludeOwn && splitMode === "exact") {
      const ownEx = ownExactText.trim()
        ? parseOptionalMinor(ownExactText, effectiveCurrency)
        : 0n;
      if (ownEx === null) {
        setErrorMessage(t("personalLoans.errors.invalidAmount"));
        return;
      }
      body.ownExactMinor = ownEx.toString(10);
    }

    const partyByLowerAlias = new Map<string, LocalPartyDto>();
    for (const p of data?.parties ?? []) {
      const matchesScope = selectedTx
        ? p.scopeId === selectedTx.scopeId
        : p.visibility === visibility;
      if (matchesScope) {
        partyByLowerAlias.set(p.alias.trim().toLowerCase(), p);
      }
    }

    const participantPayloads: Array<Record<string, unknown>> = [];
    for (const p of validParticipants) {
      const trimmed = p.partyAlias.trim();
      const matched = partyByLowerAlias.get(trimmed.toLowerCase());
      const item: Record<string, unknown> = matched
        ? { partyId: matched.id }
        : { partyAlias: trimmed };
      if (splitMode === "percentage") {
        const w = parsePositiveBigIntWeight(p.weightText);
        if (w === null) {
          setErrorMessage(t("personalLoans.errors.invalidAmount"));
          return;
        }
        item.weight = w.toString(10);
      } else if (splitMode === "exact") {
        const ex = parseOptionalMinor(p.exactText, effectiveCurrency);
        if (ex === null || ex <= 0n) {
          setErrorMessage(t("personalLoans.errors.invalidAmount"));
          return;
        }
        item.exactMinor = ex.toString(10);
      }
      participantPayloads.push(item);
    }
    body.participants = participantPayloads;

    setSubmitting(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/personal-loans", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("personal-loan"),
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { code?: string };
        setErrorMessage(mapError(res.status, err.code));
        return;
      }
      const created = (await res.json()) as { claims: readonly unknown[] };
      setSelectedTxId("");
      setTotalAmountText("");
      setOwnExactText("");
      setDueOn("");
      setNote("");
      setParticipants([
        { key: "p-1", partyAlias: "", weightText: "1", exactText: "" },
      ]);
      setSavedNotice(
        t("personalLoans.form.savedNotice", { count: created.claims.length }),
      );
      setShowForms(false);
      await loadData(cautious);
    } catch {
      setErrorMessage(t("personalLoans.errors.generic"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteClaim = async (claimId: string) => {
    setDeletingId(claimId);
    setErrorMessage(null);
    setSavedNotice(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/personal-loans/${claimId}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("personal-loan-del"),
        },
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { code?: string };
        setErrorMessage(mapError(res.status, err.code));
        return;
      }
      setDeleteConfirmTarget(null);
      await loadData(cautious);
    } catch {
      setErrorMessage(t("personalLoans.errors.generic"));
    } finally {
      setDeletingId(null);
    }
  };

  const balanceByClaimId = React.useMemo(() => {
    const map = new Map<string, ClaimBalanceItemDto>();
    for (const b of data?.report?.value ?? []) {
      map.set(b.id, b);
    }
    return map;
  }, [data?.report?.value]);

  const claimById = React.useMemo(() => {
    const map = new Map<string, PersonalLoanDto>();
    for (const c of data?.claims ?? []) {
      map.set(c.id, c);
    }
    return map;
  }, [data?.claims]);

  const openInlineAction = (
    claim: PersonalLoanDto,
    mode: "settle" | "valuation" | "share",
  ) => {
    setErrorMessage(null);
    setSavedNotice(null);
    setSurplusRequired(false);
    setActiveAction({ claimId: claim.id, mode });
    const bal = balanceByClaimId.get(claim.id);
    const openMinor = BigInt(bal?.open.minor ?? claim.principalMinor);
    if (mode === "settle") {
      setSettleKind("bank");
      setSettleDay(getTodayIso());
      setSettleCurrency(claim.currency);
      setSettleAmountText("");
      setSettleTxId("");
      const matchingCash = cashAccounts.filter(
        (a) => a.scopeId === claim.scopeId && a.currency === claim.currency,
      );
      setSettleCashAccountId(
        matchingCash.length === 1 ? matchingCash[0]!.id : "",
      );
      setSettleCounterClaimId("");
      setSettleFxRateText("");
      setSettleNote("");
    } else if (mode === "valuation") {
      setValAsOf(getTodayIso());
      setValRecoverableText("");
      setValNote("");
    } else {
      setShareLabel(t("personalLoans.share.labelPlaceholder"));
      setShareAmountText(
        openMinor > 0n ? formatMinorDecimal(openMinor, claim.currency) : "",
      );
    }
  };

  const handleSubmitSettlement = async (
    e: React.FormEvent,
    claim: PersonalLoanDto,
  ) => {
    e.preventDefault();
    setErrorMessage(null);
    setSavedNotice(null);

    const parsedAmount = parseOptionalMinor(settleAmountText, settleCurrency);
    if (parsedAmount === null || parsedAmount <= 0n) {
      setErrorMessage(t("personalLoans.errors.invalidAmount"));
      return;
    }

    let fxPayload: Record<string, unknown> | null = null;
    if (settleCurrency !== claim.currency && settleKind !== "write_off") {
      const ratio = parsePositiveDecimalRatio(settleFxRateText);
      if (!ratio) {
        setErrorMessage(t("personalLoans.errors.fxRequired"));
        return;
      }
      fxPayload = {
        instrument: `${settleCurrency}/${claim.currency}`,
        currency: claim.currency,
        n: ratio.n,
        d: ratio.d,
        at: `${settleDay}T12:00:00.000Z`,
        source: "manual",
        basis: "fixing",
      };
    }

    const entryPayload: Record<string, unknown> = {
      day: settleDay,
      kind: settleKind,
      claimId: claim.id,
      amountMinor: parsedAmount.toString(10),
      currency: settleCurrency,
      ...(settleKind === "bank" ? { transactionId: settleTxId } : {}),
      ...(settleKind === "cash" && settleCashAccountId
        ? { cashAccountId: settleCashAccountId }
        : {}),
      ...(settleKind === "offset"
        ? { counterClaimId: settleCounterClaimId }
        : {}),
      ...(fxPayload ? { fx: fxPayload } : {}),
      ...(surplusRequired && (settleKind === "bank" || settleKind === "cash")
        ? { surplusDecision: { action: surplusAction } }
        : {}),
      ...(settleNote.trim() ? { note: settleNote.trim() } : {}),
    };

    setSavingAction(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/personal-loans/settlements", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("pl-settle"),
        },
        body: JSON.stringify({ entries: [entryPayload] }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { code?: string };
        if (
          err.code === "OVERPAYMENT_REQUIRES_DECISION" &&
          (settleKind === "bank" || settleKind === "cash")
        ) {
          setSurplusRequired(true);
        } else {
          setSurplusRequired(false);
        }
        setErrorMessage(mapError(res.status, err.code));
        return;
      }
      setActiveAction(null);
      setSurplusRequired(false);
      setSavedNotice(t("personalLoans.settlement.savedNotice"));
      await loadData(cautious);
    } catch {
      setErrorMessage(t("personalLoans.errors.generic"));
    } finally {
      setSavingAction(false);
    }
  };

  const handleSubmitValuation = async (
    e: React.FormEvent,
    claim: PersonalLoanDto,
  ) => {
    e.preventDefault();
    setErrorMessage(null);
    setSavedNotice(null);

    const parsedRec = parseOptionalMinor(valRecoverableText, claim.currency);
    if (parsedRec === null || parsedRec < 0n) {
      setErrorMessage(t("personalLoans.errors.invalidAmount"));
      return;
    }

    const existingVal = (data?.valuations ?? []).find(
      (v) => v.claimId === claim.id && v.asOf === valAsOf,
    );

    setSavingAction(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/personal-loans/${claim.id}/valuations`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("pl-val"),
        },
        body: JSON.stringify({
          asOf: valAsOf,
          recoverableMinor: parsedRec.toString(10),
          ...(valNote.trim() ? { note: valNote.trim() } : {}),
          ...(existingVal?.revision
            ? { expectedRevision: existingVal.revision }
            : {}),
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { code?: string };
        setErrorMessage(mapError(res.status, err.code));
        return;
      }
      setActiveAction(null);
      setSavedNotice(t("personalLoans.valuation.savedNotice"));
      await loadData(cautious);
    } catch {
      setErrorMessage(t("personalLoans.errors.generic"));
    } finally {
      setSavingAction(false);
    }
  };

  const handleSubmitShare = async (
    e: React.FormEvent,
    claim: PersonalLoanDto,
  ) => {
    e.preventDefault();
    setErrorMessage(null);
    setSavedNotice(null);

    const bal = balanceByClaimId.get(claim.id);
    const openMinor = BigInt(bal?.open.minor ?? claim.principalMinor);
    if (openMinor <= 0n) {
      setErrorMessage(t("personalLoans.errors.claimAlreadySettled"));
      return;
    }

    const parsedAmt = parseOptionalMinor(shareAmountText, claim.currency);
    if (parsedAmt === null || parsedAmt <= 0n || parsedAmt > openMinor) {
      setErrorMessage(t("personalLoans.errors.invalidAmount"));
      return;
    }

    const payload: Record<string, unknown> = {
      amountMinor: parsedAmt.toString(10),
    };
    if (shareLabel.trim()) {
      payload.label = shareLabel.trim();
    }

    setSavingAction(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/personal-loans/${claim.id}/share`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("pl-share"),
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { code?: string };
        setErrorMessage(mapError(res.status, err.code));
        return;
      }
      setActiveAction(null);
      setSavedNotice(t("personalLoans.share.savedNotice"));
      await loadData(cautious);
    } catch {
      setErrorMessage(t("personalLoans.errors.generic"));
    } finally {
      setSavingAction(false);
    }
  };

  if (status === "loading" && !data) {
    return (
      <StatePanel
        state="loading"
        testId="personal-loans-loading"
        title={t("personalLoans.loadingTitle")}
        description={t("personalLoans.loadingDescription")}
      />
    );
  }

  if (status === "error" || !data) {
    return (
      <StatePanel
        state="error"
        testId="personal-loans-error"
        title={t("personalLoans.errorTitle")}
        description={t("personalLoans.errorDescription")}
        action={
          <Button
            variant="primary"
            size="sm"
            onClick={() => void loadData(cautious)}
            data-testid="personal-loans-retry-btn"
          >
            {t("personalLoans.retry")}
          </Button>
        }
      />
    );
  }

  const overdueReminders = remindersData?.overdue ?? [];
  const upcomingReminders = remindersData?.upcoming ?? [];
  const overdueRemindersCount =
    remindersData?.overdueCount ?? overdueReminders.length;
  const upcomingRemindersCount =
    remindersData?.upcomingCount ?? upcomingReminders.length;
  const reminderByClaimId = new Map<string, PersonalLoanReminderItemDto>();
  for (const item of remindersData?.items ?? []) {
    reminderByClaimId.set(item.claimId, item);
  }

  const openReminderFromItem = (item: PersonalLoanReminderItemDto) => {
    setReminderTarget({
      claimId: item.claimId,
      partyAlias: item.partyAlias,
      openMinor: item.openMinor,
      currency: item.currency,
      dueOn: item.dueOn,
      overdueDays: item.overdueDays,
      label: item.label,
      initialSubject: item.subject,
      initialBody: item.body,
    });
  };

  const openReminderForClaim = (
    claim: PersonalLoanDto,
    openMinorVal: bigint,
  ) => {
    const matched = reminderByClaimId.get(claim.id);
    if (matched) {
      openReminderFromItem(matched);
      return;
    }
    let computedOverdueDays = 0;
    if (claim.dueOn && data.asOf && claim.dueOn < data.asOf) {
      try {
        computedOverdueDays = Math.max(1, diffCalendarDays(claim.dueOn, data.asOf));
      } catch {
        computedOverdueDays = 1;
      }
    }
    setReminderTarget({
      claimId: claim.id,
      partyAlias: claim.partyAlias,
      openMinor: openMinorVal.toString(10),
      currency: claim.currency,
      dueOn: claim.dueOn,
      overdueDays: computedOverdueDays,
      label: claim.note,
    });
  };

  const hasOpenClaims = data.claims.length > 0;
  const formsOpen =
    showForms || !hasOpenClaims || Boolean(initialPrefillTxIdRef.current);

  return (
    <div className="space-y-5" data-testid="personal-loans-page">
      {/* Header & Cautious View Switch */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ArrowRightLeft
              className="h-5 w-5 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h1 className="text-2xl font-semibold tracking-tight text-[var(--tr-fg)]">
              {t("personalLoans.title")}
            </h1>
            <Badge variant="outline">
              {t("personalLoans.openCount", { count: data.claims.length })}
            </Badge>
          </div>
          <p className="tr-muted text-sm">{t("personalLoans.description")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {hasOpenClaims ? (
            <Button
              type="button"
              variant={formsOpen ? "secondary" : "primary"}
              size="sm"
              onClick={() => setShowForms((v) => !v)}
              data-testid="pl-toggle-forms-btn"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>
                {formsOpen
                  ? t("personalLoans.form.hideFormsButton")
                  : t("personalLoans.form.newSettlementButton")}
              </span>
            </Button>
          ) : null}
          <div className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-1.5 text-xs">
            <span className="font-medium text-[var(--tr-fg)]">
              {t("personalLoans.cautiousLabel")}
            </span>
            <Badge variant={cautious ? "warn" : "accent"}>
              {cautious
                ? t("personalLoans.viewModeCautious")
                : t("personalLoans.viewModeStandard")}
            </Badge>
            <Switch
              checked={cautious}
              onCheckedChange={setCautious}
              aria-label={t("personalLoans.cautiousLabel")}
              data-testid="personal-loans-cautious-switch"
            />
          </div>
        </div>
      </div>

      {errorMessage ? (
        <div
          role="alert"
          aria-live="polite"
          data-testid="personal-loans-error-banner"
          className="rounded-[var(--tr-radius-md)] border border-[var(--tr-negative)] bg-[var(--tr-negative-soft)] px-4 py-3 text-sm text-[var(--tr-negative)]"
        >
          {errorMessage}
        </div>
      ) : null}

      {savedNotice ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="personal-loans-saved-banner"
          className="rounded-[var(--tr-radius-md)] border border-[var(--tr-positive)] bg-[var(--tr-positive-soft)] px-4 py-3 text-sm text-[var(--tr-positive)]"
        >
          {savedNotice}
        </div>
      ) : null}

      {/* In-app due / overdue receivables alert banner */}
      {overdueRemindersCount > 0 || upcomingRemindersCount > 0 ? (
        <Card
          data-testid="personal-loans-reminders-banner"
          className={
            overdueRemindersCount > 0
              ? "border-[var(--tr-warn)] bg-[var(--tr-warn-soft)]"
              : "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)]"
          }
        >
          <CardHeader className="pb-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Bell
                  className="h-4 w-4 text-[var(--tr-fg)]"
                  aria-hidden="true"
                />
                <CardTitle className="text-base">
                  {t("personalLoans.reminders.bannerTitle")}
                </CardTitle>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {overdueRemindersCount > 0 ? (
                  <Badge variant="danger">
                    {t("personalLoans.reminders.overdueCountBadge", {
                      count: overdueRemindersCount,
                    })}
                  </Badge>
                ) : null}
                {upcomingRemindersCount > 0 ? (
                  <Badge variant="accent">
                    {t("personalLoans.reminders.upcomingCountBadge", {
                      count: upcomingRemindersCount,
                    })}
                  </Badge>
                ) : null}
              </div>
            </div>
            <CardDescription>
              {t("personalLoans.reminders.bannerDescription")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {(remindersData?.items ?? []).slice(0, 6).map((item) => (
              <div
                key={item.claimId}
                data-testid={`pl-reminder-item-${item.claimId}`}
                className="flex flex-col gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-xs sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-[var(--tr-fg)]">
                      {item.partyAlias}
                    </span>
                    {item.label ? (
                      <span className="tr-muted truncate">· {item.label}</span>
                    ) : null}
                    <Badge variant={item.overdueDays > 0 ? "danger" : "accent"}>
                      {item.overdueDays > 0
                        ? t("personalLoans.reminders.overdueBadge", {
                            days: item.overdueDays,
                          })
                        : t("personalLoans.reminders.upcomingBadge")}
                    </Badge>
                  </div>
                  {item.dueOn ? (
                    <div className="tr-muted tabular-nums">
                      {t("personalLoans.claims.dueLabel", { day: item.dueOn })}
                    </div>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <MoneyAmount className="font-semibold tabular-nums text-[var(--tr-fg)]">
                    {fmt(item.openMinor, item.currency)}
                  </MoneyAmount>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    data-testid={`pl-banner-remind-${item.claimId}`}
                    onClick={() => openReminderFromItem(item)}
                  >
                    <Bell className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("personalLoans.reminders.remindButton")}</span>
                  </Button>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {/* Per-currency summary cards */}
      {data.totalsByCurrency.length > 0 ? (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {data.totalsByCurrency.map((row) => (
            <Card key={row.currency} data-testid={`personal-loans-totals-${row.currency}`}>
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="text-base">
                    {t("personalLoans.currencyTotalsTitle", {
                      currency: row.currency,
                    })}
                  </CardTitle>
                  <Badge variant="outline">
                    {t("personalLoans.openCount", { count: row.openCount })}
                  </Badge>
                </div>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="tr-muted">
                    {t("personalLoans.summary.receivables")}
                  </span>
                  <MoneyAmount className="font-semibold tabular-nums text-[var(--tr-positive)]">
                    {fmt(row.receivableMinor, row.currency)}
                  </MoneyAmount>
                </div>
                <div className="flex items-center justify-between">
                  <span className="tr-muted">
                    {t("personalLoans.summary.payables")}
                  </span>
                  <MoneyAmount className="font-semibold tabular-nums text-[var(--tr-negative)]">
                    {fmt(row.payableMinor, row.currency)}
                  </MoneyAmount>
                </div>
                <div className="flex items-center justify-between">
                  <span className="tr-muted">
                    {t("personalLoans.summary.ownCost")}
                  </span>
                  <MoneyAmount className="font-semibold tabular-nums text-[var(--tr-fg)]">
                    {fmt(row.ownMinor, row.currency)}
                  </MoneyAmount>
                </div>
                <div className="border-t border-[var(--tr-border)] pt-2 text-xs tr-muted space-y-1">
                  <div>
                    {t("personalLoans.summary.sharedExpenseReceivables", {
                      amount: privacyMasked
                        ? PRIVACY_MASK_TEXT
                        : fmt(row.expenseReceivableMinor, row.currency),
                    })}
                  </div>
                  <div>
                    {t("personalLoans.summary.lentTotal", {
                      amount: privacyMasked
                        ? PRIVACY_MASK_TEXT
                        : fmt(row.lentMinor, row.currency),
                    })}
                  </div>
                  <div>
                    {t("personalLoans.summary.borrowedTotal", {
                      amount: privacyMasked
                        ? PRIVACY_MASK_TEXT
                        : fmt(row.borrowedMinor, row.currency),
                    })}
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : null}

      {/* Collapsible Split/Loan form + Local Pseudonyms (auto-open when empty, collapsed when open settlements exist) */}
      {formsOpen ? (
        <div className="grid gap-6 lg:grid-cols-3" data-testid="pl-forms-section">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>{t("personalLoans.form.title")}</CardTitle>
            <CardDescription>
              {t("personalLoans.form.description")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmitClaim} className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="pl-kind"
                    className="block text-xs font-semibold text-[var(--tr-fg)]"
                  >
                    {t("personalLoans.form.kindLabel")}
                  </label>
                  <select
                    id="pl-kind"
                    data-testid="pl-kind-select"
                    value={kind}
                    onChange={(e) => {
                      const nextKind = e.target.value as PersonalLoanKind;
                      setKind(nextKind);
                      if (nextKind !== "expense") {
                        setIncludeOwnShare(false);
                      }
                      handleSelectedTxChange("");
                    }}
                    className={INPUT_CLASS}
                  >
                    <option value="expense">
                      {t("personalLoans.kinds.expense")}
                    </option>
                    <option value="lent">
                      {t("personalLoans.kinds.lent")}
                    </option>
                    <option value="borrowed">
                      {t("personalLoans.kinds.borrowed")}
                    </option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="pl-split-mode"
                    className="block text-xs font-semibold text-[var(--tr-fg)]"
                  >
                    {t("personalLoans.form.splitModeLabel")}
                  </label>
                  <select
                    id="pl-split-mode"
                    data-testid="pl-split-mode-select"
                    value={splitMode}
                    onChange={(e) =>
                      setSplitMode(e.target.value as PersonalLoanSplitMode)
                    }
                    className={INPUT_CLASS}
                  >
                    <option value="equal">
                      {t("personalLoans.splitModes.equal")}
                    </option>
                    <option value="percentage">
                      {t("personalLoans.splitModes.percentage")}
                    </option>
                    <option value="exact">
                      {t("personalLoans.splitModes.exact")}
                    </option>
                  </select>
                </div>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="pl-transaction"
                  className="block text-xs font-semibold text-[var(--tr-fg)]"
                >
                  {t("personalLoans.form.transactionLabel")}
                </label>
                <select
                  id="pl-transaction"
                  data-testid="pl-transaction-select"
                  value={selectedTxId}
                  onChange={(e) => handleSelectedTxChange(e.target.value)}
                  className={INPUT_CLASS}
                >
                  <option value="">
                    {t("personalLoans.form.transactionNone")}
                  </option>
                  {eligibleTransactions.map((tx) => (
                    <option key={tx.id} value={tx.id}>
                      {tx.bookedOn} · {tx.payee || tx.title} ·{" "}
                      {fmt(tx.amountMinor, tx.currency)}
                    </option>
                  ))}
                </select>
              </div>

              {!selectedTx ? (
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1">
                    <label
                      htmlFor="pl-visibility"
                      className="block text-xs font-semibold text-[var(--tr-fg)]"
                    >
                      {t("personalLoans.form.visibilityLabel")}
                    </label>
                    <select
                      id="pl-visibility"
                      value={visibility}
                      onChange={(e) =>
                        handleVisibilityChange(e.target.value as Visibility)
                      }
                      className={INPUT_CLASS}
                    >
                      <option value="private">
                        {t("personalLoans.form.visibilityPrivate")}
                      </option>
                      <option value="shared">
                        {t("personalLoans.form.visibilityShared")}
                      </option>
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="pl-currency"
                      className="block text-xs font-semibold text-[var(--tr-fg)]"
                    >
                      {t("personalLoans.form.currencyLabel")}
                    </label>
                    <select
                      id="pl-currency"
                      value={currency}
                      onChange={(e) => setCurrency(e.target.value)}
                      className={INPUT_CLASS}
                    >
                      {SUPPORTED_CURRENCIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="pl-occurred-on"
                      className="block text-xs font-semibold text-[var(--tr-fg)]"
                    >
                      {t("personalLoans.form.occurredOnLabel")}
                    </label>
                    <input
                      id="pl-occurred-on"
                      type="date"
                      value={occurredOn}
                      onChange={(e) => setOccurredOn(e.target.value)}
                      required
                      className={INPUT_CLASS}
                    />
                  </div>
                </div>
              ) : null}

              {!selectedTx && splitMode !== "exact" ? (
                <div className="space-y-1">
                  <label
                    htmlFor="pl-total-amount"
                    className="block text-xs font-semibold text-[var(--tr-fg)]"
                  >
                    {t("personalLoans.form.totalAmountLabel")} ({effectiveCurrency})
                  </label>
                  <input
                    id="pl-total-amount"
                    type="text"
                    inputMode="decimal"
                    value={totalAmountText}
                    onChange={(e) => setTotalAmountText(e.target.value)}
                    placeholder="300.00"
                    className={INPUT_CLASS}
                  />
                </div>
              ) : null}

              {kind === "expense" ? (
                <div className="space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--tr-fg)]">
                      {t("personalLoans.form.includeOwnLabel")}
                    </span>
                    <Switch
                      checked={includeOwnShare}
                      onCheckedChange={setIncludeOwnShare}
                      aria-label={t("personalLoans.form.includeOwnLabel")}
                      data-testid="pl-include-own-switch"
                    />
                  </div>
                  {includeOwnShare && splitMode === "percentage" ? (
                    <div className="space-y-1">
                      <label
                        htmlFor="pl-own-weight"
                        className="block text-xs font-medium text-[var(--tr-fg)]"
                      >
                        {t("personalLoans.form.ownWeightLabel")}
                      </label>
                      <input
                        id="pl-own-weight"
                        type="text"
                        inputMode="numeric"
                        value={ownWeightText}
                        onChange={(e) => setOwnWeightText(e.target.value)}
                        className={INPUT_CLASS}
                      />
                    </div>
                  ) : null}
                  {includeOwnShare && splitMode === "exact" ? (
                    <div className="space-y-1">
                      <label
                        htmlFor="pl-own-exact"
                        className="block text-xs font-medium text-[var(--tr-fg)]"
                      >
                        {t("personalLoans.form.ownExactLabel")} ({effectiveCurrency})
                      </label>
                      <input
                        id="pl-own-exact"
                        type="text"
                        inputMode="decimal"
                        value={ownExactText}
                        onChange={(e) => setOwnExactText(e.target.value)}
                        placeholder="100.00"
                        className={INPUT_CLASS}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Multi-party participants list */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[var(--tr-fg)]">
                    {t("personalLoans.form.participantsTitle")}
                  </span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={handleAddParticipantRow}
                    data-testid="pl-add-participant-btn"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("personalLoans.form.addParticipant")}</span>
                  </Button>
                </div>

                <datalist id="pl-local-parties-datalist">
                  {scopedParties.map((p) => (
                    <option key={p.id} value={p.alias} />
                  ))}
                </datalist>

                <div className="space-y-2">
                  {participants.map((p, idx) => (
                    <div
                      key={p.key}
                      className="grid gap-2 sm:grid-cols-12 items-center"
                    >
                      <div
                        className={
                          splitMode === "equal"
                            ? "sm:col-span-10"
                            : "sm:col-span-7"
                        }
                      >
                        <input
                          type="text"
                          list="pl-local-parties-datalist"
                          maxLength={120}
                          value={p.partyAlias}
                          aria-label={t(
                            "personalLoans.form.participantAliasPlaceholder",
                          )}
                          placeholder={t(
                            "personalLoans.form.participantAliasPlaceholder",
                          )}
                          data-testid={`pl-participant-alias-${idx}`}
                          onChange={(e) =>
                            setParticipants((prev) =>
                              prev.map((row) =>
                                row.key === p.key
                                  ? { ...row, partyAlias: e.target.value }
                                  : row,
                              ),
                            )
                          }
                          className={INPUT_CLASS}
                        />
                      </div>

                      {splitMode === "percentage" ? (
                        <div className="sm:col-span-3">
                          <input
                            type="text"
                            inputMode="numeric"
                            value={p.weightText}
                            aria-label={t(
                              "personalLoans.form.participantWeightLabel",
                            )}
                            placeholder={t(
                              "personalLoans.form.participantWeightLabel",
                            )}
                            data-testid={`pl-participant-weight-${idx}`}
                            onChange={(e) =>
                              setParticipants((prev) =>
                                prev.map((row) =>
                                  row.key === p.key
                                    ? { ...row, weightText: e.target.value }
                                    : row,
                                ),
                              )
                            }
                            className={INPUT_CLASS}
                          />
                        </div>
                      ) : null}

                      {splitMode === "exact" ? (
                        <div className="sm:col-span-3">
                          <input
                            type="text"
                            inputMode="decimal"
                            value={p.exactText}
                            aria-label={t(
                              "personalLoans.form.participantAmountLabel",
                            )}
                            placeholder={t(
                              "personalLoans.form.participantAmountLabel",
                            )}
                            data-testid={`pl-participant-exact-${idx}`}
                            onChange={(e) =>
                              setParticipants((prev) =>
                                prev.map((row) =>
                                  row.key === p.key
                                    ? { ...row, exactText: e.target.value }
                                    : row,
                                ),
                              )
                            }
                            className={INPUT_CLASS}
                          />
                        </div>
                      ) : null}

                      <div className="sm:col-span-2 flex justify-end">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={participants.length <= 1}
                          onClick={() => handleRemoveParticipantRow(p.key)}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                          <span className="sr-only">
                            {t("personalLoans.form.removeParticipant")}
                          </span>
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Optional due date & note */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="pl-due-on"
                    className="block text-xs font-semibold text-[var(--tr-fg)]"
                  >
                    {t("personalLoans.form.dueOnLabel")}
                  </label>
                  <input
                    id="pl-due-on"
                    type="date"
                    value={dueOn}
                    onChange={(e) => setDueOn(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="pl-note"
                    className="block text-xs font-semibold text-[var(--tr-fg)]"
                  >
                    {t("personalLoans.form.noteLabel")}
                  </label>
                  <input
                    id="pl-note"
                    type="text"
                    maxLength={500}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
              </div>

              {/* Deterministic split preview */}
              {splitPreview ? (
                <div
                  data-testid="pl-split-preview"
                  className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 space-y-2 text-xs"
                >
                  <div className="font-semibold text-[var(--tr-fg)]">
                    {t("personalLoans.form.previewTitle")}
                  </div>
                  <div className="flex flex-wrap gap-3 tabular-nums">
                    {kind === "expense" ? (
                      <span>
                        {t("personalLoans.form.previewOwn", {
                          amount: fmt(splitPreview.ownMinor, effectiveCurrency),
                        })}
                      </span>
                    ) : null}
                    <span className="font-medium text-[var(--tr-accent)]">
                      {kind === "borrowed"
                        ? t("personalLoans.form.previewPayable", {
                            amount: fmt(
                              splitPreview.receivableMinor,
                              effectiveCurrency,
                            ),
                          })
                        : t("personalLoans.form.previewReceivable", {
                            amount: fmt(
                              splitPreview.receivableMinor,
                              effectiveCurrency,
                            ),
                          })}
                    </span>
                  </div>
                </div>
              ) : null}

              <Button
                type="submit"
                variant="primary"
                disabled={submitting}
                data-testid="pl-submit-btn"
              >
                {submitting
                  ? t("personalLoans.form.submitting")
                  : t("personalLoans.form.submitButton")}
              </Button>
            </form>
          </CardContent>
        </Card>

        {/* Local pseudonyms panel */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Users className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
              <span>{t("personalLoans.parties.title")}</span>
            </CardTitle>
            <CardDescription>
              {t("personalLoans.parties.description")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <form onSubmit={handleAddParty} className="space-y-3">
              <div className="space-y-1">
                <label
                  htmlFor="pl-new-party-alias"
                  className="block text-xs font-semibold text-[var(--tr-fg)]"
                >
                  {t("personalLoans.parties.aliasLabel")}
                </label>
                <input
                  id="pl-new-party-alias"
                  type="text"
                  maxLength={120}
                  required
                  value={newPartyAlias}
                  onChange={(e) => setNewPartyAlias(e.target.value)}
                  placeholder={t("personalLoans.parties.aliasPlaceholder")}
                  data-testid="pl-new-party-alias-input"
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="pl-new-party-note"
                  className="block text-xs font-semibold text-[var(--tr-fg)]"
                >
                  {t("personalLoans.parties.noteLabel")}
                </label>
                <input
                  id="pl-new-party-note"
                  type="text"
                  maxLength={500}
                  value={newPartyNote}
                  onChange={(e) => setNewPartyNote(e.target.value)}
                  placeholder={t("personalLoans.parties.notePlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="pl-new-party-visibility"
                  className="block text-xs font-semibold text-[var(--tr-fg)]"
                >
                  {t("personalLoans.form.visibilityLabel")}
                </label>
                <select
                  id="pl-new-party-visibility"
                  value={newPartyVisibility}
                  onChange={(e) =>
                    setNewPartyVisibility(e.target.value as Visibility)
                  }
                  className={INPUT_CLASS}
                >
                  <option value="private">
                    {t("personalLoans.form.visibilityPrivate")}
                  </option>
                  <option value="shared">
                    {t("personalLoans.form.visibilityShared")}
                  </option>
                </select>
              </div>

              <Button
                type="submit"
                variant="secondary"
                size="sm"
                disabled={savingParty}
                data-testid="pl-add-party-btn"
              >
                <UserPlus className="h-4 w-4" aria-hidden="true" />
                <span>
                  {savingParty
                    ? t("personalLoans.parties.adding")
                    : t("personalLoans.parties.addButton")}
                </span>
              </Button>
            </form>

            {data.parties.length === 0 ? (
              <p className="tr-muted text-xs">
                {t("personalLoans.parties.empty")}
              </p>
            ) : (
              <ul className="space-y-2 border-t border-[var(--tr-border)] pt-3">
                {data.parties.map((party) => (
                  <li
                    key={party.id}
                    className="flex items-start justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-3 py-2 text-sm"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--tr-fg)] truncate">
                        {party.alias}
                      </div>
                      {party.note ? (
                        <div className="tr-muted text-xs truncate">
                          {party.note}
                        </div>
                      ) : null}
                    </div>
                    <Badge variant="outline">
                      {party.visibility === "private"
                        ? t("personalLoans.form.visibilityPrivate")
                        : t("personalLoans.form.visibilityShared")}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
        </div>
      ) : null}

      {/* Linked transaction perspectives table */}
      {data.perspectives.length > 0 ? (
        <Card data-testid="personal-loans-perspectives-card">
          <CardHeader>
            <CardTitle>{t("personalLoans.perspectives.title")}</CardTitle>
            <CardDescription>
              {t("personalLoans.perspectives.description")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div
              className="space-y-2.5 sm:hidden"
              data-testid="personal-loans-perspectives-mobile-cards"
            >
              {data.perspectives.map((p) => (
                <div
                  key={`${p.transactionId}:${p.splitId ?? "tx"}`}
                  className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="font-semibold text-[var(--tr-fg)]">
                      {p.payee || "—"}
                    </span>
                    <span className="tr-muted shrink-0 tabular-nums">
                      {p.bookedOn}
                    </span>
                  </div>
                  <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5">
                    <div>
                      <dt className="tr-muted">
                        {t("personalLoans.perspectives.colCashflow")}
                      </dt>
                      <dd className="tabular-nums">
                        <MoneyAmount>{fmt(p.cashflowMinor, p.currency)}</MoneyAmount>
                      </dd>
                    </div>
                    <div className="text-right">
                      <dt className="tr-muted">
                        {t("personalLoans.perspectives.colOwn")}
                      </dt>
                      <dd className="font-medium tabular-nums">
                        <MoneyAmount>{fmt(p.ownMinor, p.currency)}</MoneyAmount>
                      </dd>
                    </div>
                    <div>
                      <dt className="tr-muted">
                        {t("personalLoans.perspectives.colReceivable")}
                      </dt>
                      <dd className="tabular-nums text-[var(--tr-positive)]">
                        <MoneyAmount>{fmt(p.receivableMinor, p.currency)}</MoneyAmount>
                      </dd>
                    </div>
                    <div className="text-right">
                      <dt className="tr-muted">
                        {t("personalLoans.perspectives.colPayable")}
                      </dt>
                      <dd className="tabular-nums text-[var(--tr-negative)]">
                        <MoneyAmount>{fmt(p.payableMinor, p.currency)}</MoneyAmount>
                      </dd>
                    </div>
                  </dl>
                </div>
              ))}
            </div>
            <div className="hidden overflow-x-auto sm:block">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-[var(--tr-border)] text-xs tr-muted">
                    <th className="py-2 pr-3">
                      {t("personalLoans.perspectives.colDate")}
                    </th>
                    <th className="py-2 pr-3">
                      {t("personalLoans.perspectives.colPayee")}
                    </th>
                    <th className="py-2 pr-3 text-right">
                      {t("personalLoans.perspectives.colCashflow")}
                    </th>
                    <th className="py-2 pr-3 text-right">
                      {t("personalLoans.perspectives.colOwn")}
                    </th>
                    <th className="py-2 pr-3 text-right">
                      {t("personalLoans.perspectives.colReceivable")}
                    </th>
                    <th className="py-2 text-right">
                      {t("personalLoans.perspectives.colPayable")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.perspectives.map((p) => (
                    <tr
                      key={`${p.transactionId}:${p.splitId ?? "tx"}`}
                      className="border-b border-[var(--tr-border)] last:border-b-0"
                    >
                      <td className="py-2 pr-3 tabular-nums text-xs">
                        {p.bookedOn}
                      </td>
                      <td className="py-2 pr-3 font-medium text-[var(--tr-fg)]">
                        {p.payee || "—"}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">
                        <MoneyAmount>{fmt(p.cashflowMinor, p.currency)}</MoneyAmount>
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums font-medium">
                        <MoneyAmount>{fmt(p.ownMinor, p.currency)}</MoneyAmount>
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums text-[var(--tr-positive)]">
                        <MoneyAmount>{fmt(p.receivableMinor, p.currency)}</MoneyAmount>
                      </td>
                      <td className="py-2 text-right tabular-nums text-[var(--tr-negative)]">
                        <MoneyAmount>{fmt(p.payableMinor, p.currency)}</MoneyAmount>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* Open claims list */}
      {data.claims.length === 0 ? (
        <StatePanel
          state="empty"
          testId="personal-loans-empty"
          title={t("personalLoans.emptyTitle")}
          description={t("personalLoans.emptyDescription")}
        />
      ) : (
        <Card data-testid="personal-loans-claims-card">
          <CardHeader>
            <CardTitle>{t("personalLoans.claims.title")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {data.claims.map((claim) => {
              const bal = balanceByClaimId.get(claim.id);
              const openMinor = BigInt(bal?.open.minor ?? claim.principalMinor);
              const recoverableMinor = BigInt(
                bal?.recoverable.minor ?? claim.principalMinor,
              );
              const isSettled = openMinor === 0n;
              const isReceivable =
                claim.kind === "expense" || claim.kind === "lent";
              const isOverdue =
                !isSettled &&
                claim.dueOn !== null &&
                data.asOf > claim.dueOn;
              const isPanelOpen = activeAction?.claimId === claim.id;

              const repayTxCandidates = transactions.filter((tx) => {
                if (tx.scopeId !== claim.scopeId) return false;
                const amt = BigInt(tx.amountMinor);
                return isReceivable ? amt > 0n : amt < 0n;
              });

              const offsetCandidates = data.claims.filter((other) => {
                if (
                  other.id === claim.id ||
                  other.scopeId !== claim.scopeId ||
                  other.partyId !== claim.partyId
                ) {
                  return false;
                }
                const otherIsRec =
                  other.kind === "expense" || other.kind === "lent";
                if (otherIsRec === isReceivable) return false;
                const otherOpen = BigInt(
                  balanceByClaimId.get(other.id)?.open.minor ??
                    other.principalMinor,
                );
                return otherOpen > 0n;
              });

              const cashAccountCandidates = cashAccounts.filter(
                (acc) =>
                  acc.scopeId === claim.scopeId &&
                  acc.currency === settleCurrency,
              );

              return (
                <div
                  key={claim.id}
                  data-testid={`personal-loan-row-${claim.id}`}
                  className="space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3"
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className="font-semibold text-[var(--tr-fg)]"
                          data-testid={`personal-loan-direction-${claim.id}`}
                        >
                          {isReceivable
                            ? t("personalLoans.claims.directionReceivable", {
                                party: claim.partyAlias,
                              })
                            : t("personalLoans.claims.directionPayable", {
                                party: claim.partyAlias,
                              })}
                        </span>
                        <Badge
                          variant={
                            claim.kind === "borrowed"
                              ? "warn"
                              : claim.kind === "lent"
                                ? "accent"
                                : "outline"
                          }
                        >
                          {t(`personalLoans.kinds.${claim.kind}`)}
                        </Badge>
                        {claim.transactionId ? (
                          <Badge variant="outline">
                            {t("personalLoans.claims.linkedBadge")}
                          </Badge>
                        ) : null}
                        {isSettled ? (
                          <Badge variant="accent">
                            {t("personalLoans.claims.settledBadge")}
                          </Badge>
                        ) : null}
                        {isOverdue ? (
                          <Badge variant="warn">
                            {t("personalLoans.claims.overdueBadge")}
                          </Badge>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap gap-3 text-xs tr-muted tabular-nums">
                        <span>{claim.occurredOn}</span>
                        {claim.dueOn ? (
                          <span>
                            {t("personalLoans.claims.dueLabel", {
                              day: claim.dueOn,
                            })}
                          </span>
                        ) : null}
                        <span>
                          {t("personalLoans.claims.openBalance", {
                            amount: privacyMasked
                              ? PRIVACY_MASK_TEXT
                              : fmt(openMinor, claim.currency),
                          })}
                        </span>
                        {isReceivable && recoverableMinor !== openMinor ? (
                          <span className="text-[var(--tr-warn)] font-medium">
                            {t("personalLoans.claims.recoverableBalance", {
                              amount: privacyMasked
                                ? PRIVACY_MASK_TEXT
                                : fmt(recoverableMinor, claim.currency),
                            })}
                          </span>
                        ) : null}
                        {BigInt(claim.ownMinor) > 0n ? (
                          <span>
                            {t("personalLoans.claims.ownShareHint", {
                              amount: privacyMasked
                                ? PRIVACY_MASK_TEXT
                                : fmt(claim.ownMinor, claim.currency),
                            })}
                          </span>
                        ) : null}
                        {claim.note ? <span>{claim.note}</span> : null}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <MoneyAmount className="text-base font-semibold tabular-nums text-[var(--tr-fg)]">
                        {fmt(claim.principalMinor, claim.currency)}
                      </MoneyAmount>
                      {isReceivable && !isSettled ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => openReminderForClaim(claim, openMinor)}
                          data-testid={`personal-loan-remind-${claim.id}`}
                        >
                          <Bell className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>
                            {t("personalLoans.reminders.remindButton")}
                          </span>
                        </Button>
                      ) : null}
                      {!isSettled ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => openInlineAction(claim, "settle")}
                          data-testid={`personal-loan-settle-${claim.id}`}
                        >
                          <CheckCircle2
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>{t("personalLoans.claims.settleButton")}</span>
                        </Button>
                      ) : null}
                      {isReceivable && !isSettled ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => openInlineAction(claim, "valuation")}
                          data-testid={`personal-loan-valuation-${claim.id}`}
                        >
                          <Scale className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>
                            {t("personalLoans.claims.valuationButton")}
                          </span>
                        </Button>
                      ) : null}
                      {claim.visibility === "private" &&
                      claim.transactionId &&
                      !isSettled ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => openInlineAction(claim, "share")}
                          data-testid={`personal-loan-share-${claim.id}`}
                        >
                          <Send className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t("personalLoans.claims.shareButton")}</span>
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={deletingId === claim.id}
                        onClick={() =>
                          setDeleteConfirmTarget({
                            claim,
                            openMinor,
                            isReceivable,
                            isSettled,
                          })
                        }
                        data-testid={`personal-loan-delete-${claim.id}`}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                        <span>
                          {deletingId === claim.id
                            ? t("personalLoans.claims.deleting")
                            : t("personalLoans.claims.deleteButton")}
                        </span>
                      </Button>
                    </div>
                  </div>

                  {isPanelOpen && activeAction.mode === "settle" ? (
                    <form
                      onSubmit={(e) => void handleSubmitSettlement(e, claim)}
                      data-testid={`pl-settle-form-${claim.id}`}
                      className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3"
                    >
                      <div className="text-xs font-semibold text-[var(--tr-fg)]">
                        {t("personalLoans.settlement.title")}
                      </div>
                      <div className="grid gap-3 sm:grid-cols-3">
                        <div className="space-y-1">
                          <label
                            htmlFor={`pl-settle-kind-${claim.id}`}
                            className="block text-xs font-medium text-[var(--tr-fg)]"
                          >
                            {t("personalLoans.settlement.kindLabel")}
                          </label>
                          <select
                            id={`pl-settle-kind-${claim.id}`}
                            value={settleKind}
                            onChange={(e) => {
                              const next = e.target
                                .value as PersonalSettlementKind;
                              setSettleKind(next);
                              setSurplusRequired(false);
                              if (next === "write_off") {
                                setSettleCurrency(claim.currency);
                              } else if (next === "cash") {
                                const matchedCash = cashAccounts.filter(
                                  (a) =>
                                    a.scopeId === claim.scopeId &&
                                    a.currency === settleCurrency,
                                );
                                setSettleCashAccountId(
                                  matchedCash.length === 1
                                    ? matchedCash[0]!.id
                                    : "",
                                );
                              }
                            }}
                            className={INPUT_CLASS}
                          >
                            <option value="bank">
                              {t("personalLoans.settlement.kinds.bank")}
                            </option>
                            <option value="cash">
                              {t("personalLoans.settlement.kinds.cash")}
                            </option>
                            <option value="offset">
                              {t("personalLoans.settlement.kinds.offset")}
                            </option>
                            {isReceivable ? (
                              <option value="write_off">
                                {t("personalLoans.settlement.kinds.write_off")}
                              </option>
                            ) : null}
                          </select>
                        </div>
                        <div className="space-y-1">
                          <label
                            htmlFor={`pl-settle-day-${claim.id}`}
                            className="block text-xs font-medium text-[var(--tr-fg)]"
                          >
                            {t("personalLoans.settlement.dayLabel")}
                          </label>
                          <input
                            id={`pl-settle-day-${claim.id}`}
                            type="date"
                            required
                            readOnly={
                              settleKind === "bank" && settleTxId.length > 0
                            }
                            value={settleDay}
                            onChange={(e) => setSettleDay(e.target.value)}
                            className={INPUT_CLASS}
                          />
                        </div>
                        <div className="space-y-1">
                          <label
                            htmlFor={`pl-settle-amount-${claim.id}`}
                            className="block text-xs font-medium text-[var(--tr-fg)]"
                          >
                            {t("personalLoans.settlement.amountLabel")} (
                            {settleCurrency})
                          </label>
                          <input
                            id={`pl-settle-amount-${claim.id}`}
                            type="text"
                            inputMode="decimal"
                            required
                            value={settleAmountText}
                            onChange={(e) =>
                              setSettleAmountText(e.target.value)
                            }
                            placeholder="100.00"
                            className={INPUT_CLASS}
                          />
                        </div>
                      </div>

                      {settleKind === "bank" ? (
                        <div className="space-y-1">
                          <label
                            htmlFor={`pl-settle-tx-${claim.id}`}
                            className="block text-xs font-medium text-[var(--tr-fg)]"
                          >
                            {t("personalLoans.settlement.transactionLabel")}
                          </label>
                          <select
                            id={`pl-settle-tx-${claim.id}`}
                            required
                            value={settleTxId}
                            onChange={(e) => {
                              const id = e.target.value;
                              setSettleTxId(id);
                              const matched = repayTxCandidates.find(
                                (tx) => tx.id === id,
                              );
                              if (matched) {
                                setSettleCurrency(matched.currency);
                                setSettleDay(matched.bookedOn);
                              }
                            }}
                            className={INPUT_CLASS}
                          >
                            <option value="">
                              {t(
                                "personalLoans.settlement.transactionPlaceholder",
                              )}
                            </option>
                            {repayTxCandidates.map((tx) => (
                              <option key={tx.id} value={tx.id}>
                                {tx.bookedOn} · {tx.payee || tx.title} ·{" "}
                                {fmt(tx.amountMinor, tx.currency)}
                              </option>
                            ))}
                          </select>
                        </div>
                      ) : null}

                      {settleKind === "cash" ? (
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div className="space-y-1">
                            <label
                              htmlFor={`pl-settle-ccy-${claim.id}`}
                              className="block text-xs font-medium text-[var(--tr-fg)]"
                            >
                              {t("personalLoans.settlement.currencyLabel")}
                            </label>
                            <select
                              id={`pl-settle-ccy-${claim.id}`}
                              value={settleCurrency}
                              onChange={(e) => {
                                const nextCcy = e.target.value;
                                setSettleCurrency(nextCcy);
                                const nextMatches = cashAccounts.filter(
                                  (a) =>
                                    a.scopeId === claim.scopeId &&
                                    a.currency === nextCcy,
                                );
                                setSettleCashAccountId(
                                  nextMatches.length === 1
                                    ? nextMatches[0]!.id
                                    : "",
                                );
                              }}
                              className={INPUT_CLASS}
                            >
                              {SUPPORTED_CURRENCIES.map((c) => (
                                <option key={c} value={c}>
                                  {c}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="space-y-1">
                            <label
                              htmlFor={`pl-settle-cash-${claim.id}`}
                              className="block text-xs font-medium text-[var(--tr-fg)]"
                            >
                              {t("personalLoans.settlement.cashAccountLabel")}
                            </label>
                            <select
                              id={`pl-settle-cash-${claim.id}`}
                              required={cashAccountCandidates.length > 1}
                              value={settleCashAccountId}
                              onChange={(e) =>
                                setSettleCashAccountId(e.target.value)
                              }
                              data-testid="pl-settle-cash-account"
                              className={INPUT_CLASS}
                            >
                              <option value="">
                                {cashAccountCandidates.length === 0
                                  ? t(
                                      "personalLoans.settlement.cashAccountEmpty",
                                    )
                                  : t(
                                      "personalLoans.settlement.cashAccountPlaceholder",
                                    )}
                              </option>
                              {cashAccountCandidates.map((acc) => (
                                <option key={acc.id} value={acc.id}>
                                  {acc.name} ({acc.currency})
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                      ) : null}

                      {settleKind === "offset" ? (
                        <div className="space-y-1">
                          <label
                            htmlFor={`pl-settle-counter-${claim.id}`}
                            className="block text-xs font-medium text-[var(--tr-fg)]"
                          >
                            {t("personalLoans.settlement.counterClaimLabel")}
                          </label>
                          <select
                            id={`pl-settle-counter-${claim.id}`}
                            required
                            value={settleCounterClaimId}
                            onChange={(e) => {
                              const cid = e.target.value;
                              setSettleCounterClaimId(cid);
                              const matched = offsetCandidates.find(
                                (c) => c.id === cid,
                              );
                              if (matched) {
                                setSettleCurrency(matched.currency);
                              }
                            }}
                            className={INPUT_CLASS}
                          >
                            <option value="">
                              {t(
                                "personalLoans.settlement.counterClaimPlaceholder",
                              )}
                            </option>
                            {offsetCandidates.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.partyAlias} · {c.occurredOn} ·{" "}
                                {fmt(
                                  balanceByClaimId.get(c.id)?.open.minor ??
                                    c.principalMinor,
                                  c.currency,
                                )}
                              </option>
                            ))}
                          </select>
                        </div>
                      ) : null}

                      {settleCurrency !== claim.currency &&
                      settleKind !== "write_off" ? (
                        <div className="space-y-1">
                          <label
                            htmlFor={`pl-settle-fx-${claim.id}`}
                            className="block text-xs font-medium text-[var(--tr-fg)]"
                          >
                            {t("personalLoans.settlement.fxRateLabel", {
                              from: settleCurrency,
                              to: claim.currency,
                            })}
                          </label>
                          <input
                            id={`pl-settle-fx-${claim.id}`}
                            type="text"
                            inputMode="decimal"
                            required
                            value={settleFxRateText}
                            onChange={(e) =>
                              setSettleFxRateText(e.target.value)
                            }
                            placeholder={t(
                              "personalLoans.settlement.fxRatePlaceholder",
                            )}
                            className={INPUT_CLASS}
                          />
                        </div>
                      ) : null}

                      <div className="space-y-1">
                        <label
                          htmlFor={`pl-settle-note-${claim.id}`}
                          className="block text-xs font-medium text-[var(--tr-fg)]"
                        >
                          {t("personalLoans.settlement.noteLabel")}
                        </label>
                        <input
                          id={`pl-settle-note-${claim.id}`}
                          type="text"
                          maxLength={500}
                          value={settleNote}
                          onChange={(e) => setSettleNote(e.target.value)}
                          className={INPUT_CLASS}
                        />
                      </div>

                      {surplusRequired &&
                      (settleKind === "bank" || settleKind === "cash") ? (
                        <div
                          data-testid="pl-surplus-decision-panel"
                          className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] p-3 text-xs"
                        >
                          <div className="font-semibold text-[var(--tr-fg)]">
                            {t("personalLoans.settlement.surplusTitle")}
                          </div>
                          <p className="tr-muted">
                            {t("personalLoans.settlement.surplusDescription")}
                          </p>
                          <div className="flex flex-col gap-1.5">
                            <label className="flex items-center gap-2">
                              <input
                                type="radio"
                                name={`surplus-${claim.id}`}
                                checked={surplusAction === "return"}
                                onChange={() => setSurplusAction("return")}
                              />
                              <span>
                                {t("personalLoans.settlement.surplusReturn")}
                              </span>
                            </label>
                            <label className="flex items-center gap-2">
                              <input
                                type="radio"
                                name={`surplus-${claim.id}`}
                                checked={surplusAction === "separate"}
                                onChange={() => setSurplusAction("separate")}
                              />
                              <span>
                                {t("personalLoans.settlement.surplusSeparate")}
                              </span>
                            </label>
                          </div>
                        </div>
                      ) : null}

                      <div className="flex items-center gap-2">
                        <Button
                          type="submit"
                          variant="primary"
                          size="sm"
                          disabled={savingAction}
                        >
                          {savingAction
                            ? t("personalLoans.settlement.submitting")
                            : t("personalLoans.settlement.submitButton")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setActiveAction(null)}
                        >
                          {t("personalLoans.settlement.cancelButton")}
                        </Button>
                      </div>
                    </form>
                  ) : null}

                  {isPanelOpen && activeAction.mode === "valuation" ? (
                    <form
                      onSubmit={(e) => void handleSubmitValuation(e, claim)}
                      data-testid={`pl-valuation-form-${claim.id}`}
                      className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3"
                    >
                      <div className="text-xs font-semibold text-[var(--tr-fg)]">
                        {t("personalLoans.valuation.title")}
                      </div>
                      <div className="grid gap-3 sm:grid-cols-3">
                        <div className="space-y-1">
                          <label
                            htmlFor={`pl-val-asof-${claim.id}`}
                            className="block text-xs font-medium text-[var(--tr-fg)]"
                          >
                            {t("personalLoans.valuation.asOfLabel")}
                          </label>
                          <input
                            id={`pl-val-asof-${claim.id}`}
                            type="date"
                            required
                            value={valAsOf}
                            onChange={(e) => setValAsOf(e.target.value)}
                            className={INPUT_CLASS}
                          />
                        </div>
                        <div className="space-y-1">
                          <label
                            htmlFor={`pl-val-rec-${claim.id}`}
                            className="block text-xs font-medium text-[var(--tr-fg)]"
                          >
                            {t("personalLoans.valuation.recoverableLabel", {
                              currency: claim.currency,
                            })}
                          </label>
                          <input
                            id={`pl-val-rec-${claim.id}`}
                            type="text"
                            inputMode="decimal"
                            required
                            value={valRecoverableText}
                            onChange={(e) =>
                              setValRecoverableText(e.target.value)
                            }
                            placeholder="0.00"
                            className={INPUT_CLASS}
                          />
                        </div>
                        <div className="space-y-1">
                          <label
                            htmlFor={`pl-val-note-${claim.id}`}
                            className="block text-xs font-medium text-[var(--tr-fg)]"
                          >
                            {t("personalLoans.valuation.noteLabel")}
                          </label>
                          <input
                            id={`pl-val-note-${claim.id}`}
                            type="text"
                            maxLength={500}
                            value={valNote}
                            onChange={(e) => setValNote(e.target.value)}
                            className={INPUT_CLASS}
                          />
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button
                          type="submit"
                          variant="primary"
                          size="sm"
                          disabled={savingAction}
                        >
                          {savingAction
                            ? t("personalLoans.valuation.submitting")
                            : t("personalLoans.valuation.submitButton")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setActiveAction(null)}
                        >
                          {t("personalLoans.settlement.cancelButton")}
                        </Button>
                      </div>
                    </form>
                  ) : null}

                  {isPanelOpen && activeAction.mode === "share" ? (
                    <form
                      onSubmit={(e) => void handleSubmitShare(e, claim)}
                      data-testid={`pl-share-form-${claim.id}`}
                      className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3"
                    >
                      <div className="space-y-1">
                        <div className="text-xs font-semibold text-[var(--tr-fg)]">
                          {t("personalLoans.share.title")}
                        </div>
                        <p className="tr-muted text-xs">
                          {t("personalLoans.share.description")}
                        </p>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1">
                          <label
                            htmlFor={`pl-share-label-${claim.id}`}
                            className="block text-xs font-medium text-[var(--tr-fg)]"
                          >
                            {t("personalLoans.share.labelInput")}
                          </label>
                          <input
                            id={`pl-share-label-${claim.id}`}
                            type="text"
                            maxLength={240}
                            value={shareLabel}
                            onChange={(e) => setShareLabel(e.target.value)}
                            placeholder={t(
                              "personalLoans.share.labelPlaceholder",
                            )}
                            className={INPUT_CLASS}
                          />
                        </div>
                        <div className="space-y-1">
                          <label
                            htmlFor={`pl-share-amount-${claim.id}`}
                            className="block text-xs font-medium text-[var(--tr-fg)]"
                          >
                            {t("personalLoans.share.amountInput", {
                              currency: claim.currency,
                            })}
                          </label>
                          <input
                            id={`pl-share-amount-${claim.id}`}
                            type="text"
                            inputMode="decimal"
                            required
                            value={shareAmountText}
                            onChange={(e) =>
                              setShareAmountText(e.target.value)
                            }
                            placeholder={formatMinorDecimal(
                              openMinor,
                              claim.currency,
                            )}
                            className={INPUT_CLASS}
                          />
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button
                          type="submit"
                          variant="primary"
                          size="sm"
                          disabled={savingAction}
                        >
                          {savingAction
                            ? t("personalLoans.share.submitting")
                            : t("personalLoans.share.submitButton")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setActiveAction(null)}
                        >
                          {t("personalLoans.settlement.cancelButton")}
                        </Button>
                      </div>
                    </form>
                  ) : null}
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      {/* Explicit local-only privacy notice — placed calmly below active settlements */}
      <Card data-testid="personal-loans-privacy-notice">
        <CardContent className="flex items-start gap-3 pt-4">
          <ShieldCheck
            className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tr-positive)]"
            aria-hidden="true"
          />
          <div className="space-y-0.5">
            <div className="text-sm font-medium text-[var(--tr-fg)]">
              {t("personalLoans.privacyNoticeTitle")}
            </div>
            <p className="tr-muted text-xs">
              {t("personalLoans.privacyNoticeBody")}
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Settlement history */}
      {(data.settlements?.length ?? 0) > 0 ? (
        <Card data-testid="personal-loans-settlements-card">
          <CardHeader>
            <CardTitle>{t("personalLoans.settlement.historyTitle")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {(data.settlements ?? []).map((s) => {
              const target = claimById.get(s.claimId);
              return (
                <div
                  key={s.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-3 py-2 text-sm"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs tabular-nums tr-muted">
                      {s.settledOn}
                    </span>
                    <Badge variant="outline">
                      {t(`personalLoans.settlement.kinds.${s.kind}`)}
                    </Badge>
                    <span className="font-medium text-[var(--tr-fg)]">
                      {target?.partyAlias ??
                        t("pickers.unknownParty", { defaultValue: "Loan" })}
                    </span>
                    {s.note ? (
                      <span className="text-xs tr-muted">{s.note}</span>
                    ) : null}
                  </div>
                  <div className="text-right tabular-nums font-semibold">
                    <MoneyAmount>{fmt(s.amountMinor, s.currency)}</MoneyAmount>
                    {target && target.currency !== s.currency ? (
                      <span className="ml-1 text-xs tr-muted font-normal">
                        (<MoneyAmount>{fmt(s.settledClaimMinor, target.currency)}</MoneyAmount>)
                      </span>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      ) : null}

      {/* Delete Confirmation Dialog (prevents accidental 1-click removal & explains net-worth impact) */}
      <Dialog
        open={deleteConfirmTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deletingId) {
            setDeleteConfirmTarget(null);
          }
        }}
      >
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="personal-loan-delete-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("personalLoans.deleteDialog.title")}</DialogTitle>
            <DialogDescription>
              {deleteConfirmTarget
                ? t("personalLoans.deleteDialog.description", {
                    party: deleteConfirmTarget.claim.partyAlias,
                  })
                : ""}
            </DialogDescription>
          </DialogHeader>

          {deleteConfirmTarget ? (
            <div className="space-y-3 text-xs">
              <div className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--tr-fg)]">
                    {deleteConfirmTarget.claim.partyAlias}
                  </span>
                  <Badge variant="outline">
                    {t(`personalLoans.kinds.${deleteConfirmTarget.claim.kind}`)}
                  </Badge>
                </div>
                <div className="flex items-center justify-between">
                  <span className="tr-muted">
                    {t("personalLoans.deleteDialog.principalLabel")}
                  </span>
                  <MoneyAmount className="font-semibold tabular-nums">
                    {fmt(
                      deleteConfirmTarget.claim.principalMinor,
                      deleteConfirmTarget.claim.currency,
                    )}
                  </MoneyAmount>
                </div>
                <div className="flex items-center justify-between">
                  <span className="tr-muted">
                    {t("personalLoans.deleteDialog.openLabel")}
                  </span>
                  <MoneyAmount className="font-semibold tabular-nums">
                    {fmt(
                      deleteConfirmTarget.openMinor,
                      deleteConfirmTarget.claim.currency,
                    )}
                  </MoneyAmount>
                </div>
              </div>

              <div
                role="note"
                data-testid="personal-loan-delete-impact"
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3 py-2.5 leading-relaxed text-[var(--tr-warn-fg)]"
              >
                {deleteConfirmTarget.isSettled
                  ? t("personalLoans.deleteDialog.impactSettled")
                  : deleteConfirmTarget.isReceivable
                    ? t("personalLoans.deleteDialog.impactReceivable")
                    : t("personalLoans.deleteDialog.impactPayable")}
              </div>
            </div>
          ) : null}

          <DialogFooter>
            <DialogClose asChild>
              <Button
                type="button"
                variant="ghost"
                size="md"
                disabled={Boolean(deletingId)}
              >
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              size="md"
              data-testid="personal-loan-delete-confirm"
              disabled={!deleteConfirmTarget || Boolean(deletingId)}
              onClick={() => {
                if (deleteConfirmTarget) {
                  void handleDeleteClaim(deleteConfirmTarget.claim.id);
                }
              }}
            >
              {deletingId
                ? t("personalLoans.claims.deleting")
                : t("personalLoans.deleteDialog.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 1-Click Manual Reminder Composer Modal */}
      <ReminderComposerModal
        open={reminderTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setReminderTarget(null);
          }
        }}
        target={reminderTarget}
        initialBlikPhone={userBlikPhone}
        today={data.asOf}
        locale={locale}
        onBlikPhoneSaved={(savedPhone) => {
          setUserBlikPhone(savedPhone);
          void listPersonalLoanReminders({ view })
            .then((next) => setRemindersData(next))
            .catch(() => undefined);
        }}
      />
    </div>
  );
}
