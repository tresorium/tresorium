export type TaxReportOverallStatus =
  | "incomplete"
  | "rules_mismatch"
  | "partial_exclusions"
  | "draft_complete";

export interface TaxReportStatusInput {
  readonly year: number;
  readonly regulationsVersion: string;
  readonly complete: boolean;
  readonly missingFxItemIds: readonly string[];
  readonly exclusions: readonly unknown[];
  readonly warnings: ReadonlyArray<{ readonly code: string }>;
}

export interface TaxReportStatusSummary {
  readonly status: TaxReportOverallStatus;
  readonly reportYear: number;
  readonly regulationsVersion: string;
  readonly regulationsYear: number | null;
  readonly rulesYearMismatch: boolean;
  readonly complete: boolean;
  readonly missingFxCount: number;
  readonly exclusionsCount: number;
  readonly actionableWarningsCount: number;
  readonly isPartialOrUnverified: boolean;
}

export function extractRegulationsYear(
  regulationsVersion: string,
): number | null {
  const match = /\b(20\d{2})\b/.exec(regulationsVersion);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isInteger(parsed) ? parsed : null;
}

export function evaluateTaxReportStatus(
  report: TaxReportStatusInput,
): TaxReportStatusSummary {
  const regulationsYear = extractRegulationsYear(report.regulationsVersion);
  const rulesYearMismatch =
    regulationsYear !== null && regulationsYear !== report.year;
  const missingFxCount = report.missingFxItemIds.length;
  const exclusionsCount = report.exclusions.length;
  const actionableWarningsCount = report.warnings.filter(
    (w) => w.code !== "DRAFT_NOT_FOR_FILING",
  ).length;

  let status: TaxReportOverallStatus;
  if (!report.complete || missingFxCount > 0) {
    status = "incomplete";
  } else if (rulesYearMismatch) {
    status = "rules_mismatch";
  } else if (exclusionsCount > 0 || actionableWarningsCount > 0) {
    status = "partial_exclusions";
  } else {
    status = "draft_complete";
  }

  return {
    status,
    reportYear: report.year,
    regulationsVersion: report.regulationsVersion,
    regulationsYear,
    rulesYearMismatch,
    complete: report.complete,
    missingFxCount,
    exclusionsCount,
    actionableWarningsCount,
    isPartialOrUnverified: status !== "draft_complete",
  };
}

/**
 * Extracts a `TaxReportStatusSummary` directly from the `workingPaper` returned
 * by `/api/v1/tax/pit38/export`, ensuring CSV/JSON export metadata ALWAYS matches
 * the exact exported payload rather than stale React component state during a year/scope reload.
 */
export function extractTaxStatusFromWorkingPaper(
  workingPaper: unknown,
): TaxReportStatusSummary | null {
  if (
    workingPaper === null ||
    typeof workingPaper !== "object" ||
    Array.isArray(workingPaper)
  ) {
    return null;
  }
  const wp = workingPaper as Record<string, unknown>;
  if (
    typeof wp.year !== "number" ||
    !Number.isInteger(wp.year) ||
    typeof wp.regulationsVersion !== "string" ||
    typeof wp.complete !== "boolean"
  ) {
    return null;
  }
  const missingFxItemIds = Array.isArray(wp.missingFxItemIds)
    ? wp.missingFxItemIds.filter((x): x is string => typeof x === "string")
    : [];
  const exclusions = Array.isArray(wp.exclusions) ? wp.exclusions : [];
  const warnings = Array.isArray(wp.warnings)
    ? wp.warnings.filter(
        (w): w is { readonly code: string } =>
          w !== null &&
          typeof w === "object" &&
          typeof (w as { code?: unknown }).code === "string",
      )
    : [];

  return evaluateTaxReportStatus({
    year: wp.year,
    regulationsVersion: wp.regulationsVersion,
    complete: wp.complete,
    missingFxItemIds,
    exclusions,
    warnings,
  });
}

function escapeCsvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function enrichPit38ExportJson(
  workingPaper: unknown,
  summary: TaxReportStatusSummary,
): Record<string, unknown> {
  const exportContext = {
    reportStatus: summary.status,
    reportYear: summary.reportYear,
    regulationsVersion: summary.regulationsVersion,
    regulationsYear: summary.regulationsYear,
    rulesYearMismatch: summary.rulesYearMismatch,
    complete: summary.complete,
    missingFxCount: summary.missingFxCount,
    exclusionsCount: summary.exclusionsCount,
    actionableWarningsCount: summary.actionableWarningsCount,
    draftOnly: true,
    filingSupported: false,
  };
  if (
    workingPaper !== null &&
    typeof workingPaper === "object" &&
    !Array.isArray(workingPaper)
  ) {
    return {
      ...(workingPaper as Record<string, unknown>),
      exportContext,
    };
  }
  return {
    workingPaper,
    exportContext,
  };
}

export function enrichPit38ExportCsv(
  rawCsv: string,
  summary: TaxReportStatusSummary,
): string {
  const lines = rawCsv.split(/\r?\n/);
  const header = lines[0] ?? "";
  const colCount = header ? header.split(",").length : 0;
  const metaFields = [
    "meta_status",
    String(summary.reportYear),
    summary.regulationsVersion,
    summary.status,
    summary.rulesYearMismatch ? "RULES_YEAR_MISMATCH" : "RULES_YEAR_MATCH",
    `exclusions=${summary.exclusionsCount}`,
    `missing_fx=${summary.missingFxCount}`,
    `warnings=${summary.actionableWarningsCount}`,
  ];
  const padded =
    colCount > metaFields.length
      ? [...metaFields, ...Array<string>(colCount - metaFields.length).fill("")]
      : metaFields;
  const metaRow = padded.map(escapeCsvCell).join(",");
  if (lines.length <= 1) {
    return `${header}\n${metaRow}`;
  }
  return [header, metaRow, ...lines.slice(1)].join("\n");
}
