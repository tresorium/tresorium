import {
  CRYPTO_CHAINS,
  CRYPTO_MANUAL_CHAINS,
  type CryptoChain,
  type CryptoManualChain,
  type CryptoReconciliationChoice,
  currencyScale,
  detectCryptoSecretInput,
  minor,
  parseCryptoDecimalQty,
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
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  Coins,
  FileSpreadsheet,
  GitCompare,
  Plug,
  Plus,
  RefreshCw,
  ShieldAlert,
  TrendingUp,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { summarizeCryptoHoldings } from "../lib/cryptoSummary.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import {
  buildCryptoOverviewQueryParams,
  type CryptoAssetPriceSeriesDto,
  cryptoPriceSeriesKey,
  formatQuoteDecimalPrice,
} from "./cryptoQuoteUtils.js";

export interface CryptoProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view?: View;
  readonly investmentsModuleEnabled: boolean;
  readonly onOpenSetup: () => void;
  readonly onNavigate?: (path: string) => void;
}

interface CryptoQtyDto {
  readonly atoms: string;
  readonly scale: number;
}

interface MoneyDto {
  readonly minor: string;
  readonly currency: string;
}

interface CryptoBalanceObservationDto {
  readonly id: string;
  readonly addressId: string;
  readonly chain: CryptoChain;
  readonly coingeckoId: string;
  readonly observedAt: string;
  readonly quantity: CryptoQtyDto;
  readonly provider: string;
  readonly createdAt: string;
}

interface CryptoAddressDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly chain: CryptoChain;
  readonly address: string;
  readonly label: string;
  readonly coingeckoId: string;
  readonly nativeSymbol: string;
  readonly disclosureAcknowledgedAt: string;
  readonly latestQuantity: CryptoQtyDto | null;
  readonly latestObservedAt: string | null;
  readonly latestProvider: string | null;
  readonly reconciliationStatus:
    | "aligned"
    | "conflict"
    | "resolved"
    | "pending_observation";
  readonly reconciliationChoice: CryptoReconciliationChoice | null;
  readonly reconciledAt: string | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string;
  readonly valuation: MoneyDto | null;
  readonly observations: readonly CryptoBalanceObservationDto[];
}

interface CryptoManualPositionDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly source: "manual" | "exchange_csv";
  readonly tradeKind: "buy" | "sell" | "deposit" | "withdrawal" | "fee";
  readonly chain: CryptoManualChain;
  readonly coingeckoId: string;
  readonly symbol: string;
  readonly quantity: CryptoQtyDto;
  readonly costBasis: MoneyDto | null;
  readonly fee: MoneyDto | null;
  readonly acquiredAt: string;
  readonly taxDay: string;
  readonly externalId: string | null;
  readonly notes: string | null;
  readonly createdAt: string;
  readonly valuation: MoneyDto | null;
}

interface CryptoAssetReconciliationDto {
  readonly scopeId: string;
  readonly visibility: Visibility;
  readonly chain: CryptoManualChain;
  readonly coingeckoId: string;
  readonly symbol: string;
  readonly scale: number;
  readonly manualAtoms: string;
  readonly observedAtoms: string | null;
  readonly deltaAtoms: string;
  readonly status:
    | "aligned"
    | "conflict"
    | "resolved"
    | "pending_observation"
    | "manual_only";
  readonly requiresReconciliation: boolean;
  readonly choice: CryptoReconciliationChoice | null;
  readonly reconciledAt: string | null;
  readonly note: string | null;
  readonly latestObservedAt: string | null;
  readonly observedAddressCount: number;
  readonly manualPositionCount: number;
}

interface CryptoOverviewResponseDto {
  readonly view: View;
  readonly canWrite: boolean;
  readonly valuationCurrency: string;
  readonly addresses: readonly CryptoAddressDto[];
  readonly manualPositions: readonly CryptoManualPositionDto[];
  readonly reconciliations: readonly CryptoAssetReconciliationDto[];
  readonly assetPrices: readonly CryptoAssetPriceSeriesDto[];
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

const TEXTAREA_CLASS =
  "w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 font-mono text-xs text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

const CSV_TEMPLATE = [
  "timestamp,pair,side,quantity,price,fee,currency,external_id",
  "2026-01-15T10:30:00Z,BTC/PLN,buy,0.025,410000,25,PLN,ex-btc-1",
].join("\n");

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

function currentLocalDateTimeInput(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function formatQtyAtoms(
  atomsText: string,
  scale: number,
  fmtLocale: string,
): string {
  const trimmed = atomsText.trim();
  const isNeg = trimmed.startsWith("-");
  const absDigits =
    (isNeg ? trimmed.slice(1) : trimmed).replace(/^0+/, "") || "0";
  const sign = isNeg ? "−" : "";
  const intFmt = new Intl.NumberFormat(fmtLocale, {
    maximumFractionDigits: 0,
  });
  if (scale <= 0) {
    return `${sign}${intFmt.format(BigInt(absDigits))}`;
  }
  const padded = absDigits.padStart(scale + 1, "0");
  const intPart = padded.slice(0, padded.length - scale);
  const fracPart = padded.slice(padded.length - scale).replace(/0+$/, "");
  const formattedInt = intFmt.format(BigInt(intPart));
  if (!fracPart) return `${sign}${formattedInt}`;
  const decimalSep =
    new Intl.NumberFormat(fmtLocale)
      .formatToParts(1.1)
      .find((p) => p.type === "decimal")?.value ?? ".";
  return `${sign}${formattedInt}${decimalSep}${fracPart}`;
}

function formatMoneyDto(m: MoneyDto, fmtLocale: string): string {
  return formatMoney({ minor: BigInt(m.minor), currency: m.currency }, fmtLocale);
}

function formatIsoShort(iso: string, fmtLocale: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso.slice(0, 10);
  return new Intl.DateTimeFormat(fmtLocale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed);
}

function chainLabel(
  chain: CryptoManualChain,
  t: (key: string) => string,
): string {
  switch (chain) {
    case "bitcoin":
      return "Bitcoin (BTC)";
    case "ethereum":
      return "Ethereum (ETH)";
    case "base":
      return "Base (ETH)";
    case "arbitrum":
      return "Arbitrum (ETH)";
    case "polygon":
      return "Polygon (POL)";
    case "solana":
      return "Solana (SOL)";
    case "other":
      return t("crypto.chains.other");
  }
}

function reconciliationBadgeVariant(
  status: CryptoAssetReconciliationDto["status"],
): "accent" | "warn" | "danger" | "outline" {
  switch (status) {
    case "aligned":
      return "accent";
    case "conflict":
      return "danger";
    case "resolved":
      return "warn";
    case "pending_observation":
    case "manual_only":
      return "outline";
  }
}

function formatCryptoQuoteSource(
  source: string,
  t: (key: string) => string,
): string {
  const normalized = source.trim().toLowerCase();
  if (normalized === "manual_entry" || normalized === "manual") {
    return t("crypto.prices.sources.manual_entry");
  }
  if (normalized === "coingecko") {
    return "CoinGecko";
  }
  if (normalized === "exchange_csv") {
    return t("crypto.manual.source.exchange_csv");
  }
  return source;
}

function tradeKindBadgeVariant(
  kind: CryptoManualPositionDto["tradeKind"],
): "accent" | "warn" | "danger" | "outline" {
  switch (kind) {
    case "buy":
    case "deposit":
      return "accent";
    case "sell":
    case "withdrawal":
      return "warn";
    case "fee":
      return "danger";
  }
}

export function Crypto({
  locale,
  baseCurrency,
  view: externalView,
  investmentsModuleEnabled,
  onOpenSetup,
  onNavigate,
}: CryptoProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const view: View = externalView ?? "all";
  const [includeArchived, setIncludeArchived] = React.useState(false);
  const [status, setStatus] = React.useState<
    "loading" | "ready" | "disabled" | "error"
  >("loading");
  const [overview, setOverview] =
    React.useState<CryptoOverviewResponseDto | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [toastMessage, setToastMessage] = React.useState<string | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);

  // Add Public Address Dialog
  const [addrDialogOpen, setAddrDialogOpen] = React.useState(false);
  const [addrChain, setAddrChain] = React.useState<CryptoChain>("bitcoin");
  const [addrValue, setAddrValue] = React.useState("");
  const [addrLabel, setAddrLabel] = React.useState("");
  const [addrVisibility, setAddrVisibility] =
    React.useState<Visibility>("shared");
  const [addrFetchInitial, setAddrFetchInitial] = React.useState(true);
  const [addrAckDisclosure, setAddrAckDisclosure] = React.useState(false);
  const [addrFormError, setAddrFormError] = React.useState<string | null>(null);
  const [savingAddr, setSavingAddr] = React.useState(false);

  // Manual Position Dialog
  const [manualDialogOpen, setManualDialogOpen] = React.useState(false);
  const [manualChain, setManualChain] =
    React.useState<CryptoManualChain>("bitcoin");
  const [manualSymbol, setManualSymbol] = React.useState("BTC");
  const [manualTradeKind, setManualTradeKind] =
    React.useState<CryptoManualPositionDto["tradeKind"]>("buy");
  const [manualQtyText, setManualQtyText] = React.useState("");
  const [manualCostText, setManualCostText] = React.useState("");
  const [manualCostCurrency, setManualCostCurrency] =
    React.useState(baseCurrency);
  const [manualAcquiredAt, setManualAcquiredAt] = React.useState(
    currentLocalDateTimeInput,
  );
  const [manualVisibility, setManualVisibility] =
    React.useState<Visibility>("shared");
  const [manualExternalId, setManualExternalId] = React.useState("");
  const [manualNotes, setManualNotes] = React.useState("");
  const [manualFormError, setManualFormError] = React.useState<string | null>(
    null,
  );
  const [savingManual, setSavingManual] = React.useState(false);

  // Exchange CSV Import Dialog
  const [csvDialogOpen, setCsvDialogOpen] = React.useState(false);
  const [csvText, setCsvText] = React.useState("");
  const [csvVisibility, setCsvVisibility] =
    React.useState<Visibility>("shared");
  const [csvCurrency, setCsvCurrency] = React.useState(baseCurrency);
  const [csvFormError, setCsvFormError] = React.useState<string | null>(null);
  const [importingCsv, setImportingCsv] = React.useState(false);

  const [expandedAddressId, setExpandedAddressId] = React.useState<
    string | null
  >(null);

  const cryptoSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!investmentsModuleEnabled || status !== "ready" || !overview) return [];
    const out: TresoSignalId[] = [];
    if (
      overview.addresses.length === 0 &&
      overview.manualPositions.length === 0
    ) {
      out.push("crypto_no_wallets");
    }
    if (
      overview.reconciliations.some(
        (r) => r.requiresReconciliation || r.status === "conflict",
      )
    ) {
      out.push("crypto_unreconciled_balance");
    }
    return out;
  }, [investmentsModuleEnabled, status, overview]);

  useTresoScreen({
    screenId: "crypto",
    subTab: addrDialogOpen
      ? "address"
      : manualDialogOpen
        ? "manual"
        : overview?.reconciliations.some((r) => r.requiresReconciliation)
          ? "reconciliations"
          : "overview",
    realSignals: cryptoSignals,
    dataState:
      !investmentsModuleEnabled || status === "disabled" ? "disabled" : status,
  });

  const mapServerError = React.useCallback(
    (httpStatus: number, code?: string): string => {
      switch (code) {
        case "CRYPTO_SECRET_FORBIDDEN":
          return t("crypto.errors.secretForbidden");
        case "CARD_SECRET_FORBIDDEN":
          return t("crypto.errors.cardSecretForbidden");
        case "PROVIDER_DISCLOSURE_REQUIRED":
          return t("crypto.errors.disclosureRequired");
        case "INVALID_CRYPTO_ADDRESS":
          return t("crypto.errors.invalidAddress");
        case "UNSUPPORTED_CRYPTO_CHAIN":
          return t("crypto.errors.unsupportedChain");
        case "DUPLICATE_CRYPTO_ADDRESS":
          return t("crypto.errors.duplicateAddress");
        case "RPC_CHAIN_MISMATCH":
        case "CHAIN_ID_MISMATCH":
          return t("crypto.errors.chainMismatch");
        case "DUPLICATE_EXTERNAL_ID":
          return t("crypto.errors.duplicateExternalId");
        case "COINGECKO_ID_MISMATCH":
          return t("crypto.errors.coingeckoMismatch");
        case "INVALID_AMOUNT":
          return t("crypto.errors.invalidQuantity");
        case "INVALID_EXCHANGE_CSV":
          return t("crypto.errors.invalidCsv");
        case "MODULE_DISABLED":
          return t("crypto.errors.moduleDisabled");
        default:
          if (httpStatus === 403) return t("crypto.errors.forbidden");
          return t("crypto.errors.generic");
      }
    },
    [t],
  );

  const loadOverview = React.useCallback(
    async (
      targetView: View,
      showArchived: boolean,
      signal?: AbortSignal,
    ): Promise<void> => {
      if (!investmentsModuleEnabled) {
        setStatus("disabled");
        return;
      }
      setStatus("loading");
      try {
        const qs = buildCryptoOverviewQueryParams({
          view: targetView,
          baseCurrency,
          includeArchived: showArchived,
          visibilityState:
            typeof document !== "undefined"
              ? document.visibilityState
              : undefined,
        });
        const res = await fetch(`/api/v1/crypto/overview?${qs.toString()}`, {
          credentials: "include",
          cache: "no-store",
          ...(signal ? { signal } : {}),
        });
        if (signal?.aborted) return;
        if (res.status === 403) {
          const err = (await res.json().catch(() => null)) as {
            code?: string;
          } | null;
          if (err?.code === "MODULE_DISABLED") {
            setStatus("disabled");
            return;
          }
        }
        if (!res.ok) {
          setStatus("error");
          return;
        }
        const json = (await res.json()) as CryptoOverviewResponseDto;
        if (signal?.aborted) return;
        setOverview(json);
        setStatus("ready");
      } catch {
        if (!signal?.aborted) {
          setStatus("error");
        }
      }
    },
    [baseCurrency, investmentsModuleEnabled],
  );

  React.useEffect(() => {
    const controller = new AbortController();
    void loadOverview(view, includeArchived, controller.signal);
    return () => controller.abort();
  }, [includeArchived, loadOverview, view]);

  const canMutate =
    investmentsModuleEnabled &&
    status === "ready" &&
    Boolean(overview?.canWrite);

  const handleRegisterAddress = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setAddrFormError(null);
    const trimmedAddr = addrValue.trim();
    const trimmedLabel = addrLabel.trim();

    if (
      detectCryptoSecretInput(trimmedAddr, { mode: "address" }) !== null ||
      detectCryptoSecretInput(trimmedLabel, { mode: "prose" }) !== null
    ) {
      setAddrFormError(t("crypto.errors.secretForbidden"));
      return;
    }
    if (!addrAckDisclosure) {
      setAddrFormError(t("crypto.errors.disclosureRequired"));
      return;
    }
    if (!trimmedAddr || !trimmedLabel) {
      setAddrFormError(t("crypto.errors.invalidAddress"));
      return;
    }

    setSavingAddr(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/crypto/addresses", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("crypto-addr"),
        },
        body: JSON.stringify({
          chain: addrChain,
          address: trimmedAddr,
          label: trimmedLabel,
          visibility: addrVisibility,
          acknowledgeProviderDisclosure: addrAckDisclosure,
          fetchInitialBalance: addrFetchInitial,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setAddrFormError(mapServerError(res.status, err?.code));
        return;
      }
      setAddrDialogOpen(false);
      setAddrValue("");
      setAddrLabel("");
      setAddrAckDisclosure(false);
      setToastMessage(t("crypto.toasts.addressAdded"));
      setActionError(null);
      await loadOverview(view, includeArchived);
    } catch {
      setAddrFormError(t("crypto.errors.generic"));
    } finally {
      setSavingAddr(false);
    }
  };

  const handleRefreshAddress = async (addressId: string): Promise<void> => {
    setActionError(null);
    setBusyId(`refresh-${addressId}`);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/crypto/addresses/${addressId}/refresh`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("crypto-refresh"),
        },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setActionError(mapServerError(res.status, err?.code));
        return;
      }
      setToastMessage(t("crypto.toasts.balanceRefreshed"));
      await loadOverview(view, includeArchived);
    } catch {
      setActionError(t("crypto.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  const handleArchiveAddress = async (addressId: string): Promise<void> => {
    setActionError(null);
    setBusyId(`archive-${addressId}`);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/crypto/addresses/${addressId}`, {
        method: "DELETE",
        credentials: "include",
        cache: "no-store",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("crypto-archive"),
        },
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setActionError(mapServerError(res.status, err?.code));
        return;
      }
      setToastMessage(t("crypto.toasts.addressArchived"));
      await loadOverview(view, includeArchived);
    } catch {
      setActionError(t("crypto.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateManualPosition = async (
    e: React.FormEvent,
  ): Promise<void> => {
    e.preventDefault();
    setManualFormError(null);
    const trimmedSym = manualSymbol.trim().toUpperCase();
    const trimmedExt = manualExternalId.trim();
    const trimmedNotes = manualNotes.trim();
    if (
      detectCryptoSecretInput(trimmedSym, { mode: "prose" }) !== null ||
      (trimmedExt &&
        detectCryptoSecretInput(trimmedExt, { mode: "address" }) !== null) ||
      (trimmedNotes &&
        detectCryptoSecretInput(trimmedNotes, { mode: "prose" }) !== null)
    ) {
      setManualFormError(t("crypto.errors.secretForbidden"));
      return;
    }

    let qtyAtoms: bigint;
    let qtyScale: number;
    try {
      const parsedQty = parseCryptoDecimalQty(manualQtyText.trim(), {
        minScale: 8,
        allowZero: manualTradeKind === "fee",
      });
      qtyAtoms = parsedQty.atoms;
      qtyScale = parsedQty.scale;
    } catch {
      setManualFormError(t("crypto.errors.invalidQuantity"));
      return;
    }

    let costBasis: { minor: string; currency: string } | undefined;
    if (manualCostText.trim().length > 0) {
      try {
        const cur = manualCostCurrency.trim().toUpperCase() || baseCurrency;
        void currencyScale(cur);
        const amountMinor = minor(
          manualCostText.trim().replace(",", "."),
          cur,
        );
        if (amountMinor < 0n) {
          setManualFormError(t("crypto.errors.invalidQuantity"));
          return;
        }
        costBasis = { minor: amountMinor.toString(10), currency: cur };
      } catch {
        setManualFormError(t("crypto.errors.invalidQuantity"));
        return;
      }
    }

    const parsedDate = new Date(manualAcquiredAt);
    if (Number.isNaN(parsedDate.getTime())) {
      setManualFormError(t("crypto.errors.invalidQuantity"));
      return;
    }

    setSavingManual(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/crypto/manual-positions", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("crypto-manual"),
        },
        body: JSON.stringify({
          visibility: manualVisibility,
          chain: manualChain,
          symbol: trimmedSym,
          tradeKind: manualTradeKind,
          quantity: { atoms: qtyAtoms.toString(10), scale: qtyScale },
          ...(costBasis ? { costBasis } : {}),
          acquiredAt: parsedDate.toISOString(),
          ...(trimmedExt ? { externalId: trimmedExt } : {}),
          ...(trimmedNotes ? { notes: trimmedNotes } : {}),
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setManualFormError(mapServerError(res.status, err?.code));
        return;
      }
      setManualDialogOpen(false);
      setManualQtyText("");
      setManualCostText("");
      setManualExternalId("");
      setManualNotes("");
      setToastMessage(t("crypto.toasts.manualAdded"));
      setActionError(null);
      await loadOverview(view, includeArchived);
    } catch {
      setManualFormError(t("crypto.errors.generic"));
    } finally {
      setSavingManual(false);
    }
  };

  const handleImportCsv = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setCsvFormError(null);
    const trimmed = csvText.trim();
    if (!trimmed) {
      setCsvFormError(t("crypto.errors.invalidCsv"));
      return;
    }
    if (detectCryptoSecretInput(trimmed, { mode: "prose" }) !== null) {
      setCsvFormError(t("crypto.errors.secretForbidden"));
      return;
    }

    setImportingCsv(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/crypto/exchange-csv/import", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("crypto-csv"),
        },
        body: JSON.stringify({
          csvText: trimmed,
          visibility: csvVisibility,
          defaultCurrency: csvCurrency.trim().toUpperCase() || baseCurrency,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setCsvFormError(mapServerError(res.status, err?.code));
        return;
      }
      const data = (await res.json()) as {
        importedCount: number;
        duplicateCount: number;
      };
      setCsvDialogOpen(false);
      setCsvText("");
      setToastMessage(
        t("crypto.toasts.csvImported", {
          imported: data.importedCount,
          duplicates: data.duplicateCount,
        }),
      );
      setActionError(null);
      await loadOverview(view, includeArchived);
    } catch {
      setCsvFormError(t("crypto.errors.generic"));
    } finally {
      setImportingCsv(false);
    }
  };

  const handleReconcile = async (
    rec: CryptoAssetReconciliationDto,
    choice: CryptoReconciliationChoice,
  ): Promise<void> => {
    if (rec.chain === "other") return;
    setActionError(null);
    setBusyId(`reconcile-${rec.scopeId}-${rec.chain}-${rec.coingeckoId}`);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/crypto/reconcile", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("crypto-reconcile"),
        },
        body: JSON.stringify({
          visibility: rec.visibility,
          chain: rec.chain,
          coingeckoId: rec.coingeckoId,
          choice,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setActionError(mapServerError(res.status, err?.code));
        return;
      }
      setToastMessage(t("crypto.toasts.reconciled"));
      await loadOverview(view, includeArchived);
    } catch {
      setActionError(t("crypto.errors.generic"));
    } finally {
      setBusyId(null);
    }
  };

  const [addressesOpen, setAddressesOpen] = React.useState(false);

  const cryptoSummary = React.useMemo(() => {
    if (!overview) {
      return {
        manualTotalMinor: 0n,
        manualOpenAssetCount: 0,
        manualValuedCount: 0,
        manualUnvaluedCount: 0,
        manualAllClosed: false,
        observedTotalMinor: 0n,
        observedValuedCount: 0,
      };
    }
    return summarizeCryptoHoldings({
      manualPositions: overview.manualPositions,
      addresses: overview.addresses,
      assetPrices: overview.assetPrices,
      baseCurrency,
    });
  }, [overview, baseCurrency]);

  if (!investmentsModuleEnabled || status === "disabled") {
    return (
      <StatePanel
        state="empty"
        testId="crypto-module-disabled"
        title={t("crypto.disabledTitle")}
        description={t("crypto.disabledDescription")}
        action={
          <Button variant="primary" size="sm" onClick={onOpenSetup}>
            {t("crypto.enableModuleAction")}
          </Button>
        }
      />
    );
  }

  const conflicts =
    overview?.reconciliations.filter((r) => r.status === "conflict") ?? [];

  return (
    <div className="space-y-6" data-testid="crypto-page">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Coins
              className="h-5 w-5 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h1 className="tr-page-title">{t("crypto.title")}</h1>
          </div>
          <p className="text-sm text-[var(--tr-fg-muted)]">
            {t("crypto.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-xs text-[var(--tr-fg-muted)]">
            <Switch
              checked={includeArchived}
              onCheckedChange={setIncludeArchived}
              aria-label={t("crypto.includeArchived")}
            />
            <span>{t("crypto.includeArchived")}</span>
          </label>
          {onNavigate ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onNavigate("/valuations")}
                data-testid="crypto-open-valuations-btn"
              >
                <TrendingUp className="h-4 w-4" aria-hidden="true" />
                {t("crypto.actions.updateValuations")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onNavigate("/connections")}
                data-testid="crypto-open-connections-btn"
              >
                <Plug className="h-4 w-4" aria-hidden="true" />
                {t("crypto.actions.openConnections")}
              </Button>
            </>
          ) : null}
          {canMutate ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setCsvFormError(null);
                  setCsvDialogOpen(true);
                }}
                data-testid="crypto-open-csv-dialog"
              >
                <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
                {t("crypto.actions.importCsv")}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setManualFormError(null);
                  setManualDialogOpen(true);
                }}
                data-testid="crypto-open-manual-dialog"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                {t("crypto.actions.addManual")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  setAddrFormError(null);
                  setAddrAckDisclosure(false);
                  setAddrDialogOpen(true);
                }}
                data-testid="crypto-open-address-dialog"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                {t("crypto.actions.addAddress")}
              </Button>
            </>
          ) : null}
        </div>
      </header>

      {toastMessage ? (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-accent)] bg-[var(--tr-surface)] px-4 py-2 text-sm text-[var(--tr-fg)]"
        >
          <span className="flex items-center gap-2">
            <CheckCircle2
              className="h-4 w-4 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            {toastMessage}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setToastMessage(null)}
          >
            ×
          </Button>
        </div>
      ) : null}

      {actionError ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-danger)] bg-[var(--tr-surface)] px-4 py-2 text-sm text-[var(--tr-danger)]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{actionError}</span>
        </div>
      ) : null}

      {status === "loading" ? (
        <StatePanel
          state="loading"
          testId="crypto-loading-state"
          title={t("crypto.loadingTitle")}
          description={t("crypto.loadingDescription")}
        />
      ) : status === "error" || !overview ? (
        <StatePanel
          state="error"
          testId="crypto-error-state"
          title={t("crypto.errorTitle")}
          description={t("crypto.errorDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => void loadOverview(view, includeArchived)}
            >
              {t("crypto.actions.retry")}
            </Button>
          }
        />
      ) : (
        <div className="space-y-6">
          {/* Compact 2-col Holdings Summary KPI Strip */}
          <section
            className="grid grid-cols-2 gap-3"
            data-testid="crypto-kpi-strip"
            aria-label={t("crypto.title")}
          >
            <Card>
              <CardContent className="pt-4">
                <p className="tr-muted text-xs font-medium">
                  {overview.addresses.length === 0
                    ? t("crypto.summary.holdingsValue")
                    : overview.manualPositions.length === 0
                      ? t("crypto.summary.observedValue")
                      : t("crypto.summary.manualValue")}
                </p>
                {overview.addresses.length > 0 &&
                overview.manualPositions.length === 0 ? (
                  cryptoSummary.observedValuedCount > 0 ? (
                    <MoneyAmount
                      as="p"
                      className="tr-balance-kpi tr-tabular mt-1"
                      testId="crypto-holdings-value"
                    >
                      {formatMoney(
                        {
                          minor: cryptoSummary.observedTotalMinor,
                          currency: baseCurrency,
                        },
                        fmtLocale,
                      )}
                    </MoneyAmount>
                  ) : (
                    <p
                      className="tr-balance-kpi mt-1 text-[var(--tr-fg-muted)]"
                      data-testid="crypto-holdings-value"
                    >
                      —
                    </p>
                  )
                ) : cryptoSummary.manualValuedCount > 0 ||
                  cryptoSummary.manualAllClosed ? (
                  <MoneyAmount
                    as="p"
                    className="tr-balance-kpi tr-tabular mt-1"
                    testId="crypto-holdings-value"
                  >
                    {formatMoney(
                      {
                        minor: cryptoSummary.manualTotalMinor,
                        currency: baseCurrency,
                      },
                      fmtLocale,
                    )}
                  </MoneyAmount>
                ) : (
                  <p
                    className="tr-balance-kpi mt-1 text-[var(--tr-fg-muted)]"
                    data-testid="crypto-holdings-value"
                  >
                    —
                  </p>
                )}
                <p className="tr-muted mt-1 text-xs" data-testid="crypto-holdings-sub">
                  {overview.addresses.length > 0 &&
                  overview.manualPositions.length > 0 &&
                  cryptoSummary.observedValuedCount > 0 ? (
                    <>
                      {t("crypto.summary.observedAlsoLabel")}{" "}
                      <MoneyAmount>
                        {formatMoney(
                          {
                            minor: cryptoSummary.observedTotalMinor,
                            currency: baseCurrency,
                          },
                          fmtLocale,
                        )}
                      </MoneyAmount>
                    </>
                  ) : cryptoSummary.manualAllClosed ? (
                    t("crypto.summary.closedManualPositions")
                  ) : cryptoSummary.manualUnvaluedCount > 0 &&
                    cryptoSummary.manualValuedCount > 0 ? (
                    t("crypto.summary.partialValuation", {
                      valued: cryptoSummary.manualValuedCount,
                      open: cryptoSummary.manualOpenAssetCount,
                    })
                  ) : cryptoSummary.manualValuedCount === 0 &&
                    cryptoSummary.observedValuedCount === 0 ? (
                    t("crypto.summary.noValuationYet")
                  ) : (
                    t("crypto.summary.valuedCount", {
                      valued:
                        overview.addresses.length > 0 &&
                        overview.manualPositions.length === 0
                          ? cryptoSummary.observedValuedCount
                          : cryptoSummary.manualValuedCount,
                    })
                  )}
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="pt-4">
                <p className="tr-muted text-xs font-medium">
                  {t("crypto.summary.positionsCount")}
                </p>
                <p className="tr-balance-kpi tr-tabular mt-1">
                  {overview.manualPositions.length + overview.addresses.length}
                </p>
                <p className="tr-muted mt-1 text-xs">
                  {t("crypto.summary.positionsSub", {
                    manual: overview.manualPositions.length,
                    addresses: overview.addresses.length,
                  })}
                </p>
              </CardContent>
            </Card>
          </section>

          {/* Manual Holdings & Exchange CSV (shown ABOVE empty watched addresses) */}
          <Card data-testid="crypto-manual-card">
            <CardHeader>
              <CardTitle>{t("crypto.manual.title")}</CardTitle>
              <CardDescription>
                {t("crypto.manual.description")}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {overview.manualPositions.length === 0 ? (
                <StatePanel
                  state="empty"
                  testId="crypto-manual-empty"
                  title={t("crypto.manual.emptyTitle")}
                  description={t("crypto.manual.emptyDescription")}
                />
              ) : (
                overview.manualPositions.map((pos) => (
                  <div
                    key={pos.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3 text-sm"
                    data-testid="crypto-manual-row"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">
                          {formatQtyAtoms(
                            pos.quantity.atoms,
                            pos.quantity.scale,
                            fmtLocale,
                          )}{" "}
                          {pos.symbol}
                        </span>
                        <Badge variant={tradeKindBadgeVariant(pos.tradeKind)}>
                          {t(`crypto.tradeKinds.${pos.tradeKind}`)}
                        </Badge>
                        <Badge variant="outline">
                          {t(`crypto.manual.source.${pos.source}`)}
                        </Badge>
                        <Badge variant="outline">
                          {chainLabel(pos.chain, t)}
                        </Badge>
                      </div>
                      <p className="text-xs text-[var(--tr-fg-muted)]">
                        {formatIsoShort(pos.acquiredAt, fmtLocale)}
                        {pos.costBasis ? (
                          <>
                            {" · "}
                            {t("crypto.manual.costBasis")}:{" "}
                            <MoneyAmount>
                              {formatMoneyDto(pos.costBasis, fmtLocale)}
                            </MoneyAmount>
                          </>
                        ) : null}
                        {pos.notes ? ` · ${pos.notes}` : ""}
                      </p>
                    </div>
                    <div className="text-right text-sm font-medium">
                      {pos.valuation ? (
                        <MoneyAmount>
                          {formatMoneyDto(pos.valuation, fmtLocale)}
                        </MoneyAmount>
                      ) : (
                        "—"
                      )}
                    </div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>

          {/* Reconciliation Conflicts */}
          {overview.reconciliations.length > 0 ? (
            <Card data-testid="crypto-reconciliations-card">
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <GitCompare
                      className="h-4 w-4 text-[var(--tr-accent)]"
                      aria-hidden="true"
                    />
                    <CardTitle>{t("crypto.reconciliation.title")}</CardTitle>
                  </div>
                  {conflicts.length > 0 ? (
                    <Badge variant="danger">
                      {t("crypto.reconciliation.conflictCount", {
                        count: conflicts.length,
                      })}
                    </Badge>
                  ) : null}
                </div>
                <CardDescription>
                  {t("crypto.reconciliation.description")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {overview.reconciliations.map((rec) => {
                  const rowKey = `${rec.scopeId}-${rec.chain}-${rec.coingeckoId}`;
                  const busy = busyId === `reconcile-${rowKey}`;
                  return (
                    <div
                      key={rowKey}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3"
                      data-testid={`crypto-reconciliation-${rec.chain}`}
                    >
                      <div className="space-y-1 text-sm">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">
                            {chainLabel(rec.chain, t)} · {rec.symbol}
                          </span>
                          <Badge
                            variant={reconciliationBadgeVariant(rec.status)}
                          >
                            {t(`crypto.reconciliation.status.${rec.status}`)}
                          </Badge>
                          <Badge variant="outline">
                            {t(`accounts.scopes.${rec.visibility}`)}
                          </Badge>
                        </div>
                        <p className="text-xs text-[var(--tr-fg-muted)]">
                          {rec.observedAtoms === null
                            ? t("crypto.reconciliation.manualOnlyDetail", {
                                manual: formatQtyAtoms(
                                  rec.manualAtoms,
                                  rec.scale,
                                  fmtLocale,
                                ),
                                symbol: rec.symbol,
                              })
                            : t("crypto.reconciliation.manualVsObserved", {
                                manual: formatQtyAtoms(
                                  rec.manualAtoms,
                                  rec.scale,
                                  fmtLocale,
                                ),
                                observed: formatQtyAtoms(
                                  rec.observedAtoms,
                                  rec.scale,
                                  fmtLocale,
                                ),
                                delta: formatQtyAtoms(
                                  rec.deltaAtoms,
                                  rec.scale,
                                  fmtLocale,
                                ),
                                symbol: rec.symbol,
                              })}
                        </p>
                      </div>
                      {canMutate &&
                      rec.chain !== "other" &&
                      rec.requiresReconciliation ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onClick={() =>
                              void handleReconcile(rec, "prefer_observed")
                            }
                            data-testid={`reconcile-observed-${rec.chain}`}
                          >
                            {t("crypto.reconciliation.preferObserved")}
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onClick={() =>
                              void handleReconcile(rec, "prefer_manual")
                            }
                            data-testid={`reconcile-manual-${rec.chain}`}
                          >
                            {t("crypto.reconciliation.preferManual")}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </CardContent>
            </Card>
          ) : null}

          {/* Observed Public Addresses (collapsed when empty & manual holdings exist) */}
          <Collapsible
            open={
              overview.addresses.length > 0 ||
              overview.manualPositions.length === 0 ||
              addressesOpen
            }
            onOpenChange={setAddressesOpen}
          >
            <Card data-testid="crypto-addresses-card">
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle>{t("crypto.addresses.title")}</CardTitle>
                      <Badge variant="outline">{t("crypto.watchOnlyBadge")}</Badge>
                    </div>
                    <CardDescription>
                      {t("crypto.addresses.description")}
                    </CardDescription>
                  </div>
                  {overview.addresses.length === 0 &&
                  overview.manualPositions.length > 0 ? (
                    <CollapsibleTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="crypto-addresses-toggle"
                      >
                        <span>
                          {addressesOpen
                            ? t("crypto.addresses.hideEmpty")
                            : t("crypto.addresses.showEmpty")}
                        </span>
                        <ChevronDown
                          className={`h-4 w-4 transition-transform ${
                            addressesOpen ? "rotate-180" : ""
                          }`}
                          aria-hidden="true"
                        />
                      </Button>
                    </CollapsibleTrigger>
                  ) : null}
                </div>
              </CardHeader>
              <CollapsibleContent>
                <CardContent className="space-y-3">
                  {overview.addresses.length === 0 ? (
                    <StatePanel
                      state="empty"
                      testId="crypto-addresses-empty"
                      title={t("crypto.addresses.emptyTitle")}
                      description={t("crypto.addresses.emptyDescription")}
                    />
                  ) : (
                    overview.addresses.map((addr) => {
                      const isRefreshing = busyId === `refresh-${addr.id}`;
                      const isArchiving = busyId === `archive-${addr.id}`;
                      const isExpanded = expandedAddressId === addr.id;
                      return (
                        <div
                          key={addr.id}
                          className="space-y-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3"
                          data-testid={`crypto-address-row-${addr.chain}`}
                        >
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium text-sm">
                                  {addr.label}
                                </span>
                                <Badge variant="outline">
                                  {chainLabel(addr.chain, t)}
                                </Badge>
                                <Badge variant="outline">
                                  {t(`accounts.scopes.${addr.visibility}`)}
                                </Badge>
                                {addr.archivedAt ? (
                                  <Badge variant="warn">
                                    {t("crypto.addresses.archived")}
                                  </Badge>
                                ) : null}
                              </div>
                              <p className="break-all font-mono text-xs text-[var(--tr-fg-muted)]">
                                {addr.address}
                              </p>
                              <p className="text-xs text-[var(--tr-fg-muted)]">
                                {addr.latestQuantity
                                  ? `${formatQtyAtoms(addr.latestQuantity.atoms, addr.latestQuantity.scale, fmtLocale)} ${addr.nativeSymbol}`
                                  : t("crypto.addresses.neverObserved")}
                                {addr.valuation ? (
                                  <>
                                    {" · "}
                                    <MoneyAmount>
                                      {formatMoneyDto(addr.valuation, fmtLocale)}
                                    </MoneyAmount>
                                  </>
                                ) : null}
                                {addr.latestObservedAt
                                  ? ` · ${t("crypto.addresses.observedAt", { time: formatIsoShort(addr.latestObservedAt, fmtLocale) })}`
                                  : ""}
                              </p>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() =>
                                  setExpandedAddressId(
                                    isExpanded ? null : addr.id,
                                  )
                                }
                              >
                                {t("crypto.addresses.historyCount", {
                                  count: addr.observations.length,
                                })}
                              </Button>
                              {canMutate && !addr.archivedAt ? (
                                <>
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    disabled={isRefreshing}
                                    onClick={() =>
                                      void handleRefreshAddress(addr.id)
                                    }
                                    data-testid={`crypto-refresh-${addr.id}`}
                                  >
                                    <RefreshCw
                                      className="h-3.5 w-3.5"
                                      aria-hidden="true"
                                    />
                                    {t("crypto.actions.refreshBalance")}
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={isArchiving}
                                    onClick={() =>
                                      void handleArchiveAddress(addr.id)
                                    }
                                    data-testid={`crypto-archive-${addr.id}`}
                                  >
                                    <Archive
                                      className="h-3.5 w-3.5"
                                      aria-hidden="true"
                                    />
                                    {t("crypto.actions.archive")}
                                  </Button>
                                </>
                              ) : null}
                            </div>
                          </div>

                          {isExpanded && addr.observations.length > 0 ? (
                            <div className="space-y-1 border-t border-[var(--tr-border)] pt-2 text-xs text-[var(--tr-fg-muted)]">
                              {addr.observations.map((obs) => (
                                <div
                                  key={obs.id}
                                  className="flex flex-wrap items-center justify-between gap-2"
                                >
                                  <span>
                                    {formatQtyAtoms(
                                      obs.quantity.atoms,
                                      obs.quantity.scale,
                                      fmtLocale,
                                    )}{" "}
                                    {addr.nativeSymbol}
                                  </span>
                                  <span>
                                    {formatIsoShort(obs.observedAt, fmtLocale)}{" "}
                                    · {obs.provider}
                                  </span>
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </CardContent>
              </CollapsibleContent>
            </Card>
          </Collapsible>

          {/* Market Spot & History */}
          {overview.assetPrices.length > 0 ? (
            <Card data-testid="crypto-prices-card">
              <CardHeader>
                <div className="flex items-center gap-2">
                  <TrendingUp
                    className="h-4 w-4 text-[var(--tr-accent)]"
                    aria-hidden="true"
                  />
                  <CardTitle>{t("crypto.prices.title")}</CardTitle>
                </div>
                <CardDescription>
                  {t("crypto.prices.description")}
                </CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4 md:grid-cols-2">
                {overview.assetPrices.map((series) => (
                  <div
                    key={cryptoPriceSeriesKey(series)}
                    className="space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-3 text-sm"
                    data-testid={`crypto-price-series-${series.visibility}-${series.coingeckoId}`}
                    data-visibility={series.visibility}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="font-medium">{series.coingeckoId}</p>
                          {view === "all" ? (
                            <Badge
                              variant={
                                series.visibility === "private"
                                  ? "outline"
                                  : "accent"
                              }
                              data-testid={`crypto-price-scope-${series.visibility}-${series.coingeckoId}`}
                            >
                              {t(`accounts.scopes.${series.visibility}`)}
                            </Badge>
                          ) : null}
                        </div>
                        <p className="font-mono text-xs text-[var(--tr-fg-muted)]">
                          {series.canonicalInstrument}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="font-mono font-medium">
                          {series.spotQuote ? (
                            <MoneyAmount>
                              {formatQuoteDecimalPrice(
                                series.spotQuote,
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          ) : (
                            "—"
                          )}
                        </p>
                        {series.spotQuote ? (
                          <p className="text-xs text-[var(--tr-fg-muted)]">
                            {t("crypto.prices.spotAt", {
                              time: formatIsoShort(
                                series.spotQuote.at,
                                fmtLocale,
                              ),
                              source: formatCryptoQuoteSource(
                                series.spotQuote.source,
                                t,
                              ),
                            })}
                          </p>
                        ) : null}
                      </div>
                    </div>
                    <p className="text-xs text-[var(--tr-fg-muted)]">
                      {t("crypto.prices.points", {
                        count: series.history.length,
                      })}
                      {series.spotStale ? ` · ${t("crypto.prices.stale")}` : ""}
                      {series.entitlementMissing
                        ? ` · ${t("crypto.prices.entitlementMissing")}`
                        : ""}
                    </p>
                    {series.history.length > 0 ? (
                      <div className="overflow-x-auto border-t border-[var(--tr-border)] pt-2">
                        <table className="w-full text-left text-xs">
                          <thead>
                            <tr className="text-[var(--tr-fg-muted)]">
                              <th className="py-1 pr-2 font-medium">
                                {t("crypto.prices.dayCol")}
                              </th>
                              <th className="py-1 pr-2 font-medium">
                                {t("crypto.prices.timestampCol")}
                              </th>
                              <th className="py-1 text-right font-medium">
                                {t("crypto.prices.priceCol")}
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {series.history.map((point) => (
                              <tr
                                key={`${point.effectiveDay}-${point.at}-${point.revision}`}
                                className="border-t border-[var(--tr-border)]"
                              >
                                <td className="py-1 pr-2 font-mono">
                                  {point.effectiveDay}
                                </td>
                                <td className="py-1 pr-2 text-[var(--tr-fg-muted)]">
                                  {formatIsoShort(point.at, fmtLocale)}
                                </td>
                                <td className="py-1 text-right font-mono">
                                  <MoneyAmount>
                                    {formatQuoteDecimalPrice(point, fmtLocale)}
                                  </MoneyAmount>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className="text-xs text-[var(--tr-fg-muted)]">
                        {t("crypto.prices.noHistory")}
                      </p>
                    )}
                  </div>
                ))}
              </CardContent>
            </Card>
          ) : null}
        </div>
      )}

      {/* Hard privacy & no-secrets guard notice (below holdings so portfolio stays above the fold) */}
      <Card data-testid="crypto-privacy-notice">
        <CardContent className="flex items-start gap-3 pt-4 text-sm">
          <ShieldAlert
            className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tr-warn)]"
            aria-hidden="true"
          />
          <div className="space-y-1">
            <p className="font-medium text-[var(--tr-fg)]">
              {t("crypto.securityNoticeTitle")}
            </p>
            <p className="text-[var(--tr-fg-muted)]">
              {t("crypto.securityNoticeBody")}
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Add Watch-Only Address Dialog */}
      <Dialog open={addrDialogOpen} onOpenChange={setAddrDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("crypto.addressDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("crypto.addressDialog.description")}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleRegisterAddress} className="space-y-4">
            <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] p-3 text-xs text-[var(--tr-fg-muted)]">
              {t("crypto.addressDialog.secretWarning")}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-xs font-medium">
                <span>{t("crypto.fields.chain")}</span>
                <Select
                  value={addrChain}
                  onValueChange={(v) => setAddrChain(v as CryptoChain)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {CRYPTO_CHAINS.map((c) => (
                        <SelectItem key={c} value={c}>
                          {chainLabel(c, t)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </label>
              <label className="space-y-1 text-xs font-medium">
                <span>{t("crypto.fields.visibility")}</span>
                <Select
                  value={addrVisibility}
                  onValueChange={(v) => setAddrVisibility(v as Visibility)}
                >
                  <SelectTrigger>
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
              </label>
            </div>
            <label className="block space-y-1 text-xs font-medium">
              <span>{t("crypto.fields.label")}</span>
              <input
                type="text"
                className={INPUT_CLASS}
                value={addrLabel}
                onChange={(e) => setAddrLabel(e.target.value)}
                placeholder={t("crypto.addressDialog.labelPlaceholder")}
                required
              />
            </label>
            <label className="block space-y-1 text-xs font-medium">
              <span>{t("crypto.fields.address")}</span>
              <input
                type="text"
                className={INPUT_CLASS}
                value={addrValue}
                onChange={(e) => setAddrValue(e.target.value)}
                placeholder={t("crypto.addressDialog.addressPlaceholder")}
                required
                data-testid="crypto-address-input"
              />
            </label>
            <label className="flex items-start gap-2 text-xs">
              <input
                type="checkbox"
                checked={addrAckDisclosure}
                onChange={(e) => setAddrAckDisclosure(e.target.checked)}
                data-testid="crypto-disclosure-checkbox"
              />
              <span>{t("crypto.addressDialog.disclosureCheckbox")}</span>
            </label>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={addrFetchInitial}
                onChange={(e) => setAddrFetchInitial(e.target.checked)}
              />
              <span>{t("crypto.addressDialog.fetchInitial")}</span>
            </label>
            {addrFormError ? (
              <p role="alert" className="text-xs text-[var(--tr-danger)]">
                {addrFormError}
              </p>
            ) : null}
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="secondary" size="sm">
                  {t("crypto.actions.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={savingAddr}
                data-testid="crypto-submit-address"
              >
                {t("crypto.actions.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Manual Position Dialog */}
      <Dialog open={manualDialogOpen} onOpenChange={setManualDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("crypto.manualDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("crypto.manualDialog.description")}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateManualPosition} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-xs font-medium">
                <span>{t("crypto.fields.chain")}</span>
                <Select
                  value={manualChain}
                  onValueChange={(v) => setManualChain(v as CryptoManualChain)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {CRYPTO_MANUAL_CHAINS.map((c) => (
                        <SelectItem key={c} value={c}>
                          {chainLabel(c, t)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </label>
              <label className="space-y-1 text-xs font-medium">
                <span>{t("crypto.fields.visibility")}</span>
                <Select
                  value={manualVisibility}
                  onValueChange={(v) => setManualVisibility(v as Visibility)}
                >
                  <SelectTrigger>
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
              </label>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-xs font-medium">
                <span>{t("crypto.fields.symbol")}</span>
                <input
                  type="text"
                  className={INPUT_CLASS}
                  value={manualSymbol}
                  onChange={(e) => setManualSymbol(e.target.value)}
                  required
                />
              </label>
              <label className="space-y-1 text-xs font-medium">
                <span>{t("crypto.fields.tradeKind")}</span>
                <Select
                  value={manualTradeKind}
                  onValueChange={(v) =>
                    setManualTradeKind(v as CryptoManualPositionDto["tradeKind"])
                  }
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="buy">
                        {t("crypto.tradeKinds.buy")}
                      </SelectItem>
                      <SelectItem value="deposit">
                        {t("crypto.tradeKinds.deposit")}
                      </SelectItem>
                      <SelectItem value="sell">
                        {t("crypto.tradeKinds.sell")}
                      </SelectItem>
                      <SelectItem value="withdrawal">
                        {t("crypto.tradeKinds.withdrawal")}
                      </SelectItem>
                      <SelectItem value="fee">
                        {t("crypto.tradeKinds.fee")}
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </label>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-xs font-medium">
                <span>{t("crypto.fields.quantity")}</span>
                <input
                  type="text"
                  className={INPUT_CLASS}
                  value={manualQtyText}
                  onChange={(e) => setManualQtyText(e.target.value)}
                  placeholder="0.25000000"
                  required
                />
              </label>
              <label className="space-y-1 text-xs font-medium">
                <span>{t("crypto.fields.acquiredAt")}</span>
                <input
                  type="datetime-local"
                  className={INPUT_CLASS}
                  value={manualAcquiredAt}
                  onChange={(e) => setManualAcquiredAt(e.target.value)}
                  required
                />
              </label>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-xs font-medium">
                <span>{t("crypto.fields.costBasis")}</span>
                <input
                  type="text"
                  className={INPUT_CLASS}
                  value={manualCostText}
                  onChange={(e) => setManualCostText(e.target.value)}
                  placeholder="0.00"
                />
              </label>
              <label className="space-y-1 text-xs font-medium">
                <span>{t("crypto.fields.currency")}</span>
                <input
                  type="text"
                  className={INPUT_CLASS}
                  value={manualCostCurrency}
                  onChange={(e) => setManualCostCurrency(e.target.value)}
                  maxLength={3}
                />
              </label>
            </div>
            <label className="block space-y-1 text-xs font-medium">
              <span>{t("crypto.fields.externalId")}</span>
              <input
                type="text"
                className={INPUT_CLASS}
                value={manualExternalId}
                onChange={(e) => setManualExternalId(e.target.value)}
              />
            </label>
            <label className="block space-y-1 text-xs font-medium">
              <span>{t("crypto.fields.notes")}</span>
              <input
                type="text"
                className={INPUT_CLASS}
                value={manualNotes}
                onChange={(e) => setManualNotes(e.target.value)}
              />
            </label>
            {manualFormError ? (
              <p role="alert" className="text-xs text-[var(--tr-danger)]">
                {manualFormError}
              </p>
            ) : null}
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="secondary" size="sm">
                  {t("crypto.actions.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={savingManual}
              >
                {t("crypto.actions.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Exchange CSV Import Dialog */}
      <Dialog open={csvDialogOpen} onOpenChange={setCsvDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("crypto.csvDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("crypto.csvDialog.description")}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleImportCsv} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-xs font-medium">
                <span>{t("crypto.fields.visibility")}</span>
                <Select
                  value={csvVisibility}
                  onValueChange={(v) => setCsvVisibility(v as Visibility)}
                >
                  <SelectTrigger>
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
              </label>
              <label className="space-y-1 text-xs font-medium">
                <span>{t("crypto.fields.currency")}</span>
                <input
                  type="text"
                  className={INPUT_CLASS}
                  value={csvCurrency}
                  onChange={(e) => setCsvCurrency(e.target.value)}
                  maxLength={3}
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setCsvText(CSV_TEMPLATE)}
              >
                {t("crypto.csvDialog.useTemplate")}
              </Button>
              <input
                type="file"
                accept=".csv,text/csv"
                className="text-xs"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  void file.text().then(setCsvText);
                }}
              />
            </div>
            <label className="block space-y-1 text-xs font-medium">
              <span>{t("crypto.fields.csvText")}</span>
              <textarea
                rows={6}
                className={TEXTAREA_CLASS}
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
                placeholder={CSV_TEMPLATE}
                required
              />
            </label>
            {csvFormError ? (
              <p role="alert" className="text-xs text-[var(--tr-danger)]">
                {csvFormError}
              </p>
            ) : null}
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="secondary" size="sm">
                  {t("crypto.actions.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={importingCsv}
              >
                {t("crypto.actions.importCsv")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
