import { type ModuleKey } from "./modules.js";
import { assertIsoDay, minor } from "./money.js";
import type { OpeningState } from "./opening.js";
import type { ReconcileResult } from "./reconcile.js";
import type { CalculationReport, Period } from "./reports.js";
import { type Day, type Id, ValidationError, type View } from "./types.js";
import { addDaysIsoDay, type WealthGap } from "./wealth/netWorth.js";

export const DATA_HEALTH_VERSION = "data-health.v1" as const;

export const DATA_HEALTH_REPORT_KEYS = [
  "accounts",
  "cashflow",
  "budgets",
  "documents",
  "net_worth",
  "tax_pit38",
] as const;

export type DataHealthReportKey = (typeof DATA_HEALTH_REPORT_KEYS)[number];

export const DATA_HEALTH_ISSUE_CODES = [
  "STATEMENT_GAP",
  "STATEMENT_COVERAGE_UNKNOWN",
  "BALANCE_UNRECONCILED",
  "OPENING_BALANCE_UNKNOWN",
  "IMPORT_PARTIAL_ROLLBACK",
  "IMPORT_CONFLICT",
  "IMPORT_CONFIRMATION_CONFLICT",
  "DOCUMENT_INCOMPLETE",
  "TRANSFER_PROPOSAL_PENDING",
  "TRANSFER_PAIR_INCONSISTENT",
  "LOT_FX_PENDING",
  "COST_BASIS_GAP",
  "MARKET_GAP",
  "BYOK_MARKET_GAP",
  "VALUATION_STALE",
  "VALUATION_GAP",
  "SOURCE_MODULE_DISABLED",
] as const;

export type DataHealthIssueCode = (typeof DATA_HEALTH_ISSUE_CODES)[number];

export const DATA_HEALTH_ISSUE_CATEGORIES = [
  "statements",
  "balances",
  "imports",
  "documents",
  "transfers",
  "lots",
  "market",
  "modules",
] as const;

export type DataHealthIssueCategory =
  (typeof DATA_HEALTH_ISSUE_CATEGORIES)[number];

export type HealthIssueSeverity = "info" | "warning" | "error";

export type HealthIssueParamValue = string | number | boolean | null;

export interface HealthIssue {
  readonly code: DataHealthIssueCode;
  readonly category: DataHealthIssueCategory;
  readonly severity: HealthIssueSeverity;
  readonly resourceId: Id;
  readonly period: Period;
  readonly reports: DataHealthReportKey[];
  readonly fixPath: string;
  readonly sourceModule: ModuleKey | null;
  readonly params: Readonly<Record<string, HealthIssueParamValue>>;
}

export type StatementCoverageStatus = "complete" | "gapped" | "unknown";

export interface StatementCoverageEntry {
  readonly batchId: Id;
  readonly fromDay: Day;
  readonly toDay: Day;
  readonly confirmed: boolean;
  readonly batchStatus: string;
  readonly closingMinor: bigint | null;
}

export interface StatementCoverageEvaluation {
  readonly status: StatementCoverageStatus;
  readonly coveredRanges: Period[];
  readonly gaps: Period[];
  readonly completeSince: Day | null;
  readonly coveredThrough: Day | null;
}

export interface AccountCoverageSummary {
  readonly accountId: Id;
  readonly status: StatementCoverageStatus;
  readonly openingState: OpeningState;
  readonly coveredRanges: Period[];
  readonly gaps: Period[];
  readonly completeSince: Day | null;
  readonly coveredThrough: Day | null;
}

export interface DataHealthReport extends CalculationReport<HealthIssue[]> {
  readonly view: View;
  readonly value: HealthIssue[];
  readonly coverageStatus: StatementCoverageStatus;
  readonly completeSince: Day | null;
  readonly statementCompleteSince: Day | null;
  readonly affectedReports: DataHealthReportKey[];
  readonly accountCoverage: AccountCoverageSummary[];
}

const CORE_ALLOWED_FIX_PATHS: ReadonlySet<string> = new Set([
  "/dashboard",
  "/transactions",
  "/accounts",
  "/cashflow",
  "/import",
  "/banks",
  "/rules",
  "/export",
  "/onboarding",
  "/suggestions",
  "/settings/ai",
  "/security",
]);

const MODULE_ROUTE_PREFIXES: ReadonlyArray<{
  readonly moduleKey: ModuleKey;
  readonly exactPaths: ReadonlySet<string>;
  readonly pattern?: RegExp;
}> = [
  {
    moduleKey: "data_health",
    exactPaths: new Set(["/data-health"]),
  },
  {
    moduleKey: "budgets",
    exactPaths: new Set(["/budgets"]),
  },
  {
    moduleKey: "goals",
    exactPaths: new Set(["/goals"]),
  },
  {
    moduleKey: "subscriptions_cards",
    exactPaths: new Set(["/subscriptions", "/methods", "/cards", "/forecast", "/forecasting"]),
  },
  {
    moduleKey: "receipts_invoices",
    exactPaths: new Set(["/capture", "/receipts", "/archive"]),
    pattern: /^\/(?:receipts|documents)\/[0-9a-fA-F-]+$/,
  },
  {
    moduleKey: "household",
    exactPaths: new Set(["/household", "/settlements"]),
  },
  {
    moduleKey: "investments_net_worth",
    exactPaths: new Set([
      "/net-worth",
      "/investments",
      "/portfolios",
      "/bonds",
      "/retirement",
      "/limits",
      "/tax",
      "/pit38",
      "/tax-report",
      "/crypto",
      "/metals",
      "/property",
      "/assets",
      "/debts",
    ]),
  },
  {
    moduleKey: "ai_assistant",
    exactPaths: new Set(["/assistant", "/ai/assistant"]),
  },
  {
    moduleKey: "inbox",
    exactPaths: new Set(["/inbox"]),
  },
];

const ALWAYS_OPEN_MICS: ReadonlySet<string> = new Set(["CRYPTO"]);

const MAX_TRADING_LOOKBACK_DAYS = 14;

export function assertValidPeriod(period: Period): Period {
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError(
      `Invalid half-open period: from (${from}) must be strictly before to (${to})`,
      { code: "INVALID_PERIOD", details: { from, to } },
    );
  }
  return { from, to };
}

export function inclusiveRangeToPeriod(fromDay: Day, toDay: Day): Period {
  const from = assertIsoDay(fromDay);
  const to = assertIsoDay(toDay);
  if (from > to) {
    throw new ValidationError(
      `Invalid inclusive date range: fromDay (${from}) must be <= toDay (${to})`,
      { code: "INVALID_DATE_RANGE", details: { fromDay: from, toDay: to } },
    );
  }
  return {
    from,
    to: addDaysIsoDay(to, 1),
  };
}

export function singleDayPeriod(day: Day): Period {
  const valid = assertIsoDay(day);
  return {
    from: valid,
    to: addDaysIsoDay(valid, 1),
  };
}

export function periodsOverlap(a: Period, b: Period): boolean {
  return a.from < b.to && b.from < a.to;
}

/**
 * Evaluates confirmed committed statement coverage for a single account.
 *
 * - Strictly ignores unconfirmed (`confirmed !== true`) and non-committed
 *   (`batchStatus !== "committed"`, including `"reversed"` / `"partially_reversed"`) rows.
 * - Converts inclusive `[fromDay..toDay]` ranges to half-open `[fromDay, toDay + 1d)`.
 * - Merges overlapping and adjacent intervals cleanly.
 * - Computes internal gaps `[prev.to, next.from)` only between confirmed statements;
 *   never fabricates gaps from transaction silence or undeclared periods.
 */
export function evaluateStatementCoverage(
  entries: readonly StatementCoverageEntry[],
): StatementCoverageEvaluation {
  const intervals: Period[] = [];

  for (const entry of entries) {
    if (!entry.confirmed || entry.batchStatus !== "committed") {
      continue;
    }
    const from = assertIsoDay(entry.fromDay);
    const to = assertIsoDay(entry.toDay);
    if (from > to) {
      continue;
    }
    intervals.push({
      from,
      to: addDaysIsoDay(to, 1),
    });
  }

  if (intervals.length === 0) {
    return {
      status: "unknown",
      coveredRanges: [],
      gaps: [],
      completeSince: null,
      coveredThrough: null,
    };
  }

  intervals.sort((a, b) =>
    a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0,
  );

  const merged: Period[] = [];
  for (const current of intervals) {
    const prev = merged[merged.length - 1];
    if (!prev || current.from > prev.to) {
      merged.push({ from: current.from, to: current.to });
    } else if (current.to > prev.to) {
      merged[merged.length - 1] = { from: prev.from, to: current.to };
    }
  }

  const gaps: Period[] = [];
  for (let i = 1; i < merged.length; i += 1) {
    const prev = merged[i - 1]!;
    const next = merged[i]!;
    if (prev.to < next.from) {
      gaps.push({ from: prev.to, to: next.from });
    }
  }

  const latestTail = merged[merged.length - 1]!;
  return {
    status: gaps.length > 0 ? "gapped" : "complete",
    coveredRanges: merged,
    gaps,
    completeSince: latestTail.from,
    coveredThrough: latestTail.to,
  };
}

/**
 * Returns the latest expected trading session day on or before `asOfDay` for a
 * given exchange MIC (or default Mon-Fri calendar). 24/7 markets (`CRYPTO`) treat
 * every calendar day as a trading day; exchange markets skip weekends and any
 * explicit exchange holiday in `closedDays`.
 */
export function expectedTradingSessionDay(
  asOfDay: Day,
  mic?: string | null,
  closedDays?: ReadonlySet<Day>,
): Day {
  const start = assertIsoDay(asOfDay);
  const normMic = (mic ?? "").trim().toUpperCase();
  const alwaysOpen = ALWAYS_OPEN_MICS.has(normMic);

  let cursor = start;
  for (let i = 0; i <= MAX_TRADING_LOOKBACK_DAYS; i += 1) {
    const isClosedHoliday = closedDays?.has(cursor) ?? false;
    if (!isClosedHoliday) {
      if (alwaysOpen) {
        return cursor;
      }
      const utcDow = new Date(`${cursor}T12:00:00Z`).getUTCDay();
      if (utcDow >= 1 && utcDow <= 5) {
        return cursor;
      }
    }
    cursor = addDaysIsoDay(cursor, -1);
  }
  return start;
}

export function buildDisabledModuleFixPath(moduleKey: ModuleKey): string {
  return `/onboarding?module=${encodeURIComponent(moduleKey)}`;
}

/**
 * Validates that a `fixPath` is a safe internal application path resolving to
 * an allowed route in `apps/web/src/main.tsx` given the workspace's active
 * `enabledModules`.
 */
export function isAllowedFixPath(
  fixPath: string,
  enabledModules: readonly ModuleKey[],
): boolean {
  if (typeof fixPath !== "string" || fixPath.length === 0 || fixPath.length > 512) {
    return false;
  }
  if (!fixPath.startsWith("/") || fixPath.startsWith("//")) {
    return false;
  }
  // Reject control characters or whitespace
  if (/[\u0000-\u0020\u007F]/.test(fixPath)) {
    return false;
  }

  const qIdx = fixPath.indexOf("?");
  const hashIdx = fixPath.indexOf("#");
  if (hashIdx >= 0) {
    return false;
  }
  const pathname = qIdx >= 0 ? fixPath.slice(0, qIdx) : fixPath;
  if (pathname.includes("..") || pathname.includes("\\")) {
    return false;
  }

  if (CORE_ALLOWED_FIX_PATHS.has(pathname)) {
    return true;
  }

  const enabledSet = new Set<ModuleKey>(enabledModules);
  for (const rule of MODULE_ROUTE_PREFIXES) {
    if (!enabledSet.has(rule.moduleKey)) {
      continue;
    }
    if (rule.exactPaths.has(pathname)) {
      return true;
    }
    if (rule.pattern && rule.pattern.test(pathname)) {
      return true;
    }
  }

  return false;
}

/**
 * Pure adapter consuming `ReconcileResult` and producing structured
 * `HealthIssue[]` (conflicts & unconfirmed transfer proposals) with zero raw
 * bank text and valid internal `fixPath`s.
 */
export function issuesFromReconcileResult(
  result: ReconcileResult,
  period: Period,
): HealthIssue[] {
  const validPeriod = assertValidPeriod(period);
  const issues: HealthIssue[] = [];

  if (result.conflicts.length > 0) {
    const reasons = Array.from(
      new Set(
        result.conflicts
          .map((c) => c.reason)
          .filter((r): r is NonNullable<typeof r> => r !== null),
      ),
    ).sort();
    const qs = new URLSearchParams({ accountId: result.accountId });
    if (result.batchId) {
      qs.set("batchId", result.batchId);
    }
    issues.push({
      code: "IMPORT_CONFLICT",
      category: "imports",
      severity: "error",
      resourceId: result.batchId ?? result.accountId,
      period: validPeriod,
      reports: ["accounts", "cashflow", "budgets", "net_worth"],
      fixPath: `/import?${qs.toString()}`,
      sourceModule: null,
      params: {
        accountId: result.accountId,
        conflictCount: result.conflicts.length,
        reasons: reasons.join(","),
      },
    });
  }

  for (const pair of result.transferPairs) {
    if (pair.status !== "proposed") continue;
    const pairDay = assertIsoDay(pair.createdAt.slice(0, 10));
    const pairPeriod = singleDayPeriod(pairDay);
    if (!periodsOverlap(pairPeriod, validPeriod)) continue;
    issues.push({
      code: "TRANSFER_PROPOSAL_PENDING",
      category: "transfers",
      severity: "warning",
      resourceId: pair.id,
      period: pairPeriod,
      reports: ["cashflow", "budgets", "accounts"],
      fixPath: `/transactions?pairId=${encodeURIComponent(pair.id)}`,
      sourceModule: null,
      params: {
        pairStatus: pair.status,
      },
    });
  }

  return issues;
}

function fixPathForWealthGap(gap: WealthGap): string {
  switch (gap.kind) {
    case "crypto_quote":
      return `/crypto?instrument=${encodeURIComponent(gap.instrument)}`;
    case "metal_quote":
      return `/metals?instrument=${encodeURIComponent(gap.instrument)}`;
    case "bond":
      return `/bonds?instrument=${encodeURIComponent(gap.instrument)}`;
    case "broker_quote":
      return `/investments?instrument=${encodeURIComponent(gap.instrument)}`;
    case "opening_balance":
      return `/accounts`;
    case "fx":
    default:
      return `/net-worth?instrument=${encodeURIComponent(gap.instrument)}`;
  }
}

/**
 * Pure adapter consuming `WealthGap[]` and producing structured `HealthIssue[]`.
 * When `investmentsEnabled` is false, emits at most one opaque module-level
 * settings link without leaking instrument keys or hidden investment details.
 */
export function issuesFromWealthGaps(
  gaps: readonly WealthGap[],
  period: Period,
  options: {
    readonly resourceId: Id;
    readonly investmentsEnabled: boolean;
    readonly workspaceId?: Id;
  },
): HealthIssue[] {
  const validPeriod = assertValidPeriod(period);
  const overlapping = gaps.filter((g) => {
    if (g.kind === "opening_balance") return false;
    const gapPeriod = singleDayPeriod(assertIsoDay(g.day));
    return periodsOverlap(gapPeriod, validPeriod);
  });

  if (overlapping.length === 0) {
    return [];
  }

  if (!options.investmentsEnabled) {
    return [
      {
        code: "SOURCE_MODULE_DISABLED",
        category: "modules",
        severity: "info",
        resourceId: options.workspaceId ?? options.resourceId,
        period: validPeriod,
        reports: ["net_worth", "tax_pit38"],
        fixPath: buildDisabledModuleFixPath("investments_net_worth"),
        sourceModule: "investments_net_worth",
        params: {
          moduleKey: "investments_net_worth",
        },
      },
    ];
  }

  const grouped = new Map<
    string,
    {
      readonly gap: WealthGap;
      minDay: Day;
      maxDay: Day;
      count: number;
    }
  >();

  for (const gap of overlapping) {
    const day = assertIsoDay(gap.day);
    const key = `${gap.kind}|${gap.instrument}|${gap.currency}|${gap.reason}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, { gap, minDay: day, maxDay: day, count: 1 });
    } else {
      if (day < existing.minDay) existing.minDay = day;
      if (day > existing.maxDay) existing.maxDay = day;
      existing.count += 1;
    }
  }

  const out: HealthIssue[] = [];
  for (const entry of grouped.values()) {
    out.push({
      code: "VALUATION_GAP",
      category: "market",
      severity: "warning",
      resourceId: options.resourceId,
      period: inclusiveRangeToPeriod(entry.minDay, entry.maxDay),
      reports: entry.gap.kind === "fx" ? ["net_worth", "tax_pit38"] : ["net_worth"],
      fixPath: fixPathForWealthGap(entry.gap),
      sourceModule: "investments_net_worth",
      params: {
        gapKind: entry.gap.kind,
        instrument: entry.gap.instrument,
        currency: entry.gap.currency,
        reason: entry.gap.reason,
        daysAffected: entry.count,
        lastKnownDay: entry.gap.lastKnownDay,
      },
    });
  }

  return out;
}

export function computeDataHealthContinuity(params: {
  readonly accountCoverage: readonly AccountCoverageSummary[];
  readonly activeAccountIdsWithActivity: ReadonlySet<Id>;
  readonly issues: readonly HealthIssue[];
  readonly period: Period;
}): {
  readonly coverageStatus: StatementCoverageStatus;
  readonly statementCompleteSince: Day | null;
  readonly completeSince: Day | null;
  readonly affectedReports: DataHealthReportKey[];
} {
  const reportSet = new Set<DataHealthReportKey>();
  for (const issue of params.issues) {
    for (const rep of issue.reports) {
      reportSet.add(rep);
    }
  }
  const affectedReports = DATA_HEALTH_REPORT_KEYS.filter((k) =>
    reportSet.has(k),
  );

  const relevantAccounts = params.accountCoverage.filter(
    (acc) =>
      acc.status !== "unknown" ||
      params.activeAccountIdsWithActivity.has(acc.accountId),
  );

  let coverageStatus: StatementCoverageStatus = "unknown";
  let statementCompleteSince: Day | null = null;

  if (relevantAccounts.length > 0) {
    const hasUnknown = relevantAccounts.some((a) => a.status === "unknown");
    const hasGapped = relevantAccounts.some((a) => a.status === "gapped");
    const confirmedAccounts = relevantAccounts.filter(
      (a) => a.completeSince !== null,
    );

    if (confirmedAccounts.length > 0) {
      // Latest continuity start across confirmed accounts
      let latestStart = confirmedAccounts[0]!.completeSince!;
      for (const acc of confirmedAccounts) {
        if (acc.completeSince! > latestStart) {
          latestStart = acc.completeSince!;
        }
      }
      statementCompleteSince = latestStart;
    }

    if (hasGapped) {
      coverageStatus = "gapped";
    } else if (hasUnknown) {
      coverageStatus = "unknown";
    } else {
      coverageStatus = "complete";
    }
  }

  const hasUnknownOpening = relevantAccounts.some(
    (a) => a.openingState === "unknown",
  );
  const hasUnknownCoverage = relevantAccounts.some(
    (a) => a.status === "unknown",
  );

  let completeSince: Day | null = null;
  if (
    statementCompleteSince !== null &&
    !hasUnknownOpening &&
    !hasUnknownCoverage
  ) {
    let candidate = statementCompleteSince;
    let blockedAtEnd = false;

    for (const issue of params.issues) {
      if (
        issue.code === "OPENING_BALANCE_UNKNOWN" ||
        issue.code === "STATEMENT_COVERAGE_UNKNOWN"
      ) {
        blockedAtEnd = true;
        break;
      }
      if (issue.period.to >= params.period.to) {
        blockedAtEnd = true;
        break;
      }
      if (issue.period.to > candidate) {
        candidate = issue.period.to;
      }
    }

    completeSince = blockedAtEnd ? null : candidate;
  }

  return {
    coverageStatus,
    statementCompleteSince,
    completeSince,
    affectedReports,
  };
}

/**
 * Normalizes user-entered decimal strings (including Polish comma decimal
 * separators and ASCII/NBSP/narrow-NBSP thousands spacing) before strict
 * fixed-point parsing via `minor()`.
 */
export function normalizeStatementDecimalInput(raw: string): string {
  return raw
    .trim()
    .replace(/[\s\u00A0\u202F]+/g, "")
    .replace(",", ".");
}

/**
 * Parses an optional statement closing balance input (supporting `"1250,00"`,
 * `"1 250,50"`, and `"1250.00"`) into canonical integer minor units.
 * Returns `null` when empty; throws on invalid or overflowing numbers.
 */
export function parseStatementClosingMinor(
  raw: string,
  currency: string,
): bigint | null {
  const normalized = normalizeStatementDecimalInput(raw);
  if (normalized.length === 0) {
    return null;
  }
  return minor(normalized, currency);
}

const ISO_DAY_FILTER_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface DateRangeFilter {
  readonly from: string;
  readonly to: string;
}

/**
 * Resolves whether edited draft date inputs should update the applied query
 * range. Prevents firing invalid requests when `from >= to` or while a date is
 * partially entered, and keeps reference identity unchanged so syncing
 * server-default dates into draft inputs never triggers a duplicate fetch.
 */
export function resolveNextAppliedDateRange(
  draftFrom: string,
  draftTo: string,
  currentApplied: DateRangeFilter,
): DateRangeFilter {
  if (!ISO_DAY_FILTER_RE.test(draftFrom) || !ISO_DAY_FILTER_RE.test(draftTo)) {
    return currentApplied;
  }
  if (draftFrom >= draftTo) {
    return currentApplied;
  }
  if (currentApplied.from === draftFrom && currentApplied.to === draftTo) {
    return currentApplied;
  }
  return { from: draftFrom, to: draftTo };
}

export interface TradeCostBasisTimelineEvent {
  readonly tradeId: Id;
  readonly scopeId: Id;
  readonly portfolioId: Id;
  readonly instrumentId: Id;
  readonly symbol: string;
  readonly kind: "buy" | "sell" | "split";
  readonly taxDay: Day;
  readonly qtyAtoms: bigint | null;
  readonly qtyScale: number | null;
  readonly grossMinor: bigint | null;
  readonly splitN: bigint | null;
  readonly splitD: bigint | null;
}

export interface TradeCostBasisGap {
  readonly tradeId: Id;
  readonly portfolioId: Id;
  readonly taxDay: Day;
  readonly symbol: string;
  readonly reason: "UNCOVERED_SELL" | "MISSING_ACQUISITION_COST";
}

interface ExactRational {
  readonly n: bigint;
  readonly d: bigint;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function reduceRational(n: bigint, d: bigint): ExactRational {
  if (n === 0n) return { n: 0n, d: 1n };
  const sign = d < 0n ? -1n : 1n;
  const nn = n * sign;
  const dd = d * sign;
  const g = gcdBigInt(nn, dd);
  return { n: nn / g, d: dd / g };
}

function addRational(a: ExactRational, b: ExactRational): ExactRational {
  return reduceRational(a.n * b.d + b.n * a.d, a.d * b.d);
}

function subRational(a: ExactRational, b: ExactRational): ExactRational {
  return reduceRational(a.n * b.d - b.n * a.d, a.d * b.d);
}

function mulRational(
  a: ExactRational,
  splitN: bigint,
  splitD: bigint,
): ExactRational {
  return reduceRational(a.n * splitN, a.d * splitD);
}

/**
 * Evaluates active `buy`, `sell`, and `split` trade timelines ordered by
 * `(occurred_at ASC, sequence ASC, id ASC)` per `(scopeId, portfolioId, instrumentId)`
 * using exact reduced BigInt rational arithmetic so forward/reverse stock splits
 * adjust open positions cleanly without false positives or missed oversells.
 */
export function evaluateTradeCostBasisGaps(
  orderedEvents: readonly TradeCostBasisTimelineEvent[],
  period: Period,
): TradeCostBasisGap[] {
  const validPeriod = assertValidPeriod(period);
  const runningByPosition = new Map<string, ExactRational>();
  const gaps: TradeCostBasisGap[] = [];

  for (const ev of orderedEvents) {
    if (ev.taxDay >= validPeriod.to) {
      continue;
    }
    const key = `${ev.scopeId}|${ev.portfolioId}|${ev.instrumentId}`;
    let running = runningByPosition.get(key) ?? { n: 0n, d: 1n };
    const inPeriod =
      ev.taxDay >= validPeriod.from && ev.taxDay < validPeriod.to;

    if (ev.kind === "buy") {
      if (ev.qtyAtoms !== null && ev.qtyScale !== null && ev.qtyScale >= 0) {
        const qty = reduceRational(ev.qtyAtoms, 10n ** BigInt(ev.qtyScale));
        running = addRational(running, qty);
      }
      if (inPeriod && (ev.grossMinor === null || ev.grossMinor <= 0n)) {
        gaps.push({
          tradeId: ev.tradeId,
          portfolioId: ev.portfolioId,
          taxDay: ev.taxDay,
          symbol: ev.symbol,
          reason: "MISSING_ACQUISITION_COST",
        });
      }
    } else if (ev.kind === "split") {
      if (
        ev.splitN !== null &&
        ev.splitD !== null &&
        ev.splitN > 0n &&
        ev.splitD > 0n
      ) {
        running = mulRational(running, ev.splitN, ev.splitD);
      }
    } else if (ev.kind === "sell") {
      if (ev.qtyAtoms !== null && ev.qtyScale !== null && ev.qtyScale >= 0) {
        const qty = reduceRational(ev.qtyAtoms, 10n ** BigInt(ev.qtyScale));
        running = subRational(running, qty);
      }
      if (inPeriod && running.n < 0n) {
        gaps.push({
          tradeId: ev.tradeId,
          portfolioId: ev.portfolioId,
          taxDay: ev.taxDay,
          symbol: ev.symbol,
          reason: "UNCOVERED_SELL",
        });
      }
    }

    runningByPosition.set(key, running);
  }

  gaps.sort((a, b) =>
    a.taxDay !== b.taxDay
      ? a.taxDay < b.taxDay
        ? -1
        : 1
      : a.tradeId < b.tradeId
        ? -1
        : a.tradeId > b.tradeId
          ? 1
          : 0,
  );
  return gaps;
}

/**
 * M3v2-49: Computes exact uncovered sub-periods `[from, to)` within `expected`
 * after merging all overlapping/adjacent `covered` periods.
 */
export function coverageGaps(
  expected: Period,
  covered: readonly Period[],
): Period[] {
  const validExpected = assertValidPeriod(expected);
  const clipped: Period[] = [];
  for (const raw of covered) {
    if (!raw || raw.from >= raw.to) continue;
    const from = raw.from < validExpected.from ? validExpected.from : raw.from;
    const to = raw.to > validExpected.to ? validExpected.to : raw.to;
    if (from < to) {
      clipped.push({ from, to });
    }
  }
  if (clipped.length === 0) {
    return [{ from: validExpected.from, to: validExpected.to }];
  }

  clipped.sort((a, b) =>
    a.from !== b.from ? (a.from < b.from ? -1 : 1) : a.to < b.to ? -1 : a.to > b.to ? 1 : 0,
  );

  // Merge overlapping or adjacent intervals
  const merged: Period[] = [clipped[0]!];
  for (let i = 1; i < clipped.length; i++) {
    const cur = clipped[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.from <= last.to) {
      if (cur.to > last.to) {
        merged[merged.length - 1] = { from: last.from, to: cur.to };
      }
    } else {
      merged.push(cur);
    }
  }

  const gaps: Period[] = [];
  let cursor = validExpected.from;
  for (const seg of merged) {
    if (seg.from > cursor) {
      gaps.push({ from: cursor, to: seg.from });
    }
    if (seg.to > cursor) {
      cursor = seg.to;
    }
  }
  if (cursor < validExpected.to) {
    gaps.push({ from: cursor, to: validExpected.to });
  }
  return gaps;
}

/**
 * M3v2-49: Returns the earliest day `d` in `[period.from, period.to)` from which
 * history is continuous without any HealthIssue overlapping `[d, period.to)`.
 * Returns `period.from` if no issues overlap `period`; returns `null` if an issue
 * reaches or extends past `period.to`.
 */
export function completeFrom(
  issues: readonly HealthIssue[],
  period: Period,
): Day | null {
  const validPeriod = assertValidPeriod(period);
  let latestBlockedEnd: Day | null = null;
  for (const issue of issues) {
    if (!periodsOverlap(issue.period, validPeriod)) continue;
    const end =
      issue.period.to > validPeriod.to ? validPeriod.to : issue.period.to;
    if (latestBlockedEnd === null || end > latestBlockedEnd) {
      latestBlockedEnd = end;
    }
  }
  if (latestBlockedEnd === null) {
    return validPeriod.from;
  }
  if (latestBlockedEnd >= validPeriod.to) {
    return null;
  }
  return latestBlockedEnd;
}
