import {
  assertNoCardSecretsInText,
  BROKER_DATE_FORMATS,
  BROKER_DECIMAL_SEPARATORS,
  BROKER_SIGN_CONVENTIONS,
  type BrokerDateFormat,
  type BrokerDecimalSeparator,
  type BrokerSignConvention,
  INSTRUMENT_KINDS,
  type InstrumentKind,
  SUPPORTED_CURRENCIES,
  TRADE_KINDS,
  type TradeKind,
  ValidationError,
} from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertOctagon,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  FileSpreadsheet,
  Info,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { formatMinorString } from "./analyticsClient.js";
import type { PortfolioWithPositionsDto } from "./Portfolio.js";

export interface BrokerImportProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly portfolios: readonly PortfolioWithPositionsDto[];
  readonly initialPortfolioId: string | null;
  readonly canMutate: boolean;
  readonly onBack: () => void;
  readonly onImported: (portfolioId: string) => Promise<void> | void;
}

interface BrokerParserInfoDto {
  readonly id: string;
  readonly version: string;
  readonly brokerKey: string;
  readonly brokerName: string;
  readonly exportVersion: string;
  readonly verifiedOnRealSample: boolean;
}

interface BrokerPreviewInstrumentDto {
  readonly isin: string | null;
  readonly mic: string | null;
  readonly symbol: string;
  readonly name: string;
  readonly kind: InstrumentKind;
  readonly currency: string;
  readonly scale: number;
}

interface BrokerPreviewTradeDto {
  readonly rowIndex: number;
  readonly gridRowIndex: number;
  readonly kind: TradeKind;
  readonly occurredAt: string;
  readonly sequence: number;
  readonly taxDay: string;
  readonly hasExplicitTime: boolean;
  readonly hasExplicitTaxDay: boolean;
  readonly instrument: BrokerPreviewInstrumentDto | null;
  readonly quantity: { readonly atoms: string; readonly scale: number } | null;
  readonly gross: { readonly minor: string; readonly currency: string } | null;
  readonly fee: { readonly minor: string; readonly currency: string } | null;
  readonly splitRatio: { readonly n: string; readonly d: string } | null;
  readonly externalId: string | null;
  readonly alreadyImported: boolean;
  readonly existingTradeId: string | null;
}

interface BrokerRejectedRowDto {
  readonly rowIndex: number;
  readonly gridRowIndex: number;
  readonly code: string;
  readonly message: string;
  readonly rawRow: readonly string[];
}

interface BrokerMissingIsinDto {
  readonly rowIndex: number;
  readonly gridRowIndex: number;
  readonly symbol: string;
  readonly name: string;
  readonly kind: InstrumentKind;
  readonly currency: string;
}

interface BrokerIntradayConflictDto {
  readonly day: string;
  readonly instrumentKey: string;
  readonly symbol: string;
  readonly isin: string | null;
  readonly reason: "MISSING_INTRADAY_TIME" | "EQUAL_TIMESTAMP_CONFLICT";
  readonly hasMixedDirections: boolean;
  readonly rowIndices: readonly number[];
  readonly suggestedSequences: Readonly<Record<string, number>>;
}

interface BrokerAmbiguousTaxDayDto {
  readonly rowIndex: number;
  readonly gridRowIndex: number;
  readonly symbol: string | null;
  readonly kind: TradeKind;
  readonly occurredDay: string;
  readonly inferredTaxDay: string;
  readonly reason:
    | "MISSING_SETTLEMENT_DATE"
    | "AMBIGUOUS_NUMERIC_DATE"
    | "CROSS_YEAR_SETTLEMENT"
    | "SETTLEMENT_BEFORE_TRADE";
}

interface BrokerPreviewResponseDto {
  readonly portfolioId: string;
  readonly brokerId: string;
  readonly brokerName: string;
  readonly exportVersion: string;
  readonly verifiedOnRealSample: boolean;
  readonly detectedFormat: "csv" | "xlsx";
  readonly previewDigest: string;
  readonly needsMapping: boolean;
  readonly sampleRows: readonly (readonly string[])[];
  readonly detectedColumns: readonly string[];
  readonly suggestedDelimiter: ";" | "," | "\t" | "|" | null;
  readonly events: readonly BrokerPreviewTradeDto[];
  readonly rejectedRows: readonly BrokerRejectedRowDto[];
  readonly missingIsins: readonly BrokerMissingIsinDto[];
  readonly intradayOrderConflicts: readonly BrokerIntradayConflictDto[];
  readonly ambiguousTaxDays: readonly BrokerAmbiguousTaxDayDto[];
  readonly controlCheck: {
    readonly matched: boolean;
    readonly tradeCount: number;
    readonly grossByCurrency: Readonly<Record<string, string>>;
    readonly feeByCurrency: Readonly<Record<string, string>>;
    readonly netCashByCurrency: Readonly<Record<string, string>>;
    readonly rowMismatches: number;
    readonly declaredMismatchMessage: string | null;
  };
  readonly summary: {
    readonly totalRows: number;
    readonly parsedCount: number;
    readonly newCount: number;
    readonly duplicateCount: number;
    readonly rejectedCount: number;
    readonly missingIsinCount: number;
    readonly intradayConflictCount: number;
    readonly ambiguousTaxDayCount: number;
  };
  readonly requiresConfirmation: {
    readonly intradayOrder: boolean;
    readonly taxDay: boolean;
  };
}

interface BrokerCommitResponseDto {
  readonly portfolioId: string;
  readonly brokerId: string;
  readonly previewDigest: string;
  readonly insertedIds: readonly string[];
  readonly insertedCount: number;
  readonly duplicateIds: readonly string[];
  readonly duplicateCount: number;
  readonly rejectedCount: number;
}

type ImportEncodingOption = "auto" | "utf-8" | "windows-1250" | "iso-8859-2";
type DelimiterOption = "auto" | ";" | "," | "\t" | "|";

const MAX_CLIENT_UPLOAD_BYTES = 10 * 1024 * 1024;
const UNMAPPED = "__none__";
const DEFAULT_PREVIEW_ROWS = 100;

const INPUT_CLASS =
  "min-h-[38px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-1.5 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

const COMPACT_INPUT_CLASS =
  "min-h-[34px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

const MAPPING_COLUMN_KEYS = [
  "occurredAt",
  "occurredDate",
  "occurredTime",
  "taxDay",
  "kind",
  "symbol",
  "isin",
  "mic",
  "name",
  "instrumentKind",
  "quantity",
  "unitPrice",
  "gross",
  "fee",
  "currency",
  "feeCurrency",
  "externalId",
  "splitRatio",
  "comment",
] as const;

type MappingColumnKey = (typeof MAPPING_COLUMN_KEYS)[number];

function createEmptyColumnMap(): Record<MappingColumnKey, string> {
  return Object.fromEntries(
    MAPPING_COLUMN_KEYS.map((k) => [k, UNMAPPED]),
  ) as Record<MappingColumnKey, string>;
}

function serializeNonEmptyRecord(
  rec: Readonly<Record<string, string>>,
): readonly (readonly [string, string])[] {
  return Object.keys(rec)
    .sort()
    .filter((k) => rec[k]!.trim().length > 0)
    .map((k) => [k, rec[k]!.trim()] as const);
}

function createIdempotencyKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `broker-import-${crypto.randomUUID()}`;
  }
  return `broker-import-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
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

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function formatQtyText(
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
  if (!fracPart) {
    return `${sign}${formattedInt}`;
  }
  const decimalSep =
    new Intl.NumberFormat(fmtLocale)
      .formatToParts(1.1)
      .find((p) => p.type === "decimal")?.value ?? ".";
  return `${sign}${formattedInt}${decimalSep}${fracPart}`;
}

function formatOccurredShort(iso: string, fmtLocale: string): string {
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

function kindBadgeVariant(
  kind: TradeKind,
): "default" | "accent" | "warn" | "danger" | "outline" {
  switch (kind) {
    case "buy":
    case "deposit":
      return "accent";
    case "sell":
    case "withdrawal":
      return "warn";
    case "dividend":
      return "default";
    case "fee":
      return "danger";
    case "split":
    default:
      return "outline";
  }
}

export function BrokerImport({
  locale,
  baseCurrency,
  portfolios,
  initialPortfolioId,
  canMutate,
  onBack,
  onImported,
}: BrokerImportProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const activePortfolios = React.useMemo(
    () => portfolios.filter((p) => p.archivedAt === null),
    [portfolios],
  );

  const [portfolioId, setPortfolioId] = React.useState<string>(() => {
    if (
      initialPortfolioId &&
      activePortfolios.some((p) => p.id === initialPortfolioId)
    ) {
      return initialPortfolioId;
    }
    return activePortfolios[0]?.id ?? "";
  });

  React.useEffect(() => {
    if (!activePortfolios.some((p) => p.id === portfolioId)) {
      setPortfolioId(activePortfolios[0]?.id ?? "");
    }
  }, [activePortfolios, portfolioId]);

  const selectedPortfolio = React.useMemo(
    () => activePortfolios.find((p) => p.id === portfolioId) ?? null,
    [activePortfolios, portfolioId],
  );

  const [parsers, setParsers] = React.useState<readonly BrokerParserInfoDto[]>(
    [],
  );
  const [broker, setBroker] = React.useState<string>("auto");
  const [encoding, setEncoding] = React.useState<ImportEncodingOption>("auto");
  const [delimiter, setDelimiter] = React.useState<DelimiterOption>("auto");

  // Ephemeral file buffer kept strictly in React state (never persisted in browser storage)
  const [fileName, setFileName] = React.useState<string>("");
  const [fileSizeBytes, setFileSizeBytes] = React.useState<number>(0);
  const [fileBase64, setFileBase64] = React.useState<string | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  // Custom column mapping state
  const [useCustomMapping, setUseCustomMapping] = React.useState(false);
  const [headerRowIndex, setHeaderRowIndex] = React.useState("0");
  const [dateFormat, setDateFormat] = React.useState<BrokerDateFormat>("auto");
  const [decimalSeparator, setDecimalSeparator] =
    React.useState<BrokerDecimalSeparator>("auto");
  const [signConvention, setSignConvention] =
    React.useState<BrokerSignConvention>("normal");
  const [defaultCurrency, setDefaultCurrency] = React.useState<string>(
    selectedPortfolio?.currency ?? baseCurrency,
  );
  const [defaultKind, setDefaultKind] = React.useState<string>(UNMAPPED);
  const [defaultInstrumentKind, setDefaultInstrumentKind] =
    React.useState<string>("equity");
  const [columnMap, setColumnMap] = React.useState<
    Record<MappingColumnKey, string>
  >(createEmptyColumnMap);

  // Overrides & confirmations
  const [isinOverrides, setIsinOverrides] = React.useState<
    Record<string, string>
  >({});
  const [taxDayOverrides, setTaxDayOverrides] = React.useState<
    Record<string, string>
  >({});
  const [sequenceOverrides, setSequenceOverrides] = React.useState<
    Record<string, string>
  >({});
  const [confirmIntradayOrder, setConfirmIntradayOrder] =
    React.useState(false);
  const [confirmTaxDay, setConfirmTaxDay] = React.useState(false);
  const [skipRejected, setSkipRejected] = React.useState(false);
  const [postCashMovement, setPostCashMovement] = React.useState(false);

  // Request & view state
  const [preview, setPreview] = React.useState<BrokerPreviewResponseDto | null>(
    null,
  );
  const [lastPreviewedSignature, setLastPreviewedSignature] = React.useState<
    string | null
  >(null);
  const [commitResult, setCommitResult] =
    React.useState<BrokerCommitResponseDto | null>(null);
  const [showAllEvents, setShowAllEvents] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);

  const activeAbortRef = React.useRef<AbortController | null>(null);
  const fileReadSeqRef = React.useRef(0);

  React.useEffect(() => {
    if (selectedPortfolio) {
      setDefaultCurrency(selectedPortfolio.currency);
      if (!selectedPortfolio.settlementAccountId) {
        setPostCashMovement(false);
      }
    }
  }, [selectedPortfolio]);

  React.useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/v1/broker-import/parsers", {
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return;
        const data = (await res.json()) as {
          parsers?: readonly BrokerParserInfoDto[];
        };
        if (!controller.signal.aborted && Array.isArray(data.parsers)) {
          setParsers(data.parsers);
        }
      })
      .catch(() => undefined);

    return () => {
      controller.abort();
      activeAbortRef.current?.abort();
      fileReadSeqRef.current += 1;
    };
  }, []);

  const selectedParserMeta = React.useMemo(() => {
    if (broker === "auto") {
      if (!preview) return null;
      return (
        parsers.find(
          (p) => p.id === preview.brokerId || p.brokerKey === preview.brokerId,
        ) ?? null
      );
    }
    return (
      parsers.find((p) => p.brokerKey === broker || p.id === broker) ?? null
    );
  }, [broker, parsers, preview]);

  const mapServerError = React.useCallback(
    (httpStatus: number, code?: string): string => {
      if (httpStatus === 403 && code === "MODULE_DISABLED") {
        return t("portfolio.errors.moduleDisabled");
      }
      if (httpStatus === 403) return t("portfolio.errors.forbidden");
      if (httpStatus === 413 || code === "IMPORT_FILE_TOO_LARGE") {
        return t("portfolio.brokerImport.errors.fileTooLarge");
      }
      switch (code) {
        case "CARD_SECRET_FORBIDDEN":
          return t("portfolio.errors.cardSecretForbidden");
        case "MODULE_DISABLED":
          return t("portfolio.errors.moduleDisabled");
        case "CONFIRMATION_REQUIRED":
          return t("portfolio.brokerImport.errors.confirmationRequired");
        case "STATEMENT_VALUE_MISMATCH":
          return t("portfolio.brokerImport.errors.statementValueMismatch");
        case "BROKER_IMPORT_HAS_REJECTED_ROWS":
          return t("portfolio.brokerImport.errors.hasRejectedRows");
        case "UNRECOGNIZED_BROKER_HEADERS":
          return t("portfolio.brokerImport.errors.unrecognizedHeaders");
        case "INVALID_MAPPING_BROKER":
          return t("portfolio.brokerImport.errors.invalidMappingBroker");
        case "INVALID_SEQUENCE":
          return t("portfolio.errors.invalidSequence");
        case "EMPTY_BROKER_IMPORT":
          return t("portfolio.brokerImport.errors.emptyImport");
        case "PREVIEW_DIGEST_MISMATCH":
          return t("portfolio.brokerImport.errors.previewStale");
        case "IMPORT_TOO_MANY_ROWS":
          return t("portfolio.brokerImport.errors.tooManyRows");
        case "BROKER_STATEMENT_FORMAT_UNSUPPORTED":
          return t("portfolio.brokerImport.errors.unsupportedFormat");
        case "PORTFOLIO_ARCHIVED":
          return t("portfolio.errors.portfolioArchived");
        case "SETTLEMENT_ACCOUNT_REQUIRED":
          return t("portfolio.errors.settlementAccountRequired");
        case "ACCOUNT_ARCHIVED":
          return t("portfolio.errors.accountArchived");
        case "CURRENCY_MISMATCH":
          return t("portfolio.errors.currencyMismatch");
        case "SCOPE_MISMATCH":
          return t("portfolio.errors.scopeMismatch");
        case "INSUFFICIENT_POSITION":
          return t("portfolio.errors.insufficientPosition");
        default:
          return t("portfolio.brokerImport.errors.generic");
      }
    },
    [t],
  );

  const resetPreviewAndOverrides = () => {
    setPreview(null);
    setLastPreviewedSignature(null);
    setCommitResult(null);
    setIsinOverrides({});
    setTaxDayOverrides({});
    setSequenceOverrides({});
    setConfirmIntradayOrder(false);
    setConfirmTaxDay(false);
    setSkipRejected(false);
    setShowAllEvents(false);
    setErrorMessage(null);
  };

  const clearSelectedFile = () => {
    fileReadSeqRef.current += 1;
    setFileName("");
    setFileSizeBytes(0);
    setFileBase64(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
    resetPreviewAndOverrides();
  };

  const handleFileSelected = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setErrorMessage(null);
    setCommitResult(null);
    setPreview(null);
    setLastPreviewedSignature(null);

    if (file.size === 0) {
      setErrorMessage(t("portfolio.brokerImport.errors.emptyFile"));
      return;
    }
    if (file.size > MAX_CLIENT_UPLOAD_BYTES) {
      setErrorMessage(t("portfolio.brokerImport.errors.fileTooLarge"));
      return;
    }

    const seq = ++fileReadSeqRef.current;
    try {
      const buffer = await file.arrayBuffer();
      if (seq !== fileReadSeqRef.current) return;
      const bytes = new Uint8Array(buffer);
      const b64 = bytesToBase64(bytes);
      setFileName(file.name);
      setFileSizeBytes(file.size);
      setFileBase64(b64);
      resetPreviewAndOverrides();
    } catch {
      if (seq !== fileReadSeqRef.current) return;
      setErrorMessage(t("portfolio.brokerImport.errors.fileReadFailed"));
    }
  };

  const buildCleanedOverrides = React.useCallback(() => {
    const cleanIsin: Record<string, string> = {};
    for (const [k, raw] of Object.entries(isinOverrides)) {
      const trimmed = raw.trim().toUpperCase();
      if (trimmed.length > 0) {
        assertNoCardSecretsInText(trimmed, "isinOverrides");
        cleanIsin[k] = trimmed;
      }
    }

    const cleanTaxDay: Record<string, string> = {};
    for (const [k, raw] of Object.entries(taxDayOverrides)) {
      const trimmed = raw.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        cleanTaxDay[k] = trimmed;
      }
    }

    const cleanSequence: Record<string, number> = {};
    for (const [k, raw] of Object.entries(sequenceOverrides)) {
      const trimmed = raw.trim();
      if (/^\d+$/.test(trimmed)) {
        const parsed = Number.parseInt(trimmed, 10);
        if (Number.isInteger(parsed) && parsed >= 0) {
          cleanSequence[k] = parsed;
        }
      }
    }

    return { cleanIsin, cleanTaxDay, cleanSequence };
  }, [isinOverrides, taxDayOverrides, sequenceOverrides]);

  const buildCustomMappingPayload = React.useCallback(() => {
    if (!useCustomMapping || (broker !== "generic" && broker !== "auto")) {
      return undefined;
    }

    const parsedHeaderRow = Number.parseInt(headerRowIndex, 10);
    const safeHeaderRow = Number.isInteger(parsedHeaderRow)
      ? Math.max(-1, parsedHeaderRow)
      : 0;

    const cols: Record<string, number> = {};
    for (const key of MAPPING_COLUMN_KEYS) {
      const raw = columnMap[key];
      if (raw && raw !== UNMAPPED) {
        const idx = Number.parseInt(raw, 10);
        if (Number.isInteger(idx) && idx >= 0) {
          cols[key] = idx;
        }
      }
    }

    const hasOccurred =
      cols.occurredAt !== undefined || cols.occurredDate !== undefined;
    if (!hasOccurred) {
      return undefined;
    }

    return {
      ...(delimiter !== "auto" ? { delimiter } : {}),
      headerRowIndex: safeHeaderRow,
      columns: cols,
      dateFormat,
      decimalSeparator,
      signConvention,
      defaultCurrency: defaultCurrency || baseCurrency,
      ...(defaultKind !== UNMAPPED ? { defaultKind: defaultKind as TradeKind } : {}),
      ...(defaultInstrumentKind !== UNMAPPED
        ? { defaultInstrumentKind: defaultInstrumentKind as InstrumentKind }
        : {}),
    };
  }, [
    useCustomMapping,
    broker,
    headerRowIndex,
    columnMap,
    delimiter,
    dateFormat,
    decimalSeparator,
    signConvention,
    defaultCurrency,
    baseCurrency,
    defaultKind,
    defaultInstrumentKind,
  ]);

  const currentPreviewInputSignature = React.useMemo(() => {
    let cleanSerialized: string;
    try {
      const clean = buildCleanedOverrides();
      cleanSerialized = JSON.stringify({
        isin: Object.keys(clean.cleanIsin)
          .sort()
          .map((k) => [k, clean.cleanIsin[k]] as const),
        taxDay: Object.keys(clean.cleanTaxDay)
          .sort()
          .map((k) => [k, clean.cleanTaxDay[k]] as const),
        sequence: Object.keys(clean.cleanSequence)
          .sort()
          .map((k) => [k, clean.cleanSequence[k]] as const),
      });
    } catch {
      cleanSerialized = "CARD_SECRET_ERROR";
    }

    const mappingPayload = buildCustomMappingPayload();

    return JSON.stringify({
      portfolioId,
      fileName,
      fileSizeBytes,
      fileBase64Length: fileBase64?.length ?? 0,
      broker,
      encoding,
      delimiter,
      mapping: mappingPayload ?? null,
      mappingUi: useCustomMapping
        ? {
            headerRowIndex,
            dateFormat,
            decimalSeparator,
            signConvention,
            defaultCurrency,
            defaultKind,
            defaultInstrumentKind,
            columnMap,
          }
        : null,
      rawOverrides: {
        isin: serializeNonEmptyRecord(isinOverrides),
        taxDay: serializeNonEmptyRecord(taxDayOverrides),
        sequence: serializeNonEmptyRecord(sequenceOverrides),
      },
      cleanSerialized,
    });
  }, [
    buildCleanedOverrides,
    buildCustomMappingPayload,
    portfolioId,
    fileName,
    fileSizeBytes,
    fileBase64,
    broker,
    encoding,
    delimiter,
    useCustomMapping,
    headerRowIndex,
    dateFormat,
    decimalSeparator,
    signConvention,
    defaultCurrency,
    defaultKind,
    defaultInstrumentKind,
    columnMap,
    isinOverrides,
    taxDayOverrides,
    sequenceOverrides,
  ]);

  const isPreviewStale =
    preview !== null &&
    lastPreviewedSignature !== currentPreviewInputSignature;

  const runPreview = async () => {
    if (!portfolioId || !fileBase64) return;
    setErrorMessage(null);
    setCommitResult(null);

    let cleanOverrides: ReturnType<typeof buildCleanedOverrides>;
    try {
      cleanOverrides = buildCleanedOverrides();
    } catch (err) {
      if (err instanceof ValidationError) {
        setErrorMessage(t("portfolio.errors.cardSecretForbidden"));
        return;
      }
      throw err;
    }

    const mappingPayload = buildCustomMappingPayload();
    const requestSignature = currentPreviewInputSignature;

    const controller = new AbortController();
    activeAbortRef.current?.abort();
    activeAbortRef.current = controller;
    setBusy(true);

    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      const res = await fetch(
        `/api/v1/portfolios/${portfolioId}/broker-import/preview`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({
            broker,
            fileBase64,
            ...(encoding !== "auto" ? { encoding } : {}),
            ...(delimiter !== "auto" ? { delimiter } : {}),
            ...(mappingPayload ? { mapping: mappingPayload } : {}),
            ...(Object.keys(cleanOverrides.cleanIsin).length > 0
              ? { isinOverrides: cleanOverrides.cleanIsin }
              : {}),
            ...(Object.keys(cleanOverrides.cleanTaxDay).length > 0
              ? { taxDayOverrides: cleanOverrides.cleanTaxDay }
              : {}),
            ...(Object.keys(cleanOverrides.cleanSequence).length > 0
              ? { sequenceOverrides: cleanOverrides.cleanSequence }
              : {}),
          }),
        },
      );
      if (controller.signal.aborted) return;
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setErrorMessage(mapServerError(res.status, err?.code));
        return;
      }

      const data = (await res.json()) as BrokerPreviewResponseDto;
      setPreview(data);
      setLastPreviewedSignature(requestSignature);
      if (data.needsMapping) {
        setBroker("generic");
        setUseCustomMapping(true);
      }
    } catch {
      if (controller.signal.aborted) return;
      setErrorMessage(t("portfolio.brokerImport.errors.generic"));
    } finally {
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
      }
      setBusy(false);
    }
  };

  const handleApplySuggestedSequences = () => {
    if (!preview) return;
    const next = { ...sequenceOverrides };
    for (const conflict of preview.intradayOrderConflicts) {
      for (const [rowIdx, seq] of Object.entries(conflict.suggestedSequences)) {
        if (!next[rowIdx]) {
          next[rowIdx] = String(seq);
        }
      }
    }
    setSequenceOverrides(next);
  };

  const commitBlockerReason = React.useMemo((): string | null => {
    if (!canMutate) return t("portfolio.errors.forbidden");
    if (!preview) return null;
    if (preview.needsMapping) {
      return t("portfolio.brokerImport.errors.unrecognizedHeaders");
    }
    if (isPreviewStale) {
      return t("portfolio.brokerImport.blockers.previewStale");
    }
    if (!preview.controlCheck.matched) {
      return t("portfolio.brokerImport.errors.statementValueMismatch");
    }
    if (preview.events.length === 0) {
      return t("portfolio.brokerImport.errors.emptyImport");
    }
    if (preview.rejectedRows.length > 0 && !skipRejected) {
      return t("portfolio.brokerImport.blockers.rejectedRows");
    }
    if (
      (preview.requiresConfirmation.intradayOrder ||
        preview.intradayOrderConflicts.length > 0) &&
      !confirmIntradayOrder
    ) {
      return t("portfolio.brokerImport.blockers.intradayOrder");
    }
    if (
      (preview.requiresConfirmation.taxDay ||
        preview.ambiguousTaxDays.length > 0) &&
      !confirmTaxDay
    ) {
      return t("portfolio.brokerImport.blockers.taxDay");
    }
    return null;
  }, [
    canMutate,
    preview,
    isPreviewStale,
    skipRejected,
    confirmIntradayOrder,
    confirmTaxDay,
    t,
  ]);

  const handleCommit = async () => {
    if (!portfolioId || !fileBase64 || !preview || commitBlockerReason !== null) {
      return;
    }

    let cleanOverrides: ReturnType<typeof buildCleanedOverrides>;
    try {
      cleanOverrides = buildCleanedOverrides();
    } catch (err) {
      if (err instanceof ValidationError) {
        setErrorMessage(t("portfolio.errors.cardSecretForbidden"));
        return;
      }
      throw err;
    }

    const mappingPayload = buildCustomMappingPayload();
    const controller = new AbortController();
    activeAbortRef.current?.abort();
    activeAbortRef.current = controller;
    setBusy(true);
    setErrorMessage(null);

    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      const res = await fetch(
        `/api/v1/portfolios/${portfolioId}/broker-import/commit`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey(),
          },
          body: JSON.stringify({
            broker,
            fileBase64,
            ...(encoding !== "auto" ? { encoding } : {}),
            ...(delimiter !== "auto" ? { delimiter } : {}),
            ...(mappingPayload ? { mapping: mappingPayload } : {}),
            ...(Object.keys(cleanOverrides.cleanIsin).length > 0
              ? { isinOverrides: cleanOverrides.cleanIsin }
              : {}),
            ...(Object.keys(cleanOverrides.cleanTaxDay).length > 0
              ? { taxDayOverrides: cleanOverrides.cleanTaxDay }
              : {}),
            ...(Object.keys(cleanOverrides.cleanSequence).length > 0
              ? { sequenceOverrides: cleanOverrides.cleanSequence }
              : {}),
            previewDigest: preview.previewDigest,
            confirmations: {
              ...(confirmIntradayOrder ? { intradayOrder: true } : {}),
              ...(confirmTaxDay ? { taxDay: true } : {}),
            },
            ...(skipRejected ? { skipRejected: true } : {}),
            ...(postCashMovement && selectedPortfolio?.settlementAccountId
              ? { postCashMovement: true }
              : {}),
          }),
        },
      );
      if (controller.signal.aborted) return;
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setErrorMessage(mapServerError(res.status, err?.code));
        return;
      }

      const result = (await res.json()) as BrokerCommitResponseDto;
      setCommitResult(result);
      await onImported(result.portfolioId);
    } catch {
      if (controller.signal.aborted) return;
      setErrorMessage(t("portfolio.brokerImport.errors.generic"));
    } finally {
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
      }
      setBusy(false);
    }
  };

  const detectedHeaderOptions = React.useMemo(() => {
    const colCount =
      preview?.detectedColumns.length ??
      preview?.sampleRows[0]?.length ??
      0;
    const items: Array<{ readonly value: string; readonly label: string }> = [];
    for (let i = 0; i < colCount; i += 1) {
      const headerLabel = preview?.detectedColumns[i]?.trim();
      items.push({
        value: String(i),
        label: headerLabel
          ? `#${i + 1} · ${headerLabel}`
          : t("portfolio.brokerImport.mapping.columnIndexOnly", {
              index: i + 1,
            }),
      });
    }
    return items;
  }, [preview, t]);

  const visibleEvents = React.useMemo(() => {
    if (!preview) return [];
    return showAllEvents
      ? preview.events
      : preview.events.slice(0, DEFAULT_PREVIEW_ROWS);
  }, [preview, showAllEvents]);

  return (
    <div className="space-y-6" data-testid="broker-import-view">
      {/* Sub-view navigation header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={onBack}
              data-testid="broker-import-back-btn"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              {t("portfolio.brokerImport.backButton")}
            </Button>
            <h2 className="tr-heading text-lg font-bold tracking-tight">
              {t("portfolio.brokerImport.title")}
            </h2>
          </div>
          <p className="tr-muted max-w-3xl text-sm">
            {t("portfolio.brokerImport.description")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ContextHelpButton
            target={{ guideId: "broker-file-import" }}
            testId="broker-import-help-btn"
          />
          {selectedParserMeta ? (
            <Badge
              variant={
                selectedParserMeta.verifiedOnRealSample ? "accent" : "warn"
              }
            >
              {selectedParserMeta.verifiedOnRealSample
                ? t("portfolio.brokerImport.verifiedFormatBadge", {
                    version: selectedParserMeta.exportVersion,
                  })
                : t("portfolio.brokerImport.syntheticFormatBadge", {
                    version: selectedParserMeta.exportVersion,
                  })}
            </Badge>
          ) : null}
        </div>
      </div>

      {errorMessage ? (
        <div
          role="alert"
          data-testid="broker-import-error"
          className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-3 text-sm font-medium text-[var(--tr-danger-fg)]"
        >
          <AlertOctagon className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      ) : null}

      {/* Privacy & Ephemeral Memory Banner */}
      <div
        role="note"
        className="tr-surface-subtle flex items-start gap-2.5 px-4 py-3 text-xs"
      >
        <Info
          className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
          aria-hidden="true"
        />
        <span className="tr-muted">
          {t("portfolio.brokerImport.ephemeralNotice")}
        </span>
      </div>

      {/* Commit Result Card */}
      {commitResult ? (
        <Card data-testid="broker-import-commit-result">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <CheckCircle2
                className="h-5 w-5 text-[var(--tr-success)]"
                aria-hidden="true"
              />
              {t("portfolio.brokerImport.commitSuccessTitle")}
            </CardTitle>
            <CardDescription>
              {t("portfolio.brokerImport.commitSuccessSummary", {
                inserted: commitResult.insertedCount,
                duplicates: commitResult.duplicateCount,
                rejected: commitResult.rejectedCount,
              })}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-3">
            <Button
              variant="primary"
              size="sm"
              onClick={onBack}
              data-testid="broker-import-done-return"
            >
              {t("portfolio.brokerImport.returnToLedger")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={clearSelectedFile}
              data-testid="broker-import-another-btn"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              {t("portfolio.brokerImport.importAnother")}
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {/* Upload & Source Configuration Card */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <FileSpreadsheet
              className="h-4 w-4 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            {t("portfolio.brokerImport.setupTitle")}
          </CardTitle>
          <CardDescription>
            {t("portfolio.brokerImport.setupDescription")}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1.5">
              <label
                htmlFor="broker-import-portfolio"
                className="block text-xs font-semibold"
              >
                {t("portfolio.brokerImport.portfolioLabel")}
              </label>
              <Select
                value={portfolioId}
                onValueChange={(val) => {
                  setPortfolioId(val);
                  resetPreviewAndOverrides();
                }}
              >
                <SelectTrigger id="broker-import-portfolio">
                  <SelectValue
                    placeholder={t("portfolio.errors.portfolioRequired")}
                  />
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
                htmlFor="broker-import-broker"
                className="block text-xs font-semibold"
              >
                {t("portfolio.brokerImport.brokerLabel")}
              </label>
              <Select
                value={broker}
                onValueChange={(val) => {
                  setBroker(val);
                  if (val === "generic") {
                    setUseCustomMapping(true);
                  } else {
                    setUseCustomMapping(false);
                    setColumnMap(createEmptyColumnMap());
                  }
                  resetPreviewAndOverrides();
                }}
              >
                <SelectTrigger id="broker-import-broker">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="auto">
                      {t("portfolio.brokerImport.brokerAuto")}
                    </SelectItem>
                    {parsers.map((p) => (
                      <SelectItem key={p.id} value={p.brokerKey}>
                        {p.brokerName} ({p.exportVersion})
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="broker-import-encoding"
                className="block text-xs font-semibold"
              >
                {t("portfolio.brokerImport.encodingLabel")}
              </label>
              <Select
                value={encoding}
                onValueChange={(val) => {
                  setEncoding(val as ImportEncodingOption);
                  resetPreviewAndOverrides();
                }}
              >
                <SelectTrigger id="broker-import-encoding">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="auto">
                      {t("portfolio.brokerImport.encodingAuto")}
                    </SelectItem>
                    <SelectItem value="utf-8">UTF-8</SelectItem>
                    <SelectItem value="windows-1250">
                      Windows-1250 (PL)
                    </SelectItem>
                    <SelectItem value="iso-8859-2">ISO-8859-2</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="broker-import-delimiter"
                className="block text-xs font-semibold"
              >
                {t("portfolio.brokerImport.delimiterLabel")}
              </label>
              <Select
                value={delimiter}
                onValueChange={(val) => {
                  setDelimiter(val as DelimiterOption);
                  resetPreviewAndOverrides();
                }}
              >
                <SelectTrigger id="broker-import-delimiter">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="auto">
                      {t("portfolio.brokerImport.delimiterAuto")}
                    </SelectItem>
                    <SelectItem value=";">;</SelectItem>
                    <SelectItem value=",">,</SelectItem>
                    <SelectItem value={"\t"}>
                      {t("portfolio.brokerImport.delimiterTab")}
                    </SelectItem>
                    <SelectItem value="|">|</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-4">
            <div className="space-y-1">
              <label
                htmlFor="broker-import-file"
                className="block text-xs font-semibold"
              >
                {t("portfolio.brokerImport.fileLabel")}
              </label>
              <p className="tr-muted text-xs">
                {fileBase64
                  ? t("portfolio.brokerImport.fileSelectedMeta", {
                      name: fileName,
                      kb: Math.max(1, Math.round(fileSizeBytes / 1024)),
                    })
                  : t("portfolio.brokerImport.fileHint")}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                id="broker-import-file"
                type="file"
                accept=".csv,.txt,.tsv,.xlsx"
                onChange={(e) => void handleFileSelected(e)}
                className="sr-only"
                data-testid="broker-import-file-input"
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => fileInputRef.current?.click()}
                data-testid="broker-import-choose-file-btn"
              >
                <Upload className="h-4 w-4" aria-hidden="true" />
                {t("portfolio.brokerImport.chooseFile")}
              </Button>
              {fileBase64 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={clearSelectedFile}
                  data-testid="broker-import-clear-file-btn"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                  {t("portfolio.brokerImport.clearFile")}
                </Button>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-5">
              <label className="flex items-center gap-2 text-xs font-medium">
                <Switch
                  checked={useCustomMapping}
                  onCheckedChange={(checked) => {
                    setUseCustomMapping(checked);
                    if (checked && broker !== "generic" && broker !== "auto") {
                      setBroker("generic");
                    }
                    if (!checked) {
                      setColumnMap(createEmptyColumnMap());
                    }
                  }}
                  aria-label={t("portfolio.brokerImport.customMappingToggle")}
                  data-testid="broker-import-custom-mapping-toggle"
                />
                <span>{t("portfolio.brokerImport.customMappingToggle")}</span>
              </label>

              <label className="flex items-center gap-2 text-xs font-medium">
                <Switch
                  checked={postCashMovement}
                  disabled={!selectedPortfolio?.settlementAccountId}
                  onCheckedChange={setPostCashMovement}
                  aria-label={t("portfolio.tradeDialog.postCashMovement")}
                  data-testid="broker-import-post-cash-toggle"
                />
                <span
                  className={
                    selectedPortfolio?.settlementAccountId ? "" : "tr-muted"
                  }
                >
                  {t("portfolio.tradeDialog.postCashMovement")}
                </span>
              </label>
            </div>

            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={!portfolioId || !fileBase64 || busy}
              onClick={() => void runPreview()}
              data-testid="broker-import-preview-btn"
            >
              <RefreshCw
                className={`h-4 w-4 ${busy ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              {busy
                ? t("portfolio.brokerImport.previewing")
                : t("portfolio.brokerImport.previewButton")}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Custom CSV Column Mapping Builder */}
      {useCustomMapping ? (
        <Card data-testid="broker-import-mapping-card">
          <CardHeader>
            <CardTitle className="text-base">
              {t("portfolio.brokerImport.mapping.title")}
            </CardTitle>
            <CardDescription>
              {t("portfolio.brokerImport.mapping.description")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <div className="space-y-1">
                <label
                  htmlFor="broker-map-header-row"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.brokerImport.mapping.headerRowIndex")}
                </label>
                <input
                  id="broker-map-header-row"
                  type="number"
                  min={-1}
                  max={500}
                  value={headerRowIndex}
                  onChange={(e) => setHeaderRowIndex(e.target.value)}
                  className={COMPACT_INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="broker-map-date-format"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.brokerImport.mapping.dateFormat")}
                </label>
                <Select
                  value={dateFormat}
                  onValueChange={(v) => setDateFormat(v as BrokerDateFormat)}
                >
                  <SelectTrigger id="broker-map-date-format">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {BROKER_DATE_FORMATS.map((fmt) => (
                        <SelectItem key={fmt} value={fmt}>
                          {fmt}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="broker-map-decimal"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.brokerImport.mapping.decimalSeparator")}
                </label>
                <Select
                  value={decimalSeparator}
                  onValueChange={(v) =>
                    setDecimalSeparator(v as BrokerDecimalSeparator)
                  }
                >
                  <SelectTrigger id="broker-map-decimal">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {BROKER_DECIMAL_SEPARATORS.map((sep) => (
                        <SelectItem key={sep} value={sep}>
                          {sep}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="broker-map-sign"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.brokerImport.mapping.signConvention")}
                </label>
                <Select
                  value={signConvention}
                  onValueChange={(v) =>
                    setSignConvention(v as BrokerSignConvention)
                  }
                >
                  <SelectTrigger id="broker-map-sign">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {BROKER_SIGN_CONVENTIONS.map((conv) => (
                        <SelectItem key={conv} value={conv}>
                          {conv}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="broker-map-currency"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.brokerImport.mapping.defaultCurrency")}
                </label>
                <Select
                  value={defaultCurrency}
                  onValueChange={setDefaultCurrency}
                >
                  <SelectTrigger id="broker-map-currency">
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

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1">
                <label
                  htmlFor="broker-map-default-kind"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.brokerImport.mapping.defaultKind")}
                </label>
                <Select value={defaultKind} onValueChange={setDefaultKind}>
                  <SelectTrigger id="broker-map-default-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={UNMAPPED}>
                        {t("portfolio.brokerImport.mapping.unmapped")}
                      </SelectItem>
                      {TRADE_KINDS.map((k) => (
                        <SelectItem key={k} value={k}>
                          {t(`portfolio.tradeKinds.${k}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="broker-map-default-inst-kind"
                  className="block text-xs font-semibold"
                >
                  {t("portfolio.brokerImport.mapping.defaultInstrumentKind")}
                </label>
                <Select
                  value={defaultInstrumentKind}
                  onValueChange={setDefaultInstrumentKind}
                >
                  <SelectTrigger id="broker-map-default-inst-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={UNMAPPED}>
                        {t("portfolio.brokerImport.mapping.unmapped")}
                      </SelectItem>
                      {INSTRUMENT_KINDS.map((ik) => (
                        <SelectItem key={ik} value={ik}>
                          {t(`portfolio.instrumentKinds.${ik}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {MAPPING_COLUMN_KEYS.map((colKey) => (
                <div key={colKey} className="space-y-1">
                  <label
                    htmlFor={`broker-map-col-${colKey}`}
                    className="block text-xs font-semibold"
                  >
                    {t(`portfolio.brokerImport.mapping.cols.${colKey}`)}
                  </label>
                  {detectedHeaderOptions.length > 0 ? (
                    <Select
                      value={columnMap[colKey]}
                      onValueChange={(val) =>
                        setColumnMap((prev) => ({ ...prev, [colKey]: val }))
                      }
                    >
                      <SelectTrigger id={`broker-map-col-${colKey}`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value={UNMAPPED}>
                            {t("portfolio.brokerImport.mapping.unmapped")}
                          </SelectItem>
                          {detectedHeaderOptions.map((opt) => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  ) : (
                    <input
                      id={`broker-map-col-${colKey}`}
                      type="number"
                      min={0}
                      max={120}
                      placeholder={t("portfolio.brokerImport.mapping.colIndexPlaceholder")}
                      value={columnMap[colKey] === UNMAPPED ? "" : columnMap[colKey]}
                      onChange={(e) => {
                        const raw = e.target.value.trim();
                        setColumnMap((prev) => ({
                          ...prev,
                          [colKey]: raw.length > 0 ? raw : UNMAPPED,
                        }));
                      }}
                      className={COMPACT_INPUT_CLASS}
                    />
                  )}
                </div>
              ))}
            </div>

            {preview && preview.sampleRows.length > 0 ? (
              <div className="space-y-2">
                <p className="text-xs font-semibold">
                  {t("portfolio.brokerImport.mapping.sampleRowsHeading")}
                </p>
                <div className="overflow-x-auto rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[var(--tr-border)] bg-[var(--tr-surface-2)]">
                      <tr>
                        {preview.sampleRows[0]!.map((_, colIdx) => (
                          <th
                            key={colIdx}
                            className="whitespace-nowrap px-2.5 py-1.5 font-semibold"
                          >
                            #{colIdx + 1}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {preview.sampleRows.slice(0, 5).map((row, rIdx) => (
                        <tr
                          key={rIdx}
                          className="border-b border-[var(--tr-border)] last:border-b-0"
                        >
                          {row.map((cell, cIdx) => (
                            <td
                              key={cIdx}
                              className="max-w-[200px] truncate px-2.5 py-1.5 font-mono"
                            >
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            <div className="flex justify-end">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={!portfolioId || !fileBase64 || busy}
                onClick={() => void runPreview()}
                data-testid="broker-import-apply-mapping-btn"
              >
                {t("portfolio.brokerImport.mapping.applyButton")}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* Preview KPI Strip + Control Totals + Alerts + Events Table */}
      {preview ? (
        <div className="space-y-5" data-testid="broker-import-preview-section">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Card>
              <p className="tr-muted text-xs font-semibold uppercase tracking-wide">
                {t("portfolio.brokerImport.kpi.detectedBroker")}
              </p>
              <p className="mt-2 text-base font-bold">
                {preview.brokerName}
              </p>
              <p className="tr-muted mt-1 text-xs">
                {preview.detectedFormat.toUpperCase()} · {preview.exportVersion}
              </p>
            </Card>

            <Card>
              <p className="tr-muted text-xs font-semibold uppercase tracking-wide">
                {t("portfolio.brokerImport.kpi.newEvents")}
              </p>
              <p className="tr-balance-kpi tr-tabular mt-2">
                {preview.summary.newCount}
              </p>
              <p className="tr-muted tr-tabular mt-1 text-xs">
                {t("portfolio.brokerImport.kpi.duplicatesHint", {
                  count: preview.summary.duplicateCount,
                })}
              </p>
            </Card>

            <Card>
              <p className="tr-muted text-xs font-semibold uppercase tracking-wide">
                {t("portfolio.brokerImport.kpi.rejectedRows")}
              </p>
              <p className="tr-balance-kpi tr-tabular mt-2">
                {preview.summary.rejectedCount}
              </p>
              <p className="tr-muted tr-tabular mt-1 text-xs">
                {t("portfolio.brokerImport.kpi.totalRowsHint", {
                  count: preview.summary.totalRows,
                })}
              </p>
            </Card>

            <Card>
              <p className="tr-muted text-xs font-semibold uppercase tracking-wide">
                {t("portfolio.brokerImport.kpi.controlCheck")}
              </p>
              <div className="mt-2">
                <Badge
                  variant={preview.controlCheck.matched ? "accent" : "danger"}
                >
                  {preview.controlCheck.matched
                    ? t("portfolio.brokerImport.controlMatched")
                    : t("portfolio.brokerImport.controlMismatch")}
                </Badge>
              </div>
              <p className="tr-muted tr-tabular mt-1.5 text-xs">
                {t("portfolio.brokerImport.kpi.mismatchesHint", {
                  count: preview.controlCheck.rowMismatches,
                })}
              </p>
            </Card>
          </div>

          {/* Control Totals Breakdown */}
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-semibold">
                {t("portfolio.brokerImport.controlTotalsTitle")}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {preview.controlCheck.declaredMismatchMessage ? (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs font-medium text-[var(--tr-danger-fg)]"
                >
                  <AlertOctagon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{preview.controlCheck.declaredMismatchMessage}</span>
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                  <p className="tr-muted text-xs font-semibold">
                    {t("portfolio.brokerImport.totals.gross")}
                  </p>
                  <div className="tr-tabular mt-1 space-y-0.5 text-sm font-semibold">
                    {Object.entries(preview.controlCheck.grossByCurrency)
                      .length === 0
                      ? "—"
                      : Object.entries(preview.controlCheck.grossByCurrency).map(
                          ([ccy, val]) => (
                            <div key={ccy}>
                              {formatMinorString(val, ccy, fmtLocale)}
                            </div>
                          ),
                        )}
                  </div>
                </div>

                <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                  <p className="tr-muted text-xs font-semibold">
                    {t("portfolio.brokerImport.totals.fee")}
                  </p>
                  <div className="tr-tabular mt-1 space-y-0.5 text-sm font-semibold">
                    {Object.entries(preview.controlCheck.feeByCurrency)
                      .length === 0
                      ? "—"
                      : Object.entries(preview.controlCheck.feeByCurrency).map(
                          ([ccy, val]) => (
                            <div key={ccy}>
                              {formatMinorString(val, ccy, fmtLocale)}
                            </div>
                          ),
                        )}
                  </div>
                </div>

                <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3">
                  <p className="tr-muted text-xs font-semibold">
                    {t("portfolio.brokerImport.totals.netCash")}
                  </p>
                  <div className="tr-tabular mt-1 space-y-0.5 text-sm font-semibold">
                    {Object.entries(preview.controlCheck.netCashByCurrency)
                      .length === 0
                      ? "—"
                      : Object.entries(
                          preview.controlCheck.netCashByCurrency,
                        ).map(([ccy, val]) => (
                          <div key={ccy}>
                            {formatMinorString(val, ccy, fmtLocale)}
                          </div>
                        ))}
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Missing ISINs Panel */}
          {preview.missingIsins.length > 0 ? (
            <Card data-testid="broker-import-missing-isins">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <AlertTriangle
                    className="h-4 w-4 text-[var(--tr-warning)]"
                    aria-hidden="true"
                  />
                  {t("portfolio.brokerImport.missingIsins.title", {
                    count: preview.missingIsins.length,
                  })}
                </CardTitle>
                <CardDescription>
                  {t("portfolio.brokerImport.missingIsins.description")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {preview.missingIsins.map((item) => {
                    const key = String(item.rowIndex);
                    return (
                      <div key={key} className="space-y-1">
                        <label
                          htmlFor={`missing-isin-${key}`}
                          className="block text-xs font-semibold"
                        >
                          #{item.gridRowIndex + 1} · {item.symbol} (
                          {item.currency})
                        </label>
                        <input
                          id={`missing-isin-${key}`}
                          type="text"
                          maxLength={32}
                          placeholder={t(
                            "portfolio.brokerImport.missingIsins.placeholder",
                          )}
                          value={isinOverrides[key] ?? ""}
                          onChange={(e) =>
                            setIsinOverrides((prev) => ({
                              ...prev,
                              [key]: e.target.value.toUpperCase(),
                            }))
                          }
                          className={COMPACT_INPUT_CLASS}
                        />
                      </div>
                    );
                  })}
                </div>
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void runPreview()}
                  >
                    {t("portfolio.brokerImport.repreviewButton")}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : null}

          {/* Intraday Conflicts & Sequence Ordering Confirmation */}
          {preview.intradayOrderConflicts.length > 0 ||
          preview.requiresConfirmation.intradayOrder ||
          Object.keys(sequenceOverrides).length > 0 ? (
            <Card data-testid="broker-import-intraday-conflicts">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <AlertTriangle
                    className="h-4 w-4 text-[var(--tr-warning)]"
                    aria-hidden="true"
                  />
                  {t("portfolio.brokerImport.intraday.title", {
                    count: Math.max(
                      preview.intradayOrderConflicts.length,
                      Object.keys(sequenceOverrides).length > 0 ? 1 : 0,
                    ),
                  })}
                </CardTitle>
                <CardDescription>
                  {t("portfolio.brokerImport.intraday.description")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {preview.intradayOrderConflicts.length > 0
                  ? preview.intradayOrderConflicts.map((conflict, cIdx) => (
                      <div
                        key={`${conflict.day}-${conflict.instrumentKey}-${cIdx}`}
                        className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs font-semibold">
                            {conflict.day} · {conflict.symbol} (
                            {conflict.isin ?? conflict.instrumentKey})
                          </p>
                          <Badge variant="warn">{conflict.reason}</Badge>
                        </div>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                          {conflict.rowIndices.map((rowIdx) => {
                            const key = String(rowIdx);
                            const ev = preview.events.find(
                              (e) => e.rowIndex === rowIdx,
                            );
                            return (
                              <div key={key} className="space-y-1">
                                <label
                                  htmlFor={`seq-override-${key}`}
                                  className="block text-xs"
                                >
                                  #{ev ? ev.gridRowIndex + 1 : rowIdx + 1} ·{" "}
                                  {ev ? t(`portfolio.tradeKinds.${ev.kind}`) : ""}
                                </label>
                                <input
                                  id={`seq-override-${key}`}
                                  type="number"
                                  min={0}
                                  max={999999}
                                  value={
                                    sequenceOverrides[key] ??
                                    String(
                                      conflict.suggestedSequences[key] ??
                                        ev?.sequence ??
                                        0,
                                    )
                                  }
                                  onChange={(e) =>
                                    setSequenceOverrides((prev) => ({
                                      ...prev,
                                      [key]: e.target.value,
                                    }))
                                  }
                                  className={COMPACT_INPUT_CLASS}
                                />
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))
                  : (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                      {Object.keys(sequenceOverrides)
                        .sort()
                        .map((key) => {
                          const rowIdx = Number.parseInt(key, 10);
                          const ev = preview.events.find(
                            (e) => e.rowIndex === rowIdx,
                          );
                          return (
                            <div key={key} className="space-y-1">
                              <label
                                htmlFor={`seq-override-${key}`}
                                className="block text-xs"
                              >
                                #{ev ? ev.gridRowIndex + 1 : rowIdx + 1} ·{" "}
                                {ev ? t(`portfolio.tradeKinds.${ev.kind}`) : ""}
                              </label>
                              <input
                                id={`seq-override-${key}`}
                                type="number"
                                min={0}
                                max={999999}
                                value={sequenceOverrides[key] ?? "0"}
                                onChange={(e) =>
                                  setSequenceOverrides((prev) => ({
                                    ...prev,
                                    [key]: e.target.value,
                                  }))
                                }
                                className={COMPACT_INPUT_CLASS}
                              />
                            </div>
                          );
                        })}
                    </div>
                  )}

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={handleApplySuggestedSequences}
                    >
                      {t("portfolio.brokerImport.intraday.applySuggested")}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => void runPreview()}
                    >
                      {t("portfolio.brokerImport.repreviewButton")}
                    </Button>
                  </div>

                  <label className="flex items-center gap-2 text-xs font-semibold">
                    <input
                      type="checkbox"
                      checked={confirmIntradayOrder}
                      onChange={(e) =>
                        setConfirmIntradayOrder(e.target.checked)
                      }
                      className="h-4 w-4 rounded border border-[var(--tr-border)]"
                      data-testid="broker-import-confirm-intraday"
                    />
                    <span>{t("portfolio.brokerImport.intraday.confirmLabel")}</span>
                  </label>
                </div>
              </CardContent>
            </Card>
          ) : null}

          {/* Ambiguous Tax Days Confirmation */}
          {preview.ambiguousTaxDays.length > 0 ? (
            <Card data-testid="broker-import-tax-days">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <AlertTriangle
                    className="h-4 w-4 text-[var(--tr-warning)]"
                    aria-hidden="true"
                  />
                  {t("portfolio.brokerImport.taxDay.title", {
                    count: preview.ambiguousTaxDays.length,
                  })}
                </CardTitle>
                <CardDescription>
                  {t("portfolio.brokerImport.taxDay.description")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {preview.ambiguousTaxDays.map((item) => {
                    const key = String(item.rowIndex);
                    return (
                      <div
                        key={key}
                        className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-semibold">
                            #{item.gridRowIndex + 1} · {item.symbol ?? "—"} (
                            {t(`portfolio.tradeKinds.${item.kind}`)})
                          </span>
                          <Badge variant="outline">{item.reason}</Badge>
                        </div>
                        <p className="tr-muted text-xs">
                          {t("portfolio.brokerImport.taxDay.tradeDateMeta", {
                            occurred: item.occurredDay,
                            inferred: item.inferredTaxDay,
                          })}
                        </p>
                        <label
                          htmlFor={`taxday-override-${key}`}
                          className="block text-xs font-semibold"
                        >
                          {t("portfolio.tradeDialog.taxDay")}
                        </label>
                        <input
                          id={`taxday-override-${key}`}
                          type="date"
                          value={taxDayOverrides[key] ?? item.inferredTaxDay}
                          onChange={(e) =>
                            setTaxDayOverrides((prev) => ({
                              ...prev,
                              [key]: e.target.value,
                            }))
                          }
                          className={COMPACT_INPUT_CLASS}
                        />
                      </div>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void runPreview()}
                  >
                    {t("portfolio.brokerImport.repreviewButton")}
                  </Button>

                  <label className="flex items-center gap-2 text-xs font-semibold">
                    <input
                      type="checkbox"
                      checked={confirmTaxDay}
                      onChange={(e) => setConfirmTaxDay(e.target.checked)}
                      className="h-4 w-4 rounded border border-[var(--tr-border)]"
                      data-testid="broker-import-confirm-taxday"
                    />
                    <span>{t("portfolio.brokerImport.taxDay.confirmLabel")}</span>
                  </label>
                </div>
              </CardContent>
            </Card>
          ) : null}

          {/* Rejected Rows Panel */}
          {preview.rejectedRows.length > 0 ? (
            <Card data-testid="broker-import-rejected-rows">
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <AlertOctagon
                      className="h-4 w-4 text-[var(--tr-danger)]"
                      aria-hidden="true"
                    />
                    {t("portfolio.brokerImport.rejected.title", {
                      count: preview.rejectedRows.length,
                    })}
                  </CardTitle>

                  <label className="flex items-center gap-2 text-xs font-medium">
                    <Switch
                      checked={skipRejected}
                      onCheckedChange={setSkipRejected}
                      aria-label={t("portfolio.brokerImport.rejected.skipToggle")}
                    />
                    <span>{t("portfolio.brokerImport.rejected.skipToggle")}</span>
                  </label>
                </div>
              </CardHeader>
              <CardContent>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="tr-muted border-b border-[var(--tr-border)] text-[11px] font-semibold uppercase tracking-wide">
                        <th className="py-2 pr-3">#</th>
                        <th className="py-2 pr-3">
                          {t("portfolio.brokerImport.rejected.codeCol")}
                        </th>
                        <th className="py-2 pr-3">
                          {t("portfolio.brokerImport.rejected.reasonCol")}
                        </th>
                        <th className="py-2">
                          {t("portfolio.brokerImport.rejected.rawCol")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.rejectedRows.map((rr) => (
                        <tr
                          key={`${rr.rowIndex}-${rr.code}`}
                          className="border-b border-[var(--tr-border)] last:border-b-0"
                        >
                          <td className="tr-tabular py-2 pr-3 font-medium">
                            {rr.gridRowIndex + 1}
                          </td>
                          <td className="py-2 pr-3">
                            <Badge variant="danger">{rr.code}</Badge>
                          </td>
                          <td className="py-2 pr-3">{rr.message}</td>
                          <td className="tr-muted max-w-md truncate py-2 font-mono">
                            {rr.rawRow.join(" | ")}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          ) : null}

          {/* Normalized Trade Events Table */}
          <Card data-testid="broker-import-events-table">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-base">
                    {t("portfolio.brokerImport.eventsTitle", {
                      count: preview.events.length,
                    })}
                  </CardTitle>
                  <CardDescription>
                    {t("portfolio.brokerImport.eventsDescription")}
                  </CardDescription>
                </div>

                {preview.events.length > DEFAULT_PREVIEW_ROWS ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowAllEvents((v) => !v)}
                  >
                    {showAllEvents
                      ? t("portfolio.brokerImport.showFewerRows", {
                          limit: DEFAULT_PREVIEW_ROWS,
                        })
                      : t("portfolio.brokerImport.showAllRows", {
                          count: preview.events.length,
                        })}
                  </Button>
                ) : null}
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {preview.events.length === 0 ? (
                <p className="tr-muted text-sm">
                  {t("portfolio.brokerImport.noParsedEvents")}
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="tr-muted border-b border-[var(--tr-border)] text-xs font-semibold uppercase tracking-wide">
                        <th className="py-2 pr-3">#</th>
                        <th className="py-2 pr-3">
                          {t("portfolio.table.when")}
                        </th>
                        <th className="py-2 pr-3">
                          {t("portfolio.tradeDialog.taxDay")}
                        </th>
                        <th className="py-2 pr-3">
                          {t("portfolio.table.kind")}
                        </th>
                        <th className="py-2 pr-3">
                          {t("portfolio.table.instrument")}
                        </th>
                        <th className="py-2 pr-3 text-right">
                          {t("portfolio.table.quantityOrRatio")}
                        </th>
                        <th className="py-2 pr-3 text-right">
                          {t("portfolio.table.gross")}
                        </th>
                        <th className="py-2 pr-3 text-right">
                          {t("portfolio.table.fee")}
                        </th>
                        <th className="py-2">
                          {t("portfolio.brokerImport.statusCol")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleEvents.map((ev) => (
                        <tr
                          key={`${ev.rowIndex}-${ev.externalId ?? "row"}`}
                          className="border-b border-[var(--tr-border)] last:border-b-0"
                        >
                          <td className="tr-tabular tr-muted py-2.5 pr-3 text-xs">
                            {ev.gridRowIndex + 1}
                          </td>
                          <td className="tr-tabular whitespace-nowrap py-2.5 pr-3 text-xs">
                            <div>
                              {formatOccurredShort(ev.occurredAt, fmtLocale)}
                            </div>
                            <div className="tr-muted">#{ev.sequence}</div>
                          </td>
                          <td className="tr-tabular whitespace-nowrap py-2.5 pr-3 text-xs">
                            {ev.taxDay}
                          </td>
                          <td className="py-2.5 pr-3">
                            <Badge variant={kindBadgeVariant(ev.kind)}>
                              {t(`portfolio.tradeKinds.${ev.kind}`)}
                            </Badge>
                          </td>
                          <td className="py-2.5 pr-3 text-xs">
                            {ev.instrument ? (
                              <div>
                                <div className="font-semibold">
                                  {ev.instrument.symbol}
                                </div>
                                <div className="tr-muted font-mono">
                                  {ev.instrument.isin ??
                                    t("portfolio.brokerImport.noIsinLabel")}
                                  {ev.instrument.mic
                                    ? ` · ${ev.instrument.mic}`
                                    : ""}
                                </div>
                              </div>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td className="tr-tabular whitespace-nowrap py-2.5 pr-3 text-right text-xs font-medium">
                            {ev.quantity
                              ? formatQtyText(
                                  ev.quantity.atoms,
                                  ev.quantity.scale,
                                  fmtLocale,
                                )
                              : ev.splitRatio
                                ? `${ev.splitRatio.n}:${ev.splitRatio.d}`
                                : "—"}
                          </td>
                          <td className="tr-tabular whitespace-nowrap py-2.5 pr-3 text-right text-xs font-semibold">
                            {ev.gross
                              ? formatMinorString(
                                  ev.gross.minor,
                                  ev.gross.currency,
                                  fmtLocale,
                                )
                              : "—"}
                          </td>
                          <td className="tr-tabular whitespace-nowrap py-2.5 pr-3 text-right text-xs">
                            {ev.fee
                              ? formatMinorString(
                                  ev.fee.minor,
                                  ev.fee.currency,
                                  fmtLocale,
                                )
                              : "—"}
                          </td>
                          <td className="py-2.5 text-xs">
                            <Badge
                              variant={ev.alreadyImported ? "outline" : "accent"}
                            >
                              {ev.alreadyImported
                                ? t("portfolio.brokerImport.statusDuplicate")
                                : t("portfolio.brokerImport.statusNew")}
                            </Badge>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Commit Action Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--tr-border)] pt-4">
                <p
                  className={
                    isPreviewStale
                      ? "text-xs font-medium text-[var(--tr-warning)]"
                      : "tr-muted text-xs"
                  }
                  data-testid="broker-import-commit-blocker"
                >
                  {commitBlockerReason ??
                    t("portfolio.brokerImport.readyToCommitHint", {
                      count: preview.summary.newCount,
                    })}
                </p>

                <div className="flex flex-wrap items-center gap-2">
                  {isPreviewStale ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={busy || !portfolioId || !fileBase64}
                      onClick={() => void runPreview()}
                      data-testid="broker-import-repreview-bar-btn"
                    >
                      <RefreshCw
                        className={`h-4 w-4 ${busy ? "animate-spin" : ""}`}
                        aria-hidden="true"
                      />
                      {t("portfolio.brokerImport.repreviewButton")}
                    </Button>
                  ) : null}

                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={busy || commitBlockerReason !== null}
                    onClick={() => void handleCommit()}
                    data-testid="broker-import-commit-btn"
                  >
                    <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                    {busy
                      ? t("portfolio.brokerImport.committing")
                      : t("portfolio.brokerImport.commitButton", {
                          count: preview.summary.newCount,
                        })}
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      ) : null}
    </div>
  );
}
