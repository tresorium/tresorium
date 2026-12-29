import { PortfolioTradesPanel } from "./portfolio/PortfolioTradesPanel.js";
import {
  assertNoCardSecretsInText,
  DEFAULT_INSTRUMENT_SCALE,
  dividend,
  INSTRUMENT_KINDS,
  type InstrumentKind,
  MAX_INSTRUMENT_SCALE,
  minor,
  OKI_ACCOUNT_FORMS,
  type OkiAccountForm,
  PORTFOLIO_ASSET_CLASSES,
  PORTFOLIO_TAX_WRAPPERS,
  type PortfolioAssetClass,
  type PortfolioTaxWrapper,
  SUPPORTED_CURRENCIES,
  TRADE_KINDS,
  type TradeKind,
  type TradeStatus,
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
  MoneyAmount,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertOctagon,
  Archive,
  ArchiveRestore,
  Briefcase,
  CheckCircle2,
  Coins,
  Eye,
  Info,
  Landmark,
  Layers,
  Pencil,
  Percent,
  Plug,
  Plus,
  ReceiptText,
  RefreshCw,
  Trash2,
  TrendingUp,
  Upload,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  getMemberDisplayName,
  useHouseholdMembers,
} from "../components/EntityPickers.js";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import { evaluatePortfolioRealizedKpi } from "../lib/portfolioSummary.js";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import type { AccountItemDto } from "./Accounts.js";
import { formatMinorString } from "./analyticsClient.js";

const BrokerImport = React.lazy(() =>
  import("./BrokerImport.js").then((mod) => ({ default: mod.BrokerImport })),
);

const OkiPanel = React.lazy(() =>
  Promise.all([
    import("./Oki.js"),
    ensureNamespacesLoaded(["oki"]).catch(() => undefined),
  ]).then(([mod]) => ({ default: mod.Oki })),
);

const RebalancePanel = React.lazy(() =>
  Promise.all([
    import("./Rebalance.js"),
    ensureNamespacesLoaded(["portfolioPlanning"]).catch(() => undefined),
  ]).then(([mod]) => ({ default: mod.Rebalance })),
);

const InstrumentSimulatorPanel = React.lazy(() =>
  Promise.all([
    import("./InstrumentSimulator.js"),
    ensureNamespacesLoaded(["portfolioPlanning"]).catch(() => undefined),
  ]).then(([mod]) => ({ default: mod.InstrumentSimulator })),
);

const BrokerSyncPanel = React.lazy(() =>
  Promise.all([
    import("./BrokerSync.js"),
    ensureNamespacesLoaded(["brokerSync"]).catch(() => undefined),
  ]).then(([mod]) => ({ default: mod.BrokerSync })),
);

export interface InstrumentDto {
  readonly id: string;
  readonly isin: string | null;
  readonly mic: string | null;
  readonly symbol: string;
  readonly name: string;
  readonly kind: InstrumentKind;
  readonly currency: string;
  readonly scale: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface QtyDto {
  readonly atoms: string;
  readonly scale: number;
}

export interface MoneyDto {
  readonly minor: string;
  readonly currency: string;
}

export interface PositiveRatioDto {
  readonly n: string;
  readonly d: string;
}

export interface PortfolioPositionDto {
  readonly portfolioId: string;
  readonly instrument: InstrumentDto;
  readonly quantity: QtyDto;
}

export interface PortfolioWithPositionsDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly taxWrapper: PortfolioTaxWrapper;
  readonly assetClass: PortfolioAssetClass;
  readonly currency: string;
  readonly brokerName: string | null;
  readonly settlementAccountId: string | null;
  readonly settlementAccountName: string | null;
  readonly notes: string | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string;
  readonly oki?: {
    readonly id: string;
    readonly portfolioId: string;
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
  } | null;
  readonly positions: readonly PortfolioPositionDto[];
  readonly tradeCount: number;
}

export interface TradeDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly portfolioId: string;
  readonly instrumentId: string | null;
  readonly instrumentSymbol: string | null;
  readonly instrumentIsin: string | null;
  readonly instrumentMic: string | null;
  readonly instrumentName: string | null;
  readonly instrumentKind: InstrumentKind | null;
  readonly kind: TradeKind;
  readonly occurredAt: string;
  readonly sequence: number;
  readonly taxDay: string;
  readonly quantity: QtyDto | null;
  readonly gross: MoneyDto | null;
  readonly fee: MoneyDto | null;
  readonly splitRatio: PositiveRatioDto | null;
  readonly externalId: string | null;
  readonly settlementAccountId: string | null;
  readonly linkedTransactionId: string | null;
  readonly cashPosted: boolean;
  readonly status: TradeStatus;
  readonly version: number;
  readonly supersedesTradeId: string | null;
  readonly createdAt: string;
  readonly revision: string;
}

interface ListPortfoliosPayload {
  readonly view: View;
  readonly canWrite: boolean;
  readonly portfolios: readonly PortfolioWithPositionsDto[];
}

interface PortfolioDetailPayload {
  readonly portfolio: PortfolioWithPositionsDto;
  readonly trades: readonly TradeDto[];
  readonly canWrite: boolean;
}

interface DividendFxLegProvenanceDto {
  readonly source: string;
  readonly tableNumber: string | null;
  readonly effectiveDay: string | null;
  readonly rate: PositiveRatioDto | null;
}

interface DividendDto {
  readonly id: string;
  readonly portfolioId: string;
  readonly instrumentId: string;
  readonly instrumentSymbol: string;
  readonly instrumentIsin: string | null;
  readonly instrumentName: string;
  readonly country: string;
  readonly exDay: string | null;
  readonly payDay: string;
  readonly withholdingTaxDay: string;
  readonly feeTaxDay: string;
  readonly gross: MoneyDto;
  readonly withheld: MoneyDto;
  readonly fee: MoneyDto;
  readonly net: MoneyDto;
  readonly grossPln: string | null;
  readonly withheldPln: string | null;
  readonly feePln: string | null;
  readonly netPln: string | null;
  readonly grossFx: DividendFxLegProvenanceDto;
  readonly withheldFx: DividendFxLegProvenanceDto;
  readonly feeFx: DividendFxLegProvenanceDto;
  readonly fxPending: boolean;
  readonly reinvestTradeId: string | null;
  readonly reinvestQuantity: QtyDto | null;
  readonly externalId: string | null;
  readonly notes: string | null;
}

interface UnrealizedPositionDto {
  readonly instrumentId: string;
  readonly symbol: string;
  readonly isin: string | null;
  readonly remainingQty: QtyDto;
  readonly basisPln: string;
  readonly markUnitPrice: MoneyDto | null;
  readonly markNative: MoneyDto | null;
  readonly markPln: string | null;
  readonly deltaPln: string | null;
  readonly liveFxSource: string | null;
  readonly liveFxEffectiveDay: string | null;
  readonly liveFxRate: PositiveRatioDto | null;
  readonly liveFxAt: string | null;
}

interface PortfolioPnlBreakdownDto {
  readonly realized: {
    readonly fxMode: "tax";
    readonly status: "ready" | "pending_fx" | "not_computed";
    readonly finalTaxBlocked: boolean;
    readonly pendingFxCount: number;
    readonly openCostBasisPln: string | null;
    readonly grossProceedsPln: string | null;
    readonly sellFeesPln: string | null;
    readonly netProceedsPln: string | null;
    readonly costBasisPln: string | null;
    readonly gainPln: string | null;
    readonly estimatedPitTaxPln: string | null;
  };
  readonly unrealized: {
    readonly fxMode: "live";
    readonly status:
      | "ready"
      | "awaiting_marks"
      | "missing_live_fx"
      | "blocked_tax_basis";
    readonly basisPln: string | null;
    readonly markPln: string | null;
    readonly deltaPln: string | null;
    readonly valuedInstrumentCount: number;
    readonly totalOpenInstrumentCount: number;
    readonly missingMarkInstrumentIds: readonly string[];
    readonly positions: readonly UnrealizedPositionDto[];
  };
  readonly dividends: {
    readonly fxMode: "tax";
    readonly count: number;
    readonly reinvestedCount: number;
    readonly finalTaxBlocked: boolean;
    readonly fxPendingCount: number;
    readonly grossPln: string | null;
    readonly withheldPln: string | null;
    readonly feePln: string | null;
    readonly netPln: string | null;
    readonly byCurrency: readonly {
      readonly currency: string;
      readonly grossMinor: string;
      readonly withheldMinor: string;
      readonly feeMinor: string;
      readonly netMinor: string;
    }[];
  };
  readonly fees: {
    readonly fxMode: "tax";
    readonly finalTaxBlocked: boolean;
    readonly standaloneFeesPln: string | null;
    readonly buyFeesPln: string | null;
    readonly sellFeesPln: string | null;
    readonly dividendFeesPln: string | null;
    readonly totalPln: string | null;
  };
}

interface PortfolioDividendsPayload {
  readonly portfolioId: string;
  readonly taxWrapper: PortfolioTaxWrapper;
  readonly portfolioCurrency: string;
  readonly dividends: readonly DividendDto[];
  readonly pnl: PortfolioPnlBreakdownDto;
}

interface ListInstrumentsPayload {
  readonly instruments: readonly InstrumentDto[];
}

interface ListAccountsPayload {
  readonly accounts: readonly AccountItemDto[];
}

export interface PortfolioProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view?: View;
  readonly investmentsModuleEnabled: boolean;
  readonly portfolioPlanningEnabled?: boolean;
  readonly brokerSyncEnabled?: boolean;
  readonly onOpenSetup: () => void;
  readonly onOpenAccounts: () => void;
  readonly onNavigate?: (path: string) => void;
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

const POSITIVE_DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const NON_NEGATIVE_INT_RE = /^\d+$/;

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

function normalizeDecimalInput(raw: string): string {
  return raw.trim().replace(/\s+/g, "").replace(",", ".");
}

function parsePositiveDecimalAtoms(raw: string, scale: number): bigint {
  const normalized = normalizeDecimalInput(raw);
  const match = POSITIVE_DECIMAL_RE.exec(normalized);
  if (!match) {
    throw new Error("INVALID_QTY");
  }
  const intPart = match[1] ?? "0";
  const fracPart = match[2] ?? "";
  if (fracPart.length > scale) {
    throw new Error("SCALE_EXCEEDED");
  }
  const atoms = BigInt(`${intPart}${fracPart.padEnd(scale, "0")}`);
  if (atoms <= 0n) {
    throw new Error("NON_POSITIVE");
  }
  return atoms;
}

function formatQtyAtoms(
  atomsText: string,
  scale: number,
  fmtLocale: string,
): string {
  const trimmed = atomsText.trim();
  const isNeg = trimmed.startsWith("-");
  const absDigits = (isNeg ? trimmed.slice(1) : trimmed).replace(/^0+/, "") || "0";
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
  if (!fracPart) {
    return `${sign}${formattedInt}`;
  }
  const decimalSep =
    new Intl.NumberFormat(fmtLocale)
      .formatToParts(1.1)
      .find((p) => p.type === "decimal")?.value ?? ".";
  return `${sign}${formattedInt}${decimalSep}${fracPart}`;
}

function currentLocalDateTimeInput(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function formatIsoInstantShort(iso: string, fmtLocale: string): string {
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

function tradeKindNeedsInstrument(kind: TradeKind): boolean {
  return (
    kind === "buy" ||
    kind === "sell" ||
    kind === "split" ||
    kind === "dividend"
  );
}

function tradeKindSupportsCashMovement(kind: TradeKind): boolean {
  return kind !== "split";
}

function tradeBadgeVariant(
  kind: TradeKind,
): "default" | "accent" | "warn" | "danger" | "outline" {
  switch (kind) {
    case "buy":
    case "deposit":
      return "accent";
    case "sell":
    case "withdrawal":
      return "warn";
    case "fee":
      return "danger";
    case "dividend":
    case "split":
      return "outline";
  }
}

function tradeStatusVariant(
  status: TradeStatus,
): "default" | "accent" | "warn" | "danger" | "outline" {
  switch (status) {
    case "active":
      return "default";
    case "superseded":
      return "warn";
    case "voided":
      return "danger";
  }
}

function formatRatioDecimal(nText: string, dText: string): string {
  const n = BigInt(nText);
  const d = BigInt(dText);
  if (d <= 0n) return "—";
  const scaled = (n * 10000n + d / 2n) / d;
  const whole = scaled / 10000n;
  const frac = (scaled % 10000n).toString(10).padStart(4, "0");
  return `${whole.toString(10)}.${frac}`;
}

function formatFxProvenance(
  leg: DividendFxLegProvenanceDto,
  currency: string,
  t: (k: string) => string,
): string {
  if (currency === "PLN") return t("portfolio.dividends.plnNativeBadge");
  if (!leg.rate) return t("portfolio.dividends.fxPendingBadge");
  const head = leg.tableNumber ?? leg.source;
  const rateText = formatRatioDecimal(leg.rate.n, leg.rate.d);
  return leg.effectiveDay
    ? `${head} · ${leg.effectiveDay} · ${rateText}`
    : `${head} · ${rateText}`;
}

function parseOptionalMinor(raw: string, currency: string): bigint {
  const normalized = normalizeDecimalInput(raw);
  if (!normalized) return 0n;
  return minor(normalized, currency);
}

function pnlDeltaClass(minorText: string | null | undefined): string {
  if (!minorText) return "text-[var(--tr-fg)]";
  if (minorText.startsWith("-")) return "text-[var(--tr-danger)]";
  if (minorText === "0") return "text-[var(--tr-fg)]";
  return "text-[var(--tr-success)]";
}

function buildMarksJsonFromInputs(
  positions: readonly PortfolioPositionDto[],
  markInputs: Record<string, string>,
): { readonly marksJson: string; readonly invalid: boolean } {
  const out: Record<string, { unitPriceMinor: string; currency: string }> = {};
  for (const pos of positions) {
    const raw = markInputs[pos.instrument.id];
    if (!raw || raw.trim().length === 0) continue;
    const normalized = normalizeDecimalInput(raw);
    try {
      const priceMinor = minor(normalized, pos.instrument.currency);
      if (priceMinor < 0n) {
        return { marksJson: "", invalid: true };
      }
      out[pos.instrument.id] = {
        unitPriceMinor: priceMinor.toString(10),
        currency: pos.instrument.currency,
      };
    } catch {
      return { marksJson: "", invalid: true };
    }
  }
  return {
    marksJson: Object.keys(out).length > 0 ? JSON.stringify(out) : "",
    invalid: false,
  };
}

function fxLegDiffers(
  a: DividendFxLegProvenanceDto,
  b: DividendFxLegProvenanceDto,
): boolean {
  return (
    a.source !== b.source ||
    a.tableNumber !== b.tableNumber ||
    a.effectiveDay !== b.effectiveDay ||
    a.rate?.n !== b.rate?.n ||
    a.rate?.d !== b.rate?.d
  );
}

export function Portfolio({
  locale,
  baseCurrency,
  view = "all",
  investmentsModuleEnabled,
  portfolioPlanningEnabled = false,
  brokerSyncEnabled = false,
  onOpenSetup,
  onOpenAccounts,
  onNavigate,
}: PortfolioProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [status, setStatus] = React.useState<
    "loading" | "ready" | "disabled" | "error"
  >("loading");
  const [portfolios, setPortfolios] = React.useState<
    readonly PortfolioWithPositionsDto[]
  >([]);
  const [canWrite, setCanWrite] = React.useState(false);
  const [instruments, setInstruments] = React.useState<readonly InstrumentDto[]>(
    [],
  );
  const [accounts, setAccounts] = React.useState<readonly AccountItemDto[]>([]);
  const [includeArchived, setIncludeArchived] = React.useState(false);
  const [selectedPortfolioId, setSelectedPortfolioId] = React.useState<
    string | null
  >(null);
  const [workspaceTab, setWorkspaceTab] = React.useState<
    "portfolios" | "ledger" | "import_sync" | "planning"
  >("portfolios");
  const [selectedDetail, setSelectedDetail] =
    React.useState<PortfolioDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [includeInactiveTrades, setIncludeInactiveTrades] =
    React.useState(false);
  const [toastMessage, setToastMessage] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [actionBusyId, setActionBusyId] = React.useState<string | null>(null);

  // Portfolio Create / Edit Dialog
  const [portfolioDialogOpen, setPortfolioDialogOpen] = React.useState(false);
  const [editingPortfolio, setEditingPortfolio] =
    React.useState<PortfolioWithPositionsDto | null>(null);
  const [formName, setFormName] = React.useState("");
  const [formAssetClass, setFormAssetClass] =
    React.useState<PortfolioAssetClass>("equity");
  const [formTaxWrapper, setFormTaxWrapper] =
    React.useState<PortfolioTaxWrapper>("taxable");
  const [formCurrency, setFormCurrency] = React.useState(baseCurrency);
  const [formBrokerName, setFormBrokerName] = React.useState("");
  const [formSettlementAccountId, setFormSettlementAccountId] =
    React.useState("__none__");
  const [formVisibility, setFormVisibility] =
    React.useState<Visibility>("shared");
  const [formNotes, setFormNotes] = React.useState("");
  const [okiMembers, setOkiMembers] = React.useState<
    readonly { readonly userId: string; readonly role: string; readonly isSelf: boolean }[]
  >([]);
  const { memberMap: okiMemberMap } = useHouseholdMembers(
    investmentsModuleEnabled,
  );
  const [formOkiTaxpayerId, setFormOkiTaxpayerId] = React.useState("");
  const [formOkiTaxpayerConfirmed, setFormOkiTaxpayerConfirmed] =
    React.useState(false);
  const [formOkiInstitution, setFormOkiInstitution] = React.useState("");
  const [formOkiAccountForm, setFormOkiAccountForm] =
    React.useState<OkiAccountForm>("brokerage");
  const [formOkiOpenedOn, setFormOkiOpenedOn] = React.useState("2027-01-02");
  const [formOkiClosedOn, setFormOkiClosedOn] = React.useState("");
  const [formOkiFundException, setFormOkiFundException] = React.useState(false);
  const [formOkiFundBasis, setFormOkiFundBasis] = React.useState("");
  const [formOkiFundSource, setFormOkiFundSource] = React.useState("");
  const [portfolioFormError, setPortfolioFormError] = React.useState<
    string | null
  >(null);
  const [savingPortfolio, setSavingPortfolio] = React.useState(false);

  // Record Trade Dialog
  const [tradeDialogOpen, setTradeDialogOpen] = React.useState(false);
  const [tradePortfolioId, setTradePortfolioId] = React.useState("");
  const [tradeKind, setTradeKind] = React.useState<TradeKind>("buy");
  const [tradeInstrumentMode, setTradeInstrumentMode] = React.useState<
    "existing" | "new" | "none"
  >("existing");
  const [tradeInstrumentId, setTradeInstrumentId] = React.useState("__none__");
  const [newInstSymbol, setNewInstSymbol] = React.useState("");
  const [newInstName, setNewInstName] = React.useState("");
  const [newInstKind, setNewInstKind] =
    React.useState<InstrumentKind>("equity");
  const [newInstCurrency, setNewInstCurrency] = React.useState(baseCurrency);
  const [newInstIsin, setNewInstIsin] = React.useState("");
  const [newInstMic, setNewInstMic] = React.useState("");
  const [newInstScale, setNewInstScale] = React.useState(
    String(DEFAULT_INSTRUMENT_SCALE),
  );
  const [tradeOccurredAt, setTradeOccurredAt] = React.useState(
    currentLocalDateTimeInput,
  );
  const [tradeTaxDay, setTradeTaxDay] = React.useState(() =>
    currentLocalDateTimeInput().slice(0, 10),
  );
  const [tradeTaxDayTouched, setTradeTaxDayTouched] = React.useState(false);
  const [tradeSequence, setTradeSequence] = React.useState("0");
  const [tradeQtyText, setTradeQtyText] = React.useState("");
  const [tradeGrossText, setTradeGrossText] = React.useState("");
  const [tradeGrossCurrency, setTradeGrossCurrency] =
    React.useState(baseCurrency);
  const [tradeFeeText, setTradeFeeText] = React.useState("");
  const [tradeFeeCurrency, setTradeFeeCurrency] = React.useState(baseCurrency);
  const [tradeSplitN, setTradeSplitN] = React.useState("2");
  const [tradeSplitD, setTradeSplitD] = React.useState("1");
  const [tradeExternalId, setTradeExternalId] = React.useState("");
  const [tradeSettlementAccountId, setTradeSettlementAccountId] =
    React.useState("__none__");
  const [tradePostCashMovement, setTradePostCashMovement] =
    React.useState(false);
  const [tradeFormError, setTradeFormError] = React.useState<string | null>(
    null,
  );
  const [savingTrade, setSavingTrade] = React.useState(false);

  // Void Trade Confirmation Dialog
  const [voidingTrade, setVoidingTrade] = React.useState<TradeDto | null>(null);
  const [showBrokerImport, setShowBrokerImport] = React.useState(false);

  // Dividends & 4-bucket P&L state
  const [dividendPayload, setDividendPayload] =
    React.useState<PortfolioDividendsPayload | null>(null);
  const [dividendsLoading, setDividendsLoading] = React.useState(false);
  const [ledgerTab, setLedgerTab] = React.useState<"trades" | "dividends">(
    "trades",
  );
  const [markInputs, setMarkInputs] = React.useState<Record<string, string>>(
    {},
  );
  const [appliedMarksJson, setAppliedMarksJson] = React.useState("");
  const [recomputingLots, setRecomputingLots] = React.useState(false);

  // Record Dividend Dialog
  const [divDialogOpen, setDivDialogOpen] = React.useState(false);
  const [divPortfolioId, setDivPortfolioId] = React.useState("");
  const [divInstrumentId, setDivInstrumentId] = React.useState("__none__");
  const [divCountry, setDivCountry] = React.useState("US");
  const [divPayDay, setDivPayDay] = React.useState(() =>
    currentLocalDateTimeInput().slice(0, 10),
  );
  const [divExDay, setDivExDay] = React.useState("");
  const [divWhtTaxDay, setDivWhtTaxDay] = React.useState("");
  const [divFeeTaxDay, setDivFeeTaxDay] = React.useState("");
  const [divGrossText, setDivGrossText] = React.useState("");
  const [divGrossCurrency, setDivGrossCurrency] = React.useState(baseCurrency);
  const [divWithheldText, setDivWithheldText] = React.useState("");
  const [divWithheldCurrency, setDivWithheldCurrency] =
    React.useState(baseCurrency);
  const [divFeeText, setDivFeeText] = React.useState("");
  const [divFeeCurrency, setDivFeeCurrency] = React.useState(baseCurrency);
  const [divReinvest, setDivReinvest] = React.useState(false);
  const [divReinvestQtyText, setDivReinvestQtyText] = React.useState("");
  const [divReinvestOccurredAt, setDivReinvestOccurredAt] = React.useState(
    currentLocalDateTimeInput,
  );
  const [divExternalId, setDivExternalId] = React.useState("");
  const [divNotes, setDivNotes] = React.useState("");
  const [divFormError, setDivFormError] = React.useState<string | null>(null);
  const [savingDividend, setSavingDividend] = React.useState(false);

  const canMutate = canWrite && investmentsModuleEnabled && status === "ready";

  const mapServerError = React.useCallback(
    (httpStatus: number, code?: string): string => {
      switch (code) {
        case "CARD_SECRET_FORBIDDEN":
          return t("portfolio.errors.cardSecretForbidden");
        case "MODULE_DISABLED":
          return t("portfolio.errors.moduleDisabled");
        case "SCOPE_MISMATCH":
          return t("portfolio.errors.scopeMismatch");
        case "REVISION_CONFLICT":
          return t("portfolio.errors.revisionConflict");
        case "DUPLICATE_EXTERNAL_ID":
          return t("portfolio.errors.duplicateExternalId");
        case "TRADE_CONFLICT":
          return t("portfolio.errors.tradeConflict");
        case "TRADE_NOT_ACTIVE":
          return t("portfolio.errors.tradeNotActive");
        case "DUPLICATE_LINKED_TRANSACTION":
        case "TRADE_CASH_ALREADY_LINKED":
          return t("portfolio.errors.duplicateLinkedTransaction");
        case "INSUFFICIENT_POSITION":
          return t("portfolio.errors.insufficientPosition");
        case "PORTFOLIO_ARCHIVED":
          return t("portfolio.errors.portfolioArchived");
        case "ACCOUNT_ARCHIVED":
          return t("portfolio.errors.accountArchived");
        case "CURRENCY_MISMATCH":
          return t("portfolio.errors.currencyMismatch");
        case "SETTLEMENT_ACCOUNT_REQUIRED":
          return t("portfolio.errors.settlementAccountRequired");
        case "SETTLEMENT_ACCOUNT_MISMATCH":
          return t("portfolio.errors.settlementAccountMismatch");
        case "TRANSACTION_VOIDED":
          return t("portfolio.errors.transactionVoided");
        case "UNEXPECTED_INSTRUMENT":
          return t("portfolio.errors.unexpectedInstrument");
        case "INSTRUMENT_REQUIRED":
          return t("portfolio.errors.instrumentRequired");
        case "INVALID_COUNTRY":
          return t("portfolio.dividendDialog.errCountry");
        case "INVALID_MARKS":
          return t("portfolio.errors.invalidMarks");
        case "INVALID_DIVIDEND_AMOUNT":
          return t("portfolio.dividendDialog.errWithheldExceedsGross");
        case "TAX_WRAPPER_IMMUTABLE":
          return t("oki.errors.wrapperImmutable");
        case "OKI_TAXPAYER_REQUIRED":
        case "OKI_CONFIG_REQUIRED":
          return t("oki.errors.taxpayerRequired");
        case "OKI_TAXPAYER_CONFIRMATION_REQUIRED":
          return t("oki.errors.taxpayerConfirmationRequired");
        case "TAXPAYER_NOT_FOUND":
          return t("oki.errors.taxpayerNotFound");
        case "PRIVATE_OKI_TAXPAYER_MUST_BE_OWNER":
          return t("oki.errors.privateTaxpayerMismatch");
        case "OKI_FUND_EXCEPTION_EVIDENCE_REQUIRED":
          return t("oki.errors.fundExceptionProofRequired");
        case "INVALID_OKI_FUND_EXCEPTION":
          return t("oki.errors.invalidFundException");
        case "OKI_SETTLEMENT_ACCOUNT_SHARED":
          return t("oki.errors.settlementAccountShared");
        default:
          if (httpStatus === 403) return t("portfolio.errors.forbidden");
          return t("portfolio.errors.generic");
      }
    },
    [t],
  );

  const loadPortfolioDividends = React.useCallback(
    async (
      portfolioId: string,
      marksJson: string,
      signal?: AbortSignal,
    ) => {
      setDividendsLoading(true);
      try {
        const qs = new URLSearchParams();
        if (marksJson) {
          qs.set("marks", marksJson);
        }
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        const res = await fetch(
          `/api/v1/portfolios/${portfolioId}/dividends${suffix}`,
          {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          },
        );
        if (signal?.aborted) return;
        if (!res.ok) {
          const err = (await res.json().catch(() => null)) as {
            code?: string;
          } | null;
          setActionError(mapServerError(res.status, err?.code));
          return;
        }
        const json = (await res.json()) as PortfolioDividendsPayload;
        if (signal?.aborted) return;
        setActionError(null);
        setDividendPayload(json);
      } catch {
        if (signal?.aborted) return;
        setActionError(t("portfolio.errors.generic"));
      } finally {
        if (!signal?.aborted) {
          setDividendsLoading(false);
        }
      }
    },
    [mapServerError, t],
  );

  const loadPortfolioDetail = React.useCallback(
    async (
      portfolioId: string,
      includeInactive: boolean,
      signal?: AbortSignal,
    ) => {
      setDetailLoading(true);
      try {
        const qs = new URLSearchParams();
        if (includeInactive) {
          qs.set("includeInactive", "true");
        }
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        const res = await fetch(`/api/v1/portfolios/${portfolioId}${suffix}`, {
          credentials: "include",
          cache: "no-store",
          ...(signal ? { signal } : {}),
        });
        if (signal?.aborted) return;
        if (!res.ok) {
          setSelectedDetail(null);
          return;
        }
        const json = (await res.json()) as PortfolioDetailPayload;
        if (signal?.aborted) return;
        setSelectedDetail(json);
      } catch {
        if (signal?.aborted) return;
        setSelectedDetail(null);
      } finally {
        if (!signal?.aborted) {
          setDetailLoading(false);
        }
      }
    },
    [],
  );

  const loadWorkspaceData = React.useCallback(
    async (signal?: AbortSignal) => {
      if (!investmentsModuleEnabled) {
        setStatus("disabled");
        setPortfolios([]);
        setSelectedDetail(null);
        return;
      }
      try {
        const qs = new URLSearchParams({
          view,
          includeArchived: includeArchived ? "true" : "false",
        });
        const [portRes, instRes, accRes] = await Promise.all([
          fetch(`/api/v1/portfolios?${qs.toString()}`, {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          }),
          fetch("/api/v1/instruments?limit=200", {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          }),
          fetch(`/api/v1/accounts?view=${encodeURIComponent(view)}`, {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          }),
        ]);
        if (signal?.aborted) return;

        if (portRes.status === 403) {
          const errJson = (await portRes.json().catch(() => null)) as {
            code?: string;
          } | null;
          if (errJson?.code === "MODULE_DISABLED") {
            setStatus("disabled");
            return;
          }
        }
        if (!portRes.ok) {
          setStatus("error");
          return;
        }
        const portJson = (await portRes.json()) as ListPortfoliosPayload;
        const instJson = instRes.ok
          ? ((await instRes.json()) as ListInstrumentsPayload)
          : { instruments: [] };
        const accJson = accRes.ok
          ? ((await accRes.json()) as ListAccountsPayload)
          : { accounts: [] };
        if (signal?.aborted) return;

        setPortfolios(portJson.portfolios);
        setCanWrite(portJson.canWrite);
        setInstruments(instJson.instruments);
        setAccounts(accJson.accounts);
        setSelectedPortfolioId((prev) => {
          if (prev && portJson.portfolios.some((p) => p.id === prev)) {
            return prev;
          }
          return (
            portJson.portfolios.find((p) => p.archivedAt === null)?.id ??
            portJson.portfolios[0]?.id ??
            null
          );
        });
        setStatus("ready");
      } catch {
        if (signal?.aborted) return;
        setStatus("error");
      }
    },
    [investmentsModuleEnabled, view, includeArchived],
  );

  React.useEffect(() => {
    const controller = new AbortController();
    setStatus(investmentsModuleEnabled ? "loading" : "disabled");
    void loadWorkspaceData(controller.signal);
    return () => controller.abort();
  }, [investmentsModuleEnabled, loadWorkspaceData]);

  React.useEffect(() => {
    setDividendPayload(null);
    setMarkInputs({});
    setAppliedMarksJson("");
  }, [selectedPortfolioId]);

  React.useEffect(() => {
    if (status !== "ready" || !selectedPortfolioId) {
      setSelectedDetail(null);
      setDividendPayload(null);
      return;
    }
    const controller = new AbortController();
    void loadPortfolioDetail(
      selectedPortfolioId,
      includeInactiveTrades,
      controller.signal,
    );
    void loadPortfolioDividends(
      selectedPortfolioId,
      appliedMarksJson,
      controller.signal,
    );
    return () => controller.abort();
  }, [
    status,
    selectedPortfolioId,
    includeInactiveTrades,
    appliedMarksJson,
    loadPortfolioDetail,
    loadPortfolioDividends,
  ]);

  const activePortfolios = React.useMemo(
    () => portfolios.filter((p) => p.archivedAt === null),
    [portfolios],
  );

  const distinctInstrumentCount = React.useMemo(() => {
    const ids = new Set<string>();
    for (const p of portfolios) {
      for (const pos of p.positions) {
        ids.add(pos.instrument.id);
      }
    }
    return ids.size;
  }, [portfolios]);

  const totalTradesCount = React.useMemo(
    () => portfolios.reduce((sum, p) => sum + p.tradeCount, 0),
    [portfolios],
  );

  const activeAccounts = React.useMemo(
    () => accounts.filter((acc) => acc.archivedAt === null),
    [accounts],
  );

  const eligiblePortfolioAccounts = React.useMemo(() => {
    return activeAccounts.filter((acc) => {
      if (editingPortfolio) {
        return acc.scopeId === editingPortfolio.scopeId;
      }
      return acc.visibility === formVisibility;
    });
  }, [activeAccounts, editingPortfolio, formVisibility]);

  const selectedTradePortfolio = React.useMemo(
    () => portfolios.find((p) => p.id === tradePortfolioId) ?? null,
    [portfolios, tradePortfolioId],
  );

  const eligibleTradeSettlementAccounts = React.useMemo(() => {
    if (!selectedTradePortfolio) return [];
    return activeAccounts.filter(
      (acc) => acc.scopeId === selectedTradePortfolio.scopeId,
    );
  }, [activeAccounts, selectedTradePortfolio]);

  const selectedTradeInstrument = React.useMemo(
    () => instruments.find((inst) => inst.id === tradeInstrumentId) ?? null,
    [instruments, tradeInstrumentId],
  );

  const effectiveTradeScale = React.useMemo(() => {
    if (tradeInstrumentMode === "existing" && selectedTradeInstrument) {
      return selectedTradeInstrument.scale;
    }
    const parsed = Number.parseInt(newInstScale, 10);
    if (
      Number.isInteger(parsed) &&
      parsed >= 0 &&
      parsed <= MAX_INSTRUMENT_SCALE
    ) {
      return parsed;
    }
    return DEFAULT_INSTRUMENT_SCALE;
  }, [tradeInstrumentMode, selectedTradeInstrument, newInstScale]);

  const [, setOkiNsReady] = React.useState(false);

  // Hydrate the lazy `oki` i18n namespace whenever OKI copy may be rendered
  // (create dialog, edit dialog regime hint, non-PL/disabled error paths, or OKI detail panel)
  React.useEffect(() => {
    const needsOkiNamespace =
      (portfolioDialogOpen &&
        (formTaxWrapper === "oki" || editingPortfolio?.taxWrapper === "oki")) ||
      selectedDetail?.portfolio.taxWrapper === "oki";
    if (!needsOkiNamespace) {
      return;
    }
    let cancelled = false;
    void ensureNamespacesLoaded(["oki"])
      .then(() => {
        if (!cancelled) {
          setOkiNsReady(true);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    portfolioDialogOpen,
    editingPortfolio?.taxWrapper,
    formTaxWrapper,
    selectedDetail?.portfolio.taxWrapper,
  ]);

  // Fetch active workspace members once when opening or switching into OKI create mode
  React.useEffect(() => {
    if (
      !portfolioDialogOpen ||
      editingPortfolio !== null ||
      formTaxWrapper !== "oki"
    ) {
      return;
    }
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch("/api/v1/oki/accounts", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok || controller.signal.aborted) return;
        const json = (await res.json()) as {
          workspaceMembers?: Array<{
            userId: string;
            role: string;
            isSelf: boolean;
          }>;
        };
        if (controller.signal.aborted) return;
        setOkiMembers(json.workspaceMembers ?? []);
      } catch {
        // Ignore transient probe errors; server validates on submit
      }
    })();
    return () => controller.abort();
  }, [portfolioDialogOpen, editingPortfolio, formTaxWrapper]);

  // Prefill private OKI taxpayer from cached members without re-fetching on visibility toggle
  React.useEffect(() => {
    if (
      !portfolioDialogOpen ||
      editingPortfolio !== null ||
      formTaxWrapper !== "oki" ||
      formVisibility !== "private"
    ) {
      return;
    }
    const self = okiMembers.find((m) => m.isSelf);
    if (self) {
      setFormOkiTaxpayerId(self.userId);
      setFormOkiTaxpayerConfirmed(true);
    }
  }, [
    portfolioDialogOpen,
    editingPortfolio,
    formTaxWrapper,
    formVisibility,
    okiMembers,
  ]);

  const openCreatePortfolioDialog = () => {
    setEditingPortfolio(null);
    setFormName("");
    setFormAssetClass("equity");
    setFormTaxWrapper("taxable");
    setFormCurrency(baseCurrency);
    setFormBrokerName("");
    setFormSettlementAccountId("__none__");
    setFormVisibility(view === "mine" ? "private" : "shared");
    setFormNotes("");
    setFormOkiTaxpayerId("");
    setFormOkiTaxpayerConfirmed(false);
    setFormOkiInstitution("");
    setFormOkiAccountForm("brokerage");
    setFormOkiOpenedOn("2027-01-02");
    setFormOkiClosedOn("");
    setFormOkiFundException(false);
    setFormOkiFundBasis("");
    setFormOkiFundSource("");
    setPortfolioFormError(null);
    setPortfolioDialogOpen(true);
  };

  const openEditPortfolioDialog = (p: PortfolioWithPositionsDto) => {
    setEditingPortfolio(p);
    setFormName(p.name);
    setFormAssetClass(p.assetClass);
    setFormTaxWrapper(p.taxWrapper);
    setFormCurrency(p.currency);
    setFormBrokerName(p.brokerName ?? "");
    setFormSettlementAccountId(p.settlementAccountId ?? "__none__");
    setFormVisibility(p.visibility);
    setFormNotes(p.notes ?? "");
    setPortfolioFormError(null);
    setPortfolioDialogOpen(true);
  };

  const openRecordTradeDialog = (preferredPortfolioId?: string) => {
    const targetPortfolio =
      activePortfolios.find((p) => p.id === preferredPortfolioId) ??
      activePortfolios[0] ??
      null;
    if (!targetPortfolio) return;
    const nowInput = currentLocalDateTimeInput();
    setTradePortfolioId(targetPortfolio.id);
    setTradeKind("buy");
    setTradeInstrumentMode(instruments.length > 0 ? "existing" : "new");
    setTradeInstrumentId(instruments[0]?.id ?? "__none__");
    setNewInstSymbol("");
    setNewInstName("");
    setNewInstKind(
      targetPortfolio.assetClass === "mixed"
        ? "equity"
        : targetPortfolio.assetClass,
    );
    setNewInstCurrency(targetPortfolio.currency);
    setNewInstIsin("");
    setNewInstMic("");
    setNewInstScale(String(DEFAULT_INSTRUMENT_SCALE));
    setTradeOccurredAt(nowInput);
    setTradeTaxDay(nowInput.slice(0, 10));
    setTradeTaxDayTouched(false);
    setTradeSequence("0");
    setTradeQtyText("");
    setTradeGrossText("");
    setTradeGrossCurrency(targetPortfolio.currency);
    setTradeFeeText("");
    setTradeFeeCurrency(targetPortfolio.currency);
    setTradeSplitN("2");
    setTradeSplitD("1");
    setTradeExternalId("");
    setTradeSettlementAccountId(
      targetPortfolio.settlementAccountId ?? "__none__",
    );
    setTradePostCashMovement(false);
    setTradeFormError(null);
    setTradeDialogOpen(true);
  };

  const selectedDivInstrument = React.useMemo(
    () => instruments.find((inst) => inst.id === divInstrumentId) ?? null,
    [instruments, divInstrumentId],
  );

  const dividendPreview = React.useMemo(() => {
    try {
      const g = parseOptionalMinor(divGrossText, divGrossCurrency);
      const w = parseOptionalMinor(divWithheldText, divWithheldCurrency);
      const f = parseOptionalMinor(divFeeText, divFeeCurrency);
      if (g <= 0n) return { valid: false as const, error: null, net: 0n };
      if (
        (w > 0n && divWithheldCurrency !== divGrossCurrency) ||
        (f > 0n && divFeeCurrency !== divGrossCurrency)
      ) {
        return { valid: false as const, error: "currencyMismatch" as const, net: 0n };
      }
      const calc = dividend(g, w, f);
      return { valid: true as const, error: null, net: calc.net };
    } catch {
      return { valid: false as const, error: "invalidAmount" as const, net: 0n };
    }
  }, [
    divGrossText,
    divGrossCurrency,
    divWithheldText,
    divWithheldCurrency,
    divFeeText,
    divFeeCurrency,
  ]);

  const openRecordDividendDialog = (preferredPortfolioId?: string) => {
    const targetPortfolio =
      activePortfolios.find((p) => p.id === preferredPortfolioId) ??
      activePortfolios[0] ??
      null;
    if (!targetPortfolio) return;
    const nowInput = currentLocalDateTimeInput();
    const defaultInstId =
      targetPortfolio.positions[0]?.instrument.id ??
      instruments[0]?.id ??
      "__none__";
    const defaultInstCur =
      instruments.find((i) => i.id === defaultInstId)?.currency ??
      targetPortfolio.currency;
    setDivPortfolioId(targetPortfolio.id);
    setDivInstrumentId(defaultInstId);
    setDivCountry("US");
    setDivPayDay(nowInput.slice(0, 10));
    setDivExDay("");
    setDivWhtTaxDay("");
    setDivFeeTaxDay("");
    setDivGrossText("");
    setDivGrossCurrency(defaultInstCur);
    setDivWithheldText("");
    setDivWithheldCurrency(defaultInstCur);
    setDivFeeText("");
    setDivFeeCurrency(defaultInstCur);
    setDivReinvest(false);
    setDivReinvestQtyText("");
    setDivReinvestOccurredAt(nowInput);
    setDivExternalId("");
    setDivNotes("");
    setDivFormError(null);
    setDivDialogOpen(true);
  };

  const handleSaveDividend = async (e: React.FormEvent) => {
    e.preventDefault();
    setDivFormError(null);

    if (!divPortfolioId) {
      setDivFormError(t("portfolio.errors.portfolioRequired"));
      return;
    }
    if (divInstrumentId === "__none__" || !selectedDivInstrument) {
      setDivFormError(t("portfolio.errors.instrumentRequired"));
      return;
    }
    const cleanCountry = divCountry.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(cleanCountry)) {
      setDivFormError(t("portfolio.dividendDialog.errCountry"));
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(divPayDay)) {
      setDivFormError(t("portfolio.dividendDialog.errPayDay"));
      return;
    }
    for (const optDay of [divExDay, divWhtTaxDay, divFeeTaxDay]) {
      if (optDay.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(optDay.trim())) {
        setDivFormError(t("portfolio.errors.invalidDateTime"));
        return;
      }
    }

    let grossMinor: bigint;
    let withheldMinor: bigint;
    let feeMinor: bigint;
    try {
      grossMinor = minor(normalizeDecimalInput(divGrossText), divGrossCurrency);
      if (grossMinor <= 0n) throw new Error("NON_POSITIVE");
    } catch {
      setDivFormError(t("portfolio.errors.invalidGrossAmount"));
      return;
    }
    try {
      withheldMinor = parseOptionalMinor(divWithheldText, divWithheldCurrency);
      feeMinor = parseOptionalMinor(divFeeText, divFeeCurrency);
      if (
        (withheldMinor > 0n && divWithheldCurrency !== divGrossCurrency) ||
        (feeMinor > 0n && divFeeCurrency !== divGrossCurrency)
      ) {
        setDivFormError(t("portfolio.errors.currencyMismatch"));
        return;
      }
      dividend(grossMinor, withheldMinor, feeMinor);
    } catch {
      setDivFormError(t("portfolio.dividendDialog.errWithheldExceedsGross"));
      return;
    }

    let reinvestPayload:
      | {
          quantity: { atoms: string; scale: number };
          occurredAt?: string;
        }
      | undefined;
    if (divReinvest) {
      try {
        const atoms = parsePositiveDecimalAtoms(
          divReinvestQtyText,
          selectedDivInstrument.scale,
        );
        const parsedDt = new Date(divReinvestOccurredAt);
        if (Number.isNaN(parsedDt.getTime())) {
          setDivFormError(t("portfolio.errors.invalidDateTime"));
          return;
        }
        reinvestPayload = {
          quantity: {
            atoms: atoms.toString(10),
            scale: selectedDivInstrument.scale,
          },
          occurredAt: parsedDt.toISOString(),
        };
      } catch {
        setDivFormError(t("portfolio.dividendDialog.errReinvestQty"));
        return;
      }
    }

    const trimmedExt = divExternalId.trim();
    const trimmedNotes = divNotes.trim();
    try {
      if (trimmedExt) assertNoCardSecretsInText(trimmedExt, "externalId");
      if (trimmedNotes) assertNoCardSecretsInText(trimmedNotes, "notes");
    } catch (err) {
      if (err instanceof ValidationError) {
        setDivFormError(t("portfolio.errors.cardSecretForbidden"));
        return;
      }
      throw err;
    }

    setSavingDividend(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/portfolios/${divPortfolioId}/dividends`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("dividend-save"),
          },
          body: JSON.stringify({
            instrumentId: divInstrumentId,
            country: cleanCountry,
            payDay: divPayDay,
            ...(divExDay.trim() ? { exDay: divExDay.trim() } : {}),
            ...(divWhtTaxDay.trim()
              ? { withholdingTaxDay: divWhtTaxDay.trim() }
              : {}),
            ...(divFeeTaxDay.trim() ? { feeTaxDay: divFeeTaxDay.trim() } : {}),
            gross: {
              minor: grossMinor.toString(10),
              currency: divGrossCurrency,
            },
            ...(withheldMinor > 0n
              ? {
                  withheld: {
                    minor: withheldMinor.toString(10),
                    currency: divWithheldCurrency,
                  },
                }
              : {}),
            ...(feeMinor > 0n
              ? {
                  fee: {
                    minor: feeMinor.toString(10),
                    currency: divFeeCurrency,
                  },
                }
              : {}),
            ...(reinvestPayload ? { reinvest: reinvestPayload } : {}),
            ...(trimmedExt ? { externalId: trimmedExt } : {}),
            ...(trimmedNotes ? { notes: trimmedNotes } : {}),
          }),
        },
      );
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setDivFormError(mapServerError(res.status, err?.code));
        return;
      }
      setDivDialogOpen(false);
      setToastMessage(t("portfolio.dividendRecordedToast"));
      setActionError(null);
      setSelectedPortfolioId(divPortfolioId);
      setLedgerTab("dividends");
      await loadWorkspaceData();
      await loadPortfolioDetail(divPortfolioId, includeInactiveTrades);
      await loadPortfolioDividends(divPortfolioId, appliedMarksJson);
    } catch {
      setDivFormError(t("portfolio.errors.generic"));
    } finally {
      setSavingDividend(false);
    }
  };

  const handleRecomputeLots = async () => {
    if (!selectedPortfolioId) return;
    setActionError(null);
    setRecomputingLots(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/portfolios/${selectedPortfolioId}/lots/recompute`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("lots-recompute"),
          },
          body: JSON.stringify({}),
        },
      );
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setActionError(mapServerError(res.status, err?.code));
        return;
      }
      setToastMessage(t("portfolio.lotsRecomputedToast"));
      await loadPortfolioDividends(selectedPortfolioId, appliedMarksJson);
    } catch {
      setActionError(t("portfolio.errors.generic"));
    } finally {
      setRecomputingLots(false);
    }
  };

  const handleSavePortfolio = async (e: React.FormEvent) => {
    e.preventDefault();
    setPortfolioFormError(null);
    const trimmedName = formName.trim();
    if (!trimmedName) {
      setPortfolioFormError(t("portfolio.errors.nameRequired"));
      return;
    }
    const trimmedBroker = formBrokerName.trim();
    const trimmedNotes = formNotes.trim();
    try {
      assertNoCardSecretsInText(trimmedName, "name");
      if (trimmedBroker) {
        assertNoCardSecretsInText(trimmedBroker, "brokerName");
      }
      if (trimmedNotes) {
        assertNoCardSecretsInText(trimmedNotes, "notes");
      }
    } catch (err) {
      if (err instanceof ValidationError) {
        setPortfolioFormError(t("portfolio.errors.cardSecretForbidden"));
        return;
      }
      throw err;
    }

    const settlementId =
      formSettlementAccountId !== "__none__" ? formSettlementAccountId : null;

    let okiPayload: Record<string, unknown> | undefined;
    if (!editingPortfolio && formTaxWrapper === "oki") {
      const selfMember = okiMembers.find((m) => m.isSelf);
      const resolvedTaxpayerId =
        formVisibility === "private"
          ? (formOkiTaxpayerId || selfMember?.userId || "")
          : formOkiTaxpayerId;
      if (!resolvedTaxpayerId) {
        setPortfolioFormError(t("oki.errors.taxpayerRequired"));
        return;
      }
      if (formVisibility === "shared" && !formOkiTaxpayerConfirmed) {
        setPortfolioFormError(t("oki.errors.taxpayerConfirmationRequired"));
        return;
      }
      const trimmedInst = (formOkiInstitution || trimmedBroker).trim();
      if (!trimmedInst) {
        setPortfolioFormError(t("oki.errors.generic"));
        return;
      }
      const effectiveFundException =
        formOkiAccountForm === "investment_fund" && formOkiFundException;
      const trimmedBasis = formOkiFundBasis.trim();
      const trimmedSource = formOkiFundSource.trim();
      if (effectiveFundException && (!trimmedBasis || !trimmedSource)) {
        setPortfolioFormError(t("oki.errors.fundExceptionProofRequired"));
        return;
      }
      okiPayload = {
        taxpayerId: resolvedTaxpayerId,
        taxpayerConfirmed:
          formVisibility === "private" ? true : formOkiTaxpayerConfirmed,
        institutionName: trimmedInst,
        accountForm: formOkiAccountForm,
        openedOn: formOkiOpenedOn,
        closedOn: formOkiClosedOn.trim() || null,
        fundException: effectiveFundException,
        ...(effectiveFundException
          ? {
              fundExceptionBasis: trimmedBasis,
              fundExceptionSource: trimmedSource,
            }
          : {}),
      };
    }

    setSavingPortfolio(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const url = editingPortfolio
        ? `/api/v1/portfolios/${editingPortfolio.id}`
        : "/api/v1/portfolios";
      const method = editingPortfolio ? "PATCH" : "POST";
      const payload = editingPortfolio
        ? {
            revision: editingPortfolio.revision,
            name: trimmedName,
            ...(editingPortfolio.taxWrapper !== "oki" && formTaxWrapper !== "oki"
              ? { taxWrapper: formTaxWrapper }
              : {}),
            assetClass: formAssetClass,
            brokerName: trimmedBroker || null,
            settlementAccountId: settlementId,
            notes: trimmedNotes || null,
          }
        : {
            name: trimmedName,
            taxWrapper: formTaxWrapper,
            assetClass: formAssetClass,
            currency: formCurrency,
            brokerName: trimmedBroker || null,
            settlementAccountId: settlementId,
            visibility: formVisibility,
            notes: trimmedNotes || null,
            ...(okiPayload ? { oki: okiPayload } : {}),
          };
      const res = await fetch(url, {
        method,
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("portfolio-save"),
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setPortfolioFormError(mapServerError(res.status, err?.code));
        return;
      }
      const saved = (await res.json()) as { portfolio: { id: string } };
      setPortfolioDialogOpen(false);
      setToastMessage(
        editingPortfolio
          ? t("portfolio.updatedToast")
          : t("portfolio.createdToast"),
      );
      setActionError(null);
      setSelectedPortfolioId(saved.portfolio.id);
      await loadWorkspaceData();
      await loadPortfolioDetail(saved.portfolio.id, includeInactiveTrades);
    } catch {
      setPortfolioFormError(t("portfolio.errors.generic"));
    } finally {
      setSavingPortfolio(false);
    }
  };

  const handleArchiveToggle = async (item: PortfolioWithPositionsDto) => {
    setActionError(null);
    setActionBusyId(item.id);
    try {
      const csrfToken = await fetchCsrfToken();
      const archiving = item.archivedAt === null;
      const res = await fetch(`/api/v1/portfolios/${item.id}`, {
        method: "PATCH",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("portfolio-archive"),
        },
        body: JSON.stringify({
          revision: item.revision,
          archived: archiving,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setActionError(mapServerError(res.status, err?.code));
        return;
      }
      setToastMessage(
        archiving
          ? t("portfolio.archivedToast")
          : t("portfolio.restoredToast"),
      );
      await loadWorkspaceData();
      if (selectedPortfolioId === item.id) {
        await loadPortfolioDetail(item.id, includeInactiveTrades);
      }
    } catch {
      setActionError(t("portfolio.errors.generic"));
    } finally {
      setActionBusyId(null);
    }
  };

  const handleSaveTrade = async (e: React.FormEvent) => {
    e.preventDefault();
    setTradeFormError(null);

    if (!tradePortfolioId) {
      setTradeFormError(t("portfolio.errors.portfolioRequired"));
      return;
    }

    const parsedOccurred = new Date(tradeOccurredAt);
    if (Number.isNaN(parsedOccurred.getTime())) {
      setTradeFormError(t("portfolio.errors.invalidDateTime"));
      return;
    }
    const occurredAtIso = parsedOccurred.toISOString();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeTaxDay)) {
      setTradeFormError(t("portfolio.errors.invalidDateTime"));
      return;
    }

    if (!NON_NEGATIVE_INT_RE.test(tradeSequence.trim())) {
      setTradeFormError(t("portfolio.errors.invalidSequence"));
      return;
    }
    const sequenceNum = Number.parseInt(tradeSequence.trim(), 10);

    const needsInstrument = tradeKindNeedsInstrument(tradeKind);
    const allowsInstrument = needsInstrument || tradeKind === "fee";
    let instrumentId: string | undefined;
    let inlineInstrument:
      | {
          symbol: string;
          name: string;
          kind: InstrumentKind;
          currency: string;
          isin?: string | null;
          mic?: string | null;
          scale: number;
        }
      | undefined;

    if (allowsInstrument) {
      if (tradeInstrumentMode === "existing" && tradeInstrumentId !== "__none__") {
        instrumentId = tradeInstrumentId;
      } else if (tradeInstrumentMode === "new") {
        const sym = newInstSymbol.trim();
        const instName = newInstName.trim();
        if (!sym || !instName) {
          setTradeFormError(t("portfolio.errors.instrumentRequired"));
          return;
        }
        const parsedScale = Number.parseInt(newInstScale.trim(), 10);
        if (
          !Number.isInteger(parsedScale) ||
          parsedScale < 0 ||
          parsedScale > MAX_INSTRUMENT_SCALE
        ) {
          setTradeFormError(t("portfolio.errors.invalidScale"));
          return;
        }
        try {
          assertNoCardSecretsInText(sym, "symbol");
          assertNoCardSecretsInText(instName, "name");
        } catch (err) {
          if (err instanceof ValidationError) {
            setTradeFormError(t("portfolio.errors.cardSecretForbidden"));
            return;
          }
          throw err;
        }
        inlineInstrument = {
          symbol: sym,
          name: instName,
          kind: newInstKind,
          currency: newInstCurrency,
          isin: newInstIsin.trim() ? newInstIsin.trim().toUpperCase() : null,
          mic: newInstMic.trim() ? newInstMic.trim().toUpperCase() : null,
          scale: parsedScale,
        };
      }
    }

    if (needsInstrument && !instrumentId && !inlineInstrument) {
      setTradeFormError(t("portfolio.errors.instrumentRequired"));
      return;
    }

    let quantity: { atoms: string; scale: number } | undefined;
    if (tradeKind === "buy" || tradeKind === "sell") {
      try {
        const atoms = parsePositiveDecimalAtoms(
          tradeQtyText,
          effectiveTradeScale,
        );
        quantity = {
          atoms: atoms.toString(10),
          scale: effectiveTradeScale,
        };
      } catch {
        setTradeFormError(t("portfolio.errors.invalidQuantity"));
        return;
      }
    }

    let splitRatio: { n: string; d: string } | undefined;
    if (tradeKind === "split") {
      if (
        !POSITIVE_INT_RE.test(tradeSplitN.trim()) ||
        !POSITIVE_INT_RE.test(tradeSplitD.trim())
      ) {
        setTradeFormError(t("portfolio.errors.invalidSplitRatio"));
        return;
      }
      splitRatio = {
        n: tradeSplitN.trim(),
        d: tradeSplitD.trim(),
      };
    }

    let gross: { minor: string; currency: string } | undefined;
    if (
      tradeKind === "buy" ||
      tradeKind === "sell" ||
      tradeKind === "dividend" ||
      tradeKind === "deposit" ||
      tradeKind === "withdrawal"
    ) {
      const normalizedGross = normalizeDecimalInput(tradeGrossText);
      const grossRequired =
        tradeKind === "dividend" ||
        tradeKind === "deposit" ||
        tradeKind === "withdrawal";
      if (normalizedGross.length > 0 || grossRequired) {
        try {
          const parsedGross = minor(normalizedGross, tradeGrossCurrency);
          if (parsedGross <= 0n) throw new Error("NON_POSITIVE");
          gross = {
            minor: parsedGross.toString(10),
            currency: tradeGrossCurrency,
          };
        } catch {
          setTradeFormError(t("portfolio.errors.invalidGrossAmount"));
          return;
        }
      }
    }

    let fee: { minor: string; currency: string } | undefined;
    if (tradeKind !== "split") {
      const normalizedFee = normalizeDecimalInput(tradeFeeText);
      const feeRequired = tradeKind === "fee";
      if (normalizedFee.length > 0 || feeRequired) {
        try {
          const parsedFee = minor(normalizedFee, tradeFeeCurrency);
          if (parsedFee < 0n || (feeRequired && parsedFee === 0n)) {
            throw new Error("INVALID_FEE");
          }
          fee = {
            minor: parsedFee.toString(10),
            currency: tradeFeeCurrency,
          };
        } catch {
          setTradeFormError(t("portfolio.errors.invalidFeeAmount"));
          return;
        }
      }
    }

    const trimmedExternalId = tradeExternalId.trim();
    if (trimmedExternalId) {
      try {
        assertNoCardSecretsInText(trimmedExternalId, "externalId");
      } catch (err) {
        if (err instanceof ValidationError) {
          setTradeFormError(t("portfolio.errors.cardSecretForbidden"));
          return;
        }
        throw err;
      }
    }

    const settlementAccountId =
      tradeKindSupportsCashMovement(tradeKind) &&
      tradeSettlementAccountId !== "__none__"
        ? tradeSettlementAccountId
        : null;

    setSavingTrade(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/trades", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("trade-record"),
        },
        body: JSON.stringify({
          portfolioId: tradePortfolioId,
          ...(instrumentId ? { instrumentId } : {}),
          ...(inlineInstrument ? { instrument: inlineInstrument } : {}),
          kind: tradeKind,
          occurredAt: occurredAtIso,
          sequence: sequenceNum,
          taxDay: tradeTaxDay,
          ...(quantity ? { quantity } : {}),
          ...(gross ? { gross } : {}),
          ...(fee ? { fee } : {}),
          ...(splitRatio ? { splitRatio } : {}),
          ...(trimmedExternalId ? { externalId: trimmedExternalId } : {}),
          ...(settlementAccountId ? { settlementAccountId } : {}),
          ...(settlementAccountId && tradePostCashMovement
            ? { postCashMovement: true }
            : {}),
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setTradeFormError(mapServerError(res.status, err?.code));
        return;
      }
      setTradeDialogOpen(false);
      setToastMessage(t("portfolio.tradeRecordedToast"));
      setActionError(null);
      setSelectedPortfolioId(tradePortfolioId);
      await loadWorkspaceData();
      await loadPortfolioDetail(tradePortfolioId, includeInactiveTrades);
      await loadPortfolioDividends(tradePortfolioId, appliedMarksJson);
    } catch {
      setTradeFormError(t("portfolio.errors.generic"));
    } finally {
      setSavingTrade(false);
    }
  };

  const handleConfirmVoidTrade = async () => {
    if (!voidingTrade) return;
    setActionError(null);
    setActionBusyId(voidingTrade.id);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/trades/${voidingTrade.id}/void`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("trade-void"),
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
      const affectedPortfolioId = voidingTrade.portfolioId;
      setVoidingTrade(null);
      setToastMessage(t("portfolio.tradeVoidedToast"));
      await loadWorkspaceData();
      if (selectedPortfolioId === affectedPortfolioId) {
        await loadPortfolioDetail(affectedPortfolioId, includeInactiveTrades);
        await loadPortfolioDividends(affectedPortfolioId, appliedMarksJson);
      }
    } catch {
      setActionError(t("portfolio.errors.generic"));
    } finally {
      setActionBusyId(null);
    }
  };

  const portfolioSubTab = React.useMemo(() => {
    if (showBrokerImport) return "broker";
    if (workspaceTab === "portfolios") return "holdings";
    if (workspaceTab === "ledger") {
      return ledgerTab === "dividends" ? "dividends" : "trades";
    }
    if (workspaceTab === "import_sync") return "broker";
    return "planning";
  }, [showBrokerImport, workspaceTab, ledgerTab]);

  const portfolioSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!investmentsModuleEnabled || status !== "ready") return [];
    const sigs: TresoSignalId[] = [];
    if (portfolios.length === 0) {
      sigs.push("portfolio_no_positions");
    }
    if (dividendPayload?.pnl.unrealized.status === "missing_live_fx") {
      sigs.push("portfolio_fx_missing");
    }
    if (dividendPayload?.pnl.unrealized.status === "awaiting_marks") {
      sigs.push("missing_valuations");
    }
    if (showBrokerImport || workspaceTab === "import_sync") {
      sigs.push("broker_sync_file_only");
    }
    return sigs;
  }, [
    investmentsModuleEnabled,
    status,
    portfolios.length,
    dividendPayload,
    showBrokerImport,
    workspaceTab,
  ]);

  useTresoScreen({
    screenId: "investments",
    subTab: portfolioSubTab,
    realSignals: portfolioSignals,
    entityHint: "portfolio",
    dataState: !investmentsModuleEnabled
      ? "disabled"
      : status === "loading"
        ? "loading"
        : status === "error"
          ? "error"
          : "ready",
  });

  useTresoFocusTarget("portfolio.brokerImport", () => {
    if (!showBrokerImport) {
      setWorkspaceTab("import_sync");
    }
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-testid="broker-import-view"], [data-testid="broker-file-only-import-btn"], [data-testid="portfolio-tab-open-broker-import-btn"], [data-testid="portfolio-broker-import-btn"]',
      );
      focusDomElementSafely(el);
    }, 50);
  });

  useTresoFocusTarget("portfolio.ledger", () => {
    setShowBrokerImport(false);
    setWorkspaceTab("ledger");
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-testid="portfolio-tab-ledger"], [data-testid="portfolio-tabs"]',
      );
      focusDomElementSafely(el);
    }, 40);
  });

  return (
    <div className="space-y-6" data-testid="portfolio-page">
      {/* Header */}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Briefcase
              className="h-5 w-5 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h1 className="tr-heading text-2xl font-extrabold tracking-tight">
              {t("portfolio.title")}
            </h1>
            {status === "ready" && !canWrite ? (
              <Badge variant="outline" data-testid="portfolio-readonly-badge">
                <Eye className="h-3 w-3" aria-hidden="true" />
                {t("portfolio.readOnlyBadge")}
              </Badge>
            ) : null}
          </div>
          <p className="tr-muted max-w-3xl text-sm leading-relaxed">
            {t("portfolio.description")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs font-medium text-[var(--tr-fg-muted)]">
            <Switch
              checked={includeArchived}
              onCheckedChange={(checked) => setIncludeArchived(checked)}
              aria-label={t("portfolio.showArchived")}
              data-testid="portfolio-show-archived"
            />
            <span>{t("portfolio.showArchived")}</span>
          </label>

          {canWrite && status === "ready" && !showBrokerImport ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                disabled={!canMutate || activePortfolios.length === 0}
                onClick={() => {
                  setActionError(null);
                  setShowBrokerImport(true);
                }}
                data-testid="portfolio-broker-import-btn"
              >
                <Upload className="h-4 w-4" aria-hidden="true" />
                {t("portfolio.importBrokerButton")}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!canMutate || activePortfolios.length === 0}
                onClick={() => openRecordTradeDialog(selectedPortfolioId ?? undefined)}
                data-testid="portfolio-record-trade-btn"
              >
                <ReceiptText className="h-4 w-4" aria-hidden="true" />
                {t("portfolio.recordTradeButton")}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!canMutate || activePortfolios.length === 0}
                onClick={() =>
                  openRecordDividendDialog(selectedPortfolioId ?? undefined)
                }
                data-testid="portfolio-record-dividend-btn"
              >
                <Coins className="h-4 w-4" aria-hidden="true" />
                {t("portfolio.recordDividendButton")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!canMutate}
                onClick={openCreatePortfolioDialog}
                data-testid="portfolio-add-btn"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                {t("portfolio.addButton")}
              </Button>
            </>
          ) : null}
        </div>
      </header>

      {/* Non-Double-Counting Notice */}
      <div
        role="note"
        className="tr-surface-subtle flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs"
      >
        <div className="flex items-center gap-2">
          <Info
            className="h-4 w-4 shrink-0 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
          <span>{t("portfolio.singleAttributionNotice")}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {onNavigate ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                data-testid="portfolio-open-valuations-btn"
                onClick={() => onNavigate("/valuations")}
              >
                <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />
                {t("portfolio.updateValuationsButton")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                data-testid="portfolio-open-connections-btn"
                onClick={() => onNavigate("/connections")}
              >
                <Plug className="h-3.5 w-3.5" aria-hidden="true" />
                {t("portfolio.openConnectionsButton")}
              </Button>
            </>
          ) : null}
          <Button variant="ghost" size="sm" onClick={onOpenAccounts}>
            <Landmark className="h-3.5 w-3.5" aria-hidden="true" />
            {t("portfolio.openAccountsAction")}
          </Button>
        </div>
      </div>

      {toastMessage ? (
        <div
          role="status"
          data-testid="portfolio-toast"
          className="tr-surface-subtle flex items-center gap-2 px-4 py-3 text-sm font-medium"
        >
          <CheckCircle2
            className="h-4 w-4 text-[var(--tr-success)]"
            aria-hidden="true"
          />
          <span>{toastMessage}</span>
        </div>
      ) : null}

      {actionError ? (
        <div
          role="alert"
          data-testid="portfolio-error-alert"
          className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-3 text-sm font-medium text-[var(--tr-danger-fg)]"
        >
          <AlertOctagon className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{actionError}</span>
        </div>
      ) : null}

      {status === "disabled" ? (
        <StatePanel
          state="empty"
          testId="portfolio-disabled-state"
          title={t("portfolio.disabledTitle")}
          description={t("portfolio.disabledDescription")}
          action={
            <Button variant="primary" size="sm" onClick={onOpenSetup}>
              {t("portfolio.enableModuleAction")}
            </Button>
          }
        />
      ) : status === "loading" ? (
        <StatePanel
          state="loading"
          testId="portfolio-loading-state"
          title={t("portfolio.loadingTitle")}
          description={t("portfolio.loadingDescription")}
        />
      ) : status === "error" ? (
        <StatePanel
          state="error"
          testId="portfolio-error-state"
          title={t("portfolio.errorTitle")}
          description={t("portfolio.errorDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => void loadWorkspaceData()}
            >
              {t("common.retry")}
            </Button>
          }
        />
      ) : showBrokerImport ? (
        <React.Suspense
          fallback={
            <StatePanel
              state="loading"
              testId="broker-import-loading-state"
              title={t("portfolio.brokerImport.loadingTitle")}
              description={t("portfolio.brokerImport.loadingDescription")}
            />
          }
        >
          <BrokerImport
            locale={locale}
            baseCurrency={baseCurrency}
            portfolios={portfolios}
            initialPortfolioId={selectedPortfolioId}
            canMutate={canMutate}
            onBack={() => setShowBrokerImport(false)}
            onImported={async (importedPortfolioId) => {
              setSelectedPortfolioId(importedPortfolioId);
              await loadWorkspaceData();
              await loadPortfolioDetail(
                importedPortfolioId,
                includeInactiveTrades,
              );
              await loadPortfolioDividends(
                importedPortfolioId,
                appliedMarksJson,
              );
            }}
          />
        </React.Suspense>
      ) : (
        <>
          {/* Real Portfolio Value & P&L Summary Strip */}
          {(() => {
            const selectedPortfolio =
              portfolios.find((p) => p.id === selectedPortfolioId) ??
              activePortfolios[0] ??
              null;
            const markPln = dividendPayload?.pnl.unrealized.markPln ?? null;
            const basisPln = dividendPayload?.pnl.unrealized.basisPln ?? null;
            const unrealizedDeltaPln =
              dividendPayload?.pnl.unrealized.deltaPln ?? null;
            const realizedKpi = evaluatePortfolioRealizedKpi(
              dividendPayload?.pnl,
            );
            const hasMarketValue = markPln !== null;
            const primaryValuePln = markPln ?? basisPln;
            const combinedGainPln = realizedKpi.combinedGainPln;
            const realRebalancePositions = (
              dividendPayload?.pnl.unrealized.positions ?? []
            )
              .filter(
                (p) => p.markPln !== null && BigInt(p.markPln) > 0n,
              )
              .map((p) => ({
                id: p.instrumentId,
                label: p.symbol,
                valueMinor: p.markPln!,
              }));
            const resolvedWorkspaceTab =
              workspaceTab === "planning" && !portfolioPlanningEnabled
                ? "portfolios"
                : workspaceTab;

            return (
              <>
                <section
                  className="grid grid-cols-2 gap-3 lg:grid-cols-4"
                  data-testid="portfolio-summary-kpis"
                >
                  <Card className="p-3.5 sm:p-5">
                    <p className="tr-muted text-xs font-semibold">
                      {hasMarketValue
                        ? t("portfolio.summary.valuedTitle")
                        : t("portfolio.summary.costBasisTitle")}
                    </p>
                    <div
                      className="mt-1.5 text-lg font-extrabold tracking-tight tabular-nums sm:text-2xl"
                      data-testid="portfolio-kpi-value"
                    >
                      {primaryValuePln !== null ? (
                        <MoneyAmount>
                          {formatMinorString(primaryValuePln, "PLN", fmtLocale)}
                        </MoneyAmount>
                      ) : (
                        <span className="text-[var(--tr-fg-muted)]">—</span>
                      )}
                    </div>
                    <p className="tr-muted mt-1 text-[11px]">
                      {selectedPortfolio
                        ? hasMarketValue
                          ? selectedPortfolio.name
                          : `${selectedPortfolio.name} · ${t("portfolio.summary.missingMarksHint")}`
                        : t("portfolio.kpiCatalogHint", {
                            count: instruments.length,
                          })}
                    </p>
                  </Card>

                  <Card className="p-3.5 sm:p-5">
                    <p className="tr-muted text-xs font-semibold">
                      {t("portfolio.summary.unrealizedTitle")}
                    </p>
                    <div
                      className={`mt-1.5 text-lg font-extrabold tracking-tight tabular-nums sm:text-2xl ${pnlDeltaClass(unrealizedDeltaPln)}`}
                      data-testid="portfolio-kpi-unrealized"
                    >
                      {unrealizedDeltaPln !== null ? (
                        <MoneyAmount>
                          {formatMinorString(
                            unrealizedDeltaPln,
                            "PLN",
                            fmtLocale,
                          )}
                        </MoneyAmount>
                      ) : (
                        "—"
                      )}
                    </div>
                    <p className="tr-muted mt-1 text-[11px]">
                      {t("portfolio.pnl.unrealized.badge")}
                    </p>
                  </Card>

                  <Card className="p-3.5 sm:p-5">
                    <p className="tr-muted text-xs font-semibold">
                      {t("portfolio.summary.realizedAndDivTitle")}
                    </p>
                    <div
                      className={`mt-1.5 text-lg font-extrabold tracking-tight tabular-nums sm:text-2xl ${pnlDeltaClass(combinedGainPln)}`}
                      data-testid="portfolio-kpi-realized"
                    >
                      {combinedGainPln !== null ? (
                        <MoneyAmount>
                          {formatMinorString(combinedGainPln, "PLN", fmtLocale)}
                        </MoneyAmount>
                      ) : (
                        <span className="text-[var(--tr-fg-muted)]">—</span>
                      )}
                    </div>
                    <p
                      className="tr-muted mt-1 text-[11px]"
                      data-testid="portfolio-kpi-realized-status"
                    >
                      {realizedKpi.realizedNotComputed ? (
                        <>
                          <span>{t("portfolio.summary.realizedNotComputed")}</span>
                          {realizedKpi.dividendsNetPln !== null ? (
                            <>
                              {" · "}
                              {t("portfolio.summary.dividendsOnlyLabel")}{" "}
                              <MoneyAmount>
                                {formatMinorString(
                                  realizedKpi.dividendsNetPln,
                                  "PLN",
                                  fmtLocale,
                                )}
                              </MoneyAmount>
                            </>
                          ) : null}
                        </>
                      ) : (
                        t("portfolio.pnl.realized.badge")
                      )}
                    </p>
                  </Card>

                  <Card className="p-3.5 sm:p-5">
                    <p className="tr-muted text-xs font-semibold">
                      {t("portfolio.kpiPortfolios")}
                    </p>
                    <p className="mt-1.5 text-lg font-extrabold tracking-tight tabular-nums sm:text-2xl">
                      {activePortfolios.length}
                    </p>
                    <p className="tr-muted tr-tabular mt-1 text-[11px]">
                      {t("portfolio.summary.metaCounts", {
                        instruments: distinctInstrumentCount,
                        trades: totalTradesCount,
                      })}
                    </p>
                  </Card>
                </section>

                <Tabs
                  value={resolvedWorkspaceTab}
                  onValueChange={(val) =>
                    setWorkspaceTab(
                      val as
                        | "portfolios"
                        | "ledger"
                        | "import_sync"
                        | "planning",
                    )
                  }
                  className="space-y-5"
                  data-testid="portfolio-tabs"
                >
                  <TabsList aria-label={t("portfolio.title")}>
                    <TabsTrigger
                      value="portfolios"
                      data-testid="portfolio-tab-portfolios"
                    >
                      {t("portfolio.workspaceTabs.portfolios")}
                    </TabsTrigger>
                    <TabsTrigger
                      value="ledger"
                      data-testid="portfolio-tab-ledger"
                    >
                      {t("portfolio.workspaceTabs.ledger")}
                    </TabsTrigger>
                    <TabsTrigger
                      value="import_sync"
                      data-testid="portfolio-tab-import-sync"
                    >
                      {t("portfolio.workspaceTabs.importSync")}
                    </TabsTrigger>
                    {portfolioPlanningEnabled ? (
                      <TabsTrigger
                        value="planning"
                        data-testid="portfolio-tab-planning"
                      >
                        {t("portfolio.workspaceTabs.planning")}
                      </TabsTrigger>
                    ) : null}
                  </TabsList>

                  <TabsContent value="portfolios" className="space-y-5">
                    {/* Portfolios Grid */}
                    {portfolios.length === 0 ? (
                      <StatePanel
                        state="empty"
                        testId="portfolio-empty-state"
                        title={t("portfolio.emptyTitle")}
                        description={t("portfolio.emptyDescription")}
                        action={
                          canMutate ? (
                            <Button
                              variant="primary"
                              size="sm"
                              onClick={openCreatePortfolioDialog}
                            >
                              <Plus className="h-4 w-4" aria-hidden="true" />
                              {t("portfolio.addButton")}
                            </Button>
                          ) : undefined
                        }
                      />
                    ) : (
                      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                        {portfolios.map((item) => {
                          const isArchived = item.archivedAt !== null;
                          const isSelected = selectedPortfolioId === item.id;
                          const busy = actionBusyId === item.id;

                          return (
                            <Card
                              key={item.id}
                              data-testid={`portfolio-card-${item.id}`}
                              className={
                                isSelected
                                  ? "border-[var(--tr-accent)]"
                                  : undefined
                              }
                            >
                              <CardHeader className="pb-3">
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                  <div className="min-w-0 space-y-1">
                                    <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                                      <span className="truncate">{item.name}</span>
                                      {isArchived ? (
                                        <Badge variant="outline">
                                          {t("portfolio.archivedBadge")}
                                        </Badge>
                                      ) : null}
                                    </CardTitle>
                                    <CardDescription className="flex flex-wrap items-center gap-1.5 text-xs">
                                      <Badge variant="accent">
                                        {t(`portfolio.assetClasses.${item.assetClass}`)}
                                      </Badge>
                                      <Badge variant="outline">
                                        {t(`portfolio.taxWrappers.${item.taxWrapper}`)}
                                      </Badge>
                                      <Badge variant="outline" className="tr-tabular">
                                        {item.currency}
                                      </Badge>
                                      <Badge variant="outline">
                                        {item.visibility === "private"
                                          ? t("portfolio.scopePrivate")
                                          : t("portfolio.scopeShared")}
                                      </Badge>
                                    </CardDescription>
                                  </div>

                                  <Button
                                    variant={isSelected ? "primary" : "secondary"}
                                    size="sm"
                                    onClick={() => {
                                      setSelectedPortfolioId(item.id);
                                      setWorkspaceTab("ledger");
                                    }}
                                    data-testid={`portfolio-select-${item.id}`}
                                  >
                                    <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                                    {t("portfolio.inspectLedgerButton")}
                                  </Button>
                                </div>
                              </CardHeader>

                              <CardContent className="space-y-4">
                                <div className="tr-muted flex flex-wrap gap-x-4 gap-y-1 text-xs">
                                  {item.brokerName ? (
                                    <span>
                                      {t("portfolio.brokerLabel")}:{" "}
                                      <strong className="text-[var(--tr-fg)]">
                                        {item.brokerName}
                                      </strong>
                                    </span>
                                  ) : null}
                                  {item.settlementAccountName ? (
                                    <span>
                                      {t("portfolio.settlementLabel")}:{" "}
                                      <strong className="text-[var(--tr-fg)]">
                                        {item.settlementAccountName}
                                      </strong>
                                    </span>
                                  ) : null}
                                  <span className="tr-tabular">
                                    {t("portfolio.tradeCountLabel", {
                                      count: item.tradeCount,
                                    })}
                                  </span>
                                </div>

                                {item.notes ? (
                                  <p className="tr-muted text-xs">{item.notes}</p>
                                ) : null}

                                {/* Open positions in this isolated broker account */}
                                <div className="space-y-2">
                                  <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--tr-fg-muted)]">
                                    {t("portfolio.positionsHeading")}
                                  </h3>
                                  {item.positions.length === 0 ? (
                                    <p className="tr-surface-subtle tr-muted px-3 py-2 text-xs">
                                      {t("portfolio.noOpenPositions")}
                                    </p>
                                  ) : (
                                    <div className="divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
                                      {item.positions.map((pos) => (
                                        <div
                                          key={pos.instrument.id}
                                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                                          data-testid={`portfolio-pos-${item.id}-${pos.instrument.id}`}
                                        >
                                          <div className="min-w-0">
                                            <div className="flex flex-wrap items-center gap-1.5">
                                              <span className="font-bold">
                                                {pos.instrument.symbol}
                                              </span>
                                              <Badge variant="outline">
                                                {t(
                                                  `portfolio.instrumentKinds.${pos.instrument.kind}`,
                                                )}
                                              </Badge>
                                              {pos.instrument.isin ? (
                                                <span className="tr-muted tr-tabular">
                                                  {pos.instrument.isin}
                                                </span>
                                              ) : null}
                                              {pos.instrument.mic ? (
                                                <span className="tr-muted">
                                                  {pos.instrument.mic}
                                                </span>
                                              ) : null}
                                            </div>
                                            <p className="tr-muted truncate">
                                              {pos.instrument.name}
                                            </p>
                                          </div>
                                          <div className="text-right">
                                            <p
                                              className="tr-tabular font-bold"
                                              data-testid={`portfolio-pos-qty-${item.id}-${pos.instrument.id}`}
                                            >
                                              {t("portfolio.quantityWithUnit", {
                                                qty: formatQtyAtoms(
                                                  pos.quantity.atoms,
                                                  pos.quantity.scale,
                                                  fmtLocale,
                                                ),
                                              })}
                                            </p>
                                            <p className="tr-muted text-[11px]">
                                              {t("portfolio.quoteCurrencyMeta", {
                                                currency: pos.instrument.currency,
                                              })}
                                            </p>
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>

                                {canWrite ? (
                                  <div className="flex flex-wrap gap-2 pt-1">
                                    {!isArchived ? (
                                      <>
                                        <Button
                                          variant="secondary"
                                          size="sm"
                                          disabled={!canMutate || busy}
                                          onClick={() => openRecordTradeDialog(item.id)}
                                          data-testid={`portfolio-trade-${item.id}`}
                                        >
                                          <Plus
                                            className="h-3.5 w-3.5"
                                            aria-hidden="true"
                                          />
                                          {t("portfolio.recordTradeButton")}
                                        </Button>
                                        <Button
                                          variant="secondary"
                                          size="sm"
                                          disabled={!canMutate || busy}
                                          onClick={() => openEditPortfolioDialog(item)}
                                          data-testid={`portfolio-edit-${item.id}`}
                                        >
                                          <Pencil
                                            className="h-3.5 w-3.5"
                                            aria-hidden="true"
                                          />
                                          {t("portfolio.editButton")}
                                        </Button>
                                      </>
                                    ) : null}

                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      disabled={!canMutate || busy}
                                      onClick={() => void handleArchiveToggle(item)}
                                      data-testid={`portfolio-archive-${item.id}`}
                                    >
                                      {isArchived ? (
                                        <ArchiveRestore
                                          className="h-3.5 w-3.5"
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <Archive
                                          className="h-3.5 w-3.5"
                                          aria-hidden="true"
                                        />
                                      )}
                                      {isArchived
                                        ? t("portfolio.restoreButton")
                                        : t("portfolio.archiveButton")}
                                    </Button>
                                  </div>
                                ) : null}
                              </CardContent>
                            </Card>
                          );
                        })}
                      </section>
                    )}

                    {/* Contextual OKI Qualification Panel (no contribution-limit bar) */}
                    {selectedPortfolioId &&
                    (selectedDetail?.portfolio.taxWrapper === "oki" ||
                      portfolios.find((p) => p.id === selectedPortfolioId)?.taxWrapper ===
                        "oki") ? (
                      <React.Suspense
                        fallback={
                          <StatePanel
                            state="loading"
                            testId="oki-lazy-loading"
                            title={t("portfolio.loadingTitle")}
                            description={t("portfolio.loadingDescription")}
                          />
                        }
                      >
                        <OkiPanel
                          accountIdOrPortfolioId={selectedPortfolioId}
                          instruments={instruments}
                          view={view}
                          canWrite={canWrite}
                          onUpdated={() => {
                            void loadWorkspaceData();
                          }}
                        />
                      </React.Suspense>
                    ) : null}

                    {/* Separated 4-Card P&L Breakdown */}
                    {selectedPortfolioId ? (
                      <section
                        className="space-y-3"
                        data-testid="portfolio-pnl-breakdown"
                      >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <h2 className="text-sm font-bold tracking-tight">
                    {t("portfolio.pnl.title", {
                      name:
                        selectedDetail?.portfolio.name ??
                        portfolios.find((p) => p.id === selectedPortfolioId)
                          ?.name ??
                        "",
                    })}
                  </h2>
                  <p className="tr-muted text-xs">
                    {t("portfolio.pnl.fxSeparationNote")}
                  </p>
                </div>
                {canMutate ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={recomputingLots}
                    onClick={() => void handleRecomputeLots()}
                    data-testid="portfolio-recompute-lots-btn"
                  >
                    <RefreshCw
                      className="h-3.5 w-3.5"
                      aria-hidden="true"
                    />
                    {t("portfolio.pnl.recomputeLots")}
                  </Button>
                ) : null}
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
                {/* 1. Realized P&L (Tax FX) */}
                <Card data-testid="pnl-card-realized">
                  <CardHeader className="pb-2">
                    <div className="flex items-center justify-between gap-2">
                      <CardTitle className="text-sm font-semibold">
                        {t("portfolio.pnl.realized.title")}
                      </CardTitle>
                      <Badge variant="outline">
                        {dividendPayload?.pnl.realized.finalTaxBlocked
                          ? t("portfolio.pnl.realized.pendingBadge", {
                              count:
                                dividendPayload.pnl.realized.pendingFxCount,
                            })
                          : t("portfolio.pnl.realized.badge")}
                      </Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-2 text-xs">
                    {dividendsLoading && !dividendPayload ? (
                      <p className="tr-muted">{t("common.loading")}</p>
                    ) : !dividendPayload ||
                      dividendPayload.pnl.realized.status === "not_computed" ? (
                      <p className="tr-muted">
                        {t("portfolio.pnl.realized.notComputed")}
                      </p>
                    ) : (
                      <>
                        <MoneyAmount
                          as="p"
                          className={`tr-tabular text-xl font-extrabold ${pnlDeltaClass(dividendPayload.pnl.realized.gainPln)}`}
                        >
                          {dividendPayload.pnl.realized.gainPln !== null
                            ? formatMinorString(
                                dividendPayload.pnl.realized.gainPln,
                                "PLN",
                                fmtLocale,
                              )
                            : "—"}
                        </MoneyAmount>
                        <div className="space-y-1 border-t border-[var(--tr-border)] pt-2">
                          <div className="flex justify-between">
                            <span className="tr-muted">
                              {t("portfolio.pnl.realized.proceeds")}
                            </span>
                            <MoneyAmount className="tr-tabular font-medium">
                              {dividendPayload.pnl.realized.netProceedsPln !==
                              null
                                ? formatMinorString(
                                    dividendPayload.pnl.realized.netProceedsPln,
                                    "PLN",
                                    fmtLocale,
                                  )
                                : "—"}
                            </MoneyAmount>
                          </div>
                          <div className="flex justify-between">
                            <span className="tr-muted">
                              {t("portfolio.pnl.realized.basis")}
                            </span>
                            <MoneyAmount className="tr-tabular font-medium">
                              {dividendPayload.pnl.realized.costBasisPln !==
                              null
                                ? formatMinorString(
                                    dividendPayload.pnl.realized.costBasisPln,
                                    "PLN",
                                    fmtLocale,
                                  )
                                : "—"}
                            </MoneyAmount>
                          </div>
                          <div className="flex justify-between">
                            <span className="tr-muted">
                              {t("portfolio.pnl.realized.estPit")}
                            </span>
                            <MoneyAmount className="tr-tabular font-semibold">
                              {dividendPayload.pnl.realized
                                .estimatedPitTaxPln !== null
                                ? formatMinorString(
                                    dividendPayload.pnl.realized
                                      .estimatedPitTaxPln,
                                    "PLN",
                                    fmtLocale,
                                  )
                                : "—"}
                            </MoneyAmount>
                          </div>
                        </div>
                      </>
                    )}
                  </CardContent>
                </Card>

                {/* 2. Unrealized Market Change (Live / Mark FX) */}
                <Card data-testid="pnl-card-unrealized">
                  <CardHeader className="pb-2">
                    <div className="flex items-center justify-between gap-2">
                      <CardTitle className="flex items-center gap-1.5 text-sm font-semibold">
                        <TrendingUp
                          className="h-3.5 w-3.5 text-[var(--tr-accent)]"
                          aria-hidden="true"
                        />
                        {t("portfolio.pnl.unrealized.title")}
                      </CardTitle>
                      <Badge variant="accent">
                        {t("portfolio.pnl.unrealized.badge")}
                      </Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-2 text-xs">
                    <MoneyAmount
                      as="p"
                      className={`tr-tabular text-xl font-extrabold ${pnlDeltaClass(dividendPayload?.pnl.unrealized.deltaPln)}`}
                    >
                      {dividendPayload?.pnl.unrealized.deltaPln !== null &&
                      dividendPayload?.pnl.unrealized.deltaPln !== undefined
                        ? formatMinorString(
                            dividendPayload.pnl.unrealized.deltaPln,
                            "PLN",
                            fmtLocale,
                          )
                        : "—"}
                    </MoneyAmount>
                    {dividendPayload?.pnl.unrealized.status ===
                    "missing_live_fx" ? (
                      <p className="text-[var(--tr-warn-fg)]">
                        {t("portfolio.pnl.unrealized.missingLiveFx")}
                      </p>
                    ) : dividendPayload?.pnl.unrealized.status ===
                      "blocked_tax_basis" ? (
                      <p className="text-[var(--tr-warn-fg)]">
                        {t("portfolio.pnl.unrealized.blockedBasis")}
                      </p>
                    ) : dividendPayload?.pnl.unrealized.status ===
                      "awaiting_marks" ? (
                      <p className="tr-muted">
                        {t("portfolio.pnl.unrealized.awaitingMarks", {
                          count:
                            dividendPayload.pnl.unrealized
                              .totalOpenInstrumentCount,
                        })}
                      </p>
                    ) : null}

                    <div className="space-y-1 border-t border-[var(--tr-border)] pt-2">
                      <div className="flex justify-between">
                        <span className="tr-muted">
                          {t("portfolio.pnl.unrealized.markValue")}
                        </span>
                        <MoneyAmount className="tr-tabular font-medium">
                          {dividendPayload?.pnl.unrealized.markPln !== null &&
                          dividendPayload?.pnl.unrealized.markPln !== undefined
                            ? formatMinorString(
                                dividendPayload.pnl.unrealized.markPln,
                                "PLN",
                                fmtLocale,
                              )
                            : "—"}
                        </MoneyAmount>
                      </div>
                      <div className="flex justify-between">
                        <span className="tr-muted">
                          {t("portfolio.pnl.unrealized.openBasis")}
                        </span>
                        <MoneyAmount className="tr-tabular font-medium">
                          {dividendPayload?.pnl.unrealized.basisPln !== null &&
                          dividendPayload?.pnl.unrealized.basisPln !== undefined
                            ? formatMinorString(
                                dividendPayload.pnl.unrealized.basisPln,
                                "PLN",
                                fmtLocale,
                              )
                            : "—"}
                        </MoneyAmount>
                      </div>
                    </div>

                    {selectedDetail &&
                    selectedDetail.portfolio.positions.length > 0 ? (
                      <div className="space-y-1.5 border-t border-[var(--tr-border)] pt-2">
                        {selectedDetail.portfolio.positions.map((pos) => (
                          <div
                            key={pos.instrument.id}
                            className="flex items-center gap-1.5"
                          >
                            <span className="w-14 shrink-0 truncate font-semibold">
                              {pos.instrument.symbol}
                            </span>
                            <input
                              type="text"
                              inputMode="decimal"
                              className="tr-input min-h-[34px] w-full px-2 py-1 text-xs"
                              placeholder={t(
                                "portfolio.pnl.unrealized.markPlaceholder",
                                { currency: pos.instrument.currency },
                              )}
                              value={markInputs[pos.instrument.id] ?? ""}
                              onChange={(e) =>
                                setMarkInputs((prev) => ({
                                  ...prev,
                                  [pos.instrument.id]: e.target.value,
                                }))
                              }
                              aria-label={pos.instrument.symbol}
                            />
                          </div>
                        ))}
                        <div className="flex gap-1.5 pt-1">
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              const built = buildMarksJsonFromInputs(
                                selectedDetail.portfolio.positions,
                                markInputs,
                              );
                              if (built.invalid) {
                                setActionError(
                                  t("portfolio.errors.invalidMarks"),
                                );
                                return;
                              }
                              setActionError(null);
                              setAppliedMarksJson(built.marksJson);
                            }}
                            data-testid="portfolio-apply-marks-btn"
                          >
                            {t("portfolio.pnl.unrealized.applyMarks")}
                          </Button>
                          {appliedMarksJson ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setActionError(null);
                                setMarkInputs({});
                                setAppliedMarksJson("");
                              }}
                            >
                              {t("portfolio.pnl.unrealized.clearMarks")}
                            </Button>
                          ) : null}
                        </div>

                        {dividendPayload &&
                        dividendPayload.pnl.unrealized.positions.some(
                          (up) => up.markNative !== null,
                        ) ? (
                          <div
                            className="space-y-1 border-t border-[var(--tr-border)] pt-2"
                            data-testid="pnl-unrealized-live-fx-list"
                          >
                            <p className="tr-muted font-semibold">
                              {t("portfolio.pnl.unrealized.liveFxHeading")}
                            </p>
                            {dividendPayload.pnl.unrealized.positions
                              .filter((up) => up.markNative !== null)
                              .map((up) => (
                                <div
                                  key={up.instrumentId}
                                  className="space-y-0.5 text-[11px]"
                                >
                                  <div className="flex justify-between gap-2">
                                    <span className="font-semibold">
                                      {up.symbol}
                                      {up.markUnitPrice
                                        ? ` @ ${formatMinorString(up.markUnitPrice.minor, up.markUnitPrice.currency, fmtLocale)}`
                                        : ""}
                                    </span>
                                    <MoneyAmount
                                      className={`tr-tabular font-semibold ${pnlDeltaClass(up.deltaPln)}`}
                                    >
                                      {up.deltaPln !== null
                                        ? formatMinorString(
                                            up.deltaPln,
                                            "PLN",
                                            fmtLocale,
                                          )
                                        : "—"}
                                    </MoneyAmount>
                                  </div>
                                  {up.liveFxSource ? (
                                    <p className="tr-muted tr-tabular">
                                      {up.liveFxSource}
                                      {up.liveFxEffectiveDay
                                        ? ` · ${up.liveFxEffectiveDay}`
                                        : ""}
                                      {up.liveFxRate
                                        ? ` · ${formatRatioDecimal(up.liveFxRate.n, up.liveFxRate.d)}`
                                        : ""}
                                    </p>
                                  ) : null}
                                </div>
                              ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </CardContent>
                </Card>

                {/* 3. Dividends (Tax FX) */}
                <Card data-testid="pnl-card-dividends">
                  <CardHeader className="pb-2">
                    <div className="flex items-center justify-between gap-2">
                      <CardTitle className="flex items-center gap-1.5 text-sm font-semibold">
                        <Coins
                          className="h-3.5 w-3.5 text-[var(--tr-accent)]"
                          aria-hidden="true"
                        />
                        {t("portfolio.pnl.dividends.title")}
                      </CardTitle>
                      <Badge variant="outline">
                        {t("portfolio.pnl.dividends.badge")}
                      </Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-2 text-xs">
                    <MoneyAmount as="p" className="tr-tabular text-xl font-extrabold text-[var(--tr-success)]">
                      {dividendPayload?.pnl.dividends.netPln !== null &&
                      dividendPayload?.pnl.dividends.netPln !== undefined
                        ? formatMinorString(
                            dividendPayload.pnl.dividends.netPln,
                            "PLN",
                            fmtLocale,
                          )
                        : "—"}
                    </MoneyAmount>
                    <div className="space-y-1 border-t border-[var(--tr-border)] pt-2">
                      <div className="flex justify-between">
                        <span className="tr-muted">
                          {t("portfolio.pnl.dividends.gross")}
                        </span>
                        <MoneyAmount className="tr-tabular font-medium">
                          {dividendPayload?.pnl.dividends.grossPln !== null &&
                          dividendPayload?.pnl.dividends.grossPln !== undefined
                            ? formatMinorString(
                                dividendPayload.pnl.dividends.grossPln,
                                "PLN",
                                fmtLocale,
                              )
                            : "—"}
                        </MoneyAmount>
                      </div>
                      <div className="flex justify-between">
                        <span className="tr-muted">
                          {t("portfolio.pnl.dividends.withheld")}
                        </span>
                        <MoneyAmount className="tr-tabular font-medium text-[var(--tr-danger)]">
                          {dividendPayload?.pnl.dividends.withheldPln !== null &&
                          dividendPayload?.pnl.dividends.withheldPln !==
                            undefined
                            ? formatMinorString(
                                dividendPayload.pnl.dividends.withheldPln,
                                "PLN",
                                fmtLocale,
                              )
                            : "—"}
                        </MoneyAmount>
                      </div>
                      <div className="flex justify-between">
                        <span className="tr-muted">
                          {t("portfolio.pnl.dividends.fee")}
                        </span>
                        <MoneyAmount className="tr-tabular font-medium">
                          {dividendPayload?.pnl.dividends.feePln !== null &&
                          dividendPayload?.pnl.dividends.feePln !== undefined
                            ? formatMinorString(
                                dividendPayload.pnl.dividends.feePln,
                                "PLN",
                                fmtLocale,
                              )
                            : "—"}
                        </MoneyAmount>
                      </div>
                    </div>
                    {dividendPayload &&
                    (dividendPayload.pnl.dividends.reinvestedCount > 0 ||
                      dividendPayload.pnl.dividends.fxPendingCount > 0) ? (
                      <div className="flex flex-wrap gap-1 pt-1">
                        {dividendPayload.pnl.dividends.reinvestedCount > 0 ? (
                          <Badge variant="accent">
                            {t("portfolio.pnl.dividends.reinvested", {
                              count:
                                dividendPayload.pnl.dividends.reinvestedCount,
                            })}
                          </Badge>
                        ) : null}
                        {dividendPayload.pnl.dividends.fxPendingCount > 0 ? (
                          <Badge variant="warn">
                            {t("portfolio.pnl.dividends.pendingFx", {
                              count:
                                dividendPayload.pnl.dividends.fxPendingCount,
                            })}
                          </Badge>
                        ) : null}
                      </div>
                    ) : null}
                  </CardContent>
                </Card>

                {/* 4. Fees (Standalone vs Embedded) */}
                <Card data-testid="pnl-card-fees">
                  <CardHeader className="pb-2">
                    <div className="flex items-center justify-between gap-2">
                      <CardTitle className="flex items-center gap-1.5 text-sm font-semibold">
                        <Percent
                          className="h-3.5 w-3.5 text-[var(--tr-accent)]"
                          aria-hidden="true"
                        />
                        {t("portfolio.pnl.fees.title")}
                      </CardTitle>
                      <Badge variant="outline">
                        {t("portfolio.pnl.fees.badge")}
                      </Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-2 text-xs">
                    <p className="tr-tabular text-xl font-extrabold">
                      {dividendPayload?.pnl.fees.totalPln !== null &&
                      dividendPayload?.pnl.fees.totalPln !== undefined
                        ? formatMinorString(
                            dividendPayload.pnl.fees.totalPln,
                            "PLN",
                            fmtLocale,
                          )
                        : "—"}
                    </p>
                    <div className="space-y-1 border-t border-[var(--tr-border)] pt-2">
                      <div className="flex justify-between">
                        <span className="tr-muted">
                          {t("portfolio.pnl.fees.standalone")}
                        </span>
                        <span className="tr-tabular font-semibold">
                          {dividendPayload?.pnl.fees.standaloneFeesPln !==
                            null &&
                          dividendPayload?.pnl.fees.standaloneFeesPln !==
                            undefined
                            ? formatMinorString(
                                dividendPayload.pnl.fees.standaloneFeesPln,
                                "PLN",
                                fmtLocale,
                              )
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="tr-muted">
                          {t("portfolio.pnl.fees.buy")}
                        </span>
                        <span className="tr-tabular font-medium">
                          {dividendPayload?.pnl.fees.buyFeesPln !== null &&
                          dividendPayload?.pnl.fees.buyFeesPln !== undefined
                            ? formatMinorString(
                                dividendPayload.pnl.fees.buyFeesPln,
                                "PLN",
                                fmtLocale,
                              )
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="tr-muted">
                          {t("portfolio.pnl.fees.sell")}
                        </span>
                        <span className="tr-tabular font-medium">
                          {dividendPayload?.pnl.fees.sellFeesPln !== null &&
                          dividendPayload?.pnl.fees.sellFeesPln !== undefined
                            ? formatMinorString(
                                dividendPayload.pnl.fees.sellFeesPln,
                                "PLN",
                                fmtLocale,
                              )
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="tr-muted">
                          {t("portfolio.pnl.fees.dividend")}
                        </span>
                        <span className="tr-tabular font-medium">
                          {dividendPayload?.pnl.fees.dividendFeesPln !==
                            null &&
                          dividendPayload?.pnl.fees.dividendFeesPln !==
                            undefined
                            ? formatMinorString(
                                dividendPayload.pnl.fees.dividendFeesPln,
                                "PLN",
                                fmtLocale,
                              )
                            : "—"}
                        </span>
                      </div>
                    </div>
                  </CardContent>
                </Card>
                </div>
              </section>
            ) : null}
                  </TabsContent>

                  <TabsContent value="ledger" className="space-y-4">
                    {portfolios.length > 1 ? (
                      <div className="flex flex-wrap items-center gap-2">
                        {portfolios.map((p) => (
                          <Button
                            key={p.id}
                            variant={selectedPortfolioId === p.id ? "primary" : "secondary"}
                            size="sm"
                            aria-pressed={selectedPortfolioId === p.id}
                            onClick={() => setSelectedPortfolioId(p.id)}
                          >
                            {p.name}
                          </Button>
                        ))}
                      </div>
                    ) : null}
                    {/* Selected Portfolio Trade & Dividend Ledger */}
                    {selectedPortfolioId ? (
                      <Card data-testid="portfolio-ledger-panel">
              <CardHeader>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <CardTitle className="flex items-center gap-2 text-base">
                      {ledgerTab === "dividends" ? (
                        <Coins
                          className="h-4 w-4 text-[var(--tr-accent)]"
                          aria-hidden="true"
                        />
                      ) : (
                        <ReceiptText
                          className="h-4 w-4 text-[var(--tr-accent)]"
                          aria-hidden="true"
                        />
                      )}
                      {t(
                        ledgerTab === "dividends"
                          ? "portfolio.dividends.title"
                          : "portfolio.ledgerTitle",
                        {
                          name:
                            selectedDetail?.portfolio.name ??
                            portfolios.find((p) => p.id === selectedPortfolioId)
                              ?.name ??
                            "",
                        },
                      )}
                    </CardTitle>
                    <CardDescription>
                      {t(
                        ledgerTab === "dividends"
                          ? "portfolio.dividends.description"
                          : "portfolio.ledgerDescription",
                      )}
                    </CardDescription>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <div
                      role="tablist"
                      className="inline-flex rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-0.5"
                    >
                      <Button
                        type="button"
                        role="tab"
                        aria-selected={ledgerTab === "trades"}
                        variant={ledgerTab === "trades" ? "primary" : "ghost"}
                        size="sm"
                        onClick={() => setLedgerTab("trades")}
                        data-testid="portfolio-tab-trades"
                      >
                        {t("portfolio.tabs.trades")}
                      </Button>
                      <Button
                        type="button"
                        role="tab"
                        aria-selected={ledgerTab === "dividends"}
                        variant={
                          ledgerTab === "dividends" ? "primary" : "ghost"
                        }
                        size="sm"
                        onClick={() => setLedgerTab("dividends")}
                        data-testid="portfolio-tab-dividends"
                      >
                        {t("portfolio.tabs.dividends", {
                          count: dividendPayload?.dividends.length ?? 0,
                        })}
                      </Button>
                    </div>

                    {ledgerTab === "trades" ? (
                      <label className="flex items-center gap-2 text-xs font-medium text-[var(--tr-fg-muted)]">
                        <Switch
                          checked={includeInactiveTrades}
                          onCheckedChange={(checked) =>
                            setIncludeInactiveTrades(checked)
                          }
                          aria-label={t("portfolio.showInactiveTrades")}
                          data-testid="portfolio-show-inactive-trades"
                        />
                        <span>{t("portfolio.showInactiveTrades")}</span>
                      </label>
                    ) : canMutate ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          openRecordDividendDialog(selectedPortfolioId)
                        }
                      >
                        <Coins className="h-3.5 w-3.5" aria-hidden="true" />
                        {t("portfolio.recordDividendButton")}
                      </Button>
                    ) : null}
                  </div>
                </div>
              </CardHeader>

              <CardContent>
                {ledgerTab === "dividends" ? (
                  dividendsLoading && !dividendPayload ? (
                    <p className="tr-muted text-sm">
                      {t("portfolio.loadingDescription")}
                    </p>
                  ) : !dividendPayload ||
                    dividendPayload.dividends.length === 0 ? (
                    <p
                      className="tr-muted text-sm"
                      data-testid="portfolio-dividends-empty"
                    >
                      {t("portfolio.dividends.empty")}
                    </p>
                  ) : (
                    <div data-testid="portfolio-dividends-panel">
                      {/* Mobile cards (<640px) */}
                      <div
                        className="space-y-2.5 sm:hidden"
                        data-testid="portfolio-dividends-mobile-cards"
                      >
                        {dividendPayload.dividends.map((divRow) => (
                          <div
                            key={`card-${divRow.id}`}
                            className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs space-y-2"
                          >
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-semibold text-sm text-[var(--tr-fg)]">
                                    {divRow.instrumentSymbol}
                                  </span>
                                  <Badge variant="outline">{divRow.country}</Badge>
                                  {divRow.fxPending ? (
                                    <Badge variant="warn">
                                      {t("portfolio.dividends.fxPendingBadge")}
                                    </Badge>
                                  ) : null}
                                  {divRow.reinvestTradeId ? (
                                    <Badge variant="accent">
                                      {t("portfolio.dividends.dripBadge")}
                                    </Badge>
                                  ) : null}
                                </div>
                                <p className="tr-muted tr-tabular text-[11px]">
                                  {divRow.payDay} · {divRow.withholdingTaxDay}
                                </p>
                              </div>
                              <MoneyAmount className="shrink-0 text-sm font-bold tr-tabular text-[var(--tr-success)]">
                                {formatMinorString(
                                  divRow.net.minor,
                                  divRow.net.currency,
                                  fmtLocale,
                                )}
                              </MoneyAmount>
                            </div>
                            <dl className="grid grid-cols-3 gap-2 tr-tabular">
                              <div>
                                <dt className="tr-muted">{t("portfolio.dividends.table.gross")}</dt>
                                <dd>
                                  <MoneyAmount>
                                    {formatMinorString(
                                      divRow.gross.minor,
                                      divRow.gross.currency,
                                      fmtLocale,
                                    )}
                                  </MoneyAmount>
                                </dd>
                              </div>
                              <div>
                                <dt className="tr-muted">{t("portfolio.dividends.table.withheld")}</dt>
                                <dd className="text-[var(--tr-danger)]">
                                  <MoneyAmount>
                                    {formatMinorString(
                                      divRow.withheld.minor,
                                      divRow.withheld.currency,
                                      fmtLocale,
                                    )}
                                  </MoneyAmount>
                                </dd>
                              </div>
                              <div className="text-right">
                                <dt className="tr-muted">{t("portfolio.dividends.table.fee")}</dt>
                                <dd>
                                  <MoneyAmount>
                                    {formatMinorString(
                                      divRow.fee.minor,
                                      divRow.fee.currency,
                                      fmtLocale,
                                    )}
                                  </MoneyAmount>
                                </dd>
                              </div>
                            </dl>
                          </div>
                        ))}
                      </div>

                      {/* Desktop table (>=640px) */}
                      <div className="hidden overflow-x-auto sm:block">
                        <table className="w-full border-collapse text-left text-xs">
                          <thead>
                            <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                              <th scope="col" className="py-2 pr-3 font-semibold">
                                {t("portfolio.dividends.table.dates")}
                              </th>
                              <th scope="col" className="py-2 pr-3 font-semibold">
                                {t("portfolio.dividends.table.instrument")}
                              </th>
                              <th scope="col" className="py-2 pr-3 font-semibold">
                                {t("portfolio.dividends.table.country")}
                              </th>
                              <th scope="col" className="py-2 pr-3 font-semibold text-right">
                                {t("portfolio.dividends.table.gross")}
                              </th>
                              <th scope="col" className="py-2 pr-3 font-semibold text-right">
                                {t("portfolio.dividends.table.withheld")}
                              </th>
                              <th scope="col" className="py-2 pr-3 font-semibold text-right">
                                {t("portfolio.dividends.table.fee")}
                              </th>
                              <th scope="col" className="py-2 pr-3 font-semibold text-right">
                                {t("portfolio.dividends.table.net")}
                              </th>
                              <th scope="col" className="py-2 font-semibold">
                                {t("portfolio.dividends.table.fxProof")}
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--tr-border)]">
                            {dividendPayload.dividends.map((divRow) => (
                              <tr key={divRow.id}>
                                <td className="py-2.5 pr-3 whitespace-nowrap">
                                  <div className="tr-tabular font-medium">
                                    {divRow.payDay}
                                  </div>
                                  <div className="tr-muted tr-tabular text-[11px]">
                                    {divRow.withholdingTaxDay}
                                    {divRow.exDay ? ` · ex ${divRow.exDay}` : ""}
                                  </div>
                                </td>
                                <td className="py-2.5 pr-3">
                                  <span className="font-semibold">
                                    {divRow.instrumentSymbol}
                                  </span>
                                  {divRow.instrumentIsin ? (
                                    <span className="tr-muted ml-1.5 tr-tabular">
                                      {divRow.instrumentIsin}
                                    </span>
                                  ) : null}
                                </td>
                                <td className="py-2.5 pr-3">
                                  <Badge variant="outline">{divRow.country}</Badge>
                                </td>
                                <td className="py-2.5 pr-3 text-right tr-tabular whitespace-nowrap">
                                  <div>
                                    <MoneyAmount>
                                      {formatMinorString(
                                        divRow.gross.minor,
                                        divRow.gross.currency,
                                        fmtLocale,
                                      )}
                                    </MoneyAmount>
                                  </div>
                                  {divRow.grossPln ? (
                                    <div className="tr-muted text-[11px]">
                                      <MoneyAmount>
                                        {formatMinorString(
                                          divRow.grossPln,
                                          "PLN",
                                          fmtLocale,
                                        )}
                                      </MoneyAmount>
                                    </div>
                                  ) : null}
                                </td>
                                <td className="py-2.5 pr-3 text-right tr-tabular whitespace-nowrap text-[var(--tr-danger)]">
                                  <div>
                                    <MoneyAmount>
                                      {formatMinorString(
                                        divRow.withheld.minor,
                                        divRow.withheld.currency,
                                        fmtLocale,
                                      )}
                                    </MoneyAmount>
                                  </div>
                                  {divRow.withheldPln ? (
                                    <div className="tr-muted text-[11px]">
                                      <MoneyAmount>
                                        {formatMinorString(
                                          divRow.withheldPln,
                                          "PLN",
                                          fmtLocale,
                                        )}
                                      </MoneyAmount>
                                    </div>
                                  ) : null}
                                </td>
                                <td className="py-2.5 pr-3 text-right tr-tabular whitespace-nowrap">
                                  <div>
                                    <MoneyAmount>
                                      {formatMinorString(
                                        divRow.fee.minor,
                                        divRow.fee.currency,
                                        fmtLocale,
                                      )}
                                    </MoneyAmount>
                                  </div>
                                  {divRow.feePln && divRow.fee.minor !== "0" ? (
                                    <div className="tr-muted text-[11px]">
                                      <MoneyAmount>
                                        {formatMinorString(
                                          divRow.feePln,
                                          "PLN",
                                          fmtLocale,
                                        )}
                                      </MoneyAmount>
                                    </div>
                                  ) : null}
                                </td>
                                <td className="py-2.5 pr-3 text-right tr-tabular font-bold whitespace-nowrap text-[var(--tr-success)]">
                                  <div>
                                    <MoneyAmount>
                                      {formatMinorString(
                                        divRow.net.minor,
                                        divRow.net.currency,
                                        fmtLocale,
                                      )}
                                    </MoneyAmount>
                                  </div>
                                  {divRow.netPln ? (
                                    <div className="tr-muted font-normal text-[11px]">
                                      <MoneyAmount>
                                        {formatMinorString(
                                          divRow.netPln,
                                          "PLN",
                                          fmtLocale,
                                        )}
                                      </MoneyAmount>
                                    </div>
                                  ) : null}
                                </td>
                                <td className="py-2.5">
                                  <div className="space-y-0.5">
                                    <div className="flex flex-wrap items-center gap-1">
                                      {divRow.fxPending ? (
                                        <Badge variant="warn">
                                          {t("portfolio.dividends.fxPendingBadge")}
                                        </Badge>
                                      ) : null}
                                      {divRow.reinvestTradeId ? (
                                        <Badge variant="accent">
                                          {t("portfolio.dividends.dripBadge")}
                                        </Badge>
                                      ) : null}
                                    </div>
                                    <div className="tr-muted tr-tabular text-[11px]">
                                      {t("portfolio.dividends.grossFxPrefix")}:{" "}
                                      {formatFxProvenance(
                                        divRow.grossFx,
                                        divRow.gross.currency,
                                        t,
                                      )}
                                    </div>
                                    {divRow.withheld.minor !== "0" &&
                                    (divRow.withholdingTaxDay !== divRow.payDay ||
                                      fxLegDiffers(
                                        divRow.withheldFx,
                                        divRow.grossFx,
                                      )) ? (
                                      <div className="tr-muted tr-tabular text-[11px]">
                                        {t("portfolio.dividends.whtFxPrefix")}:{" "}
                                        {formatFxProvenance(
                                          divRow.withheldFx,
                                          divRow.withheld.currency,
                                          t,
                                        )}
                                      </div>
                                    ) : null}
                                    {divRow.fee.minor !== "0" &&
                                    (divRow.feeTaxDay !== divRow.payDay ||
                                      fxLegDiffers(
                                        divRow.feeFx,
                                        divRow.grossFx,
                                      )) ? (
                                      <div className="tr-muted tr-tabular text-[11px]">
                                        {t("portfolio.dividends.feeFxPrefix")}:{" "}
                                        {formatFxProvenance(
                                          divRow.feeFx,
                                          divRow.fee.currency,
                                          t,
                                        )}
                                      </div>
                                    ) : null}
                                  </div>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )
                ) : detailLoading && !selectedDetail ? (
                  <p className="tr-muted text-sm">
                    {t("portfolio.loadingDescription")}
                  </p>
                ) : !selectedDetail || selectedDetail.trades.length === 0 ? (
                  <p
                    className="tr-muted text-sm"
                    data-testid="portfolio-ledger-empty"
                  >
                    {t("portfolio.ledgerEmpty")}
                  </p>
                ) : (
                  <PortfolioTradesPanel
                    trades={selectedDetail.trades}
                    fmtLocale={fmtLocale}
                    canMutate={canMutate}
                    actionBusyId={actionBusyId}
                    onVoidTrade={(tr) =>
                      setVoidingTrade(tr as TradeDto)
                    }
                    formatQtyAtoms={formatQtyAtoms}
                    formatIsoInstantShort={formatIsoInstantShort}
                    tradeBadgeVariant={tradeBadgeVariant}
                    tradeStatusVariant={tradeStatusVariant}
                  />
                )}
              </CardContent>
            </Card>
          ) : (
            <StatePanel
              state="empty"
              title={t("portfolio.emptyTitle")}
              description={t("portfolio.emptyDescription")}
            />
          )}
                  </TabsContent>

                  <TabsContent value="import_sync" className="space-y-4">
                    <Card>
                      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                        <div>
                          <CardTitle>{t("portfolio.importBrokerButton")}</CardTitle>
                          <CardDescription>
                            {t("portfolio.importSyncDescription")}
                          </CardDescription>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <ContextHelpButton
                            target={{ guideId: "broker-file-import" }}
                            testId="portfolio-broker-help-btn"
                          />
                          {canWrite ? (
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={!canMutate || activePortfolios.length === 0}
                              onClick={() => {
                                setActionError(null);
                                setShowBrokerImport(true);
                              }}
                              data-testid="portfolio-tab-open-broker-import-btn"
                            >
                              <Upload className="h-4 w-4" aria-hidden="true" />
                              {t("portfolio.importBrokerButton")}
                            </Button>
                          ) : null}
                        </div>
                      </CardHeader>
                    </Card>

                    {brokerSyncEnabled ? (
                      <React.Suspense
                        fallback={
                          <StatePanel
                            state="loading"
                            testId="broker-sync-lazy-loading"
                            title={t("portfolio.loadingTitle")}
                            description={t("portfolio.loadingDescription")}
                          />
                        }
                      >
                        <BrokerSyncPanel
                          brokerSyncEnabled={brokerSyncEnabled}
                          portfolios={portfolios.map((p) => ({
                            id: p.id,
                            name: p.name,
                          }))}
                          onOpenFileImport={
                            canWrite && canMutate && activePortfolios.length > 0
                              ? () => {
                                  setActionError(null);
                                  setShowBrokerImport(true);
                                }
                              : undefined
                          }
                        />
                      </React.Suspense>
                    ) : null}
                  </TabsContent>

                  {portfolioPlanningEnabled ? (
                    <TabsContent value="planning" className="space-y-4">
                      <React.Suspense
                        fallback={
                          <StatePanel
                            state="loading"
                            testId="rebalance-lazy-loading"
                            title={t("portfolio.loadingTitle")}
                            description={t("portfolio.loadingDescription")}
                          />
                        }
                      >
                        <RebalancePanel
                          locale={locale}
                          baseCurrency={baseCurrency}
                          realPortfolioName={selectedPortfolio?.name ?? null}
                          realPositions={realRebalancePositions}
                        />
                        <InstrumentSimulatorPanel
                          locale={locale}
                          baseCurrency={baseCurrency}
                        />
                      </React.Suspense>
                    </TabsContent>
                  ) : null}
                </Tabs>
              </>
            );
          })()}
        </>
      )}

      {/* Create / Edit Portfolio Dialog */}
      <Dialog
        open={portfolioDialogOpen}
        onOpenChange={(open) => setPortfolioDialogOpen(open)}
      >
        <DialogContent data-testid="portfolio-dialog">
          <DialogHeader>
            <DialogTitle>
              {editingPortfolio
                ? t("portfolio.dialog.editTitle")
                : t("portfolio.dialog.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {t("portfolio.dialog.description")}
            </DialogDescription>
          </DialogHeader>

          <form
            onSubmit={(e) => void handleSavePortfolio(e)}
            className="space-y-4"
          >
            <div className="space-y-1.5">
              <label
                htmlFor="portfolio-name"
                className="block text-xs font-semibold"
              >
                {t("portfolio.dialog.name")}
              </label>
              <input
                id="portfolio-name"
                type="text"
                maxLength={120}
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                placeholder={t("portfolio.dialog.namePlaceholder")}
                className={INPUT_CLASS}
                data-testid="portfolio-name-input"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="portfolio-asset-class"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dialog.assetClass")}
                </label>
                <Select
                  value={formAssetClass}
                  onValueChange={(val) =>
                    setFormAssetClass(val as PortfolioAssetClass)
                  }
                >
                  <SelectTrigger id="portfolio-asset-class">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {PORTFOLIO_ASSET_CLASSES.map((cls) => (
                        <SelectItem key={cls} value={cls}>
                          {t(`portfolio.assetClasses.${cls}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="portfolio-tax-wrapper"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dialog.taxWrapper")}
                </label>
                <Select
                  value={formTaxWrapper}
                  disabled={editingPortfolio?.taxWrapper === "oki"}
                  onValueChange={(val) =>
                    setFormTaxWrapper(val as PortfolioTaxWrapper)
                  }
                >
                  <SelectTrigger id="portfolio-tax-wrapper">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {PORTFOLIO_TAX_WRAPPERS.filter(
                        (wrapper) =>
                          !editingPortfolio ||
                          editingPortfolio.taxWrapper === "oki" ||
                          wrapper !== "oki",
                      ).map((wrapper) => (
                        <SelectItem key={wrapper} value={wrapper}>
                          {t(`portfolio.taxWrappers.${wrapper}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                {editingPortfolio?.taxWrapper === "oki" ? (
                  <p className="tr-muted text-[11px]">
                    {t("oki.regimeImmutableHint")}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="portfolio-currency"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dialog.currency")}
                </label>
                <Select
                  value={formCurrency}
                  onValueChange={setFormCurrency}
                  disabled={editingPortfolio !== null}
                >
                  <SelectTrigger id="portfolio-currency">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {SUPPORTED_CURRENCIES.map((ccy) => (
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
                  htmlFor="portfolio-broker"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dialog.brokerName")}
                </label>
                <input
                  id="portfolio-broker"
                  type="text"
                  maxLength={120}
                  value={formBrokerName}
                  onChange={(e) => setFormBrokerName(e.target.value)}
                  placeholder={t("portfolio.dialog.brokerPlaceholder")}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {!editingPortfolio ? (
                <div className="space-y-1.5">
                  <label
                    htmlFor="portfolio-visibility"
                    className="block text-xs font-semibold"
                  >
                    {t("portfolio.dialog.visibility")}
                  </label>
                  <Select
                    value={formVisibility}
                    onValueChange={(val) => {
                      const nextVis = val as Visibility;
                      setFormVisibility(nextVis);
                      if (nextVis === "shared") {
                        setFormOkiTaxpayerId("");
                        setFormOkiTaxpayerConfirmed(false);
                      } else {
                        const self = okiMembers.find((m) => m.isSelf);
                        setFormOkiTaxpayerId(self?.userId ?? "");
                        setFormOkiTaxpayerConfirmed(true);
                      }
                    }}
                  >
                    <SelectTrigger id="portfolio-visibility">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value="shared">
                          {t("portfolio.scopeShared")}
                        </SelectItem>
                        <SelectItem value="private">
                          {t("portfolio.scopePrivate")}
                        </SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              ) : null}

              <div className="space-y-1.5">
                <label
                  htmlFor="portfolio-settlement"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dialog.settlementAccount")}
                </label>
                <Select
                  value={formSettlementAccountId}
                  onValueChange={setFormSettlementAccountId}
                >
                  <SelectTrigger id="portfolio-settlement">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="__none__">
                        {t("portfolio.dialog.noSettlementAccount")}
                      </SelectItem>
                      {eligiblePortfolioAccounts.map((acc) => (
                        <SelectItem key={acc.id} value={acc.id}>
                          {acc.name} ({acc.currency})
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {!editingPortfolio && formTaxWrapper === "oki" ? (
              <div
                className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3"
                data-testid="portfolio-oki-config-section"
              >
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="oki-institution-name"
                      className="block text-xs font-semibold"
                    >
                      {t("oki.institutionLabel")}
                    </label>
                    <input
                      id="oki-institution-name"
                      type="text"
                      required
                      maxLength={160}
                      value={formOkiInstitution}
                      onChange={(e) => setFormOkiInstitution(e.target.value)}
                      placeholder={t("oki.institutionPlaceholder")}
                      className={INPUT_CLASS}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="oki-account-form"
                      className="block text-xs font-semibold"
                    >
                      {t("oki.accountFormLabel")}
                    </label>
                    <Select
                      value={formOkiAccountForm}
                      onValueChange={(v) => {
                        const nextForm = v as OkiAccountForm;
                        setFormOkiAccountForm(nextForm);
                        if (nextForm !== "investment_fund") {
                          setFormOkiFundException(false);
                          setFormOkiFundBasis("");
                          setFormOkiFundSource("");
                        }
                      }}
                    >
                      <SelectTrigger id="oki-account-form">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {OKI_ACCOUNT_FORMS.map((form) => (
                            <SelectItem key={form} value={form}>
                              {t(`oki.forms.${form}`)}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="oki-opened-on"
                      className="block text-xs font-semibold"
                    >
                      {t("oki.openedOnLabel")}
                    </label>
                    <input
                      id="oki-opened-on"
                      type="date"
                      required
                      value={formOkiOpenedOn}
                      onChange={(e) => setFormOkiOpenedOn(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label
                      htmlFor="oki-closed-on"
                      className="block text-xs font-semibold"
                    >
                      {t("oki.closedOnLabel")}
                    </label>
                    <input
                      id="oki-closed-on"
                      type="date"
                      value={formOkiClosedOn}
                      onChange={(e) => setFormOkiClosedOn(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="oki-taxpayer-select"
                    className="block text-xs font-semibold"
                  >
                    {t("oki.taxpayerSelectLabel")}
                  </label>
                  {formVisibility === "private" ? (
                    <p className="tr-muted text-xs">
                      {t("oki.taxpayerPrivateHint")}
                    </p>
                  ) : (
                    <>
                      <Select
                        value={formOkiTaxpayerId}
                        onValueChange={(v) => {
                          setFormOkiTaxpayerId(v);
                          setFormOkiTaxpayerConfirmed(false);
                        }}
                      >
                        <SelectTrigger id="oki-taxpayer-select">
                          <SelectValue
                            placeholder={t("oki.taxpayerSelectPlaceholder")}
                          />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {okiMembers.map((m) => {
                              const resolvedName = getMemberDisplayName(
                                okiMemberMap.get(m.userId),
                                t("pickers.householdMember", {
                                  defaultValue: "Household member",
                                }),
                              );
                              return (
                                <SelectItem key={m.userId} value={m.userId}>
                                  {m.isSelf
                                    ? t("oki.taxpayerSelf", {
                                        id: resolvedName,
                                      })
                                    : t("oki.taxpayerMember", {
                                        id: resolvedName,
                                      })}
                                </SelectItem>
                              );
                            })}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                      <label className="flex cursor-pointer items-center justify-between gap-3 pt-1 text-xs">
                        <span className="tr-muted">
                          {t("oki.taxpayerSharedConfirm")}
                        </span>
                        <Switch
                          checked={formOkiTaxpayerConfirmed}
                          onCheckedChange={setFormOkiTaxpayerConfirmed}
                          aria-label={t("oki.taxpayerSharedConfirm")}
                        />
                      </label>
                    </>
                  )}
                </div>

                {formOkiAccountForm === "investment_fund" ? (
                  <>
                    <label className="flex cursor-pointer items-center justify-between gap-3 text-xs">
                      <div>
                        <span className="block font-semibold">
                          {t("oki.fundExceptionLabel")}
                        </span>
                        <span className="tr-muted block">
                          {t("oki.fundExceptionHint")}
                        </span>
                      </div>
                      <Switch
                        checked={formOkiFundException}
                        onCheckedChange={setFormOkiFundException}
                        aria-label={t("oki.fundExceptionLabel")}
                        data-testid="oki-fund-exception-switch"
                      />
                    </label>

                    {formOkiFundException ? (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <label
                            htmlFor="oki-fund-basis"
                            className="block text-xs font-semibold"
                          >
                            {t("oki.fundExceptionBasisLabel")}
                          </label>
                          <input
                            id="oki-fund-basis"
                            type="text"
                            required
                            maxLength={200}
                            value={formOkiFundBasis}
                            onChange={(e) => setFormOkiFundBasis(e.target.value)}
                            placeholder={t("oki.fundExceptionBasisPlaceholder")}
                            className={INPUT_CLASS}
                          />
                        </div>
                        <div className="space-y-1.5">
                          <label
                            htmlFor="oki-fund-source"
                            className="block text-xs font-semibold"
                          >
                            {t("oki.fundExceptionSourceLabel")}
                          </label>
                          <input
                            id="oki-fund-source"
                            type="text"
                            required
                            maxLength={200}
                            value={formOkiFundSource}
                            onChange={(e) => setFormOkiFundSource(e.target.value)}
                            placeholder={t("oki.fundExceptionSourcePlaceholder")}
                            className={INPUT_CLASS}
                          />
                        </div>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
            ) : null}

            <div className="space-y-1.5">
              <label
                htmlFor="portfolio-notes"
                className="block text-xs font-semibold"
              >
                {t("portfolio.dialog.notes")}
              </label>
              <input
                id="portfolio-notes"
                type="text"
                maxLength={500}
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>

            {portfolioFormError ? (
              <p
                role="alert"
                className="text-xs font-medium text-[var(--tr-danger)]"
              >
                {portfolioFormError}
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
                disabled={savingPortfolio}
                data-testid="portfolio-save-submit"
              >
                {savingPortfolio ? t("common.saving") : t("common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Record Trade Dialog */}
      <Dialog
        open={tradeDialogOpen}
        onOpenChange={(open) => setTradeDialogOpen(open)}
      >
        <DialogContent
          className="max-h-[90vh] overflow-y-auto"
          data-testid="trade-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("portfolio.tradeDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("portfolio.tradeDialog.description")}
            </DialogDescription>
          </DialogHeader>

          <form
            onSubmit={(e) => void handleSaveTrade(e)}
            className="space-y-4"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="trade-portfolio"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.tradeDialog.portfolio")}
                </label>
                <Select
                  value={tradePortfolioId}
                  onValueChange={(id) => {
                    setTradePortfolioId(id);
                    const target = activePortfolios.find((p) => p.id === id);
                    if (target) {
                      setTradeGrossCurrency(target.currency);
                      setTradeFeeCurrency(target.currency);
                      setTradeSettlementAccountId(
                        target.settlementAccountId ?? "__none__",
                      );
                    }
                  }}
                >
                  <SelectTrigger id="trade-portfolio">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {activePortfolios.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name} ({p.currency})
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="trade-kind"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.tradeDialog.kind")}
                </label>
                <Select
                  value={tradeKind}
                  onValueChange={(val) => {
                    const nextKind = val as TradeKind;
                    setTradeKind(nextKind);
                    if (
                      nextKind === "deposit" ||
                      nextKind === "withdrawal"
                    ) {
                      setTradeInstrumentMode("none");
                    } else if (
                      tradeKindNeedsInstrument(nextKind) &&
                      tradeInstrumentMode === "none"
                    ) {
                      setTradeInstrumentMode(
                        instruments.length > 0 ? "existing" : "new",
                      );
                    }
                  }}
                >
                  <SelectTrigger id="trade-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {TRADE_KINDS.map((kind) => (
                        <SelectItem key={kind} value={kind}>
                          {t(`portfolio.tradeKinds.${kind}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {tradeKindNeedsInstrument(tradeKind) || tradeKind === "fee" ? (
              <div className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold">
                    {t("portfolio.tradeDialog.instrumentSection")}
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {instruments.length > 0 ? (
                      <Button
                        type="button"
                        variant={
                          tradeInstrumentMode === "existing"
                            ? "primary"
                            : "secondary"
                        }
                        size="sm"
                        onClick={() => setTradeInstrumentMode("existing")}
                      >
                        {t("portfolio.tradeDialog.existingInstrument")}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant={
                        tradeInstrumentMode === "new" ? "primary" : "secondary"
                      }
                      size="sm"
                      onClick={() => setTradeInstrumentMode("new")}
                    >
                      {t("portfolio.tradeDialog.newInstrument")}
                    </Button>
                    {!tradeKindNeedsInstrument(tradeKind) ? (
                      <Button
                        type="button"
                        variant={
                          tradeInstrumentMode === "none"
                            ? "primary"
                            : "secondary"
                        }
                        size="sm"
                        onClick={() => setTradeInstrumentMode("none")}
                      >
                        {t("portfolio.tradeDialog.noInstrument")}
                      </Button>
                    ) : null}
                  </div>
                </div>

                {tradeInstrumentMode === "existing" ? (
                  <Select
                    value={tradeInstrumentId}
                    onValueChange={setTradeInstrumentId}
                  >
                    <SelectTrigger id="trade-instrument-existing">
                      <SelectValue
                        placeholder={t(
                          "portfolio.tradeDialog.selectInstrument",
                        )}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {instruments.map((inst) => (
                          <SelectItem key={inst.id} value={inst.id}>
                            {inst.symbol} · {inst.name} ({inst.currency} · 10^-
                            {inst.scale})
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                ) : tradeInstrumentMode === "new" ? (
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label
                        htmlFor="inst-symbol"
                        className="block text-xs font-semibold"
                      >
                        {t("portfolio.tradeDialog.symbol")}
                      </label>
                      <input
                        id="inst-symbol"
                        type="text"
                        maxLength={64}
                        value={newInstSymbol}
                        onChange={(e) => setNewInstSymbol(e.target.value)}
                        placeholder="BTC / VWCE / AAPL"
                        className={INPUT_CLASS}
                      />
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="inst-name"
                        className="block text-xs font-semibold"
                      >
                        {t("portfolio.tradeDialog.instrumentName")}
                      </label>
                      <input
                        id="inst-name"
                        type="text"
                        maxLength={200}
                        value={newInstName}
                        onChange={(e) => setNewInstName(e.target.value)}
                        placeholder={t(
                          "portfolio.tradeDialog.instrumentNamePlaceholder",
                        )}
                        className={INPUT_CLASS}
                      />
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="inst-kind"
                        className="block text-xs font-semibold"
                      >
                        {t("portfolio.tradeDialog.instrumentKind")}
                      </label>
                      <Select
                        value={newInstKind}
                        onValueChange={(val) =>
                          setNewInstKind(val as InstrumentKind)
                        }
                      >
                        <SelectTrigger id="inst-kind">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {INSTRUMENT_KINDS.map((kind) => (
                              <SelectItem key={kind} value={kind}>
                                {t(`portfolio.instrumentKinds.${kind}`)}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="inst-currency"
                        className="block text-xs font-semibold"
                      >
                        {t("portfolio.dialog.currency")}
                      </label>
                      <Select
                        value={newInstCurrency}
                        onValueChange={setNewInstCurrency}
                      >
                        <SelectTrigger id="inst-currency">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {SUPPORTED_CURRENCIES.map((ccy) => (
                              <SelectItem key={ccy} value={ccy}>
                                {ccy}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="inst-isin"
                        className="block text-xs font-semibold"
                      >
                        ISIN
                      </label>
                      <input
                        id="inst-isin"
                        type="text"
                        maxLength={32}
                        value={newInstIsin}
                        onChange={(e) => setNewInstIsin(e.target.value)}
                        placeholder="IE00BK5BQT80"
                        className={INPUT_CLASS}
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <label
                          htmlFor="inst-mic"
                          className="block text-xs font-semibold"
                        >
                          MIC
                        </label>
                        <input
                          id="inst-mic"
                          type="text"
                          maxLength={16}
                          value={newInstMic}
                          onChange={(e) => setNewInstMic(e.target.value)}
                          placeholder="XETR"
                          className={INPUT_CLASS}
                        />
                      </div>
                      <div className="space-y-1">
                        <label
                          htmlFor="inst-scale"
                          className="block text-xs font-semibold"
                        >
                          {t("portfolio.tradeDialog.scale")}
                        </label>
                        <input
                          id="inst-scale"
                          type="number"
                          min={0}
                          max={MAX_INSTRUMENT_SCALE}
                          value={newInstScale}
                          onChange={(e) => setNewInstScale(e.target.value)}
                          className={INPUT_CLASS}
                        />
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1.5 sm:col-span-2">
                <label
                  htmlFor="trade-occurred-at"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.tradeDialog.occurredAt")}
                </label>
                <input
                  id="trade-occurred-at"
                  type="datetime-local"
                  value={tradeOccurredAt}
                  onChange={(e) => {
                    setTradeOccurredAt(e.target.value);
                    if (!tradeTaxDayTouched && e.target.value.length >= 10) {
                      setTradeTaxDay(e.target.value.slice(0, 10));
                    }
                  }}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="trade-tax-day"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.tradeDialog.taxDay")}
                </label>
                <input
                  id="trade-tax-day"
                  type="date"
                  value={tradeTaxDay}
                  onChange={(e) => {
                    setTradeTaxDayTouched(true);
                    setTradeTaxDay(e.target.value);
                  }}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            {tradeKind === "buy" || tradeKind === "sell" ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor="trade-qty"
                    className="block text-xs font-semibold"
                  >
                    {t("portfolio.tradeDialog.quantity", {
                      scale: effectiveTradeScale,
                    })}
                  </label>
                  <input
                    id="trade-qty"
                    type="text"
                    inputMode="decimal"
                    value={tradeQtyText}
                    onChange={(e) => setTradeQtyText(e.target.value)}
                    placeholder="1.00000001"
                    className={INPUT_CLASS}
                    data-testid="trade-qty-input"
                  />
                </div>
                <div className="space-y-1.5">
                  <label
                    htmlFor="trade-sequence"
                    className="block text-xs font-semibold"
                  >
                    {t("portfolio.tradeDialog.sequence")}
                  </label>
                  <input
                    id="trade-sequence"
                    type="number"
                    min={0}
                    max={2147483647}
                    value={tradeSequence}
                    onChange={(e) => setTradeSequence(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
              </div>
            ) : tradeKind === "split" ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <label
                    htmlFor="trade-split-n"
                    className="block text-xs font-semibold"
                  >
                    {t("portfolio.tradeDialog.splitN")}
                  </label>
                  <input
                    id="trade-split-n"
                    type="number"
                    min={1}
                    value={tradeSplitN}
                    onChange={(e) => setTradeSplitN(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
                <div className="space-y-1.5">
                  <label
                    htmlFor="trade-split-d"
                    className="block text-xs font-semibold"
                  >
                    {t("portfolio.tradeDialog.splitD")}
                  </label>
                  <input
                    id="trade-split-d"
                    type="number"
                    min={1}
                    value={tradeSplitD}
                    onChange={(e) => setTradeSplitD(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
                <div className="space-y-1.5">
                  <label
                    htmlFor="trade-sequence-split"
                    className="block text-xs font-semibold"
                  >
                    {t("portfolio.tradeDialog.sequence")}
                  </label>
                  <input
                    id="trade-sequence-split"
                    type="number"
                    min={0}
                    max={2147483647}
                    value={tradeSequence}
                    onChange={(e) => setTradeSequence(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
              </div>
            ) : null}

            {tradeKind !== "split" ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {tradeKind !== "fee" ? (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="trade-gross"
                      className="block text-xs font-semibold"
                    >
                      {t("portfolio.tradeDialog.grossAmount")}
                    </label>
                    <div className="flex gap-2">
                      <input
                        id="trade-gross"
                        type="text"
                        inputMode="decimal"
                        value={tradeGrossText}
                        onChange={(e) => setTradeGrossText(e.target.value)}
                        placeholder="1000.00"
                        className={INPUT_CLASS}
                      />
                      <Select
                        value={tradeGrossCurrency}
                        onValueChange={setTradeGrossCurrency}
                      >
                        <SelectTrigger className="w-[100px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {SUPPORTED_CURRENCIES.map((ccy) => (
                              <SelectItem key={ccy} value={ccy}>
                                {ccy}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                ) : null}

                <div className="space-y-1.5">
                  <label
                    htmlFor="trade-fee"
                    className="block text-xs font-semibold"
                  >
                    {t("portfolio.tradeDialog.feeAmount")}
                  </label>
                  <div className="flex gap-2">
                    <input
                      id="trade-fee"
                      type="text"
                      inputMode="decimal"
                      value={tradeFeeText}
                      onChange={(e) => setTradeFeeText(e.target.value)}
                      placeholder="0.00"
                      className={INPUT_CLASS}
                    />
                    <Select
                      value={tradeFeeCurrency}
                      onValueChange={setTradeFeeCurrency}
                    >
                      <SelectTrigger className="w-[100px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {SUPPORTED_CURRENCIES.map((ccy) => (
                            <SelectItem key={ccy} value={ccy}>
                              {ccy}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="trade-external-id"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.tradeDialog.externalId")}
                </label>
                <input
                  id="trade-external-id"
                  type="text"
                  maxLength={256}
                  value={tradeExternalId}
                  onChange={(e) => setTradeExternalId(e.target.value)}
                  placeholder="broker-order-123"
                  className={INPUT_CLASS}
                />
              </div>

              {tradeKindSupportsCashMovement(tradeKind) ? (
                <div className="space-y-1.5">
                  <label
                    htmlFor="trade-settlement"
                    className="block text-xs font-semibold"
                  >
                    {t("portfolio.dialog.settlementAccount")}
                  </label>
                  <Select
                    value={tradeSettlementAccountId}
                    onValueChange={(val) => {
                      setTradeSettlementAccountId(val);
                      if (val === "__none__") {
                        setTradePostCashMovement(false);
                      }
                    }}
                  >
                    <SelectTrigger id="trade-settlement">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value="__none__">
                          {t("portfolio.dialog.noSettlementAccount")}
                        </SelectItem>
                        {eligibleTradeSettlementAccounts.map((acc) => (
                          <SelectItem key={acc.id} value={acc.id}>
                            {acc.name} ({acc.currency})
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              ) : null}
            </div>

            {tradeKindSupportsCashMovement(tradeKind) &&
            tradeSettlementAccountId !== "__none__" ? (
              <label className="tr-surface-subtle flex items-center justify-between gap-3 p-3 text-xs">
                <div className="space-y-0.5">
                  <span className="block font-semibold">
                    {t("portfolio.tradeDialog.postCashMovement")}
                  </span>
                  <span className="tr-muted block">
                    {t("portfolio.tradeDialog.postCashMovementHint")}
                  </span>
                </div>
                <Switch
                  checked={tradePostCashMovement}
                  onCheckedChange={(checked) =>
                    setTradePostCashMovement(checked)
                  }
                  aria-label={t("portfolio.tradeDialog.postCashMovement")}
                />
              </label>
            ) : null}

            {tradeFormError ? (
              <p
                role="alert"
                className="text-xs font-medium text-[var(--tr-danger)]"
              >
                {tradeFormError}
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
                disabled={savingTrade}
                data-testid="trade-save-submit"
              >
                {savingTrade ? t("common.saving") : t("common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Void Trade Confirmation Dialog */}
      <Dialog
        open={voidingTrade !== null}
        onOpenChange={(open) => {
          if (!open) setVoidingTrade(null);
        }}
      >
        <DialogContent data-testid="trade-void-dialog">
          <DialogHeader>
            <DialogTitle>{t("portfolio.voidDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("portfolio.voidDialog.description", {
                kind: voidingTrade
                  ? t(`portfolio.tradeKinds.${voidingTrade.kind}`)
                  : "",
                day: voidingTrade?.taxDay ?? "",
              })}
            </DialogDescription>
          </DialogHeader>

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="secondary" size="sm">
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              size="sm"
              disabled={voidingTrade ? actionBusyId === voidingTrade.id : false}
              onClick={() => void handleConfirmVoidTrade()}
              data-testid="trade-void-confirm"
            >
              {t("portfolio.voidTradeButton")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Record Dividend Dialog */}
      <Dialog
        open={divDialogOpen}
        onOpenChange={(open) => setDivDialogOpen(open)}
      >
        <DialogContent
          className="max-h-[90vh] overflow-y-auto sm:max-w-xl"
          data-testid="dividend-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("portfolio.dividendDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("portfolio.dividendDialog.description")}
            </DialogDescription>
          </DialogHeader>

          <form
            onSubmit={(e) => void handleSaveDividend(e)}
            className="space-y-4"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold">
                  {t("portfolio.dividendDialog.portfolio")}
                </label>
                <Select
                  value={divPortfolioId}
                  onValueChange={(value) => setDivPortfolioId(value)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {activePortfolios.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name} ({p.currency})
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="div-country"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dividendDialog.country")}
                </label>
                <input
                  id="div-country"
                  type="text"
                  maxLength={2}
                  className={INPUT_CLASS}
                  value={divCountry}
                  onChange={(e) => setDivCountry(e.target.value.toUpperCase())}
                  placeholder="US"
                  required
                  data-testid="dividend-country-input"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-semibold">
                {t("portfolio.tradeDialog.selectInstrument")}
              </label>
              <Select
                value={divInstrumentId}
                onValueChange={(value) => {
                  setDivInstrumentId(value);
                  const inst = instruments.find((i) => i.id === value);
                  if (inst) {
                    setDivGrossCurrency(inst.currency);
                    setDivWithheldCurrency(inst.currency);
                    setDivFeeCurrency(inst.currency);
                  }
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="__none__">—</SelectItem>
                    {instruments.map((inst) => (
                      <SelectItem key={inst.id} value={inst.id}>
                        {inst.symbol} · {inst.name} ({inst.currency})
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="div-pay-day"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dividendDialog.payDay")}
                </label>
                <input
                  id="div-pay-day"
                  type="date"
                  className={INPUT_CLASS}
                  value={divPayDay}
                  onChange={(e) => setDivPayDay(e.target.value)}
                  required
                  data-testid="dividend-pay-day-input"
                />
              </div>
              <div className="space-y-1.5">
                <label
                  htmlFor="div-wht-day"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dividendDialog.withholdingTaxDay")}
                </label>
                <input
                  id="div-wht-day"
                  type="date"
                  className={INPUT_CLASS}
                  value={divWhtTaxDay}
                  onChange={(e) => setDivWhtTaxDay(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label
                  htmlFor="div-ex-day"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dividendDialog.exDay")}
                </label>
                <input
                  id="div-ex-day"
                  type="date"
                  className={INPUT_CLASS}
                  value={divExDay}
                  onChange={(e) => setDivExDay(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label
                  htmlFor="div-fee-day"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dividendDialog.feeTaxDay")}
                </label>
                <input
                  id="div-fee-day"
                  type="date"
                  className={INPUT_CLASS}
                  value={divFeeTaxDay}
                  onChange={(e) => setDivFeeTaxDay(e.target.value)}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="div-gross"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dividendDialog.gross")}
                </label>
                <div className="flex gap-1.5">
                  <input
                    id="div-gross"
                    type="text"
                    inputMode="decimal"
                    className={INPUT_CLASS}
                    value={divGrossText}
                    onChange={(e) => setDivGrossText(e.target.value)}
                    placeholder="100.00"
                    required
                    data-testid="dividend-gross-input"
                  />
                  <Select
                    value={divGrossCurrency}
                    onValueChange={(cur) => {
                      setDivGrossCurrency(cur);
                      setDivWithheldCurrency(cur);
                      setDivFeeCurrency(cur);
                    }}
                  >
                    <SelectTrigger className="w-24 shrink-0">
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
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="div-withheld"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dividendDialog.withheld")}
                </label>
                <input
                  id="div-withheld"
                  type="text"
                  inputMode="decimal"
                  className={INPUT_CLASS}
                  value={divWithheldText}
                  onChange={(e) => setDivWithheldText(e.target.value)}
                  placeholder="15.00"
                  data-testid="dividend-withheld-input"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="div-fee"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dividendDialog.fee")}
                </label>
                <input
                  id="div-fee"
                  type="text"
                  inputMode="decimal"
                  className={INPUT_CLASS}
                  value={divFeeText}
                  onChange={(e) => setDivFeeText(e.target.value)}
                  placeholder="1.00"
                  data-testid="dividend-fee-input"
                />
              </div>
            </div>

            <div className="tr-surface-subtle flex items-center justify-between px-3 py-2 text-xs">
              <span className="font-semibold">
                {t("portfolio.dividendDialog.netPreview")}
              </span>
              <span
                className="tr-tabular font-bold"
                data-testid="dividend-net-preview"
              >
                {dividendPreview.valid
                  ? formatMinorString(
                      dividendPreview.net.toString(10),
                      divGrossCurrency,
                      fmtLocale,
                    )
                  : "—"}
              </span>
            </div>

            <label className="tr-surface-subtle flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5 text-xs">
              <div className="space-y-0.5">
                <span className="block font-semibold">
                  {t("portfolio.dividendDialog.reinvestToggle")}
                </span>
                <span className="tr-muted block">
                  {t("portfolio.dividendDialog.reinvestHint")}
                </span>
              </div>
              <Switch
                checked={divReinvest}
                onCheckedChange={(checked) => setDivReinvest(checked)}
                aria-label={t("portfolio.dividendDialog.reinvestToggle")}
                data-testid="dividend-reinvest-toggle"
              />
            </label>

            {divReinvest ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor="div-drip-qty"
                    className="block text-xs font-semibold"
                  >
                    {t("portfolio.dividendDialog.reinvestQuantity", {
                      scale:
                        selectedDivInstrument?.scale ?? DEFAULT_INSTRUMENT_SCALE,
                    })}
                  </label>
                  <input
                    id="div-drip-qty"
                    type="text"
                    inputMode="decimal"
                    className={INPUT_CLASS}
                    value={divReinvestQtyText}
                    onChange={(e) => setDivReinvestQtyText(e.target.value)}
                    placeholder="0.50"
                    required
                    data-testid="dividend-drip-qty-input"
                  />
                </div>
                <div className="space-y-1.5">
                  <label
                    htmlFor="div-drip-occurred"
                    className="block text-xs font-semibold"
                  >
                    {t("portfolio.dividendDialog.reinvestOccurredAt")}
                  </label>
                  <input
                    id="div-drip-occurred"
                    type="datetime-local"
                    className={INPUT_CLASS}
                    value={divReinvestOccurredAt}
                    onChange={(e) => setDivReinvestOccurredAt(e.target.value)}
                    required
                  />
                </div>
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="div-ext-id"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dividendDialog.externalId")}
                </label>
                <input
                  id="div-ext-id"
                  type="text"
                  className={INPUT_CLASS}
                  value={divExternalId}
                  onChange={(e) => setDivExternalId(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label
                  htmlFor="div-notes"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.dividendDialog.notes")}
                </label>
                <input
                  id="div-notes"
                  type="text"
                  className={INPUT_CLASS}
                  value={divNotes}
                  onChange={(e) => setDivNotes(e.target.value)}
                />
              </div>
            </div>

            {divFormError ? (
              <p
                role="alert"
                className="text-xs font-medium text-[var(--tr-danger)]"
              >
                {divFormError}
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
                disabled={savingDividend}
                data-testid="dividend-save-submit"
              >
                {savingDividend ? t("common.saving") : t("common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
