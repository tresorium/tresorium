import {
  formatMinorDecimal,
  minor,
  normalizeCurrency,
  type Currency,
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
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  MoneyAmount,
  PRIVACY_MASK_TEXT,
  StatePanel,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  useUiPrivacyMask,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowRight,
  ArrowRightLeft,
  Briefcase,
  Building2,
  CheckCircle2,
  ChevronDown,
  Download,
  FileText,
  Receipt,
  Settings,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import {
  buildManualReservesSnapshot,
  DEFAULT_CALC_PROFILE_INPUTS,
  defaultReserveDueDateForKind,
  detectChangedDueDates,
  detectReducedReserves,
  isCalcProfileDirty,
  isManualReservesDirty,
  type ChangedReserveDueDateItem,
  type ManualReservesSnapshot,
  type ReducedReserveItem,
} from "../lib/businessReservesState.js";

const LazyAccountantPack = React.lazy(() =>
  import("./AccountantPack.js").then((m) => ({ default: m.AccountantPack })),
);

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", { credentials: "include" });
  if (!res.ok) throw new Error(`CSRF fetch failed (${res.status})`);
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) throw new Error("Missing CSRF token");
  return data.csrfToken;
}

const INPUT_CLASS = "tr-input";
const LABEL_CLASS = "block text-xs font-semibold text-[var(--tr-fg)]";

export interface BusinessProps {
  readonly workspaceKind: WorkspaceKind;
  readonly businessEnabled: boolean;
  readonly onOpenSetup: () => void;
  readonly onWorkspaceSwitched?: (targetWorkspaceId: string) => void;
}

interface BusinessWorkspaceData {
  readonly workspace: {
    readonly id: string;
    readonly kind: "business";
    readonly name: string;
    readonly taxId: string | null;
    readonly baseCurrency: string;
    readonly timezone: string;
    readonly country: string;
    readonly enabledModules: string[];
    readonly createdAt: string;
    readonly revision: string;
  };
  readonly ownerTransferSummary: {
    readonly markedCount: number;
    readonly currency: string;
    readonly inflowMinor: string;
    readonly outflowMinor: string;
    readonly unconvertedCount: number;
    readonly byCurrency: ReadonlyArray<{
      readonly currency: string;
      readonly markedCount: number;
      readonly inflowMinor: string;
      readonly outflowMinor: string;
    }>;
  };
}

interface RecentTxItem {
  readonly id: string;
  readonly bookedOn: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly payee: string;
  readonly status: "posted" | "voided";
  readonly postingKind: "ordinary" | "balance_adjustment";
  readonly ownerTransfer: boolean;
  readonly revision: string;
}

interface AccountOption {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
}

interface VehicleAssetOption {
  readonly id: string;
  readonly name: string;
  readonly assetKind: string;
}

interface ReservesPayload {
  readonly period: { readonly from: string; readonly to: string };
  readonly profile?: {
    readonly id: string;
    readonly visibility: "private" | "shared";
    readonly periodStart: string;
    readonly periodEnd: string;
  } | null;
  readonly reserves: ReadonlyArray<{
    readonly id: string;
    readonly profileId?: string;
    readonly visibility?: "private" | "shared";
    readonly kind: "zus" | "pit" | "vat";
    readonly dueOn: string;
    readonly amountMinor: string;
    readonly paidMinor: string;
    readonly unpaidMinor: string;
    readonly currency: string;
    readonly source: "manual" | "calculated";
  }>;
  readonly invoices: ReadonlyArray<{
    readonly id: string;
    readonly documentId: string;
    readonly direction: "sale" | "purchase";
    readonly invoiceNumber: string | null;
    readonly issuedOn: string | null;
    readonly correctsId: string | null;
    readonly confirmedAt: string | null;
    readonly originalFilename: string | null;
    readonly totalMinor: string | null;
    readonly currency: string | null;
  }>;
  readonly pendingDocuments: ReadonlyArray<{
    readonly documentId: string;
    readonly docType: "receipt" | "invoice" | "bill";
    readonly originalFilename: string | null;
    readonly capturedOn: string | null;
    readonly currency: string | null;
    readonly totalMinor: string | null;
  }>;
  readonly report: {
    readonly value: {
      readonly balance: string;
      readonly unpaid: { readonly zus: string; readonly pit: string; readonly vat: string };
      readonly known: string;
      readonly available: string;
      readonly pendingDocuments: number;
    } | null;
    readonly currency: string;
    readonly complete: boolean;
    readonly missing: readonly string[];
    readonly sources: ReadonlyArray<{ readonly id: string; readonly day: string; readonly version: string }>;
    readonly asOf: string;
    readonly version: string;
  };
}

interface CostAllocSummary {
  readonly currency: string;
  readonly cashflowMinor: string;
  readonly deductibleVatMinor: string;
  readonly costBaseMinor: string;
  readonly kupMinor: string;
  readonly economicAfterRecoveredVatMinor: string;
}

function getDefaultYearMonth(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

function getTodayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Strictly parses a non-negative major currency decimal string into minor units
 * using the currency's ISO-4217 minor-unit scale (`minor()` from `@tresorium/core`:
 * 0 decimals for JPY, 2 for PLN/EUR/USD, 3 for KWD/BHD/OMR, etc.).
 * Returns `null` on invalid input — NEVER silently converts bad text to "0".
 */
function tryParseMajorToMinor(raw: string, currency: Currency): string | null {
  const normalized = raw.trim().replace(",", ".");
  if (!normalized || normalized.startsWith("-") || normalized.startsWith("+")) {
    return null;
  }
  try {
    const value = minor(normalized, currency);
    return value < 0n ? null : value.toString();
  } catch {
    return null;
  }
}

function tryParseOptionalMajorToMinor(
  raw: string,
  currency: Currency,
): string | undefined | null {
  if (raw.trim().length === 0) return undefined;
  return tryParseMajorToMinor(raw, currency);
}

export function Business({
  workspaceKind,
  businessEnabled,
  onOpenSetup,
  onWorkspaceSwitched,
}: BusinessProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked: privacyMasked } = useUiPrivacyMask();
  const [status, setStatus] = React.useState<"idle" | "loading" | "ready" | "error">(
    workspaceKind === "business" && businessEnabled ? "loading" : "ready",
  );
  const [detail, setDetail] = React.useState<BusinessWorkspaceData | null>(null);
  const [transactions, setTransactions] = React.useState<RecentTxItem[]>([]);
  const [accounts, setAccounts] = React.useState<AccountOption[]>([]);
  const [vehicles, setVehicles] = React.useState<VehicleAssetOption[]>([]);
  const [vehiclesModuleDisabled, setVehiclesModuleDisabled] = React.useState(false);
  const [reservesData, setReservesData] = React.useState<ReservesPayload | null>(null);
  const [periodYm, setPeriodYm] = React.useState<string>(() => getDefaultYearMonth());
  const periodRef = React.useRef(periodYm);
  periodRef.current = periodYm;
  const loadSeqRef = React.useRef(0);
  const [syncedContextKey, setSyncedContextKey] = React.useState<string | null>(null);
  const syncedContextKeyRef = React.useRef<string | null>(null);
  syncedContextKeyRef.current = syncedContextKey;
  const [manualBaseline, setManualBaseline] =
    React.useState<ManualReservesSnapshot | null>(null);
  const [zusInput, setZusInput] = React.useState("");
  const [pitInput, setPitInput] = React.useState("");
  const [vatInput, setVatInput] = React.useState("");
  const [zusDueOnInput, setZusDueOnInput] = React.useState(() =>
    defaultReserveDueDateForKind(getDefaultYearMonth(), "zus"),
  );
  const [pitDueOnInput, setPitDueOnInput] = React.useState(() =>
    defaultReserveDueDateForKind(getDefaultYearMonth(), "pit"),
  );
  const [vatDueOnInput, setVatDueOnInput] = React.useState(() =>
    defaultReserveDueDateForKind(getDefaultYearMonth(), "vat"),
  );
  const [savingReserves, setSavingReserves] = React.useState(false);
  const [pendingPeriodSwitch, setPendingPeriodSwitch] = React.useState<string | null>(null);
  const [pendingReserveSave, setPendingReserveSave] = React.useState<{
    readonly submittedPeriod: string;
    readonly baseCurrency: Currency;
    readonly visibility: "private" | "shared";
    readonly zusMinor: string;
    readonly pitMinor: string;
    readonly vatMinor: string;
    readonly zusDueOn: string;
    readonly pitDueOn: string;
    readonly vatDueOn: string;
    readonly reducedItems: readonly ReducedReserveItem[];
    readonly changedDueDates: readonly ChangedReserveDueDateItem[];
  } | null>(null);

  // Verified pl-business calculation profile state (including explicit cumulative YTD inputs)
  const [calcProfileId, setCalcProfileId] = React.useState("pl-jdg-ryczalt-12-vat-m-2026");
  const [calcRevenue, setCalcRevenue] = React.useState(DEFAULT_CALC_PROFILE_INPUTS.revenue);
  const [calcOutputVat, setCalcOutputVat] = React.useState(DEFAULT_CALC_PROFILE_INPUTS.outputVat);
  const [calcInputVat, setCalcInputVat] = React.useState(DEFAULT_CALC_PROFILE_INPUTS.inputVat);
  const [calcSocial, setCalcSocial] = React.useState(DEFAULT_CALC_PROFILE_INPUTS.social);
  const [calcHealth, setCalcHealth] = React.useState(DEFAULT_CALC_PROFILE_INPUTS.health);
  const [calcAdvances, setCalcAdvances] = React.useState(DEFAULT_CALC_PROFILE_INPUTS.advances);
  const [calcYtdRevenue, setCalcYtdRevenue] = React.useState(DEFAULT_CALC_PROFILE_INPUTS.ytdRevenue);
  const [calcYtdSocial, setCalcYtdSocial] = React.useState(DEFAULT_CALC_PROFILE_INPUTS.ytdSocial);
  const [calcYtdHealth, setCalcYtdHealth] = React.useState(DEFAULT_CALC_PROFILE_INPUTS.ytdHealth);
  const [calcVatCarryIn, setCalcVatCarryIn] = React.useState(DEFAULT_CALC_PROFILE_INPUTS.vatCarryIn);
  const [calcFpFs, setCalcFpFs] = React.useState(DEFAULT_CALC_PROFILE_INPUTS.fpFs);
  const [calcConfirmed, setCalcConfirmed] = React.useState(false);
  const [calculatingProfile, setCalculatingProfile] = React.useState(false);
  const [calcSummary, setCalcSummary] = React.useState<{
    readonly complete: boolean;
    readonly fallbackToManual: boolean;
    readonly version: string;
    readonly currency: string;
    readonly taxableBaseMinor: string | null;
    readonly vatCarryForwardMinor: string | null;
  } | null>(null);

  // Reserve payment form state (link existing outflow OR book new outflow)
  const [payReserveId, setPayReserveId] = React.useState<string>("");
  const [payMode, setPayMode] = React.useState<"link" | "book">("book");
  const [payTxId, setPayTxId] = React.useState<string>("");
  const [payAccountId, setPayAccountId] = React.useState<string>("");
  const [payAmount, setPayAmount] = React.useState<string>("");
  const [payPayee, setPayPayee] = React.useState<string>("ZUS");
  const [payBookedOn, setPayBookedOn] = React.useState<string>(() => getTodayIso());
  const [payingReserve, setPayingReserve] = React.useState(false);

  // Business invoice confirmation / correction state
  const [invDocId, setInvDocId] = React.useState<string>("");
  const [invDirection, setInvDirection] = React.useState<"sale" | "purchase">("purchase");
  const [invNumber, setInvNumber] = React.useState<string>("");
  const [invIssuedOn, setInvIssuedOn] = React.useState<string>(() => getTodayIso());
  const [invCorrectsId, setInvCorrectsId] = React.useState<string>("");
  const [invConfirmed, setInvConfirmed] = React.useState<boolean>(false);
  const [savingInvoice, setSavingInvoice] = React.useState(false);

  // Business cost & mixed vehicle allocation state
  const [costTxId, setCostTxId] = React.useState<string>("");
  const [costDocId, setCostDocId] = React.useState<string>("");
  const [costAssetId, setCostAssetId] = React.useState<string>("");
  const [costProfileMode, setCostProfileMode] = React.useState<
    "pl_vehicle_mixed_50_75" | "manual"
  >("manual");
  const [costVehicleOwnership, setCostVehicleOwnership] = React.useState<
    "business_asset_mixed" | "exclusive_business_vat26" | "private_vehicle" | "leasing_agreement"
  >("business_asset_mixed");
  const [costExpenseKind, setCostExpenseKind] = React.useState<
    "operating" | "purchase" | "leasing" | "insurance" | "other"
  >("operating");
  const [costVatStatus, setCostVatStatus] = React.useState<
    "active_vat" | "exempt" | "unknown"
  >("active_vat");
  const [costPitForm, setCostPitForm] = React.useState<
    "skala" | "liniowy" | "ryczalt" | "other"
  >("liniowy");
  const [costNet, setCostNet] = React.useState<string>("");
  const [costVat, setCostVat] = React.useState<string>("");
  const [costDedVat, setCostDedVat] = React.useState<string>("0");
  const [costKup, setCostKup] = React.useState<string>("0");
  const [costCenter, setCostCenter] = React.useState<string>("");
  const [costConfirmed, setCostConfirmed] = React.useState<boolean>(false);
  const [savingCost, setSavingCost] = React.useState(false);
  const [costSummary, setCostSummary] = React.useState<CostAllocSummary | null>(null);

  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [successMessage, setSuccessMessage] = React.useState<string | null>(null);

  // Create separate business workspace form (used when outside a business workspace)
  const [bizName, setBizName] = React.useState("");
  const [bizCountry, setBizCountry] = React.useState("PL");
  const [bizTaxId, setBizTaxId] = React.useState("");
  const [bizCurrency, setBizCurrency] = React.useState("PLN");
  const [creating, setCreating] = React.useState(false);
  const [createdBizId, setCreatedBizId] = React.useState<string | null>(null);
  const [existingBusinessWorkspaces, setExistingBusinessWorkspaces] = React.useState<
    ReadonlyArray<{ readonly id: string; readonly name: string; readonly baseCurrency: string; readonly country: string }>
  >([]);
  const [activeTab, setActiveTab] = React.useState<
    "reserves" | "costs" | "profile" | "accountant"
  >("reserves");
  const [invoicesExpanded, setInvoicesExpanded] = React.useState(false);

  // Explicit owner-transfer confirmation toggle (works on BOTH business and personal/household sides)
  const [confirmChecked, setConfirmChecked] = React.useState(false);
  const [mutatingTxId, setMutatingTxId] = React.useState<string | null>(null);

  const isReservesDirty = React.useMemo(
    () =>
      isManualReservesDirty(manualBaseline, {
        zusInput,
        pitInput,
        vatInput,
        zusDueOnInput,
        pitDueOnInput,
        vatDueOnInput,
      }),
    [
      manualBaseline,
      zusInput,
      pitInput,
      vatInput,
      zusDueOnInput,
      pitDueOnInput,
      vatDueOnInput,
    ],
  );
  const isReservesDirtyRef = React.useRef(false);
  isReservesDirtyRef.current = isReservesDirty;

  const isCalcDirty = React.useMemo(
    () =>
      isCalcProfileDirty({
        revenue: calcRevenue,
        outputVat: calcOutputVat,
        inputVat: calcInputVat,
        social: calcSocial,
        health: calcHealth,
        advances: calcAdvances,
        ytdRevenue: calcYtdRevenue,
        ytdSocial: calcYtdSocial,
        ytdHealth: calcYtdHealth,
        vatCarryIn: calcVatCarryIn,
        fpFs: calcFpFs,
      }),
    [
      calcRevenue,
      calcOutputVat,
      calcInputVat,
      calcSocial,
      calcHealth,
      calcAdvances,
      calcYtdRevenue,
      calcYtdSocial,
      calcYtdHealth,
      calcVatCarryIn,
      calcFpFs,
    ],
  );

  const currentContextKey = detail ? `${detail.workspace.id}:${periodYm}` : null;
  const isPeriodSynced =
    currentContextKey !== null &&
    syncedContextKey === currentContextKey &&
    status === "ready";

  const businessSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (workspaceKind !== "business") {
      return ["jdg_workspace_required"];
    }
    if (!businessEnabled || !isPeriodSynced || !reservesData) {
      return [];
    }
    const sigs: TresoSignalId[] = [];
    if (reservesData.reserves.some((r) => BigInt(r.unpaidMinor) > 0n)) {
      sigs.push("jdg_unpaid_reserves");
    }
    if (
      reservesData.pendingDocuments.some((d) => d.docType === "invoice") ||
      reservesData.invoices.some((inv) => inv.confirmedAt === null)
    ) {
      sigs.push("jdg_unconfirmed_invoices");
    }
    if (reservesData.profile === null) {
      sigs.push("jdg_missing_profile");
    }
    if (
      reservesData.report.value !== null &&
      BigInt(reservesData.report.value.available) < 0n
    ) {
      sigs.push("jdg_negative_available");
    }
    return sigs;
  }, [workspaceKind, businessEnabled, isPeriodSynced, reservesData]);

  const businessSubTab =
    workspaceKind !== "business" ? "boundary" : activeTab;

  useTresoScreen({
    screenId: "business",
    subTab: businessSubTab,
    realSignals: businessSignals,
    entityHint: businessSubTab,
    dataState:
      workspaceKind !== "business"
        ? "ready"
        : !businessEnabled
          ? "disabled"
          : status === "error"
            ? "error"
            : status === "loading" || status === "idle"
              ? "loading"
              : "ready",
  });

  useTresoFocusTarget("business.reserves", () => {
    if (workspaceKind === "business") {
      setActiveTab("reserves");
    }
    window.setTimeout(() => {
      const target = document.querySelector<HTMLElement>(
        '[data-testid="reserve-zus-input"], [data-testid="business-reserves-card"]',
      );
      focusDomElementSafely(target);
    }, 40);
  });

  useTresoFocusTarget("accountant.period", () => {
    if (workspaceKind === "business") {
      setActiveTab("accountant");
      window.setTimeout(() => {
        const target = document.querySelector<HTMLElement>(
          "#accountant-period-input, [data-testid='accountant-pack-card']",
        );
        focusDomElementSafely(target);
      }, 60);
    }
  });

  const applyManualReservesFromPayload = React.useCallback(
    (
      payload: ReservesPayload,
      requestedPeriod: string,
      workspaceId: string,
      baseCurrency: string,
      forceOverwrite = false,
    ) => {
      const nextContextKey = `${workspaceId}:${requestedPeriod}`;
      const snapshot = buildManualReservesSnapshot(
        payload.reserves,
        requestedPeriod,
        baseCurrency,
        payload.profile ?? null,
      );
      const keepDirtyDraft =
        !forceOverwrite &&
        syncedContextKeyRef.current === nextContextKey &&
        isReservesDirtyRef.current;
      setManualBaseline(snapshot);
      setSyncedContextKey(nextContextKey);
      if (!keepDirtyDraft) {
        setZusInput(snapshot.zusText);
        setPitInput(snapshot.pitText);
        setVatInput(snapshot.vatText);
        setZusDueOnInput(snapshot.zusDueOn);
        setPitDueOnInput(snapshot.pitDueOn);
        setVatDueOnInput(snapshot.vatDueOn);
      }
    },
    [],
  );

  const resetCalcProfileInputs = React.useCallback(() => {
    setCalcRevenue(DEFAULT_CALC_PROFILE_INPUTS.revenue);
    setCalcOutputVat(DEFAULT_CALC_PROFILE_INPUTS.outputVat);
    setCalcInputVat(DEFAULT_CALC_PROFILE_INPUTS.inputVat);
    setCalcSocial(DEFAULT_CALC_PROFILE_INPUTS.social);
    setCalcHealth(DEFAULT_CALC_PROFILE_INPUTS.health);
    setCalcAdvances(DEFAULT_CALC_PROFILE_INPUTS.advances);
    setCalcYtdRevenue(DEFAULT_CALC_PROFILE_INPUTS.ytdRevenue);
    setCalcYtdSocial(DEFAULT_CALC_PROFILE_INPUTS.ytdSocial);
    setCalcYtdHealth(DEFAULT_CALC_PROFILE_INPUTS.ytdHealth);
    setCalcVatCarryIn(DEFAULT_CALC_PROFILE_INPUTS.vatCarryIn);
    setCalcFpFs(DEFAULT_CALC_PROFILE_INPUTS.fpFs);
    setCalcConfirmed(false);
    setCalcSummary(null);
  }, []);

  const resetPeriodSelections = React.useCallback(() => {
    setReservesData(null);
    setPayReserveId("");
    setPayAmount("");
    setPayTxId("");
    setInvDocId("");
    setInvNumber("");
    setInvCorrectsId("");
    setInvConfirmed(false);
    setCostDocId("");
    setCostConfirmed(false);
    setCostSummary(null);
    setPendingReserveSave(null);
    setErrorMessage(null);
    setSuccessMessage(null);
  }, []);

  const commitPeriodSwitch = React.useCallback(
    (nextPeriod: string) => {
      setSyncedContextKey(null);
      setManualBaseline(null);
      setZusInput("");
      setPitInput("");
      setVatInput("");
      if (/^\d{4}-\d{2}$/.test(nextPeriod)) {
        setZusDueOnInput(defaultReserveDueDateForKind(nextPeriod, "zus"));
        setPitDueOnInput(defaultReserveDueDateForKind(nextPeriod, "pit"));
        setVatDueOnInput(defaultReserveDueDateForKind(nextPeriod, "vat"));
      }
      resetCalcProfileInputs();
      resetPeriodSelections();
      setPendingPeriodSwitch(null);
      setPeriodYm(nextPeriod);
    },
    [resetCalcProfileInputs, resetPeriodSelections],
  );

  const loadPersonalTransactions = React.useCallback(
    async (signal?: AbortSignal) => {
      if (workspaceKind === "business") return;
      try {
        const fetchOpts: RequestInit = {
          credentials: "same-origin",
          ...(signal ? { signal } : {}),
        };
        const [txRes, wsRes] = await Promise.all([
          fetch("/api/v1/transactions?limit=25&view=all", fetchOpts),
          fetch("/api/v1/workspaces", fetchOpts),
        ]);
        if (signal?.aborted) return;
        if (txRes.ok) {
          const txJson = (await txRes.json()) as { transactions?: RecentTxItem[] };
          if (signal?.aborted) return;
          setTransactions(
            (txJson.transactions ?? []).filter(
              (tx) => tx.status === "posted" && tx.postingKind === "ordinary",
            ),
          );
        }
        if (wsRes.ok) {
          const wsJson = (await wsRes.json()) as {
            workspaces?: Array<{
              id: string;
              kind: WorkspaceKind;
              name: string;
              baseCurrency: string;
              country: string;
            }>;
          };
          if (signal?.aborted) return;
          setExistingBusinessWorkspaces(
            (wsJson.workspaces ?? []).filter((ws) => ws.kind === "business"),
          );
        }
      } catch {
        // Non-fatal in workspace boundary view
      }
    },
    [workspaceKind],
  );

  const loadBusiness = React.useCallback(
    async (signal?: AbortSignal) => {
      const requestedPeriod = periodYm;
      if (periodRef.current !== requestedPeriod) return;
      const reqId = ++loadSeqRef.current;
      const isStale = (): boolean =>
        Boolean(signal?.aborted) ||
        reqId !== loadSeqRef.current ||
        periodRef.current !== requestedPeriod;

      if (workspaceKind !== "business") {
        await loadPersonalTransactions(signal);
        if (!isStale()) {
          setStatus("ready");
        }
        return;
      }
      if (!businessEnabled) {
        if (!isStale()) {
          setStatus("ready");
        }
        return;
      }
      setStatus("loading");
      setErrorMessage(null);
      try {
        const fetchOpts: RequestInit = {
          credentials: "same-origin",
          ...(signal ? { signal } : {}),
        };
        const [wsRes, txRes, reservesRes, accRes] = await Promise.all([
          fetch("/api/v1/business/workspace", fetchOpts),
          fetch("/api/v1/transactions?limit=25&view=all", fetchOpts),
          fetch(
            `/api/v1/business/reserves?period=${encodeURIComponent(requestedPeriod)}`,
            fetchOpts,
          ),
          fetch("/api/v1/accounts?view=all", fetchOpts),
        ]);
        if (isStale()) return;
        if (!wsRes.ok) {
          throw new Error(`HTTP ${wsRes.status}`);
        }
        const wsJson = (await wsRes.json()) as BusinessWorkspaceData;
        if (isStale()) return;

        let freshVehicles: VehicleAssetOption[] = [];
        let investmentsDisabled = !wsJson.workspace.enabledModules.includes(
          "investments_net_worth",
        );
        if (!investmentsDisabled) {
          const overviewRes = await fetch(
            "/api/v1/assets/overview?view=all",
            fetchOpts,
          ).catch(() => null);
          if (isStale()) return;
          if (overviewRes && overviewRes.ok) {
            const overviewJson = (await overviewRes.json()) as {
              properties?: VehicleAssetOption[];
            };
            if (isStale()) return;
            freshVehicles = (overviewJson.properties ?? []).filter(
              (p) => p.assetKind === "vehicle",
            );
          } else if (overviewRes && overviewRes.status === 403) {
            investmentsDisabled = true;
          }
        }

        let freshTransactions: RecentTxItem[] | null = null;
        if (txRes.ok) {
          const txJson = (await txRes.json()) as { transactions?: RecentTxItem[] };
          if (isStale()) return;
          freshTransactions = (txJson.transactions ?? []).filter(
            (tx) => tx.status === "posted" && tx.postingKind === "ordinary",
          );
        }

        let freshReserves: ReservesPayload | null = null;
        if (reservesRes.ok) {
          freshReserves = (await reservesRes.json()) as ReservesPayload;
          if (isStale()) return;
        }

        let freshAccounts: AccountOption[] | null = null;
        if (accRes.ok) {
          const accJson = (await accRes.json()) as { accounts?: AccountOption[] };
          if (isStale()) return;
          freshAccounts = accJson.accounts ?? [];
        }

        if (isStale()) return;

        setDetail(wsJson);
        setVehiclesModuleDisabled(investmentsDisabled);
        setVehicles(freshVehicles);

        const validVehicleIds = new Set(freshVehicles.map((v) => v.id));
        setCostAssetId((prev) => (prev && validVehicleIds.has(prev) ? prev : ""));

        if (freshTransactions !== null) {
          setTransactions(freshTransactions);
          const validOutflowIds = new Set(
            freshTransactions
              .filter((tx) => BigInt(tx.amountMinor) < 0n && !tx.ownerTransfer)
              .map((tx) => tx.id),
          );
          setPayTxId((prev) => (prev && validOutflowIds.has(prev) ? prev : ""));
          setCostTxId((prev) => (prev && validOutflowIds.has(prev) ? prev : ""));
        }

        if (freshReserves !== null) {
          setReservesData(freshReserves);
          applyManualReservesFromPayload(
            freshReserves,
            requestedPeriod,
            wsJson.workspace.id,
            wsJson.workspace.baseCurrency,
          );
          const validPayableReserveIds = new Set(
            freshReserves.reserves
              .filter((r) => BigInt(r.unpaidMinor) > 0n)
              .map((r) => r.id),
          );
          setPayReserveId((prev) => {
            if (prev && validPayableReserveIds.has(prev)) return prev;
            if (prev) setPayAmount("");
            return "";
          });
          const validPendingInvoiceIds = new Set(
            freshReserves.pendingDocuments
              .filter((d) => d.docType === "invoice")
              .map((d) => d.documentId),
          );
          setInvDocId((prev) =>
            prev && validPendingInvoiceIds.has(prev) ? prev : "",
          );
          const validInvoiceIds = new Set(freshReserves.invoices.map((i) => i.id));
          setInvCorrectsId((prev) =>
            prev && validInvoiceIds.has(prev) ? prev : "",
          );
          const validConfirmedPurchaseDocIds = new Set(
            freshReserves.invoices
              .filter(
                (i) => i.direction === "purchase" && i.confirmedAt !== null,
              )
              .map((i) => i.documentId),
          );
          setCostDocId((prev) =>
            prev && validConfirmedPurchaseDocIds.has(prev) ? prev : "",
          );
        }

        if (freshAccounts !== null) {
          setAccounts(freshAccounts);
          const validAccountIds = new Set(freshAccounts.map((a) => a.id));
          setPayAccountId((prev) =>
            prev && validAccountIds.has(prev)
              ? prev
              : (freshAccounts[0]?.id ?? ""),
          );
        }

        setStatus("ready");
      } catch {
        if (isStale()) return;
        setErrorMessage(t("business.loadError"));
        setStatus("error");
      }
    },
    [
      applyManualReservesFromPayload,
      businessEnabled,
      loadPersonalTransactions,
      periodYm,
      t,
      workspaceKind,
    ],
  );

  const latestLoadBusinessRef = React.useRef(loadBusiness);
  latestLoadBusinessRef.current = loadBusiness;

  React.useEffect(() => {
    const controller = new AbortController();
    void loadBusiness(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadBusiness]);

  const handleCreateBusiness = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    const trimmed = bizName.trim();
    if (!trimmed) return;
    setCreating(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const csrf = await fetchCsrfToken();
      const res = await fetch("/api/v1/workspaces/business", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({
          name: trimmed,
          country: bizCountry.trim().toUpperCase() || "PL",
          taxId: bizTaxId.trim() ? bizTaxId.trim() : null,
          baseCurrency: bizCurrency.trim().toUpperCase() || "PLN",
        }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const payload = (await res.json()) as { workspace: { id: string } };
      setCreatedBizId(payload.workspace.id);
      setBizName("");
      setBizTaxId("");
    } catch {
      setErrorMessage(t("business.actionError"));
    } finally {
      setCreating(false);
    }
  };

  const handleExplicitSwitch = async (workspaceId: string): Promise<void> => {
    setErrorMessage(null);
    try {
      const csrf = await fetchCsrfToken();
      const res = await fetch("/api/v1/workspaces/switch", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({ workspaceId }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      onWorkspaceSwitched?.(workspaceId);
    } catch {
      setErrorMessage(t("business.actionError"));
    }
  };

  const executeSaveReserves = async (params: {
    readonly submittedPeriod: string;
    readonly baseCurrency: Currency;
    readonly visibility: "private" | "shared";
    readonly zusMinor: string;
    readonly pitMinor: string;
    readonly vatMinor: string;
    readonly zusDueOn: string;
    readonly pitDueOn: string;
    readonly vatDueOn: string;
  }): Promise<void> => {
    if (!detail) return;
    const {
      submittedPeriod,
      baseCurrency,
      visibility,
      zusMinor,
      pitMinor,
      vatMinor,
      zusDueOn,
      pitDueOn,
      vatDueOn,
    } = params;
    setSavingReserves(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const csrf = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/business/reserves/${encodeURIComponent(submittedPeriod)}`,
        {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "idempotency-key": crypto.randomUUID(),
            "x-csrf-token": csrf,
          },
          body: JSON.stringify({
            visibility,
            mode: "manual",
            currency: baseCurrency,
            reserves: [
              { kind: "zus", dueOn: zusDueOn, amountMinor: zusMinor },
              { kind: "pit", dueOn: pitDueOn, amountMinor: pitMinor },
              { kind: "vat", dueOn: vatDueOn, amountMinor: vatMinor },
            ],
          }),
        },
      );
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const updated = (await res.json()) as ReservesPayload;
      if (periodRef.current === submittedPeriod) {
        setReservesData(updated);
        applyManualReservesFromPayload(
          updated,
          submittedPeriod,
          detail.workspace.id,
          baseCurrency,
          true,
        );
        setPendingReserveSave(null);
        setSuccessMessage(t("business.reservesSavedSuccess"));
      }
    } catch {
      if (periodRef.current === submittedPeriod) {
        setErrorMessage(t("business.actionError"));
      }
    } finally {
      setSavingReserves(false);
    }
  };

  const handleSaveReserves = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (!detail || !isPeriodSynced || manualBaseline?.hasAmbiguousDuplicates) return;
    setErrorMessage(null);
    setSuccessMessage(null);
    const submittedPeriod = periodYm;
    const baseCurrency = normalizeCurrency(detail.workspace.baseCurrency);
    const visibility = manualBaseline?.visibility ?? "shared";
    const zusMinor = tryParseMajorToMinor(zusInput, baseCurrency);
    const pitMinor = tryParseMajorToMinor(pitInput, baseCurrency);
    const vatMinor = tryParseMajorToMinor(vatInput, baseCurrency);
    if (zusMinor === null || pitMinor === null || vatMinor === null) {
      setErrorMessage(t("business.invalidAmountError"));
      return;
    }
    const zusDueOn = /^\d{4}-\d{2}-\d{2}$/.test(zusDueOnInput)
      ? zusDueOnInput
      : defaultReserveDueDateForKind(submittedPeriod, "zus");
    const pitDueOn = /^\d{4}-\d{2}-\d{2}$/.test(pitDueOnInput)
      ? pitDueOnInput
      : defaultReserveDueDateForKind(submittedPeriod, "pit");
    const vatDueOn = /^\d{4}-\d{2}-\d{2}$/.test(vatDueOnInput)
      ? vatDueOnInput
      : defaultReserveDueDateForKind(submittedPeriod, "vat");
    const reducedItems = detectReducedReserves(manualBaseline, {
      zus: BigInt(zusMinor),
      pit: BigInt(pitMinor),
      vat: BigInt(vatMinor),
    });
    const changedDueDates = detectChangedDueDates(manualBaseline, {
      zus: zusDueOn,
      pit: pitDueOn,
      vat: vatDueOn,
    });
    if (reducedItems.length > 0 || changedDueDates.length > 0) {
      setPendingReserveSave({
        submittedPeriod,
        baseCurrency,
        visibility,
        zusMinor,
        pitMinor,
        vatMinor,
        zusDueOn,
        pitDueOn,
        vatDueOn,
        reducedItems,
        changedDueDates,
      });
      return;
    }
    await executeSaveReserves({
      submittedPeriod,
      baseCurrency,
      visibility,
      zusMinor,
      pitMinor,
      vatMinor,
      zusDueOn,
      pitDueOn,
      vatDueOn,
    });
  };

  const handlePayReserve = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (!payReserveId) return;
    setErrorMessage(null);
    setSuccessMessage(null);
    const submittedPeriod = periodYm;
    const selectedReserve = reservesData?.reserves.find(
      (r) => r.id === payReserveId && BigInt(r.unpaidMinor) > 0n,
    );
    if (!selectedReserve) {
      setPayReserveId("");
      setPayAmount("");
      setErrorMessage(t("business.actionError"));
      return;
    }
    const reserveCurrency = normalizeCurrency(selectedReserve.currency);
    const amountMinor = tryParseMajorToMinor(payAmount, reserveCurrency);
    if (amountMinor === null || BigInt(amountMinor) <= 0n) {
      setErrorMessage(t("business.invalidAmountError"));
      return;
    }
    if (payMode === "link") {
      const matchingTx = transactions.find(
        (tx) =>
          tx.id === payTxId &&
          BigInt(tx.amountMinor) < 0n &&
          !tx.ownerTransfer &&
          normalizeCurrency(tx.currency) === reserveCurrency,
      );
      if (!matchingTx) {
        setErrorMessage(t("business.actionError"));
        return;
      }
    }
    if (payMode === "book") {
      const matchingAccount = accounts.find(
        (acc) =>
          acc.id === payAccountId &&
          normalizeCurrency(acc.currency) === reserveCurrency,
      );
      if (!matchingAccount || !payPayee.trim()) {
        setErrorMessage(t("business.actionError"));
        return;
      }
    }
    setPayingReserve(true);
    try {
      const csrf = await fetchCsrfToken();
      const payload =
        payMode === "link"
          ? { transactionId: payTxId, allocatedMinor: amountMinor }
          : {
              allocatedMinor: amountMinor,
              bookTransaction: {
                accountId: payAccountId,
                bookedOn: payBookedOn,
                payee: payPayee.trim(),
              },
            };
      const res = await fetch(
        `/api/v1/business/reserves/${encodeURIComponent(selectedReserve.id)}/payments`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "idempotency-key": crypto.randomUUID(),
            "x-csrf-token": csrf,
          },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      if (periodRef.current !== submittedPeriod) {
        return;
      }
      setPayReserveId("");
      setPayAmount("");
      setPayTxId("");
      setSuccessMessage(t("business.payReserveSuccess"));
      await latestLoadBusinessRef.current();
    } catch {
      if (periodRef.current === submittedPeriod) {
        setErrorMessage(t("business.actionError"));
      }
    } finally {
      setPayingReserve(false);
    }
  };

  const handleConfirmInvoice = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (!invDocId || !invConfirmed) return;
    setErrorMessage(null);
    setSuccessMessage(null);
    const submittedPeriod = periodYm;
    const validPending = (reservesData?.pendingDocuments ?? []).some(
      (d) => d.docType === "invoice" && d.documentId === invDocId,
    );
    if (!validPending) {
      setInvDocId("");
      setErrorMessage(t("business.actionError"));
      return;
    }
    if (
      invCorrectsId &&
      !(reservesData?.invoices ?? []).some((inv) => inv.id === invCorrectsId)
    ) {
      setInvCorrectsId("");
      setErrorMessage(t("business.actionError"));
      return;
    }
    setSavingInvoice(true);
    try {
      const csrf = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/business/invoices/${encodeURIComponent(invDocId)}`,
        {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "idempotency-key": crypto.randomUUID(),
            "x-csrf-token": csrf,
          },
          body: JSON.stringify({
            direction: invDirection,
            ...(invNumber.trim() ? { invoiceNumber: invNumber.trim() } : {}),
            ...(invIssuedOn ? { issuedOn: invIssuedOn } : {}),
            ...(invCorrectsId ? { correctsId: invCorrectsId } : {}),
            confirmed: true,
          }),
        },
      );
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      if (periodRef.current !== submittedPeriod) {
        return;
      }
      setInvDocId("");
      setInvNumber("");
      setInvCorrectsId("");
      setInvConfirmed(false);
      setSuccessMessage(t("business.confirmInvoiceSuccess"));
      await latestLoadBusinessRef.current();
    } catch {
      if (periodRef.current === submittedPeriod) {
        setErrorMessage(t("business.actionError"));
      }
    } finally {
      setSavingInvoice(false);
    }
  };

  const handleCreateCostAllocation = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (!costTxId || !costConfirmed) return;
    setErrorMessage(null);
    setSuccessMessage(null);
    const submittedPeriod = periodYm;
    const selectedTx = transactions.find(
      (tx) =>
        tx.id === costTxId &&
        BigInt(tx.amountMinor) < 0n &&
        !tx.ownerTransfer,
    );
    if (!selectedTx) {
      setCostTxId("");
      setErrorMessage(t("business.actionError"));
      return;
    }
    if (
      costProfileMode === "pl_vehicle_mixed_50_75" &&
      (vehiclesModuleDisabled || !vehicles.some((v) => v.id === costAssetId))
    ) {
      setErrorMessage(t("business.actionError"));
      return;
    }
    if (
      costDocId &&
      !(reservesData?.invoices ?? []).some(
        (inv) =>
          inv.documentId === costDocId &&
          inv.direction === "purchase" &&
          inv.confirmedAt !== null,
      )
    ) {
      setCostDocId("");
      setErrorMessage(t("business.actionError"));
      return;
    }
    const txCurrency = normalizeCurrency(selectedTx.currency);
    const netMinor = tryParseMajorToMinor(costNet, txCurrency);
    const vatMinor = tryParseMajorToMinor(costVat, txCurrency);
    const dedVatMinor =
      costProfileMode === "manual"
        ? tryParseMajorToMinor(costDedVat, txCurrency)
        : "0";
    const kupMinor =
      costProfileMode === "manual"
        ? tryParseMajorToMinor(costKup, txCurrency)
        : "0";
    if (
      netMinor === null ||
      vatMinor === null ||
      dedVatMinor === null ||
      kupMinor === null
    ) {
      setErrorMessage(t("business.invalidAmountError"));
      return;
    }
    setSavingCost(true);
    try {
      const csrf = await fetchCsrfToken();
      const res = await fetch("/api/v1/business/costs", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "idempotency-key": crypto.randomUUID(),
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({
          transactionId: selectedTx.id,
          ...(costDocId ? { documentId: costDocId } : {}),
          ...(costProfileMode === "pl_vehicle_mixed_50_75" && costAssetId
            ? { assetId: costAssetId }
            : {}),
          profileMode: costProfileMode,
          ...(costProfileMode === "pl_vehicle_mixed_50_75"
            ? {
                vehicleOwnership: costVehicleOwnership,
                expenseKind: costExpenseKind,
                vatPayerStatus: costVatStatus,
                pitForm: costPitForm,
              }
            : {
                deductibleVatMinor: dedVatMinor,
                kupMinor,
              }),
          confirmed: true,
          netMinor,
          vatMinor,
          ...(costCenter.trim() ? { costCenter: costCenter.trim() } : {}),
        }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const payload = (await res.json()) as {
        readonly perspectives: Omit<CostAllocSummary, "currency">;
      };
      if (periodRef.current !== submittedPeriod) {
        return;
      }
      setCostSummary({
        ...payload.perspectives,
        currency: txCurrency,
      });
      setCostConfirmed(false);
      setSuccessMessage(t("business.costAllocSuccess"));
      await latestLoadBusinessRef.current();
    } catch {
      if (periodRef.current === submittedPeriod) {
        setErrorMessage(t("business.actionError"));
      }
    } finally {
      setSavingCost(false);
    }
  };

  const handleToggleOwnerTransfer = async (tx: RecentTxItem): Promise<void> => {
    if (!confirmChecked) return;
    const submittedPeriod = periodYm;
    setMutatingTxId(tx.id);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const csrf = await fetchCsrfToken();
      const res = await fetch(`/api/v1/transactions/${tx.id}/owner-transfer`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "idempotency-key": crypto.randomUUID(),
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({
          confirmed: true,
          revision: tx.revision,
          ownerTransfer: !tx.ownerTransfer,
        }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      if (periodRef.current !== submittedPeriod) {
        return;
      }
      await latestLoadBusinessRef.current();
    } catch {
      if (periodRef.current === submittedPeriod) {
        setErrorMessage(t("business.actionError"));
      }
    } finally {
      setMutatingTxId(null);
    }
  };

  const handleSaveCalculatedProfile = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (!calcConfirmed) return;
    setErrorMessage(null);
    setSuccessMessage(null);

    const submittedPeriod = periodYm;
    const pln = normalizeCurrency("PLN");
    const revenueMinor = tryParseMajorToMinor(calcRevenue, pln);
    const outputVatMinor = tryParseMajorToMinor(calcOutputVat, pln);
    const inputVatMinor = tryParseMajorToMinor(calcInputVat, pln);
    const socialMinor = tryParseMajorToMinor(calcSocial, pln);
    const healthMinor = tryParseMajorToMinor(calcHealth, pln);
    const advancesMinor = tryParseMajorToMinor(calcAdvances, pln);
    const ytdRevenueMinor = tryParseOptionalMajorToMinor(calcYtdRevenue, pln);
    const ytdSocialMinor = tryParseOptionalMajorToMinor(calcYtdSocial, pln);
    const ytdHealthMinor = tryParseOptionalMajorToMinor(calcYtdHealth, pln);
    const vatCarryInMinor = tryParseOptionalMajorToMinor(calcVatCarryIn, pln);
    const confirmedFpFsMinor = tryParseOptionalMajorToMinor(calcFpFs, pln);

    if (
      revenueMinor === null ||
      outputVatMinor === null ||
      inputVatMinor === null ||
      socialMinor === null ||
      healthMinor === null ||
      advancesMinor === null ||
      ytdRevenueMinor === null ||
      ytdSocialMinor === null ||
      ytdHealthMinor === null ||
      vatCarryInMinor === null ||
      confirmedFpFsMinor === null
    ) {
      setErrorMessage(t("business.invalidAmountError"));
      return;
    }

    const requiresCumulativeYtd = !submittedPeriod.endsWith("-01");
    if (
      requiresCumulativeYtd &&
      (ytdRevenueMinor === undefined ||
        ytdSocialMinor === undefined ||
        ytdHealthMinor === undefined)
    ) {
      setErrorMessage(t("business.calcYtdRequiredHint"));
      return;
    }

    setCalculatingProfile(true);
    try {
      const csrf = await fetchCsrfToken();
      const res = await fetch("/api/v1/business/profile", {
        method: "PUT",
        credentials: "same-origin",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrf,
          "idempotency-key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          period: submittedPeriod,
          mode: "calculated",
          confirmed: calcConfirmed,
          profile: calcProfileId,
          version: "2026.1",
          revenueMinor,
          costMinor: "0",
          outputVatMinor,
          inputVatMinor,
          socialMinor,
          healthMinor,
          advancesMinor,
          ...(ytdRevenueMinor !== undefined ? { ytdRevenueMinor } : {}),
          ...(ytdSocialMinor !== undefined ? { ytdSocialMinor } : {}),
          ...(ytdHealthMinor !== undefined ? { ytdHealthMinor } : {}),
          ...(vatCarryInMinor !== undefined ? { vatCarryInMinor } : {}),
          ...(confirmedFpFsMinor !== undefined ? { confirmedFpFsMinor } : {}),
          corrections: { zus: "0", pit: "0", vat: "0" },
        }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as ReservesPayload & {
        readonly calculation: {
          readonly complete: boolean;
          readonly fallbackToManual: boolean;
          readonly report: {
            readonly version: string;
            readonly currency?: string;
          };
          readonly breakdown: {
            readonly taxableBaseMinor: string;
            readonly vatCarryForwardMinor: string;
          } | null;
        };
      };
      if (periodRef.current === submittedPeriod) {
        setReservesData(data);
        if (detail) {
          applyManualReservesFromPayload(
            data,
            submittedPeriod,
            detail.workspace.id,
            detail.workspace.baseCurrency,
            true,
          );
        }
        setCalcSummary({
          complete: data.calculation.complete,
          fallbackToManual: data.calculation.fallbackToManual,
          version: data.calculation.report.version,
          currency: data.calculation.report.currency ?? pln,
          taxableBaseMinor: data.calculation.breakdown?.taxableBaseMinor ?? null,
          vatCarryForwardMinor:
            data.calculation.breakdown?.vatCarryForwardMinor ?? null,
        });
      }
    } catch {
      if (periodRef.current === submittedPeriod) {
        setErrorMessage(t("business.actionError"));
      }
    } finally {
      setCalculatingProfile(false);
    }
  };

  if (workspaceKind !== "business") {
    return (
      <div className="space-y-6" data-testid="business-boundary-view">
        {existingBusinessWorkspaces.length > 0 ? (
          <Card
            data-testid="business-existing-workspaces-card"
            className="border-[var(--tr-accent)]/40"
          >
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Briefcase className="h-5 w-5 text-[var(--tr-accent)]" aria-hidden="true" />
                <span>{t("business.existingWorkspacesTitle")}</span>
              </CardTitle>
              <CardDescription>
                {t("business.existingWorkspacesDescription")}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2.5">
              {existingBusinessWorkspaces.map((ws, idx) => (
                <div
                  key={ws.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold">{ws.name}</p>
                    <p className="tr-muted text-xs">
                      {ws.country} · {ws.baseCurrency}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    data-testid={
                      idx === 0
                        ? "business-switch-existing-btn"
                        : `business-switch-existing-${ws.id}`
                    }
                    onClick={() => {
                      void handleExplicitSwitch(ws.id);
                    }}
                  >
                    <span>{t("business.switchToCompany", { name: ws.name })}</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              ))}
            </CardContent>
          </Card>
        ) : null}

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Building2 className="h-5 w-5 text-[var(--tr-accent)]" aria-hidden="true" />
              <span>{t("business.createTitle")}</span>
            </CardTitle>
            <CardDescription>{t("business.createDescription")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="tr-muted text-sm">{t("business.scopeNotice")}</p>
            {errorMessage ? (
              <p role="alert" className="text-sm text-[var(--tr-danger)]">
                {errorMessage}
              </p>
            ) : null}
            <form
              onSubmit={(e) => {
                void handleCreateBusiness(e);
              }}
              className="grid gap-4 sm:grid-cols-2"
              data-testid="create-business-workspace-form"
            >
              <div className="space-y-1.5 sm:col-span-2">
                <label htmlFor="business-name-input" className={LABEL_CLASS}>
                  {t("business.nameLabel")}
                </label>
                <input
                  id="business-name-input"
                  data-testid="business-name-input"
                  className={INPUT_CLASS}
                  value={bizName}
                  onChange={(e) => setBizName(e.target.value)}
                  placeholder={t("business.namePlaceholder")}
                  maxLength={120}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="business-country-input" className={LABEL_CLASS}>
                  {t("business.countryLabel")}
                </label>
                <input
                  id="business-country-input"
                  data-testid="business-country-input"
                  className={INPUT_CLASS}
                  value={bizCountry}
                  onChange={(e) => setBizCountry(e.target.value.toUpperCase())}
                  maxLength={2}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="business-currency-input" className={LABEL_CLASS}>
                  {t("business.currencyLabel")}
                </label>
                <input
                  id="business-currency-input"
                  data-testid="business-currency-input"
                  className={INPUT_CLASS}
                  value={bizCurrency}
                  onChange={(e) => setBizCurrency(e.target.value.toUpperCase())}
                  maxLength={3}
                />
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <label htmlFor="business-tax-id-input" className={LABEL_CLASS}>
                  {t("business.taxIdLabel")}
                </label>
                <input
                  id="business-tax-id-input"
                  data-testid="business-tax-id-input"
                  className={INPUT_CLASS}
                  value={bizTaxId}
                  onChange={(e) => setBizTaxId(e.target.value)}
                  placeholder={t("business.taxIdPlaceholder")}
                  maxLength={64}
                />
              </div>
              <div className="sm:col-span-2">
                <Button
                  type="submit"
                  variant="primary"
                  disabled={creating || bizName.trim().length === 0}
                  data-testid="create-business-submit"
                >
                  {creating ? t("business.creating") : t("business.createSubmit")}
                </Button>
              </div>
            </form>
            {createdBizId ? (
              <div
                className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3"
                data-testid="business-created-banner"
              >
                <span className="flex items-center gap-2 text-sm">
                  <CheckCircle2 className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
                  {t("business.createdSwitchHint")}
                </span>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  data-testid="switch-created-business-btn"
                  onClick={() => {
                    void handleExplicitSwitch(createdBizId);
                  }}
                >
                  {t("business.switchNow")}
                </Button>
              </div>
            ) : null}
          </CardContent>
        </Card>

        <Card data-testid="personal-owner-transfers-card">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ArrowRightLeft className="h-5 w-5 text-[var(--tr-accent)]" aria-hidden="true" />
              <span>{t("business.personalOwnerTransferTitle")}</span>
            </CardTitle>
            <CardDescription>{t("business.personalOwnerTransferDescription")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={confirmChecked}
                onChange={(e) => setConfirmChecked(e.target.checked)}
                data-testid="personal-owner-transfer-confirm-checkbox"
                className="mt-0.5 h-4 w-4"
              />
              <span>{t("business.confirmOwnerTransfer")}</span>
            </label>
            {transactions.length === 0 ? (
              <p className="tr-muted text-sm">{t("business.emptyTitle")}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-[var(--tr-border)]">
                      <th className="py-2 pr-3 font-semibold">{t("business.colDate")}</th>
                      <th className="py-2 pr-3 font-semibold">{t("business.colPayee")}</th>
                      <th className="py-2 pr-3 text-right font-semibold">{t("business.colAmount")}</th>
                      <th className="py-2 text-right font-semibold">{t("business.ownerTransfersTitle")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {transactions.map((tx) => (
                      <tr
                        key={tx.id}
                        className="border-b border-[var(--tr-border)] last:border-b-0"
                      >
                        <td className="whitespace-nowrap py-2 pr-3">{tx.bookedOn}</td>
                        <td className="py-2 pr-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <span>{tx.payee || "—"}</span>
                            {tx.ownerTransfer ? (
                              <Badge variant="default">
                                {t("business.ownerTransferBadge")}
                              </Badge>
                            ) : null}
                          </div>
                        </td>
                        <td className="whitespace-nowrap py-2 pr-3 text-right font-mono">
                          <MoneyAmount>
                            {`${formatMinorDecimal(BigInt(tx.amountMinor), tx.currency)} ${tx.currency}`}
                          </MoneyAmount>
                        </td>
                        <td className="whitespace-nowrap py-2 text-right">
                          <Button
                            type="button"
                            variant={tx.ownerTransfer ? "ghost" : "secondary"}
                            size="sm"
                            disabled={!confirmChecked || mutatingTxId === tx.id}
                            data-testid={`personal-owner-transfer-toggle-${tx.id}`}
                            onClick={() => {
                              void handleToggleOwnerTransfer(tx);
                            }}
                          >
                            {tx.ownerTransfer
                              ? t("business.unmarkOwnerTransfer")
                              : t("business.markOwnerTransfer")}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!businessEnabled) {
    return (
      <div className="space-y-6">
        <StatePanel
          state="empty"
          testId="business-disabled-state"
          title={t("business.disabledTitle")}
          description={t("business.disabledDescription")}
          action={
            <Button variant="primary" size="sm" onClick={onOpenSetup}>
              {t("business.openSetup")}
            </Button>
          }
        />
        <React.Suspense fallback={null}>
          <LazyAccountantPack defaultPeriod={periodYm} />
        </React.Suspense>
      </div>
    );
  }

  if (status === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="business-loading-state"
        title={t("business.loadingTitle")}
        description={t("business.loadingDescription")}
      />
    );
  }

  if (status === "error" || !detail) {
    return (
      <StatePanel
        state="error"
        testId="business-error-state"
        title={t("business.loadError")}
        description={errorMessage ?? t("business.loadError")}
        action={
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              void loadBusiness();
            }}
          >
            {t("business.retry")}
          </Button>
        }
      />
    );
  }

  const currency = detail.workspace.baseCurrency;
  const outflowTransactions = transactions.filter(
    (tx) => BigInt(tx.amountMinor) < 0n && !tx.ownerTransfer,
  );
  const pendingInvoiceDocs = (reservesData?.pendingDocuments ?? []).filter(
    (d) => d.docType === "invoice",
  );
  const confirmedPurchaseInvoices = (reservesData?.invoices ?? []).filter(
    (inv) => inv.direction === "purchase" && inv.confirmedAt !== null,
  );
  const selectedPayReserve =
    reservesData?.reserves.find(
      (r) => r.id === payReserveId && BigInt(r.unpaidMinor) > 0n,
    ) ?? null;
  const payReserveOutflows = selectedPayReserve
    ? outflowTransactions.filter(
        (tx) => tx.currency === selectedPayReserve.currency,
      )
    : [];
  const payReserveAccounts = selectedPayReserve
    ? accounts.filter((acc) => acc.currency === selectedPayReserve.currency)
    : [];
  const selectedCostTx =
    outflowTransactions.find((tx) => tx.id === costTxId) ?? null;
  const showInvoicesOpen = pendingInvoiceDocs.length > 0 || invoicesExpanded;

  return (
    <div className="space-y-5" data-testid="business-workspace-view">
      {errorMessage ? (
        <p role="alert" className="rounded-[var(--tr-radius-md)] border border-[var(--tr-danger)] p-3 text-sm text-[var(--tr-danger)]">
          {errorMessage}
        </p>
      ) : null}
      {successMessage ? (
        <p role="status" className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-sm text-[var(--tr-fg)]">
          {successMessage}
        </p>
      ) : null}

      {/* Compact JDG Workspace Header with Company Identity + NIP + Period Control */}
      <header className="flex flex-wrap items-start justify-between gap-4 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-4">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Briefcase className="h-5 w-5 text-[var(--tr-accent)]" aria-hidden="true" />
            <h1 className="tr-heading text-xl font-bold tracking-tight sm:text-2xl">
              {detail.workspace.name}
            </h1>
            <Badge variant="accent">{t("onboarding.workspaceKinds.business")}</Badge>
            <ContextHelpButton
              target={{
                guideId:
                  activeTab === "accountant"
                    ? "accountant-pack"
                    : "business-jdg",
              }}
              testId="business-help-btn"
            />
          </div>
          <div className="tr-muted flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span>
              {t("business.taxIdDisplay")}:{" "}
              <strong className="text-[var(--tr-fg)]" data-testid="business-tax-id-value">
                {detail.workspace.taxId ?? t("business.taxIdUnset")}
              </strong>
            </span>
            <span>·</span>
            <span>{detail.workspace.country}</span>
            <span>·</span>
            <span className="font-mono">{currency}</span>
          </div>
        </div>
        <label className="flex items-center gap-2 text-xs font-medium">
          <span>{t("business.periodLabel")}</span>
          <input
            type="month"
            value={periodYm}
            onChange={(e) => {
              const next = e.target.value;
              if (!next || next === periodYm) return;
              if (isReservesDirty || isCalcDirty) {
                setPendingPeriodSwitch(next);
              } else {
                commitPeriodSwitch(next);
              }
            }}
            data-testid="business-period-input"
            className="tr-input !min-h-[38px] !w-auto px-2.5 py-1 text-xs"
          />
        </label>
      </header>

      <Tabs
        value={activeTab}
        onValueChange={(v) =>
          setActiveTab(v as "reserves" | "costs" | "profile" | "accountant")
        }
        data-testid="business-tabs"
      >
        <TabsList aria-label={t("modules.business.title")}>
          <TabsTrigger value="reserves" data-testid="business-tab-reserves">
            <Receipt className="h-4 w-4" aria-hidden="true" />
            <span>{t("business.tabs.reserves")}</span>
            {isReservesDirty ? <Badge variant="warn">*</Badge> : null}
          </TabsTrigger>
          <TabsTrigger value="costs" data-testid="business-tab-costs">
            <FileText className="h-4 w-4" aria-hidden="true" />
            <span>{t("business.tabs.costs")}</span>
          </TabsTrigger>
          <TabsTrigger value="profile" data-testid="business-tab-profile">
            <Settings className="h-4 w-4" aria-hidden="true" />
            <span>{t("business.tabs.profile")}</span>
          </TabsTrigger>
          <TabsTrigger value="accountant" data-testid="business-tab-accountant">
            <Download className="h-4 w-4" aria-hidden="true" />
            <span>{t("business.tabs.accountant")}</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="reserves" className="mt-4 space-y-5">
      <Card data-testid="business-reserves-card">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>{t("business.reservesTitle")}</CardTitle>
              {isReservesDirty ? (
                <Badge variant="warn" data-testid="business-reserves-dirty-badge">
                  {t("business.unsavedReservesBadge")}
                </Badge>
              ) : null}
              {!isPeriodSynced ? (
                <Badge variant="outline" data-testid="business-period-sync-badge">
                  {t("business.periodSyncingBadge")}
                </Badge>
              ) : null}
            </div>
          </div>
          <CardDescription>{t("business.reservesDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {reservesData?.report.value ? (
            <>
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
                <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
                  <p className="tr-muted text-xs">{t("business.balanceCard")}</p>
                  <MoneyAmount
                    as="p"
                    className="mt-1 font-mono text-base font-semibold"
                    data-testid="business-reserves-balance"
                  >
                    {`${formatMinorDecimal(BigInt(reservesData.report.value.balance), currency)} ${currency}`}
                  </MoneyAmount>
                </div>
                <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
                  <p className="tr-muted text-xs">{t("business.unpaidReservesCard")}</p>
                  <MoneyAmount
                    as="p"
                    className="mt-1 font-mono text-base font-semibold"
                    data-testid="business-reserves-unpaid"
                  >
                    {`${formatMinorDecimal(
                      BigInt(reservesData.report.value.unpaid.zus) +
                        BigInt(reservesData.report.value.unpaid.pit) +
                        BigInt(reservesData.report.value.unpaid.vat),
                      currency,
                    )} ${currency}`}
                  </MoneyAmount>
                </div>
                <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
                  <p className="tr-muted text-xs">{t("business.knownObligationsCard")}</p>
                  <MoneyAmount
                    as="p"
                    className="mt-1 font-mono text-base font-semibold"
                    data-testid="business-reserves-known"
                  >
                    {`${formatMinorDecimal(BigInt(reservesData.report.value.known), currency)} ${currency}`}
                  </MoneyAmount>
                </div>
                <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
                  <p className="tr-muted text-xs">{t("business.availableFundsCard")}</p>
                  <MoneyAmount
                    as="p"
                    className="mt-1 font-mono text-base font-semibold"
                    data-testid="business-reserves-available"
                  >
                    {`${formatMinorDecimal(BigInt(reservesData.report.value.available), currency)} ${currency}`}
                  </MoneyAmount>
                </div>
                <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
                  <p className="tr-muted text-xs">{t("business.pendingDocsCard")}</p>
                  <p className="mt-1 font-mono text-base font-semibold" data-testid="business-pending-docs-count">
                    {reservesData.report.value.pendingDocuments}
                  </p>
                </div>
              </div>
              {BigInt(reservesData.report.value.available) < 0n ? (
                <p
                  role="status"
                  data-testid="business-negative-available-alert"
                  className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] p-2.5 text-sm text-[var(--tr-danger)]"
                >
                  {t("business.negativeAvailableNotice")}
                </p>
              ) : null}
            </>
          ) : null}

          {manualBaseline?.hasAmbiguousDuplicates ? (
            <p
              role="alert"
              data-testid="business-ambiguous-reserves-alert"
              className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] p-2.5 text-xs text-[var(--tr-warn-fg)]"
            >
              {t("business.ambiguousReservesNotice")}
            </p>
          ) : null}

          <form
            onSubmit={(e) => {
              void handleSaveReserves(e);
            }}
            className="grid gap-3 sm:grid-cols-3"
            data-testid="business-manual-reserves-form"
          >
            <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
              <div className="space-y-1">
                <label htmlFor="reserve-zus-input" className={LABEL_CLASS}>
                  {t("business.zusLabel")}
                </label>
                <input
                  id="reserve-zus-input"
                  data-testid="reserve-zus-input"
                  className={INPUT_CLASS}
                  value={zusInput}
                  onChange={(e) => setZusInput(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="reserve-zus-due-input" className={LABEL_CLASS}>
                  {t("business.zusDueOnLabel")}
                </label>
                <input
                  id="reserve-zus-due-input"
                  data-testid="reserve-zus-due-input"
                  type="date"
                  className={INPUT_CLASS}
                  value={zusDueOnInput}
                  onChange={(e) => setZusDueOnInput(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
              <div className="space-y-1">
                <label htmlFor="reserve-pit-input" className={LABEL_CLASS}>
                  {t("business.pitLabel")}
                </label>
                <input
                  id="reserve-pit-input"
                  data-testid="reserve-pit-input"
                  className={INPUT_CLASS}
                  value={pitInput}
                  onChange={(e) => setPitInput(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="reserve-pit-due-input" className={LABEL_CLASS}>
                  {t("business.pitDueOnLabel")}
                </label>
                <input
                  id="reserve-pit-due-input"
                  data-testid="reserve-pit-due-input"
                  type="date"
                  className={INPUT_CLASS}
                  value={pitDueOnInput}
                  onChange={(e) => setPitDueOnInput(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
              <div className="space-y-1">
                <label htmlFor="reserve-vat-input" className={LABEL_CLASS}>
                  {t("business.vatLabel")}
                </label>
                <input
                  id="reserve-vat-input"
                  data-testid="reserve-vat-input"
                  className={INPUT_CLASS}
                  value={vatInput}
                  onChange={(e) => setVatInput(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="reserve-vat-due-input" className={LABEL_CLASS}>
                  {t("business.vatDueOnLabel")}
                </label>
                <input
                  id="reserve-vat-due-input"
                  data-testid="reserve-vat-due-input"
                  type="date"
                  className={INPUT_CLASS}
                  value={vatDueOnInput}
                  onChange={(e) => setVatDueOnInput(e.target.value)}
                />
              </div>
            </div>
            <div className="sm:col-span-3">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={
                  savingReserves ||
                  !isPeriodSynced ||
                  Boolean(manualBaseline?.hasAmbiguousDuplicates)
                }
                data-testid="save-manual-reserves-btn"
              >
                {savingReserves ? t("business.savingReserves") : t("business.saveReserves")}
              </Button>
            </div>
          </form>

          {reservesData && reservesData.reserves.length > 0 ? (
            <div className="space-y-3">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-[var(--tr-border)]">
                      <th className="py-2 pr-3 font-semibold">{t("business.reserveKind")}</th>
                      <th className="py-2 pr-3 font-semibold">{t("business.reserveDue")}</th>
                      <th className="py-2 pr-3 text-right font-semibold">{t("business.reservePlanned")}</th>
                      <th className="py-2 pr-3 text-right font-semibold">{t("business.reservePaid")}</th>
                      <th className="py-2 pr-3 text-right font-semibold">{t("business.reserveRemaining")}</th>
                      <th className="py-2 pr-3 font-semibold">{t("business.reserveSource")}</th>
                      <th className="py-2 text-right font-semibold">{t("business.markReservePaidAction")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reservesData.reserves.map((r) => (
                      <tr
                        key={r.id}
                        className="border-b border-[var(--tr-border)] last:border-b-0"
                      >
                        <td className="py-2 pr-3 font-semibold uppercase">{r.kind}</td>
                        <td className="whitespace-nowrap py-2 pr-3">{r.dueOn}</td>
                        <td className="whitespace-nowrap py-2 pr-3 text-right font-mono">
                          <MoneyAmount>
                            {`${formatMinorDecimal(BigInt(r.amountMinor), r.currency)} ${r.currency}`}
                          </MoneyAmount>
                        </td>
                        <td className="whitespace-nowrap py-2 pr-3 text-right font-mono">
                          <MoneyAmount>
                            {`${formatMinorDecimal(BigInt(r.paidMinor), r.currency)} ${r.currency}`}
                          </MoneyAmount>
                        </td>
                        <td className="whitespace-nowrap py-2 pr-3 text-right font-mono">
                          <MoneyAmount>
                            {`${formatMinorDecimal(BigInt(r.unpaidMinor), r.currency)} ${r.currency}`}
                          </MoneyAmount>
                        </td>
                        <td className="py-2 pr-3">
                          <Badge variant="default">
                            {r.source === "calculated"
                              ? t("business.reserveSources.calculated")
                              : t("business.reserveSources.manual")}
                          </Badge>
                        </td>
                        <td className="whitespace-nowrap py-2 text-right">
                          {BigInt(r.unpaidMinor) > 0n ? (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              data-testid={`pay-reserve-btn-${r.id}`}
                              onClick={() => {
                                setPayReserveId(r.id);
                                setPayAmount(
                                  formatMinorDecimal(BigInt(r.unpaidMinor), r.currency),
                                );
                                setPayPayee(r.kind.toUpperCase());
                                const matchingAcc = accounts.find(
                                  (a) => a.currency === r.currency,
                                );
                                setPayAccountId(matchingAcc?.id ?? "");
                                setPayTxId("");
                              }}
                            >
                              {t("business.markReservePaidAction")}
                            </Button>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {selectedPayReserve ? (
                <form
                  onSubmit={(e) => {
                    void handlePayReserve(e);
                  }}
                  className="grid gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 sm:grid-cols-3"
                  data-testid="business-pay-reserve-form"
                >
                  <div className="space-y-1 sm:col-span-3">
                    <p className="text-sm font-semibold">
                      {t("business.markReservePaidAction")} ({selectedPayReserve.kind.toUpperCase()} · {selectedPayReserve.dueOn} · {selectedPayReserve.currency})
                    </p>
                    <p className="tr-muted text-xs">{t("business.markReservePaidNote")}</p>
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="pay-reserve-mode" className={LABEL_CLASS}>
                      {t("business.markReservePaidAction")}
                    </label>
                    <select
                      id="pay-reserve-mode"
                      className={INPUT_CLASS}
                      value={payMode}
                      onChange={(e) => setPayMode(e.target.value as "link" | "book")}
                    >
                      <option value="book">{t("business.payReserveModeBook")}</option>
                      <option value="link">{t("business.payReserveModeLink")}</option>
                    </select>
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="pay-reserve-amount" className={LABEL_CLASS}>
                      {t("business.payReserveAmountLabel")} ({selectedPayReserve.currency})
                    </label>
                    <input
                      id="pay-reserve-amount"
                      data-testid="pay-reserve-amount-input"
                      className={INPUT_CLASS}
                      value={payAmount}
                      onChange={(e) => setPayAmount(e.target.value)}
                      required
                    />
                  </div>
                  {payMode === "link" ? (
                    <div className="space-y-1">
                      <label htmlFor="pay-reserve-tx" className={LABEL_CLASS}>
                        {t("business.payReserveTxLabel")}
                      </label>
                      <select
                        id="pay-reserve-tx"
                        className={INPUT_CLASS}
                        value={payTxId}
                        onChange={(e) => setPayTxId(e.target.value)}
                        required
                      >
                        <option value="">—</option>
                        {payReserveOutflows.map((tx) => (
                          <option key={tx.id} value={tx.id}>
                            {tx.bookedOn} · {tx.payee} · {formatMinorDecimal(BigInt(tx.amountMinor), tx.currency)} {tx.currency}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <>
                      <div className="space-y-1">
                        <label htmlFor="pay-reserve-account" className={LABEL_CLASS}>
                          {t("business.payReserveAccountLabel")}
                        </label>
                        <select
                          id="pay-reserve-account"
                          className={INPUT_CLASS}
                          value={payAccountId}
                          onChange={(e) => setPayAccountId(e.target.value)}
                          required
                        >
                          <option value="">—</option>
                          {payReserveAccounts.map((acc) => (
                            <option key={acc.id} value={acc.id}>
                              {acc.name} ({acc.currency})
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="space-y-1">
                        <label htmlFor="pay-reserve-payee" className={LABEL_CLASS}>
                          {t("business.payReservePayeeLabel")}
                        </label>
                        <input
                          id="pay-reserve-payee"
                          className={INPUT_CLASS}
                          value={payPayee}
                          onChange={(e) => setPayPayee(e.target.value)}
                          required
                        />
                      </div>
                      <div className="space-y-1">
                        <label htmlFor="pay-reserve-date" className={LABEL_CLASS}>
                          {t("business.payReserveBookedOnLabel")}
                        </label>
                        <input
                          id="pay-reserve-date"
                          type="date"
                          className={INPUT_CLASS}
                          value={payBookedOn}
                          onChange={(e) => setPayBookedOn(e.target.value)}
                          required
                        />
                      </div>
                    </>
                  )}
                  <div className="flex items-center gap-2 sm:col-span-3">
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      disabled={payingReserve}
                      data-testid="submit-pay-reserve-btn"
                    >
                      {t("business.payReserveSubmit")}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setPayReserveId("")}
                    >
                      {t("common.cancel")}
                    </Button>
                  </div>
                </form>
              ) : null}
            </div>
          ) : null}

          {reservesData && reservesData.pendingDocuments.length > 0 ? (
            <div className="space-y-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
              <p className="text-sm font-semibold">
                {t("business.pendingDocsCard")} ({reservesData.pendingDocuments.length})
              </p>
              <p className="tr-muted text-xs">{t("business.pendingDocsNotice")}</p>
              <ul className="space-y-1 text-xs">
                {reservesData.pendingDocuments.map((doc) => (
                  <li key={doc.documentId} className="flex flex-wrap justify-between gap-2">
                    <span>{doc.originalFilename ?? doc.documentId}</span>
                    <span className="tr-muted">{doc.capturedOn ?? "—"}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {reservesData ? (
            <p className="tr-muted text-xs" data-testid="business-reserves-version">
              {t("business.sourcesTitle")}: {reservesData.report.version} · {reservesData.report.asOf} ({reservesData.report.sources.length})
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Collapsible open={showInvoicesOpen} onOpenChange={setInvoicesExpanded}>
        <Card data-testid="business-invoices-card">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2">
                <span>{t("business.invoicesTitle")}</span>
                <Badge variant={pendingInvoiceDocs.length > 0 ? "warn" : "outline"}>
                  {pendingInvoiceDocs.length}
                </Badge>
              </CardTitle>
              <CardDescription>{t("business.invoicesDescription")}</CardDescription>
            </div>
            <CollapsibleTrigger asChild>
              <Button type="button" variant="ghost" size="sm">
                <ChevronDown
                  className={`h-4 w-4 transition-transform ${showInvoicesOpen ? "rotate-180" : ""}`}
                  aria-hidden="true"
                />
                <span>
                  {showInvoicesOpen ? t("common.close") : t("business.confirmInvoiceBtn")}
                </span>
              </Button>
            </CollapsibleTrigger>
          </CardHeader>
          <CollapsibleContent>
            <CardContent className="space-y-4">
          <form
            onSubmit={(e) => {
              void handleConfirmInvoice(e);
            }}
            className="grid gap-3 sm:grid-cols-3"
            data-testid="business-confirm-invoice-form"
          >
            <div className="space-y-1">
              <label htmlFor="inv-doc-select" className={LABEL_CLASS}>
                {t("business.confirmInvoiceSelectDoc")}
              </label>
              <select
                id="inv-doc-select"
                className={INPUT_CLASS}
                value={invDocId}
                onChange={(e) => setInvDocId(e.target.value)}
                required
              >
                <option value="">—</option>
                {pendingInvoiceDocs.map((d) => (
                  <option key={d.documentId} value={d.documentId}>
                    {d.originalFilename ?? d.documentId} ({d.capturedOn ?? "—"})
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="inv-direction-select" className={LABEL_CLASS}>
                {t("business.invoicesTitle")}
              </label>
              <select
                id="inv-direction-select"
                className={INPUT_CLASS}
                value={invDirection}
                onChange={(e) =>
                  setInvDirection(e.target.value as "sale" | "purchase")
                }
              >
                <option value="purchase">{t("business.directionPurchase")}</option>
                <option value="sale">{t("business.directionSale")}</option>
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="inv-number-input" className={LABEL_CLASS}>
                {t("business.invoiceNumberLabel")}
              </label>
              <input
                id="inv-number-input"
                className={INPUT_CLASS}
                value={invNumber}
                onChange={(e) => setInvNumber(e.target.value)}
                maxLength={120}
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="inv-issued-input" className={LABEL_CLASS}>
                {t("business.issuedOnLabel")}
              </label>
              <input
                id="inv-issued-input"
                type="date"
                className={INPUT_CLASS}
                value={invIssuedOn}
                onChange={(e) => setInvIssuedOn(e.target.value)}
              />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <label htmlFor="inv-corrects-select" className={LABEL_CLASS}>
                {t("business.correctsLabel")}
              </label>
              <select
                id="inv-corrects-select"
                className={INPUT_CLASS}
                value={invCorrectsId}
                onChange={(e) => setInvCorrectsId(e.target.value)}
              >
                <option value="">—</option>
                {(reservesData?.invoices ?? []).map((inv) => (
                  <option key={inv.id} value={inv.id}>
                    {inv.invoiceNumber ?? inv.originalFilename ?? inv.id} ({inv.direction})
                  </option>
                ))}
              </select>
            </div>
            <div className="sm:col-span-3">
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={invConfirmed}
                  onChange={(e) => setInvConfirmed(e.target.checked)}
                  className="mt-0.5 h-4 w-4"
                />
                <span>{t("business.confirmInvoiceConfirmed")}</span>
              </label>
            </div>
            <div className="sm:col-span-3">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={!invDocId || !invConfirmed || savingInvoice}
                data-testid="confirm-business-invoice-btn"
              >
                {t("business.confirmInvoiceBtn")}
              </Button>
            </div>
          </form>
        </CardContent>
          </CollapsibleContent>
        </Card>
      </Collapsible>
        </TabsContent>

        <TabsContent value="profile" className="mt-4 space-y-5">
      <Card>
        <CardHeader>
          <CardTitle>{t("business.tabs.profile")}</CardTitle>
          <CardDescription>{t("business.scopeNotice")}</CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
              <dt className="tr-muted text-xs">{t("business.taxIdDisplay")}</dt>
              <dd className="mt-1 font-semibold">
                {detail.workspace.taxId ?? t("business.taxIdUnset")}
              </dd>
            </div>
            <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
              <dt className="tr-muted text-xs">{t("business.countryDisplay")}</dt>
              <dd className="mt-1 font-semibold">{detail.workspace.country}</dd>
            </div>
            <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
              <dt className="tr-muted text-xs">{t("business.currencyDisplay")}</dt>
              <dd className="mt-1 font-semibold">{currency}</dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      {detail.workspace.country.toUpperCase() === "PL" ? (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle>{t("business.calcProfileTitle")}</CardTitle>
              <Badge variant="warn" data-testid="business-calc-sample-badge">
                {t("business.calcSampleDefaultsBadge")}
              </Badge>
            </div>
            <CardDescription>{t("business.calcProfileDescription")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div
              role="note"
              data-testid="business-calc-sample-notice"
              className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3 py-2 text-xs text-[var(--tr-warn-fg)]"
            >
              {t("business.calcSampleDefaultsNotice")}
            </div>
            <form
              onSubmit={(e) => {
                void handleSaveCalculatedProfile(e);
              }}
              className="grid gap-3 sm:grid-cols-3"
              data-testid="pl-business-profile-form"
            >
              <div className="space-y-1 sm:col-span-3">
                <label htmlFor="calc-profile-select" className={LABEL_CLASS}>
                  {t("business.calcProfileSelect")}
                </label>
                <select
                  id="calc-profile-select"
                  className={INPUT_CLASS}
                  value={calcProfileId}
                  onChange={(e) => setCalcProfileId(e.target.value)}
                >
                  <option value="pl-jdg-ryczalt-12-vat-m-2026">
                    {t("business.calcProfiles.ryczalt12VatFullZus")}
                  </option>
                  <option value="pl-jdg-ryczalt-85-vat-m-2026">
                    {t("business.calcProfiles.ryczalt85VatFullZus")}
                  </option>
                  <option value="pl-jdg-ryczalt-15-vat-m-2026">
                    {t("business.calcProfiles.ryczalt15VatFullZus")}
                  </option>
                  <option value="pl-jdg-ryczalt-12-pref-vat-m-2026">
                    {t("business.calcProfiles.ryczalt12VatPrefZus")}
                  </option>
                  <option value="pl-jdg-ryczalt-12-exempt-2026">
                    {t("business.calcProfiles.ryczalt12VatExemptFullZus")}
                  </option>
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor="calc-revenue-input" className={LABEL_CLASS}>
                  {t("business.calcRevenueLabel")}
                </label>
                <input
                  id="calc-revenue-input"
                  className={INPUT_CLASS}
                  value={calcRevenue}
                  onChange={(e) => setCalcRevenue(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="calc-output-vat-input" className={LABEL_CLASS}>
                  {t("business.calcOutputVatLabel")}
                </label>
                <input
                  id="calc-output-vat-input"
                  className={INPUT_CLASS}
                  value={calcOutputVat}
                  onChange={(e) => setCalcOutputVat(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="calc-input-vat-input" className={LABEL_CLASS}>
                  {t("business.calcInputVatLabel")}
                </label>
                <input
                  id="calc-input-vat-input"
                  className={INPUT_CLASS}
                  value={calcInputVat}
                  onChange={(e) => setCalcInputVat(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="calc-social-input" className={LABEL_CLASS}>
                  {t("business.calcSocialLabel")}
                </label>
                <input
                  id="calc-social-input"
                  className={INPUT_CLASS}
                  value={calcSocial}
                  onChange={(e) => setCalcSocial(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="calc-health-input" className={LABEL_CLASS}>
                  {t("business.calcHealthLabel")}
                </label>
                <input
                  id="calc-health-input"
                  className={INPUT_CLASS}
                  value={calcHealth}
                  onChange={(e) => setCalcHealth(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="calc-advances-input" className={LABEL_CLASS}>
                  {t("business.calcAdvancesLabel")}
                </label>
                <input
                  id="calc-advances-input"
                  className={INPUT_CLASS}
                  value={calcAdvances}
                  onChange={(e) => setCalcAdvances(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="calc-ytd-revenue-input" className={LABEL_CLASS}>
                  {t("business.calcYtdRevenueLabel")}
                </label>
                <input
                  id="calc-ytd-revenue-input"
                  data-testid="calc-ytd-revenue-input"
                  className={INPUT_CLASS}
                  value={calcYtdRevenue}
                  onChange={(e) => setCalcYtdRevenue(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="calc-ytd-social-input" className={LABEL_CLASS}>
                  {t("business.calcYtdSocialLabel")}
                </label>
                <input
                  id="calc-ytd-social-input"
                  data-testid="calc-ytd-social-input"
                  className={INPUT_CLASS}
                  value={calcYtdSocial}
                  onChange={(e) => setCalcYtdSocial(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="calc-ytd-health-input" className={LABEL_CLASS}>
                  {t("business.calcYtdHealthLabel")}
                </label>
                <input
                  id="calc-ytd-health-input"
                  data-testid="calc-ytd-health-input"
                  className={INPUT_CLASS}
                  value={calcYtdHealth}
                  onChange={(e) => setCalcYtdHealth(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="calc-vat-carry-input" className={LABEL_CLASS}>
                  {t("business.calcVatCarryInLabel")}
                </label>
                <input
                  id="calc-vat-carry-input"
                  className={INPUT_CLASS}
                  value={calcVatCarryIn}
                  onChange={(e) => setCalcVatCarryIn(e.target.value)}
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <label htmlFor="calc-fpfs-input" className={LABEL_CLASS}>
                  {t("business.calcFpFsLabel")}
                </label>
                <input
                  id="calc-fpfs-input"
                  className={INPUT_CLASS}
                  value={calcFpFs}
                  onChange={(e) => setCalcFpFs(e.target.value)}
                />
              </div>
              {!periodYm.endsWith("-01") ? (
                <p className="tr-muted text-xs sm:col-span-3">
                  {t("business.calcYtdRequiredHint")}
                </p>
              ) : null}
              <div className="sm:col-span-3">
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={calcConfirmed}
                    onChange={(e) => setCalcConfirmed(e.target.checked)}
                    className="mt-0.5 h-4 w-4"
                  />
                  <span>{t("business.calcConfirmCheckbox")}</span>
                </label>
              </div>
              <div className="sm:col-span-3">
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={!calcConfirmed || calculatingProfile || !isPeriodSynced}
                  data-testid="calculate-pl-business-btn"
                >
                  {calculatingProfile
                    ? t("business.calcRunning")
                    : t("business.calcSubmit")}
                </Button>
              </div>
            </form>

            {calcSummary ? (
              <div className="space-y-1 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3 text-xs">
                <p className="font-semibold">
                  {t("business.sourcesTitle")}: {calcSummary.version}
                </p>
                {calcSummary.fallbackToManual ? (
                  <p className="text-[var(--tr-danger)]">
                    {t("business.calcFallbackManual")}
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-4">
                    {calcSummary.taxableBaseMinor !== null ? (
                      <span>
                        {t("business.calcTaxableBase")}:{" "}
                        {formatMinorDecimal(
                          BigInt(calcSummary.taxableBaseMinor),
                          calcSummary.currency,
                        )}{" "}
                        {calcSummary.currency}
                      </span>
                    ) : null}
                    {calcSummary.vatCarryForwardMinor !== null ? (
                      <span>
                        {t("business.calcVatCarryForward")}:{" "}
                        {formatMinorDecimal(
                          BigInt(calcSummary.vatCarryForwardMinor),
                          calcSummary.currency,
                        )}{" "}
                        {calcSummary.currency}
                      </span>
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}
        </TabsContent>

        <TabsContent value="costs" className="mt-4 space-y-5">
      <Card data-testid="business-cost-allocation-card">
        <CardHeader>
          <CardTitle>{t("business.costAllocTitle")}</CardTitle>
          <CardDescription>{t("business.costAllocDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form
            onSubmit={(e) => {
              void handleCreateCostAllocation(e);
            }}
            className="grid gap-3 sm:grid-cols-3"
            data-testid="business-cost-allocation-form"
          >
            <div className="space-y-1">
              <label htmlFor="cost-tx-select" className={LABEL_CLASS}>
                {t("business.costAllocTxLabel")}
              </label>
              <select
                id="cost-tx-select"
                className={INPUT_CLASS}
                value={costTxId}
                onChange={(e) => setCostTxId(e.target.value)}
                required
              >
                <option value="">—</option>
                {outflowTransactions.map((tx) => (
                  <option key={tx.id} value={tx.id}>
                    {tx.bookedOn} · {tx.payee} · {formatMinorDecimal(BigInt(tx.amountMinor), tx.currency)} {tx.currency}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="cost-doc-select" className={LABEL_CLASS}>
                {t("business.costAllocDocLabel")}
              </label>
              <select
                id="cost-doc-select"
                className={INPUT_CLASS}
                value={costDocId}
                onChange={(e) => setCostDocId(e.target.value)}
              >
                <option value="">—</option>
                {confirmedPurchaseInvoices.map((inv) => (
                  <option key={inv.documentId} value={inv.documentId}>
                    {inv.invoiceNumber ?? inv.originalFilename ?? inv.documentId}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="cost-profile-select" className={LABEL_CLASS}>
                {t("business.costAllocProfileLabel")}
              </label>
              <select
                id="cost-profile-select"
                className={INPUT_CLASS}
                value={costProfileMode}
                onChange={(e) => {
                  const nextMode = e.target.value as
                    | "pl_vehicle_mixed_50_75"
                    | "manual";
                  setCostProfileMode(nextMode);
                  if (nextMode === "manual") {
                    setCostAssetId("");
                  }
                }}
              >
                <option value="pl_vehicle_mixed_50_75">
                  {t("business.costAllocProfileMixed")}
                </option>
                <option value="manual">{t("business.costAllocProfileManual")}</option>
              </select>
            </div>
            {costProfileMode === "pl_vehicle_mixed_50_75" ? (
              <>
                {vehiclesModuleDisabled ? (
                  <div
                    role="status"
                    data-testid="business-vehicles-module-disabled"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5 text-xs sm:col-span-3"
                  >
                    <span>{t("business.vehiclesModuleDisabledNotice")}</span>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={onOpenSetup}
                    >
                      {t("business.openSetup")}
                    </Button>
                  </div>
                ) : null}
                <div className="space-y-1">
                  <label htmlFor="cost-asset-select" className={LABEL_CLASS}>
                    {t("business.costAllocAssetLabel")}
                  </label>
                  <select
                    id="cost-asset-select"
                    className={INPUT_CLASS}
                    value={costAssetId}
                    onChange={(e) => setCostAssetId(e.target.value)}
                    disabled={vehiclesModuleDisabled}
                    required
                  >
                    <option value="">—</option>
                    {vehicles.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label htmlFor="cost-ownership-select" className={LABEL_CLASS}>
                    {t("business.costAllocOwnershipLabel")}
                  </label>
                  <select
                    id="cost-ownership-select"
                    className={INPUT_CLASS}
                    value={costVehicleOwnership}
                    onChange={(e) =>
                      setCostVehicleOwnership(
                        e.target.value as
                          | "business_asset_mixed"
                          | "exclusive_business_vat26"
                          | "private_vehicle"
                          | "leasing_agreement",
                      )
                    }
                  >
                    <option value="business_asset_mixed">
                      {t("business.costOptions.ownership.business_asset_mixed")}
                    </option>
                    <option value="exclusive_business_vat26">
                      {t("business.costOptions.ownership.exclusive_business_vat26")}
                    </option>
                    <option value="private_vehicle">
                      {t("business.costOptions.ownership.private_vehicle")}
                    </option>
                    <option value="leasing_agreement">
                      {t("business.costOptions.ownership.leasing_agreement")}
                    </option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label htmlFor="cost-kind-select" className={LABEL_CLASS}>
                    {t("business.costAllocExpenseKindLabel")}
                  </label>
                  <select
                    id="cost-kind-select"
                    className={INPUT_CLASS}
                    value={costExpenseKind}
                    onChange={(e) =>
                      setCostExpenseKind(
                        e.target.value as
                          | "operating"
                          | "purchase"
                          | "leasing"
                          | "insurance"
                          | "other",
                      )
                    }
                  >
                    <option value="operating">
                      {t("business.costOptions.expenseKind.operating")}
                    </option>
                    <option value="purchase">
                      {t("business.costOptions.expenseKind.purchase")}
                    </option>
                    <option value="leasing">
                      {t("business.costOptions.expenseKind.leasing")}
                    </option>
                    <option value="insurance">
                      {t("business.costOptions.expenseKind.insurance")}
                    </option>
                    <option value="other">
                      {t("business.costOptions.expenseKind.other")}
                    </option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label htmlFor="cost-vat-status-select" className={LABEL_CLASS}>
                    {t("business.costAllocVatStatusLabel")}
                  </label>
                  <select
                    id="cost-vat-status-select"
                    className={INPUT_CLASS}
                    value={costVatStatus}
                    onChange={(e) =>
                      setCostVatStatus(
                        e.target.value as "active_vat" | "exempt" | "unknown",
                      )
                    }
                  >
                    <option value="active_vat">
                      {t("business.costOptions.vatStatus.active_vat")}
                    </option>
                    <option value="exempt">
                      {t("business.costOptions.vatStatus.exempt")}
                    </option>
                    <option value="unknown">
                      {t("business.costOptions.vatStatus.unknown")}
                    </option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label htmlFor="cost-pit-form-select" className={LABEL_CLASS}>
                    {t("business.costAllocPitFormLabel")}
                  </label>
                  <select
                    id="cost-pit-form-select"
                    className={INPUT_CLASS}
                    value={costPitForm}
                    onChange={(e) =>
                      setCostPitForm(
                        e.target.value as "skala" | "liniowy" | "ryczalt" | "other",
                      )
                    }
                  >
                    <option value="liniowy">
                      {t("business.costOptions.pitForm.liniowy")}
                    </option>
                    <option value="skala">
                      {t("business.costOptions.pitForm.skala")}
                    </option>
                    <option value="ryczalt">
                      {t("business.costOptions.pitForm.ryczalt")}
                    </option>
                    <option value="other">
                      {t("business.costOptions.pitForm.other")}
                    </option>
                  </select>
                </div>
              </>
            ) : (
              <>
                <div className="space-y-1">
                  <label htmlFor="cost-ded-vat-input" className={LABEL_CLASS}>
                    {t("business.costAllocDedVatLabel")}
                  </label>
                  <input
                    id="cost-ded-vat-input"
                    className={INPUT_CLASS}
                    value={costDedVat}
                    onChange={(e) => setCostDedVat(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="cost-kup-input" className={LABEL_CLASS}>
                    {t("business.costAllocKupLabel")}
                  </label>
                  <input
                    id="cost-kup-input"
                    className={INPUT_CLASS}
                    value={costKup}
                    onChange={(e) => setCostKup(e.target.value)}
                  />
                </div>
              </>
            )}
            <div className="space-y-1">
              <label htmlFor="cost-net-input" className={LABEL_CLASS}>
                {t("business.costAllocNetLabel")}{" "}
                {selectedCostTx ? `(${selectedCostTx.currency})` : ""}
              </label>
              <input
                id="cost-net-input"
                className={INPUT_CLASS}
                value={costNet}
                onChange={(e) => setCostNet(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="cost-vat-input" className={LABEL_CLASS}>
                {t("business.costAllocVatLabel")}{" "}
                {selectedCostTx ? `(${selectedCostTx.currency})` : ""}
              </label>
              <input
                id="cost-vat-input"
                className={INPUT_CLASS}
                value={costVat}
                onChange={(e) => setCostVat(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="cost-center-input" className={LABEL_CLASS}>
                {t("business.costAllocCostCenterLabel")}
              </label>
              <input
                id="cost-center-input"
                className={INPUT_CLASS}
                value={costCenter}
                onChange={(e) => setCostCenter(e.target.value)}
                maxLength={64}
              />
            </div>
            <div className="sm:col-span-3">
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={costConfirmed}
                  onChange={(e) => setCostConfirmed(e.target.checked)}
                  className="mt-0.5 h-4 w-4"
                />
                <span>{t("business.costAllocConfirm")}</span>
              </label>
            </div>
            <div className="sm:col-span-3">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={
                  !selectedCostTx ||
                  !costConfirmed ||
                  savingCost ||
                  (costProfileMode === "pl_vehicle_mixed_50_75" &&
                    (vehiclesModuleDisabled || !costAssetId))
                }
                data-testid="submit-business-cost-btn"
              >
                {t("business.costAllocSubmit")}
              </Button>
            </div>
          </form>

          {costSummary ? (
            <div className="grid gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3 text-xs sm:grid-cols-3">
              <div>
                <p className="tr-muted">{t("business.vehicleCashflowLabel")}</p>
                <p className="font-mono font-semibold">
                  {formatMinorDecimal(BigInt(costSummary.cashflowMinor), costSummary.currency)}{" "}
                  {costSummary.currency}
                </p>
              </div>
              <div>
                <p className="tr-muted">{t("business.vehicleTaxLabel")}</p>
                <p className="font-mono font-semibold">
                  VAT{" "}
                  {formatMinorDecimal(BigInt(costSummary.deductibleVatMinor), costSummary.currency)}{" "}
                  / KUP{" "}
                  {formatMinorDecimal(BigInt(costSummary.kupMinor), costSummary.currency)}{" "}
                  {costSummary.currency}
                </p>
              </div>
              <div>
                <p className="tr-muted">{t("business.vehicleEconomicAfterVatLabel")}</p>
                <p className="font-mono font-semibold">
                  {formatMinorDecimal(
                    BigInt(costSummary.economicAfterRecoveredVatMinor),
                    costSummary.currency,
                  )}{" "}
                  {costSummary.currency}
                </p>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ArrowRightLeft className="h-5 w-5 text-[var(--tr-accent)]" aria-hidden="true" />
            <span>{t("business.ownerTransfersTitle")}</span>
          </CardTitle>
          <CardDescription>{t("business.ownerTransfersDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
              <p className="tr-muted text-xs">{t("business.markedCount")}</p>
              <p className="mt-1 text-lg font-semibold" data-testid="business-owner-transfer-count">
                {detail.ownerTransferSummary.markedCount}
              </p>
            </div>
            <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
              <p className="tr-muted text-xs">{t("business.markedInflow")}</p>
              <MoneyAmount as="p" className="mt-1 text-lg font-semibold">
                {`${formatMinorDecimal(BigInt(detail.ownerTransferSummary.inflowMinor), currency)} ${currency}`}
              </MoneyAmount>
            </div>
            <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
              <p className="tr-muted text-xs">{t("business.markedOutflow")}</p>
              <MoneyAmount as="p" className="mt-1 text-lg font-semibold">
                {`${formatMinorDecimal(BigInt(detail.ownerTransferSummary.outflowMinor), currency)} ${currency}`}
              </MoneyAmount>
            </div>
          </div>

          {detail.ownerTransferSummary.byCurrency.length > 1 ? (
            <div className="flex flex-wrap gap-2 text-xs">
              {detail.ownerTransferSummary.byCurrency.map((row) => (
                <Badge key={row.currency} variant="default">
                  {row.currency}:{" "}
                  {privacyMasked
                    ? PRIVACY_MASK_TEXT
                    : `+${formatMinorDecimal(BigInt(row.inflowMinor), row.currency)} / -${formatMinorDecimal(BigInt(row.outflowMinor), row.currency)}`}{" "}
                  ({row.markedCount})
                </Badge>
              ))}
            </div>
          ) : null}

          {detail.ownerTransferSummary.unconvertedCount > 0 ? (
            <p className="tr-muted text-xs">
              {t("business.unconvertedTransfersNotice", {
                count: detail.ownerTransferSummary.unconvertedCount,
              })}
            </p>
          ) : null}

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={confirmChecked}
              onChange={(e) => setConfirmChecked(e.target.checked)}
              data-testid="owner-transfer-confirm-checkbox"
              className="mt-0.5 h-4 w-4"
            />
            <span>{t("business.confirmOwnerTransfer")}</span>
          </label>

          {transactions.length === 0 ? (
            <StatePanel
              state="empty"
              testId="business-empty-tx"
              title={t("business.emptyTitle")}
              description={t("business.emptyDescription")}
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-[var(--tr-border)]">
                    <th className="py-2 pr-3 font-semibold">{t("business.colDate")}</th>
                    <th className="py-2 pr-3 font-semibold">{t("business.colPayee")}</th>
                    <th className="py-2 pr-3 text-right font-semibold">
                      {t("business.colAmount")}
                    </th>
                    <th className="py-2 text-right font-semibold">
                      {t("business.ownerTransfersTitle")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {transactions.map((tx) => (
                    <tr
                      key={tx.id}
                      className="border-b border-[var(--tr-border)] last:border-b-0"
                    >
                      <td className="whitespace-nowrap py-2 pr-3">{tx.bookedOn}</td>
                      <td className="py-2 pr-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <span>{tx.payee || "—"}</span>
                          {tx.ownerTransfer ? (
                            <Badge variant="default">
                              {t("business.ownerTransferBadge")}
                            </Badge>
                          ) : null}
                        </div>
                      </td>
                      <td className="whitespace-nowrap py-2 pr-3 text-right font-mono">
                        <MoneyAmount>
                          {formatMinorDecimal(BigInt(tx.amountMinor), tx.currency)} {tx.currency}
                        </MoneyAmount>
                      </td>
                      <td className="whitespace-nowrap py-2 text-right">
                        <Button
                          type="button"
                          variant={tx.ownerTransfer ? "ghost" : "secondary"}
                          size="sm"
                          disabled={!confirmChecked || mutatingTxId === tx.id}
                          data-testid={`owner-transfer-toggle-${tx.id}`}
                          onClick={() => {
                            void handleToggleOwnerTransfer(tx);
                          }}
                        >
                          {tx.ownerTransfer
                            ? t("business.unmarkOwnerTransfer")
                            : t("business.markOwnerTransfer")}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
        </TabsContent>

        <TabsContent value="accountant" className="mt-4 space-y-5">
      <React.Suspense fallback={null}>
        <LazyAccountantPack defaultPeriod={periodYm} />
      </React.Suspense>
        </TabsContent>
      </Tabs>

      {/* Confirm Reducing or Zeroing Existing Saved Reserves (P0-14) */}
      <Dialog
        open={pendingReserveSave !== null}
        onOpenChange={(open) => {
          if (!open && !savingReserves) {
            setPendingReserveSave(null);
          }
        }}
      >
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="business-reserve-reduce-dialog"
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-[var(--tr-warn)]" aria-hidden="true" />
              <span>{t("business.reduceReserveDialog.title")}</span>
            </DialogTitle>
            <DialogDescription>
              {t("business.reduceReserveDialog.description", {
                period: pendingReserveSave?.submittedPeriod ?? periodYm,
              })}
            </DialogDescription>
          </DialogHeader>

          {pendingReserveSave ? (
            <ul className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs">
              {pendingReserveSave.reducedItems.map((item) => (
                <li
                  key={`amt-${item.kind}`}
                  className="flex items-center justify-between gap-2 font-mono"
                >
                  <span className="font-sans font-semibold uppercase">
                    {item.kind}
                  </span>
                  <span>
                    <MoneyAmount>
                      {`${formatMinorDecimal(item.previousMinor, pendingReserveSave.baseCurrency)} ${pendingReserveSave.baseCurrency}`}
                    </MoneyAmount>
                    {" → "}
                    <MoneyAmount className="font-semibold text-[var(--tr-danger)]">
                      {`${formatMinorDecimal(item.nextMinor, pendingReserveSave.baseCurrency)} ${pendingReserveSave.baseCurrency}`}
                    </MoneyAmount>
                  </span>
                </li>
              ))}
              {pendingReserveSave.changedDueDates.map((item) => (
                <li
                  key={`due-${item.kind}`}
                  className="flex items-center justify-between gap-2 font-mono"
                >
                  <span className="font-sans font-semibold uppercase">
                    {item.kind}
                  </span>
                  <span>
                    {t("business.reduceReserveDialog.dueDateChange", {
                      previous: item.previousDueOn,
                      next: item.nextDueOn,
                    })}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}

          <DialogFooter>
            <DialogClose asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={savingReserves}
              >
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              size="sm"
              data-testid="business-reserve-reduce-confirm"
              disabled={!pendingReserveSave || savingReserves}
              onClick={() => {
                if (pendingReserveSave) {
                  void executeSaveReserves(pendingReserveSave);
                }
              }}
            >
              {savingReserves
                ? t("business.savingReserves")
                : t("business.reduceReserveDialog.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirm Switching Period with Unsaved Edits (P0-15) */}
      <Dialog
        open={pendingPeriodSwitch !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingPeriodSwitch(null);
          }
        }}
      >
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="business-period-switch-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("business.periodSwitchDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("business.periodSwitchDialog.description", {
                from: periodYm,
                to: pendingPeriodSwitch ?? "",
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="ghost" size="sm">
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              size="sm"
              data-testid="business-period-switch-confirm"
              onClick={() => {
                if (pendingPeriodSwitch) {
                  commitPeriodSwitch(pendingPeriodSwitch);
                }
              }}
            >
              {t("business.periodSwitchDialog.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
