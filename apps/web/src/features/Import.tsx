import {
  addDaysIsoDay,
  beginOpeningAnchorPreview,
  canSubmitWithOpeningFlow,
  computeNormalizedWeight,
  createInitialOpeningFlowState,
  failOpeningAnchorPreview,
  formatMinorDecimal,
  markOpeningAnchorDirty,
  type OpeningAnchorFlowState,
  parseStatementClosingMinor,
  resetOpeningAnchorFlow,
  setOpeningAnchorAccepted,
  succeedOpeningAnchorPreview,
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
  formatMoney,
  getLocaleDecimalSeparator,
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
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Clock,
  FileSpreadsheet,
  GitBranch,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  Upload,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import { presentIssue } from "../lib/presentIssue.js";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import type { AccountItemDto } from "./Accounts.js";
import {
  buildDryRunImportSummary,
  type DryRunCategoryBucket,
  type DryRunCategoryKey,
  type DryRunImportSummary,
  type DryRunPreviewRowInput,
} from "./day0PreviewModel.js";
import type {
  ImportOpeningPreviewData,
  OpeningAnchorPayload,
} from "./OpeningBalance.js";

export {
  buildDryRunImportSummary,
  type DryRunCategoryBucket,
  type DryRunCategoryKey,
  type DryRunImportSummary,
  type DryRunPreviewRowInput,
};

const RulePack = React.lazy(() =>
  Promise.all([
    import("./RulePack.js"),
    ensureNamespacesLoaded(["day0"]),
  ]).then(([mod]) => ({ default: mod.RulePack })),
);

const OpeningBalance = React.lazy(() =>
  Promise.all([
    import("./OpeningBalance.js"),
    ensureNamespacesLoaded(["day0"]),
  ]).then(([mod]) => ({ default: mod.OpeningBalance })),
);

const Rollback = React.lazy(() =>
  Promise.all([
    import("./Rollback.js"),
    ensureNamespacesLoaded(["day0"]),
  ]).then(([mod]) => ({ default: mod.Rollback })),
);

const DataHealthInlineCard = React.lazy(() =>
  Promise.all([
    import("./DataHealth.js"),
    ensureNamespacesLoaded(["dataHealth"]),
  ]).then(([mod]) => ({ default: mod.DataHealthInlineCard })),
);

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB
const NO_COL = "__none__";

const INPUT_CLASS =
  "tr-input min-h-[40px] w-full px-3 py-2 text-sm";

type CsvDelimiter = "," | ";" | "\t" | "|";
type AmountMode = "signed" | "debit_credit" | "dc_indicator";
type DecimalSeparator = "." | "," | "auto";
type SignConvention = "normal" | "inverted";
type DateFormat =
  | "auto"
  | "YYYY-MM-DD"
  | "DD.MM.YYYY"
  | "DD-MM-YYYY"
  | "DD/MM/YYYY"
  | "MM/DD/YYYY"
  | "YYYY/MM/DD"
  | "YYYYMMDD";
type ImportEncoding = "auto" | "utf-8" | "windows-1250" | "iso-8859-2";

interface ImportParserInfoDto {
  readonly id: string;
  readonly version: string;
  readonly bankName: string;
  readonly exportVersion: string;
  readonly verifiedOnRealSample: boolean;
}

interface MappingConfigDto {
  readonly delimiter?: CsvDelimiter;
  readonly headerRowIndex: number;
  readonly firstDataRowIndex?: number;
  readonly columns: {
    readonly booked: number;
    readonly occurred?: number | null;
    readonly payee?: number | null;
    readonly title?: number | null;
    readonly sourceId?: number | null;
    readonly currency?: number | null;
    readonly amount?: number | null;
    readonly debit?: number | null;
    readonly credit?: number | null;
    readonly dcIndicator?: number | null;
  };
  readonly amountMode: AmountMode;
  readonly decimalSeparator: DecimalSeparator;
  readonly signConvention?: SignConvention;
  readonly dateFormat: DateFormat;
  readonly defaultCurrency?: string;
}

interface MappingTemplateDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly format: "csv" | "xlsx";
  readonly config: MappingConfigDto;
  readonly createdAt: string;
  readonly revision: string;
}

interface ImportBatchDto {
  readonly id: string;
  readonly accountId: string;
  readonly format: "csv" | "xlsx" | "mt940" | "camt053" | "ofx";
  readonly parserId: string | null;
  readonly inputHash: string;
  readonly status:
    | "preview"
    | "committed"
    | "expired"
    | "failed"
    | "reversed"
    | "partially_reversed";
  readonly rowCount: number;
  readonly expiresAt: string;
  readonly committedAt: string | null;
  readonly createdAt: string;
  readonly revision: string;
}

interface ImportVoidedSourceProposalDto {
  readonly transactionId: string;
  readonly sourceId: string;
  readonly currentRevision: string;
  readonly eligible: boolean;
  readonly effectId: string | null;
  readonly expectedRevision: string | null;
  readonly previousBatchId: string | null;
  readonly previousReversalId: string | null;
  readonly rejectionReason: string | null;
  readonly blockerReasons: readonly string[];
}

interface ImportPreviewRowDto {
  readonly rowId: string;
  readonly rowIndex: number;
  readonly gridRowIndex: number | null;
  readonly decision: "import" | "duplicate" | "conflict" | "skip" | "error";
  readonly errorCode: string | null;
  readonly reason: string | null;
  readonly bookedOn: string | null;
  readonly occurredOn: string | null;
  readonly amountMinor: string | null;
  readonly currency: string | null;
  readonly payee: string;
  readonly title: string;
  readonly sourceId: string | null;
  readonly fingerprint: string;
  readonly transactionId: string | null;
  readonly conflictCandidateIds: readonly string[];
  readonly voidedSource: ImportVoidedSourceProposalDto | null;
}

interface ImportRowErrorDto {
  readonly rowIndex: number;
  readonly gridRowIndex: number | null;
  readonly code: string;
  readonly message: string;
  readonly rawRow: readonly string[];
}

interface NeedsMappingResponse {
  readonly status: "needs_mapping";
  readonly detectedFormat: "csv" | "xlsx";
  readonly inputHash: string;
  readonly sampleRows: readonly (readonly string[])[];
  readonly detectedColumns: readonly string[];
  readonly suggestedDelimiter: CsvDelimiter | null;
  readonly availableParsers: readonly ImportParserInfoDto[];
}

interface SuggestedStatementPeriodDto {
  readonly fromDay: string;
  readonly toDay: string;
  readonly closingMinor: string | null;
  readonly source: "statement_header" | "user_declared";
}

interface StatementCoverageDto {
  readonly id: string;
  readonly batchId: string;
  readonly accountId: string;
  readonly fromDay: string;
  readonly toDay: string;
  readonly confirmed: boolean;
  readonly closingMinor: string | null;
}

interface PreviewReadyResponse {
  readonly status: "ready";
  readonly batch: ImportBatchDto;
  readonly parserMeta: ImportParserInfoDto | null;
  readonly summary: {
    readonly totalRows: number;
    readonly importCount: number;
    readonly duplicateCount: number;
    readonly conflictCount: number;
    readonly voidedConflictCount: number;
    readonly restorableCount: number;
    readonly skipCount: number;
    readonly errorCount: number;
    readonly skippedSourceRows: number;
    readonly sumsByCurrency: Readonly<Record<string, string>>;
  };
  readonly rows: readonly ImportPreviewRowDto[];
  readonly rowErrors: readonly ImportRowErrorDto[];
  readonly opening: ImportOpeningPreviewData;
  readonly suggestedStatementPeriod?: SuggestedStatementPeriodDto | null;
}

interface ImportCommitResponse {
  readonly batch: ImportBatchDto;
  readonly postedIds: readonly string[];
  readonly postedCount: number;
  readonly restoredIds: readonly string[];
  readonly restoredCount: number;
  readonly duplicateIds: readonly string[];
  readonly duplicateCount: number;
  readonly skippedCount: number;
  readonly skippedErrorCount: number;
  readonly transferPairs: readonly { readonly id: string; readonly status: string }[];
  readonly opening: {
    readonly accountRevision: string;
    readonly state: "known" | "unknown";
    readonly on: string;
    readonly minor: string | null;
    readonly delta: string;
    readonly changed: boolean;
  };
  readonly statementCoverage?: StatementCoverageDto | null;
}

export interface ImportProps {
  readonly locale: UiLocaleId;
  readonly view?: View;
  readonly initialAccountId?: string | null;
  readonly initialFromDay?: string | null;
  readonly initialToDay?: string | null;
  readonly dataHealthEnabled?: boolean;
  readonly onOpenAccounts: () => void;
  readonly onOpenTransactions: () => void;
  readonly onOpenDataHealth?: (path?: string) => void;
  readonly onNavigate?: (path: string) => void;
}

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

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function parseOptionalCol(val: string): number | null {
  if (val === NO_COL) return null;
  const parsed = Number.parseInt(val, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function formatSharePercent(shareBps: number, fmtLocale: string): string {
  const whole = Math.floor(shareBps / 100);
  const frac = String(shareBps % 100).padStart(2, "0");
  const sep = getLocaleDecimalSeparator(fmtLocale);
  return `${whole}${sep}${frac}%`;
}

function truncateSankeyLabel(label: string, maxChars = 24): string {
  if (label.length <= maxChars) return label;
  return `${label.slice(0, maxChars - 1).trimEnd()}…`;
}

function DryRunFirstSankeyCard({
  summary,
  fmtLocale,
  starterPackActive,
}: {
  readonly summary: DryRunImportSummary;
  readonly fmtLocale: string;
  readonly starterPackActive: boolean;
}): React.JSX.Element {
  const { t } = useTranslation();

  // Build left (sources) and right (destinations) Sankey columns using exact bigint proportions
  const leftItems: Array<{
    readonly id: string;
    readonly label: string;
    readonly minor: bigint;
    readonly color: string;
  }> = [];
  if (summary.totalInflowsMinor > 0n) {
    leftItems.push({
      id: "inflows",
      label: t("day0.firstPreview.sankeyInflowsLabel"),
      minor: summary.totalInflowsMinor,
      color: "var(--tr-success)",
    });
  }
  if (summary.deficitMinor > 0n) {
    leftItems.push({
      id: "deficit",
      label: t("day0.firstPreview.sankeyDeficitLabel"),
      minor: summary.deficitMinor,
      color: "var(--tr-warn)",
    });
  }

  const matchedCats = summary.categories.filter(
    (c) => c.categoryKey !== "uncategorized",
  );
  const uncategorizedCat = summary.categories.find(
    (c) => c.categoryKey === "uncategorized",
  );
  const topMatched = matchedCats.slice(0, 6);
  const otherMatchedMinor = matchedCats
    .slice(6)
    .reduce((acc, c) => acc + c.amountMinor, 0n);

  const rightItems: Array<{
    readonly id: string;
    readonly label: string;
    readonly minor: bigint;
    readonly color: string;
  }> = [];
  for (const cat of topMatched) {
    rightItems.push({
      id: `cat-${cat.categoryKey}`,
      label: t(`day0.firstPreview.categories.${cat.categoryKey}`),
      minor: cat.amountMinor,
      color: "var(--tr-accent)",
    });
  }
  if (otherMatchedMinor > 0n) {
    rightItems.push({
      id: "cat-other",
      label: t("day0.firstPreview.sankeyOtherCategories"),
      minor: otherMatchedMinor,
      color: "var(--tr-fg-muted)",
    });
  }
  if (uncategorizedCat && uncategorizedCat.amountMinor > 0n) {
    rightItems.push({
      id: "cat-uncategorized",
      label: t("day0.firstPreview.categories.uncategorized"),
      minor: uncategorizedCat.amountMinor,
      color: "var(--tr-warn)",
    });
  }
  if (summary.savingsMinor > 0n) {
    rightItems.push({
      id: "savings",
      label: t("day0.firstPreview.sankeySavingsLabel"),
      minor: summary.savingsMinor,
      color: "var(--tr-success)",
    });
  }

  // Wide gutters + dynamic height with >= 30px vertical pitch per row so Polish labels never clip or overlap
  const svgWidth = 760;
  const topPad = 28;
  const bottomPad = 24;
  const nodeWidth = 14;
  const leftX = 186;
  const midX = 373;
  const rightX = 560;
  const nodeGap = 10;
  const minNodeHeight = 20;
  const maxSideNodes = Math.max(1, leftItems.length, rightItems.length);
  const minRequiredUsable =
    maxSideNodes * minNodeHeight + Math.max(0, maxSideNodes - 1) * nodeGap;
  const usableHeight = Math.max(240, minRequiredUsable + 24);
  const svgHeight = topPad + usableHeight + bottomPad;

  const layoutColumn = <
    T extends { readonly minor: bigint },
  >(
    items: readonly T[],
    totalPool: bigint,
  ): Array<T & { readonly y: number; readonly h: number }> => {
    if (items.length === 0 || totalPool <= 0n) return [];
    const totalGaps = nodeGap * Math.max(0, items.length - 1);
    const available = Math.max(
      items.length * minNodeHeight,
      usableHeight - totalGaps,
    );
    const extraHeight = Math.max(0, available - items.length * minNodeHeight);
    let cursor = topPad;
    return items.map((item) => {
      const weight = computeNormalizedWeight(item.minor, totalPool);
      const h = minNodeHeight + Math.round((weight / 10_000) * extraHeight);
      const y = cursor;
      cursor += h + nodeGap;
      return { ...item, y, h };
    });
  };

  const laidOutLeft = layoutColumn(leftItems, summary.poolMinor);
  const laidOutRight = layoutColumn(rightItems, summary.poolMinor);
  const midHeight = Math.max(
    40,
    laidOutRight.reduce((acc, item) => acc + item.h, 0),
    laidOutLeft.reduce((acc, item) => acc + item.h, 0),
  );
  const clampedMidHeight = Math.min(usableHeight, midHeight);
  const midY = topPad + Math.round((usableHeight - clampedMidHeight) / 2);

  const ribbonPath = (
    x0: number,
    y0Top: number,
    y0Bot: number,
    x1: number,
    y1Top: number,
    y1Bot: number,
  ): string => {
    const cx = Math.round((x0 + x1) / 2);
    return [
      `M ${x0} ${y0Top}`,
      `C ${cx} ${y0Top}, ${cx} ${y1Top}, ${x1} ${y1Top}`,
      `L ${x1} ${y1Bot}`,
      `C ${cx} ${y1Bot}, ${cx} ${y0Bot}, ${x0} ${y0Bot}`,
      "Z",
    ].join(" ");
  };

  let leftMidCursor = midY;
  const leftRibbons = laidOutLeft.map((node, idx) => {
    const sliceH =
      idx === laidOutLeft.length - 1
        ? midY + clampedMidHeight - leftMidCursor
        : Math.max(
            4,
            Math.round(
              (computeNormalizedWeight(node.minor, summary.poolMinor) / 10_000) *
                clampedMidHeight,
            ),
          );
    const y1Top = leftMidCursor;
    const y1Bot = Math.min(midY + clampedMidHeight, leftMidCursor + sliceH);
    leftMidCursor = y1Bot;
    return {
      id: `link-l-${node.id}`,
      color: node.color,
      d: ribbonPath(
        leftX + nodeWidth,
        node.y,
        node.y + node.h,
        midX,
        y1Top,
        y1Bot,
      ),
    };
  });

  let rightMidCursor = midY;
  const rightRibbons = laidOutRight.map((node, idx) => {
    const sliceH =
      idx === laidOutRight.length - 1
        ? midY + clampedMidHeight - rightMidCursor
        : Math.max(
            4,
            Math.round(
              (computeNormalizedWeight(node.minor, summary.poolMinor) / 10_000) *
                clampedMidHeight,
            ),
          );
    const y0Top = rightMidCursor;
    const y0Bot = Math.min(midY + clampedMidHeight, rightMidCursor + sliceH);
    rightMidCursor = y0Bot;
    return {
      id: `link-r-${node.id}`,
      color: node.color,
      d: ribbonPath(
        midX + nodeWidth,
        y0Top,
        y0Bot,
        rightX,
        node.y,
        node.y + node.h,
      ),
    };
  });

  const inflowsText = formatMoney(
    { minor: summary.totalInflowsMinor, currency: summary.currency },
    fmtLocale,
  );
  const outflowsText = formatMoney(
    { minor: summary.totalOutflowsMinor, currency: summary.currency },
    fmtLocale,
  );

  return (
    <Card
      data-testid="import-dryrun-sankey-card"
      className="border-[var(--tr-border-strong)] bg-[var(--tr-surface)]"
    >
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <GitBranch
              className="h-4 w-4 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <CardTitle className="text-base">
              {t("day0.firstPreview.title")}
            </CardTitle>
            <Badge variant="accent" data-testid="import-dryrun-badge">
              {t("day0.firstPreview.dryRunBadge")}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {summary.fromDay && summary.toDay ? (
              <Badge variant="outline" className="tr-mono text-[11px]">
                {t("day0.firstPreview.periodBadge", {
                  from: summary.fromDay,
                  to: summary.toDay,
                })}
              </Badge>
            ) : null}
            <Badge variant="default" className="tr-tabular text-[11px]">
              {t("day0.firstPreview.rowsIncluded", {
                count: summary.activeRowCount,
              })}
            </Badge>
          </div>
        </div>
        <CardDescription>{t("day0.firstPreview.description")}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        {/* Annual summary KPI strip */}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
            <p className="text-[11px] font-semibold text-[var(--tr-fg-muted)]">
              {t("day0.firstPreview.kpiInflows")}
            </p>
            <p
              data-testid="import-dryrun-inflows"
              className="tr-tabular mt-1 text-base font-bold text-[var(--tr-success)]"
            >
              +{inflowsText}
            </p>
          </div>
          <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
            <p className="text-[11px] font-semibold text-[var(--tr-fg-muted)]">
              {t("day0.firstPreview.kpiOutflows")}
            </p>
            <p
              data-testid="import-dryrun-outflows"
              className="tr-tabular mt-1 text-base font-bold text-[var(--tr-danger)]"
            >
              −{outflowsText}
            </p>
          </div>
          <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
            <p className="text-[11px] font-semibold text-[var(--tr-fg-muted)]">
              {summary.deficitMinor > 0n
                ? t("day0.firstPreview.kpiNetDeficit")
                : t("day0.firstPreview.kpiNetSavings")}
            </p>
            <p
              data-testid="import-dryrun-net"
              className={`tr-tabular mt-1 text-base font-bold ${
                summary.deficitMinor > 0n
                  ? "text-[var(--tr-warn)]"
                  : "text-[var(--tr-accent)]"
              }`}
            >
              {summary.deficitMinor > 0n ? "−" : "+"}
              {formatMoney(
                {
                  minor:
                    summary.deficitMinor > 0n
                      ? summary.deficitMinor
                      : summary.savingsMinor,
                  currency: summary.currency,
                },
                fmtLocale,
              )}
            </p>
          </div>
          <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
            <p className="text-[11px] font-semibold text-[var(--tr-fg-muted)]">
              {starterPackActive
                ? t("day0.firstPreview.kpiMerchants")
                : t("day0.firstPreview.kpiExpensesCount")}
            </p>
            <p
              data-testid="import-dryrun-merchants"
              className="tr-tabular mt-1 text-xs font-semibold leading-snug text-[var(--tr-fg)]"
            >
              {summary.eligibleExpenseCount > 0
                ? starterPackActive
                  ? t("day0.firstPreview.merchantMatchSummary", {
                      matched: summary.matchedMerchantCount,
                      eligible: summary.eligibleExpenseCount,
                      unmatched: summary.unmatchedMerchantCount,
                    })
                  : t("day0.firstPreview.expensesWithoutStarterPack", {
                      eligible: summary.eligibleExpenseCount,
                    })
                : t("day0.firstPreview.merchantNoExpenses")}
            </p>
          </div>
        </div>

        {/* Accessible responsive SVG First Sankey */}
        {summary.poolMinor > 0n ? (
          <div className="min-w-0 overflow-x-auto rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
            <svg
              viewBox={`0 0 ${svgWidth} ${svgHeight}`}
              role="img"
              aria-label={t("day0.firstPreview.sankeyAriaLabel", {
                from: summary.fromDay ?? "—",
                to: summary.toDay ?? "—",
                currency: summary.currency,
                inflows: inflowsText,
                outflows: outflowsText,
              })}
              data-testid="import-dryrun-sankey-svg"
              className="h-auto w-full min-w-[520px]"
            >
              {/* Ribbons */}
              {leftRibbons.map((r) => (
                <path
                  key={r.id}
                  d={r.d}
                  fill={r.color}
                  fillOpacity={0.26}
                />
              ))}
              {rightRibbons.map((r) => (
                <path
                  key={r.id}
                  d={r.d}
                  fill={r.color}
                  fillOpacity={0.28}
                />
              ))}

              {/* Left column nodes (Inflows / Deficit) */}
              {laidOutLeft.map((node) => {
                const formatted = formatMoney(
                  { minor: node.minor, currency: summary.currency },
                  fmtLocale,
                );
                return (
                  <g key={node.id}>
                    <title>{`${node.label}: ${formatted}`}</title>
                    <rect
                      x={leftX}
                      y={node.y}
                      width={nodeWidth}
                      height={node.h}
                      rx={3}
                      fill={node.color}
                    />
                    <text
                      x={leftX - 8}
                      y={node.y + node.h / 2 - 5}
                      textAnchor="end"
                      dominantBaseline="central"
                      fontSize={11}
                      fontWeight={600}
                      fill="var(--tr-fg)"
                    >
                      {truncateSankeyLabel(node.label, 24)}
                    </text>
                    <text
                      x={leftX - 8}
                      y={node.y + node.h / 2 + 8}
                      textAnchor="end"
                      dominantBaseline="central"
                      fontSize={10}
                      fill="var(--tr-fg-muted)"
                    >
                      {formatted}
                    </text>
                  </g>
                );
              })}

              {/* Center pool node */}
              <g>
                <rect
                  x={midX}
                  y={midY}
                  width={nodeWidth}
                  height={clampedMidHeight}
                  rx={3}
                  fill="var(--tr-accent)"
                />
                <text
                  x={midX + nodeWidth / 2}
                  y={Math.max(14, midY - 8)}
                  textAnchor="middle"
                  fontSize={11}
                  fontWeight={700}
                  fill="var(--tr-fg)"
                >
                  {t("day0.firstPreview.sankeyPoolLabel")}
                </text>
              </g>

              {/* Right column nodes (Top categories / Uncategorized / Savings) */}
              {laidOutRight.map((node) => {
                const formatted = formatMoney(
                  { minor: node.minor, currency: summary.currency },
                  fmtLocale,
                );
                return (
                  <g key={node.id}>
                    <title>{`${node.label}: ${formatted}`}</title>
                    <rect
                      x={rightX}
                      y={node.y}
                      width={nodeWidth}
                      height={node.h}
                      rx={3}
                      fill={node.color}
                    />
                    <text
                      x={rightX + nodeWidth + 8}
                      y={node.y + node.h / 2 - 5}
                      textAnchor="start"
                      dominantBaseline="central"
                      fontSize={11}
                      fontWeight={600}
                      fill="var(--tr-fg)"
                    >
                      {truncateSankeyLabel(node.label, 24)}
                    </text>
                    <text
                      x={rightX + nodeWidth + 8}
                      y={node.y + node.h / 2 + 8}
                      textAnchor="start"
                      dominantBaseline="central"
                      fontSize={10}
                      fill="var(--tr-fg-muted)"
                    >
                      {formatted}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        ) : (
          <p className="tr-muted text-xs">
            {t("day0.firstPreview.sankeyEmpty")}
          </p>
        )}

        {/* Accessible tabular breakdown (always readable without color or animation) */}
        <div className="min-w-0 overflow-x-auto rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
          <table
            data-testid="import-dryrun-sankey-table"
            className="w-full text-left text-xs"
          >
            <caption className="sr-only">
              {t("day0.firstPreview.tableCaption")}
            </caption>
            <thead className="bg-[var(--tr-surface-2)] text-[var(--tr-fg-muted)]">
              <tr>
                <th className="px-3 py-2 font-semibold">
                  {t("day0.firstPreview.colFlow")}
                </th>
                <th className="px-3 py-2 text-right font-semibold">
                  {t("day0.firstPreview.colCount")}
                </th>
                <th className="px-3 py-2 text-right font-semibold">
                  {t("day0.firstPreview.colAmount")}
                </th>
                <th className="px-3 py-2 text-right font-semibold">
                  {t("day0.firstPreview.colShare")}
                </th>
              </tr>
            </thead>
            <tbody>
              {summary.categories.map((cat) => (
                <tr
                  key={cat.categoryKey}
                  className="border-t border-[var(--tr-border)]"
                >
                  <td className="px-3 py-2 font-medium text-[var(--tr-fg)]">
                    {t(`day0.firstPreview.categories.${cat.categoryKey}`)}
                  </td>
                  <td className="tr-tabular px-3 py-2 text-right text-[var(--tr-fg-muted)]">
                    {cat.rowCount}
                  </td>
                  <td className="tr-tabular whitespace-nowrap px-3 py-2 text-right font-semibold">
                    −
                    {formatMoney(
                      { minor: cat.amountMinor, currency: summary.currency },
                      fmtLocale,
                    )}
                  </td>
                  <td className="tr-tabular whitespace-nowrap px-3 py-2 text-right text-[var(--tr-fg-muted)]">
                    {formatSharePercent(cat.shareBps, fmtLocale)}
                  </td>
                </tr>
              ))}
              {summary.savingsMinor > 0n ? (
                <tr className="border-t border-[var(--tr-border)] bg-[var(--tr-surface-2)]">
                  <td className="px-3 py-2 font-semibold text-[var(--tr-success)]">
                    {t("day0.firstPreview.sankeySavingsLabel")}
                  </td>
                  <td className="tr-tabular px-3 py-2 text-right text-[var(--tr-fg-muted)]">
                    —
                  </td>
                  <td className="tr-tabular whitespace-nowrap px-3 py-2 text-right font-semibold text-[var(--tr-success)]">
                    +
                    {formatMoney(
                      {
                        minor: summary.savingsMinor,
                        currency: summary.currency,
                      },
                      fmtLocale,
                    )}
                  </td>
                  <td className="tr-tabular whitespace-nowrap px-3 py-2 text-right text-[var(--tr-fg-muted)]">
                    {formatSharePercent(summary.savingsShareBps, fmtLocale)}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>

        {(summary.ownTransferCount > 0 ||
          summary.refundRowCount > 0 ||
          summary.technicalExcludedCount > 0) && (
          <p className="tr-muted text-xs">
            {t("day0.firstPreview.transfersExcludedNote", {
              count: summary.ownTransferCount,
              volume: formatMoney(
                {
                  minor: summary.ownTransferVolumeMinor,
                  currency: summary.currency,
                },
                fmtLocale,
              ),
              refunds: summary.refundRowCount,
              technical: summary.technicalExcludedCount,
            })}
          </p>
        )}

        {summary.excludedOtherCurrencyCount > 0 && (
          <p
            data-testid="import-dryrun-other-currency-note"
            className="text-xs text-[var(--tr-warn)]"
          >
            {t("day0.firstPreview.otherCurrencyExcludedNote", {
              count: summary.excludedOtherCurrencyCount,
              currencies: summary.otherCurrencies.join(", "),
              currency: summary.currency,
            })}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

export function Import({
  locale,
  view = "all",
  initialAccountId = null,
  initialFromDay = null,
  initialToDay = null,
  dataHealthEnabled = false,
  onOpenAccounts,
  onOpenTransactions,
  onOpenDataHealth,
  onNavigate,
}: ImportProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [confirmStatementPeriod, setConfirmStatementPeriod] =
    React.useState(false);
  const [statementFromDay, setStatementFromDay] = React.useState(
    initialFromDay ?? "",
  );
  const [statementToDay, setStatementToDay] = React.useState(() => {
    if (
      initialFromDay &&
      initialToDay &&
      /^\d{4}-\d{2}-\d{2}$/.test(initialToDay) &&
      initialFromDay < initialToDay
    ) {
      return addDaysIsoDay(initialToDay, -1);
    }
    return initialToDay ?? "";
  });
  const [statementClosingText, setStatementClosingText] = React.useState("");
  const [healthRefreshNonce, setHealthRefreshNonce] = React.useState(0);

  const [loadStatus, setLoadStatus] = React.useState<
    "loading" | "ready" | "error"
  >("loading");
  const [accounts, setAccounts] = React.useState<AccountItemDto[]>([]);
  const [templates, setTemplates] = React.useState<MappingTemplateDto[]>([]);
  const [parsers, setParsers] = React.useState<ImportParserInfoDto[]>([]);
  const [activeRulePackId, setActiveRulePackId] = React.useState<string | null>(
    null,
  );

  // Step 1: upload inputs
  const [accountId, setAccountId] = React.useState("");
  const [encoding, setEncoding] = React.useState<ImportEncoding>("auto");
  const [selectedTemplateId, setSelectedTemplateId] = React.useState(NO_COL);
  const [fileName, setFileName] = React.useState("");
  const [fileBase64, setFileBase64] = React.useState<string | null>(null);
  const [fileSizeBytes, setFileSizeBytes] = React.useState(0);
  const [isDragActive, setIsDragActive] = React.useState(false);
  const [advancedOpen, setAdvancedOpen] = React.useState(false);

  // Wizard state
  const [step, setStep] = React.useState<
    "upload" | "mapping" | "preview" | "done"
  >("upload");
  const [busy, setBusy] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [infoMessage, setInfoMessage] = React.useState<string | null>(null);

  // Step 2: custom mapper state
  const [needsMapping, setNeedsMapping] =
    React.useState<NeedsMappingResponse | null>(null);
  const [mapDelimiter, setMapDelimiter] = React.useState<CsvDelimiter>(";");
  const [mapHeaderRow, setMapHeaderRow] = React.useState("0");
  const [mapDateFormat, setMapDateFormat] = React.useState<DateFormat>("auto");
  const [mapAmountMode, setMapAmountMode] =
    React.useState<AmountMode>("signed");
  const [mapDecimalSep, setMapDecimalSep] =
    React.useState<DecimalSeparator>("auto");
  const [mapSignConv, setMapSignConv] =
    React.useState<SignConvention>("normal");
  const [colBooked, setColBooked] = React.useState("0");
  const [colOccurred, setColOccurred] = React.useState(NO_COL);
  const [colPayee, setColPayee] = React.useState(NO_COL);
  const [colTitle, setColTitle] = React.useState(NO_COL);
  const [colSourceId, setColSourceId] = React.useState(NO_COL);
  const [colCurrency, setColCurrency] = React.useState(NO_COL);
  const [colAmount, setColAmount] = React.useState("1");
  const [colDebit, setColDebit] = React.useState(NO_COL);
  const [colCredit, setColCredit] = React.useState(NO_COL);
  const [colDcIndicator, setColDcIndicator] = React.useState(NO_COL);
  const [mapDefaultCurrency, setMapDefaultCurrency] = React.useState("PLN");

  // Save template inline state
  const [templateName, setTemplateName] = React.useState("");
  const [templateVisibility, setTemplateVisibility] =
    React.useState<Visibility>(() => (view === "mine" ? "private" : "shared"));
  const [savingTemplate, setSavingTemplate] = React.useState(false);

  // Step 3: preview & commit state
  const [previewData, setPreviewData] =
    React.useState<PreviewReadyResponse | null>(null);
  const [resolutions, setResolutions] = React.useState<
    Record<string, "import" | "skip">
  >({});
  const [confirmedRestores, setConfirmedRestores] = React.useState<
    Record<string, boolean>
  >({});
  const [skipErrors, setSkipErrors] = React.useState(false);
  const [previewFilter, setPreviewFilter] = React.useState<
    "all" | "conflicts" | "errors"
  >("all");
  const [visibleRowLimit, setVisibleRowLimit] = React.useState(100);
  const [showAllErrors, setShowAllErrors] = React.useState(false);
  const [openingFlow, setOpeningFlow] = React.useState<
    OpeningAnchorFlowState<OpeningAnchorPayload>
  >(() => createInitialOpeningFlowState());
  const lastPreviewOptsRef = React.useRef<{
    readonly mapping?: MappingConfigDto;
    readonly delimiter?: CsvDelimiter;
  }>({});

  // Step 4: commit summary
  const [commitResult, setCommitResult] =
    React.useState<ImportCommitResponse | null>(null);

  // Concurrency & cancellation guards for async file reads and API requests
  const fileReadSeqRef = React.useRef(0);
  const requestGenRef = React.useRef(0);
  const activeAbortRef = React.useRef<AbortController | null>(null);

  const cancelActiveRequest = React.useCallback(() => {
    requestGenRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    setBusy(false);
  }, []);

  const [day0Ready, setDay0Ready] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    void ensureNamespacesLoaded(["day0"]).then(() => {
      if (active) setDay0Ready(true);
    });
    return () => {
      active = false;
      fileReadSeqRef.current += 1;
      requestGenRef.current += 1;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, []);

  const selectedAccount = React.useMemo(
    () => accounts.find((a) => a.id === accountId) ?? null,
    [accounts, accountId],
  );

  const mapApiError = React.useCallback(
    (statusCode: number, code?: string): string => {
      if (statusCode === 403) return t("import.errors.forbidden");
      if (statusCode === 413 || code === "IMPORT_FILE_TOO_LARGE") {
        return t("import.errors.fileTooLarge");
      }
      if (code === "UNSUPPORTED_PDF") return t("import.errors.unsupportedPdf");
      if (code === "LEGACY_XLS_UNSUPPORTED") {
        return t("import.errors.legacyXls");
      }
      if (code === "IMPORT_HAS_ROW_ERRORS") {
        return t("import.errors.hasRowErrors");
      }
      if (code === "IMPORT_BATCH_EXPIRED") {
        return t("import.errors.batchExpired");
      }
      if (code === "IMPORT_BATCH_COMMITTED") {
        return t("import.errors.batchCommitted");
      }
      if (code === "REVISION_CONFLICT") {
        return t("day0.opening.errors.revisionConflict", {
          defaultValue: t("import.errors.revisionConflict"),
        });
      }
      if (code === "ANCHOR_BEFORE_AFTER_FIRST") {
        return t("day0.opening.errors.beforeAfterFirst");
      }
      if (code === "OPENING_CHANGE_ACCEPTANCE_REQUIRED") {
        return t("day0.opening.errors.acceptanceRequired");
      }
      if (code === "IMPORT_HASH_MISMATCH") {
        return t("import.errors.hashMismatch");
      }
      if (code === "TEMPLATE_ALREADY_EXISTS") {
        return t("import.errors.templateExists");
      }
      if (code === "VOIDED_SOURCE_RESTORE_REQUIRED") {
        return t("day0.reimport.errors.restoreRequired");
      }
      if (
        code === "RESTORE_PROVENANCE_REQUIRED" ||
        code === "RESTORE_PROVENANCE_STALE" ||
        code === "RESTORE_NOT_VOIDED"
      ) {
        return t("day0.reimport.errors.provenanceRequired");
      }
      if (
        code === "RESTORE_AMOUNT_MISMATCH" ||
        code === "RESTORE_DATE_MISMATCH" ||
        code === "RESTORE_CURRENCY_MISMATCH" ||
        code === "RESTORE_FINGERPRINT_MISMATCH" ||
        code === "RESTORE_ACCOUNT_MISMATCH" ||
        code === "RESTORE_SOURCE_MISMATCH"
      ) {
        return t("day0.reimport.errors.mismatch");
      }
      if (
        code === "RESTORE_REVISION_MISMATCH" ||
        code === "RESTORE_CONCURRENT_CONFLICT"
      ) {
        return t("day0.reimport.errors.staleRevision");
      }
      if (code === "RESTORE_BLOCKED") {
        return t("day0.reimport.errors.blocked");
      }
      if (code === "OPENING_PREVIEW_MISMATCH") {
        return t("day0.reimport.errors.openingPreviewMismatch");
      }
      if (code === "RECONCILE_CONFLICT") {
        return t("import.errors.unresolvedConflicts");
      }
      if (code === "IMPORT_TOO_MANY_ROWS") {
        return t("import.errors.tooManyRows");
      }
      return t("import.errors.generic");
    },
    [t],
  );

  const loadInitialData = React.useCallback(async () => {
    const controller = new AbortController();
    activeAbortRef.current?.abort();
    activeAbortRef.current = controller;
    setLoadStatus("loading");
    setErrorMessage(null);
    setOpeningFlow(resetOpeningAnchorFlow());
    lastPreviewOptsRef.current = {};
    try {
      const scopeQs = new URLSearchParams({ view }).toString();
      const [accRes, tplRes, parserRes, prefRes] = await Promise.all([
        fetch(`/api/v1/accounts?${scopeQs}`, {
          credentials: "include",
          signal: controller.signal,
        }),
        fetch(`/api/v1/imports/templates?${scopeQs}`, {
          credentials: "include",
          signal: controller.signal,
        }),
        fetch("/api/v1/imports/parsers", {
          credentials: "include",
          signal: controller.signal,
        }),
        fetch("/api/v1/preferences", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }).catch(() => null),
      ]);
      if (controller.signal.aborted) return;
      if (!accRes.ok) {
        setLoadStatus("error");
        return;
      }
      const accJson = (await accRes.json()) as { accounts: AccountItemDto[] };
      if (controller.signal.aborted) return;
      const activeAccs = accJson.accounts.filter((a) => a.archivedAt === null);
      setAccounts(activeAccs);
      if (activeAccs.length > 0) {
        const preferredAcc =
          initialAccountId && activeAccs.find((a) => a.id === initialAccountId);
        setAccountId((prev) =>
          prev && activeAccs.some((a) => a.id === prev)
            ? prev
            : preferredAcc
              ? preferredAcc.id
              : activeAccs[0]!.id,
        );
        setMapDefaultCurrency(
          preferredAcc ? preferredAcc.currency : activeAccs[0]!.currency,
        );
      } else {
        setAccountId("");
      }

      if (tplRes.ok) {
        const tplJson = (await tplRes.json()) as {
          templates: MappingTemplateDto[];
        };
        if (controller.signal.aborted) return;
        setTemplates(tplJson.templates);
      }
      if (parserRes.ok) {
        const parserJson = (await parserRes.json()) as {
          parsers: ImportParserInfoDto[];
        };
        if (controller.signal.aborted) return;
        setParsers(parserJson.parsers);
      }
      if (prefRes?.ok) {
        const prefJson = (await prefRes.json().catch(() => null)) as {
          enabledModules?: readonly string[];
          availableRulePacks?: readonly { id: string; version: string }[];
        } | null;
        if (controller.signal.aborted) return;
        const matchedPack =
          prefJson?.enabledModules?.includes("country_packs") &&
          Array.isArray(prefJson.availableRulePacks)
            ? (prefJson.availableRulePacks[0]?.id ?? null)
            : null;
        setActiveRulePackId(matchedPack);
      } else {
        setActiveRulePackId(null);
      }

      setLoadStatus("ready");
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      setLoadStatus("error");
    }
  }, [view]);

  React.useEffect(() => {
    void loadInitialData();
  }, [loadInitialData]);

  React.useEffect(() => {
    if (selectedAccount) {
      setMapDefaultCurrency(selectedAccount.currency);
      setTemplateVisibility(selectedAccount.visibility);
    }
  }, [selectedAccount]);

  const resetOpeningState = React.useCallback(() => {
    setOpeningFlow(resetOpeningAnchorFlow());
    lastPreviewOptsRef.current = {};
  }, []);

  const clearSelectedFile = React.useCallback(() => {
    setFileName("");
    setFileBase64(null);
    setFileSizeBytes(0);
    setPreviewData(null);
    setNeedsMapping(null);
    resetOpeningState();
  }, [resetOpeningState]);

  const handleAccountChange = React.useCallback(
    (nextAccountId: string) => {
      cancelActiveRequest();
      setAccountId(nextAccountId);
      setPreviewData(null);
      setNeedsMapping(null);
      setErrorMessage(null);
      setInfoMessage(null);
      resetOpeningState();
    },
    [cancelActiveRequest, resetOpeningState],
  );

  const returnToUploadStep = React.useCallback(() => {
    cancelActiveRequest();
    setPreviewData(null);
    setNeedsMapping(null);
    setResolutions({});
    setConfirmedRestores({});
    setSkipErrors(false);
    setErrorMessage(null);
    resetOpeningState();
    setStep("upload");
  }, [cancelActiveRequest, resetOpeningState]);

  const processSelectedFile = async (file: File | null | undefined) => {
    const readSeq = ++fileReadSeqRef.current;
    setErrorMessage(null);
    setInfoMessage(null);
    if (!file) {
      clearSelectedFile();
      return;
    }
    if (file.size === 0) {
      clearSelectedFile();
      setErrorMessage(t("import.errors.emptyFile"));
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      clearSelectedFile();
      setErrorMessage(t("import.errors.fileTooLarge"));
      return;
    }
    // Clear previous file immediately so an in-flight/failing read never leaves stale data
    clearSelectedFile();
    try {
      const buffer = await file.arrayBuffer();
      if (readSeq !== fileReadSeqRef.current) {
        return;
      }
      const bytes = new Uint8Array(buffer);
      setFileBase64(bytesToBase64(bytes));
      setFileName(file.name);
      setFileSizeBytes(bytes.byteLength);
    } catch {
      if (readSeq !== fileReadSeqRef.current) {
        return;
      }
      clearSelectedFile();
      setErrorMessage(t("import.errors.readFailed"));
    }
  };

  const handleFileChange = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    await processSelectedFile(event.target.files?.[0]);
  };

  const handleDropzoneDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!isDragActive) setIsDragActive(true);
  };

  const handleDropzoneDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDragActive(false);
  };

  const handleDropzoneDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDragActive(false);
    const dropped = event.dataTransfer.files?.[0];
    if (dropped) {
      void processSelectedFile(dropped);
    }
  };

  const buildCurrentMappingConfig = (): MappingConfigDto | null => {
    const headerRowIndex = Number.parseInt(mapHeaderRow, 10);
    if (!Number.isInteger(headerRowIndex) || headerRowIndex < -1) {
      setErrorMessage(t("import.errors.invalidMapping"));
      return null;
    }
    const booked = parseOptionalCol(colBooked);
    if (booked === null) {
      setErrorMessage(t("import.errors.bookedColumnRequired"));
      return null;
    }
    const currencyCol = parseOptionalCol(colCurrency);
    const amountCol = parseOptionalCol(colAmount);
    const debitCol = parseOptionalCol(colDebit);
    const creditCol = parseOptionalCol(colCredit);
    const dcCol = parseOptionalCol(colDcIndicator);

    if (mapAmountMode === "signed" && amountCol === null) {
      setErrorMessage(t("import.errors.amountColumnRequired"));
      return null;
    }
    if (
      mapAmountMode === "debit_credit" &&
      (debitCol === null || creditCol === null)
    ) {
      setErrorMessage(t("import.errors.debitCreditColumnsRequired"));
      return null;
    }
    if (
      mapAmountMode === "dc_indicator" &&
      (amountCol === null || dcCol === null)
    ) {
      setErrorMessage(t("import.errors.dcColumnsRequired"));
      return null;
    }

    return {
      delimiter: mapDelimiter,
      headerRowIndex,
      columns: {
        booked,
        occurred: parseOptionalCol(colOccurred),
        payee: parseOptionalCol(colPayee),
        title: parseOptionalCol(colTitle),
        sourceId: parseOptionalCol(colSourceId),
        currency: currencyCol,
        amount:
          mapAmountMode === "signed" || mapAmountMode === "dc_indicator"
            ? amountCol
            : null,
        debit: mapAmountMode === "debit_credit" ? debitCol : null,
        credit: mapAmountMode === "debit_credit" ? creditCol : null,
        dcIndicator: mapAmountMode === "dc_indicator" ? dcCol : null,
      },
      amountMode: mapAmountMode,
      decimalSeparator: mapDecimalSep,
      ...(mapAmountMode === "signed" ? { signConvention: mapSignConv } : {}),
      dateFormat: mapDateFormat,
      ...(currencyCol === null ? { defaultCurrency: mapDefaultCurrency } : {}),
    };
  };

  const runPreviewRequest = async (opts?: {
    readonly mapping?: MappingConfigDto;
    readonly delimiter?: CsvDelimiter;
    readonly openingAnchor?: OpeningAnchorPayload | undefined;
    readonly hasExplicitAnchor?: boolean;
    readonly restoreRowIndices?: readonly number[];
    readonly preserveSelections?: {
      readonly confirmedRestores: Record<string, boolean>;
      readonly resolutions: Record<string, "import" | "skip">;
      readonly skipErrors: boolean;
      readonly keepAnchorDirty: boolean;
    };
  }) => {
    if (!accountId) {
      setErrorMessage(t("import.errors.accountRequired"));
      return;
    }
    if (!fileBase64) {
      setErrorMessage(t("import.errors.fileRequired"));
      return;
    }

    const effectiveMapping =
      opts?.mapping !== undefined
        ? opts.mapping
        : opts?.hasExplicitAnchor
          ? lastPreviewOptsRef.current.mapping
          : undefined;
    const effectiveDelimiter =
      opts?.delimiter !== undefined
        ? opts.delimiter
        : opts?.hasExplicitAnchor
          ? lastPreviewOptsRef.current.delimiter
          : undefined;
    const effectiveAnchor = opts?.hasExplicitAnchor
      ? opts.openingAnchor
      : undefined;

    if (!opts?.hasExplicitAnchor) {
      lastPreviewOptsRef.current = {
        ...(opts?.mapping ? { mapping: opts.mapping } : {}),
        ...(opts?.delimiter ? { delimiter: opts.delimiter } : {}),
      };
      setOpeningFlow(resetOpeningAnchorFlow());
    } else {
      setOpeningFlow((prev) => beginOpeningAnchorPreview(prev));
    }

    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    const gen = ++requestGenRef.current;

    setBusy(true);
    setErrorMessage(null);
    setInfoMessage(null);

    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      if (gen !== requestGenRef.current || controller.signal.aborted) {
        return;
      }
      const payload: Record<string, unknown> = {
        accountId,
        fileBase64,
        encoding,
      };
      if (effectiveMapping) {
        payload.mapping = effectiveMapping;
        if (effectiveMapping.delimiter) {
          payload.delimiter = effectiveMapping.delimiter;
        }
      } else if (effectiveDelimiter) {
        payload.delimiter = effectiveDelimiter;
      } else if (selectedTemplateId !== NO_COL) {
        payload.templateId = selectedTemplateId;
      }
      if (effectiveAnchor !== undefined) {
        payload.openingAnchor = effectiveAnchor;
      }
      if (opts?.restoreRowIndices && opts.restoreRowIndices.length > 0) {
        payload.restoreRowIndices = [...opts.restoreRowIndices];
      }

      const res = await fetch("/api/v1/imports/preview", {
        method: "POST",
        credentials: "include",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify(payload),
      });

      if (gen !== requestGenRef.current || controller.signal.aborted) {
        return;
      }

      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        if (gen !== requestGenRef.current || controller.signal.aborted) {
          return;
        }
        const mapped = mapApiError(res.status, errBody.code);
        if (opts?.hasExplicitAnchor) {
          setOpeningFlow((prev) => failOpeningAnchorPreview(prev, mapped));
        } else {
          setErrorMessage(mapped);
        }
        return;
      }

      const data = (await res.json()) as
        | NeedsMappingResponse
        | PreviewReadyResponse;

      if (gen !== requestGenRef.current || controller.signal.aborted) {
        return;
      }

      if (data.status === "needs_mapping") {
        const maxCols = Math.max(
          data.detectedColumns.length,
          ...data.sampleRows.map((r) => r.length),
          0,
        );
        setNeedsMapping(data);
        if (data.suggestedDelimiter) {
          setMapDelimiter(data.suggestedDelimiter);
        }
        // Reset ALL column selections cleanly whenever headers/columns change
        setColBooked(maxCols > 0 ? "0" : NO_COL);
        setColAmount(maxCols > 1 ? "1" : maxCols > 0 ? "0" : NO_COL);
        setColOccurred(NO_COL);
        setColPayee(NO_COL);
        setColTitle(NO_COL);
        setColSourceId(NO_COL);
        setColCurrency(NO_COL);
        setColDebit(NO_COL);
        setColCredit(NO_COL);
        setColDcIndicator(NO_COL);
        setOpeningFlow(resetOpeningAnchorFlow());
        setStep("mapping");
      } else {
        setPreviewData(data);
        if (opts?.preserveSelections) {
          const eligibleRowKeys = new Set(
            data.rows
              .filter(
                (r) =>
                  r.decision === "conflict" && r.voidedSource?.eligible === true,
              )
              .map((r) => String(r.rowIndex)),
          );
          const reconciledRestores: Record<string, boolean> = {};
          for (const [k, v] of Object.entries(
            opts.preserveSelections.confirmedRestores,
          )) {
            if (v === true && eligibleRowKeys.has(k)) {
              reconciledRestores[k] = true;
            }
          }
          setConfirmedRestores(reconciledRestores);
          setResolutions(opts.preserveSelections.resolutions);
          setSkipErrors(opts.preserveSelections.skipErrors);
          setOpeningFlow((prev) => {
            const succeeded = succeedOpeningAnchorPreview(prev, effectiveAnchor);
            return opts.preserveSelections?.keepAnchorDirty
              ? markOpeningAnchorDirty(succeeded)
              : succeeded;
          });
        } else {
          setResolutions({});
          setConfirmedRestores({});
          setSkipErrors(false);
      setConfirmStatementPeriod(false);
      setStatementClosingText("");
          setOpeningFlow((prev) =>
            succeedOpeningAnchorPreview(prev, effectiveAnchor),
          );
          setPreviewFilter("all");
          setVisibleRowLimit(100);
          setShowAllErrors(false);
          const suggested = data.suggestedStatementPeriod ?? null;
          setConfirmStatementPeriod(false);
          if (suggested) {
            setStatementFromDay(suggested.fromDay);
            setStatementToDay(suggested.toDay);
            if (suggested.closingMinor !== null) {
              const ccy =
                accounts.find((a) => a.id === accountId)?.currency ?? "PLN";
              try {
                setStatementClosingText(
                  formatMinorDecimal(BigInt(suggested.closingMinor), ccy),
                );
              } catch {
                setStatementClosingText("");
              }
            } else {
              setStatementClosingText("");
            }
          } else if (initialFromDay && initialToDay) {
            setStatementFromDay(initialFromDay);
            setStatementToDay(
              initialFromDay < initialToDay
                ? addDaysIsoDay(initialToDay, -1)
                : initialToDay,
            );
            setStatementClosingText("");
          } else {
            setStatementFromDay("");
            setStatementToDay("");
            setStatementClosingText("");
          }
        }
        setStep("preview");
      }
    } catch (err) {
      if (
        gen !== requestGenRef.current ||
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      const genericErr = t("import.errors.generic");
      if (opts?.hasExplicitAnchor) {
        setOpeningFlow((prev) => failOpeningAnchorPreview(prev, genericErr));
      } else {
        setErrorMessage(genericErr);
      }
    } finally {
      if (gen === requestGenRef.current) {
        activeAbortRef.current = null;
        setBusy(false);
      }
    }
  };

  const getSelectedRestoreRowIndices = (
    restoreMap: Record<string, boolean>,
  ): number[] =>
    Object.entries(restoreMap)
      .filter(([, checked]) => checked === true)
      .map(([k]) => Number(k))
      .filter((idx) => Number.isInteger(idx) && idx >= 0)
      .sort((a, b) => a - b);

  const applyRestoreSelection = (
    nextConfirmedRestores: Record<string, boolean>,
    nextResolutions: Record<string, "import" | "skip">,
  ) => {
    const prevIndices = getSelectedRestoreRowIndices(confirmedRestores);
    const nextIndices = getSelectedRestoreRowIndices(nextConfirmedRestores);
    const restoreSelectionChanged =
      prevIndices.length !== nextIndices.length ||
      prevIndices.some((val, idx) => val !== nextIndices[idx]);

    setConfirmedRestores(nextConfirmedRestores);
    setResolutions(nextResolutions);

    if (restoreSelectionChanged) {
      void runPreviewRequest({
        openingAnchor: openingFlow.appliedAnchor,
        hasExplicitAnchor: true,
        restoreRowIndices: nextIndices,
        preserveSelections: {
          confirmedRestores: nextConfirmedRestores,
          resolutions: nextResolutions,
          skipErrors,
          keepAnchorDirty: openingFlow.dirty,
        },
      });
    }
  };

  const handleSaveTemplate = async () => {
    const trimmed = templateName.trim();
    if (trimmed.length === 0) {
      setErrorMessage(t("import.errors.templateNameRequired"));
      return;
    }
    const config = buildCurrentMappingConfig();
    if (!config) return;

    setSavingTemplate(true);
    setErrorMessage(null);
    setInfoMessage(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/imports/templates", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("tpl-create"),
        },
        body: JSON.stringify({
          name: trimmed,
          format: needsMapping?.detectedFormat ?? "csv",
          config,
          visibility: templateVisibility,
        }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setErrorMessage(mapApiError(res.status, errBody.code));
        return;
      }
      const created = (await res.json()) as { template: MappingTemplateDto };
      setTemplates((prev) =>
        [...prev, created.template].sort((a, b) =>
          a.name.localeCompare(b.name),
        ),
      );
      setSelectedTemplateId(created.template.id);
      setTemplateName("");
      setInfoMessage(
        t("import.mapper.templateSaved", { name: created.template.name }),
      );
    } catch {
      setErrorMessage(t("import.errors.generic"));
    } finally {
      setSavingTemplate(false);
    }
  };

  const handleDeleteTemplate = async (id: string) => {
    setErrorMessage(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/imports/templates/${id}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("tpl-delete"),
        },
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        setErrorMessage(mapApiError(res.status, errBody.code));
        return;
      }
      setTemplates((prev) => prev.filter((item) => item.id !== id));
      if (selectedTemplateId === id) {
        setSelectedTemplateId(NO_COL);
      }
    } catch {
      setErrorMessage(t("import.errors.generic"));
    }
  };

  const handleCommit = async () => {
    if (
      !previewData ||
      !canSubmitWithOpeningFlow({
        state: openingFlow,
        busy,
        requiresAcceptance: previewData.opening.requiresAcceptance,
      })
    ) {
      return;
    }

    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    const gen = ++requestGenRef.current;

    setBusy(true);
    setErrorMessage(null);
    try {
      const csrfToken = await fetchCsrfToken(controller.signal);
      if (gen !== requestGenRef.current || controller.signal.aborted) {
        return;
      }
      const payload: Record<string, unknown> = {
        revision: previewData.batch.revision,
        inputHash: previewData.batch.inputHash,
        skipErrors,
        expectedAccountRevision: previewData.opening.accountRevision,
        expectedOpening: previewData.opening.proposed,
      };
      if (openingFlow.appliedAnchor !== undefined) {
        payload.openingAnchor = openingFlow.appliedAnchor;
      }
      if (previewData.opening.requiresAcceptance || openingFlow.accepted) {
        payload.acceptOpeningChange = openingFlow.accepted;
      }
      const restoresPayload = previewData.rows
        .filter(
          (r) =>
            r.decision === "conflict" &&
            r.voidedSource !== null &&
            r.voidedSource.eligible &&
            r.voidedSource.effectId !== null &&
            r.voidedSource.expectedRevision !== null &&
            confirmedRestores[String(r.rowIndex)] === true,
        )
        .map((r) => ({
          rowIndex: r.rowIndex,
          effectId: r.voidedSource!.effectId!,
          expectedRevision: r.voidedSource!.expectedRevision!,
        }));
      if (restoresPayload.length > 0) {
        payload.restores = restoresPayload;
      }
      const restoredIdxSet = new Set(
        restoresPayload.map((item) => String(item.rowIndex)),
      );
      const filteredResolutions: Record<string, "import" | "skip"> = {};
      for (const [k, v] of Object.entries(resolutions)) {
        if (!restoredIdxSet.has(k)) {
          filteredResolutions[k] = v;
        }
      }
      if (Object.keys(filteredResolutions).length > 0) {
        payload.resolutions = filteredResolutions;
      }
      if (confirmStatementPeriod) {
        if (
          !/^\d{4}-\d{2}-\d{2}$/.test(statementFromDay) ||
          !/^\d{4}-\d{2}-\d{2}$/.test(statementToDay) ||
          statementFromDay > statementToDay
        ) {
          setErrorMessage(t("import.errors.generic"));
          return;
        }
        let closingMinorStr: string | undefined;
        const trimmedClosing = statementClosingText.trim();
        if (trimmedClosing.length > 0) {
          const accCurrency =
            accounts.find((a) => a.id === accountId)?.currency ?? "PLN";
          try {
            const parsedClosing = parseStatementClosingMinor(
              trimmedClosing,
              accCurrency,
            );
            if (parsedClosing !== null) {
              closingMinorStr = parsedClosing.toString();
            }
          } catch {
            setErrorMessage(t("import.errors.generic"));
            return;
          }
        }
        payload.statementPeriod = {
          fromDay: statementFromDay,
          toDay: statementToDay,
          confirmed: true,
          ...(closingMinorStr !== undefined
            ? { closingMinor: closingMinorStr }
            : {}),
        };
      }

      const res = await fetch(
        `/api/v1/imports/${previewData.batch.id}/commit`,
        {
          method: "POST",
          credentials: "include",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("import-commit"),
          },
          body: JSON.stringify(payload),
        },
      );

      if (gen !== requestGenRef.current || controller.signal.aborted) {
        return;
      }

      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as {
          code?: string;
        };
        if (gen !== requestGenRef.current || controller.signal.aborted) {
          return;
        }
        setErrorMessage(mapApiError(res.status, errBody.code));
        return;
      }

      const committed = (await res.json()) as ImportCommitResponse;
      if (gen !== requestGenRef.current || controller.signal.aborted) {
        return;
      }
      setCommitResult(committed);
      setHealthRefreshNonce((n) => n + 1);
      setStep("done");
    } catch (err) {
      if (
        gen !== requestGenRef.current ||
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      setErrorMessage(t("import.errors.generic"));
    } finally {
      if (gen === requestGenRef.current) {
        activeAbortRef.current = null;
        setBusy(false);
      }
    }
  };

  const resetWizard = () => {
    fileReadSeqRef.current += 1;
    cancelActiveRequest();
    setStep("upload");
    setNeedsMapping(null);
    setPreviewData(null);
    setCommitResult(null);
    setResolutions({});
    setConfirmedRestores({});
    setSkipErrors(false);
    resetOpeningState();
    setPreviewFilter("all");
    setVisibleRowLimit(100);
    setShowAllErrors(false);
    setErrorMessage(null);
    setInfoMessage(null);
    clearSelectedFile();
  };

  const starterPackPreviewActive = activeRulePackId === "pl-merchants";

  const dryRunSummary = React.useMemo(() => {
    if (!previewData) return null;
    return buildDryRunImportSummary(previewData.rows, {
      currency: selectedAccount?.currency ?? previewData.opening.currency,
      includeStarterPackCategories: starterPackPreviewActive,
      resolutions,
      confirmedRestores,
    });
  }, [
    previewData,
    selectedAccount,
    starterPackPreviewActive,
    resolutions,
    confirmedRestores,
  ]);

  const conflictRows = React.useMemo(
    () =>
      previewData
        ? previewData.rows.filter((r) => r.decision === "conflict")
        : [],
    [previewData],
  );

  const voidedConflictRows = React.useMemo(
    () => conflictRows.filter((r) => r.voidedSource !== null),
    [conflictRows],
  );

  const restorableVoidedRows = React.useMemo(
    () =>
      voidedConflictRows.filter(
        (r) => r.voidedSource !== null && r.voidedSource.eligible,
      ),
    [voidedConflictRows],
  );

  const otherConflictRows = React.useMemo(
    () => conflictRows.filter((r) => r.voidedSource === null),
    [conflictRows],
  );

  const resolvedOtherConflictCount = React.useMemo(
    () =>
      otherConflictRows.filter(
        (r) => resolutions[String(r.rowIndex)] !== undefined,
      ).length,
    [otherConflictRows, resolutions],
  );

  const confirmedRestoredTxIdSet = React.useMemo(() => {
    const set = new Set<string>();
    for (const r of restorableVoidedRows) {
      if (confirmedRestores[String(r.rowIndex)] === true && r.voidedSource) {
        set.add(r.voidedSource.transactionId.toLowerCase());
      }
    }
    return set;
  }, [restorableVoidedRows, confirmedRestores]);

  const resolvedConflictCount = React.useMemo(
    () =>
      conflictRows.filter((r) => {
        const key = String(r.rowIndex);
        if (r.voidedSource !== null) {
          if (r.voidedSource.eligible) {
            return (
              confirmedRestores[key] === true || resolutions[key] === "skip"
            );
          }
          if (
            r.voidedSource.rejectionReason === "DUPLICATE_IN_BATCH" &&
            confirmedRestoredTxIdSet.has(
              r.voidedSource.transactionId.toLowerCase(),
            )
          ) {
            return true;
          }
          return resolutions[key] === "skip";
        }
        return resolutions[key] !== undefined;
      }).length,
    [conflictRows, confirmedRestores, confirmedRestoredTxIdSet, resolutions],
  );

  const filteredPreviewRows = React.useMemo(() => {
    if (!previewData) return [];
    if (previewFilter === "conflicts") {
      return previewData.rows.filter((r) => r.decision === "conflict");
    }
    if (previewFilter === "errors") {
      return previewData.rows.filter((r) => r.decision === "error");
    }
    return previewData.rows;
  }, [previewData, previewFilter]);

  const displayedPreviewRows = React.useMemo(() => {
    // Always display ALL conflict rows without truncation so every conflict is resolvable
    if (previewFilter === "conflicts") {
      return filteredPreviewRows;
    }
    return filteredPreviewRows.slice(0, visibleRowLimit);
  }, [filteredPreviewRows, previewFilter, visibleRowLimit]);

  const columnOptions = React.useMemo(() => {
    const cols = needsMapping?.detectedColumns ?? [];
    const maxLen = Math.max(
      cols.length,
      ...(needsMapping?.sampleRows.map((r) => r.length) ?? [0]),
    );
    return Array.from({ length: maxLen }, (_, idx) => ({
      value: String(idx),
      label: `#${idx} · ${cols[idx] ?? `Col ${idx + 1}`}`,
    }));
  }, [needsMapping]);

  const importSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (loadStatus !== "ready") return [];
    const sigs: TresoSignalId[] = [];
    if (step === "mapping" && needsMapping !== null) {
      sigs.push("import_no_mapping");
    }
    if (conflictRows.length > resolvedConflictCount) {
      sigs.push("import_conflicts_pending");
    }
    if (previewData?.rows.some((r) => r.decision === "error")) {
      sigs.push("import_invalid_rows");
    }
    if (accounts.some((a) => !a.archivedAt && a.openingState === "unknown")) {
      sigs.push("opening_balance_unknown");
    }
    return sigs;
  }, [
    loadStatus,
    step,
    needsMapping,
    conflictRows.length,
    resolvedConflictCount,
    previewData,
    accounts,
  ]);

  useTresoScreen({
    screenId: "import",
    subTab: step,
    realSignals: importSignals,
    entityHint: step,
    dataState:
      loadStatus === "loading"
        ? "loading"
        : loadStatus === "error"
          ? "error"
          : "ready",
  });

  useTresoFocusTarget("import.preview", () => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid="import-preview-step"], [data-testid="import-preview-button"], [data-testid="mapper-preview-button"], [data-testid="import-view"]',
    );
    focusDomElementSafely(el);
  });

  useTresoFocusTarget("import.mapping", () => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid="mapper-preview-button"], [data-testid="import-preview-button"]',
    );
    focusDomElementSafely(el);
  });

  useTresoFocusTarget("import.conflicts", () => {
    if (step === "preview") {
      setPreviewFilter("conflicts");
    }
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-testid="import-preview-step"], [data-testid="import-view"]',
      );
      focusDomElementSafely(el);
    }, 30);
  });

  if (loadStatus === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="import-loading-state"
        title={t("import.loadingTitle")}
        description={t("import.loadingDescription")}
      />
    );
  }

  if (loadStatus === "error") {
    return (
      <StatePanel
        state="error"
        testId="import-error-state"
        title={t("import.errorTitle")}
        description={t("import.errorDescription")}
        action={
          <Button
            variant="primary"
            size="sm"
            onClick={() => void loadInitialData()}
          >
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  if (accounts.length === 0) {
    return (
      <StatePanel
        state="empty"
        testId="import-no-accounts"
        title={t("import.noAccountsTitle")}
        description={t("import.noAccountsDescription")}
        action={
          <Button variant="primary" size="sm" onClick={onOpenAccounts}>
            {t("import.goToAccounts")}
          </Button>
        }
      />
    );
  }

  return (
    <div data-testid="import-view" className="mx-auto max-w-5xl space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="tr-heading text-xl font-bold tracking-tight sm:text-2xl">
              {t("import.title")}
            </h1>
            <ContextHelpButton
              target={{
                guideId: "csv-import",
                ...(step === "mapping"
                  ? { stepId: "mapping" }
                  : step === "preview"
                    ? { stepId: "preview" }
                    : {}),
              }}
              testId="import-help-btn"
            />
          </div>
          <p className="tr-muted mt-1 text-sm">{t("import.subtitle")}</p>
        </div>
        {step !== "upload" && (
          <Button variant="secondary" size="sm" onClick={resetWizard}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            {t("import.startOver")}
          </Button>
        )}
      </div>

      {/* Stepper indicator */}
      <ol
        aria-label={t("import.stepsLabel")}
        className="grid grid-cols-2 gap-2 sm:grid-cols-4"
      >
        {(["upload", "mapping", "preview", "done"] as const).map((s, idx) => {
          const isCurrent = step === s;
          return (
            <li
              key={s}
              className={`rounded-[var(--tr-radius-sm)] border px-3 py-2 text-xs font-semibold transition ${
                isCurrent
                  ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                  : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)]"
              }`}
            >
              <span className="tr-tabular mr-1.5">{idx + 1}.</span>
              {t(`import.steps.${s}`)}
            </li>
          );
        })}
      </ol>

      {errorMessage && (
        <div
          role="alert"
          data-testid="import-error-banner"
          className="flex items-start gap-2.5 rounded-[var(--tr-radius-md)] border border-rose-500/40 bg-rose-500/10 p-3.5 text-sm text-rose-700 dark:text-rose-300"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      )}

      {infoMessage && (
        <div
          role="status"
          data-testid="import-info-banner"
          className="flex items-start gap-2.5 rounded-[var(--tr-radius-md)] border border-[var(--tr-accent)]/40 bg-[var(--tr-accent-soft)] p-3.5 text-sm text-[var(--tr-accent-soft-fg)]"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{infoMessage}</span>
        </div>
      )}

      {/* STEP 1: Upload & Account selection */}
      {step === "upload" && (
        <div className="grid gap-4 lg:grid-cols-3">
          <Card className="lg:col-span-2">
            <CardHeader>
              <CardTitle>{t("import.upload.title")}</CardTitle>
              <CardDescription>{t("import.upload.description")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Target account & File Dropzone FIRST for fast mobile & desktop workflow */}
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold">
                  {t("import.upload.accountLabel")}
                </label>
                <Select value={accountId} onValueChange={handleAccountChange}>
                  <SelectTrigger data-testid="import-account-select">
                    <SelectValue
                      placeholder={t("import.upload.accountPlaceholder")}
                    />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {accounts.map((acc) => (
                        <SelectItem key={acc.id} value={acc.id}>
                          {acc.name} ({acc.currency})
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="import-file-input"
                  className="block text-xs font-semibold"
                >
                  {t("import.upload.fileLabel")}
                </label>
                <div
                  data-testid="import-dropzone"
                  onDragEnter={handleDropzoneDragOver}
                  onDragOver={handleDropzoneDragOver}
                  onDragLeave={handleDropzoneDragLeave}
                  onDrop={handleDropzoneDrop}
                  className={`rounded-[var(--tr-radius-md)] border border-dashed p-5 text-center transition ${
                    isDragActive
                      ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)]"
                      : "border-[var(--tr-border-strong)] bg-[var(--tr-surface-subtle)]"
                  }`}
                >
                  <Upload
                    className="mx-auto h-6 w-6 text-[var(--tr-fg-muted)]"
                    aria-hidden="true"
                  />
                  <p className="mt-2 text-sm font-medium">
                    {isDragActive
                      ? t("import.upload.dropActiveHint")
                      : fileName || t("import.upload.fileHint")}
                  </p>
                  {fileSizeBytes > 0 && (
                    <p className="tr-muted tr-tabular mt-0.5 text-xs">
                      {(fileSizeBytes / 1024).toFixed(1)} KiB
                    </p>
                  )}
                  <input
                    id="import-file-input"
                    data-testid="import-file-input"
                    type="file"
                    accept=".csv,.xlsx,.sta,.mt940,.xml,.ofx,.qfx,.txt"
                    onChange={(e) => void handleFileChange(e)}
                    className="mt-3 block w-full text-xs text-[var(--tr-fg-muted)] file:mr-3 file:rounded-[var(--tr-radius-sm)] file:border-0 file:bg-[var(--tr-accent-soft)] file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-[var(--tr-accent-soft-fg)]"
                  />
                  <p className="tr-muted mt-2 text-[11px]">
                    {t("import.upload.privacyNotice")}
                  </p>
                </div>
              </div>

              {/* Advanced encoding & template options tucked into a collapsible */}
              <Collapsible
                open={
                  advancedOpen ||
                  encoding !== "auto" ||
                  selectedTemplateId !== NO_COL
                }
                onOpenChange={setAdvancedOpen}
              >
                <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2">
                  <CollapsibleTrigger asChild>
                    <button
                      type="button"
                      data-testid="import-advanced-options-toggle"
                      className="flex w-full items-center justify-between gap-2 text-left text-xs font-semibold text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    >
                      <span>{t("import.upload.advancedOptions")}</span>
                      <ChevronDown
                        className={`h-4 w-4 transition-transform ${
                          advancedOpen ||
                          encoding !== "auto" ||
                          selectedTemplateId !== NO_COL
                            ? "rotate-180"
                            : ""
                        }`}
                        aria-hidden="true"
                      />
                    </button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="mt-3 grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label className="block text-xs font-semibold">
                        {t("import.upload.encodingLabel")}
                      </label>
                      <Select
                        value={encoding}
                        onValueChange={(val) =>
                          setEncoding(val as ImportEncoding)
                        }
                      >
                        <SelectTrigger data-testid="import-encoding-select">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="auto">
                              {t("import.upload.encodings.auto")}
                            </SelectItem>
                            <SelectItem value="utf-8">UTF-8</SelectItem>
                            <SelectItem value="windows-1250">
                              Windows-1250 (CP1250)
                            </SelectItem>
                            <SelectItem value="iso-8859-2">
                              ISO-8859-2
                            </SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-1.5">
                      <label className="block text-xs font-semibold">
                        {t("import.upload.templateLabel")}
                      </label>
                      <Select
                        value={selectedTemplateId}
                        onValueChange={setSelectedTemplateId}
                      >
                        <SelectTrigger data-testid="import-template-select">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value={NO_COL}>
                              {t("import.upload.templateAuto")}
                            </SelectItem>
                            {templates.map((tpl) => (
                              <SelectItem key={tpl.id} value={tpl.id}>
                                {tpl.name} ({tpl.format.toUpperCase()})
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                  </CollapsibleContent>
                </div>
              </Collapsible>

              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  variant="primary"
                  disabled={busy || !fileBase64 || !accountId}
                  onClick={() => void runPreviewRequest()}
                  data-testid="import-preview-button"
                >
                  <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
                  {busy
                    ? t("import.upload.previewing")
                    : t("import.upload.previewButton")}
                </Button>
              </div>
            </CardContent>
          </Card>

          <div className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">
                  {t("import.parsers.title")}
                </CardTitle>
                <CardDescription>
                  {t("import.parsers.description")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-2">
                {parsers.map((p) => (
                  <div
                    key={p.id}
                    className="flex items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-2.5 py-1.5 text-xs"
                  >
                    <span className="font-medium">{p.bankName}</span>
                    <Badge variant="default" className="text-[10px]">
                      {p.verifiedOnRealSample
                        ? t("import.parsers.verified")
                        : t("import.parsers.syntheticBadge")}
                    </Badge>
                  </div>
                ))}
              </CardContent>
            </Card>

            {templates.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">
                    {t("import.templates.title")}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-2">
                  {templates.map((tpl) => (
                    <div
                      key={tpl.id}
                      className="flex items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-2.5 py-1.5 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium">{tpl.name}</p>
                        <p className="tr-muted text-[10px]">
                          {tpl.format.toUpperCase()} ·{" "}
                          {t(`accounts.scopes.${tpl.visibility}`)}
                        </p>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={t("import.templates.delete")}
                        onClick={() => void handleDeleteTemplate(tpl.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  ))}
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      )}

      {/* STEP 2: Custom Column Mapper */}
      {step === "mapping" && needsMapping && (
        <Card data-testid="import-mapper-card">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
                <CardTitle>{t("import.mapper.title")}</CardTitle>
              </div>
              <Badge variant="accent">
                {needsMapping.detectedFormat.toUpperCase()}
              </Badge>
            </div>
            <CardDescription>{t("import.mapper.description")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            {/* Delimiter, Header row, Date format */}
            <div className="grid gap-3 sm:grid-cols-3">
              {needsMapping.detectedFormat === "csv" && (
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold">
                    {t("import.mapper.delimiterLabel")}
                  </label>
                  <div className="flex gap-2">
                    <Select
                      value={mapDelimiter}
                      onValueChange={(v) => setMapDelimiter(v as CsvDelimiter)}
                    >
                      <SelectTrigger data-testid="mapper-delimiter-select">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value=";">; ({t("import.mapper.semicolon")})</SelectItem>
                          <SelectItem value=",">, ({t("import.mapper.comma")})</SelectItem>
                          <SelectItem value={"\t"}>Tab (\t)</SelectItem>
                          <SelectItem value="|">| ({t("import.mapper.pipe")})</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void runPreviewRequest({ delimiter: mapDelimiter })
                      }
                    >
                      {t("import.mapper.applyDelimiter")}
                    </Button>
                  </div>
                </div>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="mapper-header-row"
                  className="block text-xs font-semibold"
                >
                  {t("import.mapper.headerRowLabel")}
                </label>
                <input
                  id="mapper-header-row"
                  type="number"
                  min={-1}
                  max={500}
                  value={mapHeaderRow}
                  onChange={(e) => setMapHeaderRow(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-semibold">
                  {t("import.mapper.dateFormatLabel")}
                </label>
                <Select
                  value={mapDateFormat}
                  onValueChange={(v) => setMapDateFormat(v as DateFormat)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="auto">Auto</SelectItem>
                      <SelectItem value="YYYY-MM-DD">YYYY-MM-DD</SelectItem>
                      <SelectItem value="DD.MM.YYYY">DD.MM.YYYY</SelectItem>
                      <SelectItem value="DD-MM-YYYY">DD-MM-YYYY</SelectItem>
                      <SelectItem value="DD/MM/YYYY">DD/MM/YYYY</SelectItem>
                      <SelectItem value="MM/DD/YYYY">MM/DD/YYYY</SelectItem>
                      <SelectItem value="YYYY/MM/DD">YYYY/MM/DD</SelectItem>
                      <SelectItem value="YYYYMMDD">YYYYMMDD</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* Amount mode & decimal / sign settings */}
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold">
                  {t("import.mapper.amountModeLabel")}
                </label>
                <Select
                  value={mapAmountMode}
                  onValueChange={(v) => setMapAmountMode(v as AmountMode)}
                >
                  <SelectTrigger data-testid="mapper-amount-mode-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="signed">
                        {t("import.mapper.amountModes.signed")}
                      </SelectItem>
                      <SelectItem value="debit_credit">
                        {t("import.mapper.amountModes.debit_credit")}
                      </SelectItem>
                      <SelectItem value="dc_indicator">
                        {t("import.mapper.amountModes.dc_indicator")}
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-semibold">
                  {t("import.mapper.decimalSepLabel")}
                </label>
                <Select
                  value={mapDecimalSep}
                  onValueChange={(v) => setMapDecimalSep(v as DecimalSeparator)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="auto">Auto</SelectItem>
                      <SelectItem value=",">, (1 234,56)</SelectItem>
                      <SelectItem value=".">. (1,234.56)</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              {mapAmountMode === "signed" && (
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold">
                    {t("import.mapper.signConvLabel")}
                  </label>
                  <Select
                    value={mapSignConv}
                    onValueChange={(v) => setMapSignConv(v as SignConvention)}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value="normal">
                          {t("import.mapper.signNormal")}
                        </SelectItem>
                        <SelectItem value="inverted">
                          {t("import.mapper.signInverted")}
                        </SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>

            {/* Column assignments */}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold">
                  {t("import.mapper.columns.booked")} *
                </label>
                <Select value={colBooked} onValueChange={setColBooked}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {columnOptions.map((c) => (
                        <SelectItem key={c.value} value={c.value}>
                          {c.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-semibold">
                  {t("import.mapper.columns.occurred")}
                </label>
                <Select value={colOccurred} onValueChange={setColOccurred}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={NO_COL}>
                        {t("import.mapper.none")}
                      </SelectItem>
                      {columnOptions.map((c) => (
                        <SelectItem key={c.value} value={c.value}>
                          {c.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-semibold">
                  {t("import.mapper.columns.payee")}
                </label>
                <Select value={colPayee} onValueChange={setColPayee}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={NO_COL}>
                        {t("import.mapper.none")}
                      </SelectItem>
                      {columnOptions.map((c) => (
                        <SelectItem key={c.value} value={c.value}>
                          {c.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-semibold">
                  {t("import.mapper.columns.title")}
                </label>
                <Select value={colTitle} onValueChange={setColTitle}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={NO_COL}>
                        {t("import.mapper.none")}
                      </SelectItem>
                      {columnOptions.map((c) => (
                        <SelectItem key={c.value} value={c.value}>
                          {c.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-semibold">
                  {t("import.mapper.columns.sourceId")}
                </label>
                <Select value={colSourceId} onValueChange={setColSourceId}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={NO_COL}>
                        {t("import.mapper.none")}
                      </SelectItem>
                      {columnOptions.map((c) => (
                        <SelectItem key={c.value} value={c.value}>
                          {c.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-semibold">
                  {t("import.mapper.columns.currency")}
                </label>
                <Select value={colCurrency} onValueChange={setColCurrency}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={NO_COL}>
                        {t("import.mapper.useDefaultCurrency", {
                          currency: mapDefaultCurrency,
                        })}
                      </SelectItem>
                      {columnOptions.map((c) => (
                        <SelectItem key={c.value} value={c.value}>
                          {c.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              {(mapAmountMode === "signed" ||
                mapAmountMode === "dc_indicator") && (
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold">
                    {t("import.mapper.columns.amount")} *
                  </label>
                  <Select value={colAmount} onValueChange={setColAmount}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {columnOptions.map((c) => (
                          <SelectItem key={c.value} value={c.value}>
                            {c.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              )}

              {mapAmountMode === "dc_indicator" && (
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold">
                    {t("import.mapper.columns.dcIndicator")} *
                  </label>
                  <Select
                    value={colDcIndicator}
                    onValueChange={setColDcIndicator}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value={NO_COL}>
                          {t("import.mapper.none")}
                        </SelectItem>
                        {columnOptions.map((c) => (
                          <SelectItem key={c.value} value={c.value}>
                            {c.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              )}

              {mapAmountMode === "debit_credit" && (
                <>
                  <div className="space-y-1.5">
                    <label className="block text-xs font-semibold">
                      {t("import.mapper.columns.debit")} *
                    </label>
                    <Select value={colDebit} onValueChange={setColDebit}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value={NO_COL}>
                            {t("import.mapper.none")}
                          </SelectItem>
                          {columnOptions.map((c) => (
                            <SelectItem key={c.value} value={c.value}>
                              {c.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1.5">
                    <label className="block text-xs font-semibold">
                      {t("import.mapper.columns.credit")} *
                    </label>
                    <Select value={colCredit} onValueChange={setColCredit}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value={NO_COL}>
                            {t("import.mapper.none")}
                          </SelectItem>
                          {columnOptions.map((c) => (
                            <SelectItem key={c.value} value={c.value}>
                              {c.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                </>
              )}
            </div>

            {/* Raw sample table */}
            <div className="space-y-1.5">
              <p className="text-xs font-semibold">
                {t("import.mapper.sampleTitle")}
              </p>
              <div className="overflow-x-auto rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[var(--tr-surface-subtle)] text-[var(--tr-fg-muted)]">
                    <tr>
                      <th className="px-2.5 py-2 font-semibold">#</th>
                      {columnOptions.map((c) => (
                        <th
                          key={c.value}
                          className="whitespace-nowrap px-2.5 py-2 font-semibold"
                        >
                          {c.label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {needsMapping.sampleRows.slice(0, 8).map((row, rIdx) => (
                      <tr
                        key={rIdx}
                        className="border-t border-[var(--tr-border)]"
                      >
                        <td className="tr-tabular tr-muted px-2.5 py-1.5">
                          {rIdx}
                        </td>
                        {columnOptions.map((c, cIdx) => (
                          <td
                            key={c.value}
                            className="max-w-[180px] truncate px-2.5 py-1.5"
                          >
                            {row[cIdx] ?? ""}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Save template per scope */}
            <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-4">
              <p className="text-xs font-semibold">
                {t("import.mapper.saveTemplateTitle")}
              </p>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={templateName}
                  onChange={(e) => setTemplateName(e.target.value)}
                  placeholder={t("import.mapper.templateNamePlaceholder")}
                  data-testid="mapper-template-name-input"
                  className={`${INPUT_CLASS} max-w-xs`}
                />
                <Select
                  value={templateVisibility}
                  onValueChange={(v) => setTemplateVisibility(v as Visibility)}
                >
                  <SelectTrigger className="w-36">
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
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={savingTemplate}
                  onClick={() => void handleSaveTemplate()}
                  data-testid="mapper-save-template-button"
                >
                  <Save className="h-3.5 w-3.5" aria-hidden="true" />
                  {savingTemplate
                    ? t("common.saving")
                    : t("import.mapper.saveTemplateButton")}
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="secondary"
                onClick={returnToUploadStep}
              >
                {t("common.cancel")}
              </Button>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => {
                  const config = buildCurrentMappingConfig();
                  if (config) {
                    void runPreviewRequest({ mapping: config });
                  }
                }}
                data-testid="mapper-preview-button"
              >
                {busy
                  ? t("import.upload.previewing")
                  : t("import.mapper.previewWithMapping")}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* STEP 3: Preview rows, errors, sums, and atomic commit */}
      {step === "preview" && previewData && (
        <div data-testid="import-preview-step" className="space-y-4">
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>{t("import.preview.title")}</CardTitle>
                <div className="flex flex-wrap items-center gap-2">
                  {previewData.parserMeta && (
                    <Badge variant="accent">
                      {previewData.parserMeta.bankName} ·{" "}
                      {previewData.parserMeta.exportVersion}
                    </Badge>
                  )}
                  {previewData.parserMeta &&
                    !previewData.parserMeta.verifiedOnRealSample && (
                      <Badge variant="default">
                        {t("import.parsers.syntheticBadge")}
                      </Badge>
                    )}
                </div>
              </div>
              <CardDescription>
                {t("import.preview.description")}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Summary metrics & currency sums */}
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                  <p className="tr-muted text-[11px] font-medium">
                    {t("import.preview.toImport")}
                  </p>
                  <p className="tr-tabular mt-0.5 text-lg font-bold">
                    {previewData.summary.importCount}
                  </p>
                </div>
                <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                  <p className="tr-muted text-[11px] font-medium">
                    {t("import.preview.duplicates")}
                  </p>
                  <p className="tr-tabular mt-0.5 text-lg font-bold">
                    {previewData.summary.duplicateCount}
                  </p>
                </div>
                <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                  <p className="tr-muted text-[11px] font-medium">
                    {t("import.preview.conflicts")}
                  </p>
                  <p className="tr-tabular mt-0.5 text-lg font-bold">
                    {previewData.summary.conflictCount}
                  </p>
                </div>
                <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                  <p className="tr-muted text-[11px] font-medium">
                    {t("import.preview.rowErrors")}
                  </p>
                  <p className="tr-tabular mt-0.5 text-lg font-bold">
                    {previewData.summary.errorCount}
                  </p>
                </div>
                <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                  <p className="tr-muted text-[11px] font-medium">
                    {t("import.preview.sumsLabel")}
                  </p>
                  <div className="mt-0.5 space-y-0.5">
                    {Object.entries(previewData.summary.sumsByCurrency).map(
                      ([ccy, sumStr]) => (
                        <MoneyAmount
                          key={ccy}
                          as="p"
                          testId={`import-sum-${ccy}`}
                          className="tr-tabular text-sm font-bold"
                        >
                          {formatMoney(
                            { minor: BigInt(sumStr), currency: ccy },
                            fmtLocale,
                          )}
                        </MoneyAmount>
                      ),
                    )}
                  </div>
                </div>
              </div>

              {/* Batch integrity metadata */}
              <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--tr-fg-muted)]">
                <span className="tr-mono">
                  SHA-256: {previewData.batch.inputHash.slice(0, 16)}…
                </span>
                <span className="inline-flex items-center gap-1">
                  <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                  {t("import.preview.expiresAt", {
                    time: new Date(
                      previewData.batch.expiresAt,
                    ).toLocaleTimeString(fmtLocale),
                  })}
                </span>
                <span className="tr-tabular">
                  rev #{previewData.batch.revision}
                </span>
              </div>

              {/* Dry-run First Sankey & Annual Summary (zero DB writes prior to Commit) */}
              {day0Ready && dryRunSummary ? (
                <DryRunFirstSankeyCard
                  summary={dryRunSummary}
                  fmtLocale={fmtLocale}
                  starterPackActive={starterPackPreviewActive}
                />
              ) : null}

              {/* Per-row errors panel */}
              {previewData.rowErrors.length > 0 && (
                <div
                  data-testid="import-row-errors-panel"
                  className="space-y-3 rounded-[var(--tr-radius-md)] border border-amber-500/40 bg-amber-500/10 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-sm font-semibold text-amber-800 dark:text-amber-300">
                      <ShieldAlert className="h-4 w-4" aria-hidden="true" />
                      {t("import.preview.errorsPanelTitle", {
                        count: previewData.rowErrors.length,
                      })}
                    </div>
                    <label className="flex items-center gap-2 text-xs font-medium">
                      <Switch
                        checked={skipErrors}
                        onCheckedChange={setSkipErrors}
                        data-testid="import-skip-errors-switch"
                      />
                      {t("import.preview.skipErrorsToggle")}
                    </label>
                  </div>
                  <ul className="space-y-1 text-xs">
                    {(showAllErrors
                      ? previewData.rowErrors
                      : previewData.rowErrors.slice(0, 20)
                    ).map((err) => (
                      <li key={`${err.rowIndex}-${err.code}`}>
                        <span className="tr-tabular font-semibold">
                          #{err.rowIndex + 1} ({err.code}):
                        </span>{" "}
                        {err.message}
                      </li>
                    ))}
                  </ul>
                  {previewData.rowErrors.length > 20 && !showAllErrors && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-500/30 pt-2 text-xs">
                      <span className="tr-tabular font-medium text-amber-800 dark:text-amber-300">
                        {t("import.preview.moreErrors", {
                          count: previewData.rowErrors.length - 20,
                        })}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setShowAllErrors(true)}
                      >
                        {t("import.preview.showAllErrors")}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* Controlled voided-source restoration panel (explicit opt-in; unchecked by default) */}
              {voidedConflictRows.length > 0 && (
                <div
                  data-testid="import-voided-restore-panel"
                  className="space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-warning)] bg-[var(--tr-surface-subtle)] p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 text-sm font-semibold">
                        <RotateCcw
                          className="h-4 w-4 text-[var(--tr-warning)]"
                          aria-hidden="true"
                        />
                        <span>
                          {t("day0.reimport.title", {
                            count: voidedConflictRows.length,
                          })}
                        </span>
                      </div>
                      <p className="tr-muted text-xs">
                        {t("day0.reimport.description")}
                      </p>
                    </div>
                    {restorableVoidedRows.length > 1 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={busy}
                          data-testid="restore-voided-confirm-all"
                          onClick={() => {
                            const nextRestores: Record<string, boolean> = {
                              ...confirmedRestores,
                            };
                            const nextResolutions = { ...resolutions };
                            for (const row of restorableVoidedRows) {
                              const key = String(row.rowIndex);
                              nextRestores[key] = true;
                              delete nextResolutions[key];
                            }
                            applyRestoreSelection(nextRestores, nextResolutions);
                          }}
                        >
                          {t("day0.reimport.confirmAllButton", {
                            count: restorableVoidedRows.length,
                          })}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          data-testid="restore-voided-clear-all"
                          onClick={() => applyRestoreSelection({}, resolutions)}
                        >
                          {t("day0.reimport.clearAllButton")}
                        </Button>
                      </div>
                    )}
                  </div>

                  <div className="space-y-2.5">
                    {voidedConflictRows.map((row) => {
                      const vs = row.voidedSource!;
                      const key = String(row.rowIndex);
                      const isRestoreChecked = confirmedRestores[key] === true;
                      const isSkipped = resolutions[key] === "skip";
                      return (
                        <div
                          key={`voided-${row.rowIndex}`}
                          data-testid={`voided-source-row-${row.rowIndex}`}
                          className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 text-xs"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <p className="truncate font-medium">
                                <span className="tr-tabular tr-muted mr-1.5">
                                  #{row.rowIndex + 1}
                                </span>
                                {row.bookedOn ?? "—"} ·{" "}
                                {row.payee || row.title || "—"}
                              </p>
                              <p className="tr-muted tr-tabular text-[11px]">
                                {vs.sourceId}
                                {row.amountMinor !== null &&
                                row.currency !== null
                                  ? ` · ${formatMoney(
                                      {
                                        minor: BigInt(row.amountMinor),
                                        currency: row.currency,
                                      },
                                      fmtLocale,
                                    )}`
                                  : ""}
                              </p>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge
                                variant={vs.eligible ? "accent" : "warn"}
                                className="text-[10px]"
                              >
                                {vs.eligible
                                  ? t("day0.reimport.eligibleBadge")
                                  : t("day0.reimport.blockedBadge")}
                              </Badge>
                              {isRestoreChecked && (
                                <Badge variant="accent" className="text-[10px]">
                                  {t("day0.reimport.restoringBadge")}
                                </Badge>
                              )}
                              {isSkipped && (
                                <Badge variant="default" className="text-[10px]">
                                  {t("day0.reimport.skippedBadge")}
                                </Badge>
                              )}
                            </div>
                          </div>

                          {vs.eligible && vs.expectedRevision ? (
                            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tr-border)] pt-2">
                              <label className="flex flex-1 cursor-pointer items-start gap-2 text-xs">
                                <input
                                  type="checkbox"
                                  checked={isRestoreChecked}
                                  disabled={busy}
                                  data-testid={`restore-voided-checkbox-${row.rowIndex}`}
                                  onChange={(e) => {
                                    const checked = e.target.checked;
                                    const nextRestores = {
                                      ...confirmedRestores,
                                      [key]: checked,
                                    };
                                    let nextResolutions = resolutions;
                                    if (checked && key in resolutions) {
                                      nextResolutions = { ...resolutions };
                                      delete nextResolutions[key];
                                    }
                                    applyRestoreSelection(
                                      nextRestores,
                                      nextResolutions,
                                    );
                                  }}
                                  className="mt-0.5 h-4 w-4 accent-[var(--tr-accent)]"
                                />
                                <span>
                                  {t("day0.reimport.confirmRowLabel", {
                                    txRef: `#${row.rowIndex + 1}`,
                                    sourceId: vs.sourceId,
                                    revision: vs.expectedRevision,
                                  })}
                                </span>
                              </label>
                              <Button
                                variant={isSkipped ? "primary" : "secondary"}
                                size="sm"
                                disabled={busy}
                                data-testid={`restore-voided-skip-${row.rowIndex}`}
                                onClick={() => {
                                  applyRestoreSelection(
                                    {
                                      ...confirmedRestores,
                                      [key]: false,
                                    },
                                    {
                                      ...resolutions,
                                      [key]: "skip",
                                    },
                                  );
                                }}
                              >
                                {t("day0.reimport.skipRowButton")}
                              </Button>
                            </div>
                          ) : (
                            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tr-border)] pt-2">
                              <p className="text-[11px] text-[var(--tr-danger)]">
                                {vs.rejectionReason
                                  ? t(
                                      `day0.reimport.reasons.${vs.rejectionReason}`,
                                      {
                                        defaultValue: presentIssue(
                                          vs.rejectionReason,
                                          t,
                                        ).title,
                                      },
                                    )
                                  : t(
                                      "day0.reimport.reasons.MANUAL_VOID_NOT_PROVEN",
                                    )}
                              </p>
                              <Button
                                variant={isSkipped ? "primary" : "secondary"}
                                size="sm"
                                disabled={busy}
                                data-testid={`restore-voided-skip-${row.rowIndex}`}
                                onClick={() =>
                                  setResolutions((prev) => ({
                                    ...prev,
                                    [key]: "skip",
                                  }))
                                }
                              >
                                {t("day0.reimport.skipRowButton")}
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Pinned conflicts resolution panel — ALWAYS lists ALL non-voided conflicts regardless of rowIndex */}
              {otherConflictRows.length > 0 && (
                <div
                  data-testid="import-conflicts-panel"
                  className="space-y-3 rounded-[var(--tr-radius-md)] border border-rose-500/40 bg-rose-500/10 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-sm font-semibold text-rose-800 dark:text-rose-300">
                      <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                      {t("import.preview.conflictsPanelTitle", {
                        count: otherConflictRows.length,
                      })}
                    </div>
                    <Badge variant="default" className="tr-tabular text-[11px]">
                      {t("import.preview.conflictsResolvedProgress", {
                        resolved: resolvedOtherConflictCount,
                        total: otherConflictRows.length,
                      })}
                    </Badge>
                  </div>
                  <div className="space-y-2">
                    {otherConflictRows.map((row) => (
                      <div
                        key={`conflict-${row.rowIndex}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium">
                            <span className="tr-tabular tr-muted mr-1.5">
                              #{row.rowIndex + 1}
                            </span>
                            {row.bookedOn ?? "—"} · {row.payee || row.title || "—"}
                          </p>
                          <p className="tr-muted text-[11px]">
                            {row.reason ?? row.errorCode ?? "CONFLICT"}
                            {row.amountMinor !== null && row.currency !== null
                              ? ` · ${formatMoney(
                                  {
                                    minor: BigInt(row.amountMinor),
                                    currency: row.currency,
                                  },
                                  fmtLocale,
                                )}`
                              : ""}
                          </p>
                        </div>
                        <Select
                          value={resolutions[String(row.rowIndex)] ?? ""}
                          onValueChange={(v) =>
                            setResolutions((prev) => ({
                              ...prev,
                              [String(row.rowIndex)]: v as "import" | "skip",
                            }))
                          }
                        >
                          <SelectTrigger
                            className="h-7 w-32 text-[11px]"
                            data-testid={`conflict-resolve-${row.rowIndex}`}
                          >
                            <SelectValue
                              placeholder={t("import.preview.resolve")}
                            />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              <SelectItem value="skip">
                                {t("import.decisions.skip")}
                              </SelectItem>
                              <SelectItem value="import">
                                {t("import.decisions.import")}
                              </SelectItem>
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Preview filter controls */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    variant={previewFilter === "all" ? "primary" : "secondary"}
                    size="sm"
                    onClick={() => setPreviewFilter("all")}
                  >
                    {t("import.preview.filterAll", {
                      count: previewData.rows.length,
                    })}
                  </Button>
                  {conflictRows.length > 0 && (
                    <Button
                      variant={
                        previewFilter === "conflicts" ? "primary" : "secondary"
                      }
                      size="sm"
                      onClick={() => setPreviewFilter("conflicts")}
                    >
                      {t("import.preview.filterConflicts", {
                        count: conflictRows.length,
                      })}
                    </Button>
                  )}
                  {previewData.rowErrors.length > 0 && (
                    <Button
                      variant={
                        previewFilter === "errors" ? "primary" : "secondary"
                      }
                      size="sm"
                      onClick={() => setPreviewFilter("errors")}
                    >
                      {t("import.preview.filterErrors", {
                        count: previewData.rowErrors.length,
                      })}
                    </Button>
                  )}
                </div>
                {filteredPreviewRows.length > displayedPreviewRows.length && (
                  <span
                    data-testid="import-rows-truncation-notice"
                    className="tr-muted tr-tabular text-xs"
                  >
                    {t("import.preview.showingRows", {
                      shown: displayedPreviewRows.length,
                      total: filteredPreviewRows.length,
                      remaining:
                        filteredPreviewRows.length - displayedPreviewRows.length,
                    })}
                  </span>
                )}
              </div>

              {/* Preview rows table */}
              <div className="overflow-x-auto rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[var(--tr-surface-subtle)] text-[var(--tr-fg-muted)]">
                    <tr>
                      <th className="px-3 py-2 font-semibold">#</th>
                      <th className="px-3 py-2 font-semibold">
                        {t("import.preview.colStatus")}
                      </th>
                      <th className="px-3 py-2 font-semibold">
                        {t("import.preview.colDate")}
                      </th>
                      <th className="px-3 py-2 font-semibold">
                        {t("import.preview.colDetails")}
                      </th>
                      <th className="px-3 py-2 text-right font-semibold">
                        {t("import.preview.colAmount")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayedPreviewRows.map((row) => (
                      <tr
                        key={row.rowIndex}
                        className="border-t border-[var(--tr-border)]"
                      >
                        <td className="tr-tabular tr-muted px-3 py-2">
                          {row.rowIndex + 1}
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge
                              variant={
                                row.decision === "import" ? "accent" : "default"
                              }
                              className="text-[10px]"
                            >
                              {t(`import.decisions.${row.decision}`)}
                            </Badge>
                            {row.decision === "conflict" &&
                              row.voidedSource === null && (
                                <Select
                                  value={resolutions[String(row.rowIndex)] ?? ""}
                                  onValueChange={(v) =>
                                    setResolutions((prev) => ({
                                      ...prev,
                                      [String(row.rowIndex)]: v as
                                        | "import"
                                        | "skip",
                                    }))
                                  }
                                >
                                  <SelectTrigger className="h-7 w-28 text-[11px]">
                                    <SelectValue
                                      placeholder={t("import.preview.resolve")}
                                    />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectGroup>
                                      <SelectItem value="skip">
                                        {t("import.decisions.skip")}
                                      </SelectItem>
                                      <SelectItem value="import">
                                        {t("import.decisions.import")}
                                      </SelectItem>
                                    </SelectGroup>
                                  </SelectContent>
                                </Select>
                              )}
                            {row.decision === "conflict" &&
                              row.voidedSource !== null && (
                                <Badge
                                  variant={
                                    confirmedRestores[String(row.rowIndex)]
                                      ? "accent"
                                      : row.voidedSource.eligible
                                        ? "default"
                                        : "warn"
                                  }
                                  className="text-[10px]"
                                >
                                  {confirmedRestores[String(row.rowIndex)]
                                    ? t("day0.reimport.restoringBadge")
                                    : resolutions[String(row.rowIndex)] ===
                                        "skip"
                                      ? t("day0.reimport.skippedBadge")
                                      : row.voidedSource.eligible
                                        ? t("day0.reimport.eligibleBadge")
                                        : t("day0.reimport.blockedBadge")}
                                </Badge>
                              )}
                          </div>
                        </td>
                        <td className="tr-tabular whitespace-nowrap px-3 py-2">
                          {row.bookedOn ?? "—"}
                        </td>
                        <td className="max-w-xs px-3 py-2">
                          <p className="truncate font-medium">
                            {row.payee || row.title || "—"}
                          </p>
                          {row.payee && row.title && (
                            <p className="tr-muted truncate text-[11px]">
                              {row.title}
                            </p>
                          )}
                          {row.errorCode && (
                            <p className="text-[11px] text-rose-600 dark:text-rose-400">
                              {row.errorCode}
                            </p>
                          )}
                        </td>
                        <td className="tr-tabular whitespace-nowrap px-3 py-2 text-right font-semibold">
                          {row.amountMinor !== null && row.currency !== null ? (
                            <MoneyAmount testId={`import-row-amount-${row.rowIndex}`}>
                              {formatMoney(
                                {
                                  minor: BigInt(row.amountMinor),
                                  currency: row.currency,
                                },
                                fmtLocale,
                              )}
                            </MoneyAmount>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {filteredPreviewRows.length > displayedPreviewRows.length && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="tr-muted tr-tabular">
                    {t("import.preview.showingRows", {
                      shown: displayedPreviewRows.length,
                      total: filteredPreviewRows.length,
                      remaining:
                        filteredPreviewRows.length - displayedPreviewRows.length,
                    })}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setVisibleRowLimit((prev) => prev + 100)}
                  >
                    {t("import.preview.showMoreRows", {
                      count: Math.min(
                        100,
                        filteredPreviewRows.length - displayedPreviewRows.length,
                      ),
                    })}
                  </Button>
                </div>
              )}

              <React.Suspense fallback={null}>
                <OpeningBalance
                  context="import"
                  currency={previewData.opening.currency}
                  locale={locale}
                  preview={previewData.opening}
                  allowKeep
                  busy={busy}
                  isDirty={openingFlow.dirty || openingFlow.failed}
                  accepted={openingFlow.accepted}
                  externalError={openingFlow.error}
                  onAcceptedChange={(nextAccepted) =>
                    setOpeningFlow((prev) =>
                      setOpeningAnchorAccepted(prev, nextAccepted),
                    )
                  }
                  onDirtyChange={() => {
                    cancelActiveRequest();
                    setOpeningFlow((prev) => markOpeningAnchorDirty(prev));
                  }}
                  onApplyAnchor={(nextAnchor) =>
                    runPreviewRequest({
                      openingAnchor: nextAnchor,
                      hasExplicitAnchor: true,
                      restoreRowIndices:
                        getSelectedRestoreRowIndices(confirmedRestores),
                      preserveSelections: {
                        confirmedRestores,
                        resolutions,
                        skipErrors,
                        keepAnchorDirty: false,
                      },
                    })
                  }
                />
              </React.Suspense>

              {activeRulePackId ? (
                <React.Suspense fallback={null}>
                  <RulePack
                    context="import"
                    packId={activeRulePackId}
                    available
                    locale={locale}
                    view={view}
                    visibility={
                      selectedAccount?.visibility ??
                      (view === "mine" ? "private" : "shared")
                    }
                    batchId={previewData.batch.id}
                  />
                </React.Suspense>
              ) : null}

              <div
                className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5"
                data-testid="import-statement-period-panel"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <label
                        htmlFor="import-confirm-statement-period"
                        className="text-sm font-semibold text-[var(--tr-fg)]"
                      >
                        {t("dataHealth.statementPeriod.toggleLabel")}
                      </label>
                      {previewData.suggestedStatementPeriod ? (
                        <Badge variant="accent">
                          {t("dataHealth.statementPeriod.suggestedBadge")}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-xs text-[var(--tr-fg-muted)]">
                      {t("dataHealth.statementPeriod.toggleHint")}
                    </p>
                  </div>
                  <Switch
                    id="import-confirm-statement-period"
                    checked={confirmStatementPeriod}
                    onCheckedChange={setConfirmStatementPeriod}
                    data-testid="import-confirm-statement-period-switch"
                  />
                </div>

                {confirmStatementPeriod ? (
                  <div className="grid gap-3 sm:grid-cols-3">
                    <label className="flex flex-col gap-1 text-xs font-medium text-[var(--tr-fg-muted)]">
                      <span>{t("dataHealth.statementPeriod.fromDayLabel")}</span>
                      <input
                        type="date"
                        value={statementFromDay}
                        onChange={(e) => setStatementFromDay(e.target.value)}
                        className={INPUT_CLASS}
                        data-testid="import-statement-from-input"
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-xs font-medium text-[var(--tr-fg-muted)]">
                      <span>{t("dataHealth.statementPeriod.toDayLabel")}</span>
                      <input
                        type="date"
                        value={statementToDay}
                        onChange={(e) => setStatementToDay(e.target.value)}
                        className={INPUT_CLASS}
                        data-testid="import-statement-to-input"
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-xs font-medium text-[var(--tr-fg-muted)]">
                      <span>
                        {t("dataHealth.statementPeriod.closingBalanceLabel")}
                      </span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={statementClosingText}
                        onChange={(e) =>
                          setStatementClosingText(e.target.value)
                        }
                        placeholder={t(
                          "dataHealth.statementPeriod.closingBalancePlaceholder",
                        )}
                        className={INPUT_CLASS}
                        data-testid="import-statement-closing-input"
                      />
                    </label>
                  </div>
                ) : null}
              </div>

              {/* Target account reminder right above final commit CTA */}
              {selectedAccount ? (
                <div
                  role="note"
                  data-testid="import-target-account-reminder"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-accent)]/40 bg-[var(--tr-accent-soft)] px-3.5 py-2.5 text-xs text-[var(--tr-accent-soft-fg)]"
                >
                  <span className="font-medium">
                    {t("import.preview.targetAccountReminder", {
                      account: selectedAccount.name,
                      currency: selectedAccount.currency,
                      count: previewData.summary.importCount,
                    })}
                  </span>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button variant="secondary" onClick={returnToUploadStep}>
                  {t("common.cancel")}
                </Button>
                <Button
                  variant="primary"
                  disabled={
                    !canSubmitWithOpeningFlow({
                      state: openingFlow,
                      busy,
                      requiresAcceptance:
                        previewData.opening.requiresAcceptance,
                    }) ||
                    (previewData.summary.errorCount > 0 && !skipErrors) ||
                    resolvedConflictCount < conflictRows.length ||
                    (confirmStatementPeriod &&
                      (!statementFromDay ||
                        !statementToDay ||
                        statementFromDay > statementToDay))
                  }
                  onClick={() => void handleCommit()}
                  data-testid="import-commit-button"
                >
                  <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                  {busy
                    ? t("import.preview.committing")
                    : t("import.preview.commitButton")}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* STEP 4: Commit complete */}
      {step === "done" && commitResult && (
        <Card data-testid="import-done-card">
          <CardHeader>
            <div className="flex items-center gap-2">
              <CheckCircle2
                className="h-5 w-5 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <CardTitle>{t("import.done.title")}</CardTitle>
            </div>
            <CardDescription>{t("import.done.description")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div
              className={`grid gap-3 ${commitResult.restoredCount > 0 ? "sm:grid-cols-5" : "sm:grid-cols-4"}`}
            >
              <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                <p className="tr-muted text-xs">{t("import.done.posted")}</p>
                <p className="tr-tabular mt-1 text-xl font-bold">
                  {commitResult.postedCount}
                </p>
              </div>
              {commitResult.restoredCount > 0 && (
                <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                  <p className="tr-muted text-xs">
                    {t("day0.reimport.doneRestored")}
                  </p>
                  <p
                    className="tr-tabular mt-1 text-xl font-bold"
                    data-testid="import-done-restored-count"
                  >
                    {commitResult.restoredCount}
                  </p>
                </div>
              )}
              <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                <p className="tr-muted text-xs">
                  {t("import.done.duplicates")}
                </p>
                <p className="tr-tabular mt-1 text-xl font-bold">
                  {commitResult.duplicateCount}
                </p>
              </div>
              <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                <p className="tr-muted text-xs">{t("import.done.skipped")}</p>
                <p className="tr-tabular mt-1 text-xl font-bold">
                  {commitResult.skippedCount + commitResult.skippedErrorCount}
                </p>
              </div>
              <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                <p className="tr-muted text-xs">{t("import.done.transfers")}</p>
                <p className="tr-tabular mt-1 text-xl font-bold">
                  {commitResult.transferPairs.length}
                </p>
              </div>
            </div>

            {commitResult.statementCoverage?.confirmed ? (
              <div
                className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-accent-soft)] px-3 py-2 text-xs font-medium text-[var(--tr-accent-soft-fg)]"
                data-testid="import-done-statement-coverage"
              >
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  {t("dataHealth.statementPeriod.confirmedSummary", {
                    fromDay: commitResult.statementCoverage.fromDay,
                    toDay: commitResult.statementCoverage.toDay,
                  })}
                </span>
              </div>
            ) : null}

            <div className="flex flex-wrap gap-2">
              <Button variant="primary" onClick={onOpenTransactions}>
                {t("import.done.openLedger")}
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Button>
              <Button variant="secondary" onClick={resetWizard}>
                {t("import.done.importAnother")}
              </Button>
            </div>

            {dataHealthEnabled && onOpenDataHealth ? (
              <React.Suspense fallback={null}>
                <DataHealthInlineCard
                  view={view}
                  accountId={commitResult.batch.accountId}
                  refreshNonce={healthRefreshNonce}
                  onOpenDataHealth={onOpenDataHealth}
                  onNavigate={onNavigate}
                />
              </React.Suspense>
            ) : null}

            <React.Suspense fallback={null}>
              <Rollback
                batchId={commitResult.batch.id}
                onRollbackComplete={(result) => {
                  setHealthRefreshNonce((n) => n + 1);
                  setCommitResult((prev) =>
                    prev
                      ? {
                          ...prev,
                          batch: {
                            ...prev.batch,
                            status: result.batch.status,
                            revision: result.batch.revision,
                          },
                        }
                      : prev,
                  );
                }}
              />
            </React.Suspense>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
