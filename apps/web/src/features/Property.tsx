import {
  APPRAISAL_METHODS,
  type AppraisalMethod,
  ASSET_COST_KINDS,
  type AssetCostKind,
  currencyScale,
  getRecommendedCostKindsForAsset,
  isControlledCurrency,
  LOAN_KINDS,
  LOAN_SCHEDULE_MODES,
  type LoanKind,
  type LoanScheduleMode,
  minor,
  PROPERTY_ASSET_KINDS,
  type PropertyAssetKind,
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
  Building2,
  Calculator,
  Car,
  ChevronDown,
  Landmark,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import {
  type AssignSplitGroupDraft,
  addAllocationRowToSplit,
  buildSplitAllocationPartsPayload,
  hydrateSplitAllocationGroups,
  removeAllocationRowFromSplit,
  updateAllocationRowInSplit,
} from "./assetCostSplitDraft.js";
import { extractApiErrorCode } from "./metalsChartUtils.js";
import { buildAssetRequestHeaders } from "./propertyClient.js";

const LazyEnergyLog = lazy(() => import("./EnergyLog.js"));
const LazyVehicleTco = lazy(() => import("./VehicleTco.js"));
const LazyPropertyCosts = lazy(() => import("./PropertyCosts.js"));
const LazyRental = lazy(() => import("./Rental.js"));

export interface PropertyProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly workspaceCountry?: string;
  readonly view: View;
  readonly investmentsModuleEnabled: boolean;
  readonly assetCostsEnabled?: boolean;
  readonly initialAssignTxId?: string | null;
  readonly onOpenSetup: () => void;
}

interface AssetCostPartDto {
  readonly id: string;
  readonly assetId: string;
  readonly transactionId: string;
  readonly splitId: string | null;
  readonly minor: string;
  readonly currency: string;
  readonly kind: AssetCostKind;
  readonly bookedOn: string;
  readonly payee: string;
  readonly title: string;
}

interface TransactionAssetPartsPayloadDto {
  readonly transactionId: string;
  readonly transactionRevision: string;
  readonly totalAllocatedMinor: string;
  readonly transaction: {
    readonly id: string;
    readonly scopeId: string;
    readonly bookedOn: string;
    readonly amountMinor: string;
    readonly currency: string;
    readonly payee: string;
    readonly title: string;
    readonly status: "posted" | "voided";
    readonly splits: ReadonlyArray<{
      readonly id: string;
      readonly position: number;
      readonly amountMinor: string;
      readonly note: string | null;
    }>;
  };
  readonly parts: readonly AssetCostPartDto[];
}

interface AssetCostsPayloadDto {
  readonly propertyId: string;
  readonly name: string;
  readonly assetKind: PropertyAssetKind;
  readonly currency: string;
  readonly disposedOn: string | null;
  readonly totalCostMinor: string | null;
  readonly totalsByCurrency: ReadonlyArray<{
    readonly currency: string;
    readonly totalMinor: string;
    readonly count: number;
  }>;
  readonly byKind: ReadonlyArray<{
    readonly currency: string;
    readonly kind: string;
    readonly totalMinor: string;
    readonly count: number;
  }>;
  readonly costParts: readonly AssetCostPartDto[];
  readonly evidence: {
    readonly documents: ReadonlyArray<{
      readonly id: string;
      readonly docType: string;
      readonly vendorName: string | null;
      readonly capturedOn: string | null;
    }>;
    readonly receiptItems: ReadonlyArray<{
      readonly id: string;
      readonly documentId: string;
      readonly label: string;
      readonly amountMinor: string;
    }>;
    readonly warrantyAlerts: ReadonlyArray<{
      readonly id: string;
      readonly documentId: string;
      readonly dueOn: string;
      readonly status: string;
    }>;
    readonly scheduledFlows: ReadonlyArray<{
      readonly id: string;
      readonly label: string;
      readonly startOn: string;
      readonly amountMinor: string;
      readonly currency: string;
    }>;
    readonly contracts: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly decision: string;
    }>;
    readonly projects: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly status: string;
    }>;
    readonly loans: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly currency: string;
    }>;
  };
}

interface MoneyDto {
  readonly minor: string;
  readonly currency: string;
}

interface NonNegativeRatioDto {
  readonly n: string;
  readonly d: string;
}

interface AppraisalDto {
  readonly id: string;
  readonly valuedOn: string;
  readonly value: MoneyDto;
  readonly method: AppraisalMethod;
  readonly notes: string | null;
}

interface PropertyDto {
  readonly id: string;
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly assetKind: PropertyAssetKind;
  readonly name: string;
  readonly currency: string;
  readonly acquiredOn: string;
  readonly acquisitionCost: MoneyDto;
  readonly disposedOn: string | null;
  readonly disposalProceeds: MoneyDto | null;
  readonly notes: string | null;
  readonly archivedAt: string | null;
  readonly latestAppraisal: AppraisalDto | null;
  readonly appraisals: readonly AppraisalDto[];
  readonly currentValue: MoneyDto;
  readonly currentValueInBase: MoneyDto | null;
  readonly gainLoss: MoneyDto;
  readonly linkedLoansCount: number;
  readonly linkedDebtInBase: MoneyDto | null;
  readonly equityInBase: MoneyDto | null;
  readonly fxMissing: boolean;
}

interface LoanActualInstallmentDto {
  readonly id: string;
  readonly paidOn: string;
  readonly openingBalance: MoneyDto;
  readonly principal: MoneyDto;
  readonly interest: MoneyDto;
  readonly extra: MoneyDto;
  readonly total: MoneyDto;
  readonly outstanding: MoneyDto;
  readonly annualRateBps: number;
  readonly notes: string | null;
}

interface LoanForecastInstallmentDto {
  readonly month: number;
  readonly openingBalance: MoneyDto;
  readonly interest: MoneyDto;
  readonly principal: MoneyDto;
  readonly extra: MoneyDto;
  readonly payment: MoneyDto;
  readonly outstanding: MoneyDto;
  readonly rate: NonNegativeRatioDto;
}

interface LoanActualTotalsDto {
  readonly count: number;
  readonly principalPaid: MoneyDto;
  readonly interestPaid: MoneyDto;
  readonly extraPaid: MoneyDto;
  readonly totalPaid: MoneyDto;
}

interface LoanDto {
  readonly id: string;
  readonly visibility: Visibility;
  readonly propertyId: string | null;
  readonly name: string;
  readonly lender: string | null;
  readonly loanKind: LoanKind;
  readonly currency: string;
  readonly principal: MoneyDto;
  readonly currentBalance: MoneyDto;
  readonly currentBalanceInBase: MoneyDto | null;
  readonly fxMissing: boolean;
  readonly annualRateBps: number;
  readonly termMonths: number;
  readonly remainingMonths: number;
  readonly prepaymentMode: LoanScheduleMode;
  readonly scheduledPayment: MoneyDto;
  readonly startedOn: string;
  readonly notes: string | null;
  readonly closedAt: string | null;
  readonly archivedAt: string | null;
  readonly actualTotals: LoanActualTotalsDto;
  readonly actualInstallments: readonly LoanActualInstallmentDto[];
  readonly forecastSchedule: readonly LoanForecastInstallmentDto[];
  readonly forecastTotalInterest: MoneyDto;
  readonly forecastTotalPayment: MoneyDto;
  readonly forecastMonths: number;
}

interface DebtPayoffDebtTimelineDto {
  readonly loanId: string;
  readonly name: string;
  readonly currency: string;
  readonly initialBalance: MoneyDto;
  readonly annualRateBps: number;
  readonly minPayment: MoneyDto;
  readonly payoffMonth: number;
  readonly debtFreeDate: string | null;
  readonly totalInterest: MoneyDto;
  readonly totalPrincipal: MoneyDto;
  readonly totalExtra: MoneyDto;
  readonly totalPaid: MoneyDto;
}

interface DebtPayoffStrategyPlanDto {
  readonly strategy: "avalanche" | "snowball";
  readonly months: number;
  readonly monthsSaved: number;
  readonly debtFreeDate: string | null;
  readonly totalInterest: MoneyDto;
  readonly interestSaved: MoneyDto;
  readonly totalPrincipal: MoneyDto;
  readonly totalPaid: MoneyDto;
  readonly timeline: readonly DebtPayoffDebtTimelineDto[];
}

interface DebtPayoffComparisonDto {
  readonly baseCurrency: string;
  readonly asOf: string;
  readonly extraMonthly: MoneyDto;
  readonly activeDebtCount: number;
  readonly excludedLoanIds: readonly string[];
  readonly baselineMonths: number;
  readonly baselineDebtFreeDate: string | null;
  readonly baselineTotalInterest: MoneyDto;
  readonly recommendedStrategy: "avalanche" | "snowball";
  readonly interestDelta: MoneyDto;
  readonly monthsDelta: number;
  readonly avalanche: DebtPayoffStrategyPlanDto;
  readonly snowball: DebtPayoffStrategyPlanDto;
}

interface AssetsOverviewResponseDto {
  readonly summary: {
    readonly baseCurrency: string;
    readonly totalPropertyValueInBase: MoneyDto;
    readonly totalDebtInBase: MoneyDto;
    readonly netPropertyEquityInBase: MoneyDto;
    readonly activePropertiesCount: number;
    readonly disposedPropertiesCount: number;
    readonly activeLoansCount: number;
    readonly closedLoansCount: number;
    readonly fxMissingCount: number;
  };
  readonly properties: readonly PropertyDto[];
  readonly loans: readonly LoanDto[];
  readonly debtPayoff: DebtPayoffComparisonDto;
}

class AssetApiError extends Error {
  readonly code: string | undefined;
  readonly status: number;

  constructor(code: string | undefined, status: number) {
    super(code ?? `HTTP_${status}`);
    this.code = code;
    this.status = status;
  }
}

const CONTROL_INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

const CURRENCIES = ["PLN", "EUR", "USD", "GBP", "CHF"] as const;

function todayIsoDay(): string {
  return new Date().toISOString().slice(0, 10);
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
  });
  if (!res.ok) throw new AssetApiError("CSRF_FETCH_FAILED", res.status);
  const body = (await res.json()) as { csrfToken?: string };
  if (typeof body.csrfToken !== "string" || body.csrfToken.length === 0) {
    throw new AssetApiError("CSRF_FETCH_FAILED", 500);
  }
  return body.csrfToken;
}

export async function requestAssetApi<T>(
  url: string,
  options?: {
    readonly method?: "GET" | "POST" | "PUT" | "PATCH";
    readonly idempotencyPrefix?: string;
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  },
): Promise<T> {
  const method = options?.method ?? "GET";
  const headers = await buildAssetRequestHeaders({
    method,
    ...(options?.idempotencyPrefix !== undefined
      ? { idempotencyPrefix: options.idempotencyPrefix }
      : {}),
    getCsrfToken: fetchCsrfToken,
  });
  const res = await fetch(url, {
    method,
    credentials: "include",
    cache: "no-store",
    headers,
    ...(options?.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    throw new AssetApiError(extractApiErrorCode(parsed), res.status);
  }
  return parsed as T;
}

function formatMoneyDto(money: MoneyDto, fmtLocale: string): string {
  return formatMoney(
    { minor: BigInt(money.minor), currency: money.currency },
    fmtLocale,
  );
}

function minorBigIntToInputText(minorVal: bigint, currency: string): string {
  const scale = isControlledCurrency(currency) ? currencyScale(currency) : 2;
  if (scale === 0) return minorVal.toString(10);
  const factor = 10n ** BigInt(scale);
  const whole = minorVal / factor;
  const frac = (minorVal % factor).toString(10).padStart(scale, "0");
  return `${whole.toString(10)}.${frac}`;
}

function parsePercentToBps(input: string): number {
  const trimmed = input.trim().replace(",", ".");
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(trimmed);
  if (!match) {
    throw new Error("INVALID_RATE");
  }
  const whole = Number(match[1]);
  const frac = Number((match[2] ?? "").padEnd(2, "0"));
  const bps = whole * 100 + frac;
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 100_000) {
    throw new Error("INVALID_RATE");
  }
  return bps;
}

function formatBpsPercent(bps: number): string {
  return `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
}

function parseDecimalToMinorString(input: string, currency: string): string {
  const trimmed = input.trim().replace(",", ".");
  if (!trimmed) {
    throw new Error("INVALID_AMOUNT");
  }
  return minor(trimmed, currency).toString(10);
}

function resolveErrorKey(err: unknown): string {
  if (err instanceof AssetApiError) {
    if (err.code === "MODULE_DISABLED") return "property.errors.moduleDisabled";
    if (err.code === "CARD_SECRET_FORBIDDEN") {
      return "property.errors.cardSecretForbidden";
    }
    if (err.code === "NOT_FOUND" || err.status === 404) {
      return "property.errors.notFound";
    }
    if (err.code === "FORBIDDEN" || err.status === 403) {
      return "property.errors.forbidden";
    }
    if (err.status === 409) return "property.errors.conflict";
    if (err.status === 400 || err.status === 422) {
      return "property.errors.invalidInput";
    }
  }
  return "property.errors.generic";
}

export function Property({
  locale,
  baseCurrency,
  workspaceCountry,
  view,
  investmentsModuleEnabled,
  assetCostsEnabled = false,
  initialAssignTxId = null,
  onOpenSetup,
}: PropertyProps) {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [overview, setOverview] = useState<AssetsOverviewResponseDto | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Lazy per-asset ledger costs & linked evidence state (M3v2-27)
  const [expandedAssetIds, setExpandedAssetIds] = useState<
    Record<string, boolean>
  >({});
  const [assetCostsById, setAssetCostsById] = useState<
    Record<string, AssetCostsPayloadDto>
  >({});
  const [assetCostsLoadingById, setAssetCostsLoadingById] = useState<
    Record<string, boolean>
  >({});
  const [assetCostsErrorById, setAssetCostsErrorById] = useState<
    Record<string, string | null>
  >({});

  // Deep-link ?assignTx=<uuid> transaction/split allocation state (M3v2-27)
  const [assignTxId, setAssignTxId] = useState<string | null>(() => {
    if (initialAssignTxId && initialAssignTxId.trim().length > 0) {
      return initialAssignTxId.trim();
    }
    if (typeof window === "undefined") return null;
    const raw = new URLSearchParams(window.location.search).get("assignTx");
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  });
  const [assignTxData, setAssignTxData] =
    useState<TransactionAssetPartsPayloadDto | null>(null);
  const [assignLoading, setAssignLoading] = useState<boolean>(false);
  const [assignLoadError, setAssignLoadError] = useState<string | null>(null);
  const [assignMode, setAssignMode] = useState<"whole" | "splits">("whole");
  const [assignWholeAssetId, setAssignWholeAssetId] = useState<string>("");
  const [assignWholeKind, setAssignWholeKind] = useState<AssetCostKind>("other");
  const [assignWholeAmount, setAssignWholeAmount] = useState<string>("");
  const [assignSplitGroups, setAssignSplitGroups] = useState<
    readonly AssignSplitGroupDraft[]
  >([]);
  const [assignSaving, setAssignSaving] = useState<boolean>(false);
  const [assignError, setAssignError] = useState<string | null>(null);
  const [assignFeedback, setAssignFeedback] = useState<string | null>(null);
  const [tcoRefreshSeqByAsset, setTcoRefreshSeqByAsset] = useState<
    Record<string, number>
  >({});

  const bumpVehicleTcoRefresh = useCallback((propertyId: string) => {
    setTcoRefreshSeqByAsset((prev) => ({
      ...prev,
      [propertyId]: (prev[propertyId] ?? 0) + 1,
    }));
  }, []);

  useEffect(() => {
    if (initialAssignTxId && initialAssignTxId.trim().length > 0) {
      setAssignTxId(initialAssignTxId.trim());
    }
  }, [initialAssignTxId]);

  useEffect(() => {
    if (assetCostsEnabled) {
      void ensureNamespacesLoaded(["assetCosts"]);
    }
  }, [assetCostsEnabled]);

  const hydrateAssignForm = useCallback(
    (payload: TransactionAssetPartsPayloadDto) => {
      const tx = payload.transaction;
      const absTxMinor =
        BigInt(tx.amountMinor) < 0n
          ? -BigInt(tx.amountMinor)
          : BigInt(tx.amountMinor);
      const expenseSplits = tx.splits.filter(
        (sp) => BigInt(sp.amountMinor) < 0n,
      );
      const existingSplitParts = payload.parts.filter(
        (p) => p.splitId !== null,
      );
      const existingWholePart =
        payload.parts.find((p) => p.splitId === null) ?? null;

      if (expenseSplits.length > 0 && !existingWholePart) {
        setAssignMode("splits");
      } else if (existingSplitParts.length > 0) {
        setAssignMode("splits");
      } else {
        setAssignMode("whole");
      }

      setAssignWholeAssetId(existingWholePart?.assetId ?? "");
      setAssignWholeKind(existingWholePart?.kind ?? "other");
      setAssignWholeAmount(
        minorBigIntToInputText(
          existingWholePart ? BigInt(existingWholePart.minor) : absTxMinor,
          tx.currency,
        ),
      );

      setAssignSplitGroups(
        hydrateSplitAllocationGroups(tx.splits, existingSplitParts, tx.currency),
      );
    },
    [],
  );

  useEffect(() => {
    if (!assignTxId || !assetCostsEnabled || !investmentsModuleEnabled) {
      setAssignTxData(null);
      setAssignLoadError(null);
      return;
    }
    const ac = new AbortController();
    setAssignTxData(null);
    setAssignLoading(true);
    setAssignLoadError(null);
    setAssignError(null);
    setAssignFeedback(null);
    const qs = new URLSearchParams({ view }).toString();
    void requestAssetApi<TransactionAssetPartsPayloadDto>(
      `/api/v1/transactions/${encodeURIComponent(assignTxId)}/asset-parts?${qs}`,
      { signal: ac.signal },
    )
      .then((data) => {
        setAssignTxData(data);
        hydrateAssignForm(data);
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted) return;
        setAssignTxData(null);
        setAssignLoadError(
          err instanceof AssetApiError
            ? t(resolveErrorKey(err))
            : t("assetCosts.assign.loadError"),
        );
      })
      .finally(() => {
        if (!ac.signal.aborted) {
          setAssignLoading(false);
        }
      });
    return () => ac.abort();
  }, [
    assignTxId,
    assetCostsEnabled,
    investmentsModuleEnabled,
    hydrateAssignForm,
    t,
    view,
  ]);

  const dismissAssignPanel = useCallback(() => {
    setAssignTxId(null);
    setAssignTxData(null);
    setAssignError(null);
    setAssignFeedback(null);
    if (typeof window !== "undefined") {
      window.history.replaceState({}, "", "/property");
    }
  }, []);

  const fetchAssetCostsForProperty = useCallback(
    async (propertyId: string) => {
      setAssetCostsLoadingById((prev) => ({ ...prev, [propertyId]: true }));
      setAssetCostsErrorById((prev) => ({ ...prev, [propertyId]: null }));
      try {
        const res = await fetch(
          `/api/v1/assets/properties/${encodeURIComponent(propertyId)}/costs`,
          { credentials: "include", cache: "no-store" },
        );
        if (!res.ok) {
          throw new Error("LOAD_FAILED");
        }
        const data = (await res.json()) as AssetCostsPayloadDto;
        setAssetCostsById((prev) => ({ ...prev, [propertyId]: data }));
      } catch {
        setAssetCostsErrorById((prev) => ({
          ...prev,
          [propertyId]: t("assetCosts.card.loadError"),
        }));
      } finally {
        setAssetCostsLoadingById((prev) => ({ ...prev, [propertyId]: false }));
      }
    },
    [t],
  );

  const submitAssignParts = useCallback(
    async (unlinkAll: boolean) => {
      if (!assignTxData) return;
      setAssignSaving(true);
      setAssignError(null);
      setAssignFeedback(null);
      try {
        const txCur = assignTxData.transaction.currency;
        const parts: Array<{
          assetId: string;
          splitId: string | null;
          minor: string;
          kind: AssetCostKind;
        }> = [];
        if (!unlinkAll) {
          if (assignMode === "whole") {
            if (assignWholeAssetId) {
              parts.push({
                assetId: assignWholeAssetId,
                splitId: null,
                minor: parseDecimalToMinorString(assignWholeAmount, txCur),
                kind: assignWholeKind,
              });
            }
          } else {
            parts.push(
              ...buildSplitAllocationPartsPayload(assignSplitGroups, txCur),
            );
          }
        }
        const updated = await requestAssetApi<TransactionAssetPartsPayloadDto>(
          `/api/v1/transactions/${encodeURIComponent(assignTxData.transactionId)}/asset-parts`,
          {
            method: "PUT",
            idempotencyPrefix: unlinkAll ? "asset-unlink" : "asset-assign",
            body: {
              revision: assignTxData.transactionRevision,
              parts,
            },
          },
        );
        setAssignTxData(updated);
        hydrateAssignForm(updated);
        setAssetCostsById({});
        const openIds = Object.entries(expandedAssetIds)
          .filter(([, isOpen]) => Boolean(isOpen))
          .map(([id]) => id);
        for (const propId of openIds) {
          void fetchAssetCostsForProperty(propId);
          bumpVehicleTcoRefresh(propId);
        }
        setAssignFeedback(t("assetCosts.assign.saved"));
      } catch (err) {
        setAssignError(
          err instanceof AssetApiError
            ? t(resolveErrorKey(err))
            : t("assetCosts.assign.saveError"),
        );
      } finally {
        setAssignSaving(false);
      }
    },
    [
      assignMode,
      assignSplitGroups,
      assignTxData,
      assignWholeAmount,
      assignWholeAssetId,
      assignWholeKind,
      bumpVehicleTcoRefresh,
      expandedAssetIds,
      fetchAssetCostsForProperty,
      hydrateAssignForm,
      t,
    ],
  );

  const toggleAssetCostsPanel = useCallback(
    async (propertyId: string) => {
      const nextOpen = !expandedAssetIds[propertyId];
      setExpandedAssetIds((prev) => ({ ...prev, [propertyId]: nextOpen }));
      if (nextOpen) {
        const target = overview?.properties.find((p) => p.id === propertyId);
        if (target?.assetKind === "vehicle") {
          setTresoSubTab("vehicle_tco");
        } else if (target?.assetKind === "real_estate") {
          setTresoSubTab("rental");
        }
      }
      if (!nextOpen || !assetCostsEnabled || assetCostsById[propertyId]) {
        return;
      }
      await fetchAssetCostsForProperty(propertyId);
    },
    [
      assetCostsById,
      assetCostsEnabled,
      expandedAssetIds,
      fetchAssetCostsForProperty,
      overview?.properties,
    ],
  );

  const [extraMonthlyInput, setExtraMonthlyInput] = useState<string>("500.00");
  const extraMonthlyRef = useRef<string>(extraMonthlyInput);
  extraMonthlyRef.current = extraMonthlyInput;
  const [simulating, setSimulating] = useState<boolean>(false);
  const [simulatedPayoff, setSimulatedPayoff] =
    useState<DebtPayoffComparisonDto | null>(null);
  const [loanTabById, setLoanTabById] = useState<
    Record<string, "actual" | "forecast">
  >({});
  const [tresoSubTab, setTresoSubTab] = useState<
    "overview" | "actual" | "forecast" | "vehicle_tco" | "rental"
  >("overview");

  const propertySignals: readonly TresoSignalId[] =
    investmentsModuleEnabled && !loading && !loadError && overview
      ? [
          ...(overview.properties.some(
            (p) => !p.archivedAt && p.latestAppraisal === null,
          )
            ? (["property_missing_valuation"] as const)
            : []),
          ...(overview.properties.some((p) => !p.archivedAt && p.fxMissing)
            ? (["missing_valuations"] as const)
            : []),
        ]
      : [];

  useTresoScreen({
    screenId: "property",
    subTab: tresoSubTab,
    realSignals: propertySignals,
    dataState: !investmentsModuleEnabled
      ? "disabled"
      : loading
        ? "loading"
        : loadError
          ? "error"
          : "ready",
  });

  // Property dialog state
  const [propDialogOpen, setPropDialogOpen] = useState<boolean>(false);
  const [editingProp, setEditingProp] = useState<PropertyDto | null>(null);
  const [propVisibility, setPropVisibility] = useState<Visibility>("shared");
  const [propKind, setPropKind] = useState<PropertyAssetKind>("real_estate");
  const [propName, setPropName] = useState<string>("");
  const [propCurrency, setPropCurrency] = useState<string>(baseCurrency);
  const [propAcquiredOn, setPropAcquiredOn] = useState<string>(todayIsoDay);
  const [propCost, setPropCost] = useState<string>("500000.00");
  const [propDisposedOn, setPropDisposedOn] = useState<string>("");
  const [propProceeds, setPropProceeds] = useState<string>("");
  const [propNotes, setPropNotes] = useState<string>("");
  const [savingProp, setSavingProp] = useState<boolean>(false);
  const [propFormError, setPropFormError] = useState<string | null>(null);

  // Appraisal dialog state
  const [appraisalTarget, setAppraisalTarget] = useState<PropertyDto | null>(null);
  const [appraisalDay, setAppraisalDay] = useState<string>(todayIsoDay);
  const [appraisalValue, setAppraisalValue] = useState<string>("");
  const [appraisalMethod, setAppraisalMethod] =
    useState<AppraisalMethod>("appraisal");
  const [appraisalNotes, setAppraisalNotes] = useState<string>("");
  const [savingAppraisal, setSavingAppraisal] = useState<boolean>(false);
  const [appraisalError, setAppraisalError] = useState<string | null>(null);

  // Loan create/edit dialog state
  const [loanDialogOpen, setLoanDialogOpen] = useState<boolean>(false);
  const [editingLoan, setEditingLoan] = useState<LoanDto | null>(null);
  const [loanVisibility, setLoanVisibility] = useState<Visibility>("shared");
  const [loanPropertyId, setLoanPropertyId] = useState<string>("none");
  const [loanName, setLoanName] = useState<string>("");
  const [loanLender, setLoanLender] = useState<string>("");
  const [loanKind, setLoanKind] = useState<LoanKind>("mortgage");
  const [loanCurrency, setLoanCurrency] = useState<string>(baseCurrency);
  const [loanPrincipal, setLoanPrincipal] = useState<string>("300000.00");
  const [loanRatePct, setLoanRatePct] = useState<string>("7.25");
  const [loanTermMonths, setLoanTermMonths] = useState<string>("240");
  const [loanRemainingMonths, setLoanRemainingMonths] = useState<string>("240");
  const [loanMode, setLoanMode] = useState<LoanScheduleMode>("shorten");
  const [loanStartedOn, setLoanStartedOn] = useState<string>(todayIsoDay);
  const [loanNotes, setLoanNotes] = useState<string>("");
  const [savingLoan, setSavingLoan] = useState<boolean>(false);
  const [loanFormError, setLoanFormError] = useState<string | null>(null);

  // Installment dialog state
  const [paymentTarget, setPaymentTarget] = useState<LoanDto | null>(null);
  const [payDay, setPayDay] = useState<string>(todayIsoDay);
  const [payExtra, setPayExtra] = useState<string>("0.00");
  const [payOverride, setPayOverride] = useState<string>("");
  const [payExtraOnly, setPayExtraOnly] = useState<boolean>(false);
  const [payNotes, setPayNotes] = useState<string>("");
  const [savingPay, setSavingPay] = useState<boolean>(false);
  const [payFormError, setPayFormError] = useState<string | null>(null);

  const fetchOverview = useCallback(
    async (signal?: AbortSignal) => {
      if (!investmentsModuleEnabled) return;
      setLoading(true);
      setLoadError(null);
      try {
        let extraMinorParam = "";
        try {
          extraMinorParam = parseDecimalToMinorString(
            extraMonthlyRef.current,
            baseCurrency,
          );
        } catch {
          extraMinorParam = "0";
        }
        const qs = new URLSearchParams({
          view,
          extraMonthlyMinor: extraMinorParam,
        });
        const data = await requestAssetApi<AssetsOverviewResponseDto>(
          `/api/v1/assets/overview?${qs.toString()}`,
          signal ? { signal } : undefined,
        );
        setOverview(data);
        setSimulatedPayoff(data.debtPayoff);
      } catch (err) {
        if ((err as { name?: string }).name === "AbortError") return;
        setLoadError(t(resolveErrorKey(err)));
      } finally {
        setLoading(false);
      }
    },
    [baseCurrency, investmentsModuleEnabled, t, view],
  );

  useEffect(() => {
    const ac = new AbortController();
    void fetchOverview(ac.signal);
    return () => ac.abort();
  }, [fetchOverview]);

  const handleSimulatePayoff = async () => {
    setSimulating(true);
    setActionError(null);
    try {
      const extraMinor = parseDecimalToMinorString(
        extraMonthlyInput,
        overview?.summary.baseCurrency ?? baseCurrency,
      );
      const res = await requestAssetApi<{
        readonly comparison: DebtPayoffComparisonDto;
      }>("/api/v1/assets/debt-payoff/simulate", {
        method: "POST",
        body: { view, extraMonthlyMinor: extraMinor },
      });
      setSimulatedPayoff(res.comparison);
    } catch (err) {
      setActionError(t(resolveErrorKey(err)));
    } finally {
      setSimulating(false);
    }
  };

  const openCreateProperty = () => {
    setEditingProp(null);
    setPropVisibility("shared");
    setPropKind("real_estate");
    setPropName("");
    setPropCurrency(baseCurrency);
    setPropAcquiredOn(todayIsoDay());
    setPropCost("");
    setPropDisposedOn("");
    setPropProceeds("");
    setPropNotes("");
    setPropFormError(null);
    setPropDialogOpen(true);
  };

  const openEditProperty = (prop: PropertyDto) => {
    setEditingProp(prop);
    setPropVisibility(prop.visibility);
    setPropKind(prop.assetKind);
    setPropName(prop.name);
    setPropCurrency(prop.currency);
    setPropAcquiredOn(prop.acquiredOn);
    setPropCost(
      minorBigIntToInputText(BigInt(prop.acquisitionCost.minor), prop.currency),
    );
    setPropDisposedOn(prop.disposedOn ?? "");
    setPropProceeds(
      prop.disposalProceeds
        ? minorBigIntToInputText(
            BigInt(prop.disposalProceeds.minor),
            prop.currency,
          )
        : "",
    );
    setPropNotes(prop.notes ?? "");
    setPropFormError(null);
    setPropDialogOpen(true);
  };

  const handleSaveProperty = async () => {
    setSavingProp(true);
    setPropFormError(null);
    try {
      const costMinor = parseDecimalToMinorString(propCost, propCurrency);
      const disposedOn = propDisposedOn.trim() || null;
      const disposalProceedsMinor = propProceeds.trim()
        ? parseDecimalToMinorString(propProceeds, propCurrency)
        : null;
      if (editingProp) {
        await requestAssetApi(`/api/v1/assets/properties/${editingProp.id}`, {
          method: "PATCH",
          idempotencyPrefix: "prop-upd",
          body: {
            assetKind: propKind,
            name: propName.trim(),
            acquiredOn: propAcquiredOn,
            acquisitionCostMinor: costMinor,
            disposedOn,
            disposalProceedsMinor,
            notes: propNotes.trim() || null,
          },
        });
      } else {
        await requestAssetApi("/api/v1/assets/properties", {
          method: "POST",
          idempotencyPrefix: "prop-new",
          body: {
            visibility: propVisibility,
            assetKind: propKind,
            name: propName.trim(),
            currency: propCurrency,
            acquiredOn: propAcquiredOn,
            acquisitionCostMinor: costMinor,
            ...(disposedOn ? { disposedOn } : {}),
            ...(disposalProceedsMinor ? { disposalProceedsMinor } : {}),
            ...(propNotes.trim() ? { notes: propNotes.trim() } : {}),
          },
        });
      }
      setPropDialogOpen(false);
      await fetchOverview();
    } catch (err) {
      setPropFormError(
        err instanceof AssetApiError
          ? t(resolveErrorKey(err))
          : t("property.errors.invalidInput"),
      );
    } finally {
      setSavingProp(false);
    }
  };

  const openAppraisalDialog = (prop: PropertyDto) => {
    setAppraisalTarget(prop);
    setAppraisalDay(todayIsoDay());
    setAppraisalValue(
      minorBigIntToInputText(BigInt(prop.currentValue.minor), prop.currency),
    );
    setAppraisalMethod("appraisal");
    setAppraisalNotes("");
    setAppraisalError(null);
  };

  const handleSaveAppraisal = async () => {
    if (!appraisalTarget) return;
    setSavingAppraisal(true);
    setAppraisalError(null);
    try {
      const valMinor = parseDecimalToMinorString(
        appraisalValue,
        appraisalTarget.currency,
      );
      await requestAssetApi(
        `/api/v1/assets/properties/${appraisalTarget.id}/appraisals`,
        {
          method: "POST",
          idempotencyPrefix: "prop-appr",
          body: {
            valuedOn: appraisalDay,
            valueMinor: valMinor,
            method: appraisalMethod,
            ...(appraisalNotes.trim() ? { notes: appraisalNotes.trim() } : {}),
          },
        },
      );
      setAppraisalTarget(null);
      await fetchOverview();
    } catch (err) {
      setAppraisalError(
        err instanceof AssetApiError
          ? t(resolveErrorKey(err))
          : t("property.errors.invalidInput"),
      );
    } finally {
      setSavingAppraisal(false);
    }
  };

  const openCreateLoan = () => {
    setEditingLoan(null);
    setLoanVisibility("shared");
    setLoanPropertyId("none");
    setLoanName("");
    setLoanLender("");
    setLoanKind("mortgage");
    setLoanCurrency(baseCurrency);
    setLoanPrincipal("");
    setLoanRatePct("6.50");
    setLoanTermMonths("240");
    setLoanRemainingMonths("240");
    setLoanMode("shorten");
    setLoanStartedOn(todayIsoDay());
    setLoanNotes("");
    setLoanFormError(null);
    setLoanDialogOpen(true);
  };

  const openEditLoan = (loan: LoanDto) => {
    setEditingLoan(loan);
    setLoanVisibility(loan.visibility);
    setLoanPropertyId(loan.propertyId ?? "none");
    setLoanName(loan.name);
    setLoanLender(loan.lender ?? "");
    setLoanKind(loan.loanKind);
    setLoanCurrency(loan.currency);
    setLoanPrincipal(
      minorBigIntToInputText(BigInt(loan.principal.minor), loan.currency),
    );
    setLoanRatePct((loan.annualRateBps / 100).toFixed(2).replace(/\.?0+$/, ""));
    setLoanTermMonths(String(loan.termMonths));
    setLoanRemainingMonths(String(loan.remainingMonths));
    setLoanMode(loan.prepaymentMode);
    setLoanStartedOn(loan.startedOn);
    setLoanNotes(loan.notes ?? "");
    setLoanFormError(null);
    setLoanDialogOpen(true);
  };

  const handleSaveLoan = async () => {
    setSavingLoan(true);
    setLoanFormError(null);
    try {
      const bps = parsePercentToBps(loanRatePct);
      const propertyId = loanPropertyId === "none" ? null : loanPropertyId;
      if (editingLoan) {
        const remaining = Number(loanRemainingMonths);
        await requestAssetApi(`/api/v1/assets/loans/${editingLoan.id}`, {
          method: "PATCH",
          idempotencyPrefix: "loan-upd",
          body: {
            propertyId,
            name: loanName.trim(),
            lender: loanLender.trim() || null,
            loanKind,
            annualRateBps: bps,
            remainingMonths: remaining,
            prepaymentMode: loanMode,
            notes: loanNotes.trim() || null,
          },
        });
      } else {
        const principalMinor = parseDecimalToMinorString(
          loanPrincipal,
          loanCurrency,
        );
        const term = Number(loanTermMonths);
        await requestAssetApi("/api/v1/assets/loans", {
          method: "POST",
          idempotencyPrefix: "loan-new",
          body: {
            visibility: loanVisibility,
            ...(propertyId ? { propertyId } : {}),
            name: loanName.trim(),
            ...(loanLender.trim() ? { lender: loanLender.trim() } : {}),
            loanKind,
            currency: loanCurrency,
            principalMinor,
            annualRateBps: bps,
            termMonths: term,
            prepaymentMode: loanMode,
            startedOn: loanStartedOn,
            ...(loanNotes.trim() ? { notes: loanNotes.trim() } : {}),
          },
        });
      }
      setLoanDialogOpen(false);
      await fetchOverview();
    } catch (err) {
      setLoanFormError(
        err instanceof AssetApiError
          ? t(resolveErrorKey(err))
          : t("property.errors.invalidInput"),
      );
    } finally {
      setSavingLoan(false);
    }
  };

  const openPaymentDialog = (loan: LoanDto) => {
    setPaymentTarget(loan);
    setPayDay(todayIsoDay());
    setPayExtra("0.00");
    setPayOverride("");
    setPayExtraOnly(false);
    setPayNotes("");
    setPayFormError(null);
  };

  const handleSavePayment = async () => {
    if (!paymentTarget) return;
    setSavingPay(true);
    setPayFormError(null);
    try {
      const extraMinor = payExtra.trim()
        ? parseDecimalToMinorString(payExtra, paymentTarget.currency)
        : "0";
      const paymentMinor =
        !payExtraOnly && payOverride.trim()
          ? parseDecimalToMinorString(payOverride, paymentTarget.currency)
          : undefined;
      await requestAssetApi(
        `/api/v1/assets/loans/${paymentTarget.id}/installments`,
        {
          method: "POST",
          idempotencyPrefix: "loan-pay",
          body: {
            paidOn: payDay,
            extraMinor,
            ...(paymentMinor ? { paymentMinor } : {}),
            extraOnly: payExtraOnly,
            ...(payNotes.trim() ? { notes: payNotes.trim() } : {}),
          },
        },
      );
      setPaymentTarget(null);
      await fetchOverview();
    } catch (err) {
      setPayFormError(
        err instanceof AssetApiError
          ? t(resolveErrorKey(err))
          : t("property.errors.invalidInput"),
      );
    } finally {
      setSavingPay(false);
    }
  };

  if (!investmentsModuleEnabled) {
    return (
      <StatePanel
        state="empty"
        testId="property-module-disabled"
        title={t("property.moduleDisabledTitle")}
        description={t("property.moduleDisabledDescription")}
        action={
          <Button variant="primary" onClick={onOpenSetup}>
            {t("property.openSetup")}
          </Button>
        }
      />
    );
  }

  if (loading && !overview) {
    return (
      <StatePanel
        state="loading"
        testId="property-loading"
        title={t("property.loadingTitle")}
        description={t("property.loadingDescription")}
      />
    );
  }

  if (loadError && !overview) {
    return (
      <StatePanel
        state="error"
        testId="property-error"
        title={t("property.errorTitle")}
        description={loadError}
        action={
          <Button variant="primary" onClick={() => void fetchOverview()}>
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  const payoff = simulatedPayoff ?? overview?.debtPayoff ?? null;

  return (
    <div className="space-y-6" data-testid="property-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[var(--tr-fg)]">
            {t("property.title")}
          </h1>
          <p className="mt-1 text-sm text-[var(--tr-fg-muted)]">
            {t("property.subtitle")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void fetchOverview()}
            disabled={loading}
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {t("property.refresh")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={openCreateProperty}
            data-testid="add-property-btn"
          >
            <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {t("property.addProperty")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={openCreateLoan}
            data-testid="add-loan-btn"
          >
            <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {t("property.addLoan")}
          </Button>
        </div>
      </div>

      {actionError ? (
        <div
          className="rounded-[var(--tr-radius-md)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)] px-4 py-3 text-sm text-[var(--tr-danger)]"
          role="alert"
        >
          {actionError}
        </div>
      ) : null}

      {assetCostsEnabled && assignTxId ? (
        <Card data-testid="property-assign-tx-card">
          <CardHeader className="flex flex-row items-start justify-between gap-3">
            <div>
              <CardTitle className="text-base">
                {t("assetCosts.assign.title")}
              </CardTitle>
              <CardDescription>
                {t("assetCosts.assign.description")}
              </CardDescription>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={dismissAssignPanel}
              data-testid="property-assign-dismiss-btn"
            >
              {t("assetCosts.assign.dismiss")}
            </Button>
          </CardHeader>
          <CardContent className="space-y-3">
            {assignLoading ? (
              <p className="text-xs text-[var(--tr-fg-muted)]">
                {t("assetCosts.assign.loading")}
              </p>
            ) : assignLoadError ? (
              <p className="text-xs text-[var(--tr-danger)]" role="alert">
                {assignLoadError}
              </p>
            ) : assignTxData ? (
              (() => {
                const srcTx = assignTxData.transaction;
                const txMinor = BigInt(srcTx.amountMinor);
                const isExpense =
                  srcTx.status === "posted" && txMinor < 0n;
                const scopedAssets = (overview?.properties ?? []).filter(
                  (p) =>
                    p.scopeId === srcTx.scopeId && p.archivedAt === null,
                );
                const inputCls =
                  "min-h-[38px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1.5 text-xs text-[var(--tr-fg)]";
                return (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] px-3 py-2 text-xs">
                      <span className="font-medium text-[var(--tr-fg)]">
                        <span className="tabular-nums text-[var(--tr-fg-muted)]">
                          {srcTx.bookedOn}
                        </span>{" "}
                        · {srcTx.payee || srcTx.title || srcTx.id}
                      </span>
                      <span className="font-semibold tabular-nums text-[var(--tr-fg)]">
                        {formatMoney(
                          { minor: txMinor, currency: srcTx.currency },
                          fmtLocale,
                        )}
                      </span>
                    </div>

                    {!isExpense ? (
                      <p className="text-xs text-[var(--tr-danger)]">
                        {t("assetCosts.assign.notExpenseError")}
                      </p>
                    ) : scopedAssets.length === 0 ? (
                      <p className="text-xs text-[var(--tr-fg-muted)]">
                        {t("assetCosts.assign.noScopedAssets")}
                      </p>
                    ) : (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void submitAssignParts(false);
                        }}
                        className="space-y-3"
                      >
                        {assignSplitGroups.length > 0 ? (
                          <div className="flex flex-wrap gap-2">
                            <Button
                              type="button"
                              size="sm"
                              variant={
                                assignMode === "splits"
                                  ? "primary"
                                  : "secondary"
                              }
                              onClick={() => setAssignMode("splits")}
                              data-testid="property-assign-mode-splits"
                            >
                              {t("assetCosts.assign.modeSplits", {
                                count: assignSplitGroups.length,
                              })}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant={
                                assignMode === "whole"
                                  ? "primary"
                                  : "secondary"
                              }
                              onClick={() => setAssignMode("whole")}
                              data-testid="property-assign-mode-whole"
                            >
                              {t("assetCosts.assign.modeWhole")}
                            </Button>
                          </div>
                        ) : null}

                        {assignMode === "whole" ? (
                          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                            <div className="space-y-1">
                              <label
                                htmlFor="assign-whole-asset"
                                className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                              >
                                {t("assetCosts.assign.assetLabel")}
                              </label>
                              <select
                                id="assign-whole-asset"
                                data-testid="property-assign-whole-asset"
                                value={assignWholeAssetId}
                                onChange={(e) => {
                                  const nextId = e.target.value;
                                  setAssignWholeAssetId(nextId);
                                  const assetObj = scopedAssets.find(
                                    (a) => a.id === nextId,
                                  );
                                  if (assetObj) {
                                    const rec =
                                      getRecommendedCostKindsForAsset(
                                        assetObj.assetKind,
                                      );
                                    if (!rec.includes(assignWholeKind)) {
                                      setAssignWholeKind(rec[0] ?? "other");
                                    }
                                  }
                                }}
                                className={inputCls}
                              >
                                <option value="">
                                  {t("assetCosts.assign.assetNone")}
                                </option>
                                {scopedAssets.map((a) => (
                                  <option key={a.id} value={a.id}>
                                    {a.name} ({a.currency})
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div className="space-y-1">
                              <label
                                htmlFor="assign-whole-kind"
                                className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                              >
                                {t("assetCosts.assign.kindLabel")}
                              </label>
                              <select
                                id="assign-whole-kind"
                                data-testid="property-assign-whole-kind"
                                value={assignWholeKind}
                                onChange={(e) =>
                                  setAssignWholeKind(
                                    e.target.value as AssetCostKind,
                                  )
                                }
                                className={inputCls}
                              >
                                {ASSET_COST_KINDS.map((k) => (
                                  <option key={k} value={k}>
                                    {t(`assetCosts.kinds.${k}`)}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div className="space-y-1">
                              <label
                                htmlFor="assign-whole-amount"
                                className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                              >
                                {t("assetCosts.assign.amountLabel", {
                                  currency: srcTx.currency,
                                })}
                              </label>
                              <input
                                id="assign-whole-amount"
                                data-testid="property-assign-whole-amount"
                                type="text"
                                inputMode="decimal"
                                value={assignWholeAmount}
                                onChange={(e) =>
                                  setAssignWholeAmount(e.target.value)
                                }
                                className={inputCls}
                              />
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-2">
                            {assignSplitGroups.map((group, idx) => (
                              <div
                                key={group.splitId}
                                className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-2.5"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-[var(--tr-fg)]">
                                  <div>
                                    <span>
                                      {t("assetCosts.assign.splitLabel", {
                                        index: idx + 1,
                                        amount: formatMoney(
                                          {
                                            minor: BigInt(
                                              group.splitAmountMinor,
                                            ),
                                            currency: srcTx.currency,
                                          },
                                          fmtLocale,
                                        ),
                                      })}
                                    </span>
                                    {group.note ? (
                                      <span className="ml-2 text-[11px] font-normal text-[var(--tr-fg-muted)]">
                                        {group.note}
                                      </span>
                                    ) : null}
                                  </div>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    data-testid={`property-assign-split-add-${group.splitId}`}
                                    onClick={() =>
                                      setAssignSplitGroups((prev) =>
                                        addAllocationRowToSplit(
                                          prev,
                                          group.splitId,
                                          srcTx.currency,
                                        ),
                                      )
                                    }
                                  >
                                    <Plus
                                      className="mr-1 h-3 w-3"
                                      aria-hidden="true"
                                    />
                                    {t("assetCosts.assign.addSplitAllocation")}
                                  </Button>
                                </div>
                                <div className="space-y-2">
                                  {group.allocations.map((entry, entryIdx) => (
                                    <div
                                      key={entry.key}
                                      className="grid grid-cols-1 gap-2 sm:grid-cols-12 sm:items-end"
                                    >
                                      <div className="space-y-1 sm:col-span-5">
                                        <label className="block text-[11px] text-[var(--tr-fg-muted)]">
                                          {t("assetCosts.assign.assetLabel")}
                                        </label>
                                        <select
                                          data-testid={
                                            entryIdx === 0
                                              ? `property-assign-split-asset-${group.splitId}`
                                              : `property-assign-split-asset-${group.splitId}-${entryIdx}`
                                          }
                                          value={entry.assetId}
                                          onChange={(e) => {
                                            const nextId = e.target.value;
                                            const assetObj = scopedAssets.find(
                                              (a) => a.id === nextId,
                                            );
                                            setAssignSplitGroups((prev) =>
                                              updateAllocationRowInSplit(
                                                prev,
                                                group.splitId,
                                                entry.key,
                                                (cur) => {
                                                  const nextKind =
                                                    assetObj &&
                                                    !getRecommendedCostKindsForAsset(
                                                      assetObj.assetKind,
                                                    ).includes(cur.kind)
                                                      ? (getRecommendedCostKindsForAsset(
                                                          assetObj.assetKind,
                                                        )[0] ?? "other")
                                                      : cur.kind;
                                                  return {
                                                    ...cur,
                                                    assetId: nextId,
                                                    kind: nextKind,
                                                  };
                                                },
                                              ),
                                            );
                                          }}
                                          className={inputCls}
                                        >
                                          <option value="">
                                            {t("assetCosts.assign.assetNone")}
                                          </option>
                                          {scopedAssets.map((a) => (
                                            <option key={a.id} value={a.id}>
                                              {a.name} ({a.currency})
                                            </option>
                                          ))}
                                        </select>
                                      </div>
                                      <div className="space-y-1 sm:col-span-3">
                                        <label className="block text-[11px] text-[var(--tr-fg-muted)]">
                                          {t("assetCosts.assign.kindLabel")}
                                        </label>
                                        <select
                                          data-testid={
                                            entryIdx === 0
                                              ? `property-assign-split-kind-${group.splitId}`
                                              : `property-assign-split-kind-${group.splitId}-${entryIdx}`
                                          }
                                          value={entry.kind}
                                          onChange={(e) => {
                                            const nextKind = e.target
                                              .value as AssetCostKind;
                                            setAssignSplitGroups((prev) =>
                                              updateAllocationRowInSplit(
                                                prev,
                                                group.splitId,
                                                entry.key,
                                                (cur) => ({
                                                  ...cur,
                                                  kind: nextKind,
                                                }),
                                              ),
                                            );
                                          }}
                                          className={inputCls}
                                        >
                                          {ASSET_COST_KINDS.map((k) => (
                                            <option key={k} value={k}>
                                              {t(`assetCosts.kinds.${k}`)}
                                            </option>
                                          ))}
                                        </select>
                                      </div>
                                      <div className="space-y-1 sm:col-span-3">
                                        <label className="block text-[11px] text-[var(--tr-fg-muted)]">
                                          {t("assetCosts.assign.amountLabel", {
                                            currency: srcTx.currency,
                                          })}
                                        </label>
                                        <input
                                          data-testid={
                                            entryIdx === 0
                                              ? `property-assign-split-amount-${group.splitId}`
                                              : `property-assign-split-amount-${group.splitId}-${entryIdx}`
                                          }
                                          type="text"
                                          inputMode="decimal"
                                          value={entry.amountText}
                                          onChange={(e) => {
                                            const val = e.target.value;
                                            setAssignSplitGroups((prev) =>
                                              updateAllocationRowInSplit(
                                                prev,
                                                group.splitId,
                                                entry.key,
                                                (cur) => ({
                                                  ...cur,
                                                  amountText: val,
                                                }),
                                              ),
                                            );
                                          }}
                                          className={inputCls}
                                        />
                                      </div>
                                      <div className="flex justify-end sm:col-span-1">
                                        {group.allocations.length > 1 ? (
                                          <Button
                                            type="button"
                                            size="sm"
                                            variant="ghost"
                                            aria-label={t(
                                              "assetCosts.assign.removeSplitAllocation",
                                            )}
                                            onClick={() =>
                                              setAssignSplitGroups((prev) =>
                                                removeAllocationRowFromSplit(
                                                  prev,
                                                  group.splitId,
                                                  entry.key,
                                                ),
                                              )
                                            }
                                          >
                                            <Trash2
                                              className="h-3.5 w-3.5"
                                              aria-hidden="true"
                                            />
                                          </Button>
                                        ) : null}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        {assignError ? (
                          <p
                            className="text-xs text-[var(--tr-danger)]"
                            role="alert"
                          >
                            {assignError}
                          </p>
                        ) : null}
                        {assignFeedback ? (
                          <p
                            className="text-xs text-[var(--tr-accent)]"
                            role="status"
                          >
                            {assignFeedback}
                          </p>
                        ) : null}

                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="submit"
                            variant="primary"
                            size="sm"
                            disabled={assignSaving}
                            data-testid="property-assign-submit-btn"
                          >
                            {assignSaving
                              ? t("assetCosts.assign.saving")
                              : t("assetCosts.assign.save")}
                          </Button>
                          {assignTxData.parts.length > 0 ? (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={assignSaving}
                              onClick={() => void submitAssignParts(true)}
                              data-testid="property-assign-unlink-btn"
                            >
                              {t("assetCosts.assign.unlinkAll")}
                            </Button>
                          ) : null}
                        </div>
                      </form>
                    )}
                  </div>
                );
              })()
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {overview ? (
        <div
          className="grid grid-cols-2 gap-3 sm:grid-cols-3"
          data-testid="property-kpi-strip"
        >
          <Card>
            <CardContent className="pt-4 sm:pt-5">
              <div className="text-xs font-medium uppercase tracking-wide text-[var(--tr-fg-muted)]">
                {t("property.kpiAssets")}
              </div>
              <MoneyAmount
                as="div"
                className="mt-1 text-xl font-semibold tabular-nums text-[var(--tr-fg)] sm:text-2xl"
              >
                {formatMoneyDto(
                  overview.summary.totalPropertyValueInBase,
                  fmtLocale,
                )}
              </MoneyAmount>
              <div className="mt-1 text-xs text-[var(--tr-fg-muted)]">
                {t("property.kpiAssetsSub", {
                  active: overview.summary.activePropertiesCount,
                  disposed: overview.summary.disposedPropertiesCount,
                })}
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="pt-4 sm:pt-5">
              <div className="text-xs font-medium uppercase tracking-wide text-[var(--tr-fg-muted)]">
                {t("property.kpiDebt")}
              </div>
              <MoneyAmount
                as="div"
                className="mt-1 text-xl font-semibold tabular-nums text-[var(--tr-fg)] sm:text-2xl"
              >
                {formatMoneyDto(overview.summary.totalDebtInBase, fmtLocale)}
              </MoneyAmount>
              <div className="mt-1 text-xs text-[var(--tr-fg-muted)]">
                {t("property.kpiDebtSub", {
                  active: overview.summary.activeLoansCount,
                  closed: overview.summary.closedLoansCount,
                })}
              </div>
            </CardContent>
          </Card>
          <Card className="col-span-2 sm:col-span-1">
            <CardContent className="pt-4 sm:pt-5">
              <div className="text-xs font-medium uppercase tracking-wide text-[var(--tr-fg-muted)]">
                {t("property.kpiEquity")}
              </div>
              <MoneyAmount
                as="div"
                className="mt-1 text-xl font-semibold tabular-nums text-[var(--tr-fg)] sm:text-2xl"
              >
                {formatMoneyDto(
                  overview.summary.netPropertyEquityInBase,
                  fmtLocale,
                )}
              </MoneyAmount>
              {overview.summary.fxMissingCount > 0 ? (
                <div className="mt-1 text-xs text-[var(--tr-warning)]">
                  {t("property.fxMissingNote", {
                    count: overview.summary.fxMissingCount,
                  })}
                </div>
              ) : null}
            </CardContent>
          </Card>
        </div>
      ) : null}

      {/* Section 1: Real Estate & Vehicles */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Building2 className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
            {t("property.assetsTitle")}
          </CardTitle>
          <CardDescription>{t("property.assetsDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!overview || overview.properties.length === 0 ? (
            <StatePanel
              state="empty"
              title={t("property.assetsEmptyTitle")}
              description={t("property.assetsEmptyDescription")}
            />
          ) : (
            <div className="space-y-3">
              {overview.properties.map((prop) => (
                <div
                  key={prop.id}
                  className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {prop.assetKind === "vehicle" ? (
                          <Car className="h-4 w-4 text-[var(--tr-fg-muted)]" aria-hidden="true" />
                        ) : (
                          <Building2 className="h-4 w-4 text-[var(--tr-fg-muted)]" aria-hidden="true" />
                        )}
                        <span className="font-medium text-[var(--tr-fg)]">
                          {prop.name}
                        </span>
                        <Badge variant="outline">
                          {t(`property.assetKinds.${prop.assetKind}`)}
                        </Badge>
                        {prop.disposedOn ? (
                          <Badge variant="warn">
                            {t("property.disposedBadge", { day: prop.disposedOn })}
                          </Badge>
                        ) : null}
                      </div>
                      <div
                        className="text-xs text-[var(--tr-fg-muted)]"
                        data-testid={`property-cost-meta-${prop.id}`}
                      >
                        {t("property.acquiredDayPrefix", {
                          day: prop.acquiredOn,
                        })}{" "}
                        <MoneyAmount testId={`property-acquisition-cost-${prop.id}`}>
                          {formatMoneyDto(prop.acquisitionCost, fmtLocale)}
                        </MoneyAmount>
                        {prop.disposalProceeds ? (
                          <>
                            {" · "}
                            {t("property.proceedsPrefix")}{" "}
                            <MoneyAmount testId={`property-proceeds-${prop.id}`}>
                              {formatMoneyDto(prop.disposalProceeds, fmtLocale)}
                            </MoneyAmount>
                          </>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="text-right">
                        <MoneyAmount
                          as="div"
                          className="text-sm font-semibold tabular-nums text-[var(--tr-fg)]"
                        >
                          {formatMoneyDto(prop.currentValue, fmtLocale)}
                        </MoneyAmount>
                        <div
                          className="text-xs tabular-nums text-[var(--tr-fg-muted)]"
                          data-testid={`property-gain-meta-${prop.id}`}
                        >
                          {t("property.gainLossPrefix")}{" "}
                          <MoneyAmount testId={`property-gain-loss-${prop.id}`}>
                            {formatMoneyDto(prop.gainLoss, fmtLocale)}
                          </MoneyAmount>
                          {prop.equityInBase ? (
                            <>
                              {" · "}
                              {t("property.equityPrefix")}{" "}
                              <MoneyAmount testId={`property-equity-${prop.id}`}>
                                {formatMoneyDto(prop.equityInBase, fmtLocale)}
                              </MoneyAmount>
                            </>
                          ) : null}
                        </div>
                      </div>
                      {assetCostsEnabled ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          data-testid={`property-toggle-costs-${prop.id}`}
                          onClick={() => void toggleAssetCostsPanel(prop.id)}
                        >
                          {expandedAssetIds[prop.id]
                            ? t("assetCosts.card.hideDetails")
                            : prop.assetKind === "real_estate"
                              ? t("assetCosts.card.toggleRealEstate")
                              : prop.assetKind === "vehicle"
                                ? t("assetCosts.card.toggleVehicle")
                                : t("assetCosts.card.toggleOther")}
                        </Button>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => openAppraisalDialog(prop)}
                      >
                        <Plus className="mr-1 h-3 w-3" aria-hidden="true" />
                        {t("property.addAppraisal")}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={t("property.editProperty")}
                        onClick={() => openEditProperty(prop)}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>

                  {prop.appraisals.length > 0 ? (
                    <div className="mt-3 overflow-x-auto border-t border-[var(--tr-border)] pt-2">
                      <div className="mb-1 text-xs font-medium text-[var(--tr-fg-muted)]">
                        {t("property.appraisalTimelineTitle")}
                      </div>
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="text-[var(--tr-fg-muted)]">
                            <th className="py-1 pr-3">{t("property.colDate")}</th>
                            <th className="py-1 pr-3">{t("property.colMethod")}</th>
                            <th className="py-1 pr-3 text-right">
                              {t("property.colValue")}
                            </th>
                            <th className="py-1">{t("property.colNotes")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {prop.appraisals.map((a) => (
                            <tr
                              key={a.id}
                              className="border-t border-[var(--tr-border)]/60"
                            >
                              <td className="py-1 pr-3 tabular-nums">
                                {a.valuedOn}
                              </td>
                              <td className="py-1 pr-3">
                                {t(`property.methods.${a.method}`)}
                              </td>
                              <td className="py-1 pr-3 text-right font-medium tabular-nums">
                                <MoneyAmount>
                                  {formatMoneyDto(a.value, fmtLocale)}
                                </MoneyAmount>
                              </td>
                              <td className="py-1 text-[var(--tr-fg-muted)]">
                                {a.notes ?? "—"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                  {assetCostsEnabled && expandedAssetIds[prop.id] ? (
                    <div
                      className="mt-3 space-y-3 border-t border-[var(--tr-border)] pt-3"
                      data-testid={`property-costs-panel-${prop.id}`}
                    >
                      {prop.disposedOn ? (
                        <p className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-1.5 text-xs text-[var(--tr-fg-muted)]">
                          {t("assetCosts.card.disposedHistoryNotice")}
                        </p>
                      ) : null}
                      {assetCostsLoadingById[prop.id] ? (
                        <p className="text-xs text-[var(--tr-fg-muted)]">
                          {t("assetCosts.card.loading")}
                        </p>
                      ) : assetCostsErrorById[prop.id] ? (
                        <p className="text-xs text-[var(--tr-danger)]">
                          {assetCostsErrorById[prop.id]}
                        </p>
                      ) : assetCostsById[prop.id] ? (
                        (() => {
                          const detail = assetCostsById[prop.id]!;
                          const evidenceTotal =
                            detail.evidence.documents.length +
                            detail.evidence.receiptItems.length +
                            detail.evidence.warrantyAlerts.length +
                            detail.evidence.scheduledFlows.length +
                            detail.evidence.contracts.length +
                            detail.evidence.projects.length +
                            detail.evidence.loans.length;
                          return (
                            <>
                            <div className="grid gap-3 md:grid-cols-2">
                              {/* Ledger Costs (Single Source) */}
                              <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="text-xs font-semibold text-[var(--tr-fg)]">
                                    {t("assetCosts.card.ledgerCostsTitle")}
                                  </span>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {detail.totalsByCurrency.length === 0 ? (
                                      <Badge variant="accent">
                                        {t("assetCosts.card.totalCostLabel", {
                                          amount: formatMoney(
                                            {
                                              minor: 0n,
                                              currency: prop.currency,
                                            },
                                            fmtLocale,
                                          ),
                                        })}
                                      </Badge>
                                    ) : (
                                      detail.totalsByCurrency.map((curTot) => (
                                        <Badge
                                          key={curTot.currency}
                                          variant="accent"
                                        >
                                          {t("assetCosts.card.totalCostLabel", {
                                            amount: formatMoney(
                                              {
                                                minor: BigInt(
                                                  curTot.totalMinor,
                                                ),
                                                currency: curTot.currency,
                                              },
                                              fmtLocale,
                                            ),
                                          })}
                                        </Badge>
                                      ))
                                    )}
                                  </div>
                                </div>
                                <p className="text-[11px] text-[var(--tr-fg-muted)]">
                                  {t("assetCosts.card.ledgerCostsHint")}
                                </p>
                                {detail.totalCostMinor === null ? (
                                  <p className="text-[11px] text-[var(--tr-fg-muted)]">
                                    {t("assetCosts.card.multiCurrencyHint")}
                                  </p>
                                ) : null}
                                {detail.byKind.length > 0 ? (
                                  <div className="flex flex-wrap gap-1.5">
                                    {detail.byKind.map((bk) => (
                                      <Badge
                                        key={`${bk.currency}-${bk.kind}`}
                                        variant="outline"
                                      >
                                        {t(`assetCosts.kinds.${bk.kind}`)}:{" "}
                                        <MoneyAmount>
                                          {formatMoney(
                                            {
                                              minor: BigInt(bk.totalMinor),
                                              currency: bk.currency,
                                            },
                                            fmtLocale,
                                          )}
                                        </MoneyAmount>
                                      </Badge>
                                    ))}
                                  </div>
                                ) : (
                                  <p className="text-xs text-[var(--tr-fg-muted)]">
                                    {t("assetCosts.card.noCostParts")}
                                  </p>
                                )}
                                {detail.costParts.length > 0 ? (
                                  <ul className="space-y-1 text-xs">
                                    {detail.costParts.slice(0, 8).map((part) => (
                                      <li
                                        key={part.id}
                                        className="flex items-center justify-between gap-2 border-t border-[var(--tr-border)]/60 pt-1"
                                      >
                                        <span className="truncate text-[var(--tr-fg)]">
                                          <span className="tabular-nums text-[var(--tr-fg-muted)]">
                                            {part.bookedOn}
                                          </span>{" "}
                                          · {part.payee || part.title || t(`assetCosts.kinds.${part.kind}`)}
                                        </span>
                                        <MoneyAmount className="shrink-0 font-medium tabular-nums text-[var(--tr-fg)]">
                                          {formatMoney(
                                            {
                                              minor: BigInt(part.minor),
                                              currency: part.currency,
                                            },
                                            fmtLocale,
                                          )}
                                        </MoneyAmount>
                                      </li>
                                    ))}
                                  </ul>
                                ) : null}
                              </div>

                              {/* Linked Evidence & Related Records (never double-counted as cost) */}
                              <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
                                <span className="block text-xs font-semibold text-[var(--tr-fg)]">
                                  {t("assetCosts.card.evidenceTitle")}
                                </span>
                                {evidenceTotal === 0 ? (
                                  <p className="text-xs text-[var(--tr-fg-muted)]">
                                    {t("assetCosts.card.noEvidence")}
                                  </p>
                                ) : (
                                  <div className="flex flex-wrap gap-1.5">
                                    {detail.evidence.documents.length > 0 ? (
                                      <Badge variant="outline">
                                        {t("assetCosts.card.evidenceDocuments", {
                                          count: detail.evidence.documents.length,
                                        })}
                                      </Badge>
                                    ) : null}
                                    {detail.evidence.receiptItems.length > 0 ? (
                                      <Badge variant="outline">
                                        {t("assetCosts.card.evidenceItems", {
                                          count: detail.evidence.receiptItems.length,
                                        })}
                                      </Badge>
                                    ) : null}
                                    {detail.evidence.warrantyAlerts.length > 0 ? (
                                      <Badge variant="outline">
                                        {t("assetCosts.card.evidenceWarranties", {
                                          count: detail.evidence.warrantyAlerts.length,
                                        })}
                                      </Badge>
                                    ) : null}
                                    {detail.evidence.scheduledFlows.length > 0 ? (
                                      <Badge variant="outline">
                                        {t("assetCosts.card.evidenceFlows", {
                                          count: detail.evidence.scheduledFlows.length,
                                        })}
                                      </Badge>
                                    ) : null}
                                    {detail.evidence.contracts.length > 0 ? (
                                      <Badge variant="outline">
                                        {t("assetCosts.card.evidenceContracts", {
                                          count: detail.evidence.contracts.length,
                                        })}
                                      </Badge>
                                    ) : null}
                                    {detail.evidence.projects.length > 0 ? (
                                      <Badge variant="outline">
                                        {t("assetCosts.card.evidenceProjects", {
                                          count: detail.evidence.projects.length,
                                        })}
                                      </Badge>
                                    ) : null}
                                    {detail.evidence.loans.length > 0 ? (
                                      <Badge variant="outline">
                                        {t("assetCosts.card.evidenceLoans", {
                                          count: detail.evidence.loans.length,
                                        })}
                                      </Badge>
                                    ) : null}
                                  </div>
                                )}
                              </div>
                            </div>
                            {prop.assetKind === "vehicle" ? (
                              <>
                                <Suspense
                                  fallback={
                                    <p className="text-xs text-[var(--tr-fg-muted)]">
                                      {t("assetCosts.tco.loading")}
                                    </p>
                                  }
                                >
                                  <LazyVehicleTco
                                    assetId={prop.id}
                                    assetName={prop.name}
                                    assetCurrency={prop.currency}
                                    acquiredOn={prop.acquiredOn}
                                    disposedOn={prop.disposedOn}
                                    locale={locale}
                                    refreshSeq={tcoRefreshSeqByAsset[prop.id] ?? 0}
                                  />
                                </Suspense>
                                <Suspense
                                  fallback={
                                    <p className="text-xs text-[var(--tr-fg-muted)]">
                                      {t("assetCosts.energy.loading")}
                                    </p>
                                  }
                                >
                                  <LazyEnergyLog
                                    assetId={prop.id}
                                    assetName={prop.name}
                                    assetCurrency={prop.currency}
                                    acquiredOn={prop.acquiredOn}
                                    disposedOn={prop.disposedOn}
                                    locale={locale}
                                    costParts={detail.costParts}
                                    onMutated={() =>
                                      bumpVehicleTcoRefresh(prop.id)
                                    }
                                  />
                                </Suspense>
                              </>
                            ) : prop.assetKind === "real_estate" ? (
                              <Suspense
                                fallback={
                                  <p className="text-xs text-[var(--tr-fg-muted)]">
                                    {t("assetCosts.property.loading")}
                                  </p>
                                }
                              >
                                <LazyPropertyCosts
                                  assetId={prop.id}
                                  assetName={prop.name}
                                  assetCurrency={prop.currency}
                                  acquiredOn={prop.acquiredOn}
                                  disposedOn={prop.disposedOn}
                                  locale={locale}
                                  refreshSeq={tcoRefreshSeqByAsset[prop.id] ?? 0}
                                  onMutated={() => {
                                    bumpVehicleTcoRefresh(prop.id);
                                    void fetchOverview();
                                  }}
                                />
                                <LazyRental
                                  assetId={prop.id}
                                  assetName={prop.name}
                                  assetCurrency={prop.currency}
                                  acquiredOn={prop.acquiredOn}
                                  disposedOn={prop.disposedOn}
                                  locale={locale}
                                  workspaceCountry={workspaceCountry}
                                  view={view}
                                  refreshSeq={tcoRefreshSeqByAsset[prop.id] ?? 0}
                                  onMutated={() => {
                                    bumpVehicleTcoRefresh(prop.id);
                                    void fetchOverview();
                                  }}
                                />
                              </Suspense>
                            ) : null}
                            </>
                          );
                        })()
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Section 2: Loans (Actual history strictly separated from Forecast) */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Landmark className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
            {t("property.loansTitle")}
          </CardTitle>
          <CardDescription>{t("property.loansDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!overview || overview.loans.length === 0 ? (
            <StatePanel
              state="empty"
              title={t("property.loansEmptyTitle")}
              description={t("property.loansEmptyDescription")}
            />
          ) : (
            <div className="space-y-4">
              {overview.loans.map((loan) => {
                const activeTab = loanTabById[loan.id] ?? "actual";
                const isClosed =
                  loan.closedAt !== null ||
                  BigInt(loan.currentBalance.minor) === 0n;
                return (
                  <div
                    key={loan.id}
                    className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-4"
                    data-testid={`loan-card-${loan.id}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-[var(--tr-fg)]">
                            {loan.name}
                          </span>
                          <Badge variant="outline">
                            {t(`property.loanKinds.${loan.loanKind}`)}
                          </Badge>
                          <Badge variant="default">
                            {t(`property.modes.${loan.prepaymentMode}`)}
                          </Badge>
                          {isClosed ? (
                            <Badge variant="accent">
                              {t("property.closedBadge")}
                            </Badge>
                          ) : null}
                        </div>
                        <div className="text-xs text-[var(--tr-fg-muted)]">
                          {t("property.loanMeta", {
                            rate: formatBpsPercent(loan.annualRateBps),
                            payment: formatMoneyDto(loan.scheduledPayment, fmtLocale),
                            remaining: loan.remainingMonths,
                            term: loan.termMonths,
                          })}
                          {loan.lender ? ` · ${loan.lender}` : ""}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="text-right">
                          <MoneyAmount
                            as="div"
                            className="text-sm font-semibold tabular-nums text-[var(--tr-fg)]"
                          >
                            {formatMoneyDto(loan.currentBalance, fmtLocale)}
                          </MoneyAmount>
                          <div className="text-xs tabular-nums text-[var(--tr-fg-muted)]">
                            {t("property.principalMeta", {
                              amount: formatMoneyDto(loan.principal, fmtLocale),
                            })}
                          </div>
                        </div>
                        {!isClosed ? (
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() => openPaymentDialog(loan)}
                          >
                            {t("property.recordPayment")}
                          </Button>
                        ) : null}
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={t("property.editLoan")}
                          onClick={() => openEditLoan(loan)}
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                    </div>

                    {/* Strict tab separation between Actual ledger vs Forecast schedule */}
                    <div className="mt-3 border-t border-[var(--tr-border)] pt-3">
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Button
                            variant={activeTab === "actual" ? "primary" : "secondary"}
                            size="sm"
                            aria-pressed={activeTab === "actual"}
                            onClick={() => {
                              setLoanTabById((prev) => ({
                                ...prev,
                                [loan.id]: "actual",
                              }));
                              setTresoSubTab("actual");
                            }}
                          >
                            {t("property.actualTab", {
                              count: loan.actualInstallments.length,
                            })}
                          </Button>
                          <Button
                            variant={
                              activeTab === "forecast" ? "primary" : "secondary"
                            }
                            size="sm"
                            aria-pressed={activeTab === "forecast"}
                            onClick={() => {
                              setLoanTabById((prev) => ({
                                ...prev,
                                [loan.id]: "forecast",
                              }));
                              setTresoSubTab("forecast");
                            }}
                          >
                            {t("property.forecastTab", {
                              months: loan.forecastMonths,
                            })}
                          </Button>
                        </div>
                        <span className="text-xs text-[var(--tr-fg-muted)]">
                          {activeTab === "actual"
                            ? t("property.actualSummary", {
                                total: formatMoneyDto(
                                  loan.actualTotals.totalPaid,
                                  fmtLocale,
                                ),
                                interest: formatMoneyDto(
                                  loan.actualTotals.interestPaid,
                                  fmtLocale,
                                ),
                              })
                            : t("property.forecastSummary", {
                                interest: formatMoneyDto(
                                  loan.forecastTotalInterest,
                                  fmtLocale,
                                ),
                              })}
                        </span>
                      </div>

                      {activeTab === "actual" ? (
                        loan.actualInstallments.length === 0 ? (
                          <p className="text-xs text-[var(--tr-fg-muted)]">
                            {t("property.actualEmpty")}
                          </p>
                        ) : (
                          <>
                            <div className="space-y-2 sm:hidden">
                              {loan.actualInstallments.map((inst) => (
                                <div
                                  key={inst.id}
                                  className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-2.5 text-xs"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-semibold tabular-nums">
                                      {inst.paidOn}
                                    </span>
                                    <MoneyAmount className="font-semibold tabular-nums">
                                      {formatMoneyDto(inst.total, fmtLocale)}
                                    </MoneyAmount>
                                  </div>
                                  <dl className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                                    <div>
                                      <dt className="tr-muted">{t("property.colPrincipal")}</dt>
                                      <dd className="tabular-nums">
                                        <MoneyAmount>
                                          {formatMoneyDto(inst.principal, fmtLocale)}
                                        </MoneyAmount>
                                      </dd>
                                    </div>
                                    <div className="text-right">
                                      <dt className="tr-muted">{t("property.colInterest")}</dt>
                                      <dd className="tabular-nums">
                                        <MoneyAmount>
                                          {formatMoneyDto(inst.interest, fmtLocale)}
                                        </MoneyAmount>
                                      </dd>
                                    </div>
                                    <div>
                                      <dt className="tr-muted">{t("property.colExtra")}</dt>
                                      <dd className="tabular-nums">
                                        <MoneyAmount>
                                          {formatMoneyDto(inst.extra, fmtLocale)}
                                        </MoneyAmount>
                                      </dd>
                                    </div>
                                    <div className="text-right">
                                      <dt className="tr-muted">{t("property.colOutstanding")}</dt>
                                      <dd className="tabular-nums">
                                        <MoneyAmount>
                                          {formatMoneyDto(inst.outstanding, fmtLocale)}
                                        </MoneyAmount>
                                      </dd>
                                    </div>
                                  </dl>
                                </div>
                              ))}
                            </div>
                            <div className="hidden overflow-x-auto sm:block">
                              <table className="w-full text-left text-xs">
                                <thead>
                                  <tr className="text-[var(--tr-fg-muted)]">
                                    <th className="py-1 pr-3">{t("property.colDate")}</th>
                                    <th className="py-1 pr-3 text-right">
                                      {t("property.colPrincipal")}
                                    </th>
                                    <th className="py-1 pr-3 text-right">
                                      {t("property.colInterest")}
                                    </th>
                                    <th className="py-1 pr-3 text-right">
                                      {t("property.colExtra")}
                                    </th>
                                    <th className="py-1 pr-3 text-right">
                                      {t("property.colTotal")}
                                    </th>
                                    <th className="py-1 text-right">
                                      {t("property.colOutstanding")}
                                    </th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {loan.actualInstallments.map((inst) => (
                                    <tr
                                      key={inst.id}
                                      className="border-t border-[var(--tr-border)]/60"
                                    >
                                      <td className="py-1 pr-3 tabular-nums">
                                        {inst.paidOn}
                                      </td>
                                      <td className="py-1 pr-3 text-right tabular-nums">
                                        <MoneyAmount>
                                          {formatMoneyDto(inst.principal, fmtLocale)}
                                        </MoneyAmount>
                                      </td>
                                      <td className="py-1 pr-3 text-right tabular-nums">
                                        <MoneyAmount>
                                          {formatMoneyDto(inst.interest, fmtLocale)}
                                        </MoneyAmount>
                                      </td>
                                      <td className="py-1 pr-3 text-right tabular-nums">
                                        <MoneyAmount>
                                          {formatMoneyDto(inst.extra, fmtLocale)}
                                        </MoneyAmount>
                                      </td>
                                      <td className="py-1 pr-3 text-right font-medium tabular-nums">
                                        <MoneyAmount>
                                          {formatMoneyDto(inst.total, fmtLocale)}
                                        </MoneyAmount>
                                      </td>
                                      <td className="py-1 text-right tabular-nums">
                                        <MoneyAmount>
                                          {formatMoneyDto(inst.outstanding, fmtLocale)}
                                        </MoneyAmount>
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </>
                        )
                      ) : loan.forecastSchedule.length === 0 ? (
                        <p className="text-xs text-[var(--tr-fg-muted)]">
                          {t("property.forecastEmpty")}
                        </p>
                      ) : (
                        <>
                          <div className="max-h-60 space-y-2 overflow-y-auto sm:hidden">
                            {loan.forecastSchedule.slice(0, 36).map((step) => (
                              <div
                                key={step.month}
                                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-2.5 text-xs"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-semibold tabular-nums">
                                    #{step.month}
                                  </span>
                                  <MoneyAmount className="font-semibold tabular-nums">
                                    {formatMoneyDto(step.payment, fmtLocale)}
                                  </MoneyAmount>
                                </div>
                                <dl className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                                  <div>
                                    <dt className="tr-muted">{t("property.colPrincipal")}</dt>
                                    <dd className="tabular-nums">
                                      <MoneyAmount>
                                        {formatMoneyDto(step.principal, fmtLocale)}
                                      </MoneyAmount>
                                    </dd>
                                  </div>
                                  <div className="text-right">
                                    <dt className="tr-muted">{t("property.colInterest")}</dt>
                                    <dd className="tabular-nums">
                                      <MoneyAmount>
                                        {formatMoneyDto(step.interest, fmtLocale)}
                                      </MoneyAmount>
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="tr-muted">{t("property.colOpening")}</dt>
                                    <dd className="tabular-nums">
                                      <MoneyAmount>
                                        {formatMoneyDto(step.openingBalance, fmtLocale)}
                                      </MoneyAmount>
                                    </dd>
                                  </div>
                                  <div className="text-right">
                                    <dt className="tr-muted">{t("property.colOutstanding")}</dt>
                                    <dd className="tabular-nums">
                                      <MoneyAmount>
                                        {formatMoneyDto(step.outstanding, fmtLocale)}
                                      </MoneyAmount>
                                    </dd>
                                  </div>
                                </dl>
                              </div>
                            ))}
                          </div>
                          <div className="hidden max-h-60 overflow-y-auto overflow-x-auto sm:block">
                            <table className="w-full text-left text-xs">
                              <thead>
                                <tr className="text-[var(--tr-fg-muted)]">
                                  <th className="py-1 pr-3">#</th>
                                  <th className="py-1 pr-3 text-right">
                                    {t("property.colOpening")}
                                  </th>
                                  <th className="py-1 pr-3 text-right">
                                    {t("property.colPrincipal")}
                                  </th>
                                  <th className="py-1 pr-3 text-right">
                                    {t("property.colInterest")}
                                  </th>
                                  <th className="py-1 pr-3 text-right">
                                    {t("property.colTotal")}
                                  </th>
                                  <th className="py-1 text-right">
                                    {t("property.colOutstanding")}
                                  </th>
                                </tr>
                              </thead>
                              <tbody>
                                {loan.forecastSchedule.slice(0, 36).map((step) => (
                                  <tr
                                    key={step.month}
                                    className="border-t border-[var(--tr-border)]/60"
                                  >
                                    <td className="py-1 pr-3 tabular-nums">
                                      {step.month}
                                    </td>
                                    <td className="py-1 pr-3 text-right tabular-nums">
                                      <MoneyAmount>
                                        {formatMoneyDto(step.openingBalance, fmtLocale)}
                                      </MoneyAmount>
                                    </td>
                                    <td className="py-1 pr-3 text-right tabular-nums">
                                      <MoneyAmount>
                                        {formatMoneyDto(step.principal, fmtLocale)}
                                      </MoneyAmount>
                                    </td>
                                    <td className="py-1 pr-3 text-right tabular-nums">
                                      <MoneyAmount>
                                        {formatMoneyDto(step.interest, fmtLocale)}
                                      </MoneyAmount>
                                    </td>
                                    <td className="py-1 pr-3 text-right font-medium tabular-nums">
                                      <MoneyAmount>
                                        {formatMoneyDto(step.payment, fmtLocale)}
                                      </MoneyAmount>
                                    </td>
                                    <td className="py-1 text-right tabular-nums">
                                      <MoneyAmount>
                                        {formatMoneyDto(step.outstanding, fmtLocale)}
                                      </MoneyAmount>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Section 3: Interactive Debt Payoff Planner (Avalanche vs Snowball — collapsed when 0 active loans) */}
      <Collapsible
        defaultOpen={(payoff?.activeDebtCount ?? 0) > 0}
        key={`planner-${(payoff?.activeDebtCount ?? 0) > 0 ? "active" : "empty"}`}
      >
        <Card data-testid="property-planner-card">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="flex items-center gap-2 text-base">
                  <Calculator
                    className="h-4 w-4 text-[var(--tr-accent)]"
                    aria-hidden="true"
                  />
                  {t("property.plannerTitle")}
                </CardTitle>
                <CardDescription>
                  {t("property.plannerDescription")}
                </CardDescription>
              </div>
              {!payoff || payoff.activeDebtCount === 0 ? (
                <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="property-planner-toggle"
                  >
                    <span>{t("property.plannerToggle")}</span>
                    <ChevronDown className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </CollapsibleTrigger>
              ) : null}
            </div>
          </CardHeader>
          <CollapsibleContent>
            <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-56">
              <label
                htmlFor="debt-extra-monthly"
                className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]"
              >
                {t("property.extraMonthlyLabel", {
                  currency: payoff?.baseCurrency ?? baseCurrency,
                })}
              </label>
              <input
                id="debt-extra-monthly"
                type="text"
                inputMode="decimal"
                value={extraMonthlyInput}
                onChange={(e) => setExtraMonthlyInput(e.target.value)}
                className={CONTROL_INPUT_CLASS}
              />
            </div>
            <Button
              variant="primary"
              onClick={() => void handleSimulatePayoff()}
              disabled={simulating}
              data-testid="simulate-payoff-btn"
            >
              {simulating ? t("property.simulating") : t("property.simulate")}
            </Button>
          </div>

          {!payoff || payoff.activeDebtCount === 0 ? (
            <p className="text-sm text-[var(--tr-fg-muted)]">
              {t("property.plannerEmpty")}
            </p>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3">
                  <div className="text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("property.baselineCard")}
                  </div>
                  <div className="mt-1 text-lg font-semibold tabular-nums">
                    {t("property.monthsCount", { months: payoff.baselineMonths })}
                  </div>
                  <div className="text-xs tabular-nums text-[var(--tr-fg-muted)]">
                    {t("property.totalInterestLabel", {
                      amount: formatMoneyDto(
                        payoff.baselineTotalInterest,
                        fmtLocale,
                      ),
                    })}
                  </div>
                  <div className="text-xs text-[var(--tr-fg-muted)]">
                    {t("property.debtFreeDateLabel", {
                      date: payoff.baselineDebtFreeDate ?? "—",
                    })}
                  </div>
                </div>

                {[payoff.avalanche, payoff.snowball].map((plan) => (
                  <div
                    key={plan.strategy}
                    className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[var(--tr-fg-muted)]">
                        {t(`property.strategies.${plan.strategy}`)}
                      </span>
                      {payoff.recommendedStrategy === plan.strategy ? (
                        <Badge variant="accent">
                          {t("property.recommendedBadge")}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="mt-1 text-lg font-semibold tabular-nums">
                      {t("property.monthsCount", { months: plan.months })}
                    </div>
                    <div className="text-xs tabular-nums text-[var(--tr-success)]">
                      {t("property.savedSummary", {
                        interest: formatMoneyDto(plan.interestSaved, fmtLocale),
                        months: plan.monthsSaved,
                      })}
                    </div>
                    <div className="text-xs text-[var(--tr-fg-muted)]">
                      {t("property.debtFreeDateLabel", {
                        date: plan.debtFreeDate ?? "—",
                      })}
                    </div>
                  </div>
                ))}
              </div>

              <div className="space-y-2 sm:hidden">
                {payoff.avalanche.timeline.map((item) => (
                  <div
                    key={item.loanId}
                    className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">{item.name}</span>
                      <span className="tabular-nums text-[var(--tr-fg-muted)]">
                        {formatBpsPercent(item.annualRateBps)}
                      </span>
                    </div>
                    <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                      <div>
                        <dt className="tr-muted">{t("property.colBalance")}</dt>
                        <dd className="font-medium tabular-nums">
                          <MoneyAmount>
                            {formatMoneyDto(item.initialBalance, fmtLocale)}
                          </MoneyAmount>
                        </dd>
                      </div>
                      <div className="text-right">
                        <dt className="tr-muted">{t("property.colInterest")}</dt>
                        <dd className="font-medium tabular-nums">
                          <MoneyAmount>
                            {formatMoneyDto(item.totalInterest, fmtLocale)}
                          </MoneyAmount>
                        </dd>
                      </div>
                      <div>
                        <dt className="tr-muted">{t("property.colPayoffMonth")}</dt>
                        <dd className="tabular-nums">{item.payoffMonth}</dd>
                      </div>
                      <div className="text-right">
                        <dt className="tr-muted">{t("property.colDebtFreeDate")}</dt>
                        <dd className="tabular-nums">{item.debtFreeDate ?? "—"}</dd>
                      </div>
                    </dl>
                  </div>
                ))}
              </div>
              <div className="hidden overflow-x-auto sm:block">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="text-[var(--tr-fg-muted)]">
                      <th className="py-1.5 pr-3">{t("property.colLoan")}</th>
                      <th className="py-1.5 pr-3 text-right">
                        {t("property.colBalance")}
                      </th>
                      <th className="py-1.5 pr-3 text-right">
                        {t("property.colRate")}
                      </th>
                      <th className="py-1.5 pr-3 text-right">
                        {t("property.colPayoffMonth")}
                      </th>
                      <th className="py-1.5 pr-3 text-right">
                        {t("property.colDebtFreeDate")}
                      </th>
                      <th className="py-1.5 text-right">
                        {t("property.colInterest")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {payoff.avalanche.timeline.map((item) => (
                      <tr
                        key={item.loanId}
                        className="border-t border-[var(--tr-border)]/60"
                      >
                        <td className="py-1.5 pr-3 font-medium">{item.name}</td>
                        <td className="py-1.5 pr-3 text-right tabular-nums">
                          <MoneyAmount>
                            {formatMoneyDto(item.initialBalance, fmtLocale)}
                          </MoneyAmount>
                        </td>
                        <td className="py-1.5 pr-3 text-right tabular-nums">
                          {formatBpsPercent(item.annualRateBps)}
                        </td>
                        <td className="py-1.5 pr-3 text-right tabular-nums">
                          {item.payoffMonth}
                        </td>
                        <td className="py-1.5 pr-3 text-right tabular-nums">
                          {item.debtFreeDate ?? "—"}
                        </td>
                        <td className="py-1.5 text-right tabular-nums">
                          <MoneyAmount>
                            {formatMoneyDto(item.totalInterest, fmtLocale)}
                          </MoneyAmount>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
            </CardContent>
          </CollapsibleContent>
        </Card>
      </Collapsible>

      {/* Dialog: Create / Edit Property */}
      <Dialog open={propDialogOpen} onOpenChange={setPropDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editingProp
                ? t("property.editProperty")
                : t("property.addProperty")}
            </DialogTitle>
            <DialogDescription>
              {t("property.propertyDialogDesc")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {propFormError ? (
              <p className="text-sm text-[var(--tr-danger)]" role="alert">
                {propFormError}
              </p>
            ) : null}
            {!editingProp ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("property.fields.visibility")}
                  </label>
                  <Select
                    value={propVisibility}
                    onValueChange={(v) => setPropVisibility(v as Visibility)}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value="private">
                          {t("property.visPrivate")}
                        </SelectItem>
                        <SelectItem value="shared">
                          {t("property.visShared")}
                        </SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("property.fields.currency")}
                  </label>
                  <Select value={propCurrency} onValueChange={setPropCurrency}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {CURRENCIES.map((c) => (
                          <SelectItem key={c} value={c}>
                            {c}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.kind")}
                </label>
                <Select
                  value={propKind}
                  onValueChange={(v) => setPropKind(v as PropertyAssetKind)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {PROPERTY_ASSET_KINDS.map((k) => (
                        <SelectItem key={k} value={k}>
                          {t(`property.assetKinds.${k}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.name")}
                </label>
                <input
                  type="text"
                  value={propName}
                  onChange={(e) => setPropName(e.target.value)}
                  className={CONTROL_INPUT_CLASS}
                />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.acquiredOn")}
                </label>
                <input
                  type="date"
                  value={propAcquiredOn}
                  onChange={(e) => setPropAcquiredOn(e.target.value)}
                  className={CONTROL_INPUT_CLASS}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.acquisitionCost")}
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={propCost}
                  onChange={(e) => setPropCost(e.target.value)}
                  className={CONTROL_INPUT_CLASS}
                />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.disposedOn")}
                </label>
                <input
                  type="date"
                  value={propDisposedOn}
                  onChange={(e) => setPropDisposedOn(e.target.value)}
                  className={CONTROL_INPUT_CLASS}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.disposalProceeds")}
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={propProceeds}
                  onChange={(e) => setPropProceeds(e.target.value)}
                  className={CONTROL_INPUT_CLASS}
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                {t("property.fields.notes")}
              </label>
              <input
                type="text"
                value={propNotes}
                onChange={(e) => setPropNotes(e.target.value)}
                className={CONTROL_INPUT_CLASS}
              />
            </div>
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="secondary">{t("common.cancel")}</Button>
            </DialogClose>
            <Button
              variant="primary"
              disabled={savingProp}
              onClick={() => void handleSaveProperty()}
            >
              {savingProp ? t("common.saving") : t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog: Record Appraisal */}
      <Dialog
        open={appraisalTarget !== null}
        onOpenChange={(open) => {
          if (!open) setAppraisalTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("property.addAppraisal")}</DialogTitle>
            <DialogDescription>{appraisalTarget?.name ?? ""}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {appraisalError ? (
              <p className="text-sm text-[var(--tr-danger)]" role="alert">
                {appraisalError}
              </p>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.colDate")}
                </label>
                <input
                  type="date"
                  value={appraisalDay}
                  onChange={(e) => setAppraisalDay(e.target.value)}
                  className={CONTROL_INPUT_CLASS}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.colValue")} ({appraisalTarget?.currency ?? baseCurrency})
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={appraisalValue}
                  onChange={(e) => setAppraisalValue(e.target.value)}
                  className={CONTROL_INPUT_CLASS}
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                {t("property.colMethod")}
              </label>
              <Select
                value={appraisalMethod}
                onValueChange={(v) => setAppraisalMethod(v as AppraisalMethod)}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {APPRAISAL_METHODS.map((m) => (
                      <SelectItem key={m} value={m}>
                        {t(`property.methods.${m}`)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                {t("property.fields.notes")}
              </label>
              <input
                type="text"
                value={appraisalNotes}
                onChange={(e) => setAppraisalNotes(e.target.value)}
                className={CONTROL_INPUT_CLASS}
              />
            </div>
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="secondary">{t("common.cancel")}</Button>
            </DialogClose>
            <Button
              variant="primary"
              disabled={savingAppraisal}
              onClick={() => void handleSaveAppraisal()}
            >
              {savingAppraisal ? t("common.saving") : t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog: Create / Edit Loan */}
      <Dialog open={loanDialogOpen} onOpenChange={setLoanDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editingLoan ? t("property.editLoan") : t("property.addLoan")}
            </DialogTitle>
            <DialogDescription>
              {t("property.loanDialogDesc")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {loanFormError ? (
              <p className="text-sm text-[var(--tr-danger)]" role="alert">
                {loanFormError}
              </p>
            ) : null}
            {!editingLoan ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("property.fields.visibility")}
                  </label>
                  <Select
                    value={loanVisibility}
                    onValueChange={(v) => setLoanVisibility(v as Visibility)}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value="private">
                          {t("property.visPrivate")}
                        </SelectItem>
                        <SelectItem value="shared">
                          {t("property.visShared")}
                        </SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("property.fields.currency")}
                  </label>
                  <Select value={loanCurrency} onValueChange={setLoanCurrency}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {CURRENCIES.map((c) => (
                          <SelectItem key={c} value={c}>
                            {c}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.name")}
                </label>
                <input
                  type="text"
                  value={loanName}
                  onChange={(e) => setLoanName(e.target.value)}
                  className={CONTROL_INPUT_CLASS}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.lender")}
                </label>
                <input
                  type="text"
                  value={loanLender}
                  onChange={(e) => setLoanLender(e.target.value)}
                  className={CONTROL_INPUT_CLASS}
                />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.kind")}
                </label>
                <Select
                  value={loanKind}
                  onValueChange={(v) => setLoanKind(v as LoanKind)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {LOAN_KINDS.map((k) => (
                        <SelectItem key={k} value={k}>
                          {t(`property.loanKinds.${k}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.prepaymentMode")}
                </label>
                <Select
                  value={loanMode}
                  onValueChange={(v) => setLoanMode(v as LoanScheduleMode)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {LOAN_SCHEDULE_MODES.map((m) => (
                        <SelectItem key={m} value={m}>
                          {t(`property.modes.${m}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>
            {!editingLoan ? (
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("property.fields.principal")}
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={loanPrincipal}
                    onChange={(e) => setLoanPrincipal(e.target.value)}
                    className={CONTROL_INPUT_CLASS}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("property.fields.ratePct")}
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={loanRatePct}
                    onChange={(e) => setLoanRatePct(e.target.value)}
                    className={CONTROL_INPUT_CLASS}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("property.fields.termMonths")}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={1200}
                    value={loanTermMonths}
                    onChange={(e) => setLoanTermMonths(e.target.value)}
                    className={CONTROL_INPUT_CLASS}
                  />
                </div>
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("property.fields.ratePct")}
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={loanRatePct}
                    onChange={(e) => setLoanRatePct(e.target.value)}
                    className={CONTROL_INPUT_CLASS}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("property.fields.remainingMonths")}
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={1200}
                    value={loanRemainingMonths}
                    onChange={(e) => setLoanRemainingMonths(e.target.value)}
                    className={CONTROL_INPUT_CLASS}
                  />
                </div>
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.linkedProperty")}
                </label>
                <Select value={loanPropertyId} onValueChange={setLoanPropertyId}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="none">
                        {t("property.noneProperty")}
                      </SelectItem>
                      {(overview?.properties ?? []).map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              {!editingLoan ? (
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("property.fields.startedOn")}
                  </label>
                  <input
                    type="date"
                    value={loanStartedOn}
                    onChange={(e) => setLoanStartedOn(e.target.value)}
                    className={CONTROL_INPUT_CLASS}
                  />
                </div>
              ) : null}
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                {t("property.fields.notes")}
              </label>
              <input
                type="text"
                value={loanNotes}
                onChange={(e) => setLoanNotes(e.target.value)}
                className={CONTROL_INPUT_CLASS}
              />
            </div>
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="secondary">{t("common.cancel")}</Button>
            </DialogClose>
            <Button
              variant="primary"
              disabled={savingLoan}
              onClick={() => void handleSaveLoan()}
            >
              {savingLoan ? t("common.saving") : t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog: Record Loan Payment / Prepayment */}
      <Dialog
        open={paymentTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPaymentTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("property.recordPayment")}</DialogTitle>
            <DialogDescription>{paymentTarget?.name ?? ""}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {payFormError ? (
              <p className="text-sm text-[var(--tr-danger)]" role="alert">
                {payFormError}
              </p>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.colDate")}
                </label>
                <input
                  type="date"
                  value={payDay}
                  onChange={(e) => setPayDay(e.target.value)}
                  className={CONTROL_INPUT_CLASS}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.extraPrepayment")} ({paymentTarget?.currency ?? baseCurrency})
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={payExtra}
                  onChange={(e) => setPayExtra(e.target.value)}
                  className={CONTROL_INPUT_CLASS}
                />
              </div>
            </div>
            <div className="flex items-center justify-between rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-3 py-2">
              <span className="text-xs font-medium text-[var(--tr-fg)]">
                {t("property.fields.extraOnly")}
              </span>
              <Switch
                checked={payExtraOnly}
                onCheckedChange={setPayExtraOnly}
              />
            </div>
            {!payExtraOnly ? (
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                  {t("property.fields.paymentOverride")}
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={payOverride}
                  onChange={(e) => setPayOverride(e.target.value)}
                  className={CONTROL_INPUT_CLASS}
                />
              </div>
            ) : null}
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--tr-fg-muted)]">
                {t("property.fields.notes")}
              </label>
              <input
                type="text"
                value={payNotes}
                onChange={(e) => setPayNotes(e.target.value)}
                className={CONTROL_INPUT_CLASS}
              />
            </div>
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="secondary">{t("common.cancel")}</Button>
            </DialogClose>
            <Button
              variant="primary"
              disabled={savingPay}
              onClick={() => void handleSavePayment()}
            >
              {savingPay ? t("common.saving") : t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
